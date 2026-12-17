import { overviewPanel } from './overview.js';
import { networkPanel } from './network.js';
import { contractPanel } from './contract.js';

/**
 * 结果区视图面板注册表（扩展插槽 #5）
 * 后续新增自定义视图（如批量汇总对比页、静态联动对照页）只需往 PANELS 追加条目即可。
 */
export const PANELS = [
  overviewPanel,
  networkPanel,
  contractPanel
];
