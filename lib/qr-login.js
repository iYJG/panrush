'use strict';
/**
 * qr-login.js — 官方扫码登录 → 自动获取网盘 Cookie
 * ------------------------------------------------------------------
 * 直接用网盘官方扫码登录接口（与网盘客户端/OpenList 同一套 CAS/QR 流程），
 * 用户用手机 App 扫一下即可拿到自己的 Cookie，无需 F12 手动复制。
 *
 * 支持：夸克网盘、百度网盘
 * 合规：仅调用官方登录接口、仅获取用户自己账号的 Cookie，不破解、不伪造。
 *
 * 流程：start(platform) → 得到二维码 + session → poll(session) 轮询 →
 *       CONFIRMED 时返回 cookie → 由 server 写入 cookie-vault.manualCookies
 */
const crypto = require('crypto');
const https = require('https');
const { request } = require('./share-resolver');
const { generate: generateQr } = require('./qrcode');

/** 二进制请求（保持 Buffer 原样，避免 UTF-8 解码破坏 PNG） */
function fetchBinary(url, headers = {}) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers, timeout: 15000, rejectUnauthorized: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, buffer: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

const UA_QUARK_SCAN = 'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/72.0.3626.81 Safari/537.36 SE 2.X MetaSr 1.0';
const UA_BAIDU_SCAN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.61 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 内存会话：sessionKey -> { platform, createdAt, ...状态数据 }
const sessions = new Map();
const SESSION_TTL = 5 * 60 * 1000;

function cleanExpired() {
  const now = Date.now();
  for (const [k, v] of sessions) if (now - v.createdAt > SESSION_TTL) sessions.delete(k);
}

