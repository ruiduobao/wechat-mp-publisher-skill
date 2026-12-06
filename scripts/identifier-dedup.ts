export interface IdentityArticle {
  id: string;
  markdown: string;
}

export interface IdentifierCollision {
  candidateId: string;
  existingId: string;
  sharedKeys: string[];
}

const METADATA_HEADING = /^(?:论文(?:基本)?信息|原文(?:信息|链接)?|文章信息|文献信息|研究信息|相关信息|信息来源|来源信息|paper(?: information| details| metadata)?|article (?:information|details|metadata)|publication details)$/i;
const REFERENCE_HEADING = /^(?:参考(?:文献|资料)|引用(?:文献|资料)?|相关(?:文献|论文|工作)|references|bibliography|related (?:work|papers)|主要数据|数据(?:来源|集)|代码与数据|datasets?|data availability)(?:$|[ \t:：])/i;
const IDENTITY_FIELD = /^ {0,3}(?:(?:[-+*][ \t]+|>[ \t]*))*\*{0,2}(DOI|论文[ \t]*DOI|arXiv(?:[ \t]+(?:ID|编号))?|论文|原文|预印本|(?:论文|原文|预印本)(?:链接|地址))\*{0,2}[ \t]*[:：]\*{0,2}[ \t]*(.+)$/i;
const DOI = /^10\.\d{4,9}\/[-._;()/:a-z0-9]+$/i;
const ARXIV_ID = /^((?:\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*\/\d{7}))(?:v\d+)?$/i;

function identifierToken(value: string): string {
  // For a Markdown link the destination, rather than the displayed label, declares the identity.
  const destination = value.match(/^\[[^\]]*\]\(\s*(.+)$/)?.[1] ?? value;
  let token = destination.trimStart().replace(/^[<*`]+/, '').split(/[\s>，。；：！？、（）【】「」『』]+/, 1)[0]!;
  token = token.replace(/[*`\]>,.;:!?]+$/g, '');
  // A resolver URL in Markdown may have an unmatched closing parenthesis. A DOI suffix can also have balanced parentheses.
  while (token.endsWith(')') && token.split(')').length > token.split('(').length) {
    token = token.slice(0, -1).replace(/[,.;:!?]+$/g, '');
  }
  return token.toLowerCase();
}

function normalizeArxiv(value: string): string | undefined {
  return value.match(ARXIV_ID)?.[1];
}

export function collectIdentityKeys(markdown: string): string[] {
  let explicitDoi: string | undefined;
  let explicitArxiv: string | undefined;
  let linkedDoi: string | undefined;
  let linkedArxiv: string | undefined;
  let inMetadata = true;
  let excludedLevel: number | undefined;
  let fence: { marker: string; quoteDepth: number } | undefined;

  for (const line of markdown.replace(/^\uFEFF/, '').replace(/<!--[\s\S]*?(?:-->|$)/g, '').split(/\r?\n/)) {
    const quotePrefix = line.match(/^(?: {0,3}>[ \t]?)*/)?.[0] ?? '';
    const quoteDepth = quotePrefix.replace(/[^>]/g, '').length;
    const marker = line.slice(quotePrefix.length).match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence && quoteDepth < fence.quoteDepth) fence = undefined;
    if (fence) {
      if (quoteDepth === fence.quoteDepth && marker && marker[1]![0] === fence.marker[0] &&
          marker[1]!.length >= fence.marker.length && !marker[2]!.trim()) {
        fence = undefined;
      }
      continue;
    }
    if (marker) {
      fence = { marker: marker[1]!, quoteDepth };
      continue;
    }
    if (/^(?: {4}|\t)/.test(line)) continue;

    const heading = line.match(/^ {0,3}(#{1,6})[ \t]+(.+)$/);
    const sectionName = (heading?.[2] ?? line)
      .trim().replace(/[ \t]+#+$/, '').replace(/[*_]/g, '').replace(/^\d+[.、][ \t]*/, '').trim();
    if (heading) {
      const level = heading[1]!.length;
      if (excludedLevel !== undefined && level > excludedLevel) continue;
      excludedLevel = REFERENCE_HEADING.test(sectionName) ? level : undefined;
      inMetadata = level === 1 || METADATA_HEADING.test(sectionName.replace(/[:：]$/, '').trim());
      continue;
    }
    if (REFERENCE_HEADING.test(sectionName)) {
      excludedLevel ??= 7;
      inMetadata = false;
    }
    if (excludedLevel !== undefined || !inMetadata) continue;

    const field = line.match(IDENTITY_FIELD);
    if (!field) continue;
    const label = field[1]!.toLowerCase();
    const token = identifierToken(field[2]!);
    const doiUrl = token.match(/^https?:\/\/(?:dx\.)?doi\.org\/([^?#]+)(?:[?#].*)?$/);
    const arxivUrl = token.match(/^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf|html)\/([^?#]+)(?:[?#].*)?$/);

    if (label.endsWith('doi')) {
      const doi = doiUrl?.[1] ?? token;
      if (DOI.test(doi)) explicitDoi ??= doi;
    } else if (label.startsWith('arxiv')) {
      const arxiv = arxivUrl?.[1]?.replace(/\.pdf$/, '') ?? token;
      explicitArxiv ??= normalizeArxiv(arxiv.replace(/^arxiv:/, ''));
      const doi = doiUrl?.[1] ?? token;
      if (doi.startsWith('10.48550/arxiv.') && normalizeArxiv(doi.slice('10.48550/arxiv.'.length))) {
        linkedDoi ??= doi;
      }
    } else {
      if (doiUrl && DOI.test(doiUrl[1]!)) linkedDoi ??= doiUrl[1];
      if (arxivUrl) linkedArxiv ??= normalizeArxiv(arxivUrl[1]!.replace(/\.pdf$/, ''));
    }
  }

  const keys = new Set<string>();
  const doi = explicitDoi ?? linkedDoi;
  if (doi) keys.add(`doi:${doi}`);
  const arxivFromDoi = doi?.startsWith('10.48550/arxiv.') ? normalizeArxiv(doi.slice('10.48550/arxiv.'.length)) : undefined;
  const arxiv = arxivFromDoi ?? explicitArxiv ?? linkedArxiv;
  if (arxiv) keys.add(`arxiv:${arxiv}`);
  return [...keys];
}

export function findIdentifierCollisions(
  candidates: IdentityArticle[],
  existing: IdentityArticle[]
): IdentifierCollision[] {
  const candidateKeys = candidates.map(({ id, markdown }) => ({ id, keys: collectIdentityKeys(markdown) }));
  const ownersByKey = new Map<string, Set<string>>();
  for (const { id, keys } of [
    ...existing.map(({ id, markdown }) => ({ id, keys: collectIdentityKeys(markdown) })),
    ...candidateKeys,
  ]) {
    for (const key of keys) {
      const owners = ownersByKey.get(key) ?? new Set<string>();
      owners.add(id);
      ownersByKey.set(key, owners);
    }
  }

  const collisions: IdentifierCollision[] = [];
  for (const { id, keys } of candidateKeys) {
    const sharedByOwner = new Map<string, string[]>();
    for (const key of keys) {
      for (const owner of ownersByKey.get(key) ?? []) {
        if (owner === id) continue;
        const shared = sharedByOwner.get(owner) ?? [];
        shared.push(key);
        sharedByOwner.set(owner, shared);
      }
    }
    for (const [owner, sharedKeys] of sharedByOwner) {
      collisions.push({ candidateId: id, existingId: owner, sharedKeys });
    }
  }
  return collisions;
}
