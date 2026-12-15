/**
 * scripts/video-insert.test.ts
 * 微信公众号视频插入离线模拟测试（Mock CDP，不启动浏览器、不访问草稿）。
 *
 * 覆盖： #js_editor_insertvideo 点击、上传入口、隐藏 input[type=file] 设置、标题 input 设置、
 * 未实名分支、锚点删除时机与失败清理、上传超时/重试、多视频顺序、位置/数量复核与可观测性日志。
 */

import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  insertVideosIntoProseMirror,
  classifyVideoDialogSnapshot,
  verifyVideoPreservation,
  VIDEO_UNVERIFIED_MESSAGE,
} from './video-insert.ts';
import type { EditorSession } from './editor-features.ts';

interface MockMode {
  videoButtonExists?: boolean;
  uploadTabExists?: boolean;
  hasVideoFileInput?: boolean;
  videoInputNodeId?: number;
  unverifiedStage?: 'open' | 'upload-tab' | null;
  readyAfterPolls?: number;
  neverUploadReady?: boolean;
  uploadFails?: boolean;
  confirmDisabled?: boolean;
  titleInputExists?: boolean;
  anchorDeleteFails?: boolean;
  backspaceWorks?: boolean;
  misplaceOnConfirm?: number;
  orderErrorOnConfirm?: number;
  insertNeverAppears?: boolean;
  extraVideoOnConfirm?: boolean;
  finalOrderCheckFails?: boolean;
}

/** 以真实页面状态机驱动的 Mock CDP 页面；Runtime.evaluate 按表达式语义返回结果并推进状态。 */
class MockVideoPage {
  editorText: string;
  mode: MockMode;
  state: 'closed' | 'dialog-open' | 'waiting-file' | 'uploading' | 'ready' | 'unverified' | 'failed' = 'closed';
  selection: { start: number; end: number; text: string } | null = null;
  videos: Array<{ index: number }> = [];
  events: string[] = [];
  fileInputsSet: Array<{ nodeId: number; files: string[]; selector?: string }> = [];
  titleValue = '';
  titleInputSet = false;
  detectPolls = 0;
  locateOrder: string[] = [];
  clickCounts = { video: 0, upload: 0, confirm: 0 };
  lastWaitResult: { status: string; count?: number; reason?: string } | null = null;
  queriedSelectors: string[] = [];

  constructor(editorText: string, mode: MockMode = {}) {
    this.editorText = editorText;
    this.mode = mode;
  }

  createSession(): EditorSession {
    const session: EditorSession = {
      sessionId: 'video-mock',
      targetId: 'tab-video-mock',
      cdp: {
        send: async <T = any>(method: string, params?: Record<string, any>): Promise<T> => {
          if (method === 'Runtime.evaluate') {
            return { result: { value: this.evaluate(String(params?.expression || '')) } } as unknown as T;
          }
          if (method === 'DOM.getDocument') return { root: { nodeId: 1 } } as unknown as T;
          if (method === 'DOM.querySelector') {
            const selector = String(params?.selector || '');
            this.queriedSelectors.push(selector);
            if (this.mode.hasVideoFileInput === false) return { nodeId: 0 } as unknown as T;
            if (selector.includes('accept*="video"')) {
              return { nodeId: this.mode.videoInputNodeId ?? 77 } as unknown as T;
            }
            return { nodeId: 0 } as unknown as T;
          }
          if (method === 'DOM.setFileInputFiles') {
            const files = Array.from(params?.files || []) as string[];
            this.fileInputsSet.push({ nodeId: Number(params?.nodeId), files });
            this.events.push(`set-file:${path.basename(files[0] || '')}`);
            if (this.mode.uploadFails) {
              this.state = 'failed';
            } else {
              this.state = 'uploading';
              this.detectPolls = 0;
            }
            return {} as unknown as T;
          }
          if (method === 'Input.insertText') {
            const text = String(params?.text || '');
            if (text.startsWith('⟦_anchor_vid_')) this.events.push('insert-anchor');
            else if (/^WECHATVIDPH_\d+$/.test(text)) this.events.push('restore-placeholder');
            if (this.selection) {
              this.editorText = this.editorText.slice(0, this.selection.start) + text + this.editorText.slice(this.selection.end);
              this.selection = null;
            }
            return {} as unknown as T;
          }
          if (method === 'Input.dispatchKeyEvent') {
            if (params?.type === 'keyDown' && params?.key === 'Backspace') {
              if (this.selection && this.mode.backspaceWorks !== false) {
                this.editorText = this.editorText.slice(0, this.selection.start) + this.editorText.slice(this.selection.end);
                this.events.push('backspace-delete');
              }
              this.selection = null;
            }
            return {} as unknown as T;
          }
          return {} as unknown as T;
        },
      },
    };
    return session;
  }

