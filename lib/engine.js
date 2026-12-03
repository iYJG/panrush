'use strict';

/**
 * PanRush 高速下载引擎
 * ==================================================================
 * 本文件是对 Gopeed 核心下载引擎（internal/protocol/http/fetcher.go）
 * 的 Node.js 重建。算法逐条对应源码证据，见 Gopeed核心引擎逆向分析.md：
 *
 *  - Resolve 能力探测 ................ fetcher.go:466-557
 *  - 慢启动 1→2→4→16 ................. fetcher.go:189-282
 *  - 动态对半分块 ..................... fetcher.go:1241-1289
 *  - 工作窃取 3s/512KB ............... fetcher.go:2181-2227, 41-44
 *  - 单文件 WriteAt 绝对偏移落盘 ..... fetcher.go:1693-1724
 *  - 每 500ms 速度采样 ............... fetcher.go:1730-1742
 *  - 严格 Content-Range 校验 ......... fetcher.go:1842-1886
 *  - If-Range 安全续传 ............... helper.go:31-68
 *  - 快照持久化 ....................... fetcher_manager.go:16-192
 *
 * 合规：只用标准 HTTP Range；不伪造鉴权、不绕过限速、不破解付费墙。
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { URL } = require('url');
const { EventEmitter } = require('events');
const {
  uid, sleep, safeBasename, uniqueFilePath, formatBytes,
  extractIfRangeValidator, pickHeaders,
} = require('./util');
const { request, probe, parseContentRange } = require('./http-range');

// ------------------------------------------------------------------
// 常量（与 Gopeed 对齐）
// ------------------------------------------------------------------
const STEAL_THRESHOLD_MS = 3000;       // fetcher.go:43  仅当目标剩余 > 3s
const STEAL_MIN_CHUNK = 512 * 1024;    // fetcher.go:44  最小可偷块 512KB
const SPEED_SAMPLE_MS = 500;           // fetcher.go:1735 速度采样周期
const DEFAULT_READ_BUFFER = 64 * 1024; // fetcher.go:50   每连接 64KiB
const RETRY_BASE_MS = 400;
const SNIFF_BYTES = 512;               // 落地文件头部嗅探长度（识别网页/错误页）
const SNIFF_MAX_SIZE = 1024 * 1024;    // 只嗅探 1MB 以内的响应，避免误伤大文件

/** 响应是不是网页（网盘分享页 / 登录页 / 错误页），而不是可下载文件 */
function isWebContentType(ct) {
  const s = String(ct || '').toLowerCase();
  return s.includes('text/html') || s.includes('application/xhtml');
}

/** 路径本身要的就是网页（用户主动下 .html）——放行，不算误判 */
function wantsHtmlByPath(u) {
  try {
    const p = new URL(u).pathname.toLowerCase();
    return p.endsWith('.html') || p.endsWith('.htm') || p.endsWith('.xhtml');
  } catch (_) { return false; }
}

/** 读文件头，判断落盘内容是不是 HTML 文本（兜底：服务器没给 Content-Type） */
async function fileLooksLikeHtml(filePath) {
  let fh = null;
  try {
    fh = await fsp.open(filePath, 'r');
    const buf = Buffer.alloc(SNIFF_BYTES);
    const { bytesRead } = await fh.read(buf, 0, SNIFF_BYTES, 0);
    if (bytesRead <= 0) return false;
    const head = buf.subarray(0, bytesRead).toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase();
    return head.startsWith('<!doctype html') || head.startsWith('<html') ||
      (head.startsWith('<?xml') && head.includes('<html')) ||
      head.startsWith('<!doctype');
  } catch (_) {
    return false;
  } finally {
    if (fh) { try { await fh.close(); } catch (_) {} }
  }
}
const RETRY_MAX_MS = 15000;

const TERMINAL_CODES = new Set([400, 401, 404, 405, 406, 410]);
const EXPIRED_CODES = new Set([403, 410]);
const RETRYABLE_CODES = new Set([408, 425, 429, 500, 502, 503, 504]);

const STATES = ['idle', 'resolving', 'slowStart', 'steady', 'paused', 'done', 'error', 'cancelled'];

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

class TerminalError extends Error {
  constructor(message, cause) { super(message); this.name = 'TerminalError'; this.cause = cause; }
  static wrap(e) { return e instanceof TerminalError ? e : new TerminalError(e && e.message || String(e), e); }
}
class PauseError extends Error {
  constructor() { super('任务已暂停'); this.name = 'PauseError'; }
}

// ------------------------------------------------------------------
// 慢启动控制器：fetcher.go:189-282
// ------------------------------------------------------------------
class SlowStartController {
  constructor(maxConnections) {
    this.maxConnections = Math.max(1, maxConnections);
    this.totalLaunched = 0;
    this.batchPending = 0;
    this.batchReady = 0;
    this.nextBatchSize = 1;
    this.paused = false;
    this.expansionWaiters = [];
  }

  waitExpansion() {
    return new Promise((resolve) => this.expansionWaiters.push(resolve));
  }

  signalExpansion() {
    const waiters = this.expansionWaiters.splice(0);
    for (const w of waiters) w();
  }

