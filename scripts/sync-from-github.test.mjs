import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadEnv, syncFromGithub } from './sync-from-github.mjs';

const headSha = 'a'.repeat(40);
const treeSha = 'b'.repeat(40);
const batch = '公众号/每日推文/20261206_1010';
const article = `${batch}/01_模型_本地版.md`;
const image = `${batch}/images/图 #1.png`;
const stale = `${batch}/02_已移除_本地版.md`;
const manifestName = '.sync-manifest.json';
const pendingName = '.sync-pending.json';

function file(name, content = name) {
  const bytes = Buffer.from(content);
  const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  return { path: name, content: bytes, type: 'blob', sha, size: bytes.length };
}

function fixture(t, { missingDest = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'github-sync-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dest = missingDest ? path.join(root, 'mirror') : root;
  const env = { GITHUB_SYNC_TOKEN: 'offline-test', GITHUB_SYNC_DEST: dest, GITHUB_SYNC_REF: 'release/live' };
  const local = name => path.join(dest, name);
  const read = name => fs.readFileSync(local(name), 'utf-8');
  const write = (name, data) => {
    fs.mkdirSync(path.dirname(local(name)), { recursive: true });
    fs.writeFileSync(local(name), data);
  };
  const manifest = (files, lastCommit = headSha) => {
    write(manifestName, JSON.stringify({ files: Object.fromEntries(files.map(entry => [entry.path, entry.sha])), lastCommit }));
  };
  const logs = [];
  t.mock.method(console, 'log', message => logs.push(message));
  t.mock.method(console, 'warn', message => logs.push(message));
  return { dest, env, local, read, write, manifest, logs };
}

function snapshot(entries, { sha = headSha, treeResponse, respondToDownload } = {}) {
  const downloads = [];
  const requests = [];
  async function request(input) {
    const url = new URL(input);
    assert.equal(url.origin, 'https://api.github.com');
    requests.push(url.pathname);
    const route = url.pathname.replace('/repos/ruiduobao/zimeiti-sync', '');
    if (route === '/commits/release%2Flive') {
      return Response.json({ sha, commit: { tree: { sha: treeSha }, committer: { date: '2026-12-06T00:00:00Z' } } });
    }
    if (route === `/git/trees/${treeSha}`) {
      assert.equal(url.searchParams.get('recursive'), '1');
      return Response.json(treeResponse ?? {
        sha: treeSha, truncated: false, tree: entries.map(({ content, ...entry }) => entry),
      });
    }
    assert.ok(route.startsWith('/contents/'), `Unexpected request ${input}`);
    assert.equal(url.searchParams.get('ref'), sha);
    const name = decodeURIComponent(route.slice('/contents/'.length));
    downloads.push(name);
    const entry = entries.find(entry => entry.path === name);
    assert.ok(entry, `Unexpected content request ${name}`);
    return respondToDownload?.(entry) ?? new Response(entry.content);
  }
  return { request, downloads, requests, wait: async () => {} };
}

function assertNoScratchFiles(dest) {
  assert.deepEqual(fs.readdirSync(dest).filter(name => name.startsWith('.sync-')), [manifestName]);
}

test('loadEnv strips UTF-8 BOM so GITHUB_SYNC_* on the first line is readable', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'github-env-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const envFile = path.join(root, '.env');
  fs.writeFileSync(
    envFile,
    String.fromCharCode(0xfeff) + 'GITHUB_SYNC_TOKEN=bom-token\nGITHUB_SYNC_REPO=owner/repo\n',
    'utf8'
  );
  const env = { GITHUB_SYNC_REPO: 'existing/repo' };
  loadEnv(envFile, env);
  assert.equal(env.GITHUB_SYNC_TOKEN, 'bom-token');
  assert.equal(env.GITHUB_SYNC_REPO, 'existing/repo');
});

