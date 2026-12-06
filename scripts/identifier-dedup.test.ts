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

  test('兼容历史加粗标签、解析链接、行内代码和带括号的 DOI 后缀', () => {
    expect(collectIdentityKeys([
      '# 稿件',
      '## 论文信息',
      '- **DOI：** [出版社](https://doi.org/10.1000/ITEM(2)?source=example)',
      '- **arXiv**: `2612.03025v2`',
    ].join('\r\n'))).toEqual(['doi:10.1000/item(2)', 'arxiv:2612.03025']);
    expect(collectIdentityKeys('## 相关信息\n- 论文：[预印本](https://arxiv.org/pdf/2612.03025v9.pdf)'))
      .toEqual(['arxiv:2612.03025']);
  });

  test('排除正文、代码、参考文献和数据链接中共同出现的论文', () => {
    const sharedReferences = [
      '- 主要数据：https://doi.org/10.9999/data',
      '- 代码与数据：https://arxiv.org/abs/2612.03025',
      '> ```md',
      '> - arXiv: 2612.03025',
      '> ```',
      '本文引用 arXiv:2612.03025 及 10.48550/arXiv.2612.03025。',
      '## 方法',
      '- arXiv: 2612.03025',
      '~~~md',
      '## 论文信息',
      '- DOI：10.48550/arXiv.2612.03025',
      '~~~',
      '## 参考文献',
      '### 论文信息',
      '- DOI：10.48550/arXiv.2612.03025',
      '- arXiv: 2612.03025',
    ].join('\n');
    const a = { id: 'a', markdown: `# 甲\n- DOI: 10.1000/a\n${sharedReferences}` };
    const b = { id: 'b', markdown: `# 乙\n- DOI: 10.1000/b\n${sharedReferences}` };
    expect(collectIdentityKeys(a.markdown)).toEqual(['doi:10.1000/a']);
    expect(collectIdentityKeys(sharedReferences)).toEqual([]);
    expect(findIdentifierCollisions([a], [b])).toEqual([]);
  });

  test('arXiv 版本、解析 URL 和 DOI 形式互通，同轮双方都报告冲突', () => {
    const a = { id: 'a', markdown: '- DOI: 10.48550/arXiv.2612.03025' };
    const b = { id: 'b', markdown: '- arXiv: https://arxiv.org/html/2612.03025v3' };
    expect(findIdentifierCollisions([a, b], [])).toEqual([
      { candidateId: 'a', existingId: 'b', sharedKeys: ['arxiv:2612.03025'] },
      { candidateId: 'b', existingId: 'a', sharedKeys: ['arxiv:2612.03025'] },
    ]);
    expect(collectIdentityKeys('- arXiv: 2612.030256')).toEqual([]);
    expect(collectIdentityKeys('- 链接: https://arxiv.org/abs/2612.03025')).toEqual([]);
  });

  test('从每个标识符的所有所有者中排除自身，并分别报告真实匹配键', () => {
    const a = { id: 'a', markdown: '- DOI: 10.1000/paper\n- arXiv: 2612.03025' };
    const b = { id: 'b', markdown: '- DOI: 10.1000/paper' };
    const c = { id: 'c', markdown: '- arXiv: 2612.03025' };
    expect(findIdentifierCollisions([a], [a, b, c])).toEqual([
      { candidateId: 'a', existingId: 'b', sharedKeys: ['doi:10.1000/paper'] },
      { candidateId: 'a', existingId: 'c', sharedKeys: ['arxiv:2612.03025'] },
    ]);
  });

  test('无标识符的稿件不产生冲突', () => {
    expect(collectIdentityKeys('# 新闻\n纯文字')).toEqual([]);
  });
});
