#!/usr/bin/env node
/**
 * scripts/sync-from-github.mjs
 *
 * 通过 GitHub REST API 增量拉取私有同步仓库中的「本地版推文 + 配图」到本地镜像目录。
 * 仅下载发布所需的 `*_本地版.md` 与 `images/**`，跳过体积巨大的 `_网页版.html` 与原始大 Markdown。
 *
 * 环境变量：
 *   GITHUB_SYNC_TOKEN  必填，仓库读取权限的令牌（不要写入仓库文件）
 *   GITHUB_SYNC_REPO   默认 ruiduobao/zimeiti-sync
 *   GITHUB_SYNC_REF    默认 main
 *   GITHUB_SYNC_DEST   默认 C:\Users\Administrator\zimeiti-sync
 *   GITHUB_SYNC_SUBDIR 默认 公众号/每日推文
 *   GITHUB_SYNC_PROXY  可选，如 http://127.0.0.1:7897（Node fetch 不自动读系统代理）
 *
 * 用商标记：<DEST>/.sync-manifest.json（path -> blob sha）
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProxyAgent, setGlobalDispatcher } from 'undici';

// 优先从仓库根目录私有 .env 读取配置（该文件已被 .gitignore 忽略）
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envPath = path.join(repoRoot, '.env');
if (fs.existsSync(envPath)) {
  for (const raw of fs.readFileSync(envPath, 'utf-8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = val;
  }
}

const TOKEN = process.env.GITHUB_SYNC_TOKEN;
const REPO = process.env.GITHUB_SYNC_REPO || 'ruiduobao/zimeiti-sync';
const REF = process.env.GITHUB_SYNC_REF || 'main';
const DEST = process.env.GITHUB_SYNC_DEST || 'C:\\Users\\Administrator\\zimeiti-sync';
const SUBDIR = (process.env.GITHUB_SYNC_SUBDIR || '公众号/每日推文').replace(/\\/g, '/');
// 额外同步目录（如 公众号/单篇：Muse 的单篇/X 精选稿）。只拉 md 与图片，仍不进发布器扫描，
// 需要在导入本地源批次后才可发布；这样至少不会“在仓库里但本地完全看不到”。
const EXTRA_SUBDIRS = (process.env.GITHUB_SYNC_EXTRA_SUBDIRS || '公众号/单篇')
  .split(',')
  .map(s => s.trim().replace(/\\/g, '/').replace(/\/+$/, ''))
  .filter(Boolean);
const PROXY = process.env.GITHUB_SYNC_PROXY || '';

if (!TOKEN) {
  console.error('[sync-from-github] 缺少 GITHUB_SYNC_TOKEN 环境变量');
  process.exit(2);
}

if (PROXY) {
  setGlobalDispatcher(new ProxyAgent(PROXY));
  console.log(`[sync-from-github] 使用代理 ${PROXY}`);
}

const API = 'https://api.github.com';
const headers = {
  Authorization: `Bearer ${TOKEN}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'wechat-mp-publisher-sync',
};

function isWanted(filePath) {
  for (const extra of EXTRA_SUBDIRS) {
    if (!filePath.startsWith(extra + '/')) continue;
    if (/\.(md|markdown)$/i.test(filePath)) return true;
    if (/\/images\//.test(filePath)) return true;
  }
  if (!filePath.startsWith(SUBDIR + '/')) return false;
  const rest = filePath.slice(SUBDIR.length + 1);
  if (/_(本地版\.md|本地版\.markdown)$/.test(rest)) return true;
  if (/\/images\//.test(rest)) return true;
  return false;
}

async function ghJson(url, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(60_000) });
      if (res.status === 401 || res.status === 403) {
        throw new Error(`鉴权失败 HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      if (attempt === retries) throw err;
      await new Promise(r => setTimeout(r, 1200 * attempt));
    }
  }
}

async function downloadRaw(filePath, attempt = 1) {
  const url = `${API}/repos/${REPO}/contents/${filePath.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(REF)}`;
  try {
    const res = await fetch(url, {
      headers: { ...headers, Accept: 'application/vnd.github.raw' },
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  } catch (err) {
    if (attempt >= 3) throw err;
    await new Promise(r => setTimeout(r, 1500 * attempt));
    return downloadRaw(filePath, attempt + 1);
  }
}

function readManifest() {
  const p = path.join(DEST, '.sync-manifest.json');
  if (!fs.existsSync(p)) return { files: {}, lastCommit: '' };
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf-8'));
    return { files: j.files || {}, lastCommit: j.lastCommit || '' };
  } catch {
    return { files: {}, lastCommit: '' };
  }
}

/**
 * 审计“在仓库里但发布器看不到”的稿件（2026-12-05 复盘 R8）。
 * 两套命名约定（Muse 产出 vs 发布器扫描/同步过滤）没有在写入端强制，
 * 消费者必须主动报告被静默过滤的文件，而不是让用户事后发现。
 */
