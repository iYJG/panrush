'use strict';
/**
 * share-resolver.js — 网盘分享链接自动解析成可下载直链
 * ------------------------------------------------------------------
 * 设计目标：用户零配置。登录态由 CookieVault 从本机浏览器自动抽取，
 * 本模块只负责「分享链接 → 官方 API → 直链」，不做限速破解、不伪造鉴权。
 *
 * 支持：
 *   - 直链（http/https 直指文件）→ 原样透传
 *   - 夸克（pan.quark.cn/s/xxx）→ token → 详情 → 分享上下文直链（免转存，不占云端空间）
 *   - 百度（pan.baidu.com/s/xxx）→ sharepage → 文件列表 → dlink
 *   - 其它平台 → 明确提示「需先在浏览器登录」
 */
const http = require('http');
const https = require('https');
const { URL } = require('url');
const { CookieVault, platformOfHost } = require('./cookie-vault');
const { detectPlatform } = require('./openlist');

const UA_QUARK = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch';
// 直链下载必须用这个 UA，夸克 CDN 会校验客户端身份
const UA_QUARK_DOWNLOAD = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/3.20.0 Chrome/112.0.5615.165 Electron/24.1.3.8 Safari/537.36 Channel/pckk_other_ch';
const UA_BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 通用 JSON/文本请求，返回 {status, headers, json, text} */
function request(url, opt = {}) {
  const u = new URL(url);
  const transport = u.protocol === 'https:' ? https : http;
  const body = opt.body != null
    ? (typeof opt.body === 'string' ? opt.body : JSON.stringify(opt.body))
    : null;
  const headers = Object.assign({
    'User-Agent': UA_BROWSER,
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'Accept-Encoding': 'identity',
  }, opt.headers || {});
  if (body && !headers['Content-Type']) headers['Content-Type'] = 'application/json;charset=UTF-8';
  if (body) headers['Content-Length'] = Buffer.byteLength(body);

  return new Promise((resolve, reject) => {
    const req = transport.request(u, {
      method: opt.method || 'GET',
      headers,
      timeout: opt.timeout || 20000,
      rejectUnauthorized: false,
    }, (resp) => {
      const chunks = [];
      resp.on('data', (c) => {
        chunks.push(c);
        if (Buffer.concat(chunks).length > 20 * 1024 * 1024) req.destroy(new Error('响应过大'));
      });
      resp.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: resp.statusCode, headers: resp.headers, json, text });
      });
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/** 从夸克分享链接提取 pwd_id / 提取码 / 目录 fid */
function parseQuarkUrl(raw) {
  const clean = String(raw || '').replace(/\[.*?\]/g, '').trim();
  const idMatch = clean.match(/\/s\/([a-zA-Z0-9]+)/);
  const pwdId = idMatch ? idMatch[1] : (clean.length > 10 && /^[a-zA-Z0-9]+$/.test(clean) ? clean : '');
  if (!pwdId) throw new Error('无法从链接中解析出夸克分享 ID');
  const pwMatch = clean.match(/[?&](?:pwd|password|pw)=([a-zA-Z0-9]{4})/i);
  const dirMatch = clean.match(/#\/list\/share\/([a-zA-Z0-9]+)/);
  return { pwdId, passcode: pwMatch ? pwMatch[1] : '', pdirFid: dirMatch ? dirMatch[1] : '' };
}

/** 从百度分享链接提取 shareid 路径 / 提取码 */
function parseBaiduUrl(raw) {
  const clean = String(raw || '').trim();
  const idMatch = clean.match(/\/s\/([a-zA-Z0-9_-]+)/);
  if (!idMatch) throw new Error('无法从链接中解析出百度分享 ID');
  const pwMatch = clean.match(/[?&](?:pwd|password|pw)=([a-zA-Z0-9]{4})/i);
  return { shareId: idMatch[1], passcode: pwMatch ? pwMatch[1] : '' };
}

class ShareResolver {
  /**
   * @param {CookieVault} vault 登录态
   * @param {object} [deps]
   * @param {object} [deps.openlist] OpenListClient 实例（可选，用于解析失败时按文件名兜底）
   */
  constructor(vault, deps = {}) {
    this.vault = vault || new CookieVault();
    this.openlist = deps.openlist || null;
  }

  /** 识别输入类型 */
  classify(raw) {
    const s = String(raw || '').trim();
    if (!s) throw new Error('链接不能为空');
    const platform = detectPlatform(s, '');
    let kind = 'direct';
    if (/pan\.quark\.cn\/s\//i.test(s)) kind = 'share';
    else if (/pan\.baidu\.com\/s\//i.test(s)) kind = 'share';
    else if (/(?:www\.)?(?:aliyundrive|alipan)\.com\/s\//i.test(s)) kind = 'share';
    else if (/pan\.xunlei\.com\/s\//i.test(s)) kind = 'share';
    return { input: s, platform, kind, needLogin: kind === 'share' };
  }

  /**
   * 解析链接为可下载文件列表。
   * @returns {{platform, source, files:Array<{name,size,url,headers}>, note}}
   */
  async resolve(raw) {
    const info = this.classify(raw);
    if (info.kind === 'direct') {
      return {
        platform: info.platform,
        source: '直链',
        files: [{ name: this._nameFromUrl(info.input), size: null, url: info.input, headers: {} }],
        note: '直链已就绪，可直接下载',
      };
    }
    try {
      if (info.platform === 'quark') return await this._resolveQuark(info.input);
      if (info.platform === 'baidu') return await this._resolveBaidu(info.input);
      if (info.platform === 'aliyun') return await this._resolveAliyun(info.input);
      if (info.platform === 'xunlei') return await this._resolveXunlei(info.input);
      throw new Error(`${info.platform} 分享链接暂未支持自动解析，可使用直链或 OpenList 文件浏览器`);
    } catch (e) {
      // 终级兜底：解析失败时，如果 OpenList 可用，尝试按文件名找同名文件取直链
      // （适用于你已把该分享转存到自己网盘、或本来就是自己盘里文件的场景）
      const fb = await this._fallbackOpenList(e);
      if (fb) return fb;
      throw e;
    }
  }

  /**
   * OpenList 同名文件兜底。
   * 只有「解析前两跳成功拿到真实文件名」才有意义，因此依赖 err.fileNames。
   * 匹配规则：文件名完全一致，且大小相差不超过 1%（有大小信息时）。
   */
  async _fallbackOpenList(err) {
    const names = (err && err.fileNames) || [];
    const ol = this.openlist;
    if (!ol || !ol.configured || !names.length) return null;

    try {
      const hits = [];
      // 只取前几个文件探测，避免一次搜索太多拖慢失败反馈
      for (const f of names.slice(0, 3)) {
        if (!f || !f.name) continue;
        const found = await ol.searchFiles(f.name, { perPage: 30 });
        const exact = found.filter((x) => !x.isDir && x.name === f.name);
        const pick = exact.find((x) => !f.size || !x.size || Math.abs(x.size - f.size) / Math.max(f.size, 1) <= 0.01)
          || exact[0];
        if (pick) hits.push({ target: pick, origin: f });
      }
      if (!hits.length) return null;

      const files = [];
      for (const h of hits) {
        const spec = await ol.toDownloadSpec(h.target.path);
        files.push({
          name: spec.name || h.origin.name,
          size: spec.size || h.origin.size || null,
          url: spec.url,
          headers: spec.headers,
          openlistPath: h.target.path,
        });
      }
      if (!files.length) return null;
      return {
        platform: 'openlist',
        source: 'OpenList 兜底（同名文件）',
        files,
        note: `原平台解析失败（${(err && err.message) || '未知原因'}），已自动改用 OpenList 中同名文件的直链`,
        degraded: true,
        tried: (err && err.tried) || [],
      };
    } catch (_) {
      // 兜底本身失败不覆盖原始错误，原始错误更有诊断价值
      return null;
    }
  }

  _nameFromUrl(url) {
    try {
      const u = new URL(url);
      const seg = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || 'download');
      return seg.slice(0, 120);
    } catch (_) { return 'download'; }
  }

  /** 检查某平台登录态，缺失则给出明确提示 */
  _requireLogin(platform) {
    const cookie = this.vault.headerFor(platform);
    if (!cookie) {
      const names = { quark: '夸克网盘', baidu: '百度网盘', aliyun: '阿里云盘', xunlei: '迅雷云盘' };
      const label = names[platform] || platform;
      const hasToken = !!this.vault.tokenFor(platform);
      const msg = hasToken
        ? `检测到 ${label} 的 token，但浏览器 Cookie 无法读取（Chrome 运行时会锁定 Cookie 库，token 无法代替 Cookie 调分享接口）。请在「设置 → 网盘登录态」手动粘贴 ${label} Cookie，或关闭浏览器后回来点登录态标签刷新。`
        : `未检测到 ${label} 登录态。请在浏览器登录一次 ${label}，再回来点登录态标签刷新；若 Chrome 一直读不到，可在「设置 → 网盘登录态」手动粘贴 Cookie。`;
      const err = new Error(msg);
      err.code = 'NEED_LOGIN';
      err.platform = platform;
      err.needCookie = true;
      throw err;
    }
    return cookie;
  }

  // ---------------- 夸克 ----------------
  async _quarkRequest(url, method, data, cookieRef) {
    const headers = {
      'Cookie': cookieRef.value,
      'User-Agent': UA_QUARK,
      'Referer': 'https://pan.quark.cn/',
      'Origin': 'https://pan.quark.cn',
      'Accept': 'application/json',
    };
    const resp = await request(url, { method, headers, body: method === 'POST' ? data : null });
    // __puus 自愈：从 set-cookie 提取并更新本地 Cookie 副本
    try {
      const sc = resp.headers['set-cookie'];
      if (sc) {
        const list = Array.isArray(sc) ? sc : [sc];
        for (const item of list) {
          const m = String(item).match(/^(__puus=[^;]+)/);
          if (m) {
            const parts = cookieRef.value.split(';').map((s) => s.trim());
            const idx = parts.findIndex((x) => x.startsWith('__puus='));
            if (idx >= 0) parts[idx] = m[1]; else parts.push(m[1]);
            cookieRef.value = parts.join('; ');
          }
        }
      }
    } catch (_) {}
    // 夸克错误码也常在 HTTP 4xx 的 JSON body 里，先保留 body 再交给业务层映射
    if (!resp.json) throw new Error(`夸克 API HTTP ${resp.status}（返回非 JSON）`);
    return resp.json;
  }

  async _resolveQuark(raw) {
    const { pwdId, passcode, pdirFid } = parseQuarkUrl(raw);
    const cookieRef = { value: this._requireLogin('quark') };
    const dt = () => Date.now();

    // 1. 获取 stoken（分享访问令牌）
    const tokenRes = await this._quarkRequest(
      `https://pan.quark.cn/1/clouddrive/share/sharepage/token?pr=ucpro&fr=pc&__dt=${dt()}`,
      'POST', { pwd_id: pwdId, passcode: passcode || '' }, cookieRef);
    if (tokenRes.code === 31001) throw new Error('此夸克分享需要提取码，请在链接末尾加 ?pwd=提取码');
    if (tokenRes.code === 31002 || tokenRes.code === 41006) throw new Error('夸克分享不存在或已失效，请确认链接是否正确、是否仍有效');
    if (tokenRes.code === 40001 || tokenRes.code === 10000) {
      const err = new Error('夸克登录态已失效，请重新扫码登录后再试');
      err.code = 'NEED_LOGIN'; err.platform = 'quark'; throw err;
    }
    if (tokenRes.code !== 0) throw new Error(`夸克获取分享信息失败：${tokenRes.message || tokenRes.code}`);
    const stoken = tokenRes.data && tokenRes.data.stoken;
    if (!stoken) throw new Error('夸克未返回 stoken');

    // 2. 分页递归列出分享里的所有文件（保留 share_fid_token，免转存取链要用）
    const allFiles = [];
    const PAGE_SIZE = 100;
    const scan = async (dirFid, path) => {
      let page = 1;
      for (;;) {
        const detail = await this._quarkRequest(
          `https://pan.quark.cn/1/clouddrive/share/sharepage/detail?pr=ucpro&fr=pc&pwd_id=${pwdId}&stoken=${encodeURIComponent(stoken)}&pdir_fid=${dirFid}&_page=${page}&_size=${PAGE_SIZE}&_sort=file_type:asc,updated_at:desc&__dt=${dt()}`,
          'GET', null, cookieRef);
        if (detail.code !== 0) throw new Error(`夸克列出文件失败：${detail.message || detail.code}`);
        const list = (detail.data && detail.data.list) || [];
        for (const item of list) {
          const curPath = path ? `${path}/${item.file_name}` : item.file_name;
          if (item.dir) await scan(item.fid, curPath);
          else allFiles.push({
            fid: item.fid,
            shareFidToken: item.share_fid_token || item.fid_token,
            name: item.file_name,
            size: Number(item.size || 0),
            path,
          });
        }
        if (list.length < PAGE_SIZE) break;
        page += 1;
        if (page > 200) break; // 防御性上限，避免异常接口无限翻页
      }
    };
    await scan(pdirFid || '0', '');
    if (!allFiles.length) throw new Error('此夸克分享中没有找到文件');

    // 3. 取直链：多策略降级
    //    主路径 = 免转存（不占云端空间）；兜底 = 转存后取链（主路径接口变更时仍可工作）
    const strategies = [
      { name: '免转存直链', run: () => this._quarkDirectLinks(pwdId, stoken, allFiles, cookieRef) },
      { name: '转存后取链', run: () => this._quarkSaveThenLinks(pwdId, stoken, allFiles, cookieRef) },
    ];
    const tried = [];
    for (const s of strategies) {
      try {
        const files = await s.run();
        if (files && files.length) {
          const degraded = tried.length > 0;
          return {
            platform: 'quark',
            source: degraded ? '浏览器登录态 · 转存兜底解析' : '浏览器登录态 · 免转存解析',
            files,
            degraded,
            tried,
            note: degraded
              ? `免转存通道不可用，已自动降级为「转存后取链」。文件会出现在你的夸克网盘根目录，可手动删除。（${tried[0]}）`
              : '已直接解析分享文件下载地址，未转存到夸克网盘、不占用云端空间',
          };
        }
        tried.push(`${s.name}：未返回直链`);
      } catch (e) {
        tried.push(`${s.name}：${e.message}`);
      }
    }

    const err = new Error(`夸克直链获取失败。已尝试 ${tried.length} 条路径：${tried.join('；')}`);
    err.tried = tried;
    err.fileNames = allFiles.map((f) => ({ name: f.name, size: f.size }));
    throw err;
  }

  /** 策略 A：免转存直链（带 pwd_id + stoken + fids_token 直接取 CDN 地址） */
  async _quarkDirectLinks(pwdId, stoken, allFiles, cookieRef) {
    const BATCH = 15;
    const links = [];
    for (let i = 0; i < allFiles.length; i += BATCH) {
      const batch = allFiles.slice(i, i + BATCH);
      const dl = await this._quarkRequest(
        'https://drive-pc.quark.cn/1/clouddrive/file/download?entry=ft&fr=pc&pr=ucpro',
        'POST', {
          fids: batch.map((f) => f.fid),
          fids_token: batch.map((f) => f.shareFidToken),
          pwd_id: pwdId,
          stoken,
        }, cookieRef);
      if (dl.code === 23018) throw new Error('未返回直链（23018 风控/未登录）');
      if (dl.code !== 0) throw new Error(`接口返回 ${dl.code} ${dl.message || ''}`.trim());
      const list = Array.isArray(dl.data) ? dl.data : ((dl.data && dl.data.list) || []);
      links.push(...list);
      if (i + BATCH < allFiles.length) await sleep(1000); // 轻限速，避免连续请求被风控
    }
    return this._quarkPairLinks(links, allFiles, cookieRef.value);
  }

  /** 策略 B：转存到自己网盘后再取直链（兜底，会占用云端空间） */
  async _quarkSaveThenLinks(pwdId, stoken, allFiles, cookieRef) {
    const SAVE_BATCH = 30;
    const saved = []; // { fid, name, size }
    for (let i = 0; i < allFiles.length; i += SAVE_BATCH) {
      const batch = allFiles.slice(i, i + SAVE_BATCH);
      const saveRes = await this._quarkRequest(
        'https://drive-pc.quark.cn/1/clouddrive/share/sharepage/save?pr=ucpro&fr=pc',
        'POST', {
          fid_list: batch.map((f) => f.fid),
          fid_token_list: batch.map((f) => f.shareFidToken),
          to_pdir_fid: '0',
          pwd_id: pwdId,
          stoken,
          pdir_fid: '0',
          scene: 'link',
        }, cookieRef);
      if (saveRes.code === 23018) throw new Error('转存触发风控（23018）');
      if (saveRes.code !== 0) throw new Error(`转存接口返回 ${saveRes.code} ${saveRes.message || ''}`.trim());

      const data = saveRes.data || {};
      let fids = (data.task_resp && data.task_resp.data && data.task_resp.data.save_as
        && data.task_resp.data.save_as.save_as_top_fids) || [];
      if (!fids.length && data.task_id) {
        fids = await this._quarkPollSaveTask(data.task_id, cookieRef);
      }
      if (!fids.length) throw new Error('转存未返回文件 ID');
      batch.forEach((f, idx) => {
        if (fids[idx]) saved.push({ fid: fids[idx], name: f.name, size: f.size });
      });
      if (i + SAVE_BATCH < allFiles.length) await sleep(800);
    }
    if (!saved.length) throw new Error('转存后没有可下载文件');

    const links = [];
    const BATCH = 15;
    for (let i = 0; i < saved.length; i += BATCH) {
      const batch = saved.slice(i, i + BATCH);
      const dl = await this._quarkRequest(
        'https://drive-pc.quark.cn/1/clouddrive/file/download?entry=ft&fr=pc&pr=ucpro',
        'POST', { fids: batch.map((f) => f.fid) }, cookieRef);
      if (dl.code !== 0) throw new Error(`转存后取直链失败：${dl.code} ${dl.message || ''}`.trim());
      const list = Array.isArray(dl.data) ? dl.data : ((dl.data && dl.data.list) || []);
      links.push(...list);
      if (i + BATCH < saved.length) await sleep(800);
    }
    return this._quarkPairLinks(links, saved, cookieRef.value);
  }

  /** 轮询转存任务直到完成 */
  async _quarkPollSaveTask(taskId, cookieRef) {
    for (let i = 0; i < 60; i++) {
      await sleep(1000);
      const res = await this._quarkRequest(
        `https://drive-pc.quark.cn/1/clouddrive/task?pr=ucpro&fr=pc&task_id=${taskId}&__dt=${Date.now()}`,
        'GET', null, cookieRef);
      const d = res.data || {};
      if (d.status === 2) {
        return (d.save_as && (d.save_as.save_as_top_fids || d.save_as.save_as_select_top_fids)) || [];
      }
      if (d.status === 3) throw new Error('转存失败：云端空间不足或触发风控');
    }
    throw new Error('转存超时');
  }

  /** 把接口返回的直链列表和文件列表对应起来（优先 fid，其次文件名 + 大小） */
  _quarkPairLinks(links, allFiles, cookie) {
    const files = [];
    for (const f of allFiles) {
      const hit = links.find((l) => l && l.fid && l.fid === f.fid)
        || links.find((l) => l && l.file_name === f.name && Number(l.size || -1) === Number(f.size));
      if (!hit || !hit.download_url) continue;
      const headers = {
        'User-Agent': UA_QUARK_DOWNLOAD,
        'Referer': 'https://pan.quark.cn/',
      };
      if (cookie) headers.Cookie = cookie;
      files.push({
        name: hit.file_name || f.name || 'quark-file',
        size: Number(hit.size || f.size || 0) || null,
        url: hit.download_url,
        headers,
        fid: hit.fid || f.fid,
      });
    }
    return files;
  }

  // ---------------- 百度 ----------------
  async _resolveBaidu(raw) {
    const { shareId, passcode } = parseBaiduUrl(raw);
    const cookie = this._requireLogin('baidu');
    const headers = {
      'Cookie': cookie,
      'User-Agent': UA_BROWSER,
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      'Referer': 'https://pan.baidu.com/',
      'Accept': 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
    };

    // 1. 访问分享页，提取 shareid / uk / sign / timestamp
    const page = await request(`https://pan.baidu.com/s/${shareId}`, { headers });
    if (page.status === 405 || page.status === 403) {
      const err = new Error('百度网盘登录态已失效（浏览器 Cookie 过期）。请在浏览器重新登录百度网盘，再回来点登录态标签刷新即可自动下载。');
      err.code = 'NEED_LOGIN'; err.platform = 'baidu';
      throw err;
    }
    if (page.status >= 400) throw new Error(`百度分享页 HTTP ${page.status}`);
    const html = page.text || '';
    if (/下载acao|访问密码|请输入提取码|提取码/.test(html) && !passcode) {
      throw new Error('此百度分享需要提取码，请在链接末尾加 ?pwd=提取码');
    }
    const grab = (re) => { const m = html.match(re); return m ? m[1] : ''; };
    const ukMatch = html.match(/"uk"\s*:\s*"?(\d+)"?/) || html.match(/uk\s*[:=]\s*"?(\d+)"?/);
    const shareidMatch = html.match(/"shareid"\s*:\s*"?(\d+)"?/) || html.match(/shareid\s*[:=]\s*"?(\d+)"?/);
    const sign = grab(/"sign"\s*:\s*"([^"]+)"/);
    const timestamp = grab(/"timestamp"\s*:\s*"?(\d+)"?/);
    const surl = grab(/"surl"\s*:\s*"([^"]+)"/) || shareId;

    if (!ukMatch || !shareidMatch || !sign) {
      const err = new Error('无法从百度分享页提取参数（可能需提取码或页面结构已变化）；可改用直链或 OpenList');
      err.code = 'BAIDU_PARSE_FAILED';
      throw err;
    }
    const uk = ukMatch[1];
    const realShareId = shareidMatch[1];

    // 2. 列出分享文件（sharepage）
    const listUrl = `https://pan.baidu.com/share/sharepage?shareid=${realShareId}&uk=${uk}&sign=${encodeURIComponent(sign)}&timestamp=${timestamp}&channel=chunlei&web=1&clienttype=0`;
    const listRes = await request(listUrl, { headers: Object.assign({}, headers, { 'Referer': `https://pan.baidu.com/s/${shareId}` }) });
    if (!listRes.json || listRes.json.errno !== 0) {
      const msg = listRes.json ? (listRes.json.show_msg || listRes.json.errno) : `HTTP ${listRes.status}`;
      const err = new Error(`百度列出文件失败：${msg}（登录态可能已过期，请在浏览器重新登录百度网盘）`);
      err.code = 'BAIDU_API_FAILED';
      throw err;
    }
    const list = (listRes.json.data && listRes.json.data.list) || [];
    const files = [];
    for (const item of list) {
      if (item.isdir) continue;
      // dlink 需要单独调 filemetas
      const metaUrl = `https://pan.baidu.com/api/filemetas?channel=chunlei&web=1&app_id=myD8UIcgQmzT2WfC1aSqgQsy1x3DtPSw&clienttype=0&dlink=1&fsidlist=%5B${item.fs_id}%5D`;
      const meta = await request(metaUrl, { headers });
      const info = meta.json && meta.json.info && meta.json.info[0];
      if (info && info.dlink) {
        files.push({
          name: item.filename || info.filename || 'baidu-file',
          size: item.size || info.size || null,
          url: info.dlink,
          headers: { 'Cookie': cookie, 'User-Agent': UA_BROWSER, 'Referer': 'https://pan.baidu.com/' },
          fid: item.fs_id,
        });
      }
    }
    if (!files.length) {
      const err = new Error('百度分享中没有可下载文件或 dlink 获取失败');
      err.fileNames = list.filter((x) => !x.isdir).map((x) => ({ name: x.filename || x.server_filename, size: x.size || 0 }));
      throw err;
    }
    return { platform: 'baidu', source: '浏览器登录态 · 自动解析', files, note: '百度 dlink 可能有时效，下载引擎会在过期时自动刷新' };
  }

  // ---------------- 阿里云盘 ----------------
  async _resolveAliyun(raw) {
    const clean = String(raw || '').trim();
    const m = clean.match(/\/s\/([a-zA-Z0-9_-]+)/);
    if (!m) throw new Error('无法从链接中解析出阿里分享 ID');
    const shareId = m[1];
    const pwMatch = clean.match(/[?&](?:pwd|password|pw)=([a-zA-Z0-9]{4})/i);
    const sharePwd = pwMatch ? pwMatch[1] : '';

    // 阿里走 refresh_token（浏览器 localStorage 抽取），Cookie 无用
    const refreshToken = this.vault.tokenFor('aliyun', 'refresh_token') || this.vault.tokenFor('aliyun');
    if (!refreshToken) {
      const err = new Error('未检测到阿里云盘登录态。阿里云盘需在浏览器登录一次（token 存在 localStorage），再回来粘贴链接即可自动下载。');
      err.code = 'NEED_LOGIN'; err.platform = 'aliyun'; throw err;
    }

    // 1. refresh_token → access_token
    const tokenRes = await request('https://auth.alipan.com/v2/account/token', {
      method: 'POST', body: { refresh_token: refreshToken, grant_type: 'refresh_token' },
      headers: { 'Content-Type': 'application/json' },
    });
    if (!tokenRes.json || !tokenRes.json.access_token) {
      const err = new Error(`阿里 refresh_token 已失效（${(tokenRes.json && tokenRes.json.message) || '无返回'}）。请在浏览器重新登录阿里云盘。`);
      err.code = 'NEED_LOGIN'; err.platform = 'aliyun'; throw err;
    }
    const accessToken = tokenRes.json.access_token;
    const authHeaders = {
      'Authorization': 'Bearer ' + accessToken,
      'Content-Type': 'application/json',
      'X-Canary': 'client=web,app=share,version=v2.3.1',
      'Referer': 'https://www.alipan.com/',
    };

    // 2. share_id → share_token
    const stRes = await request('https://api.alipan.com/v2/share_link/get_share_token', {
      method: 'POST', body: Object.assign({ share_id: shareId }, sharePwd ? { share_pwd: sharePwd } : {}),
      headers: authHeaders,
    });
    if (!stRes.json || !stRes.json.share_token) {
      const msg = stRes.json && stRes.json.message;
      if (/密码|pwd|password/i.test(msg || '') || (stRes.json && stRes.json.code === 'ShareLinkPasswordInvalid')) {
        throw new Error('此阿里分享需要提取码，请在链接末尾加 ?pwd=提取码');
      }
      throw new Error(`阿里获取分享 token 失败：${msg || stRes.status}`);
    }
    const shareToken = stRes.json.share_token;
    const shareHeaders = Object.assign({}, authHeaders, { 'x-share-token': shareToken });

    // 3. 列出分享文件（递归）
    const files = [];
    const listDir = async (parentId, path) => {
      let marker = 'first';
      while (marker) {
        const body = {
          image_thumbnail_process: 'image/resize,w_160/format,jpeg',
          image_url_process: 'image/resize,w_1920/format,jpeg',
          limit: 200, order_by: 'name', order_direction: 'ASC',
          parent_file_id: marker === 'first' ? parentId : marker,
          share_id: shareId,
          video_thumbnail_process: 'video/snapshot,t_1000,f_jpg,ar_auto,w_300',
          marker: marker === 'first' ? '' : marker,
        };
        const res = await request('https://api.alipan.com/adrive/v3/file/list', { method: 'POST', body, headers: shareHeaders });
        if (!res.json || res.json.code) throw new Error(`阿里列出文件失败：${(res.json && res.json.message) || res.status}`);
        for (const item of (res.json.items || [])) {
          const curPath = path ? `${path}/${item.name}` : item.name;
          if (item.type === 'folder') await listDir(item.file_id, curPath);
          else files.push({ fileId: item.file_id, driveId: item.drive_id, name: item.name, size: item.size || 0 });
        }
        marker = res.json.next_marker || '';
      }
    };
    await listDir('root', '');
    if (!files.length) throw new Error('此阿里分享中没有找到文件');

    // 4. 逐个获取直链
    const out = [];
    for (const f of files) {
      const dl = await request('https://api.alipan.com/v2/file/get_share_link_download_url', {
        method: 'POST',
        body: { drive_id: f.driveId, file_id: f.fileId, expire_sec: 600, share_id: shareId },
        headers: shareHeaders,
      });
      if (!dl.json || !dl.json.download_url) continue;
      out.push({
        name: f.name, size: f.size, url: dl.json.download_url,
        headers: { 'Referer': 'https://www.alipan.com/' }, fid: f.fileId,
      });
    }
    if (!out.length) {
      const err = new Error('阿里未返回有效直链');
      err.fileNames = files.map((f) => ({ name: f.name, size: f.size }));
      throw err;
    }
    return { platform: 'aliyun', source: '浏览器 localStorage token · 自动解析', files: out, note: '阿里直链有效期 10 分钟，过期时下载引擎会自动刷新' };
  }

  // ---------------- 迅雷云盘 ----------------
  async _resolveXunlei(raw) {
    const clean = String(raw || '').trim();
    if (!/\/s\/([a-zA-Z0-9_-]+)/i.test(clean) && !/xunlei\.com/i.test(clean)) {
      throw new Error('无法从链接中解析出迅雷分享 ID');
    }
    const cookie = this.vault.headerFor('xunlei');
    if (!cookie) {
      const err = new Error('未检测到迅雷云盘登录态。请先在浏览器登录一次 pan.xunlei.com，登录态会自动从浏览器读取。');
      err.code = 'NEED_LOGIN'; err.platform = 'xunlei'; throw err;
    }
    // 迅雷分享解析需要 captcha token / space token 等动态参数，这些无法稳定从浏览器抽取。
    // 走官方分享页接口尝试；失败时给出明确降级提示（不伪造鉴权、不绕过风控）。
    const headers = {
      'Cookie': cookie,
      'User-Agent': UA_BROWSER,
      'Referer': 'https://pan.xunlei.com/',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    };
    // 尝试访问分享页拿分享信息
    const page = await request(clean, { headers });
    if (page.status === 405 || page.status === 403 || /login/i.test(page.headers.location || '')) {
      const err = new Error('迅雷登录态已失效或分享解析需要验证码，请在浏览器重新登录 pan.xunlei.com 后重试。');
      err.code = 'NEED_LOGIN'; err.platform = 'xunlei'; throw err;
    }
    const err = new Error('迅雷分享链接需要动态验证码令牌（captcha token），无法静默解析。建议：用浏览器打开链接 → 另存为直链，再粘贴到 PanRush 下载；或用 OpenList 挂载迅雷后从文件浏览器选择。');
    err.code = 'XUNLEI_CAPTCHA_REQUIRED'; throw err;
  }
}

module.exports = { ShareResolver, request, parseQuarkUrl, parseBaiduUrl };
