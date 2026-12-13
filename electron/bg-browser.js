'use strict';
const { BrowserWindow, session } = require('electron');
const path = require('path');
const { execFile } = require('child_process');

/**
 * 每个账号一个隐藏窗口：
 * - show:false 时不显示，但 Chromium 照常渲染、布局正常（不是零尺寸）
 * - 独立 partition，互不干扰，可多账号并行
 * - 需要人接手时 show() 弹出来，做完 hide()
 */
class BgBrowser {
  constructor(root, account, opts = {}) {
    this.root = root;
    this.account = account;
    this.partition = opts.partition || `persist:bjh-bg-${account}`;
    this.win = null;
    this.imported = false;
    this.lastError = null;
  }

  ensure() {
    if (this.win && !this.win.isDestroyed()) return this.win;
    this.win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 820,
      webPreferences: {
        partition: this.partition,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
        paintWhenInitiallyHidden: true,
      },
    });
    this.win.webContents.on('did-fail-load', (_e, code, desc) => {
      this.lastError = `加载失败 ${code} ${desc}`;
    });
    return this.win;
  }

  get wc() {
    return this.ensure().webContents;
  }

  async importCookies() {
    if (this.imported) return { cached: true };
    const fs = require('fs');
    const cacheDir = path.join(this.root, 'runtime', 'cookies');
    fs.mkdirSync(cacheDir, { recursive: true });
    const cacheFile = path.join(cacheDir, `${this.account}.json`);
    const MAX_AGE = 6 * 60 * 60 * 1000;

    let parsed = null;
    try {
      const st = fs.statSync(cacheFile);
      if (Date.now() - st.mtimeMs < MAX_AGE) parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    } catch {
      parsed = null;
    }

    if (!parsed) {
      const script = path.join(this.root, 'src', 'dump-cookies.js');
      const raw = await new Promise((resolve, reject) => {
        execFile(
          process.execPath,
          [script, '--account', this.account],
          { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, cwd: this.root, timeout: 120000, maxBuffer: 8 * 1024 * 1024 },
          (err, stdout, stderr) => {
            if (err) return reject(new Error((stderr || err.message || '').slice(0, 200)));
            resolve(stdout);
          }
        );
      });
      parsed = JSON.parse(raw);
      if (!parsed.ok) throw new Error(parsed.error || 'cookies 导出失败');
      fs.writeFileSync(cacheFile, JSON.stringify(parsed), 'utf8');
    }

    const sess = session.fromPartition(this.partition);
    const sameSiteMap = { Strict: 'strict', Lax: 'lax', None: 'no_restriction' };
    for (const c of parsed.cookies) {
      const domain = String(c.domain || '').replace(/^\./, '');
      if (!domain) continue;
      const opt = {
        url: `https://${domain}${c.path || '/'}`,
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path || '/',
        secure: Boolean(c.secure),
        httpOnly: Boolean(c.httpOnly),
      };
      if (c.expires && c.expires > 0) opt.expirationDate = c.expires;
      if (sameSiteMap[c.sameSite]) opt.sameSite = sameSiteMap[c.sameSite];
      try {
        await sess.cookies.set(opt);
      } catch {
        /* 单个失败不影响 */
      }
    }
    this.imported = true;
    return { total: parsed.cookies.length };
  }

  async load(url) {
    this.ensure();
    await this.importCookies();
    try {
      await this.wc.loadURL(url);
    } catch (e) {
      this.lastError = '导航提示：' + e.message;
    }
    return true;
  }

  async exec(js) {
    return this.wc.executeJavaScript(js, true);
  }

  async uploadFile(selector, filePath) {
    const dbg = this.wc.debugger;
    if (!dbg.isAttached()) dbg.attach('1.3');
    const { root } = await dbg.sendCommand('DOM.getDocument', { depth: -1 });
    const { nodeId } = await dbg.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector });
    if (!nodeId) throw new Error('页面上找不到文件输入框');
    await dbg.sendCommand('DOM.setFileInputFiles', { files: [filePath], nodeId });
    return true;
  }

  async clickSelector(selector) {
    const pt = await this.exec(`(() => {
      const list = [...document.querySelectorAll(${JSON.stringify(selector)})];
      const el = list.find((e) => e.getBoundingClientRect().width > 0) || list[0];
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), count: list.length };
    })()`);
    if (!pt) return { ok: false, error: '找不到元素' };
    await this._click(pt.x, pt.y);
    return { ok: true, count: pt.count };
  }

  async clickText(text) {
    const pt = await this.exec(`(() => {
      const want = ${JSON.stringify(text)};
      const els = [...document.querySelectorAll('div, span, label, li, button')];
      const el = els.find((e) => (e.innerText || '').trim() === want && e.getBoundingClientRect().width > 0);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`);
    if (!pt) return false;
    await this._click(pt.x, pt.y);
    return true;
  }

  async clickRadioFor(text) {
    const pt = await this.exec(`(() => {
      const want = ${JSON.stringify(text)};
      const span = [...document.querySelectorAll('span')].find((e) => (e.innerText || '').trim() === want && e.getBoundingClientRect().width > 0);
      if (!span) return null;
      const wrap = span.closest('div') || span.parentElement;
      const r = wrap.getBoundingClientRect();
      return { x: Math.round(r.x + 14), y: Math.round(r.y + r.height / 2) };
    })()`);
    if (!pt) return false;
    await this._click(pt.x, pt.y);
    return true;
  }

  /** 走 sendInputEvent 注入点击（与 CDP 不同的底层通道） */
  async clickByTextInputEvent(text) {
    const pt = await this.exec(`(() => {
      const want = ${JSON.stringify(text)};
      const span = [...document.querySelectorAll('span')].find((e) => (e.innerText || '').trim() === want && e.getBoundingClientRect().width > 0);
      if (!span) return null;
      const wrap = span.closest('div') || span.parentElement;
      const r = wrap.getBoundingClientRect();
      return { x: Math.round(r.x + 14), y: Math.round(r.y + r.height / 2) };
    })()`);
    if (!pt) return false;
    const wc = this.wc;
    wc.focus();
    wc.sendInputEvent({ type: 'mouseMove', x: pt.x, y: pt.y });
    wc.sendInputEvent({ type: 'mouseDown', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    return true;
  }

  async _click(x, y) {
    const dbg = this.wc.debugger;
    if (!dbg.isAttached()) dbg.attach('1.3');
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1, buttons: 1 });
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1, buttons: 0 });
  }

  async typeInto(selector, text) {
    const clicked = await this.clickSelector(selector);
    if (!clicked.ok) return { ok: false };
    await this.exec(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.focus();
      const r = document.createRange();
      r.selectNodeContents(el);
      const s = window.getSelection();
      s.removeAllRanges();
      s.addRange(r);
      return true;
    })()`);
    const dbg = this.wc.debugger;
    if (!dbg.isAttached()) dbg.attach('1.3');
    await dbg.sendCommand('Input.insertText', { text });
    await new Promise((r) => setTimeout(r, 450));
    const got = await this.exec(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      return el ? (el.innerText || '').trim() : '';
    })()`);
    return { ok: got === text.trim(), text: got };
  }

  /** 需要人介入：把窗口弹到最前面 */
  show(rect) {
    const w = this.ensure();
    if (rect) {
      w.setBounds({
        x: rect.x === undefined ? 140 : rect.x,
        y: rect.y === undefined ? 90 : rect.y,
        width: rect.width || 1280,
        height: rect.height || 820,
      });
    }
    w.setAlwaysOnTop(true);
    w.show();
    w.focus();
    return w.isVisible();
  }

  /** 处理完：藏回去 */
  hide() {
    if (this.win && !this.win.isDestroyed()) {
      this.win.setAlwaysOnTop(false);
      this.win.hide();
    }
  }

  close() {
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
  }
}

module.exports = { BgBrowser };
