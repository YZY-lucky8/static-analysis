'use strict';

/**
 * 可插拔 Manifest 预检与差异化策略建议引擎（扩展插槽 #3）
 *
 * 每条规则只需返回 null 或 { id, level, title, reason, suggestedPatch }：
 * 后续补充新类型的"特殊插件"诊断，只需向 INSPECTOR_RULES 追加规则对象即可。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { parseExtensionManifest, checkContentScriptMatch } = require('../src/manifest-parser');
const { unpackCrx, isPackedExtensionFile } = require('../src/crx-unpacker');

const SENSITIVE_PERMS = new Set([
  'cookies',
  'webRequest',
  'webRequestBlocking',
  'declarativeNetRequest',
  'declarativeNetRequestWithHostAccess',
  'tabs',
  'scripting',
  'proxy',
  'debugger',
  'clipboardRead',
  'management',
  'nativeMessaging'
]);

function listHtmlFiles(rootDir, maxDepth = 3) {
  const results = [];
  function walk(curDir, depth) {
    if (depth > maxDepth || results.length >= 40) return;
    let entries = [];
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.name === 'node_modules' || ent.name === '_locales') continue;
      const full = path.join(curDir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && /\.html?$/i.test(ent.name)) {
        results.push(path.relative(rootDir, full).replace(/\\/g, '/'));
      }
    }
  }
  walk(rootDir, 0);
  return results.sort();
}

function sha256FileSync(filePath) {
  const buf = fs.readFileSync(filePath);
  return {
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    sizeBytes: buf.length
  };
}

/**
 * 可扩展预检规则注册表（INSPECTOR_RULES）
 */
const INSPECTOR_RULES = [
  {
    id: 'content-script-scope',
    evaluate(summary) {
      if (summary.contentScriptCount > 0 && !summary.matchesLocalBait) {
        const patterns = Array.from(
          new Set(summary.contentScripts.flatMap((cs) => cs.matches || []))
        ).slice(0, 6);
        return {
          id: 'content-script-scope',
          level: 'warn',
          title: '内容脚本未命中默认本地诱饵页',
          reason: `该扩展声明了 content_scripts 匹配规则 [${patterns.join(', ')}]，不会自动注入默认本地测试页。建议切换为 page_visit 或指定匹配目标 URL（如开启 block_external 可顺带配置 allow_hosts）。`,
          suggestedPatch: {
            scenario_id: 'page_visit'
          }
        };
      }
      return null;
    }
  },
  {
    id: 'json-extension-hint',
    evaluate(summary) {
      const text = `${summary.name} ${summary.description || ''}`.toLowerCase();
      const mentionsJson = /\bjson\b|formatter|viewer/.test(text);
      if (mentionsJson) {
        return {
          id: 'json-extension-hint',
          level: 'info',
          title: '疑似数据 / JSON 格式响应类扩展',
          reason: '从名称或描述判断该扩展可能仅在 application/json 等特定 MIME 页面生效，建议开启 with_json_page 诱饵页测试场景。',
          suggestedPatch: {
            preset_id: 'json-page-suite',
            scenario_id: 'default_suite',
            scenario_args: {
              with_json_page: true
            }
          }
        };
      }
      return null;
    }
  },
  {
    id: 'options-page-available',
    evaluate(summary) {
      if (summary.optionsPage) {
        return {
          id: 'options-page-available',
          level: 'info',
          title: `检测到扩展选项页: ${summary.optionsPage}`,
          reason: '部分配置/鉴权/API 请求类扩展把关键表单或外联逻辑放在 options 页面。可使用 popup_interact 场景直接定向打开并交互该选项页。',
          suggestedPatch: {
            preset_id: 'popup-targeted',
            scenario_id: 'popup_interact',
            scenario_args: {
              page: summary.optionsPage
            }
          }
        };
      }
      return null;
    }
  },
  {
    id: 'no-popup-declared',
    evaluate(summary) {
      if (!summary.popup) {
        return {
          id: 'no-popup-declared',
          level: 'info',
          title: 'Manifest 未声明默认弹窗 (default_popup)',
          reason: '标准套件运行时会自动跳过 popup 阶段（记录为 skipped）；如需测试内部界面，可在 popup_interact 中从可用 HTML 列表手动指定 page。',
          suggestedPatch: null
        };
      }
      return null;
    }
  },
  {
    id: 'sensitive-permissions',
    evaluate(summary) {
      const hits = summary.permissions.filter((p) => SENSITIVE_PERMS.has(p));
      if (hits.length > 0 || summary.hostPermissions.includes('<all_urls>')) {
        return {
          id: 'sensitive-permissions',
          level: 'warn',
          title: '包含高敏感权限或全站主机权限',
          reason: `声明权限包含 [${hits.join(', ') || '全站 host_permissions'}]。强烈建议保持 network_mode="block_external"，避免真实敏感探测外泄。`,
          suggestedPatch: {
            scenario_args: {
              network_mode: 'block_external'
            }
          }
        };
      }
      return null;
    }
  },
  {
    id: 'persistence-hint',
    evaluate(summary) {
      if (summary.permissions.includes('alarms') || summary.backgroundType === 'service_worker') {
        return {
          id: 'persistence-hint',
          level: 'info',
          title: '可测试后台延时任务或重启持久化',
          reason: `该扩展声明了 ${summary.permissions.includes('alarms') ? 'alarms 权限及 ' : ''}MV3 Service Worker。如常规套件未等到延时请求，可切换“延时观察 + 重启持久化”预设。`,
          suggestedPatch: {
            preset_id: 'deep-persistence',
            scenario_id: 'default_suite',
            scenario_args: {
              with_reload: true,
              extra_wait_seconds: 5
            }
          }
        };
      }
      return null;
    }
  }
];