function auditUnsyncedArticles(tree) {
  const byDir = new Map();
  for (const t of tree.tree || []) {
    if (t.type !== 'blob' || !t.path.startsWith(SUBDIR + '/') || !t.path.endsWith('.md')) continue;
    const rest = t.path.slice(SUBDIR.length + 1);
    const slash = rest.indexOf('/');
    if (slash <= 0) continue;
    const dir = rest.slice(0, slash);
    const file = rest.slice(slash + 1);
    if (!/^\d{8}_\d{4}$/.test(dir)) continue;
    if (file.includes('/')) continue; // 只审计批次根目录下的稿件
    if (file.startsWith('00_') || file.startsWith('_') || file.includes('纯文本')) continue;
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(file);
  }
  const issues = [];
  for (const [dir, files] of byDir) {
    if (files.some(f => f.includes('本地版'))) continue; // 该批次已有合规本地版，原始 md 属预期存在
    for (const file of files) {
      const reason = /^\d{2}_/.test(file)
        ? '缺少 _本地版 后缀，同步脚本不会下载（已人工导入本地源可忽略）'
        : '文件名缺少 NN_ 前缀且无 _本地版，发布器扫不到（已人工导入本地源可忽略）';
      issues.push({ path: `${dir}/${file}`, reason });
    }
  }
  return issues;
}

function formatAge(iso) {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return '';
  const minutes = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} 小时 ${minutes % 60} 分钟前`;
  return `${Math.floor(hours / 24)} 天前`;
}

async function main() {
  const pulledAt = new Date();
  console.log(`[sync-from-github] 仓库 ${REPO}@${REF} -> ${DEST}`);
  console.log(`[sync-from-github] 拉取时间: ${pulledAt.toLocaleString('zh-CN', { hour12: false })}`);
  const head = await ghJson(`${API}/repos/${REPO}/commits/${encodeURIComponent(REF)}?per_page=1`);
  const headSha = head.sha;
  const headDate = head.commit?.committer?.date || head.commit?.author?.date || '';
  if (headDate) {
    console.log(`[sync-from-github] 远端最新提交: ${headSha.slice(0, 8)} (${new Date(headDate).toLocaleString('zh-CN', { hour12: false })}, ${formatAge(headDate)})`);
  }
  const manifest = readManifest();

  if (manifest.lastCommit === headSha) {
    console.log(`[sync-from-github] 已是最新提交 ${headSha.slice(0, 8)}，检查缺失文件...`);
  }

  const tree = await ghJson(`${API}/repos/${REPO}/git/trees/${encodeURIComponent(headSha)}?recursive=1`);
  if (tree.truncated) console.warn('[sync-from-github] ⚠️ 仓库文件树被截断，可能漏掉极深层级');

  const auditIssues = auditUnsyncedArticles(tree);
  if (auditIssues.length > 0) {
    console.warn(`[sync-from-github] ⚠️ 发现 ${auditIssues.length} 个“在仓库但发布器扫不到”的稿件（不会自动同步）：`);
    for (const issue of auditIssues.slice(0, 10)) console.warn(`   - ${issue.path}：${issue.reason}`);
    if (auditIssues.length > 10) console.warn(`   ... 其余 ${auditIssues.length - 10} 个省略`);
  }
  const extraMdCount = (tree.tree || []).filter(
    t => t.type === 'blob' && /\.md$/i.test(t.path) && EXTRA_SUBDIRS.some(e => t.path.startsWith(e + '/'))
  ).length;
  if (extraMdCount > 0) {
    console.log(`[sync-from-github] ℹ️ 额外目录 ${EXTRA_SUBDIRS.join(', ')} 共 ${extraMdCount} 个 md 已纳入同步；发布前需导入本地源批次（发布器不直接扫描该目录）`);
  }

  const wanted = (tree.tree || []).filter(t => t.type === 'blob' && isWanted(t.path));
  const toDownload = [];
  for (const f of wanted) {
    const local = path.join(DEST, ...f.path.split('/'));
    const knownSha = manifest.files[f.path];
    if (knownSha === f.sha && fs.existsSync(local) && fs.statSync(local).size === f.size) continue;
    toDownload.push(f);
  }

  console.log(`[sync-from-github] 命中文件 ${wanted.length} 个，需下载 ${toDownload.length} 个`);

  let bytes = 0;
  for (const f of toDownload) {
    const buf = await downloadRaw(f.path);
    const local = path.join(DEST, ...f.path.split('/'));
    fs.mkdirSync(path.dirname(local), { recursive: true });
    fs.writeFileSync(local, buf);
    manifest.files[f.path] = f.sha;
    bytes += buf.length;
    if (f.path.endsWith('_本地版.md')) console.log(`  ✅ ${f.path} (${(buf.length / 1024).toFixed(0)}KB)`);
  }

  // 清理远端已删除、但仍在本地清单中的文件
  const remotePaths = new Set(wanted.map(f => f.path));
  let removed = 0;
  for (const p of Object.keys(manifest.files)) {
    if (remotePaths.has(p)) continue;
    const local = path.join(DEST, ...p.split('/'));
    if (fs.existsSync(local)) {
      fs.rmSync(local, { force: true });
      removed++;
    }
    delete manifest.files[p];
  }

  manifest.lastCommit = headSha;
  manifest.lastPullAt = pulledAt.toISOString();
  manifest.lastRemoteCommitAt = headDate || undefined;
  fs.mkdirSync(DEST, { recursive: true });
  fs.writeFileSync(path.join(DEST, '.sync-manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');

  console.log(`[sync-from-github] 完成：下载 ${toDownload.length} 个文件 ${(bytes / 1048576).toFixed(1)}MB，移除 ${removed} 个，提交 ${headSha.slice(0, 8)}`);
}

main().catch(err => {
  console.error('[sync-from-github] ❌ 失败:', err?.message || err);
  process.exit(1);
});
