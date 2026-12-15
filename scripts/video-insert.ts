/**
 * scripts/video-insert.ts
 * 微信公众号编辑器视频插入（2026-12-15）：
 * - Markdown 中独立成行的 [[VIDEO: 相对路径 | 可选标题]] 由 article-content 转成 WECHATVIDPH_n；
 * - 本模块在正文注入与图片上传完成后，选中占位符，走编辑器「视频 → 上传视频」原生流程，
 *   经隐藏 input[type=file][accept*=video] 上传本地视频，等待转码/上传就绪后确认插入；
 * - 插入后删除锚点文本，并校验正文不再残留 WECHATVIDPH_ 占位符/锚点文本、视频数量与顺序位置。
 */

import path from 'node:path';
import { BODY_EDITOR_SELECTOR, evaluatePage, type EditorSession } from './editor-features.ts';
import { locatePlaceholderAndSetAnchor, type ContentVideoItem } from './article-content.ts';

export interface VideoInsertEvidence {
  inserted: number;
  expected: number;
}

export interface VideoInsertOptions {
  /** 单个视频上传/转码就绪的最长等待时间 */
  uploadTimeoutMs?: number;
  /** 等待视频文件 input 出现的时限 (默认 min(30s, uploadTimeoutMs)) */
  fileInputTimeoutMs?: number;
  /** 确认插入后等待视频节点出现的时限 (默认 min(90s, uploadTimeoutMs)) */
  insertTimeoutMs?: number;
  /** 轮询间隔 (毫秒) */
  pollIntervalMs?: number;
  /** 点击视频按钮后等待对话框就绪的时间 (毫秒) */
  dialogSettleMs?: number;
}

/** 视频节点选择器；嵌套包装（如 video_iframe 内再含 video/iframe）在计数时会做外层去重。 */
export const VIDEO_NODE_SELECTOR = 'video,iframe,mpvideo,[class*=video_iframe],[class*=mpvideo]';

/** 公众号未实名时统一提示文案（提前拦截，避免误报为找不到上传控件/超时） */
export const VIDEO_UNVERIFIED_MESSAGE =
  '[video-insert] 公众号尚未实名，微信平台禁止上传视频素材；完成实名后再重试';

export interface VideoPageSnapshot {
  count: number;
  positions: number[];
}

/** 生成页内视频快照表达式：logical 视频数量 + 每个视频前（排除视频自身文本）的归一化文本长度。 */
export function buildVideoSnapshotExpression(editorSelector = BODY_EDITOR_SELECTOR): string {
  return `(() => {
    const editor = document.querySelector(${JSON.stringify(editorSelector)});
    if (!editor) return { count: 0, positions: [] };
    const selector = ${JSON.stringify(VIDEO_NODE_SELECTOR)};
    const all = Array.from(editor.querySelectorAll(selector));
    const videos = all.filter(el => !all.some(other => other !== el && other.contains(el)));
    const normalizedLength = (s) => (s || '').replace(/[\\s\\u200B-\\u200D\\uFEFF]+/g, '').length;
    const positions = videos.map(video => {
      let length = 0;
      const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const parent = node.parentElement;
        if (parent && parent.closest && parent.closest(selector)) continue;
        const rel = video.compareDocumentPosition(node);
        if (rel & 2) length += normalizedLength(node.textContent);
      }
      return length;
    });
    return { count: videos.length, positions };
  })()`;
}

/**
 * 保存前后视频快照校验：
 * - 数量必须严格等于期望；
 * - 重开后每个视频仍须位于合法 DOM 顺序（positions 单调不减），且与保存前位置逐一致。
 */
export function verifyVideoPreservation(
  expectedCount: number,
  before: VideoPageSnapshot | null | undefined,
  after: VideoPageSnapshot | null | undefined
): { ok: boolean; reason?: string } {
  if (!after || typeof after.count !== 'number' || !Array.isArray(after.positions)) {
    return { ok: false, reason: '无法读取重开后的视频快照' };
  }
  if (after.count !== expectedCount) {
    return { ok: false, reason: `视频数量不匹配: 期望 ${expectedCount}, 重开后 ${after.count}` };
  }
  if (after.positions.length !== after.count) {
    return {
      ok: false,
      reason: `视频位置快照数量异常: count=${after.count}, positions=${after.positions.length}`,
    };
  }
  for (let i = 1; i < after.positions.length; i++) {
    if (after.positions[i]! < after.positions[i - 1]!) {
      return {
        ok: false,
        reason: `视频 DOM 顺序异常: positions=[${after.positions.join(', ')}]`,
      };
    }
  }
  if (before) {
    if (typeof before.count === 'number' && before.count !== expectedCount) {
      return { ok: false, reason: `保存前视频数量异常: 期望 ${expectedCount}, 保存前 ${before.count}` };
    }
    if (Array.isArray(before.positions)) {
      if (before.positions.length !== after.positions.length) {
        return {
          ok: false,
          reason: `保存前后视频数量不一致: 保存前 ${before.positions.length}, 重开 ${after.positions.length}`,
        };
      }
      for (let i = 0; i < after.positions.length; i++) {
        if (before.positions[i] !== after.positions[i]) {
          return {
            ok: false,
            reason: `第 ${i + 1} 个视频位置在保存/重开后发生变化: 保存前 ${before.positions[i]}, 重开 ${after.positions[i]}`,
          };
        }
      }
    }
  }
  return { ok: true };
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function toPositiveMs(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

async function dumpVideoDebug(session: EditorSession, stage: string): Promise<void> {
  if (process.env.WECHAT_DEBUG_VIDEO !== '1') return;
  const dump = await evaluatePage<any>(session, `(() => {
    const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
    const texts = Array.from(document.querySelectorAll('button,a,div,span,li,input'))
      .filter(visible)
      .map(el => (el.textContent || el.getAttribute('placeholder') || '').trim())
      .filter(Boolean);
    return {
      editorText: (document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)})?.innerText || '').slice(-300),
      fileInputs: Array.from(document.querySelectorAll('input[type=file]')).map(i => i.getAttribute('accept')),
      dialogs: Array.from(document.querySelectorAll('[class*=dialog],[class*=modal],[class*=pop]')).filter(visible)
        .map(el => (el.textContent || '').trim().slice(0, 200)).slice(0, 8),
      texts: [...new Set(texts)].slice(0, 80),
    };
  })()`).catch(err => ({ error: String(err?.message || err) }));
  console.error(`[video-debug:${stage}]`, JSON.stringify(dump));
}

/** 读取视频按钮提示框是否已出现（兼容「选择视频」及未实名提示框）。 */
async function hasVisibleVideoDialog(session: EditorSession): Promise<boolean> {
  const visible = await evaluatePage<boolean>(session, `(() => {
    const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
    const dialogs = Array.from(document.querySelectorAll('.weui-desktop-dialog,[class*=dialog],[class*=modal],[class*=pop],[role=dialog]')).filter(visible);
    return dialogs.some(el => {
      const text = el.textContent || '';
      return /选择视频|本地上传|上传视频|未实名|实名/.test(text);
    });
  })()`).catch(() => false);
  return Boolean(visible);
}

async function waitForVideoDialog(session: EditorSession, timeoutMs: number, pollIntervalMs: number): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  do {
    if (await hasVisibleVideoDialog(session)) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(Math.max(1, pollIntervalMs), remaining));
  } while (Date.now() < deadline);
  return false;
}

/** 读取 #js_editor_insertvideo 中心坐标，供 CDP Input.dispatchMouseEvent 真实鼠标点击。 */
async function getVideoButtonCenter(
  session: EditorSession
): Promise<{ found: boolean; x?: number; y?: number; width?: number; height?: number }> {
  const center = await evaluatePage<{ found: boolean; x?: number; y?: number; width?: number; height?: number } | null>(session, `(() => {
    const el = document.querySelector('#js_editor_insertvideo');
    if (!el) return { found: false };
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { found: true, x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
  })()`).catch(() => null);
  return center || { found: false };
}

async function dispatchVideoButtonMouseClick(
  session: EditorSession,
  coords: { x: number; y: number }
): Promise<boolean> {
  await session.cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: coords.x,
    y: coords.y,
    button: 'left',
    clickCount: 1,
  }, { sessionId: session.sessionId });
  await sleep(40);
  await session.cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: coords.x,
    y: coords.y,
    button: 'left',
    clickCount: 1,
  }, { sessionId: session.sessionId });
  return true;
}

async function domClickVideoButton(session: EditorSession): Promise<boolean> {
  const clicked = await evaluatePage<boolean>(session, `(() => {
    const el = document.querySelector('#js_editor_insertvideo');
    if (!el) return false;
    el.scrollIntoView({ block: 'center' });
    el.click();
    return true;
  })()`).catch(() => false);
  return Boolean(clicked);
}

export type VideoButtonClickResult = 'opened' | 'button-missing' | 'dialog-not-opened';

/**
 * 点击微信编辑器视频按钮并确认「选择视频」对话框出现：
 * - 优先 CDP Input.dispatchMouseEvent 真实鼠标点击按钮中心（el.click() 在编辑器刚加载时偶发不弹）；
 * - 对话框未出现时重试一次鼠标点击，仍失败再回退 el.click()；
 * - 每次点击后轮询确认对话框出现，避免把未打开误报为上传控件缺失。
 */
async function clickVideoButton(
  session: EditorSession,
  timeoutMs: number,
  pollIntervalMs: number
): Promise<VideoButtonClickResult> {
  const center = await getVideoButtonCenter(session);
  if (center.found) {
    const canMouseClick =
      Number.isFinite(Number(center.x)) &&
      Number.isFinite(Number(center.y)) &&
      Number(center.width) > 0 &&
      Number(center.height) > 0;
    if (canMouseClick) {
      const coords = { x: Number(center.x), y: Number(center.y) };
      for (let attempt = 0; attempt < 2; attempt++) {
        await dispatchVideoButtonMouseClick(session, coords);
        if (await waitForVideoDialog(session, timeoutMs, pollIntervalMs)) return 'opened';
      }
    }
    if (await domClickVideoButton(session)) {
      if (await waitForVideoDialog(session, timeoutMs, pollIntervalMs)) return 'opened';
    }
    return 'dialog-not-opened';
  }
  // 旧版工具栏兜底：按文本点击「视频」
  if (await clickText(session, ['视频'], true)) {
    if (await waitForVideoDialog(session, timeoutMs, pollIntervalMs)) return 'opened';
    return 'dialog-not-opened';
  }
  return 'button-missing';
}

/** 在页面上查找可见且文本精确匹配的点击目标；toolbarOnly 时限制在正文编辑器上方区域。 */
export async function clickText(session: EditorSession, labels: string[], toolbarOnly = false): Promise<boolean> {
  const clicked = await evaluatePage<boolean>(session, `(() => {
    const labels = ${JSON.stringify(labels)};
    const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
    const editorTop = editor ? editor.getBoundingClientRect().top : Infinity;
    const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && s.pointerEvents !== 'none'; };
    const controlOf = el => (el.closest && el.closest('button,[role=button],a')) || el;
    const isEnabled = el => {
      if (!el) return false;
      const control = controlOf(el);
      if (control.disabled === true) return false;
      if (control.getAttribute && control.getAttribute('aria-disabled') === 'true') return false;
      const cls = typeof control.className === 'string' ? control.className : (control.getAttribute && control.getAttribute('class')) || '';
      if (/(?:^|[\\s_-])disabled(?:$|[\\s_-])/i.test(cls)) return false;
      return true;
    };
    const isInteractive = el => {
      const tag = (el.tagName || '').toUpperCase();
      if (tag === 'BUTTON' || tag === 'A') return true;
      if (tag === 'INPUT' && String(el.type || '').toLowerCase() === 'button') return true;
      return !!(el.getAttribute && el.getAttribute('role') === 'button');
    };
    const textOf = el => (el.value || el.textContent || '').trim();
    const depthOf = el => {
      let depth = 0;
      let node = el;
      while (node && node.parentElement) { depth++; node = node.parentElement; }
      return depth;
    };
    const allInteractiveSameText = el => {
      if (!el.querySelector) return null;
      const children = Array.from(el.querySelectorAll('button,a,[role=button],input[type=button]'));
      return children.find(child => labels.includes(textOf(child))) || null;
    };
    const candidates = Array.from(document.querySelectorAll('button,a,[role=button],input[type=button],div,span,li'))
      .filter(el => labels.includes(textOf(el)) && visible(el) && isEnabled(el))
      .filter(el => !${toolbarOnly} || el.getBoundingClientRect().bottom <= editorTop + 8)
      .filter(el => isInteractive(el) || !allInteractiveSameText(el))
      .map(el => {
        const r = el.getBoundingClientRect();
        return {
          el,
          rank: isInteractive(el) ? 0 : 1,
          area: r.width * r.height,
          depth: depthOf(el),
          top: r.top,
        };
      })
      .sort((a, b) => a.rank - b.rank || a.area - b.area || b.depth - a.depth || a.top - b.top);
    const target = candidates[0] && candidates[0].el;
    if (!target) return false;
    target.scrollIntoView({ block: 'center' });
    target.click();
    return true;
  })()`).catch(() => false);
  return Boolean(clicked);
}

