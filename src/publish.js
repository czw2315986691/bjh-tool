'use strict';
const fs = require('fs');
const path = require('path');
const { openProfile, firstPage, isLoggedIn } = require('./browser');
const { newRunDir, shot, clickAny, fillAny, clickButton, dumpInteractives, hasCaptcha } = require('./dom');
const { DIRS, safeAccount } = require('./paths');
const data = require('./data');
const { makeTitle } = require('./titlegen');
const S = require('./config').load();

function abs(p) {
  return path.isAbsolute(p) ? p : path.resolve(DIRS.root, p);
}

/** 给界面用的进度标记（SSE 里以 @@P 开头） */
function emitProgress(stage, pct) {
  console.log('@@P ' + JSON.stringify({ stage, pct: Math.max(0, Math.min(100, Math.round(pct))) }));
}

/**
 * 遇到百度安全验证（滑块）时停下来等人。
 * 这里的取舍是刻意的：验证码由真人完成，程序只等待和复检。
 */
/** 把窗口从屏幕外拉回来（后台模式下遇到验证码时用） */
async function bringWindowToScreen(page) {
  try {
    const client = await page.context().newCDPSession(page);
    const { windowId } = await client.send('Browser.getWindowForTarget');
    await client.send('Browser.setWindowBounds', {
      windowId,
      bounds: { left: 80, top: 60, width: 1440, height: 900, windowState: 'normal' },
    });
    await page.bringToFront();
  } catch {
    /* CDP 不可用时忽略 */
  }
}

/** 兜底：把窗口拉回屏幕，让人直接操作浏览器 */
async function waitCaptchaVisible(page, maxSec) {
  await bringWindowToScreen(page);
  console.log('');
  console.log('==================================================');
  console.log('  百度弹出了安全验证（滑块），需要你人工完成');
  console.log('  浏览器窗口已自动拉回屏幕，把图片拖正即可');
  console.log(`  最多等 ${maxSec} 秒，验证通过后自动继续`);
  console.log('==================================================');
  console.log('');
  const deadline = Date.now() + maxSec * 1000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(2000);
    if (!(await hasCaptcha(page))) {
      console.log('[验证] 已通过，继续执行。');
      return true;
    }
  }
  return false;
}

async function waitIfCaptcha(page, dir, maxSec = 300) {
  if (!(await hasCaptcha(page))) return false;
  await shot(page, dir, 'captcha');

  // 有主服务（软件窗口）时，把验证画面推过去，人在软件里操作
  const base = process.env.BJH_SERVER;
  if (base) {
    console.log('[验证] 检测到百度安全验证，正在把画面推送到软件窗口…');
    try {
      const { runInApp } = require('./captcha-relay');
      if (await runInApp(page, dir, base, maxSec)) {
        console.log('[验证] 已通过，继续执行。');
        return true;
      }
    } catch (e) {
      console.log('[验证] 软件内验证异常：' + e.message);
    }
    // 退路：拉回屏幕，直接操作浏览器窗口
    console.log('[验证] 软件内未完成，改为在浏览器窗口里继续（已拉回屏幕）');
    if (await waitCaptchaVisible(page, 120)) return true;
    throw new Error('安全验证未完成，本次操作中止');
  }

  if (await waitCaptchaVisible(page, maxSec)) return true;
  throw new Error('安全验证超时未完成，本次操作中止');
}

/**
 * 把发布过程中的浏览器画面推到软件窗口，让人看得见它在做什么。
 * 帧率约 2 帧/秒，只用于观察；交互仍然走验证码面板那套。
 */
function startViewPush(page) {
  const base = process.env.BJH_SERVER;
  const jobId = process.env.BJH_JOB_ID;
  if (!base || !jobId) return { stop: () => Promise.resolve() };

  let stopped = false;
  const vp = page.viewportSize() || { width: 1440, height: 900 };

  const loop = (async () => {
    while (!stopped) {
      try {
        const buf = await page.screenshot({ type: 'jpeg', quality: 52 });
        await fetch(base + '/api/view/frame', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: jobId, data: buf.toString('base64'), w: vp.width, h: vp.height }),
        });
      } catch {
        /* 画面推送失败不影响发布 */
      }
      await new Promise((r) => setTimeout(r, 450));
    }
  })();

  return {
    stop() {
      stopped = true;
      return loop;
    },
  };
}

