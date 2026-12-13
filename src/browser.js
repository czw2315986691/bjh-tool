'use strict';
const path = require('path');
const { chromium } = require('playwright');
const { DIRS, ensure } = require('./paths');

/**
 * 每个账号一个独立的浏览器 profile 目录。
 * 这样登录态（Cookie / localStorage / IndexedDB）由浏览器本身持久化，
 * 不需要我们保存任何密码，也不需要手工维护 storageState 文件。
 */
async function openProfile(account, opts = {}) {
  ensure();
  const userDataDir = path.join(DIRS.profiles, account);

  const args = [];
  if (Array.isArray(opts.position)) {
    // 指定窗口位置（外部查看用），避免沿用 profile 里记录的屏幕外坐标
    args.push(`--window-position=${opts.position[0]},${opts.position[1]}`);
    args.push('--window-size=1400,900');
  } else if (opts.background) {
    // 窗口仍真实存在（不是 headless，不触发风控），只是挪到屏幕外，不抢焦点
    args.push('--window-position=-3200,-3200');
    args.push('--window-size=1440,900');
  } else {
    args.push('--start-maximized');
  }

  // 走代理时堵住 WebRTC 直连泄露
  if (opts.proxy) {
    args.push('--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
  }

  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: opts.headless === true,
    viewport: { width: 1440, height: 900 },
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    acceptDownloads: true,
    proxy: opts.proxy || undefined,
    args,
  });
  context.setDefaultTimeout(opts.timeout || 30000);
  context.setDefaultNavigationTimeout(60000);
  return context;
}

async function firstPage(context) {
  const pages = context.pages();
  if (pages.length > 0) return pages[0];
  return context.newPage();
}

/** 判断当前页是否处于未登录（被弹到登录页）状态 */
function looksLikeLoginUrl(url) {
  return /passport|login|wappass/i.test(url);
}

async function isLoggedIn(page) {
  const url = page.url();
  if (looksLikeLoginUrl(url)) return false;
  if (!/builder\/(rc|author|home)/i.test(url)) return false;
  try {
    const text = await page.evaluate(() => document.body ? document.body.innerText.slice(0, 4000) : '');
    if (/立即登录|请登录|扫码登录/.test(text)) return false;
    return true;
  } catch {
    return false;
  }
}

module.exports = { openProfile, firstPage, isLoggedIn, looksLikeLoginUrl };
