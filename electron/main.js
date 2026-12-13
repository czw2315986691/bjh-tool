'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, desktopCapturer } = require('electron');
const { EmbedBrowser } = require('./embed');
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');

// 浏览器与临时目录都收在项目内，避免写系统受限目录
process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(ROOT, 'runtime', 'browsers');
process.env.TMP = path.join(ROOT, 'runtime', 'tmp');
process.env.TEMP = process.env.TMP;
fs.mkdirSync(process.env.TMP, { recursive: true });

// 用户数据目录也放在项目内，避免默认的 AppData 路径不可写导致启动崩溃
const USER_DATA = path.join(ROOT, 'runtime', 'electron-userdata');
fs.mkdirSync(USER_DATA, { recursive: true });
app.setPath('userData', USER_DATA);

let win = null;
let httpServer = null;
let embed = null;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

ipcMain.handle('pick-dir', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '选择目录',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (r.canceled || !r.filePaths || r.filePaths.length === 0) return null;
  return r.filePaths[0];
});

ipcMain.handle('pick-file', async (_e, opts = {}) => {
  const filters = Array.isArray(opts.filters) ? opts.filters : [];
  const r = await dialog.showOpenDialog(win, {
    title: opts.title || '选择文件',
    properties: ['openFile'],
    filters,
  });
  if (r.canceled || r.filePaths.length === 0) return null;
  return r.filePaths[0];
});

ipcMain.handle('pick-files', async (_e, opts = {}) => {
  const filters = Array.isArray(opts.filters) ? opts.filters : [];
  const r = await dialog.showOpenDialog(win, {
    title: opts.title || '选择文件',
    properties: ['openFile', 'multiSelections'],
    filters,
  });
  if (r.canceled) return [];
  return r.filePaths;
});

ipcMain.handle('open-path', async (_e, p) => {
  if (typeof p !== 'string' || !p) return '无效路径';
  return shell.openPath(p);
});

ipcMain.handle('show-in-folder', async (_e, p) => {
  if (typeof p !== 'string' || !p) return false;
  shell.showItemInFolder(p);
  return true;
});

