'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { DIRS, ensure, safeAccount } = require('./paths');

const VAULT_DIR = path.join(DIRS.root, 'vault');
const ENC_FILE = path.join(VAULT_DIR, 'accounts.enc');
const PS1 = path.join(DIRS.root, 'tools', 'dpapi.ps1');

function dpapi(action, inFile, outFile) {
  const r = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', PS1, '-Action', action, '-In', inFile, '-Out', outFile],
    { encoding: 'utf8', windowsHide: true }
  );
  if (r.status !== 0) {
    throw new Error(`凭据${action === 'protect' ? '加密' : '解密'}失败：${(r.stderr || r.stdout || '').trim()}`);
  }
}

function tmp(name) {
  ensure();
  fs.mkdirSync(VAULT_DIR, { recursive: true });
  return path.join(VAULT_DIR, `.tmp-${process.pid}-${name}`);
}

/** 读取保险箱；不存在则返回空表 */
function load() {
  if (!fs.existsSync(ENC_FILE)) return {};
  const plain = tmp('load.json');
  try {
    dpapi('unprotect', ENC_FILE, plain);
    const raw = fs.readFileSync(plain, 'utf8');
    return JSON.parse(raw || '{}');
  } catch (err) {
    throw new Error(
      `保险箱解锁失败（${err.message}）。\n可能是文件被拷到了别的电脑/别的 Windows 用户下，DPAPI 密钥不匹配。`
    );
  } finally {
    try {
      fs.unlinkSync(plain);
    } catch {}
  }
}

function save(data) {
  const plain = tmp('save.json');
  try {
    fs.writeFileSync(plain, JSON.stringify(data, null, 2), 'utf8');
    dpapi('protect', plain, ENC_FILE);
  } finally {
    try {
      fs.unlinkSync(plain);
    } catch {}
  }
}

function add(account, user, password, note) {
  const name = safeAccount(account);
  if (!user || !password) throw new Error('账号和密码都不能为空');
  const data = load();
  data[name] = { user, password, note: note || '', updatedAt: new Date().toISOString() };
  save(data);
  return name;
}

function list() {
  const data = load();
  return Object.entries(data).map(([account, v]) => ({
    account,
    user: v.user,
    note: v.note,
    updatedAt: v.updatedAt,
  }));
}

function get(account) {
  const data = load();
  return data[safeAccount(account)] || null;
}

function remove(account) {
  const name = safeAccount(account);
  const data = load();
  if (!data[name]) throw new Error(`保险箱里没有账号「${name}」`);
  delete data[name];
  save(data);
  return name;
}

/**
 * 批量导入账号本。每行一个账号，支持分隔符：
 *   user----password   （推荐，密码里含逗号空格也不会错）
 *   user,password
 *   user<TAB>password
 * 以 # 开头的行和空行会被跳过。
 */
function importFromFile(file, opts = {}) {
  if (!fs.existsSync(file)) throw new Error(`文件不存在：${file}`);
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));

  const prefix = opts.prefix || '号';
  const data = load();
  let added = 0;
  const bad = [];

  lines.forEach((line, i) => {
    let parts;
    if (line.includes('----')) parts = line.split(/\s*----\s*/);
    else if (line.includes('\t')) parts = line.split('\t');
    else parts = line.split(/\s*,\s*/);
    const user = (parts[0] || '').trim();
    const password = (parts[1] || '').trim();
    if (!user || !password) {
      bad.push(i + 1);
      return;
    }
    const name = `${prefix}${String(i + 1).padStart(2, '0')}`;
    data[name] = { user, password, note: opts.note || '', updatedAt: new Date().toISOString() };
    added++;
  });

  save(data);
  return { total: lines.length, added, bad };
}

/** 从标准输入读密码，不回显 */function readPassword(promptText) {
  return new Promise((resolve, reject) => {
    process.stdout.write(promptText);
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      let buf = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (c) => (buf += c));
      stdin.on('end', () => resolve(buf.split(/\r?\n/)[0]));
      return;
    }
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let buf = '';
    const onData = (ch) => {
      if (ch === '\r' || ch === '\n') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stdout.write('\n');
        resolve(buf);
        return;
      }
      if (ch === '\u0003') {
        stdin.setRawMode(false);
        stdin.pause();
        process.stdout.write('\n');
        reject(new Error('已取消'));
        return;
      }
      if (ch === '\u007f' || ch === '\b') {
        if (buf.length > 0) {
          buf = buf.slice(0, -1);
          process.stdout.write('\b \b');
        }
        return;
      }
      buf += ch;
      process.stdout.write('*');
    };
    stdin.on('data', onData);
  });
}

module.exports = { load, save, add, list, get, remove, importFromFile, readPassword, ENC_FILE };
