import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  classifyKeepaliveObservation,
  collectWindowsBrowserHiddenParentPids,
  describeDedicatedBrowserScanLimitation,
  isTrustedCdpMarkerPort,
  matchWindowsBrowserProfile,
  parseWindowsBrowserListenerOwnerPids,
  parseWindowsBrowserListenerPortsOutput,
  parseWindowsBrowserListenerQueryOutput,
  parseWindowsBrowserListenerQueryResult,
  parseWindowsBrowserProcessQueryOutput,
  probeKeepaliveByNavigation,
  resolvePublishRetry,
  selectHiddenBrowserCdpEndpoint,
  summarizeWindowsBrowserDebugPorts,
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

test('Windows profile matching accepts forward-slash paths, child processes and real WMI command lines', () => {
  const forwardProfile = 'C:/Users/Tester/公众号Profile';
  const mainLine = `"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" --remote-debugging-port=9333 --user-data-dir=${forwardProfile} --disk-cache-dir=D:/Temp/edge-cache --enable-features=Foo`;
  expect(matchWindowsBrowserProfile(mainLine, forwardProfile)).toEqual({ debugPort: 9333 });
  expect(matchWindowsBrowserProfile(`${edge} --user-data-dir="${forwardProfile}" --remote-debugging-port=9444`, forwardProfile))
    .toEqual({ debugPort: 9444 });
  expect(matchWindowsBrowserProfile(
    `${edge} --type=renderer --user-data-dir="${forwardProfile}" --remote-debugging-port=9333 --lang=zh-CN`,
    forwardProfile,
  )).toEqual({ debugPort: 9333 });
  expect(matchWindowsBrowserProfile(
    `${edge} --type=gpu-process --user-data-dir="${profile}" --gpu-preferences=SAAA --metrics-shmem-handle=4132,i,1,2,3`,
    profile,
  )).toEqual({ debugPort: null });
  expect(matchWindowsBrowserProfile(
    `${edge} --user-data-dir="${profile}" --remote-debugging-port=9333 --remote-debugging-port=9444`,
    profile,
  )).toEqual({ debugPort: null, ambiguousPorts: [9333, 9444] });
});

