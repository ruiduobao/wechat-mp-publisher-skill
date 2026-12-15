#!/usr/bin/env node
// 将仓库内 themes/*.css 同步到 baoyu-md 的主题目录，使 --theme <name> 可用。
// 幂等：内容不同才覆盖；缺失依赖时给出明确诊断。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkgRoot = path.join(root, 'node_modules', 'baoyu-md');
const themeDirs = [path.join(pkgRoot, 'dist', 'themes'), path.join(pkgRoot, 'src', 'themes')];
const sourceDir = path.join(root, 'themes');

if (!fs.existsSync(pkgRoot)) {
  console.error('[install-themes] 缺少 baoyu-md 依赖，请先在仓库根目录运行 bun install');
  process.exit(2);
}
if (!fs.existsSync(sourceDir)) {
  console.error('[install-themes] 缺少仓库主题目录 themes/');
  process.exit(2);
}

let copied = 0;
const files = fs.readdirSync(sourceDir).filter(name => name.endsWith('.css'));
for (const dir of themeDirs) {
  if (!fs.existsSync(dir)) continue;
  for (const name of files) {
    const target = path.join(dir, name);
    const content = fs.readFileSync(path.join(sourceDir, name));
    if (fs.existsSync(target) && fs.readFileSync(target).equals(content)) continue;
    fs.writeFileSync(target, content);
    copied++;
  }
}
const dist = themeDirs[0];
const installed = fs.existsSync(dist) ? fs.readdirSync(dist).filter(n => n.endsWith('.css')).length : 0;
console.log(`[install-themes] 同步 ${files.length} 个主题，更新 ${copied} 个文件；主题目录现有 ${installed} 个 CSS`);
