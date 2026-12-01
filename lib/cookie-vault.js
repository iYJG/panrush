'use strict';
/**
 * cookie-vault.js — 从本机浏览器自动抽取网盘登录态（Windows）
 *
 * 目标：用户零配置。浏览器已登录网盘 → 这里自动读到 Cookie → 分享链接解析器直接用。
 * 流程：读 Local State 拿 DPAPI 加密的 AES key → Windows DPAPI 解出 key →
 *       SQLite 读 encrypted_value → AES-256-GCM 解密 → 明文 Cookie。
 * 隐私：Cookie 只在内存缓存，不落盘、不进日志、不上传。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const cp = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const IS_WIN = process.platform === 'win32';
const LOCAL = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');

// 浏览器 profile 候选路径（按优先级）
const BROWSERS = [
  { name: 'Edge', base: path.join(LOCAL, 'Microsoft', 'Edge', 'User Data') },
  { name: 'Chrome', base: path.join(LOCAL, 'Google', 'Chrome', 'User Data') },
];

// 关心的域名 → 网盘平台映射
const HOST_PLATFORM = [
  [/[.]?baidu[.]com$/, 'baidu'],
  [/[.]?quark[.]cn$/, 'quark'],
  [/[.]?aliyundrive[.]com$|[.]?alipan[.]com$/, 'aliyun'],
  [/[.]?xunlei[.]com$/, 'xunlei'],
  [/[.]?123pan[.]com$|[.]?123684[.]com$/, '123pan'],
  [/[.]?189[.]cn$/, '189'],
  [/[.]?139[.]com$/, '139'],
  [/[.]?pikpak[.]com$/, 'pikpak'],
  [/[.]?uc[.]cn$/, 'uc'],
];

function platformOfHost(host) {
  const h = String(host || '').toLowerCase();
  for (const [re, name] of HOST_PLATFORM) if (re.test(h)) return name;
  return null;
}

function dpapiUnprotect(b64) {
  if (!IS_WIN) throw new Error('DPAPI 仅支持 Windows');
  const ps = [
    'Add-Type -AssemblyName System.Security',
    '$b=[Convert]::FromBase64String($env:PR_B64)',
    '$r=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Convert]::ToBase64String($r)'
  ].join('\n');
  return cp.execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    encoding: 'utf8',
    windowsHide: true,
    env: Object.assign({}, process.env, { PR_B64: b64 }),
    timeout: 15000,
  }).trim();
}

function aesKeyForBrowser(base) {
  const statePath = path.join(base, 'Local State');
  if (!fs.existsSync(statePath)) return null;
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const enc = state && state.os_crypt && state.os_crypt.encrypted_key;
  if (!enc) return null;
  const blob = Buffer.from(enc, 'base64');
  if (blob.subarray(0, 5).toString('latin1') !== 'DPAPI') return null;
  return Buffer.from(dpapiUnprotect(blob.subarray(5).toString('base64')), 'base64');
}

function decryptValue(enc, aesKey) {
  if (!enc || enc.length < 15) return null;
  const prefix = enc.subarray(0, 3).toString('latin1');
  if (prefix !== 'v10' && prefix !== 'v20') return null; // v20 需 app-bound，暂跳过
  const nonce = enc.subarray(3, 15);
  const tag = enc.subarray(enc.length - 16);
  const ct = enc.subarray(15, enc.length - 16);
  try {
    const dec = crypto.createDecipheriv('aes-256-gcm', aesKey, nonce);
    dec.setAuthTag(tag);
    const raw = Buffer.concat([dec.update(ct), dec.final()]);
    // 部分 Cookie 值含非 ASCII（编码残留），HTTP 头不允许；清洗为可安全传输的字节
    const cleaned = raw.toString('utf8').replace(/[\x00-\x1F\x7F-\uFFFF]/g, '');
    return cleaned || null;
  } catch (_) {
    return null;
  }
}

function findProfiles(base) {
  const out = [];
  if (!fs.existsSync(base)) return out;
  let entries;
  try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const cookiePath = path.join(base, e.name, 'Network', 'Cookies');
    const cookiePath2 = path.join(base, e.name, 'Cookies');
    const p = fs.existsSync(cookiePath) ? cookiePath : (fs.existsSync(cookiePath2) ? cookiePath2 : null);
    if (p) out.push({ profile: e.name, cookiePath: p });
  }
  return out;
}

/**
 * 从单个浏览器抽取所有网盘 Cookie。
 * @returns {{browser:string, cookies:Array<{name,value,host,platform,profile}>}}
 */
