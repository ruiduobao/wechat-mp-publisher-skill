import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { auditArticleMarkdown } from './publish-audit.ts';
import {
  clearDraftQuarantine,
  isDraftQuarantined,
  loadDraftQuarantine,
  recordUnopenableFailure,
} from './draft-quarantine.ts';

describe('publish-audit：发布前正文审计', () => {
  test('命中「核查说明（不发，只留底）」必须阻断', () => {
    const r = auditArticleMarkdown('正文\n\n## 核查说明（不发，只留底）\n\n- 内部记录');
    expect(r.blocking.length).toBeGreaterThan(0);
  });

  test('普通「核查说明」标题也阻断', () => {
    const r = auditArticleMarkdown('正文\n\n## 核查说明\n\n- 待核');
    expect(r.blocking.length).toBeGreaterThan(0);
  });

  test('来源与推广同行 → 警告（规范化不会命中）', () => {
    const r = auditArticleMarkdown(
      '本文素材来源：NASA，由 Muse 翻译整理，锐多宝审核。更多数据、教程与工具，使用www.ruiduobao.com（“锐多宝”，100个遥感地信工具箱免费使用）。'
    );
    expect(r.blocking).toEqual([]);
    expect(r.warnings.join(';')).toContain('同一行');
  });

  test('旧文案 + 裸 URL 但分行写 → 无警告（规范化会自动修复）', () => {
    const r = auditArticleMarkdown(
      '本文素材来源：NASA，由 Muse 翻译整理，锐多宝审核。\n更多数据、教程与工具，使用www.ruiduobao.com（“锐多宝”，100个遥感地信工具箱免费使用）。'
    );
    expect(r).toEqual({ blocking: [], warnings: [] });
  });

  test('页脚不在文末 12 行内 → 警告（规范化不会生效）', () => {
    const filler = Array.from({ length: 10 }, (_, i) => `正文第 ${i + 1} 行`).join('\n');
    const r = auditArticleMarkdown(
      `本文素材来源：NASA，由 Muse 翻译整理，锐多宝审核。\n更多数据、教程与工具，使用[www.ruiduobao.com](http://www.ruiduobao.com)（网站谐音为“锐多宝”，50个遥感地信工具箱打开即用）。\n\n${filler}`
    );
    expect(r.warnings.join(';')).toContain('不在文末 12 行内');
  });

  test('缺推广行 → 警告', () => {
    const r = auditArticleMarkdown('本文素材来源：NASA，由 Muse 翻译整理，锐多宝审核。');
    expect(r.warnings.join(';')).toContain('没有推广行');
  });

  test('统一页脚（显式链接 + 50个）→ 无阻断无警告', () => {
    const r = auditArticleMarkdown(
      '本文素材来源：NASA，由 Muse 翻译整理，锐多宝审核。\n更多数据、教程与工具，使用[www.ruiduobao.com](http://www.ruiduobao.com)（网站谐音为“锐多宝”，50个遥感地信工具箱打开即用）。'
    );
    expect(r).toEqual({ blocking: [], warnings: [] });
  });
});

describe('draft-quarantine：不可打开草稿隔离台账', () => {
  test('连续两次 320003 后隔离；成功后清除', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-quarantine-'));
    const file = path.join(dir, 'draft-quarantine.json');
    const id = 'muse:20261202_1700:01';

    const first = recordUnopenableFailure(file, id, '100024541', 'draft-unopenable: 系统错误(320003)');
    expect(first.count).toBe(1);
    expect(first.quarantined).toBe(false);
    expect(isDraftQuarantined(loadDraftQuarantine(file), id)).toBe(false);

    const second = recordUnopenableFailure(file, id, '100024541', 'draft-unopenable: 系统错误(320003)');
    expect(second.count).toBe(2);
    expect(second.quarantined).toBe(true);
    expect(isDraftQuarantined(loadDraftQuarantine(file), id)).toBe(true);

    expect(clearDraftQuarantine(file, id)).toBe(true);
    expect(isDraftQuarantined(loadDraftQuarantine(file), id)).toBe(false);
  });

  test('缺失台账可初始化，损坏台账阻断预检、记录和清除并保留原字节', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-quarantine-bad-'));
    const file = path.join(dir, 'draft-quarantine.json');
    try {
      expect(loadDraftQuarantine(file)).toEqual({});
      expect(() => recordUnopenableFailure(file, 'example', '', '320003')).toThrow();
      expect(fs.existsSync(file)).toBe(false);
      for (const bad of ['{ not json', '[]', '{"example":{"quarantined":true}}']) {
        fs.writeFileSync(file, bad);
        expect(() => loadDraftQuarantine(file)).toThrow();
        expect(() => recordUnopenableFailure(file, 'example', '123', '320003')).toThrow();
        expect(() => clearDraftQuarantine(file, 'example')).toThrow();
        expect(fs.readFileSync(file, 'utf-8')).toBe(bad);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
