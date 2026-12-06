import { describe, expect, test } from 'bun:test';
import { collectIdentityKeys, findIdentifierCollisions } from './identifier-dedup.ts';

describe('identifier-dedup：按论文身份跨批次判重', () => {
  test('中文稿件 DOI 行与 arXiv 编号都能识别，尾部标点被清掉', () => {
    const md = [
      '# 标题',
      '- DOI：10.1038/s41559-026-03252-6',
      '- arXiv：2612.03025v2',
      '参考文献：10.9999/not-an-identity',
    ].join('\n');
    const keys = collectIdentityKeys(md);
    expect(keys).toContain('doi:10.1038/s41559-026-03252-6');
    expect(keys).toContain('arxiv:2612.03025');
    expect(keys).not.toContain('doi:10.9999/not-an-identity');
  });

  test('10.48550/arXiv.xxxx 作为 DOI 时也折算为 arXiv 身份', () => {
    const keys = collectIdentityKeys('- DOI：10.48550/arXiv.2612.03025');
    expect(keys).toContain('arxiv:2612.03025');
    expect(keys).toContain('doi:10.48550/arxiv.2612.03025');
  });

  test('同一论文改写稿（正文不同、DOI 相同）命中冲突', () => {
    const oldMd = '# 旧稿\n- DOI：10.1038/s41559-026-03252-6\n正文甲';
    const newMd = '# 新稿（重写）\n- DOI：10.1038/s41559-026-03252-6\n完全不同的一段正文';
    const collisions = findIdentifierCollisions(
      [{ id: 'muse:20261206_0700:01', markdown: newMd }],
      [{ id: 'muse:20261204_0700:02', markdown: oldMd }]
    );
    expect(collisions).toHaveLength(1);
    expect(collisions[0]!.existingId).toBe('muse:20261204_0700:02');
    expect(collisions[0]!.sharedKeys).toContain('doi:10.1038/s41559-026-03252-6');
  });

  test('只有数据集 DOI、没有论文 DOI 行的资讯稿不误判', () => {
    const a = '# 稿A\n- 主要数据：10.5067/VIIRS/VNP22Q2.001\n正文';
    const b = '# 稿B\n- 主要数据：10.5067/VIIRS/VNP22Q2.001\n另一段正文';
    expect(findIdentifierCollisions([{ id: 'a', markdown: a }], [{ id: 'b', markdown: b }])).toEqual([]);
  });

  test('候选与自身同一 articleId 不产生冲突', () => {
    const md = '# 稿\n- DOI：10.1038/s41559-026-03252-6\n正文';
    expect(findIdentifierCollisions([{ id: 'muse:1', markdown: md }], [{ id: 'muse:1', markdown: md }])).toEqual([]);
  });

  test('无标识符的稿件不产生冲突', () => {
    expect(collectIdentityKeys('# 新闻\n纯文字')).toEqual([]);
  });
});
