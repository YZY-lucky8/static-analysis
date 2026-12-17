import { api } from './api.js';
import { createSchemaForm } from './schema-form.js';
import { PANELS } from './panels/index.js';
import { escapeHtml, fmtDuration, fmtTime, statusClass } from './utils.js';
import { SCENARIO_ZH, OBSERVATION_ZH, OBS_SHORT_ZH, STAGE_ZH } from './glossary-zh.js';

const state = {
  capabilities: null,
  samples: [],
  presets: [],
  runs: [],
  inspectInfo: null,
  activeJobId: null,
  activeRunBundle: null,
  activePanelId: PANELS[0].id
};

const els = {
  capBadge: document.getElementById('cap-badge'),
  queueBadge: document.getElementById('queue-badge'),
  btnShutdown: document.getElementById('btn-shutdown'),
  sampleSelect: document.getElementById('sample-select'),
  samplePathInput: document.getElementById('sample-path-input'),
  btnInspect: document.getElementById('btn-inspect'),
  dropzone: document.getElementById('dropzone'),
  fileUpload: document.getElementById('file-upload'),
  btnPickFile: document.getElementById('btn-pick-file'),
  inspectBox: document.getElementById('inspect-box'),
  presetSelect: document.getElementById('preset-select'),
  presetDesc: document.getElementById('preset-desc'),
  btnSavePreset: document.getElementById('btn-save-preset'),
  btnDelPreset: document.getElementById('btn-del-preset'),
  scenarioSelect: document.getElementById('scenario-select'),
  scenarioDesc: document.getElementById('scenario-desc'),
  timeoutInput: document.getElementById('timeout-input'),
  schemaFormHost: document.getElementById('schema-form-host'),
  observationsHost: document.getElementById('observations-host'),
  runNoteInput: document.getElementById('run-note-input'),
  btnRun: document.getElementById('btn-run'),
  btnCancel: document.getElementById('btn-cancel'),
  runsCount: document.getElementById('runs-count'),
  runsSearch: document.getElementById('runs-search'),
  runsList: document.getElementById('runs-list'),
  toastBar: document.getElementById('toast-bar'),
  liveBanner: document.getElementById('live-banner'),
  liveTitle: document.getElementById('live-title'),
  liveStage: document.getElementById('live-stage'),
  liveMessage: document.getElementById('live-message'),
  liveSteps: document.getElementById('live-steps'),
  btnBannerCancel: document.getElementById('btn-banner-cancel'),
  panelTabs: document.getElementById('panel-tabs'),
  panelHost: document.getElementById('panel-host'),
  imgModal: document.getElementById('img-modal'),
  imgModalTitle: document.getElementById('img-modal-title'),
  imgModalSrc: document.getElementById('img-modal-src'),
  imgModalClose: document.getElementById('img-modal-close'),
  presetModal: document.getElementById('preset-modal'),
  newPresetName: document.getElementById('new-preset-name'),
  newPresetDesc: document.getElementById('new-preset-desc'),
  btnPresetCancel: document.getElementById('btn-preset-cancel'),
  btnPresetConfirm: document.getElementById('btn-preset-confirm')
};

const schemaForm = createSchemaForm(els.schemaFormHost);
let toastTimer = null;

function toast(msg) {
  els.toastBar.textContent = msg;
  els.toastBar.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toastBar.hidden = true;
  }, 3600);
}

function getScenarioDef(scenarioId) {
  if (!state.capabilities) return null;
  return (state.capabilities.scenarios || []).find((s) => s.scenario_id === scenarioId) || null;
}

function getContextHints() {
  const s = state.inspectInfo && state.inspectInfo.summary;
  if (!s) return { htmlPages: [] };
  const pages = Array.from(new Set([s.popup, s.optionsPage, ...(s.htmlPages || [])].filter(Boolean)));
  return { htmlPages: pages };
}

function renderScenarioForm(initialArgs = {}) {
  const scen = getScenarioDef(els.scenarioSelect.value);
  els.scenarioDesc.textContent = scen ? scen.description : '';
  schemaForm.render(scen ? scen.parameters_schema : null, initialArgs, getContextHints());
}

