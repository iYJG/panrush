'use strict';

/**
 * OpenList 直链层客户端
 * ------------------------------------------------------------------
 * OpenList 是 AList 的社区分叉，REST API 与其经典端点兼容。
 * 本模块只做「网盘 → 可下载地址」的解析，不拦截、不缓存用户数据。
 *
 * 合规：依赖用户自己部署的 OpenList 实例与自己的账号授权；
 *       OpenList 官方说明只做 HTTP 302 转发，不篡改数据。
 */

const http = require('http');
const https = require('https');
const { URL } = require('url');

const DEFAULT_TIMEOUT = 20000;

function joinUrl(base, p) {
  return String(base || '').replace(/\/+$/, '') + '/' + String(p || '').replace(/^\/+/, '');
}

/** 原生 JSON 请求（零依赖） */
function apiRequest(baseUrl, pathname, opt = {}) {
  const method = opt.method || 'GET';
  const url = new URL(joinUrl(baseUrl, pathname) + (opt.query || ''));
  const transport = url.protocol === 'https:' ? https : http;
  const body = opt.body != null ? JSON.stringify(opt.body) : null;
  const headers = Object.assign({
    Accept: 'application/json',
  }, opt.headers || {});
  if (body) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(body);
  }

  return new Promise((resolve, reject) => {
    const req = transport.request(url, {
      method, headers,
      timeout: opt.timeout || DEFAULT_TIMEOUT,
      rejectUnauthorized: false,
    }, (resp) => {
      const chunks = [];
      resp.on('data', (c) => {
        chunks.push(c);
        if (Buffer.concat(chunks).length > 12 * 1024 * 1024) req.destroy(new Error('响应过大'));
      });
      resp.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try { json = JSON.parse(text); } catch (_) {
          return reject(new Error(`OpenList 返回非 JSON（HTTP ${resp.statusCode}）：${text.slice(0, 200)}`));
        }
        if (json.code != null && json.code !== 200) {
          const err = new Error(json.message || `OpenList API 错误 code=${json.code}`);
          err.code = json.code;
          return reject(err);
        }
        resolve(json.data !== undefined ? json.data : json);
      });
    });
    req.on('timeout', () => req.destroy(new Error('OpenList 请求超时')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

class OpenListClient {
  constructor(cfg = {}) {
    this.baseUrl = String(cfg.baseUrl || '').replace(/\/+$/, '');
    this.username = cfg.username || '';
    this.password = cfg.password || '';
    this.token = cfg.token || '';
    this.timeout = cfg.timeout || DEFAULT_TIMEOUT;
  }

  get configured() { return !!this.baseUrl; }

  _authHeaders() {
    const h = {};
    if (this.token) h.Authorization = this.token;
    return h;
  }

  _req(pathname, opt = {}) {
    return apiRequest(this.baseUrl, pathname, Object.assign({
      timeout: this.timeout,
      headers: Object.assign(this._authHeaders(), opt.headers || {}),
    }, opt));
  }

  /** 登录并缓存 token；失败时给出明确错误（不写日志、不回传密码） */
  async login() {
    if (!this.baseUrl) throw new Error('未配置 OpenList 地址');
    if (this.token) return this.token;
    if (!this.username || !this.password) {
      throw new Error('OpenList 未配置 token，且缺少用户名/密码');
    }
    const data = await this._req('/api/auth/login', {
      method: 'POST',
      body: { username: this.username, password: this.password },
    });
    this.token = (data && (data.token || data.access_token)) || '';
    if (!this.token) throw new Error('OpenList 登录未返回 token');
    return this.token;
  }

  /** 测试连接：先试 token，失败再尝试登录 */
  async test() {
    await this.login();
    const info = await this._req('/api/public/settings');
    return {
      ok: true,
      baseUrl: this.baseUrl,
      version: info && (info.version || 'unknown'),
      hasToken: !!this.token,
    };
  }

  /** 列出已挂载存储 */
  async listStorages() {
    await this.login();
    const list = await this._req('/api/admin/storage/list');
    return Array.isArray(list) ? list.map((s) => ({
      id: s.id,
      path: s.path,
      driver: s.driver,
      status: s.status,
      order: s.order,
    })) : [];
  }

  /** 浏览目录 */
  async listFiles(dirPath = '/', opt = {}) {
    await this.login();
    const data = await this._req('/api/fs/list', {
      method: 'POST',
      body: {
        path: dirPath,
        password: opt.password || '',
        page: opt.page || 1,
        per_page: opt.perPage || 100,
        refresh: !!opt.refresh,
      },
    });
    const content = (data && data.content) || [];
    return {
      path: dirPath,
      total: data && data.total != null ? data.total : content.length,
      files: content.map((f) => ({
        name: f.name,
        path: f.path,
        isDir: !!f.is_dir,
        size: f.size || 0,
        modified: f.modified || null,
        sign: f.sign || '',
        thumb: f.thumb || '',
      })),
    };
  }

  /** 获取文件详情（含 sign，用于生成直链） */
  async getFile(filePath) {
    await this.login();
    const data = await this._req('/api/fs/get', {
      method: 'POST',
      body: { path: filePath, password: '', refresh: false },
    });
    if (!data) throw new Error('文件不存在');
    return {
      name: data.name,
      path: data.path,
      isDir: !!data.is_dir,
      size: data.size || 0,
      sign: data.sign || '',
      rawUrl: data.raw_url || '',
      header: data.header || {},
    };
  }

  /**
   * 按关键词搜索文件（用于解析失败时按文件名兜底）
   * OpenList 的 /api/fs/search 在挂载内做索引搜索。
   */
  async searchFiles(keywords, opt = {}) {
    await this.login();
    const data = await this._req('/api/fs/search', {
      method: 'POST',
      body: {
        parent: opt.parent || '/',
        keywords: String(keywords || ''),
        scope: opt.scope != null ? opt.scope : 0,
        page: opt.page || 1,
        per_page: opt.perPage || 50,
        password: opt.password || '',
      },
    });
    const content = (data && data.content) || [];
    return content.map((f) => ({
      name: f.name,
      path: f.parent ? `${String(f.parent).replace(/\/+$/, '')}/${f.name}` : f.name,
      isDir: !!f.is_dir,
      size: f.size || 0,
    }));
  }

  /**
   * 生成文件直链地址。
   * OpenList 的 /d/<路径> 端点会做 HTTP 302 跳转到网盘官方直链；
   * 若文件带 sign 则必须带上。
   */
  directUrl(filePath, sign = '') {
    const encoded = filePath.split('/').map((seg) => encodeURIComponent(seg)).join('/');
    const base = joinUrl(this.baseUrl, '/d' + (encoded.startsWith('/') ? encoded : '/' + encoded));
    return sign ? `${base}?sign=${encodeURIComponent(sign)}` : base;
  }

  /**
   * 把 OpenList 文件转换为下载任务参数。
   * 返回的 url 是 /d/ 直链；headers 里带 OpenList 的 token（如实例需要鉴权）。
   */
  async toDownloadSpec(filePath, opt = {}) {
    const info = await this.getFile(filePath);
    if (info.isDir) throw new Error('目标是目录，请选择具体文件');
    const url = info.rawUrl || this.directUrl(filePath, info.sign);
    const headers = Object.assign({}, info.header || {});
    // 私有实例需要在 /d/ 请求上携带 Authorization
    if (this.token && url.startsWith(this.baseUrl)) headers.Authorization = this.token;

    return {
      url,
      headers,
      name: info.name,
      size: info.size,
      platform: detectPlatform(url, info.name),
      // 直链过期时：重新向 OpenList 取一次 raw_url
      refresh: async () => {
        const fresh = await this.getFile(filePath);
        const freshUrl = fresh.rawUrl || this.directUrl(filePath, fresh.sign);
        const freshHeaders = Object.assign({}, fresh.header || {});
        if (this.token && freshUrl.startsWith(this.baseUrl)) freshHeaders.Authorization = this.token;
        return { url: freshUrl, headers: freshHeaders };
      },
    };
  }
}

/** 按 URL / 文件名识别网盘平台，用于套用连接数预设 */
function detectPlatform(url, name) {
  const s = `${url || ''} ${name || ''}`.toLowerCase();
  if (/pan\.baidu\.com|baidupcs|yun\.baidu/.test(s)) return 'baidu';
  if (/quark\.cn|pan\.quark/.test(s)) return 'quark';
  if (/alipan|aliyundrive/.test(s)) return 'aliyun';
  if (/xunlei|pan\.xunlei/.test(s)) return 'xunlei';
  if (/123pan|123684|123865/.test(s)) return '123pan';
  if (/pikpak/.test(s)) return 'pikpak';
  if (/189cloud|cloud\.189/.test(s)) return '189';
  if (/139yun|yun\.139/.test(s)) return '139';
  if (/uc\.cn|drive\.uc/.test(s)) return 'uc';
  if (/lanzou/.test(s)) return 'lanzou';
  if (/weiyun|weiyun\.qq/.test(s)) return 'weiyun';
  if (/terabox/.test(s)) return 'terabox';
  return 'direct';
}

/**
 * 解析用户输入的链接：
 *  - http(s) 直链 → 直接作为任务
 *  - OpenList 分享路径（/d/xxx 或完整 URL）→ 需配置实例
 *  - 网盘分享短链 → 返回引导信息（OpenList 需先挂载该网盘）
 */
function parseInput(input, baseUrl) {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('链接不能为空');
  let u;
  try { u = new URL(raw); } catch (_) { throw new Error('链接格式不正确（需以 http:// 或 https:// 开头）'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('仅支持 http/https 链接');

  const platform = detectPlatform(raw, '');

  // 指向用户自己的 OpenList 实例 → 直接是可下载直链
  let isOwnOpenList = false;
  if (baseUrl) {
    try { isOwnOpenList = u.host === new URL(baseUrl).host; } catch (_) {}
  }

  return {
    url: raw,
    platform: isOwnOpenList ? 'direct' : platform,
    isOpenListLink: u.pathname.startsWith('/d/'),
    needMount: !isOwnOpenList && platform !== 'direct' && u.pathname.length < 40,
    note: isOwnOpenList
      ? '已识别为本机 OpenList 直链'
      : (platform !== 'direct'
        ? `识别为 ${platform} 链接；若这是分享链接，请先在 OpenList 中挂载对应网盘，再从文件浏览器选择文件`
        : '已识别为 HTTP 直链'),
  };
}

module.exports = { OpenListClient, detectPlatform, parseInput, apiRequest };
