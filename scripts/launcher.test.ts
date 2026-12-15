import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const launcher = path.resolve(import.meta.dir, '../bin/launch-publisher.mjs');

function makeFakeRepo(batchSource: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-launcher-'));
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules', 'typescript', 'bin'), { recursive: true });
  fs.copyFileSync(launcher, path.join(root, 'bin', 'launch-publisher.mjs'));
  fs.writeFileSync(path.join(root, 'scripts', 'batch-fast-wechat.ts'), batchSource);
  fs.writeFileSync(
    path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'),
    "console.log('TSC_RAN');\n"
  );
  return root;
}

function payloads(stdout: string): any[] {
  return stdout
    .split(/\r?\n/)
    .filter(line => line.startsWith('PAYLOAD:'))
    .map(line => JSON.parse(line.slice('PAYLOAD:'.length)));
}

function snapshotTree(root: string): string[] {
  const entries: string[] = [];
  const walk = (dir: string) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const stat = fs.statSync(full);
      const rel = path.relative(root, full).replace(/\\/g, '/');
      if (stat.isDirectory()) {
        entries.push(`D:${rel}:${stat.mtimeMs}`);
        walk(full);
      } else {
        entries.push(`F:${rel}:${stat.size}:${stat.mtimeMs}:${fs.readFileSync(full).toString('base64')}`);
      }
    }
  };
  walk(root);
  return entries;
}

