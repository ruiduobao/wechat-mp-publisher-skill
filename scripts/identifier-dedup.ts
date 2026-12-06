/**
 * scripts/identifier-dedup.ts
 *
 * 同一篇论文可能被改写后以新批次再次出现（措辞、图号、标题都变），
 * 只靠“完整内容指纹”判重会漏掉，进而为同一 DOI/arXiv 建出第二份草稿。
 * 这里按论文身份做跨批次判重：
 * - 只认稿件元数据里的 `- DOI：` 行（不把参考文献/数据集 DOI 当论文身份）；
 * - 加上 arXiv 编号（含 `10.48550/arXiv.xxxx` 形式的 DOI）；
 * - 命中只表示“需要人工确认”，由调用方决定跳过还是显式重建。
 */

export interface IdentityArticle {
  id: string;
  markdown: string;
}

export interface IdentifierCollision {
  candidateId: string;
  existingId: string;
  sharedKeys: string[];
}

const DOI_LINE_RE = /^[ \t]*(?:[-*]|\>)\s*\*{0,2}DOI\*{0,2}\s*[：:]\s*\*{0,2}(10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+)/im;
const ARXIV_RE = /(?:arXiv\s*[：:]\s*|arxiv\.org\/(?:abs|pdf|html)\/)(\d{4}\.\d{4,5}(?:v\d+)?)/gi;
const ARXIV_DOI_RE = /10\.48550\/arxiv\.(\d{4}\.\d{4,5})/i;

function normalizeArxiv(id: string): string {
  return id.trim().toLowerCase().replace(/v\d+$/i, '');
}

function stripDoiTail(doi: string): string {
  return doi.trim().replace(/[)\]}>,.;:!?'"`~，。；：！？、“”‘’）》】」』]+$/g, '').toLowerCase();
}

export function collectIdentityKeys(markdown: string): string[] {
  if (!markdown) return [];
  const keys = new Set<string>();
  const withoutCode = markdown.replace(/```[\s\S]*?```/g, '').replace(/`[^`]*`/g, '');

  const doiLine = withoutCode.match(DOI_LINE_RE);
  if (doiLine?.[1]) keys.add(`doi:${stripDoiTail(doiLine[1])}`);

  let m: RegExpExecArray | null;
  ARXIV_RE.lastIndex = 0;
  while ((m = ARXIV_RE.exec(withoutCode)) !== null) {
    keys.add(`arxiv:${normalizeArxiv(m[1]!)}`);
  }
  const arxivDoi = withoutCode.match(ARXIV_DOI_RE);
  if (arxivDoi?.[1]) keys.add(`arxiv:${normalizeArxiv(arxivDoi[1])}`);

  return Array.from(keys);
}

export function findIdentifierCollisions(
  candidates: IdentityArticle[],
  existing: IdentityArticle[]
): IdentifierCollision[] {
  const existingByKey = new Map<string, string>();
  for (const article of existing) {
    for (const key of collectIdentityKeys(article.markdown)) {
      if (!existingByKey.has(key)) existingByKey.set(key, article.id);
    }
  }

  const collisions: IdentifierCollision[] = [];
  for (const candidate of candidates) {
    const shared = collectIdentityKeys(candidate.markdown).filter(key => {
      const owner = existingByKey.get(key);
      return Boolean(owner) && owner !== candidate.id;
    });
    if (shared.length === 0) continue;
    collisions.push({
      candidateId: candidate.id,
      existingId: existingByKey.get(shared[0]!)!,
      sharedKeys: shared,
    });
  }
  return collisions;
}
