import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Jimp } from 'jimp';
import { locatePlaceholderAndSetAnchor, verifyReopenedImagesMatch } from './article-content.ts';
import type { EditorSession } from './editor-features.ts';
import { mergeShortTitles } from './set-titles.ts';
import {
  classifyKeepaliveObservation,
  collectNewArticleTitleProblems,
  findDuplicateCreateIds,
  isOfficialHomeTargetUrl,
  isTransientPublishFailure,
  observeKeepalivePage,
  probeKeepaliveByNavigation,
  runKeepaliveSession,
  sanitizeKeepaliveError,
  sanitizePublisherLog,
} from './batch-fast-wechat.ts';

async function solidPngBuffer(rgbaHex: number): Promise<Buffer> {
  const img = new Jimp({ width: 16, height: 16, color: rgbaHex });
  return await img.getBuffer('image/png');
}

test('verifyReopenedImagesMatch: URL 去重变更时像素一致按顺序通过，错图或乱序拦截失败', async () => {
  const redBuf = await solidPngBuffer(0xff0000ff);
  const blueBuf = await solidPngBuffer(0x0000ffff);
  const greenBuf = await solidPngBuffer(0x00ff00ff);

  const mockMap: Record<string, Buffer> = {
    'https://mmbiz.qpic.cn/mmbiz_png/temp1/0': redBuf,
    'https://mmbiz.qpic.cn/mmbiz_png/temp2/0': blueBuf,
    'https://mmbiz.qpic.cn/sz_mmbiz_jpg/dedup1/640': redBuf,
    'https://mmbiz.qpic.cn/sz_mmbiz_jpg/dedup2/640': blueBuf,
    'https://mmbiz.qpic.cn/sz_mmbiz_jpg/wrong/640': greenBuf,
  };
  const fetcher = async (url: string) => ({ buffer: mockMap[url]!, contentType: 'image/png' });

  // 1. 去重导致 URL 变化但像素与顺序一致 -> pixel-mae 通过
  const okRes = await verifyReopenedImagesMatch(
    ['https://mmbiz.qpic.cn/mmbiz_png/temp1/0', 'https://mmbiz.qpic.cn/mmbiz_png/temp2/0'],
    ['https://mmbiz.qpic.cn/sz_mmbiz_jpg/dedup1/640', 'https://mmbiz.qpic.cn/sz_mmbiz_jpg/dedup2/640'],
    { fetchUrlBuffer: fetcher }
  );
  expect(okRes.matched).toBe(true);
  expect(okRes.method).toBe('pixel-mae');

  // 2. 两张图顺序颠倒 -> 严格拦截失败
  const swapRes = await verifyReopenedImagesMatch(
    ['https://mmbiz.qpic.cn/mmbiz_png/temp1/0', 'https://mmbiz.qpic.cn/mmbiz_png/temp2/0'],
    ['https://mmbiz.qpic.cn/sz_mmbiz_jpg/dedup2/640', 'https://mmbiz.qpic.cn/sz_mmbiz_jpg/dedup1/640'],
    { fetchUrlBuffer: fetcher }
  );
  expect(swapRes.matched).toBe(false);

  // 3. 图片内容被替换 -> 严格拦截失败
  const wrongRes = await verifyReopenedImagesMatch(
    ['https://mmbiz.qpic.cn/mmbiz_png/temp1/0', 'https://mmbiz.qpic.cn/mmbiz_png/temp2/0'],
    ['https://mmbiz.qpic.cn/sz_mmbiz_jpg/dedup1/640', 'https://mmbiz.qpic.cn/sz_mmbiz_jpg/wrong/640'],
    { fetchUrlBuffer: fetcher }
  );
  expect(wrongRes.matched).toBe(false);

  // 4. 非微信 CDN 域名 -> 直接拒绝
  const fakeDomainRes = await verifyReopenedImagesMatch(
    ['https://mmbiz.qpic.cn/mmbiz_png/temp1/0'],
    ['https://fake-qpic.cn/dedup1/640'],
    { fetchUrlBuffer: fetcher }
  );
  expect(fakeDomainRes.matched).toBe(false);
});

test('locatePlaceholderAndSetAnchor: 首轮选区抖动时重试一次成功，仍严禁直接修改DOM', async () => {
  let text = '正文前置 WECHATIMGPH_3 结束';
  let range: { start: number; end: number } | undefined;
  let selectionChecks = 0;
  const inputs: string[] = [];

  const node: any = { parentElement: { scrollIntoView() {} } };
  Object.defineProperty(node, 'textContent', {
    get: () => text,
    set: () => { throw new Error('Direct DOM mutation forbidden'); },
  });
  const selection: any = {
    anchorNode: node,
    focusNode: node,
    removeAllRanges() { range = undefined; },
    addRange(r: any) { range = r; },
    toString: () => {
      selectionChecks++;
      if (selectionChecks === 1) return ''; // 模拟第 1 次选区抖动丢失
      return range ? text.slice(range.start, range.end) : '';
    },
  };
  const editor: any = {
    focus() { document.activeElement = editor; },
    contains: (v: any) => v === node,
    querySelectorAll: () => [],
  };
  Object.defineProperty(editor, 'textContent', {
    get: () => text,
    set: () => { throw new Error('Direct editor mutation forbidden'); },
  });
  const document: any = {
    activeElement: null,
    querySelector: () => editor,
    createTreeWalker: () => {
      let read = false;
      return { nextNode: () => (read ? null : ((read = true), node)) };
    },
    createRange: () => {
      const value = {
        start: 0,
        end: 0,
        setStart(_n: any, o: number) { value.start = o; },
        setEnd(_n: any, o: number) { value.end = o; },
      };
      return value;
    },
  };
  const context = vm.createContext({ document, window: {}, NodeFilter: { SHOW_TEXT: 4 }, getSelection: () => selection });
  const session: EditorSession = {
    sessionId: 'body',
    targetId: 'tab-1',
    cdp: {
      async send(method, params): Promise<any> {
        if (method === 'Runtime.evaluate') return { result: { value: vm.runInContext(params?.expression, context) } };
        if (method === 'Input.insertText') {
          inputs.push(params?.text);
          text = text.slice(0, range!.start) + params?.text + text.slice(range!.end);
        }
        return {};
      },
    },
  };

  expect(await locatePlaceholderAndSetAnchor(session, 'WECHATIMGPH_3', 'anchor-retry')).toBe(true);
  expect(selectionChecks).toBe(2);
  expect(inputs).toEqual(['⟦anchor-retry⟧']);
  expect(text).toBe('正文前置 ⟦anchor-retry⟧ 结束');
});