function extractFromBrowser(browser) {
  const aesKey = aesKeyForBrowser(browser.base);
  if (!aesKey || aesKey.length !== 32) return { browser: browser.name, cookies: [] };
  const out = [];
  for (const prof of findProfiles(browser.base)) {
    let db;
    try {
      db = new DatabaseSync(prof.cookiePath, { readOnly: true });
      const rows = db.prepare('SELECT host_key, name, encrypted_value FROM cookies').all();
      for (const r of rows) {
        const platform = platformOfHost(r.host_key);
        if (!platform) continue;
        const value = decryptValue(Buffer.from(r.encrypted_value), aesKey);
        if (!value) continue;
        out.push({ name: r.name, value, host: r.host_key, platform, profile: prof.profile, browser: browser.name });
      }
    } catch (_) {
      // 某个 profile 被锁或损坏，跳过，不影响其它
    } finally {
      try { if (db) db.close(); } catch (_) {}
    }
  }
  return { browser: browser.name, cookies: out };
}

/**
 * 从 Chrome/Edge 的 localStorage（leveldb）抽取网盘 token。
 * token 以明文写在 leveldb 的 .log/.ldb 文件里，用模式匹配提取即可，零依赖。
 * 覆盖：夸克 refresh_token、阿里 refresh_token、迅雷 token 等。
 */
const TOKEN_PATTERNS = [
  // JWT 三段式（夸克/阿里 access_token 常是 JWT）
  { re: /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, kind: 'jwt' },
  // leveldb 存储格式：key\x01<varint length>"<value>"
  // refresh_token 后跟 \x01 + 长度字节 + 引号包裹的值
  { re: /refresh_token\x01[\x00-\x7f]{1,6}"([A-Za-z0-9_.\-]{20,})"/g, kind: 'refresh_token', group: 1 },
  // 宽松兜底：refresh_token 后 40 字节内出现的引号长串
  { re: /refresh_token[\s\S]{0,12}"([A-Za-z0-9_.\-]{32,})"/g, kind: 'refresh_token', group: 1 },
];

function extractLocalStorageTokens(browser) {
  const out = [];
  const dirs = [
    path.join(browser.base, 'Default', 'Local Storage', 'leveldb'),
    path.join(browser.base, 'Profile 1', 'Local Storage', 'leveldb'),
  ];
  // origin 关键词 → 平台（只抽取这些站点的 token）
  const ORIGIN_HINTS = [
    [/quark\.cn/i, 'quark'],
    [/alipan\.com|aliyundrive\.com/i, 'aliyun'],
    [/xunlei\.com/i, 'xunlei'],
  ];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    let files;
    try { files = fs.readdirSync(dir); } catch (_) { continue; }
    for (const fn of files) {
      if (!/\.(log|ldb)$/i.test(fn)) continue;
      let buf;
      try { buf = fs.readFileSync(path.join(dir, fn)); } catch (_) { continue; }
      const text = buf.toString('latin1');
      // 先看该文件属于哪些平台
      const plats = new Set();
      for (const [re, p] of ORIGIN_HINTS) if (re.test(text)) plats.add(p);
      if (!plats.size) continue;
      for (const pat of TOKEN_PATTERNS) {
        pat.re.lastIndex = 0;
        let m;
        while ((m = pat.re.exec(text)) !== null) {
          const val = pat.group ? m[pat.group] : m[0];
          for (const p of plats) out.push({ platform: p, name: pat.kind, value: val, browser: browser.name });
        }
      }
    }
  }
  return out;
}

class CookieVault {
  constructor(opts = {}) {
    this.ttlMs = opts.ttlMs || 5 * 60 * 1000;
    this.cache = null;
    this.cacheAt = 0;
    this.lastSources = [];
    this.tokens = [];
    this.validation = {}; // platform -> {valid, checkedAt, reason}
    this.manualCookies = {}; // platform -> Cookie 头字符串（用户手动粘贴，最高优先级）
  }

  /** 批量设置手动 Cookie（来自 config.manualCookies） */
  setManualCookies(map) {
    this.manualCookies = (map && typeof map === 'object') ? map : {};
    this.validation = {};
  }

