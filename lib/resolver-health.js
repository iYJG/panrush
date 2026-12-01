'use strict';

/**
 * resolver-health.js — 解析层健康自检
 * ------------------------------------------------------------------
 * 目的：网盘接口是平台私有的、随时可能变更。本模块用「无副作用的探测
 * 请求」定期确认每个解析链路是否还活着，让你在粘贴链接之前就知道
 * 哪一层挂了，而不是等到解析失败才一头雾水。
 *
 * 探测原则（不碰用户数据、不消耗配额、不触发转存）：
 *   1. 用明显无效的参数打接口。只要它还返回「该接口自己的 JSON 错误结构」，
 *      就说明接口本身还在 —— 返回业务错误码是正常现象，不是故障。
 *      （实测：夸克用 HTTP 404 携带 {code:41006}，阿里用 404 携带
 *        {code:"NotFound.ShareLink"}，因此必须 JSON 优先于 HTTP 状态判断）
 *   2. 若接口改成返回 HTML / 空 body / 字段结构变了 → 判定「疑似变更」。
 *   3. 若被重定向到登录页，或带着 Cookie 仍返回未登录码 → 判定「需要登录」。
 *   4. 网络层失败 → 判定「无法连接」。
 *
 * 状态语义：
 *   ok          链路正常
 *   changed     接口疑似变更（平台改版，需要适配代码）
 *   nologin     需要登录（不是接口坏了）
 *   degraded    平台服务端异常（等它自己好）
 *   unavailable 本机网络/DNS/超时问题
 *   skip        未配置（例如没配 OpenList）
 */

const { request } = require('./share-resolver');

const UA_QUARK_CHANNEL = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch';
const UA_BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.61 Safari/537.36';

const S = {
  OK: 'ok',
  CHANGED: 'changed',
  NOLOGIN: 'nologin',
  DEGRADED: 'degraded',
  UNAVAILABLE: 'unavailable',
  SKIP: 'skip',
};

const STATUS_LABEL = {
  ok: '正常',
  changed: '接口疑似变更',
  nologin: '需要登录',
  degraded: '平台服务端异常',
  unavailable: '无法连接',
  skip: '未配置',
};

/** 严重度排序，用于汇总某平台的最终状态 */
const SEVERITY = { ok: 0, skip: 1, nologin: 2, degraded: 3, unavailable: 3, changed: 4 };

const PLATFORM_LABEL = {
  quark: '夸克网盘',
  baidu: '百度网盘',
  aliyun: '阿里云盘',
  openlist: 'OpenList',
};

/** 各平台「需要登录」的业务码 */
const LOGIN_CODES = {
  quark: [40001, '40001'],
  baidu: [-6, '6', '2'],
  aliyun: ['AccessTokenInvalid', 'InvalidSecurityToken', 'Unauthorized'],
};

const REDIRECT_CODES = [301, 302, 303, 307, 308];

/** 从响应体里挑出业务错误码（0 也是有效值） */
function pickCode(j) {
  if (!j) return null;
  if (typeof j.code === 'number') return j.code;
  if (typeof j.code === 'string' && j.code) return j.code;
  if (typeof j.errno === 'number') return j.errno;
  if (typeof j.error_code === 'number') return j.error_code;
  if (typeof j.errorCode === 'number') return j.errorCode;
  return null;
}

function isLoginCode(platform, code) {
  if (code == null) return false;
  const list = LOGIN_CODES[platform] || [];
  return list.some((c) => c === code || String(c) === String(code));
}

/**
 * 把一次接口响应归类。
 * 关键点：JSON 优先于 HTTP 状态 —— 业务错误码（含 4xx 状态下的）是「健康」信号。
 *
 * @param {object} resp request() 的返回
 * @param {{platform?:string, hasCookie?:boolean}} [ctx]
 */
