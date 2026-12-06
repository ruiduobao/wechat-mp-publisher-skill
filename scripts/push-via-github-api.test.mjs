import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pushViaGitHubApi } from './push-via-github-api.mjs';

const branch = 'feature/topic';

function repoGit(root) {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Offline Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Offline Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  return (args, input) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', input, env }).trimEnd();
}

function makeBlob(git, name, content, mode = '100644') {
  return { path: name, mode, type: 'blob', sha: git(['hash-object', '-w', '--stdin'], content) };
}

function makeTree(git, entries) {
  const input = entries.map(({ path, mode, type, sha }) => `${mode} ${type} ${sha}\t${path}\0`).join('');
  return git(['mktree', '-z'], input);
}

function makeCommit(git, tree, parents, message) {
  return git(['commit-tree', tree, ...parents.flatMap((sha) => ['-p', sha]), '-m', message]);
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rest-ref-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, 'local');
  const remoteRoot = path.join(root, 'remote.git');
  fs.mkdirSync(repoRoot);
  const local = repoGit(repoRoot);
  local(['init', '-q', '--object-format=sha1', `--initial-branch=${branch}`]);
  const keep = makeBlob(local, 'keep.txt', 'keep\n');
  const nested = { path: 'folder', mode: '040000', type: 'tree', sha: makeTree(local, [keep]) };
  const oldTree = makeTree(local, [
    keep, nested, makeBlob(local, 'gone.txt', 'delete me\n'),
    makeBlob(local, 'notes.txt', 'original\n'), makeBlob(local, 'swap', 'formerly a file\n'),
  ]);
  const oldCommit = makeCommit(local, oldTree, [], 'Initial fixture');
  local(['update-ref', 'HEAD', oldCommit]);
  local(['clone', '--quiet', '--bare', '--no-local', repoRoot, remoteRoot]);
  const remote = repoGit(remoteRoot);
  const restCommit = makeCommit(remote, oldTree, [oldCommit], 'Prior REST commit');
  const refs = new Map([[branch, restCommit], ['main', restCommit]]);

  const newTree = makeTree(local, [
    { ...keep, mode: '100755' },
    makeBlob(local, 'notes.txt', 'only committed content\n'),
    makeBlob(local, 'link', 'notes.txt', '120000'),
    makeBlob(local, 'folder', 'formerly a directory\n'),
    { ...nested, path: 'swap' },
    { path: 'submodule', mode: '160000', type: 'commit', sha: '1'.repeat(40) },
  ]);
  const head = makeCommit(local, newTree, [oldCommit], 'Local fixture update');
  local(['update-ref', 'HEAD', head]);
  // The tracking ref and worktree intentionally give the wrong result if trusted.
  local(['update-ref', `refs/remotes/origin/${branch}`, head]);
  fs.writeFileSync(path.join(repoRoot, 'notes.txt'), 'uncommitted worktree content\r\n');

  const calls = [];
  const api = async (method, endpoint, body) => {
    calls.push({ method, endpoint, body });
    if (method === 'GET' && endpoint.startsWith('/git/ref/heads/')) {
      return { object: { sha: refs.get(endpoint.slice('/git/ref/heads/'.length)) } };
    }
    if (method === 'GET' && endpoint.startsWith('/git/commits/')) {
      const [tree, ...parents] = remote(['show', '-s', '--format=%T %P', endpoint.split('/').at(-1)]).split(' ');
      return { tree: { sha: tree }, parents: parents.map((sha) => ({ sha })) };
    }
    if (method === 'POST' && endpoint === '/git/blobs') {
      assert.equal(body.encoding, 'base64');
      return { sha: remote(['hash-object', '-w', '--stdin'], Buffer.from(body.content, 'base64')) };
    }
    if (method === 'POST' && endpoint === '/git/trees') {
      return { sha: makeTree(remote, body.tree) };
    }
    if (method === 'POST' && endpoint === '/git/commits') {
      return { sha: makeCommit(remote, body.tree, body.parents, body.message) };
    }
    if (method === 'PATCH' && endpoint.startsWith('/git/refs/heads/')) {
      assert.deepEqual(Object.keys(body), ['sha']);
      const name = endpoint.slice('/git/refs/heads/'.length);
      try {
        remote(['merge-base', '--is-ancestor', refs.get(name), body.sha]);
      } catch (error) {
        if (error.status === 1) throw new Error('HTTP 422: non-fast-forward');
        throw error;
      }
      refs.set(name, body.sha);
      return { object: { sha: body.sha } };
    }
    assert.fail(`Unexpected request ${method} ${endpoint}`);
  };
  const push = (options = {}) => pushViaGitHubApi({ repoRoot, api, log: () => {}, ...options });
  const concurrentCommit = () => makeCommit(remote, oldTree, [restCommit], 'Concurrent update');
  return { calls, api, refs, push, remote, concurrentCommit, oldCommit, restCommit, newTree };
}

