'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { chromium } = require('playwright');

const { runAnalysis, formatIsoWithOffset, makeErrorObj } = require('./scenarios');
const {
  MAX_POST_DATA_CHARS,
  MAX_RESPONSE_BODY_CHARS,
  MAX_WS_PAYLOAD_CHARS
} = require('./cdp-observer');

const SCHEMA_VERSION = 'agent-tools/1.0';
const TOOL_NAME = 'dynamic.analyze';
const TOOL_VERSION = '0.3.0';

const MAX_PACKAGE_BYTES = 200 * 1024 * 1024;
const MAX_TIMEOUT_SECONDS = 300;
const CLEANUP_TIMEOUT_SECONDS = 15;

function toPosixPath(p) {
  return typeof p === 'string' ? p.replace(/\\/g, '/') : p;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return { sha256: hash.digest('hex'), sizeBytes: buf.length };
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function isValidHttpUrl(str) {
  if (typeof str !== 'string' || !str.trim()) return false;
  try {
    const u = new URL(str);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

const SCENARIO_DEFS = [
  {
    scenario_id: 'default_suite',
    description: '执行标准多阶段动态实验（install -> page_load -> 可选 json_page -> interaction -> popup -> 可选 reload），适合通用扩展自动化行为取证',
    parameters_schema: {
      type: 'object',
      properties: {
        target_url: {
          type: 'string',
          description: '可选自定义 http(s) 测试页 URL；不传时使用内置本地诱饵测试页'
        },
        with_json_page: {
          type: 'boolean',
          description: '是否额外打开 application/json 响应诱饵页（触发 JSON 格式化等扩展）'
        },
        network_mode: {
          type: 'string',
          enum: ['block_external', 'observe_only'],
          description: '网络策略，默认 block_external 阻断非本地回环外联并记为 blocked'
        },
        allow_hosts: {
          type: 'array',
          items: { type: 'string' },
          description: '在 block_external 模式下额外放行的域名白名单（例如 ["example.com"]）'
        },
        extra_wait_seconds: {
          type: 'number',
          minimum: 0,
          maximum: 30,
          description: '主要场景结束后额外静默观察的秒数（0~30），用于捕获延时触发行为'
        },
        with_reload: {
          type: 'boolean',
          description: '是否在场景结束后复用同一 profile 重启浏览器观测持久化行为（reload）'
        },
        screenshots: {
          type: 'boolean',
          description: '是否在关键步骤保存只读 PNG 截图，默认 true'
        }
      },
      required: [],
      additionalProperties: false
    }
  },
  {
    scenario_id: 'page_visit',
    description: '加载扩展后访问指定页面（或默认诱饵页），并按参数执行输入填充、元素点击与滚动操作',
    parameters_schema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: '要访问的 http(s) 页面 URL；不传时使用内置本地诱饵页'
        },
        fill_inputs: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'CSS 选择器到填充文本的键值对映射'
        },
        click_selectors: {
          type: 'array',
          items: { type: 'string' },
          description: '按顺序尝试点击的元素 CSS 选择器列表'
        },
        scroll: {
          type: 'boolean',
          description: '是否在页面交互后模拟鼠标滚轮与滚动，默认 true'
        },
        network_mode: {
          type: 'string',
          enum: ['block_external', 'observe_only'],
          description: '网络策略，默认 block_external'
        },
        allow_hosts: {
          type: 'array',
          items: { type: 'string' },
          description: '在 block_external 模式下额外放行的域名白名单（例如 ["example.com"]）'
        },
        extra_wait_seconds: {
          type: 'number',
          minimum: 0,
          maximum: 30,
          description: '主要场景结束后额外静默观察的秒数（0~30），用于捕获延时触发行为'
        },
        screenshots: {
          type: 'boolean',
          description: '是否保存截图，默认 true'
        }
      },
      required: [],
      additionalProperties: false
    }
  },
  {
    scenario_id: 'popup_interact',
    description: '加载扩展并准备活动标签页上下文，随后打开 manifest 声明的 default_popup（优先真实工具栏 chrome.action.openPopup）或指定扩展页面执行输入与点击交互',
    parameters_schema: {
      type: 'object',
      properties: {
        target_url: {
          type: 'string',
          description: '可选前置活动页 http(s) URL（用于给 chrome.action.openPopup 提供活动标签页上下文）'
        },
        page: {
          type: 'string',
          description: '可选扩展内相对页面路径，例如 popup.html；省略则使用 manifest 声明的 default_popup'
        },
        input_selector: {
          type: 'string',
          description: '可选弹窗内输入框 CSS 选择器'
        },
        test_value: {
          type: 'string',
          description: '可选填写到 input_selector 的测试值'
        },
        submit_selector: {
          type: 'string',
          description: '可选弹窗内提交或按钮 CSS 选择器；省略且未指定 input_selector 时自动探测最多 5 个可见控件'
        },
        network_mode: {
          type: 'string',
          enum: ['block_external', 'observe_only'],
          description: '网络策略，默认 block_external'
        },
        allow_hosts: {
          type: 'array',
          items: { type: 'string' },
          description: '在 block_external 模式下额外放行的域名白名单（例如 ["example.com"]）'
        },
        extra_wait_seconds: {
          type: 'number',
          minimum: 0,
          maximum: 30,
          description: '主要场景结束后额外静默观察的秒数（0~30），用于捕获延时触发行为'
        },
        screenshots: {
          type: 'boolean',
          description: '是否保存截图，默认 true'
        }
      },
      required: [],
      additionalProperties: false
    }
  }
];

const OBSERVATION_CAPS = {
  network: {
    supported: true,
    limitations: [
      '默认 block_external 模式阻断所有非本地回环及非 allowHosts 外网连接并记为 blocked',
      'Service Worker 发起的请求缺少 CDP initiator 调用栈（initiator 字段为 null）'
    ]
  },
  websocket: {
    supported: true,
    limitations: [
      '捕获网页与 direct-url 弹窗内发起的 WebSocket 握手与消息帧（载荷上限 4096 字符），暂未单独挂载 Service Worker 内 WebSocket 会话'
    ]
  },
  dom_injection: {
    supported: true,
    limitations: [
      '通过外部只读 MutationObserver 监控扩展向非扩展网页注入的 DOM、样式表（style/link）与 <html> data-* 属性改写，单页上限 200 条'
    ]
  },
  unsolicited_tab: {
    supported: true,
    limitations: []
  },
  honeytoken_exfil: {
    supported: true,
    limitations: [
      '基于内置诱饵凭证（假邮箱/假密码/假 Cookie/假 JWT/JSON 诱饵）的明文与 URL/Base64 解码扫描，无法解密 AES/RSA 强加密载荷'
    ]
  },
  storage_snapshot: {
    supported: true,
    limitations: [
      '仅在 install 后及运行结束节点读取 chrome.storage.local 只读快照（单键序列化超 512 字符截断）；仅当检测到活动 Service Worker 时可采集'
    ]
  },
  alarms: {
    supported: true,
    limitations: [
      '仅在 install 后及运行结束节点读取 chrome.alarms.getAll() 只读快照；需存在活动 Service Worker'
    ]
  },
  fingerprint_api: {
    supported: true,
    limitations: [
      '覆盖主世界 Canvas/WebGL/Audio 指纹 API 及扩展隔离世界异步/交互调用；隔离世界注入第 0 毫秒的同步顶层调用可能早于 CDP 注入而漏捕，单页上限 100 条'
    ]
  },
  page_metrics: {
    supported: true,
    limitations: []
  },
  console: {
    supported: true,
    limitations: []
  },
  runtime_error: {
    supported: true,
    limitations: []
  },
  runtime_message: {
    supported: false,
    limitations: [
      '当前采用外部无侵入 CDP 观测，未在扩展内部 Hook chrome.runtime.sendMessage / onMessage 消息体'
    ]
  },
  storage_write: {
    supported: false,
    limitations: [
      '当前仅提供 storage_snapshot 阶段性只读键快照，未 Hook 单次 chrome.storage.*.set 写入调用'
    ]
  }
};

