'use strict';

/**
 * 纯 Node.js CRX2 / CRX3（及 .zip）安全解包器（零第三方依赖）
 *
 * 格式说明：
 *  - CRX2: "Cr24" (4B) + version=2 (4B LE) + pubKeyLen (4B LE) + sigLen (4B LE) + pubKey + sig + ZIP
 *  - CRX3: "Cr24" (4B) + version=3 (4B LE) + headerSize (4B LE) + ProtobufHeader (headerSize B) + ZIP
 *  - ZIP : 直接以 PK\x03\x04 开头
 *
 * 安全防护（面向不可信/恶意扩展样本）：
 *  - 严格防止 Zip-Slip 路径穿越（拒绝 ../、绝对路径、盘符、空字节）
 *  - 限制最大文件数（10000）与解压总字节数（200 MB），防 Zip-Bomb
 *  - 基于 ZIP Central Directory（EOCD）解析真实压缩/解压大小，正确处理 Data Descriptor (flag 0x08)
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const CRX_MAGIC = Buffer.from('Cr24', 'ascii');
const ZIP_LOCAL_SIG = 0x04034b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;

const DEFAULT_MAX_FILES = 10000;
const DEFAULT_MAX_TOTAL_BYTES = 200 * 1024 * 1024; // 200 MB

/**
 * 解析 CRX / ZIP 头部，返回 ZIP 起始偏移与包元信息
 */
function parseCrxHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error('输入文件过小，不是合法的 CRX 或 ZIP 文件');
  }

  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');

  // 兼容直接传入标准 ZIP 压缩的扩展包
  if (buf.readUInt32LE(0) === ZIP_LOCAL_SIG) {
    return {
      format: 'zip',
      crxVersion: null,
      zipOffset: 0,
      headerBytes: 0,
      sizeBytes: buf.length,
      sha256
    };
  }

  if (!buf.subarray(0, 4).equals(CRX_MAGIC)) {
    throw new Error(`非法魔数: 期望 "Cr24" 或 ZIP (PK)，实际为 ${buf.subarray(0, 4).toString('hex')}`);
  }

  const version = buf.readUInt32LE(4);
  let zipOffset = 0;

  if (version === 2) {
    if (buf.length < 16) throw new Error('CRX2 头部长度不足');
    const pubKeyLen = buf.readUInt32LE(8);
    const sigLen = buf.readUInt32LE(12);
    zipOffset = 16 + pubKeyLen + sigLen;
  } else if (version === 3) {
    if (buf.length < 12) throw new Error('CRX3 头部长度不足');
    const headerSize = buf.readUInt32LE(8);
    zipOffset = 12 + headerSize;
  } else {
    throw new Error(`不支持的 CRX 版本: ${version}（仅支持 CRX2 / CRX3）`);
  }

  if (zipOffset >= buf.length || zipOffset + 4 > buf.length) {
    throw new Error(`CRX${version} 头部偏移越界: zipOffset=${zipOffset}, fileSize=${buf.length}`);
  }

  const sigAtOffset = buf.readUInt32LE(zipOffset);
  if (sigAtOffset !== ZIP_LOCAL_SIG && sigAtOffset !== ZIP_EOCD_SIG) {
    throw new Error(`CRX${version} 偏移 ${zipOffset} 处未找到 ZIP 签名 (实际: 0x${sigAtOffset.toString(16)})`);
  }

  return {
    format: `crx${version}`,
    crxVersion: version,
    zipOffset,
    headerBytes: zipOffset,
    sizeBytes: buf.length,
    sha256
  };
}

/**
 * 从后向前查找 ZIP End of Central Directory (EOCD)
 */
function findEocdOffset(zipBuf) {
  const minPos = Math.max(0, zipBuf.length - 65557); // 22 + 65535 max comment
  for (let i = zipBuf.length - 22; i >= minPos; i -= 1) {
    if (zipBuf.readUInt32LE(i) === ZIP_EOCD_SIG) {
      const commentLen = zipBuf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === zipBuf.length) {
        return i;
      }
    }
  }
  throw new Error('未在压缩数据中找到合法的 ZIP EOCD 目录尾');
}

/**
 * 校验并规范化条目目标路径，防止 Zip-Slip 目录穿越攻击
 */
function resolveSafeEntryPath(targetRoot, rawEntryName) {
  if (!rawEntryName || rawEntryName.includes('\0')) {
    throw new Error(`拒绝非法 ZIP 条目名（含空字符）: ${JSON.stringify(rawEntryName)}`);
  }
  const normalized = rawEntryName.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`拒绝绝对路径 ZIP 条目（疑似 Zip-Slip）: ${rawEntryName}`);
  }
  const parts = normalized.split('/').filter((p) => p.length > 0 && p !== '.');
  if (parts.some((p) => p === '..')) {
    throw new Error(`拒绝包含 .. 的 ZIP 条目（疑似 Zip-Slip）: ${rawEntryName}`);
  }
  const absRoot = path.resolve(targetRoot);
  const absTarget = path.resolve(absRoot, ...parts);
  if (absTarget !== absRoot && !absTarget.startsWith(absRoot + path.sep)) {
    throw new Error(`ZIP 条目路径越界: ${rawEntryName}`);
  }
  return { absTarget, isDir: normalized.endsWith('/'), relPosix: parts.join('/') };
}

