#!/usr/bin/env node
/**
 * scripts/push-via-github-api.mjs
 *
 * 本机 `git push` 经 TLS 经常挂死的 REST 回退通道（2026-12-05 沉淀）。
 *
 * 关键约束（血泪教训）：
 * - 必须用 `git cat-file blob HEAD:<path>` 读取**已提交内容**，不能读工作区文件：
 *   本机 Git 对文本启用 autocrlf，工作区是 CRLF、仓库 blob 是 LF；
 *   读工作区上传会把 CRLF 版本推上远端，导致远端 tree 与本地 HEAD 不一致。
 * - 推送后强制比对远端 commit tree 与本地 `HEAD^{tree}`，不一致即退出 1。
 *
 * 用法:
 *   node scripts/push-via-github-api.mjs [--also-main]
 *
 * 环境变量（读仓库根 .env）:
 *   GITHUB_SYNC_TOKEN   必填，仓库写权限令牌
 *   PUBLISHER_GIT_REPO  默认 ruiduobao/wechat-mp-publisher-skill
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envPath = path.join(repoRoot, '.env');
const env = {};
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf-8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
const token = env.GITHUB_SYNC_TOKEN;
const repo = env.PUBLISHER_GIT_REPO || 'ruiduobao/wechat-mp-publisher-skill';
if (!token) {
  console.error('❌ 缺少 GITHUB_SYNC_TOKEN（发布器根目录 .env）');
  process.exit(2);
}

const alsoMain = process.argv.includes('--also-main');
const git = (args) => execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf-8' }).trim();
const gitBuffer = (args) => execFileSync('git', ['-C', repoRoot, ...args], { maxBuffer: 64 * 1024 * 1024 });

const branch = git(['branch', '--show-current']);
if (!branch) {
  console.error('❌ 当前处于 detached HEAD，拒绝推送');
  process.exit(2);
}
const head = git(['rev-parse', 'HEAD']);
const tree = git(['rev-parse', 'HEAD^{tree}']);
const message = git(['log', '-1', '--pretty=%s']);

let base;
try {
  base = git(['rev-parse', `origin/${branch}`]);
} catch {
  console.error(`❌ 找不到 origin/${branch}，请先正常 fetch 一次以确定基线`);
  process.exit(2);
}
if (base === head) {
  console.log(`✅ 本地 ${branch} 与 origin/${branch} 一致（${head.slice(0, 8)}），无需推送`);
  process.exit(0);
}
const files = git(['diff', '--name-only', base, head]).split(/\r?\n/).filter(Boolean);
console.log(`[push] ${branch}: ${base.slice(0, 8)} -> ${head.slice(0, 8)}，变更 ${files.length} 个文件`);

const api = async (method, url, body) => {
  const res = await fetch(`https://api.github.com${url}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'wechat-mp-publisher-push',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(45_000),
  });
  if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res.json();
};

const ref = await api('GET', `/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`);
const remoteHead = ref.object.sha;

const treeEntries = [];
for (const file of files) {
  // 只读已提交 blob，绝不读工作区（CRLF 陷阱）
  const content = gitBuffer(['cat-file', 'blob', `HEAD:${file}`]);
  const blob = await api('POST', `/repos/${repo}/git/blobs`, {
    content: content.toString('base64'),
    encoding: 'base64',
  });
  treeEntries.push({ path: file, mode: '100644', type: 'blob', sha: blob.sha });
  console.log(`  blob ${file} ${blob.sha.slice(0, 8)}`);
}

const newTree = await api('POST', `/repos/${repo}/git/trees`, { base_tree: remoteHead, tree: treeEntries });
const commit = await api('POST', `/repos/${repo}/git/commits`, {
  message: `${message}\n\n(pushed via REST API fallback)`,
  tree: newTree.sha,
  parents: [remoteHead],
});
console.log(`[push] 远端提交 ${commit.sha.slice(0, 8)}`);

const branches = alsoMain && branch !== 'main' ? [branch, 'main'] : [branch];
for (const b of branches) {
  await api('PATCH', `/repos/${repo}/git/refs/heads/${encodeURIComponent(b)}`, { sha: commit.sha, force: true });
  console.log(`[push] 已更新 ${b}`);
}

// 强制自证：远端 tree 必须与本地 HEAD tree 完全一致
const remoteCommit = await api('GET', `/repos/${repo}/git/commits/${commit.sha}`);
if (remoteCommit.tree.sha !== tree) {
  console.error(`❌ 远端 tree ${remoteCommit.tree.sha.slice(0, 8)} ≠ 本地 HEAD tree ${tree.slice(0, 8)}`);
  console.error('   常见原因：上传了工作区 CRLF 内容或漏传文件。请检查后重试。');
  process.exit(1);
}
console.log(`✅ 远端 tree ${tree.slice(0, 8)} 与本地 HEAD 一致`);
