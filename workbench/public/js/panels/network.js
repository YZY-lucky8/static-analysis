import { api } from '../api.js';
import { escapeHtml, statusClass, fmtTime } from '../utils.js';
import { EVENT_TYPE_ZH, OUTCOME_ZH } from '../glossary-zh.js';

export const networkPanel = {
  id: 'network',
  label: '网络与运行事件流',
  badge: (ctx) => {
    const f = ctx.bundle && ctx.bundle.result && ctx.bundle.result.data && ctx.bundle.result.data.findings;
    return f && f.networkRequests ? f.networkRequests.total : '';
  },
  async render(container, ctx) {
    const runId = ctx.bundle.meta.id;
    container.innerHTML = '<div class="muted small">正在从原始 JSONL 日志加载明细...</div>';

    let runtimeRecords = [];
    let networkRecords = [];
    try {
      const [rt, net] = await Promise.all([
        api.getRunJsonl(runId, 'runtime').catch(() => ({ records: [] })),
        api.getRunJsonl(runId, 'network').catch(() => ({ records: [] }))
      ]);
      runtimeRecords = rt.records || [];
      networkRecords = net.records || [];
    } catch (err) {
      container.innerHTML = `<div class="status-pill blocked">读取日志失败: ${escapeHtml(err.message)}</div>`;
      return;
    }

    let activeFilter = 'all';
    let searchKeyword = '';

    container.innerHTML = `
      <div class="row-inline" style="justify-content:space-between;flex-wrap:wrap;margin-bottom:8px;">
        <div class="small muted">共 <strong>${runtimeRecords.length}</strong> 条运行时原始事件（其中网络/WS 记录 <strong>${networkRecords.length}</strong> 条）</div>
        <input id="net-search" class="input input-sm" type="text" placeholder="按 URL / 域名 / 方法 / 载荷搜索..." />
      </div>
      <div id="net-filters" class="filter-pills">
        <button type="button" class="pill-btn active" data-f="all">全部 (${runtimeRecords.length})</button>
        <button type="button" class="pill-btn" data-f="blocked">已阻断外联</button>
        <button type="button" class="pill-btn" data-f="exfil">诱饵外传命中</button>
        <button type="button" class="pill-btn" data-f="network">全部网络/WS</button>
        <button type="button" class="pill-btn" data-f="dom">DOM/样式注入</button>
        <button type="button" class="pill-btn" data-f="fp">T07 指纹</button>
        <button type="button" class="pill-btn" data-f="console">Console / 异常</button>
      </div>
      <div id="net-list"></div>
    `;

    const listEl = container.querySelector('#net-list');
    const searchEl = container.querySelector('#net-search');

    function matchesFilter(rec) {
      const ev = rec.event || '';
      const d = rec.data || {};
      if (activeFilter === 'blocked') {
        if (!d.blocked_by_policy && d.outcome !== 'blocked') return false;
      } else if (activeFilter === 'exfil') {
        if (ev !== 'sensitive_data_exfiltration') return false;
      } else if (activeFilter === 'network') {
        if (ev !== 'network_request' && ev !== 'network_request_failed' && !ev.startsWith('websocket_')) return false;
      } else if (activeFilter === 'dom') {
        if (ev !== 'dom_injection') return false;
      } else if (activeFilter === 'fp') {
        if (ev !== 'fingerprint_api_call') return false;
      } else if (activeFilter === 'console') {
        if (ev !== 'console' && ev !== 'page_error') return false;
      }
      if (searchKeyword) {
        const hay = `${rec.claim || ''} ${rec.url || ''} ${ev} ${JSON.stringify(d)}`.toLowerCase();
        if (!hay.includes(searchKeyword)) return false;
      }
      return true;
    }

    function paintList() {
      const filtered = runtimeRecords.filter(matchesFilter);
      if (filtered.length === 0) {
        listEl.innerHTML = '<div class="muted small" style="padding:16px 0;">当前筛选条件下无匹配事件</div>';
        return;
      }
      listEl.innerHTML = filtered.slice(0, 300).map((rec) => {
        const d = rec.data || {};
        let cls = '';
        if (rec.event === 'sensitive_data_exfiltration') cls = 'ev-exfil';
        else if (d.blocked_by_policy || d.outcome === 'blocked') cls = 'ev-blocked';
        else if (rec.event === 'dom_injection') cls = 'ev-dom';

        const outcomeBadge = d.outcome
          ? `<span class="status-pill ${statusClass(d.outcome === 'blocked' ? 'warn' : d.outcome === 'failed' ? 'danger' : 'info')}">${escapeHtml(d.outcome)}</span>${OUTCOME_ZH[d.outcome] ? `<span class="zh-hint">（${escapeHtml(OUTCOME_ZH[d.outcome])}）</span>` : ''}`
          : '';
        return `
          <div class="ev-card ${cls}">
            <div class="row-actions" style="flex-wrap:wrap;">
              <span class="mono small muted">${escapeHtml(rec.record_id)}</span>
              <span class="tag-chip">${escapeHtml(rec.scenario || '-')}</span>
              <span class="tag-chip">${escapeHtml(rec.source || '-')}</span>
              <code>${escapeHtml(rec.event)}</code>${EVENT_TYPE_ZH[rec.event] ? `<span class="zh-hint">（${escapeHtml(EVENT_TYPE_ZH[rec.event])}）</span>` : ''}
              ${outcomeBadge}
              <span class="small muted">${escapeHtml(fmtTime(rec.timestamp))}</span>
            </div>
            <div class="mt-4 small" style="word-break:break-all;">${escapeHtml(rec.claim || '')}</div>
            <details class="mt-4">
              <summary class="small" style="cursor:pointer;color:var(--primary);">展开原始结构化字段</summary>
              <pre>${escapeHtml(JSON.stringify(rec, null, 2))}</pre>
            </details>
          </div>
        `;
      }).join('');
      if (filtered.length > 300) {
        listEl.insertAdjacentHTML('beforeend', `<div class="muted small">已截断展示前 300 条（共 ${filtered.length} 条）</div>`);
      }
    }

    for (const btn of container.querySelectorAll('#net-filters .pill-btn')) {
      btn.addEventListener('click', () => {
        activeFilter = btn.dataset.f;
        for (const b of container.querySelectorAll('#net-filters .pill-btn')) {
          b.classList.toggle('active', b === btn);
        }
        paintList();
      });
    }
    searchEl.addEventListener('input', () => {
      searchKeyword = searchEl.value.trim().toLowerCase();
      paintList();
    });

    paintList();
  }
};
