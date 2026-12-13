'use strict';

const EDIT_URL = 'https://baijiahao.baidu.com/builder/rc/edit?type=videoV2';
const DRAFT_LIST = 'https://baijiahao.baidu.com/builder/rc/content?collection=draft';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 需要人接手的步骤：把控制权交给用户，等他做完再自动继续。
 * 这是内嵌浏览器的核心价值：卡住时不用跳出流程。
 */
async function assist(embed, opts, log) {
  log('✋ 需要你操作：' + opts.prompt);
  const waitText =
    opts.timeoutSec >= 60 ? Math.round(opts.timeoutSec / 60) + ' 分钟' : opts.timeoutSec + ' 秒';
  log('   做完后我会自动继续（最多等 ' + waitText + '）');
  if (opts.onAssist) {
    try {
      await opts.onAssist(opts.prompt);
    } catch {}
  }
  const deadline = Date.now() + opts.timeoutSec * 1000;
  try {
    while (Date.now() < deadline) {
      await sleep(1500);
      try {
        if (await opts.check()) {
          log('✓ 检测到你已完成，自动继续');
          return true;
        }
      } catch {
        /* 页面切换中 */
      }
    }
    throw new Error('等待你操作超时：' + opts.prompt);
  } finally {
    if (opts.onAssistEnd) {
      try {
        await opts.onAssistEnd();
      } catch {}
    }
  }
}

/** 轮询页面条件，直到返回真值或超时 */
async function waitFor(embed, expr, timeoutMs, label, log) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const v = await embed.exec(expr);
      if (v) return v;
    } catch {
      /* 页面切换中 */
    }
    await sleep(1200);
  }
  throw new Error('等待超时：' + label);
}

const CLICK_BUTTON = (label) => `(() => {
  const b = [...document.querySelectorAll('button')].find((x) => (x.innerText || '').trim() === ${JSON.stringify(label)});
  if (!b) return false;
  b.click();
  return true;
})()`;

const CLICK_TEXT = (text) => `(() => {
  const els = [...document.querySelectorAll('div, span, label, li, button')];
  const hit = els.find((e) => (e.innerText || '').trim() === ${JSON.stringify(text)} && e.getBoundingClientRect().width > 0);
  if (!hit) return false;
  hit.click();
  return true;
})()`;

/**
 * 在内嵌浏览器里发布一条视频。
 * 全程 DOM 驱动，不截图、不需要外部窗口。
 */