  /** 设置单个平台的手动 Cookie */
  setManualCookie(platform, header) {
    const h = String(header || '').trim();
    if (h) this.manualCookies[platform] = h;
    else delete this.manualCookies[platform];
    delete this.validation[platform];
    if (h) this.lastSources.push(`手动 Cookie(${platform})`);
  }

  /** 某平台是否拥有可用于解析的 Cookie（自动读取 or 手动粘贴） */
  hasCookie(platform) { return !!this.headerFor(platform); }

  /** 强制刷新（Cookie + localStorage token） */
  refresh() {
    const all = [];
    const tokens = [];
    const sources = [];
    for (const b of BROWSERS) {
      try {
        const r = extractFromBrowser(b);
        all.push(...r.cookies);
        if (r.cookies.length) sources.push(`${b.name} Cookie(${r.cookies.length})`);
      } catch (_) {}
      try {
        const t = extractLocalStorageTokens(b);
        tokens.push(...t);
        if (t.length) sources.push(`${b.name} Token(${t.length})`);
      } catch (_) {}
    }
    this.cache = all;
    this.tokens = tokens;
    this.cacheAt = Date.now();
    this.lastSources = sources;
    this.validation = {}; // 凭证变更后，旧的验证结果作废
    return all;
  }

  /** 取缓存，过期自动刷新 */
  all() {
    if (!this.cache || Date.now() - this.cacheAt > this.ttlMs) this.refresh();
    return this.cache || [];
  }

  /**
   * 取某平台的 Cookie 头字符串（如 "BDUSS=xxx; BAIDUID=yyy"）。
   * 同名 Cookie 去重，优先 .domain 主域。
   */
  headerFor(platform) {
    // 手动粘贴的 Cookie 优先级最高（浏览器锁死时的唯一可靠来源）
    if (this.manualCookies[platform]) return this.manualCookies[platform];
    const map = new Map();
    for (const c of this.all()) {
      if (c.platform !== platform) continue;
      // 主域 cookie（host_key 以 . 开头）优先，避免子域覆盖
      const isMain = c.host.startsWith('.');
      const prev = map.get(c.name);
      if (!prev || (isMain && !prev._main)) {
        map.set(c.name, { value: c.value, _main: isMain });
      }
    }
    if (!map.size) return '';
    return [...map.entries()].map(([k, v]) => `${k}=${v.value}`).join('; ');
  }

  /** 取单个 Cookie 值 */
  get(platform, name) {
    let fallback = null;
    for (const c of this.all()) {
      if (c.platform !== platform || c.name !== name) continue;
      if (c.host.startsWith('.')) return c.value;
      fallback = c.value;
    }
    return fallback;
  }

  /** 已覆盖的平台列表（供前端展示"自动识别到的登录态"，含仅有 token） */
  platforms() {
    const set = new Set();
    for (const c of this.all()) set.add(c.platform);
    for (const t of this.tokens) set.add(t.platform);
    for (const p of Object.keys(this.manualCookies)) set.add(p);
    return [...set];
  }

  /**
   * 真正可用于解析的平台（持有 Cookie 或 token）。
   * 注意：baidu/quark/xunlei 的解析必须 Cookie，token 不算；
   * aliyun 的解析用 token，Cookie 不算。
   */
  readyPlatforms() {
    const set = new Set();
    for (const p of this.platforms()) {
      if (p === 'aliyun') {
        if (this.tokenFor('aliyun') || this.headerFor('aliyun')) set.add(p);
      } else {
        if (this.headerFor(p)) set.add(p); // 其它平台必须有 Cookie
      }
    }
    return [...set];
  }

  /** 诊断：每个平台的凭证类型与可用性 */
  diagnostics() {
    const out = {};
    for (const p of this.platforms()) {
      const cookie = !!this.headerFor(p);
      const token = !!this.tokenFor(p);
      out[p] = {
        cookie,
        token,
        manual: !!this.manualCookies[p],
        ready: this.readyPlatforms().includes(p),
      };
    }
    return out;
  }

  /** 取某平台的 token（优先 refresh_token，其次 jwt） */
  tokenFor(platform, kind) {
    const list = this.tokens.filter((t) => t.platform === platform && (!kind || t.name === kind));
    if (!list.length) return '';
    if (kind) return list[0].value;
    const refresh = list.find((t) => t.name === 'refresh_token');
    return (refresh || list[0]).value;
  }