function renderObservations(selectedKeys = []) {
  if (!state.capabilities) return;
  const obs = state.capabilities.observations || {};
  const set = new Set(selectedKeys);
  els.observationsHost.innerHTML = Object.entries(obs).map(([k, info]) => {
    const unsupported = !info.supported;
    const checked = set.has(k);
    const shortZh = OBS_SHORT_ZH[k] || '';
    const fullTip = [OBSERVATION_ZH[k], ...(info.limitations || [])].filter(Boolean).join('；');
    return `
      <label class="obs-item ${unsupported ? 'obs-unsupported' : ''}" title="${escapeHtml(fullTip)}">
        <input type="checkbox" data-obs-key="${escapeHtml(k)}" ${checked ? 'checked' : ''} />
        <code>${escapeHtml(k)}</code>
        ${shortZh ? `<span class="zh-hint">（${escapeHtml(shortZh)}）</span>` : ''}
        ${unsupported ? '<span class="small">[未支持]</span>' : ''}
      </label>
    `;
  }).join('');
}

function getSelectedObservations() {
  const checked = [];
  for (const inp of els.observationsHost.querySelectorAll('input[type="checkbox"]:checked')) {
    checked.push(inp.dataset.obsKey);
  }
  return checked;
}

function applyPresetById(presetId) {
  const p = state.presets.find((x) => x.id === presetId) || state.presets[0];
  if (!p) return;
  els.presetSelect.value = p.id;
  els.btnDelPreset.hidden = Boolean(p.builtin);
  els.presetDesc.innerHTML = `
    <div>${escapeHtml(p.description || '')}</div>
    <div class="mt-4 row-actions" style="flex-wrap:wrap;">
      ${(p.tags || []).map((t) => `<span class="tag-chip">${escapeHtml(t)}</span>`).join('')}
    </div>
  `;
  els.scenarioSelect.value = p.scenario_id;
  els.timeoutInput.value = String(p.timeout_seconds || 90);
  renderScenarioForm(p.scenario_args || {});
  renderObservations(p.requested_observations || []);
}

function applyPatch(patch) {
  if (!patch || typeof patch !== 'object') return;
  if (patch.preset_id && state.presets.some((p) => p.id === patch.preset_id)) {
    applyPresetById(patch.preset_id);
  }
  if (patch.scenario_id && getScenarioDef(patch.scenario_id)) {
    const prevVals = schemaForm.getValues();
    els.scenarioSelect.value = patch.scenario_id;
    renderScenarioForm({ ...prevVals, ...(patch.scenario_args || {}) });
  } else if (patch.scenario_args) {
    const merged = { ...schemaForm.getValues(), ...patch.scenario_args };
    schemaForm.setValues(merged);
  }
  if (Array.isArray(patch.requested_observations)) {
    renderObservations(patch.requested_observations);
  }
  toast('已将该预检建议一键填入下方差异化配置');
}

function renderInspectBox() {
  if (!state.inspectInfo) {
    els.inspectBox.innerHTML = '<div class="muted small">选择样本后将自动解析 Manifest 并生成差异化测试建议</div>';
    return;
  }
  if (state.inspectInfo.error) {
    els.inspectBox.innerHTML = `<div class="status-pill blocked">预检失败</div><div class="small mt-4" style="color:var(--red);">${escapeHtml(state.inspectInfo.error)}</div>`;
    return;
  }
  const { summary, recommendations } = state.inspectInfo;
  els.inspectBox.innerHTML = `
    <div class="inspect-meta">
      <strong style="font-size:13px;">${escapeHtml(summary.name)}</strong>
      <span class="tag-chip">v${escapeHtml(summary.version)}</span>
      <span class="tag-chip">MV${escapeHtml(summary.manifestVersion)}</span>
      <span class="tag-chip">${escapeHtml(summary.sampleFormat)}</span>
      <span class="tag-chip">BG: ${escapeHtml(summary.backgroundType)}</span>
    </div>
    <div class="small muted">
      Permissions (${summary.permissions.length}): <span class="mono">${escapeHtml(summary.permissions.join(', ') || '无')}</span><br/>
      Popup: <code>${escapeHtml(summary.popup || '无')}</code> · Options: <code>${escapeHtml(summary.optionsPage || '无')}</code> · ContentScripts: <strong>${summary.contentScriptCount}</strong>
    </div>
    ${recommendations.length > 0 ? `
      <div class="rec-list">
        ${recommendations.map((r, idx) => `
          <div class="rec-item ${r.level === 'warn' ? 'warn' : ''}">
            <div class="rec-head">
              <span>${escapeHtml(r.title)}</span>
              ${r.suggestedPatch ? `<button type="button" class="btn btn-sm btn-ghost rec-apply-btn" data-rec-idx="${idx}">一键应用建议</button>` : ''}
            </div>
            <div class="rec-reason">${escapeHtml(r.reason)}</div>
          </div>
        `).join('')}
      </div>
    ` : '<div class="muted small mt-6">未发现特殊前置门槛，可直接使用“标准安全套件”运行</div>'}
  `;

  for (const btn of els.inspectBox.querySelectorAll('.rec-apply-btn')) {
    btn.addEventListener('click', () => {
      const rec = recommendations[Number(btn.dataset.recIdx)];
      if (rec && rec.suggestedPatch) applyPatch(rec.suggestedPatch);
    });
  }
}