test('WMI query parsing keeps real main and child processes, strips BOM, and derives hidden parent PIDs', () => {
  const profileGo = 'C:/Users/Administrator/AppData/Roaming/baoyu-skills/chrome-profile';
  const realPayload = {
    integrityLevel: 12288,
    processes: [
      {
        ProcessId: 20048,
        ParentProcessId: 11196,
        Started: '639329354703182345',
        CommandLine: String.raw`"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --remote-debugging-port=9333 --user-data-dir=C:/Users/Administrator/AppData/Roaming/baoyu-skills/chrome-profile --disk-cache-dir=D:/Temp/edge-cache --no-first-run`,
      },
      {
        ProcessId: 40752,
        ParentProcessId: 20048,
        Started: '639329354713182345',
        CommandLine: String.raw`"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --type=gpu-process --user-data-dir=C:/Users/Administrator/AppData/Roaming/baoyu-skills/chrome-profile --gpu-preferences=SAAAAAAAAADgAAAEAAAAAAAA`,
      },
      {
        ProcessId: 19504,
        ParentProcessId: 20048,
        Started: '639329354723182345',
        CommandLine: String.raw`"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --type=renderer --user-data-dir=C:/Users/Administrator/AppData/Roaming/baoyu-skills/chrome-profile --remote-debugging-port=9333 --lang=zh-CN`,
      },
      {
        ProcessId: 30000,
        ParentProcessId: 20048,
        Started: '639329354733182345',
        CommandLine: String.raw`"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --type=renderer "--user-data-dir=C:/Users/Administrator/AppData/Roaming/baoyu-skills/chrome-profile Backup"`,
      },
    ],
  };
  const parsed = parseWindowsBrowserProcessQueryOutput('\uFEFF' + JSON.stringify(realPayload), profileGo.replace(/\//g, '\\'));
  expect(parsed.ok).toBe(true);
  expect(parsed.lowIntegrity).toBe(false);
  expect(parsed.processes.map(proc => proc.pid)).toEqual([20048, 40752, 19504]);
  expect(parsed.processes[0]).toMatchObject({ pid: 20048, parentPid: 11196, debugPort: 9333, isMainProcess: true });
  expect(parsed.processes[1]).toMatchObject({ pid: 40752, parentPid: 20048, debugPort: null, isMainProcess: false });
  expect(parsed.processes[2]).toMatchObject({ pid: 19504, debugPort: 9333, isMainProcess: false });
  expect(summarizeWindowsBrowserDebugPorts(parsed.processes)).toEqual({ ports: [9333], ambiguousPorts: [] });
  expect(collectWindowsBrowserHiddenParentPids(parsed.processes)).toEqual([]);

  const lowIntegrityPayload = {
    integrityLevel: 4096,
    processes: realPayload.processes.slice(1, 2).map(row => ({
      ...row,
      CommandLine: row.CommandLine.replace(' --remote-debugging-port=9333', ''),
    })),
  };
  const lowParsed = parseWindowsBrowserProcessQueryOutput(JSON.stringify(lowIntegrityPayload), profileGo);
  expect(lowParsed.ok).toBe(true);
  expect(lowParsed.lowIntegrity).toBe(true);
  expect(lowParsed.processes).toHaveLength(1);
  expect(summarizeWindowsBrowserDebugPorts(lowParsed.processes)).toEqual({ ports: [], ambiguousPorts: [] });
  expect(collectWindowsBrowserHiddenParentPids(lowParsed.processes)).toEqual([20048]);

  const singleRow = parseWindowsBrowserProcessQueryOutput(JSON.stringify({ integrityLevel: 12288, processes: realPayload.processes[0] }), profileGo);
  expect(singleRow.ok).toBe(true);
  expect(singleRow.processes).toHaveLength(1);
});

test('malformed or empty WMI output is reported as a query failure instead of an empty browser list', () => {
  for (const [raw, reason] of [
    ['', 'empty-output'],
    ['   \r\n', 'empty-output'],
    ['[{"ProcessId":20048,"CommandLine":', 'invalid-json'],
    ['null', 'invalid-payload'],
    ['{"integrityLevel":12288}', 'missing-processes'],
  ] as const) {
    const result = parseWindowsBrowserProcessQueryOutput(raw, profile);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe(reason);
    expect(result.processes).toEqual([]);
  }
});

test('listener output only accepts ports owned by the matched hidden main process', () => {
  const raw = '\uFEFF' + JSON.stringify({
    listeners: [
      { pid: 20048, port: 9333 },
      { pid: 20048, port: 9333 },
      { pid: 12345, port: 9999 },
    ],
  });
  expect(parseWindowsBrowserListenerPortsOutput(raw, [20048])).toEqual([9333]);
  expect(parseWindowsBrowserListenerPortsOutput('{"listeners":[{"OwningProcess":20048,"LocalPort":9444}]}', [20048])).toEqual([9444]);
  expect(parseWindowsBrowserListenerPortsOutput('{"listeners":', [20048])).toEqual([]);
  expect(parseWindowsBrowserListenerPortsOutput(raw, [])).toEqual([]);
});

test('hidden parent listener probing never treats a non-CDP port as a resolved endpoint', () => {
  const version = { webSocketDebuggerUrl: 'ws://127.0.0.1:9444/devtools/browser/test' };
  expect(selectHiddenBrowserCdpEndpoint([{ port: 9333, version: null }])).toBeNull();
  expect(selectHiddenBrowserCdpEndpoint([{ port: 9333, version: null }, { port: 9444, version }]))
    .toEqual({ port: 9444, version });
  expect(() => selectHiddenBrowserCdpEndpoint([{ port: 9333, version: null }, { port: 9444, version: null }]))
    .toThrow(/均无 CDP 响应/);
  expect(() => selectHiddenBrowserCdpEndpoint([{ port: 9333, version }, { port: 9444, version }]))
    .toThrow(/多个调试端口/);
});

test('listener query failures are not treated as a valid empty port list', () => {
  expect(parseWindowsBrowserListenerQueryOutput('', [20048])).toEqual({ ok: false, ports: [], reason: 'empty-output' });
  expect(parseWindowsBrowserListenerQueryOutput('   \r\n', [20048])).toEqual({ ok: false, ports: [], reason: 'empty-output' });
  expect(parseWindowsBrowserListenerQueryOutput('{"listeners":', [20048])).toEqual({ ok: false, ports: [], reason: 'invalid-json' });
  expect(parseWindowsBrowserListenerQueryOutput('null', [20048])).toEqual({ ok: false, ports: [], reason: 'invalid-payload' });
  expect(parseWindowsBrowserListenerQueryOutput('{}', [20048])).toEqual({ ok: false, ports: [], reason: 'missing-listeners' });
  expect(parseWindowsBrowserListenerQueryResult({
    error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
    status: null,
    stdout: '',
  }, [20048])).toEqual({ ok: false, ports: [], reason: 'timeout' });
  expect(parseWindowsBrowserListenerQueryResult({ status: 1, stdout: '' }, [20048]).ok).toBe(false);
  expect(parseWindowsBrowserListenerQueryOutput('{"listeners":[]}', [20048])).toEqual({ ok: true, ports: [] });
  expect(parseWindowsBrowserListenerQueryOutput(
    JSON.stringify({ listeners: [{ pid: 20048, port: 9333 }] }),
    [20048],
  )).toEqual({ ok: true, ports: [9333] });
});

test('cdp port marker requires ownership evidence from the dedicated profile', () => {
  const profileGo = 'C:/Users/Administrator/AppData/Roaming/baoyu-skills/chrome-profile';
  const lowChildScan = parseWindowsBrowserProcessQueryOutput(JSON.stringify({
    integrityLevel: 4096,
    processes: [{
      ProcessId: 40752,
      ParentProcessId: 20048,
      Started: '639329354713182345',
      CommandLine: String.raw`"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --type=gpu-process --user-data-dir=C:/Users/Administrator/AppData/Roaming/baoyu-skills/chrome-profile --gpu-preferences=SAAA`,
    }],
  }), profileGo);
  const hiddenParentPids = collectWindowsBrowserHiddenParentPids(lowChildScan.processes);
  expect(hiddenParentPids).toEqual([20048]);
  expect(isTrustedCdpMarkerPort(9333, { ownerPids: [20048], trustedPids: hiddenParentPids, profilePort: null })).toBe(true);
  expect(isTrustedCdpMarkerPort(9333, { ownerPids: [12345], trustedPids: hiddenParentPids, profilePort: null })).toBe(false);
  expect(isTrustedCdpMarkerPort(9333, { ownerPids: [], trustedPids: hiddenParentPids, profilePort: null })).toBe(false);
  expect(isTrustedCdpMarkerPort(9333, { ownerPids: [], trustedPids: [], profilePort: 9333 })).toBe(true);
  expect(parseWindowsBrowserListenerOwnerPids(
    '\uFEFF' + JSON.stringify({ listeners: [{ pid: 20048, port: 9333 }, { pid: 12345, port: 9333 }, { pid: 20048, port: 9444 }] }),
    9333,
  )).toEqual([12345, 20048]);
});

test('low-integrity child-only scans produce a non-destructive diagnostic without generic kill failures', () => {
  const profileGo = 'C:/Users/Administrator/AppData/Roaming/baoyu-skills/chrome-profile';
  const lowChildScan = parseWindowsBrowserProcessQueryOutput(JSON.stringify({
    integrityLevel: 4096,
    processes: [{
      ProcessId: 40752,
      ParentProcessId: 20048,
      Started: '639329354713182345',
      CommandLine: String.raw`"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --type=gpu-process --user-data-dir=C:/Users/Administrator/AppData/Roaming/baoyu-skills/chrome-profile --gpu-preferences=SAAA`,
    }],
  }), profileGo);
  const limitation = describeDedicatedBrowserScanLimitation({ ...lowChildScan, complete: false });
  expect(limitation).toContain('未终止/误杀任何进程');
  expect(limitation).toContain('20048');
  expect(limitation).toContain('DevToolsActivePort');

  const highMainScan = parseWindowsBrowserProcessQueryOutput(JSON.stringify({
    integrityLevel: 12288,
    processes: [{
      ProcessId: 20048,
      ParentProcessId: 11196,
      Started: '639329354703182345',
      CommandLine: String.raw`"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --remote-debugging-port=9333 --user-data-dir=C:/Users/Administrator/AppData/Roaming/baoyu-skills/chrome-profile`,
    }],
  }), profileGo);
  expect(describeDedicatedBrowserScanLimitation({ ...highMainScan, complete: true })).toBeNull();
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