function classifyJsonResponse(resp, ctx = {}) {
  const st = resp.status;
  const platform = ctx.platform;
  const hasCookie = !!ctx.hasCookie;
  const j = resp.json;

  if (REDIRECT_CODES.includes(st)) {
    return { status: S.NOLOGIN, detail: `请求被重定向（HTTP ${st}），多半跳到了登录页` };
  }

  // ---- 有 JSON：按结构判定，业务错误码视为接口健康 ----
  if (j) {
    if (st >= 500) {
      return { status: S.DEGRADED, detail: `返回 HTTP ${st}，平台服务端异常` };
    }
    const code = pickCode(j);
    if (code == null) {
      return { status: S.CHANGED, detail: '返回结构里找不到预期错误码字段，响应格式可能已变更' };
    }
    if (isLoginCode(platform, code)) {
      return hasCookie
        ? { status: S.NOLOGIN, detail: `带登录态调用仍返回未登录码 ${code}，登录态已失效` }
        : { status: S.OK, detail: `接口可用（未登录，返回码 ${code}）` };
    }
    const msg = String(j.message || j.show_msg || j.errmsg || j.msg || '');
    if (/未登录|请登录|登录失效|未授权|unauthorized|not login/i.test(msg)) {
      return hasCookie
        ? { status: S.NOLOGIN, detail: `带登录态调用仍提示未登录（${msg.slice(0, 40)}）` }
        : { status: S.OK, detail: '接口可用（需要登录）' };
    }
    return { status: S.OK, detail: `接口可用（探测返回码 ${code}）` };
  }

  // ---- 无 JSON：只能靠 HTTP 状态和页面特征判断 ----
  if (st === 401 || st === 403) {
    return { status: S.NOLOGIN, detail: `返回 HTTP ${st}，凭证被拒绝` };
  }
  if (st >= 500) {
    return { status: S.DEGRADED, detail: `返回 HTTP ${st}，平台服务端异常` };
  }
  const text = String(resp.text || '');
  if (/passport\.(baidu|quark)\.com|account\.quark\.cn|请登录后继续/i.test(text)) {
    return { status: S.NOLOGIN, detail: '返回登录页 HTML，需要重新登录' };
  }
  // 带登录态反而被网关拒绝：多半是 Cookie 含非法字符，不是接口变更
  if (st === 405 && hasCookie) {
    return { status: S.NOLOGIN, detail: '带登录态请求被网关拒绝（HTTP 405），Cookie 可能已损坏，请重新扫码登录' };
  }
  if (st === 404 || st === 410 || st === 405) {
    return { status: S.CHANGED, detail: `接口返回 HTTP ${st} 且不带业务码，路径可能已下线或迁移` };
  }
  return { status: S.CHANGED, detail: `不再返回 JSON（HTTP ${st}），响应格式可能已从接口变成网页` };
}

/** 统一包装：计时 + 捕获网络异常 */
async function timed(fn) {
  const t0 = Date.now();
  try {
    const r = await fn();
    return Object.assign({ latencyMs: Date.now() - t0 }, r);
  } catch (e) {
    return {
      status: S.UNAVAILABLE,
      detail: (e && e.message) || '请求失败',
      latencyMs: Date.now() - t0,
    };
  }
}

// ---------- 各平台探测 ----------

function quarkHeaders(cookie) {
  const h = {
    'User-Agent': UA_QUARK_CHANNEL,
    Referer: 'https://pan.quark.cn/',
    Origin: 'https://pan.quark.cn',
    Accept: 'application/json',
  };
  if (cookie) h.Cookie = cookie;
  return h;
}

/** 夸克：分享元信息接口（解析第一跳） */
async function probeQuarkShare(cookie) {
  const resp = await request(
    `https://pan.quark.cn/1/clouddrive/share/sharepage/token?pr=ucpro&fr=pc&__dt=${Date.now()}`,
    {
      method: 'POST',
      headers: quarkHeaders(cookie),
      body: { pwd_id: 'panrushhealthprobe', passcode: '' },
      timeout: 8000,
    });
  return classifyJsonResponse(resp, { platform: 'quark', hasCookie: !!cookie });
}

