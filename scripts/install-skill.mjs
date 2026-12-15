#!/usr/bin/env node
// 用户把仓库链接交给 agent 后的一键安装自检。
// 幂等；不打印任何凭据；不接触微信、不写草稿。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dryRun = process.argv.includes('--dry-run');
const problems = [];
const notes = [];

function run(cmd, args, timeout = 120_000) {
  if (dryRun) {
    notes.push(`[dry-run] ${cmd} ${args.join(' ')}`);
    return '';
  }
  return execFileSync(cmd, args, { cwd: root, encoding: 'utf-8', timeout });
}

const has = name => fs.existsSync(path.join(root, name));
if (!has('package.json')) problems.push('仓库根缺少 package.json');
if (!has('node_modules/baoyu-md')) {
  notes.push('安装依赖：bun install');
  try { run('bun', ['install', '--frozen-lockfile']); } catch (err) { problems.push(`bun install 失败：${String(err.message).slice(0, 160)}`); }
}
try { run(process.execPath, ['scripts/install-themes.mjs']); } catch (err) { problems.push(`主题安装失败：${String(err.message).slice(0, 160)}`); }

const envPath = path.join(root, '.env');
if (!fs.existsSync(envPath)) {
  notes.push('未找到 .env：复制 .env.example 为 .env，并按 references/configuration.md 填写源目录与私有状态路径');
} else {
  const env = fs.readFileSync(envPath, 'utf-8');
  for (const key of ['WECHAT_MUSE_ROOT', 'WECHAT_LOCAL_ROOT', 'WECHAT_HISTORY_FILE']) {
    if (!new RegExp(`^\\s*${key}\\s*=`, 'm').test(env)) notes.push(`${key} 未显式配置，将使用默认值（见 references/configuration.md）`);
  }
}

const checks = [
  ['TypeScript', () => run('bun', ['run', 'typecheck'])],
];
for (const [label, fn] of checks) {
  try { fn(); notes.push(`${label} 检查通过`); } catch (err) { problems.push(`${label} 检查失败：${String(err.message).slice(0, 200)}`); }
}

console.log('=== 安装自检 ===');
for (const note of notes) console.log(`- ${note}`);
if (problems.length) {
  console.error('=== 需要处理 ===');
  for (const p of problems) console.error(`- ${p}`);
  process.exit(1);
}
console.log('=== 就绪 ===');
console.log('下一步：node bin/launch-publisher.mjs --keepalive && node bin/launch-publisher.mjs --check --verify');
