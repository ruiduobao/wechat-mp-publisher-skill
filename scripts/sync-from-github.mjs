#!/usr/bin/env node
/**
 * 通过 GitHub REST API 增量拉取私有仓库中的「本地版推文 + 配图」到本地镜像。
 * 私有配置：GITHUB_SYNC_TOKEN（必填）、GITHUB_SYNC_REPO、GITHUB_SYNC_REF、
 * GITHUB_SYNC_DEST、GITHUB_SYNC_SUBDIR、GITHUB_SYNC_EXTRA_SUBDIRS、GITHUB_SYNC_PROXY。
 * 镜像通过 .sync-manifest.json 记录已同步的文件 SHA 和提交。
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const manifestName = '.sync-manifest.json';
const pendingName = '.sync-pending.json';
const lockName = '.sync-lock';
const stagePrefix = '.sync-stage-';
const shaPattern = /^[a-f0-9]{40}$/;
const markdownPattern = /\.(md|markdown)$/i;
const localEditionPattern = /_本地版\.(md|markdown)$/;
const videoPattern = /\.(mp4|mov|m4v)$/i;
const MAX_VIDEO_BYTES = 200 * 1024 * 1024;
const MAX_VIDEO_MB = 200;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function loadEnv(
  envPath = fileURLToPath(new URL('../.env', import.meta.url)),
  env = process.env
) {
  if (!fs.existsSync(envPath)) return;
  // Windows 记事本等工具可能给 .env 写入 UTF-8 BOM，不剥离会让首个键名带上 \uFEFF 而失效。
  for (const raw of fs.readFileSync(envPath, 'utf-8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && env[key] === undefined) env[key] = val;
  }
}

function normalizeSubdir(value) {
  return value.trim().replace(/\\/g, '/').replace(/\/+$/, '');
}

function isWanted(file, subdir, extras) {
  if (extras.some(extra => file.startsWith(extra + '/'))) {
    if (markdownPattern.test(file) || file.includes('/images/') || videoPattern.test(file)) return true;
  }
  if (!file.startsWith(subdir + '/')) return false;
  const rest = file.slice(subdir.length + 1);
  return localEditionPattern.test(rest) || rest.includes('/images/') || videoPattern.test(rest);
}

function auditUnsyncedArticles(blobs, wanted, subdir) {
  const wantedPaths = new Set(wanted.map(entry => entry.path));
  const issues = [];
  for (const entry of blobs) {
    if (!entry.path.startsWith(subdir + '/')) continue;
    const relative = entry.path.slice(subdir.length + 1);
    const [batch, file, nested] = relative.split('/');
    if (!/^\d{8}_\d{4}$/.test(batch) || !file || nested !== undefined || !markdownPattern.test(file)) continue;
    if (file.startsWith('00_') || file.startsWith('_') || file.includes('纯文本')) continue;

    const hasPrefix = /^\d{2}_/.test(file);
    const synced = wantedPaths.has(entry.path);
    if (hasPrefix && file.endsWith('.md')) {
      if (synced) continue;
      const edition = entry.path.replace(/\.md$/, '_本地版.md');
      if (wantedPaths.has(edition)) continue;
    }
    const reasons = [];
    if (!hasPrefix) reasons.push('缺少 NN_ 前缀');
    if (!file.endsWith('.md')) reasons.push('发布器只扫描小写 .md');
    if (!synced) reasons.push('缺少受支持的 _本地版 后缀');
    issues.push(`${relative}：${reasons.join('，')}（${synced ? '已纳入镜像，发布器扫不到' : '同步过滤'}）`);
  }
  return issues;
}

function pathKey(file) {
  return process.platform === 'win32' ? file.toLowerCase() : file;
}

function checkPath(file, seen) {
  const parts = file.split('/');
  const root = parts[0].toLowerCase();
  const invalid = parts.some(part => !part || part === '.' || part === '..' || /[\\:\x00-\x1f]/.test(part));
  const invalidWindows = process.platform === 'win32' && parts.some(part =>
    /[<>"|?*]|[ .]$/.test(part) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part));
  const key = pathKey(file);
  if (invalid || invalidWindows || [manifestName, pendingName, lockName].includes(root) ||
      root.startsWith(stagePrefix) || seen.has(key)) {
    throw new Error(`不安全或重复的镜像路径 ${JSON.stringify(file)}`);
  }
  seen.add(key);
}

function statIfPresent(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

function readManifest(file) {
  try {
    const stat = statIfPresent(file);
    if (!stat) return { raw: undefined, files: {}, lastCommit: '' };
    if (!stat.isFile()) throw new Error('清单必须是普通文件');
    const raw = fs.readFileSync(file, 'utf-8');
    const data = JSON.parse(raw);
    if (!isObject(data) || !isObject(data.files) ||
        (data.lastCommit !== undefined && data.lastCommit !== '' &&
          (typeof data.lastCommit !== 'string' || !shaPattern.test(data.lastCommit)))) {
      throw new Error('需要 files 对象和有效的 lastCommit');
    }
    for (const field of ['lastPullAt', 'lastRemoteCommitAt']) {
      if (data[field] !== undefined && (typeof data[field] !== 'string' || !Number.isFinite(Date.parse(data[field])))) {
        throw new Error(`${field} 无效`);
      }
    }
    const seen = new Set();
    for (const [name, sha] of Object.entries(data.files)) {
      checkPath(name, seen);
      if (typeof sha !== 'string' || !shaPattern.test(sha)) throw new Error(`无效的 blob SHA ${JSON.stringify(name)}`);
    }
    return { raw, files: data.files, lastCommit: data.lastCommit || '' };
  } catch (err) {
    throw new Error(`同步清单无效 ${file}：${err.message}`);
  }
}

function inspectLocalFile(dest, file) {
  const parts = file.split('/');
  let current = dest;
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    const stat = statIfPresent(current);
    if (stat && !stat.isDirectory()) throw new Error(`镜像父路径不是普通目录 ${current}`);
  }
  const local = path.join(current, parts.at(-1));
  const stat = statIfPresent(local);
  if (stat && !stat.isFile()) throw new Error(`镜像路径不是普通文件 ${local}`);
  return { local, stat };
}

function blobSha(bytes) {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function formatAge(iso) {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} 小时 ${minutes % 60} 分钟前`;
  return `${Math.floor(hours / 24)} 天前`;
}

export async function syncFromGithub({ env = process.env, request = fetch, wait = sleep } = {}) {
  const token = env.GITHUB_SYNC_TOKEN;
  if (!token) throw new Error('缺少 GITHUB_SYNC_TOKEN 环境变量');
  const repo = env.GITHUB_SYNC_REPO || 'ruiduobao/zimeiti-sync';
  const ref = env.GITHUB_SYNC_REF || 'main';
  const dest = env.GITHUB_SYNC_DEST || 'C:\\Users\\Administrator\\zimeiti-sync';
  const subdir = normalizeSubdir(env.GITHUB_SYNC_SUBDIR || '公众号/每日推文');
  const extras = (env.GITHUB_SYNC_EXTRA_SUBDIRS || '公众号/单篇').split(',').map(normalizeSubdir).filter(Boolean);
  const api = `https://api.github.com/repos/${repo}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'wechat-mp-publisher-sync',
  };
  const manifestFile = path.join(dest, manifestName);
  const pendingFile = path.join(dest, pendingName);
  const manifest = readManifest(manifestFile);
  const pending = readManifest(pendingFile);
  const pulledAt = new Date();
  const proxy = env.GITHUB_SYNC_PROXY;
  const dispatcher = proxy
    ? new (await import('undici')).ProxyAgent({ uri: proxy, headersTimeout: 0, bodyTimeout: 0, connectTimeout: 120_000 })
    : undefined;
  if (dispatcher) console.log('[sync-from-github] 使用已配置的代理');

  async function get(url, read, raw = false, timeoutMs) {
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await request(url, {
          headers: { ...headers, Accept: raw ? 'application/vnd.github.raw' : 'application/vnd.github+json' },
          signal: AbortSignal.timeout(timeoutMs ?? (raw ? 120_000 : 60_000)),
          dispatcher,
        });
        if (!response.ok) {
          await response.body?.cancel();
          const reason = response.status === 401 || response.status === 403 ? '鉴权失败 ' : '';
          throw new Error(`${reason}HTTP ${response.status}`);
        }
        return await read(response);
      } catch (err) {
        if (attempt === 3) throw err;
        await wait((raw ? 1500 : 1200) * attempt);
      }
    }
  }

  async function downloadRawContent(entry, encoded, headSha) {
    const verify = content => {
      if (content.length !== entry.size || blobSha(content) !== entry.sha) {
        throw new Error('下载内容的大小或 Git blob SHA 与文件树不符');
      }
      return content;
    };
    // 小于 4MB 文件一次拉取即可；大文件经代理长连接可能在传输中途被断开，改用 raw CDN 的 Range 分片续传式下载。
    if (entry.size <= 4 * 1024 * 1024) {
      return get(`${api}/contents/${encoded}?ref=${headSha}`, async res => verify(Buffer.from(await res.arrayBuffer())), true);
    }
    const sanitizeError = err => String(err && err.message ? err.message : err)
      .replace(/https?:\/\/[^\s"'<>]+/g, match => (/[?&]token=/i.test(match) ? '[下载地址已脱敏]' : match))
      .replace(/([?&]token=)[^&\s"'<>]+/gi, '$1***');
    const allowedDownloadHosts = new Set(['raw.githubusercontent.com', 'objects.githubusercontent.com', 'github.com']);
    const validDownloadUrl = value => {
      if (typeof value !== 'string') return false;
      try {
        const parsed = new URL(value);
        return parsed.protocol === 'https:' && allowedDownloadHosts.has(parsed.hostname.toLowerCase());
      } catch {
        return false;
      }
    };
    let meta = await get(`${api}/contents/${encoded}?ref=${headSha}`, res => res.json());
    const metaValid = value => value && value.size === entry.size && value.sha === entry.sha && validDownloadUrl(value.download_url);
    if (!metaValid(meta)) {
      throw new Error('无法获取大文件 raw 下载地址或元数据不符');
    }
    // raw 下载地址自带短期临时 token；分片耗时较长时需定期刷新，避免中途 404/403。
    let metaFetchedAt = Date.now();
    const refreshMeta = async () => {
      meta = await get(`${api}/contents/${encoded}?ref=${headSha}`, res => res.json());
      if (!metaValid(meta)) throw new Error('刷新大文件 raw 下载地址失败');
      metaFetchedAt = Date.now();
    };
    const chunkSize = 8 * 1024 * 1024;
    const chunks = [];
    let offset = 0;
    while (offset < entry.size) {
      const end = Math.min(entry.size - 1, offset + chunkSize - 1);
      const expected = end - offset + 1;
      let chunk = null;
      let lastError = null;
      for (let attempt = 1; attempt <= 4; attempt++) {
        try {
          if (attempt > 1 || Date.now() - metaFetchedAt > 40_000) await refreshMeta();
          const res = await request(meta.download_url, {
            headers: { Range: `bytes=${offset}-${end}`, 'Accept-Encoding': 'identity' },
            signal: AbortSignal.timeout(120_000),
            dispatcher,
          });
          if (res.status !== 206 && res.status !== 200) {
            await res.body?.cancel();
            throw new Error(`HTTP ${res.status}`);
          }
          if (res.status === 200 && (offset !== 0 || expected !== entry.size)) {
            await res.body?.cancel();
            throw new Error('服务器未按 Range 分片返回');
          }
          if (res.status === 206) {
            const contentRange = String(res.headers?.get?.('content-range') || '');
            if (contentRange && !new RegExp(`^bytes ${offset}-${end}/\\d+$`).test(contentRange)) {
              await res.body?.cancel();
              throw new Error(`分片响应范围不符: ${contentRange}`);
            }
          }
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length !== expected) throw new Error(`分片长度不符 ${buf.length}/${expected}`);
          chunk = buf;
          break;
        } catch (err) {
          // 底层网络错误可能携带含临时 token 的 raw 下载地址；异常文本必须脱敏后才能进入日志。
          lastError = new Error(sanitizeError(err));
          if (attempt < 4) await wait(600 * attempt);
        }
      }
      if (!chunk) throw lastError || new Error('分片下载失败');
      chunks.push(chunk);
      offset = end + 1;
    }
    return verify(Buffer.concat(chunks));
  }

  try {
    console.log(`[sync-from-github] 仓库 ${repo}@${ref} -> ${dest}`);
    console.log(`[sync-from-github] 拉取时间: ${pulledAt.toLocaleString('zh-CN', { hour12: false })}`);
    const head = await get(`${api}/commits/${encodeURIComponent(ref)}?per_page=1`, res => res.json());
    const headSha = head?.sha;
    const treeSha = head?.commit?.tree?.sha;
    if (typeof headSha !== 'string' || !shaPattern.test(headSha) ||
        typeof treeSha !== 'string' || !shaPattern.test(treeSha)) {
      throw new Error('远端提交或根树 SHA 无效');
    }
    const date = head.commit.committer?.date || head.commit.author?.date;
    const headDate = typeof date === 'string' && Number.isFinite(Date.parse(date)) ? date : undefined;
    const headTime = headDate
      ? ` (${new Date(headDate).toLocaleString('zh-CN', { hour12: false })}, ${formatAge(headDate)})`
      : '（提交时间不可用）';
    console.log(`[sync-from-github] 远端最新提交: ${headSha.slice(0, 8)}${headTime}`);
    if (manifest.lastCommit === headSha) {
      console.log(`[sync-from-github] 已是最新提交 ${headSha.slice(0, 8)}，核对镜像文件内容...`);
    }

    const tree = await get(`${api}/git/trees/${treeSha}?recursive=1`, res => res.json());
    if (tree?.truncated === true) throw new Error('仓库文件树被截断，已停止同步');
    if (tree?.truncated !== false || tree.sha !== treeSha || !Array.isArray(tree.tree) ||
        tree.tree.some(entry => !entry || typeof entry.path !== 'string' || !entry.path ||
          !['blob', 'tree', 'commit'].includes(entry.type))) {
      throw new Error('远端文件树无效，已停止同步');
    }
    const blobs = tree.tree.filter(entry => entry.type === 'blob');
    const wantedCandidates = blobs.filter(entry => isWanted(entry.path, subdir, extras));
    const wanted = [];
    const wantedPaths = new Set();
    const oversizedVideos = [];
    for (const entry of wantedCandidates) {
      if (typeof entry.sha !== 'string' || !shaPattern.test(entry.sha) ||
          !Number.isSafeInteger(entry.size) || entry.size < 0) {
        throw new Error(`远端 blob 元数据无效 ${JSON.stringify(entry.path)}`);
      }
      if (videoPattern.test(entry.path) && entry.size > MAX_VIDEO_BYTES) {
        oversizedVideos.push(entry);
        continue;
      }
      checkPath(entry.path, wantedPaths);
      wanted.push(entry);
    }

    if (oversizedVideos.length > 0) {
      console.warn(`[sync-from-github] 跳过 ${oversizedVideos.length} 个超过 ${MAX_VIDEO_MB}MB 的视频文件：`);
      for (const entry of oversizedVideos) {
        console.warn(`   - ${entry.path}（${(entry.size / 1048576).toFixed(1)}MB）`);
      }
    }
    const videoCount = wanted.filter(entry => videoPattern.test(entry.path)).length;
    if (videoCount > 0) {
      console.log(`[sync-from-github] 视频文件 ${videoCount} 个（mp4/mov/m4v，单个 ≤${MAX_VIDEO_MB}MB）已纳入同步`);
    }

    const issues = auditUnsyncedArticles(blobs, wanted, subdir);
    // 已知例外（私有 env，逗号分隔的子串匹配）折叠为一行，避免每轮重复告警消耗注意力。
    const knownPatterns = String(env.GITHUB_SYNC_KNOWN_ISSUES || '')
      .split(',').map(item => item.trim()).filter(Boolean);
    const known = knownPatterns.length ? issues.filter(issue => knownPatterns.some(pattern => issue.includes(pattern))) : [];
    const freshIssues = issues.filter(issue => !known.includes(issue));
    if (freshIssues.length > 0) {
      console.warn(`[sync-from-github] 发现 ${freshIssues.length} 个同步过滤或发布器扫不到的稿件：`);
      for (const issue of freshIssues) console.warn(`   - ${issue}`);
    }
    if (known.length > 0) {
      console.log(`[sync-from-github] 另有 ${known.length} 条已知例外（GITHUB_SYNC_KNOWN_ISSUES 已折叠）：${known.join('；')}`);
    }
    const extraCount = wanted.filter(entry => markdownPattern.test(entry.path) &&
      extras.some(extra => entry.path.startsWith(extra + '/'))).length;
    if (extraCount > 0) {
      console.log(`[sync-from-github] 额外目录 ${extras.join(', ')} 共 ${extraCount} 个 Markdown 已纳入同步；发布前需导入本地源批次`);
    }

    fs.mkdirSync(dest, { recursive: true });
    const lock = path.join(dest, lockName);
    const pidAlive = pid => {
      try { process.kill(pid, 0); return true; }
      catch (err) { return err && err.code === 'EPERM'; }
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.writeFileSync(lock, `${process.pid}\n`, { flag: 'wx' });
        break;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        let holder = NaN;
        try { holder = Number(fs.readFileSync(lock, 'utf-8').trim()); } catch {}
        const stale = Number.isSafeInteger(holder) && holder > 0 && !pidAlive(holder);
        if (!stale || attempt === 1) {
          throw new Error(`镜像同步锁已存在 ${lock}，请在持锁进程退出后重试`);
        }
        // 仅回收“数字 PID 且进程已不存在”的陈旧锁；无法解析的锁不碰，仍要求人工确认。
        try { fs.unlinkSync(lock); } catch {}
      }
    }
    try {
      // 持锁后清理崩溃遗留的旧暂存目录，避免半成品长期占用磁盘；活动同步的目录不会在此被触碰。
      for (const name of fs.readdirSync(dest)) {
        if (name.startsWith(stagePrefix)) {
          try { fs.rmSync(path.join(dest, name), { recursive: true, force: true }); } catch {}
        }
      }
      if (readManifest(manifestFile).raw !== manifest.raw || readManifest(pendingFile).raw !== pending.raw) {
        throw new Error('同步清单已被其他进程更新，请重试');
      }
      const downloads = [];
      for (const entry of wanted) {
        const { local, stat } = inspectLocalFile(dest, entry.path);
        if (stat?.size === entry.size && blobSha(fs.readFileSync(local)) === entry.sha) continue;
        downloads.push({ entry, local, existed: Boolean(stat) });
      }
      const managed = new Map(Object.keys({ ...manifest.files, ...pending.files }).map(file => [pathKey(file), file]));
      const stale = [...managed]
        .filter(([key]) => !wantedPaths.has(key))
        .map(([, file]) => inspectLocalFile(dest, file))
        .filter(({ stat }) => stat);
      console.log(`[sync-from-github] 命中文件 ${wanted.length} 个，需下载 ${downloads.length} 个`);

      const stage = fs.mkdtempSync(path.join(dest, stagePrefix));
      try {
        let bytes = 0;
        for (const [index, { entry }] of downloads.entries()) {
          const encoded = entry.path.split('/').map(encodeURIComponent).join('/');
          let buf;
          try {
            if (entry.size > 4 * 1024 * 1024) {
              console.log(`  大文件分片下载 (${(entry.size / 1048576).toFixed(1)}MB): ${entry.path}`);
            }
            buf = await downloadRawContent(entry, encoded, headSha);
          } catch (err) {
            throw new Error(`下载失败 ${JSON.stringify(entry.path)}：${err.message}`);
          }
          fs.writeFileSync(path.join(stage, String(index)), buf);
          bytes += buf.length;
        }

        const nextManifest = path.join(stage, manifestName);
        fs.writeFileSync(nextManifest, JSON.stringify({
          files: Object.fromEntries(wanted.map(entry => [entry.path, entry.sha])),
          lastCommit: headSha,
          lastPullAt: pulledAt.toISOString(),
          lastRemoteCommitAt: headDate,
        }, null, 2), 'utf-8');
        // Keep newly created files discoverable if applying this snapshot fails before the manifest advances.
        const additions = downloads.filter(({ entry, existed }) => !existed && !managed.has(pathKey(entry.path)));
        if (additions.length > 0) {
          const nextPending = path.join(stage, pendingName);
          const files = { ...pending.files, ...Object.fromEntries(additions.map(({ entry }) => [entry.path, entry.sha])) };
          fs.writeFileSync(nextPending, JSON.stringify({ files }), 'utf-8');
          fs.renameSync(nextPending, pendingFile);
        }
        for (const [index, { entry, local }] of downloads.entries()) {
          fs.mkdirSync(path.dirname(local), { recursive: true });
          fs.renameSync(path.join(stage, String(index)), local);
          if (entry.path.endsWith('_本地版.md')) console.log(`  已写入 ${entry.path}`);
        }
        for (const { local } of stale) fs.unlinkSync(local);
        fs.renameSync(nextManifest, manifestFile);
        if (pending.raw !== undefined || additions.length > 0) fs.unlinkSync(pendingFile);
        console.log(`[sync-from-github] 完成：下载 ${downloads.length} 个文件 ${(bytes / 1048576).toFixed(1)}MB，移除 ${stale.length} 个，提交 ${headSha.slice(0, 8)}`);
      } finally {
        for (const name of fs.readdirSync(stage)) fs.unlinkSync(path.join(stage, name));
        fs.rmdirSync(stage);
      }
    } finally {
      fs.unlinkSync(lock);
    }
  } finally {
    await dispatcher?.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    loadEnv();
    if (process.env.GITHUB_SYNC_TOKEN) {
      await syncFromGithub();
    } else {
      console.error('[sync-from-github] 缺少 GITHUB_SYNC_TOKEN 环境变量');
      process.exitCode = 2;
    }
  } catch (err) {
    console.error('[sync-from-github] 失败:', err?.message || err);
    process.exitCode = 1;
  }
}
