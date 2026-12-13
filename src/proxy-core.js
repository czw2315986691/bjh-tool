'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { DIRS } = require('./paths');

const BIN = path.join(DIRS.root, 'runtime', 'bin', 'sing-box.exe');
const CFG_DIR = path.join(DIRS.root, 'runtime', 'proxy');
const BASE_PORT = 10900;

let child = null;
let runningPorts = new Map(); // nodeKey -> localPort

function binExists() {
  return fs.existsSync(BIN);
}

/** 把一个节点转成 sing-box 的 outbound */
function outboundOf(node, tag) {
  const p = node.protocol;
  if (p === 'hysteria2') {
    return {
      type: 'hysteria2',
      tag,
      server: node.host,
      server_port: node.port,
      password: (node.auth && node.auth.pass) || '',
      tls: {
        enabled: true,
        server_name: (node.extra && node.extra.sni) || node.host,
        insecure: Boolean(node.extra && node.extra.insecure),
      },
      ...(node.extra && node.extra.obfs
        ? { obfs: { type: node.extra.obfs, password: node.extra.obfsPassword || '' } }
        : {}),
    };
  }
  if (p === 'trojan') {
    return {
      type: 'trojan',
      tag,
      server: node.host,
      server_port: node.port,
      password: (node.auth && node.auth.pass) || '',
      tls: {
        enabled: true,
        server_name: (node.extra && node.extra.sni) || node.host,
        insecure: Boolean(node.extra && node.extra.insecure),
      },
    };
  }
  if (p === 'vless') {
    return {
      type: 'vless',
      tag,
      server: node.host,
      server_port: node.port,
      uuid: (node.auth && node.auth.user) || '',
      flow: (node.extra && node.extra.flow) || undefined,
      tls: {
        enabled: (node.extra && node.extra.security) !== 'none',
        server_name: (node.extra && node.extra.sni) || node.host,
      },
      transport: {
        type: (node.extra && node.extra.type) || 'tcp',
        path: (node.extra && node.extra.path) || undefined,
        headers: node.extra && node.extra.host ? { Host: node.extra.host } : undefined,
      },
    };
  }
  if (p === 'vmess') {
    return {
      type: 'vmess',
      tag,
      server: node.host,
      server_port: node.port,
      uuid: (node.auth && node.auth.user) || '',
      alter_id: Number((node.extra && node.extra.aid) || 0),
      security: (node.extra && node.extra.scy) || 'auto',
      tls: node.extra && node.extra.tls ? { enabled: true, server_name: (node.extra && node.extra.sni) || node.host } : undefined,
    };
  }
  if (p === 'shadowsocks') {
    return {
      type: 'shadowsocks',
      tag,
      server: node.host,
      server_port: node.port,
      method: (node.extra && node.extra.method) || (node.auth && node.auth.user) || '',
      password: (node.auth && node.auth.pass) || '',
    };
  }
  return null;
}

/**
 * 为一批节点生成 sing-box 配置并启动。
 * 每个节点一个本地 socks 入站端口，浏览器按账号连对应端口。
 */
function buildConfig(nodes) {
  const inbounds = [];
  const outbounds = [];
  const rules = [];

  nodes.forEach((node, i) => {
    const port = BASE_PORT + i;
    const tag = 'in-' + i;
    inbounds.push({
      type: 'socks',
      tag,
      listen: '127.0.0.1',
      listen_port: port,
    });
    const ob = outboundOf(node, 'out-' + i);
    if (ob) {
      outbounds.push(ob);
      rules.push({ inbound: [tag], outbound: 'out-' + i });
    }
    runningPorts.set(node.host + ':' + node.port + ':' + node.protocol, port);
  });

  outbounds.push({ type: 'direct', tag: 'direct' });
  return {
    log: { level: 'warn' },
    inbounds,
    outbounds,
    route: { rules, final: 'direct' },
  };
}

async function start(nodes) {
  if (!binExists()) {
    throw new Error('缺少 sing-box.exe：请放到 runtime\\bin\\sing-box.exe');
  }
  if (child && !child.killed) return { port: BASE_PORT, reused: true };

  fs.mkdirSync(CFG_DIR, { recursive: true });
  const cfg = buildConfig(nodes);
  const cfgFile = path.join(CFG_DIR, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2), 'utf8');

  // 日志落文件，出问题时能查（stdio:ignore 时看不到任何东西）
  const logFile = path.join(CFG_DIR, 'core.log');
  let fd;
  try {
    fd = fs.openSync(logFile, 'w');
  } catch {
    fd = 'ignore';
  }

  child = spawn(BIN, ['run', '-c', cfgFile], {
    cwd: path.dirname(BIN),
    stdio: ['ignore', fd, fd],
    windowsHide: true,
  });
  child.on('exit', () => {
    child = null;
  });

  // 等端口真的监听上，避免"内核还没起来就去连代理"
  const ok = await waitPort(BASE_PORT, 8000);
  if (!ok) {
    let tail = '';
    try {
      tail = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).slice(-3).join(' | ');
    } catch {}
    stop();
    throw new Error('代理内核启动失败（端口未监听）' + (tail ? '：' + tail : ''));
  }
  return { port: BASE_PORT, count: nodes.length };
}

/** 轮询本地端口是否可连接 */
function waitPort(port, timeoutMs) {
  const net = require('net');
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tryOnce = () => {
      const sock = net.connect({ host: '127.0.0.1', port }, () => {
        sock.destroy();
        resolve(true);
      });
      sock.on('error', () => {
        sock.destroy();
        if (Date.now() > deadline) return resolve(false);
        setTimeout(tryOnce, 250);
      });
      sock.setTimeout(1000, () => {
        sock.destroy();
        if (Date.now() > deadline) return resolve(false);
        setTimeout(tryOnce, 250);
      });
    };
    tryOnce();
  });
}

function stop() {
  if (child && !child.killed) {
    try {
      child.kill();
    } catch {}
  }
  child = null;
  runningPorts = new Map();
}

function portForNode(node) {
  return runningPorts.get(node.host + ':' + node.port + ':' + node.protocol) || null;
}

function isRunning() {
  return Boolean(child && !child.killed);
}

module.exports = { binExists, start, stop, isRunning, portForNode, buildConfig, outboundOf, BIN, BASE_PORT };