/** 夸克：取直链接口（解析最后一跳，也是最容易被风控的一环） */
async function probeQuarkDownload(cookie) {
  const resp = await request(
    'https://drive-pc.quark.cn/1/clouddrive/file/download?entry=ft&fr=pc&pr=ucpro',
    {
      method: 'POST',
      headers: quarkHeaders(cookie),
      body: {
        fids: ['panrushhealthprobe'],
        fids_token: ['panrushhealthprobe'],
        pwd_id: 'panrushhealthprobe',
        stoken: 'panrushhealthprobe',
      },
      timeout: 8000,
    });
  return classifyJsonResponse(resp, { platform: 'quark', hasCookie: !!cookie });
}

/** 夸克：扫码登录接口（返回结构 data.members.token） */
async function probeQuarkQr() {
  const resp = await request('https://uop.quark.cn/cas/ajax/getTokenForQrcodeLogin?client_id=532&v=1.2', {
    headers: { 'User-Agent': UA_QUARK_CHANNEL, Referer: 'https://pan.quark.cn/' },
    timeout: 8000,
  });
  if (!resp.json) return classifyJsonResponse(resp, { platform: 'quark' });
  const d = resp.json.data || {};
  const token = (d.members && d.members.token) || d.token;
  if (!token) return { status: S.CHANGED, detail: '扫码接口未返回 token 字段，参数结构可能已变更' };
  return { status: S.OK, detail: '扫码登录接口可用' };
}

/** 百度：网盘 API 通道（api/list 未登录会稳定返回 errno=-6，是很好的健康信号） */
async function probeBaiduShare(cookie) {
  const headers = {
    'User-Agent': UA_BROWSER,
    Referer: 'https://pan.baidu.com/',
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  };
  if (cookie) headers.Cookie = cookie;
  const resp = await request('https://pan.baidu.com/api/list?dir=%2F&order=name&num=100&page=1', {
    headers,
    timeout: 8000,
  });
  return classifyJsonResponse(resp, { platform: 'baidu', hasCookie: !!cookie });
}

/** 百度：分享页 HTML 结构（解析要从页面里抠 uk/shareid/sign） */
async function probeBaiduPage() {
  const resp = await request('https://pan.baidu.com/s/1panrushhealthprobe', {
    headers: { 'User-Agent': UA_BROWSER, Referer: 'https://pan.baidu.com/', 'Accept-Language': 'zh-CN,zh;q=0.9' },
    timeout: 8000,
  });
  const html = String(resp.text || '');
  if (resp.status >= 500) return { status: S.DEGRADED, detail: `分享页返回 HTTP ${resp.status}` };
  if (/passport\.baidu\.com/i.test(html)) return { status: S.NOLOGIN, detail: '分享页跳转到登录页' };
  // 页面不存在是正常业务结果；关键看站点仍在正常吐页面（而非网关错误页）
  if (html.length > 500 && /百度网盘|yun\.baidu\.com|pan\.baidu\.com/.test(html)) {
    return { status: S.OK, detail: `分享页可访问（HTTP ${resp.status}，页面结构未变）` };
  }
  return { status: S.CHANGED, detail: `分享页返回异常内容（HTTP ${resp.status}，${html.length} 字节）` };
}

/** 百度：扫码登录接口 */
async function probeBaiduQr() {
  const t = Date.now();
  const resp = await request(
    `https://passport.baidu.com/v2/api/getqrcode?lp=pc&qrloginfrom=pc&apiver=v3&tt=${t}&tpl=netdisk&_=${t}`,
    {
      headers: { 'User-Agent': UA_BROWSER, Referer: 'https://pan.baidu.com/', 'Accept-Language': 'zh-CN,zh;q=0.9' },
      timeout: 8000,
    });
  if (!resp.json) return classifyJsonResponse(resp, { platform: 'baidu' });
  if (!resp.json.imgurl && !resp.json.sign) {
    return { status: S.CHANGED, detail: '扫码接口未返回二维码字段，参数结构可能已变更' };
  }
  return { status: S.OK, detail: '扫码登录接口可用' };
}

