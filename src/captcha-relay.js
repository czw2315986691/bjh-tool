'use strict';
const { hasCaptcha, shot } = require('./dom');

async function post(base, path, body) {
  const r = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return r.json();
}

async function get(base, path) {
  const r = await fetch(base + path);
  return r.json();
}

/** 把 app 里发来的一次指针事件转成浏览器内的真实鼠标事件 */
async function inject(client, ev, vp) {
  const x = Math.round((ev.x || 0) * vp.width);
  const y = Math.round((ev.y || 0) * vp.height);
  const type = ev.type === 'down' ? 'mousePressed' : ev.type === 'up' ? 'mouseReleased' : 'mouseMoved';
  try {
    await client.send('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      button: ev.type === 'move' ? 'none' : 'left',
      buttons: ev.type === 'up' ? 0 : 1,
      clickCount: ev.type === 'move' ? 0 : 1,
    });
  } catch {
    /* 单次事件失败不影响整体 */
  }
}

/**
 * 在软件窗口里完成验证：
 * - 浏览器画面按帧推给界面（JPEG，约 3 帧/秒）
 * - 界面上的拖动/点击按归一化坐标回传，注入到浏览器
 * 这只是交互位置的搬运，验证本身仍由人完成。
 */
async function runInApp(page, dir, base, maxSec = 300) {
  const vp = page.viewportSize() || { width: 1440, height: 900 };
  const start = await post(base, '/api/captcha/start', { dir, width: vp.width, height: vp.height });
  if (!start || !start.id) throw new Error('无法建立验证会话');
  const id = start.id;

  let stopped = false;
  let seq = 0;
  const deadline = Date.now() + maxSec * 1000;

  const frameLoop = (async () => {
    while (!stopped && Date.now() < deadline) {
      try {
        const buf = await page.screenshot({ type: 'jpeg', quality: 55 });
        await post(base, '/api/captcha/frame', {
          id,
          seq: ++seq,
          data: buf.toString('base64'),
          w: vp.width,
          h: vp.height,
        });
      } catch {
        /* 帧失败继续 */
      }
      // 验证阶段提高到约 7 帧/秒，拖动跟手一些
      await new Promise((r) => setTimeout(r, 140));
    }
  })();

  const eventLoop = (async () => {
    let since = 0;
    while (!stopped && Date.now() < deadline) {
      try {
        const r = await get(base, `/api/captcha/events?id=${id}&since=${since}`);
        for (const ev of r.events || []) {
          since = Math.max(since, ev.n);
          await inject(ev.client || (await page.context().newCDPSession(page)), ev, vp);
        }
      } catch {
        /* ignore */
      }
      await new Promise((r) => setTimeout(r, 120));
    }
  })();

  // 等验证消失
  let passed = false;
  while (Date.now() < deadline) {
    await page.waitForTimeout(1000);
    try {
      if (!(await hasCaptcha(page))) {
        passed = true;
        break;
      }
    } catch {
      /* ignore */
    }
  }

  stopped = true;
  await Promise.allSettled([frameLoop, eventLoop]);
  await post(base, '/api/captcha/end', { id }).catch(() => {});
  if (passed) await shot(page, dir, 'captcha-passed');
  return passed;
}

module.exports = { runInApp };