/** set-cookie 数组 → "k=v; k=v; " 形式 */
function cookiesToHeader(list) {
  const out = [];
  for (const item of (Array.isArray(list) ? list : (list ? [list] : []))) {
    const pair = String(item).split(';')[0].trim();
    if (pair && pair.includes('=')) out.push(pair);
  }
  return out.map((p) => p + '; ').join('');
}
/** 合并多批 set-cookie（去重，后者覆盖） */
function mergeCookies(baseHeader, newList) {
  const map = new Map();
  for (const part of String(baseHeader || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) map.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  for (const item of (Array.isArray(newList) ? newList : (newList ? [newList] : []))) {
    const pair = String(item).split(';')[0];
    const i = pair.indexOf('=');
    if (i > 0) map.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ') + (map.size ? '; ' : '');
}

// ---------------- 夸克 ----------------
async function startQuark() {
  const resp = await request('https://uop.quark.cn/cas/ajax/getTokenForQrcodeLogin?client_id=532&v=1.2', {
    headers: { 'User-Agent': UA_QUARK_SCAN, 'Referer': 'https://pan.quark.cn/' },
  });
  const data = resp.json && resp.json.data && resp.json.data.members;
  const token = data && data.token;
  if (!token) throw new Error('夸克二维码获取失败：' + (resp.json && resp.json.message || '接口未返回 token'));
  const initialCookies = cookiesToHeader(resp.headers['set-cookie']);
  const qrUrl = `https://su.quark.cn/4_eMHBJ?token=${token}&client_id=532&ssb=weblogin&uc_param_str=&uc_biz_str=S%3Acustom%7COPT%3ASAREA%400%7COPT%3AIMMERSIVE%401%7COPT%3ABACK_BTN_STYLE%400`;
  const qr = generateQr(qrUrl, { ecl: 0 });
  const sessionKey = crypto.randomBytes(16).toString('hex');
  sessions.set(sessionKey, { platform: 'quark', createdAt: Date.now(), token, initialCookies });
  return { sessionKey, qrcode: qr.dataUrl, qrUrl, expiresIn: SESSION_TTL / 1000 };
}

async function pollQuark(s) {
  const resp = await request(`https://uop.quark.cn/cas/ajax/getServiceTicketByQrcodeToken?client_id=532&v=1.2&token=${encodeURIComponent(s.token)}`, {
    headers: { 'User-Agent': UA_QUARK_SCAN, 'Referer': 'https://pan.quark.cn/' },
  });
  const status = resp.json && resp.json.status;
  if (status === 2000000) {
    const serviceTicket = resp.json.data && resp.json.data.members && resp.json.data.members.service_ticket;
    if (!serviceTicket) return { status: 'NEW' };
    // 用 service_ticket 换取完整 Cookie
    let cookies = s.initialCookies;
    const acc = await request(`https://pan.quark.cn/account/info?st=${encodeURIComponent(serviceTicket)}&fr=pc&platform=pc`, {
      headers: { 'User-Agent': UA_QUARK_SCAN, 'Cookie': cookies, 'Referer': 'https://pan.quark.cn/' },
    });
    cookies = mergeCookies(cookies, acc.headers['set-cookie']);
    const cloud = await request('https://drive-pc.quark.cn/1/clouddrive/share/sharepage/dir?pr=ucpro&fr=pc&uc_param_str=&aver=1', {
      headers: { 'User-Agent': UA_QUARK_SCAN, 'Cookie': cookies, 'Referer': 'https://pan.quark.cn/' },
    });
    cookies = mergeCookies(cookies, cloud.headers['set-cookie']);
    return { status: 'CONFIRMED', cookie: cookies, platform: 'quark' };
  }
  if (status === 50004002) return { status: 'EXPIRED' };
  return { status: 'NEW' }; // 50004000=待扫码 50004001=已扫待确认
}

// ---------------- 百度 ----------------
function uuid() {
  return crypto.randomUUID ? crypto.randomUUID()
    : crypto.randomBytes(16).toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

async function startBaidu() {
  const t3 = Date.now().toString();
  const t1 = Math.floor(Date.now() / 1000).toString();
  const gid = uuid();
  const params = new URLSearchParams({
    lp: 'pc', qrloginfrom: 'pc', apiver: 'v3', tpl: 'netdisk',
    tt: t3, gid, logPage: `traceId%3Apc_loginv5_${t1}%2ClogPage%3Aloginv5`, _: t3,
  });
  const headers = {
    'User-Agent': UA_BAIDU_SCAN, 'Referer': 'https://pan.baidu.com/',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  };
  const resp = await request('https://passport.baidu.com/v2/api/getqrcode?' + params.toString(), { headers });
  const resData = (resp.json && resp.json.data) || resp.json;
  const sign = resData && resData.sign;
  const imgurl = resData && resData.imgurl;
  if (!sign || !imgurl) throw new Error('百度二维码获取失败：' + (resp.text || '').slice(0, 120));
  const qrUrl = 'https://' + imgurl;
  // 百度官方返回的就是二维码图片 URL，用二进制请求原样拉取（避免 UTF-8 破坏 PNG）
  let qrcode;
  try {
    const imgResp = await fetchBinary(qrUrl, { 'User-Agent': UA_BAIDU_SCAN });
    const buf = imgResp.buffer;
    const isPng = buf.length > 8 && buf.slice(0, 8).toString('hex') === '89504e470d0a1a0a';
    qrcode = (imgResp.status === 200 && isPng)
      ? 'data:image/png;base64,' + buf.toString('base64')
      : generateQr(qrUrl, { ecl: 0 }).dataUrl;
  } catch (_) {
    qrcode = generateQr(qrUrl, { ecl: 0 }).dataUrl;
  }
  const sessionKey = crypto.randomBytes(16).toString('hex');
  sessions.set(sessionKey, { platform: 'baidu', createdAt: Date.now(), sign, gid, t1, t3, qrUrl });
  return { sessionKey, qrcode, qrUrl, expiresIn: SESSION_TTL / 1000 };
}

function extract(text, re) {
  const m = String(text || '').match(re);
  return m ? m[1] : '';
}

async function pollBaidu(s) {
  const params = new URLSearchParams({
    channel_id: s.sign, gid: s.gid, tpl: 'netdisk', _sdkFrom: '1', apiver: 'v3', tt: s.t3, _: s.t3,
  });
  const headers = {
    'User-Agent': UA_BAIDU_SCAN, 'Referer': 'https://pan.baidu.com/',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  };
  const resp = await request('https://passport.baidu.com/channel/unicast?' + params.toString(), { headers });
  const resData = (resp.json && resp.json.data) || resp.json;
  if (!resData) return { status: 'NEW' };
  if (resData.channel_v) {
    let bd;
    try { bd = JSON.parse(resData.channel_v); } catch (_) { return { status: 'NEW' }; }
    if (bd && bd.v) {
      const cookie = await baiduCookieFromBduss(bd.v, s.t1, s.t3);
      return { status: 'CONFIRMED', cookie, platform: 'baidu' };
    }
    return { status: 'SCANNED' }; // 已扫待确认
  }
  if (resData.data === 1 || resData.data === 2) return { status: 'EXPIRED' };
  return { status: 'NEW' };
}

async function baiduCookieFromBduss(bduss, t1, t3) {
  const params = new URLSearchParams({
    v: t3, bduss, u: 'https://pan.baidu.com/disk/main#/index?category=all',
    loginVersion: 'v5', qrcode: '1', tpl: 'netdisk', apiver: 'v3',
    tt: t3, time: t1, alg: 'v3', elapsed: '1',
  });
  const headers = {
    'User-Agent': UA_BAIDU_SCAN, 'Referer': 'https://pan.baidu.com/',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  };
  const resp = await request('https://passport.baidu.com/v3/login/main/qrbdusslogin?' + params.toString(), { headers });
  const raw = (resp.json && resp.json.data) || resp.json;
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw || '');
  const gotBduss = extract(text, /"bduss":\s*"(.*?)"/i) || bduss;
  const stoken = extract(text, /"stoken":\s*"(.*?)"/i);
  const ptoken = extract(text, /"ptoken":\s*"(.*?)"/i);
  const ubiRaw = extract(text, /"ubi":\s*"(.*?)"/i);
  const ubi = ubiRaw ? encodeURIComponent(ubiRaw) : '';
  const cookies = {
    newlogin: '1', UBI: ubi, STOKEN: stoken, BDUSS: gotBduss, PTOKEN: ptoken,
    BDUSS_BFESS: gotBduss, STOKEN_BFESS: stoken, PTOKEN_BFESS: ptoken, UBI_BFESS: ubi,
  };
  const cookieHeader = Object.entries(cookies).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ') + '; ';
  // 访问 auth 接口拿最终 STOKEN（跟随重定向的 Set-Cookie）
  try {
    const auth = await request('https://passport.baidu.com/v3/login/api/auth/?return_type=5&tpl=netdisk&u=' + encodeURIComponent('https://pan.baidu.com/disk/home'), {
      headers: Object.assign({}, headers, { Cookie: cookieHeader, Accept: '*/*' }),
      maxRedirects: 0,
    });
    let final = cookieHeader;
    if (auth.headers && auth.headers.location) {
      const r2 = await request(auth.headers.location, {
        headers: Object.assign({}, headers, { Cookie: cookieHeader, Accept: '*/*' }), maxRedirects: 0,
      });
      final = mergeCookies(final, r2.headers['set-cookie']);
    }
    final = mergeCookies(final, auth.headers['set-cookie']);
    // 确保 BDUSS 一定在
    if (!final.includes('BDUSS=')) final = `BDUSS=${gotBduss}; ` + final;
    return final;
  } catch (_) {
    return `BDUSS=${gotBduss};` + (stoken ? `STOKEN=${stoken};` : '');
  }
}

class QrLogin {
  /** 开始扫码，返回 {sessionKey, qrcode(dataURL), ...} */
  async start(platform) {
    cleanExpired();
    if (platform === 'quark') return startQuark();
    if (platform === 'baidu') return startBaidu();
    throw new Error(`暂不支持 ${platform} 扫码登录（当前支持夸克、百度）`);
  }

  /** 轮询一次扫码状态 */
  async poll(sessionKey) {
    cleanExpired();
    const s = sessions.get(sessionKey);
    if (!s) return { status: 'EXPIRED', error: '会话已过期，请重新扫码' };
    try {
      if (s.platform === 'quark') return await pollQuark(s);
      if (s.platform === 'baidu') return await pollBaidu(s);
      return { status: 'EXPIRED', error: '未知平台' };
    } catch (e) {
      return { status: 'NEW', error: e.message }; // 网络抖动不中断轮询
    }
  }

  cancel(sessionKey) { sessions.delete(sessionKey); }
  supported() { return ['quark', 'baidu']; }
}

module.exports = { QrLogin };
