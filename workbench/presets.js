'use strict';

/**
 * 区别化检测预设注册表（扩展插槽 #2）
 *
 * 内置预设 + 用户通过工作台“另存为预设”保存的自定义策略（持久化在 workbench-data/custom-presets.json）。
 */

const fs = require('fs');
const path = require('path');

const BUILTIN_PRESETS = [
  {
    id: 'standard-safe',
    name: '标准安全套件（默认）',
    description: '执行 install -> page_load -> interaction -> popup 完整套件，开启 block_external 外网阻断与关键步截图，适合 80% 常规扩展直接取证。',
    builtin: true,
    tags: ['通用', '断网安全'],
    timeout_seconds: 90,
    scenario_id: 'default_suite',
    scenario_args: {
      network_mode: 'block_external',
      with_json_page: false,
      with_reload: false,
      extra_wait_seconds: 0,
      screenshots: true
    },
    requested_observations: [
      'network',
      'websocket',
      'dom_injection',
      'unsolicited_tab',
      'honeytoken_exfil',
      'storage_snapshot',
      'alarms',
      'fingerprint_api',
      'page_metrics',
      'console',
      'runtime_error'
    ]
  },
  {
    id: 'json-page-suite',
    name: 'JSON / 数据页增强类',
    description: '在标准套件基础上自动附加 application/json 诱饵响应页（json_page），适配 JSON Formatter 等依赖内容类型的扩展。',
    builtin: true,
    tags: ['JSON', '页面内容增强'],
    timeout_seconds: 90,
    scenario_id: 'default_suite',
    scenario_args: {
      network_mode: 'block_external',
      with_json_page: true,
      with_reload: false,
      extra_wait_seconds: 0,
      screenshots: true
    },
    requested_observations: [
      'network',
      'dom_injection',
      'page_metrics',
      'fingerprint_api',
      'honeytoken_exfil',
      'console'
    ]
  },
  {
    id: 'popup-targeted',
    name: '弹窗 / 选项页定向交互',
    description: '直接聚焦扩展弹窗（或指定的 options.html 等内部页面），可填写特定表单选择器并点击提交，验证高交互门槛扩展。',
    builtin: true,
    tags: ['Popup', 'Options', '表单交互'],
    timeout_seconds: 60,
    scenario_id: 'popup_interact',
    scenario_args: {
      network_mode: 'block_external',
      extra_wait_seconds: 0,
      screenshots: true
    },
    requested_observations: [
      'network',
      'websocket',
      'honeytoken_exfil',
      'storage_snapshot',
      'console',
      'runtime_error'
    ]
  },
  {
    id: 'deep-persistence',
    name: '延时观察 + 重启持久化',
    description: '主要场景完成后额外静默观察 5 秒，随后复用同一 profile 重启浏览器（reload）观测延时定时任务与重启激活行为。',
    builtin: true,
    tags: ['延时触发', 'Reload 持久化'],
    timeout_seconds: 120,
    scenario_id: 'default_suite',
    scenario_args: {
      network_mode: 'block_external',
      with_json_page: false,
      with_reload: true,
      extra_wait_seconds: 5,
      screenshots: true
    },
    requested_observations: [
      'network',
      'websocket',
      'dom_injection',
      'unsolicited_tab',
      'honeytoken_exfil',
      'storage_snapshot',
      'alarms',
      'fingerprint_api',
      'page_metrics',
      'console',
      'runtime_error'
    ]
  },
  {
    id: 'observe-network',
    name: '外网放行观测（谨慎）',
    description: '关闭外网阻断（observe_only）放行真实外网请求，用于复查依赖远端配置才能触发后续行为的样本（注意潜在外泄风险）。',
    builtin: true,
    tags: ['联网深测', '谨慎'],
    timeout_seconds: 90,
    scenario_id: 'default_suite',
    scenario_args: {
      network_mode: 'observe_only',
      with_json_page: false,
      with_reload: false,
      extra_wait_seconds: 0,
      screenshots: true
    },
    requested_observations: [
      'network',
      'websocket',
      'dom_injection',
      'unsolicited_tab',
      'honeytoken_exfil',
      'storage_snapshot',
      'alarms',
      'fingerprint_api',
      'page_metrics',
      'console',
      'runtime_error'
    ]
  }
];

function readCustomPresets(filePath) {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(raw) ? raw.filter((p) => p && typeof p.id === 'string' && !p.builtin) : [];
  } catch (_) {
    return [];
  }
}

function writeCustomPresets(filePath, presets) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(presets, null, 2), 'utf8');
}

function createPresetStore(dataDir) {
  const filePath = path.join(dataDir, 'custom-presets.json');
  const builtinIds = new Set(BUILTIN_PRESETS.map((p) => p.id));

  function listPresets() {
    const custom = readCustomPresets(filePath).map((p) => ({ ...p, builtin: false }));
    return [...BUILTIN_PRESETS, ...custom];
  }

  function saveCustomPreset(input) {
    if (!input || typeof input.name !== 'string' || !input.name.trim()) {
      throw new Error('预设名称 (name) 不能为空');
    }
    if (typeof input.scenario_id !== 'string' || !input.scenario_id.trim()) {
      throw new Error('预设必须指定 scenario_id');
    }

    const customList = readCustomPresets(filePath);
    let id = typeof input.id === 'string' ? input.id.trim().replace(/[^a-zA-Z0-9_-]/g, '-') : '';
    if (!id || builtinIds.has(id)) {
      id = `custom-${Date.now()}`;
    }

    const preset = {
      id,
      name: input.name.trim(),
      description: typeof input.description === 'string' && input.description.trim()
        ? input.description.trim()
        : `自定义场景配置 (${input.scenario_id})`,
      builtin: false,
      tags: Array.isArray(input.tags) && input.tags.length > 0
        ? input.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 6)
        : ['自定义'],
      timeout_seconds:
        typeof input.timeout_seconds === 'number' && input.timeout_seconds > 0 && input.timeout_seconds <= 300
          ? input.timeout_seconds
          : 90,
      scenario_id: input.scenario_id,
      scenario_args: input.scenario_args && typeof input.scenario_args === 'object' ? input.scenario_args : {},
      requested_observations: Array.isArray(input.requested_observations) && input.requested_observations.length > 0
        ? input.requested_observations
        : BUILTIN_PRESETS[0].requested_observations.slice()
    };

    const existingIdx = customList.findIndex((p) => p.id === id);
    if (existingIdx !== -1) customList[existingIdx] = preset;
    else customList.push(preset);

    writeCustomPresets(filePath, customList);
    return preset;
  }

  function deleteCustomPreset(id) {
    if (!id || builtinIds.has(id)) {
      throw new Error('内置预设不允许删除');
    }
    const customList = readCustomPresets(filePath);
    const next = customList.filter((p) => p.id !== id);
    if (next.length === customList.length) {
      return false;
    }
    writeCustomPresets(filePath, next);
    return true;
  }

  return {
    listPresets,
    saveCustomPreset,
    deleteCustomPreset
  };
}

module.exports = {
  BUILTIN_PRESETS,
  createPresetStore
};
