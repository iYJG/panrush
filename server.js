'use strict';

/**
 * PanRush 本地 HTTP 服务
 * ------------------------------------------------------------------
 * 提供：
 *  - REST API：任务增删改查、配置、OpenList 文件浏览
 *  - SSE：实时进度/日志/状态推送
 *  - 静态资源托管（前端 SPA）
 *  - 本地文件下载（完成后可直接从浏览器取回）
 */

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { URL } = require('url');
const {
  readJSON, writeJSONAtomic, formatBytes, maskSecret,
  resolveDir, ensureDir, diskSpace, listRoots,
} = require('./lib/util');
const { TaskManager } = require('./lib/manager');
const { OpenListClient, parseInput, detectPlatform } = require('./lib/openlist');
const { CookieVault } = require('./lib/cookie-vault');
const { ShareResolver } = require('./lib/share-resolver');
const { QrLogin } = require('./lib/qr-login');
const { ResolverHealth } = require('./lib/resolver-health');

const ROOT = __dirname;
const CONFIG_FILE = path.join(ROOT, 'config.json');
const PUBLIC_DIR = path.join(ROOT, 'public');
// 默认保存位置：项目内 data/downloads。用户可在设置里改成任意目录，这里作为兜底与"恢复默认"的目标。
const DEFAULT_OUTPUT_DIR = path.join(ROOT, 'data', 'downloads');
// 任务断点快照固定放这里，不随保存位置变化，换目录不会丢任务
const STATE_DIR = path.join(ROOT, 'data', 'state');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

let config;
let manager;
let openlist;
let vault;
let resolver;
let qrLogin;
let resolverHealth;
const sseClients = new Set();

// ---------- 配置 ----------
async function loadConfig() {
  const disk = await readJSON(CONFIG_FILE, {});
  const base = await readJSON(path.join(ROOT, 'config.example.json'), {});
  config = deepMerge(base, disk);
  config.download.outputDir = resolveDir(config.download.outputDir || './data/downloads', ROOT);
  config.stateDir = STATE_DIR;
  if (!config.server) config.server = { host: '127.0.0.1', port: 8787 };
  return config;
}

function deepMerge(base, extra) {
  const out = Array.isArray(base) ? base.slice() : Object.assign({}, base);
  for (const [k, v] of Object.entries(extra || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') {
      out[k] = deepMerge(base[k], v);
    } else out[k] = v;
  }
  return out;
}

function publicConfig() {
  const outDir = config.download.outputDir;
  return {
    server: config.server,
    download: Object.assign({}, config.download, {
      // 前端要展示、也要让用户直接编辑，所以给绝对路径（相对路径在多盘符下毫无意义）
      outputDir: outDir,
      defaultOutputDir: DEFAULT_OUTPUT_DIR,
      isDefaultDir: path.resolve(outDir) === DEFAULT_OUTPUT_DIR,
    }),
    openlist: {
      baseUrl: config.openlist.baseUrl || '',
      username: config.openlist.username || '',
      hasToken: !!config.openlist.token,
      tokenMasked: maskSecret(config.openlist.token),
    },
    profiles: config.profiles,
  };
}

/** 保存位置的状态：存在 / 可写 / 剩余空间，前端用来给绿灯或红字 */
async function storageInfo(dir) {
  const target = resolveDir(dir || config.download.outputDir, ROOT);
  const info = { path: target, exists: false, writable: false, free: null, total: null, error: null };
  try {
    const st = await fsp.stat(target).catch(() => null);
    info.exists = !!(st && st.isDirectory());
    if (st && !st.isDirectory()) { info.error = '路径已存在但不是文件夹'; return info; }
    // 存在的目录直接实测可写；不存在的目录只检查最近的已存在祖先
    await ensureDir(info.exists ? target : path.dirname(target) || target, { testWrite: info.exists });
    info.writable = true;
    const space = await diskSpace(target);
    info.free = space.free;
    info.total = space.total;
  } catch (e) {
    info.error = e.message;
  }
  return info;
}

/** 可选的"常用位置"，前端做成一排快捷按钮 */
async function dirPresets() {
  const presets = [{ label: '项目默认目录', path: DEFAULT_OUTPUT_DIR }];
  const dl = path.join(os.homedir(), 'Downloads');
  try {
    const st = await fsp.stat(dl);
    if (st.isDirectory()) presets.push({ label: '系统下载文件夹', path: dl });
  } catch (_) {}
  presets.push({ label: '用户主目录', path: os.homedir() });
  return presets;
}

