'use strict';

/* PanRush 前端逻辑 — 零依赖 */

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

// ---------- 图标（24 网格 / 描边风格，替代 emoji） ----------
const ICONS = {
  pause: '<path d="M9.5 5v14M14.5 5v14"/>',
  play: '<path d="M7 4.6 19 12 7 19.4V4.6Z"/>',
  retry: '<path d="M3.6 12a8.4 8.4 0 1 0 2.6-6.1"/><path d="M3 4.6V10h5.4"/>',
  trash: '<path d="M4 7h16"/><path d="M9.5 7V4.6h5V7"/><path d="M6.6 7l1 12a1.5 1.5 0 0 0 1.5 1.4h5.8a1.5 1.5 0 0 0 1.5-1.4l1-12"/>',
  clock: '<circle cx="12" cy="12" r="8.4"/><path d="M12 7.6V12l3 2"/>',
  search: '<circle cx="11" cy="11" r="6.4"/><path d="m20 20-4.2-4.2"/>',
  bolt: '<path d="M13 3 5 13.5h6L10 21l8-10.5h-6L13 3Z"/>',
  check: '<path d="m5 12.6 4.6 4.6L19 7.4"/>',
  alert: '<path d="M10.3 4.4 2.9 17.4A1.8 1.8 0 0 0 4.5 20h15a1.8 1.8 0 0 0 1.6-2.6L13.7 4.4a2 2 0 0 0-3.4 0Z"/><path d="M12 9.2v4.2M12 16.6h.01"/>',
  stop: '<circle cx="12" cy="12" r="8.4"/><path d="M8.8 8.8h6.4v6.4H8.8z"/>',
  pauseCircle: '<circle cx="12" cy="12" r="8.4"/><path d="M10 9v6M14 9v6"/>',
  inbox: '<path d="M3 12.6h4l1.6 3h6.8l1.6-3h4"/><path d="M5.4 5.4 3 12.6V18a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5.4L18.6 5.4A2 2 0 0 0 16.7 4.2H7.3a2 2 0 0 0-1.9 1.2Z"/>',
  folder: '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.1c.63 0 1.23.24 1.68.68l1.06 1.06c.45.44 1.05.68 1.68.68h4.48A2.5 2.5 0 0 1 21 9.92v7.58A2.5 2.5 0 0 1 18.5 20h-13A2.5 2.5 0 0 1 3 17.5v-10Z"/>',
  file: '<path d="M13.2 3H8a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7.8L13.2 3Z"/><path d="M13 3v5h5"/>',
  download: '<path d="M12 3.5v10.4"/><path d="m7.6 9.6 4.4 4.4 4.4-4.4"/><path d="M4.5 17.6v1.4a1.5 1.5 0 0 0 1.5 1.5h12a1.5 1.5 0 0 0 1.5-1.5v-1.4"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.4-5.7"/><path d="M20 4.2v5h-5"/>',
};
function ico(name, extra) {
  const body = ICONS[name] || ICONS.file;
  return `<svg class="ico${extra ? ' ' + extra : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

const state = {
  tasks: [],
  config: null,
  currentView: 'tasks',
  selectedTask: null,
  browserPath: '/',
  logs: {},
  lastParsed: null,
};

function fmtBytes(n) {
  if (n == null || !isFinite(n)) return '-';
  if (n < 0) return '-' + fmtBytes(-n);
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0, v = Number(n);
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return v.toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
}
function fmtSpeed(b) { return b > 0 ? fmtBytes(b) + '/s' : '0 B/s'; }
function fmtEta(s) {
  if (s == null || !isFinite(s)) return '--';
  if (s < 60) return Math.ceil(s) + ' 秒';
  if (s < 3600) return Math.floor(s / 60) + ' 分 ' + Math.ceil(s % 60) + ' 秒';
  return Math.floor(s / 3600) + ' 小时 ' + Math.floor(s % 3600 / 60) + ' 分';
}
const STATE_LABEL = {
  idle: '待开始', resolving: '解析中', slowStart: '加速中', steady: '下载中',
  paused: '已暂停', done: '已完成', error: '失败', cancelled: '已取消',
};
const STATE_ICON = {
  idle: 'clock', resolving: 'search', slowStart: 'bolt', steady: 'bolt',
  paused: 'pauseCircle', done: 'check', error: 'alert', cancelled: 'stop',
};

function toast(msg, type = '') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = 'toast show ' + type;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.className = 'toast', 2600);
}

// 按钮文案 & loading 态（保留内部图标，避免 textContent 抹掉 svg）
function setBtn(btn, text, loading) {
  if (!btn) return;
  const label = btn.querySelector('.btn-label');
  if (label) label.textContent = text; else btn.textContent = text;
  btn.classList.toggle('is-loading', !!loading);
  btn.disabled = !!loading;
}

async function api(p, opt = {}) {  const r = await fetch(p, Object.assign({
    headers: { 'Content-Type': 'application/json' },
  }, opt));
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    // 把后端诊断字段挂到 Error 上，失败提示才能显示「试过哪些路径 / 自检结论」
    const err = new Error(data.error || `HTTP ${r.status}`);
    err.status = r.status;
    err.code = data.code;
    err.platform = data.platform;
    err.requiresLogin = !!data.requiresLogin;
    err.tried = data.tried;
    err.health = data.health;
    err.body = data;
    throw err;
  }
  return data;
}

// ---------- 视图切换 ----------
const VIEW_META = {
  tasks: ['下载任务', '实时查看进度、速度与分块状态'],
  new: ['新建任务', '粘贴直链或从网盘浏览器选择文件'],
  browser: ['网盘文件', '浏览已挂载的 OpenList 网盘文件树'],
  files: ['本地文件', '已下载到本机的文件'],
  settings: ['设置', 'OpenList 直链层与下载引擎参数'],
};
function switchView(v) {
  state.currentView = v;
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
  $$('.view').forEach((s) => s.classList.toggle('active', s.id === 'view-' + v));
  const meta = VIEW_META[v] || ['', ''];
  $('#viewTitle').textContent = meta[0];
  $('#viewSub').textContent = meta[1];
  if (v === 'files') loadFiles();
  if (v === 'browser') loadBrowser(state.browserPath);
}

// ---------- 渲染任务列表 ----------
function sparkline(samples) {
  if (!samples || samples.length < 2) return '';
  const w = 110, h = 28;
  const max = Math.max(...samples.map((s) => s.b), 1);
  const pts = samples.map((s, i) => {
    const x = (i / (samples.length - 1)) * w;
    const y = h - (s.b / max) * (h - 4) - 2;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  const area = `0,${h} ${pts} ${w},${h}`;
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">
    <polygon points="${area}" fill="currentColor" opacity=".12"/>
    <polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>
  </svg>`;
}