test('matches a REST baseline by ancestor tree and fast-forwards both refs with the complete committed tree', async (t) => {
  const f = fixture(t);
  await f.push({ alsoMain: true });

  const commit = f.refs.get(branch);
  assert.notEqual(commit, f.restCommit);
  assert.equal(f.refs.get('main'), commit);
  assert.equal(f.remote(['rev-parse', `${commit}^`]), f.restCommit);
  assert.equal(f.remote(['rev-parse', `${commit}^{tree}`]), f.newTree);
  assert.equal(f.remote(['show', `${commit}:notes.txt`]), 'only committed content');
  const verify = f.calls.findIndex(({ method, endpoint }) => method === 'GET' && endpoint === `/git/commits/${commit}`);
  const firstPatch = f.calls.findIndex(({ method }) => method === 'PATCH');
  assert.ok(verify >= 0 && verify < firstPatch);

  f.calls.length = 0;
  await f.push({ alsoMain: true });
  assert.ok(f.calls.every(({ method }) => method === 'GET'));
});

test('accepts the exact ancestor as the remote baseline', async (t) => {
  const f = fixture(t);
  f.refs.set(branch, f.oldCommit);
  await f.push();
  assert.equal(f.remote(['rev-parse', `${f.refs.get(branch)}^`]), f.oldCommit);
  assert.equal(f.refs.get('main'), f.restCommit);
});

test('rejects a remote tree outside the local history before any write', async (t) => {
  const f = fixture(t);
  const otherTree = makeTree(f.remote, [makeBlob(f.remote, 'other.txt', 'remote-only content\n')]);
  f.refs.set(branch, makeCommit(f.remote, otherTree, [f.restCommit], 'Remote-only commit'));
  await assert.rejects(f.push(), /基线.*历史不匹配/);
  assert.ok(f.calls.every(({ method }) => method === 'GET'));
});

test('rejects different remote ref tips in dual-branch mode even when their trees match', async (t) => {
  const f = fixture(t);
  f.refs.set('main', f.concurrentCommit());
  await assert.rejects(f.push({ alsoMain: true }), /远端分支.*提交不同/);
  assert.ok(f.calls.every(({ method }) => method === 'GET'));
});

test('aborts before creating a commit when the created tree hash is wrong', async (t) => {
  const f = fixture(t);
  const api = async (...args) => {
    const result = await f.api(...args);
    if (args[0] === 'POST' && args[1] === '/git/trees') return { sha: '0'.repeat(40) };
    return result;
  };
  await assert.rejects(f.push({ api }), /远端 tree.*不一致/);
  assert.ok(!f.calls.some(({ method, endpoint }) => method === 'PATCH' || endpoint === '/git/commits'));
});

test('aborts before updating refs when the independently read commit has the wrong tree', async (t) => {
  const f = fixture(t);
  const api = async (...args) => {
    const result = await f.api(...args);
    if (args[0] === 'GET' && args[1].startsWith('/git/commits/') && !args[1].endsWith(f.restCommit)) {
      return { ...result, tree: { sha: '0'.repeat(40) } };
    }
    return result;
  };
  await assert.rejects(f.push({ api, alsoMain: true }), /新提交的 tree 或父提交与预期不一致/);
  assert.ok(!f.calls.some(({ method }) => method === 'PATCH'));
});

test('rechecks every ref before the first update', async (t) => {
  const f = fixture(t);
  const api = async (...args) => {
    if (args[0] === 'GET' && args[1] === '/git/ref/heads/main' &&
        f.calls.some(({ method, endpoint }) => method === 'POST' && endpoint === '/git/commits')) {
      f.refs.set('main', f.concurrentCommit());
    }
    return f.api(...args);
  };
  await assert.rejects(f.push({ api, alsoMain: true }), /远端分支.*已变化/);
  assert.ok(!f.calls.some(({ method }) => method === 'PATCH'));
});

for (const racingBranch of [branch, 'main']) {
  test(`stops on a non-fast-forward race while updating ${racingBranch}`, async (t) => {
    const f = fixture(t);
    const concurrent = f.concurrentCommit();
    const log = [];
    const api = async (...args) => {
      if (args[0] === 'PATCH' && args[1] === `/git/refs/heads/${racingBranch}`) {
        f.refs.set(racingBranch, concurrent);
      }
      return f.api(...args);
    };
    await assert.rejects(f.push({ api, alsoMain: true, log: (message) => log.push(message) }), /422: non-fast-forward/);
    const patches = f.calls.filter(({ method }) => method === 'PATCH').map(({ endpoint }) => endpoint);
    assert.equal(f.refs.get(racingBranch), concurrent);
    if (racingBranch === branch) {
      assert.deepEqual(patches, [`/git/refs/heads/${branch}`]);
      assert.equal(f.refs.get('main'), f.restCommit);
      assert.equal(log.length, 0);
    } else {
      assert.deepEqual(patches, [`/git/refs/heads/${branch}`, '/git/refs/heads/main']);
      assert.equal(f.remote(['rev-parse', `${f.refs.get(branch)}^{tree}`]), f.newTree);
      assert.equal(log.length, 1);
      assert.ok(log[0].includes(branch));
    }
  });
}
