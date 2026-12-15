/**
 * scripts/video-insert.ts
 * 微信公众号编辑器视频插入（2026-12-15）：
 * - Markdown 中独立成行的 [[VIDEO: 相对路径 | 可选标题]] 由 article-content 转成 WECHATVIDPH_n；
 * - 本模块在正文注入与图片上传完成后，选中占位符，走编辑器「视频 → 上传视频」原生流程，
 *   经隐藏 input[type=file][accept*=video] 上传本地视频，等待转码/上传就绪后确认插入；
 * - 插入后删除锚点文本，并校验正文不再残留 WECHATVIDPH_ 占位符。
 */

import path from 'node:path';
import { BODY_EDITOR_SELECTOR, evaluatePage, type EditorSession } from './editor-features.ts';
import { locatePlaceholderAndSetAnchor, type ContentVideoItem } from './article-content.ts';

export interface VideoInsertEvidence {
  inserted: number;
  expected: number;
}

export interface VideoInsertOptions {
  /** 单个视频从选择文件到确认插入的最长等待时间 */
  uploadTimeoutMs?: number;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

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
    const candidates = Array.from(document.querySelectorAll('button,a,div,span,li'))
      .filter(el => visible(el) && labels.includes((el.textContent || '').trim()))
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

async function findFileInput(session: EditorSession, accept: string): Promise<number | null> {
  const doc = await session.cdp.send<{ root: { nodeId: number } }>('DOM.getDocument', { depth: -1, pierce: true }, { sessionId: session.sessionId });
  const node = await session.cdp.send<{ nodeId: number }>('DOM.querySelector', {
    nodeId: doc.root.nodeId,
    selector: `input[type="file"][accept*="${accept}"]`,
  }, { sessionId: session.sessionId }).catch(() => null);
  return node?.nodeId || null;
}

async function setVideoFile(session: EditorSession, file: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const nodeId = await findFileInput(session, 'video');
    if (nodeId) {
      await session.cdp.send('DOM.setFileInputFiles', { nodeId, files: [file] }, { sessionId: session.sessionId });
      return;
    }
    await sleep(400);
  }
  await dumpVideoDebug(session, 'file-input-missing');
  throw new Error('[video-insert] 未找到视频上传的 input[type=file] 控件');
}

async function waitForUploadReady(session: EditorSession, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await evaluatePage<string>(session, `(() => {
      const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'; };
      const dialogs = Array.from(document.querySelectorAll('[class*=dialog],[class*=modal],[class*=pop]')).filter(visible);
      const text = dialogs.map(el => el.textContent || '').join('\\n');
      if (/尚未实名|未授权使用切换账号|未实名/.test(text)) return 'unverified';
      if (/上传失败|转码失败|视频格式不支持|文件过大/.test(text)) return 'failed';
      if (/上传成功|转码成功|插入视频/.test(text)) return 'ready';
      const confirm = Array.from(document.querySelectorAll('button,a,div,span'))
        .filter(el => visible(el) && ['确定', '插入'].includes((el.textContent || '').trim()));
      const preview = dialogs.some(el => el.querySelector('video'));
      if (confirm.length > 0 && preview) return 'ready';
      return 'pending';
    })()`).catch(() => 'pending');
    if (state === 'unverified') {
      await dumpVideoDebug(session, 'account-unverified');
      throw new Error('[video-insert] 公众号尚未实名，微信平台禁止上传视频素材；完成实名后再重试');
    }
    if (state === 'failed') {
      await dumpVideoDebug(session, 'upload-failed');
      throw new Error('[video-insert] 视频上传失败或被平台拒绝（格式/大小/转码）');
    }
    if (state === 'ready') return;
    await sleep(1000);
  }
  await dumpVideoDebug(session, 'upload-timeout');
  throw new Error('[video-insert] 视频上传/转码在等待时限内未就绪');
}