async function publishOne(embed, opts, log, hooks) {
  const { file, title, mode, autoCover, autoTags } = opts;
  const steps = [];
  const say = (m) => {
    steps.push(m);
    if (log) log(m);
  };

  // 1) 打开编辑页
  say('[1/9] 打开发布页');
  try {
    await embed.load(EDIT_URL);
  } catch {
    /* 重定向可能导致 ERR_ABORTED */
  }
  // 缩放会让 CDP 注入的鼠标坐标偏移，自动操作期间强制 1:1
  try {
    if (embed.view) embed.view.webContents.setZoomFactor(1);
    else if (embed.wc) embed.wc.setZoomFactor(1);
  } catch {}
  await waitFor(embed, `document.querySelectorAll('input[type=file]').length > 0`, 40000, '发布页文件输入框', log);

  // 2) 上传视频
  say('[2/9] 上传视频文件');
  await embed.uploadFile('input[type=file]', file);

  // 3) 等编辑器骨架
  say('[3/9] 等待编辑器就绪');
  await waitFor(
    embed,
    `!!document.querySelector('[class*="contentEdit"]') && [...document.querySelectorAll('button')].some((b) => (b.innerText || '').trim() === '存草稿')`,
    90000,
    '编辑器',
    log
  );

  // 4) 等视频元素出现（素材就绪），再按大小留余量
  say('[4/9] 等待素材解析');
  await waitFor(embed, `document.querySelectorAll('video').length > 0`, 120000, '视频元素', log);
  const sizeMB = file ? Number((await import('fs')).statSync(file).size) / 1024 / 1024 : 10;
  const grace = Math.min(45, Math.max(6, Math.round(sizeMB * 0.5)));
  say(`    素材较大，额外等待 ${grace} 秒`);
  await sleep(grace * 1000);

  // 5) 填作品描述（contenteditable，两级兜底）
  say('[5/9] 填写标题/作品描述');
  const FILL = (text) => `(() => {
    const want = ${JSON.stringify(text)};
    const el = document.querySelector('[class*="contentEdit"]');
    if (!el) return { ok: false, text: '' };

    el.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
    document.execCommand('insertText', false, want);
    if ((el.innerText || '').trim() === want) return { ok: true, text: want, via: 'execCommand' };

    // 兜底：直接改 DOM 并派发 input 事件
    el.innerText = want;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: want }));
    return { ok: (el.innerText || '').trim() === want, text: (el.innerText || '').trim(), via: 'dom' };
  })()`;

  let filled = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const typed = await embed.typeInto('[class*="contentEdit"]', title);
    if (attempt === 1) say('    描述框数量：' + (typed && typed.count));
    if (typed && typed.ok) {
      filled = { ok: true, text: typed.text, via: 'cdp-keyboard' };
      break;
    }
    say(`    第 ${attempt} 次填写未成功，实际「${((typed && typed.text) || '').slice(0, 24)}」`);
    await sleep(1000);
  }
  if (!filled || !filled.ok) {
    throw new Error('作品描述没填进去，实际内容：' + (filled && filled.text));
  }
  say('    描述已写入（' + (filled.via || '') + '）');

  // 6) 封面
  if (autoCover) {
    say('[6/9] 选择平台推荐封面');
    const picked = await embed.exec(`(() => {
      const list = [...document.querySelectorAll('[class*="coverWrapper"]')].filter((e) => e.getBoundingClientRect().width >= 150);
      if (!list.length) return false;
      list[0].click();
      return true;
    })()`);
    if (picked) {
      await sleep(1600);
      await embed.exec(CLICK_BUTTON('确定'));
      await sleep(1200);
    } else {
      say('    没找到推荐封面，跳过');
    }
  }

  // 7) 话题
  const tagCount = Number(autoTags) || 0;
  if (tagCount > 0) {
    say(`[7/9] 自动插入 ${tagCount} 个话题`);
    const used = [];
    for (let i = 0; i < tagCount; i++) {
      const opened = await embed.exec(`(() => {
        const b = [...document.querySelectorAll('[class*="actionButtonInner"]')].find((e) => (e.innerText || '').includes('话题'));
        if (!b) return false;
        b.click();
        return true;
      })()`);
      if (!opened) break;
      await sleep(1500);
      const picked = await embed.exec(`(() => {
        const used = ${JSON.stringify(used)};
        const cands = [...document.querySelectorAll('div, span, li, button')]
          .filter((e) => { const t = (e.innerText || '').trim(); return t.length <= 24 && /^#\\s?.{1,20}?#$/.test(t) && !used.includes(t); });
        if (!cands.length) return null;
        const t = cands[0].innerText.trim();
        cands[0].click();
        return t;
      })()`);
      if (!picked) break;
      used.push(picked);
      await sleep(900);
    }
    await embed.exec(`document.body.click()`);
  }

  // 8) 创作声明（发布必选）：能自动就自动，不能就交给你，做完自动继续
  if (mode === 'publish') {
    say('[8/9] 创作声明');
    await ensureStatement(embed, log, hooks, opts.statement);
  } else {
    say('[8/9] 存草稿模式，跳过创作声明');
  }

  if (mode === 'dry') {
    say('[9/9] 只填表，不提交');
    return { ok: true, steps, submitted: false };
  }

  // 9) 提交
  const action = mode === 'publish' ? '发布' : '存草稿';
  say(`[9/9] 点击「${action}」`);
  const clicked = await embed.exec(CLICK_BUTTON(action));
  if (!clicked) throw new Error('找不到「' + action + '」按钮');

  await sleep(2500);

  // 平台若仍提示缺创作声明，说明自动没成功——叫你补一次，然后自动重提
  await retryIfStatementMissing(embed, action, log, hooks, opts.statement);

  // 先看页面上有没有报错提示，再决定是否算成功
  const pageState = await embed.exec(`(() => {
    const t = (document.body && document.body.innerText) || '';
    const toasts = [...document.querySelectorAll('[class*="message"], [class*="toast"], [class*="notice"], [class*="alert"]')]
      .map((e) => (e.innerText || '').trim()).filter(Boolean).slice(0, 5);
    const pending = [...document.querySelectorAll('input, [class*="select"]')]
      .map((e) => (e.getAttribute && e.getAttribute('placeholder')) || '')
      .filter((p) => p && p.startsWith('请选择')).slice(0, 6);
    return { url: location.href, toasts, pending, head: t.replace(/\\s+/g, ' ').slice(0, 260) };
  })()`);
  say('    提示气泡：' + JSON.stringify((pageState && pageState.toasts) || []));
  say('    待填字段：' + JSON.stringify((pageState && pageState.pending) || []));
  say('    当前地址：' + (pageState && pageState.url));
  say('    页面片段：' + ((pageState && pageState.head) || '').slice(0, 120));

  // 10) 后台核实：不靠标题（会重复），靠「列表里出现了比提交时间更新的记录」
  say('    回查后台确认');
  const startedAt = Date.now();
  let confirmed = false;
  let newest = '';
  try {
    await embed.load(mode === 'publish' ? 'https://baijiahao.baidu.com/builder/rc/content' : DRAFT_LIST);
    await sleep(4500);
    const text = await embed.exec(`(document.body && document.body.innerText) || ''`);
    const stamps = String(text).match(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/g) || [];
    let maxTs = 0;
    for (const s of stamps) {
      const t = new Date(s.replace(' ', 'T')).getTime();
      if (t > maxTs) {
        maxTs = t;
        newest = s;
      }
    }
    // 提交通常需要几秒，允许 3 分钟的回差
    confirmed = maxTs > 0 && Math.abs(maxTs - startedAt) < 3 * 60 * 1000;
    say('    最新记录时间：' + (newest || '无'));
  } catch {
    /* ignore */
  }
  if (!confirmed) throw new Error('已点击「' + action + '」，但后台没有出现新记录（最新：' + (newest || '无') + '）');
  return { ok: true, steps, submitted: true, newest };
}