/**
 * 能力查询接口（agent-tools/1.0 第 3 节）
 */
function getCapabilities() {
  const issues = [];
  const nodeMajor = Number(String(process.versions.node || '0').split('.')[0]);
  if (!Number.isFinite(nodeMajor) || nodeMajor < 18) {
    issues.push(`Node.js 版本过低（当前 ${process.version}，需要 >= v18）`);
  }

  let execPath = '';
  try {
    execPath = chromium.executablePath();
    if (!execPath || !fs.existsSync(execPath)) {
      issues.push(`未找到 Playwright Chromium 可执行文件: ${execPath || '(empty)'}`);
    }
  } catch (err) {
    issues.push(`无法定位 Playwright Chromium: ${err.message}`);
  }

  const available = issues.length === 0;

  return {
    schema_version: SCHEMA_VERSION,
    tool_name: TOOL_NAME,
    tool_version: TOOL_VERSION,
    available,
    unavailable_reason: available ? null : issues.join('; '),
    input_formats: ['crx', 'zip', 'directory'],
    operations: ['get_capabilities', 'run_dynamic'],
    execution_mode: 'sync',
    limits: {
      max_crx_files: 10000,
      max_unpacked_bytes: MAX_PACKAGE_BYTES,
      max_post_data_chars: MAX_POST_DATA_CHARS,
      max_response_body_chars: MAX_RESPONSE_BODY_CHARS,
      max_ws_payload_chars: MAX_WS_PAYLOAD_CHARS,
      max_dom_mutations_per_page: 200,
      max_fingerprint_events_per_page: 100,
      max_popup_auto_clicks: 5,
      max_timeout_seconds: MAX_TIMEOUT_SECONDS,
      cleanup_timeout_seconds: CLEANUP_TIMEOUT_SECONDS,
      units: {
        max_crx_files: 'files',
        max_unpacked_bytes: 'bytes (200 MiB)',
        max_post_data_chars: 'chars',
        max_response_body_chars: 'chars',
        max_ws_payload_chars: 'chars',
        max_dom_mutations_per_page: 'events',
        max_fingerprint_events_per_page: 'events',
        max_popup_auto_clicks: 'clicks',
        max_timeout_seconds: 'seconds',
        cleanup_timeout_seconds: 'seconds'
      }
    },
    limitations: [
      '以未打包目录或解包后加载方式运行：chrome.runtime.onInstalled(reason="update") 与 onStartup 不会触发',
      '默认以有头模式 (headless=false) 启动独立临时 profile 运行扩展；若环境无图形界面需外部虚拟显示支持',
      '默认开启 block_external 网络策略（拦截非回环外网连接），无法观测需要真实外网响应驱动的后继载荷',
      '未实现 chrome.runtime.sendMessage 内容 Hook (runtime_message=false) 与逐次 storage_write Hook (storage_write=false)',
      '仅做被动诱饵外传解码检测（URL/Base64/明文），无法解开强加密后外传的载荷'
    ],
    scenarios: SCENARIO_DEFS,
    observations: OBSERVATION_CAPS
  };
}

/**
 * 严格校验 Scenario 参数（禁止静默忽略未知参数或非法类型）
 */
