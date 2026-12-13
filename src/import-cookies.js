'use strict';
/**
 * Cookie 导入：把「名字----0----BDUSS=...; STOKEN=...」这类文本导入成账号登录态。
 *
 * 支持每行三种写法：
 *   名字----0----BDUSS=...; STOKEN=...
 *   名字----BDUSS=...; STOKEN=...
 *   名字<TAB>BDUSS=...; STOKEN=...
 */
const fs = require('fs');
const path = require('path');
const { openProfile, firstPage, isLoggedIn } = require('./browser');
const { DIRS, safeAccount } = require('./paths');

function parseCookieString(str) {
  const out = [];
  for (const part of String(str).split(';')) {
    const s = part.trim();
    if (!s) continue;
    const eq = s.indexOf('=');
    if (eq <= 0) continue;
    const name = s.slice(0, eq).trim();
    const value = s.slice(eq + 1).trim();
    if (name) out.push({ name, value });
  }
  return out;
}

function parseLine(line) {
  const raw = String(line || '').trim();
  if (!raw || raw.startsWith('#')) return null;

  let name = '';
  let cookieText = '';

  if (raw.includes('----')) {
    const parts = raw.split('----');
    name = (parts[0] || '').trim();
    // 第二段可能是标记位（0/1），跳过
    const second = (parts[1] || '').trim();
    cookieText = /^\d+$/.test(second) ? parts.slice(2).join('----') : parts.slice(1).join('----');
  } else if (raw.includes('\t')) {
    const i = raw.indexOf('\t');
    name = raw.slice(0, i).trim();
    cookieText = raw.slice(i + 1);
  } else if (raw.includes('|')) {
    const i = raw.indexOf('|');
    name = raw.slice(0, i).trim();
    cookieText = raw.slice(i + 1);
  } else if (/^[^=;]+=\S/.test(raw)) {
    // 只有 cookie，没有名字：用 BDUSS 前 6 位当名字
    name = '';
    cookieText = raw;
  } else {
    return null;
  }

  const cookies = parseCookieString(cookieText);
  if (cookies.length === 0) return null;
  if (!name) {
    const bduss = cookies.find((c) => c.name === 'BDUSS');
    name = '号' + (bduss ? bduss.value.slice(0, 6) : Date.now().toString(36)).replace(/[^A-Za-z0-9]/g, '');
  }
  return { name, cookies };
}

async function importOne(item, onLog = () => {}) {
  const name = safeAccount(item.name);
  const ctx = await openProfile(name, { background: true });
  try {
    const domains = ['.baidu.com', 'baijiahao.baidu.com'];
    const expires = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
    const list = [];
    for (const c of item.cookies) {
      for (const d of domains) {
        list.push({ name: c.name, value: c.value, domain: d, path: '/', expires, secure: true });
      }
    }
    await ctx.addCookies(list);

    const page = await firstPage(ctx);
    await page.goto('https://baijiahao.baidu.com/builder/rc/home', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await page.waitForTimeout(3500);

    const ok = await isLoggedIn(page);

    fs.mkdirSync(DIRS.profiles, { recursive: true });
    fs.writeFileSync(
      path.join(DIRS.profiles, `${name}.json`),
      JSON.stringify({ account: name, loggedAt: new Date().toLocaleString('zh-CN'), imported: 'cookie' }, null, 2),
      'utf8'
    );
    return { name, ok, url: page.url(), cookies: item.cookies.length };
  } finally {
    await ctx.close().catch(() => {});
  }
}

/** 从文本批量导入，逐条回调日志 */
async function importFromText(text, onLog = () => {}) {
  const items = String(text || '')
    .split(/\r?\n/)
    .map(parseLine)
    .filter(Boolean);

  if (items.length === 0) throw new Error('没解析到有效账号，请检查格式');
  onLog(`共 ${items.length} 个账号待导入`);

  const results = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    onLog(`(${i + 1}/${items.length}) ${it.name} … 处理中`);
    try {
      const r = await importOne(it, onLog);
      results.push(r);
      onLog(r.ok ? `  ✓ ${r.name} 登录态有效（${r.cookies} 个 cookie）` : `  ! ${r.name} cookie 已写入，但页面看着没登录：${r.url}`);
    } catch (e) {
      results.push({ name: it.name, ok: false, error: e.message });
      onLog(`  ✗ ${it.name} 失败：${e.message}`);
    }
  }
  const okCount = results.filter((r) => r.ok).length;
  onLog(`完成：${okCount}/${results.length} 个账号导入成功`);
  return { ok: okCount, total: results.length, results };
}

module.exports = { importFromText, importOne, parseLine, parseCookieString };

// 直接运行：node src/import-cookies.js --file xxx.txt
if (require.main === module) {
  (async () => {
    const idx = process.argv.indexOf('--file');
    const file = idx >= 0 ? process.argv[idx + 1] : '';
    if (!file || !fs.existsSync(file)) {
      console.error('文件不存在：' + file);
      process.exit(1);
    }
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const r = await importFromText(text, (m) => console.log(m));
    process.exitCode = r.ok === r.total ? 0 : 1;
  })().catch((e) => {
    console.error('导入失败：' + e.message);
    process.exit(1);
  });
}
