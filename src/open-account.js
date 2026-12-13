'use strict';
const { openProfile, firstPage } = require('./browser');
const { safeAccount } = require('./paths');
const S = require('./config').load();

/**
 * 用已有登录态打开该账号的百家号后台，供人工查看。
 * 独立进程 + 可见窗口，关掉窗口即退出。
 */
(async () => {
  const idx = process.argv.indexOf('--account');
  const account = safeAccount(idx >= 0 ? process.argv[idx + 1] : '');

  const ipg = require('./ipgroups');
  const px = ipg.playwrightProxyFor(account);
  if (px.group && !px.proxy) {
    console.error('IP 分组不可用：' + (px.reason || ''));
    process.exit(1);
  }
  const context = await openProfile(account, { position: [140, 90], proxy: px.proxy || undefined });
  const page = await firstPage(context);

  try {
    await page.goto(S.homeUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  } catch {
    /* 导航失败也让窗口留着，用户可手动刷新 */
  }

  // 确保窗口在前台，且位置可见
  try {
    await page.bringToFront();
  } catch {
    /* ignore */
  }

  // 最多挂 2 小时，或用户关窗口就退出
  await Promise.race([
    new Promise((resolve) => context.on('close', resolve)),
    new Promise((resolve) => setTimeout(resolve, 2 * 60 * 60 * 1000)),
  ]);

  await context.close().catch(() => {});
  process.exit(0);
})().catch((e) => {
  console.error('打开失败：' + e.message);
  process.exit(1);
});