// 分块映射条：每条连接一段，段内填充表示该块自身进度。
// 块数与区间都来自 /api/tasks 返回的 chunks，等于把抽屉里的分块状态压成一条。
function barHtml(t, barClass) {
  const chunks = (t.chunks || []).filter((c) => c && c.end != null && c.end >= (c.begin || 0));
  const aria = `role="progressbar" aria-valuenow="${Math.round(t.progress)}" aria-valuemin="0" aria-valuemax="100"`;
  const plain = `<div class="bar" ${aria}><div class="bar-fill ${barClass}" style="width:${t.progress}%"></div></div>`;

  // 少于 2 段看不出分块，多于 64 段在任务行里已经糊成一片，都退回普通进度条
  if (chunks.length < 2 || chunks.length > 64) return plain;

  const segs = chunks.map((c) => {
    const begin = c.begin || 0;
    const span = Math.max(1, c.end - begin + 1);
    const pct = Math.max(0, Math.min(100, (c.downloaded || 0) / span * 100));
    const tip = `分块 #${c.id}｜${pct.toFixed(0)}%｜${fmtBytes(c.downloaded || 0)} / ${fmtBytes(span)}`;
    return `<span class="seg" style="flex:${span} 1 0" title="${esc(tip)}"><span class="fill" style="width:${pct}%"></span></span>`;
  }).join('');

  return `<div class="bar chunked ${barClass}" ${aria}>${segs}</div>`;
}

// 兼容毫秒数、ISO 字符串与 "2024-01-02 12:00:00" 三种写法
function fmtDate(v) {
  if (v == null || v === '' || v === 0) return '—';
  let d;
  if (typeof v === 'number') {
    d = new Date(v < 1e11 ? v * 1000 : v);
  } else {
    const str = String(v).trim();
    if (/^\d{10,13}$/.test(str)) {
      const n = Number(str);
      d = new Date(n < 1e11 ? n * 1000 : n);
    } else {
      // "2024-01-02 12:00:00" 这种写法部分浏览器解析不了，换成 T 分隔
      d = new Date(/^\d{4}-\d{2}-\d{2} \d/.test(str) ? str.replace(' ', 'T') : str);
    }
  }
  if (isNaN(d.getTime())) return '—';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 取扩展名当「类型」列，比只写「文件」信息量大
function extOf(name) {
  const m = /\.([a-z0-9]{1,5})$/i.exec(String(name));
  if (!m) return '文件';
  return m[1].toUpperCase();
}

function renderTasks() {
  const tasks = state.tasks;
  $('#navBadge').textContent = tasks.length;
  $('#connStat').textContent = state.config?.download?.defaultConnections || 16;

  const active = tasks.filter((t) => ['slowStart', 'steady', 'resolving'].includes(t.state));
  const totalSpeed = active.reduce((a, t) => a + (t.speed || 0), 0);
  const done = tasks.filter((t) => t.state === 'done').length;
  const totalBytes = tasks.reduce((a, t) => a + (t.downloaded || 0), 0);

  $('#summaryRow').innerHTML = `
    <div class="sum-card"><div class="k">任务总数</div><div class="v">${tasks.length} <small>个</small></div></div>
    <div class="sum-card"><div class="k">进行中</div><div class="v">${active.length} <small>个</small></div></div>
    <div class="sum-card"><div class="k">实时速度</div><div class="v">${fmtSpeed(totalSpeed)}</div></div>
    <div class="sum-card"><div class="k">已完成</div><div class="v">${done} <small>个</small></div></div>
    <div class="sum-card"><div class="k">累计下载</div><div class="v">${fmtBytes(totalBytes)}</div></div>
  `;

  if (!tasks.length) {
    $('#taskList').innerHTML = `<div class="card"><div class="empty">
      <div class="empty-ico">${ico('inbox')}</div>
      <strong>还没有下载任务</strong>
      粘贴一个网盘分享链接或 HTTP 直链，引擎会自动探测最优连接数
      <div style="margin-top:16px"><button class="btn primary" onclick="switchView('new')">${ico('download')}添加第一个任务</button></div>
    </div></div>`;
    return;
  }

  $('#taskList').innerHTML = tasks.map((t) => {
    const st = STATE_LABEL[t.state] || t.state;
    const barClass = t.state === 'done' ? 'done' : t.state === 'error' ? 'error' : t.state === 'paused' ? 'paused' : '';
    const eta = t.state === 'done' ? '已完成'
      : t.state === 'error' ? (t.error || '失败')
      : t.state === 'paused' ? '已暂停'
      : t.state === 'cancelled' ? '已取消'
      : t.state === 'idle' ? '等待开始'
      : t.state === 'resolving' ? '正在解析链接'
      : `预计 ${fmtEta(t.eta)}`;
    const controls = [];
    if (['slowStart', 'steady', 'resolving', 'idle'].includes(t.state)) {
      controls.push(`<button class="btn sm" data-act="pause" data-id="${t.id}" title="暂停">${ico('pause')}暂停</button>`);
    } else if (t.state === 'paused') {
      controls.push(`<button class="btn sm" data-act="resume" data-id="${t.id}" title="继续">${ico('play')}继续</button>`);
    }
    if (t.state === 'error') {
      controls.push(`<button class="btn sm" data-act="retry" data-id="${t.id}" title="重试">${ico('retry')}重试</button>`);
    }
    controls.push(`<button class="btn sm del icon-only" data-act="delete" data-id="${t.id}" title="删除任务" aria-label="删除任务">${ico('trash')}</button>`);

    return `<div class="task" data-id="${t.id}">
      <div class="task-head">
        <div class="task-ico">${ico(STATE_ICON[t.state] || 'file')}</div>
        <div class="task-main">
          <div class="task-name" title="${esc(t.url)}">${esc(t.name)}</div>
          <div class="task-meta">
            <span>${fmtBytes(t.downloaded)} / ${t.sizeKnown ? fmtBytes(t.size) : '未知'}</span>
            <span>${t.connections ?? t.maxConnections ?? 0} 连接</span>
            <span>${esc(PLATFORM_LABELS[t.platform] || t.platform)}</span>
          </div>
        </div>
        <div class="status ${t.state}">${st}</div>
      </div>
      <div class="progress-wrap">
        <div class="progress-top"><span>${t.progress.toFixed(1)}%</span><b>${eta}</b></div>
        ${barHtml(t, barClass)}
      </div>
      <div class="task-foot">
        <div class="task-stats">
          <span>速度 <b>${fmtSpeed(t.speed)}</b></span>
          ${sparkline(t.speedHistory)}
        </div>
        <div class="task-btns">${controls.join('')}</div>
      </div>
    </div>`;
  }).join('');

  // 绑定
  $$('.task').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('[data-act]')) return;
      openDrawer(el.dataset.id);
    });
  });
  $$('[data-act]').forEach((b) => {
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      const { act, id } = b.dataset;
      try {
        if (act === 'delete') {
          if (!confirm('删除该任务？本地文件会保留。')) return;
          await api('/api/tasks/' + id, { method: 'DELETE' });
          toast('任务已删除', 'success');
        } else {
          await api(`/api/tasks/${id}/${act}`, { method: 'POST' });
          toast('操作成功', 'success');
        }
        await loadTasks();
      } catch (err) { toast(err.message, 'error'); }
    });
  });
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- 任务详情抽屉 ----------
function openDrawer(id) {
  const t = state.tasks.find((x) => x.id === id);
  if (!t) return;
  state.selectedTask = id;
  $('#drawerTitle').textContent = t.name;
  $('#drawerSub').textContent = t.url;
  renderDrawer();
  $('#drawer').classList.add('show');
  $('#drawerMask').classList.add('show');
}
function closeDrawer() {
  $('#drawer').classList.remove('show');
  $('#drawerMask').classList.remove('show');
  state.selectedTask = null;
}

