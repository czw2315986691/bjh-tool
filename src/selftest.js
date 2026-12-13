'use strict';
const path = require('path');
const { chromium } = require('playwright');
const { DIRS, ensure, timestamp } = require('./paths');
const S = require('./config').load();

/**
 * 自检：证明浏览器能启动、能访问百家号、能截图。
 * 不登录、不发布，只验证环境。
 */
(async () => {
  ensure();
  const outDir = path.join(DIRS.out, `selftest-${timestamp()}`);
  require('fs').mkdirSync(outDir, { recursive: true });

  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const ctx = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();

    await page.goto(S.homeUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(3000);

    const info = await page.evaluate(() => ({
      title: document.title,
      url: location.href,
      text: (document.body ? document.body.innerText : '').slice(0, 300),
    }));

    const shot = path.join(outDir, 'home.png');
    await page.screenshot({ path: shot, fullPage: true });

    console.log('浏览器: 启动成功');
    console.log('页面标题:', info.title);
    console.log('当前地址:', info.url);
    console.log('正文片段:', JSON.stringify(info.text.slice(0, 160)));
    console.log('截图:', shot);
    console.log('SELFTEST=OK');
    await browser.close();
  } catch (err) {
    console.error('SELFTEST=FAIL', err.message);
    if (browser) await browser.close().catch(() => {});
    process.exit(1);
  }
})();
