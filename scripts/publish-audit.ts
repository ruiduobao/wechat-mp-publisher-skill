/**
 * scripts/publish-audit.ts
 *
 * 发布前正文审计：只做纯文本检查，不读写磁盘、不依赖浏览器。
 *
 * 目的（2026-12-05 复盘 R8/R3）：
 * 1. 阻断把「内部核查说明 / 不发 / 只留底」等非发布段落带进草稿箱；
 * 2. 只对“统一页脚规范化不会命中”的写法告警，避免把会被自动修复的旧页脚
 *    误报成风险（同行写法、页脚不在文末 12 行内、缺推广行）。
 */

export interface PublishAuditResult {
  /** 命中即禁止发布，需先在私有 corrections 中处理 */
  blocking: string[];
  /** 允许发布但必须打印/记录的风险提示 */
  warnings: string[];
}

const INTERNAL_MARKERS: Array<{ re: RegExp; label: string }> = [
  { re: /^#{1,6}\s*核查说明/m, label: '文内出现「核查说明」标题' },
  { re: /（不发[，,、\s]*只留底）/u, label: '文内出现「（不发，只留底）」标记' },
  { re: /（以下不发|内部留底|仅内部留底）/u, label: '文内出现内部留底标记' },
];

const SOURCE_LINE_RE = /^本文素材来源：/u;
// 来源行里已经带推广语（含 www.ruiduobao.com 的各种历史变体）：引擎会自动拆行规范化，不算问题。
const SAME_LINE_PROMO_RE = /^本文素材来源：.*审核。.*(?:更多数据、教程与工具|ruiduobao\.com)/iu;
const PROMO_LINE_RE = /^更多数据、教程与工具/u;

export function auditArticleMarkdown(markdown: string): PublishAuditResult {
  const md = String(markdown || '').replace(/\r\n/g, '\n');
  const blocking: string[] = [];
  const warnings: string[] = [];

  for (const marker of INTERNAL_MARKERS) {
    if (marker.re.test(md)) blocking.push(`${marker.label}，属非发布内容`);
  }

  const lines = md.split('\n');
  let sourceIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (SOURCE_LINE_RE.test(lines[i].trim())) {
      sourceIdx = i;
      break;
    }
  }
  if (sourceIdx >= 0) {
    const withinFooterWindow = lines.length - sourceIdx <= 12;
    if (!withinFooterWindow) {
      warnings.push('「本文素材来源」不在文末 12 行内，统一页脚规范化不会生效');
    } else if (SAME_LINE_PROMO_RE.test(lines[sourceIdx] || '')) {
      // 2026-12-10 起引擎会自动拆行并规范化，同行写法不再算“修不了”，不再告警。
    } else {
      const promoIdx = lines.findIndex((l, i) => i > sourceIdx && i <= sourceIdx + 4 && PROMO_LINE_RE.test(l.trim()));
      if (promoIdx < 0) warnings.push('「本文素材来源」后 4 行内没有推广行，统一页脚不会补图');
    }
  }

  return { blocking, warnings };
}
