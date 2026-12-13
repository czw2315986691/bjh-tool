'use strict';
const path = require('path');

/** 需要剥掉的噪音标记（复合词放在前面，避免只删掉一半留下"版"） */
const NOISE = [
  /1080\s*p/gi,
  /2160\s*p/gi,
  /4\s*k/gi,
  /高清版/gi,
  /超清版/gi,
  /蓝光版/gi,
  /完整版/gi,
  /修复版/gi,
  /重制版/gi,
  /高清/gi,
  /超清/gi,
  /蓝光/gi,
  /无\s*bug/gi,
  /合集/gi,
  /抖音/gi,
  /快手/gi,
  /搬运/gi,
  /转载/gi,
];

/** 清理后可能残留的孤立"版"字 */
const ORPHAN = [/(^|\s)版(?=\s|$)/g, /\s+版$/g];

const BRACKETS = [/（[^）]*）/g, /\([^)]*\)/g, /【[^】]*】/g, /\[[^\]]*\]/g, /《[^》]*》/g];

/**
 * 从文件名生成标题。
 * 会去掉括号注释、画质/平台等噪音词，压到上限以内。
 * 不追求"好"，只追求"能用且不离谱"——真正的文案还得靠人或模型。
 */
function makeTitle(filePath, opts = {}) {
  const limit = opts.limit || 50;
  const min = opts.min || 8;

  let t = path.basename(filePath, path.extname(filePath));
  for (const re of BRACKETS) t = t.replace(re, ' ');
  for (const re of NOISE) t = t.replace(re, ' ');
  for (const re of ORPHAN) t = t.replace(re, ' ');

  t = t
    .replace(/[_]+/g, ' ')
    .replace(/[|｜]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-—–,，。.、:：]+/, '')
    .replace(/[\s\-—–,，。.、:：]+$/, '')
    .trim();

  // 全是噪音词时（如"完整版合集 4K"），清理后会变空——别拼出"（完整片段分享）"这种废标题
  if (!t) return '精彩片段分享';

  if (t.length > limit) {
    t = t.slice(0, limit).trim();
    // 别把词切一半，往回退到最近的空格
    const cut = t.lastIndexOf(' ');
    if (cut > min) t = t.slice(0, cut);
  }
  if (t.length < min) t = (t + '（完整片段分享）').slice(0, limit);
  if (t.length < min) t = '精彩片段分享';
  return t;
}

module.exports = { makeTitle };