/** 创作声明：先自动尝试，失败就把控制权交给用户 */
async function ensureStatement(embed, log, hooks, statement) {
  const label = statement || '内容为转载';
  const ASSIST_SEC = Number(process.env.BJH_ASSIST_SEC || 300);

  // 挡住弹窗左侧的促销浮层先隐藏
  await embed.exec(`(() => {
    [...document.querySelectorAll('div')].forEach((e) => {
      const t = e.innerText || '';
      if (t.includes('新增智能文案') && t.length < 80 && e.getBoundingClientRect().width > 0) e.style.display = 'none';
    });
    return true;
  })()`);

  const opened = await embed.exec(`(() => {
    const i = document.querySelector('input[placeholder*="创作声明"]');
    if (!i) return false;
    i.click();
    return true;
  })()`);
  if (!opened) {
    log('    页面上没有创作声明项，跳过');
    return;
  }
  await sleep(1600);

  // 隐藏窗口可能不参与命中测试：先显示再点，点完再藏
  let shownForClick = false;
  if (typeof embed.show === 'function') {
    try {
      embed.show({ x: 120, y: 70, width: 1280, height: 840 });
      shownForClick = true;
      await sleep(700);
    } catch {}
  }

  // 注意：点确定后弹窗元素可能仍留在 DOM 里（隐藏），要按"是否可见"判断
  const modalOpen = async () =>
    Boolean(
      await embed.exec(`(() => {
        const m = document.querySelector('.cheetah-modal-root');
        if (!m) return false;
        const r = m.getBoundingClientRect();
        const s = getComputedStyle(m);
        return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
      })()`)
    );

  // 自动尝试零：原生 setter + change 事件（React 受控组件的标准更新方式）
  const viaSetter = await embed.exec(`(() => {
    const want = ${JSON.stringify('内容为转载')};
    const span = [...document.querySelectorAll('span')].find((e) => (e.innerText || '').trim() === want);
    if (!span) return { ok: false, why: 'no-span' };
    const wrap = span.closest('div') || span.parentElement;
    const input = wrap && wrap.querySelector('input[type=radio]');
    if (!input) return { ok: false, why: 'no-input' };
    try {
      const desc = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'checked');
      desc.set.call(input, true);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      input.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return { ok: true, checked: input.checked };
    } catch (e) {
      return { ok: false, why: 'throw:' + e.message };
    }
  })()`);
  log('    原生 setter：' + JSON.stringify(viaSetter));
  if (viaSetter && viaSetter.ok) {
    await sleep(600);
    await embed.exec(CLICK_BUTTON('确定'));
    await sleep(1600);
    // 关键：看表单字段是否真的变了，而不是看弹窗
    const fieldVal = await embed.exec(`(() => {
      const i = document.querySelector('input[placeholder*="创作声明"]');
      return i ? (i.value || '') : null;
    })()`);
    log('    声明字段值：' + JSON.stringify(fieldVal));
    if (fieldVal && String(fieldVal).indexOf('请选择') === -1) {
      log('    自动选好了（原生 setter）');
      return;
    }
  }

  // 自动尝试一：在 label 上派发 mousedown/mouseup/click —— 实测唯一能让 radio 变 checked 的方式
  const viaLabel = await embed.exec(`(() => {
    const want = ${JSON.stringify('内容为转载')};
    const span = [...document.querySelectorAll('span')].find((e) => (e.innerText || '').trim() === want);
    if (!span) return { ok: false, why: 'no-span' };
    const wrap = span.closest('div') || span.parentElement;
    const label = wrap && wrap.querySelector('label');
    if (!label) return { ok: false, why: 'no-label' };
    for (const t of ['mousedown', 'mouseup', 'click']) {
      label.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window }));
    }
    const input = label.querySelector('input');
    return { ok: Boolean(input && input.checked), checked: Boolean(input && input.checked) };
  })()`);
  log('    label 事件：' + JSON.stringify(viaLabel));
  await sleep(900);
  if (viaLabel && viaLabel.ok) {
    await embed.exec(CLICK_BUTTON('确定'));
    await sleep(1600);
    if (await modalOpen()) {
      await embed.exec(CLICK_BUTTON('确定'));
      await sleep(1600);
    }
    if (!(await modalOpen())) {
      log('    自动选好了（label 事件）');
      if (shownForClick) try { embed.hide(); } catch {}
      return;
    }
  }

  // 自动尝试二：sendInputEvent 点 radio 圆圈
  await embed.clickByTextInputEvent(label);
  await sleep(900);
  let checked = await embed.exec(`[...document.querySelectorAll('input[type=radio]')].filter((r) => r.checked).length`);
  if (checked > 0) {
    await embed.exec(CLICK_BUTTON('确定'));
    await sleep(1400);
    if (!(await modalOpen())) {
      log('    自动选好了');
      if (shownForClick) try { embed.hide(); } catch {}
      return;
    }
  }

  // 自动尝试二：CDP 点 radio
  await embed.clickRadioFor(label);
  await sleep(900);
  checked = await embed.exec(`[...document.querySelectorAll('input[type=radio]')].filter((r) => r.checked).length`);
  if (checked > 0) {
    await embed.exec(CLICK_BUTTON('确定'));
    await sleep(1400);
    if (!(await modalOpen())) {
      log('    自动选好了（CDP）');
      if (shownForClick) try { embed.hide(); } catch {}
      return;
    }
  }

  // 自动尝试三：直接调用 React 的 onChange（绕过事件模拟）
  const viaReact = await embed.exec(`(() => {
    const want = ${JSON.stringify('内容为转载')};
    const span = [...document.querySelectorAll('span')].find((e) => (e.innerText || '').trim() === want);
    if (!span) return { ok: false, why: 'no-span' };
    const wrap = span.closest('div') || span.parentElement;
    const input = wrap && wrap.querySelector('input[type=radio]');
    if (!input) return { ok: false, why: 'no-input' };
    const key = Object.keys(input).find((k) => k.startsWith('__reactProps$') || k.startsWith('__reactEventHandlers$'));
    if (!key) return { ok: false, why: 'no-fiber-props', keys: Object.keys(input).slice(0, 8) };
    const props = input[key] || {};
    try {
      if (props.onChange) {
        props.onChange({ target: { checked: true }, currentTarget: { checked: true }, nativeEvent: {}, preventDefault() {}, stopPropagation() {} });
        return { ok: true, via: 'onChange' };
      }
      if (props.onClick) {
        props.onClick({ target: input, currentTarget: input, preventDefault() {}, stopPropagation() {} });
        return { ok: true, via: 'onClick' };
      }
      return { ok: false, why: 'no-handler', keys: Object.keys(props).slice(0, 8) };
    } catch (e) {
      return { ok: false, why: 'throw:' + e.message };
    }
  })()`);
  log('    React 直调：' + JSON.stringify(viaReact));
  await sleep(600);
  if (viaReact && viaReact.ok) {
    await embed.exec(CLICK_BUTTON('确定'));
    await sleep(1400);
    if (!(await modalOpen())) {
      log('    自动选好了（React 直调）');
      return;
    }
  }

  // 交给你：把窗口弹出来，你点两下，程序自动继续
  await assist(
    embed,
    {
      prompt: '创作声明弹窗已打开，请选「' + label + '」并点「确定」',
      check: async () => !(await modalOpen()),
      timeoutSec: ASSIST_SEC,
      onAssist: hooks && hooks.onAssist,
      onAssistEnd: hooks && hooks.onAssistEnd,
    },
    log
  );
}

