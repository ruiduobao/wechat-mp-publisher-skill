#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envPath = path.join(repoRoot, '.env');
if (fs.existsSync(envPath)) {
  // Windows 记事本等工具可能给 .env 写入 UTF-8 BOM，不剥离会让首个键名带上 \uFEFF 而失效。
  const lines = fs.readFileSync(envPath, 'utf-8').replace(/^\uFEFF/, '').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

// 本地 CDP（127.0.0.1）绝不能走系统代理：Bun 的 fetch 会读取 HTTP_PROXY，
// 一旦 Clash 等代理未运行，连接调试端口会误报 ECONNREFUSED。
const noProxyHosts = new Set(
  // 同时保留大写 NO_PROXY 与小写 no_proxy 两处已有例外，避免其中一处被整段覆盖丢失。
  [process.env.NO_PROXY, process.env.no_proxy]
    .flatMap(value => String(value || '').split(','))
    .map(item => item.trim())
    .filter(Boolean)
);
for (const host of ['127.0.0.1', 'localhost', '::1']) noProxyHosts.add(host);
process.env.NO_PROXY = [...noProxyHosts].join(',');
process.env.no_proxy = process.env.NO_PROXY;

const localBun = path.join(os.homedir(), '.bun', 'bin', process.platform === 'win32' ? 'bun.exe' : 'bun');
const bunPath = process.env.WECHAT_BUN_PATH || (fs.existsSync(localBun) ? localBun : 'bun');
const batchScript = path.join(repoRoot, 'scripts', 'batch-fast-wechat.ts');
const args = process.argv.slice(2).map(arg => arg === '--check' ? '--dry-run' : arg);
const isLoneKeepalive = args.length === 1 && args[0] === '--keepalive';
const isHelpRequest = args.some(arg => arg === '--help' || arg === '-h');
const isDryRun = args.includes('--dry-run');

function executableExists(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function findOnPath(command) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const candidates = process.platform === 'win32'
    ? [command, `${command}.exe`, `${command}.cmd`, `${command}.bat`]
    : [command];
  for (const dir of dirs) {
    for (const name of candidates) {
      const full = path.join(dir, name);
      if (executableExists(full)) return full;
    }
  }
  return null;
}

function isBunAvailable(executable) {
  if (!executable) return false;
  if (executable.includes('/') || executable.includes('\\') || path.isAbsolute(executable)) {
    return executableExists(executable);
  }
  return Boolean(findOnPath(executable));
}

function printLauncherHelpFallback() {
  console.log(`微信公众号草稿箱发布器 (统一启动器)

[wechat-launcher] 未找到 Bun 运行时，无法加载完整引擎帮助。
请先安装 Bun（https://bun.sh），或设置环境变量 WECHAT_BUN_PATH 指向 bun 可执行文件后重试。

用法:
  node bin/launch-publisher.mjs [选项]

常用选项:
  --check / --dry-run       只读预检（不写磁盘、不触碰浏览器）
  --verify                  配合 --check 运行在线论文真实性与 DOI/arXiv/链接核查
  --keepalive               轻量登录态探测（必须单独使用）
  --repair                  安全原地精修模式
  --refresh-content         强制在原草稿重建正文与图片（必须与 --id 配合）
  --id <articleId>          指定单篇推文处理
  --theme <name>            排版主题（default|grace|simple|modern|amber|card|cyan|ink|jade|magazine|ocean|olive|vermilion|violet；默认 grace）
  --titles <path.json>      加载外部短标题映射文件
  --skip-verify             配合单个明确 --id 跳过在线核查
  --strict-verify           --check --verify 遇 WARN 也返回失败
  --title-override <title>  覆盖外层标题（仅限单篇模式）
  --search <keyword>        按关键词检索推文
  --latest [N]              选择最新 N 篇文章
  --limit <N>               限制最大处理篇数
  --batch <batchName>       按批次目录过滤
  --days <N>                仅处理最近 N 天
  --source <all|local|muse> 来源过滤
  -h, --help                显示本帮助并退出 (退出码 0)

环境变量:
  WECHAT_BUN_PATH           指定 bun 可执行文件路径（未配置时查找 ~/.bun/bin 与 PATH）`);
}

// --help 只需要展示用法：找不到 bun 时输出内置帮助与环境提示并退出 0，
// 不执行任何引擎命令，也不伪装成其它命令已成功运行。
if (isHelpRequest && !isBunAvailable(bunPath)) {
  printLauncherHelpFallback();
  process.exit(0);
}

// 磁盘预检：磁盘写满会连锁导致同步 ENOSPC、页面资源加载失败、重开复验 JS 异常。
// 磁盘不足时交由调用方调整临时路径，发布器无法确认其它任务的目录是否仍在使用。
function freeBytes(dir) {
  try {
    const stat = fs.statfsSync(dir);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return null;
  }
}

const rawMinFreeMb = process.env.WECHAT_MIN_FREE_MB?.trim();
const parsedMinFreeMb = rawMinFreeMb ? Number(rawMinFreeMb) : 300;
const minFreeMb = Number.isFinite(parsedMinFreeMb) ? Math.max(0, parsedMinFreeMb) : 300;
const minFreeBytes = minFreeMb * 1024 * 1024;
const tempDir = process.env.TEMP || process.env.TMP || os.tmpdir();
if (!isLoneKeepalive && !isHelpRequest) {
  for (const [label, dir] of [['仓库盘', repoRoot], ['临时盘', tempDir]]) {
    const free = freeBytes(dir);
    if (free !== null && free < minFreeBytes) {
      console.error(
        `[wechat-launcher] ❌ ${label}空间不足：${dir} 仅剩 ${(free / 1024 / 1024).toFixed(0)}MB，` +
        `低于 ${minFreeMb}MB 安全线。请清理磁盘，或把 TEMP/TMP 指向有空间的盘（例如 D:\\Temp\\zcode）后重试。`
      );
      process.exit(2);
    }
    if (free !== null) {
      console.log(`[wechat-launcher] ${label}可用空间: ${(free / 1024 / 1024).toFixed(0)}MB`);
    }
  }
}

// 磁盘趋势遥测（2026-12-05）：只追加到私有目录，不判断、不清理用户文件。
// 每次运行一条样本；两次启动之间的时间间隔可能不同。
function appendDiskSample(dir) {
  try {
    const free = freeBytes(dir);
    if (free === null) return;
    const dataDir = path.join(os.homedir(), '.agents', 'skills', 'wechat-md-pipeline', 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const file = path.join(dataDir, 'disk-history.jsonl');
    const freeMb = Math.round(free / 1024 / 1024);
    let prev = null;
    if (fs.existsSync(file)) {
      const lines = fs.readFileSync(file, 'utf-8').trim().split(/\r?\n/).filter(Boolean);
      const last = lines[lines.length - 1];
      if (last) {
        try { prev = JSON.parse(last); } catch {}
      }
    }
    fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), dir, freeMb })}\n`, 'utf-8');
    if (prev && Number.isFinite(prev.freeMb)) {
      const delta = freeMb - prev.freeMb;
      const deltaText = delta === 0 ? '持平' : `${delta > 0 ? '+' : ''}${delta}MB`;
      console.log(`[wechat-launcher] 磁盘趋势: ${freeMb}MB (较上次 ${deltaText})`);
    }
    if (freeMb < 2048) {
      console.warn(`[wechat-launcher] ⚠️ 磁盘低于 2GB（${freeMb}MB），请尽快清理，避免发布中途 ENOSPC。`);
    }
  } catch {}
}
if (!isHelpRequest && !isDryRun) appendDiskSample(repoRoot);

function run(executable, childArgs) {
  return new Promise(resolve => {
    const child = spawn(executable, childArgs, { cwd: repoRoot, stdio: 'inherit', env: process.env });
    child.on('error', err => {
      console.error(`[wechat-launcher] 启动失败: ${err.message}`);
      resolve(1);
    });
    child.on('close', code => resolve(code ?? 1));
  });
}

if (!fs.existsSync(batchScript)) {
  console.error('[wechat-launcher] 未找到统一发布引擎');
  process.exit(1);
}

// 只有严格单独的 --keepalive（或 --help/-h、--dry-run）才跳过 tsc。
// 任何与业务参数混用的 --keepalive 都会先通过 TypeScript 检查，再由参数门禁以退出码 2 拒绝。
if (!isLoneKeepalive && !isHelpRequest && !isDryRun) {
  const tsc = path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
  if (!fs.existsSync(tsc)) {
    console.error('[wechat-launcher] 缺少 TypeScript，请先安装项目依赖 (bun install)');
    process.exit(1);
  }
  console.log('[wechat-launcher] 正式写入前检查 TypeScript...');
  const code = await run(process.execPath, [tsc, '--noEmit', '--project', path.join(repoRoot, 'tsconfig.json')]);
  if (code !== 0) process.exit(code);
}

process.exit(await run(bunPath, ['run', batchScript, ...args]));