/** 阿里云盘：分享 token 接口（未登录也会返回 {code} 业务码） */
async function probeAliyun() {
  const resp = await request('https://api.alipan.com/v2/share_link/get_share_token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Canary': 'client=web,app=share,version=v2.3.1',
      Referer: 'https://www.alipan.com/',
      'User-Agent': UA_BROWSER,
    },
    body: { share_id: 'panrushhealthprobe' },
    timeout: 8000,
  });
  return classifyJsonResponse(resp, { platform: 'aliyun' });
}

/** OpenList：连通性（仅在已配置时探测） */
async function probeOpenList(cfg) {
  const baseUrl = String((cfg && cfg.baseUrl) || '').replace(/\/+$/, '');
  if (!baseUrl) return { status: S.SKIP, detail: '未配置 OpenList 实例（不影响分享解析）' };
  const resp = await request(baseUrl + '/api/public/settings', {
    headers: Object.assign({ Accept: 'application/json' }, cfg.token ? { Authorization: cfg.token } : {}),
    timeout: 8000,
  });
  if (resp.status >= 400) {
    return {
      status: resp.status === 401 || resp.status === 403 ? S.NOLOGIN : S.UNAVAILABLE,
      detail: `OpenList 返回 HTTP ${resp.status}`,
    };
  }
  if (!resp.json) return { status: S.UNAVAILABLE, detail: 'OpenList 返回非 JSON，地址可能不对' };
  return { status: S.OK, detail: 'OpenList 实例可访问' };
}

// ---------- 主类 ----------

class ResolverHealth {
  /**
   * @param {object} deps
   * @param {function():object} [deps.getOpenListCfg] 取当前 OpenList 配置（随设置变化）
   * @param {function(string):string} [deps.getCookieFor] 取某平台 Cookie（用于顺带验证登录态）
   * @param {number} [deps.ttlMs] 缓存有效期
   */
  constructor(deps = {}) {
    this.getOpenListCfg = deps.getOpenListCfg || (() => ({}));
    this.getCookieFor = deps.getCookieFor || (() => '');
    this.ttlMs = deps.ttlMs || 10 * 60 * 1000;
    this.cache = null;
    this.cacheAt = 0;
    this.running = null;
  }

  /** 探测项定义（顺序即前端展示顺序） */
  _definitions() {
    const cookie = (p) => {
      try { return this.getCookieFor(p) || ''; } catch (_) { return ''; }
    };
    return [
      { id: 'quark.share', platform: 'quark', label: '分享解析', critical: true, run: () => probeQuarkShare(cookie('quark')) },
      { id: 'quark.download', platform: 'quark', label: '直链获取', critical: true, run: () => probeQuarkDownload(cookie('quark')) },
      { id: 'quark.qr', platform: 'quark', label: '扫码登录', critical: false, run: () => probeQuarkQr() },
      { id: 'baidu.share', platform: 'baidu', label: '分享解析', critical: true, run: () => probeBaiduShare(cookie('baidu')) },
      { id: 'baidu.page', platform: 'baidu', label: '分享页', critical: false, run: () => probeBaiduPage() },
      { id: 'baidu.qr', platform: 'baidu', label: '扫码登录', critical: false, run: () => probeBaiduQr() },
      { id: 'aliyun.share', platform: 'aliyun', label: '分享解析', critical: true, run: () => probeAliyun() },
      { id: 'openlist', platform: 'openlist', label: '实例连通', critical: false, run: () => probeOpenList(this.getOpenListCfg()) },
    ];
  }