function renderDrawer() {
  const t = state.tasks.find((x) => x.id === state.selectedTask);
  if (!t) return;
  const chunks = t.chunks || [];
  const maxEnd = Math.max(...chunks.map((c) => (c.end || c.begin || 0)), 1);

  const chunkHtml = chunks.map((c) => {
    const begin = c.begin || 0;
    const end = c.end == null ? maxEnd : c.end;
    const span = Math.max(1, end - begin + 1);
    const done = c.downloaded || 0;
    const pct = Math.min(100, done / span * 100);
    const left = begin / (maxEnd + 1) * 100;
    const width = span / (maxEnd + 1) * 100;
    return `<div class="chunk-row">
      <span class="chunk-label">#${c.id}</span>
      <div class="chunk-bar">
        <div class="chunk-seg ${c.completed ? 'done' : ''}" style="left:${left}%;width:${width}%" title="区间 ${fmtBytes(begin)}–${fmtBytes(end)}">
          ${pct.toFixed(0)}%
        </div>
      </div>
      <span class="chunk-info">${fmtBytes(done)}/${fmtBytes(span)}</span>
    </div>`;
  }).join('');

  const logs = state.logs[t.id] || [];
  const logHtml = logs.slice(-30).reverse().map((l) =>
    `<div class="log-line ${l.level}">[${new Date(l.ts).toLocaleTimeString()}] ${esc(l.message)}</div>`).join('');

  $('#drawerBody').innerHTML = `
    <div class="detail-grid">
      <div class="detail-item"><div class="k">状态</div><div class="v">${STATE_LABEL[t.state] || t.state}</div></div>
      <div class="detail-item"><div class="k">进度</div><div class="v">${t.progress.toFixed(2)}%</div></div>
      <div class="detail-item"><div class="k">已下载</div><div class="v">${fmtBytes(t.downloaded)}</div></div>
      <div class="detail-item"><div class="k">总大小</div><div class="v">${t.sizeKnown ? fmtBytes(t.size) : '未知'}</div></div>
      <div class="detail-item"><div class="k">速度</div><div class="v">${fmtSpeed(t.speed)}</div></div>
      <div class="detail-item"><div class="k">预计剩余</div><div class="v">${fmtEta(t.eta)}</div></div>
      <div class="detail-item"><div class="k">连接数</div><div class="v">${t.connections} / ${t.maxConnections}</div></div>
      <div class="detail-item"><div class="k">平台</div><div class="v">${esc(PLATFORM_LABELS[t.platform] || t.platform)}</div></div>
      <div class="detail-item wide"><div class="k">保存位置</div><div class="v path-v">${esc(t.filePath || t.outputDir || '—')}</div></div>
    </div>
    ${t.hash ? `<div class="detail-item wide"><div class="k">SHA-256</div><div class="v" style="font-size:11px">${esc(t.hash)}</div></div>` : ''}
    ${t.error ? `<div class="log-line error" style="margin-bottom:16px">${esc(t.error)}</div>` : ''}
    <h3>分块状态</h3>
    <div class="chunk-viz">${chunkHtml || '<div class="muted">尚未开始分块</div>'}</div>
    <h3 class="mt">事件日志</h3>
    <div class="log-list">${logHtml || '<div class="muted">暂无日志</div>'}</div>
  `;
}

// ---------- 新建任务 ----------
const PLATFORM_LABELS = { baidu: '百度网盘', quark: '夸克网盘', aliyun: '阿里云盘', xunlei: '迅雷云盘', '123pan': '123云盘', openlist: 'OpenList', direct: '直链' };

async function loadLoginStatus() {
  const chip = $('#loginChip');
  if (!chip) return;
  chip.style.cursor = 'pointer';
  chip.onclick = async () => {
    chip.textContent = '🔄 检测中…';
    try { await api('/api/login-refresh', { method: 'POST' }); toast('已重新扫描并验证登录态', 'success'); loadLoginStatus(); }
    catch (e) { toast(e.message, 'error'); loadLoginStatus(); }
  };
  try {
    const r = await api('/api/login-status');
    const labels = r.labels || {};
    const val = r.validation || {};
    const platforms = r.platforms || [];
    const ready = r.readyPlatforms || [];
    const diag = r.diagnostics || {};
    const expired = r.expired || [];
    // 真正就绪 = 有可用凭证 + 验证有效（或待检测但有 Cookie）
    const effectiveReady = ready.filter((p) => !val[p] || val[p].valid !== false);
    // 只有 token、读不到 Cookie 的平台（典型：Chrome 锁死时的夸克）
    const tokenOnly = platforms.filter((p) => diag[p] && diag[p].token && !diag[p].cookie);

    const DEFAULT_HINT = '支持网盘分享链接（百度 / 夸克）与任意 HTTP 直链。登录态自动从本机浏览器读取，无需填写 Cookie。';
    const hint = $('#quickHint');

    if (!platforms.length && !ready.length) {
      chip.className = 'login-chip warn';
      chip.textContent = '未检测到网盘登录态 · 点此刷新';
      chip.title = '在浏览器登录一次网盘后，点此刷新';
      if (hint) hint.innerHTML = DEFAULT_HINT;
      return;
    }
    if (expired.length || tokenOnly.length) {
      const bad = [...new Set([...expired, ...tokenOnly])];
      const okNames = effectiveReady.map((p) => labels[p] || p);
      chip.className = 'login-chip danger';
      chip.textContent = bad.map((p) => labels[p] || p).join('、') + ' 未就绪'
        + (okNames.length ? '（' + okNames.join('、') + ' 已就绪）' : '') + ' · 点此刷新';
      const reasons = bad.map((p) => (val[p] && val[p].reason) || (diag[p] && diag[p].token ? '读不到 Cookie（浏览器锁定），请在设置里手动粘贴' : '登录态已过期'));
      chip.title = reasons.join('\n');
      if (hint) {
        if (tokenOnly.length) {
          hint.innerHTML = `<b style="color:var(--danger)">${tokenOnly.map((p) => labels[p] || p).join('、')}：只读到 token、读不到浏览器 Cookie（Chrome 运行时会锁定 Cookie 库）。</b>请在下方「设置 → 网盘登录态」扫码登录或手动粘贴 Cookie，或关闭浏览器后点上方标签刷新。`;
        } else {
          hint.innerHTML = DEFAULT_HINT;
        }
      }
      // 只要有未就绪平台就保持警示态，不能被其它已就绪平台覆盖成绿色
      return;
    }
    if (effectiveReady.length) {
      chip.className = 'login-chip ok';
      chip.textContent = effectiveReady.map((p) => labels[p] || p).join('、') + ' 已就绪';
      chip.title = '来源：' + (r.sources || []).join(', ');
      if (hint) hint.innerHTML = DEFAULT_HINT;
    }
  } catch (e) {
    chip.className = 'login-chip warn';
    chip.textContent = '登录态检测失败 · 点此重试';
  }
}