/** 只有本机访问才允许浏览文件系统（服务默认只监听 127.0.0.1） */
function isLocalRequest(req) {
  const ip = (req.socket && req.socket.remoteAddress) || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function classifyName(url) {
  try {
    const u = new URL(url);
    return decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || 'download').slice(0, 120);
  } catch (_) { return 'download'; }
}

// ---------- 直链刷新工厂 ----------
function makeRefresh(snap) {
  // OpenList 场景：直链过期时重新向实例解析该文件（凭证仍在服务端，不落前端）
  if (snap && snap.openlistPath && openlist) {
    return async () => {
      const resolved = await openlist.toDownloadSpec(snap.openlistPath);
      return { url: resolved.url, headers: resolved.headers };
    };
  }
  return null;
}

// ---------- HTTP 工具 ----------
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); } catch (e) { reject(new Error('请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

function serveStatic(res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR)) return json(res, 403, { error: '禁止访问' });
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return json(res, 404, { error: '文件不存在' });
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(file).pipe(res);
  });
}

// ---------- SSE ----------
function sseWrite(res, event, data) {
  try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch (_) {}
}

managerBroadcastSetup();

function managerBroadcastSetup() {
  // 在 manager 创建后由 init 里绑定（见下方 start）
}

function attachSSE() {
  manager.onEvent((evt) => {
    for (const client of sseClients) {
      sseWrite(client.res, evt.type || 'message', evt);
    }
  });
}