async function runInspect(samplePath) {
  const p = (samplePath || '').trim();
  if (!p) {
    state.inspectInfo = null;
    renderInspectBox();
    return;
  }
  els.inspectBox.innerHTML = '<div class="muted small">正在解包/解析 manifest.json ...</div>';
  try {
    state.inspectInfo = await api.inspectSample(p);
  } catch (err) {
    state.inspectInfo = { error: err.message };
  }
  renderInspectBox();
  // 刷新参数表单中 page 字段的 datalist 提示
  renderScenarioForm(schemaForm.getValues());
}

function renderRunsList() {
  const q = els.runsSearch.value.trim().toLowerCase();
  const list = state.runs.filter((r) => {
    if (!q) return true;
    const hay = `${r.sample_label || ''} ${r.status || ''} ${r.preset_id || ''} ${r.note || ''} ${r.extension && r.extension.name || ''}`.toLowerCase();
    return hay.includes(q);
  });
  els.runsCount.textContent = String(state.runs.length);
  if (list.length === 0) {
    els.runsList.innerHTML = '<div class="muted small">暂无匹配的历史运行记录</div>';
    return;
  }
  const activeRunId = state.activeRunBundle && state.activeRunBundle.meta && state.activeRunBundle.meta.id;
  els.runsList.innerHTML = list.map((r) => {
    const k = r.kpi || {};
    return `
      <div class="run-card ${r.id === activeRunId ? 'active' : ''}" data-run-id="${escapeHtml(r.id)}">
        <div class="run-card-top">
          <div class="run-name" title="${escapeHtml(r.sample_label)}">${escapeHtml((r.extension && r.extension.name) || r.sample_label)}</div>
          <span class="status-pill ${statusClass(r.status)}">${escapeHtml(r.status)}</span>
        </div>
        <div class="run-sub">
          <span>${escapeHtml(r.scenario_id)} · ${escapeHtml(fmtDuration(r.duration_ms))}</span>
          <span>${escapeHtml(fmtTime(r.created_at))}</span>
        </div>
        <div class="run-badges">
          <span class="tag-chip">证据 ${k.evidenceCount || 0}</span>
          ${k.networkBlocked > 0 ? `<span class="tag-chip">阻断 ${k.networkBlocked}</span>` : ''}
          ${k.honeytokenExfils > 0 ? `<span class="status-pill danger">外传 ${k.honeytokenExfils}</span>` : ''}
          ${k.domInjections > 0 ? `<span class="tag-chip">DOM ${k.domInjections}</span>` : ''}
          ${r.note ? `<span class="tag-chip" title="${escapeHtml(r.note)}">备注</span>` : ''}
        </div>
      </div>
    `;
  }).join('');

  for (const card of els.runsList.querySelectorAll('.run-card')) {
    card.addEventListener('click', () => loadAndSelectRun(card.dataset.runId));
  }
}

function createPanelContext() {
  return {
    bundle: state.activeRunBundle,
    toast,
    openImageModal: (url, title) => {
      els.imgModalSrc.src = url;
      els.imgModalTitle.textContent = title || '';
      els.imgModal.hidden = false;
    },
    applyRequestToForm: async (request, presetId, note) => {
      if (request.sample_path) {
        els.samplePathInput.value = request.sample_path;
        await runInspect(request.sample_path);
      }
      if (presetId && state.presets.some((p) => p.id === presetId)) {
        els.presetSelect.value = presetId;
        els.btnDelPreset.hidden = Boolean(state.presets.find((p) => p.id === presetId).builtin);
      }
      els.scenarioSelect.value = request.scenario_id;
      els.timeoutInput.value = String(request.timeout_seconds || 90);
      renderScenarioForm(request.scenario_args || {});
      renderObservations(request.requested_observations || []);
      els.runNoteInput.value = note || '';
      toast('已将该次历史记录的完整参数还原到左侧配置区，可直接微调后再次运行');
    },
    deleteRun: async (runId) => {
      try {
        await api.deleteRun(runId);
        if (state.activeRunBundle && state.activeRunBundle.meta.id === runId) {
          state.activeRunBundle = null;
        }
        await refreshRuns();
        renderWorkspace();
        toast(`已删除记录 ${runId}`);
      } catch (err) {
        toast(`删除失败: ${err.message}`);
      }
    }
  };
}

