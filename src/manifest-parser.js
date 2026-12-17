'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * 解析扩展 _locales/<locale>/messages.json 中的 __MSG_key__ 本地化字符串
 */
function resolveLocalizedString(absDir, manifest, value) {
  if (typeof value !== 'string') return value;
  const m = value.match(/^__MSG_(.+?)__$/);
  if (!m) return value;

  const targetKey = m[1].toLowerCase();
  const candidates = [];
  if (manifest.default_locale) candidates.push(String(manifest.default_locale));
  candidates.push('en', 'en_US', 'zh_CN');

  const tried = new Set();
  for (const loc of candidates) {
    if (!loc || tried.has(loc)) continue;
    tried.add(loc);
    const msgPath = path.join(absDir, '_locales', loc, 'messages.json');
    if (!fs.existsSync(msgPath)) continue;
    try {
      const dict = JSON.parse(fs.readFileSync(msgPath, 'utf8'));
      for (const [k, v] of Object.entries(dict || {})) {
        if (k.toLowerCase() === targetKey && v && typeof v.message === 'string') {
          return v.message;
        }
      }
    } catch (_) {
      // 忽略单个损坏的 locale 文件
    }
  }
  return value;
}

/**
 * 解析任意已解包 Chromium 扩展目录中的 manifest.json（兼容 MV2 / MV3）
 * 只做元信息提取，用于动态场景自适应驱动与运行覆盖统计。
 */
function parseExtensionManifest(extensionDir) {
  const absDir = path.resolve(extensionDir);
  const manifestPath = path.join(absDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`未找到 manifest.json: ${manifestPath}`);
  }

  const rawText = fs.readFileSync(manifestPath, 'utf8');
  const manifest = JSON.parse(rawText);
  const manifestSha256 = crypto.createHash('sha256').update(rawText, 'utf8').digest('hex');

  const mv = Number(manifest.manifest_version || 0);
  const rawPermissions = Array.isArray(manifest.permissions) ? manifest.permissions : [];
  const rawOptionalPermissions = Array.isArray(manifest.optional_permissions)
    ? manifest.optional_permissions
    : [];

  // MV2 中 host permissions 混在 permissions 中；MV3 分离在 host_permissions
  const isHostPattern = (p) =>
    typeof p === 'string' && (p === '<all_urls>' || p.includes('://'));

  const permissions = rawPermissions.filter((p) => !isHostPattern(p));
  const mv2Hosts = rawPermissions.filter(isHostPattern);
  const mv3Hosts = Array.isArray(manifest.host_permissions) ? manifest.host_permissions : [];
  const hostPermissions = Array.from(new Set([...mv2Hosts, ...mv3Hosts]));

  // 解析后台入口
  let background = { type: 'none', target: null };
  if (manifest.background) {
    if (manifest.background.service_worker) {
      background = { type: 'service_worker', target: manifest.background.service_worker };
    } else if (manifest.background.page) {
      background = { type: 'page', target: manifest.background.page };
    } else if (Array.isArray(manifest.background.scripts) && manifest.background.scripts.length > 0) {
      background = { type: 'scripts', target: manifest.background.scripts.join(',') };
    }
  }

  // 解析弹窗入口（兼容 MV3 action 与 MV2 browser_action / page_action）
  const popup =
    (manifest.action && manifest.action.default_popup) ||
    (manifest.browser_action && manifest.browser_action.default_popup) ||
    (manifest.page_action && manifest.page_action.default_popup) ||
    null;

  // 解析 content_scripts
  const contentScripts = Array.isArray(manifest.content_scripts)
    ? manifest.content_scripts.map((cs) => ({
        matches: Array.isArray(cs.matches) ? cs.matches : [],
        excludeMatches: Array.isArray(cs.exclude_matches) ? cs.exclude_matches : [],
        js: Array.isArray(cs.js) ? cs.js : [],
        css: Array.isArray(cs.css) ? cs.css : [],
        runAt: cs.run_at || 'document_idle',
        allFrames: Boolean(cs.all_frames)
      }))
    : [];

  const resolvedName = resolveLocalizedString(absDir, manifest, manifest.name) || path.basename(absDir);
  const resolvedDesc = resolveLocalizedString(absDir, manifest, manifest.description || '');

  return {
    dir: absDir,
    manifestPath,
    manifestSha256,
    name: resolvedName,
    version: manifest.version || '0.0.0',
    description: resolvedDesc,
    manifestVersion: mv,
    permissions,
    optionalPermissions: rawOptionalPermissions,
    hostPermissions,
    background,
    popup,
    contentScripts,
    raw: manifest
  };
}

/**
 * 将 Chrome 扩展 Match Pattern 转换为正则表达式并校验目标 URL 是否匹配
 * 支持：<all_urls>、http://127.0.0.1/*、*://*.example.com/* 等
 */
function matchesChromePattern(pattern, targetUrl) {
  if (!pattern || !targetUrl) return false;
  if (pattern === '<all_urls>') {
    return /^(https?|file|ftp):\/\//i.test(targetUrl);
  }

  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch (_) {
    return false;
  }

  const m = pattern.match(/^(\*|http|https|file|ftp):\/\/([^/]*)(\/.*)$/i);
  if (!m) return false;

  const [, schemePat, hostPat, pathPat] = m;
  const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
  if (schemePat === '*') {
    if (scheme !== 'http' && scheme !== 'https') return false;
  } else if (schemePat.toLowerCase() !== scheme) {
    return false;
  }

  // Host 匹配（忽略端口，与 Chromium MatchPattern 规则一致）
  const hostname = parsed.hostname.toLowerCase();
  if (hostPat !== '*') {
    if (hostPat.startsWith('*.')) {
      const suffix = hostPat.slice(2).toLowerCase();
      if (hostname !== suffix && !hostname.endsWith('.' + suffix)) return false;
    } else if (hostPat.toLowerCase() !== hostname) {
      return false;
    }
  }

  // Path 匹配（* 通配任意字符）
  const escapedPath = pathPat
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  const pathRe = new RegExp(`^${escapedPath}$`);
  return pathRe.test(parsed.pathname + parsed.search);
}

function matchesAnyPattern(patterns, targetUrl) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  return patterns.some((p) => matchesChromePattern(p, targetUrl));
}

function checkContentScriptMatch(manifestInfo, targetUrl) {
  for (const cs of manifestInfo.contentScripts || []) {
    const matched = matchesAnyPattern(cs.matches, targetUrl);
    const excluded = matchesAnyPattern(cs.excludeMatches, targetUrl);
    if (matched && !excluded) return true;
  }
  return false;
}

module.exports = {
  parseExtensionManifest,
  matchesChromePattern,
  matchesAnyPattern,
  checkContentScriptMatch
};
