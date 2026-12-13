'use strict';
const fs = require('fs');
const path = require('path');
const { openProfile, firstPage, isLoggedIn } = require('./browser');
const { newRunDir, shot } = require('./dom');
const { DIRS, safeAccount } = require('./paths');
const { loadMetrics, saveMetrics, appendHistory } = require('./data');
const { waitIfCaptcha } = require('./publish');
const S = require('./config').load();

/** 首页上要抓的指标：标签文字 -> 字段名 */
const KPI_LABELS = [
  { key: 'posts', label: '累计投稿量' },
  { key: 'plays', label: '累计阅读' },
  { key: 'search', label: '累计百度搜索量' },
  { key: 'fans', label: '总粉丝量' },
  { key: 'income', label: '年度累计总收入' },
  { key: 'income30', label: '近30天分润收益' },
];

/** "1.2万" / "1,234" / "18" -> 数字 */
function parseNum(raw) {
  if (raw === undefined || raw === null) return null;
  let s = String(raw).replace(/[,\s+¥$]/g, '');
  if (!s || s === '-' || s === '--') return null;
  let mult = 1;
  if (/亿/.test(s)) {
    mult = 1e8;
    s = s.replace(/亿.*$/, '');
  } else if (/万/.test(s)) {
    mult = 1e4;
    s = s.replace(/万.*$/, '');
  }
  const n = parseFloat(s);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * mult * 100) / 100;
}

/**
 * 按页面文本的行结构取值。
 * 后台的 KPI 是「标签一行、数值一行、昨日一行」的排版，
 * 所以找标签所在行，再往下取第一个纯数字行，遇到「昨日」就停。
 */
async function extractKpis(page) {
  return page.evaluate((labels) => {
    const lines = (document.body.innerText || '')
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s !== '');

    const pickNumber = (s) => {
      if (!s) return null;
      const m = s.match(/^[¥￥]?\s*(\d[\d,.]*\s*[万亿]?)/);
      return m ? m[1].replace(/\s/g, '') : null;
    };

    const out = {};
    for (const { key, label } of labels) {
      let value = null;
      const idx = lines.findIndex((l) => l.startsWith(label));
      if (idx >= 0) {
        value = pickNumber(lines[idx].slice(label.length).trim());
        if (value === null) {
          for (let j = idx + 1; j <= idx + 3 && j < lines.length; j++) {
            if (/^昨日/.test(lines[j])) break;
            const v = pickNumber(lines[j]);
            if (v !== null) {
              value = v;
              break;
            }
          }
        }
      }
      out[key] = value;
    }
    return out;
  }, KPI_LABELS.map(({ key, label }) => ({ key, label })));
}

/** 抓一个账号的数据 */
async function collectOne(account, opts = {}) {
  const name = safeAccount(account);
  const { dir } = newRunDir(name, 'collect');
  const ipg = require('./ipgroups');
  const px = ipg.playwrightProxyFor(name);
  if (px.group && !px.proxy) {
    throw new Error(`账号「${name}」的 IP 分组「${px.group}」不可用：${px.reason || '未知原因'}`);
  }
  const context = await openProfile(name, {
    headless: opts.headless === true,
    proxy: px.proxy || undefined,
    background: opts.background === true,
  });
  const result = { ok: false, account: name, values: {}, runDir: dir };

  try {
    const page = await firstPage(context);
    await page.goto(S.homeUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(3500);
    await waitIfCaptcha(page, dir);

    if (!(await isLoggedIn(page))) {
      await shot(page, dir, 'not-logged-in');
      throw new Error(`账号「${name}」登录态已失效，请在账号管理里重新登录`);
    }

    // 等数字渲染出来
    for (let i = 0; i < 6; i++) {
      const txt = await page.evaluate(() => document.body.innerText || '');
      if (txt.includes('累计投稿量')) break;
      await page.waitForTimeout(1500);
    }

    const raw = await extractKpis(page);
    const values = {};
    for (const [k, v] of Object.entries(raw)) values[k] = parseNum(v);

    await shot(page, dir, 'home-kpi');
    const bodyText = await page.evaluate(() => (document.body.innerText || '').slice(0, 4000));
    fs.writeFileSync(path.join(dir, 'home-text.txt'), bodyText, 'utf8');

    const metrics = loadMetrics();
    const prev = metrics[name] || {};
    metrics[name] = { ...prev, ...values, updatedAt: new Date().toISOString() };
    saveMetrics(metrics);
    appendHistory(name, values);

    result.ok = true;
    result.values = values;
    console.log(
      `[采集] ${name}：投稿 ${values.posts ?? '—'}，播放 ${values.plays ?? '—'}，粉丝 ${values.fans ?? '—'}，收入 ${values.income ?? '—'}`
    );
    return result;
  } catch (err) {
    result.error = err.message;
    throw err;
  } finally {
    await context.close().catch(() => {});
  }
}

/** 抓所有已登录账号 */
async function collectAll(opts = {}) {
  const dirs = fs
    .readdirSync(DIRS.profiles, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  if (dirs.length === 0) throw new Error('还没有任何已登录的账号');

  const results = [];
  for (let i = 0; i < dirs.length; i++) {
    console.log(`\n[采集] (${i + 1}/${dirs.length}) ${dirs[i]}`);
    try {
      results.push(await collectOne(dirs[i], opts));
    } catch (err) {
      console.log(`[采集] ${dirs[i]} 失败：${err.message}`);
      results.push({ ok: false, account: dirs[i], error: err.message });
    }
  }
  const okCount = results.filter((r) => r.ok).length;
  console.log(`\n[采集] 完成 ${okCount}/${results.length}`);
  return results;
}

module.exports = { collectOne, collectAll, extractKpis, parseNum };
