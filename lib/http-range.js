'use strict';

/**
 * HTTP Range 客户端底层封装
 * ------------------------------------------------------------------
 * 职责：
 *  1. 发起带 Range 的 GET / HEAD 请求，正确处理重定向
 *  2. 默认 Accept-Encoding: identity —— 关键！压缩会破坏字节区间对齐
 *  3. 提供超时、中止、响应头解析
 *  4. 不解释业务语义（Range 合不合法由 engine 判断）
 *
 * 合规说明：只发标准 HTTP 请求，不伪造鉴权、不绕过任何服务端限速策略。
 */

const http = require('http');
const https = require('https');
const { URL } = require('url');
const { headersToObject } = require('./util');

const DEFAULT_TIMEOUT_MS = 30000;
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

/**
 * 发起请求，自动跟随重定向。
 * @param {string} url
 * @param {object} opt
 *   - method: 'GET' | 'HEAD'
 *   - headers: object
 *   - range: { start, end } | null
 *   - timeout: ms
 *   - maxRedirects: number
 *   - agent: http.Agent | undefined
 * @returns {Promise<{statusCode, headers, headerObj, rawHeaders, response, finalUrl, abort, contentLength, contentRange, etag, lastModified, acceptRanges, contentType}>}
 */
function request(url, opt = {}) {
  const method = opt.method || 'GET';
  const timeout = opt.timeout || DEFAULT_TIMEOUT_MS;
  const maxRedirects = opt.maxRedirects != null ? opt.maxRedirects : 8;
  const baseHeaders = Object.assign({ 'Accept-Encoding': 'identity' }, opt.headers || {});

  return new Promise((resolve, reject) => {
    let currentUrl = url;
    let redirects = 0;
    let settled = false;
    let activeReq = null;

    function fail(err) {
      if (settled) return;
      settled = true;
      reject(err);
    }

    function go(target) {
      let u;
      try { u = new URL(target); } catch (e) { return fail(new Error(`非法 URL: ${target}`)); }

      const isHttps = u.protocol === 'https:';
      if (!isHttps && u.protocol !== 'http:') {
        return fail(new Error(`不支持的协议: ${u.protocol}`));
      }

      const headers = Object.assign({}, baseHeaders);
      if (opt.range) {
        const end = opt.range.end == null ? '' : String(opt.range.end);
        headers.Range = `bytes=${opt.range.start}-${end}`;
      }

      const transport = isHttps ? https : http;
      const req = transport.request(u, {
        method,
        headers,
        agent: opt.agent,
        timeout,
      });
      activeReq = req;

      req.on('timeout', () => {
        req.destroy(new Error(`请求超时（${timeout}ms）`));
      });

      req.on('error', (err) => {
        if (settled) return;
        // ECONNRESET 等交给上层重试
        if (!err.message) err = new Error(String(err));
        fail(err);
      });

      req.on('response', (resp) => {
        const status = resp.statusCode || 0;

        if (REDIRECT_CODES.has(status) && resp.headers.location && redirects < maxRedirects) {
          // 丢弃当前响应体，跟随跳转
          resp.resume();
          redirects++;
          let next;
          try { next = new URL(resp.headers.location, u).toString(); } catch (e) { return fail(e); }
          currentUrl = next;
          // 跨主机时清理敏感头，避免 Cookie 泄漏（合规）
          const nextHost = new URL(next).host;
          if (nextHost !== u.host) {
            delete baseHeaders.Cookie;
            delete baseHeaders.cookie;
            delete baseHeaders.Authorization;
            delete baseHeaders.authorization;
          }
          return go(next);
        }

        if (settled) { resp.resume(); return; }
        settled = true;

        const headerObj = headersToObject(resp.headers);
        const abort = () => {
          try { resp.destroy(); } catch (_) {}
          try { req.destroy(); } catch (_) {}
        };

        const contentLengthRaw = resp.headers['content-length'];
        const contentLength = contentLengthRaw != null ? parseInt(contentLengthRaw, 10) : NaN;

        resolve({
          statusCode: status,
          headers: headerObj,
          headerObj,
          rawHeaders: resp.rawHeaders,
          response: resp,
          finalUrl: currentUrl,
          abort,
          contentLength: Number.isFinite(contentLength) ? contentLength : null,
          contentRange: resp.headers['content-range'] || null,
          etag: resp.headers.etag || null,
          lastModified: resp.headers['last-modified'] || null,
          acceptRanges: resp.headers['accept-ranges'] || null,
          contentType: resp.headers['content-type'] || null,
        });
      });

      if (method === 'HEAD' || opt.range === null || opt.range === undefined) {
        req.end();
      } else {
        // GET 无需请求体
        req.end();
      }
    }

    go(currentUrl);
  });
}

/** 探测资源元信息：HEAD 优先，失败退回 Range GET(0-0)。 */
async function probe(url, opt = {}) {
  const timeout = opt.timeout || DEFAULT_TIMEOUT_MS;
  let lastErr;

  // 1) HEAD
  try {
    const r = await request(url, { method: 'HEAD', timeout, headers: opt.headers, agent: opt.agent });
    if (r.response) r.response.resume();
    return r;
  } catch (e) { lastErr = e; }

  // 2) GET Range 0-0（部分服务器禁用 HEAD）
  try {
    const r = await request(url, {
      method: 'GET',
      range: { start: 0, end: 0 },
      timeout,
      maxRedirects: opt.maxRedirects,
      headers: opt.headers,
      agent: opt.agent,
    });
    if (r.response) r.response.destroy();
    return r;
  } catch (e) { lastErr = e; }

  throw lastErr || new Error('探测资源失败');
}

/** 解析 Content-Range: bytes start-end/total */
function parseContentRange(value) {
  if (!value) return null;
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(value).trim());
  if (!m) return null;
  const start = parseInt(m[1], 10);
  const end = parseInt(m[2], 10);
  const total = m[3] === '*' ? null : parseInt(m[3], 10);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  if (total != null && (!Number.isFinite(total) || total <= end)) return null;
  return { start, end, total };
}

module.exports = { request, probe, parseContentRange, REDIRECT_CODES };
