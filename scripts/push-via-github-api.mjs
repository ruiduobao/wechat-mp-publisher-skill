#!/usr/bin/env node
// git push 的 REST 回退。用法：node scripts/push-via-github-api.mjs [--also-main]
// 仓库根 .env 提供 GITHUB_SYNC_TOKEN 和可选的 PUBLISHER_GIT_REPO。

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

function readTree(git, sha) {
  if (!sha) return [];
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  return decoder.decode(git(['ls-tree', '-z', sha])).split('\0').filter(Boolean).map((entry) => {
    const separator = entry.indexOf('\t');
    const [mode, type, sha] = entry.slice(0, separator).split(' ');
    return { path: entry.slice(separator + 1), mode, type, sha };
  });
}

async function uploadTree(git, api, baseline, target, uploadedBlobs) {
  const previous = new Map(readTree(git, baseline).map((entry) => [entry.path, entry]));
  const entries = readTree(git, target);
  for (const entry of entries) {
    const before = previous.get(entry.path);
    if (before?.sha === entry.sha) continue;
    if (entry.type === 'tree') {
      await uploadTree(git, api, before?.type === 'tree' ? before.sha : null, entry.sha, uploadedBlobs);
    } else if (entry.type === 'blob' && !uploadedBlobs.has(entry.sha)) {
      const content = git(['cat-file', 'blob', entry.sha]);
      const blob = await api('POST', '/git/blobs', { content: content.toString('base64'), encoding: 'base64' });
      if (blob.sha !== entry.sha) throw new Error(`远端 blob 与本地对象不一致：${entry.sha}`);
      uploadedBlobs.add(entry.sha);
    }
  }

  // 每个变动目录按完整条目重建，省略的条目即为删除。未变动的子树直接复用。
  const tree = await api('POST', '/git/trees', { tree: entries });
  if (tree.sha !== target) throw new Error(`远端 tree ${tree.sha} 与本地 tree ${target} 不一致`);
}

export async function pushViaGitHubApi({ repoRoot, alsoMain = false, api, log = console.log }) {
  const git = (args) => execFileSync('git', ['--no-replace-objects', '-C', repoRoot, ...args], { maxBuffer: 64 * 1024 * 1024 });
  const text = (args) => git(args).toString('utf8').replace(/\r?\n$/, '');
  const branch = text(['branch', '--show-current']);
  if (!branch) throw new Error('当前处于 detached HEAD，停止推送');
  const head = text(['rev-parse', `refs/heads/${branch}^{commit}`]);
  const tree = text(['rev-parse', `${head}^{tree}`]);
  const branches = alsoMain && branch !== 'main' ? [branch, 'main'] : [branch];
  const branchRef = (name) => `heads/${name.split('/').map(encodeURIComponent).join('/')}`;
  const refHead = async (name) => (await api('GET', `/git/ref/${branchRef(name)}`)).object.sha;

  const heads = await Promise.all(branches.map(refHead));
  const remoteHead = heads[0];
  if (heads.some((sha) => sha !== remoteHead)) {
    throw new Error(`远端分支 ${branches.join('、')} 的提交不同，停止更新`);
  }
  const remoteTree = (await api('GET', `/git/commits/${remoteHead}`)).tree.sha;
  if (remoteTree === tree) {
    log(`[push] ${branches.join('、')} 的远端 tree 已与本地 HEAD 一致`);
    return;
  }

  // REST 回退创建的提交 SHA 可以不同，基线以本地可达提交的 tree 为准。
  const ancestorTrees = text(['rev-list', '--no-commit-header', '--format=%T', head]).split(/\r?\n/);
  if (!ancestorTrees.includes(remoteTree)) {
    throw new Error(`远端基线 tree ${remoteTree} 与本地 HEAD 的历史不匹配，停止更新`);
  }
  await uploadTree(git, api, remoteTree, tree, new Set());
  const message = text(['log', '-1', '--format=%s', '--no-show-signature', head]);
  const commit = await api('POST', '/git/commits', {
    message: `${message}\n\n(pushed via REST API fallback)`,
    tree,
    parents: [remoteHead],
  });
  const verified = await api('GET', `/git/commits/${commit.sha}`);
  if (verified.tree.sha !== tree || verified.parents.length !== 1 || verified.parents[0].sha !== remoteHead) {
    throw new Error('远端新提交的 tree 或父提交与预期不一致，停止更新');
  }

  const currentHeads = await Promise.all(branches.map(refHead));
  if (currentHeads.some((sha) => sha !== remoteHead)) {
    throw new Error('远端分支在准备提交期间已变化，停止更新');
  }
  for (const name of branches) {
    // GitHub 默认只允许快进。最后一次读取后若出现并发非快进，立即停止后续更新。
    await api('PATCH', `/git/refs/${branchRef(name)}`, { sha: commit.sha });
    log(`[push] 已更新 ${name} (${commit.sha.slice(0, 8)})`);
  }
}

async function main() {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const envPath = path.join(repoRoot, '.env');
  const env = {};
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf-8').split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (match) env[match[1]] = match[2].replace(/^["']|["']$/g, '');
    }
  }
  const token = env.GITHUB_SYNC_TOKEN;
  const repo = env.PUBLISHER_GIT_REPO || 'ruiduobao/wechat-mp-publisher-skill';
  if (!token) {
    console.error('[push] 缺少 GITHUB_SYNC_TOKEN（发布器根目录 .env）');
    process.exitCode = 2;
    return;
  }

  const api = async (method, endpoint, body) => {
    const res = await fetch(`https://api.github.com/repos/${repo}${endpoint}`, {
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
    if (!res.ok) throw new Error(`${method} ${endpoint} -> HTTP ${res.status}`);
    return res.json();
  };

  await pushViaGitHubApi({ repoRoot, alsoMain: process.argv.includes('--also-main'), api });
}

if (process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url) {
  try {
    await main();
  } catch (error) {
    console.error(`[push] ${error.message}`);
    process.exitCode = 1;
  }
}