  private snapshot() {
    return { count: this.videos.length, positions: this.videos.map((_, i) => i * 10) };
  }

  private dialogSnapshot() {
    if (this.state === 'uploading') {
      this.detectPolls++;
      if (!this.mode.neverUploadReady && this.detectPolls >= (this.mode.readyAfterPolls ?? 1)) {
        this.state = 'ready';
      }
    }
    switch (this.state) {
      case 'unverified':
        return { text: '插入视频\n该公众号尚未实名，暂时无法上传视频', confirmEnabled: 0, hasPreview: false };
      case 'failed':
        return { text: '插入视频\n上传失败，请重试', confirmEnabled: 0, hasPreview: false };
      case 'uploading':
        return { text: '插入视频\n正在上传 35%', confirmEnabled: 0, hasPreview: true };
      case 'ready':
        return {
          text: '插入视频\n上传成功',
          confirmEnabled: this.mode.confirmDisabled ? 0 : 1,
          hasPreview: true,
        };
      case 'dialog-open':
      case 'waiting-file':
        return { text: '插入视频', confirmEnabled: 0, hasPreview: false };
      default:
        return { text: '', confirmEnabled: 0, hasPreview: false };
    }
  }

  private clickVideoButton() {
    if (this.mode.videoButtonExists === false) return false;
    this.clickCounts.video++;
    this.events.push('click-video');
    if (this.mode.unverifiedStage === 'open') this.state = 'unverified';
    else this.state = 'dialog-open';
    return true;
  }

  private clickText(labels: string[]) {
    if (labels.includes('上传视频') || labels.includes('本地上传')) {
      this.clickCounts.upload++;
      if (this.mode.uploadTabExists === false || this.state === 'unverified') return false;
      this.events.push('click-upload');
      if (this.mode.unverifiedStage === 'upload-tab') this.state = 'unverified';
      else this.state = 'waiting-file';
      return true;
    }
    if (labels.includes('确定') || labels.includes('插入')) {
      this.clickCounts.confirm++;
      if (this.mode.confirmDisabled || this.state !== 'ready') return false;
      this.events.push('click-confirm');
      this.performInsert();
      return true;
    }
    return false;
  }

  private performInsert() {
    const videoNumber = this.videos.length + 1;
    if (this.mode.orderErrorOnConfirm === videoNumber) {
      this.lastWaitResult = { status: 'order-error', reason: 'forced-out-of-order', count: this.videos.length };
      return;
    }
    if (this.mode.misplaceOnConfirm === videoNumber) {
      this.lastWaitResult = { status: 'misplaced', count: this.videos.length };
      return;
    }
    if (this.mode.insertNeverAppears) {
      this.lastWaitResult = { status: 'pending', count: this.videos.length };
      return;
    }
    this.videos.push({ index: videoNumber });
    if (this.mode.extraVideoOnConfirm) this.videos.push({ index: videoNumber + 100 });
    this.lastWaitResult = { status: 'inserted', count: this.videos.length };
  }

  private waitResult() {
    if (this.lastWaitResult) return this.lastWaitResult;
    return { status: 'pending', count: this.videos.length };
  }

  private selectRange(text: string, start: number, end: number) {
    this.selection = { start, end, text };
  }

  private selectMarker(marker: string): boolean {
    const index = this.editorText.indexOf(marker);
    if (index < 0) return false;
    this.selectRange(marker, index, index + marker.length);
    return true;
  }

