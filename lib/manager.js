'use strict';

/**
 * 任务管理器：封装 DownloadTask 的生命周期、持久化与事件汇总。
 */

const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const { DownloadTask } = require('./engine');
const { readJSON, writeJSONAtomic, uid } = require('./util');

const TASKS_FILE = 'tasks.json';

class TaskManager {
  constructor(cfg, deps = {}) {
    this.cfg = cfg;
    this.dataDir = path.resolve(cfg.download && cfg.download.outputDir || './data/downloads');
    // 任务快照目录必须与下载目录解耦：用户把保存位置换到 D 盘时，
    // 任务列表不能跟着搬走（否则换一次目录就"丢"一次任务）。
    this.stateDir = path.resolve(cfg.stateDir || path.join(path.dirname(this.dataDir), 'state'));
    this.tasksFile = path.join(this.stateDir, TASKS_FILE);
    this.tasks = new Map();
    this.deps = deps; // { makeRefresh, openlist }
    this.listeners = new Set();

    // 每个任务的事件转发到管理器层
    this._attach = this._attach.bind(this);
  }

  onEvent(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  _broadcast(evt) {
    for (const fn of this.listeners) {
      try { fn(evt); } catch (_) {}
    }
  }

  _attach(task) {
    const forward = (type) => (payload) => this._broadcast(Object.assign({ type, taskId: task.id }, payload));
    task.on('progress', (p) => { this._broadcast({ type: 'progress', taskId: task.id, task: p.task }); });
    task.on('state', forward('state'));
    task.on('log', forward('log'));
    task.on('done', (d) => { this.persist().catch(() => {}); forward('done')(d); });
    task.on('error', forward('error'));
  }

  /** 启动：恢复未完成任务状态（默认不自动续传，需用户点击，避免隐私 surprises） */
  async init() {
    await fsp.mkdir(this.stateDir, { recursive: true });
    await fsp.mkdir(this.dataDir, { recursive: true });
    const snap = await readJSON(this.tasksFile, { tasks: [] });
    const list = Array.isArray(snap.tasks) ? snap.tasks : [];
    for (const s of list) {
      // 进行中的任务恢复为 paused，等待用户显式继续
      if (['slowStart', 'steady', 'resolving', 'idle'].includes(s.state)) s.state = 'paused';
      const task = DownloadTask.fromSnapshot(s, this._depsFor(s));
      this._attach(task);
      this.tasks.set(task.id, task);
    }
  }

  _depsFor(snap) {
    const deps = {};
    if (this.deps.makeRefresh && snap.platform) {
      deps.refreshUrl = this.deps.makeRefresh(snap);
    }
    return deps;
  }

  /**
   * 切换默认保存位置。
   * 已存在/进行中的任务各自持有自己的 outputDir 与 filePath，不受影响；
   * 只有之后新建的任务会落到新目录。快照目录 stateDir 不动。
   */
  async setDataDir(dir) {
    const next = path.resolve(dir);
    if (next === this.dataDir) return this.dataDir;
    await fsp.mkdir(next, { recursive: true });
    this.dataDir = next;
    if (this.cfg && this.cfg.download) this.cfg.download.outputDir = next;
    return this.dataDir;
  }

  /** 新建任务 */
  async create(spec) {    const dl = this.cfg.download || {};
    const platform = spec.platform || 'direct';
    let connections = parseInt(spec.connections, 10);
    if (!connections) {
      const profile = (this.cfg.profiles || {})[platform];
      connections = (profile && profile.connections) || dl.defaultConnections || 16;
    }
    connections = Math.max(1, Math.min(connections, dl.maxConnections || 64));

    const task = new DownloadTask({
      id: uid('dl_'),
      url: spec.url,
      headers: spec.headers || {},
      name: spec.name,
      outputDir: spec.outputDir || this.dataDir,
      connections,
      maxRetries: dl.maxRetries || 5,
      timeoutSeconds: dl.timeoutSeconds || 30,
      verifyHash: spec.verifyHash != null ? spec.verifyHash : dl.verifyHash !== false,
      expectedHash: spec.hash || null,
      platform,
      openlistPath: spec.openlistPath || null,
      refreshUrl: spec.refreshUrl || (this.deps.makeRefresh
        ? this.deps.makeRefresh({ platform, url: spec.url, openlistPath: spec.openlistPath })
        : null),
      httpRequest: this.deps.httpRequest,
      httpProbe: this.deps.httpProbe,
    });

    this._attach(task);
    this.tasks.set(task.id, task);
    task.startedAt = Date.now();
    await this.persist();

    // 异步启动，接口立即返回
    task.start().catch(() => {});
    return task;
  }

  get(id) { return this.tasks.get(id) || null; }

  list() {
    return Array.from(this.tasks.values()).map((t) => t.toJSON());
  }

  async pause(id) {
    const t = this.tasks.get(id);
    if (!t) throw new Error('任务不存在');
    const ok = t.pause();
    await this.persist();
    return ok;
  }

  async resume(id) {
    const t = this.tasks.get(id);
    if (!t) throw new Error('任务不存在');
    const ok = t.resume();
    await this.persist();
    return ok;
  }

  async cancel(id) {
    const t = this.tasks.get(id);
    if (!t) throw new Error('任务不存在');
    const ok = t.cancel();
    await this.persist();
    return ok;
  }

  async remove(id, deleteFile = false) {
    const t = this.tasks.get(id);
    if (!t) throw new Error('任务不存在');
    t.cancel();
    const fp = t.filePath;
    this.tasks.delete(id);
    if (deleteFile && fp) {
      try { await fsp.unlink(fp); } catch (_) {}
    }
    await this.persist();
    return true;
  }

  async retry(id) {
    const t = this.tasks.get(id);
    if (!t) throw new Error('任务不存在');
    const snap = t.serialize();
    this.tasks.delete(id);
    snap.chunks = [];        // 失败后从头来
    snap.downloaded = 0;
    snap.state = 'idle';
    const fresh = DownloadTask.fromSnapshot(snap, this._depsFor(snap));
    this._attach(fresh);
    this.tasks.set(fresh.id, fresh);
    await this.persist();
    fresh.start().catch(() => {});
    return fresh.toJSON();
  }

  async persist() {
    const tasks = Array.from(this.tasks.values()).map((t) => t.serialize());
    await writeJSONAtomic(this.tasksFile, { tasks, updatedAt: Date.now() });
  }

  /** 周期性落盘：下载中定期保存断点 */
  startAutoPersist(ms = 5000) {
    this._persistTimer = setInterval(() => {
      this.persist().catch((e) => this._broadcast({ type: 'log', level: 'error', message: '保存断点失败：' + e.message }));
    }, ms);
    this._persistTimer.unref && this._persistTimer.unref();
  }
}

module.exports = { TaskManager };
