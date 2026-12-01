'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

// ---------- 时间 ----------
function now() { return Date.now(); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function formatBytes(n, digits = 1) {
  if (n == null || !isFinite(n)) return '-';
  if (n < 0) return '-' + formatBytes(-n, digits);
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = Number(n);
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 ? 0 : digits)} ${units[i]}`;
}

function formatSpeed(bytesPerSec) {
  if (!bytesPerSec || bytesPerSec <= 0) return '0 B/s';
  return formatBytes(bytesPerSec) + '/s';
}

function formatEta(seconds) {
  if (!isFinite(seconds) || seconds < 0) return '--';
  if (seconds < 60) return `${Math.ceil(seconds)} 秒`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${Math.ceil(seconds % 60)} 秒`;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return `${h} 小时 ${m} 分`;
}

// ---------- ID / 哈希 ----------
let idCounter = 0;
function uid(prefix = '') {
  idCounter = (idCounter + 1) % 1e6;
  return `${prefix}${Date.now().toString(36)}${idCounter.toString(36).padStart(3, '0')}${crypto.randomBytes(2).toString('hex')}`;
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (c) => hash.update(c));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

// ---------- 路径 ----------
function safeBasename(name, fallback = 'download.bin') {
  if (!name) return fallback;
  let s = String(name).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
  // Windows 保留名
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i.test(s)) s = '_' + s;
  return s.slice(0, 180) || fallback;
}