async function parseUrl() {
  const url = $('#inputUrl').value.trim();
  const box = $('#parseResult');
  if (!url) { box.className = 'parse-result'; state.lastParsed = null; return; }
  box.className = 'parse-result show';
  box.innerHTML = '<span class="muted">' + ico('search') + ' 正在解析链接…</span>';
  try {
    const r = await api('/api/parse', { method: 'POST', body: JSON.stringify({ url }) });
    state.lastParsed = r;
    const label = PLATFORM_LABELS[r.platform] || r.platform;
    const files = r.files || [];
    const fileList = files.slice(0, 6).map((f) =>
      `<li>${esc(f.name)}${f.size ? ` <span class="muted">(${formatSize(f.size)})</span>` : ''}</li>`).join('');
    const more = files.length > 6 ? `<li class="muted">…还有 ${files.length - 6} 个文件</li>` : '';
    state.parseFileCount = files.length;
    state.parseSource = r.source;
    box.className = 'parse-result show ok';
    box.innerHTML = `<b>${esc(r.note)}</b><br>
      <span>平台：${esc(label)} · 来源：${esc(r.source || '直链')} · 建议连接数：${r.suggestedConnections}</span>
      ${files.length ? `<ul class="parse-files">${fileList}${more}</ul>` : ''}`;
    if (!$('#inputConn').dataset.touched && r.suggestedConnections) $('#inputConn').value = r.suggestedConnections;
  } catch (e) {
    state.lastParsed = null;
    state.parseFileCount = 0;
    box.className = 'parse-result show warn';
    const loginTip = e.requiresLogin
      ? '<br><span class="muted">打开左侧「设置 → 网盘登录态」，扫码登录或粘贴该网盘 Cookie 后即可立即解析。</span>'
      : '';
    const triedHtml = Array.isArray(e.tried) && e.tried.length
      ? `<div class="health-tried"><b>已自动尝试的路径</b><br>${e.tried.map((t) => '· ' + esc(t)).join('<br>')}</div>`
      : '';
    let healthHtml = '';
    const h = e.health;
    if (h && h.status !== 'ok' && h.status !== 'skip') {
      healthHtml = `<div class="health-tried"><b>自检结论：${esc(h.statusLabel || '')}</b> — ${esc(h.advice || '')}</div>`;
    }
    box.innerHTML = `<b>${esc(e.message)}</b>${loginTip}${triedHtml}${healthHtml}`;
  }
}

function formatSize(n) {
  if (!n && n !== 0) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0, v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return v.toFixed(i ? 1 : 0) + ' ' + u[i];
}

function renderPresets() {
  const profiles = state.config?.profiles || {};
  $('#presetRow').innerHTML = Object.entries(profiles).map(([k, v]) =>
    `<button class="preset" data-p="${k}" data-c="${v.connections}" title="${esc(v.note)}">${k} · ${v.connections}</button>`).join('');
  $$('.preset').forEach((b) => b.addEventListener('click', () => {
    $('#inputConn').value = b.dataset.c;
    $('#inputConn').dataset.touched = '1';
    $$('.preset').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    $('#connHint').textContent = '已选 ' + b.dataset.p + ' 预设';
  }));
}

async function createTask() {
  const msg = $('#formMessage');
  const btn = $('#btnCreate');
  msg.className = 'form-message';
  try {
    const url = $('#inputUrl').value.trim();
    if (!url) throw new Error('请输入下载链接');
    let headers = {};
    const hText = $('#inputHeaders').value.trim();
    if (hText) {
      try { headers = JSON.parse(hText); } catch (_) { throw new Error('请求头不是合法 JSON'); }
    }
    btn.disabled = true;
    setBtn(btn, '正在解析并创建…', true);
    const body = {
      url,
      headers,
      name: $('#inputName').value.trim() || undefined,
      connections: parseInt($('#inputConn').value, 10) || undefined,
      hash: $('#inputHash').value.trim() || undefined,
      platform: state.lastParsed?.platform,
      autoResolve: !!(state.lastParsed && state.lastParsed.kind === 'share'),
      // OpenList 兜底来的文件带上路径，直链过期时引擎可自动刷新
      openlistPath: state.lastParsed?.files?.[0]?.openlistPath || undefined,
      // 单任务覆盖保存位置（留空则用设置里的默认目录）
      outputDir: $('#inputOutDir').value.trim() || undefined,
    };
    const r = await api('/api/tasks', { method: 'POST', body: JSON.stringify(body) });
    msg.className = 'form-message success';
    msg.textContent = '任务已创建，正在高速下载…';
    toast(state.parseSource ? `已解析 ${state.parseSource} 链接并开下` : '下载任务已创建', 'success');
    await loadTasks();
    setTimeout(() => { switchView('tasks'); clearForm(); }, 700);
  } catch (e) {
    msg.className = 'form-message error';
    msg.textContent = e.message;
    if (e.requiresLogin) {
      msg.innerHTML = `${esc(e.message)} <a href="#" onclick="loadLoginStatus();return false;" style="color:var(--primary)">重新检测登录态</a>`;
    }
  } finally {
    btn.disabled = false;
    setBtn(btn, '立即高速下载', false);
  }
}

function clearForm() {
  ['#inputUrl', '#inputName', '#inputHeaders', '#inputHash', '#inputOutDir'].forEach((s) => $(s).value = '');
  delete $('#inputConn').dataset.touched;
  $('#inputConn').value = state.config?.download?.defaultConnections || 16;
  $('#parseResult').className = 'parse-result';
  $('#formMessage').textContent = '';
  state.lastParsed = null;
  state._parsedUrl = '';
}

