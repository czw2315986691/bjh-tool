'use strict';
/**
 * 导出账号 Cookie 为文本（格式与导入完全一致，可原样再导入）：
 *   账号名----0----BDUSS=...; STOKEN=...;
 *
 * 用法：
 *   node src/export-cookies.js --dir "D:\cookie导出"
 *   node src/export-cookies.js --dir "..." --account 春花得意漫天
 */
const fs = require('fs');
const path = require('path');
const { openProfile } = require('./browser');
const { DIRS, safeAccount } = require('./paths');

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function listAccounts() {
  try {
    return fs
      .readdirSync(DIRS.profiles, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

/** 只导百度相关的 cookie，过滤掉空名/无效值，保持原有顺序 */
function cookieLine(cookies) {
  return cookies
    .filter((c) => String(c.domain || '').includes('baidu'))
    .filter((c) => c.name && c.value !== undefined && c.value !== null && String(c.value) !== 'undefined' && String(c.value) !== '')
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');
}

async function exportOne(account) {
  const name = safeAccount(account);
  const ctx = await openProfile(name, { background: true });
  try {
    const cookies = await ctx.cookies();
    const line = cookieLine(cookies);
    if (!line) throw new Error('这个账号没有可用 cookie（可能没登录过）');
    return { name, line, count: cookies.filter((c) => String(c.domain || '').includes('baidu')).length };
  } finally {
    await ctx.close().catch(() => {});
  }
}

/**
 * 导出到指定目录，返回 { file, ok, total, results }
 * onLog 用于实时把进度推给界面
 */
async function exportTo(dir, opts = {}, onLog = () => {}) {
  const outDir = path.resolve(dir || path.join(DIRS.root, 'out'));
  fs.mkdirSync(outDir, { recursive: true });

  let accounts = opts.account ? [opts.account] : listAccounts();
  if (accounts.length === 0) throw new Error('还没有任何账号可导出');

  onLog(`准备导出 ${accounts.length} 个账号的 Cookie → ${outDir}`);

  const rows = [];
  const results = [];
  for (let i = 0; i < accounts.length; i++) {
    const name = accounts[i];
    onLog(`(${i + 1}/${accounts.length}) ${name} …`);
    try {
      const r = await exportOne(name);
      rows.push(`${r.name}----0----${r.line};`);
      results.push({ name, ok: true, cookies: r.count });
      onLog(`  ✓ ${r.name}（${r.count} 个 cookie）`);
    } catch (e) {
      results.push({ name, ok: false, error: e.message });
      onLog(`  ✗ ${r.name}：${e.message}`);
    }
  }

  if (rows.length === 0) throw new Error('没有任何账号导出成功');

  const content = rows.join('\r\n') + '\r\n';
  let file = path.join(outDir, `cookie-${stamp()}.txt`);
  let fallback = false;
  try {
    fs.writeFileSync(file, content, 'utf8');
  } catch (e) {
    // 目录被拦（杀软/权限）时，退回到程序自己的 out 目录，保证导出不白跑
    const safeDir = path.join(DIRS.root, 'out', 'cookie-export');
    fs.mkdirSync(safeDir, { recursive: true });
    file = path.join(safeDir, `cookie-${stamp()}.txt`);
    fs.writeFileSync(file, content, 'utf8');
    fallback = true;
    onLog(`⚠ 目标目录写入被拒（${e.code || e.message}），已改存到：${file}`);
    onLog('  建议换一个目录重新导出，或检查杀毒软件是否拦截写入。');
  }

  const okCount = results.filter((r) => r.ok).length;
  onLog(`完成：${okCount}/${accounts.length} 个账号`);
  onLog(`文件：${file}`);
  onLog(`大小：${(fs.statSync(file).size / 1024).toFixed(1)} KB`);
  return { file, ok: okCount, total: accounts.length, results };
}

module.exports = { exportTo, exportOne, listAccounts, cookieLine };

if (require.main === module) {
  (async () => {
    const arg = (k) => {
      const i = process.argv.indexOf(k);
      return i >= 0 ? process.argv[i + 1] : '';
    };
    const dir = arg('--dir');
    const account = arg('--account');
    if (!dir) {
      console.error('缺少 --dir 导出目录');
      process.exit(1);
    }
    try {
      await exportTo(dir, { account: account || undefined }, (m) => console.log(m));
    } catch (e) {
      console.error('导出失败：' + e.message);
      process.exit(1);
    }
  })();
}