function renderWorkspace() {
  if (!state.activeRunBundle) {
    els.panelTabs.innerHTML = '';
    els.panelHost.innerHTML = `
      <div class="empty-hero">
        <h3>尚未选择检测结果</h3>
        <p>请在左侧选择一个插件（或拖拽上传 <code>.crx</code> / <code>.zip</code>），查看 Manifest 预检建议后点击 <strong>“开始动态检测”</strong>，或在历史记录中点击已有运行回看详细证据。</p>
      </div>
    `;
    return;
  }

  const ctx = createPanelContext();
  els.panelTabs.innerHTML = PANELS.map((p) => {
    const b = typeof p.badge === 'function' ? p.badge(ctx) : '';
    return `
      <button type="button" class="panel-tab ${p.id === state.activePanelId ? 'active' : ''}" data-panel-id="${escapeHtml(p.id)}">
        <span>${escapeHtml(p.label)}</span>
        ${b !== '' && b !== null && b !== undefined ? `<span class="tab-count">${escapeHtml(b)}</span>` : ''}
      </button>
    `;
  }).join('');

  for (const btn of els.panelTabs.querySelectorAll('.panel-tab')) {
    btn.addEventListener('click', () => {
      state.activePanelId = btn.dataset.panelId;
      renderWorkspace();
    });
  }

  const activePanel = PANELS.find((p) => p.id === state.activePanelId) || PANELS[0];
  activePanel.render(els.panelHost, ctx);
}

async function loadAndSelectRun(runId) {
  try {
    const bundle = await api.getRun(runId);
    state.activeRunBundle = bundle;
    renderRunsList();
    renderWorkspace();
  } catch (err) {
    toast(`加载运行详情失败: ${err.message}`);
  }
}

async function refreshRuns() {
  const res = await api.listRuns();
  state.runs = res.runs || [];
  renderRunsList();
}

function updateLiveBannerFromJobs(jobs) {
  const active = (jobs || []).find((j) => j.state === 'running' || j.state === 'queued' || j.state === 'cancelling');
  if (!active) {
    state.activeJobId = null;
    els.btnRun.disabled = false;
    els.btnCancel.disabled = true;
    els.queueBadge.textContent = '队列空闲';
    els.queueBadge.className = 'status-pill neutral';
    els.liveBanner.hidden = true;
    return;
  }

  state.activeJobId = active.job_id;
  els.btnRun.disabled = true;
  els.btnCancel.disabled = active.state === 'cancelling';
  els.btnBannerCancel.disabled = active.state === 'cancelling';
  els.queueBadge.textContent = `运行中: ${active.sample_label}`;
  els.queueBadge.className = 'status-pill timeout';

  els.liveBanner.hidden = false;
  els.liveTitle.textContent = `${active.sample_label} (${active.scenario_id})`;
  els.liveStage.textContent = active.progress
    ? `${active.progress.stage}${STAGE_ZH[active.progress.stage] ? `（${STAGE_ZH[active.progress.stage]}）` : ''}`
    : `${active.state}${STAGE_ZH[active.state] ? `（${STAGE_ZH[active.state]}）` : ''}`;
  els.liveMessage.textContent = active.progress ? active.progress.message : '任务正在排队等待执行...';
  const hist = active.progress_history || [];
  els.liveSteps.innerHTML = hist.map((h) => `<span class="live-step-chip" title="${escapeHtml(STAGE_ZH[h.stage] || '')}">${escapeHtml(h.stage)}${STAGE_ZH[h.stage] ? `（${escapeHtml(STAGE_ZH[h.stage])}）` : ''}</span>`).join('');
}