// ---------- 网盘浏览器 ----------
async function loadBrowser(p) {
  state.browserPath = p || '/';
  $('#browserPath').value = state.browserPath;
  const list = $('#browserList');
  list.innerHTML = '<div class="empty">加载中…</div>';
  try {
    const r = await api('/api/openlist/files', {
      method: 'POST', body: JSON.stringify({ path: state.browserPath }),
    });
    const files = (r.files || []).slice().sort((a, b) =>
      (b.isDir ? 1 : 0) - (a.isDir ? 1 : 0)
      || a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));

    const meta = $('#browserMeta');
    if (meta) meta.textContent = files.length ? `共 ${files.length} 项 · ${files.filter((f) => !f.isDir).length} 个文件` : '';

    if (!files.length) {
      list.innerHTML = '<div class="empty">此目录为空</div>';
      return;
    }

    list.innerHTML = `<table class="table">
      <thead><tr>
        <th>名称</th>
        <th class="col-hide">类型</th>
        <th class="num">大小</th>
        <th class="col-hide">修改时间</th>
        <th class="col-act"></th>
      </tr></thead>
      <tbody>${files.map((f, i) => `
        <tr class="is-click" data-i="${i}">
          <td><div class="cell-name${f.isDir ? ' dir' : ''}">${ico(f.isDir ? 'folder' : 'file')}<span class="name-text" title="${esc(f.path || f.name)}">${esc(f.name)}</span></div></td>
          <td class="col-type col-hide">${f.isDir ? '文件夹' : extOf(f.name)}</td>
          <td class="col-size">${f.isDir ? '—' : fmtBytes(f.size)}</td>
          <td class="col-date col-hide">${fmtDate(f.modified)}</td>
          <td class="col-act"><span class="row-act">${f.isDir ? '打开' : '下载'}</span></td>
        </tr>`).join('')}</tbody>
    </table>`;

    $$('#browserList tbody tr').forEach((row) => row.addEventListener('click', async () => {
      const f = files[+row.dataset.i];
      if (f.isDir) {
        loadBrowser(f.path);
      } else {
        const conn = (state.config?.profiles?.[detectPlat(f.name)]?.connections) || state.config?.download?.defaultConnections || 16;
        try {
          await api('/api/tasks', { method: 'POST', body: JSON.stringify({
            openlistPath: f.path, name: f.name, connections: conn, platform: detectPlat(f.name),
          })});
          toast(`已添加：${f.name}`, 'success');
          await loadTasks();
          switchView('tasks');
        } catch (err) { toast(err.message, 'error'); }
      }
    }));
  } catch (e) {
    list.innerHTML = `<div class="empty"><span style="color:var(--danger)">${esc(e.message)}</span><br><br>
      <span class="muted">请先在「设置」中配置 OpenList 实例并测试连接</span></div>`;
  }
}
function detectPlat(name) {
  const s = String(name).toLowerCase();
  if (/baidu/.test(s)) return 'baidu';
  if (/quark/.test(s)) return 'quark';
  return 'direct';
}

