'use strict';
const { openProfile, firstPage } = require('./browser');

/**
 * 只导出 cookies，不做任何导航。
 * 用途：把 Playwright profile 里的登录态搬进 Electron 的内嵌浏览器。
 * stdout 只输出 JSON，避免污染解析。
 */
(async () => {
  const idx = process.argv.indexOf('--account');
  const account = idx >= 0 ? process.argv[idx + 1] : '';
  if (!account) {
    process.stdout.write(JSON.stringify({ ok: false, error: '缺少账号' }));
    process.exit(1);
  }

  let ctx = null;
  try {
    ctx = await openProfile(account, { background: true });
    await firstPage(ctx);
    const cookies = await ctx.cookies();
    process.stdout.write(JSON.stringify({ ok: true, account, cookies }));
  } catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, error: e.message }));
    process.exitCode = 1;
  } finally {
    if (ctx) await ctx.close().catch(() => {});
  }
})();
