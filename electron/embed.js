'use strict';
const { WebContentsView, session } = require('electron');
const path = require('path');
const { execFile } = require('child_process');

const PARTITION = 'persist:bjh-embed';
const HOME = 'https://baijiahao.baidu.com/builder/rc/home';

/** Playwright cookie -> Electron cookie */
function toElectronCookie(c) {
  const domain = String(c.domain || '').replace(/^\./, '');
  if (!domain) return null;
  const sameSiteMap = { Strict: 'strict', Lax: 'lax', None: 'no_restriction' };
  const out = {
    url: `https://${domain}${c.path || '/'}`,
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path || '/',
    secure: Boolean(c.secure),
    httpOnly: Boolean(c.httpOnly),
  };
  if (c.expires && c.expires > 0) out.expirationDate = c.expires;
  const ss = sameSiteMap[c.sameSite];
  if (ss) out.sameSite = ss;
  return out;
}

class EmbedBrowser {
  constructor(win, root) {
    this.win = win;
    this.root = root;
    this.view = null;
    this.account = null;
    this.bounds = { x: 0, y: 0, width: 0, height: 0 };
    this.lastError = null;
  }

  ensure() {
    if (this.view) return this.view;
    const sess = session.fromPartition(PARTITION);
    this.view = new WebContentsView({
      webPreferences: {
        session: sess,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    this.win.contentView.addChildView(this.view);
    this.view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    this.view.webContents.on('did-fail-load', (_e, code, desc, url) => {
      this.lastError = `加载失败 ${code} ${desc} ${url}`;
    });
    return this.view;
  }

  /** 把视图挪到窗口可视区之外：保持正常尺寸（页面布局不塌），但用户看不见 */
  setOffscreen() {
    if (!this.view) return;
    const b = this.win.getBounds();
    this.view.setBounds({ x: 0, y: b.height + 80, width: 1280, height: 800 });
    this.view.setVisible(true);
  }

  /** 把视图摆回界面给的矩形（需要用户看见/操作时） */
  setBounds(rect) {
    this.bounds = rect;
    if (!this.view) return;
    if (rect && rect.width > 0 && rect.height > 0) {
      this.view.setBounds(rect);
      this.view.setVisible(true);
    } else {
      this.view.setVisible(false);
    }
  }

  close() {
    if (!this.view) return;
    try {
      this.win.contentView.removeChildView(this.view);
    } catch {}
    try {
      this.view.webContents.close();
    } catch {}
    this.view = null;
    this.account = null;
  }

  /** 用 dump-cookies 从 Playwright profile 导出 cookies 并写进内嵌会话（带磁盘缓存） */
  async importCookies(account) {
    const fs = require('fs');
    const cacheDir = path.join(this.root, 'runtime', 'cookies');
    fs.mkdirSync(cacheDir, { recursive: true });
    const cacheFile = path.join(cacheDir, `${account}.json`);
    const MAX_AGE = 6 * 60 * 60 * 1000;

    let parsed = null;
    try {
      const st = fs.statSync(cacheFile);
      if (Date.now() - st.mtimeMs < MAX_AGE) {
        parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      }
    } catch {
      parsed = null;
    }

    if (!parsed) {
      const script = path.join(this.root, 'src', 'dump-cookies.js');
      const raw = await new Promise((resolve, reject) => {
        execFile(
          process.execPath,
          [script, '--account', account],
          { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, cwd: this.root, timeout: 120000, maxBuffer: 8 * 1024 * 1024 },
          (err, stdout, stderr) => {
            if (err) return reject(new Error((stderr || err.message || '').slice(0, 200)));
            resolve(stdout);
          }
        );
      });
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error('cookies 导出结果无法解析');
      }
      if (!parsed.ok) throw new Error(parsed.error || 'cookies 导出失败');
      fs.writeFileSync(cacheFile, JSON.stringify(parsed), 'utf8');
    }

    const sess = session.fromPartition(PARTITION);
    let set = 0;
    for (const c of parsed.cookies) {
      const ec = toElectronCookie(c);
      if (!ec) continue;
      try {
        await sess.cookies.set(ec);
        set++;
      } catch {
        /* 个别 cookie 失败不影响整体 */
      }
    }
    return { total: parsed.cookies.length, set, cached: Boolean(parsed) && set > 0 };
  }

  async open(account) {
    const view = this.ensure();
    const needsImport = this.account !== account;
    if (needsImport) {
      this.lastError = null;
      await this.importCookies(account);
      this.account = account;
    }
    // 百度会做一次跳转，loadURL 可能报 ERR_ABORTED；这里不让它中断流程
    try {
      await view.webContents.loadURL(HOME);
    } catch (e) {
      this.lastError = '导航提示：' + e.message;
    }
    await new Promise((r) => setTimeout(r, 2500));
    try {
      const url = view.webContents.getURL();
      if (!url) {
        await view.webContents.loadURL(HOME);
        await new Promise((r) => setTimeout(r, 2000));
      }
      // 后台页面偏宽，缩小一点避免横向滚动条
      view.webContents.setZoomFactor(0.82);
    } catch {
      /* ignore */
    }
    return { account, error: this.lastError };
  }

  async reload() {
    if (this.view) await this.view.webContents.loadURL(HOME);
  }

  async load(url) {
    const view = this.ensure();
    try {
      await view.webContents.loadURL(url);
    } catch (e) {
      this.lastError = e.message;
    }
    return true;
  }

  async exec(js) {
    if (!this.view) throw new Error('内嵌浏览器还没打开');
    return this.view.webContents.executeJavaScript(js, true);
  }

  async screenshot() {
    if (!this.view) throw new Error('内嵌浏览器还没打开');
    const wc = this.view.webContents;
    const dbg = wc.debugger;
    if (!dbg.isAttached()) dbg.attach('1.3');
    // capturePage 对 WebContentsView 常返回空图，用 CDP 截图更可靠
    const { data } = await dbg.sendCommand('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    return data;
  }

  async uploadFile(selector, filePath) {
    const wc = this.view.webContents;
    const dbg = wc.debugger;
    if (!dbg.isAttached()) dbg.attach('1.3');
    const { root } = await dbg.sendCommand('DOM.getDocument', { depth: -1 });
    const { nodeId } = await dbg.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector });
    if (!nodeId) throw new Error('页面上找不到文件输入框');
    await dbg.sendCommand('DOM.setFileInputFiles', { files: [filePath], nodeId });
    return true;
  }

  async clickAt(x, y) {
    const wc = this.view.webContents;
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  }

  /** 找到某段文字最近的单选框并真实点击（选项是裸 radio 时用） */
  async clickRadioNear(text) {
    const pt = await this.exec(`(() => {
      const want = ${JSON.stringify(text)};
      const textEl = [...document.querySelectorAll('div, span, label, li')]
        .find((e) => (e.innerText || '').trim() === want && e.getBoundingClientRect().width > 0);
      if (!textEl) return null;
      const tr = textEl.getBoundingClientRect();
      const tc = tr.y + tr.height / 2;
      const radios = [...document.querySelectorAll('input[type=radio]')]
        .map((r) => ({ r, b: r.getBoundingClientRect() }))
        .filter((x) => x.b.width > 0 || x.r.offsetParent !== null);
      if (!radios.length) return null;
      radios.sort((a, b) => Math.abs(a.b.y + a.b.height / 2 - tc) - Math.abs(b.b.y + b.b.height / 2 - tc));
      const best = radios[0];
      const x = best.b.width > 0 ? best.b.x + best.b.width / 2 : tr.x - 12;
      const y = best.b.height > 0 ? best.b.y + best.b.height / 2 : tc;
      return { x: Math.round(x), y: Math.round(y) };
    })()`);
    if (!pt) return false;

    const dbg = this.view.webContents.debugger;
    if (!dbg.isAttached()) dbg.attach('1.3');
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1, buttons: 1 });
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1, buttons: 0 });
    return true;
  }

  /** 用 webContents.sendInputEvent 注入点击（与 CDP 是两条不同通路，某些组件只认这个） */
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
    const wc = this.view.webContents;
    wc.focus();
    wc.sendInputEvent({ type: 'mouseMove', x: pt.x, y: pt.y });
    wc.sendInputEvent({ type: 'mouseDown', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    return true;
  }

  /** 在某段文字对应的单选框圆圈上做真实鼠标点击（走 CDP，React 能收到） */
  async clickRadioFor(text) {
    const pt = await this.exec(`(() => {
      const want = ${JSON.stringify(text)};
      const span = [...document.querySelectorAll('span')].find((e) => (e.innerText || '').trim() === want && e.getBoundingClientRect().width > 0);
      if (!span) return null;
      const wrap = span.closest('div') || span.parentElement;
      const r = wrap.getBoundingClientRect();
      // 点在左侧 radio 圆圈的位置，而不是文字上
      return { x: Math.round(r.x + 14), y: Math.round(r.y + r.height / 2), w: Math.round(r.width) };
    })()`);
    if (!pt) return false;

    const dbg = this.view.webContents.debugger;
    if (!dbg.isAttached()) dbg.attach('1.3');
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1, buttons: 1 });
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1, buttons: 0 });
    return true;
  }

  /** 按可见文字定位，并在其中心做一次真实点击（CDP 注入） */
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

    const dbg = this.view.webContents.debugger;
    if (!dbg.isAttached()) dbg.attach('1.3');
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1, buttons: 1 });
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1, buttons: 0 });
    return true;
  }

  /**
   * 用 CDP 往输入框里打字：先真点一次聚焦，再 Ctrl+A 全选，最后 insertText。
   * 不依赖 execCommand，也不依赖窗口是否处于前台。
   */
  async typeInto(selector, text) {
    const clicked = await this.clickSelector(selector);
    if (!clicked.ok) return { ok: false, error: clicked.error, count: clicked.count };

    try {
      this.win.focus();
      this.view.webContents.focus();
    } catch {}

    // 用 Range 精确选中元素全部内容（Ctrl+A 在无焦点时不可靠）
    const selected = await this.exec(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.focus();
      const r = document.createRange();
      r.selectNodeContents(el);
      const s = window.getSelection();
      s.removeAllRanges();
      s.addRange(r);
      return s.toString().length > 0 || (el.innerText || '').length === 0;
    })()`);
    if (!selected) return { ok: false, error: '无法选中内容', count: clicked.count };

    const wc = this.view.webContents;
    const dbg = wc.debugger;
    if (!dbg.isAttached()) dbg.attach('1.3');
    await new Promise((r) => setTimeout(r, 200));

    // insertText 会替换当前选区
    await dbg.sendCommand('Input.insertText', { text });
    await new Promise((r) => setTimeout(r, 450));

    const got = await this.exec(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      return el ? (el.innerText || '').trim() : '';
    })()`);
    return { ok: got === text.trim(), text: got, count: clicked.count };
  }
  async clickSelector(selector) {
    const pt = await this.exec(`(() => {
      const list = [...document.querySelectorAll(${JSON.stringify(selector)})];
      const el = list.find((e) => e.getBoundingClientRect().width > 0) || list[0];
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), count: list.length };
    })()`);
    if (!pt) return { ok: false, error: '找不到元素 ' + selector };

    const wc = this.view.webContents;
    const dbg = wc.debugger;
    if (!dbg.isAttached()) dbg.attach('1.3');
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1, buttons: 1 });
    await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1, buttons: 0 });
    return { ok: true, x: pt.x, y: pt.y, count: pt.count };
  }
}

module.exports = { EmbedBrowser, PARTITION };
