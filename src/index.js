'use strict';
const fs = require('fs');
const path = require('path');
const { DIRS, ensure, safeAccount } = require('./paths');

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      // --dry-run / --gap-seconds 统一转成 dryRun / gapSeconds
      const key = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        out[key] = true;
      } else {
        out[key] = next;
        i++;
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

function ask(question) {
  const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (ans) => {
    rl.close();
    resolve(ans.trim());
  }));
}

function listAccounts() {
  ensure();
  const dirs = fs.readdirSync(DIRS.profiles, { withFileTypes: true }).filter((d) => d.isDirectory());
  return dirs.map((d) => {
    const metaFile = path.join(DIRS.profiles, `${d.name}.json`);
    let meta = {};
    try {
      meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    } catch {
      /* 没有元数据文件也算存在 */
    }
    return { account: d.name, ...meta };
  });
}

function help() {
  console.log(`
百家号视频发布助手

  node src/index.js login    --account <账号名>
      打开可见浏览器，由你本人扫码/短信登录一次，之后会话复用。

  node src/index.js publish  --account <账号名> --file <视频路径> --title "8-40字标题"
                             [--tag 标签a,标签b] [--cover 封面.jpg]
                             [--publish]        # 不加则只存草稿
                             [--dry-run]        # 只填表，不提交
                             [--headless]

  node src/index.js batch    --account <账号名> [--manifest inbox/manifest.json]
                             [--gapSeconds 90] [--publish] [--dry-run]

  node src/index.js inspect  --account <账号名>
      侦察发布页结构，产出截图与元素清单，用于应对页面改版。

  node src/index.js accounts
      列出已保存登录态的账号。

  node src/index.js vault add --account <别名> [--user 登录名] [--note 备注]
  node src/index.js vault import --file 账号本.txt [--prefix 号]
  node src/index.js vault list / remove --account <别名>
      本地加密保险箱（Windows DPAPI），密码只有这台机器的当前用户能解开。

  node src/index.js login --account <别名> --auto
      从保险箱取出账号密码自动填入登录页；滑块/短信验证仍需你本人完成。

安全说明：本工具不保存账号密码，只依赖浏览器 profile 里的登录态。
`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  ensure();

  switch (cmd) {
    case 'login': {
      const { login } = require('./login');
      await login(args);
      break;
    }
    case 'publish': {
      const { publishOne } = require('./publish');
      const r = await publishOne(args);
      console.log(JSON.stringify({ ok: r.ok, runDir: r.runDir, steps: r.steps }, null, 2));
      break;
    }
    case 'batch': {
      const { batch } = require('./batch');
      const report = await batch(args);
      if (report.results.some((r) => !r.ok)) process.exitCode = 2;
      break;
    }
    case 'inspect': {
      const { inspect } = require('./inspect');
      await inspect(args);
      break;
    }
    case 'export-cookies': {
      const { exportTo } = require('./export-cookies');
      if (!args.dir) throw new Error('缺少导出目录 --dir');
      await exportTo(args.dir, { account: args.account }, (m) => console.log(m));
      break;
    }

    case 'import-cookies': {
      const { importFromText } = require('./import-cookies');
      const fs2 = require('fs');
      if (!args.file || !fs2.existsSync(args.file)) throw new Error('找不到文件：' + args.file);
      const text = fs2.readFileSync(args.file, 'utf8').replace(/^\uFEFF/, '');
      const r = await importFromText(text, (m) => console.log(m));
      if (r.ok === 0) process.exitCode = 2;
      break;
    }

    case 'collect': {
      const { collectOne, collectAll } = require('./collect');
      if (args.account && args.account !== 'all') {
        await collectOne(args.account, args);
      } else {
        await collectAll(args);
      }
      break;
    }
    case 'open-account': {
      require('./open-account');
      break;
    }
    case 'accounts': {
      const list = listAccounts();
      if (list.length === 0) console.log('还没有任何账号，先运行 login。');
      else console.table(list);
      break;
    }
    case 'vault': {
      const sub = args._[1];
      const v = require('./vault');
      if (sub === 'add') {
        if (!args.account) throw new Error('用法：vault add --account <别名> [--user 登录名] [--pass 密码] [--note 备注]');
        const user = args.user || (await ask('登录名（手机号/邮箱）: '));
        const pass = args.pass || (await v.readPassword('密码（输入不显示）: '));
        v.add(args.account, user, pass, args.note);
        console.log(`已加密保存账号「${args.account}」。密文：${v.ENC_FILE}`);
      } else if (sub === 'list') {
        const rows = v.list();
        if (rows.length === 0) console.log('保险箱是空的。');
        else console.table(rows);
      } else if (sub === 'import') {
        if (!args.file) throw new Error('用法：vault import --file 账号本.txt [--prefix 号] [--note 备注]');
        const r = v.importFromFile(args.file, { prefix: args.prefix, note: args.note });
        console.log(`导入完成：共 ${r.total} 行，成功 ${r.added} 条，跳过 ${r.bad.length} 行`);
        if (r.bad.length) console.log('有问题的行号：' + r.bad.join(', '));
        console.log('');
        console.log(`[重要] 原文件 ${args.file} 现在是明文，请立即删除，别留在磁盘上。`);
        console.log(`密文位置：${v.ENC_FILE}`);
      } else if (sub === 'remove') {
        if (!args.account) throw new Error('用法：vault remove --account <别名>');
        v.remove(args.account);
        console.log(`已删除「${args.account}」`);
      } else {
        console.log(`
保险箱用法：
  node src/index.js vault add    --account <别名> [--user 登录名] [--note 备注]
  node src/index.js vault list
  node src/index.js vault remove --account <别名>

密码用 Windows DPAPI 加密存于 vault/accounts.enc，
只有当前 Windows 用户 + 这台机器能解开。
`);
      }
      break;
    }
    default:
      help();
  }
}

main().catch((err) => {
  console.error('\n[错误] ' + err.message);
  process.exit(1);
});
