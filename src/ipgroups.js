'use strict';
const fs = require('fs');
const path = require('path');
const { DIRS } = require('./paths');
const { parseLink, toPlaywrightProxy } = require('./proxylink');

const FILE = path.join(DIRS.root, 'data', 'ip-groups.json');

function load() {
  try {
    const raw = fs.readFileSync(FILE, 'utf8');
    const j = JSON.parse(raw);
    if (!j.groups) j.groups = {};
    if (!j.accounts) j.accounts = {};
    if (typeof j.strict !== 'boolean') j.strict = false;
    return j;
  } catch {
    return { groups: {}, accounts: {}, strict: false };
  }
}

/** 未分组账号是否禁止发布 */
function isStrict() {
  return Boolean(load().strict);
}

function setStrict(v) {
  const d = load();
  d.strict = Boolean(v);
  save(d);
  return d.strict;
}

function save(data) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(data, null, 2), 'utf8');
}

function list() {
  const d = load();
  return Object.entries(d.groups).map(([name, g]) => ({
    name,
    nodes: (g.nodes || []).map((n, i) => ({ index: i, name: n.name, protocol: n.protocol, host: n.host, port: n.port, browserDirect: n.browserDirect })),
    accountCount: Object.values(d.accounts).filter((x) => x === name).length,
  }));
}

function addGroup(name) {
  const n = String(name || '').trim();
  if (!n) throw new Error('分组名不能为空');
  const d = load();
  if (!d.groups[n]) d.groups[n] = { nodes: [] };
  save(d);
  return n;
}

function removeGroup(name) {
  const d = load();
  delete d.groups[name];
  for (const [acc, g] of Object.entries(d.accounts)) if (g === name) delete d.accounts[acc];
  save(d);
}

/** 批量粘贴链接（支持换行、空格、逗号分隔） */
function addNodes(groupName, text) {
  const d = load();
  if (!d.groups[groupName]) d.groups[groupName] = { nodes: [] };
  const lines = String(text || '')
    .split(/[\r\n,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const added = [];
  const failed = [];
  for (const line of lines) {
    const p = parseLink(line);
    if (!p.ok) {
      failed.push({ line: line.slice(0, 40), error: p.error });
      continue;
    }
    d.groups[groupName].nodes.push({
      name: p.name,
      protocol: p.protocol,
      host: p.host,
      port: p.port,
      browserDirect: Boolean(p.browserDirect),
      auth: p.auth,
      extra: p.extra || {},
      raw: p.raw,
    });
    added.push({ name: p.name, protocol: p.protocol, browserDirect: Boolean(p.browserDirect) });
  }
  save(d);
  return { added, failed, total: d.groups[groupName].nodes.length };
}

function removeNode(groupName, index) {
  const d = load();
  const g = d.groups[groupName];
  if (!g) throw new Error('分组不存在');
  g.nodes.splice(Number(index), 1);
  save(d);
}

/** 账号分配到分组（传空则解除） */
function assign(account, groupName) {
  const d = load();
  if (!groupName) delete d.accounts[account];
  else {
    if (!d.groups[groupName]) throw new Error('分组不存在：' + groupName);
    d.accounts[account] = groupName;
  }
  save(d);
  return d.accounts[account] || null;
}

function groupOf(account) {
  const d = load();
  return d.accounts[account] || null;
}

/** 所有节点按固定顺序展开，索引决定本地端口（与 proxy-core 保持一致） */
function allNodes() {
  const d = load();
  const out = [];
  for (const [groupName, g] of Object.entries(d.groups)) {
    (g.nodes || []).forEach((node) => {
      out.push({ group: groupName, node, index: out.length });
    });
  }
  return out;
}

/** 账号 -> 组内某个节点（按账号名散列，保证同一账号长期用同一个节点） */
function nodeFor(account) {
  const d = load();
  const groupName = d.accounts[account];
  if (!groupName) return { group: null, node: null };
  const g = d.groups[groupName];
  if (!g || !g.nodes || g.nodes.length === 0) return { group: groupName, node: null };

  let h = 0;
  for (const ch of String(account)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const localIdx = h % g.nodes.length;

  const global = allNodes().filter((x) => x.group === groupName);
  const hit = global[localIdx];
  return { group: groupName, node: hit ? hit.node : g.nodes[localIdx], index: hit ? hit.index : 0 };
}

/** 解析该账号最终该用的浏览器代理 */
function playwrightProxyFor(account) {
  const { group, node, index } = nodeFor(account);
  if (!group) return { group: null, proxy: null, reason: '未分配 IP 分组' };
  if (!node) return { group, proxy: null, reason: '分组里还没有节点' };

  if (node.browserDirect) {
    return { group, proxy: toPlaywrightProxy({ ok: true, ...node }), node, via: 'direct', reason: null };
  }
  // 需要内核：本地 socks5 端口
  const port = require('./proxy-core').BASE_PORT + (index || 0);
  return {
    group,
    node,
    via: 'core',
    proxy: { server: `socks5://127.0.0.1:${port}` },
    port,
    reason: null,
  };
}

module.exports = { load, save, list, addGroup, removeGroup, addNodes, removeNode, assign, groupOf, nodeFor, allNodes, playwrightProxyFor, isStrict, setStrict, FILE };
