/**
 * scripts/draft-quarantine.ts
 *
 * 不可打开草稿的隔离台账（2026-12-05 复盘 R7）：
 * 微信服务端对个别草稿返回 `系统错误(320003)`，编辑页永远拿不到 #title。
 * 每轮批量都重试同一篇会重复消耗 30s+ 并让每批都显示“失败 1 篇”，
 * 且容易诱发“另建替代稿”的错误处理。这里按 appmsgid 记录连续失败次数，
 * 达到阈值后隔离：后续批量自动跳过，只有显式 --id 或 --retry-quarantined 才重试。
 *
 * 台账只写私有目录（与 wechat-draft-history.json 同目录），
 * 首次运行允许文件缺失。已有台账损坏时阻止扫描和写入，保留原文件。
 */

import fs from 'node:fs';
import path from 'node:path';

export interface DraftQuarantineEntry {
  articleId: string;
  appmsgid: string;
  /** 连续“服务端不可打开”失败次数 */
  count: number;
  firstAt: string;
  lastAt: string;
  reason: string;
  quarantined: boolean;
}

export type DraftQuarantineMap = Record<string, DraftQuarantineEntry>;

export const DEFAULT_QUARANTINE_THRESHOLD = 2;

export function quarantineFilePath(historyFile: string): string {
  return path.join(path.dirname(historyFile), 'draft-quarantine.json');
}

export function loadDraftQuarantine(file: string): DraftQuarantineMap {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`隔离台账 JSON 损坏，请恢复私有备份: ${file}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`隔离台账格式非法: ${file}`);
  }
  for (const [id, entry] of Object.entries(parsed) as [string, DraftQuarantineEntry][]) {
    if (!entry || entry.articleId !== id || typeof entry.appmsgid !== 'string' || !entry.appmsgid ||
        !Number.isSafeInteger(entry.count) || entry.count < 1 || typeof entry.quarantined !== 'boolean' ||
        typeof entry.reason !== 'string' || typeof entry.firstAt !== 'string' || typeof entry.lastAt !== 'string') {
      throw new Error(`隔离台账含无效记录，请核对私有备份: ${file}`);
    }
  }
  return parsed as DraftQuarantineMap;
}

function writeAtomic(file: string, data: DraftQuarantineMap): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf-8');
  fs.renameSync(tmp, file);
}

export function recordUnopenableFailure(
  file: string,
  articleId: string,
  appmsgid: string,
  reason: string,
  threshold = DEFAULT_QUARANTINE_THRESHOLD
): DraftQuarantineEntry {
  if (!articleId || !appmsgid) throw new Error('记录不可打开草稿需要已确认的 articleId 和 appmsgid');
  const map = loadDraftQuarantine(file);
  const now = new Date().toISOString();
  const prev = map[articleId]?.appmsgid === appmsgid ? map[articleId] : undefined;
  const entry: DraftQuarantineEntry = {
    articleId,
    appmsgid,
    count: (prev?.count || 0) + 1,
    firstAt: prev?.firstAt || now,
    lastAt: now,
    reason: reason.slice(0, 300),
    quarantined: false,
  };
  entry.quarantined = entry.count >= threshold;
  map[articleId] = entry;
  writeAtomic(file, map);
  return entry;
}

export function clearDraftQuarantine(file: string, articleId: string): boolean {
  const map = loadDraftQuarantine(file);
  if (!map[articleId]) return false;
  delete map[articleId];
  writeAtomic(file, map);
  return true;
}

export function isDraftQuarantined(map: DraftQuarantineMap, articleId: string): boolean {
  return Boolean(map[articleId]?.quarantined);
}