async function gotoPublishPage(page, dir) {
  // 1) 先直接跳候选地址
  for (const url of S.publishUrls) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForTimeout(2500);

      // 换 IP 后打开编辑页，百度会弹「安全验证」滑块——必须在这里处理
      for (let i = 0; i < 12; i++) {
        if (await hasCaptcha(page)) {
          await waitIfCaptcha(page, dir);
          break;
        }
        await page.waitForTimeout(1000);
      }

      // 验证通过后编辑器可能还要几秒才出来
      for (let i = 0; i < 8; i++) {
        if ((await page.locator('input[type=file]').count()) > 0) {
          console.log(`[入口] 直达发布页：${page.url()}`);
          return;
        }
        await page.waitForTimeout(1000);
      }
    } catch {
      /* 继续尝试 */
    }
  }
  // 2) 回落：从首页点“发布”
  console.log('[入口] 直达失败，改为首页点“发布”');
  await page.goto(S.homeUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(2000);

  // 换 IP / 异地登录时常弹「百度安全验证」滑块，会遮住整个页面，先处理它
  // 注意：弹窗出现有延迟，要连续等，不能只查一次
  for (let i = 0; i < 15; i++) {
    if (await hasCaptcha(page)) {
      await waitIfCaptcha(page, dir);
      break;
    }
    await page.waitForTimeout(1000);
  }

  const clicked = await clickAny(page, S.publishEntryClicks);
  if (!clicked) {
    // 点不到很可能还是被验证弹窗挡着
    if (await hasCaptcha(page)) {
      await waitIfCaptcha(page, dir);
      if (await clickAny(page, S.publishEntryClicks)) {
        await page.waitForTimeout(3000);
        console.log(`[入口] 验证后进入：${page.url()}`);
        return;
      }
    }
    await shot(page, dir, 'entry-failed');
    throw new Error('找不到“发布”入口，请看截图确认页面结构');
  }
  await page.waitForTimeout(3000);
  console.log(`[入口] 点击「${clicked}」后进入：${page.url()}`);
}

/**
 * 上传完成的判定：
 * 1) 编辑器骨架出现（作品描述 + 存草稿按钮）
 * 2) <video> 元素出现（本地预览就绪）
 * 3) 按文件大小再留一段余量，大文件多等一会儿
 */
async function waitForUpload(page, timeoutSec, sizeMB = 0) {
  const deadline = Date.now() + timeoutSec * 1000;
  const t0 = Date.now();
  const expected = Math.max(8, sizeMB * 0.7);
  let editorAt = 0;

  while (Date.now() < deadline) {
    try {
      const hasDesc = (await page.locator('[class*="contentEdit"]').count()) > 0;
      const hasDraft = (await page.getByRole('button', { name: '存草稿', exact: true }).count()) > 0;
      if (hasDesc && hasDraft) {
        editorAt = Date.now();
        break;
      }
    } catch {
      /* 页面切换中 */
    }
    const el = (Date.now() - t0) / 1000;
    emitProgress('上传/转码中', 30 + Math.min(48, (el / expected) * 48));
    await page.waitForTimeout(1500);
  }
  if (!editorAt) return false;

  while (Date.now() < deadline) {
    try {
      if ((await page.locator('video').count()) > 0) {
        const grace = Math.min(45, Math.max(6, Math.round(sizeMB * 0.5)));
        await page.waitForTimeout(grace * 1000);
        return true;
      }
    } catch {
      /* ignore */
    }
    await page.waitForTimeout(2000);
  }
  return false;
}