function validateScenarioArgs(scenarioDef, rawArgs) {
  if (!isPlainObject(rawArgs)) {
    return makeErrorObj({
      code: 'INVALID_ARGUMENTS',
      message: 'scenario_args 必须是 JSON 对象',
      operation: 'validate_request',
      resource: 'scenario_args'
    });
  }

  const schema = scenarioDef.parameters_schema;
  const props = schema.properties || {};
  for (const key of Object.keys(rawArgs)) {
    if (!Object.prototype.hasOwnProperty.call(props, key)) {
      return makeErrorObj({
        code: 'INVALID_ARGUMENTS',
        message: `场景 "${scenarioDef.scenario_id}" 不支持参数 "${key}"`,
        operation: 'validate_request',
        resource: `scenario_args.${key}`,
        details: { allowed_keys: Object.keys(props) }
      });
    }
  }

  for (const reqKey of schema.required || []) {
    if (rawArgs[reqKey] === undefined || rawArgs[reqKey] === null || rawArgs[reqKey] === '') {
      return makeErrorObj({
        code: 'INVALID_ARGUMENTS',
        message: `场景 "${scenarioDef.scenario_id}" 缺少必填参数 "${reqKey}"`,
        operation: 'validate_request',
        resource: `scenario_args.${reqKey}`
      });
    }
  }

  const checkBool = (k) => {
    if (rawArgs[k] !== undefined && typeof rawArgs[k] !== 'boolean') {
      return makeErrorObj({
        code: 'INVALID_ARGUMENTS',
        message: `scenario_args.${k} 必须为 boolean`,
        operation: 'validate_request',
        resource: `scenario_args.${k}`
      });
    }
    return null;
  };
  const checkNetworkMode = () => {
    if (
      rawArgs.network_mode !== undefined &&
      rawArgs.network_mode !== 'block_external' &&
      rawArgs.network_mode !== 'observe_only'
    ) {
      return makeErrorObj({
        code: 'INVALID_ARGUMENTS',
        message: 'scenario_args.network_mode 只允许 "block_external" 或 "observe_only"',
        operation: 'validate_request',
        resource: 'scenario_args.network_mode'
      });
    }
    return null;
  };

  let err = checkBool('screenshots') || checkNetworkMode();
  if (err) return err;

  if (rawArgs.allow_hosts !== undefined) {
    if (
      !Array.isArray(rawArgs.allow_hosts) ||
      rawArgs.allow_hosts.some((h) => typeof h !== 'string' || !/^[a-zA-Z0-9.-]+$/.test(h.trim()))
    ) {
      return makeErrorObj({
        code: 'INVALID_ARGUMENTS',
        message: 'scenario_args.allow_hosts 必须是由纯域名组成的字符串数组（例如 ["example.com"]，不含协议与路径）',
        operation: 'validate_request',
        resource: 'scenario_args.allow_hosts'
      });
    }
  }

  if (rawArgs.extra_wait_seconds !== undefined) {
    if (
      typeof rawArgs.extra_wait_seconds !== 'number' ||
      !Number.isFinite(rawArgs.extra_wait_seconds) ||
      rawArgs.extra_wait_seconds < 0 ||
      rawArgs.extra_wait_seconds > 30
    ) {
      return makeErrorObj({
        code: 'INVALID_ARGUMENTS',
        message: 'scenario_args.extra_wait_seconds 必须在 [0, 30] 区间内',
        operation: 'validate_request',
        resource: 'scenario_args.extra_wait_seconds'
      });
    }
  }

  if (scenarioDef.scenario_id === 'default_suite') {
    err = checkBool('with_json_page') || checkBool('with_reload');
    if (err) return err;
    if (rawArgs.target_url !== undefined && !isValidHttpUrl(rawArgs.target_url)) {
      return makeErrorObj({
        code: 'INVALID_ARGUMENTS',
        message: 'scenario_args.target_url 必须是合法的 http:// 或 https:// URL',
        operation: 'validate_request',
        resource: 'scenario_args.target_url'
      });
    }
  } else if (scenarioDef.scenario_id === 'page_visit') {
    err = checkBool('scroll');
    if (err) return err;
    if (rawArgs.url !== undefined && !isValidHttpUrl(rawArgs.url)) {
      return makeErrorObj({
        code: 'INVALID_ARGUMENTS',
        message: 'scenario_args.url 必须是合法的 http:// 或 https:// URL',
        operation: 'validate_request',
        resource: 'scenario_args.url'
      });
    }
    if (rawArgs.fill_inputs !== undefined) {
      if (!isPlainObject(rawArgs.fill_inputs)) {
        return makeErrorObj({
          code: 'INVALID_ARGUMENTS',
          message: 'scenario_args.fill_inputs 必须为 { selector: text } 对象',
          operation: 'validate_request',
          resource: 'scenario_args.fill_inputs'
        });
      }
      for (const [sel, val] of Object.entries(rawArgs.fill_inputs)) {
        if (!sel || typeof val !== 'string') {
          return makeErrorObj({
            code: 'INVALID_ARGUMENTS',
            message: 'scenario_args.fill_inputs 的键和值均必须为字符串',
            operation: 'validate_request',
            resource: 'scenario_args.fill_inputs'
          });
        }
      }
    }
    if (rawArgs.click_selectors !== undefined) {
      if (
        !Array.isArray(rawArgs.click_selectors) ||
        rawArgs.click_selectors.some((s) => typeof s !== 'string' || !s.trim())
      ) {
        return makeErrorObj({
          code: 'INVALID_ARGUMENTS',
          message: 'scenario_args.click_selectors 必须为非空字符串数组',
          operation: 'validate_request',
          resource: 'scenario_args.click_selectors'
        });
      }
    }
  } else if (scenarioDef.scenario_id === 'popup_interact') {
    if (rawArgs.target_url !== undefined && !isValidHttpUrl(rawArgs.target_url)) {
      return makeErrorObj({
        code: 'INVALID_ARGUMENTS',
        message: 'scenario_args.target_url 必须是合法的 http:// 或 https:// URL',
        operation: 'validate_request',
        resource: 'scenario_args.target_url'
      });
    }
    for (const strKey of ['page', 'input_selector', 'test_value', 'submit_selector']) {
      if (rawArgs[strKey] !== undefined && typeof rawArgs[strKey] !== 'string') {
        return makeErrorObj({
          code: 'INVALID_ARGUMENTS',
          message: `scenario_args.${strKey} 必须为字符串`,
          operation: 'validate_request',
          resource: `scenario_args.${strKey}`
        });
      }
    }
    if (rawArgs.page !== undefined) {
      const normalized = rawArgs.page.replace(/\\/g, '/');
      if (!normalized.trim() || normalized.startsWith('/') || normalized.includes('..') || /^[a-zA-Z]:/.test(normalized)) {
        return makeErrorObj({
          code: 'INVALID_ARGUMENTS',
          message: 'scenario_args.page 必须是扩展包内的相对路径，不允许路径穿越或盘符',
          operation: 'validate_request',
          resource: 'scenario_args.page'
        });
      }
    }
  }

  return null;
}

/**
 * 严格校验请求外壳与输入样本
 */