export type VideoDialogState = 'unverified' | 'failed' | 'uploading' | 'ready' | 'pending';

export interface VideoDialogSnapshot {
  text: string;
  confirmEnabled: number;
  hasPreview: boolean;
}

/**
 * 纯函数判定视频对话框状态：
 * - 未实名/上传失败/上传中优先拦截；
 * - 「插入视频」只是对话框标题，绝不作为上传完成信号（旧实现会误判 ready）；
 * - 只有已启用确认按钮且（明确成功文案 或 预览视频）才视为 ready。
 */
export function classifyVideoDialogSnapshot(snapshot: VideoDialogSnapshot | null | undefined): VideoDialogState {
  const text = String(snapshot?.text || '');
  if (/尚未实名|未实名|未完成实名/.test(text)) return 'unverified';
  if (/上传失败|上传出错|转码失败|视频格式不支持|文件过大|视频审核未通过|网络异常/.test(text)) return 'failed';
  if (/上传中|转码中|正在上传|正在转码|处理中|视频处理中|进度\s*\d+\s*%|\d+\s*%/.test(text)) return 'uploading';
  const confirmEnabled = Number(snapshot?.confirmEnabled) || 0;
  const hasPreview = Boolean(snapshot?.hasPreview);
  const successText = /上传成功|转码成功|上传完成|视频已上传/.test(text);
  if (confirmEnabled > 0 && (successText || hasPreview)) return 'ready';
  return 'pending';
}

/** 读取视频对话框当前状态；兼容直接返回状态字符串的极简 mock。 */
async function detectVideoDialogState(session: EditorSession): Promise<VideoDialogState> {
  const raw = await evaluatePage<any>(session, `(() => {
    const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
    const isEnabled = el => {
      if (!el) return false;
      const control = (el.closest && el.closest('button,[role=button],a')) || el;
      if (control.disabled === true) return false;
      if (control.getAttribute && control.getAttribute('aria-disabled') === 'true') return false;
      const cls = typeof control.className === 'string' ? control.className : (control.getAttribute && control.getAttribute('class')) || '';
      if (/(?:^|[\\s_-])disabled(?:$|[\\s_-])/i.test(cls)) return false;
      return true;
    };
    const dialogs = Array.from(document.querySelectorAll('[class*=dialog],[class*=modal],[class*=pop],[class*=toast],[class*=tips],[role=dialog]')).filter(visible);
    const text = dialogs.map(el => el.textContent || '').join('\\n');
    const confirm = Array.from(document.querySelectorAll('button,a,div,span'))
      .filter(el => visible(el) && ['确定', '插入'].includes((el.textContent || '').trim()) && isEnabled(el));
    const preview = dialogs.some(el => el.querySelector('video'));
    return { text, confirmEnabled: confirm.length, hasPreview: preview };
  })()`).catch(() => null);
  if (typeof raw === 'string') {
    const legacy = String(raw);
    if (legacy === 'unverified' || legacy === 'failed' || legacy === 'uploading' || legacy === 'ready') {
      return legacy;
    }
    return 'pending';
  }
  if (raw && typeof raw === 'object') {
    return classifyVideoDialogSnapshot({
      text: String(raw.text || ''),
      confirmEnabled: Number(raw.confirmEnabled) || 0,
      hasPreview: Boolean(raw.hasPreview),
    });
  }
  return 'pending';
}

interface VideoTargetInfo {
  targetId: string;
  type: string;
  url: string;
}

interface FileInputSelection {
  found: boolean;
  marker?: string;
  accept?: string;
  isNew?: boolean;
  inDialog?: boolean;
  frameFlag?: boolean;
  totalFileInputs?: number;
  crossOriginFrames?: number;
  entries?: Array<{ accept: string; isNew: boolean; inDialog: boolean; frameFlag: boolean }>;
}

/** 是否是视频上传新标签页 URL（实际为 mp.weixin.qq.com/cgi-bin/appmsg?t=media/videomsg_edit...）。 */
export function isVideoUploadPopupUrl(url: string): boolean {
  return /videomsg_edit/i.test(String(url || ''));
}

async function listPageTargets(session: EditorSession): Promise<VideoTargetInfo[]> {
  try {
    const res = await session.cdp.send<{ targetInfos?: VideoTargetInfo[] }>('Target.getTargets');
    const list = Array.isArray(res?.targetInfos) ? res.targetInfos : [];
    return list.map(t => ({ targetId: String(t.targetId || ''), type: String(t.type || ''), url: String(t.url || '') }));
  } catch {
    return [];
  }
}

/** 点击「本地上传」前记录已有 file input，供后续只认新增视频控件（避免误传图片 input）。 */
function buildMarkFileInputBaselineExpression(token: string): string {
  return `(() => {
    const token = ${JSON.stringify(token)};
    const docs = [document];
    for (const frame of Array.from(document.querySelectorAll('iframe'))) {
      try { if (frame.contentDocument) docs.push(frame.contentDocument); } catch {}
    }
    let count = 0;
    for (const doc of docs) {
      for (const el of Array.from(doc.querySelectorAll('input[type=file]'))) {
        try { el.__videoInsertBaseline = token; count++; } catch {}
      }
    }
    return { count };
  })()`;
}

async function markFileInputBaseline(session: EditorSession, token: string): Promise<number> {
  const res = await evaluatePage<{ count?: number } | null>(session, buildMarkFileInputBaselineExpression(token)).catch(() => null);
  return Number(res?.count) || 0;
}

function buildSelectVideoInputExpression(baselineToken: string): string {
  const marker = `vi_${baselineToken}`;
  return `(() => {
    const baselineToken = ${JSON.stringify(baselineToken)};
    const marker = ${JSON.stringify(marker)};
    const imageExt = /^\\.?(jpe?g|png|gif|webp|bmp|svg|ico|heic|avif)$/i;
    const isImageOnlyAccept = (accept) => {
      const tokens = String(accept || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
      if (!tokens.length) return false;
      return tokens.every(t => t.startsWith('image/') || (!t.includes('/') && imageExt.test(t)));
    };
    const isVideoAccept = (accept) => {
      const tokens = String(accept || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
      if (!tokens.length) return true;
      return tokens.some(t => t === '*' || t === '*/*' || t.startsWith('video/') ||
        /(mp4|mov|m4v|avi|mkv|webm|mpeg|mpg|3gp|wmv|flv|qt)/.test(t));
    };
    const docs = [];
    let crossOriginFrames = 0;
    docs.push({ doc: document, frameFlag: false });
    for (const frame of Array.from(document.querySelectorAll('iframe'))) {
      try {
        if (frame.contentDocument) docs.push({ doc: frame.contentDocument, frameFlag: true });
        else crossOriginFrames++;
      } catch { crossOriginFrames++; }
    }
    const inputs = [];
    for (const entry of docs) {
      for (const el of Array.from(entry.doc.querySelectorAll('input[type=file]'))) {
        inputs.push({ el, frameFlag: entry.frameFlag });
      }
    }
    const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
    const isDialogNode = node => {
      if (!node || node.nodeType !== 1) return false;
      const cls = typeof node.className === 'string' ? node.className : (node.getAttribute && node.getAttribute('class')) || '';
      return /dialog|modal|pop/i.test(cls) || !!(node.getAttribute && node.getAttribute('role') === 'dialog');
    };
    const hasDialogAncestor = el => {
      let p = el.parentElement;
      while (p) { if (isDialogNode(p)) return true; p = p.parentElement; }
      return false;
    };
    const candidates = [];
    const entries = [];
    for (const item of inputs) {
      const el = item.el;
      const accept = el.getAttribute('accept') || '';
      const isNew = el.__videoInsertBaseline !== baselineToken;
      const inDialog = hasDialogAncestor(el);
      const imageOnly = isImageOnlyAccept(accept);
      const videoCompatible = !imageOnly && isVideoAccept(accept);
      const explicitVideo = /video|mp4|mov|m4v|avi|mkv|webm|mpeg|mpg|3gp|wmv|flv/i.test(accept);
      entries.push({ accept, isNew, inDialog, frameFlag: item.frameFlag });
      if (imageOnly || !videoCompatible) continue;
      let score = -1;
      if (isNew && inDialog) score = 0;
      else if (isNew) score = 1;
      else if (inDialog) score = 2;
      else if (explicitVideo) score = 3;
      if (score < 0) continue;
      candidates.push({ el, accept, isNew, inDialog, frameFlag: item.frameFlag, score, explicitVideo, visible: visible(el) });
    }
    candidates.sort((a, b) =>
      a.score - b.score ||
      (Number(b.explicitVideo) - Number(a.explicitVideo)) ||
      (Number(b.visible) - Number(a.visible))
    );
    const chosen = candidates[0];
    if (!chosen) {
      return { found: false, totalFileInputs: inputs.length, crossOriginFrames, entries };
    }
    try { chosen.el.setAttribute('data-video-insert-target', marker); } catch {}
    return {
      found: true,
      marker,
      accept: chosen.accept,
      isNew: chosen.isNew,
      inDialog: chosen.inDialog,
      frameFlag: chosen.frameFlag,
      totalFileInputs: inputs.length,
      crossOriginFrames,
      entries,
    };
  })()`;
}

async function clearFileInputMarker(session: EditorSession, marker: string): Promise<void> {
  const expr = `(() => {
    const marker = ${JSON.stringify(marker)};
    const docs = [document];
    for (const frame of Array.from(document.querySelectorAll('iframe'))) {
      try { if (frame.contentDocument) docs.push(frame.contentDocument); } catch {}
    }
    for (const doc of docs) {
      for (const el of Array.from(doc.querySelectorAll('input[data-video-insert-target]'))) {
        if (el.getAttribute('data-video-insert-target') === marker) el.removeAttribute('data-video-insert-target');
      }
    }
    return true;
  })()`;
  await evaluatePage(session, expr).catch(() => {});
}

async function findFileInput(session: EditorSession, marker: string): Promise<number | null> {
  const doc = await session.cdp.send<{ root: { nodeId: number } }>('DOM.getDocument', { depth: -1, pierce: true }, { sessionId: session.sessionId });
  const selector = `input[data-video-insert-target="${marker}"]`;
  const node = await session.cdp.send<{ nodeId: number }>('DOM.querySelector', {
    nodeId: doc.root.nodeId,
    selector,
  }, { sessionId: session.sessionId }).catch(() => null);
  return node?.nodeId || null;
}

async function setFileViaObjectId(session: EditorSession, marker: string, file: string): Promise<boolean> {
  try {
    const res = await session.cdp.send<{ result?: { objectId?: string } }>('Runtime.evaluate', {
      expression: `(() => {
        const marker = ${JSON.stringify(marker)};
        const docs = [document];
        for (const frame of Array.from(document.querySelectorAll('iframe'))) {
          try { if (frame.contentDocument) docs.push(frame.contentDocument); } catch {}
        }
        for (const doc of docs) {
          const el = doc.querySelector('input[data-video-insert-target="' + marker + '"]');
          if (el) return el;
        }
        return null;
      })()`,
      returnByValue: false,
    }, { sessionId: session.sessionId });
    const objectId = res?.result?.objectId;
    if (!objectId) return false;
    await session.cdp.send('DOM.setFileInputFiles', { objectId, files: [file] }, { sessionId: session.sessionId });
    return true;
  } catch {
    return false;
  }
}

async function assignFileToMarkedInput(session: EditorSession, marker: string, file: string): Promise<boolean> {
  const nodeId = await findFileInput(session, marker);
  if (nodeId) {
    await session.cdp.send('DOM.setFileInputFiles', { nodeId, files: [file] }, { sessionId: session.sessionId });
    await clearFileInputMarker(session, marker).catch(() => {});
    return true;
  }
  const ok = await setFileViaObjectId(session, marker, file);
  if (ok) await clearFileInputMarker(session, marker).catch(() => {});
  return ok;
}

async function dumpFileInputDiagnostics(session: EditorSession): Promise<string> {
  const res = await evaluatePage<any>(session, `(() => {
    const docs = [document];
    for (const frame of Array.from(document.querySelectorAll('iframe'))) {
      try { if (frame.contentDocument) docs.push(frame.contentDocument); } catch {}
    }
    const inputs = [];
    for (const doc of docs) {
      for (const el of Array.from(doc.querySelectorAll('input[type=file]'))) {
        inputs.push({ accept: el.getAttribute('accept') || '', marker: el.getAttribute('data-video-insert-target') || '', baseline: !!el.__videoInsertBaseline });
      }
    }
    return { inputs, frameCount: document.querySelectorAll('iframe').length };
  })()`).catch(() => null);
  return res ? JSON.stringify(res) : '';
}

interface VideoUploadTargetResult {
  mode: 'inline' | 'popup';
  target?: VideoTargetInfo;
}

/**
 * 点击「本地上传」后：
 * - 优先等待新增的 videomsg_edit 视频上传标签页（真实流程，仅认点击前不存在的新 target）；
 * - 兼容主页面内新出现隐藏视频 input 的旧流程（排除原有图片 input，只认新增/视频口径 input）；
 * - 同时保留未实名/上传失败检测与清晰诊断。
 */