  private deleteMarker(marker: string): boolean {
    if (this.mode.anchorDeleteFails) return false;
    const index = this.editorText.indexOf(marker);
    if (index < 0) return true;
    this.editorText = this.editorText.slice(0, index) + this.editorText.slice(index + marker.length);
    this.selection = null;
    this.events.push('exec-delete-anchor');
    return true;
  }

  private evaluate(expr: string): any {
    // 离线编译检查：确保生产模块发送的页面脚本语法有效（不执行，避免依赖 DOM 实现）
    if (!expr.trim().startsWith('try{')) {
      new Function(`return ${expr}`);
    }
    if (expr.includes('delete window[')) return true;
    if (expr.includes('anchor.oldVideos = new Set')) return true;

    // locatePlaceholderAndSetAnchor: 选中占位符并返回 expectedText
    if (expr.includes('return { expectedText: text.slice')) {
      const target = JSON.parse(expr.match(/const target = ("(?:[^"\\]|\\.)*");/)![1]!);
      const marker = JSON.parse(expr.match(/const marker = ("(?:[^"\\]|\\.)*");/)![1]!);
      const text = this.editorText;
      const matches: number[] = [];
      for (let i = 0; i < text.length; ) {
        const idx = text.indexOf(target, i);
        if (idx < 0) break;
        i = idx + target.length;
        if (/\d/.test(text[idx + target.length] || '')) continue;
        matches.push(idx);
      }
      if (matches.length !== 1 || text.includes(marker)) return null;
      const start = matches[0]!;
      this.selectRange(target, start, start + target.length);
      this.locateOrder.push(target);
      return { expectedText: text.slice(0, start) + marker + text.slice(start + target.length) };
    }
    // 选区抖动检查
    if (expr.includes('selection.toString() ===')) {
      const expected = JSON.parse(expr.match(/selection\.toString\(\) === (".*");/)![1]!);
      return !!this.selection && this.selection.text === expected;
    }
    // 原生输入替换后文本比对
    if (expr.includes('?.textContent ===')) {
      const expected = JSON.parse(expr.match(/textContent === (".*")/)![1]!);
      return this.editorText === expected;
    }
    // 视频快照表达式（导出函数使用）
    if (expr.includes('normalizedLength')) return this.snapshot();

    // waitForVideoInserted 的页面状态判定
    if (expr.includes('let markerNode = null')) return this.waitResult();

    // 逻辑视频节点计数
    if (expr.includes('return all.filter(el => !all.some(other => other !== el && other.contains(el))).length')) {
      return this.videos.length;
    }

    // 点击 #js_editor_insertvideo
    if (expr.includes('#js_editor_insertvideo')) return this.clickVideoButton();

    // clickText（上传入口/确认按钮）
    if (expr.includes('const labels =')) {
      const labels = JSON.parse(expr.match(/const labels = (\[[^\n]*\]);/)![1]!);
      return this.clickText(labels);
    }

    // 对话框状态快照
    if (expr.includes('confirmEnabled: confirm.length')) return this.dialogSnapshot();

    // 标题 input 设置
    if (expr.includes("HTMLInputElement.prototype, 'value'")) {
      if (this.mode.titleInputExists === false) return false;
      const title = JSON.parse(expr.match(/setter\.call\(target, ("(?:[^"\\]|\\.)*")\)/)![1]!);
      this.titleValue = title;
      this.titleInputSet = true;
      this.events.push(`set-title:${title}`);
      return true;
    }

    // removeAnchorText / restorePlaceholder 兜底：execCommand('delete') 删除锚点
    if (expr.includes("document.execCommand('delete')")) {
      const marker = expr.match(/⟦_anchor_vid_[^⟧]*⟧/)![0];
      const ok = this.deleteMarker(marker);
      if (ok) {
        const remaining = (this.editorText.match(/⟦_anchor_vid_[^⟧]*⟧/g) || []).length;
        return remaining === 0;
      }
      return false;
    }

    // restorePlaceholderFromAnchor: 选中锚点准备用原生输入恢复占位符
    if (expr.includes('if (!editor || !(editor.textContent') && expr.includes('const marker =')) {
      const marker = expr.match(/⟦_anchor_vid_[^⟧]*⟧/)![0];
      return this.selectMarker(marker);
    }

    // 恢复后状态检查
    if (expr.includes('anchorGone')) {
      const marker = expr.match(/⟦_anchor_vid_[^⟧]*⟧/)![0];
      return {
        markerPresent: this.editorText.includes(marker),
        anchorGone: !this.editorText.includes(marker),
      };
    }

    // 锚点是否已消失的布尔检查
    if (expr.includes('return !!editor && !((editor.textContent')) {
      const marker = expr.match(/⟦_anchor_vid_[^⟧]*⟧/)![0];
      return !this.editorText.includes(marker);
    }

    // removeAnchorText 兜底：选中锚点后用原生 Backspace
    if (expr.includes("if (!editor) return false;") && expr.includes('selection.addRange(range)') && expr.includes('const marker =')) {
      const marker = expr.match(/⟦_anchor_vid_[^⟧]*⟧/)![0];
      if (!this.editorText.includes(marker)) return true;
      this.selectMarker(marker);
      return true;
    }

    // 最终残留占位符检查
    if (expr.includes('innerText || editor.textContent') && expr.includes('WECHATVIDPH_')) {
      return (this.editorText.match(/WECHATVIDPH_\d+/g) || []);
    }
    // 最终残留锚点检查
    if (expr.includes('_anchor_vid_') && expr.includes('return text.match')) {
      return (this.editorText.match(/⟦_anchor_vid_[^⟧]*⟧/g) || []);
    }
    // 最终顺序审计
    if (expr.includes('audit-missing')) {
      if (this.mode.finalOrderCheckFails) return { verified: false, reason: 'forced-audit-order-fail' };
      return { verified: true };
    }

    return undefined;
  }
}

const tmpDirs: string[] = [];
function makeVideoFile(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-insert-test-'));
  tmpDirs.push(dir);
  const file = path.join(dir, name);
  fs.writeFileSync(file, Buffer.from([0, 1, 2, 3]));
  return file;
}

async function captureConsole<T>(fn: () => Promise<T>): Promise<{ result?: T; error?: any; logs: string[]; warnLogs: string[]; errorLogs: string[] }> {
  const logs: string[] = [];
  const warnLogs: string[] = [];
  const errorLogs: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  console.log = (...args: any[]) => logs.push(args.map(String).join(' '));
  console.warn = (...args: any[]) => warnLogs.push(args.map(String).join(' '));
  console.error = (...args: any[]) => errorLogs.push(args.map(String).join(' '));
  try {
    const result = await fn();
    return { result, logs, warnLogs, errorLogs };
  } catch (error) {
    return { error, logs, warnLogs, errorLogs };
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
  }
}

beforeEach(() => {});
afterEach(() => {
  while (tmpDirs.length) {
    const dir = tmpDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('video-insert 对话框状态与快照纯函数', () => {
  it('对话框标题「插入视频」/上传中/确认按钮禁用均不得误判 ready', () => {
    expect(classifyVideoDialogSnapshot({ text: '插入视频', confirmEnabled: 0, hasPreview: false })).toBe('pending');
    expect(classifyVideoDialogSnapshot({ text: '插入视频\n正在上传 35%', confirmEnabled: 0, hasPreview: true })).toBe('uploading');
    expect(classifyVideoDialogSnapshot({ text: '插入视频\n上传成功', confirmEnabled: 0, hasPreview: true })).toBe('pending');
    expect(classifyVideoDialogSnapshot({ text: '插入视频\n上传成功', confirmEnabled: 1, hasPreview: true })).toBe('ready');
    expect(classifyVideoDialogSnapshot({ text: '公众号未完成实名认证，无法上传视频', confirmEnabled: 0, hasPreview: false })).toBe('unverified');
    expect(classifyVideoDialogSnapshot({ text: '上传失败：格式不支持', confirmEnabled: 0, hasPreview: false })).toBe('failed');
  });

  it('verifyVideoPreservation 严格校验数量/位置/顺序，0 视频时残留旧视频也必须失败', () => {
    expect(verifyVideoPreservation(2, { count: 2, positions: [3, 9] }, { count: 2, positions: [3, 9] })).toEqual({ ok: true });
    expect(verifyVideoPreservation(0, { count: 0, positions: [] }, { count: 0, positions: [] })).toEqual({ ok: true });
    // 旧 batch 用 >= 会放过 expected=0 但重开仍有残留视频的情况
    expect(verifyVideoPreservation(0, { count: 0, positions: [] }, { count: 1, positions: [5] }).ok).toBe(false);
    expect(verifyVideoPreservation(2, null, { count: 1, positions: [3] }).ok).toBe(false);
    expect(verifyVideoPreservation(2, null, { count: 2, positions: [9, 3] }).ok).toBe(false);
    expect(verifyVideoPreservation(2, { count: 2, positions: [3, 9] }, { count: 2, positions: [4, 9] }).ok).toBe(false);
    expect(verifyVideoPreservation(2, { count: 1, positions: [3] }, { count: 2, positions: [3, 9] }).ok).toBe(false);
  });
});

describe('insertVideosIntoProseMirror 离线 Mock CDP 流程', () => {
  const baseOptions = { dialogSettleMs: 0, pollIntervalMs: 5, uploadTimeoutMs: 200, insertTimeoutMs: 200 };

  it('单视频成功：走 #js_editor_insertvideo → 本地上传 → input 设置 → 标题 → 确认 → 锚点删除', async () => {
    const file = makeVideoFile('demo.mp4');
    const page = new MockVideoPage('正文开始 WECHATVIDPH_1 正文结束', { readyAfterPolls: 2 });
    const session = page.createSession();
    const { result, error, logs } = await captureConsole(() =>
      insertVideosIntoProseMirror(
        session,
        [{ placeholder: 'WECHATVIDPH_1', localPath: file, title: '演示视频' }],
        baseOptions
      )
    );
    expect(error).toBeUndefined();
    expect(result).toEqual({ inserted: 1, expected: 1 });
    expect(page.clickCounts.video).toBe(1);
    expect(page.clickCounts.upload).toBe(1);
    expect(page.clickCounts.confirm).toBe(1);
    expect(page.videos).toHaveLength(1);
    // 隐藏视频 input 必须按 video accept 查询并设置绝对路径
    expect(page.queriedSelectors.some(s => s.includes('accept*="video"'))).toBe(true);
    expect(page.fileInputsSet).toEqual([{ nodeId: 77, files: [file] }]);
    // 标题 input 通过原生 setter 设置
    expect(page.titleInputSet).toBe(true);
    expect(page.titleValue).toBe('演示视频');
    // 锚点已删除且无占位符残留
    expect(page.editorText).toBe('正文开始  正文结束');
    expect(page.editorText).not.toContain('⟦_anchor_vid_');
    expect(page.editorText).not.toContain('WECHATVIDPH_');
    // 锚点删除必须发生在确认插入之后
    const confirmIdx = page.events.indexOf('click-confirm');
    const deleteIdx = page.events.indexOf('exec-delete-anchor');
    expect(confirmIdx).toBeGreaterThan(-1);
    expect(deleteIdx).toBeGreaterThan(confirmIdx);
    // 可观测性：有开始/成功日志，含文件名与耗时
    expect(logs.some(l => l.includes('开始处理视频 1/1') && l.includes('demo.mp4'))).toBe(true);
    expect(logs.some(l => l.includes('✅ 视频已插入 (1/1)') && l.includes('耗时'))).toBe(true);
  });

  it('多视频按占位符顺序逐个插入（含下一占位符顺序复核）', async () => {
    const file1 = makeVideoFile('a.mp4');
    const file2 = makeVideoFile('b.mov');
    const page = new MockVideoPage('前 WECHATVIDPH_1 中 WECHATVIDPH_2 后', { readyAfterPolls: 1 });
    const session = page.createSession();
    const { result, error, logs } = await captureConsole(() =>
      insertVideosIntoProseMirror(
        session,
        [
          { placeholder: 'WECHATVIDPH_1', localPath: file1, title: '第一段' },
          { placeholder: 'WECHATVIDPH_2', localPath: file2 },
        ],
        baseOptions
      )
    );
    expect(error).toBeUndefined();
    expect(result).toEqual({ inserted: 2, expected: 2 });
    expect(page.locateOrder).toEqual(['WECHATVIDPH_1', 'WECHATVIDPH_2']);
    expect(page.videos).toHaveLength(2);
    expect(page.clickCounts.confirm).toBe(2);
    expect(page.fileInputsSet.map(x => path.basename(x.files[0]!))).toEqual(['a.mp4', 'b.mov']);
    expect(page.titleValue).toBe('第一段');
    expect(page.editorText).toBe('前  中  后');
    expect(page.editorText).not.toContain('⟦_anchor_vid_');
    expect(page.editorText).not.toContain('WECHATVIDPH_');
    expect(logs.some(l => l.includes('✅ 视频已插入 (2/2)'))).toBe(true);
  });

  it('未实名：点击视频按钮后无上传入口即快速拦截并恢复占位符，可修正后重试', async () => {
    const file = makeVideoFile('demo.mp4');
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', {
      unverifiedStage: 'open',
      uploadTabExists: false,
      readyAfterPolls: 1,
    });
    const session = page.createSession();
    const started = Date.now();
    const { error, logs } = await captureConsole(() =>
      insertVideosIntoProseMirror(session, [{ placeholder: 'WECHATVIDPH_1', localPath: file }], baseOptions)
    );
    expect(error).toBeTruthy();
    expect(String(error.message)).toContain('尚未实名');
    expect(String(error.message)).toContain('第 1/1 个视频处理失败');
    expect(String(error.message)).toContain('open-upload-tab');
    expect(String(error.message)).toContain('demo.mp4');
    expect(Date.now() - started).toBeLessThan(2000);
    expect(page.fileInputsSet).toHaveLength(0);
    // 失败清理：锚点恢复为原始占位符，无 ⟦_anchor_vid_…⟧ 残留
    expect(page.editorText).toBe('正文 WECHATVIDPH_1 尾');
    expect(page.editorText).not.toContain('⟦_anchor_vid_');
    expect(logs.some(l => l.includes('开始处理视频 1/1'))).toBe(true);

    // 模拟账号完成实名后同一页重试：必须成功且不产生重复视频/锚点
    page.mode.unverifiedStage = null;
    page.mode.uploadTabExists = true;
    page.state = 'closed';
    page.lastWaitResult = null;
    const retry = await captureConsole(() =>
      insertVideosIntoProseMirror(session, [{ placeholder: 'WECHATVIDPH_1', localPath: file }], baseOptions)
    );
    expect(retry.error).toBeUndefined();
    expect(retry.result).toEqual({ inserted: 1, expected: 1 });
    expect(page.videos).toHaveLength(1);
    expect(page.editorText).toBe('正文  尾');
    expect(page.editorText).not.toContain('⟦_anchor_vid_');
    expect(page.editorText).not.toContain('WECHATVIDPH_');
  });

  it('未实名：上传入口已点开但在等待 file input 阶段出现未实名提示时也能识别', async () => {
    const file = makeVideoFile('demo.mp4');
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', {
      unverifiedStage: 'upload-tab',
      hasVideoFileInput: false,
    });
    const session = page.createSession();
    const { error } = await captureConsole(() =>
      insertVideosIntoProseMirror(session, [{ placeholder: 'WECHATVIDPH_1', localPath: file }], baseOptions)
    );
    expect(error).toBeTruthy();
    expect(String(error.message)).toContain('尚未实名');
    expect(String(error.message)).toContain('set-video-file');
    expect(page.editorText).toBe('正文 WECHATVIDPH_1 尾');
    expect(page.editorText).not.toContain('⟦_anchor_vid_');
  });

  it('上传超时：带阶段/文件上下文抛错，恢复占位符后重试成功', async () => {
    const file = makeVideoFile('slow.mp4');
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', { neverUploadReady: true });
    const session = page.createSession();
    const { error } = await captureConsole(() =>
      insertVideosIntoProseMirror(
        session,
        [{ placeholder: 'WECHATVIDPH_1', localPath: file }],
        { dialogSettleMs: 0, pollIntervalMs: 5, uploadTimeoutMs: 40, insertTimeoutMs: 40 }
      )
    );
    expect(error).toBeTruthy();
    expect(String(error.message)).toContain('wait-upload-ready');
    expect(String(error.message)).toContain('slow.mp4');
    expect(String(error.message)).toContain('等待时限内未就绪');
    expect(page.fileInputsSet).toHaveLength(1);
    expect(page.editorText).toBe('正文 WECHATVIDPH_1 尾');
    expect(page.editorText).not.toContain('⟦_anchor_vid_');

    // 网络/转码恢复后重试成功
    page.mode.neverUploadReady = false;
    page.mode.readyAfterPolls = 1;
    page.state = 'closed';
    page.detectPolls = 0;
    page.lastWaitResult = null;
    const retry = await captureConsole(() =>
      insertVideosIntoProseMirror(session, [{ placeholder: 'WECHATVIDPH_1', localPath: file }], baseOptions)
    );
    expect(retry.error).toBeUndefined();
    expect(retry.result).toEqual({ inserted: 1, expected: 1 });
    expect(page.videos).toHaveLength(1);
    expect(page.editorText).toBe('正文  尾');
  });

  it('平台返回上传失败时抛错并清理锚点', async () => {
    const file = makeVideoFile('bad.exe.mp4');
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', { uploadFails: true });
    const session = page.createSession();
    const { error } = await captureConsole(() =>
      insertVideosIntoProseMirror(session, [{ placeholder: 'WECHATVIDPH_1', localPath: file }], baseOptions)
    );
    expect(error).toBeTruthy();
    expect(String(error.message)).toContain('上传失败');
    expect(String(error.message)).toContain('wait-upload-ready');
    expect(page.editorText).toBe('正文 WECHATVIDPH_1 尾');
    expect(page.editorText).not.toContain('⟦_anchor_vid_');
  });

  it('锚点删除失败不得静默成功：返回错误并指出锚点清理失败', async () => {
    const file = makeVideoFile('demo.mp4');
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', { anchorDeleteFails: true, backspaceWorks: false });
    const session = page.createSession();
    const { error, errorLogs } = await captureConsole(() =>
      insertVideosIntoProseMirror(session, [{ placeholder: 'WECHATVIDPH_1', localPath: file }], baseOptions)
    );
    expect(error).toBeTruthy();
    expect(String(error.message)).toContain('锚点文本删除失败');
    expect(String(error.message)).toContain('remove-anchor');
    expect(page.videos).toHaveLength(1);
    expect(errorLogs.some(l => l.includes('失败后锚点文本清理未成功'))).toBe(true);
  });

  it('execCommand 删除锚点失败时可回退原生 Backspace 清掉锚点', async () => {
    const file = makeVideoFile('demo.mp4');
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', { anchorDeleteFails: true, backspaceWorks: true });
    const session = page.createSession();
    const { result, error } = await captureConsole(() =>
      insertVideosIntoProseMirror(session, [{ placeholder: 'WECHATVIDPH_1', localPath: file }], baseOptions)
    );
    expect(error).toBeUndefined();
    expect(result).toEqual({ inserted: 1, expected: 1 });
    expect(page.events).toContain('backspace-delete');
    expect(page.editorText).toBe('正文  尾');
    expect(page.editorText).not.toContain('⟦_anchor_vid_');
  });

  it('视频插入位置偏离占位符锚点时拦截并恢复占位符', async () => {
    const file = makeVideoFile('demo.mp4');
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', { misplaceOnConfirm: 1 });
    const session = page.createSession();
    const { error } = await captureConsole(() =>
      insertVideosIntoProseMirror(session, [{ placeholder: 'WECHATVIDPH_1', localPath: file }], baseOptions)
    );
    expect(error).toBeTruthy();
    expect(String(error.message)).toContain('位置与占位符锚点不一致');
    expect(String(error.message)).toContain('wait-video-node');
    expect(page.videos).toHaveLength(0);
    expect(page.editorText).toBe('正文 WECHATVIDPH_1 尾');
    expect(page.editorText).not.toContain('⟦_anchor_vid_');
  });

  it('多视频顺序异常时抛错并恢复当前失败视频的占位符，首个已插入视频不受影响', async () => {
    const file1 = makeVideoFile('a.mp4');
    const file2 = makeVideoFile('b.mp4');
    const page = new MockVideoPage('前 WECHATVIDPH_1 中 WECHATVIDPH_2 后', {
      orderErrorOnConfirm: 2,
      readyAfterPolls: 1,
    });
    const session = page.createSession();
    const { error } = await captureConsole(() =>
      insertVideosIntoProseMirror(
        session,
        [
          { placeholder: 'WECHATVIDPH_1', localPath: file1 },
          { placeholder: 'WECHATVIDPH_2', localPath: file2 },
        ],
        baseOptions
      )
    );
    expect(error).toBeTruthy();
    expect(String(error.message)).toContain('多视频插入顺序异常');
    expect(String(error.message)).toContain('第 2/2 个视频处理失败');
    expect(page.videos).toHaveLength(1);
    expect(page.editorText).not.toContain('⟦_anchor_vid_');
    // 第二个视频失败后应恢复 WECHATVIDPH_2，保留可重试线索
    expect(page.editorText).toContain('WECHATVIDPH_2');
    expect(page.editorText).not.toContain('WECHATVIDPH_1');
  });

  it('最终视频节点数量多于期望（嵌套/额外节点）时严格失败', async () => {
    const file = makeVideoFile('demo.mp4');
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', { extraVideoOnConfirm: true });
    const session = page.createSession();
    const { error } = await captureConsole(() =>
      insertVideosIntoProseMirror(session, [{ placeholder: 'WECHATVIDPH_1', localPath: file }], baseOptions)
    );
    expect(error).toBeTruthy();
    expect(String(error.message)).toContain('视频节点数量复核失败');
    expect(page.videos).toHaveLength(2);
  });

  it('确认插入后视频节点迟迟不出现时超时失败并清理锚点', async () => {
    const file = makeVideoFile('demo.mp4');
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', { insertNeverAppears: true });
    const session = page.createSession();
    const { error } = await captureConsole(() =>
      insertVideosIntoProseMirror(
        session,
        [{ placeholder: 'WECHATVIDPH_1', localPath: file }],
        { dialogSettleMs: 0, pollIntervalMs: 5, uploadTimeoutMs: 100, insertTimeoutMs: 30 }
      )
    );
    expect(error).toBeTruthy();
    expect(String(error.message)).toContain('wait-video-node');
    expect(String(error.message)).toContain('等待视频节点超时');
    expect(page.editorText).toBe('正文 WECHATVIDPH_1 尾');
    expect(page.editorText).not.toContain('⟦_anchor_vid_');
  });

  it('界面缺少视频 input 时在 fileInputTimeoutMs 内超时报错并恢复占位符', async () => {
    const file = makeVideoFile('demo.mp4');
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', { hasVideoFileInput: false });
    const session = page.createSession();
    const { error } = await captureConsole(() =>
      insertVideosIntoProseMirror(
        session,
        [{ placeholder: 'WECHATVIDPH_1', localPath: file }],
        { dialogSettleMs: 0, pollIntervalMs: 5, uploadTimeoutMs: 100, fileInputTimeoutMs: 30 }
      )
    );
    expect(error).toBeTruthy();
    expect(String(error.message)).toContain('set-video-file');
    expect(String(error.message)).toContain('未找到视频上传的 input');
    expect(page.editorText).toBe('正文 WECHATVIDPH_1 尾');
    expect(page.editorText).not.toContain('⟦_anchor_vid_');
  });

  it('空视频列表直接返回 0/0 不访问页面', async () => {
    const page = new MockVideoPage('正文', {});
    const session = page.createSession();
    const result = await insertVideosIntoProseMirror(session, [], baseOptions);
    expect(result).toEqual({ inserted: 0, expected: 0 });
    expect(page.queriedSelectors).toHaveLength(0);
  });
});