test('audits each article, preserves expected companions and existing daily and extra filters', async t => {
  const mirror = fixture(t);
  const companion = `${batch}/01_模型.md`;
  const filtered = [
    `${batch}/02_另一篇.md`, `${batch}/01_同编号异名.md`, `${batch}/无前缀.md`,
    `${batch}/03_带本地版字样_备份.md`, `${batch}/04_大写.MD`,
  ];
  const syncedButNotScanned = [`${batch}/无前缀_本地版.md`, `${batch}/05_扩展名_本地版.markdown`];
  const intentional = [companion, `${batch}/00_索引.md`, `${batch}/_备注.md`, `${batch}/06_纯文本.md`,
    `${batch}/07_网页版.html`, `${batch}/其他目录/笔记.md`];
  const moreFiltered = Array.from({ length: 11 }, (_, i) => `${batch}/另外的稿件${i}.md`);
  const extras = ['公众号/单篇/选题.markdown', '公众号/单篇/images/封面.png'];
  const published = [article, image, ...syncedButNotScanned, ...extras];
  const remote = snapshot([...published, ...filtered, ...intentional, ...moreFiltered].map(name => file(name)));
  await syncFromGithub({ ...mirror, ...remote });
  assert.deepEqual(remote.downloads, published);
  for (const name of published) assert.equal(mirror.read(name), name);
  for (const name of [...filtered, ...moreFiltered]) {
    assert.ok(mirror.logs.some(line => line.includes(name.split('/').at(-1) + '：') && line.includes('同步过滤')), name);
  }
  for (const name of syncedButNotScanned) {
    assert.ok(mirror.logs.some(line => line.includes(name.split('/').at(-1) + '：') && line.includes('已纳入镜像')), name);
  }
  for (const name of intentional) assert.ok(!mirror.logs.some(line => line.includes(name.split('/').at(-1) + '：')), name);
  assert.ok(mirror.logs.some(line => line.includes('额外目录') && line.includes('1 个 Markdown')));
  assertNoScratchFiles(mirror.dest);
});

test('pins content to the resolved HEAD, repairs same-size corruption and missing files, and removes only managed files', async t => {
  const mirror = fixture(t);
  const current = file(article, 'right');
  const asset = file(image, Buffer.from([0, 255, 0x10]));
  const deleted = file(stale);
  mirror.write(current.path, 'wrong');
  mirror.write(deleted.path, deleted.content);
  mirror.write(`${batch}/手工保留.md`, 'keep');
  mirror.manifest([current, asset, deleted]);
  const remote = snapshot([current, asset]);
  await syncFromGithub({ ...mirror, ...remote });
  assert.deepEqual(remote.downloads, [article, image]);
  assert.equal(mirror.read(article), 'right');
  assert.deepEqual(fs.readFileSync(mirror.local(image)), asset.content);
  assert.equal(mirror.read(`${batch}/手工保留.md`), 'keep');
  assert.ok(!fs.existsSync(mirror.local(stale)));
  const manifest = JSON.parse(mirror.read(manifestName));
  assert.deepEqual(manifest.files, { [article]: current.sha, [image]: asset.sha });
  assert.equal(manifest.lastCommit, headSha);
  assert.equal(manifest.lastRemoteCommitAt, '2026-12-06T00:00:00Z');
  assert.ok(Number.isFinite(Date.parse(manifest.lastPullAt)));
  const same = snapshot([current, asset]);
  await syncFromGithub({ ...mirror, ...same });
  assert.deepEqual(same.downloads, []);
  assertNoScratchFiles(mirror.dest);
});

test('rejects truncated and malformed trees before changing or creating a mirror', async t => {
  const mirror = fixture(t);
  const old = file(stale);
  mirror.write(stale, old.content);
  mirror.manifest([old]);
  const before = mirror.read(manifestName);
  for (const treeResponse of [
    { sha: treeSha, truncated: true, tree: [] },
    { sha: treeSha, truncated: false },
    { sha: treeSha, tree: [] },
    { sha: 'e'.repeat(40), truncated: false, tree: [] },
  ]) {
    const remote = snapshot([], { treeResponse });
    await assert.rejects(syncFromGithub({ ...mirror, ...remote }), /文件树.*(?:截断|无效)/);
    assert.deepEqual(remote.downloads, []);
    assert.equal(mirror.read(manifestName), before);
    assert.equal(mirror.read(stale), stale);
    assertNoScratchFiles(mirror.dest);
  }
  const emptyMirror = fixture(t, { missingDest: true });
  const remote = snapshot([], { treeResponse: { sha: treeSha, truncated: true, tree: [] } });
  await assert.rejects(syncFromGithub({ ...emptyMirror, ...remote }), /截断/);
  assert.ok(!fs.existsSync(emptyMirror.dest));
});

