'use strict';
const fs = require('fs');
const path = require('path');
const { openProfile, firstPage, isLoggedIn } = require('./browser');
const { newRunDir, shot, dumpInteractives } = require('./dom');
const { safeAccount } = require('./paths');
const S = require('./config').load();

/**
 * 侦察模式：把发布页的真实结构和截图落到 out/ 下。
 * 发布页改版时，先跑这个，再据结果改 config/selectors.json，不用改代码。
 */
async function inspect(opts = {}) {
  const account = safeAccount(opts.account);
  const { dir } = newRunDir(account, 'inspect');
  const ipg = require('./ipgroups');
  const px = ipg.playwrightProxyFor(account);
  const context = await openProfile(account, { headless: false, proxy: px.proxy || undefined });
  try {
    const page = await firstPage(context);
    await page.goto(S.homeUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(2000);
    const loggedIn = await isLoggedIn(page);
    await shot(page, dir, 'home');

    if (!loggedIn) {
      console.log('[侦察] 未登录，只能看到登录页。请先运行 login。');
      return { loggedIn: false, dir };
    }

    for (let i = 0; i < S.publishUrls.length; i++) {
      try {
        await page.goto(S.publishUrls[i], { waitUntil: 'domcontentloaded', timeout: 45000 });
        await page.waitForTimeout(3000);
        const hasFileInput = (await page.locator('input[type=file]').count()) > 0;
        await shot(page, dir, `publish-url-${i}`);
        const dump = await dumpInteractives(page);
        fs.writeFileSync(path.join(dir, `interactives-url-${i}.json`), JSON.stringify(dump, null, 2), 'utf8');
        console.log(`[侦察] ${S.publishUrls[i]} -> file-input=${hasFileInput} 元素=${dump.length}`);
      } catch (err) {
        console.log(`[侦察] ${S.publishUrls[i]} 失败：${err.message}`);
      }
    }

    console.log(`[侦察] 现场目录：${dir}`);
    return { loggedIn: true, dir };
  } finally {
    await context.close().catch(() => {});
  }
}

module.exports = { inspect };
