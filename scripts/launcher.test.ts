import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const launcher = path.resolve(import.meta.dir, '../bin/launch-publisher.mjs');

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
