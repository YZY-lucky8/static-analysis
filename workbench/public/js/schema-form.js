import { escapeHtml } from './utils.js';
import { ARG_ZH, ENUM_ZH } from './glossary-zh.js';

/**
 * JSON Schema 通用动态表单渲染器（扩展插槽 #1）
 * 直接消费 capabilities.scenarios[].parameters_schema，零前端硬编码参数列表。
 */
export function createSchemaForm(container) {
  let currentSchema = { type: 'object', properties: {} };
  let currentHints = { htmlPages: [] };
  const fieldBindings = [];

  function render(schema, values = {}, hints = {}) {
    currentSchema = schema || { type: 'object', properties: {} };
    currentHints = hints || { htmlPages: [] };
    fieldBindings.length = 0;
    container.innerHTML = '';

    const props = currentSchema.properties || {};
    const entries = Object.entries(props);
    if (entries.length === 0) {
      container.innerHTML = '<div class="muted small">当前场景无需额外参数</div>';
      return;
    }

    for (const [key, prop] of entries) {
      const wrap = document.createElement('div');
      wrap.className = 'sf-field';
      const val = values[key];
      const argHint = ARG_ZH[key] ? `<span class="zh-inline">（${escapeHtml(ARG_ZH[key])}）</span>` : '';

      if (Array.isArray(prop.enum)) {
        wrap.innerHTML = `
          <label class="field-label" title="${escapeHtml(prop.description || '')}"><code>${escapeHtml(key)}</code>${argHint}</label>
          <select class="input" data-sf-key="${escapeHtml(key)}">
            ${prop.enum.map((opt) => `<option value="${escapeHtml(opt)}">${escapeHtml(ENUM_ZH[opt] || opt)}</option>`).join('')}
          </select>
        `;
        const sel = wrap.querySelector('select');
        if (val !== undefined && prop.enum.includes(val)) sel.value = val;
        fieldBindings.push({
          key,
          type: 'enum',
          get: () => sel.value,
          set: (v) => {
            if (v !== undefined && prop.enum.includes(v)) sel.value = v;
          }
        });
      } else if (prop.type === 'boolean') {
        const defaultBool = key === 'screenshots' || key === 'scroll';
        const checked = typeof val === 'boolean' ? val : defaultBool;
        wrap.innerHTML = `
          <label class="sf-check" title="${escapeHtml(prop.description || '')}">
            <input type="checkbox" data-sf-key="${escapeHtml(key)}" ${checked ? 'checked' : ''} />
            <span><code>${escapeHtml(key)}</code>${argHint || (prop.description ? ` <span class="zh-inline">（${escapeHtml(prop.description)}）</span>` : '')}</span>
          </label>
        `;
        const chk = wrap.querySelector('input');
        fieldBindings.push({
          key,
          type: 'boolean',
          get: () => Boolean(chk.checked),
          set: (v) => {
            chk.checked = typeof v === 'boolean' ? v : defaultBool;
          }
        });
      } else if (prop.type === 'number' || prop.type === 'integer') {
        const minAttr = typeof prop.minimum === 'number' ? `min="${prop.minimum}"` : '';
        const maxAttr = typeof prop.maximum === 'number' ? `max="${prop.maximum}"` : '';
        wrap.innerHTML = `
          <label class="field-label"><code>${escapeHtml(key)}</code>${argHint}</label>
          <input class="input" type="number" data-sf-key="${escapeHtml(key)}" ${minAttr} ${maxAttr} placeholder="留空表示默认" />
          ${prop.description ? `<div class="muted small">${escapeHtml(prop.description)}</div>` : ''}
        `;
        const inp = wrap.querySelector('input');
        if (typeof val === 'number') inp.value = String(val);
        fieldBindings.push({
          key,
          type: 'number',
          get: () => {
            const raw = inp.value.trim();
            if (!raw) return undefined;
            const n = Number(raw);
            return Number.isFinite(n) ? n : undefined;
          },
          set: (v) => {
            inp.value = typeof v === 'number' ? String(v) : '';
          }
        });
      } else if (prop.type === 'array') {
        wrap.innerHTML = `
          <label class="field-label"><code>${escapeHtml(key)}</code>${argHint}</label>
          <textarea class="input mono" rows="2" data-sf-key="${escapeHtml(key)}" placeholder="每行一项或逗号分隔 · ${escapeHtml(prop.description || '')}"></textarea>
        `;
        const ta = wrap.querySelector('textarea');
        if (Array.isArray(val)) ta.value = val.join('\n');
        fieldBindings.push({
          key,
          type: 'array',
          get: () => {
            const items = ta.value
              .split(/[\r\n,]+/)
              .map((s) => s.trim())
              .filter(Boolean);
            return items.length > 0 ? items : undefined;
          },
          set: (v) => {
            ta.value = Array.isArray(v) ? v.join('\n') : '';
          }
        });
      } else if (prop.type === 'object') {
        wrap.innerHTML = `
          <div class="row-inline" style="justify-content:space-between;">
            <label class="field-label" style="margin:0;"><code>${escapeHtml(key)}</code>${argHint}</label>
            <button type="button" class="btn btn-sm btn-ghost sf-kv-add">+ 添加</button>
          </div>
          <div class="sf-kv-list"></div>
          ${prop.description ? `<div class="muted small">${escapeHtml(prop.description)}</div>` : ''}
        `;
        const listEl = wrap.querySelector('.sf-kv-list');
        const addBtn = wrap.querySelector('.sf-kv-add');
        const addRow = (k = '', v = '') => {
          const row = document.createElement('div');
          row.className = 'sf-kv-row';
          row.innerHTML = `
            <input class="input mono sf-kv-k" type="text" placeholder="CSS 选择器" value="${escapeHtml(k)}" />
            <input class="input sf-kv-v" type="text" placeholder="填充值" value="${escapeHtml(v)}" />
            <button type="button" class="btn btn-sm btn-danger-ghost sf-kv-del">×</button>
          `;
          row.querySelector('.sf-kv-del').addEventListener('click', () => row.remove());
          listEl.appendChild(row);
        };
        addBtn.addEventListener('click', () => addRow('', ''));
        if (val && typeof val === 'object' && !Array.isArray(val)) {
          for (const [rk, rv] of Object.entries(val)) addRow(rk, rv);
        }
        fieldBindings.push({
          key,
          type: 'object',
          get: () => {
            const out = {};
            for (const row of listEl.querySelectorAll('.sf-kv-row')) {
              const rk = row.querySelector('.sf-kv-k').value.trim();
              const rv = row.querySelector('.sf-kv-v').value;
              if (rk) out[rk] = rv;
            }
            return Object.keys(out).length > 0 ? out : undefined;
          },
          set: (v) => {
            listEl.innerHTML = '';
            if (v && typeof v === 'object' && !Array.isArray(v)) {
              for (const [rk, rv] of Object.entries(v)) addRow(rk, rv);
            }
          }
        });
      } else {
        const listId = key === 'page' && Array.isArray(currentHints.htmlPages) && currentHints.htmlPages.length > 0
          ? `dl-${key}-${Math.random().toString(36).slice(2, 7)}`
          : '';
        wrap.innerHTML = `
          <label class="field-label"><code>${escapeHtml(key)}</code>${argHint}</label>
          <input class="input mono" type="text" data-sf-key="${escapeHtml(key)}" ${listId ? `list="${listId}"` : ''} placeholder="${escapeHtml(prop.description || '')}" />
          ${listId ? `<datalist id="${listId}">${currentHints.htmlPages.map((p) => `<option value="${escapeHtml(p)}"></option>`).join('')}</datalist>` : ''}
        `;
        const inp = wrap.querySelector('input');
        if (typeof val === 'string') inp.value = val;
        fieldBindings.push({
          key,
          type: 'string',
          get: () => {
            const v = inp.value.trim();
            return v ? v : undefined;
          },
          set: (v) => {
            inp.value = typeof v === 'string' ? v : '';
          }
        });
      }

      container.appendChild(wrap);
    }
  }

  function getValues() {
    const out = {};
    for (const b of fieldBindings) {
      const val = b.get();
      if (val !== undefined) out[b.key] = val;
    }
    return out;
  }

  function setValues(values = {}) {
    for (const b of fieldBindings) {
      b.set(values[b.key]);
    }
  }

  return { render, getValues, setValues };
}