async function setVideoFile(
  session: EditorSession,
  file: string,
  timeoutMs: number,
  pollIntervalMs: number,
  baselineToken: string,
  beforeTargetIds: Set<string>
): Promise<VideoUploadTargetResult> {
  const deadline = Date.now() + timeoutMs;
  let lastDiagnostic: FileInputSelection | null = null;
  let newOtherTargets: string[] = [];

  const checkState = async (): Promise<void> => {
    const state = await detectVideoDialogState(session);
    if (state === 'unverified') {
      await dumpVideoDebug(session, 'account-unverified');
      throw new Error(VIDEO_UNVERIFIED_MESSAGE);
    }
    if (state === 'failed') {
      await dumpVideoDebug(session, 'upload-failed');
      throw new Error('[video-insert] 视频上传失败或被平台拒绝（格式/大小/转码）');
    }
  };

  do {
    const targets = await listPageTargets(session);
    const newPopup = targets.find(t => t.type === 'page' && !beforeTargetIds.has(t.targetId) && isVideoUploadPopupUrl(t.url));
    if (newPopup) return { mode: 'popup', target: newPopup };
    newOtherTargets = targets
      .filter(t => !beforeTargetIds.has(t.targetId))
      .map(t => `${t.targetId}:${t.url}`);

    const selection = await evaluatePage<FileInputSelection | null>(session, buildSelectVideoInputExpression(baselineToken)).catch(() => null);
    if (selection) {
      lastDiagnostic = selection;
      if (selection.found && selection.marker) {
        const assigned = await assignFileToMarkedInput(session, selection.marker, file);
        if (assigned) return { mode: 'inline' };
      }
    }

    await checkState();
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(Math.max(1, pollIntervalMs), remaining));
  } while (Date.now() < deadline);

  await checkState();
  await dumpVideoDebug(session, 'file-input-missing');
  const diagParts: string[] = [];
  if (lastDiagnostic) {
    diagParts.push(`页面 file input: ${JSON.stringify({
      total: lastDiagnostic.totalFileInputs,
      crossOriginFrames: lastDiagnostic.crossOriginFrames,
      entries: lastDiagnostic.entries,
    })}`);
  } else {
    const extra = await dumpFileInputDiagnostics(session);
    if (extra) diagParts.push(`页面 file input: ${extra}`);
  }
  if (newOtherTargets.length) diagParts.push(`新增但非 videomsg_edit 标签页: ${newOtherTargets.join(', ')}`);
  const diagSuffix = diagParts.length ? `；诊断: ${diagParts.join('; ')}` : '';
  throw new Error(
    `[video-insert] 未找到视频上传的 input[type=file] 控件 (等待 ${timeoutMs}ms，未发现新增 videomsg_edit 上传标签页或页面内新增视频 input)${diagSuffix}`
  );
}

// ---------------------------------------------------------------------------
// 视频上传新标签页（videomsg_edit）状态机
// ---------------------------------------------------------------------------

export interface VideoPopupSnapshot {
  text: string;
  saveEnabled: number;
  hasPreview: boolean;
  url?: string;
}

/**
 * 纯函数判定 videomsg_edit 新标签页上传状态：
 * - 未实名/上传失败优先拦截；
 * - 任何上传/转码/百分比/剩余时间文案一律视为未完成，绝不把上传中误判 ready；
 * - 仅在已启用的保存按钮存在且出现成功文案/视频预览时判定 ready。
 */
export function classifyVideoPopupSnapshot(snapshot: VideoPopupSnapshot | null | undefined): VideoDialogState {
  const text = String(snapshot?.text || '');
  if (/尚未实名|未实名|未完成实名/.test(text)) return 'unverified';
  if (/上传失败|上传出错|转码失败|视频格式不支持|文件过大|视频审核未通过|网络异常/.test(text)) return 'failed';
  if (/上传中|正在上传|转码中|正在转码|处理中|视频处理中|剩余时间|\d+\s*%/.test(text)) return 'uploading';
  const saveEnabled = Number(snapshot?.saveEnabled) || 0;
  const hasPreview = Boolean(snapshot?.hasPreview);
  // 注意：表单说明「视频上传完成后可设置封面图」含“上传完成”但不是成功信号，必须排除“完成后”。
  const successText = /视频上传成功|上传成功|转码成功|上传完成(?!后)|视频已上传/.test(text);
  // 真实页面上传成功后「保存」仍可能因标题/封面/协议未填而处于 disabled；
  // 因此只要出现明确成功文案并已有视频预览，即可进入后续填写步骤，不能等保存按钮先可用。
  if (successText && (hasPreview || saveEnabled > 0)) return 'ready';
  if (hasPreview && saveEnabled > 0) return 'ready';
  return 'pending';
}

function buildPopupSnapshotExpression(): string {
  return `(() => {
    const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
    const controlOf = el => (el.closest && el.closest('button,[role=button],a')) || el;
    const isEnabled = el => {
      if (!el) return false;
      const control = controlOf(el);
      if (control.disabled === true) return false;
      if (control.getAttribute && control.getAttribute('aria-disabled') === 'true') return false;
      const cls = typeof control.className === 'string' ? control.className : (control.getAttribute && control.getAttribute('class')) || '';
      if (/(?:^|[\\s_-])disabled(?:$|[\\s_-])/i.test(cls)) return false;
      return true;
    };
    const text = (document.body && (document.body.innerText || document.body.textContent) || '').slice(0, 12000);
    const saveBtns = Array.from(document.querySelectorAll('button,a,[role=button],input[type=button]'))
      .filter(el => visible(el) && (el.value || el.textContent || '').trim() === '保存' && isEnabled(el));
    const videos = Array.from(document.querySelectorAll('video')).filter(v => {
      if (!v) return false;
      const r = v.getBoundingClientRect();
      return (r.width > 0 && r.height > 0) || v.readyState > 0 || !!(v.currentSrc || v.src);
    });
    return {
      text,
      saveEnabled: saveBtns.length,
      hasPreview: videos.length > 0,
      url: location.href || '',
    };
  })()`;
}

const popupDebugState = new Map<string, string>();

async function detectVideoPopupState(session: EditorSession): Promise<VideoDialogState> {
  const snap = await evaluatePage<VideoPopupSnapshot | null>(session, buildPopupSnapshotExpression()).catch(() => null);
  if (!snap) {
    if (process.env.WECHAT_DEBUG_VIDEO === '1') console.log('[video-state] evaluate-failed (pending)');
    return 'pending';
  }
  const state = classifyVideoPopupSnapshot(snap);
  if (process.env.WECHAT_DEBUG_VIDEO === '1') {
    const text = String(snap.text || '');
    const pct = (text.match(/.{0,16}\d+\s*%.{0,16}/) || [])[0] || '';
    const summary = `${state} len=${text.length} text=${JSON.stringify(text.slice(-260))} save=${snap.saveEnabled} preview=${snap.hasPreview}`;
    const key = `${session.sessionId}|${summary}`;
    if (popupDebugState.get(session.sessionId) !== summary) {
      popupDebugState.set(session.sessionId, summary);
      console.log(`[video-state] ${summary}`);
    }
  }
  return state;
}