function validateRequest(request, capabilities) {
  const result = {
    valid: false,
    earlyStatus: 'failed',
    errors: [],
    verification: {
      checked: false,
      target: null,
      computed_sha256: null,
      matches_sample_sha256: null,
      note: '校验未通过'
    }
  };

  if (!isPlainObject(request)) {
    result.errors.push(
      makeErrorObj({
        code: 'INVALID_ARGUMENTS',
        message: '请求体必须是 JSON 对象',
        operation: 'validate_request'
      })
    );
    return result;
  }

  const reqStrFields = ['request_id', 'sample_id', 'sample_sha256', 'sample_path', 'output_dir', 'scenario_id'];
  for (const field of reqStrFields) {
    if (typeof request[field] !== 'string' || !request[field].trim()) {
      result.errors.push(
        makeErrorObj({
          code: 'INVALID_ARGUMENTS',
          message: `缺少或非法必填字符串字段 "${field}"`,
          operation: 'validate_request',
          resource: field
        })
      );
      return result;
    }
  }

  if (!/^[a-fA-F0-9]{64}$/.test(request.sample_sha256)) {
    result.errors.push(
      makeErrorObj({
        code: 'INVALID_ARGUMENTS',
        message: 'sample_sha256 必须是 64 位十六进制 SHA-256 字符串',
        operation: 'validate_request',
        resource: 'sample_sha256'
      })
    );
    return result;
  }

  if (!path.isAbsolute(request.sample_path)) {
    result.errors.push(
      makeErrorObj({
        code: 'INVALID_ARGUMENTS',
        message: `sample_path 必须是绝对路径: ${request.sample_path}`,
        operation: 'validate_request',
        resource: request.sample_path
      })
    );
    return result;
  }

  if (!path.isAbsolute(request.output_dir)) {
    result.errors.push(
      makeErrorObj({
        code: 'INVALID_ARGUMENTS',
        message: `output_dir 必须是绝对路径: ${request.output_dir}`,
        operation: 'validate_request',
        resource: request.output_dir
      })
    );
    return result;
  }

  if (
    typeof request.timeout_seconds !== 'number' ||
    !Number.isFinite(request.timeout_seconds) ||
    request.timeout_seconds <= 0 ||
    request.timeout_seconds > MAX_TIMEOUT_SECONDS
  ) {
    result.errors.push(
      makeErrorObj({
        code: 'INVALID_ARGUMENTS',
        message: `timeout_seconds 必须为 (0, ${MAX_TIMEOUT_SECONDS}] 区间内的数字`,
        operation: 'validate_request',
        resource: 'timeout_seconds',
        details: { max_timeout_seconds: MAX_TIMEOUT_SECONDS }
      })
    );
    return result;
  }

  if (!Array.isArray(request.requested_observations) || request.requested_observations.length === 0) {
    result.errors.push(
      makeErrorObj({
        code: 'INVALID_ARGUMENTS',
        message: 'requested_observations 必须是非空字符串数组',
        operation: 'validate_request',
        resource: 'requested_observations'
      })
    );
    return result;
  }
  if (request.requested_observations.some((o) => typeof o !== 'string' || !o.trim())) {
    result.errors.push(
      makeErrorObj({
        code: 'INVALID_ARGUMENTS',
        message: 'requested_observations 各项必须为非空字符串',
        operation: 'validate_request',
        resource: 'requested_observations'
      })
    );
    return result;
  }

  if (!capabilities.available) {
    result.earlyStatus = 'blocked';
    result.errors.push(
      makeErrorObj({
        code: 'ENVIRONMENT_UNAVAILABLE',
        message: capabilities.unavailable_reason || '动态运行环境不可用',
        operation: 'run_dynamic',
        scope: 'tool',
        retryable: false
      })
    );
    return result;
  }

  const scenarioDef = capabilities.scenarios.find((s) => s.scenario_id === request.scenario_id);
  if (!scenarioDef) {
    result.earlyStatus = 'blocked';
    result.errors.push(
      makeErrorObj({
        code: 'UNSUPPORTED_OPERATION',
        message: `不支持的动态测试场景 "${request.scenario_id}"`,
        operation: 'run_dynamic',
        resource: request.scenario_id,
        scope: 'operation',
        details: { supported_scenarios: capabilities.scenarios.map((s) => s.scenario_id) }
      })
    );
    return result;
  }

  const argErr = validateScenarioArgs(scenarioDef, request.scenario_args);
  if (argErr) {
    result.errors.push(argErr);
    return result;
  }

  if (!fs.existsSync(request.sample_path)) {
    result.errors.push(
      makeErrorObj({
        code: 'SAMPLE_NOT_FOUND',
        message: `样本路径不存在: ${request.sample_path}`,
        operation: 'run_dynamic',
        resource: request.sample_path,
        scope: 'resource'
      })
    );
    return result;
  }

  const stat = fs.statSync(request.sample_path);
  if (stat.isDirectory()) {
    result.verification = {
      checked: false,
      target: 'directory',
      computed_sha256: null,
      matches_sample_sha256: null,
      note: '输入为已解包目录，工具不计算目录哈希，仅原样回传调用方提供的 sample_sha256'
    };
  } else if (stat.isFile()) {
    const ext = path.extname(request.sample_path).toLowerCase();
    if (ext !== '.crx' && ext !== '.zip') {
      result.earlyStatus = 'blocked';
      result.errors.push(
        makeErrorObj({
          code: 'UNSUPPORTED_FORMAT',
          message: `不支持的扩展包格式 "${ext || '(无扩展名)'}"，仅支持 .crx、.zip 或已解包目录`,
          operation: 'unpack_package',
          resource: request.sample_path,
          scope: 'resource'
        })
      );
      return result;
    }
    if (stat.size > MAX_PACKAGE_BYTES) {
      result.earlyStatus = 'blocked';
      result.errors.push(
        makeErrorObj({
          code: 'INVALID_ARGUMENTS',
          message: `样本包大小 (${stat.size} B) 超过安全上限 (${MAX_PACKAGE_BYTES} B)`,
          operation: 'unpack_package',
          resource: request.sample_path,
          scope: 'resource'
        })
      );
      return result;
    }

    const { sha256 } = sha256File(request.sample_path);
    const expected = request.sample_sha256.toLowerCase();
    const matches = sha256.toLowerCase() === expected;
    result.verification = {
      checked: true,
      target: 'package_file',
      computed_sha256: sha256,
      matches_sample_sha256: matches,
      note: matches ? '样本包 SHA-256 校验一致' : '样本包实际 SHA-256 与请求 sample_sha256 不一致'
    };
    if (!matches) {
      result.errors.push(
        makeErrorObj({
          code: 'HASH_MISMATCH',
          message: `样本包哈希校验不匹配：期望 ${expected}，实际 ${sha256}`,
          operation: 'verify_sample',
          resource: request.sample_path,
          scope: 'resource',
          details: { expected_sha256: expected, computed_sha256: sha256 }
        })
      );
      return result;
    }
  } else {
    result.earlyStatus = 'blocked';
    result.errors.push(
      makeErrorObj({
        code: 'UNSUPPORTED_FORMAT',
        message: `样本路径既非普通文件也非目录: ${request.sample_path}`,
        operation: 'run_dynamic',
        resource: request.sample_path,
        scope: 'resource'
      })
    );
    return result;
  }

  result.valid = true;
  return result;
}

function mapEventContext(source) {
  switch (source) {
    case 'service-worker':
      return 'service_worker';
    case 'popup':
      return 'extension_popup';
    case 'page':
      return 'web_page';
    case 'page-dom-observer':
      return 'page_dom_observer';
    case 'page-fingerprint-hook':
      return 'page_fingerprint_hook';
    case 'extension-isolated-hook':
      return 'extension_isolated_world';
    case 'honeytoken-detector':
      return 'honeytoken_detector';
    case 'extension-runtime':
      return 'extension_runtime';
    case 'page-metrics':
      return 'page_metrics';
    default:
      return source || 'observer';
  }
}

function isNetworkLikeEvent(ev) {
  return (
    ev.event === 'network_request' ||
    ev.event === 'network_request_failed' ||
    ev.event === 'websocket_created' ||
    ev.event === 'websocket_frame_sent' ||
    ev.event === 'websocket_frame_received'
  );
}

function countEventsForObservation(events, obsKey) {
  switch (obsKey) {
    case 'network':
      return events.filter((e) => e.event === 'network_request' || e.event === 'network_request_failed').length;
    case 'websocket':
      return events.filter((e) => String(e.event || '').startsWith('websocket_')).length;
    case 'dom_injection':
      return events.filter((e) => e.event === 'dom_injection').length;
    case 'unsolicited_tab':
      return events.filter((e) => e.event === 'tab_opened' && e.data && e.data.unsolicited).length;
    case 'honeytoken_exfil':
      return events.filter((e) => e.event === 'sensitive_data_exfiltration').length;
    case 'storage_snapshot':
      return events.filter((e) => e.event === 'storage_snapshot').length;
    case 'alarms':
      return events.filter((e) => e.event === 'alarms_snapshot').length;
    case 'fingerprint_api':
      return events.filter((e) => e.event === 'fingerprint_api_call').length;
    case 'page_metrics':
      return events.filter((e) => e.event === 'page_metrics_snapshot').length;
    case 'console':
      return events.filter((e) => e.event === 'console').length;
    case 'runtime_error':
      return events.filter((e) => e.event === 'page_error').length;
    default:
      return 0;
  }
}

