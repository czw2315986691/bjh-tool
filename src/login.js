'use strict';
const fs = require('fs');
const path = require('path');
const { openProfile, firstPage, isLoggedIn } = require('./browser');
const { newRunDir, shot, clickAny, fillAny } = require('./dom');
const { DIRS, safeAccount, timestamp } = require('./paths');
const S = require('./config').load();

/**
 * 首次登录：打开一个真实可见的浏览器窗口，由你本人完成扫码 / 短信验证。
 * 工具全程不接触密码，只在登录成功后把会话留在 profiles/<账号>/ 里。
 */
async function login(opts = {}) {
  const account = safeAccount(opts.account);
  const timeoutSec = Number(opts.timeoutSec || 300);
  // 登录也要走该账号分组的 IP，否则会出现「登录一个 IP、发布另一个 IP」
  const ipg = require('./ipgroups');
  const px = ipg.playwrightProxyFor(account);
  if (px.group && !px.proxy) {
    throw new Error('账号「' + account + '」的 IP 分组「' + px.group + '」不可用：' + (px.reason || '未知原因'));
  }
  if (px.proxy) {
    console.log('[代理] 分组「' + px.group + '」→ ' + px.proxy.server);
  } else {
    console.log('[代理] 未分配 IP 分组，本次登录使用本机 IP');
  }

  const context = await openProfile(account, { headless: false, proxy: px.proxy || undefined });
  const { dir } = newRunDir(account, 'login');
  let logged = false;

  try {
    const page = await firstPage(context);
    await page.goto(S.homeUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    console.log('');
    console.log(`账号「${account}」窗口已打开。`);
    console.log('请在这个窗口里完成登录（扫码或短信验证），登录成功后我会自动收工。');
    console.log(`等待上限：${timeoutSec} 秒`);
    console.log('');

    if (opts.auto) {
      try {
        const vault = require('./vault');
        const cred = vault.get(account);
        if (!cred) {
          console.log('[保险箱] 没有这个账号的记录，改为手动登录。');
        } else {
          console.log('[保险箱] 已取出凭据，尝试自动填入登录页…');
          await clickAny(page, ['登录/注册百家号', '登录/注册', '.login-btn']);
          await page.waitForTimeout(2500);
          const u = await fillAny(page, [
            "input[placeholder*='手机号']",
            "input[placeholder*='账号']",
            "input[placeholder*='用户名']",
            "input[name='userName']",
            "input[type='text']",
          ], cred.user);
          const p = await fillAny(page, ["input[placeholder*='密码']", "input[type='password']"], cred.password);
          await shot(page, dir, 'autofilled');
          if (u && p) console.log('[保险箱] 账号密码已填好，请手动点“登录”并完成滑块/短信验证。');
          else console.log('[保险箱] 只填入了一部分，剩下的请手动补。');
        }
      } catch (err) {
        console.log('[保险箱] ' + err.message);
      }
    }

    const deadline = Date.now() + timeoutSec * 1000;
    let lastNote = 0;
    while (Date.now() < deadline) {
      if (context.pages().length === 0) throw new Error('浏览器窗口被关闭，登录中止');
      try {
        if (await isLoggedIn(page)) {
          logged = true;
          break;
        }
      } catch {
        /* 页面跳转中，忽略 */
      }
      if (Date.now() - lastNote > 20000) {
        lastNote = Date.now();
        const left = Math.round((deadline - Date.now()) / 1000);
        console.log(`[等待中] 还没检测到登录态，剩余 ${left}s`);
      }
      await page.waitForTimeout(2000);
    }

    if (!logged) {
      await shot(page, dir, 'login-timeout');
      throw new Error(`登录超时。请重新运行 login 命令。现场截图：${dir}`);
    }

    // 登录后再走一遍首页，确认会话真的可用
    await page.goto(S.homeUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(2000);
    const stillOk = await isLoggedIn(page);
    await shot(page, dir, 'logged-in');

    const metaFile = path.join(DIRS.profiles, `${account}.json`);
    fs.writeFileSync(
      metaFile,
      JSON.stringify(
        {
          account,
          loggedAt: timestamp(),
          verified: stillOk,
          note: '仅记录登录时间，不含任何密码或令牌',
        },
        null,
        2
      ),
      'utf8'
    );

    if (!stillOk) throw new Error('登录后回流首页仍判定未登录，请重试');
    console.log('');
    console.log(`[成功] 账号「${account}」登录态已保存，之后无需再登录（直到会话过期）。`);
    console.log(`[截图] ${path.join(dir, 'logged-in.png')}`);
    return { ok: true, account };
  } finally {
    await context.close().catch(() => {});
  }
}

module.exports = { login };