  /**
   * 执行自检（带缓存；并发请求时复用同一次检测，避免重复打接口）
   * @param {{force?:boolean}} [opts]
   */
  async check(opts = {}) {
    const now = Date.now();
    if (!opts.force && this.cache && now - this.cacheAt < this.ttlMs) return this.cache;
    if (this.running) return this.running;

    this.running = (async () => {
      const defs = this._definitions();
      const results = await Promise.all(defs.map(async (d) => {
        const r = await timed(d.run);
        return {
          id: d.id,
          platform: d.platform,
          label: d.label,
          critical: !!d.critical,
          status: r.status,
          statusLabel: STATUS_LABEL[r.status] || r.status,
          detail: r.detail,
          latencyMs: r.latencyMs,
        };
      }));

      const byPlatform = {};
      for (const r of results) {
        const p = byPlatform[r.platform]
          || (byPlatform[r.platform] = { platform: r.platform, label: PLATFORM_LABEL[r.platform] || r.platform, status: S.OK, items: [] });
        p.items.push(r);
        if (SEVERITY[r.status] > SEVERITY[p.status]) p.status = r.status;
      }
      for (const p of Object.values(byPlatform)) {
        p.statusLabel = STATUS_LABEL[p.status] || p.status;
        p.usable = p.platform === 'openlist' ? p.status === S.OK : (p.status === S.OK || p.status === S.NOLOGIN);
        p.advice = this._advice(p);
      }

      // OpenList 是可选降级通道，不参与总体健康度判定
      const judged = results.filter((r) => r.platform !== 'openlist');
      const bad = judged.filter((r) => r.status === S.CHANGED);
      const down = judged.filter((r) => r.status === S.UNAVAILABLE || r.status === S.DEGRADED);
      const overall = bad.length ? S.CHANGED : (down.length ? S.DEGRADED : S.OK);

      const snapshot = {
        checkedAt: Date.now(),
        expiresAt: Date.now() + this.ttlMs,
        overall,
        overallLabel: STATUS_LABEL[overall] || overall,
        summary: this._summary(overall, bad, down),
        items: results,
        byPlatform,
        labels: PLATFORM_LABEL,
      };
      this.cache = snapshot;
      this.cacheAt = Date.now();
      return snapshot;
    })();

    try {
      return await this.running;
    } finally {
      this.running = null;
    }
  }

  /** 取缓存（可能为 null） */
  peek() { return this.cache; }

  /** 某个平台当前状态（未探测过返回 null） */
  platformStatus(platform) {
    if (!this.cache) return null;
    return (this.cache.byPlatform || {})[platform] || null;
  }

  _summary(overall, bad, down) {
    if (overall === S.OK) return '解析层全部正常';
    if (overall === S.CHANGED) {
      const names = [...new Set(bad.map((r) => `${PLATFORM_LABEL[r.platform] || r.platform}·${r.label}`))];
      return `${names.join('、')} 疑似接口变更，可能影响解析`;
    }
    const names = [...new Set(down.map((r) => `${PLATFORM_LABEL[r.platform] || r.platform}·${r.label}`))];
    return `${names.join('、')} 暂时不可达（多为网络或平台波动）`;
  }

  _advice(p) {
    if (p.status === S.OK) return '解析链路正常，可直接粘贴分享链接';
    if (p.status === S.SKIP) return '未配置，不影响分享解析';
    if (p.status === S.NOLOGIN) return '接口在，但需要重新登录（扫码或粘贴 Cookie）';
    if (p.status === S.DEGRADED) return '平台服务端波动，稍后重试一般会恢复';
    if (p.status === S.UNAVAILABLE) return '本机网络或代理问题，检查能否正常访问该网盘';
    if (p.status === S.CHANGED) {
      if (p.platform === 'openlist') return '实例地址可能不对，重新填写后测试连接';
      return '平台可能改了接口，可先用直链或 OpenList 文件浏览绕过';
    }
    return '';
  }
}

module.exports = { ResolverHealth, STATUS_LABEL, STATE: S, classifyJsonResponse };