test('rejects malformed manifest JSON, schema and paths before any fetch or mirror changes', async t => {
  const mirror = fixture(t);
  mirror.write(stale, 'old');
  for (const input of [
    '{', 'null', '{}', '{"files":[]}', '{"files":{},"lastCommit":42}',
    JSON.stringify({ files: { [stale]: 'bad sha' } }),
    JSON.stringify({ files: { '../outside.md': headSha } }),
    JSON.stringify({ files: { '公众号/../outside.md': headSha } }),
    JSON.stringify({ files: { 'C:\\outside.md': headSha } }),
    JSON.stringify({ files: { [manifestName]: headSha } }),
  ]) {
    mirror.write(manifestName, input);
    const remote = snapshot([]);
    await assert.rejects(syncFromGithub({ ...mirror, ...remote }), /同步清单无效/);
    assert.deepEqual(remote.requests, []);
    assert.equal(mirror.read(manifestName), input);
    assert.equal(mirror.read(stale), 'old');
    assertNoScratchFiles(mirror.dest);
  }
});

test('stages all downloads before applying, rejects size and same-size SHA mismatches, and retries', async t => {
  const mirror = fixture(t);
  const old = file(article, 'old');
  const deleted = file(stale);
  mirror.write(article, old.content);
  mirror.write(stale, deleted.content);
  mirror.manifest([old, deleted]);
  const before = mirror.read(manifestName);
  const entries = [file(article, 'new'), file(image, 'abc')];
  for (const respondToDownload of [
    entry => entry.path === image ? new Response('a') : undefined,
    entry => entry.path === image ? new Response('xyz') : undefined,
    entry => entry.path === image ? new Response(null, { status: 503 }) : undefined,
  ]) {
    const rejected = snapshot(entries, { respondToDownload });
    await assert.rejects(syncFromGithub({ ...mirror, ...rejected }), /下载失败 .*图 #1.png.*(?:大小或 Git blob SHA|503)/);
    assert.deepEqual(rejected.downloads, [article, image, image, image]);
    assert.equal(mirror.read(manifestName), before);
    assert.equal(mirror.read(article), 'old');
    assert.equal(mirror.read(stale), stale);
    assert.ok(!fs.existsSync(mirror.local(image)));
    assertNoScratchFiles(mirror.dest);
  }
  let failures = 0;
  const remote = snapshot(entries, { respondToDownload: entry => {
    if (entry.path === image && failures++ === 0) return new Response(null, { status: 503 });
  } });
  await syncFromGithub({ ...mirror, ...remote });
  assert.deepEqual(remote.downloads, [article, image, image]);
  assert.equal(mirror.read(article), 'new');
  assert.equal(mirror.read(image), 'abc');
  assert.ok(!fs.existsSync(mirror.local(stale)));
  assertNoScratchFiles(mirror.dest);
});

test('recovers from a partial local apply after HEAD advances, including newly created files', async t => {
  const mirror = fixture(t);
  const old = file(stale);
  mirror.write(stale, old.content);
  mirror.manifest([old]);
  const before = mirror.read(manifestName);
  const remote = snapshot([file(article), file(image)], { sha: 'c'.repeat(40) });
  const rename = fs.renameSync;
  const injected = t.mock.method(fs, 'renameSync', (source, target) => {
    if (target === mirror.local(image)) throw new Error('模拟镜像文件写入失败');
    rename(source, target);
  });
  await assert.rejects(syncFromGithub({ ...mirror, ...remote }), /模拟镜像文件写入失败/);
  injected.mock.restore();
  assert.equal(mirror.read(manifestName), before);
  assert.equal(mirror.read(article), article);
  assert.ok(fs.existsSync(mirror.local(pendingName)));
  assert.ok(!fs.existsSync(mirror.local('.sync-lock')));
  const nextHead = 'd'.repeat(40);
  const next = snapshot([old, file(image)], { sha: nextHead });
  await syncFromGithub({ ...mirror, ...next });
  assert.deepEqual(next.downloads, [image]);
  assert.ok(!fs.existsSync(mirror.local(article)));
  assert.equal(mirror.read(stale), stale);
  assert.equal(mirror.read(image), image);
  assert.equal(JSON.parse(mirror.read(manifestName)).lastCommit, nextHead);
  assertNoScratchFiles(mirror.dest);
});

test('rejects unsafe remote paths and an occupied lock without writing files', async t => {
  const mirror = fixture(t);
  const unsafe = snapshot([file(`${batch}/../../outside_本地版.md`)]);
  await assert.rejects(syncFromGithub({ ...mirror, ...unsafe }), /不安全或重复的镜像路径/);
  assert.deepEqual(fs.readdirSync(mirror.dest), []);
  mirror.write('.sync-lock', 'another sync');
  const remote = snapshot([file(article)]);
  await assert.rejects(syncFromGithub({ ...mirror, ...remote }), /镜像同步锁已存在/);
  assert.deepEqual(remote.downloads, []);
  assert.equal(mirror.read('.sync-lock'), 'another sync');
  assert.deepEqual(fs.readdirSync(mirror.dest), ['.sync-lock']);
});

test('mirrors managed videos in configured directories and skips unsupported or over-200MB videos', async t => {
  const mirror = fixture(t);
  const rootVideo = file(`${batch}/demo.mp4`, 'root-video');
  const upperMov = file(`${batch}/images/clip.MOV`, 'mov-video');
  const m4v = file(`${batch}/images/clip.m4v`, 'm4v-video');
  const extraVideo = file('公众号/单篇/单篇视频.mp4', 'extra-video');
  const unsupported = file(`${batch}/notes.webm`, 'not-supported');
  const outside = file('其他目录/clip.mp4', 'not-managed');
  const oversizedPath = `${batch}/images/huge.mp4`;
  const oversized = {
    path: oversizedPath,
    type: 'blob',
    sha: 'f'.repeat(40),
    size: 200 * 1024 * 1024 + 1,
  };
  const remote = snapshot([
    file(article), rootVideo, upperMov, m4v, extraVideo, unsupported, outside, oversized,
  ]);
  await syncFromGithub({ ...mirror, ...remote });

  assert.deepEqual(remote.downloads, [
    article, rootVideo.path, upperMov.path, m4v.path, extraVideo.path,
  ]);
  for (const entry of [rootVideo, upperMov, m4v, extraVideo]) {
    assert.deepEqual(fs.readFileSync(mirror.local(entry.path)), entry.content);
  }
  assert.ok(!fs.existsSync(mirror.local(unsupported.path)));
  assert.ok(!fs.existsSync(mirror.local(outside.path)));
  assert.ok(!fs.existsSync(mirror.local(oversizedPath)));

  const manifest = JSON.parse(mirror.read(manifestName));
  const files = Object.keys(manifest.files).sort();
  assert.deepEqual(files, [article, rootVideo.path, upperMov.path, m4v.path, extraVideo.path].sort());
  assert.ok(!files.includes(oversizedPath));
  assert.ok(mirror.logs.some(line => line.includes('视频文件 4 个') && line.includes('≤200MB')));
  assert.ok(mirror.logs.some(line => line.includes('跳过 1 个超过 200MB 的视频文件')));
  assert.ok(mirror.logs.some(line => line.includes(oversizedPath) && line.includes('200.0MB')));
  assertNoScratchFiles(mirror.dest);
});

test('removes a previously mirrored video once it exceeds the 200MB limit', async t => {
  const mirror = fixture(t);
  const oldVideo = file(`${batch}/old.mp4`, 'old-video');
  mirror.write(oldVideo.path, oldVideo.content);
  mirror.manifest([oldVideo]);
  const oversized = {
    path: oldVideo.path,
    type: 'blob',
    sha: oldVideo.sha,
    size: 200 * 1024 * 1024 + 1,
  };
  const remote = snapshot([oversized]);
  await syncFromGithub({ ...mirror, ...remote });
  assert.deepEqual(remote.downloads, []);
  assert.ok(!fs.existsSync(mirror.local(oldVideo.path)));
  const manifest = JSON.parse(mirror.read(manifestName));
  assert.deepEqual(manifest.files, {});
  assertNoScratchFiles(mirror.dest);
});

test('recovers a stale numeric lock and removes abandoned stage directories', async t => {
  const mirror = fixture(t);
  let deadPid = 900000;
  while (true) {
    try { process.kill(deadPid, 0); deadPid += 1; }
    catch (err) { if (err.code === 'ESRCH') break; deadPid += 1; }
  }
  mirror.write('.sync-lock', `${deadPid}\n`);
  mirror.write('.sync-stage-old/junk', 'junk');
  mirror.write('.sync-stage-older/other', 'junk2');
  const entry = file(article);
  const remote = snapshot([entry]);
  await syncFromGithub({ ...mirror, ...remote });
  assert.equal(mirror.read(article), article);
  assert.ok(!fs.existsSync(mirror.local('.sync-lock')));
  assert.ok(!fs.existsSync(mirror.local('.sync-stage-old')));
  assert.ok(!fs.existsSync(mirror.local('.sync-stage-older')));
  assertNoScratchFiles(mirror.dest);
});

test('downloads >4MB files via raw Range chunks, refreshes temporary download_url and validates content', async t => {
  const mirror = fixture(t);
  const data = Buffer.alloc(4 * 1024 * 1024 + 5);
  for (let i = 0; i < data.length; i++) data[i] = i % 251;
  const entry = file(article, data);
  let metaCalls = 0;
  let rawCalls = 0;
  async function request(input, init = {}) {
    const url = new URL(input);
    if (url.hostname === 'api.github.com') {
      const route = url.pathname.replace('/repos/ruiduobao/zimeiti-sync', '');
      if (route === '/commits/release%2Flive') {
        return Response.json({ sha: headSha, commit: { tree: { sha: treeSha }, committer: { date: '2026-12-06T00:00:00Z' } } });
      }
      if (route === `/git/trees/${treeSha}`) {
        return Response.json({ sha: treeSha, truncated: false, tree: [{ path: entry.path, type: 'blob', sha: entry.sha, size: entry.size }] });
      }
      if (route.startsWith('/contents/')) {
        metaCalls += 1;
        return Response.json({
          size: entry.size,
          sha: entry.sha,
          download_url: `https://raw.githubusercontent.com/ruiduobao/zimeiti-sync/main/${encodeURIComponent(entry.path)}?token=tok${metaCalls}&x=SECRET_URL_TOKEN`,
        });
      }
    }
    if (url.hostname === 'raw.githubusercontent.com') {
      rawCalls += 1;
      assert.equal(init.headers?.['Accept-Encoding'], 'identity');
      assert.ok(!init.headers?.Authorization, 'raw CDN request must not carry GitHub API Authorization');
      const range = String(init.headers?.Range || '').match(/^bytes=(\d+)-(\d+)$/);
      assert.ok(range, `unexpected Range: ${init.headers?.Range}`);
      if (rawCalls === 1) return new Response(null, { status: 404 });
      const start = Number(range[1]);
      const end = Number(range[2]);
      const body = data.subarray(start, end + 1);
      return new Response(body, { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${data.length}` } });
    }
    throw new Error(`unexpected request ${input}`);
  }
  await syncFromGithub({ ...mirror, request, wait: async () => {} });
  assert.equal(metaCalls, 2);
  assert.equal(rawCalls, 2);
  assert.deepEqual(fs.readFileSync(mirror.local(article)), data);
  assertNoScratchFiles(mirror.dest);
});

test('raw download exceptions redact temporary download_url tokens from errors and logs', async t => {
  const mirror = fixture(t);
  const data = Buffer.alloc(4 * 1024 * 1024 + 1);
  const entry = file(article, data);
  async function request(input, init = {}) {
    const url = new URL(input);
    if (url.hostname === 'api.github.com') {
      const route = url.pathname.replace('/repos/ruiduobao/zimeiti-sync', '');
      if (route === '/commits/release%2Flive') {
        return Response.json({ sha: headSha, commit: { tree: { sha: treeSha }, committer: { date: '2026-12-06T00:00:00Z' } } });
      }
      if (route === `/git/trees/${treeSha}`) {
        return Response.json({ sha: treeSha, truncated: false, tree: [{ path: entry.path, type: 'blob', sha: entry.sha, size: entry.size }] });
      }
      if (route.startsWith('/contents/')) {
        return Response.json({
          size: entry.size,
          sha: entry.sha,
          download_url: `https://raw.githubusercontent.com/ruiduobao/zimeiti-sync/main/${encodeURIComponent(entry.path)}?token=SUPERSECRET`,
        });
      }
    }
    if (url.hostname === 'raw.githubusercontent.com') {
      throw new Error(`request to ${input}?token=SUPERSECRET failed`);
    }
    throw new Error(`unexpected request ${input}`);
  }
  await assert.rejects(
    syncFromGithub({ ...mirror, request, wait: async () => {} }),
    err => {
      assert.match(String(err.message), /下载失败/);
      assert.ok(!String(err.message).includes('SUPERSECRET'), `token leaked in error: ${err.message}`);
      return true;
    }
  );
  assert.ok(mirror.logs.every(line => !String(line).includes('SUPERSECRET')), 'token leaked in logs');
  assert.ok(!fs.existsSync(mirror.local(article)));
  assert.deepEqual(fs.readdirSync(mirror.dest).filter(name => name.startsWith('.sync-')), []);
});
