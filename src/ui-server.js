'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { DIRS, ensure, safeAccount, timestamp } = require('./paths');

const jobs = new Map();
const captchas = new Map();
const views = new Map();
const accountLocks = new Map(); // 账号 -> jobId，防止同一 profile 被两个任务同时打开
let seq = 0;
let serverBase = '';

function accountFromArgs(args) {
  const i = args.indexOf('--account');
  return i >= 0 && args[i + 1] ? args[i + 1] : null;
}

/** 节点列表变化后重启代理内核（否则新加的节点端口不监听） */
async function restartProxyCore() {
  try {
    const ipg = require('./ipgroups');
    const core = require('./proxy-core');
    if (!core.binExists()) return { skipped: 'no-bin' };
    const nodes = ipg.allNodes().map((x) => x.node);
    core.stop();
    if (nodes.length === 0) return { stopped: true, count: 0 };
    await core.start(nodes);
    return { started: true, count: nodes.length };
  } catch (e) {
    return { error: e.message };
  }
}

function isAccountBusy(account) {
  return Boolean(account && accountLocks.has(account));
}

function busyError(account) {
  const jobId = accountLocks.get(account);
  return { ok: false, busy: true, error: `账号「${account}」正在执行任务 #${jobId}，等它结束或换一个账号`, jobId };
}

/* ---------- 工具 ---------- */

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 2 * 1024 * 1024 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** 在 Electron 里 process.execPath 是 electron.exe，需要以 Node 模式运行子进程 */
function nodeLaunch(argv, extraEnv) {
  const isElectron = Boolean(process.versions.electron);
  const env = { ...process.env };
  if (isElectron) env.ELECTRON_RUN_AS_NODE = '1';
  // 让子进程知道主服务地址，用于把验证码画面/实时画面推回界面
  if (serverBase) env.BJH_SERVER = serverBase;
  Object.assign(env, extraEnv || {});
  return { cmd: process.execPath, argv: [path.join(DIRS.root, 'src', 'index.js'), ...argv], env };
}

function pushLine(job, line, s) {
  const entry = { t: new Date().toISOString(), line, s: s || 'out' };
  job.lines.push(entry);
  for (const res of job.listeners) res.write(`data: ${JSON.stringify(entry)}\n\n`);
}

function startJob(args, title) {
  const id = String(++seq);
  const job = { id, title, lines: [], listeners: new Set(), done: false, code: null, startedAt: Date.now() };
  jobs.set(id, job);

  const acc = accountFromArgs(args);
  if (acc) accountLocks.set(acc, id);
  job.account = acc;

  const { cmd, argv, env } = nodeLaunch(args, { BJH_JOB_ID: id });
  const child = spawn(cmd, argv, { cwd: DIRS.root, env, stdio: ['ignore', 'pipe', 'pipe'] });

  const onData = (name) => (buf) => {
    buf
      .toString('utf8')
      .split(/\r?\n/)
      .forEach((l) => {
        if (l.trim() !== '') pushLine(job, l, name);
      });
  };
  child.stdout.on('data', onData('out'));
  child.stderr.on('data', onData('err'));
  child.on('error', (e) => {
    job.done = true;
    job.code = -1;
    if (acc && accountLocks.get(acc) === id) accountLocks.delete(acc);
    pushLine(job, `[启动失败] ${e.message}`, 'err');
    for (const r of job.listeners) r.write('event: done\ndata: {}\n\n');
    job.listeners.clear();
  });
  child.on('close', (code) => {
    job.done = true;
    job.code = code;
    if (acc && accountLocks.get(acc) === id) accountLocks.delete(acc);
    pushLine(job, `[进程结束] exit=${code}`, 'sys');
    for (const r of job.listeners) r.write('event: done\ndata: {}\n\n');
    job.listeners.clear();
  });

  return job;
}

/* ---------- 数据 ---------- */

