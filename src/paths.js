'use strict';
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');

const DIRS = {
  root: ROOT,
  profiles: path.join(ROOT, 'profiles'),
  inbox: path.join(ROOT, 'inbox'),
  out: path.join(ROOT, 'out'),
  config: path.join(ROOT, 'config'),
  logs: path.join(ROOT, 'logs'),
};

function ensure() {
  for (const dir of Object.values(DIRS)) fs.mkdirSync(dir, { recursive: true });
}

/** 账号名只允许安全字符，避免路径穿越 */
function safeAccount(name) {
  if (!name || typeof name !== 'string') throw new Error('缺少账号名');
  if (!/^[A-Za-z0-9_\-\u4e00-\u9fa5]{1,40}$/.test(name)) {
    throw new Error('账号名只允许中英文、数字、下划线、短横线，长度 1-40');
  }
  return name;
}

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

module.exports = { ROOT, DIRS, ensure, safeAccount, timestamp };
