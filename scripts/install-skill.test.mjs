import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveBun, resolveBunPath, runInstall } from './install-skill.mjs';

const scriptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'install-skill.mjs');
const SECRET = 'ghp_supersecrettoken1234567890';
const VALID_ENV = [
  'WECHAT_MUSE_ROOT=./articles',
  'WECHAT_LOCAL_ROOT=./articles',
  'WECHAT_HISTORY_FILE=./private-data/history.json',
  `GITHUB_SYNC_TOKEN=${SECRET}`,
].join('\n');

function ok(stdout = '') { return { status: 0, stdout, stderr: '', error: null }; }

function materializeDependency(root, dep) {
  const base = path.join(root, 'node_modules', ...dep.split('/'));
  fs.mkdirSync(base, { recursive: true });
  fs.writeFileSync(path.join(base, 'package.json'), JSON.stringify({ name: dep }));
  if (dep === 'baoyu-md') {
    fs.mkdirSync(path.join(base, 'dist', 'themes'), { recursive: true });
  }
  if (dep === 'typescript') {
    fs.mkdirSync(path.join(base, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(base, 'bin', 'tsc'), '');
  }
}

function makeRunner(options = {}) {
  const calls = [];
  const runner = (command, args = [], spawnOptions = {}) => {
    calls.push({ command, args: [...args], options: spawnOptions });
    if (/(^|[\\/])bun(\.exe)?$/i.test(command)) {
      if (args[0] === '--version') {
        if (options.bunMissing) {
          return { status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawn bun ENOENT'), { code: 'ENOENT' }) };
        }
        return ok(options.bunVersion ?? '1.4.3\n');
      }
      if (args[0] === 'install') {
        if (options.installFail) return { status: 1, stdout: '', stderr: options.installFail, error: null };
        if (!options.installNoop) {
          for (const dep of options.installDeps ?? ['baoyu-md', 'typescript']) {
            materializeDependency(spawnOptions.cwd, dep);
          }
        }
        return ok('');
      }
      if (args[0] === 'run' && args[1] === 'typecheck') {
        return options.typecheckFail
          ? { status: 1, stdout: '', stderr: options.typecheckFail, error: null }
          : ok('typecheck ok\n');
      }
    }
    if (command === process.execPath && args[0] === 'scripts/install-themes.mjs') {
      return options.themeFail ? { status: 1, stdout: '', stderr: options.themeFail, error: null } : ok('');
    }
    return ok('');
  };
  return { runner, calls };
}

function makeFixture(t, { envText, withThemes = true, packageJson = { name: 'fixture' }, files = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'install-skill-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(packageJson));
  fs.mkdirSync(path.join(root, 'articles'), { recursive: true });
  if (withThemes) {
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(root, 'scripts', 'install-themes.mjs'), '// fixture\n');
  }
  if (envText !== undefined) fs.writeFileSync(path.join(root, '.env'), envText);
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return root;
}

function withBun(t, root, relative = '.test-bun') {
  const exe = process.platform === 'win32' ? 'bun.exe' : 'bun';
  const file = path.join(root, relative, exe);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  if (process.platform !== 'win32') fs.chmodSync(file, 0o755);
  return file;
}

function capture(runOptions) {
  const out = [];
  const err = [];
  const code = runInstall({
    ...runOptions,
    log: (...args) => out.push(args.join(' ')),
    errorLog: (...args) => err.push(args.join(' ')),
  });
  return { code, out: out.join('\n'), err: err.join('\n'), all: [...out, ...err].join('\n') };
}

function snapshotTree(root, prefix = '') {
  const entries = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const absolute = path.join(root, entry.name);
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const stat = fs.statSync(absolute);
    entries.push({
      path: relative,
      type: entry.isDirectory() ? 'dir' : 'file',
      mtimeMs: stat.mtimeMs,
      size: entry.isDirectory() ? 0 : stat.size,
    });
    if (entry.isDirectory()) entries.push(...snapshotTree(absolute, relative));
  }
  return entries;
}

test('--dry-run 展示计划、不调用 runner、不写文件且文件 mtime 不变（配置就绪）', t => {
  const root = makeFixture(t, { envText: VALID_ENV });
  const bun = withBun(t, root);
  const before = snapshotTree(root);
  const { runner, calls } = makeRunner();
  const result = capture({ argv: ['--dry-run'], root, env: { WECHAT_BUN_PATH: bun }, runner });
  assert.equal(result.code, 0, result.all);
  assert.match(result.all, /\[dry-run\].*bun(\.exe)? install --frozen-lockfile/i);
  assert.match(result.all, /\[dry-run\].*install-themes\.mjs/);
  assert.match(result.all, /\[dry-run\].*bun(\.exe)? run typecheck/i);
  assert.match(result.all, /=== 预演完成/);
  assert.ok(!result.all.includes('=== 就绪 ==='));
  assert.equal(calls.length, 0);
  assert.equal(fs.existsSync(path.join(root, 'node_modules')), false);
  assert.deepEqual(snapshotTree(root), before);
});

test('缺少 .env、关键键或源目录不存在时返回非 0 且不显示就绪，--dry-run 同样报告待配置项', t => {
  const missingEnvRoot = makeFixture(t);
  const missingEnvBun = withBun(t, missingEnvRoot);
  const beforeDryRun = snapshotTree(missingEnvRoot);
  const dryRunner = makeRunner();
  const dryRun = capture({ argv: ['--dry-run'], root: missingEnvRoot, env: { WECHAT_BUN_PATH: missingEnvBun }, runner: dryRunner.runner });
  assert.equal(dryRun.code, 1, dryRun.all);
  assert.match(dryRun.all, /\[dry-run\].*install --frozen-lockfile/i);
  assert.match(dryRun.all, /未找到 \.env/);
  assert.match(dryRun.all, /cp \.env\.example \.env/);
  assert.match(dryRun.all, /重新运行本命令/);
  assert.match(dryRun.all, /预演未就绪/);
  assert.ok(!dryRun.all.includes('=== 就绪 ==='));
  assert.ok(!dryRun.all.includes('下一步：'));
  assert.equal(dryRunner.calls.length, 0);
  assert.deepEqual(snapshotTree(missingEnvRoot), beforeDryRun);

  const realMissingEnvRoot = makeFixture(t);
  materializeDependency(realMissingEnvRoot, 'baoyu-md');
  materializeDependency(realMissingEnvRoot, 'typescript');
  const realMissingEnvBun = withBun(t, realMissingEnvRoot);
  const realMissingEnv = capture({ root: realMissingEnvRoot, env: { WECHAT_BUN_PATH: realMissingEnvBun }, runner: makeRunner().runner });
  assert.equal(realMissingEnv.code, 1, realMissingEnv.all);
  assert.match(realMissingEnv.all, /未找到 \.env/);
  assert.match(realMissingEnv.all, /未就绪/);
  assert.ok(!realMissingEnv.all.includes('=== 就绪 ==='));
  assert.ok(!realMissingEnv.all.includes('下一步：'));

  const partialRoot = makeFixture(t, {
    envText: `WECHAT_LOCAL_ROOT=./missing-dir\nGITHUB_SYNC_TOKEN=${SECRET}\n`,
  });
  const partialBun = withBun(t, partialRoot);
  const partial = capture({ root: partialRoot, env: { WECHAT_BUN_PATH: partialBun }, runner: makeRunner().runner });
  assert.equal(partial.code, 1, partial.all);
  assert.match(partial.all, /WECHAT_MUSE_ROOT 未显式配置/);
  assert.match(partial.all, /WECHAT_HISTORY_FILE 未显式配置/);
  assert.match(partial.all, /WECHAT_LOCAL_ROOT 指向的目录不存在/);
  assert.match(partial.all, /未就绪/);
  assert.ok(!partial.all.includes('=== 就绪 ==='));
  assert.ok(!partial.all.includes('下一步：'));
  assert.ok(!partial.all.includes(SECRET));
});

test('首次安装后再次运行幂等：跳过 bun install，仍同步主题并做 TypeScript 检查且不泄露凭据', t => {
  const root = makeFixture(t, { envText: VALID_ENV });
  const bun = withBun(t, root);
  const first = makeRunner();
  const firstRun = capture({ root, env: { WECHAT_BUN_PATH: bun }, runner: first.runner });
  assert.equal(firstRun.code, 0, firstRun.all);
  assert.match(firstRun.all, /依赖安装完成/);
  assert.match(firstRun.all, /主题同步完成/);
  assert.match(firstRun.all, /TypeScript 检查通过/);
  assert.match(firstRun.all, /=== 就绪 ===/);
  assert.ok(!firstRun.all.includes(SECRET));
  assert.ok(fs.existsSync(path.join(root, 'node_modules', 'baoyu-md', 'dist')));

  const second = makeRunner();
  const secondRun = capture({ root, env: { WECHAT_BUN_PATH: bun }, runner: second.runner });
  assert.equal(secondRun.code, 0, secondRun.all);
  assert.match(secondRun.all, /依赖已就绪，跳过 bun install/);
  assert.ok(!second.calls.some(call => call.args[0] === 'install'));
  assert.ok(second.calls.some(call => call.args[0] === 'scripts/install-themes.mjs'));
  assert.ok(second.calls.some(call => call.args[0] === 'run' && call.args[1] === 'typecheck'));
  assert.ok(!secondRun.all.includes(SECRET));
});

test('缺失配置项与类型检查失败可诊断且不显示就绪，命令输出中的凭据会被隐藏', t => {
  const root = makeFixture(t, {
    envText: `WECHAT_LOCAL_ROOT=./missing-dir\nGITHUB_SYNC_TOKEN=${SECRET}\n`,
  });
  const bun = withBun(t, root);
  const { runner } = makeRunner({
    typecheckFail: `fatal: https://user:${SECRET}@github.com/example/repo failed`,
  });
  const result = capture({ root, env: { WECHAT_BUN_PATH: bun }, runner });
  assert.equal(result.code, 1, result.all);
  assert.match(result.all, /WECHAT_MUSE_ROOT 未显式配置/);
  assert.match(result.all, /WECHAT_HISTORY_FILE 未显式配置/);
  assert.match(result.all, /WECHAT_LOCAL_ROOT 指向的目录不存在/);
  assert.match(result.all, /未就绪：需要处理以下问题/);
  assert.match(result.all, /TypeScript 检查失败/);
  assert.ok(!result.all.includes('=== 就绪 ==='));
  assert.ok(!result.all.includes('下一步：'));
  assert.ok(!result.all.includes(SECRET));
  assert.ok(!result.all.includes('user:'));
});

test('缺少主题脚本时跳过同步，主题同步失败给出诊断，--help 可独立运行', t => {
  const skipRoot = makeFixture(t, { withThemes: false, envText: VALID_ENV });
  const skipBun = withBun(t, skipRoot);
  const skipRun = capture({ argv: ['--dry-run'], root: skipRoot, env: { WECHAT_BUN_PATH: skipBun }, runner: makeRunner().runner });
  assert.equal(skipRun.code, 0, skipRun.all);
  assert.match(skipRun.all, /跳过主题同步/);

  const failRoot = makeFixture(t, { envText: VALID_ENV });
  const failBun = withBun(t, failRoot);
  const failRun = capture({
    root: failRoot,
    env: { WECHAT_BUN_PATH: failBun },
    runner: makeRunner({ themeFail: 'baoyu-md runtime missing' }).runner,
  });
  assert.equal(failRun.code, 1, failRun.all);
  assert.match(failRun.all, /主题同步失败/);
  assert.match(failRun.all, /baoyu-md runtime missing/);
  assert.ok(!failRun.all.includes('=== 就绪 ==='));

  const help = spawnSync(process.execPath, [scriptPath, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--dry-run/);
  assert.match(help.stdout, /配置路径不存在时会报告问题并回退其他候选/);
});

test('缺少 Bun 时给出可操作的安装与配置提示，跳过后续 bun 步骤且不泄露凭据', t => {
  const root = makeFixture(t, { envText: VALID_ENV });
  const bun = withBun(t, root);
  const { runner, calls } = makeRunner({ bunMissing: true });
  const result = capture({ root, env: { WECHAT_BUN_PATH: bun }, runner });
  assert.equal(result.code, 1, result.all);
  assert.match(result.all, /未找到可用的 Bun/);
  assert.match(result.all, /WECHAT_BUN_PATH/);
  assert.match(result.all, /BUN_PATH/);
  assert.match(result.all, /bun\.sh\/install/);
  assert.match(result.all, /USERPROFILE/);
  assert.match(result.all, /跳过依赖安装与 TypeScript 检查：缺少可用的 Bun/);
  assert.equal(calls.length, 1);
  assert.ok(!calls.some(call => call.args[0] === 'install' || call.args[0] === 'run' || call.args[0] === 'scripts/install-themes.mjs'));
  assert.ok(!result.all.includes(SECRET));
  assert.ok(!result.all.includes('=== 就绪 ==='));
});

test('定位 Bun：校验配置路径存在且可执行，无效时记录问题并回退 PATH / ~/.bun/bin 等其他候选', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'install-bun-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const exe = process.platform === 'win32' ? 'bun.exe' : 'bun';

  const customBun = path.join(temp, 'custom', exe);
  fs.mkdirSync(path.dirname(customBun), { recursive: true });
  fs.writeFileSync(customBun, '');
  if (process.platform !== 'win32') fs.chmodSync(customBun, 0o755);
  const configured = resolveBun({ env: { WECHAT_BUN_PATH: customBun }, envValues: {}, platform: process.platform });
  assert.equal(configured.path, customBun);
  assert.equal(configured.source, 'configured');
  assert.deepEqual(configured.problems, []);
  assert.equal(resolveBunPath({ env: { WECHAT_BUN_PATH: customBun }, envValues: {}, platform: process.platform }), customBun);

  const otherBun = path.join(temp, 'other', exe);
  fs.mkdirSync(path.dirname(otherBun), { recursive: true });
  fs.writeFileSync(otherBun, '');
  if (process.platform !== 'win32') fs.chmodSync(otherBun, 0o755);
  assert.equal(resolveBun({ env: { BUN_PATH: otherBun }, envValues: {}, platform: process.platform }).path, otherBun);
  assert.equal(resolveBun({ env: {}, envValues: { WECHAT_BUN_PATH: customBun }, platform: process.platform }).path, customBun);

  const pathDir = path.join(temp, 'path-bin');
  fs.mkdirSync(pathDir, { recursive: true });
  const pathBun = path.join(pathDir, exe);
  fs.writeFileSync(pathBun, '');
  if (process.platform !== 'win32') fs.chmodSync(pathBun, 0o755);
  const fromPath = resolveBun({ env: { PATH: pathDir }, envValues: {}, homedir: path.join(temp, 'no-home'), platform: process.platform });
  assert.equal(fromPath.path, pathBun);
  assert.equal(fromPath.source, 'path');

  const home = path.join(temp, 'home');
  const homeBun = path.join(home, '.bun', 'bin', exe);
  fs.mkdirSync(path.dirname(homeBun), { recursive: true });
  fs.writeFileSync(homeBun, '');
  if (process.platform !== 'win32') fs.chmodSync(homeBun, 0o755);
  const fromHome = resolveBun({ env: {}, envValues: {}, homedir: home, platform: process.platform });
  assert.equal(fromHome.path, homeBun);
  assert.equal(fromHome.source, 'common');

  const invalidPath = path.join(temp, 'does-not-exist', exe);
  const invalid = resolveBun({
    env: { WECHAT_BUN_PATH: invalidPath },
    envValues: {},
    homedir: home,
    platform: process.platform,
  });
  assert.equal(invalid.path, homeBun);
  assert.equal(invalid.source, 'common');
  assert.ok(invalid.problems.some(problem => /WECHAT_BUN_PATH 配置无效.*路径不存在或不是可执行文件/.test(problem)));

  const dirAsBun = path.join(temp, 'as-dir');
  fs.mkdirSync(dirAsBun, { recursive: true });
  const invalidDir = resolveBun({
    env: { BUN_PATH: dirAsBun },
    envValues: {},
    homedir: home,
    platform: process.platform,
  });
  assert.equal(invalidDir.path, homeBun);
  assert.ok(invalidDir.problems.some(problem => /BUN_PATH 配置无效.*不是可执行文件/.test(problem)));

  const root = makeFixture(t, { envText: VALID_ENV });
  materializeDependency(root, 'baoyu-md');
  materializeDependency(root, 'typescript');
  const { runner, calls } = makeRunner();
  const result = capture({ root, env: { WECHAT_BUN_PATH: invalidPath }, homedir: home, platform: process.platform, runner });
  assert.equal(result.code, 1, result.all);
  assert.match(result.all, /WECHAT_BUN_PATH 配置无效/);
  assert.match(result.all, /已回退使用 Bun/);
  assert.equal(calls[0].command, homeBun);
  assert.ok(!result.all.includes('=== 就绪 ==='));
});

test('依赖安装失败、安装后仍缺依赖以及半安装依赖目录都能明确诊断并触发重装/报错', t => {
  const root = makeFixture(t, {
    envText: VALID_ENV,
    packageJson: { name: 'fixture', dependencies: { 'baoyu-md': '^0.1.1', typescript: '^5.5.0', 'left-pad': '^1.0.0' } },
  });
  const bun = withBun(t, root);
  const failed = capture({
    root,
    env: { WECHAT_BUN_PATH: bun },
    runner: makeRunner({ installFail: `error https://user:${SECRET}@example.com/repo` }).runner,
  });
  assert.equal(failed.code, 1, failed.all);
  assert.match(failed.all, /依赖安装失败/);
  assert.match(failed.all, /跳过 TypeScript 检查：依赖未就绪/);
  assert.ok(!failed.all.includes(SECRET));

  const noopRoot = makeFixture(t, { envText: VALID_ENV });
  const noopBun = withBun(t, noopRoot);
  const noop = capture({
    root: noopRoot,
    env: { WECHAT_BUN_PATH: noopBun },
    runner: makeRunner({ installNoop: true }).runner,
  });
  assert.equal(noop.code, 1, noop.all);
  assert.match(noop.all, /依赖安装失败/);
  assert.match(noop.all, /安装后仍缺少或不完整的依赖/);
  assert.match(noop.all, /跳过主题同步：依赖未就绪/);

  const halfRoot = makeFixture(t, {
    envText: VALID_ENV,
    files: {
      'node_modules/baoyu-md/package.json': '{"name":"baoyu-md"}',
      'node_modules/typescript/package.json': '{"name":"typescript"}',
    },
  });
  const halfBun = withBun(t, halfRoot);
  const halfInstall = makeRunner();
  const halfFixed = capture({ root: halfRoot, env: { WECHAT_BUN_PATH: halfBun }, runner: halfInstall.runner });
  assert.equal(halfFixed.code, 0, halfFixed.all);
  assert.ok(halfInstall.calls.some(call => call.args[0] === 'install' && call.args[1] === '--frozen-lockfile'));
  assert.match(halfFixed.all, /依赖安装完成/);

  const halfRoot2 = makeFixture(t, {
    envText: VALID_ENV,
    files: {
      'node_modules/baoyu-md/package.json': '{"name":"baoyu-md"}',
      'node_modules/typescript/package.json': '{"name":"typescript"}',
    },
  });
  const halfBun2 = withBun(t, halfRoot2);
  const halfNoop = makeRunner({ installNoop: true });
  const halfFailed = capture({ root: halfRoot2, env: { WECHAT_BUN_PATH: halfBun2 }, runner: halfNoop.runner });
  assert.equal(halfFailed.code, 1, halfFailed.all);
  assert.ok(halfNoop.calls.some(call => call.args[0] === 'install'));
  assert.match(halfFailed.all, /安装后仍缺少或不完整的依赖/);
  assert.match(halfFailed.all, /baoyu-md/);
  assert.match(halfFailed.all, /typescript/);
  assert.ok(!halfFailed.all.includes('=== 就绪 ==='));
});

test('非仓库目录、未知参数与 --help 行为符合预期', t => {
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'install-empty-'));
  t.after(() => fs.rmSync(emptyRoot, { recursive: true, force: true }));
  const nonRepo = capture({ root: emptyRoot, env: {}, runner: makeRunner().runner });
  assert.equal(nonRepo.code, 1, nonRepo.all);
  assert.match(nonRepo.all, /仓库根缺少 package\.json/);
  assert.match(nonRepo.all, /跳过 Bun 检查、依赖安装、主题同步、\.env 校验与 TypeScript 检查/);
  assert.ok(!nonRepo.all.includes('=== 就绪 ==='));

  const unknown = capture({ argv: ['--bogus'], root: emptyRoot, env: {}, runner: makeRunner().runner });
  assert.equal(unknown.code, 2, unknown.all);
  assert.match(unknown.err, /未知参数：--bogus/);

  const helpOut = [];
  const helpCalls = makeRunner();
  const helpCode = runInstall({
    argv: ['--help'],
    root: emptyRoot,
    env: {},
    runner: helpCalls.runner,
    log: (...args) => helpOut.push(args.join(' ')),
    errorLog: () => {},
  });
  assert.equal(helpCode, 0);
  assert.equal(helpCalls.calls.length, 0);
  assert.match(helpOut.join('\n'), /用法: node scripts\/install-skill\.mjs/);
  assert.match(helpOut.join('\n'), /WECHAT_BUN_PATH/);
  assert.match(helpOut.join('\n'), /配置校验/);
});