/** 选平台「智能推荐封面」里的第一张（宽度足够大的那个才是推荐位） */
async function pickRecommendedCover(page, dir) {
  const handles = await page.locator('[class*="coverWrapper"]').elementHandles();
  for (const h of handles) {
    const box = await h.boundingBox().catch(() => null);
    if (!box || box.width < 150) continue;
    try {
      await h.click({ timeout: 5000 });
      await page.waitForTimeout(1800);
      // 会弹出「封面截取」编辑器，要点确定才真正应用
      const ok = page.getByRole('button', { name: '确定', exact: true }).first();
      if ((await ok.count()) > 0) {
        await ok.click();
        await page.waitForTimeout(1500);
      }
      await shot(page, dir, '08-cover-picked');
      return true;
    } catch {
      /* 试下一个 */
    }
  }
  return false;
}

/** 用平台给出的话题建议自动打标签（每点一次面板会收起，所以循环补齐） */
async function pickTopics(page, dir, count) {
  const topicBtn = () =>
    page.locator('[class*="actionButtonInner"]', { hasText: '话题' }).first();

  let picked = 0;
  const used = new Set();

  for (let round = 0; round < count; round++) {
    const btn = topicBtn();
    if ((await btn.count()) === 0) break;
    try {
      await btn.click({ timeout: 6000 });
    } catch {
      // 被浮层挡住时用脚本点击
      try {
        await btn.evaluate((el) => el.click());
      } catch {
        break;
      }
    }
    await page.waitForTimeout(1800);
    if (round === 0) await shot(page, dir, '07-topic-panel');

    const texts = await page.evaluate(() => {
      const out = [];
      document.querySelectorAll('div, span, li, button').forEach((el) => {
        const t = (el.innerText || '').trim();
        if (t.length <= 24 && /^#\s?.{1,20}?#$/.test(t)) out.push(t);
      });
      return [...new Set(out)];
    });

    let clicked = false;
    for (const t of texts) {
      if (used.has(t)) continue;
      try {
        await page.getByText(t, { exact: true }).first().click({ timeout: 4000 });
        used.add(t);
        picked++;
        clicked = true;
        break;
      } catch {
        /* 试下一个 */
      }
    }
    if (!clicked) break;
    await page.waitForTimeout(900);
  }

  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(500);
  return picked;
}

/** 发布前必须选创作声明，否则会被拦下 */
async function setCreationStatement(page, label, dir) {
  const input = page.locator('input[placeholder*="创作声明"]').first();
  if ((await input.count()) === 0) {
    console.log('[声明] 页面上没有创作声明项，跳过');
    return false;
  }
  await input.click({ force: true });
  await page.waitForTimeout(1500);

  // 等弹窗出现
  for (let i = 0; i < 10; i++) {
    const has = await page.getByText('必选声明', { exact: false }).count();
    if (has > 0) break;
    await page.waitForTimeout(800);
  }

  const opt = page.getByText(label, { exact: true }).first();
  if ((await opt.count()) === 0) {
    await shot(page, dir, 'statement-options-missing');
    throw new Error(`创作声明里找不到「${label}」这个选项`);
  }
  await opt.click();
  await page.waitForTimeout(600);

  const ok = page.getByRole('button', { name: '确定', exact: true }).first();
  if ((await ok.count()) > 0) await ok.click();
  await page.waitForTimeout(1200);
  await shot(page, dir, '06-statement');
  console.log(`[声明] 已选择：${label}`);
  return true;
}

/** 发布后核实：页面上出现成功提示，或内容列表里能查到这条 */
async function verifyPublished(page, title) {
  await page.waitForTimeout(2500);
  let txt = '';
  try {
    txt = await page.evaluate(() => document.body.innerText || '');
  } catch {
    /* ignore */
  }
  if (/发布成功|已提交|审核中/.test(txt)) return 'toast';
  if (/请选择创作声明|请上传|不能为空|必填/.test(txt)) {
    console.log('[核实] 页面仍有必填项提示，发布未成功');
    return null;
  }
  try {
    await page.goto('https://baijiahao.baidu.com/builder/rc/content', {
      waitUntil: 'domcontentloaded',
      timeout: 45000,
    });
    await page.waitForTimeout(4000);
    const list = await page.evaluate(() => document.body.innerText || '');
    if (list.includes(title)) return 'list';
  } catch {
    /* ignore */
  }
  return null;
}
async function confirmSaved(page, title) {
  await page.waitForTimeout(2500);
  let txt = '';
  try {
    txt = await page.evaluate(() => document.body.innerText || '');
  } catch {
    /* ignore */
  }
  if (/保存成功|已存草稿|草稿保存成功|保存草稿成功/.test(txt)) return 'toast';

  try {
    await page.goto('https://baijiahao.baidu.com/builder/rc/content?collection=draft', {
      waitUntil: 'domcontentloaded',
      timeout: 45000,
    });
    await page.waitForTimeout(3500);
    const list = await page.evaluate(() => document.body.innerText || '');
    if (list.includes(title)) return 'list';
  } catch {
    /* ignore */
  }
  return null;
}

/** 作品描述是 contenteditable，不是 input，需要单独处理 */
async function fillDescription(page, text) {
  const loc = page.locator('[class*="contentEdit"]').first();
  // 描述框可能比「存草稿」按钮晚出现，这里再等最多 30 秒
  for (let i = 0; i < 20 && (await loc.count()) === 0; i++) {
    await page.waitForTimeout(1500);
  }
  if ((await loc.count()) === 0) {
    console.log('[描述] 页面上找不到描述框');
    return false;
  }

  const readBack = async () => ((await loc.innerText()) || '').replace(/\s+/g, ' ').trim();
  const want = text.replace(/\s+/g, ' ').trim();

  try {
    await loc.scrollIntoViewIfNeeded().catch(() => {});
    // 首选 fill：Playwright 直接聚焦并设置内容，不受「智能文案」浮层遮挡影响
    try {
      await loc.fill(text);
    } catch {
      /* 落到键盘输入 */
    }
    await page.waitForTimeout(400);
    let got = await readBack();
    if (got !== want) {
      // 兜底：点进元素内部再全选（不要用页面级 Ctrl+A，会选中整页）
      await loc.click({ force: true });
      await page.waitForTimeout(200);
      await page.keyboard.press('Control+A');
      await page.keyboard.type(text, { delay: 12 });
      await page.waitForTimeout(500);
      got = await readBack();
    }
    if (got === want) return true;
    console.log(`[描述] 回读不一致，实际是「${got.slice(0, 30)}」`);
    return false;
  } catch (e) {
    console.log('[描述] 填充异常：' + e.message);
    return false;
  }
}

/**
 * 发布一条视频。
 * 默认存草稿（安全），只有显式传 publish:true 才真正点“发布”。
 */
async function publishOne(opts = {}) {
  const account = safeAccount(opts.account);
  const file = abs(opts.file);
  if (!fs.existsSync(file)) throw new Error(`视频文件不存在：${file}`);
  const title = String(opts.title || '').trim() || makeTitle(file, { limit: 50 });
  if (!opts.title) console.log(`[标题] 未指定，自动生成：${title}`);
  if (title.length > 50) {
    console.warn(`[提醒] 描述 ${title.length} 字，百家号上限 50 字`);
  }
  const tags = (opts.tag ? String(opts.tag).split(',') : []).map((s) => s.trim()).filter(Boolean);

  const { dir } = newRunDir(account, 'publish');
  // 按账号解析 IP 分组代理；配了分组却拿不到代理时直接失败（不能退回真实 IP）
  const ipg = require('./ipgroups');
  const px = ipg.playwrightProxyFor(account);
  if (ipg.isStrict() && !px.group) {
    throw new Error('账号「' + account + '」未分配 IP 分组，严格模式下禁止发布（会暴露本机 IP）');
  }
  if (px.group && !px.proxy) {
    throw new Error(`账号「${account}」的 IP 分组「${px.group}」不可用：${px.reason || '未知原因'}`);
  }
  if (px.proxy) console.log(`[代理] 分组「${px.group}」→ ${px.proxy.server}`);

  const context = await openProfile(account, {
    headless: opts.headless === true,
    background: opts.background === true,
    proxy: px.proxy || undefined,
  });
  const result = { ok: false, account, file, title, steps: [], runDir: dir };
  emitProgress('准备', 5);
  let view = null;

  try {
    const page = await firstPage(context);
    await page.goto(S.homeUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(1500);
    await waitIfCaptcha(page, dir);

    if (!(await isLoggedIn(page))) {
      await shot(page, dir, 'not-logged-in');
      throw new Error('登录态已失效，请先运行：npm run login -- --account ' + account);
    }

    view = startViewPush(page);

    await gotoPublishPage(page, dir);
    emitProgress('已进入发布页', 15);
    await waitIfCaptcha(page, dir);
    await shot(page, dir, '01-publish-page');

    // --- 上传视频 ---
    const fileInputs = await page.locator('input[type=file]').elementHandles();
    if (fileInputs.length === 0) {
      await shot(page, dir, 'no-file-input');
      const dump = await dumpInteractives(page);
      fs.writeFileSync(path.join(dir, 'interactives.json'), JSON.stringify(dump, null, 2), 'utf8');
      throw new Error('页面上找不到文件上传控件，已导出 interactives.json 供排查');
    }
    await fileInputs[0].setInputFiles(file);
    emitProgress('上传视频', 30);
    console.log('[上传] 已提交文件，等待上传/转码…');
    result.steps.push('upload-submitted');
    await shot(page, dir, '02-uploading');

    const sizeMB = fs.statSync(file).size / 1024 / 1024;
    const uploaded = await waitForUpload(page, Number(opts.uploadTimeoutSec || S.uploadTimeoutSeconds), sizeMB);
    result.steps.push(uploaded ? 'upload-done' : 'upload-timeout');
    if (!uploaded) console.warn('[上传] 未捕获到完成信号，继续尝试填写表单');
    emitProgress('上传完成', 85);
    await shot(page, dir, '03-uploaded');

    // --- 作品描述（视频发布页没有独立标题框，标题就填这里，上限 50 字） ---
    if (title) {
      const okTitle = await fillDescription(page, title);
      console.log(`[描述] ${okTitle ? '已填写：' + title : '填写失败，实际内容不符'}`);
      result.steps.push(okTitle ? 'title-filled' : 'title-missing');
      if (okTitle) emitProgress('填写标题', 88);
      if (!okTitle) {
        await shot(page, dir, 'description-failed');
        throw new Error('作品描述没能填进去，已中止（避免发出标题错误的稿子）');
      }
    }

    // --- 标签 ---
    if (tags.length) {
      const tagSel = await fillAny(page, S.tagInput, tags[0]);
      if (tagSel) {
        await page.keyboard.press('Enter');
        for (const t of tags.slice(1)) {
          await page.keyboard.type(t, { delay: 30 });
          await page.keyboard.press('Enter');
        }
        console.log(`[标签] 已填写 ${tags.length} 个`);
        result.steps.push('tags-filled');
      } else {
        console.log('[标签] 未找到标签输入框，跳过');
      }
    }

    // --- 封面 ---
    if (opts.cover) {
      const coverFile = abs(opts.cover);
      if (!fs.existsSync(coverFile)) {
        console.warn(`[封面] 文件不存在，跳过：${coverFile}`);
      } else {
        const before = await page.locator('input[type=file]').count();
        const clicked = await clickAny(page, S.coverTrigger);
        await page.waitForTimeout(1500);
        const after = await page.locator('input[type=file]').count();
        const list = await page.locator('input[type=file]').elementHandles();
        const target = after > before ? list[list.length - 1] : list[list.length - 1];
        if (clicked && target) {
          await target.setInputFiles(coverFile);
          await page.waitForTimeout(3000);
          console.log('[封面] 已上传');
          result.steps.push('cover-uploaded');
        } else {
          console.log('[封面] 未找到封面入口，跳过');
        }
      }
    }

    // --- 自动封面：用平台推荐的那几张 ---
    if (opts.autoCover) {
      const ok = await pickRecommendedCover(page, dir);
      console.log(`[封面] ${ok ? '已选平台推荐封面' : '没找到推荐封面'}`);
      result.steps.push(ok ? 'cover-auto' : 'cover-auto-missing');
    }

    // --- 自动话题 ---
    if (opts.autoTags) {
      const n = await pickTopics(page, dir, Number(opts.autoTags) || 2);
      console.log(`[话题] 已插入 ${n} 个`);
      result.steps.push('tags-auto:' + n);
    }

    emitProgress('封面与话题', 92);
    await shot(page, dir, '04-form-filled');

    if (opts.dryRun) {
      console.log('[dry-run] 已停在提交前，未做任何发布动作。');
      result.steps.push('dry-run-stop');
      result.ok = true;
      data.appendPublish({ at: new Date().toISOString(), account, file, title, mode: 'dry', ok: true, runDir: dir });
      return result;
    }

    // --- 提交 ---
    await waitIfCaptcha(page, dir);
    const useDraft = opts.publish !== true;
    const actionLabel = useDraft ? '存草稿' : '发布';

    // 发布必须先选创作声明，否则平台会拦下
    if (!useDraft) {
      await setCreationStatement(page, opts.statement || S.creationStatement, dir);
    }

    emitProgress('提交中', 96);
    const clicked = await clickButton(page, actionLabel, 10000);
    if (!clicked) {
      await shot(page, dir, 'submit-failed');
      throw new Error(`没找到「${actionLabel}」按钮，请看 04-form-filled.png`);
    }
    await page.waitForTimeout(3000);
    await shot(page, dir, '05-submitted');

    // 存草稿要回查后台，确认真的落库；发布则以后台审核页为准
    let confirmed = 'clicked';
    if (useDraft) {
      confirmed = await confirmSaved(page, title);
      if (!confirmed) {
        await shot(page, dir, 'save-unconfirmed');
        data.appendPublish({
          at: new Date().toISOString(),
          account,
          file,
          title,
          mode: 'draft',
          ok: false,
          error: '已点击存草稿，但草稿箱里查不到',
          runDir: dir,
        });
        throw new Error('已点「存草稿」，但草稿箱查不到这篇——大文件可能还没传完就提交了');
      }
    } else {
      confirmed = await verifyPublished(page, title);
      if (!confirmed) {
        await shot(page, dir, 'publish-unconfirmed');
        data.appendPublish({
          at: new Date().toISOString(),
          account,
          file,
          title,
          mode: 'publish',
          ok: false,
          error: '已点击发布，但后台没查到该内容',
          runDir: dir,
        });
        throw new Error('已点「发布」，但内容列表里查不到——可能被必填项或审核拦下了');
      }
    }

    result.steps.push(useDraft ? 'draft-confirmed:' + confirmed : 'publish-clicked');
    result.ok = true;
    data.appendPublish({
      at: new Date().toISOString(),
      account,
      file,
      title,
      mode: useDraft ? 'draft' : 'publish',
      ok: true,
      steps: result.steps,
      runDir: dir,
    });
    console.log(`[完成] 已点击「${actionLabel}」，后台核实：${confirmed}。现场截图：${dir}`);
    return result;
  } catch (err) {
    result.error = err.message;
    data.appendPublish({
      at: new Date().toISOString(),
      account,
      file,
      title,
      mode: opts.publish === true ? 'publish' : 'draft',
      ok: false,
      error: err.message,
      runDir: dir,
    });
    await shot(await firstPage(context), dir, 'error').catch(() => {});
    throw err;
  } finally {
    if (view) await view.stop().catch(() => {});
    await context.close().catch(() => {});
  }
}

module.exports = { publishOne, abs, waitIfCaptcha };