function buildObservationCoverage({ requestedObservations, extensionLoaded, events, collectorStatus, capabilities }) {
  const observations = {};
  for (const obsKey of requestedObservations || []) {
    const cap = capabilities.observations[obsKey];
    if (!cap || !cap.supported) {
      observations[obsKey] = {
        status: 'unsupported',
        event_count: 0,
        reason: (cap && cap.limitations && cap.limitations[0]) || `工具不支持观测类别 "${obsKey}"`
      };
      continue;
    }

    if (!extensionLoaded) {
      observations[obsKey] = {
        status: 'not_attempted',
        event_count: 0,
        reason: '扩展未能成功加载，该观测未实际开始'
      };
      continue;
    }

    const col = collectorStatus && collectorStatus[obsKey] ? collectorStatus[obsKey] : { attempted: false, failed: false, reason: null };
    const cnt = countEventsForObservation(events, obsKey);

    if (col.failed) {
      observations[obsKey] = {
        status: 'failed',
        event_count: cnt,
        reason: col.reason || `观测类别 ${obsKey} 采集时发生异常`
      };
    } else if (cnt > 0) {
      observations[obsKey] = {
        status: 'captured',
        event_count: cnt,
        reason: null
      };
    } else if (!col.attempted) {
      observations[obsKey] = {
        status: 'not_attempted',
        event_count: 0,
        reason: col.reason || `本次运行提前终止或未触发 ${obsKey} 采集阶段`
      };
    } else {
      observations[obsKey] = {
        status: 'no_events',
        event_count: 0,
        reason: `采集正常启动，本次观察窗口内未观察到 ${obsKey} 事件`
      };
    }
  }
  return observations;
}

function normalizeEvidenceData(ev) {
  const d = ev.data || {};
  if (ev.event === 'network_request' || ev.event === 'network_request_failed') {
    return {
      event_type: ev.event,
      request_id: d.requestId || null,
      url: ev.url ?? null,
      method: ev.method ?? null,
      domain: d.domain ?? null,
      resource_type: d.resourceType ?? null,
      headers: d.headers || null,
      post_data: d.postData ?? null,
      outcome: d.outcome || null,
      blocked_by_policy: Boolean(d.blockedByPolicy),
      failure_text: d.failureText ?? null,
      response_status: typeof ev.status === 'number' ? ev.status : null,
      response_headers: d.responseHeaders || null,
      response_body: d.responseBody ?? null,
      initiator: d.initiator || null,
      service_worker_url: d.serviceWorkerUrl ?? null,
      frame_url: d.frameUrl ?? null,
      correlation_id: null,
      truncations: {
        post_data: Boolean(d.postDataTruncated),
        response_body: Boolean(d.responseBodyTruncated)
      }
    };
  }
  if (String(ev.event || '').startsWith('websocket_')) {
    return {
      event_type: ev.event,
      url: ev.url ?? d.url ?? null,
      domain: d.domain ?? null,
      payload: d.payload ?? null,
      initiator: d.initiator || null,
      correlation_id: null,
      truncations: {
        payload: Boolean(d.payloadTruncated)
      }
    };
  }
  return {
    event_type: ev.event,
    scenario: ev.scenario,
    url: ev.url ?? null,
    ...d
  };
}

function persistArtifactsAndEvidence({ outputDir, report, networkMode }) {
  fs.mkdirSync(outputDir, { recursive: true });
  const artifacts = [];
  const rawEvents = Array.isArray(report && report.evidence) ? report.evidence : [];

  const runtimeLines = [];
  const networkLines = [];
  const evidence = [];

  const runtimeArtifactId = 'artifact_runtime_log_001';
  const networkArtifactId = 'artifact_network_log_001';
  let netSeq = 0;

  for (let idx = 0; idx < rawEvents.length; idx += 1) {
    const ev = rawEvents[idx];
    const tsIso = formatIsoWithOffset(ev.timestamp);
    const runtimeRecId = `event_${String(idx + 1).padStart(4, '0')}`;
    const normData = normalizeEvidenceData(ev);
    const isNet = isNetworkLikeEvent(ev);

    let netRecId = null;
    if (isNet) {
      netSeq += 1;
      netRecId = `net_${String(netSeq).padStart(4, '0')}`;
      networkLines.push(
        JSON.stringify({
          record_id: netRecId,
          runtime_record_id: runtimeRecId,
          timestamp: tsIso,
          scenario: ev.scenario,
          source: ev.source,
          claim: ev.evidence || '',
          network_mode: networkMode,
          ...normData
        })
      );
    }

    runtimeLines.push(
      JSON.stringify({
        record_id: runtimeRecId,
        timestamp: tsIso,
        scenario: ev.scenario,
        event: ev.event,
        source: ev.source,
        url: ev.url ?? null,
        method: ev.method ?? null,
        status: ev.status ?? null,
        claim: ev.evidence || '',
        data: normData
      })
    );

    const loc = {
      timestamp: tsIso,
      context: mapEventContext(ev.source),
      page: ev.url || (ev.data && (ev.data.pageUrl || ev.data.frameUrl || ev.data.serviceWorkerUrl)) || null,
      record_id: isNet ? netRecId : runtimeRecId
    };
    const init = ev.data && ev.data.initiator;
    const initFrame = init && Array.isArray(init.stack) && init.stack[0];
    if (initFrame && initFrame.url) {
      loc.file = initFrame.url;
      if (typeof initFrame.lineNumber === 'number') loc.line = initFrame.lineNumber + 1;
    } else if (init && init.url) {
      loc.file = init.url;
      if (typeof init.lineNumber === 'number') loc.line = init.lineNumber + 1;
    }

    const d = ev.data || {};
    const truncated = Boolean(d.postDataTruncated || d.responseBodyTruncated || d.payloadTruncated);

    evidence.push({
      evidence_id: `dynamic_ev_${String(idx + 1).padStart(4, '0')}`,
      type: 'runtime_event',
      claim: ev.evidence || ev.event,
      artifact_id: isNet ? networkArtifactId : runtimeArtifactId,
      location: loc,
      text: ev.event === 'console' && d.text !== undefined ? String(d.text) : ev.event === 'page_error' && d.message ? String(d.message) : null,
      data: normData,
      truncated
    });
  }

  // 写入 runtime_events.jsonl
  const runtimePath = path.join(outputDir, 'runtime_events.jsonl');
  fs.writeFileSync(runtimePath, runtimeLines.length > 0 ? `${runtimeLines.join('\n')}\n` : '', 'utf8');
  const rtHash = sha256File(runtimePath);
  artifacts.push({
    artifact_id: runtimeArtifactId,
    kind: 'log',
    path: toPosixPath(runtimePath),
    sha256: rtHash.sha256,
    size_bytes: rtHash.sizeBytes
  });

  // 写入 network_log.jsonl
  const netPath = path.join(outputDir, 'network_log.jsonl');
  fs.writeFileSync(netPath, networkLines.length > 0 ? `${networkLines.join('\n')}\n` : '', 'utf8');
  const netHash = sha256File(netPath);
  artifacts.push({
    artifact_id: networkArtifactId,
    kind: 'network_log',
    path: toPosixPath(netPath),
    sha256: netHash.sha256,
    size_bytes: netHash.sizeBytes
  });

  // 写入原始 Schema v2.0 报告作为备份产物
  const rawReportPath = path.join(outputDir, 'raw_report_v2.json');
  fs.writeFileSync(rawReportPath, JSON.stringify(report, null, 2), 'utf8');
  const rrHash = sha256File(rawReportPath);
  artifacts.push({
    artifact_id: 'artifact_raw_report_001',
    kind: 'other',
    path: toPosixPath(rawReportPath),
    sha256: rrHash.sha256,
    size_bytes: rrHash.sizeBytes
  });

  // 索引已保存的截图产物
  const shots = (report && report.artifacts && report.artifacts.screenshots) || [];
  for (let i = 0; i < shots.length; i += 1) {
    const s = shots[i];
    if (s && s.path && fs.existsSync(s.path)) {
      const sh = sha256File(s.path);
      artifacts.push({
        artifact_id: `artifact_screenshot_${String(i + 1).padStart(3, '0')}`,
        kind: 'screenshot',
        path: toPosixPath(s.path),
        sha256: sh.sha256,
        size_bytes: sh.sizeBytes
      });
    }
  }

  return { artifacts, evidence };
}