test('CLI --search / --latest / 不存在ID / --title-override 门禁均按预期执行', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-cli-opt-'));
  try {
    const local = path.join(root, 'local');
    const muse = path.join(root, 'muse');
    const b1 = path.join(muse, '20261110_0700');
    const b2 = path.join(muse, '20261113_1105');
    fs.mkdirSync(b1, { recursive: true });
    fs.mkdirSync(b2, { recursive: true });
    fs.mkdirSync(local, { recursive: true });

    const f1 = path.join(b1, '01_旧文章.md');
    const f2 = path.join(b2, '01_GEM15高程模型_本地版.md');
    fs.writeFileSync(f1, '# 旧文章短题\n\n第一篇正文内容');
    fs.writeFileSync(f2, '# 谷歌把全球高程模型做到了 15 米：GEM-15 在 Earth Engine 免费开放\n\n这是 GEM-15 近全球高程数据集介绍');

    const state = path.join(root, 'state');
    const baseline = path.join(root, 'baseline.json');
    fs.writeFileSync(baseline, '[]');

    const env = {
      ...process.env,
      WECHAT_BUN_PATH: process.execPath,
      WECHAT_MIN_FREE_MB: '1',
      WECHAT_LOCAL_ROOT: local,
      WECHAT_MUSE_ROOT: muse,
      WECHAT_HISTORY_FILE: path.join(state, 'history.json'),
      WECHAT_BASELINE_FILE: baseline,
      WECHAT_LOCK_FILE: path.join(state, 'publisher.lock'),
      WECHAT_STATE_CACHE_DIR: path.join(state, 'cache'),
    };
    const launcher = fileURLToPath(new URL('../bin/launch-publisher.mjs', import.meta.url));

    // 1. --check --search 按关键词命中 GEM-15
    const searchRes = spawnSync('node', [launcher, '--check', '--search', 'GEM-15'], { encoding: 'utf8', env });
    expect(searchRes.status).toBe(0);
    expect(searchRes.stdout).toContain('muse:20261113_1105:01');
    expect(searchRes.stdout).not.toContain('muse:20261110_0700:01');

    // 2. --check --latest 1 只命中最新一篇
    const latestRes = spawnSync('node', [launcher, '--check', '--latest'], { encoding: 'utf8', env });
    expect(latestRes.status).toBe(0);
    expect(latestRes.stdout).toContain('muse:20261113_1105:01');
    expect(latestRes.stdout).not.toContain('muse:20261110_0700:01');

    // 3. 指定不存在的 --id 返回退出码 1 并提示未找到
    const missingIdRes = spawnSync('node', [launcher, '--check', '--id', 'muse:20990101_0000:99'], { encoding: 'utf8', env });
    expect(missingIdRes.status).toBe(1);
    expect(missingIdRes.stderr).toContain('未找到指定文章 ID');

    // 4. --title-override 不带 --id / --latest 1 时直接被门禁拦截退出码 2
    const overrideErrRes = spawnSync('node', [launcher, '--check', '--title-override', '单篇标题'], { encoding: 'utf8', env });
    expect(overrideErrRes.status).toBe(2);
    expect(overrideErrRes.stderr).toContain('--title-override 仅限单篇模式');

    // 5. --keepalive 与任何其它业务参数混用都必须在参数门禁直接退出 2。
    // 直接运行引擎以避免每个负例都重复触发 launcher 的 tsc（门禁与 launcher 无关）。
    const batchScript = fileURLToPath(new URL('./batch-fast-wechat.ts', import.meta.url));
    const runBatch = (...batchArgs: string[]) =>
      spawnSync(process.execPath, [batchScript, ...batchArgs], { encoding: 'utf8', env });

    for (const badArgs of [
      ['--dry-run', '--keepalive'],
      ['--keepalive', '--latest', '1'],
      ['--keepalive', '--source', 'all'],
      ['--keepalive', '--id', 'muse:20261113_1105:01'],
      ['--keepalive', '--verify'],
    ]) {
      const badRes = runBatch(...badArgs);
      expect(badRes.status).toBe(2);
      expect(badRes.stderr).toContain('--keepalive 必须单独使用');
    }

    // 6. --help / -h 出现在任意位置均帮助优先并退出 0
    const helpRes = spawnSync('node', [launcher, '--help'], { encoding: 'utf8', env });
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain('--keepalive');

    const keepaliveHelpRes = spawnSync('node', [launcher, '--keepalive', '--help'], { encoding: 'utf8', env });
    expect(keepaliveHelpRes.status).toBe(0);
    expect(keepaliveHelpRes.stdout).toContain('--keepalive');

    const keepaliveShortHelpRes = spawnSync('node', [launcher, '--keepalive', '-h'], { encoding: 'utf8', env });
    expect(keepaliveShortHelpRes.status).toBe(0);
    expect(keepaliveShortHelpRes.stdout).toContain('--keepalive');

    expect(fs.existsSync(state)).toBe(false); // 只读预检零磁盘副作用
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test('在线核查 WARN 门禁、人工核实放行和同轮论文冲突使用隔离文件', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-cli-verify-'));
  try {
    const local = path.join(root, 'local');
    const muse = path.join(root, 'muse');
    const batch = path.join(muse, '20261206_0700');
    fs.mkdirSync(batch, { recursive: true });
    const first = 'muse:20261206_0700:01';
    const second = 'muse:20261206_0700:02';
    const firstFile = path.join(batch, '01_甲_本地版.md');
    const secondFile = path.join(batch, '02_乙_本地版.md');
    const body = '这是一段完整的稿件正文，需要逐一核对实际引用。'.repeat(20);
    const longTitle = '这是一条明显超过十五个字而需要另拟短标题的测试文章完整标题';
    const warningArticle = `# ${longTitle}\n\nhttps://example.test/source?token=source-secret&signature=signed-value\n\n${body}`;
    const baseline = path.join(root, 'baseline.json');
    const history = path.join(root, 'history.json');
    const preload = path.join(root, 'mock-fetch.ts');
    const batchScript = fileURLToPath(new URL('./batch-fast-wechat.ts', import.meta.url));
    fs.writeFileSync(baseline, '[]');
    fs.writeFileSync(preload, `globalThis.fetch = async () => new Response(null, { status: 403 });`);
    fs.writeFileSync(firstFile, warningArticle);
    const env = {
      ...process.env,
      WECHAT_LOCAL_ROOT: local,
      WECHAT_MUSE_ROOT: muse,
      WECHAT_HISTORY_FILE: history,
      WECHAT_BASELINE_FILE: baseline,
      WECHAT_LOCK_FILE: path.join(root, 'publisher.lock'),
      WECHAT_STATE_CACHE_DIR: path.join(root, 'cache'),
      WECHAT_CONTENT_CORRECTIONS_FILE: path.join(root, 'corrections.json'),
    };
    const run = (...args: string[]) => spawnSync(process.execPath, ['run', '--preload', preload, batchScript, ...args], { encoding: 'utf8', env, timeout: 5000 });

    for (const args of [
      ['--skip-verify'], ['--skip-verify', '--search', '标题'], ['--skip-verify', '--latest', '1'],
      ['--skip-verify', '--limit', '1'], ['--skip-verify', '--id', ' '],
      ['--skip-verify', '--id', first, '--id', second],
    ]) {
      const invalid = run(...args);
      expect(invalid.status).toBe(2);
      expect(invalid.stderr).toContain('--skip-verify 必须与单个明确的 --id');
    }
    expect(run('--id', first, '--strict-verify', '--skip-verify').status).toBe(2);
    expect(fs.existsSync(history)).toBe(false);

    const check = run('--dry-run', '--verify');
    expect(check.status).toBe(0);
    expect(check.stdout).toContain('https://example.test/source');
    expect(check.stdout + check.stderr).not.toMatch(/source-secret|signed-value/);
    expect(run('--dry-run', '--verify', '--strict-verify').status).toBe(1);

    // 缺外题是第二道离线拦截，即使 WARN 门禁回归也不会启动浏览器。
    for (const args of [[], ['--id', first]]) {
      const blocked = run(...args);
      expect(blocked.status).toBe(1);
      expect(blocked.stderr).toContain('核查 WARN，暂扣正文写入');
      expect(blocked.stderr).toContain('未启动浏览器');
      expect(blocked.stderr).not.toMatch(/source-secret|signed-value/);
    }
    const override = run('--id', first, '--skip-verify');
    expect(override.status).toBe(1);
    expect(override.stderr).toContain('使用人工核实放行，仅执行本地正文和图片校验');
    expect(override.stderr).toContain('缺少 ≤15 字外题');

    fs.writeFileSync(firstFile, `${warningArticle}\n[TODO]`);
    const localFail = run('--id', first, '--skip-verify');
    expect(localFail.status).toBe(1);
    expect(localFail.stderr).toContain('核查 FAIL，暂扣正文写入');
    expect(localFail.stderr).toContain('未完成的占位符或 TODO');

    fs.writeFileSync(firstFile, `# 原稿\n- DOI: 10.1000/same-paper\n\n${body}`);
    fs.writeFileSync(secondFile, `# 改写稿\n- DOI: 10.1000/same-paper\n\n不同的改写正文。${body}`);
    const sameBatch = run('--dry-run', '--batch', '20261206_0700');
    expect(sameBatch.status).toBe(0);
    expect(sameBatch.stdout).toContain('已暂扣 2 篇身份重复稿');
    expect(sameBatch.stdout).toContain('本次就绪待处理篇数: 0 篇');

    fs.writeFileSync(history, JSON.stringify({
      [first]: { appmsgid: '100000001', fullPath: firstFile, pendingContentUpdate: true },
      'muse:20261205_0700:01': { appmsgid: '100000002', fullPath: secondFile },
    }));
    const existing = run('--dry-run', '--batch', '20261206_0700');
    expect(existing.status).toBe(0);
    expect(existing.stdout).toContain(`[${first}] action=CONTENT-UPDATE appmsgid=100000001`);
    expect(existing.stderr).toContain(`[${second}] 与有草稿或候选保存 ID 的`);
    expect(existing.stderr).not.toContain(`同论文重复风险 [${first}]`);
    const explicit = run('--dry-run', '--id', second);
    expect(explicit.status).toBe(0);
    expect(explicit.stdout).toContain(`[${second}] action=CREATE`);
    expect(explicit.stderr).toContain('已显式指定 --id，继续其它检查');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

test('发布日志隐藏 URL 查询串、片段、登录信息和裸 token', () => {
  expect(sanitizePublisherLog('原文 https://example.test/paper?token=source-secret&key=private#hidden 失败')).toBe('原文 https://example.test/paper 失败');
  const userInfo = ['demo-user', 'demo-credential'].join(':');
  expect(sanitizePublisherLog(`CDP error: https://${userInfo}@mp.weixin.qq.com/cgi-bin/home?token=1234567`)).toBe('CDP error: https://mp.weixin.qq.com/cgi-bin/home');
  expect(sanitizePublisherLog('token%3Dopaque auth=secret')).toBe('token%3D*** auth=***');
});

test('keepalive 三态判定: healthy 需 2xx+token+后台菜单，明确登录页才 needs-qr，其余 unknown', () => {
  const syntheticToken = ['1234', '567'].join('');
  const homeUrl = `https://mp.weixin.qq.com/cgi-bin/home?t=home/index&lang=zh_CN&token=${syntheticToken}`;

  // healthy：不依赖 Cookie expiry 变化，也不要求任何 72h/30 天阈值
  expect(classifyKeepaliveObservation({
    httpStatus: 200,
    finalUrl: homeUrl,
    html: '<div class="new-creation__menu"></div>',
  })).toEqual({ status: 'healthy', reason: 'authenticated-home-page' });

  // 明确登录页（精确 loginpage 路径 / login_frame 结构化标记）才 needs-qr
  expect(classifyKeepaliveObservation({
    httpStatus: 200,
    finalUrl: 'https://mp.weixin.qq.com/cgi-bin/loginpage?t=wxm2-login&lang=zh_CN',
    html: '<iframe id="login_frame"></iframe>',
  }).status).toBe('needs-qr');
  expect(classifyKeepaliveObservation({
    httpStatus: 200,
    finalUrl: 'https://mp.weixin.qq.com/cgi-bin/home?t=home/index',
    html: '<iframe id="login_frame"></iframe>',
  }).status).toBe('needs-qr');
  expect(classifyKeepaliveObservation({
    httpStatus: 200,
    finalUrl: 'https://mp.weixin.qq.com/cgi-bin/loginpage?t=wxm2-login&lang=zh_CN',
    html: '',
  }).status).toBe('needs-qr');

  // loginpage path 必须优先于 healthy：即使 HTML 残留 home marker 且 URL 带 token，
  // 当前落在登录页也应提示扫码。
  expect(classifyKeepaliveObservation({
    httpStatus: 200,
    finalUrl: `https://mp.weixin.qq.com/cgi-bin/loginpage?token=${syntheticToken}`,
    html: '<div class="new-creation__menu"></div>',
  }).status).toBe('needs-qr');

  // 通用“请重新登录”或“扫码登录”文案可能来自维护/异常页，不能单独判 needs-qr。
  expect(classifyKeepaliveObservation({
    httpStatus: 200,
    finalUrl: 'https://mp.weixin.qq.com/cgi-bin/home?t=home/index',
    html: '<html><body>系统维护中，请重新登录后重试</body></html>',
  }).status).toBe('unknown');
  expect(classifyKeepaliveObservation({
    httpStatus: 200,
    finalUrl: 'https://mp.weixin.qq.com/cgi-bin/home?t=home/index',
    html: '<html><body>请扫码登录服务专区</body></html>',
  }).status).toBe('unknown');

  // 登录页标记来源必须是最终 URL path 或响应内 id=login_frame；
  // 仅出现在查询参数/近似 id 中不算登录页。
  expect(classifyKeepaliveObservation({
    httpStatus: 200,
    finalUrl: 'https://mp.weixin.qq.com/cgi-bin/home?t=home/index&next=/cgi-bin/loginpage',
    html: '<div>请重新登录</div>',
  }).status).toBe('unknown');
  expect(classifyKeepaliveObservation({
    httpStatus: 200,
    finalUrl: 'https://mp.weixin.qq.com/cgi-bin/home?t=home/index',
    html: '<iframe id="login_frame_extra"></iframe>',
  }).status).toBe('unknown');

  // home marker 是正向认证标记：与登录文案同时出现时 healthy 优先；
  // 若缺少 token 则保守 unknown，绝不判 needs-qr。
  expect(classifyKeepaliveObservation({
    httpStatus: 200,
    finalUrl: homeUrl,
    html: '<div class="new-creation__menu"></div><div>扫码登录</div><iframe id="login_frame"></iframe>',
  }).status).toBe('healthy');
  expect(classifyKeepaliveObservation({
    httpStatus: 200,
    finalUrl: 'https://mp.weixin.qq.com/cgi-bin/home?t=home/index',
    html: '<div class="new-creation__menu"></div><div>请重新登录</div>',
  }).status).toBe('unknown');

  // 网络/CDP 错误、5xx、429 均 unknown
  expect(classifyKeepaliveObservation({ error: 'Failed to fetch' }).status).toBe('unknown');
  expect(classifyKeepaliveObservation({ httpStatus: 503, finalUrl: homeUrl, html: '' }).status).toBe('unknown');
  expect(classifyKeepaliveObservation({ httpStatus: 429, finalUrl: homeUrl, html: '' }).status).toBe('unknown');

  // NaN / Infinity / 非整数状态码都不是合法 HTTP 响应，必须 unknown
  for (const badStatus of [NaN, Infinity, 200.5]) {
    expect(classifyKeepaliveObservation({ httpStatus: badStatus, finalUrl: homeUrl, html: '' }).status).toBe('unknown');
  }

  // 官方 host 必须 https、无自定义端口、pathname 精确为后台首页；
  // 任意非官方 host/子域/端口/近似 path 都不得判 healthy。
  for (const badUrl of [
    `http://mp.weixin.qq.com/cgi-bin/home?token=${syntheticToken}`,
    `https://mp.weixin.qq.com:8443/cgi-bin/home?token=${syntheticToken}`,
    `https://mp.weixin.qq.com.evil.com/cgi-bin/home?token=${syntheticToken}`,
    `https://evil.com/cgi-bin/home?token=${syntheticToken}`,
    `https://mp.weixin.qq.com/cgi-bin/homeevil?token=${syntheticToken}`,
  ]) {
    expect(classifyKeepaliveObservation({
      httpStatus: 200,
      finalUrl: badUrl,
      html: '<div class="new-creation__menu"></div>',
    }).status).toBe('unknown');
  }

  // 页面探针只返回脱敏 finalUrl + hasToken 布尔值，classifier 仍须据此判 healthy
  expect(classifyKeepaliveObservation({
    httpStatus: 200,
    finalUrl: 'https://mp.weixin.qq.com/cgi-bin/home',
    html: '<div class="new-creation__menu"></div>',
    hasToken: true,
  })).toEqual({ status: 'healthy', reason: 'authenticated-home-page' });

  // 200 但无页面标记、有菜单但无 token、302 等非 2xx 均 unknown
  expect(classifyKeepaliveObservation({
    httpStatus: 200,
    finalUrl: homeUrl,
    html: '<html><body>维护中</body></html>',
  }).status).toBe('unknown');
  expect(classifyKeepaliveObservation({
    httpStatus: 200,
    finalUrl: 'https://mp.weixin.qq.com/cgi-bin/home?t=home/index',
    html: '<div class="new-creation__menu"></div>',
  }).status).toBe('unknown');
  expect(classifyKeepaliveObservation({
    httpStatus: 302,
    finalUrl: homeUrl,
    html: '',
  }).status).toBe('unknown');
});

test('keepalive 运行态退出码 0/3/4，失败信息不含 token 且 unknown 不提示扫码', async () => {
  const runWith = async (observation: Parameters<typeof classifyKeepaliveObservation>[0]) => {
    const logs: string[] = [];
    const errors: string[] = [];
    const code = await runKeepaliveSession({
      connect: async () => ({ cdp: { close() {} } as any, homeSession: {} as any }),
      observe: async () => observation,
      log: message => logs.push(message),
      logError: message => errors.push(message),
    });
    return { code, output: [...logs, ...errors].join('\n') };
  };

  const healthy = await runWith({
    httpStatus: 200,
    finalUrl: `https://mp.weixin.qq.com/cgi-bin/home?t=home/index&token=${['1234', '5678'].join('')}`,
    html: '<div class="new-creation__menu"></div>',
  });
  expect(healthy.code).toBe(0);
  expect(healthy.output).toContain('keepalive-status=healthy');

  const login = await runWith({
    httpStatus: 200,
    finalUrl: 'https://mp.weixin.qq.com/cgi-bin/loginpage?t=wxm2-login',
    html: '<iframe id="login_frame"></iframe>',
  });
  expect(login.code).toBe(3);
  expect(login.output).toContain('keepalive-status=needs-qr');

  const syntheticNetworkToken = ['987', '6543'].join(''); // 动态合成 7 位 token
  const networkError = await runWith({
    error: `CDP failed at https://mp.weixin.qq.com/cgi-bin/home?token=${syntheticNetworkToken}&lang=zh_CN`,
  });
  expect(networkError.code).toBe(4);
  expect(networkError.output).toContain('keepalive-status=unknown');
  expect(networkError.output).not.toContain(syntheticNetworkToken);
  expect(networkError.output).not.toMatch(/token=[^\s*]/);
  expect(networkError.output).not.toContain('扫码');

  // connect 抛错：退出 4，且错误信息中的 token 不泄漏
  const connectToken = ['abc', 'DEF', '123'].join('');
  const connectOutput: string[] = [];
  const connectCode = await runKeepaliveSession({
    connect: async () => { throw new Error(`boom token=${connectToken}`); },
    log: message => connectOutput.push(message),
    logError: message => connectOutput.push(message),
  });
  expect(connectCode).toBe(4);
  expect(connectOutput.join('\n')).not.toContain(connectToken);
  expect(connectOutput.join('\n')).not.toMatch(/token=[^\s*]/);
  expect(connectOutput.join('\n')).not.toContain('扫码');

  // observe 抛错：退出 4，已连接的 CDP 必须 close，错误信息不含 token
  const observeToken = ['zyx', 'WVU', '987'].join('');
  const observeOutput: string[] = [];
  const closeCalls: number[] = [];
  const observeCode = await runKeepaliveSession({
    connect: async () => ({ cdp: { close() { closeCalls.push(1); } } as any, homeSession: {} as any }),
    observe: async () => { throw new Error(`observe failed token=${observeToken}`); },
    log: message => observeOutput.push(message),
    logError: message => observeOutput.push(message),
  });
  expect(observeCode).toBe(4);
  expect(closeCalls.length).toBe(1);
  expect(observeOutput.join('\n')).not.toContain(observeToken);
  expect(observeOutput.join('\n')).not.toMatch(/token=[^\s*]/);

  // 兜底消毒函数：裸 token= 开头、URL token、token%3D、字母 token 与 Cookie 值全部清除
  const bareSevenToken = ['987', '6543'].join('');
  const urlToken = ['123', '456', '7'].join('');
  const encodedToken = ['88', '99', '00'].join('');
  const alphaToken = ['Ab', 'cD', 'Ef', '123'].join('');
  const sanitized = sanitizeKeepaliveError(
    `token=${bareSevenToken} /cgi-bin/home?token=${urlToken}&x=1 token%3D${encodedToken} Cookie: slave_sid=${alphaToken}; uuid=${bareSevenToken}`
  );
  expect(sanitized).toContain('token=***');
  expect(sanitized).toContain('token%3D***');
  expect(sanitized).toContain('Cookie: ***');
  for (const secret of [bareSevenToken, urlToken, encodedToken, alphaToken]) {
    expect(sanitized).not.toContain(secret);
  }
});

test('keepalive 首页标签被冻结时改用新标签复核，不把 needs-qr 误报成 unknown', async () => {
  const fakeCdp = { close() {}, send: async () => ({}) };
  const runWith = async (fresh: Parameters<typeof classifyKeepaliveObservation>[0] | { error: string }) => {
    const logs: string[] = [];
    const errors: string[] = [];
    const code = await runKeepaliveSession({
      connect: async () => ({ cdp: fakeCdp as any, homeSession: {} as any }),
      observe: async () => ({ error: 'CDP timeout: Runtime.evaluate' }),
      observeFreshTab: async () => fresh,
      log: message => logs.push(message),
      logError: message => errors.push(message),
    });
    return { code, output: [...logs, ...errors].join('\n') };
  };

  const recovered = await runWith({
    httpStatus: 200,
    finalUrl: 'https://mp.weixin.qq.com/cgi-bin/home',
    hasHomeMenu: false,
    hasAuthRejected: true,
  } as any);
  expect(recovered.code).toBe(3);
  expect(recovered.output).toContain('复核');
  expect(recovered.output).toContain('keepalive-status=needs-qr');

  const healthy = await runWith({
    httpStatus: 200,
    finalUrl: `https://mp.weixin.qq.com/cgi-bin/home?t=home/index&token=${['556', '6778'].join('')}`,
    hasHomeMenu: true,
    hasToken: true,
  } as any);
  expect(healthy.code).toBe(0);
  expect(healthy.output).not.toMatch(/token=[^\s*]/);

  const stillBroken = await runWith({ error: 'fresh-tab-not-ready' });
  expect(stillBroken.code).toBe(4);
  expect(stillBroken.output).toContain('keepalive-status=unknown');
  expect(stillBroken.output).not.toContain('扫码');
});

test('重复内容防重: 新路径与已确立稿件指纹一致时跳过新建', () => {
  const makeCandidate = (id: string, contentHash: string, imagePath: string) => ({
    id, file: `${id}.md`, title: '同一篇文章', source: 'muse', batch: '20261127_1845',
    observedFingerprint: {
      compositeHash: `${contentHash}-${imagePath}`,
      contentHash,
      imageHash: imagePath,
      images: [{ path: imagePath, sha256: 'IMG-A' }],
    },
  }) as any;
  const history = {
    'local:20261127_1845:01': {
      id: 'local:20261127_1845:01', appmsgid: '100024023', verification: { verified: true },
      observedFingerprint: {
        compositeHash: 'HASH-A-Z',
        contentHash: 'TEXT-A',
        imageHash: 'Z:\\自媒体\\images\\fig1.jpg',
        images: [{ path: 'Z:\\自媒体\\images\\fig1.jpg', sha256: 'IMG-A' }],
      },
    },
  } as any;

  const dup = findDuplicateCreateIds(
    [
      makeCandidate('muse:20261127_1845:01', 'TEXT-A', 'C:\\mirror\\images\\fig1.jpg'),
      makeCandidate('muse:20261127_1900:01', 'TEXT-B', 'C:\\mirror\\images\\fig1.jpg'),
    ],
    history,
    {} as any,
    new Set<string>()
  );
  expect([...dup.entries()]).toEqual([['muse:20261127_1845:01', 'local:20261127_1845:01']]);

  const forced = findDuplicateCreateIds(
    [makeCandidate('muse:20261127_1845:01', 'TEXT-A', 'C:\\mirror\\images\\fig1.jpg')],
    history,
    { id: 'muse:20261127_1845:01' } as any,
    new Set<string>()
  );
  expect(forced.size).toBe(0);
});

test('瞬时故障分类: 封面/CDN/页面加载超时才重试，内容与流程错误不重试', () => {
  expect(isTransientPublishFailure('A模块设置封面失败: Failed setting cover: Timeout after 8000ms waiting for: Cover background image URL populated')).toBe(true);
  expect(isTransientPublishFailure('图片上传就绪失败 [1/6] (fm4sar_towel.png): 等待目标微信 CDN 图片就绪超时 (40000ms)')).toBe(true);
  expect(isTransientPublishFailure('[evaluatePage] Execution exception: TypeError: Cannot read properties of null (reading \'cloneNode\')')).toBe(true);
  // 编辑器页面加载超时是瞬时故障（2026-12-06：旧分类因包含“标题”被误判为内容错误，整批未重试）
  expect(isTransientPublishFailure('编辑器标题输入框 (#title) 加载超时')).toBe(true);

  expect(isTransientPublishFailure('needs-title: 新文需要15字以内语义外题')).toBe(false);
  expect(isTransientPublishFailure('标题结构异常，需要从源文重建')).toBe(false);
  expect(isTransientPublishFailure('正文中未定位到占位符: WECHATIMGPH_1')).toBe(false);
  expect(isTransientPublishFailure('公众号登录态已失效，请在专用浏览器扫码续期')).toBe(false);
  expect(isTransientPublishFailure('')).toBe(false);
});

test('写入前外题 preflight: 一次性列出全部缺题新文，已有 ID 与短题不受影响', () => {
  const makeItem = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
    id,
    title,
    file: `${id}.md`,
    source: 'muse',
    batch: '20261122_1700',
    ...extra,
  }) as any;

  const problems = collectNewArticleTitleProblems(
    [
      makeItem('muse:20261122_1700:01', '这是一个明显超过十五个字的完整原标题，需要短标题'),
      makeItem('muse:20261122_1700:02', '另一个同样超过十五个字的新文章完整标题内容'),
    ],
    { titleMap: { 'muse:20261122_1700:02': '合格短标题' } } as any,
    new Set<string>()
  );
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain('muse:20261122_1700:01');
  expect(problems[0]).toContain('needs-title');

  const fine = collectNewArticleTitleProblems(
    [makeItem('muse:20261122_1700:03', '恰好十五个字的短标题测试用', { appmsgid: '100023419' })],
    {} as any,
    new Set<string>()
  );
  expect(fine).toEqual([]);
});

test('keepalive 官网根路径登录落地页也判定 needs-qr，无登录 UI 时才 unknown', () => {
  expect(
    classifyKeepaliveObservation({
      httpStatus: 200,
      finalUrl: 'https://mp.weixin.qq.com/',
      hasLoginFrame: true,
    } as any).status
  ).toBe('needs-qr');

  expect(
    classifyKeepaliveObservation({
      httpStatus: 200,
      finalUrl: 'https://mp.weixin.qq.com/',
      hasLoginFrame: false,
    } as any).status
  ).toBe('unknown');
});

test('keepalive 导航探测按真实页面状态判定，二维码连接页也视为登录页', async () => {
  expect(
    classifyKeepaliveObservation({
      httpStatus: 200,
      finalUrl: 'https://mp.weixin.qq.com/cgi-bin/mpqrconnect?foo=1',
    } as any).status
  ).toBe('needs-qr');

  const makeCdp = (value: any) => {
    let evalCalls = 0;
    return {
      async send(method: string) {
        if (method === 'Target.createTarget') return { targetId: 't1' };
        if (method === 'Target.attachToTarget') return { sessionId: 's1' };
        if (method === 'Target.closeTarget') return {};
        if (method === 'Runtime.evaluate') {
          evalCalls += 1;
          if (evalCalls < 2) return { result: { value: { ready: 'loading' } } };
          return { result: { value } };
        }
        return {};
      },
    };
  };

  const healthy = await probeKeepaliveByNavigation(
    makeCdp({ ready: 'complete', finalUrl: 'https://mp.weixin.qq.com/cgi-bin/home', httpStatus: 200, hasToken: true, hasHomeMenu: true, hasLoginFrame: false, hasAuthRejected: false })
  );
  expect(healthy.httpStatus).toBe(200);
  expect(healthy.finalUrl).toBe('https://mp.weixin.qq.com/cgi-bin/home');
  expect(healthy.hasToken).toBe(true);
  expect(healthy.hasHomeMenu).toBe(true);
  expect(classifyKeepaliveObservation(healthy).status).toBe('healthy');

  const login = await probeKeepaliveByNavigation(
    makeCdp({ ready: 'complete', finalUrl: 'https://mp.weixin.qq.com/cgi-bin/loginpage', hasToken: false, hasHomeMenu: false, hasLoginFrame: true, hasAuthRejected: false })
  );
  expect(classifyKeepaliveObservation(login).status).toBe('needs-qr');

  const broken = await probeKeepaliveByNavigation({
    async send(method: string) {
      if (method === 'Target.createTarget') throw new Error('cdp down');
      return {};
    },
  });
  expect(broken.error).toBeTruthy();
});

test('keepalive 页面探针返回脱敏 finalUrl + hasToken，响应中不出现 token', async () => {
  const syntheticToken = ['246', '8135'].join('');
  let requestedUrl = '';
  const context = vm.createContext({
    location: { origin: 'https://mp.weixin.qq.com' },
    fetch: async (url: string) => {
      requestedUrl = url;
      return {
        status: 200,
        url: `https://mp.weixin.qq.com/cgi-bin/home?t=home/index&token=${syntheticToken}`,
        text: async () => '<div class="new-creation__menu"></div>',
      };
    },
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
  });
  const session: EditorSession = {
    sessionId: 'home',
    cdp: {
      async send(method, params): Promise<any> {
        if (method === 'Runtime.evaluate') {
          return { result: { value: await vm.runInContext(params?.expression, context) } };
        }
        return {};
      },
    },
  };

  const observation = await observeKeepalivePage(session);
  expect(observation.httpStatus).toBe(200);
  expect(observation.finalUrl).toBe('https://mp.weixin.qq.com/cgi-bin/home');
  expect(observation.hasToken).toBe(true);
  expect(JSON.stringify(observation)).not.toContain(syntheticToken);
  expect(observation.finalUrl).not.toContain('?');
  expect(requestedUrl).toBe('https://mp.weixin.qq.com/cgi-bin/home?t=home/index&lang=zh_CN');
  expect(classifyKeepaliveObservation(observation)).toEqual({
    status: 'healthy',
    reason: 'authenticated-home-page',
  });
});

test('官方后台首页标签过滤：拒绝非官方 host/端口/http/近似 path', () => {
  const syntheticToken = ['135', '7913'].join('');
  expect(isOfficialHomeTargetUrl(`https://mp.weixin.qq.com/cgi-bin/home?t=home/index&token=${syntheticToken}`)).toBe(true);
  expect(isOfficialHomeTargetUrl('https://mp.weixin.qq.com/cgi-bin/home/')).toBe(true);
  for (const badUrl of [
    'http://mp.weixin.qq.com/cgi-bin/home',
    'https://mp.weixin.qq.com:8443/cgi-bin/home',
    'https://mp.weixin.qq.com.evil.com/cgi-bin/home',
    'https://evil.com/cgi-bin/home',
    'https://mp.weixin.qq.com/cgi-bin/homeevil',
    'https://mp.weixin.qq.com/cgi-bin/loginpage',
  ]) {
    expect(isOfficialHomeTargetUrl(badUrl)).toBe(false);
  }
});

test('launcher 仅为单独 --keepalive 跳过 tsc，普通写入仍执行 tsc', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-launcher-'));
  try {
    fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(root, 'node_modules', 'typescript', 'bin'), { recursive: true });
    const launcherSource = fileURLToPath(new URL('../bin/launch-publisher.mjs', import.meta.url));
    fs.copyFileSync(launcherSource, path.join(root, 'bin', 'launch-publisher.mjs'));
    fs.writeFileSync(path.join(root, 'scripts', 'batch-fast-wechat.ts'), "console.log('BATCH_RAN');\n");
    fs.writeFileSync(
      path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'),
      "console.log('TSC_RAN');\nprocess.exit(1);\n"
    );
    const env = { ...process.env, WECHAT_BUN_PATH: process.execPath, WECHAT_MIN_FREE_MB: '1' };
    const tmpLauncher = path.join(root, 'bin', 'launch-publisher.mjs');

    // 单独 --keepalive：跳过 tsc，直接运行引擎
    const keepaliveOnly = spawnSync('node', [tmpLauncher, '--keepalive'], { encoding: 'utf8', env });
    expect(keepaliveOnly.status).toBe(0);
    expect(keepaliveOnly.stdout).toContain('BATCH_RAN');
    expect(keepaliveOnly.stdout).not.toContain('TSC_RAN');

    // --keepalive 混用其它参数：不再跳过 tsc（tsc 失败则不会运行引擎）
    const mixed = spawnSync('node', [tmpLauncher, '--keepalive', '--latest', '1'], { encoding: 'utf8', env });
    expect(mixed.status).toBe(1);
    expect(mixed.stdout).toContain('TSC_RAN');
    expect(mixed.stdout).not.toContain('BATCH_RAN');

    // 普通写入路径：同样必须在写入前运行 tsc
    const writePath = spawnSync(
      'node',
      [tmpLauncher, '--titles', path.join(root, 'missing-titles.json')],
      { encoding: 'utf8', env }
    );
    expect(writePath.status).toBe(1);
    expect(writePath.stdout).toContain('TSC_RAN');
    expect(writePath.stdout).not.toContain('BATCH_RAN');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('set-titles 合并工具严格校验 15 字上限并 fail-closed 保护损坏 JSON', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-titles-'));
  try {
    const file = path.join(root, 'titles.json');
    const r1 = mergeShortTitles({ 'muse:20261113_1105:01': 'GEM-15全球15米高程模型' }, file);
    expect(r1.total).toBe(1);

    // 合并第二条，不丢失第一条
    const r2 = mergeShortTitles({ 'muse:20261113_1105:02': '短标题测试' }, file);
    expect(r2.total).toBe(2);
    const saved = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(saved['muse:20261113_1105:01']).toBe('GEM-15全球15米高程模型');

    // 超 15 字拒绝写入
    expect(() => mergeShortTitles({ 'muse:20261113_1105:03': '这是一个绝对超过十五个字符的超长外显标题' }, file)).toThrow('超过 15 字上限');

    // 损坏 JSON fail-closed 拒绝覆盖
    const badFile = path.join(root, 'bad.json');
    fs.writeFileSync(badFile, '{ bad json');
    expect(() => mergeShortTitles({ 'muse:20261113_1105:03': '合法短标题' }, badFile)).toThrow('FATAL');
    expect(fs.readFileSync(badFile, 'utf-8')).toBe('{ bad json');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