/* ---------- 内嵌浏览器 ---------- */
ipcMain.handle('embed-open', async (_e, payload = {}) => {
  if (!embed) return { ok: false, error: '未初始化' };
  try {
    const r = await embed.open(payload.account);
    const logged = await embed
      .exec(`(() => { const t = (document.body && document.body.innerText) || ''; return !/立即登录|登录\\/注册百家号/.test(t); })()`)
      .catch(() => false);
    return { ok: true, account: r.account, logged, error: r.error || null };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('embed-bounds', (_e, rect) => {
  const r = rect || { x: 0, y: 0, width: 0, height: 0 };
  console.log('[embed-bounds] ' + JSON.stringify(r));
  if (embed) embed.setBounds(r);
  return true;
});

ipcMain.handle('embed-close', () => {
  if (embed) embed.close();
  return true;
});

ipcMain.handle('embed-exec', async (_e, js) => {
  if (!embed) return { ok: false, error: '未初始化' };
  try {
    return { ok: true, value: await embed.exec(js) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('embed-shot', async () => {
  if (!embed) return { ok: false, error: '未初始化' };
  try {
    return { ok: true, data: await embed.screenshot() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('embed-upload', async (_e, payload = {}) => {
  if (!embed) return { ok: false, error: '未初始化' };
  try {
    await embed.uploadFile(payload.selector, payload.file);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('embed-publish', async (_e, payload = {}) => {
  if (!embed) return { ok: false, error: '未初始化' };
  try {
    const { publishQueue } = require('./embed-publish');
    const send = (line) => {
      try {
        if (win && !win.isDestroyed()) win.webContents.send('embed-progress', line);
      } catch {
        /* ignore */
      }
    };
    const results = await publishQueue(embed, payload, send);
    return { ok: true, results };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

/* ---------- 后台发布：每个账号一个隐藏窗口，需要人时弹出来 ---------- */
const bgBrowsers = new Map(); // account -> BgBrowser

ipcMain.handle('bg-publish', async (_e, payload = {}) => {
  const account = payload.account;
  if (!account) return { ok: false, error: '缺少账号' };
  if (bgBrowsers.has(account)) {
    return { ok: false, busy: true, error: `账号「${account}」正在发布中，请等它结束` };
  }

  const { BgBrowser } = require('./bg-browser');
  const { publishQueue } = require('./embed-publish');
  const browser = new BgBrowser(ROOT, account);
  bgBrowsers.set(account, browser);

  const send = (line) => {
    try {
      if (win && !win.isDestroyed()) win.webContents.send('embed-progress', line);
    } catch {
      /* ignore */
    }
  };

  const hooks = {
    onAssist: async (prompt) => {
      send('✋ 需要你操作：' + prompt);
      const visible = browser.show({ x: 140, y: 90, width: 1280, height: 820 });
      send('   窗口已弹出（visible=' + visible + '），处理完我会自动继续');
    },
    onAssistEnd: async () => {
      browser.hide();
    },
  };

  try {
    const results = await publishQueue(browser, { ...payload, hooks }, send);
    return { ok: true, results };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    bgBrowsers.delete(account);
    setTimeout(() => browser.close(), 2000);
  }
});

/** 清理 out/ 下超过 N 天的发布现场（截图和报告），避免无限增长 */
function cleanupOut(days = 7) {
  try {
    const dir = path.join(ROOT, 'out');
    if (!fs.existsSync(dir)) return 0;
    const cutoff = Date.now() - days * 86400000;
    let removed = 0;
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs < cutoff) {
          fs.rmSync(full, { recursive: true, force: true });
          removed++;
        }
      } catch {
        /* 跳过删不掉的 */
      }
    }
    if (removed) console.log(`[清理] 删除 ${removed} 个超过 ${days} 天的旧现场`);
    return removed;
  } catch {
    return 0;
  }
}

async function createWindow() {
  const { start } = require(path.join(ROOT, 'src', 'ui-server.js'));
  // 固定端口：界面地址固定，localStorage（设置记忆）才能跨启动保留
  let started;
  try {
    started = await start(Number(process.env.BJH_UI_PORT) || 8799);
  } catch {
    started = await start(0);
  }
  const { port, server } = started;
  httpServer = server;
  cleanupOut(7);

  win = new BrowserWindow({
    width: 1180,
    height: 880,
    minWidth: 940,
    minHeight: 660,
    title: '百家号发布助手',
    backgroundColor: '#0e1014',
    show: false,
    autoHideMenuBar: true,
    icon: path.join(ROOT, 'ui', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  win.once('ready-to-show', () => win.show());
  embed = new EmbedBrowser(win, ROOT);

  // 有 sing-box 就先把代理内核拉起来（没配分组也不影响）
  try {
    const ipg = require(path.join(ROOT, 'src', 'ipgroups.js'));
    const core = require(path.join(ROOT, 'src', 'proxy-core.js'));
    if (core.binExists()) {
      const nodes = ipg.allNodes().map((x) => x.node);
      if (nodes.length > 0) {
        await core.start(nodes);
        console.log('[proxy] sing-box 已启动，节点数 ' + nodes.length);
      }
    }
  } catch (e) {
    console.log('[proxy] 内核启动失败：' + e.message);
  }
  win.on('closed', () => {
    if (embed) embed.close();
    win = null;
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  await win.loadURL(`http://127.0.0.1:${port}/`);
  Menu.setApplicationMenu(null);

  // 自检模式 34：从界面点击「导入 Cookie」走完整链路
  if (process.env.BJH_SMOKE === '34') {
    const log = (m) => console.log('[S34] ' + m);
    try {
      await new Promise((r) => setTimeout(r, 2500));
      const text = process.env.BJH_COOKIE_LINE || '';
      const res = await win.webContents.executeJavaScript(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        document.querySelector('.nav-item[data-panel=accounts]').click();
        await sleep(300);
        document.getElementById('accImportCookie').click();
        await sleep(200);
        const boxVisible = getComputedStyle(document.getElementById('cookieBox')).display !== 'none';
        document.getElementById('cookieText').value = ${JSON.stringify(text)};
        document.getElementById('cookieGo').click();
        const before = document.getElementById('log').innerText.length;
        let done = false;
        for (let i = 0; i < 60; i++) {
          await sleep(1000);
          const t = document.getElementById('log').innerText;
          if (/完成：\\d+\\/\\d+ 个账号导入成功/.test(t)) { done = true; break; }
        }
        const logs = document.getElementById('log').innerText.split('\\n').filter((l) => l.includes('[导入]')).slice(-6);
        return {
          boxVisible,
          done,
          state: document.getElementById('cookieState').textContent,
          logs,
          accounts: (await api('/api/accounts')).length,
        };
      })()`);
      log(JSON.stringify(res));
    } catch (e) {
      log('FAIL ' + e.message);
    }
    app.quit();
  }

  // 自检模式 33：占位（保留）
  if (process.env.BJH_SMOKE === '33') {
    app.quit();
  }

  // 自检模式 31：全流程走查（空队列 → 加文件 → 队列隔离 → 只填表发布 → 进度 → 数据）
  if (process.env.BJH_SMOKE === '31') {
    const log = (m) => console.log('[S31] ' + m);
    try {
      await new Promise((r) => setTimeout(r, 2500));
      const file = process.env.BJH_SMOKE_FILE;
      const res = await win.webContents.executeJavaScript(`(async () => {
        const out = {};
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const logText = () => document.getElementById('log').innerText;

        document.querySelector('.nav-item[data-panel=publish]').click();
        await sleep(300);
        document.getElementById('logClear').click();
        document.getElementById('pubGo').click();
        await sleep(700);
        out.emptyQueue = logText().trim().split('\\n').pop();

        await addFiles([${JSON.stringify(file)}]);
        await sleep(500);
        out.queueCount = document.getElementById('fileCount').textContent;

        const sel = document.getElementById('pubAccount');
        const opts = [...sel.options].map((o) => o.value).filter(Boolean);
        if (opts.length > 1) {
          sel.value = opts[1]; renderQueue();
          await sleep(300);
          out.otherAccountCount = document.getElementById('fileCount').textContent;
          sel.value = opts[0]; renderQueue();
          await sleep(300);
        }

        document.querySelector('input[name=pubMode][value=dry]').checked = true;
        document.getElementById('logClear').click();
        document.getElementById('pubGo').click();
        await sleep(1800);
        out.jobCardsAtStart = document.querySelectorAll('.jobcard').length;
        out.stateAtStart = document.getElementById('pubState').textContent.trim();

        const seen = new Set();
        for (let i = 0; i < 150; i++) {
          await sleep(1000);
          const card = document.querySelector('.jobcard');
          if (card) {
            seen.add(card.querySelector('.jc-stage').textContent);
            out.lastStage = card.querySelector('.jc-stage').textContent;
            out.lastPct = card.querySelector('.jc-bar i').style.width;
          }
          if (/完成|失败/.test(logText())) break;
        }
        out.stages = [...seen];
        out.logTail = logText().trim().split('\\n').slice(-7);
        await sleep(1200);
        out.jobCardsAfter = document.querySelectorAll('.jobcard').length;
        out.dataState = await api('/api/state').then((s) => ({
          accounts: (s.accounts || []).length,
          recent: (s.recent || []).slice(0, 2).map((r) => r.mode + ':' + (r.ok ? 'ok' : 'fail')),
        }));
        return out;
      })()`);
      log(JSON.stringify(res));
    } catch (e) {
      log('FAIL ' + e.message);
    }
    app.quit();
  }

  // 自检模式 30：分组标签筛选 + 行内换组
  if (process.env.BJH_SMOKE === '30') {
    const log = (m) => console.log('[S30] ' + m);
    try {
      await new Promise((r) => setTimeout(r, 2200));
      const res = await win.webContents.executeJavaScript(`(async () => {
        const out = {};
        document.querySelector('.nav-item[data-panel=accounts]').click();
        await new Promise((r) => setTimeout(r, 400));
        const tabYunnan = [...document.querySelectorAll('[data-ipg-tab]')].find((t) => t.dataset.ipgTab === '云南');
        out.tabs = [...document.querySelectorAll('[data-ipg-tab]')].map((t) => t.dataset.ipgTab + ':' + t.querySelector('.ipg-tab-count').textContent);
        if (tabYunnan) tabYunnan.click();
        await new Promise((r) => setTimeout(r, 400));
        out.yunnanRows = document.querySelectorAll('#accBody tr[data-acc-row]').length;
        out.emptyText = document.querySelector('#accBody').innerText.trim().slice(0, 40);
        // 用行内下拉把 01 换成云南
        document.querySelector('[data-ipg-tab=__all]').click();
        await new Promise((r) => setTimeout(r, 300));
        const sel = document.querySelector('[data-assign="01"]');
        sel.value = '云南';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 1500));
        out.assigned = await api('/api/ipgroups');
        return out;
      })()`);
      log(JSON.stringify({ tabs: res.tabs, yunnanRows: res.yunnanRows, emptyText: res.emptyText, accounts: res.assigned.accounts }));
    } catch (e) {
      log('FAIL ' + e.message);
    }
    app.quit();
  }

  // 自检模式 29：验证「拖账号到分组」
  if (process.env.BJH_SMOKE === '29') {
    const log = (m) => console.log('[S29] ' + m);
    try {
      await new Promise((r) => setTimeout(r, 2200));
      const res = await win.webContents.executeJavaScript(`(async () => {
        await api('/api/ipgroups/add', { name: '拖拽测试组' });
        await loadIpgroups();
        const row = document.querySelector('tr[data-acc-row="01"]');
        const grp = document.querySelector('.ipg-item[data-ipg-name="拖拽测试组"]');
        if (!row || !grp) return { error: 'missing', row: Boolean(row), grp: Boolean(grp) };
        const dt = new DataTransfer();
        row.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
        grp.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
        grp.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
        await new Promise((r) => setTimeout(r, 1800));
        const st = await api('/api/ipgroups');
        return { accounts: st.accounts, groups: st.groups.map((g) => g.name + ':' + g.accountCount) };
      })()`);
      log(JSON.stringify(res));
    } catch (e) {
      log('FAIL ' + e.message);
    }
    app.quit();
  }

  // 自检模式 28：把设置恢复为默认值
  if (process.env.BJH_SMOKE === '28') {
    try {
      await new Promise((r) => setTimeout(r, 2000));
      await win.webContents.executeJavaScript(`(() => {
        document.getElementById('optAutoTitle').checked = true;
        document.getElementById('optAutoCover').checked = true;
        document.getElementById('optBackground').checked = true;
        document.getElementById('optAutoTags').value = '3';
        document.getElementById('optStatement').value = '内容为转载';
        document.getElementById('optGap').value = '180';
        document.querySelector('input[name=pubMode][value=draft]').checked = true;
        saveSettings();
        return true;
      })()`);
      console.log('[S28] 已恢复默认设置');
    } catch (e) {
      console.log('[S28] FAIL ' + e.message);
    }
    app.quit();
  }

  // 自检模式 27：只读设置，验证跨启动是否保留
  if (process.env.BJH_SMOKE === '27') {
    try {
      await new Promise((r) => setTimeout(r, 2500));
      const s = await win.webContents.executeJavaScript(`({
        url: location.href,
        gap: document.getElementById('optGap').value,
        statement: document.getElementById('optStatement').value,
        autoCover: document.getElementById('optAutoCover').checked,
        autoTags: document.getElementById('optAutoTags').value,
        mode: (document.querySelector('input[name=pubMode]:checked') || {}).value,
        account: document.getElementById('pubAccount').value,
      })`);
      console.log('[S27] ' + JSON.stringify(s));
    } catch (e) {
      console.log('[S27] FAIL ' + e.message);
    }
    app.quit();
  }

  // 自检模式 26：验证设置记忆（改设置 → 重载 → 是否保留）
  if (process.env.BJH_SMOKE === '26') {
    const log = (m) => console.log('[S26] ' + m);
    try {
      await new Promise((r) => setTimeout(r, 2000));
      await win.webContents.executeJavaScript(`(() => {
        document.getElementById('optGap').value = '600';
        document.getElementById('optStatement').value = '无需声明';
        document.getElementById('optAutoCover').checked = false;
        document.getElementById('optAutoTags').value = '2';
        document.querySelector('input[name=pubMode][value=publish]').checked = true;
        saveSettings();
        return true;
      })()`);
      log('已修改并保存');
      await win.webContents.reload();
      await new Promise((r) => setTimeout(r, 3000));
      const after = await win.webContents.executeJavaScript(`({
        gap: document.getElementById('optGap').value,
        statement: document.getElementById('optStatement').value,
        autoCover: document.getElementById('optAutoCover').checked,
        autoTags: document.getElementById('optAutoTags').value,
        mode: (document.querySelector('input[name=pubMode]:checked') || {}).value,
      })`);
      log('重载后=' + JSON.stringify(after));
    } catch (e) {
      log('FAIL ' + e.message);
    }
    app.quit();
  }

  // 自检模式 20：一次性摸清创作声明弹窗到底怎么才能选中 + 怎么才能关掉
  if (process.env.BJH_SMOKE === '20') {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const log = (m) => console.log('[S20] ' + m);
    try {
      const { BgBrowser } = require('./bg-browser');
      const b = new BgBrowser(ROOT, process.env.BJH_EMBED_ACCOUNT || '01');
      await b.load('https://baijiahao.baidu.com/builder/rc/edit?type=videoV2');
      for (let i = 0; i < 30; i++) {
        if (await b.exec(`document.querySelectorAll('input[type=file]').length > 0`)) break;
        await sleep(1200);
      }
      await b.uploadFile('input[type=file]', process.env.BJH_SMOKE_FILE);
      for (let i = 0; i < 40; i++) {
        if (await b.exec(`!!document.querySelector('[class*="contentEdit"]')`)) break;
        await sleep(1200);
      }
      await sleep(3000);

      // 打开弹窗
      await b.exec(`(() => { const i = document.querySelector('input[placeholder*="创作声明"]'); if (i) i.click(); return true; })()`);
      await sleep(1500);

      const footer = await b.exec(`(() => {
        const m = document.querySelector('.cheetah-modal-root');
        if (!m) return null;
        const btns = [...m.querySelectorAll('button')].map((x) => ({ t: (x.innerText || '').trim(), cls: (x.className || '').toString().slice(0, 60), disabled: x.disabled }));
        const wraps = [...m.querySelectorAll('label.cheetah-radio-wrapper')].length;
        const inputs = [...m.querySelectorAll('input[type=radio]')].length;
        return { btns, wraps, inputs, html: m.innerHTML.length };
      })()`);
      log('FOOTER=' + JSON.stringify(footer));

      // 逐种方式尝试，并记录状态
      const tries = [];
      const probe = async (name, js) => {
        try {
          const r = await b.exec(js);
          tries.push({ name, r });
        } catch (e) {
          tries.push({ name, err: e.message });
        }
        await sleep(700);
      };

      await probe('label.dispatch-mouse', `(() => {
        const span = [...document.querySelectorAll('span')].find((e) => (e.innerText || '').trim() === '内容为转载');
        const wrap = span && span.closest('div');
        const label = wrap && wrap.querySelector('label');
        if (!label) return 'no-label';
        for (const t of ['mousedown', 'mouseup', 'click']) {
          label.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window }));
        }
        const input = label.querySelector('input');
        return { checked: input.checked, aria: label.getAttribute('aria-checked') };
      })()`);

      await probe('footer-primary-js', `(() => {
        const m = document.querySelector('.cheetah-modal-root');
        if (!m) return 'no-modal';
        const btns = [...m.querySelectorAll('button')];
        const ok = btns.find((x) => (x.innerText || '').trim() === '确定') || btns[btns.length - 1];
        if (!ok) return 'no-btn';
        ok.click();
        return { clicked: (ok.innerText || '').trim(), disabled: ok.disabled };
      })()`);

      const after = await b.exec(`(() => {
        const m = document.querySelector('.cheetah-modal-root');
        return { modalOpen: Boolean(m), radiosChecked: [...document.querySelectorAll('input[type=radio]')].filter((r) => r.checked).length };
      })()`);
      log('AFTER=' + JSON.stringify(after));
      log('TRIES=' + JSON.stringify(tries));
      b.close();
    } catch (e) {
      log('FAIL ' + e.message);
    }
    app.quit();
  }

  // 自检模式 14：验证文件队列按账号隔离
  if (process.env.BJH_SMOKE === '14') {
    const log = (m) => console.log('[S14] ' + m);
    try {
      await new Promise((r) => setTimeout(r, 1200));
      const fileA = process.env.BJH_SMOKE_FILE;
      const fileB = 'D:\\Shandou\\下载保存目录\\抖音\\博德之门3 信仰之跃试炼如何安全稳定通过（无bug）.mp4';
      const res = await win.webContents.executeJavaScript(`(async () => {
        const sel = document.getElementById('pubAccount');
        const opts = [...sel.options].map((o) => o.value).filter(Boolean);
        if (opts.length < 2) return { error: 'need 2 accounts', opts };
        sel.value = opts[0]; renderQueue();
        await addFiles([${JSON.stringify(fileA)}]);
        const a1 = qlist().length;
        sel.value = opts[1]; renderQueue();
        const b0 = qlist().length;
        await addFiles([${JSON.stringify(fileB)}]);
        const b1 = qlist().length;
        sel.value = opts[0]; renderQueue();
        const a2 = qlist().length;
        const aTitle = qlist()[0] ? qlist()[0].title : null;
        return { opts, a1, b0, b1, a2, aTitle };
      })()`);
      log(JSON.stringify(res));
    } catch (e) {
      log('FAIL ' + e.message);
    }
    app.quit();
  }

  // 自检模式 13：两个账号并行（各自隐藏窗口）
  if (process.env.BJH_SMOKE === '13') {
    const log = (m) => console.log('[S13] ' + m);
    try {
      const { BgBrowser } = require('./bg-browser');
      const { publishQueue } = require('./embed-publish');
      const file = process.env.BJH_SMOKE_FILE;
      const t0 = Date.now();
      const run = async (acc) => {
        const browser = new BgBrowser(ROOT, acc);
        try {
          const r = await publishQueue(
            browser,
            { account: acc, mode: 'dry', items: [{ file, title: '并行自检-' + acc }], autoCover: true, autoTags: 1, hooks: {} },
            (m) => log(acc + ' | ' + m)
          );
          return { acc, ok: r.every((x) => x.ok), seconds: Math.round((Date.now() - t0) / 1000) };
        } finally {
          browser.close();
        }
      };
      const out = await Promise.all([run('01'), run('02')]);
      log('PARALLEL=' + JSON.stringify(out) + ' total=' + Math.round((Date.now() - t0) / 1000) + 's');
    } catch (e) {
      log('FAIL ' + e.message);
    }
    app.quit();
  }

  // 自检模式 12：后台隐藏窗口发布（不做任何界面展示）
  if (process.env.BJH_SMOKE === '12') {
    const log = (m) => console.log('[S12] ' + m);
    try {
      const { BgBrowser } = require('./bg-browser');
      const { publishQueue } = require('./embed-publish');
      const account = process.env.BJH_EMBED_ACCOUNT || '01';
      const browser = new BgBrowser(ROOT, account);
      const t0 = Date.now();
      const results = await publishQueue(
        browser,
        {
          account,
          mode: process.env.BJH_SMOKE_MODE || 'dry',
          items: [{ file: process.env.BJH_SMOKE_FILE, title: process.env.BJH_SMOKE_TITLE || '后台发布自检' }],
          autoCover: true,
          autoTags: 2,
          hooks: {
            onAssist: async (p) => {
              log('ASSIST_PROMPT=' + p);
              const v = browser.show({ x: 140, y: 90, width: 1280, height: 820 });
              log('VISIBLE=' + v);
            },
            onAssistEnd: async () => {
              browser.hide();
              log('HIDDEN');
            },
          },
        },
        log
      );
      log('DONE in ' + Math.round((Date.now() - t0) / 1000) + 's results=' + JSON.stringify(results.map((r) => ({ ok: r.ok, error: r.error }))));
      browser.close();
    } catch (e) {
      log('FAIL ' + e.message);
    }
    app.quit();
  }

  // 自检模式 11：抓创作声明弹窗的真实 DOM 结构
  if (process.env.BJH_SMOKE === '11') {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const log = (m) => console.log('[S11] ' + m);
    try {
      embed.setBounds({ x: 20, y: 190, width: 1100, height: 470 });
      await embed.open(process.env.BJH_EMBED_ACCOUNT || '01');
      log('opened');
      try {
        await embed.view.webContents.loadURL('https://baijiahao.baidu.com/builder/rc/edit?type=videoV2');
      } catch {}
      for (let i = 0; i < 30; i++) {
        if (await embed.exec(`document.querySelectorAll('input[type=file]').length > 0`)) break;
        await sleep(1200);
      }
      await embed.uploadFile('input[type=file]', process.env.BJH_SMOKE_FILE);
      for (let i = 0; i < 40; i++) {
        if (await embed.exec(`!!document.querySelector('[class*="contentEdit"]')`)) break;
        await sleep(1200);
      }
      await sleep(3000);
      await embed.exec(`(() => { const i = document.querySelector('input[placeholder*="创作声明"]'); if (i) i.click(); return !!i; })()`);
      await sleep(2000);
      log('modal clicked');

      const dump = await embed.exec(`(() => {
        const hits = [...document.querySelectorAll('*')].filter((e) => {
          const t = (e.childElementCount === 0 ? (e.innerText || '') : '').trim();
          return t === '内容为转载';
        });
        const pick = hits.map((e) => {
          let chain = [];
          let cur = e;
          for (let i = 0; i < 4 && cur; i++) {
            chain.push({ tag: cur.tagName, cls: (cur.className || '').toString().slice(0, 60) });
            cur = cur.parentElement;
          }
          return { html: (e.outerHTML || '').slice(0, 300), chain, parentHtml: e.parentElement ? e.parentElement.outerHTML.slice(0, 500) : null };
        });
        const modal = document.querySelector('.passMod_dialog-wrapper.passMod_show') ||
          [...document.querySelectorAll('[class*="dialog"], [class*="modal"]')].find((m) => /必选声明/.test(m.innerText || ''));
        return { count: hits.length, pick, modalClass: modal ? (modal.className || '').toString().slice(0, 120) : null, modalHtml: modal ? modal.outerHTML.slice(0, 6000) : null };
      })()`);

      fs.writeFileSync(path.join(ROOT, 'out', 'modal-dump.json'), JSON.stringify(dump, null, 2), 'utf8');
      log('count=' + dump.count + ' modalClass=' + dump.modalClass);
    } catch (e) {
      log('FAIL ' + e.message);
    }
    app.quit();
  }

  // 自检模式 10：走界面按钮，验证「内嵌发布」整条 IPC 链路
  if (process.env.BJH_SMOKE === '10') {
    const log = (m) => console.log('[S10] ' + m);
    try {
      await new Promise((r) => setTimeout(r, 1200));
      const file = process.env.BJH_SMOKE_FILE;
      await win.webContents.executeJavaScript(`addFiles([${JSON.stringify(file)}])`);
      await new Promise((r) => setTimeout(r, 800));
      log('queue ready');
      await win.webContents.executeJavaScript(`(async () => {
        document.querySelector('input[name=pubMode][value=dry]').checked = true;
        await document.getElementById('pubGoEmbed').onclick();
        return true;
      })()`);
      log('ui publish finished');
      await new Promise((r) => setTimeout(r, 1500));
      const logs = await win.webContents.executeJavaScript(`document.getElementById('log').innerText`);
      log('LOG_TAIL=' + String(logs).split('\n').slice(-8).join(' / '));
    } catch (e) {
      log('FAIL ' + e.message);
    }
    app.quit();
  }

  // 自检模式 9：在内嵌浏览器里跑发布流程（模式由 BJH_SMOKE_MODE 决定）
  if (process.env.BJH_SMOKE === '9') {
    const log = (m) => console.log('[S9] ' + m);
    try {
      embed.setBounds({ x: 20, y: 190, width: 1100, height: 470 });
      await embed.open(process.env.BJH_EMBED_ACCOUNT || '01');
      log('embed opened');
      const { publishOne } = require('./embed-publish');
      const { makeTitle } = require(path.join(ROOT, 'src', 'titlegen.js'));
      const file = process.env.BJH_SMOKE_FILE;
      const title = process.env.BJH_SMOKE_TITLE || makeTitle(file);
      const mode = process.env.BJH_SMOKE_MODE || 'dry';
      log('mode=' + mode + ' title=' + title);
      const r = await publishOne(embed, { file, title, mode, autoCover: true, autoTags: 2 }, log);
      log('RESULT=' + JSON.stringify(r));

      // 成功后抓一张真实屏幕图，作为现场证据
      const { screen, desktopCapturer } = require('electron');
      const disp = screen.getPrimaryDisplay();
      const full = {
        width: Math.round(disp.size.width * disp.scaleFactor),
        height: Math.round(disp.size.height * disp.scaleFactor),
      };
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: full });
      if (sources[0]) {
        const img = sources[0].thumbnail;
        const b = win.getBounds();
        const k = img.getSize().width / disp.size.width;
        const cropped = img.crop({
          x: Math.max(0, Math.round(b.x * k)),
          y: Math.max(0, Math.round(b.y * k)),
          width: Math.min(img.getSize().width, Math.round(b.width * k)),
          height: Math.min(img.getSize().height, Math.round(b.height * k)),
        });
        const f = path.join(ROOT, 'out', `embed-publish-${Date.now()}.png`);
        fs.writeFileSync(f, cropped.toPNG());
        log('SHOT=' + f);
      }
    } catch (e) {
      log('FAIL ' + e.message);
    }
    app.quit();
  }

  // 自检模式 8：最小实验，判断 WebContentsView 在本机是否真的在绘制
  if (process.env.BJH_SMOKE === '8') {
    const log = (m) => console.log('[S8] ' + m);
    try {
      const { WebContentsView } = require('electron');
      const v = new WebContentsView({ webPreferences: { sandbox: true } });
      win.contentView.addChildView(v);
      v.setBounds({ x: 40, y: 200, width: 900, height: 400 });
      log('view added, visible=' + (typeof v.getVisible === 'function' ? v.getVisible() : 'n/a'));
      await v.webContents.loadURL('data:text/html,<body style="margin:0;background:%23ff3b30"><h1 style="color:white;font:48px sans-serif">VIEW OK</h1></body>');
      log('data page loaded');
      await new Promise((r) => setTimeout(r, 2500));

      const shot1 = await Promise.race([
        v.webContents.capturePage().then((i) => 'capturePage size=' + JSON.stringify(i.getSize())),
        new Promise((_r, rej) => setTimeout(() => rej(new Error('capturePage timeout')), 6000)),
      ]).catch((e) => 'ERR ' + e.message);
      log(shot1);

      const cdp = await Promise.race([
        (async () => {
          const dbg = v.webContents.debugger;
          if (!dbg.isAttached()) dbg.attach('1.3');
          const { data } = await dbg.sendCommand('Page.captureScreenshot', { format: 'png' });
          return 'cdp png_len=' + data.length;
        })(),
        new Promise((_r, rej) => setTimeout(() => rej(new Error('cdp timeout')), 6000)),
      ]).catch((e) => 'ERR ' + e.message);
      log(cdp);

      const winShot = await win.webContents.capturePage();
      log('main win capture size=' + JSON.stringify(winShot.getSize()));
    } catch (e) {
      log('FAIL ' + e.message);
    }
    app.quit();
  }

  // 自检模式 7：主进程内逐步打点，定位内嵌浏览器卡在哪
  if (process.env.BJH_SMOKE === '7') {
    const log = (m) => console.log('[S7] ' + m + ' (+' + Math.round(process.uptime()) + 's)');
    try {
      log('start');
      embed.setBounds({ x: 20, y: 190, width: 1100, height: 470 });
      log('bounds set');
      const t0 = Date.now();
      const r = await embed.open(process.env.BJH_EMBED_ACCOUNT || '01');
      log('open done in ' + (Date.now() - t0) + 'ms ' + JSON.stringify(r));
      await new Promise((r2) => setTimeout(r2, 3000));
      log('url=' + embed.view.webContents.getURL());
      const shot = await Promise.race([
        embed.screenshot().then((d) => 'png_len=' + d.length),
        new Promise((_res, rej) => setTimeout(() => rej(new Error('shot timeout 8s')), 8000)),
      ]);
      log('shot ' + shot);
    } catch (e) {
      log('FAIL ' + e.message);
    }
    app.quit();
  }

  // 自检模式 6：走界面流程打开内嵌浏览器，再抓窗口截图验证真实渲染
  if (process.env.BJH_SMOKE === '6') {
    try {
      await new Promise((r) => setTimeout(r, 1500));
      await win.webContents.executeJavaScript(
        `(async () => {
           const s = document.getElementById('pubAccount');
           if (s && s.options.length) s.selectedIndex = 0;
           await embedOpenFor(s && s.value ? s.value : '01');
           return true;
         })()`
      );
      await new Promise((r) => setTimeout(r, 7000));
      console.log('EMBED_BOUNDS=' + JSON.stringify(embed ? embed.bounds : null));
      console.log('EMBED_VIEW=' + JSON.stringify(embed && embed.view ? embed.view.getBounds() : null));
      const { screen } = require('electron');
      const disp = screen.getPrimaryDisplay();
      const full = { width: Math.round(disp.size.width * disp.scaleFactor), height: Math.round(disp.size.height * disp.scaleFactor) };
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: full });
      const src = sources[0];
      if (src) {
        const img = src.thumbnail;
        const b = win.getBounds();
        const k = img.getSize().width / disp.size.width;
        const cropped = img.crop({
          x: Math.max(0, Math.round(b.x * k)),
          y: Math.max(0, Math.round(b.y * k)),
          width: Math.min(img.getSize().width, Math.round(b.width * k)),
          height: Math.min(img.getSize().height, Math.round(b.height * k)),
        });
        const f = path.join(ROOT, 'out', `embed-screen-${Date.now()}.png`);
        fs.writeFileSync(f, cropped.toPNG());
        console.log('SMOKE6_SHOT=' + f);
        console.log('BOUNDS=' + JSON.stringify(b) + ' viewBounds=' + JSON.stringify(embed.bounds));
      } else {
        console.log('SMOKE6_SHOT=none');
      }
      const st = await embed.exec(`(() => { const t = (document.body && document.body.innerText) || ''; return { len: t.length, url: location.href }; })()`);
      console.log('EMBED_STATE=' + JSON.stringify(st));
    } catch (e) {
      console.error('SMOKE6_FAIL=' + e.message);
    }
    app.quit();
  }

  // 自检模式 5：验证内嵌浏览器能否复用现有登录态
  if (process.env.BJH_SMOKE === '5') {
    try {
      await new Promise((r) => setTimeout(r, 800));
      embed.setBounds({ x: 0, y: 0, width: 1200, height: 800 });
      const t0 = Date.now();
      const r = await embed.open(process.env.BJH_EMBED_ACCOUNT || '01');
      await new Promise((r2) => setTimeout(r2, 3500));
      const info = await embed.exec(`(() => {
        const t = (document.body && document.body.innerText) || '';
        return { len: t.length, login: /立即登录|登录\\/注册百家号/.test(t), head: t.replace(/\\s+/g, ' ').slice(0, 160) };
      })()`);
      const b64 = await embed.screenshot();
      const f = path.join(ROOT, 'out', `embed-test-${Date.now()}.png`);
      fs.writeFileSync(f, Buffer.from(b64, 'base64'));
      console.log('EMBED_OPEN=' + JSON.stringify(r));
      console.log('EMBED_INFO=' + JSON.stringify(info));
      console.log('EMBED_MS=' + (Date.now() - t0));
      console.log('EMBED_SHOT=' + f);
    } catch (e) {
      console.error('SMOKE5_FAIL=' + e.message);
    }
    app.quit();
  }

  // 自检模式 4：伪造一帧「发布画面」，验证小窗显示
  if (process.env.BJH_SMOKE === '4') {
    try {
      await new Promise((r) => setTimeout(r, 1200));
      const shot = await win.webContents.capturePage();
      const jpeg = shot.toJPEG(58).toString('base64');
      const base = `http://127.0.0.1:${port}`;
      await fetch(base + '/api/view/frame', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'smoke', data: jpeg, w: 1440, h: 900 }),
      });
      await new Promise((r) => setTimeout(r, 2000));
      const capImg = await win.webContents.capturePage();
      fs.writeFileSync(path.join(ROOT, 'out', `window-preview-${Date.now()}.png`), capImg.toPNG());
      console.log('SMOKE_SHOT=preview');
    } catch (e) {
      console.error('SMOKE4_FAIL=' + e.message);
    }
    app.quit();
  }

  // 自检模式 3：伪造一次验证会话，验证「画面推到软件里」这条链路和面板样式
  if (process.env.BJH_SMOKE === '3') {
    try {
      await new Promise((r) => setTimeout(r, 1200));
      const shot = await win.webContents.capturePage();
      const jpeg = shot.toJPEG(62).toString('base64');
      const base = `http://127.0.0.1:${port}`;
      const started = await (await fetch(base + '/api/captcha/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dir: ROOT, width: 1440, height: 900 }),
      })).json();
      await fetch(base + '/api/captcha/frame', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: started.id, seq: 1, data: jpeg, w: 1440, h: 900 }),
      });
      await new Promise((r) => setTimeout(r, 2500));
      const capImg = await win.webContents.capturePage();
      fs.writeFileSync(path.join(ROOT, 'out', `window-captcha-${Date.now()}.png`), capImg.toPNG());
      console.log('SMOKE_SHOT=captcha');
      const cur = await (await fetch(base + '/api/captcha/current')).json();
      console.log('CAPTCHA_SESSION=' + JSON.stringify(cur.active));

      // 模拟一次拖动，验证界面事件能回传到服务端
      await win.webContents.executeJavaScript(`(() => {
        const img = document.getElementById('capImg');
        const r = img.getBoundingClientRect();
        const fire = (el, type, fx, fy) => el.dispatchEvent(new PointerEvent(type, {
          bubbles: true, cancelable: true, pointerId: 1,
          clientX: r.left + r.width * fx, clientY: r.top + r.height * fy,
        }));
        fire(img, 'pointerdown', 0.2, 0.5);
        fire(img, 'pointermove', 0.35, 0.5);
        fire(img, 'pointermove', 0.5, 0.5);
        fire(window, 'pointerup', 0.62, 0.5);
        return true;
      })()`);
      await new Promise((r) => setTimeout(r, 900));
      const evs = await (await fetch(base + '/api/captcha/events?id=' + started.id + '&since=0')).json();
      console.log('CAPTCHA_EVENTS=' + JSON.stringify(evs.events));
    } catch (e) {
      console.error('SMOKE3_FAIL=' + e.message);
    }
    app.quit();
  }

  // 自检模式 2：验证「界面 → 本地服务 → 子进程」整条链路是否通
  if (process.env.BJH_SMOKE === '2') {
    await new Promise((r) => setTimeout(r, 1500));
    try {
      const r = await win.webContents.executeJavaScript(`(async () => {
        const res = await fetch('/api/publish', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ account: 'smoketest', file: 'inbox/__nope__.mp4', title: '自检测试标题八个字符', mode: 'dry' }),
        });
        const j = await res.json();
        await new Promise((r) => setTimeout(r, 5000));
        let logText = '';
        try {
          logText = await (await fetch('/api/logs/' + j.id)).text();
        } catch (e) {
          logText = 'SSE_FAIL:' + e.message;
        }
        return { job: j, logText: logText.slice(0, 800) };
      })()`);
      console.log('SMOKE2=' + JSON.stringify(r));
    } catch (e) {
      console.error('SMOKE2_FAIL=' + e.message);
    }
    app.quit();
  }

  // 自检模式：逐页截窗口图再退出，供开发侧验证界面
  if (process.env.BJH_SMOKE === '1') {
    const outDir = path.join(ROOT, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const stamp = Date.now();
    const grab = async (tag) => {
      const img = await win.webContents.capturePage();
      const f = path.join(outDir, `window-${tag}-${stamp}.png`);
      fs.writeFileSync(f, img.toPNG());
      console.log('SMOKE_SHOT=' + f);
    };
    try {
      await new Promise((r) => setTimeout(r, 2500));
      await win.webContents.executeJavaScript(
        'addFiles(' +
          JSON.stringify([
            'D:\\Shandou\\下载保存目录\\抖音\\博德之门3 信仰之跃试炼如何安全稳定通过（无bug）.mp4',
            'D:\\Shandou\\下载保存目录\\抖音\\双轻拍背部，有感觉吗？我转你也转.mp4',
            'D:\\Shandou\\下载保存目录\\抖音\\感受我的痛苦 一招误判，满盘皆输.mp4',
          ]) +
          ')'
      );
      await new Promise((r) => setTimeout(r, 1200));
      await grab('publish');
      if (process.env.BJH_SMOKE_IMPORT === '1') {
        await win.webContents.executeJavaScript(`(() => {
          document.querySelector('.nav-item[data-panel=accounts]').click();
          document.getElementById('accImportCookie').click();
          document.getElementById('cookieText').value =
            '春花得意漫天----0----bjhStoken=71d5d883…;BDUSS=BsN0Mx…;STOKEN=2fb47e…;\\n' +
            '夏天微风飘摇----0----bjhStoken=1458b79e…;BDUSS=JnY3pk…;STOKEN=68dfce…;';
          return true;
        })()`);
        await new Promise((r) => setTimeout(r, 500));
        const img2 = await win.webContents.capturePage();
        const f2 = path.join(ROOT, 'out', 'window-cookie-import.png');
        fs.writeFileSync(f2, img2.toPNG());
        console.log('SMOKE_SHOT=' + f2);

        await win.webContents.executeJavaScript(`(() => {
          document.getElementById('cookieCancel').click();
          document.getElementById('accExportCookie').click();
          document.getElementById('exportDir').value = 'D:\\\\账号备份';
          return true;
        })()`);
        await new Promise((r) => setTimeout(r, 400));
        const img3 = await win.webContents.capturePage();
        const f3 = path.join(ROOT, 'out', 'window-cookie-export.png');
        fs.writeFileSync(f3, img3.toPNG());
        console.log('SMOKE_SHOT=' + f3);
        await win.webContents.executeJavaScript(`document.getElementById('exportCancel').click()`);
      }
      await win.webContents.executeJavaScript('document.querySelector(\'[data-panel="accounts"]\').click()');
      await new Promise((r) => setTimeout(r, 500));
      await win.webContents.executeJavaScript('document.getElementById("accAdd").click()');
      await new Promise((r) => setTimeout(r, 500));
      await grab('accounts');
      await win.webContents.executeJavaScript('document.querySelector(\'[data-panel="data"]\').click()');
      await new Promise((r) => setTimeout(r, 1200));
      await grab('data');
      await win.webContents.executeJavaScript('document.querySelector(\'[data-panel="tm"]\').click()');
      await new Promise((r) => setTimeout(r, 1500));
      await grab('tm');
    } catch (e) {
      console.error('SMOKE_FAIL=' + e.message);
    }
    app.quit();
  }
}

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

if (gotLock) {
  app.setAppUserModelId('com.bjh.publishassistant');
  app.whenReady().then(createWindow).catch((err) => {
    console.error('启动失败：' + err.message);
    dialog.showErrorBox('启动失败', err.message);
    app.quit();
  });
}

app.on('window-all-closed', () => {
  if (httpServer) httpServer.close();
  app.quit();
});