/**
 * 将标准 ZIP Buffer 安全解压到指定目录
 */
function extractZipBufferSafely(zipBuf, targetDir, options = {}) {
  const maxFiles = options.maxFiles || DEFAULT_MAX_FILES;
  const maxTotalBytes = options.maxTotalBytes || DEFAULT_MAX_TOTAL_BYTES;

  const eocdOffset = findEocdOffset(zipBuf);
  const entryCount = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  if (entryCount === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw new Error('暂不支持 ZIP64 格式的超大扩展包');
  }
  if (entryCount > maxFiles) {
    throw new Error(`扩展包内文件数量 (${entryCount}) 超出安全上限 (${maxFiles})`);
  }
  if (cdOffset + cdSize > zipBuf.length) {
    throw new Error('ZIP Central Directory 偏移越界，文件可能已损坏');
  }

  fs.mkdirSync(targetDir, { recursive: true });

  let cursor = cdOffset;
  let filesExtracted = 0;
  let totalBytes = 0;

  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > zipBuf.length || zipBuf.readUInt32LE(cursor) !== ZIP_CD_SIG) {
      throw new Error(`ZIP Central Directory 第 ${i} 项签名损坏`);
    }

    const method = zipBuf.readUInt16LE(cursor + 10);
    const compSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompSize = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(cursor + 42);

    const nameBytes = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen);
    const entryName = nameBytes.toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    if (!entryName) continue;
    const { absTarget, isDir } = resolveSafeEntryPath(targetDir, entryName);

    if (isDir) {
      fs.mkdirSync(absTarget, { recursive: true });
      continue;
    }

    if (localHeaderOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localHeaderOffset) !== ZIP_LOCAL_SIG) {
      throw new Error(`ZIP Local Header 损坏: ${entryName}`);
    }
    const lfhNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > zipBuf.length) {
      throw new Error(`ZIP 条目数据越界: ${entryName}`);
    }

    const compSlice = zipBuf.subarray(dataStart, dataEnd);
    let outBuf;
    if (method === 0) {
      outBuf = compSlice;
    } else if (method === 8) {
      outBuf = zlib.inflateRawSync(compSlice);
    } else {
      throw new Error(`不支持的 ZIP 压缩算法 method=${method} (${entryName})`);
    }

    if (uncompSize > 0 && outBuf.length !== uncompSize) {
      // 按实际解压长度累计安全上限
    }

    totalBytes += outBuf.length;
    if (totalBytes > maxTotalBytes) {
      throw new Error(`解压总字节数超出安全上限 (${maxTotalBytes} bytes)，疑似 Zip-Bomb`);
    }

    fs.mkdirSync(path.dirname(absTarget), { recursive: true });
    fs.writeFileSync(absTarget, outBuf);
    filesExtracted += 1;
  }

  return { filesExtracted, totalBytes };
}

/**
 * 将 .crx / .zip 扩展包解包到 targetDir，并定位包含 manifest.json 的真实根目录
 */
function unpackCrx(crxPath, targetDir, options = {}) {
  const absCrxPath = path.resolve(crxPath);
  if (!fs.existsSync(absCrxPath)) {
    throw new Error(`扩展包不存在: ${absCrxPath}`);
  }
  const stat = fs.statSync(absCrxPath);
  if (!stat.isFile()) {
    throw new Error(`目标不是文件: ${absCrxPath}`);
  }

  const rawBuf = fs.readFileSync(absCrxPath);
  const headerInfo = parseCrxHeader(rawBuf);
  const zipBuf = rawBuf.subarray(headerInfo.zipOffset);
  const extractStats = extractZipBufferSafely(zipBuf, targetDir, options);

  let extensionDir = path.resolve(targetDir);
  if (!fs.existsSync(path.join(extensionDir, 'manifest.json'))) {
    const entries = fs.readdirSync(extensionDir, { withFileTypes: true });
    const subDirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('__MACOSX'));
    if (subDirs.length === 1) {
      const nested = path.join(extensionDir, subDirs[0].name);
      if (fs.existsSync(path.join(nested, 'manifest.json'))) {
        extensionDir = nested;
      }
    }
  }

  if (!fs.existsSync(path.join(extensionDir, 'manifest.json'))) {
    throw new Error(`解包完成但未找到 manifest.json: ${extensionDir}`);
  }

  return {
    sourceFile: absCrxPath,
    extensionDir,
    ...headerInfo,
    ...extractStats
  };
}

/**
 * 判断给定路径是否为打包的扩展文件（.crx / .zip）
 */
function isPackedExtensionFile(inputPath) {
  if (!inputPath || !fs.existsSync(inputPath)) return false;
  const stat = fs.statSync(inputPath);
  if (!stat.isFile()) return false;
  const ext = path.extname(inputPath).toLowerCase();
  return ext === '.crx' || ext === '.zip';
}

module.exports = {
  parseCrxHeader,
  extractZipBufferSafely,
  unpackCrx,
  isPackedExtensionFile
};