/**
 * 构建完整 agent-tools/1.0 动态实验结果外壳（第 2.2 / 5.2 / 5.3 / 5.4 节）
 */
async function runDynamic(request, runtimeOpts = {}) {
  const startMono = Date.now();
  const startedAt = formatIsoWithOffset();
  const runId = `dynamic_run_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const safeReqId = isPlainObject(request) && typeof request.request_id === 'string' ? request.request_id : 'invalid_request';
  const safeSampleId = isPlainObject(request) && typeof request.sample_id === 'string' ? request.sample_id : 'unknown_sample';
  const safeSampleSha = isPlainObject(request) && typeof request.sample_sha256 === 'string' ? request.sample_sha256 : '';

  function emitProgress(stage, message) {
    if (typeof runtimeOpts.onProgress === 'function') {
      try {
        runtimeOpts.onProgress({
          request_id: safeReqId,
          run_id: runId,
          timestamp: formatIsoWithOffset(),
          stage,
          message
        });
      } catch (_) {}
    }
  }

  const capabilities = getCapabilities();
  const validation = validateRequest(request, capabilities);
  if (!validation.valid) {
    const endedAt = formatIsoWithOffset();
    const obsMap = {};
    if (isPlainObject(request) && Array.isArray(request.requested_observations)) {
      for (const o of request.requested_observations) {
        if (typeof o === 'string' && o) {
          const cap = capabilities.observations[o];
          obsMap[o] = {
            status: cap && cap.supported ? 'not_attempted' : 'unsupported',
            event_count: 0,
            reason: cap && cap.supported ? '请求前置校验未通过，未启动动态观测' : `工具不支持观测类别 "${o}"`
          };
        }
      }
    }
    return {
      schema_version: SCHEMA_VERSION,
      tool_name: TOOL_NAME,
      tool_version: TOOL_VERSION,
      request_id: safeReqId,
      run_id: runId,
      sample_id: safeSampleId,
      sample_sha256: safeSampleSha,
      status: validation.earlyStatus,
      summary: `请求前置校验未通过（${validation.errors[0].code}）：${validation.errors[0].message}`,
      duration_ms: Math.max(0, Date.now() - startMono),
      data: {
        scenario_id: isPlainObject(request) && typeof request.scenario_id === 'string' ? request.scenario_id : null,
        environment: {
          browser: 'Chromium (Playwright)',
          browser_version: null,
          node_version: process.version,
          headless: false,
          load_method: null,
          extension_id: null,
          extension_name: null,
          extension_version: null,
          manifest_version: null,
          network_mode: null,
          popup_open_method: null
        },
        started_at: startedAt,
        ended_at: endedAt,
        actions: [],
        stop_reason: validation.earlyStatus === 'blocked' ? 'blocked' : 'invalid_request',
        cleanup_status: 'completed',
        verification: validation.verification,
        findings: null
      },
      evidence: [],
      artifacts: [],
      coverage: {
        extension_loaded: false,
        observation_seconds: 0,
        observations: obsMap
      },
      limitations: capabilities.limitations.slice(),
      errors: validation.errors
    };
  }

  const outputDir = path.resolve(request.output_dir);
  fs.mkdirSync(outputDir, { recursive: true });

  // 若请求的观测类别全部都不受支持 -> 直接返回 blocked，不浪费浏览器启动开销
  const supportedReqObs = request.requested_observations.filter(
    (o) => capabilities.observations[o] && capabilities.observations[o].supported
  );
  if (supportedReqObs.length === 0) {
    const obsMap = buildObservationCoverage({
      requestedObservations: request.requested_observations,
      extensionLoaded: false,
      events: [],
      collectorStatus: {},
      capabilities
    });
    return {
      schema_version: SCHEMA_VERSION,
      tool_name: TOOL_NAME,
      tool_version: TOOL_VERSION,
      request_id: request.request_id,
      run_id: runId,
      sample_id: request.sample_id,
      sample_sha256: request.sample_sha256,
      status: 'blocked',
      summary: '请求的所有观测类别均不受当前动态工具支持，无法开展有效实验',
      duration_ms: Math.max(0, Date.now() - startMono),
      data: {
        scenario_id: request.scenario_id,
        environment: {
          browser: 'Chromium (Playwright)',
          browser_version: null,
          node_version: process.version,
          headless: false,
          load_method: null,
          extension_id: null,
          extension_name: null,
          extension_version: null,
          manifest_version: null,
          network_mode: request.scenario_args.network_mode || 'block_external',
          popup_open_method: null
        },
        started_at: startedAt,
        ended_at: formatIsoWithOffset(),
        actions: [],
        stop_reason: 'unsupported_observations',
        cleanup_status: 'completed',
        verification: validation.verification,
        findings: null
      },
      evidence: [],
      artifacts: [],
      coverage: {
        extension_loaded: false,
        observation_seconds: 0,
        observations: obsMap
      },
      limitations: capabilities.limitations.slice(),
      errors: [
        makeErrorObj({
          code: 'UNSUPPORTED_OPERATION',
          message: `请求的观测类别 [${request.requested_observations.join(', ')}] 均不被工具支持`,
          operation: 'run_dynamic',
          resource: request.requested_observations.join(','),
          scope: 'operation',
          details: { unsupported_observations: request.requested_observations }
        })
      ]
    };
  }

  // 检查调用前是否已触发取消信号
  if (typeof runtimeOpts.isCancelled === 'function' && runtimeOpts.isCancelled()) {
    return {
      schema_version: SCHEMA_VERSION,
      tool_name: TOOL_NAME,
      tool_version: TOOL_VERSION,
      request_id: request.request_id,
      run_id: runId,
      sample_id: request.sample_id,
      sample_sha256: request.sample_sha256,
      status: 'cancelled',
      summary: '任务在启动前收到取消信号，已停止执行',
      duration_ms: Math.max(0, Date.now() - startMono),
      data: {
        scenario_id: request.scenario_id,
        environment: {
          browser: 'Chromium (Playwright)',
          browser_version: null,
          node_version: process.version,
          headless: false,
          load_method: null,
          extension_id: null,
          extension_name: null,
          extension_version: null,
          manifest_version: null,
          network_mode: request.scenario_args.network_mode || 'block_external',
          popup_open_method: null
        },
        started_at: startedAt,
        ended_at: formatIsoWithOffset(),
        actions: [],
        stop_reason: 'cancelled',
        cleanup_status: 'completed',
        verification: validation.verification,
        findings: null
      },
      evidence: [],
      artifacts: [],
      coverage: {
        extension_loaded: false,
        observation_seconds: 0,
        observations: buildObservationCoverage({
          requestedObservations: request.requested_observations,
          extensionLoaded: false,
          events: [],
          collectorStatus: {},
          capabilities
        })
      },
      limitations: capabilities.limitations.slice(),
      errors: [
        makeErrorObj({
          code: 'CANCELLED',
          message: '任务在启动前被调用方取消',
          operation: 'run_dynamic',
          scope: 'operation'
        })
      ]
    };
  }

  const sArgs = request.scenario_args || {};
  const networkMode = sArgs.network_mode || 'block_external';
  const allowHosts = Array.isArray(sArgs.allow_hosts) ? sArgs.allow_hosts.map((h) => h.trim()).filter(Boolean) : [];
  const extraWaitSeconds = typeof sArgs.extra_wait_seconds === 'number' ? sArgs.extra_wait_seconds : 0;
  const screenshotsEnabled = sArgs.screenshots !== false;
  const screenshotsDir = screenshotsEnabled ? path.join(outputDir, 'screenshots') : null;

  let scenarios = ['install', 'page_load', 'interaction', 'popup'];
  let targetUrl = sArgs.target_url || null;
  let withJsonPage = false;
  let scenarioConfig = {};
  let requirePopup = false;

  if (request.scenario_id === 'default_suite') {
    withJsonPage = Boolean(sArgs.with_json_page);
    if (sArgs.with_reload) {
      scenarios.push('reload');
    }
  } else if (request.scenario_id === 'page_visit') {
    scenarios = ['install', 'page_visit'];
    targetUrl = sArgs.url || null;
    scenarioConfig = {
      fillInputs: sArgs.fill_inputs || null,
      clickSelectors: sArgs.click_selectors || null,
      scroll: sArgs.scroll !== false
    };
  } else if (request.scenario_id === 'popup_interact') {
    scenarios = ['install', 'page_load', 'popup'];
    targetUrl = sArgs.target_url || null;
    requirePopup = true;
    scenarioConfig = {
      popupPage: sArgs.page || null,
      popupInputSelector: sArgs.input_selector || null,
      popupTestValue: sArgs.test_value ?? null,
      popupSubmitSelector: sArgs.submit_selector || null
    };
  }

  let report = null;
  let prepError = null;
  try {
    report = await runAnalysis({
      extensionDir: request.sample_path,
      url: targetUrl,
      scenarios,
      withJsonPage,
      networkMode,
      allowHosts,
      extraWaitSeconds,
      screenshotsDir,
      headless: Boolean(runtimeOpts.headless),
      timeoutSeconds: request.timeout_seconds,
      onProgress: emitProgress,
      isCancelled: runtimeOpts.isCancelled,
      cancelFile: runtimeOpts.cancelFile,
      logger: runtimeOpts.logger || { log: () => {}, warn: () => {}, error: () => {} },
      scenarioConfig,
      requirePopup
    });
  } catch (err) {
    prepError = err;
  }

  // 若在解包或 Manifest 解析阶段即失败（尚未产生 report）
  if (prepError && !report) {
    const endedAt = formatIsoWithOffset();
    const isPackageFormatErr =
      /CRX|ZIP|魔数|EOCD|Zip-Slip|Zip-Bomb|不支持的/i.test(prepError.message || '');
    const errCode = isPackageFormatErr ? 'UNSUPPORTED_FORMAT' : 'EXTENSION_LOAD_FAILED';
    const actions = Array.isArray(prepError.actions) ? prepError.actions.slice() : [];
    actions.push({
      action_id: `act_${String(actions.length + 1).padStart(3, '0')}`,
      type: isPackageFormatErr ? 'unpack_package' : 'parse_manifest',
      parameters: { sample_path: request.sample_path },
      status: 'failed',
      timestamp: endedAt,
      error: makeErrorObj({
        code: errCode,
        message: prepError.message || String(prepError),
        operation: isPackageFormatErr ? 'unpack_package' : 'parse_manifest',
        resource: request.sample_path,
        scope: 'resource'
      })
    });
    return {
      schema_version: SCHEMA_VERSION,
      tool_name: TOOL_NAME,
      tool_version: TOOL_VERSION,
      request_id: request.request_id,
      run_id: runId,
      sample_id: request.sample_id,
      sample_sha256: request.sample_sha256,
      status: 'failed',
      summary: `扩展准备或 Manifest 解析失败（${errCode}）：${prepError.message}`,
      duration_ms: Math.max(0, Date.now() - startMono),
      data: {
        scenario_id: request.scenario_id,
        environment: {
          browser: 'Chromium (Playwright)',
          browser_version: null,
          node_version: process.version,
          headless: Boolean(runtimeOpts.headless),
          load_method: null,
          extension_id: null,
          extension_name: null,
          extension_version: null,
          manifest_version: null,
          network_mode: networkMode,
          popup_open_method: null
        },
        started_at: startedAt,
        ended_at: endedAt,
        actions,
        stop_reason: 'extension_load_failed',
        cleanup_status: 'completed',
        verification: validation.verification,
        findings: null
      },
      evidence: [],
      artifacts: [],
      coverage: {
        extension_loaded: false,
        observation_seconds: 0,
        observations: buildObservationCoverage({
          requestedObservations: request.requested_observations,
          extensionLoaded: false,
          events: [],
          collectorStatus: {},
          capabilities
        })
      },
      limitations: capabilities.limitations.slice(),
      errors: [actions[actions.length - 1].error]
    };
  }

  // 落盘原始产物并构建规范化 evidence + coverage
  const { artifacts, evidence } = persistArtifactsAndEvidence({
    outputDir,
    report,
    networkMode
  });

  const extensionLoaded = Boolean(report.meta.extensionLoaded);
  const observationsCoverage = buildObservationCoverage({
    requestedObservations: request.requested_observations,
    extensionLoaded,
    events: report.evidence || [],
    collectorStatus: report.collectorStatus || {},
    capabilities
  });

  const errors = [];
  const actions = Array.isArray(report.actions) ? report.actions : [];
  for (const act of actions) {
    if (act.status === 'failed' && act.error) {
      errors.push(act.error);
    }
  }

  const stopReason = report.meta.stopReason || 'completed';
  if (stopReason === 'timeout') {
    errors.push(
      makeErrorObj({
        code: 'TIMEOUT',
        message: `动态运行达到超时上限 (${request.timeout_seconds}s) 并已停止，已保留截至超时的观测结果`,
        operation: 'run_dynamic',
        resource: request.scenario_id,
        scope: 'operation',
        retryable: true,
        details: { timeout_seconds: request.timeout_seconds }
      })
    );
  } else if (stopReason === 'cancelled') {
    errors.push(
      makeErrorObj({
        code: 'CANCELLED',
        message: '收到取消信号并已停止动态运行，已保留截至取消前的观测结果',
        operation: 'run_dynamic',
        resource: request.scenario_id,
        scope: 'operation',
        retryable: false
      })
    );
  } else if (report.meta.status === 'partial_error' && errors.length === 0) {
    errors.push(
      makeErrorObj({
        code: extensionLoaded ? 'INTERNAL_ERROR' : 'EXTENSION_LOAD_FAILED',
        message: report.meta.error || '动态执行期间发生未知异常',
        operation: 'run_dynamic',
        resource: request.scenario_id
      })
    );
  }

  for (const o of request.requested_observations) {
    if (observationsCoverage[o] && observationsCoverage[o].status === 'unsupported') {
      errors.push(
        makeErrorObj({
          code: 'UNSUPPORTED_OPERATION',
          message: `请求的观测类别 "${o}" 不被支持: ${observationsCoverage[o].reason}`,
          operation: 'collect_observations',
          resource: o,
          scope: 'operation'
        })
      );
    }
  }

  // 计算最终状态（严格遵循 agent-tools/1.0 第 2.3 节）
  let finalStatus = 'success';
  const obsValues = Object.values(observationsCoverage);
  const hasObsGap = obsValues.some((o) => o.status === 'unsupported' || o.status === 'failed' || o.status === 'not_attempted');
  const hasActionFailure = actions.some((a) => a.status === 'failed');

  if (stopReason === 'cancelled') {
    finalStatus = 'cancelled';
  } else if (stopReason === 'timeout') {
    finalStatus = 'timeout';
  } else if (!extensionLoaded || stopReason === 'extension_load_failed') {
    finalStatus = 'failed';
  } else if (report.meta.status === 'partial_error' || hasObsGap || hasActionFailure) {
    finalStatus = 'partial';
  } else {
    finalStatus = 'success';
  }

  const endedAt = report.meta.finishedAt || formatIsoWithOffset();
  const durationMs = Math.max(0, Date.now() - startMono);
  const obsSec = Number((((report.meta.durationMs || durationMs)) / 1000).toFixed(3));

  const limitations = Array.from(
    new Set([...(capabilities.limitations || []), ...((report.coverage && report.coverage.limitations) || [])])
  );

  let summary = '';
  const extLabel = `${report.meta.extension.name || '未知扩展'} v${report.meta.extension.version || '?'}`;
  if (finalStatus === 'success') {
    summary = `完成对 ${extLabel} 的场景 "${request.scenario_id}" 动态实验，共采集 ${evidence.length} 条运行证据与 ${artifacts.length} 个产物`;
  } else if (finalStatus === 'partial') {
    summary = `部分完成对 ${extLabel} 的场景 "${request.scenario_id}" 实验（存在未支持/未完成的观测或操作），已采集 ${evidence.length} 条可用证据`;
  } else if (finalStatus === 'timeout') {
    summary = `对 ${extLabel} 的场景 "${request.scenario_id}" 达到时间上限 (${request.timeout_seconds}s) 已中止，保留已采集的 ${evidence.length} 条证据`;
  } else if (finalStatus === 'cancelled') {
    summary = `对 ${extLabel} 的场景 "${request.scenario_id}" 收到取消信号已中止，保留已采集的 ${evidence.length} 条证据`;
  } else {
    summary = `对 ${extLabel} 的场景 "${request.scenario_id}" 执行失败：${(errors[0] && errors[0].message) || stopReason}`;
  }

  emitProgress('completed', summary);

  return {
    schema_version: SCHEMA_VERSION,
    tool_name: TOOL_NAME,
    tool_version: TOOL_VERSION,
    request_id: request.request_id,
    run_id: runId,
    sample_id: request.sample_id,
    sample_sha256: request.sample_sha256,
    status: finalStatus,
    summary,
    duration_ms: durationMs,
    data: {
      scenario_id: request.scenario_id,
      environment: {
        browser: report.meta.browser || 'Chromium (Playwright)',
        browser_version: report.meta.browserVersion || null,
        node_version: report.meta.node || process.version,
        headless: Boolean(report.meta.headless),
        load_method: (report.coverage && report.coverage.loadMethod) || null,
        extension_id: report.meta.extension.id || null,
        extension_name: report.meta.extension.name || null,
        extension_version: report.meta.extension.version || null,
        manifest_version: report.meta.extension.manifestVersion ?? null,
        network_mode: networkMode,
        popup_open_method: (report.coverage && report.coverage.popupOpenMethod) || null
      },
      started_at: report.meta.startedAt || startedAt,
      ended_at: endedAt,
      actions,
      stop_reason: stopReason,
      cleanup_status: report.meta.cleanupStatus || 'unknown',
      verification: validation.verification,
      findings: report.findings || null
    },
    evidence,
    artifacts,
    coverage: {
      extension_loaded: extensionLoaded,
      observation_seconds: obsSec,
      observations: observationsCoverage
    },
    limitations,
    errors
  };
}

module.exports = {
  SCHEMA_VERSION,
  TOOL_NAME,
  TOOL_VERSION,
  getCapabilities,
  validateRequest,
  runDynamic
};
