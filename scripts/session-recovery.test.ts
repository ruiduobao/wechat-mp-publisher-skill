import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  classifyKeepaliveObservation,
  matchWindowsBrowserProfile,
  probeKeepaliveByNavigation,
  resolvePublishRetry,
} from './batch-fast-wechat.ts';
import { atomicSaveHistory, loadHistoryDatabase, recordDraftCandidate, recordVerifiedDraft, type DraftStateRecord } from './draft-state.ts';

const edge = String.raw`"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"`;
const profile = String.raw`C:\Users\Tester\公众号 Profile`;

test('Windows profile matching handles quoted paths and validates the debugging port', () => {
  expect(matchWindowsBrowserProfile(`${edge} --user-data-dir="${profile}" --remote-debugging-port=9222`, profile))
    .toEqual({ debugPort: 9222 });
  expect(matchWindowsBrowserProfile(`${edge} "--user-data-dir=${profile}" --remote-debugging-port=9223`, profile.toUpperCase()))
    .toEqual({ debugPort: 9223 });
  expect(matchWindowsBrowserProfile(`${edge} --user-data-dir="${profile}" --remote-debugging-port=65536`, profile))
    .toEqual({ debugPort: null });
});

test('Windows profile matching rejects related paths, unrelated flags and ambiguous switches', () => {
  for (const args of [
    `--user-data-dir="${profile} Backup"`,
    `--disk-cache-dir="${profile}"`,
    `--note="text --user-data-dir=\\"${profile}\\""`,
    `-- --user-data-dir="${profile}"`,
    `--user-data-dir="${profile}" --user-data-dir="${profile} Backup"`,
    `--user-data-dir="${profile}" /user-data-dir="${profile} Backup"`,
    '--user-data-dir="公众号 Profile"',
  ]) {
    expect(matchWindowsBrowserProfile(`${edge} ${args}`, profile)).toBeNull();
  }
});

async function navigateOffline(href: string, options: { menu?: boolean; login?: boolean; status?: number; responseUrl?: string } = {}) {
  const location = new URL(href);
  const context = vm.createContext({
    location,
    performance: { getEntriesByType: () => [{ name: options.responseUrl ?? href, responseStatus: options.status }] },
    document: {
      readyState: 'complete',
      querySelector: (selector: string) => selector === '.new-creation__menu' ? options.menu : options.login,
    },
  });
  const closed: unknown[] = [];
  const observation = await probeKeepaliveByNavigation({
    async send(method: string, params: { expression?: string; targetId?: string }) {
      switch (method) {
        case 'Target.createTarget': return { targetId: 'probe' };
        case 'Target.attachToTarget': return { sessionId: 'probe-session' };
        case 'Runtime.evaluate': return { result: { value: vm.runInContext(params.expression!, context) } };
        case 'Target.closeTarget': closed.push(params.targetId); return {};
        default: throw new Error(`Unexpected CDP command: ${method}`);
      }
    },
  });
  expect(closed).toEqual(['probe']);
  return observation;
}

test('homepage probe keeps actual origin and rejects a lookalike even with matching page markers', async () => {
  const observation = await navigateOffline('https://mp.weixin.qq.com.example.org/cgi-bin/home?token=123456', { menu: true, status: 200 });
  expect(observation.finalUrl).toBe('https://mp.weixin.qq.com.example.org/cgi-bin/home');
  expect(classifyKeepaliveObservation(observation)).toEqual({ status: 'unknown', reason: 'non-official-final-url' });
});

test('homepage probe distinguishes confirmed HTTP errors, absent status, and clear login UI', async () => {
  const home = 'https://mp.weixin.qq.com/cgi-bin/home?token=123456';
  const healthy = await navigateOffline(home, { menu: true, status: 0 });
  expect(healthy.httpStatus).toBeUndefined();
  expect(healthy.finalUrl).toBe('https://mp.weixin.qq.com/cgi-bin/home');
  expect(classifyKeepaliveObservation(healthy).status).toBe('healthy');

  const login = await navigateOffline('https://mp.weixin.qq.com/cgi-bin/loginpage', { login: true });
  expect(login.httpStatus).toBeUndefined();
  expect(classifyKeepaliveObservation(login).status).toBe('needs-qr');

  const unavailable = await navigateOffline(home, { menu: true, status: 503 });
  expect(unavailable.httpStatus).toBe(503);
  expect(classifyKeepaliveObservation(unavailable)).toEqual({ status: 'unknown', reason: 'http-503' });

  const unrelated = await navigateOffline(home, { menu: true, status: 200, responseUrl: 'https://mp.weixin.qq.com/' });
  expect(unrelated.httpStatus).toBeUndefined();
});

const id = 'muse:20261206_1200:01';
const item: DraftStateRecord = {
  id, source: 'muse', batch: '20261206_1200', prefix: '01', file: '01_test.md', fullPath: '01_test.md',
  title: '原题', outerTitle: '短题', author: '锐多宝', appmsgid: null, candidateAppmsgids: [],
  status: 'untracked', hasCover: false, hasCard: false, verification: { verified: false }, updatedAt: '2026-12-06T12:00:00Z',
};

test('CREATE retries only with a persisted confirmed mapping and uses that same draft ID', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-session-recovery-'));
  try {
    const paths = { historyFile: path.join(dir, 'history.json') };
    const readHistory = () => loadHistoryDatabase(paths);
    expect(resolvePublishRetry(item, readHistory)).toEqual({ reason: expect.stringContaining('无已确认') });
    atomicSaveHistory({ [id]: item }, paths);
    expect(resolvePublishRetry(item, readHistory)).toEqual({ reason: expect.stringContaining('无已确认') });
    recordDraftCandidate(id, '100023419', 'autosave from the first attempt', paths);
    expect(resolvePublishRetry(item, readHistory)).toEqual({ reason: expect.stringContaining('候选草稿 ID 尚待核对') });
    recordVerifiedDraft(id, '100023419', { verified: false }, { mode: 'full-content', paths });
    expect(resolvePublishRetry(item, readHistory)).toEqual({ item: expect.objectContaining({ appmsgid: '100023419', pendingContentUpdate: true }) });
    expect(item.appmsgid).toBeNull();

    recordDraftCandidate(id, '100023420', 'conflicting candidate', paths);
    expect(resolvePublishRetry(item, readHistory)).toEqual({ reason: expect.stringContaining('冲突') });
    fs.writeFileSync(paths.historyFile, '{', 'utf-8');
    expect(resolvePublishRetry(item, readHistory)).toEqual({ reason: expect.stringContaining('无法读取') });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the existing-draft retry still uses its original item', () => {
  const existing = { ...item, appmsgid: '100023419' };
  expect(resolvePublishRetry(existing, () => { throw new Error('unexpected read'); })).toEqual({ item: existing });
});