/**
 * 轻量预检任意 .crx / .zip / 已解包目录，返回 Manifest 摘要与差异化检测建议
 */
function inspectSample(samplePath) {
  const absPath = path.resolve(String(samplePath || ''));
  if (!samplePath || !fs.existsSync(absPath)) {
    const err = new Error(`样本路径不存在: ${absPath}`);
    err.code = 'SAMPLE_NOT_FOUND';
    throw err;
  }

  const stat = fs.statSync(absPath);
  let targetDir = absPath;
  let tmpDir = null;
  let sampleFormat = 'directory';
  let sampleSha256 = null;
  let sizeBytes = null;
  let filesExtracted = null;

  try {
    if (stat.isFile()) {
      if (!isPackedExtensionFile(absPath)) {
        const err = new Error(`仅支持 .crx、.zip 或已解包扩展目录: ${absPath}`);
        err.code = 'UNSUPPORTED_FORMAT';
        throw err;
      }
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-wb-inspect-'));
      const unpacked = unpackCrx(absPath, tmpDir);
      targetDir = unpacked.extensionDir;
      sampleFormat = unpacked.format;
      sampleSha256 = unpacked.sha256;
      sizeBytes = unpacked.sizeBytes;
      filesExtracted = unpacked.filesExtracted;
    } else if (!stat.isDirectory()) {
      const err = new Error(`样本路径既不是文件也不是目录: ${absPath}`);
      err.code = 'UNSUPPORTED_FORMAT';
      throw err;
    }

    const manifestInfo = parseExtensionManifest(targetDir);
    const raw = manifestInfo.raw || {};
    const optionsPage =
      (typeof raw.options_page === 'string' && raw.options_page) ||
      (raw.options_ui && typeof raw.options_ui.page === 'string' && raw.options_ui.page) ||
      null;
    const htmlPages = listHtmlFiles(manifestInfo.dir, 3);
    const matchesLocalBait = checkContentScriptMatch(manifestInfo, 'http://127.0.0.1:8787/test-page.html');

    const summary = {
      samplePath: absPath.replace(/\\/g, '/'),
      sampleFormat,
      sampleSha256: sampleSha256 || (stat.isFile() ? sha256FileSync(absPath).sha256 : null),
      sizeBytes,
      filesExtracted,
      name: manifestInfo.name,
      version: manifestInfo.version,
      description: manifestInfo.description || '',
      manifestVersion: manifestInfo.manifestVersion,
      permissions: manifestInfo.permissions,
      optionalPermissions: manifestInfo.optionalPermissions,
      hostPermissions: manifestInfo.hostPermissions,
      backgroundType: manifestInfo.background.type,
      backgroundTarget: manifestInfo.background.target,
      popup: manifestInfo.popup,
      optionsPage: optionsPage ? optionsPage.replace(/^\/+/, '').replace(/\\/g, '/') : null,
      contentScriptCount: manifestInfo.contentScripts.length,
      contentScripts: manifestInfo.contentScripts,
      htmlPages,
      matchesLocalBait
    };

    const recommendations = [];
    for (const rule of INSPECTOR_RULES) {
      try {
        const rec = rule.evaluate(summary, manifestInfo);
        if (rec) recommendations.push(rec);
      } catch (_) {}
    }

    return {
      summary,
      recommendations
    };
  } finally {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

module.exports = {
  INSPECTOR_RULES,
  inspectSample
};