// ---------- 本地文件 ----------
async function loadFiles() {
  const list = $('#fileList');
  list.innerHTML = '<div class="empty">加载中…</div>';
  try {
    const r = await api('/api/files');
    const files = r.files || [];
    const total = files.reduce((a, f) => a + (f.size || 0), 0);
    const meta = $('#filesMeta');
    if (meta) {
      meta.textContent = files.length ? `共 ${files.length} 个文件 · ${fmtBytes(total)}` : '';
      if (r.dir) { meta.title = r.dir; if (!files.length) meta.textContent = `目录：${r.dir}`; }
    }

    if (!files.length) { list.innerHTML = '<div class="empty">暂无已下载文件</div>'; return; }

    list.innerHTML = `<table class="table">
      <thead><tr>
        <th>文件名</th>
        <th class="num">大小</th>
        <th class="col-hide">修改时间</th>
        <th class="col-act"></th>
      </tr></thead>
      <tbody>${files.map((f) => `
        <tr>
          <td><div class="cell-name">${ico('file')}<span class="name-text" title="${esc(f.name)}">${esc(f.name)}</span></div></td>
          <td class="col-size">${fmtBytes(f.size)}</td>
          <td class="col-date col-hide">${fmtDate(f.modified)}</td>
          <td class="col-act"><a class="btn sm" href="/api/file?name=${encodeURIComponent(f.name)}">${ico('download')}取回</a></td>
        </tr>`).join('')}</tbody>
    </table>`;
  } catch (e) { list.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
}

// ---------- 设置 ----------
async function loadConfig() {
  state.config = await api('/api/config');
  const c = state.config;
  state.defaultOutputDir = c.download.defaultOutputDir || c.download.outputDir;
  $('#cfgBaseUrl').value = c.openlist.baseUrl || '';
  $('#cfgUser').value = c.openlist.username || '';
  $('#cfgToken').placeholder = c.openlist.tokenMasked ? '当前：' + c.openlist.tokenMasked : '留空则保持原有';
  $('#cfgConn').value = c.download.defaultConnections;
  $('#cfgTimeout').value = c.download.timeoutSeconds;
  $('#cfgVerify').checked = !!c.download.verifyHash;
  $('#connHint').textContent = '默认 ' + c.download.defaultConnections;
  $('#inputConn').value = c.download.defaultConnections;

  // 保存位置：绝对路径太长，侧栏与提示里只显示尾部两级，完整值放 title
  $('#cfgOutDir').value = c.download.outputDir;
  applyDirLabels();
  renderDirPresets();
  loadDirInfo(c.download.outputDir);
  renderPresets();
}

/** 把当前保存位置同步到侧栏 / 高级选项提示 */
function applyDirLabels() {
  const dir = state.config && state.config.download ? state.config.download.outputDir : '';
  const short = shortDir(dir);
  const stat = $('#dirStat');
  if (stat) { stat.textContent = short; stat.title = dir || ''; }
  const hint = $('#outDirHint');
  if (hint) { hint.textContent = '默认：' + short; hint.title = dir || ''; }
}

/** 路径太长只保留尾部两级：C://Users//admin//WorkBuddy//...//data//downloads → …\data\downloads */
function shortDir(p) {
  if (!p) return '—';
  const norm = String(p).replace(/[\\/]+$/, '');
  const parts = norm.split(/[\\/]/).filter(Boolean);
  if (!parts.length) return norm;
  if (norm.length <= 34) return norm;
  return '…\\' + parts.slice(-2).join('\\');
}

// ---------- 保存位置 ----------
async function loadDirInfo(path) {
  const box = $('#dirInfo');
  if (!box) return;
  const want = path != null ? path : $('#cfgOutDir').value;
  box.className = 'dir-info';
  box.innerHTML = '<span class="muted small">检测中…</span>';
  try {
    const r = await api('/api/storage?path=' + encodeURIComponent((want || '').trim()));
    state.dirPresets = r.presets || [];
    renderDirPresets();
    renderDirInfo(r.storage);
  } catch (e) {
    box.className = 'dir-info err';
    box.innerHTML = `<span class="dot"></span><span>${esc(e.message)}</span>`;
  }
}

function renderDirInfo(s) {
  const box = $('#dirInfo');
  if (!box || !s) return;
  const space = s.free != null
    ? `可用 <b>${fmtBytes(s.free)}</b>${s.total != null ? ' / ' + fmtBytes(s.total) : ''}`
    : '';
  let cls = 'dir-info ok';
  let msg;
  if (!s.writable) {
    cls = 'dir-info err';
    msg = esc(s.error || '无法写入该目录');
  } else if (!s.exists) {
    cls = 'dir-info warn';
    msg = `目录还不存在，保存时会自动创建${space ? ' <span class="sep">·</span> 所在磁盘 ' + space : ''}`;
  } else {
    msg = `目录可用${space ? ' <span class="sep">·</span> ' + space : ''}`;
  }
  box.className = cls;
  box.innerHTML = `<span class="dot"></span><span>${msg}</span>`;
}

function renderDirPresets() {
  const box = $('#dirPresets');
  if (!box) return;
  const cur = ($('#cfgOutDir').value || '').trim().toLowerCase().replace(/[\\/]+$/, '');
  box.innerHTML = (state.dirPresets || []).map((p) => {
    const active = p.path.toLowerCase().replace(/[\\/]+$/, '') === cur;
    return `<button type="button" class="dir-chip${active ? ' active' : ''}" data-dir="${esc(p.path)}" title="${esc(p.path)}">${esc(p.label)}</button>`;
  }).join('');
}

async function saveDir(dir) {
  const msg = $('#dirMessage');
  const btn = $('#btnSaveDir');
  const val = (dir != null ? dir : $('#cfgOutDir').value).trim();
  msg.className = 'form-message';
  msg.textContent = '';
  if (!val) {
    msg.className = 'form-message error';
    msg.textContent = '请填写保存位置';
    return;
  }
  setBtn(btn, '保存中…', true);
  try {
    const r = await api('/api/config', { method: 'POST', body: JSON.stringify({ download: { outputDir: val } }) });
    state.config = r;
    state.defaultOutputDir = r.download.defaultOutputDir;
    $('#cfgOutDir').value = r.download.outputDir;
    applyDirLabels();
    renderDirPresets();
    renderDirInfo(r.storage);
    msg.className = 'form-message success';
    msg.textContent = r.dirChanged ? '保存位置已更新，之后的新任务会存到新目录' : '保存位置没有变化';
    toast(r.dirChanged ? '保存位置已更新' : '保存位置没有变化', r.dirChanged ? 'success' : '');
    if (r.dirChanged) loadFiles(); // 本地文件页跟着切目录
  } catch (e) {
    msg.className = 'form-message error';
    msg.textContent = e.message;
    renderDirInfo({ writable: false, exists: false, error: e.message });
  } finally {
    setBtn(btn, '保存位置', false);
  }
}

async function resetDir() {
  const def = state.defaultOutputDir || (state.config && state.config.download && state.config.download.defaultOutputDir);
  if (!def) return;
  $('#cfgOutDir').value = def;
  renderDirPresets();
  await saveDir(def);
}

// ---------- 文件夹选择器 ----------
function openDirPicker(target) {
  state.dirTarget = target === 'task' ? 'task' : 'config';
  const fallback = state.config && state.config.download ? state.config.download.outputDir : '';
  const start = (state.dirTarget === 'task' ? $('#inputOutDir').value : $('#cfgOutDir').value).trim() || fallback;
  $('#dirModal').classList.add('show');
  loadPickerDir(start);
}

function closeDirPicker() {
  $('#dirModal').classList.remove('show');
}

async function loadPickerDir(p) {
  const list = $('#pickList');
  list.innerHTML = '<div class="empty">加载中…</div>';
  try {
    const r = await api('/api/fs/dirs?path=' + encodeURIComponent((p || '').trim()));
    state.pickerPath = r.path;
    state.pickerParent = r.parent;
    $('#pickPath').value = r.path;
    const meta = $('#pickMeta');
    meta.textContent = r.free != null ? `可用 ${fmtBytes(r.free)}` : '';
    meta.title = r.path;
    $('#pickUp').disabled = !r.parent;
    $('#pickRoots').innerHTML = (r.roots || []).map((rt) => {
      const active = r.path.toLowerCase().startsWith(rt.path.toLowerCase());
      return `<button type="button" class="root-chip${active ? ' active' : ''}" data-dir="${esc(rt.path)}">${esc(rt.label)}</button>`;
    }).join('');
    list.innerHTML = r.dirs.length
      ? r.dirs.map((d) => `<button type="button" class="picker-item" data-dir="${esc(d.path)}" title="${esc(d.path)}">${ico('folder')}<span>${esc(d.name)}</span></button>`).join('')
      : '<div class="empty">这个文件夹里没有子文件夹</div>';
  } catch (e) {
    list.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
}

async function chooseDir() {
  const dir = state.pickerPath;
  if (!dir) return;
  if (state.dirTarget === 'task') {
    $('#inputOutDir').value = dir;
    closeDirPicker();
    toast('本任务将保存到该文件夹', 'success');
    return;
  }
  $('#cfgOutDir').value = dir;
  closeDirPicker();
  await saveDir(dir);
}

async function saveConfig() {
  const msg = $('#cfgMessage');
  msg.className = 'form-message';
  try {
    const body = {
      server: state.config.server,
      download: {
        defaultConnections: parseInt($('#cfgConn').value, 10) || 16,
        timeoutSeconds: parseInt($('#cfgTimeout').value, 10) || 30,
        verifyHash: $('#cfgVerify').checked,
      },
      openlist: {
        baseUrl: $('#cfgBaseUrl').value.trim(),
        username: $('#cfgUser').value.trim(),
      },
    };
    if ($('#cfgPass').value) body.openlist.password = $('#cfgPass').value;
    if ($('#cfgToken').value) body.openlist.token = $('#cfgToken').value;
    await api('/api/config', { method: 'POST', body: JSON.stringify(body) });
    $('#cfgPass').value = '';
    $('#cfgToken').value = '';
    await loadConfig();
    msg.className = 'form-message success';
    msg.textContent = '设置已保存';
    toast('设置已保存', 'success');
  } catch (e) {
    msg.className = 'form-message error';
    msg.textContent = e.message;
  }
}

async function testOpenList() {
  const msg = $('#cfgMessage');
  msg.className = 'form-message';
  try {
    const body = {
      baseUrl: $('#cfgBaseUrl').value.trim(),
      username: $('#cfgUser').value.trim(),
    };
    if ($('#cfgPass').value) body.password = $('#cfgPass').value;
    if ($('#cfgToken').value) body.token = $('#cfgToken').value;
    const r = await api('/api/openlist/test', { method: 'POST', body: JSON.stringify(body) });
    msg.className = 'form-message success';
    msg.textContent = `连接成功 · 版本 ${r.version} · ${r.baseUrl}`;
    toast('OpenList 连接正常', 'success');
  } catch (e) {
    msg.className = 'form-message error';
    msg.textContent = '连接失败：' + e.message;
  }
}

// ---------- 数据加载 & SSE ----------
async function loadTasks() {
  const r = await api('/api/tasks');
  state.tasks = r.tasks;
  renderTasks();
  if (state.selectedTask) renderDrawer();
}

function connectSSE() {
  const es = new EventSource('/api/events');
  const pill = $('#connPill');
  es.addEventListener('hello', () => {
    pill.className = 'connection-pill online';
    $('#connText').textContent = '实时连接';
  });
  es.addEventListener('progress', (e) => {
    const d = JSON.parse(e.data);
    const idx = state.tasks.findIndex((t) => t.id === d.taskId);
    if (idx >= 0) state.tasks[idx] = d.task;
    else state.tasks.push(d.task);
    renderTasks();
    if (state.selectedTask === d.taskId) renderDrawer();
  });
  es.addEventListener('log', (e) => {
    const d = JSON.parse(e.data);
    if (!state.logs[d.taskId]) state.logs[d.taskId] = [];
    state.logs[d.taskId].push(d);
    if (state.logs[d.taskId].length > 100) state.logs[d.taskId].shift();
    if (state.selectedTask === d.taskId) renderDrawer();
  });
  es.addEventListener('state', (e) => { loadTasks(); });
  es.addEventListener('done', (e) => {
    const d = JSON.parse(e.data);
    const t = state.tasks.find((x) => x.id === d.taskId);
    toast(t ? `${t.name} 下载完成` : '下载完成', 'success');
    loadTasks();
  });
  es.addEventListener('error', (e) => {
    if (e.data) {
      const d = JSON.parse(e.data);
      toast(d.error || '任务失败', 'error');
      loadTasks();
    } else {
      pill.className = 'connection-pill offline';
      $('#connText').textContent = '连接断开';
    }
  });
  es.onerror = () => {
    pill.className = 'connection-pill offline';
    $('#connText').textContent = '重连中…';
  };
}

// ---------- 网盘 Cookie 手动兜底 ----------
async function refreshCookieStatus() {
  const sel = $('#cookiePlatform');
  const box = $('#cookieStatus');
  if (!sel || !box) return;
  try {
    const r = await api('/api/login-status');
    const p = sel.value;
    const diag = (r.diagnostics || {})[p] || {};
    const val = (r.validation || {})[p] || {};
    if (diag.manual) box.value = val.valid === true ? '手动 Cookie 已验证有效' : (val.valid === false ? '手动 Cookie 无效 / 已过期' : '已保存手动 Cookie · 待验证');
    else if (diag.cookie) box.value = val.valid === false ? '浏览器 Cookie 已过期' : '已读取浏览器 Cookie';
    else if (diag.token) box.value = '仅读到 token，读不到 Cookie';
    else box.value = '未检测到登录态';
    box.style.color = diag.ready && val.valid !== false ? 'var(--success)' : 'var(--warn)';
  } catch (_) { box.value = '检测失败'; }
}

async function saveCookie() {
  const msg = $('#cookieMessage');
  msg.className = 'form-message';
  try {
    const platform = $('#cookiePlatform').value;
    const cookie = $('#cookieValue').value.trim();
    if (!cookie) { msg.className = 'form-message error'; msg.textContent = '请粘贴 Cookie 值'; return; }
    const r = await api('/api/login-cookie', { method: 'POST', body: JSON.stringify({ platform, cookie }) });
    $('#cookieValue').value = '';
    const v = r.validation;
    msg.className = 'form-message success';
    msg.textContent = v && v.valid === true
      ? `${platform} Cookie 已保存并验证有效，现在可以解析分享链接了`
      : `${platform} Cookie 已保存（验证：${(v && v.reason) || '待解析时确认'}）`;
    await refreshCookieStatus();
    loadLoginStatus();
    toast('Cookie 已保存', 'success');
  } catch (e) {
    msg.className = 'form-message error';
    msg.textContent = e.message;
  }
}

async function clearCookie() {
  const msg = $('#cookieMessage');
  msg.className = 'form-message';
  try {
    const platform = $('#cookiePlatform').value;
    await api('/api/login-cookie', { method: 'POST', body: JSON.stringify({ platform, cookie: '' }) });
    msg.className = 'form-message success';
    msg.textContent = `已清除 ${platform} 的手动 Cookie`;
    await refreshCookieStatus();
    loadLoginStatus();
  } catch (e) {
    msg.className = 'form-message error';
    msg.textContent = e.message;
  }
}

// ---------- 解析能力自检 ----------
const HEALTH_CLASS = {
  ok: 'ok', nologin: 'nologin', degraded: 'degraded', unavailable: 'unavailable', changed: 'changed', skip: 'skip',
};

async function loadHealth(force) {
  const bar = $('#healthBar');
  const list = $('#healthList');
  if (!bar || !list) return;
  if (force) {
    bar.className = 'health-bar';
    bar.textContent = '正在探测各平台解析接口…';
    list.innerHTML = '';
  }
  try {
    const r = force
      ? await api('/api/resolver-health/check', { method: 'POST' })
      : await api('/api/resolver-health');
    state.health = r;
    renderHealth(r);
  } catch (e) {
    bar.className = 'health-bar danger';
    bar.textContent = '自检失败：' + e.message;
  }
}

function renderHealth(h) {
  const bar = $('#healthBar');
  const list = $('#healthList');
  if (!bar || !list || !h) return;
  const cls = h.overall === 'ok' ? 'ok' : (h.overall === 'changed' ? 'danger' : 'warn');
  bar.className = 'health-bar ' + cls;
  const when = h.checkedAt ? new Date(h.checkedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '';
  bar.textContent = (h.summary || h.overallLabel || '') + (when ? `　（${when} 检测）` : '');

  const items = h.items || [];
  list.innerHTML = items.map((it) => {
    const c = HEALTH_CLASS[it.status] || '';
    const plat = (h.labels && h.labels[it.platform]) || it.platform;
    return `<div class="health-item" title="${esc(it.detail || '')}">
      <span class="health-dot ${c}"></span>
      <span class="health-plat">${esc(plat)}</span>
      <span class="health-label">${esc(it.label)}</span>
      <span class="health-status ${c}">${esc(it.statusLabel || '')}</span>
      <span class="health-detail">${esc(it.detail || '')}</span>
      <span class="health-ms">${it.latencyMs != null ? it.latencyMs + 'ms' : ''}</span>
    </div>`;
  }).join('');

  // 把自检结论同步到顶部登录态标签的悬停提示，不用切到设置页也能看到
  const chip = $('#loginChip');
  if (chip && h.summary) {
    const base = String(chip.title || '').split('\n').filter((l) => !l.startsWith('解析层自检：')).join('\n');
    chip.title = (base ? base + '\n' : '') + '解析层自检：' + h.summary;
  }
}

// ---------- 扫码登录 ----------
let qrPollTimer = null;
let qrSessionKey = null;

function openQrModal() {
  $('#qrModal').classList.add('show');
}
function closeQrModal() {
  $('#qrModal').classList.remove('show');
  if (qrPollTimer) { clearTimeout(qrPollTimer); qrPollTimer = null; }
  if (qrSessionKey) { api('/api/qr-login/cancel', { method: 'POST', body: JSON.stringify({ sessionKey: qrSessionKey }) }).catch(() => {}); qrSessionKey = null; }
}

async function startQrLogin(platform) {
  const body = $('#qrModalBody');
  const title = $('#qrModalTitle');
  const label = platform === 'quark' ? '夸克网盘' : '百度网盘';
  title.textContent = `扫码登录 · ${label}`;
  body.innerHTML = '<div class="muted">正在生成二维码…</div>';
  openQrModal();
  try {
    const r = await api('/api/qr-login/start', { method: 'POST', body: JSON.stringify({ platform }) });
    qrSessionKey = r.sessionKey;
    body.innerHTML = `
      <img class="qr-img" src="${r.qrcode}" alt="扫码二维码">
      <div class="qr-status" id="qrStatus">等待扫码…</div>
      <div class="qr-hint">用手机 ${label} App 扫描二维码，并在手机上确认登录</div>
      <div class="qr-hint">二维码 ${r.expiresIn} 秒内有效，超时请点「刷新二维码」</div>
      <div class="qr-retry"><button class="btn ghost sm" id="qrRefresh">刷新二维码</button></div>`;
    $('#qrRefresh').addEventListener('click', () => { closeQrModal(); startQrLogin(platform); });
    pollQrStatus(platform);
  } catch (e) {
    body.innerHTML = `<div class="qr-status expired">二维码生成失败</div><div class="qr-hint">${esc(e.message)}</div>`;
  }
}

function pollQrStatus(platform) {
  if (!qrSessionKey) return;
  api('/api/qr-login/poll', { method: 'POST', body: JSON.stringify({ sessionKey: qrSessionKey }) })
    .then((r) => {
      const st = $('#qrStatus');
      if (!st) return;
      if (r.status === 'CONFIRMED') {
        st.className = 'qr-status ok';
        st.textContent = '登录成功，Cookie 已保存';
        qrSessionKey = null;
        setTimeout(() => {
          closeQrModal();
          refreshCookieStatus();
          loadLoginStatus();
          toast('扫码登录成功，现在可以粘贴链接下载了', 'success');
        }, 900);
        return;
      } else if (r.status === 'SCANNED') {
        st.className = 'qr-status scanned';
        st.textContent = '已扫码，请在手机上确认登录…';
      } else if (r.status === 'EXPIRED') {
        st.className = 'qr-status expired';
        st.textContent = '二维码已过期';
        return;
      } else {
        st.textContent = '等待扫码…';
      }
      qrPollTimer = setTimeout(() => pollQrStatus(platform), 2000);
    })
    .catch(() => {
      if (qrSessionKey) qrPollTimer = setTimeout(() => pollQrStatus(platform), 2500);
    });
}

// ---------- 事件绑定 ----------
function bind() {
  $$('.nav-item').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.view)));
  $('#quickNew').addEventListener('click', () => switchView('new'));
  $('#btnCreate').addEventListener('click', createTask);
  const urlEl = $('#inputUrl');
  // 停止输入 650ms 后自动解析（比失焦更早给出反馈，且同一链接不重复请求）
  urlEl.addEventListener('input', () => {
    clearTimeout(urlEl._debounce);
    urlEl._debounce = setTimeout(() => {
      const v = urlEl.value.trim();
      if (v && v !== state._parsedUrl) { state._parsedUrl = v; parseUrl(); }
      if (!v) { state._parsedUrl = ''; $('#parseResult').className = 'parse-result'; state.lastParsed = null; }
    }, 650);
  });
  urlEl.addEventListener('paste', () => setTimeout(() => { state._parsedUrl = ''; }, 0));
  urlEl.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); createTask(); }
  });
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      switchView('new');
      setTimeout(() => urlEl.focus(), 40);
    }
  });
  $('#inputConn').addEventListener('input', () => { $('#inputConn').dataset.touched = '1'; });

  $('#btnSaveCfg').addEventListener('click', saveConfig);
  $('#btnTestOL').addEventListener('click', testOpenList);
  $('#btnSaveCookie').addEventListener('click', saveCookie);
  $('#btnClearCookie').addEventListener('click', clearCookie);
  $('#cookiePlatform').addEventListener('change', refreshCookieStatus);
  $('#btnQrQuark').addEventListener('click', () => startQrLogin('quark'));
  $('#btnQrBaidu').addEventListener('click', () => startQrLogin('baidu'));
  $('#btnHealthCheck').addEventListener('click', () => loadHealth(true));
  $('#qrModalClose').addEventListener('click', closeQrModal);
  $('#qrModal').addEventListener('click', (e) => { if (e.target.id === 'qrModal') closeQrModal(); });
  $('#btnUp').addEventListener('click', () => {
    const p = state.browserPath.split('/').filter(Boolean);
    p.pop(); loadBrowser('/' + p.join('/'));
  });
  $('#btnGoPath').addEventListener('click', () => loadBrowser($('#browserPath').value.trim() || '/'));
  $('#btnRefreshDir').addEventListener('click', () => loadBrowser(state.browserPath));

  $('#drawerClose').addEventListener('click', closeDrawer);
  $('#drawerMask').addEventListener('click', closeDrawer);

  // 保存位置
  $('#btnSaveDir').addEventListener('click', () => saveDir());
  $('#btnResetDir').addEventListener('click', resetDir);
  $('#btnPickDir').addEventListener('click', () => openDirPicker('config'));
  $('#btnPickTaskDir').addEventListener('click', () => openDirPicker('task'));
  $('#cfgOutDir').addEventListener('change', () => { renderDirPresets(); loadDirInfo(); });
  $('#cfgOutDir').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveDir(); }
  });
  $('#dirPresets').addEventListener('click', (e) => {
    const chip = e.target.closest('.dir-chip');
    if (!chip) return;
    $('#cfgOutDir').value = chip.dataset.dir;
    renderDirPresets();
    loadDirInfo(chip.dataset.dir);
  });

  // 文件夹选择器
  $('#dirModalClose').addEventListener('click', closeDirPicker);
  $('#pickCancel').addEventListener('click', closeDirPicker);
  $('#dirModal').addEventListener('click', (e) => { if (e.target.id === 'dirModal') closeDirPicker(); });
  $('#pickConfirm').addEventListener('click', chooseDir);
  $('#pickUp').addEventListener('click', () => { if (state.pickerParent) loadPickerDir(state.pickerParent); });
  $('#pickGo').addEventListener('click', () => loadPickerDir($('#pickPath').value));
  $('#pickPath').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); loadPickerDir($('#pickPath').value); }
  });
  $('#pickList').addEventListener('click', (e) => {
    const item = e.target.closest('.picker-item');
    if (item) loadPickerDir(item.dataset.dir);
  });
  $('#pickRoots').addEventListener('click', (e) => {
    const chip = e.target.closest('.root-chip');
    if (chip) loadPickerDir(chip.dataset.dir);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if ($('#dirModal').classList.contains('show')) { closeDirPicker(); return; }
    closeDrawer();
  });
}

// 暴露给内联事件使用
window.switchView = switchView;
window.loadLoginStatus = loadLoginStatus;

// ---------- 启动 ----------
(async function init() {
  bind();
  try {
    await loadConfig();
    await loadTasks();
    loadLoginStatus();
    refreshCookieStatus();
    loadHealth(false); // 不 await，避免自检拖慢首屏
    connectSSE();
    $('#engineStat').textContent = 'Range 多连接就绪';
  } catch (e) {
    toast('初始化失败：' + e.message, 'error');
    $('#engineStat').textContent = '离线';
  }
})();