  sources() { return this.lastSources.slice(); }

  /**
   * 主动验证某平台登录态是否有效。
   * 用轻量 HTTP 接口探测：返回 {valid, reason, checkedAt}。
   * 结果缓存 10 分钟，避免频繁请求。
   */
  async validate(platform, ttlMs = 10 * 60 * 1000) {
    const now = Date.now();
    const cached = this.validation[platform];
    if (cached && now - cached.checkedAt < ttlMs) return cached;
    let result;
    try { result = await this._probe(platform); }
    catch (e) { result = { valid: false, reason: e.message }; }
    result.checkedAt = now;
    this.validation[platform] = result;
    return result;
  }

  async _probe(platform) {
    // 没有任何凭证 → 未登录
    const hasCookie = !!this.headerFor(platform);
    const hasToken = !!this.tokenFor(platform);
    if (!hasCookie && !hasToken) return { valid: false, reason: '未检测到登录态' };

    const https = require('https');
    const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
    const probe = (url, headers) => new Promise((resolve) => {
      const req = https.get(url, { headers, timeout: 12000 }, (res) => {
        let b = '';
        res.on('data', (c) => { b += c; if (b.length > 200000) req.destroy(); });
        res.on('end', () => resolve({ status: res.statusCode, loc: res.headers.location || '', body: b }));
      });
      req.on('error', (e) => resolve({ error: e.message }));
      req.on('timeout', () => { req.destroy(); resolve({ error: '超时' }); });
    });

    if (platform === 'baidu') {
      const r = await probe('https://pan.baidu.com/disk/home', {
        'Cookie': this.headerFor('baidu'), 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9',
      });
      if (r.error) return { valid: false, reason: '网络错误：' + r.error };
      if (r.status === 405 || r.status === 403 || /\/login/.test(r.loc)) {
        return { valid: false, reason: '百度 Cookie 已过期，请在浏览器重新登录' };
      }
      if (r.status === 200) return { valid: true, reason: '百度登录态有效' };
      return { valid: false, reason: `百度探测异常 HTTP ${r.status}` };
    }

    if (platform === 'quark') {
      // 夸克解析依赖 Cookie（localStorage 的 refresh_token 无法直接调分享 API）
      const cookie = this.headerFor('quark');
      if (!cookie) {
        const hasToken = !!this.tokenFor('quark');
        return {
          valid: false,
          reason: hasToken
            ? '只读到夸克 token，读不到浏览器 Cookie（Chrome 运行时会锁定 Cookie 库）。请在设置里手动粘贴夸克 Cookie，或关闭浏览器后刷新。'
            : '未检测到夸克登录态，请在浏览器登录一次夸克网盘',
          needCookie: true,
        };
      }
      const r = await probe('https://pan.quark.cn/1/clouddrive/member?pr=ucpro&fr=pc', {
        'Cookie': cookie, 'User-Agent': UA, 'Referer': 'https://pan.quark.cn/',
      });
      if (r.error) return { valid: false, reason: '网络错误：' + r.error };
      let json = null; try { json = JSON.parse(r.body); } catch (_) {}
      if (json && (json.code === 40001 || json.code === 10000)) {
        return { valid: false, reason: '夸克 Cookie 已过期，请在浏览器重新登录' };
      }
      return { valid: true, reason: '夸克登录态有效' };
    }

    if (platform === 'aliyun') {
      const token = this.tokenFor('aliyun');
      if (!token) return { valid: false, reason: '未检测到阿里 token' };
      return { valid: true, reason: '检测到阿里 refresh_token，有效性将在解析时确认' };
    }

    if (platform === 'xunlei') {
      const cookie = this.headerFor('xunlei');
      if (!cookie) return { valid: false, reason: '未检测到迅雷登录态' };
      return { valid: true, reason: '检测到迅雷 Cookie，有效性将在解析时确认' };
    }

    // 其它平台：有凭证即视为可能有效
    return { valid: true, reason: '已检测到登录态' };
  }

  /** 主动验证所有已识别平台（启动时调用） */
  async validateAll() {
    const platforms = this.platforms();
    const out = {};
    for (const p of platforms) out[p] = await this.validate(p);
    return out;
  }
}

module.exports = { CookieVault, platformOfHost, BROWSERS };
