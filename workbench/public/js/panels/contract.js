import { escapeHtml, fmtBytes, statusClass } from '../utils.js';
import { COV_STATUS_ZH, ARTIFACT_KIND_ZH, ERROR_CODE_ZH } from '../glossary-zh.js';

export const contractPanel = {
  id: 'contract',
  label: 'agent-tools/1.0 契约与覆盖率',
  badge: (ctx) => {
    const errs = (ctx.bundle && ctx.bundle.result && ctx.bundle.result.errors) || [];
    return errs.length > 0 ? `${errs.length} err` : '';
  },
  render(container, ctx) {
    const { meta, request, result } = ctx.bundle;
    const cov = result.coverage || {};
    const obsMap = cov.observations || {};
    const verification = (result.data && result.data.verification) || {};
    const artifacts = result.artifacts || [];
    const errors = result.errors || [];
    const limitations = result.limitations || [];
    const runId = meta.id;

    container.innerHTML = `
      <h3 style="margin:0 0 8px;font-size:14px;">观测覆盖率 <code>coverage.observations</code>（第 5.4 节 · 给主控看的覆盖结果）</h3>
      <div class="muted small">
        extension_loaded=<strong>${escapeHtml(String(cov.extension_loaded))}</strong> ·
        observation_seconds=<strong>${escapeHtml(String(cov.observation_seconds))}s</strong> ·
        stop_reason=<code>${escapeHtml(result.data && result.data.stop_reason)}</code> ·
        cleanup_status=<span class="status-pill ${statusClass(result.data && result.data.cleanup_status)}">${escapeHtml(result.data && result.data.cleanup_status)}</span>
      </div>
      <table class="data-table">
        <thead><tr><th>观测类别</th><th>状态 (5态)</th><th>事件数</th><th>原因说明</th></tr></thead>
        <tbody>
          ${Object.entries(obsMap).map(([k, v]) => `
            <tr>
              <td><code>${escapeHtml(k)}</code></td>
              <td>
                <span class="status-pill ${statusClass(v.status)}">${escapeHtml(v.status)}</span>${COV_STATUS_ZH[v.status] ? `<span class="zh-inline">（${escapeHtml(COV_STATUS_ZH[v.status])}）</span>` : ''}
              </td>
              <td>${escapeHtml(v.event_count)}</td>
              <td class="small muted">${escapeHtml(v.reason || '-')}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>

      <h3 style="margin:18px 0 6px;font-size:14px;">样本哈希核验 <code>data.verification</code></h3>
      <div class="inspect-box small">
        <div>已核验文件 (checked): <strong>${escapeHtml(String(verification.checked))}</strong> · 目标类型: <code>${escapeHtml(verification.target || '-')}</code> · 一致性: <strong>${escapeHtml(String(verification.matches_sample_sha256))}</strong></div>
        <div class="mono mt-4">request.sample_sha256: ${escapeHtml(result.sample_sha256)}</div>
        ${verification.computed_sha256 ? `<div class="mono">computed_sha256: ${escapeHtml(verification.computed_sha256)}</div>` : ''}
        <div class="muted mt-4">${escapeHtml(verification.note || '')}</div>
      </div>

      ${errors.length > 0 ? `
        <h3 style="margin:18px 0 6px;font-size:14px;">错误记录 <code>errors[]</code> (${errors.length})</h3>
        <table class="data-table">
          <thead><tr><th>错误码</th><th>操作</th><th>范围</th><th>对象</th><th>说明</th></tr></thead>
          <tbody>
            ${errors.map((e) => `
              <tr>
                <td>
                  <span class="status-pill blocked">${escapeHtml(e.code)}</span>${ERROR_CODE_ZH[e.code] ? `<span class="zh-inline">（${escapeHtml(ERROR_CODE_ZH[e.code])}）</span>` : ''}
                </td>
                <td><code>${escapeHtml(e.operation)}</code></td>
                <td>${escapeHtml(e.scope)}</td>
                <td class="mono small">${escapeHtml(e.resource || '-')}</td>
                <td class="small">${escapeHtml(e.message)}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      ` : ''}

      <h3 style="margin:18px 0 6px;font-size:14px;">原始产物清单 <code>artifacts[]</code> (${artifacts.length})</h3>
      <table class="data-table">
        <thead><tr><th>Artifact ID</th><th>类型</th><th>大小</th><th>SHA-256</th><th>读取</th></tr></thead>
        <tbody>
          ${artifacts.map((a) => `
            <tr>
              <td class="mono small">${escapeHtml(a.artifact_id)}</td>
              <td>
                <code>${escapeHtml(a.kind)}</code>${ARTIFACT_KIND_ZH[a.kind] ? `<span class="zh-inline">（${escapeHtml(ARTIFACT_KIND_ZH[a.kind])}）</span>` : ''}
              </td>
              <td class="small">${escapeHtml(fmtBytes(a.size_bytes))}</td>
              <td class="mono small">${escapeHtml(String(a.sha256).slice(0, 16))}...</td>
              <td><a class="link-btn small" href="/api/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(a.artifact_id)}" target="_blank" rel="noopener">查看/下载</a></td>
            </tr>
          `).join('')}
        </tbody>
      </table>

      <h3 style="margin:18px 0 6px;font-size:14px;">已知限制声明 <code>limitations[]</code></h3>
      <ul class="small muted" style="padding-left:18px;margin:4px 0;">
        ${limitations.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}
      </ul>

      <details class="mt-12">
        <summary class="section-toggle">查看 / 复制原始 request.json</summary>
        <div class="mt-6">
          <button type="button" class="btn btn-sm btn-ghost" id="btn-copy-req">复制 request.json</button>
        </div>
        <pre class="code-block">${escapeHtml(JSON.stringify(request, null, 2))}</pre>
      </details>

      <details class="mt-10">
        <summary class="section-toggle">查看 / 复制完整 result.json (agent-tools/1.0)</summary>
        <div class="mt-6">
          <button type="button" class="btn btn-sm btn-ghost" id="btn-copy-res">复制 result.json</button>
        </div>
        <pre class="code-block">${escapeHtml(JSON.stringify(result, null, 2))}</pre>
      </details>
    `;

    container.querySelector('#btn-copy-req').addEventListener('click', () => {
      navigator.clipboard.writeText(JSON.stringify(request, null, 2)).then(() => ctx.toast('已复制 request.json'));
    });
    container.querySelector('#btn-copy-res').addEventListener('click', () => {
      navigator.clipboard.writeText(JSON.stringify(result, null, 2)).then(() => ctx.toast('已复制 result.json'));
    });
  }
};
