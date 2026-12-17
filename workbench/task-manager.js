'use strict';

/**
 * 串行任务调度与标准 runs/<run_id>/ 磁盘持久化管理器（扩展插槽 #4）
 *
 * 目录约定：
 *   workbench-data/runs/<job_id>/
 *     ├── meta.json        # 状态、标签/备注、所用预设、核心指标摘要
 *     ├── request.json     # 严格符合 agent-tools/1.0 的请求输入
 *     ├── result.json      # 严格符合 agent-tools/1.0 的完整输出外壳
 *     └── artifacts/       # runtime_events.jsonl / network_log.jsonl / raw_report_v2.json / screenshots/
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { runDynamic } = require('../src/agent-adapter');
const { formatIsoWithOffset } = require('../src/scenarios');
const { renderSingleReportHtml } = require('../src/html-reporter');

function isValidRunId(runId) {
  return typeof runId === 'string' && /^[a-zA-Z0-9_-]{3,80}$/.test(runId);
}

function computeSampleSha256ForRequest(samplePath) {
  try {
    if (fs.existsSync(samplePath) && fs.statSync(samplePath).isFile()) {
      const buf = fs.readFileSync(samplePath);
      return crypto.createHash('sha256').update(buf).digest('hex');
    }
  } catch (_) {}
  // 目录输入时按第 2.1 节规范由调用方分配固定格式 64-hex 关联标识（data.verification.checked 仍诚实为 false）
  return crypto.createHash('sha256').update(`workbench-dir:${path.resolve(samplePath)}`).digest('hex');
}

function summarizeRunResult(result) {
  const f = (result && result.data && result.data.findings) || {};
  const shots = (result && result.artifacts || []).filter((a) => a.kind === 'screenshot');
  return {
    evidenceCount: Array.isArray(result.evidence) ? result.evidence.length : 0,
    artifactCount: Array.isArray(result.artifacts) ? result.artifacts.length : 0,
    screenshotCount: shots.length,
    networkTotal: (f.networkRequests && f.networkRequests.total) || 0,
    networkBlocked: (f.networkRequests && f.networkRequests.blocked) || 0,
    honeytokenExfils: Array.isArray(f.sensitiveDataExfiltrations) ? f.sensitiveDataExfiltrations.length : 0,
    domInjections: Array.isArray(f.domInjections) ? f.domInjections.length : 0,
    unsolicitedTabs: Array.isArray(f.unsolicitedTabs) ? f.unsolicitedTabs.length : 0,
    fingerprintCalls: (f.fingerprintCalls && f.fingerprintCalls.total) || 0,
    webSockets: Array.isArray(f.webSockets) ? f.webSockets.length : 0,
    alarms: Array.isArray(f.alarmsRegistered) ? f.alarmsRegistered.length : 0,
    actionFailedCount: Array.isArray(result.data && result.data.actions)
      ? result.data.actions.filter((a) => a.status === 'failed').length
      : 0
  };
}

class TaskManager {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    this.runsDir = path.join(this.dataDir, 'runs');
    this.uploadsDir = path.join(this.dataDir, 'uploads');
    fs.mkdirSync(this.runsDir, { recursive: true });
    fs.mkdirSync(this.uploadsDir, { recursive: true });

    this.jobs = new Map();
    this.queue = [];
    this.activeJobId = null;
    this.subscribers = new Set();
  }

  subscribe(fn) {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  _emit(eventName, payload) {
    for (const fn of this.subscribers) {
      try {
        fn({ event: eventName, data: payload });
      } catch (_) {}
    }
  }

  listJobs() {
    return Array.from(this.jobs.values())
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .map((j) => ({
        job_id: j.job_id,
        run_id: j.run_id,
        state: j.state,
        status: j.status,
        sample_label: j.sample_label,
        preset_id: j.preset_id,
        scenario_id: j.request.scenario_id,
        created_at: j.created_at,
        started_at: j.started_at,
        ended_at: j.ended_at,
        progress: j.progress_events.slice(-1)[0] || null,
        progress_history: j.progress_events.slice(-20)
      }));
  }

  enqueueJob(input = {}) {
    const rawPath = String(input.sample_path || '').trim();
    const absSamplePath = rawPath ? path.resolve(rawPath) : '';
    const jobId = `wb_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const runDir = path.join(this.runsDir, jobId);
    const artifactsDir = path.join(runDir, 'artifacts');
    fs.mkdirSync(runDir, { recursive: true });

    const sampleId =
      typeof input.sample_id === 'string' && input.sample_id.trim()
        ? input.sample_id.trim()
        : path.basename(absSamplePath || 'sample');

    const sampleSha =
      typeof input.sample_sha256 === 'string' && /^[a-fA-F0-9]{64}$/.test(input.sample_sha256)
        ? input.sample_sha256.toLowerCase()
        : computeSampleSha256ForRequest(absSamplePath);

    const request = {
      request_id: `req_${jobId}`,
      sample_id: sampleId,
      sample_sha256: sampleSha,
      sample_path: absSamplePath,
      output_dir: artifactsDir,
      timeout_seconds:
        typeof input.timeout_seconds === 'number' && Number.isFinite(input.timeout_seconds)
          ? input.timeout_seconds
          : 90,
      scenario_id: String(input.scenario_id || 'default_suite'),
      scenario_args: input.scenario_args && typeof input.scenario_args === 'object' ? input.scenario_args : {},
      requested_observations: Array.isArray(input.requested_observations)
        ? input.requested_observations
        : ['network']
    };

    fs.writeFileSync(path.join(runDir, 'request.json'), JSON.stringify(request, null, 2), 'utf8');

    const job = {
      job_id: jobId,
      run_id: jobId,
      run_dir: runDir,
      state: 'queued',
      status: null,
      cancelled: false,
      sample_label: String(input.sample_label || path.basename(absSamplePath || '未知样本')),
      preset_id: input.preset_id || null,
      note: typeof input.note === 'string' ? input.note.trim() : '',
      request,
      created_at: formatIsoWithOffset(),
      started_at: null,
      ended_at: null,
      progress_events: []
    };

    this.jobs.set(jobId, job);
    this.queue.push(jobId);
    this._emit('job_updated', {
      job_id: job.job_id,
      run_id: job.run_id,
      state: job.state,
      sample_label: job.sample_label,
      scenario_id: request.scenario_id
    });

    this._pump();
    return { job_id: job.job_id, run_id: job.run_id, state: job.state };
  }

  cancelJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    if (job.state === 'finished') {
      return { accepted: false, state: job.state, message: '任务已结束' };
    }
    job.cancelled = true;
    if (job.state === 'queued') {
      job.state = 'cancelling';
    } else if (job.state === 'running') {
      job.state = 'cancelling';
    }
    this._emit('job_updated', {
      job_id: job.job_id,
      run_id: job.run_id,
      state: job.state,
      sample_label: job.sample_label,
      scenario_id: job.request.scenario_id
    });
    return { accepted: true, state: job.state };
  }

  async _pump() {
    if (this.activeJobId) return;
    while (this.queue.length > 0) {
      const nextId = this.queue.shift();
      const job = this.jobs.get(nextId);
      if (!job) continue;

      this.activeJobId = nextId;
      job.state = job.cancelled ? 'cancelling' : 'running';
      job.started_at = formatIsoWithOffset();
      this._emit('job_updated', {
        job_id: job.job_id,
        run_id: job.run_id,
        state: job.state,
        sample_label: job.sample_label,
        scenario_id: job.request.scenario_id
      });

      let result = null;
      try {
        result = await runDynamic(job.request, {
          headless: process.env.HEADLESS === '1',
          isCancelled: () => Boolean(job.cancelled),
          logger: {
            log: (...a) => console.log(`[wb:${job.job_id}]`, ...a),
            warn: (...a) => console.warn(`[wb:${job.job_id}]`, ...a),
            error: (...a) => console.error(`[wb:${job.job_id}]`, ...a)
          },
          onProgress: (ev) => {
            const pEv = { ...ev, job_id: job.job_id, run_key: job.run_id };
            job.progress_events.push(pEv);
            this._emit('progress', pEv);
          }
        });
      } catch (err) {
        result = {
          schema_version: 'agent-tools/1.0',
          tool_name: 'dynamic.analyze',
          tool_version: '0.3.0',
          request_id: job.request.request_id,
          run_id: job.run_id,
          sample_id: job.request.sample_id,
          sample_sha256: job.request.sample_sha256,
          status: 'failed',
          summary: `工作台执行器异常: ${err.message}`,
          duration_ms: 0,
          data: {
            scenario_id: job.request.scenario_id,
            environment: null,
            started_at: job.started_at,
            ended_at: formatIsoWithOffset(),
            actions: [],
            stop_reason: 'error',
            cleanup_status: 'unknown',
            verification: null,
            findings: null
          },
          evidence: [],
          artifacts: [],
          coverage: { extension_loaded: false, observation_seconds: 0, observations: {} },
          limitations: [],
          errors: [
            {
              code: 'INTERNAL_ERROR',
              message: err.message || String(err),
              operation: 'workbench_run',
              resource: job.request.sample_path,
              scope: 'operation',
              retryable: false,
              details: {}
            }
          ]
        };
      }

      job.ended_at = formatIsoWithOffset();
      job.state = 'finished';
      job.status = result.status;

      const env = (result.data && result.data.environment) || {};
      const meta = {
        id: job.run_id,
        job_id: job.job_id,
        agent_run_id: result.run_id,
        created_at: job.created_at,
        started_at: job.started_at,
        ended_at: job.ended_at,
        duration_ms: result.duration_ms,
        status: result.status,
        summary: result.summary,
        sample_label: job.sample_label,
        sample_path: job.request.sample_path.replace(/\\/g, '/'),
        sample_sha256: job.request.sample_sha256,
        preset_id: job.preset_id,
        note: job.note,
        scenario_id: job.request.scenario_id,
        extension: {
          name: env.extension_name || job.sample_label,
          version: env.extension_version || null,
          manifest_version: env.manifest_version || null,
          id: env.extension_id || null,
          network_mode: env.network_mode || (job.request.scenario_args && job.request.scenario_args.network_mode) || 'block_external',
          popup_open_method: env.popup_open_method || null
        },
        kpi: summarizeRunResult(result)
      };

      fs.writeFileSync(path.join(job.run_dir, 'result.json'), JSON.stringify(result, null, 2), 'utf8');
      fs.writeFileSync(path.join(job.run_dir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');

      this.activeJobId = null;
      this._emit('job_finished', {
        job_id: job.job_id,
        run_id: job.run_id,
        status: result.status,
        meta
      });
    }
  }

  listRuns() {
    if (!fs.existsSync(this.runsDir)) return [];
    const entries = fs.readdirSync(this.runsDir, { withFileTypes: true });
    const items = [];
    for (const ent of entries) {
      if (!ent.isDirectory() || !isValidRunId(ent.name)) continue;
      const metaPath = path.join(this.runsDir, ent.name, 'meta.json');
      if (!fs.existsSync(metaPath)) continue;
      try {
        items.push(JSON.parse(fs.readFileSync(metaPath, 'utf8')));
      } catch (_) {}
    }
    return items.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  }

  getRun(runId) {
    if (!isValidRunId(runId)) return null;
    const runDir = path.join(this.runsDir, runId);
    const metaPath = path.join(runDir, 'meta.json');
    const reqPath = path.join(runDir, 'request.json');
    const resPath = path.join(runDir, 'result.json');
    if (!fs.existsSync(resPath)) return null;
    try {
      const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf8')) : { id: runId };
      const request = fs.existsSync(reqPath) ? JSON.parse(fs.readFileSync(reqPath, 'utf8')) : null;
      const result = JSON.parse(fs.readFileSync(resPath, 'utf8'));
      return { meta, request, result };
    } catch (_) {
      return null;
    }
  }

  deleteRun(runId) {
    if (!isValidRunId(runId)) return false;
    if (this.activeJobId === runId) {
      throw new Error('正在运行中的任务请先取消后再删除');
    }
    const runDir = path.join(this.runsDir, runId);
    if (!fs.existsSync(runDir)) return false;
    fs.rmSync(runDir, { recursive: true, force: true });
    this.jobs.delete(runId);
    return true;
  }

  readRunJsonl(runId, kind = 'runtime') {
    if (!isValidRunId(runId)) return null;
    const fileName = kind === 'network' ? 'network_log.jsonl' : 'runtime_events.jsonl';
    const target = path.join(this.runsDir, runId, 'artifacts', fileName);
    if (!fs.existsSync(target)) return null;
    const lines = fs.readFileSync(target, 'utf8').split(/\r?\n/).filter((l) => l.trim());
    return lines.map((l) => {
      try {
        return JSON.parse(l);
      } catch (_) {
        return { raw: l };
      }
    });
  }

  resolveRunArtifact(runId, artifactId) {
    const bundle = this.getRun(runId);
    if (!bundle || !bundle.result || !Array.isArray(bundle.result.artifacts)) return null;
    const art = bundle.result.artifacts.find((a) => a.artifact_id === artifactId);
    if (!art || !art.path) return null;
    const runDir = path.resolve(this.runsDir, runId);
    const absArt = path.resolve(art.path);
    if (absArt !== runDir && !absArt.startsWith(runDir + path.sep)) {
      return null;
    }
    if (!fs.existsSync(absArt) || !fs.statSync(absArt).isFile()) return null;
    return { artifact: art, absPath: absArt };
  }

  renderRunOfflineHtml(runId) {
    if (!isValidRunId(runId)) return null;
    const runDir = path.join(this.runsDir, runId);
    const rawReportPath = path.join(runDir, 'artifacts', 'raw_report_v2.json');
    if (!fs.existsSync(rawReportPath)) return null;
    const report = JSON.parse(fs.readFileSync(rawReportPath, 'utf8'));
    const screenshotsDir = path.join(runDir, 'artifacts', 'screenshots');
    return renderSingleReportHtml(report, { screenshotsDir });
  }
}

module.exports = {
  TaskManager,
  isValidRunId
};
