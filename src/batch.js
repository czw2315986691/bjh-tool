'use strict';
const fs = require('fs');
const path = require('path');
const { newRunDir } = require('./dom');
const { DIRS, safeAccount } = require('./paths');
const { publishOne } = require('./publish');
const S = require('./config').load();

function abs(p) {
  return path.isAbsolute(p) ? p : path.resolve(DIRS.root, p);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 按清单批量发布。
 * 清单格式（inbox/manifest.json）：
 * {
 *   "items": [
 *     { "file": "inbox/01.mp4", "title": "标题", "tag": "标签a,标签b",
 *       "cover": "inbox/01.jpg", "publish": false }
 *   ]
 * }
 */
async function batch(opts = {}) {
  const manifestPath = abs(opts.manifest || path.join(DIRS.inbox, 'manifest.json'));
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`清单不存在：${manifestPath}\n先把它建好，格式见 README。`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const account = safeAccount(opts.account || manifest.account);
  const items = Array.isArray(manifest.items) ? manifest.items : [];
  if (items.length === 0) throw new Error('清单里没有 items');

  const gap = Number(opts.gapSeconds || manifest.gapSeconds || S.gapSeconds);
  const { dir } = newRunDir(account, 'batch');
  const report = { account, startedAt: new Date().toISOString(), gapSeconds: gap, results: [] };

  console.log(`[批量] 账号「${account}」共 ${items.length} 条，间隔 ${gap}s`);
  console.log(`[批量] 现场记录：${dir}`);

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const label = `[${i + 1}/${items.length}]`;
    console.log(`\n${label} ${item.title || item.file}`);
    const started = Date.now();
    try {
      const r = await publishOne({
        account,
        file: item.file,
        title: item.title,
        tag: item.tag,
        cover: item.cover,
        publish: item.publish === true || opts.publish === true,
        headless: opts.headless === true,
        dryRun: opts.dryRun === true,
        autoCover: item.autoCover === true || opts.autoCover === true,
        autoTags: item.autoTags !== undefined ? item.autoTags : opts.autoTags,
        background: opts.background === true,
        statement: opts.statement || item.statement,
      });
      report.results.push({ ...item, ok: true, runDir: r.runDir, seconds: Math.round((Date.now() - started) / 1000) });
      console.log(`${label} 完成`);
    } catch (err) {
      report.results.push({ ...item, ok: false, error: err.message, seconds: Math.round((Date.now() - started) / 1000) });
      console.error(`${label} 失败：${err.message}`);
    }
    if (i < items.length - 1) {
      console.log(`[批量] 等待 ${gap}s 后继续…`);
      await sleep(gap * 1000);
    }
  }

  report.finishedAt = new Date().toISOString();
  const reportFile = path.join(dir, 'report.json');
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2), 'utf8');

  const okCount = report.results.filter((r) => r.ok).length;
  console.log(`\n[批量] 成功 ${okCount}/${report.results.length}`);
  console.log(`[批量] 报告：${reportFile}`);
  return report;
}

module.exports = { batch };