test('参数完整透传：--check 仅映射为 --dry-run，业务参数保持不变', () => {
  const root = makeFakeRepo("console.log('PAYLOAD:' + JSON.stringify(process.argv.slice(2)));\n");
  try {
    const env = {
      ...process.env,
      USERPROFILE: root,
      HOME: root,
      WECHAT_BUN_PATH: process.execPath,
      WECHAT_MIN_FREE_MB: '1',
    };
    const tmpLauncher = path.join(root, 'bin', 'launch-publisher.mjs');

    const check = spawnSync(
      'node',
      [tmpLauncher, '--check', '--verify', '--theme', 'ocean', '--id', 'local:20261206_1010:01'],
      { encoding: 'utf8', env }
    );
    expect(check.status).toBe(0);
    expect(payloads(check.stdout)).toEqual([
      ['--dry-run', '--verify', '--theme', 'ocean', '--id', 'local:20261206_1010:01'],
    ]);
    expect(check.stdout).not.toContain('TSC_RAN');

    const writeFlags = spawnSync(
      'node',
      [
        tmpLauncher,
        '--check',
        '--repair',
        '--refresh-content',
        '--skip-verify',
        '--titles',
        'titles.json',
      ],
      { encoding: 'utf8', env }
    );
    expect(writeFlags.status).toBe(0);
    expect(payloads(writeFlags.stdout)).toEqual([
      ['--dry-run', '--repair', '--refresh-content', '--skip-verify', '--titles', 'titles.json'],
    ]);

    // 正式写入路径先跑 tsc，再原样透传 --theme/--id 等参数
    const writePath = spawnSync('node', [tmpLauncher, '--theme', 'ink', '--id', 'muse:20261206_1010:01'], {
      encoding: 'utf8',
      env,
    });
    expect(writePath.status).toBe(0);
    expect(writePath.stdout).toContain('TSC_RAN');
    expect(payloads(writePath.stdout)).toEqual([['--theme', 'ink', '--id', 'muse:20261206_1010:01']]);

    const keepalive = spawnSync('node', [tmpLauncher, '--keepalive'], {
      encoding: 'utf8',
      env: { ...env, WECHAT_MIN_FREE_MB: '9999999999' },
    });
    expect(keepalive.status).toBe(0);
    expect(keepalive.stderr).not.toContain('空间不足');
    expect(payloads(keepalive.stdout)).toEqual([['--keepalive']]);
    expect(keepalive.stdout).not.toContain('TSC_RAN');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('NO_PROXY 合并大小写两处例外，.env 剥离 BOM 且不覆盖已有环境变量', () => {
  const root = makeFakeRepo(
    "console.log('PAYLOAD:' + JSON.stringify({ args: process.argv.slice(2), noProxy: process.env.NO_PROXY, lower: process.env.no_proxy, bomToken: process.env.QA_BOM_TOKEN, override: process.env.QA_OVERRIDE }));\n"
  );
  try {
    fs.writeFileSync(
      path.join(root, '.env'),
      `\uFEFFQA_BOM_TOKEN=from-file\nQA_OVERRIDE=from-file\n`,
      'utf8'
    );
    // Windows 环境变量大小写不敏感，NO_PROXY 与 no_proxy 无法同时保存不同值；
    // 非 Windows 平台额外验证两处例外都被保留。
    const bothCases = process.platform !== 'win32';
    const env = {
      ...process.env,
      USERPROFILE: root,
      HOME: root,
      WECHAT_BUN_PATH: process.execPath,
      WECHAT_MIN_FREE_MB: '1',
      QA_OVERRIDE: 'from-env',
      NO_PROXY: 'example.com, 10.0.0.0/8',
      ...(bothCases ? { no_proxy: 'lower.internal' } : {}),
    };
    const result = spawnSync('node', [path.join(root, 'bin', 'launch-publisher.mjs'), '--help'], {
      encoding: 'utf8',
      env,
    });
    expect(result.status).toBe(0);
    const data = payloads(result.stdout)[0];
    const hosts = data.noProxy.split(',');
    for (const host of [
      'example.com',
      '10.0.0.0/8',
      ...(bothCases ? ['lower.internal'] : []),
      '127.0.0.1',
      'localhost',
      '::1',
    ]) {
      expect(hosts).toContain(host);
    }
    expect(data.lower).toBe(data.noProxy);
    expect(data.bomToken).toBe('from-file');
    expect(data.override).toBe('from-env');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('启动错误不泄露 .env 中的 token，且磁盘阈值提示使用有效数值', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-launcher-'));
  try {
    fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
    fs.copyFileSync(launcher, path.join(root, 'bin', 'launch-publisher.mjs'));
    const syntheticToken = ['qa', 'secret', 'token', '987'].join('-');
    fs.writeFileSync(path.join(root, '.env'), `GITHUB_SYNC_TOKEN=${syntheticToken}\n`, 'utf8');
    const env = {
      ...process.env,
      USERPROFILE: root,
      HOME: root,
      WECHAT_BUN_PATH: process.execPath,
      WECHAT_MIN_FREE_MB: '1',
    };
    const missingBatch = spawnSync('node', [path.join(root, 'bin', 'launch-publisher.mjs'), '--check'], {
      encoding: 'utf8',
      env,
    });
    expect(missingBatch.status).toBe(1);
    expect(missingBatch.stderr).toContain('未找到统一发布引擎');
    expect(missingBatch.stdout + missingBatch.stderr).not.toContain(syntheticToken);

    const lowDisk = spawnSync('node', [path.join(root, 'bin', 'launch-publisher.mjs'), '--check'], {
      encoding: 'utf8',
      env: { ...env, WECHAT_MIN_FREE_MB: '9999999999' },
    });
    expect(lowDisk.status).toBe(2);
    expect(lowDisk.stderr).toContain('低于 9999999999MB 安全线');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('引擎退出码原样透传', () => {
  const root = makeFakeRepo("process.exit(Number(process.env.FAKE_EXIT || 0));\n");
  try {
    const env = {
      ...process.env,
      USERPROFILE: root,
      HOME: root,
      WECHAT_BUN_PATH: process.execPath,
      WECHAT_MIN_FREE_MB: '1',
    };
    const tmpLauncher = path.join(root, 'bin', 'launch-publisher.mjs');
    for (const code of [0, 1, 2, 7]) {
      const result = spawnSync('node', [tmpLauncher, '--check'], {
        encoding: 'utf8',
        env: { ...env, FAKE_EXIT: String(code) },
      });
      expect(result.status).toBe(code);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dry-run / --check / --help 不追加磁盘历史，不创建或修改任何文件', () => {
  const root = makeFakeRepo("console.log('PAYLOAD:' + JSON.stringify(process.argv.slice(2)));\n");
  try {
    const home = path.join(root, 'home');
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, 'sentinel.txt'), 'unchanged', 'utf8');
    const before = snapshotTree(root);
    const env = {
      ...process.env,
      USERPROFILE: home,
      HOME: home,
      WECHAT_BUN_PATH: process.execPath,
      WECHAT_MIN_FREE_MB: '1',
    };
    const tmpLauncher = path.join(root, 'bin', 'launch-publisher.mjs');
    for (const args of [['--check'], ['--dry-run'], ['--help'], ['--check', '--verify']]) {
      const result = spawnSync('node', [tmpLauncher, ...args], { encoding: 'utf8', env });
      expect(result.status).toBe(0);
    }
    expect(fs.existsSync(path.join(home, '.agents'))).toBe(false);
    expect(snapshotTree(root)).toEqual(before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('WECHAT_MIN_FREE_MB 空白或非法值回退 300MB，合法 0 仍允许', () => {
  const root = makeFakeRepo("console.log('PAYLOAD:' + JSON.stringify(process.argv.slice(2)));\n");
  try {
    const home = path.join(root, 'home');
    fs.mkdirSync(home);
    const preload = path.join(root, 'preload-statfs.cjs');
    fs.writeFileSync(
      preload,
      [
        "const fs = require('node:fs');",
        'const bytes = Number(process.env.QA_FAKE_FREE_BYTES);',
        'fs.statfsSync = () => ({ type: 0, bsize: 1, blocks: bytes, bfree: bytes, bavail: bytes, files: 0, ffree: 0 });',
        "require('node:module').syncBuiltinESMExports();",
        '',
      ].join('\n'),
      'utf8'
    );
    const baseEnv = {
      ...process.env,
      USERPROFILE: home,
      HOME: home,
      WECHAT_BUN_PATH: process.execPath,
      QA_FAKE_FREE_BYTES: String(100 * 1024 * 1024),
    };
    const tmpLauncher = path.join(root, 'bin', 'launch-publisher.mjs');
    const run = (minFree: string | undefined) => {
      const env: Record<string, string | undefined> = { ...baseEnv };
      if (minFree === undefined) delete env.WECHAT_MIN_FREE_MB;
      else env.WECHAT_MIN_FREE_MB = minFree;
      return spawnSync('node', ['--require', preload, tmpLauncher, '--check'], {
        encoding: 'utf8',
        env,
      });
    };

    for (const value of [undefined, '   ', '', 'abc']) {
      const blocked = run(value);
      expect(blocked.status).toBe(2);
      expect(blocked.stderr).toContain('仅剩 100MB');
      expect(blocked.stderr).toContain('低于 300MB 安全线');
    }
    for (const value of ['0', '  0  ']) {
      const allowed = run(value);
      expect(allowed.status).toBe(0);
      expect(payloads(allowed.stdout)).toEqual([['--dry-run']]);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('--help 找不到 bun 时输出清晰帮助与环境提示并退出 0，不伪装执行引擎', () => {
  const root = makeFakeRepo(
    "import { writeFileSync } from 'node:fs';\nwriteFileSync('BATCH_RAN_MARKER', '1');\nconsole.log('PAYLOAD:BATCH_RAN');\n"
  );
  try {
    const home = path.join(root, 'home');
    const emptyPath = path.join(root, 'empty-path');
    fs.mkdirSync(home);
    fs.mkdirSync(emptyPath);
    const tmpLauncher = path.join(root, 'bin', 'launch-publisher.mjs');
    const nodeExe = spawnSync('node', ['-p', 'process.execPath'], { encoding: 'utf8' }).stdout.trim();
    const env = {
      ...process.env,
      USERPROFILE: home,
      HOME: home,
      WECHAT_BUN_PATH: path.join(root, 'no-such-bun.exe'),
      WECHAT_MIN_FREE_MB: '1',
    };

    for (const helpEnv of [
      env,
      (() => {
        const next: Record<string, string | undefined> = { ...env, PATH: emptyPath };
        delete next.WECHAT_BUN_PATH;
        return next;
      })(),
    ]) {
      const help = spawnSync(nodeExe, [tmpLauncher, '--help'], { encoding: 'utf8', env: helpEnv });
      expect(help.status).toBe(0);
      expect(help.stdout).toContain('未找到 Bun');
      expect(help.stdout).toContain('WECHAT_BUN_PATH');
      expect(help.stdout).toContain('--theme <name>');
      expect(help.stdout).not.toContain('BATCH_RAN');
    }
    expect(fs.existsSync(path.join(root, 'BATCH_RAN_MARKER'))).toBe(false);

    // 非帮助命令绝不能因为找不到 bun 而伪装成功
    const check = spawnSync(nodeExe, [tmpLauncher, '--check'], { encoding: 'utf8', env });
    expect(check.status).toBe(1);
    expect(check.stderr).toContain('启动失败');
    expect(check.stdout).not.toContain('BATCH_RAN');
    expect(fs.existsSync(path.join(root, 'BATCH_RAN_MARKER'))).toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('磁盘不足时保留其他任务的临时目录，并允许查阅帮助', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-launcher-'));
  try {
    const otherTask = path.join(temp, 'zcode-bash-other-task');
    fs.mkdirSync(otherTask);
    const marker = path.join(otherTask, 'active.txt');
    fs.writeFileSync(marker, 'in use');
    const lastWeek = new Date(Date.now() - 7 * 24 * 3600 * 1000);
    fs.utimesSync(otherTask, lastWeek, lastWeek);
    const env = { ...process.env, TEMP: temp, TMP: temp, WECHAT_MIN_FREE_MB: '9999999999', WECHAT_BUN_PATH: process.execPath };
    const blocked = spawnSync('node', [launcher, '--check'], { env, encoding: 'utf8' });
    expect(blocked.status).toBe(2);
    expect(blocked.stderr).toContain('空间不足');
    expect(fs.readFileSync(marker, 'utf8')).toBe('in use');
    const help = spawnSync('node', [launcher, '--help'], { env, encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--keepalive');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
