'use strict';
const path = require('path');
const fs = require('fs');
const { DIRS, timestamp } = require('./paths');

/** 这批现场证据放在 out/<runId>/ 下，出问题时可以直接看截图 */
function newRunDir(account, tag) {
  const runId = `${timestamp()}-${account}-${tag}`;
  const dir = path.join(DIRS.out, runId);
  fs.mkdirSync(dir, { recursive: true });
  return { runId, dir };
}

async function shot(page, dir, name) {
  const file = path.join(dir, `${name}.png`);
  try {
    await page.screenshot({ path: file, fullPage: true });
    return file;
  } catch {
    return null;
  }
}

function isCss(s) {
  return /^[#.\[]/.test(s) || /[\[=]/.test(s) || s.includes('>>');
}

async function resolve(page, candidate) {
  try {
    const loc = isCss(candidate)
      ? page.locator(candidate).first()
      : page.getByText(candidate, { exact: false }).first();
    const count = await loc.count();
    if (count === 0) return null;
    if (!(await loc.isVisible().catch(() => false))) return null;
    return loc;
  } catch {
    return null;
  }
}

async function clickAny(page, candidates, timeout = 3000) {
  for (const c of candidates) {
    const loc = await resolve(page, c);
    if (!loc) continue;
    try {
      await loc.click({ timeout });
      return c;
    } catch {
      continue;
    }
  }
  return null;
}

async function fillAny(page, candidates, value, timeout = 5000) {
  for (const c of candidates) {
    const loc = await resolve(page, c);
    if (!loc) continue;
    try {
      await loc.click({ timeout });
      await loc.fill('');
      await loc.type(value, { delay: 20 });
      return c;
    } catch {
      continue;
    }
  }
  return null;
}

/** 把页面上所有可交互元素的文字抓出来，用于我远程调选择器 */
async function dumpInteractives(page) {
  return page.evaluate(() => {
    const out = [];
    const sel = 'button, a, input, textarea, [role=button], [contenteditable=true]';
    document.querySelectorAll(sel).forEach((el) => {
      const text = (el.innerText || el.value || el.placeholder || '').trim().slice(0, 60);
      if (!text) return;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return;
      out.push({
        tag: el.tagName.toLowerCase(),
        type: el.type || '',
        placeholder: el.placeholder || '',
        text,
        visible: true,
      });
    });
    return out.slice(0, 300);
  });
}

/** 百度安全验证弹窗（旋转/拖动滑块）是否出现 */
const CAPTCHA_SEL = '.passMod_dialog-wrapper.passMod_show';

async function hasCaptcha(page) {
  try {
    return (await page.locator(CAPTCHA_SEL).count()) > 0;
  } catch {
    return false;
  }
}

/** 按按钮文字精确点击（优先 role=button，避免点到「定时发布」这类同前缀按钮） */
async function clickButton(page, name, timeout = 8000) {
  try {
    const btn = page.getByRole('button', { name, exact: true }).first();
    if ((await btn.count()) > 0 && (await btn.isVisible().catch(() => false))) {
      await btn.click({ timeout });
      return true;
    }
  } catch {
    /* 落到下面的文字匹配 */
  }
  const hit = await clickAny(page, [name], timeout);
  return Boolean(hit);
}

module.exports = { newRunDir, shot, clickAny, fillAny, clickButton, dumpInteractives, hasCaptcha, CAPTCHA_SEL };