async function handleStartRun() {
  const samplePath = els.samplePathInput.value.trim();
  if (!samplePath) {
    toast('请先选择或输入待测样本路径');
    return;
  }
  const obs = getSelectedObservations();
  if (obs.length === 0) {
    toast('请至少勾选一项观测类别 (requested_observations)');
    return;
  }

  const selectedSample = state.samples.find((s) => s.path === samplePath);
  const timeoutSec = Number(els.timeoutInput.value) || 90;

  try {
    const queued = await api.enqueueJob({
      sample_path: samplePath,
      sample_label: (state.inspectInfo && state.inspectInfo.summary && state.inspectInfo.summary.name) || (selectedSample && selectedSample.label) || samplePath.split('/').pop(),
      preset_id: els.presetSelect.value,
      note: els.runNoteInput.value.trim(),
      scenario_id: els.scenarioSelect.value,
      scenario_args: schemaForm.getValues(),
      requested_observations: obs,
      timeout_seconds: timeoutSec
    });
    state.activeJobId = queued.job_id;
    toast(`已启动动态检测任务: ${queued.job_id}`);
    const jobsRes = await api.listJobs();
    updateLiveBannerFromJobs(jobsRes.jobs);
  } catch (err) {
    toast(`启动失败: ${err.message}`);
  }
}

async function handleCancelActive() {
  if (!state.activeJobId) return;
  try {
    await api.cancelJob(state.activeJobId);
    toast('已发送安全取消信号，正在保存截至当前已捕获证据并关闭沙箱...');
  } catch (err) {
    toast(`取消失败: ${err.message}`);
  }
}

async function handleFileUpload(file) {
  if (!file) return;
  try {
    toast(`正在上传 ${file.name} ...`);
    const res = await api.uploadSample(file);
    await refreshSamples(res.sample.path);
    toast(`已上传并载入样本: ${file.name}`);
  } catch (err) {
    toast(`上传失败: ${err.message}`);
  }
}

async function refreshSamples(preferPath = null) {
  const res = await api.listSamples();
  state.samples = res.samples || [];
  els.sampleSelect.innerHTML = state.samples.map((s) => (
    `<option value="${escapeHtml(s.path)}">${escapeHtml(s.label)}</option>`
  )).join('');
  if (preferPath) {
    els.sampleSelect.value = preferPath;
    els.samplePathInput.value = preferPath;
  } else if (state.samples.length > 0 && !els.samplePathInput.value.trim()) {
    els.sampleSelect.value = state.samples[0].path;
    els.samplePathInput.value = state.samples[0].path;
  }
  await runInspect(els.samplePathInput.value);
}

async function refreshPresets(selectId = null) {
  const res = await api.listPresets();
  state.presets = res.presets || [];
  els.presetSelect.innerHTML = state.presets.map((p) => (
    `<option value="${escapeHtml(p.id)}">${p.builtin ? '[内置] ' : '[自定义] '}${escapeHtml(p.name)}</option>`
  )).join('');
  if (selectId && state.presets.some((p) => p.id === selectId)) {
    applyPresetById(selectId);
  } else if (state.presets.length > 0) {
    applyPresetById(state.presets[0].id);
  }
}