async function fillVideoTitle(session: EditorSession, title: string): Promise<void> {
  await evaluatePage<boolean>(session, `(() => {
    const visible = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const inputs = Array.from(document.querySelectorAll('input[type=text],input:not([type])')).filter(visible);
    const target = inputs.find(el => !el.value);
    if (!target) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(target, ${JSON.stringify(title)});
    target.dispatchEvent(new Event('input', { bubbles: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`).catch(() => false);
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

async function countVideoNodes(session: EditorSession): Promise<number> {
  return evaluatePage<number>(session, `(() => {
    const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
    if (!editor) return -1;
    return editor.querySelectorAll('video,iframe,mpvideo,[class*=video_iframe],[class*=mpvideo]').length;
  })()`).catch(() => -1);
}

async function waitForVideoInserted(session: EditorSession, before: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const count = await countVideoNodes(session);
    if (count > before) return true;
    await sleep(800);
  }
  await dumpVideoDebug(session, 'video-node-missing');
  return false;
}

async function removeAnchorText(session: EditorSession, marker: string): Promise<void> {
  await evaluatePage<boolean>(session, `(() => {
    const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
    const marker = ${JSON.stringify(marker)};
    if (!editor) return false;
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
      document.execCommand('delete');
      return true;
    }
    return false;
  })()`).catch(() => false);
}

export async function insertVideosIntoProseMirror(
  session: EditorSession,
  videos: ContentVideoItem[],
  options: VideoInsertOptions = {}
): Promise<VideoInsertEvidence> {
  if (!videos || videos.length === 0) return { inserted: 0, expected: 0 };
  const uploadTimeoutMs = options.uploadTimeoutMs ?? Number(process.env.WECHAT_VIDEO_UPLOAD_TIMEOUT_MS || 600_000);
  let inserted = 0;

  for (let i = 0; i < videos.length; i++) {
    const item = videos[i]!;
    const anchorId = `_anchor_vid_${i}_${Date.now()}`;
    const found = await locatePlaceholderAndSetAnchor(session, item.placeholder, anchorId);
    if (!found) throw new Error(`[video-insert] 正文中未定位到视频占位符: ${item.placeholder}`);
    const before = await countVideoNodes(session);
    try {
      if (!(await clickVideoButton(session))) {
        await dumpVideoDebug(session, 'toolbar-video-missing');
        throw new Error('[video-insert] 未找到编辑器工具栏的「视频」按钮');
      }
      await sleep(800);
      // 上传视频入口：新版为「上传视频」，旧版为「本地上传」
      if (!(await clickText(session, ['上传视频', '本地上传', '本地上传视频'], false))) {
        await dumpVideoDebug(session, 'upload-tab-missing');
        throw new Error('[video-insert] 视频对话框内未找到上传入口');
      }
      await setVideoFile(session, item.localPath, 30_000);
      await waitForUploadReady(session, uploadTimeoutMs);
      if (item.title) await fillVideoTitle(session, item.title);
      const shotFile = process.env.WECHAT_VIDEO_SCREENSHOT;
      if (shotFile) await captureDialogScreenshot(session, shotFile);
      if (!(await confirmDialog(session))) {
        await dumpVideoDebug(session, 'confirm-missing');
        throw new Error('[video-insert] 视频对话框未找到「确定/插入」按钮');
      }
      if (!(await waitForVideoInserted(session, before, 90_000))) {
        throw new Error(`[video-insert] 视频插入后未检测到视频节点: ${path.basename(item.localPath)}`);
      }
      await removeAnchorText(session, `⟦${anchorId}⟧`);
      inserted++;
      await sleep(500);
    } finally {
      await evaluatePage(session, `try{delete window[${JSON.stringify(anchorId)}]}catch{}`).catch(() => {});
    }
  }

  const residual = await evaluatePage<string[]>(session, `(() => {
    const editor = document.querySelector(${JSON.stringify(BODY_EDITOR_SELECTOR)});
    const text = editor ? editor.innerText || '' : '';
    return text.match(/WECHATVIDPH_\\d+/g) || [];
  })()`).catch(() => []);
  if (residual && residual.length > 0) {
    throw new Error(`[video-insert] 正文仍残留视频占位符: ${residual.join(', ')}`);
  }

  return { inserted, expected: videos.length };
}