/** 等待并设置 popup 新标签页内的视频 input，支持 accept=video/*、name=vid、title=上传视频 或新增非图片 input。 */
async function setPopupVideoFile(
  popupSession: EditorSession,
  file: string,
  timeoutMs: number,
  pollIntervalMs: number
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const baselineToken = `popup_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  let lastDiagnostic: FileInputSelection | null = null;
  do {
    const selection = await evaluatePage<FileInputSelection | null>(
      popupSession,
      buildSelectVideoInputExpression(baselineToken)
    ).catch(() => null);
    if (selection) {
      lastDiagnostic = selection;
      if (selection.found && selection.marker) {
        const assigned = await assignFileToMarkedInput(popupSession, selection.marker, file);
        if (assigned) return;
      }
    }
    const state = await detectVideoPopupState(popupSession);
    if (state === 'unverified') {
      await dumpVideoDebug(popupSession, 'account-unverified');
      throw new Error(VIDEO_UNVERIFIED_MESSAGE);
    }
    if (state === 'failed') {
      await dumpVideoDebug(popupSession, 'upload-failed');
      throw new Error('[video-insert] 视频上传失败或被平台拒绝（格式/大小/转码）');
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(Math.max(1, pollIntervalMs), remaining));
  } while (Date.now() < deadline);
  const finalState = await detectVideoPopupState(popupSession);
  if (finalState === 'unverified') throw new Error(VIDEO_UNVERIFIED_MESSAGE);
  if (finalState === 'failed') throw new Error('[video-insert] 视频上传失败或被平台拒绝（格式/大小/转码）');
  await dumpVideoDebug(popupSession, 'popup-file-input-missing');
  throw new Error(
    `[video-insert] 视频上传新标签页未找到 input[type=file] 控件 (等待 ${timeoutMs}ms)` +
      (lastDiagnostic ? `；诊断: ${JSON.stringify({ entries: lastDiagnostic.entries })}` : '')
  );
}

async function waitForPopupUploadReady(popupSession: EditorSession, timeoutMs: number, pollIntervalMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await detectVideoPopupState(popupSession);
    if (state === 'unverified') {
      await dumpVideoDebug(popupSession, 'account-unverified');
      throw new Error(VIDEO_UNVERIFIED_MESSAGE);
    }
    if (state === 'failed') {
      await dumpVideoDebug(popupSession, 'upload-failed');
      throw new Error('[video-insert] 视频上传失败或被平台拒绝（格式/大小/转码）');
    }
    if (state === 'ready') return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(Math.max(1, pollIntervalMs), remaining));
  }
  await dumpVideoDebug(popupSession, 'popup-upload-timeout');
  throw new Error(`[video-insert] 视频上传/转码在等待时限内未就绪 (${timeoutMs}ms)`);
}

async function fillPopupTitle(popupSession: EditorSession, title: string): Promise<boolean> {
  const filled = await evaluatePage<boolean>(popupSession, `(() => {
    const visible = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const inputs = Array.from(document.querySelectorAll('input[name="title"],input[placeholder*="标题"],input[title*="标题"]'))
      .filter(el => el && (el.type || '').toLowerCase() !== 'hidden' && (visible(el) || el.name === 'title'));
    const target = inputs.find(el => el.name === 'title') || inputs[0];
    if (!target) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(target, ${JSON.stringify(title)});
    target.dispatchEvent(new Event('input', { bubbles: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
    target.dispatchEvent(new Event('blur', { bubbles: true }));
    return target.value === ${JSON.stringify(title)};
  })()`).catch(() => false);
  return Boolean(filled);
}

async function selectPopupCover(
  popupSession: EditorSession,
  timeoutMs: number,
  pollIntervalMs: number
): Promise<'covered'> {
  const clickCoverExpr = `(() => {
    const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
    // 只认真正的推荐封面缩略图，绝不点击空的「从图片库选择」占位项；缩略图可能晚于成功文案渲染，需轮询等待。
    const img = Array.from(document.querySelectorAll('.cover__options__item img.cover__options__item__image, .cover__options__item img'))
      .filter(visible)
      .find(el => !(el.closest && el.closest('.cover__options__item_empty')));
    if (!img) return { found: false, clicked: false };
    if (img.scrollIntoView) img.scrollIntoView({ block: 'center' });
    if (typeof img.click === 'function') img.click();
    return { found: true, clicked: true };
  })()`;
  const optionsDeadline = Date.now() + Math.min(20_000, timeoutMs);
  let optionsFound = false;
  while (Date.now() < optionsDeadline) {
    const res = await evaluatePage<{ found: boolean; clicked: boolean } | null>(popupSession, clickCoverExpr).catch(() => null);
    if (res?.found) {
      optionsFound = true;
      if (!res.clicked) throw new Error('[video-insert] 推荐封面选项无法点击');
      if (process.env.WECHAT_DEBUG_VIDEO === '1') console.log('[video-flow] cover-option-clicked');
      break;
    }
    const remaining = optionsDeadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(Math.max(1, pollIntervalMs), remaining));
  }
  if (!optionsFound) {
    await dumpVideoDebug(popupSession, 'popup-cover-missing');
    throw new Error('[video-insert] 视频上传成功后未发现推荐封面选项，封面为保存必需步骤，无法继续保存');
  }

  const confirmDeadline = Date.now() + Math.min(25_000, timeoutMs);
  let lastReclickAt = Date.now();
  let doneClicked = false;
  const dialogExpr = `(() => {
    const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
    const dialogs = Array.from(document.querySelectorAll('.image-edit-dialog,[class*=image-edit],[class*=dialog],[class*=modal],[role=dialog]')).filter(visible);
    const dlg = dialogs.find(el => {
      const cls = typeof el.className === 'string' ? el.className : '';
      const text = el.textContent || '';
      return /image-edit/.test(cls) || /编辑封面|编辑图片/.test(text);
    });
    const bodyText = (document.body && (document.body.innerText || document.body.textContent)) || '';
    if (!dlg) return { done: false, dialogOpen: false, coveredText: /编辑图片|重新选择/.test(bodyText) };
    const btns = Array.from(dlg.querySelectorAll('button,a,[role=button],input[type=button]')).filter(visible);
    const btn = btns.find(el => ['完成', '确认', '确定'].includes((el.value || el.textContent || '').trim()))
      || btns.find(el => el.classList && el.classList.contains('weui-desktop-btn_primary'));
    if (!btn) return { done: false, dialogOpen: true, coveredText: /编辑图片|重新选择/.test(bodyText) };
    if (btn.scrollIntoView) btn.scrollIntoView({ block: 'center' });
    btn.click();
    return { done: true, dialogOpen: true, coveredText: /编辑图片|重新选择/.test(bodyText) };
  })()`;
  while (Date.now() < confirmDeadline) {
    const res = await evaluatePage<{ done: boolean; dialogOpen: boolean; coveredText?: boolean; doneX?: number; doneY?: number } | null>(popupSession, dialogExpr).catch((err) => { if (process.env.WECHAT_DEBUG_VIDEO === '1') console.log('[video-flow] cover-expr-error', String((err as any)?.message || err).slice(0, 300)); return null; });
    if (process.env.WECHAT_DEBUG_VIDEO === '1') console.log('[video-flow] cover-res', JSON.stringify(res));
    if (res?.done) {
      doneClicked = true;
      if (process.env.WECHAT_DEBUG_VIDEO === '1') console.log('[video-flow] cover-done-clicked');
      const waitLeft = confirmDeadline - Date.now();
      if (waitLeft > 0) await sleep(Math.min(Math.max(20, pollIntervalMs), 200, waitLeft));
      continue;
    }
    if (doneClicked && !res?.dialogOpen) return 'covered';
    if (!res?.dialogOpen && res?.coveredText) return 'covered';
    // 若点击封面后编辑弹窗迟迟未出现，重新点一次真实缩略图（应对首点发生在渲染/事件绑定前的竞态）。
    if (!res?.dialogOpen && Date.now() - lastReclickAt >= 2500) {
      lastReclickAt = Date.now();
      if (process.env.WECHAT_DEBUG_VIDEO === '1') console.log('[video-flow] cover-reclick (dialog not open)');
      const reclick = await evaluatePage<{ found: boolean; clicked: boolean } | null>(popupSession, clickCoverExpr).catch(() => null);
      if (reclick?.found) await sleep(400);
    }
    const remaining = confirmDeadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(Math.max(1, pollIntervalMs), remaining));
  }
  await dumpVideoDebug(popupSession, 'popup-cover-missing');
  throw new Error('[video-insert] 视频封面编辑对话框未找到可用的「完成」按钮');
}

async function ensureVideoAgreementChecked(popupSession: EditorSession): Promise<'already' | 'checked'> {
  const expr = `(() => {
    const agreementTextRe = /公众平台视频上传服务规则|视频上传服务规则|我已阅读并同意/;
    const checkboxes = Array.from(document.querySelectorAll('input.weui-desktop-form__checkbox,input[type=checkbox]'));
    const labels = Array.from(document.querySelectorAll('label.weui-desktop-form__check-label,label'));
    const labelFor = cb => (cb && (cb.closest('label') || (cb.id && document.querySelector('label[for="' + cb.id + '"]')) || cb.parentElement)) || null;
    let cb = checkboxes.find(c => {
      const label = labelFor(c);
      return label && agreementTextRe.test(label.textContent || '');
    });
    let label = cb ? labelFor(cb) : labels.find(l => agreementTextRe.test(l.textContent || ''));
    if (!cb && label) {
      cb = label.querySelector('input[type=checkbox]') || (label.getAttribute('for') && document.getElementById(label.getAttribute('for'))) || null;
    }
    if (!cb && !label) {
      const textFound = agreementTextRe.test((document.body && (document.body.innerText || document.body.textContent)) || '');
      return { found: false, checked: false, clicked: false, textFound };
    }
    const isChecked = () => !!(cb && cb.checked);
    if (isChecked()) return { found: true, checked: true, clicked: false, textFound: true };
    const clickTarget = label || cb;
    if (clickTarget && typeof clickTarget.click === 'function') clickTarget.click();
    let checked = isChecked();
    if (!checked && cb && typeof cb.click === 'function') { cb.click(); checked = isChecked(); }
    return { found: true, checked, clicked: true, textFound: true };
  })()`;
  const res = await evaluatePage<{ found: boolean; checked: boolean; clicked: boolean; textFound: boolean }>(popupSession, expr).catch(() => null);
  if (!res || !res.found) {
    await dumpVideoDebug(popupSession, 'popup-agreement-missing');
    if (res?.textFound) {
      throw new Error('[video-insert] 视频上传页未找到《公众平台视频上传服务规则》勾选项');
    }
    throw new Error('[video-insert] 视频上传页未发现《公众平台视频上传服务规则》协议勾选项，无法勾选同意协议');
  }
  if (res.checked) return res.clicked ? 'checked' : 'already';

  // 兜底：标签点击未生效时用真实鼠标点击协议 checkbox / label 中心
  const center = await evaluatePage<{ x: number; y: number } | null>(popupSession, `(() => {
    const agreementTextRe = /公众平台视频上传服务规则|视频上传服务规则|我已阅读并同意/;
    const labels = Array.from(document.querySelectorAll('label.weui-desktop-form__check-label,label'));
    const label = labels.find(l => agreementTextRe.test(l.textContent || ''));
    const cb = (label && label.querySelector('input[type=checkbox]')) || document.querySelector('input.weui-desktop-form__checkbox,input[type=checkbox]');
    const target = label || cb;
    if (!target) return null;
    target.scrollIntoView && target.scrollIntoView({ block: 'center' });
    const r = target.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return null;
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`).catch(() => null);
  if (center) {
    await popupSession.cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: center.x, y: center.y, button: 'left', clickCount: 1,
    }, { sessionId: popupSession.sessionId }).catch(() => {});
    await sleep(40);
    await popupSession.cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: center.x, y: center.y, button: 'left', clickCount: 1,
    }, { sessionId: popupSession.sessionId }).catch(() => {});
    await sleep(100);
  }
  const verify = await evaluatePage<{ found: boolean; checked: boolean }>(popupSession, `(() => {
    const agreementTextRe = /公众平台视频上传服务规则|视频上传服务规则|我已阅读并同意/;
    const checkboxes = Array.from(document.querySelectorAll('input.weui-desktop-form__checkbox,input[type=checkbox]'));
    const cb = checkboxes.find(c => {
      const label = c.closest('label') || (c.id && document.querySelector('label[for="' + c.id + '"]')) || c.parentElement;
      return (label && agreementTextRe.test(label.textContent || '')) || document.querySelectorAll('input[type=checkbox]').length === 1;
    });
    return { found: !!cb, checked: !!(cb && cb.checked) };
  })()`).catch(() => null);
  if (verify?.checked) return 'checked';
  throw new Error('[video-insert] 视频上传页未能勾选《公众平台视频上传服务规则》协议');
}

async function clickPopupSaveButton(popupSession: EditorSession): Promise<boolean> {
  const clicked = await evaluatePage<boolean>(popupSession, `(() => {
    const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && s.pointerEvents !== 'none'; };
    const controlOf = el => (el.closest && el.closest('button,[role=button],a')) || el;
    const isEnabled = el => {
      if (!el) return false;
      const control = controlOf(el);
      if (control.disabled === true) return false;
      if (control.getAttribute && control.getAttribute('aria-disabled') === 'true') return false;
      const cls = typeof control.className === 'string' ? control.className : (control.getAttribute && control.getAttribute('class')) || '';
      if (/(?:^|[\\s_-])disabled(?:$|[\\s_-])/i.test(cls)) return false;
      return true;
    };
    const isInteractive = el => {
      const tag = (el.tagName || '').toUpperCase();
      return tag === 'BUTTON' || tag === 'A' || !!(el.getAttribute && el.getAttribute('role') === 'button');
    };
    const textOf = el => (el.value || el.textContent || '').trim();
    const candidates = Array.from(document.querySelectorAll('button,a,[role=button],input[type=button]'))
      .filter(el => textOf(el) === '保存' && !textOf(el).includes('发表') && visible(el) && isEnabled(el))
      .map(el => {
        const r = el.getBoundingClientRect();
        const cls = typeof el.className === 'string' ? el.className : '';
        return { el, rank: isInteractive(el) ? 0 : 1, primary: /primary/.test(cls) ? 0 : 1, area: r.width * r.height };
      })
      .sort((a, b) => a.rank - b.rank || a.primary - b.primary || a.area - b.area);
    const target = candidates[0] && candidates[0].el;
    if (!target) return false;
    if (target.scrollIntoView) target.scrollIntoView({ block: 'center' });
    target.click();
    return true;
  })()`).catch(() => false);
  return Boolean(clicked);
}

/** 点击「保存」后出现「提交视频」确认框时，只点「继续提交」，绝不点「保存并发表」等按钮。 */
async function clickContinueSubmit(popupSession: EditorSession, timeoutMs: number, pollIntervalMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await evaluatePage<{ clicked: boolean; dialogVisible: boolean; atList: boolean }>(popupSession, `(() => {
      const href = location.href || '';
      const atList = /[?&]action=list_video\\b/i.test(href);
      const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
      const controlOf = el => (el.closest && el.closest('button,[role=button],a')) || el;
      const isEnabled = el => {
        if (!el) return false;
        const control = controlOf(el);
        if (control.disabled === true) return false;
        if (control.getAttribute && control.getAttribute('aria-disabled') === 'true') return false;
        const cls = typeof control.className === 'string' ? control.className : (control.getAttribute && control.getAttribute('class')) || '';
        if (/(?:^|[\\s_-])disabled(?:$|[\\s_-])/i.test(cls)) return false;
        return true;
      };
      const dialogs = Array.from(document.querySelectorAll('.weui-desktop-dialog,[class*=dialog],[class*=modal],[class*=pop],[role=dialog]')).filter(visible);
      const confirmDialog = dialogs.find(el => (el.textContent || '').includes('提交视频'));
      const dialogVisible = !!confirmDialog;
      const scope = confirmDialog || document;
      const btns = Array.from(scope.querySelectorAll('button,a,[role=button],input[type=button]')).filter(visible);
      const target = btns.find(el => (el.value || el.textContent || '').trim() === '继续提交' && isEnabled(el));
      if (!target) return { clicked: false, dialogVisible, atList };
      if (target.scrollIntoView) target.scrollIntoView({ block: 'center' });
      target.click();
      return { clicked: true, dialogVisible, atList };
    })()`).catch(() => null);
    if (res?.clicked) return;
    // 部分情况（如页面未触发「提交视频」确认框时）点击保存后会直接跳转素材列表；此时已提交成功，无需再点继续提交。
    if (res?.atList) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(Math.max(1, pollIntervalMs), remaining));
  }
  await dumpVideoDebug(popupSession, 'confirm-submit-missing');
  const tailText = await evaluatePage<string>(popupSession, `(document.body && (document.body.innerText || document.body.textContent) || '').replace(/\s+/g, ' ').slice(0, 700)`).catch(() => '');
  const titleNow = await readPopupTitleValue(popupSession).catch(() => '');
  throw new Error(`[video-insert] 点击「保存」后未出现「提交视频」确认框/素材列表页，或没有可用的「继续提交」按钮；标题=${JSON.stringify(titleNow)}；页面=${tailText}`);
}

export interface VideoListStatusResult {
  status: 'ready' | 'pending' | 'failed' | 'missing';
  detail?: string;
}

/** 纯函数解析视频素材库列表页：必须明确显示「已通过」才算可插入，转码/审核中继续等待。 */
export function classifyVideoListStatus(text: string, expectedNames: string[]): VideoListStatusResult {
  const normalize = (value: unknown) => String(value || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  const raw = String(text || '');
  // 微信素材列表页用不换行空格(&nbsp;)渲染标题，必须先归一化空白再做标题匹配。
  const names = expectedNames.map(n => normalize(n).toLowerCase()).filter(Boolean);
  if (!raw.trim()) return { status: 'missing', detail: '页面文本为空' };
  const lines = raw.split(/\r?\n/).map(l => normalize(l)).filter(Boolean);
  let lineIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    const lineLower = lines[i]!.toLowerCase();
    if (names.some(n => lineLower.includes(n))) { lineIndex = i; break; }
  }
  if (lineIndex < 0) return { status: 'missing', detail: '列表中未找到目标视频标题' };
  const lineText = lines[lineIndex]!;
  const hasAnyStatus = (t: string) =>
    /转码失败|审核未通过|审核失败|未通过|已拒绝|违规|无法上传|上传失败|转码中|审核中|处理中|排队中|上传中|等待转码|待审核|已通过|审核通过|转码完成/.test(t);
  const windowText = hasAnyStatus(lineText)
    ? lineText
    : lines.slice(lineIndex, Math.min(lines.length, lineIndex + 3)).join(' ');
  const detail = windowText.slice(0, 240);
  if (/转码失败|审核未通过|审核失败|未通过|已拒绝|违规|无法上传|上传失败/.test(windowText)) {
    return { status: 'failed', detail };
  }
  if (/转码中|审核中|处理中|排队中|上传中|等待转码|待审核/.test(windowText)) {
    return { status: 'pending', detail };
  }
  if (/已通过|审核通过|转码完成/.test(windowText)) {
    return { status: 'ready', detail };
  }
  return { status: 'pending', detail };
}

async function resolveExpectedVideoNames(item: ContentVideoItem, popupTitleValue?: string): Promise<string[]> {
  const names = new Set<string>();
  if (item.title) names.add(item.title.trim());
  if (popupTitleValue) names.add(popupTitleValue.trim());
  const base = path.basename(item.localPath);
  const stem = path.parse(item.localPath).name;
  if (base) names.add(base);
  if (stem) names.add(stem);
  return Array.from(names).filter(Boolean);
}

async function readPopupTitleValue(popupSession: EditorSession): Promise<string> {
  const value = await evaluatePage<string | null>(popupSession, `(() => {
    const el = document.querySelector('input[name="title"],input[placeholder*="标题"],input[title*="标题"]');
    return el && typeof el.value === 'string' ? el.value.trim() : null;
  })()`).catch(() => null);
  return value || '';
}

export function isVideoUploadListUrl(url: string): boolean {
  return /action=list_video/i.test(String(url || ''));
}

function hasVideoListTextEvidence(text: string, expectedNames: string[]): boolean {
  const lower = String(text || '').toLowerCase();
  const hasName = expectedNames.some(n => n && lower.includes(String(n).trim().toLowerCase()));
  if (!hasName) return false;
  return /转码中|已通过|审核中|审核未通过|审核失败|转码失败|排队中|等待转码/.test(text);
}

async function waitForPopupVideoListReady(
  popupSession: EditorSession,
  session: EditorSession,
  popupTargetId: string,
  expectedNames: string[],
  timeoutMs: number,
  pollIntervalMs: number
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const reloadIntervalMs = Math.max(200, Math.min(3000, pollIntervalMs * 20));
  let lastStatus: VideoListStatusResult = { status: 'missing', detail: '尚未读取到视频素材列表页' };
  let lastUrl = '';
  let listEnteredAt = 0;
  let lastReloadAt = 0;
  let reloadErrors = 0;

  while (Date.now() < deadline) {
    const targets = await listPageTargets(session);
    const target = targets.find(t => t.targetId === popupTargetId);
    if (!target) {
      // 新标签页可能在提交后自动关闭；此时回到原编辑器选择素材，由原页选择流程确认
      return;
    }
    const snap = await evaluatePage<{ url?: string; text?: string } | null>(popupSession, `(() => ({
      videoListSnapshot: true,
      url: location.href || '',
      text: (document.body && (document.body.innerText || document.body.textContent) || '').slice(0, 12000),
    }))()`).catch(() => null);
    const url = String(snap?.url || target.url || '');
    const text = snap && typeof snap.text === 'string' ? snap.text : '';
    if (url) lastUrl = url;

    const onVideoEditForm = /videomsg_edit|video_edit/i.test(url);
    const listUrl = isVideoUploadListUrl(url);
    const inListPage = listUrl || (!onVideoEditForm && hasVideoListTextEvidence(text, expectedNames));
    const now = Date.now();

    if (inListPage) {
      if (!listEnteredAt) listEnteredAt = now;
      lastStatus = classifyVideoListStatus(text, expectedNames);
      if (lastStatus.status === 'ready') return;
      if (lastStatus.status === 'failed') {
        await dumpVideoDebug(popupSession, 'video-list-rejected');
        throw new Error(`[video-insert] 视频素材未通过转码/审核: ${lastStatus.detail || 'unknown'}`);
      }
      // 仅在确认已进入素材列表页后才按需刷新；videomsg_edit 表单/提交确认/慢导航期间绝不 reload
      if (now - Math.max(lastReloadAt, listEnteredAt) >= reloadIntervalMs) {
        lastReloadAt = now;
        const reloaded = await evaluatePage<boolean>(popupSession, `(() => { try { location.reload(); return true; } catch (e) { return false; } })()`).catch(() => false);
        if (!reloaded) reloadErrors++;
        // 刷新可能触发导航/JSON 错误页面，短暂等待后继续只读轮询
        await sleep(Math.min(300, Math.max(1, pollIntervalMs)));
        continue;
      }
    } else {
      lastStatus = {
        status: 'missing',
        detail: onVideoEditForm ? '仍在上传编辑页/等待跳转素材列表' : '尚未进入素材列表页',
      };
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(Math.max(1, pollIntervalMs), remaining));
  }
  await dumpVideoDebug(popupSession, 'video-list-timeout');
  throw new Error(
    `[video-insert] 视频素材在列表页等待「已通过」超时 (${timeoutMs}ms)；当前状态: ${lastStatus.status} ${lastStatus.detail || ''}；url=${lastUrl}${reloadErrors ? `；reloadErrors=${reloadErrors}` : ''}`.trim()
  );
}

async function attachPopupSession(session: EditorSession, targetId: string): Promise<EditorSession> {
  const attached = await session.cdp.send<{ sessionId?: string }>('Target.attachToTarget', {
    targetId,
    flatten: true,
  });
  if (!attached?.sessionId) {
    throw new Error(`[video-insert] 无法 attach 视频上传新标签页: ${targetId}`);
  }
  const popupSession: EditorSession = { cdp: session.cdp, sessionId: attached.sessionId, targetId };
  await session.cdp.send('Runtime.enable', {}, { sessionId: attached.sessionId }).catch(() => {});
  await session.cdp.send('DOM.enable', {}, { sessionId: attached.sessionId }).catch(() => {});
  await session.cdp.send('Page.enable', {}, { sessionId: attached.sessionId }).catch(() => {});
  return popupSession;
}

async function closeOwnedPopup(session: EditorSession, popupTargetId: string): Promise<void> {
  const targets = await listPageTargets(session);
  const stillOpen = targets.some(t => t.targetId === popupTargetId);
  if (!stillOpen) return;
  await session.cdp.send('Target.closeTarget', { targetId: popupTargetId }).catch(() => {});
}

async function dispatchMouseClick(session: EditorSession, coords: { x: number; y: number }): Promise<void> {
  await session.cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: coords.x,
    y: coords.y,
    button: 'left',
    clickCount: 1,
  }, { sessionId: session.sessionId });
  await sleep(40);
  await session.cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: coords.x,
    y: coords.y,
    button: 'left',
    clickCount: 1,
  }, { sessionId: session.sessionId });
}

async function closeVideoDialog(session: EditorSession, timeoutMs: number, pollIntervalMs: number): Promise<void> {
  const dialogVisibleExpr = `(() => {
    const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
    const dialogs = Array.from(document.querySelectorAll('.weui-desktop-dialog,[class*=dialog],[class*=modal],[class*=pop],[role=dialog]')).filter(visible);
    return dialogs.some(el => /选择视频|素材库|本地上传|上传视频/.test(el.textContent || ''));
  })()`;

  const clickRes = await evaluatePage<{ hadDialog: boolean; clicked: boolean }>(session, `(() => {
    const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
    const controlOf = el => (el.closest && el.closest('button,[role=button],a')) || el;
    const isEnabled = el => {
      if (!el) return false;
      const control = controlOf(el);
      if (control.disabled === true) return false;
      if (control.getAttribute && control.getAttribute('aria-disabled') === 'true') return false;
      const cls = typeof control.className === 'string' ? control.className : (control.getAttribute && control.getAttribute('class')) || '';
      if (/(?:^|[\\s_-])disabled(?:$|[\\s_-])/i.test(cls)) return false;
      return true;
    };
    const dialogs = Array.from(document.querySelectorAll('.weui-desktop-dialog,[class*=dialog],[class*=modal],[class*=pop],[role=dialog]')).filter(visible);
    const dlg = dialogs.find(el => /选择视频|素材库|本地上传|上传视频/.test(el.textContent || ''));
    if (!dlg) return { hadDialog: false, clicked: false };
    const dialogCloseButton = Array.from(dlg.querySelectorAll('button,a,[role=button],input[type=button]'))
      .filter(el => visible(el) && (el.value || el.textContent || '').trim() === '取消' && isEnabled(el))
      .map(el => { const r = el.getBoundingClientRect(); return { el, rank: /^(BUTTON|A)$/i.test(el.tagName) ? 0 : 1, area: r.width * r.height }; })
      .sort((a, b) => a.rank - b.rank || a.area - b.area)[0]?.el;
    const closeIcon = dlg.querySelector('.weui-desktop-icon-btn_close,[class*=icon-btn_close],[class*=dialog__close],[title="关闭"],[aria-label="关闭"]');
    const target = dialogCloseButton || (closeIcon && visible(closeIcon) ? closeIcon : null);
    if (!target) return { hadDialog: true, clicked: false };
    if (target.scrollIntoView) target.scrollIntoView({ block: 'center' });
    target.click();
    return { hadDialog: true, clicked: true };
  })()`).catch(() => null);

  if (!clickRes?.hadDialog) return;
  if (!clickRes.clicked) {
    // 兜底：发送 Escape 关闭对话框
    await session.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, { sessionId: session.sessionId }).catch(() => {});
    await session.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, { sessionId: session.sessionId }).catch(() => {});
  }
  const deadline = Date.now() + Math.max(0, timeoutMs);
  do {
    const stillOpen = await evaluatePage<boolean>(session, dialogVisibleExpr).catch(() => false);
    if (!stillOpen) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(Math.max(1, pollIntervalMs), remaining));
  } while (Date.now() < deadline);
  throw new Error('[video-insert] 无法关闭旧的「选择视频」对话框（未找到可用的「取消」/关闭按钮）');
}

interface VideoMaterialItemInfo {
  found: boolean;
  title?: string;
  x?: number;
  y?: number;
  labelX?: number;
  labelY?: number;
  checked?: boolean;
  selectedStyle?: boolean;
  selectedCount?: number;
  selectedText?: string;
  confirmEnabled?: boolean;
  otherSelectedCount?: number;
  otherSelectedX?: number;
  otherSelectedY?: number;
  otherSelectedTitle?: string;
  itemCount?: number;
  titles?: string[];
  detail?: string;
}

async function readDialogSelectedCount(session: EditorSession): Promise<number> {
  const count = await evaluatePage<number | null>(session, `(() => {
    const dialogSelectedCountProbe = true;
    const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
    const dialogs = Array.from(document.querySelectorAll('.weui-desktop-dialog,[class*=dialog],[class*=modal],[class*=pop],[role=dialog]')).filter(visible);
    const dialog = dialogs.find(el => /选择视频|素材库|本地上传|上传视频/.test(el.textContent || '')) || dialogs[dialogs.length - 1];
    if (!dialog) return 0;
    const m = (dialog.textContent || '').match(/已选择\\s*(\\d+)\\s*\\/\\s*\\d+\\s*条视频/);
    if (m) return Number(m[1]);
    return Array.from(dialog.querySelectorAll('.more-video__item input[type=checkbox]')).filter(c => c.checked).length;
  })()`).catch(() => null);
  return Number(count) || 0;
}

async function inspectVideoMaterialItem(session: EditorSession, expectedNames: string[]): Promise<VideoMaterialItemInfo> {
  const info = await evaluatePage<VideoMaterialItemInfo | null>(session, `(() => {
    const norm = s => String(s || '').replace(/\\s+/g, ' ').trim();
    const expected = ${JSON.stringify(expectedNames.map(n => n.replace(/\s+/g, ' ').trim()))};
    const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
    const dialogs = Array.from(document.querySelectorAll('.weui-desktop-dialog,[class*=dialog],[class*=modal],[class*=pop],[role=dialog]')).filter(visible);
    const dialog = dialogs.find(el => /选择视频|素材库|本地上传|上传视频/.test(el.textContent || '')) || dialogs[dialogs.length - 1];
    if (!dialog) return { found: false, detail: 'dialog-missing' };
    const itemEls = Array.from(dialog.querySelectorAll('.more-video__item, li.more-video__item')).filter(visible);
    const titleOf = item => {
      // 真实 DOM 中 .more-video__item-title 内先有一个隐藏空 <b class="weui-desktop-key-tag">，
      // 不能合并选择器取第一个节点（会取到空标签），应优先取有文本的 span/非 key-tag 节点。
      const candidates = [
        item.querySelector('.more-video__item-title span'),
        item.querySelector('.more-video__item-title b:not(.weui-desktop-key-tag)'),
        item.querySelector('.more-video__item-title'),
      ];
      for (const el of candidates) {
        const value = norm(el && el.textContent);
        if (value) return value;
      }
      const attr = item.getAttribute('title') || item.getAttribute('data-title') || '';
      return norm(attr);
    };
    const itemSelectedState = item => {
      const cb = item.querySelector('input[type=checkbox]');
      const cls = typeof item.className === 'string' ? item.className : '';
      const style = /selected|checked|active|cur/i.test(cls) ||
        !!(item.querySelector && item.querySelector('[class*=selected],[class*=checked],.active,[aria-checked="true"]')) ||
        !!(cb && cb.getAttribute && cb.getAttribute('aria-checked') === 'true');
      return { checked: !!(cb && cb.checked), style };
    };
    const itemTitles = itemEls.map(item => titleOf(item));
    const matchIndex = itemTitles.findIndex(title => title && expected.some(name => title === name));
    if (matchIndex < 0) {
      return { found: false, itemCount: itemEls.length, titles: itemTitles.slice(0, 12), detail: 'title-not-found' };
    }
    const match = itemEls[matchIndex];
    if (match.scrollIntoView) match.scrollIntoView({ block: 'center' });
    const r = match.getBoundingClientRect();
    const cb = match.querySelector('input[type=checkbox]');
    const label = match.querySelector('label.weui-desktop-form__check-label, label');
    const labelTarget = label || cb || match;
    const lr = labelTarget.getBoundingClientRect();
    const dlgText = dialog.textContent || '';
    const selectedMatch = dlgText.match(/已选择\\s*(\\d+)\\s*\\/\\s*(\\d+)\\s*条视频/);

    const others = itemEls
      .map((item, idx) => ({ item, idx }))
      .filter(({ item, idx }) => {
        if (idx === matchIndex) return false;
        const st = itemSelectedState(item);
        return st.checked || st.style;
      });
    let otherSelected = null;
    if (others.length) {
      const otherItem = others[0].item;
      const or = otherItem.getBoundingClientRect();
      otherSelected = {
        x: or.left + or.width / 2,
        y: or.top + or.height / 2,
        title: titleOf(otherItem),
      };
    }

    const controlOf = el => (el.closest && el.closest('button,[role=button],a')) || el;
    const isEnabled = el => {
      if (!el) return false;
      const control = controlOf(el);
      if (control.disabled === true) return false;
      if (control.getAttribute && control.getAttribute('aria-disabled') === 'true') return false;
      const cls = typeof control.className === 'string' ? control.className : (control.getAttribute && control.getAttribute('class')) || '';
      if (/(?:^|[\\s_-])disabled(?:$|[\\s_-])/i.test(cls)) return false;
      return true;
    };
    const confirmEnabled = Array.from(dialog.querySelectorAll('button,a,[role=button],input[type=button]'))
      .some(el => visible(el) && (el.value || el.textContent || '').trim() === '确定' && isEnabled(el));
    const targetState = itemSelectedState(match);
    return {
      found: true,
      title: itemTitles[matchIndex],
      x: r.left + r.width / 2,
      y: r.top + r.height / 2,
      labelX: lr.left + lr.width / 2,
      labelY: lr.top + lr.height / 2,
      checked: targetState.checked,
      selectedStyle: targetState.style,
      selectedCount: selectedMatch ? Number(selectedMatch[1]) : 0,
      selectedText: selectedMatch ? selectedMatch[0] : '',
      otherSelectedCount: others.length,
      otherSelectedX: otherSelected?.x,
      otherSelectedY: otherSelected?.y,
      otherSelectedTitle: otherSelected?.title,
      confirmEnabled,
      itemCount: itemEls.length,
      titles: itemTitles.slice(0, 12),
    };
  })()`).catch(() => null);
  return info || { found: false, detail: 'inspect-failed' };
}

async function verifyVideoSelectionBeforeConfirm(session: EditorSession, expectedNames: string[]): Promise<void> {
  const res = await evaluatePage<{
    dialogPresent: boolean;
    found: boolean;
    selected: boolean;
    confirmEnabled: boolean;
    title?: string;
    titles?: string[];
  } | null>(session, `(() => {
    const verifyVideoSelectionBeforeConfirmProbe = true;
    const norm = s => String(s || '').replace(/\\s+/g, ' ').trim();
    const expected = ${JSON.stringify(expectedNames.map(n => n.replace(/\s+/g, ' ').trim()))};
    const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
    const dialogs = Array.from(document.querySelectorAll('.weui-desktop-dialog,[class*=dialog],[class*=modal],[class*=pop],[role=dialog]')).filter(visible);
    const dialog = dialogs.find(el => /选择视频|素材库|本地上传|上传视频/.test(el.textContent || '')) || dialogs[dialogs.length - 1];
    if (!dialog) return { dialogPresent: false, found: false, selected: false, confirmEnabled: false };
    const itemEls = Array.from(dialog.querySelectorAll('.more-video__item, li.more-video__item')).filter(visible);
    const titleOf = item => {
      const candidates = [
        item.querySelector('.more-video__item-title span'),
        item.querySelector('.more-video__item-title b:not(.weui-desktop-key-tag)'),
        item.querySelector('.more-video__item-title'),
      ];
      for (const el of candidates) {
        const value = norm(el && el.textContent);
        if (value) return value;
      }
      return norm((item.getAttribute && (item.getAttribute('title') || item.getAttribute('data-title'))) || '');
    };
    const titles = itemEls.map(titleOf);
    const matchIndex = titles.findIndex(title => title && expected.some(name => title === name));
    if (matchIndex < 0) return { dialogPresent: true, found: false, selected: false, confirmEnabled: false, titles: titles.slice(0, 12) };
    const match = itemEls[matchIndex];
    const cb = match.querySelector('input[type=checkbox]');
    const cls = typeof match.className === 'string' ? match.className : '';
    const style = /selected|checked|active|cur/i.test(cls) ||
      !!(match.querySelector && match.querySelector('[class*=selected],[class*=checked],.active,[aria-checked="true"]')) ||
      !!(cb && cb.getAttribute && cb.getAttribute('aria-checked') === 'true');
    const selected = !!(cb && cb.checked) || style;
    const controlOf = el => (el.closest && el.closest('button,[role=button],a')) || el;
    const isEnabled = el => {
      if (!el) return false;
      const control = controlOf(el);
      if (control.disabled === true) return false;
      if (control.getAttribute && control.getAttribute('aria-disabled') === 'true') return false;
      const c = typeof control.className === 'string' ? control.className : (control.getAttribute && control.getAttribute('class')) || '';
      if (/(?:^|[\\s_-])disabled(?:$|[\\s_-])/i.test(c)) return false;
      return true;
    };
    const confirmEnabled = Array.from(dialog.querySelectorAll('button,a,[role=button],input[type=button]'))
      .some(el => visible(el) && (el.value || el.textContent || '').trim() === '确定' && isEnabled(el));
    return { dialogPresent: true, found: true, selected, confirmEnabled, title: titles[matchIndex], titles: titles.slice(0, 12) };
  })()`).catch(() => null);
  if (!res || !res.dialogPresent) {
    throw new Error('[video-insert] 点击「确定」前「选择视频」对话框已消失，无法确认视频选择');
  }
  if (!res.found) {
    const titles = res.titles?.length ? `；当前可见标题: ${res.titles.join(' | ')}` : '';
    throw new Error(`[video-insert] 点击「确定」前未找到目标视频条目: ${expectedNames.join(', ')}${titles}`);
  }
  if (!res.selected) {
    throw new Error(`[video-insert] 点击「确定」前目标视频条目「${res.title || expectedNames[0]}」未处于选中状态`);
  }
  if (!res.confirmEnabled) {
    throw new Error('[video-insert] 点击「确定」前对话框「确定」按钮未启用');
  }
}

async function reopenVideoDialogAndSelectUploadedMaterial(
  session: EditorSession,
  expectedNames: string[],
  timeoutMs: number,
  pollIntervalMs: number,
  dialogSettleMs: number
): Promise<void> {
  const retryIntervalMs = Math.max(200, Math.min(1500, pollIntervalMs * 20));
  let baselineSelectedCount = await readDialogSelectedCount(session).catch(() => 0);
  await closeVideoDialog(session, Math.min(3000, Math.max(200, timeoutMs)), pollIntervalMs);

  const openDialogOnce = async (): Promise<void> => {
    const openResult = await clickVideoButton(session, dialogSettleMs, pollIntervalMs);
    if (openResult !== 'opened') {
      if (openResult === 'button-missing') {
        throw new Error('[video-insert] 重新打开「选择视频」对话框失败：未找到编辑器工具栏的「视频」按钮');
      }
      throw new Error('[video-insert] 重新打开「选择视频」对话框失败：未出现「选择视频」对话框');
    }
    if (dialogSettleMs > 0) await sleep(Math.min(dialogSettleMs, 300));
  };

  await openDialogOnce();
  let reopenAttempts = 1;
  const deadline = Date.now() + timeoutMs;
  let nextReopenAt = Date.now() + retryIntervalMs;
  let clickStage = 0;
  let lastClickAt = 0;
  let otherCancelAttempts = 0;
  let lastInfo: VideoMaterialItemInfo | null = null;

  while (Date.now() < deadline) {
    const info = await inspectVideoMaterialItem(session, expectedNames);
    if (info) lastInfo = info;
    if (info?.found) {
      // 重开前/重开后若存在预选的其它旧素材，先取消，避免误把旧选中当目标或连带插入旧素材
      if (
        Number(info.otherSelectedCount) > 0 &&
        info.otherSelectedX != null &&
        info.otherSelectedY != null
      ) {
        if (otherCancelAttempts >= 3) {
          throw new Error(
            `[video-insert] 选择视频对话框中存在无法取消的预选旧素材（${info.otherSelectedTitle || '未知素材'}），已停止确认`
          );
        }
        otherCancelAttempts++;
        await dispatchMouseClick(session, { x: Number(info.otherSelectedX), y: Number(info.otherSelectedY) });
        await sleep(150);
        baselineSelectedCount = await readDialogSelectedCount(session).catch(() => baselineSelectedCount);
        clickStage = 0;
        lastClickAt = 0;
        continue;
      }

      const targetSelected =
        Boolean(info.checked) ||
        (Boolean(info.selectedStyle) && Number(info.selectedCount) > baselineSelectedCount);
      if (targetSelected) {
        if (info.confirmEnabled) return;
      } else if (clickStage === 0) {
        clickStage = 1;
        lastClickAt = Date.now();
        await dispatchMouseClick(session, { x: Number(info.x), y: Number(info.y) });
        await sleep(150);
        continue;
      } else if (clickStage === 1 && Date.now() - lastClickAt >= 400) {
        clickStage = 2;
        lastClickAt = Date.now();
        await dispatchMouseClick(session, { x: Number(info.labelX ?? info.x), y: Number(info.labelY ?? info.y) });
        await sleep(200);
        continue;
      } else if (clickStage === 2 && Date.now() - lastClickAt >= 800) {
        throw new Error(
          `[video-insert] 已找到新上传视频条目「${info.title || expectedNames[0]}」但真实鼠标点击后仍未选中（checkbox 未勾选且无目标选中样式/计数增加）`
        );
      }
    } else if (info && Date.now() >= nextReopenAt && reopenAttempts < 2) {
      // 列表未出现目标标题时：不再点击「素材库」tab（可能触发平台通用弹窗/不刷新），改为关闭并重开对话框刷新
      baselineSelectedCount = await readDialogSelectedCount(session).catch(() => baselineSelectedCount);
      await closeVideoDialog(session, Math.min(3000, Math.max(200, timeoutMs)), pollIntervalMs);
      await openDialogOnce();
      reopenAttempts++;
      nextReopenAt = Date.now() + retryIntervalMs;
      clickStage = 0;
      lastClickAt = 0;
      otherCancelAttempts = 0;
      continue;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(Math.max(1, pollIntervalMs), remaining));
  }
  const titles = lastInfo?.titles?.length ? `；列表标题: ${lastInfo.titles.join(' | ')}` : '';
  throw new Error(
    `[video-insert] 重开「选择视频」对话框后未选中标题匹配的新上传视频 (${timeoutMs}ms，重开 ${reopenAttempts} 次)` +
      (lastInfo?.detail ? `；诊断: ${lastInfo.detail}` : '') +
      `；期望标题: ${expectedNames.join(', ')}${titles}`
  );
}

async function processPopupVideoUpload(
  session: EditorSession,
  popupSession: EditorSession,
  popupTargetId: string,
  item: ContentVideoItem,
  options: {
    fileInputTimeoutMs: number;
    uploadTimeoutMs: number;
    pollIntervalMs: number;
    dialogSettleMs: number;
  },
  setStage: (stage: string) => void
): Promise<string> {
  const { fileInputTimeoutMs, uploadTimeoutMs, pollIntervalMs } = options;
  setStage('popup-upload');
  await setPopupVideoFile(popupSession, item.localPath, fileInputTimeoutMs, pollIntervalMs);
  await waitForPopupUploadReady(popupSession, uploadTimeoutMs, pollIntervalMs);

  setStage('popup-cover');
  await selectPopupCover(popupSession, Math.min(20_000, uploadTimeoutMs), pollIntervalMs);
  if (options.dialogSettleMs > 0) await sleep(Math.min(800, options.dialogSettleMs));

  setStage('popup-title');
  if (item.title) {
    const filled = await fillPopupTitle(popupSession, item.title);
    if (!filled) {
      console.warn(`[video-insert] ⚠️ 未找到视频上传页标题输入框或写入未确认，标题可能仍为默认文件名: ${item.title}`);
    }
  }
  const popupTitleValue = await readPopupTitleValue(popupSession);

  setStage('popup-agreement');
  const agreementResult = await ensureVideoAgreementChecked(popupSession);
  if (options.dialogSettleMs > 0) await sleep(Math.min(300, options.dialogSettleMs));
  if (process.env.WECHAT_DEBUG_VIDEO === '1') console.log(`[video-flow] title=${JSON.stringify(popupTitleValue)} agreement=${agreementResult}`);

  setStage('popup-save');
  let saveClicked = await clickPopupSaveButton(popupSession);
  if (!saveClicked) {
    // 个别情况下标题/协议刚写入时保存按钮仍是 disabled 类，短暂等待后再试一次。
    await sleep(Math.min(600, Math.max(200, pollIntervalMs)));
    saveClicked = await clickPopupSaveButton(popupSession);
  }
  if (!saveClicked) {
    await dumpVideoDebug(popupSession, 'popup-save-missing');
    const state = await evaluatePage<string>(popupSession, `(() => {
      const textOf = el => (el.value || el.textContent || '').trim();
      const btns = Array.from(document.querySelectorAll('button,a,[role=button],input[type=button]')).filter(el => /保存/.test(textOf(el))).map(el => ({ txt: textOf(el), disabled: !!el.disabled, cls: String(el.className || ''), vis: (() => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })() }));
      const title = document.querySelector('input[name="title"]')?.value || '';
      const checks = Array.from(document.querySelectorAll('input[type=checkbox]')).map(c => ({ cls: c.className, checked: c.checked }));
      const body = (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 600);
      return JSON.stringify({ btns, title, checks, body });
    })()`).catch(() => '');
    throw new Error(`[video-insert] 视频上传页未找到可用的「保存」按钮（不会点击「保存并发表」）；状态=${state}`);
  }
  await clickContinueSubmit(popupSession, uploadTimeoutMs, pollIntervalMs);

  setStage('popup-list');
  const expectedNames = await resolveExpectedVideoNames(item, popupTitleValue);
  await waitForPopupVideoListReady(popupSession, session, popupTargetId, expectedNames, uploadTimeoutMs, pollIntervalMs);
  return popupTitleValue;
}

async function waitForUploadReady(session: EditorSession, timeoutMs: number, pollIntervalMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await detectVideoDialogState(session);
    if (state === 'unverified') {
      await dumpVideoDebug(session, 'account-unverified');
      throw new Error(VIDEO_UNVERIFIED_MESSAGE);
    }
    if (state === 'failed') {
      await dumpVideoDebug(session, 'upload-failed');
      throw new Error('[video-insert] 视频上传失败或被平台拒绝（格式/大小/转码）');
    }
    if (state === 'ready') return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(Math.max(1, pollIntervalMs), remaining));
  }
  await dumpVideoDebug(session, 'upload-timeout');
  throw new Error(`[video-insert] 视频上传/转码在等待时限内未就绪 (${timeoutMs}ms)`);
}

async function fillVideoTitle(session: EditorSession, title: string): Promise<boolean> {
  const filled = await evaluatePage<boolean>(session, `(() => {
    const visible = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const dialogs = Array.from(document.querySelectorAll('[class*=dialog],[class*=modal],[class*=pop],[role=dialog]')).filter(visible);
    const collect = root => Array.from(root.querySelectorAll('input[type=text],input:not([type])')).filter(visible);
    let inputs = [];
    for (const dialog of dialogs) inputs.push(...collect(dialog));
    if (inputs.length === 0) inputs = collect(document);
    const target =
      inputs.find(el => /标题/.test(el.getAttribute('placeholder') || '')) ||
      inputs.find(el => !el.value);
    if (!target) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(target, ${JSON.stringify(title)});
    target.dispatchEvent(new Event('input', { bubbles: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`).catch(() => false);
  return Boolean(filled);
}

async function captureDialogScreenshot(session: EditorSession, file: string): Promise<void> {
  try {
    const box = await evaluatePage<{ x: number; y: number; width: number; height: number } | null>(session, `(() => {
      const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
        return r.width > 200 && r.height > 100 && s.display !== 'none' && s.visibility !== 'hidden'; };
      const dialogs = Array.from(document.querySelectorAll('[class*=dialog],[class*=modal],[class*=pop]')).filter(visible);
      const target = dialogs.sort((a, b) => b.getBoundingClientRect().width * b.getBoundingClientRect().height - a.getBoundingClientRect().width * a.getBoundingClientRect().height)[0];
      if (!target) return null;
      const r = target.getBoundingClientRect();
      return { x: Math.max(0, r.x), y: Math.max(0, r.y), width: Math.min(r.width, innerWidth - Math.max(0, r.x)), height: Math.min(r.height, innerHeight - Math.max(0, r.y)) };
    })()`).catch(() => null);
    const shot = await session.cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png', ...(box ? { clip: { ...box, scale: 1 } } : {}) }, { sessionId: session.sessionId });
    const fs = await import('node:fs');
    fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
  } catch {}
}

async function confirmDialog(session: EditorSession): Promise<boolean> {
  if (await clickText(session, ['确定'], false)) return true;
  return clickText(session, ['插入'], false);
}

/** 逻辑视频节点计数：按选择器命中的外层节点去重，避免 wrapper+内部 iframe/video 被重复计数。 */
async function countVideoNodes(session: EditorSession): Promise<number> {
  return evaluatePage<number>(session, `(() => {
    const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
    if (!editor) return -1;
    const selector = ${JSON.stringify(VIDEO_NODE_SELECTOR)};
    const all = Array.from(editor.querySelectorAll(selector));
    return all.filter(el => !all.some(other => other !== el && other.contains(el))).length;
  })()`).catch(() => -1);
}

/** 在触发上传前记录当前编辑器已有的视频节点引用，供插入结果做“仅新增节点”增量判定。 */
async function snapshotVideoBaseline(session: EditorSession, anchorId: string): Promise<boolean> {
  const ok = await evaluatePage<boolean>(session, `(() => {
    const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
    if (!editor) return false;
    const selector = ${JSON.stringify(VIDEO_NODE_SELECTOR)};
    const all = Array.from(editor.querySelectorAll(selector));
    const logical = all.filter(el => !all.some(other => other !== el && other.contains(el)));
    const anchor = window[${JSON.stringify(anchorId)}];
    if (!anchor) return false;
    anchor.oldVideos = new Set(logical);
    return true;
  })()`).catch(() => false);
  return Boolean(ok);
}

interface WaitVideoResult {
  ok: boolean;
  status: 'inserted' | 'pending' | 'timeout' | 'misplaced' | 'ambiguous' | 'marker-missing' | 'order-error' | 'editor-missing';
  reason?: string;
  count?: number;
}

async function waitForVideoInserted(
  session: EditorSession,
  anchorId: string,
  marker: string,
  before: number,
  timeoutMs: number,
  pollIntervalMs: number,
  auditKey: string,
  nextPlaceholder?: string
): Promise<WaitVideoResult> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await evaluatePage<any>(session, `(() => {
      const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
      if (!editor) return { status: 'editor-missing' };
      const selector = ${JSON.stringify(VIDEO_NODE_SELECTOR)};
      const all = Array.from(editor.querySelectorAll(selector));
      const logical = all.filter(el => !all.some(other => other !== el && other.contains(el)));
      if (logical.length <= ${before}) return { status: 'pending', count: logical.length };
      const marker = ${JSON.stringify(marker)};
      const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
      let markerNode = null;
      let node;
      while ((node = walker.nextNode())) {
        if ((node.textContent || '').includes(marker)) { markerNode = node; break; }
      }
      if (!markerNode) return { status: 'marker-missing', count: logical.length };
      const audit = window[${JSON.stringify(auditKey)}] || (window[${JSON.stringify(auditKey)}] = { nodes: [] });
      const anchorState = window[${JSON.stringify(anchorId)}];
      const oldVideos = anchorState && anchorState.oldVideos;
      const fresh = logical.filter(video => {
        if (oldVideos && oldVideos.has(video)) return false;
        if (audit.nodes.indexOf(video) >= 0) return false;
        return true;
      });
      if (fresh.length === 0) return { status: 'pending', count: logical.length };
      if (fresh.length > 1) return { status: 'ambiguous', count: logical.length };
      const inserted = fresh[0];
      const markerEl = markerNode.parentElement || editor;
      const block = (markerEl.closest && markerEl.closest('p, li, blockquote, h1, h2, h3, h4, section, div')) || markerEl;
      const parent = block.parentElement;
      const children = parent ? Array.from(parent.children) : [];
      const index = children.indexOf(block);
      const neighborhood = new Set([block]);
      if (index >= 0) {
        if (children[index - 1]) neighborhood.add(children[index - 1]);
        if (children[index + 1]) neighborhood.add(children[index + 1]);
      }
      const nearMarker = Array.from(neighborhood).some(candidate => {
        if (!candidate) return false;
        return candidate === inserted || candidate.contains(inserted);
      });
      if (!nearMarker) return { status: 'misplaced', count: logical.length };
      const previous = audit.nodes[audit.nodes.length - 1];
      if (previous) {
        if (!previous.isConnected || !inserted.isConnected) {
          return { status: 'order-error', reason: 'previous-video-detached', count: logical.length };
        }
        const rel = previous.compareDocumentPosition(inserted);
        if (!(rel & 4) || (rel & 1) || (rel & 2) || (rel & 16)) {
          return { status: 'order-error', reason: 'video-not-after-previous', count: logical.length };
        }
      }
      const nextText = ${JSON.stringify(nextPlaceholder || '')};
      if (nextText) {
        const nextWalker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
        let nextNode = null;
        let candidateNode;
        while ((candidateNode = nextWalker.nextNode())) {
          if ((candidateNode.textContent || '').includes(nextText)) { nextNode = candidateNode; break; }
        }
        if (nextNode) {
          const relNext = inserted.compareDocumentPosition(nextNode);
          if (!(relNext & 4) || (relNext & 1) || (relNext & 2)) {
            return { status: 'order-error', reason: 'video-not-before-next-placeholder', count: logical.length };
          }
        }
      }
      audit.nodes.push(inserted);
      return { status: 'inserted', count: logical.length };
    })()`).catch(() => null);

    // 兼容极简 mock：若页面只返回数字计数，则退化为数量增长判断
    if (typeof result === 'number') {
      if (result > before) return { ok: true, status: 'inserted', count: result };
    } else if (result && typeof result === 'object') {
      if (result.status === 'inserted') return { ok: true, status: 'inserted', count: result.count };
      if (
        result.status === 'misplaced' ||
        result.status === 'ambiguous' ||
        result.status === 'marker-missing' ||
        result.status === 'order-error' ||
        result.status === 'editor-missing'
      ) {
        return { ok: false, status: result.status, reason: result.reason, count: result.count };
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(Math.max(1, pollIntervalMs), remaining));
  }
  await dumpVideoDebug(session, 'video-node-missing');
  return { ok: false, status: 'timeout' };
}

async function removeAnchorText(session: EditorSession, marker: string): Promise<boolean> {
  const removed = await evaluatePage<boolean>(session, `(() => {
    const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
    const marker = ${JSON.stringify(marker)};
    if (!editor) return false;
    if (!(editor.textContent || '').includes(marker)) return true;
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const index = (node.textContent || '').indexOf(marker);
      if (index < 0) continue;
      editor.focus();
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + marker.length);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      try { document.execCommand('delete'); } catch {}
      return !((editor.textContent || '').includes(marker));
    }
    return true;
  })()`).catch(() => false);
  if (removed) return true;

  // 兜底：用原生 Backspace 删除选中锚点文本，避免 execCommand 被 ProseMirror 忽略后残留
  const selected = await evaluatePage<boolean>(session, `(() => {
    const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
    const marker = ${JSON.stringify(marker)};
    if (!editor) return false;
    if (!(editor.textContent || '').includes(marker)) return true;
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const index = (node.textContent || '').indexOf(marker);
      if (index < 0) continue;
      editor.focus();
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + marker.length);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return true;
    }
    return false;
  })()`).catch(() => false);
  if (!selected) {
    // 可能已被前一步删除
    return evaluatePage<boolean>(session, `(() => {
      const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
      return !!editor && !((editor.textContent || '').includes(${JSON.stringify(marker)}));
    })()`).catch(() => false);
  }
  await sleep(100);
  await session.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, { sessionId: session.sessionId }).catch(() => {});
  await session.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, { sessionId: session.sessionId }).catch(() => {});
  await sleep(120);
  return evaluatePage<boolean>(session, `(() => {
    const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
    return !!editor && !((editor.textContent || '').includes(${JSON.stringify(marker)}));
  })()`).catch(() => false);
}

/**
 * 失败路径清理：把锚点文本恢复成原始 WECHATVIDPH_n 占位符，保证可重试且不会把 ⟦_anchor_vid_…⟧ 残留进草稿。
 * 若无法恢复占位符，也至少彻底删除锚点文本；返回值表示锚点是否已清除。
 */
async function restorePlaceholderFromAnchor(
  session: EditorSession,
  anchorId: string,
  placeholder: string
): Promise<boolean> {
  const marker = `⟦${anchorId}⟧`;
  const selected = await evaluatePage<boolean>(session, `(() => {
    const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
    const marker = ${JSON.stringify(marker)};
    if (!editor || !(editor.textContent || '').includes(marker)) return false;
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const index = (node.textContent || '').indexOf(marker);
      if (index < 0) continue;
      editor.focus();
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + marker.length);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return true;
    }
    return false;
  })()`).catch(() => false);

  if (selected) {
    await session.cdp.send('Input.insertText', { text: placeholder }, { sessionId: session.sessionId }).catch(() => {});
    await sleep(100);
  }

  const state = await evaluatePage<{ markerPresent: boolean; anchorGone: boolean } | null>(session, `(() => {
    const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
    const text = editor ? (editor.textContent || '') : '';
    return {
      markerPresent: text.includes(${JSON.stringify(marker)}),
      anchorGone: !!editor && !text.includes(${JSON.stringify(marker)}),
    };
  })()`).catch(() => null);
  if (state && state.anchorGone) return true;

  // 最后兜底：选中锚点执行原生删除，至少保证锚点不残留
  const deleted = await evaluatePage<boolean>(session, `(() => {
    const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
    const marker = ${JSON.stringify(marker)};
    if (!editor) return false;
    if (!(editor.textContent || '').includes(marker)) return true;
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const index = (node.textContent || '').indexOf(marker);
      if (index < 0) continue;
      editor.focus();
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + marker.length);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      try { document.execCommand('delete'); } catch {}
      return !((editor.textContent || '').includes(marker));
    }
    return true;
  })()`).catch(() => false);
  return deleted;
}

export async function insertVideosIntoProseMirror(
  session: EditorSession,
  videos: ContentVideoItem[],
  options: VideoInsertOptions = {}
): Promise<VideoInsertEvidence> {
  if (!videos || videos.length === 0) return { inserted: 0, expected: 0 };

  const uploadTimeoutMs = toPositiveMs(options.uploadTimeoutMs ?? process.env.WECHAT_VIDEO_UPLOAD_TIMEOUT_MS, 600_000);
  const fileInputTimeoutMs = toPositiveMs(options.fileInputTimeoutMs, Math.min(30_000, uploadTimeoutMs));
  const insertTimeoutMs = toPositiveMs(options.insertTimeoutMs, Math.min(90_000, uploadTimeoutMs));
  const pollIntervalMs = toPositiveMs(options.pollIntervalMs, 500);
  const dialogSettleMs =
    Number.isFinite(Number(options.dialogSettleMs)) && Number(options.dialogSettleMs) >= 0
      ? Number(options.dialogSettleMs)
      : 800;

  const initialVideoCount = await countVideoNodes(session);
  if (initialVideoCount < 0) {
    throw new Error('[video-insert] 无法读取正文编辑器或视频节点基线，已停止视频插入');
  }

  const auditKey = `_wechat_video_audit_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  let inserted = 0;

  try {
    for (let i = 0; i < videos.length; i++) {
      const item = videos[i]!;
      const anchorId = `_anchor_vid_${i}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const marker = `⟦${anchorId}⟧`;
      let stage = 'locate-placeholder';
      let anchorAttempted = false;
      let videoInserted = false;
      const startedAt = Date.now();

      try {
        const beforeCount = await countVideoNodes(session);
        if (beforeCount !== initialVideoCount + i) {
          throw new Error(`插入前视频节点数量异常: 期望 ${initialVideoCount + i}, 实际 ${beforeCount}`);
        }
        console.log(
          `[video-insert] 开始处理视频 ${i + 1}/${videos.length}: ${path.basename(item.localPath)} (占位符 ${item.placeholder}${item.title ? `, 标题 ${item.title}` : ''})`
        );
        anchorAttempted = true;
        const found = await locatePlaceholderAndSetAnchor(session, item.placeholder, anchorId);
        if (!found) throw new Error(`正文中未定位到视频占位符: ${item.placeholder}`);
        // 记录点击/确认前的旧视频节点引用，确保只把本次新增节点当作插入结果（相邻多视频不误判）
        const baselineCaptured = await snapshotVideoBaseline(session, anchorId);
        if (!baselineCaptured) {
          console.warn('[video-insert] ⚠️ 未能记录旧视频基线，将按计数增量判定插入结果');
        }

        stage = 'open-video-dialog';
        const openResult = await clickVideoButton(session, dialogSettleMs, pollIntervalMs);
        if (openResult !== 'opened') {
          const state = await detectVideoDialogState(session);
          if (state === 'unverified') {
            await dumpVideoDebug(session, 'account-unverified');
            throw new Error(VIDEO_UNVERIFIED_MESSAGE);
          }
          if (state === 'failed') {
            await dumpVideoDebug(session, 'upload-failed');
            throw new Error('[video-insert] 视频上传失败或被平台拒绝（格式/大小/转码）');
          }
          await dumpVideoDebug(session, openResult === 'button-missing' ? 'toolbar-video-missing' : 'video-dialog-not-opened');
          if (openResult === 'button-missing') {
            throw new Error('[video-insert] 未找到编辑器工具栏的「视频」按钮');
          }
          throw new Error('[video-insert] 点击「视频」按钮后未出现「选择视频」对话框');
        }
        if (dialogSettleMs > 0) await sleep(dialogSettleMs);

        stage = 'open-upload-tab';
        // 点击「本地上传」前记录已有 file input 与 page targets：只认新增输入 / 新增 videomsg_edit 标签页
        const baselineToken = `vib_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        await markFileInputBaseline(session, baselineToken).catch(() => 0);
        const beforeTargets = await listPageTargets(session);
        const beforeTargetIds = new Set(beforeTargets.map(t => t.targetId));
        // 上传视频入口：新版为「上传视频」，旧版为「本地上传」
        if (!(await clickText(session, ['上传视频', '本地上传', '本地上传视频'], false))) {
          const state = await detectVideoDialogState(session);
          if (state === 'unverified') {
            await dumpVideoDebug(session, 'account-unverified');
            throw new Error(VIDEO_UNVERIFIED_MESSAGE);
          }
          if (state === 'failed') {
            await dumpVideoDebug(session, 'upload-failed');
            throw new Error('[video-insert] 视频上传失败或被平台拒绝（格式/大小/转码）');
          }
          await dumpVideoDebug(session, 'upload-tab-missing');
          throw new Error('[video-insert] 视频对话框内未找到上传入口');
        }

        stage = 'set-video-file';
        const uploadResult = await setVideoFile(
          session,
          item.localPath,
          fileInputTimeoutMs,
          pollIntervalMs,
          baselineToken,
          beforeTargetIds
        );

        let popupExpectedNames: string[] = [];
        if (uploadResult.mode === 'popup') {
          const popupTarget = uploadResult.target!;
          let popupTitleValue = '';
          try {
            stage = 'popup-attach';
            const popupSession = await attachPopupSession(session, popupTarget.targetId);
            popupTitleValue = await processPopupVideoUpload(
              session,
              popupSession,
              popupTarget.targetId,
              item,
              { fileInputTimeoutMs, uploadTimeoutMs, pollIntervalMs, dialogSettleMs },
              s => { stage = s; }
            );
          } finally {
            // 只关闭本次新增的 popup 标签，绝不关闭用户已有标签
            await closeOwnedPopup(session, popupTarget.targetId).catch(() => {});
            if (session.targetId) {
              await session.cdp.send('Target.activateTarget', { targetId: session.targetId }).catch(() => {});
            }
          }
          stage = 'select-video-material';
          popupExpectedNames = await resolveExpectedVideoNames(item, popupTitleValue);
          await reopenVideoDialogAndSelectUploadedMaterial(
            session,
            popupExpectedNames,
            insertTimeoutMs,
            pollIntervalMs,
            dialogSettleMs
          );
        } else {
          stage = 'wait-upload-ready';
          await waitForUploadReady(session, uploadTimeoutMs, pollIntervalMs);

          stage = 'fill-title';
          if (item.title) {
            const titleFilled = await fillVideoTitle(session, item.title);
            if (!titleFilled) {
              console.warn(`[video-insert] ⚠️ 未找到视频标题输入框，跳过标题填写: ${item.title}`);
            }
          }
        }
        const shotFile = process.env.WECHAT_VIDEO_SCREENSHOT;
        if (shotFile) await captureDialogScreenshot(session, shotFile);

        stage = 'confirm-dialog';
        if (uploadResult.mode === 'popup') {
          await verifyVideoSelectionBeforeConfirm(session, popupExpectedNames);
        }
        if (!(await confirmDialog(session))) {
          await dumpVideoDebug(session, 'confirm-missing');
          throw new Error('[video-insert] 视频对话框未找到可用的「确定/插入」按钮');
        }

        stage = 'wait-video-node';
        const waitResult = await waitForVideoInserted(
          session,
          anchorId,
          marker,
          beforeCount,
          insertTimeoutMs,
          pollIntervalMs,
          auditKey,
          videos[i + 1]?.placeholder
        );
        if (!waitResult.ok) {
          if (waitResult.status === 'misplaced') {
            throw new Error('[video-insert] 视频插入位置与占位符锚点不一致（未在正文对应位置插入）');
          }
          if (waitResult.status === 'ambiguous') {
            throw new Error('[video-insert] 锚点附近检测到多个视频节点，无法确认插入位置');
          }
          if (waitResult.status === 'marker-missing') {
            throw new Error('[video-insert] 确认插入后正文锚点文本丢失，无法确认视频位置');
          }
          if (waitResult.status === 'order-error') {
            throw new Error(`[video-insert] 多视频插入顺序异常: ${waitResult.reason || 'unknown'}`);
          }
          if (waitResult.status === 'timeout') {
            throw new Error(`[video-insert] 确认插入后等待视频节点超时 (${insertTimeoutMs}ms)`);
          }
          throw new Error(`[video-insert] 视频节点未就绪: ${waitResult.status}`);
        }
        videoInserted = true;

        stage = 'remove-anchor';
        const anchorRemoved = await removeAnchorText(session, marker);
        if (!anchorRemoved) {
          throw new Error(`视频节点已插入但锚点文本删除失败: ${marker}`);
        }
        inserted++;
        console.log(
          `[video-insert] ✅ 视频已插入 (${i + 1}/${videos.length}): ${path.basename(item.localPath)}，耗时 ${Date.now() - startedAt}ms，当前视频数 ${waitResult.count ?? beforeCount + 1}`
        );
        await sleep(200);
      } catch (err: any) {
        if (anchorAttempted) {
          if (videoInserted) {
            const cleaned = await removeAnchorText(session, marker).catch(() => false);
            if (!cleaned) {
              console.error(`[video-insert] ⚠️ 失败后锚点文本清理未成功: ${marker}`);
            }
          } else {
            const restored = await restorePlaceholderFromAnchor(session, anchorId, item.placeholder).catch(() => false);
            if (!restored) {
              console.error(`[video-insert] ⚠️ 失败后锚点清理/占位符恢复未成功: ${marker}`);
            }
          }
        }
        const rawMsg = String(err?.message || err);
        const detail = rawMsg.replace(/^\[video-insert\]\s*/, '');
        throw new Error(
          `[video-insert] 第 ${i + 1}/${videos.length} 个视频处理失败 [阶段:${stage}] (${path.basename(item.localPath)}, ${item.placeholder}): ${detail}`,
          { cause: err }
        );
      } finally {
        await evaluatePage(session, `try{delete window[${JSON.stringify(anchorId)}]}catch{}`).catch(() => {});
      }
    }

    const residual = await evaluatePage<string[]>(session, `(() => {
      const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
      const text = editor ? (editor.innerText || editor.textContent || '') : '';
      return text.match(/WECHATVIDPH_\\d+/g) || [];
    })()`).catch(() => []);
    if (residual && residual.length > 0) {
      throw new Error(`[video-insert] 正文仍残留视频占位符: ${residual.join(', ')}`);
    }

    const residualAnchors = await evaluatePage<string[]>(session, `(() => {
      const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
      const text = editor ? (editor.textContent || '') : '';
      return text.match(/⟦_anchor_vid_[^⟧]*⟧/g) || [];
    })()`).catch(() => []);
    if (residualAnchors && residualAnchors.length > 0) {
      throw new Error(`[video-insert] 正文仍残留视频定位锚点: ${residualAnchors.join(', ')}`);
    }

    const finalCount = await countVideoNodes(session);
    const expectedFinalCount = initialVideoCount + videos.length;
    if (finalCount !== expectedFinalCount) {
      throw new Error(
        `[video-insert] 视频节点数量复核失败: 期望 ${expectedFinalCount} (原有 ${initialVideoCount} + 新增 ${videos.length}), 实际 ${finalCount}`
      );
    }

    const orderCheck = await evaluatePage<{ verified: boolean; reason?: string } | null>(session, `(() => {
      const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
      const audit = window[${JSON.stringify(auditKey)}];
      if (!editor || !audit || !Array.isArray(audit.nodes)) return { verified: false, reason: 'audit-missing' };
      if (audit.nodes.length !== ${videos.length}) {
        return { verified: false, reason: '审计视频节点数量为 ' + audit.nodes.length };
      }
      for (let i = 0; i < audit.nodes.length; i++) {
        const node = audit.nodes[i];
        if (!node || !node.isConnected || !editor.contains(node)) {
          return { verified: false, reason: '第 ' + (i + 1) + ' 个视频节点已脱离编辑器' };
        }
        if (i > 0) {
          const rel = audit.nodes[i - 1].compareDocumentPosition(node);
          if (!(rel & 4) || (rel & 1) || (rel & 2) || (rel & 16)) {
            return { verified: false, reason: '第 ' + i + ' 与 ' + (i + 1) + ' 个视频 DOM 顺序异常' };
          }
        }
      }
      return { verified: true };
    })()`).catch(() => null);
    if (orderCheck && orderCheck.verified === false) {
      throw new Error(`[video-insert] 视频最终顺序复核失败: ${orderCheck.reason || 'unknown'}`);
    }

    return { inserted, expected: videos.length };
  } finally {
    await evaluatePage(session, `try{delete window[${JSON.stringify(auditKey)}]}catch{}`).catch(() => {});
  }
}