/** 点完发布后如果平台仍提示缺声明，补一次 */
async function retryIfStatementMissing(embed, action, log, hooks, statement) {
  const toast = await embed.exec(`(() => {
    const t = (document.body && document.body.innerText) || '';
    return /请选择创作声明/.test(t);
  })()`);
  if (!toast) return true;

  log('    平台提示创作声明未选，请你补选后我会自动重新提交');
  await ensureStatement(embed, log, hooks, statement);
  const again = await embed.exec(CLICK_BUTTON(action));
  await sleep(2800);
  return Boolean(again);
}

/** 依次处理队列（带间隔） */
async function publishQueue(embed, opts, log) {
  const results = [];
  const gap = Math.max(0, Number(opts.gapSeconds) || 0);
  for (let i = 0; i < opts.items.length; i++) {
    const it = opts.items[i];
    log(`\n=== [${i + 1}/${opts.items.length}] ${it.title || it.file} ===`);
    try {
      const r = await publishOne(embed, { ...it, mode: opts.mode, autoCover: opts.autoCover, autoTags: opts.autoTags }, log, opts.hooks);
      results.push({ file: it.file, title: it.title, ok: true, steps: r.steps });
      log(`=== [${i + 1}] 完成 ===`);
    } catch (e) {
      results.push({ file: it.file, title: it.title, ok: false, error: e.message });
      log(`=== [${i + 1}] 失败：${e.message} ===`);
    }
    if (i < opts.items.length - 1 && gap > 0) {
      log(`等待 ${gap} 秒后继续下一条…`);
      await sleep(gap * 1000);
    }
  }
  return results;
}

module.exports = { publishOne, publishQueue };
