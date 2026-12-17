#!/usr/bin/env python3
"""Python adapter for the Chromium Extension Dynamic Analysis Engine (`agent-tools/1.0`).

Exposes the exact synchronous contract defined in `agent-tools/1.0`:
  - `get_capabilities() -> dict`
  - `run_dynamic(request: dict, *, on_progress=None, is_cancelled=None) -> dict`

Uses only Python standard library modules and delegates browser/CDP execution
to `node agent-cli.js` over isolated UTF-8 temporary IPC files.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Dict, Optional

SCHEMA_VERSION = "agent-tools/1.0"
TOOL_NAME = "dynamic.analyze"
TOOL_VERSION = "0.3.0"

REPO_ROOT = Path(__file__).resolve().parent
AGENT_CLI_JS = REPO_ROOT / "agent-cli.js"
CLEANUP_GRACE_SECONDS = 18.0


def _now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="milliseconds")


def _cleanup_dir(path_obj: Path, retries: int = 8, delay: float = 0.15) -> None:
    for _ in range(retries):
        try:
            if not path_obj.exists():
                return
            shutil.rmtree(path_obj, ignore_errors=False)
            if not path_obj.exists():
                return
        except OSError:
            time.sleep(delay)
    shutil.rmtree(path_obj, ignore_errors=True)


def _find_node() -> Optional[str]:
    return shutil.which("node")


def _fallback_error_result(
    request: Optional[Dict[str, Any]],
    *,
    code: str,
    status: str,
    message: str,
    details: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    req = request if isinstance(request, dict) else {}
    now = _now_iso()
    req_obs = req.get("requested_observations") if isinstance(req.get("requested_observations"), list) else []
    obs_cov = {}
    for key in req_obs:
        if isinstance(key, str) and key:
            obs_cov[key] = {
                "status": "not_attempted",
                "event_count": 0,
                "reason": message,
            }
    return {
        "schema_version": SCHEMA_VERSION,
        "tool_name": TOOL_NAME,
        "tool_version": TOOL_VERSION,
        "request_id": req.get("request_id") or "invalid_request",
        "run_id": f"dynamic_run_{int(time.time() * 1000)}_{uuid.uuid4().hex[:8]}",
        "sample_id": req.get("sample_id") or "unknown_sample",
        "sample_sha256": req.get("sample_sha256") or "",
        "status": status,
        "summary": message,
        "duration_ms": 0,
        "data": {
            "scenario_id": req.get("scenario_id"),
            "environment": None,
            "started_at": now,
            "ended_at": now,
            "actions": [],
            "stop_reason": status,
            "cleanup_status": "unknown",
            "verification": {
                "checked": False,
                "target": None,
                "computed_sha256": None,
                "matches_sample_sha256": None,
                "note": message,
            },
            "findings": None,
        },
        "evidence": [],
        "artifacts": [],
        "coverage": {
            "extension_loaded": False,
            "observation_seconds": 0,
            "observations": obs_cov,
        },
        "limitations": [],
        "errors": [
            {
                "code": code,
                "message": message,
                "operation": "run_dynamic",
                "resource": None,
                "scope": "tool" if code == "ENVIRONMENT_UNAVAILABLE" else "operation",
                "retryable": False,
                "details": details or {},
            }
        ],
    }


def get_capabilities() -> Dict[str, Any]:
    """Query tool runtime availability, scenarios, observations, limits, and limitations."""
    node_bin = _find_node()
    if not node_bin or not AGENT_CLI_JS.exists():
        reasons = []
        if not node_bin:
            reasons.append("Node.js runtime (`node`) not found on PATH")
        if not AGENT_CLI_JS.exists():
            reasons.append(f"Missing CLI entrypoint: {AGENT_CLI_JS}")
        return {
            "schema_version": SCHEMA_VERSION,
            "tool_name": TOOL_NAME,
            "tool_version": TOOL_VERSION,
            "available": False,
            "unavailable_reason": "; ".join(reasons),
            "input_formats": ["crx", "zip", "directory"],
            "operations": ["get_capabilities", "run_dynamic"],
            "execution_mode": "sync",
            "limits": {},
            "limitations": [],
            "scenarios": [],
            "observations": {},
        }

    proc = subprocess.run(
        [node_bin, str(AGENT_CLI_JS), "capabilities"],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=30,
        check=False,
    )
    if proc.returncode != 0 or not proc.stdout.strip():
        return {
            "schema_version": SCHEMA_VERSION,
            "tool_name": TOOL_NAME,
            "tool_version": TOOL_VERSION,
            "available": False,
            "unavailable_reason": f"Failed to query Node capabilities (rc={proc.returncode}): {proc.stderr.strip()}",
            "input_formats": ["crx", "zip", "directory"],
            "operations": ["get_capabilities", "run_dynamic"],
            "execution_mode": "sync",
            "limits": {},
            "limitations": [],
            "scenarios": [],
            "observations": {},
        }
    return json.loads(proc.stdout)


def _drain_progress(progress_path: Path, offset: int, on_progress: Optional[Callable[[Dict[str, Any]], None]]) -> int:
    if not progress_path.exists():
        return offset
    with progress_path.open("r", encoding="utf-8", errors="replace") as f:
        f.seek(offset)
        while True:
            pos_before = f.tell()
            line = f.readline()
            if not line:
                break
            if not line.endswith("\n"):
                # Incomplete buffered line; wait for full flush next cycle
                f.seek(pos_before)
                break
            offset = f.tell()
            stripped = line.strip()
            if not stripped or on_progress is None:
                continue
            try:
                ev = json.loads(stripped)
                on_progress(ev)
            except Exception:
                pass
    return offset


def run_dynamic(
    request: Dict[str, Any],
    *,
    on_progress: Optional[Callable[[Dict[str, Any]], None]] = None,
    is_cancelled: Optional[Callable[[], bool]] = None,
) -> Dict[str, Any]:
    """Execute one bounded dynamic analysis experiment and return an `agent-tools/1.0` envelope."""
    node_bin = _find_node()
    if not node_bin:
        return _fallback_error_result(
            request,
            code="ENVIRONMENT_UNAVAILABLE",
            status="blocked",
            message="Node.js runtime (`node`) not found on PATH",
        )
    if not AGENT_CLI_JS.exists():
        return _fallback_error_result(
            request,
            code="ENVIRONMENT_UNAVAILABLE",
            status="blocked",
            message=f"Missing CLI entrypoint: {AGENT_CLI_JS}",
        )
    if not isinstance(request, dict):
        return _fallback_error_result(
            None,
            code="INVALID_ARGUMENTS",
            status="failed",
            message="request must be a Python dict",
        )

    ipc_dir = Path(tempfile.mkdtemp(prefix="agent-dyn-ipc-"))
    req_path = ipc_dir / "request.json"
    res_path = ipc_dir / "result.json"
    prog_path = ipc_dir / "progress.jsonl"
    cancel_path = ipc_dir / "cancel.flag"
    stderr_path = ipc_dir / "stderr.log"

    stderr_fh = None
    proc: Optional[subprocess.Popen[bytes]] = None
    cancel_requested_at: Optional[float] = None
    forced_reason: Optional[str] = None
    started_mono = time.monotonic()

    timeout_raw = request.get("timeout_seconds")
    if isinstance(timeout_raw, (int, float)) and timeout_raw > 0:
        backup_deadline = started_mono + float(timeout_raw) + CLEANUP_GRACE_SECONDS
    else:
        backup_deadline = started_mono + 60.0

    try:
        req_path.write_text(json.dumps(request, ensure_ascii=False, indent=2), encoding="utf-8")
        prog_path.write_text("", encoding="utf-8")
        stderr_fh = stderr_path.open("wb")

        cmd = [
            node_bin,
            str(AGENT_CLI_JS),
            "run",
            "--request",
            str(req_path),
            "--result",
            str(res_path),
            "--progress-file",
            str(prog_path),
            "--cancel-file",
            str(cancel_path),
        ]
        if os.environ.get("HEADLESS") == "1":
            cmd.append("--headless")

        proc = subprocess.Popen(
            cmd,
            cwd=str(REPO_ROOT),
            stdout=subprocess.DEVNULL,
            stderr=stderr_fh,
        )

        prog_offset = 0
        while proc.poll() is None:
            prog_offset = _drain_progress(prog_path, prog_offset, on_progress)

            if cancel_requested_at is None and is_cancelled is not None:
                try:
                    if is_cancelled():
                        cancel_requested_at = time.monotonic()
                        cancel_path.write_text("cancelled\n", encoding="utf-8")
                except Exception:
                    pass

            now_mono = time.monotonic()
            if cancel_requested_at is not None and (now_mono - cancel_requested_at) > CLEANUP_GRACE_SECONDS:
                forced_reason = "cancelled"
                proc.terminate()
                try:
                    proc.wait(timeout=2.5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=2.0)
                break

            if now_mono > backup_deadline:
                forced_reason = "timeout"
                proc.terminate()
                try:
                    proc.wait(timeout=2.5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=2.0)
                break

            time.sleep(0.08)

        _drain_progress(prog_path, prog_offset, on_progress)

        if res_path.exists():
            raw_res = res_path.read_text(encoding="utf-8", errors="replace").strip()
            if raw_res:
                return json.loads(raw_res)

        stderr_tail = ""
        if stderr_path.exists():
            stderr_tail = stderr_path.read_text(encoding="utf-8", errors="replace")[-2000:]

        if forced_reason == "cancelled":
            return _fallback_error_result(
                request,
                code="CANCELLED",
                status="cancelled",
                message="Subprocess terminated after cancel grace period",
                details={"stderr_tail": stderr_tail},
            )
        if forced_reason == "timeout":
            return _fallback_error_result(
                request,
                code="TIMEOUT",
                status="timeout",
                message="Subprocess terminated after hard timeout deadline",
                details={"stderr_tail": stderr_tail},
            )

        rc = proc.returncode if proc is not None else -1
        return _fallback_error_result(
            request,
            code="INTERNAL_ERROR",
            status="failed",
            message=f"Node worker exited cleanly or abnormally without result JSON (rc={rc})",
            details={"returncode": rc, "stderr_tail": stderr_tail},
        )
    finally:
        if stderr_fh is not None:
            try:
                stderr_fh.close()
            except Exception:
                pass
        _cleanup_dir(ipc_dir)


def _cli_main() -> int:
    parser = argparse.ArgumentParser(description="Python CLI wrapper for dynamic_tool (`agent-tools/1.0`)")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("capabilities", help="Print tool capabilities JSON")

    run_p = sub.add_parser("run", help="Run a dynamic analysis request JSON file")
    run_p.add_argument("--request", required=True, help="Path to request.json")
    run_p.add_argument("--result", required=True, help="Path to write result.json")

    args = parser.parse_args()
    if args.command == "capabilities":
        print(json.dumps(get_capabilities(), ensure_ascii=False, indent=2))
        return 0

    req_obj = json.loads(Path(args.request).read_text(encoding="utf-8-sig"))
    res = run_dynamic(
        req_obj,
        on_progress=lambda ev: print(f"[progress] {ev.get('stage')}: {ev.get('message')}", file=sys.stderr),
    )
    out_p = Path(args.result)
    out_p.parent.mkdir(parents=True, exist_ok=True)
    out_p.write_text(json.dumps(res, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(_cli_main())
