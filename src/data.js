'use strict';
const fs = require('fs');
const path = require('path');
const { DIRS } = require('./paths');

const DATA_DIR = path.join(DIRS.root, 'data');
const METRICS_FILE = path.join(DATA_DIR, 'metrics.json');
const PUBLOG_FILE = path.join(DATA_DIR, 'publish-log.jsonl');
const HISTORY_FILE = path.join(DATA_DIR, 'history.jsonl');

function ensureData() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

/* ---------------- 账号运营数据 ---------------- */

function loadMetrics() {
  ensureData();
  if (!fs.existsSync(METRICS_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(METRICS_FILE, 'utf8') || '{}');
  } catch {
    return {};
  }
}

function saveMetrics(data) {
  ensureData();
  fs.writeFileSync(METRICS_FILE, JSON.stringify(data, null, 2), 'utf8');
}

function listMetrics() {
  const data = loadMetrics();
  return Object.entries(data).map(([account, v]) => ({ account, ...v }));
}

/** 数字清洗：去掉逗号、加号、人民币符号、万/亿单位 */
function num(raw) {
  if (raw === undefined || raw === null) return null;
  let s = String(raw).trim().replace(/[,，\s+¥$%]/g, '');
  if (s === '' || s === '-' || s === '--') return null;
  let mult = 1;
  if (/亿$/.test(s)) {
    mult = 1e8;
    s = s.slice(0, -1);
  } else if (/万$/.test(s)) {
    mult = 1e4;
    s = s.slice(0, -1);
  }
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * mult * 100) / 100;
}

const COLUMN_RULES = [
  { key: 'account', re: /账号|帐号|account|账户|名称|昵称/i },
  { key: 'plays', re: /播放|观看|play|view/i },
  { key: 'reads', re: /阅读|展现|曝光|read|impress/i },
  { key: 'fans', re: /粉丝|关注|fans|follower/i },
  { key: 'income', re: /收益|收入|金额|income|revenue|earn/i },
  { key: 'date', re: /日期|时间|date|day/i },
];

/** 按行拆分，正确处理带引号的字段（如 "1,234,000"）和双引号转义 */
function splitLine(line, delimiter) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out.map((c) => c.trim());
}

/**
 * 导入创作者后台导出的 CSV/TSV。
 * 只靠列名模糊匹配，不要求固定格式；无法识别的列直接忽略。
 */
function importCsv(file) {
  if (!fs.existsSync(file)) throw new Error(`文件不存在：${file}`);
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (lines.length < 2) throw new Error('文件里没有数据行');

  const delimiter = lines[0].includes('\t') ? '\t' : ',';
  const headers = splitLine(lines[0], delimiter);

  const map = {};
  headers.forEach((h, i) => {
    for (const rule of COLUMN_RULES) {
      if (rule.key !== 'date' && map[rule.key] === undefined && rule.re.test(h)) {
        map[rule.key] = i;
        return;
      }
    }
  });

  if (map.account === undefined) {
    throw new Error(`没找到账号列。当前表头：${headers.join(' | ')}`);
  }

  const metrics = loadMetrics();
  let updated = 0;
  const skipped = [];

  for (let i = 1; i < lines.length; i++) {
    const cells = splitLine(lines[i], delimiter);
    const account = (cells[map.account] || '').trim();
    if (!account) {
      skipped.push(i + 1);
      continue;
    }
    const entry = metrics[account] || {};
    if (map.plays !== undefined) entry.plays = num(cells[map.plays]);
    if (map.reads !== undefined) entry.reads = num(cells[map.reads]);
    if (map.fans !== undefined) entry.fans = num(cells[map.fans]);
    if (map.income !== undefined) entry.income = num(cells[map.income]);
    // 表里只有“阅读”没有“播放”时，视为同一个指标
    if (entry.plays === null || entry.plays === undefined) {
      if (entry.reads !== null && entry.reads !== undefined) entry.plays = entry.reads;
    }
    entry.updatedAt = new Date().toISOString();
    metrics[account] = entry;
    updated++;
  }

  saveMetrics(metrics);
  return { total: lines.length - 1, updated, skipped, headers, mapped: Object.keys(map) };
}

/* ---------------- 历史时间序列 ---------------- */

/** 每次采集追加一条快照，用于画趋势线 */
function appendHistory(account, values) {
  ensureData();
  const rec = { at: new Date().toISOString(), account, values };
  fs.appendFileSync(HISTORY_FILE, JSON.stringify(rec) + '\n', 'utf8');
}

function readHistory(limit = 8000) {
  ensureData();
  if (!fs.existsSync(HISTORY_FILE)) return [];
  const lines = fs.readFileSync(HISTORY_FILE, 'utf8').split(/\r?\n/).filter(Boolean);
  const out = [];
  for (const line of lines.slice(-limit)) {
    try {
      out.push(JSON.parse(line));
    } catch {
      /* 跳过坏行 */
    }
  }
  return out;
}

/** 按账号分组的历史序列，按时间正序 */
function historyByAccount(limit) {
  const map = {};
  for (const rec of readHistory(limit)) {
    if (!rec || !rec.account) continue;
    (map[rec.account] = map[rec.account] || []).push({ at: rec.at, ...(rec.values || {}) });
  }
  for (const k of Object.keys(map)) {
    map[k].sort((a, b) => new Date(a.at) - new Date(b.at));
  }
  return map;
}

/* ---------------- 发布记录 ---------------- */

function appendPublish(entry) {
  ensureData();
  fs.appendFileSync(PUBLOG_FILE, JSON.stringify(entry) + '\n', 'utf8');
}

function readPublish(limit = 3000) {
  ensureData();
  if (!fs.existsSync(PUBLOG_FILE)) return [];
  const lines = fs.readFileSync(PUBLOG_FILE, 'utf8').split(/\r?\n/).filter(Boolean);
  const out = [];
  for (const line of lines.slice(-limit)) {
    try {
      out.push(JSON.parse(line));
    } catch {
      /* 跳过坏行 */
    }
  }
  return out;
}

/**
 * 汇总统计。
 * 口径：只有 mode=publish 且 ok=true 才算「发布成功」；
 * 存草稿（draft）单独计数，不进发布量，也不进成功率分母里的成功项。
 * dry（只填表）不计入任何发布口径。
 */
function publishStats() {
  const log = readPublish();
  const now = new Date();
  const dayKey = (d) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const today = dayKey(now);

  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 86400000);
    days.push({ day: dayKey(d), count: 0 });
  }
  const dayIndex = new Map(days.map((d) => [d.day, d]));

  const byAccount = {};
  let todayPublished = 0;
  let todayDraft = 0;
  let publishAttempts = 0;
  let publishOk = 0;

  for (const e of log) {
    const d = dayKey(new Date(e.at));
    const slot = dayIndex.get(d);

    if (e.mode === 'publish') {
      publishAttempts++;
      if (e.ok) {
        publishOk++;
        if (d === today) todayPublished++;
        if (slot) slot.count++;
        byAccount[e.account] = (byAccount[e.account] || 0) + 1;
      }
    } else if (e.mode === 'draft' && e.ok && d === today) {
      todayDraft++;
    }
  }

  return {
    total: log.length,
    today: todayPublished,
    todayDraft,
    ok: publishOk,
    failed: publishAttempts - publishOk,
    successRate: publishAttempts ? Math.round((publishOk / publishAttempts) * 100) : null,
    days,
    byAccount,
  };
}

module.exports = { loadMetrics, saveMetrics, listMetrics, importCsv, appendPublish, readPublish, publishStats, appendHistory, readHistory, historyByAccount, DATA_DIR };
