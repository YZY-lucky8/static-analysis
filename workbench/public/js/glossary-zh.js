/**
 * 给同组同学看的简短中文括号备注（尽量几字说清，不写长篇大论）
 */

export const SCENARIO_ZH = {
  default_suite: '标准全套',
  page_visit: '自定义开页交互',
  popup_interact: '弹窗/选项页交互'
};

export const ARG_ZH = {
  target_url: '自定义目标网址',
  url: '要打开的网址',
  with_json_page: '附带 JSON 测试页',
  network_mode: '联网限制方式',
  allow_hosts: '域名白名单',
  extra_wait_seconds: '结尾多等几秒',
  with_reload: '重启一次浏览器',
  screenshots: '自动截图',
  fill_inputs: '表单填值',
  click_selectors: '顺次点击元素',
  scroll: '模拟页面滚动',
  page: '指定扩展内页面',
  input_selector: '输入框选择器',
  test_value: '填入内容',
  submit_selector: '按钮选择器'
};

export const ENUM_ZH = {
  block_external: 'block_external（推荐：拦截非本地外联）',
  observe_only: 'observe_only（放行外网，慎用）'
};

export const OBSERVATION_ZH = {
  network: 'HTTP/S 请求响应',
  websocket: 'WS 长连接',
  dom_injection: '注入节点/样式/属性',
  unsolicited_tab: '擅自弹新标签页',
  honeytoken_exfil: '假密码/Cookie 泄露',
  storage_snapshot: '存储快照',
  alarms: '定时任务',
  fingerprint_api: 'Canvas/WebGL/Audio 指纹',
  page_metrics: '页面 DOM 指标',
  console: '控制台输出',
  runtime_error: '脚本报错',
  runtime_message: '内部消息未接',
  storage_write: '逐次写存储未接'
};

export const OBS_SHORT_ZH = {
  network: '网络请求',
  websocket: 'WS 长连接',
  dom_injection: 'DOM/样式注入',
  unsolicited_tab: '自弹新页',
  honeytoken_exfil: '诱饵外传',
  storage_snapshot: '存储快照',
  alarms: '定时任务',
  fingerprint_api: 'T07 指纹',
  page_metrics: '页面指标',
  console: '控制台日志',
  runtime_error: '脚本报错',
  runtime_message: '内部消息',
  storage_write: '逐次写存储'
};

export const RUN_STATUS_ZH = {
  success: '跑完了，不代表插件安全',
  partial: '部分完成，有缺失项或操作失败',
  blocked: '前置阻断，没法开始测',
  failed: '运行出错失败了',
  timeout: '超时硬停了，已存部分证据',
  cancelled: '手动取消了，已存部分证据'
};

export const COV_STATUS_ZH = {
  captured: '抓到事件了',
  no_events: '测过但没触发',
  unsupported: '工具暂不支持',
  not_attempted: '本轮没走到这步',
  failed: '采集器报错'
};

export const ACTION_TYPE_ZH = {
  unpack_package: '解包扩展',
  parse_manifest: '读 manifest',
  load_extension: '加载扩展',
  wait_service_worker: '等后台 SW 启动',
  navigate: '打开测试页',
  fill_input: '填输入框',
  click_element: '点指定元素',
  scroll: '滚轮滚动',
  open_popup: '打开弹窗',
  popup_click: '自动点弹窗按钮',
  capture_screenshot: '截屏保存',
  extra_wait: '额外多等一会儿',
  reload_browser: '重启浏览器'
};

export const ACTION_STATUS_ZH = {
  success: '成功',
  failed: '失败',
  skipped: '跳过'
};

export const STAGE_ZH = {
  queued: '排队中',
  unpacking: '解包中',
  reading_manifest: '读配置',
  preparing_environment: '开诱饵站',
  loading_extension: '加载扩展',
  executing_scenario: '跑场景中',
  collecting_evidence: '收尾存证',
  cleaning_up: '清理目录',
  completed: '已结束'
};

export const EVENT_TYPE_ZH = {
  network_request: '网络请求',
  network_request_failed: '请求失败',
  websocket_created: '建立 WS 连接',
  websocket_frame_sent: 'WS 发消息',
  websocket_frame_received: 'WS 收消息',
  dom_injection: '网页注入/改样式',
  tab_opened: '新开标签页',
  sensitive_data_exfiltration: '诱饵敏感数据泄露',
  storage_snapshot: '存储快照',
  alarms_snapshot: '定时任务快照',
  fingerprint_api_call: '调指纹 API',
  page_metrics_snapshot: '页面指标快照',
  console: '控制台输出',
  page_error: '脚本异常',
  service_worker_started: '后台 SW 启动',
  service_worker_stopped: '后台 SW 休眠'
};

export const OUTCOME_ZH = {
  attempted: '发起尝试',
  blocked: '被拦下',
  failed: '请求失败',
  response_received: '收到响应'
};

export const ARTIFACT_KIND_ZH = {
  log: '运行日志',
  network_log: '网络日志',
  screenshot: '截图',
  other: '原版报告',
  source: '源码'
};

export const ERROR_CODE_ZH = {
  INVALID_ARGUMENTS: '参数不对',
  UNSUPPORTED_OPERATION: '操作或观测不支持',
  UNSUPPORTED_FORMAT: '包格式不对',
  SAMPLE_NOT_FOUND: '找不到样本',
  HASH_MISMATCH: '包哈希对不上',
  SOURCE_UNREADABLE: '文件读不了',
  ENVIRONMENT_UNAVAILABLE: '环境缺 Node 或浏览器',
  EXTENSION_LOAD_FAILED: '扩展加载失败',
  ACTION_FAILED: '元素没找到或点不了',
  CAPTURE_FAILED: '截图失败',
  TIMEOUT: '超时停掉了',
  CANCELLED: '手动取消了',
  INTERNAL_ERROR: '内部报错'
};