async function init() {
  try {
    const caps = await api.getCapabilities();
    state.capabilities = caps;
    els.capBadge.textContent = caps.available
      ? `${caps.schema_version} · Chromium 就绪`
      : `环境不可用: ${caps.unavailable_reason}`;
    els.capBadge.className = `status-pill ${caps.available ? 'success' : 'blocked'}`;

    els.scenarioSelect.innerHTML = (caps.scenarios || []).map((s) => (
      `<option value="${escapeHtml(s.scenario_id)}">${escapeHtml(s.scenario_id)}${SCENARIO_ZH[s.scenario_id] ? `（${escapeHtml(SCENARIO_ZH[s.scenario_id])}）` : ''}</option>`
    )).join('');

    await refreshPresets();
    await refreshSamples();
    await refreshRuns();
    if (state.runs.length > 0) {
      await loadAndSelectRun(state.runs[0].id);
    } else {
      renderWorkspace();
    }

    const jobsRes = await api.listJobs();
    updateLiveBannerFromJobs(jobsRes.jobs);
  } catch (err) {
    els.capBadge.textContent = `初始化失败: ${err.message}`;
    els.capBadge.className = 'status-pill blocked';
  }

  // 事件绑定
  els.sampleSelect.addEventListener('change', () => {
    els.samplePathInput.value = els.sampleSelect.value;
    runInspect(els.samplePathInput.value);
  });
  els.btnInspect.addEventListener('click', () => runInspect(els.samplePathInput.value));
  els.btnPickFile.addEventListener('click', () => els.fileUpload.click());
  els.fileUpload.addEventListener('change', () => {
    if (els.fileUpload.files && els.fileUpload.files[0]) {
      handleFileUpload(els.fileUpload.files[0]);
      els.fileUpload.value = '';
    }
  });
  els.dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    els.dropzone.classList.add('drag-over');
  });
  els.dropzone.addEventListener('dragleave', () => els.dropzone.classList.remove('drag-over'));
  els.dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    els.dropzone.classList.remove('drag-over');
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
      handleFileUpload(e.dataTransfer.files[0]);
    }
  });

  els.presetSelect.addEventListener('change', () => applyPresetById(els.presetSelect.value));
  els.scenarioSelect.addEventListener('change', () => renderScenarioForm({}));
  els.btnRun.addEventListener('click', handleStartRun);
  els.btnCancel.addEventListener('click', handleCancelActive);
  els.btnBannerCancel.addEventListener('click', handleCancelActive);
  els.btnShutdown.addEventListener('click', async () => {
    if (state.activeJobId && !window.confirm('当前仍有任务正在运行，确认立刻取消并停止工作台后台服务吗？')) {
      return;
    }
    els.btnShutdown.disabled = true;
    els.btnRun.disabled = true;
    try {
      await api.shutdownServer();
      els.capBadge.textContent = '服务已停止（可关闭本页面）';
      els.capBadge.className = 'status-pill warn';
      els.queueBadge.textContent = '已离线';
      els.queueBadge.className = 'status-pill neutral';
      toast('本地工作台后台服务已安全停止，可以直接关闭浏览器标签页。');
    } catch (err) {
      els.btnShutdown.disabled = false;
      toast(`停止服务失败: ${err.message}`);
    }
  });
  els.runsSearch.addEventListener('input', renderRunsList);

  // 保存自定义预设模态框
  els.btnSavePreset.addEventListener('click', () => {
    els.newPresetName.value = '';
    els.newPresetDesc.value = '';
    els.presetModal.hidden = false;
  });
  els.btnPresetCancel.addEventListener('click', () => {
    els.presetModal.hidden = true;
  });
  els.btnPresetConfirm.addEventListener('click', async () => {
    const name = els.newPresetName.value.trim();
    if (!name) {
      toast('请输入预设名称');
      return;
    }
    try {
      const saved = await api.savePreset({
        name,
        description: els.newPresetDesc.value.trim(),
        timeout_seconds: Number(els.timeoutInput.value) || 90,
        scenario_id: els.scenarioSelect.value,
        scenario_args: schemaForm.getValues(),
        requested_observations: getSelectedObservations()
      });
      els.presetModal.hidden = true;
      await refreshPresets(saved.preset.id);
      toast(`已保存自定义预设: ${saved.preset.name}`);
    } catch (err) {
      toast(`保存预设失败: ${err.message}`);
    }
  });
  els.btnDelPreset.addEventListener('click', async () => {
    const id = els.presetSelect.value;
    try {
      await api.deletePreset(id);
      await refreshPresets();
      toast('已删除自定义预设');
    } catch (err) {
      toast(`删除失败: ${err.message}`);
    }
  });

  // 截图模态框关闭
  els.imgModalClose.addEventListener('click', () => {
    els.imgModal.hidden = true;
  });
  els.imgModal.addEventListener('click', (e) => {
    if (e.target === els.imgModal) els.imgModal.hidden = true;
  });

  // SSE 实时任务状态联动
  api.connectEvents({
    connected: (d) => updateLiveBannerFromJobs(d.jobs || []),
    job_updated: async () => {
      const res = await api.listJobs().catch(() => ({ jobs: [] }));
      updateLiveBannerFromJobs(res.jobs);
    },
    progress: (ev) => {
      if (state.activeJobId && ev.job_id === state.activeJobId) {
        els.liveBanner.hidden = false;
        els.liveStage.textContent = `${ev.stage}${STAGE_ZH[ev.stage] ? `（${STAGE_ZH[ev.stage]}）` : ''}`;
        els.liveMessage.textContent = ev.message;
        const chip = document.createElement('span');
        chip.className = 'live-step-chip';
        chip.title = STAGE_ZH[ev.stage] || '';
        chip.textContent = STAGE_ZH[ev.stage] ? `${ev.stage}（${STAGE_ZH[ev.stage]}）` : ev.stage;
        els.liveSteps.appendChild(chip);
      }
    },
    job_finished: async (ev) => {
      const jobsRes = await api.listJobs().catch(() => ({ jobs: [] }));
      updateLiveBannerFromJobs(jobsRes.jobs);
      await refreshRuns();
      if (ev && ev.run_id) {
        await loadAndSelectRun(ev.run_id);
        toast(`任务完成: ${ev.status}`);
      }
    }
  });
}

init();
