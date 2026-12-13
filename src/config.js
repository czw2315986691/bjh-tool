'use strict';
const fs = require('fs');
const path = require('path');
const { DIRS } = require('./paths');

const DEFAULTS = {
  homeUrl: 'https://baijiahao.baidu.com/builder/rc/home',

  // 进入视频发布页：先用候选 URL 直接跳，失败再点页面上的“发布”
  publishUrls: [
    'https://baijiahao.baidu.com/builder/rc/edit?type=videoV2',
    'https://baijiahao.baidu.com/builder/rc/edit?type=video',
  ],
  publishEntryClicks: ['发布', '发布视频', '视频'],

  fileInput: ['input[type=file]'],
  // 视频发布页没有独立标题框，「作品描述」就是标题+描述（contenteditable）
  title: ['[class*="contentEdit"]', 'div[contenteditable="true"]'],
  coverTrigger: ['上传封面', '更换封面', '设置封面', '修改封面'],
  tagInput: ["input[placeholder*='标签']", "input[placeholder*='话题']"],
  submit: ['发布'],
  draft: ['存草稿'],
  // 发布前必选的创作声明：无需声明 / 含AI生成内容 / 内容为转载 / 个人观点
  creationStatement: '内容为转载',
  uploadDoneHints: ['上传成功', '上传完成', '已上传', '转码中', '100%'],

  // 发布节奏：同一账号两条之间的间隔（秒），避免短时间高频请求
  gapSeconds: 90,
  // 单条视频上传等待上限（秒）
  uploadTimeoutSeconds: 900,
};

function load() {
  const file = path.join(DIRS.config, 'selectors.json');
  if (!fs.existsSync(file)) return { ...DEFAULTS };
  try {
    const user = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ...DEFAULTS, ...user };
  } catch (err) {
    console.warn(`[config] selectors.json 解析失败，使用默认值：${err.message}`);
    return { ...DEFAULTS };
  }
}

module.exports = { load, DEFAULTS };