function uniqueFilePath(dir, desiredName) {
  const base = safeBasename(desiredName);
  const ext = path.extname(base);
  const stem = path.basename(base, ext);
  let candidate = path.join(dir, base);
  let i = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${stem} (${i})${ext}`);
    i++;
    if (i > 9999) break;
  }
  return candidate;
}

// ---------- 目录（自定义保存位置）----------

/** 展开 ~ 与 ~/，其余原样返回（去首尾空白与包裹引号） */
function expandHome(input) {
  if (input == null) return '';
  let s = String(input).trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').trim();
  if (!s) return '';
  if (s === '~') return require('os').homedir();
  if (/^~[\\/]/.test(s)) return path.join(require('os').homedir(), s.slice(2));
  return s;
}

/**
 * 把用户输入的路径规范成绝对路径：
 *  - 支持 ~ / ~/xxx
 *  - 相对路径按 baseDir 解析（服务端固定传项目根目录，避免受启动目录影响）
 *  - 统一分隔符与末尾斜杠
 */
function resolveDir(input, baseDir = process.cwd()) {
  const s = expandHome(input);
  if (!s) return '';
  const abs = path.isAbsolute(s) ? s : path.resolve(baseDir, s);
  const norm = path.normalize(abs);
  // 保留盘符根（C:\）与 POSIX 根（/）的尾部分隔符，其余去掉
  return norm.length > 3 && /[\\/]$/.test(norm) ? norm.slice(0, -1) : norm;
}

/**
 * 确保目录存在且真的可写。
 * 只 mkdir + 写一个临时文件验证，不信任 access(W_OK)：
 * Windows 上网络盘、只读挂载、受控文件夹访问都能骗过 access。
 */
async function ensureDir(dir, { testWrite = true } = {}) {
  const target = path.resolve(dir);
  // 逐级往上找第一个存在的祖先：只要它不是文件夹，就不可能在这个路径下建目录
  let probePath = target;
  for (;;) {
    const st = await fsp.stat(probePath).catch(() => null);
    if (st) {
      if (!st.isDirectory()) {
        const err = new Error(`「${probePath}」不是文件夹，无法在其下创建目录`);
        err.code = 'ENOTDIR_PATH';
        throw err;
      }
      break;
    }
    const parent = path.dirname(probePath);
    if (parent === probePath) break;
    probePath = parent;
  }
  try {
    await fsp.mkdir(target, { recursive: true });
  } catch (e) {
    const err = new Error(`无法创建目录「${target}」：${e.code === 'EACCES' || e.code === 'EPERM' ? '没有写入权限' : e.message}`);
    err.code = e.code || 'EMKDIR';
    throw err;
  }
  if (testWrite) {
    const probe = path.join(target, `.panrush-write-test-${process.pid}-${Date.now().toString(36)}`);
    try {
      await fsp.writeFile(probe, 'ok');
      await fsp.unlink(probe);
    } catch (e) {
      const err = new Error(`「${target}」不可写：${e.code === 'EACCES' || e.code === 'EPERM' ? '没有写入权限' : e.message}`);
      err.code = e.code || 'EWRITE';
      throw err;
    }
  }
  return target;
}

/** 目录所在卷的剩余/总容量（statfs 不可用时返回 null） */
async function diskSpace(dir) {
  try {
    const s = await fsp.statfs(await ensureDir(dir, { testWrite: false }));
    const free = Number(s.bavail) * Number(s.bsize);
    const total = Number(s.blocks) * Number(s.bsize);
    if (!isFinite(free) || !isFinite(total) || total <= 0) return { free: null, total: null };
    return { free, total };
  } catch (_) {
    return { free: null, total: null };
  }
}

/** 列出可用的盘符 / 根（Windows 探测 A–Z，其它平台只有 /） */
async function listRoots() {
  if (process.platform !== 'win32') return [{ label: '/', path: '/' }];
  const roots = [];
  const probes = [];
  for (let i = 65; i <= 90; i++) {
    const letter = String.fromCharCode(i);
    const p = `${letter}:\\`;
    probes.push(fsp.access(p).then(() => roots.push({ label: `${letter}:`, path: p })).catch(() => {}));
  }
  await Promise.all(probes);
  roots.sort((a, b) => a.label.localeCompare(b.label));
  return roots.length ? roots : [{ label: 'C:', path: 'C:\\' }];
}

// ---------- JSON 持久化（原子写）----------
async function readJSON(file, fallback) {
  try {
    const txt = await fsp.readFile(file, 'utf8');
    return JSON.parse(txt);
  } catch (e) {
    return fallback;
  }
}

async function writeJSONAtomic(file, obj) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(obj, null, 2), 'utf8');
  await fsp.rename(tmp, file);
}

// ---------- HTTP ----------
function parseRangeHeader(value) {
  // bytes=start-end / bytes=start- / bytes=-suffix
  if (!value) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(value).trim());
  if (!m) return null;
  if (m[1] === '' && m[2] === '') return null;
  if (m[1] === '') return { suffix: parseInt(m[2], 10) };
  const start = parseInt(m[1], 10);
  const end = m[2] === '' ? null : parseInt(m[2], 10);
  if (!Number.isFinite(start) || start < 0) return null;
  if (end != null && (!Number.isFinite(end) || end < start)) return null;
  return { start, end };
}

function contentDispositionFilename(header) {
  if (!header) return null;
  // RFC 5987: filename*=UTF-8''xxx
  const star = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(header);
  if (star) {
    try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')); } catch (_) {}
  }
  const m = /filename\s*=\s*("([^"]*)"|([^;]+))/i.exec(header);
  if (m) return (m[2] || m[3] || '').trim();
  return null;
}

function headersToObject(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof headers.forEach === 'function') {
    headers.forEach((v, k) => { out[k] = v; });
  } else {
    Object.assign(out, headers);
  }
  return out;
}

function pickHeaders(obj, keys) {
  const out = {};
  if (!obj) return out;
  for (const k of keys) {
    const found = Object.keys(obj).find((x) => x.toLowerCase() === k.toLowerCase());
    if (found != null && obj[found] != null) out[found] = obj[found];
  }
  return out;
}

// ---------- 校验器 ----------
function isStrongETag(v) {
  if (!v) return false;
  const s = String(v).trim();
  if (s.startsWith('W/')) return false;
  return /^"[\x21\x23-\x7e\x80-\uffff]*"$/.test(s);
}

function extractIfRangeValidator(headers) {
  const h = headersToObject(headers);
  const get = (k) => {
    const key = Object.keys(h).find((x) => x.toLowerCase() === k.toLowerCase());
    return key ? h[key] : undefined;
  };
  const etag = get('etag');
  if (etag) return isStrongETag(etag) ? String(etag).trim() : '';
  const last = get('last-modified');
  const date = get('date');
  if (!last || !date) return '';
  const t1 = Date.parse(last), t2 = Date.parse(date);
  if (!isFinite(t1) || !isFinite(t2) || t2 - t1 < 1000) return '';
  return String(last).trim();
}

// ---------- 掩码（敏感信息）----------
function maskSecret(s) {
  if (!s) return '';
  const str = String(s);
  if (str.length <= 8) return '*'.repeat(str.length);
  return str.slice(0, 4) + '****' + str.slice(-4);
}

module.exports = {
  now, sleep, formatBytes, formatSpeed, formatEta, uid,
  sha256File, safeBasename, uniqueFilePath, readJSON, writeJSONAtomic,
  expandHome, resolveDir, ensureDir, diskSpace, listRoots,
  parseRangeHeader, contentDispositionFilename, headersToObject, pickHeaders,
  isStrongETag, extractIfRangeValidator, maskSecret,
};
