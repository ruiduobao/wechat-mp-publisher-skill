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

/** 直接点击微信编辑器的视频按钮（新版 DOM 固定为 #js_editor_insertvideo）。 */
async function clickVideoButton(session: EditorSession): Promise<boolean> {
  const clicked = await evaluatePage<boolean>(session, `(() => {
    const el = document.querySelector('#js_editor_insertvideo');
    if (!el) return false;
    el.scrollIntoView({ block: 'center' });
    el.click();
    return true;
  })()`).catch(() => false);
  if (clicked) return true;
  return clickText(session, ['视频'], true);
}

/** 在页面上查找可见且文本精确匹配的点击目标；toolbarOnly 时限制在正文编辑器上方区域。 */
async function clickText(session: EditorSession, labels: string[], toolbarOnly = false): Promise<boolean> {
  const clicked = await evaluatePage<boolean>(session, `(() => {
    const labels = ${JSON.stringify(labels)};
    const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
    const editorTop = editor ? editor.getBoundingClientRect().top : Infinity;
    const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && s.pointerEvents !== 'none'; };
    const isEnabled = el => {
      if (!el) return false;
      const control = (el.closest && el.closest('button,[role=button],a')) || el;
      if (control.disabled === true) return false;
      if (control.getAttribute && control.getAttribute('aria-disabled') === 'true') return false;
      const cls = typeof control.className === 'string' ? control.className : (control.getAttribute && control.getAttribute('class')) || '';
      if (/(?:^|[\\s_-])disabled(?:$|[\\s_-])/i.test(cls)) return false;
      return true;
    };
    const candidates = Array.from(document.querySelectorAll('button,a,div,span,li'))
      .filter(el => visible(el) && labels.includes((el.textContent || '').trim()) && isEnabled(el))
      .filter(el => !${toolbarOnly} || el.getBoundingClientRect().bottom <= editorTop + 8)
      .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
    const target = candidates[0];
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
  if (/尚未实名|未实名|未完成实名|未授权使用切换账号/.test(text)) return 'unverified';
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

async function findFileInput(session: EditorSession, accept: string): Promise<number | null> {
  const doc = await session.cdp.send<{ root: { nodeId: number } }>('DOM.getDocument', { depth: -1, pierce: true }, { sessionId: session.sessionId });
  const node = await session.cdp.send<{ nodeId: number }>('DOM.querySelector', {
    nodeId: doc.root.nodeId,
    selector: `input[type="file"][accept*="${accept}"]`,
  }, { sessionId: session.sessionId }).catch(() => null);
  return node?.nodeId || null;
}

async function setVideoFile(session: EditorSession, file: string, timeoutMs: number, pollIntervalMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const nodeId = await findFileInput(session, 'video');
    if (nodeId) {
      await session.cdp.send('DOM.setFileInputFiles', { nodeId, files: [file] }, { sessionId: session.sessionId });
      return;
    }
    // 未实名账号点击「视频」后常直接弹出提示框而没有上传 input，必须在等待 input 时识别
    const state = await detectVideoDialogState(session);
    if (state === 'unverified') {
      await dumpVideoDebug(session, 'account-unverified');
      throw new Error(VIDEO_UNVERIFIED_MESSAGE);
    }
    if (state === 'failed') {
      await dumpVideoDebug(session, 'upload-failed');
      throw new Error('[video-insert] 视频上传失败或被平台拒绝（格式/大小/转码）');
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(Math.max(1, pollIntervalMs), remaining));
  }
  const finalState = await detectVideoDialogState(session);
  if (finalState === 'unverified') {
    await dumpVideoDebug(session, 'account-unverified');
    throw new Error(VIDEO_UNVERIFIED_MESSAGE);
  }
  if (finalState === 'failed') {
    await dumpVideoDebug(session, 'upload-failed');
    throw new Error('[video-insert] 视频上传失败或被平台拒绝（格式/大小/转码）');
  }
  await dumpVideoDebug(session, 'file-input-missing');
  throw new Error(`[video-insert] 未找到视频上传的 input[type=file] 控件 (等待 ${timeoutMs}ms)`);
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
  return clickText(session, ['确定', '插入'], false);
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
        if (!(await clickVideoButton(session))) {
          await dumpVideoDebug(session, 'toolbar-video-missing');
          throw new Error('[video-insert] 未找到编辑器工具栏的「视频」按钮');
        }
        if (dialogSettleMs > 0) await sleep(dialogSettleMs);

        stage = 'open-upload-tab';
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
        await setVideoFile(session, item.localPath, fileInputTimeoutMs, pollIntervalMs);

        stage = 'wait-upload-ready';
        await waitForUploadReady(session, uploadTimeoutMs, pollIntervalMs);

        stage = 'fill-title';
        if (item.title) {
          const titleFilled = await fillVideoTitle(session, item.title);
          if (!titleFilled) {
            console.warn(`[video-insert] ⚠️ 未找到视频标题输入框，跳过标题填写: ${item.title}`);
          }
        }
        const shotFile = process.env.WECHAT_VIDEO_SCREENSHOT;
        if (shotFile) await captureDialogScreenshot(session, shotFile);

        stage = 'confirm-dialog';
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