  onConnectSuccess() {
    this.batchReady++;
    if (this.batchPending > 0 && this.batchReady >= this.batchPending) {
      this.signalExpansion();
    }
  }

  onConnectFailed() {
    if (this.batchPending > 0) this.batchPending--;
    if (this.batchPending === 0) this.signalExpansion();
  }

  getNextBatchSize() {
    if (this.paused) return 0;
    const remaining = this.maxConnections - this.totalLaunched;
    if (remaining <= 0) return 0;
    return Math.min(this.nextBatchSize, remaining);
  }

  commitBatch(count) {
    this.totalLaunched += count;
    this.batchPending = count;
    this.batchReady = 0;
    // fetcher.go:274-282：平方增长，1→2→4→16→256，并在上限处截断
    if (this.nextBatchSize === 1) {
      this.nextBatchSize = Math.min(2, this.maxConnections);
    } else if (this.nextBatchSize > Math.floor(this.maxConnections / this.nextBatchSize)) {
      this.nextBatchSize = this.maxConnections;
    } else {
      this.nextBatchSize *= this.nextBatchSize;
    }
  }
}

// ------------------------------------------------------------------
// 下载任务
// ------------------------------------------------------------------
class DownloadTask extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.id = opts.id || uid('dl_');
    this.url = opts.url;
    this.headers = Object.assign({}, opts.headers || {});
    this.nameHint = opts.name || null;
    this.outputDir = path.resolve(opts.outputDir || './data/downloads');
    this.filePath = opts.filePath || null;
    this.maxConnections = clamp(parseInt(opts.connections, 10) || 16, 1, 256);
    this.maxRetries = parseInt(opts.maxRetries, 10) || 5;
    this.timeoutMs = (parseFloat(opts.timeoutSeconds) || 30) * 1000;
    this.verifyHash = opts.verifyHash !== false;
    this.expectedHash = opts.expectedHash || null;
    this.platform = opts.platform || 'direct';
    this.openlistPath = opts.openlistPath || null;

    // 直链过期时刷新（由直链层注入）：async () => ({ url, headers })
    this.refreshUrl = typeof opts.refreshUrl === 'function' ? opts.refreshUrl : null;
    // 可注入的 HTTP 实现，便于测试
    this.httpRequest = typeof opts.httpRequest === 'function' ? opts.httpRequest : request;
    this.httpProbe = typeof opts.httpProbe === 'function' ? opts.httpProbe : probe;

    this.state = 'idle';
    this.createdAt = opts.createdAt || Date.now();
    this.updatedAt = this.createdAt;
    this.startedAt = null;
    this.finishedAt = null;

    // Resolve 结果
    this.size = opts.size || 0;
    this.sizeKnown = !!opts.sizeKnown;
    this.rangeMode = !!opts.rangeMode;
    this.ifRange = opts.ifRange || '';
    this.redirectUrl = opts.redirectUrl || '';
    this.finalUrl = opts.finalUrl || '';
    this.etag = opts.etag || '';
    this.lastModified = opts.lastModified || '';
    this.contentType = opts.contentType || '';
    // 允许把网页当文件下（用户主动要 .html 时由 resolve 自动放行）
    this.acceptHtml = !!opts.acceptHtml;

    // 运行时
    this.connections = [];
    this.workers = [];
    this.slowStart = new SlowStartController(this.maxConnections);
    this.fh = null;
    this.totalDownloaded = opts.downloaded || 0;
    this.speedSamples = [];       // {t, bytes} 环形，供曲线
    this.lastSampleAt = 0;
    this.lastSampleBytes = 0;
    this.currentSpeed = 0;
    this.errorMessage = '';
    this.hashResult = null;
    this.ctrl = null;             // 当前 AbortController（用于暂停）
    this._abortAll = [];          // 活动响应中止器
    this._idleWaiters = [];
    this._running = false;
    this._ctxToken = 0;           // 代次：暂停/恢复后旧 worker 自动失效

    // 从快照恢复：connSpecs 是「断点分块」，与并发上限 connections 是两回事
    const specs = Array.isArray(opts.connSpecs) && opts.connSpecs.length
      ? opts.connSpecs
      : (Array.isArray(opts.chunks) ? opts.chunks : null);
    if (specs) {
      // 防御：旧版本的工作窃取 bug 会把 NaN 写进块边界，序列化后变成 null。
      // 这种快照不能续传，直接重置为完整下载，避免死循环。
      const usable = specs.every((c) => c && c.chunk
        && Number.isFinite(c.chunk.begin)
        && (c.chunk.end == null || Number.isFinite(c.chunk.end))
        && (c.chunk.end == null || c.chunk.end >= c.chunk.begin)
        && Number.isFinite(c.chunk.downloaded || 0)
        && (c.chunk.downloaded || 0) >= 0);
      if (!usable) {
        this.connections = [];
        this.totalDownloaded = 0;
        this.size = 0;
        this.sizeKnown = false;
        this.errorMessage = '';
        this._corruptSnapshot = true;
      } else {
        this.connections = specs.map((c) => ({
          id: c.id,
          role: c.role || (c.id === 0 ? 'primary' : 'worker'),
          state: 'notStarted',
          chunk: {
            begin: c.chunk.begin,
            end: c.chunk.end,
            downloaded: c.chunk.downloaded || 0,
          },
          downloaded: c.downloaded || 0,
          completed: !!c.completed,
          speed: 0,
          lastSpeedCheck: 0,
          lastSpeedDownload: 0,
          retryTimes: 0,
          cancelled: false,
        }));
      }
    }

    // 快照恢复要保住原状态：构造函数的默认 idle 不能把「已暂停/已完成」冲掉，
    // 否则重启后文件明明躺在硬盘上，界面却显示「待开始」。
    const allChunksDone = this.connections.length > 0 && this.connections.every((c) => c.completed);
    const bytesDone = this.sizeKnown && this.size > 0 && this.totalDownloaded >= this.size;
    if (opts.state === 'done' || allChunksDone || bytesDone) {
      this.state = 'done';
      this.finishedAt = opts.finishedAt || this.updatedAt || this.createdAt;
      this.connections.forEach((c) => { c.completed = true; });
      if (this.sizeKnown && this.size > 0) this.totalDownloaded = this.size;
    } else if (opts.state === 'paused') {
      this.state = 'paused';
    }
  }

  // ---------------- 事件与状态 ----------------
  emitProgress(extra = {}) {
    this.emit('progress', Object.assign({ task: this.toJSON() }, extra));
  }

  setState(s) {
    if (!STATES.includes(s)) return;
    this.state = s;
    this.updatedAt = Date.now();
    this.emit('state', { taskId: this.id, state: s });
    this.emitProgress();
  }

  log(level, message) {
    this.emit('log', { taskId: this.id, level, message, ts: Date.now() });
  }

  get progress() {
    // 大小未知的任务下完时总量无从算百分比，状态已是最强信号，别显示 0.00% 自相矛盾
    if (this.state === 'done') return 100;
    if (!this.sizeKnown || this.size <= 0) return 0;
    return clamp(this.totalDownloaded / this.size * 100, 0, 100);
  }

  get etaSeconds() {
    if (this.currentSpeed <= 0 || !this.sizeKnown) return Infinity;
    return Math.max(0, (this.size - this.totalDownloaded) / this.currentSpeed);
  }

  // ---------------- 对外控制 ----------------
  async start() {
    if (this._running) return;
    // 从快照恢复的任务带 paused 状态，直接 start() 也算「继续」，
    // 否则 doStart/finish 里的暂停守卫会让它静默不动。
    if (this.state === 'paused') this.setState('idle');
    this._running = true;
    this._ctxToken++;
    const token = this._ctxToken;
    try {
      if (!this.filePath || this.connections.length === 0) {
        await this.resolve();
      }
      await this.doStart(token);
    } catch (e) {
      if (this.state === 'paused' || this.state === 'cancelled') return;
      this.errorMessage = e && e.message || String(e);
      this.log('error', `下载失败：${this.errorMessage}`);
      this.setState('error');
      // 仅在有监听器时发 error 事件；Node 对无监听器的 'error' 会抛异常
      if (this.listenerCount('error') > 0) {
        this.emit('error', { taskId: this.id, error: this.errorMessage });
      }
    } finally {
      this._running = false;
      await this.closeFile();
    }
  }

  pause() {
    if (this.state === 'paused' || this.state === 'done' || this.state === 'error') return false;
    this.setState('paused');
    this._ctxToken++;
    for (const abort of this._abortAll.splice(0)) abort();
    return true;
  }

  resume() {
    if (this.state !== 'paused') return false;
    this.setState('idle');
    this.start();
    return true;
  }

  cancel() {
    this.setState('cancelled');
    this._ctxToken++;
    for (const abort of this._abortAll.splice(0)) abort();
    if (this._running) return true;
    this.closeFile();
    return true;
  }

  // ---------------- Resolve：fetcher.go:466-557 ----------------
  async resolve() {
    this.setState('resolving');
    this.log('info', '正在探测资源与 Range 支持…');

    // Resolve 自带重试（fetcher.go:493-508）：瞬时 5xx / 网络抖动不应直接判死
    let r, lastErr;
    const probeRetry = Math.max(this.maxRetries, 2);
    for (let attempt = 0; attempt <= probeRetry; attempt++) {
      try {
        r = await this.httpProbe(this.url, { headers: this.headers, timeout: this.timeoutMs });
        if (r && r.statusCode >= 400) {
          const codeErr = new Error(`资源返回 HTTP ${r.statusCode}`);
          codeErr.code = r.statusCode;
          // 4xx（除 408/429）是终态，无需重试
          if (r.statusCode < 500 && r.statusCode !== 408 && r.statusCode !== 429) {
            throw TerminalError.wrap(codeErr);
          }
          throw codeErr;
        }
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        if (e instanceof TerminalError) throw e;
        if (attempt < probeRetry) {
          await sleep(Math.min(RETRY_MAX_MS, RETRY_BASE_MS * Math.pow(2, attempt)));
        }
      }
    }
    if (lastErr || !r) throw new Error(`资源探测失败：${(lastErr && lastErr.message) || '无响应'}`);

    this.finalUrl = r.finalUrl || this.url;
    if (this.finalUrl && this.finalUrl !== this.url) this.redirectUrl = this.finalUrl;

    const status = r.statusCode;
    if (status >= 400) {
      const err = new Error(`资源返回 HTTP ${status}`);
      err.code = status;
      throw err;
    }

    // Accept-Ranges / Content-Range → 支持分块
    const cr = parseContentRange(r.contentRange);
    this.rangeMode = (
      (r.acceptRanges && String(r.acceptRanges).toLowerCase().includes('bytes')) ||
      (r.contentRange && String(r.contentRange).toLowerCase().startsWith('bytes'))
    );

    if (status === 206 && cr) {
      this.size = cr.total != null ? cr.total : (r.contentLength != null ? cr.end + 1 : 0);
      this.sizeKnown = cr.total != null;
      this.rangeMode = true;
    } else if (r.contentLength != null && r.contentLength >= 0) {
      this.size = r.contentLength;
      this.sizeKnown = true;
    } else {
      this.size = 0;
      this.sizeKnown = false;
    }

    this.etag = r.etag || '';
    this.lastModified = r.lastModified || '';
    this.ifRange = extractIfRangeValidator(r.headerObj || r.headers);

    // 网页防线：网盘分享页 / 登录页 / 风控错误页都返回 text/html，
    // 冒然下载只会得到十几 KB 的网页却显示「已完成」——这里直接判死。
    this.contentType = String((r.headerObj || r.headers || {})['content-type'] || '');
    if (!this.acceptHtml && isWebContentType(this.contentType) && !wantsHtmlByPath(this.finalUrl || this.url)) {
      const err = new Error(
        `链接返回的是网页（${this.contentType.split(';')[0]}${this.size > 0 ? '，' + formatBytes(this.size) : ''}），不是可下载文件。` +
        `多半是贴了网盘分享页地址——请在「新建任务」里粘贴分享链接让应用自己解析，或先点「解析」取到真实文件链接。`,
      );
      err.code = 'HTML_RESPONSE';
      throw TerminalError.wrap(err);
    }

    // 文件名
    if (!this.nameHint) {
      const cd = (r.headerObj || r.headers)['content-disposition'];
      const { contentDispositionFilename } = require('./util');
      this.nameHint = contentDispositionFilename(cd) || null;
    }
    if (!this.nameHint) {
      try { this.nameHint = decodeURIComponent(new URL(this.finalUrl).pathname.split('/').pop() || ''); } catch (_) {}
    }
    this.nameHint = safeBasename(this.nameHint || 'download.bin');

    this.log('info',
      `探测完成：${this.sizeKnown ? formatBytes(this.size) : '大小未知'}，` +
      `${this.rangeMode ? '支持 Range 分块' : '仅支持顺序下载'}`);
    this.emitProgress();
  }

  // ---------------- doStart / downloadLoop ----------------
  async doStart(token) {
    if (this._corruptSnapshot) {
      this.log('warn', '检测到损坏的断点快照，已重置为完整下载');
      this._corruptSnapshot = false;
    }
    await fsp.mkdir(this.outputDir, { recursive: true });

    if (!this.filePath) {
      this.filePath = uniqueFilePath(this.outputDir, this.nameHint || 'download.bin');
    } else {
      await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
    }

    // 预分配大小：WriteAt 可在任意偏移写入，无需分片合并（fetcher.go:1718）
    const flag = this.connections.length > 0 ? 'r+' : 'w+';
    this.fh = await fsp.open(this.filePath, flag);
    if (this.sizeKnown && this.size > 0) {
      const st = await this.fh.stat();
      if (st.size !== this.size) await this.fh.truncate(this.size);
    }

    if (this.connections.length === 0) {
      // 首连接：覆盖 [0, size-1]；大小未知时用开放尾
      const firstChunk = this.sizeKnown && this.size > 0
        ? { begin: 0, end: this.size - 1, downloaded: 0 }
        : { begin: 0, end: null, downloaded: 0 };
      this.connections.push({
        id: 0, role: 'primary', state: 'notStarted', chunk: firstChunk,
        downloaded: 0, completed: false, speed: 0,
        lastSpeedCheck: 0, lastSpeedDownload: 0, retryTimes: 0, cancelled: false,
      });
      this.slowStart.commitBatch(1);
      this.startWorker(this.connections[0], token);
      if (!this.rangeMode) {
        // 不支持 Range：只有一条连接，等它结束
        await this.waitIdle(token);
        await this.finish(token);
        return;
      }
    } else {
      // 续传：只重启未完成连接（fetcher.go:2279-2308）
      const toResume = this.connections.filter((c) => !c.completed);
      for (const c of toResume) {
        c.state = 'notStarted'; c.retryTimes = 0; c.cancelled = false;
      }
      if (toResume.length) this.slowStart.commitBatch(toResume.length);
      for (const c of toResume) this.startWorker(c, token);
    }

    this.setState('slowStart');

    // 慢启动循环：fetcher.go:1096-1139
    while (token === this._ctxToken && this.state !== 'paused' && this.state !== 'cancelled') {
      await Promise.race([
        this.slowStart.waitExpansion(),
        this.waitIdle(token),
      ]);
      if (token !== this._ctxToken || this.state === 'paused' || this.state === 'cancelled') break;

      if (this.checkCompletion()) break;

      const batch = this.slowStart.getNextBatchSize();
      if (batch <= 0) {
        this.setState('steady');
        break;
      }
      this.expandConnections(batch);
    }

    await this.waitIdle(token);
    await this.finish(token);
  }

  waitIdle(token) {
    if (this.activeWorkers() === 0) return Promise.resolve();
    return new Promise((resolve) => this._idleWaiters.push({ token, resolve }));
  }

  signalIdle() {
    if (this.activeWorkers() > 0) return;
    const ws = this._idleWaiters.splice(0);
    for (const w of ws) w.resolve();
  }

  activeWorkers() { return this.workers.filter((w) => !w.done).length; }

  // 动态对半分块：fetcher.go:1241-1289
  expandConnections(batchSize) {
    const newConns = [];
    for (let i = 0; i < batchSize; i++) {
      let victim = null, maxRemain = 0;
      for (const c of this.connections) {
        if (c.completed || c.state === 'failed' || c.chunk.end == null) continue;
        const remain = this.chunkRemain(c);
        if (remain > maxRemain && remain > STEAL_MIN_CHUNK * 2) {
          victim = c; maxRemain = remain;
        }
      }
      if (!victim) break;

      const end = victim.chunk.end;
      const remain = this.chunkRemain(victim);
      const splitPoint = end - Math.floor(remain / 2);
      const newBegin = clamp(splitPoint, victim.chunk.begin + victim.chunk.downloaded, end);
      if (newBegin > end) break;

      const newChunk = { begin: newBegin, end, downloaded: 0 };
      victim.chunk.end = newBegin - 1;

      const conn = {
        id: this.connections.length, role: 'worker', state: 'notStarted',
        chunk: newChunk, downloaded: 0, completed: false, speed: 0,
        lastSpeedCheck: 0, lastSpeedDownload: 0, retryTimes: 0, cancelled: false,
      };
      this.connections.push(conn);
      newConns.push(conn);
    }

    if (!newConns.length) {
      this.setState('steady');
      return;
    }
    this.slowStart.commitBatch(newConns.length);
    this.log('info', `扩容到 ${this.connections.length} 连接，文件分块 ${newConns.length} 段`);
    for (const c of newConns) this.startWorker(c, this._ctxToken);
  }

  chunkRemain(c) {
    if (c.chunk.end == null) return Infinity;
    return c.chunk.end - c.chunk.begin + 1 - c.chunk.downloaded;
  }

  // 工作窃取：fetcher.go:2181-2227
  helpOtherConnection(helper) {
    let victim = null, victimRemain = 0, maxSeconds = 0;
    for (const c of this.connections) {
      if (c === helper || c.completed || c.state === 'failed' || c.chunk.end == null) continue;
      const remain = this.chunkRemain(c);
      if (!Number.isFinite(remain) || remain < STEAL_MIN_CHUNK) continue;
      const seconds = c.speed > 0 ? remain / c.speed : STEAL_THRESHOLD_MS / 1000 + 1;
      if (seconds > STEAL_THRESHOLD_MS / 1000 && seconds > maxSeconds) {
        victim = c; victimRemain = remain; maxSeconds = seconds;
      }
    }
    if (!victim) return false;

    // 接手「剩余区间的后半段」：victim 保留 [begin, end-half]，
    // helper 接手 [end-half+1, end]。两段必须严格不重叠且都为有限整数。
    const end = victim.chunk.end;
    const half = Math.floor(victimRemain / 2);
    if (!Number.isFinite(half) || half <= 0 || half >= victimRemain) return false;

    const newBegin = clamp(end - half + 1, victim.chunk.begin + victim.chunk.downloaded, end);
    if (!Number.isFinite(newBegin) || newBegin <= victim.chunk.begin + victim.chunk.downloaded || newBegin > end) return false;

    helper.chunk = { begin: newBegin, end, downloaded: 0 };
    helper.downloaded = 0;
    helper.speed = 0;
    helper.lastSpeedCheck = 0;
    helper.lastSpeedDownload = 0;
    victim.chunk.end = newBegin - 1;
    this.log('info', `工作窃取：连接 #${helper.id} 接手 #${victim.id} 的后半段（${newBegin}-${end}）`);
    return true;
  }

  // ---------------- Worker ----------------
  startWorker(conn, token) {
    const worker = { conn, token, done: false };
    this.workers.push(worker);
    (async () => {
      try {
        await this.runConnection(conn, token);
      } catch (e) {
        if (token === this._ctxToken && this.state !== 'paused' && this.state !== 'cancelled') {
          this.log('warn', `连接 #${conn.id} 结束：${e.message}`);
        }
      } finally {
        worker.done = true;
        this.signalIdle();
      }
    })();
  }

  async runConnection(conn, token) {
    while (token === this._ctxToken && this.state !== 'paused' && this.state !== 'cancelled') {
      try {
        await this.downloadChunkOnce(conn, token);
        // 完成后尝试偷取慢连接的剩余工作（Gopeed 同款）
        if (this.helpOtherConnection(conn)) continue;
        conn.completed = true;
        conn.state = 'completed';
        break;
      } catch (e) {
        if (token !== this._ctxToken || this.state === 'paused' || this.state === 'cancelled') throw new PauseError();

        if (e instanceof TerminalError) {
          conn.state = 'failed';
          this.slowStart.onConnectFailed();
          this.errorMessage = e.message;
          throw e;
        }

        conn.retryTimes++;
        this.slowStart.onConnectFailed();
        if (conn.retryTimes > this.maxRetries) {
          conn.state = 'failed';
          this.errorMessage = `连接 #${conn.id} 重试 ${this.maxRetries} 次后仍失败：${e.message}`;
          throw new Error(this.errorMessage);
        }

        // 直链过期 → 刷新
        if (e.code && EXPIRED_CODES.has(e.code) && this.refreshUrl) {
          try {
            this.log('warn', '直链疑似过期，正在刷新…');
            const fresh = await this.refreshUrl();
            if (fresh && fresh.url) {
              this.url = fresh.url;
              this.headers = Object.assign({}, fresh.headers || {});
              this.redirectUrl = '';
              conn.retryTimes = 0;
              this.log('info', '直链已刷新，继续下载');
            }
          } catch (re) {
            this.log('error', `刷新直链失败：${re.message}`);
          }
        }

        const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * Math.pow(2, conn.retryTimes - 1));
        await sleep(delay);
      }
    }
  }

  // 单次 Range 下载：fetcher.go:1474-1769
  async downloadChunkOnce(conn, token) {
    if (conn.chunk.end != null && this.chunkRemain(conn) <= 0) return;

    const start = conn.chunk.begin + conn.chunk.downloaded;
    const end = conn.chunk.end;
    const rangeMode = this.rangeMode && end != null;
    const openEnded = this.rangeMode && end == null;

    const headers = Object.assign({}, this.headers);
    if (rangeMode || openEnded) {
      headers.Range = `bytes=${start}-${end == null ? '' : end}`;
      if (this.ifRange) headers['If-Range'] = this.ifRange;
    }

    let r;
    try {
      r = await this.httpRequest(this.redirectUrl || this.url, {
        method: 'GET',
        headers,
        range: (rangeMode || openEnded) ? { start, end } : undefined,
        timeout: this.timeoutMs,
      });
    } catch (e) {
      const err = new Error(`请求失败：${e.message}`);
      err.code = e.code;
      throw err;
    }

    this._abortAll.push(r.abort);
    const removeAbort = () => {
      const i = this._abortAll.indexOf(r.abort);
      if (i >= 0) this._abortAll.splice(i, 1);
    };

    try {
      if (token !== this._ctxToken || this.state === 'paused' || this.state === 'cancelled') {
        r.abort(); throw new PauseError();
      }

      // 重定向 URL 记录（下次复用，减少解析开销）
      if (r.finalUrl && r.finalUrl !== this.url && !this.redirectUrl) {
        this.redirectUrl = r.finalUrl;
      }

      const status = r.statusCode;
      if (status >= 400) {
        const err = new Error(`HTTP ${status}`);
        err.code = status;
        if (TERMINAL_CODES.has(status)) throw TerminalError.wrap(err);
        throw err;
      }

      let expectedLength = -1;
      let discard = 0;

      if ((rangeMode || openEnded) && status === 200) {
        // 服务端忽略 Range：降级为单连接顺序写（fetcher.go:1581-1587）
        this.rangeMode = false;
        this.log('warn', '服务端忽略 Range，降级为顺序下载');
        if (start > 0) throw TerminalError.wrap(new Error('服务端不支持断点续传，需重新下载'));
        expectedLength = this.sizeKnown ? this.size : (r.contentLength != null ? r.contentLength : -1);
        if (this.sizeKnown && this.size > 0) {
          await this.fh.truncate(this.size);
        }
      } else if (status === 206) {
        const cr = parseContentRange(r.contentRange);
        if (!cr) throw TerminalError.wrap(new Error(`非法 Content-Range: ${r.contentRange}`));
        if (cr.start !== start) {
          throw TerminalError.wrap(new Error(`Content-Range 起点 ${cr.start} 与请求 ${start} 不符`));
        }
        if (end != null && cr.end !== end) {
          throw TerminalError.wrap(new Error(`Content-Range 终点 ${cr.end} 与请求 ${end} 不符`));
        }
        if (openEnded) {
          // 开放尾：从 Content-Range 获知总量（fetcher.go:1888-1919）
          const total = cr.total;
          if (total && total > 0) {
            this.size = total; this.sizeKnown = true;
            conn.chunk.end = total - 1;
            await this.fh.truncate(total);
          }
        }
        if (this.sizeKnown && this.size > 0 && cr.total != null && cr.total !== this.size) {
          throw TerminalError.wrap(new Error(`Content-Range 总量 ${cr.total} 与资源大小 ${this.size} 不符`));
        }
        expectedLength = end != null ? (end - start + 1) : -1;
        if (r.contentLength != null && expectedLength > 0 && r.contentLength !== expectedLength) {
          throw TerminalError.wrap(new Error(`Content-Length ${r.contentLength} 与区间长度 ${expectedLength} 不符`));
        }
        // If-Range 返回 206 表示资源未变，锁定校验器（fetcher.go:1510-1512）
        if (this.ifRange) { /* 保持 */ }
      } else if (status === 200 && !rangeMode && !openEnded) {
        expectedLength = this.sizeKnown && this.size > 0 ? this.size : (r.contentLength != null ? r.contentLength : -1);
      }

      conn.state = 'downloading';
      conn.retryTimes = 0;
      // 响应已验证有效 → 立即通知慢启动扩张（fetcher.go:1668-1670）。
      // 关键：必须在读取 body 之前，否则大文件才会扩张、小文件永远单连接。
      this.slowStart.onConnectSuccess();

      // 读取并 WriteAt 落盘（fetcher.go:1672-1768）
      let read = 0;
      let takenOver = false; // chunk 被并发切分/接手时，跳过严格长度校验
      const resp = r.response;
      for await (const buf of resp) {
        if (token !== this._ctxToken || this.state === 'paused' || this.state === 'cancelled') {
          r.abort(); throw new PauseError();
        }
        if (!buf || !buf.length) continue;

        let data = buf;
        if (discard > 0) {
          const d = Math.min(data.length, discard);
          data = data.subarray(d); discard -= d;
        }
        if (!data.length) continue;

        if (expectedLength > 0 && read + data.length > expectedLength) {
          data = data.subarray(0, Math.max(0, expectedLength - read));
        }
        if (!data.length) continue;

        // 重新读取 chunk 边界，尊重并发切分（fetcher.go:1699-1714）
        if (this.rangeMode && conn.chunk.end != null) {
          const remain = this.chunkRemain(conn);
          if (remain <= 0) { takenOver = true; break; } // 本 chunk 已被切走，正常结束
          if (remain < data.length) { data = data.subarray(0, remain); takenOver = true; }
        }

        const writeOffset = conn.chunk.begin + conn.chunk.downloaded;
        await this.fh.write(data, 0, data.length, writeOffset);

        conn.chunk.downloaded += data.length;
        conn.downloaded += data.length;
        this.totalDownloaded += data.length;
        read += data.length;

        this.sampleSpeed(conn);
        if (read % (1024 * 1024 * 4) < data.length) this.emitProgress();
      }

      if (!takenOver && expectedLength > 0 && read !== expectedLength) {
        throw TerminalError.wrap(new Error(`响应长度 ${read} 与预期 ${expectedLength} 不符`));
      }
      this.emitProgress();
    } finally {
      removeAbort();
      try { if (r.response && !r.response.destroyed) r.response.resume(); } catch (_) {}
    }
  }

  sampleSpeed(conn) {
    const now = Date.now();
    if (!conn.lastSpeedCheck) {
      conn.lastSpeedCheck = now;
      conn.lastSpeedDownload = conn.downloaded;
      return;
    }
    const elapsed = now - conn.lastSpeedCheck;
    if (elapsed >= SPEED_SAMPLE_MS) {
      conn.speed = Math.max(0, Math.round((conn.downloaded - conn.lastSpeedDownload) / (elapsed / 1000)));
      conn.lastSpeedCheck = now;
      conn.lastSpeedDownload = conn.downloaded;
    }

    if (!this.lastSampleAt) { this.lastSampleAt = now; this.lastSampleBytes = this.totalDownloaded; }
    if (now - this.lastSampleAt >= 1000) {
      this.currentSpeed = Math.max(0, Math.round((this.totalDownloaded - this.lastSampleBytes) / ((now - this.lastSampleAt) / 1000)));
      this.speedSamples.push({ t: now, b: this.currentSpeed });
      if (this.speedSamples.length > 120) this.speedSamples.shift();
      this.lastSampleAt = now;
      this.lastSampleBytes = this.totalDownloaded;
    }
  }

  checkCompletion() {
    if (!this.sizeKnown || this.size <= 0) return false;
    if (!this.connections.length) return false;
    // 必须每个分块都写完才算完成；不能只看总字节数，否则重复写入会误判完成
    return this.connections.every((c) => c.completed || this.chunkRemain(c) <= 0);
  }

  // ---------------- 收尾与校验 ----------------
  async finish(token) {
    if (token !== this._ctxToken) return;
    if (this.state === 'paused' || this.state === 'cancelled') return;
    if (this.errorMessage && this.connections.some((c) => c.state === 'failed')) {
      this.setState('error');
      return;
    }

    await this.closeFile();

    if (this.sizeKnown && this.size > 0) {
      const st = await fsp.stat(this.filePath);
      if (st.size !== this.size) {
        this.errorMessage = `文件大小 ${st.size} 与预期 ${this.size} 不符`;
        this.setState('error');
        return;
      }
    }

    // 落地内容再验一次：服务器没给 Content-Type / 给错时（部分网盘风控页如此），
    // 只有靠字节头才能认出「这其实是个网页」。只嗅探 1MB 以内，不读大文件。
    if (!this.acceptHtml) {
      let st = null;
      try { st = await fsp.stat(this.filePath); } catch (_) {}
      if (st && st.size > 0 && st.size <= SNIFF_MAX_SIZE && await fileLooksLikeHtml(this.filePath)) {
        await fsp.unlink(this.filePath).catch(() => {});
        this.filePath = null;
        this.errorMessage = '下载到的是网页内容（HTML），不是文件。请粘贴分享链接让应用解析，或改用真实文件直链。';
        this.log('error', `已清理无效文件：${this.errorMessage}`);
        this.setState('error');
        return;
      }
    }

    if (this.verifyHash && this.expectedHash) {
      this.log('info', '正在校验 SHA-256…');
      const { sha256File } = require('./util');
      this.hashResult = await sha256File(this.filePath);
      if (this.hashResult.toLowerCase() !== String(this.expectedHash).toLowerCase()) {
        this.errorMessage = `SHA-256 校验失败：期望 ${this.expectedHash}，实际 ${this.hashResult}`;
        this.setState('error');
        return;
      }
      this.log('info', 'SHA-256 校验通过');
    }

    this.finishedAt = Date.now();
    this.currentSpeed = 0;
    this.setState('done');
    this.log('info', `下载完成：${this.filePath}`);
    this.emit('done', { taskId: this.id, filePath: this.filePath });
  }

  async closeFile() {
    if (this.fh) {
      try { await this.fh.close(); } catch (_) {}
      this.fh = null;
    }
  }

  // ---------------- 序列化 ----------------
  serialize() {
    return {
      id: this.id, url: this.url, headers: this.headers,
      name: this.nameHint, outputDir: this.outputDir, filePath: this.filePath,
      connections: this.maxConnections, platform: this.platform,
      openlistPath: this.openlistPath,
      size: this.size, sizeKnown: this.sizeKnown, rangeMode: this.rangeMode,
      ifRange: this.ifRange, redirectUrl: this.redirectUrl, finalUrl: this.finalUrl,
      etag: this.etag, lastModified: this.lastModified,
      state: this.state, createdAt: this.createdAt, updatedAt: this.updatedAt,
      startedAt: this.startedAt, finishedAt: this.finishedAt,
      downloaded: this.totalDownloaded, errorMessage: this.errorMessage,
      verifyHash: this.verifyHash, expectedHash: this.expectedHash, hashResult: this.hashResult,
      maxRetries: this.maxRetries, timeoutSeconds: this.timeoutMs / 1000,
      // 断点快照：每条连接的已验证区间（fetcher_manager.go:16-27）
      chunks: this.connections.map((c) => ({
        id: c.id, role: c.role,
        chunk: { begin: c.chunk.begin, end: c.chunk.end, downloaded: c.chunk.downloaded },
        downloaded: c.downloaded, completed: c.completed,
      })),
    };
  }

  toJSON() {
    const headers = {};
    const SENSITIVE = /^(cookie|authorization|set-cookie|token|x-auth)/i;
    for (const [k, v] of Object.entries(this.headers)) {
      headers[k] = SENSITIVE.test(k) ? '***' : v;
    }
    return {
      id: this.id,
      name: this.nameHint || path.basename(this.filePath || this.url || ''),
      url: String(this.url || '').slice(0, 300),
      headers,
      state: this.state,
      platform: this.platform,
      size: this.size,
      sizeKnown: this.sizeKnown,
      contentType: this.contentType || '',
      downloaded: this.totalDownloaded,
      progress: Number(this.progress.toFixed(2)),
      speed: this.currentSpeed,
      eta: isFinite(this.etaSeconds) ? Math.round(this.etaSeconds) : null,
      connections: this.connections.length,
      maxConnections: this.maxConnections,
      outputDir: this.outputDir,
      filePath: this.filePath,
      error: this.errorMessage,
      hash: this.hashResult,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      speedHistory: this.speedSamples.slice(-60),
      chunks: this.connections.map((c) => ({
        id: c.id,
        begin: c.chunk.begin,
        end: c.chunk.end,
        downloaded: c.chunk.downloaded,
        completed: c.completed,
        speed: c.speed,
      })),
    };
  }

  /**
   * 从持久化快照重建任务，恢复断点。
   * snap.connections 是并发上限（数字），snap.chunks 是断点分块数组。
   * deps 可注入 httpRequest / httpProbe / refreshUrl（测试与直链层用）。
   */
  static fromSnapshot(snap, deps = {}) {
    return new DownloadTask(Object.assign({}, snap, {
      connSpecs: Array.isArray(snap.chunks) ? snap.chunks : [],
      downloaded: snap.downloaded || 0,
    }, deps));
  }
}

module.exports = {
  DownloadTask, SlowStartController, TerminalError, PauseError,
  STATES, STEAL_THRESHOLD_MS, STEAL_MIN_CHUNK,
};
