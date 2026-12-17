import { escapeHtml, fmtDuration, fmtBytes, statusClass, fmtTime } from '../utils.js';
import { RUN_STATUS_ZH, ACTION_TYPE_ZH, ACTION_STATUS_ZH } from '../glossary-zh.js';

export const overviewPanel = {
  id: 'overview',
  label: '概览与截图证据',
  badge: (ctx) => {
    const ev = (ctx.bundle && ctx.bundle.result && ctx.bundle.result.evidence) || [];
    return ev.length;
  },
  render(container, ctx) {
    const { meta, request, result } = ctx.bundle;
    const data = result.data || {};
    const env = data.environment || {};
    const findings = data.findings || {};
    const actions = Array.isArray(data.actions) ? data.actions : [];
    const screenshots = (result.artifacts || []).filter((a) => a.kind === 'screenshot');
    const netStats = findings.networkRequests || {};
    const blockedCount = netStats.blocked || 0;
    const exfils = findings.sensitiveDataExfiltrations || [];
    const doms = findings.domInjections || [];
    const tabs = findings.unsolicitedTabs || [];
    const fps = (findings.fingerprintCalls && findings.fingerprintCalls.total) || 0;
    const alarms = findings.alarmsRegistered || [];
    const ws = findings.webSockets || [];

    const runId = meta.id;

    container.innerHTML = `
      <div class="overview-header">
        <div>
          <div class="row-actions" style="flex-wrap:wrap;">
            <span class="status-pill ${statusClass(result.status)}">${escapeHtml(result.status.toUpperCase())}</span>
            ${RUN_STATUS_ZH[result.status] ? `<span class="zh-inline">（${escapeHtml(RUN_STATUS_ZH[result.status])}）</span>` : ''}
            <h2 style="margin:0;font-size:17px;">${escapeHtml(env.extension_name || meta.sample_label || '未命名扩展')}</h2>
            ${env.extension_version ? `<span class="tag-chip">v${escapeHtml(env.extension_version)}</span>` : ''}
            ${env.manifest_version ? `<span class="tag-chip">MV${escapeHtml(env.manifest_version)}</span>` : ''}
          </div>
          <div class="muted small mt-4">${escapeHtml(result.summary || '')}</div>
          <div class="muted small mt-4 mono">
            run=${escapeHtml(runId)} · 场景=${escapeHtml(data.scenario_id || '-')} · 加载=${escapeHtml(env.load_method || '-')} · 弹窗=${escapeHtml(env.popup_open_method || '-')} · 网络=${escapeHtml(env.network_mode || '-')} · 耗时=${escapeHtml(fmtDuration(result.duration_ms))}
          </div>
          ${meta.note ? `<div class="mt-6"><span class="tag-chip">备注</span> <span class="small">${escapeHtml(meta.note)}</span></div>` : ''}
        </div>
        <div class="row-actions" style="flex-wrap:wrap;">
          <button id="btn-rerun-config" class="btn btn-sm btn-primary" type="button">基于本次参数微调复跑</button>
          <a class="btn btn-sm btn-ghost" href="/api/runs/${encodeURIComponent(runId)}/export-html" target="_blank" rel="noopener">导出离线 HTML</a>
          <button id="btn-delete-run" class="btn btn-sm btn-danger-ghost" type="button">删除记录</button>
        </div>
      </div>

      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-val">${(result.evidence || []).length}</div>
          <div class="kpi-label">运行证据总数</div>
        </div>
        <div class="kpi-card ${blockedCount > 0 ? 'warn' : ''}">
          <div class="kpi-val">${netStats.total || 0} / ${blockedCount}</div>
          <div class="kpi-label">网络请求 / 阻断外联</div>
        </div>
        <div class="kpi-card ${exfils.length > 0 ? 'danger' : ''}">
          <div class="kpi-val">${exfils.length}</div>
          <div class="kpi-label">敏感诱饵外传（假账号/Cookie）</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-val">${doms.length}</div>
          <div class="kpi-label">DOM / 样式注入节点</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-val">${fps}</div>
          <div class="kpi-label">T07 指纹 API（Canvas/WebGL/Audio）</div>
        </div>
        <div class="kpi-card ${tabs.length > 0 ? 'warn' : ''}">
          <div class="kpi-val">${tabs.length} / ${alarms.length}</div>
          <div class="kpi-label">主动新开页 / 定时任务</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-val">${ws.length}</div>
          <div class="kpi-label">WebSocket 连接</div>
        </div>
      </div>

      ${exfils.length > 0 ? `
        <div class="card mt-10" style="background:#fff8f8;border-color:#fecaca;">
          <div class="card-head"><h2>高危信号：敏感诱饵外传命中 (${exfils.length})</h2></div>
          <table class="data-table">
            <thead><tr><th>场景</th><th>诱饵类型</th><th>编码</th><th>位置</th><th>来源</th><th>目标 URL</th></tr></thead>
            <tbody>
              ${exfils.map((x) => `
                <tr>
                  <td>${escapeHtml(x.scenario)}</td>
                  <td><span class="status-pill danger">${escapeHtml(x.tokenType)}</span></td>
                  <td><code>${escapeHtml(x.encoding)}</code></td>
                  <td><code>${escapeHtml(x.location)}</code></td>
                  <td>${escapeHtml(x.source)}</td>
                  <td class="mono small" style="word-break:break-all;">${escapeHtml(x.url)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      ` : ''}

      <h3 style="margin:16px 0 6px;font-size:14px;">关键步只读截图 (${screenshots.length})</h3>
      ${screenshots.length === 0 ? '<div class="muted small">本次运行未保存截图（或在中途失败前尚未到达截图步骤）</div>' : `
        <div class="shot-grid">
          ${screenshots.map((s) => `
            <div class="shot-card" data-shot-url="/api/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(s.artifact_id)}" data-shot-title="${escapeHtml(s.path.split('/').pop())}">
              <img src="/api/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(s.artifact_id)}" alt="${escapeHtml(s.artifact_id)}" loading="lazy" />
              <div class="shot-cap">
                <div class="mono small"><strong>${escapeHtml(s.path.split('/').pop())}</strong></div>
                <div class="muted small">${escapeHtml(fmtBytes(s.size_bytes))}</div>
              </div>
            </div>
          `).join('')}
        </div>
      `}

      <h3 style="margin:18px 0 6px;font-size:14px;">实际操作执行轨迹 <code>actions[]</code> (${actions.length})</h3>
      ${actions.length === 0 ? '<div class="muted small">无执行操作记录</div>' : `
        <table class="data-table">
          <thead><tr><th>ID</th><th>操作类型</th><th>状态</th><th>参数</th><th>时间</th><th>错误/说明</th></tr></thead>
          <tbody>
            ${actions.map((a) => `
              <tr>
                <td class="mono small">${escapeHtml(a.action_id)}</td>
                <td>
                  <code>${escapeHtml(a.type)}</code>${ACTION_TYPE_ZH[a.type] ? `<span class="zh-inline">（${escapeHtml(ACTION_TYPE_ZH[a.type])}）</span>` : ''}
                </td>
                <td>
                  <span class="status-pill ${statusClass(a.status)}">${escapeHtml(a.status)}</span>${ACTION_STATUS_ZH[a.status] ? `<span class="zh-inline">（${escapeHtml(ACTION_STATUS_ZH[a.status])}）</span>` : ''}
                </td>
                <td class="mono small" style="max-width:260px;word-break:break-all;">${escapeHtml(JSON.stringify(a.parameters || {}))}</td>
                <td class="small muted">${escapeHtml(fmtTime(a.timestamp))}</td>
                <td class="small" style="color:var(--red);">${a.error ? escapeHtml(`[${a.error.code}] ${a.error.message}`) : '-'}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      `}
    `;

    container.querySelector('#btn-rerun-config').addEventListener('click', () => {
      if (request) ctx.applyRequestToForm(request, meta.preset_id, meta.note);
    });
    container.querySelector('#btn-delete-run').addEventListener('click', () => {
      ctx.deleteRun(runId);
    });
    for (const card of container.querySelectorAll('.shot-card')) {
      card.addEventListener('click', () => {
        ctx.openImageModal(card.dataset.shotUrl, card.dataset.shotTitle);
      });
    }
  }
};