// ---------- 路由 ----------
async function handle(req, res) {
  const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = u.pathname;
  const method = req.method;

  // SSE
  if (p === '/api/events' && method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    sseWrite(res, 'hello', { ok: true, ts: Date.now() });
    const client = { res };
    sseClients.add(client);
    const hb = setInterval(() => sseWrite(res, 'ping', { t: Date.now() }), 15000);
    hb.unref && hb.unref();
    req.on('close', () => { clearInterval(hb); sseClients.delete(client); });
    return;
  }

  // 健康检查
  if (p === '/api/health') return json(res, 200, { ok: true, time: Date.now() });

  // 配置
  if (p === '/api/config' && method === 'GET') return json(res, 200, publicConfig());
  if (p === '/api/config' && method === 'POST') {
    const body = await readBody(req);

    // 保存位置：单独校验（建目录 + 实测可写），失败就整体拒绝，不写半套配置
    let dirChange = null;
    if (body.download && body.download.outputDir != null) {
      const target = resolveDir(body.download.outputDir, ROOT);
      if (!target) return json(res, 400, { error: '保存位置不能为空' });
      if (target !== path.resolve(config.download.outputDir)) {
        try {
          await ensureDir(target);
        } catch (e) {
          return json(res, 400, { error: e.message, dirError: true });
        }
        dirChange = { from: config.download.outputDir, to: target };
        body.download.outputDir = target;
      } else {
        body.download.outputDir = target;
      }
    }

    const next = deepMerge(config, body);
    // 这两项由服务端接管，不接受前端改写
    next.download.outputDir = resolveDir(body.download && body.download.outputDir || config.download.outputDir, ROOT);
    next.stateDir = STATE_DIR;
    await writeJSONAtomic(CONFIG_FILE, next);
    config = next;
    if (manager) await manager.setDataDir(config.download.outputDir);
    openlist = new OpenListClient(config.openlist);
    if (resolver) resolver.openlist = openlist;
    if (next.manualCookies && vault) vault.setManualCookies(next.manualCookies);
    const storage = await storageInfo(config.download.outputDir);
    return json(res, 200, Object.assign(publicConfig(), {
      dirChanged: !!dirChange,
      dirChange: dirChange || undefined,
      storage,
    }));
  }

  // 保存位置的状态（可写性 + 剩余空间）
  if (p === '/api/storage' && method === 'GET') {
    const want = u.searchParams.get('path');
    const [storage, presets] = await Promise.all([storageInfo(want), dirPresets()]);
    return json(res, 200, { storage, presets, defaultDir: DEFAULT_OUTPUT_DIR });
  }

  // 目录浏览（仅本机）：给"浏览…"文件夹选择器用
  if (p === '/api/fs/dirs' && method === 'GET') {
    if (!isLocalRequest(req)) return json(res, 403, { error: '仅允许本机访问' });
    const raw = u.searchParams.get('path') || '';
    let dir = raw ? resolveDir(raw, ROOT) : '';
    try {
      if (!dir) {
        // 没给路径：回到当前保存位置，顺带给出盘符列表
        dir = config.download.outputDir;
      }
      let st = await fsp.stat(dir).catch(() => null);
      if (!st || !st.isDirectory()) {
        dir = path.dirname(dir);
        st = await fsp.stat(dir).catch(() => null);
      }
      if (!st || !st.isDirectory()) return json(res, 400, { error: '目录不存在：' + dir });

      const entries = await fsp.readdir(dir, { withFileTypes: true });
      const dirs = [];
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        if (e.name.startsWith('$') || e.name === 'System Volume Information') continue;
        if (e.name.startsWith('.panrush')) continue;
        dirs.push({ name: e.name, path: path.join(dir, e.name) });
      }
      dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));

      const parent = path.dirname(dir);
      const space = await diskSpace(dir);
      return json(res, 200, {
        path: dir,
        parent: parent === dir ? null : parent,
        dirs,
        roots: await listRoots(),
        writable: true,
        free: space.free,
        total: space.total,
      });
    } catch (e) {
      return json(res, 400, { error: '无法读取目录：' + e.message });
    }
  }

  // OpenList
  if (p === '/api/openlist/test' && method === 'POST') {
    try {
      const client = new OpenListClient(Object.assign({}, config.openlist, (await readBody(req)) || {}));
      const result = await client.test();
      return json(res, 200, result);
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/openlist/storages' && method === 'GET') {
    try { return json(res, 200, { storages: await openlist.listStorages() }); }
    catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/openlist/files' && method === 'POST') {
    const body = await readBody(req);
    try {
      const data = await openlist.listFiles(body.path || '/', body);
      return json(res, 200, data);
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

  // 浏览器登录态状态（零配置诊断，含主动有效期检测）
  if (p === '/api/login-status' && method === 'GET') {
    try {
      const platforms = vault.platforms();
      const ready = vault.readyPlatforms();
      const diagnostics = vault.diagnostics();
      const validation = Object.assign({}, vault.validation || {});
      // 未验证过的平台补一次（异步不阻塞首屏，这里同步尝试）
      for (const pl of platforms) if (!validation[pl]) validation[pl] = { valid: null, reason: '待检测' };
      const expired = platforms.filter((pl) => validation[pl] && validation[pl].valid === false);
      return json(res, 200, {
        platforms,
        readyPlatforms: ready,
        diagnostics,
        sources: vault.sources(),
        validation,
        expired,
        labels: {
          baidu: '百度网盘', quark: '夸克网盘', aliyun: '阿里云盘', xunlei: '迅雷云盘',
          '123pan': '123云盘', '189': '天翼云盘', '139': '移动云盘', pikpak: 'PikPak', uc: 'UC网盘',
        },
        hint: expired.length
          ? `检测到 ${expired.length} 个网盘登录态已过期，请在浏览器重新登录`
          : (platforms.length ? '已从本机浏览器自动读取登录态' : '未检测到网盘登录态，请先在浏览器登录一次网盘'),
      });
    } catch (e) { return json(res, 500, { error: e.message }); }
  }

  // 强制刷新登录态（并重新验证）
  if (p === '/api/login-refresh' && method === 'POST') {
    try {
      vault.refresh();
      const validation = await vault.validateAll();
      return json(res, 200, {
        platforms: vault.platforms(),
        readyPlatforms: vault.readyPlatforms(),
        diagnostics: vault.diagnostics(),
        sources: vault.sources(),
        validation,
      });
    } catch (e) { return json(res, 500, { error: e.message }); }
  }

  // 手动设置某平台 Cookie（浏览器锁死 / Cookie 过期时的可靠兜底）
  if (p === '/api/login-cookie' && method === 'POST') {
    try {
      const body = await readBody(req);
      const platform = String(body.platform || '').trim();
      if (!platform) return json(res, 400, { error: '缺少 platform' });
      const next = deepMerge(config, { manualCookies: Object.assign({}, config.manualCookies, { [platform]: body.cookie || '' }) });
      if (!body.cookie) delete next.manualCookies[platform];
      await writeJSONAtomic(CONFIG_FILE, next);
      config = next;
      vault.setManualCookie(platform, body.cookie || '');
      // 立即验证新 Cookie 是否有效
      const validation = body.cookie ? await vault.validate(platform, 0) : null;
      return json(res, 200, {
        ok: true,
        platform,
        saved: !!body.cookie,
        validation,
        diagnostics: vault.diagnostics(),
      });
    } catch (e) { return json(res, 500, { error: e.message }); }
  }

  // 扫码登录：获取二维码（官方扫码接口，手机扫一下即可拿 Cookie）
  if (p === '/api/qr-login/start' && method === 'POST') {
    try {
      const body = await readBody(req);
      const platform = String(body.platform || '').trim();
      const r = await qrLogin.start(platform);
      return json(res, 200, { ok: true, platform, ...r });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  // 扫码登录：轮询状态，CONFIRMED 时自动保存 Cookie
  if (p === '/api/qr-login/poll' && method === 'POST') {
    try {
      const body = await readBody(req);
      const r = await qrLogin.poll(body.sessionKey);
      if (r.status === 'CONFIRMED' && r.cookie && r.platform) {
        const next = deepMerge(config, { manualCookies: Object.assign({}, config.manualCookies, { [r.platform]: r.cookie }) });
        await writeJSONAtomic(CONFIG_FILE, next);
        config = next;
        vault.setManualCookie(r.platform, r.cookie);
        // 立即验证 Cookie 是否有效
        const validation = await vault.validate(r.platform, 0);
        qrLogin.cancel(body.sessionKey);
        return json(res, 200, { ...r, saved: true, validation, diagnostics: vault.diagnostics() });
      }
      return json(res, 200, r);
    } catch (e) { return json(res, 500, { error: e.message }); }
  }
  // 扫码登录：取消会话
  if (p === '/api/qr-login/cancel' && method === 'POST') {
    try { const body = await readBody(req); qrLogin.cancel(body.sessionKey); return json(res, 200, { ok: true }); }
    catch (e) { return json(res, 500, { error: e.message }); }
  }
  if (p === '/api/qr-login/supported' && method === 'GET') {
    return json(res, 200, { platforms: qrLogin.supported() });
  }

  // 解析层健康自检：确认各平台接口是否还活着（TTL 缓存，不频繁打接口）
  if (p === '/api/resolver-health' && method === 'GET') {
    try {
      const cached = resolverHealth.peek();
      if (cached) return json(res, 200, Object.assign({ cached: true }, cached));
      const snapshot = await resolverHealth.check();
      return json(res, 200, Object.assign({ cached: false }, snapshot));
    } catch (e) { return json(res, 500, { error: e.message }); }
  }
  if (p === '/api/resolver-health/check' && method === 'POST') {
    try {
      const snapshot = await resolverHealth.check({ force: true });
      return json(res, 200, snapshot);
    } catch (e) { return json(res, 500, { error: e.message }); }
  }

  // 链接解析：预判平台 + 真实解析分享链接为文件列表
  if (p === '/api/parse' && method === 'POST') {
    const body = await readBody(req);
    let classified = null;
    try {
      classified = resolver.classify(body.url);
      const profile = (config.profiles || {})[classified.platform];
      const base = {
        url: body.url,
        platform: classified.platform,
        kind: classified.kind,
        suggestedConnections: profile ? profile.connections : config.download.defaultConnections,
        profileNote: profile ? profile.note : '',
      };
      // 直链：快速路径，无需解析
      if (classified.kind === 'direct') {
        return json(res, 200, Object.assign({}, base, {
          files: [{ name: classifyName(body.url), size: null, url: body.url, headers: {} }],
          source: '直链', note: '直链已就绪，可直接下载',
        }));
      }
      // 分享链接：真实解析（自动取登录态）
      const resolved = await resolver.resolve(body.url);
      return json(res, 200, Object.assign({}, base, {
        platform: resolved.platform,
        files: resolved.files.map((f) => ({
          name: f.name, size: f.size, url: f.url, headers: f.headers, openlistPath: f.openlistPath,
        })),
        source: resolved.source,
        note: resolved.note,
        degraded: !!resolved.degraded,
        tried: resolved.tried || [],
      }));
    } catch (e) {
      // 解析失败时附上该平台的健康结论：一眼区分「接口坏了」「链接失效」「没登录」
      let health = null;
      try {
        const snap = await resolverHealth.check(); // 走缓存，不额外打接口
        const pl = (classified && classified.platform) || e.platform;
        const ps = pl && snap.byPlatform ? snap.byPlatform[pl] : null;
        if (ps) health = { platform: pl, status: ps.status, statusLabel: ps.statusLabel, advice: ps.advice };
      } catch (_) {}
      return json(res, e.code === 'NEED_LOGIN' ? 428 : 400, {
        error: e.message, code: e.code || 'PARSE_FAILED', platform: e.platform,
        requiresLogin: e.code === 'NEED_LOGIN',
        tried: e.tried || undefined,
        health: health || undefined,
      });
    }
  }

  // 任务
  if (p === '/api/tasks' && method === 'GET') {
    return json(res, 200, { tasks: manager.list() });
  }
  if (p === '/api/tasks' && method === 'POST') {
    const body = await readBody(req);
    try {
      if (!body.url) return json(res, 400, { error: '缺少 url' });

      let spec = {
        url: body.url,
        headers: body.headers || {},
        name: body.name,
        connections: body.connections,
        hash: body.hash,
        platform: body.platform || detectPlatform(body.url, body.name),
      };

      // 单任务自定义保存位置（留空则用设置里的默认目录）
      if (body.outputDir) {
        const dir = resolveDir(body.outputDir, ROOT);
        if (!dir) return json(res, 400, { error: '保存位置不能为空' });
        try {
          spec.outputDir = await ensureDir(dir);
        } catch (e) {
          return json(res, 400, { error: e.message, dirError: true });
        }
      }

      // 分享链接自动解析：后端自动取浏览器登录态 → 解析成直链
      // 即便前端没标 autoResolve，只要识别出是网盘分享页也强制走解析——
      // 否则会把分享页 HTML 当文件下成 11KB 的「假完成」。
      let autoResolve = !!body.autoResolve;
      if (!autoResolve) {
        try {
          const cls = resolver.classify(body.url);
          if (cls && cls.kind === 'share') autoResolve = true;
        } catch (_) {}
      }
      if (autoResolve) {
        const resolved = await resolver.resolve(body.url);
        const chosen = resolved.files[body.fileIndex || 0];
        if (!chosen) throw new Error('解析结果中没有可下载文件');
        spec.url = chosen.url;
        spec.headers = Object.assign({}, chosen.headers, spec.headers);
        spec.name = spec.name || chosen.name;
        if (chosen.size) spec.size = chosen.size;
        spec.platform = resolved.platform;
        spec.shareResolved = true;
        // OpenList 兜底来的文件带上路径，直链过期时才能自动刷新
        if (chosen.openlistPath) spec.openlistPath = chosen.openlistPath;
        if (resolved.degraded) spec.degradedSource = resolved.source;
      }

      // OpenList 文件模式：用 openlistPath 生成直链 + header + 刷新回调
      if (body.openlistPath) {
        const resolved = await openlist.toDownloadSpec(body.openlistPath);
        spec.url = resolved.url;
        spec.headers = Object.assign({}, resolved.headers, spec.headers);
        spec.name = spec.name || resolved.name;
        spec.platform = resolved.platform;
        spec.openlistPath = body.openlistPath;
        spec.refreshUrl = resolved.refresh;
      }
      if (body.openlistPath) spec.openlistPath = body.openlistPath;

      // manager.create 需要透传 openlistPath 与 refreshUrl
      const task = await manager.create(spec);
      return json(res, 201, { task: task.toJSON() });
    } catch (e) {
      // 解析阶段失败要带上原因码，前端才能提示「去登录」而不是干瞪眼
      return json(res, e.code === 'NEED_LOGIN' ? 428 : 400, {
        error: e.message,
        code: e.code || 'CREATE_FAILED',
        platform: e.platform,
        requiresLogin: e.code === 'NEED_LOGIN' || undefined,
        tried: e.tried || undefined,
      });
    }
  }

  let m;
  if ((m = /^\/api\/tasks\/([^/]+)$/.exec(p))) {
    const id = decodeURIComponent(m[1]);
    try {
      if (method === 'GET') {
        const t = manager.get(id);
        return t ? json(res, 200, { task: t.toJSON() }) : json(res, 404, { error: '任务不存在' });
      }
      if (method === 'DELETE') {
        const del = u.searchParams.get('file') === '1';
        await manager.remove(id, del);
        return json(res, 200, { ok: true });
      }
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if ((m = /^\/api\/tasks\/([^/]+)\/(pause|resume|cancel|retry)$/.exec(p))) {
    const id = decodeURIComponent(m[1]);
    const action = m[2];
    try {
      if (method !== 'POST') return json(res, 405, { error: '需要 POST' });
      if (action === 'retry') return json(res, 200, { task: await manager.retry(id) });
      const ok = await manager[id](id);
      return json(res, 200, { ok });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

  // 取回已下载文件（仅允许当前保存位置内）
  if (p === '/api/file' && method === 'GET') {
    const name = u.searchParams.get('name');
    if (!name) return json(res, 400, { error: '缺少 name' });
    const baseDir = manager ? manager.dataDir : config.download.outputDir;
    const file = path.resolve(baseDir, path.basename(name));
    const rel = path.relative(baseDir, file);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return json(res, 403, { error: '禁止访问' });
    try {
      const st = await fsp.stat(file);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': st.size,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`,
      });
      fs.createReadStream(file).pipe(res);
    } catch (e) { return json(res, 404, { error: '文件不存在' }); }
  }

  // 本地文件列表（当前保存位置）
  if (p === '/api/files' && method === 'GET') {
    const baseDir = manager ? manager.dataDir : config.download.outputDir;
    try {
      const entries = await fsp.readdir(baseDir, { withFileTypes: true });
      const files = [];
      for (const e of entries) {
        if (!e.isFile()) continue;
        if (e.name.startsWith('.panrush')) continue; // 可写性探测的临时文件
        const st = await fsp.stat(path.join(baseDir, e.name));
        files.push({ name: e.name, size: st.size, modified: st.mtimeMs });
      }
      files.sort((a, b) => b.modified - a.modified);
      return json(res, 200, { files, dir: baseDir });
    } catch (e) { return json(res, 400, { error: e.message, dir: baseDir }); }
  }

  if (p.startsWith('/api/')) return json(res, 404, { error: '未知接口' });

  // 静态资源
  serveStatic(res, p);
}

// ---------- 启动 ----------
async function start() {
  await loadConfig();
  openlist = new OpenListClient(config.openlist);
  vault = new CookieVault();
  vault.setManualCookies(config.manualCookies || {});
  resolver = new ShareResolver(vault, { openlist });
  qrLogin = new QrLogin();
  resolverHealth = new ResolverHealth({
    getOpenListCfg: () => config.openlist || {},
    getCookieFor: (platform) => {
      try { return vault.headerFor(platform) || ''; } catch (_) { return ''; }
    },
  });
  manager = new TaskManager(config, { makeRefresh });
  await manager.init();
  manager.startAutoPersist(5000);
  attachSSE();

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      console.error('[server]', e);
      if (!res.headersSent) json(res, 500, { error: e.message || '服务器错误' });
      else res.end();
    });
  });

  const host = config.server.host || '127.0.0.1';
  const port = parseInt(config.server.port, 10) || 8787;
  server.listen(port, host, () => {
    console.log(`\n  PanRush 高速下载工作台已启动`);
    console.log(`  ▸ 打开 http://${host}:${port}`);
    console.log(`  ▸ 下载目录 ${config.download.outputDir}`);
    console.log(`  ▸ OpenList ${config.openlist.baseUrl || '(未配置)'}\n`);
    // 启动后主动验证登录态（后台异步，不阻塞启动）
    setImmediate(async () => {
      try {
        const validation = await vault.validateAll();
        for (const [pl, r] of Object.entries(validation)) {
          console.log(`  ▸ 登录态 ${pl}: ${r.valid ? '✓ 有效' : '✗ ' + r.reason}`);
        }
      } catch (_) {}
      // 解析层自检：启动时就告诉你哪个平台接口可能已经失效
      try {
        const h = await resolverHealth.check({ force: true });
        console.log(`  ▸ 解析层自检：${h.overallLabel} — ${h.summary}`);
        for (const it of h.items) {
          if (it.status === 'ok') continue;
          console.log(`     · ${(h.labels[it.platform] || it.platform)}/${it.label}：${it.statusLabel} — ${it.detail}`);
        }
        console.log('');
      } catch (_) {}
    });
  });

  const shutdown = async () => {
    for (const t of manager.tasks.values()) t.cancel();
    try { await manager.persist(); } catch (_) {}
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) {
  start().catch((e) => { console.error('启动失败：', e); process.exit(1); });
}

module.exports = { start };