function accountRows() {
  ensure();
  let vaultData = {};
  try {
    vaultData = require('./vault').load();
  } catch {
    vaultData = {};
  }
  const dirs = fs
    .readdirSync(DIRS.profiles, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  const names = new Set([...dirs, ...Object.keys(vaultData)]);
  return [...names].sort().map((name) => {
    let loggedAt = null;
    try {
      loggedAt = JSON.parse(fs.readFileSync(path.join(DIRS.profiles, `${name}.json`), 'utf8')).loggedAt;
    } catch {}
    const v = vaultData[name];
    return {
      account: name,
      user: v ? v.user : null,
      note: v ? v.note : '',
      loggedAt,
      hasSession: dirs.includes(name),
      hasCredential: Boolean(v),
    };
  });
}

/* ---------- 路由 ---------- */

function createServer() {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const p = url.pathname;

      if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
        const file = path.join(DIRS.root, 'ui', 'app.html');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(fs.readFileSync(file));
        return;
      }

      if (req.method === 'GET' && p === '/api/accounts') return json(res, 200, accountRows());

      if (req.method === 'GET' && p === '/api/state') {
        return json(res, 200, {
          root: DIRS.root,
          version: require('../package.json').version,
          accounts: accountRows().length,
          electron: Boolean(process.versions.electron),
          node: process.versions.node,
        });
      }

      if (req.method === 'GET' && p === '/api/metrics') {
        const d = require('./data');
        return json(res, 200, {
          metrics: d.listMetrics(),
          stats: d.publishStats(),
          recent: d.readPublish(60).reverse(),
        });
      }

      if (req.method === 'GET' && p === '/api/history') {
        const d = require('./data');
        return json(res, 200, {
          series: d.historyByAccount(),
          metrics: d.listMetrics(),
          stats: d.publishStats(),
        });
      }

      if (req.method === 'POST' && p === '/api/metrics/import') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        if (!b.file) return json(res, 400, { ok: false, error: '缺少文件路径' });
        try {
          return json(res, 200, { ok: true, ...require('./data').importCsv(b.file) });
        } catch (e) {
          return json(res, 400, { ok: false, error: e.message });
        }
      }

      if (req.method === 'POST' && p === '/api/check-dir') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        const dir = String(b.dir || '').trim();
        if (!dir) return json(res, 400, { ok: false, error: '目录为空' });
        const fsx = require('fs');
        const pathx = require('path');
        try {
          const abs = pathx.resolve(dir);
          fsx.mkdirSync(abs, { recursive: true });
          const probe = pathx.join(abs, `.bjh-probe-${Date.now()}.tmp`);
          fsx.writeFileSync(probe, 'ok');
          fsx.unlinkSync(probe);
          return json(res, 200, { ok: true, dir: abs });
        } catch (e) {
          return json(res, 200, { ok: false, error: e.code ? `${e.code}: ${e.message}` : e.message });
        }
      }

      if (req.method === 'POST' && p === '/api/export-cookies') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        let dir = String(b.dir || '').trim();
        if (dir === '@app') dir = require('path').join(DIRS.root, 'out', 'cookie-export');
        if (!dir) return json(res, 400, { ok: false, error: '请先选择导出目录' });
        if (dir.includes('"') || dir.includes('\n')) return json(res, 400, { ok: false, error: '目录路径不合法' });

        const fsx = require('fs');
        const pathx = require('path');
        try {
          dir = pathx.resolve(dir);
          fsx.mkdirSync(dir, { recursive: true });
          // 真写一个探针文件：accessSync 只查属性，查不出杀软/策略拦截
          const probe = pathx.join(dir, `.bjh-probe-${Date.now()}.tmp`);
          fsx.writeFileSync(probe, 'ok');
          fsx.unlinkSync(probe);
        } catch (e) {
          const hint =
            e.code === 'EPERM' || e.code === 'EACCES'
              ? '（权限被拒：可能是杀毒软件拦截写入，或该目录不允许当前用户写入。换个目录试试，比如 D:\\百家号备份）'
              : '';
          return json(res, 400, { ok: false, error: '目录不可写' + hint + '：' + e.message });
        }

        const args = ['export-cookies', '--dir', dir];
        if (b.account && b.account !== 'all') args.push('--account', b.account);
        const job = startJob(args, '导出 Cookie');
        return json(res, 200, { ok: true, id: job.id, dir });
      }

      if (req.method === 'POST' && p === '/api/import-cookies') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        const text = String(b.text || '').trim();
        if (!text) return json(res, 400, { ok: false, error: '粘贴内容为空' });
        if (text.length > 2 * 1024 * 1024) return json(res, 400, { ok: false, error: '内容太长（超过 2MB）' });

        // 走子进程导入：不阻塞界面，日志能实时看
        const fsx = require('fs');
        const tmpDir = path.join(DIRS.root, 'runtime', 'tmp');
        fsx.mkdirSync(tmpDir, { recursive: true });
        const file = path.join(tmpDir, `cookie-import-${Date.now()}.txt`);
        fsx.writeFileSync(file, text, 'utf8');

        const job = startJob(['import-cookies', '--file', file], '导入 Cookie');
        return json(res, 200, { ok: true, id: job.id });
      }

      if (req.method === 'POST' && p === '/api/collect') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        if (b.account && b.account !== 'all' && isAccountBusy(b.account)) {
          return json(res, 409, busyError(b.account));
        }
        const args = b.account && b.account !== 'all' ? ['collect', '--account', b.account] : ['collect', '--all'];
        // 采集默认后台跑，不要弹窗口
        args.push('--background');
        const job = startJob(args, '采集数据');
        return json(res, 200, { ok: true, id: job.id });
      }

      if (req.method === 'GET' && p === '/api/jobs') {
        return json(res, 200, {
          running: [...jobs.values()].filter((j) => !j.done).map((j) => ({ id: j.id, title: j.title })),
        });
      }

      if (req.method === 'POST' && p === '/api/open-account') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        if (!b.account) return json(res, 400, { ok: false, error: '缺少账号' });
        safeAccount(b.account);
        if (isAccountBusy(b.account)) return json(res, 409, busyError(b.account));

        const { cmd, argv, env } = nodeLaunch(['open-account', '--account', b.account]);
        const child = spawn(cmd, argv, { cwd: DIRS.root, env, detached: true, stdio: 'ignore' });
        child.unref();
        return json(res, 200, { ok: true });
      }

      /* ---------- 验证码中继 ---------- */
      if (req.method === 'POST' && p === '/api/captcha/start') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        const id = 'cap' + ++seq;
        captchas.set(id, { id, dir: b.dir, width: b.width, height: b.height, frame: null, events: [], n: 0, startedAt: Date.now() });
        // 只保留最近 5 个会话
        while (captchas.size > 5) captchas.delete(captchas.keys().next().value);
        return json(res, 200, { ok: true, id });
      }

      if (req.method === 'POST' && p === '/api/captcha/frame') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        const s = captchas.get(b.id);
        if (s) s.frame = { seq: b.seq, data: b.data, w: b.w, h: b.h, at: Date.now() };
        return json(res, 200, { ok: true });
      }

      if (req.method === 'POST' && p === '/api/captcha/event') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        const s = captchas.get(b.id);
        if (s) {
          s.n += 1;
          s.events.push({ n: s.n, type: b.type, x: b.x, y: b.y });
          if (s.events.length > 500) s.events.shift();
        }
        return json(res, 200, { ok: true });
      }

      if (req.method === 'GET' && p === '/api/captcha/events') {
        const id = url.searchParams.get('id');
        const since = Number(url.searchParams.get('since') || 0);
        const s = captchas.get(id);
        return json(res, 200, { ok: true, events: s ? s.events.filter((e) => e.n > since) : [] });
      }

      if (req.method === 'GET' && p === '/api/captcha/current') {
        const list = [...captchas.values()].filter((s) => Date.now() - s.startedAt < 600000);
        const s = list[list.length - 1];
        return json(res, 200, {
          ok: true,
          active: s ? { id: s.id, width: s.width, height: s.height, seq: s.frame ? s.frame.seq : 0 } : null,
        });
      }

      if (req.method === 'GET' && p === '/api/captcha/frame') {
        const s = captchas.get(url.searchParams.get('id'));
        return json(res, 200, { ok: true, frame: s && s.frame ? s.frame : null });
      }

      if (req.method === 'POST' && p === '/api/captcha/end') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        captchas.delete(b.id);
        return json(res, 200, { ok: true });
      }

      if (req.method === 'GET' && p === '/api/title') {
        const f = url.searchParams.get('file') || '';
        return json(res, 200, { ok: true, title: require('./titlegen').makeTitle(f, { limit: 50 }) });
      }

      if (req.method === 'POST' && p === '/api/publish-many') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        if (!b.account) return json(res, 400, { ok: false, error: '缺少账号' });
        const items = Array.isArray(b.items) ? b.items : [];
        if (items.length === 0) return json(res, 400, { ok: false, error: '没有选择视频' });
        if (isAccountBusy(b.account)) return json(res, 409, busyError(b.account));

        // 配了 IP 分组却不能用的，直接拒绝（绝不退回真实 IP 去发布）
        try {
          const ipg = require('./ipgroups');
          const core = require('./proxy-core');
          const px = ipg.playwrightProxyFor(b.account);
          if (ipg.isStrict() && !px.group) {
            return json(res, 400, { ok: false, error: '账号「' + b.account + '」未分配 IP 分组，严格模式下禁止发布（会暴露本机 IP）' });
          }
          if (px.group && !px.proxy) {
            return json(res, 400, { ok: false, error: `IP 分组「${px.group}」不可用：${px.reason}` });
          }
          if (px.group && px.via === 'core' && !core.isRunning()) {
            return json(res, 400, {
              ok: false,
              error: `IP 分组「${px.group}」需要 sing-box 内核，但内核没运行。请把 sing-box.exe 放到 runtime\\bin\\ 后重启软件`,
            });
          }
        } catch {
          /* 分组模块异常时不影响基础发布 */
        }

        ensure();
        const manifestFile = path.join(DIRS.inbox, `_queue-${timestamp()}.json`);
        fs.writeFileSync(
          manifestFile,
          JSON.stringify(
            {
              account: b.account,
              gapSeconds: Number(b.gapSeconds) || 30,
              items: items.map((it) => ({
                file: it.file,
                title: it.title || undefined,
                publish: b.mode === 'publish',
                statement: b.statement,
              })),
            },
            null,
            2
          ),
          'utf8'
        );

        const args = ['batch', '--account', b.account, '--manifest', manifestFile];
        if (b.statement) args.push('--statement', b.statement);
        if (b.mode === 'dry') args.push('--dry-run');
        if (b.autoCover) args.push('--auto-cover');
        if (b.autoTags) args.push('--auto-tags', String(b.autoTags));
        if (b.background) args.push('--background');
        const job = startJob(args, '批量发布');
        return json(res, 200, { ok: true, id: job.id, manifest: manifestFile });
      }

      /* ---------- 发布画面实时回传 ---------- */
      if (req.method === 'POST' && p === '/api/view/frame') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        if (b.id) {
          views.set(String(b.id), { id: String(b.id), data: b.data, w: b.w, h: b.h, at: Date.now() });
          while (views.size > 6) views.delete(views.keys().next().value);
        }
        return json(res, 200, { ok: true });
      }

      if (req.method === 'GET' && p === '/api/view/frame') {
        const id = url.searchParams.get('id');
        const v = views.get(String(id));
        const fresh = v && Date.now() - v.at < 8000 ? v : null;
        return json(res, 200, { ok: true, frame: fresh });
      }

      if (req.method === 'GET' && p === '/api/view/jobs') {
        const list = [...views.values()]
          .filter((v) => Date.now() - v.at < 8000)
          .sort((a, b) => b.at - a.at)
          .map((v) => {
            const j = jobs.get(v.id);
            return { id: v.id, account: j ? j.account : null, title: j ? j.title : null, at: v.at };
          });
        return json(res, 200, { ok: true, jobs: list });
      }

      if (req.method === 'GET' && p === '/api/view/latest') {
        let best = null;
        for (const v of views.values()) {
          if (!best || v.at > best.at) best = v;
        }
        const fresh = best && Date.now() - best.at < 8000 ? best : null;
        return json(res, 200, { ok: true, frame: fresh, running: [...jobs.values()].filter((j) => !j.done).length });
      }

      /* ---------- 本机 IP ---------- */
      if (req.method === 'GET' && p === '/api/local-ip') {
        const os = require('os');
        let lan = '';
        for (const list of Object.values(os.networkInterfaces())) {
          for (const n of list || []) {
            if (n.family === 'IPv4' && !n.internal) {
              lan = n.address;
              break;
            }
          }
          if (lan) break;
        }

        let pub = null;
        let region = '';
        const sources = [
          { url: 'https://myip.ipip.net/', parse: (t) => { const m = t.match(/(\d{1,3}(?:\.\d{1,3}){3})/); const r = t.match(/来自于[:：]\s*(.+)/); return { ip: m && m[1], region: r && r[1].trim() }; } },
          { url: 'https://ipinfo.io/json', parse: (t) => { const j = JSON.parse(t); return { ip: j.ip, region: [j.country, j.region, j.city].filter(Boolean).join(' ') }; } },
          { url: 'https://api.ipify.org?format=json', parse: (t) => ({ ip: JSON.parse(t).ip, region: '' }) },
          { url: 'https://ifconfig.me/ip', parse: (t) => ({ ip: t.trim(), region: '' }) },
        ];
        for (const s of sources) {
          try {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 3500);
            const r = await fetch(s.url, { signal: ctrl.signal });
            clearTimeout(timer);
            if (!r.ok) continue;
            const parsed = s.parse(await r.text());
            if (parsed.ip && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(parsed.ip)) {
              pub = parsed.ip;
              region = parsed.region || '';
              break;
            }
          } catch {
            /* 换下一个源 */
          }
        }
        return json(res, 200, { lan, public: pub, region });
      }

      /* ---------- IP 分组 ---------- */
      if (req.method === 'GET' && p === '/api/ipgroups') {
        const ipg = require('./ipgroups');
        const core = require('./proxy-core');
        const d = ipg.load();
        return json(res, 200, {
          groups: ipg.list(),
          accounts: d.accounts,
          strict: Boolean(d.strict),
          core: { binExists: core.binExists(), binPath: core.BIN },
        });
      }

      if (req.method === 'POST' && p === '/api/ipgroups/add') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        try {
          return json(res, 200, { ok: true, name: require('./ipgroups').addGroup(b.name) });
        } catch (e) {
          return json(res, 400, { ok: false, error: e.message });
        }
      }

      if (req.method === 'POST' && p === '/api/ipgroups/remove') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        require('./ipgroups').removeGroup(b.name);
        await restartProxyCore();
        return json(res, 200, { ok: true });
      }

      if (req.method === 'POST' && p === '/api/ipgroups/nodes') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        try {
          const r = require('./ipgroups').addNodes(b.name, b.text);
          await restartProxyCore();
          return json(res, 200, { ok: true, ...r });
        } catch (e) {
          return json(res, 400, { ok: false, error: e.message });
        }
      }

      if (req.method === 'POST' && p === '/api/ipgroups/node-remove') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        require('./ipgroups').removeNode(b.name, b.index);
        await restartProxyCore();
        return json(res, 200, { ok: true });
      }

      if (req.method === 'POST' && p === '/api/ipgroups/strict') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        return json(res, 200, { ok: true, strict: require('./ipgroups').setStrict(b.strict) });
      }

      if (req.method === 'POST' && p === '/api/ipgroups/assign') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        try {
          const g = require('./ipgroups').assign(b.account, b.group);
          return json(res, 200, { ok: true, group: g });
        } catch (e) {
          return json(res, 400, { ok: false, error: e.message });
        }
      }

      if (req.method === 'POST' && p === '/api/publish') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        if (!b.account) return json(res, 400, { ok: false, error: '缺少账号' });
        if (!b.file) return json(res, 400, { ok: false, error: '缺少视频文件' });
        safeAccount(b.account);
        if (isAccountBusy(b.account)) return json(res, 409, busyError(b.account));
        const args = ['publish', '--account', b.account, '--file', b.file];
        if (b.title) args.push('--title', b.title);
        if (b.tag) args.push('--tag', b.tag);
        if (b.cover) args.push('--cover', b.cover);
        if (b.mode === 'publish') args.push('--publish');
        if (b.statement) args.push('--statement', b.statement);
        if (b.mode === 'dry') args.push('--dry-run');
        if (b.autoCover) args.push('--auto-cover');
        if (b.autoTags) args.push('--auto-tags', String(b.autoTags));
        if (b.background) args.push('--background');
        const job = startJob(args, '发布视频');
        return json(res, 200, { ok: true, id: job.id });
      }

      if (req.method === 'POST' && p === '/api/batch') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        if (!b.account) return json(res, 400, { ok: false, error: '缺少账号' });
        if (!b.manifest) return json(res, 400, { ok: false, error: '缺少清单文件' });
        if (isAccountBusy(b.account)) return json(res, 409, busyError(b.account));
        const args = ['batch', '--account', b.account, '--manifest', b.manifest];
        if (b.gapSeconds) args.push('--gapSeconds', String(b.gapSeconds));
        if (b.publish) args.push('--publish');
        if (b.autoCover) args.push('--auto-cover');
        if (b.autoTags) args.push('--auto-tags', String(b.autoTags));
        if (b.background) args.push('--background');
        const job = startJob(args, '批量发布');
        return json(res, 200, { ok: true, id: job.id });
      }

      if (req.method === 'POST' && p === '/api/login') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        safeAccount(b.account);
        if (isAccountBusy(b.account)) return json(res, 409, busyError(b.account));
        const args = ['login', '--account', b.account];
        if (b.auto) args.push('--auto');
        const job = startJob(args, '登录账号');
        return json(res, 200, { ok: true, id: job.id });
      }

      if (req.method === 'POST' && p === '/api/vault/import') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        if (!b.file) return json(res, 400, { ok: false, error: '缺少文件路径' });
        const r = require('./vault').importFromFile(b.file, { prefix: b.prefix });
        return json(res, 200, { ok: true, ...r });
      }

      if (req.method === 'POST' && p === '/api/vault/delete') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        try {
          require('./vault').remove(b.account);
        } catch (e) {
          return json(res, 400, { ok: false, error: e.message });
        }
        return json(res, 200, { ok: true });
      }

      if (req.method === 'POST' && p === '/api/upload') {
        // 浏览器兜底：没有原生文件框时，把文件复制进 inbox
        const raw = url.searchParams.get('name') || 'file.bin';
        const name = path.basename(raw).replace(/[^\w.\-\u4e00-\u9fa5]/g, '_');
        const dir = path.join(DIRS.inbox, 'uploads');
        ensure();
        fs.mkdirSync(dir, { recursive: true });
        const dest = path.join(dir, `${timestamp()}-${name}`);
        fs.writeFileSync(dest, await readBody(req));
        return json(res, 200, { ok: true, path: dest });
      }

      const m = p.match(/^\/api\/logs\/(\d+)$/);
      if (req.method === 'GET' && m) {
        const job = jobs.get(m[1]);
        if (!job) return json(res, 404, { ok: false, error: '任务不存在' });
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        for (const e of job.lines) res.write(`data: ${JSON.stringify(e)}\n\n`);
        if (job.done) {
          res.write('event: done\ndata: {}\n\n');
          res.end();
        } else {
          job.listeners.add(res);
          req.on('close', () => job.listeners.delete(res));
        }
        return;
      }

      json(res, 404, { ok: false, error: 'not found' });
    } catch (err) {
      json(res, 500, { ok: false, error: err.message });
    }
  });
}

/** 启动服务，返回实际端口 */
function start(port = 0) {
  ensure();
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const actual = server.address().port;
      serverBase = `http://127.0.0.1:${actual}`;
      resolve({ server, port: actual });
    });
  });
}

module.exports = { start };

if (require.main === module) {
  start(Number(process.env.BJH_PORT || 8787)).then(({ port }) => {
    console.log(`百家号发布助手已启动：http://127.0.0.1:${port}`);
  });
}
