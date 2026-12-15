/**
 * scripts/video-insert.test.ts
 * 微信公众号视频插入离线模拟测试（Mock CDP，不启动浏览器、不访问草稿）。
 *
 * 覆盖： #js_editor_insertvideo 真实鼠标点击/重试、clickText 可交互元素选择、上传入口、
 * 新增/非图片 input[type=file] 选择、videomsg_edit 新标签页上传/封面/标题/协议/保存/继续提交/已通过轮询/
 * 重开对话框标题精确匹配与真实鼠标选中、未实名分支、锚点删除时机与失败清理、上传超时/重试、
 * 多视频顺序、位置/数量复核与可观测性日志。
 */

import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  insertVideosIntoProseMirror,
  classifyVideoDialogSnapshot,
  classifyVideoPopupSnapshot,
  classifyVideoListStatus,
  clickText,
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
  // 视频按钮真实鼠标/对话框重试
  mouseClickBlocked?: boolean;
  dialogOpenFailures?: number;
  // file input 兼容模式
  existingImageFileInput?: boolean;
  existingImageAccept?: string;
  newFileInputAccept?: string | null;
  // 新标签页（videomsg_edit）流程
  openPopup?: boolean;
  residualPopupTargets?: number;
  popupFileInputAccept?: string;
  popupUploadFails?: boolean;
  popupUploadNeverReady?: boolean;
  popupCoverMissing?: boolean;
  popupTitleInputExists?: boolean;
  agreementMissing?: boolean;
  popupSaveMissing?: boolean;
  popupListStatus?: 'ready' | 'failed' | 'never';
  popupListReadyAfterPolls?: number;
  materialWrongTitle?: boolean;
  materialCheckboxFailsOnce?: boolean;
  popupListReadyOnlyAfterReload?: boolean;
  popupSlowNavMs?: number;
  popupReloadFailsOnce?: boolean;
  materialMissingFirstOpen?: boolean;
  preSelectedOldItems?: number;
  dialogDisappearsBeforeConfirm?: boolean;
  unselectedBeforeConfirm?: boolean;
}

function acceptIsImageOnly(accept: string): boolean {
  const tokens = String(accept || '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) return false;
  const imageExt = /^\.?(jpe?g|png|gif|webp|bmp|svg|ico|heic|avif)$/i;
  return tokens.every(t => t.startsWith('image/') || (!t.includes('/') && imageExt.test(t)));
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
  popupFileInputsSet: Array<{ nodeId: number; files: string[] }> = [];
  titleValue = '';
  titleInputSet = false;
  detectPolls = 0;
  locateOrder: string[] = [];
  clickCounts = { video: 0, upload: 0, confirm: 0 };
  lastWaitResult: { status: string; count?: number; reason?: string } | null = null;
  queriedSelectors: string[] = [];
  mouseClicks = 0;
  elClickAttempts = 0;
  dialogFailuresRemaining = 0;

  mainSelectedNodeId: number | null = null;
  popupSelectedNodeId: number | null = null;

  targets: Array<{ targetId: string; type: string; url: string }> = [
    { targetId: 'video-mock-main', type: 'page', url: 'https://mp.weixin.qq.com/cgi-bin/appmsg?t=appmsg&action=edit' },
  ];
  attachedTargets: string[] = [];
  closedTargets: string[] = [];
  activatedTargets: string[] = [];
  private popupTargetId = 'popup-target-new';
  private popupSessionId = 'video-mock-popup-session';

  popupState:
    | 'closed'
    | 'waiting-file'
    | 'uploading'
    | 'ready'
    | 'failed'
    | 'confirm-submit'
    | 'list-transcoding'
    | 'list-ready'
    | 'list-failed'
    = 'closed';
  popupUploadPolls = 0;
  popupListPolls = 0;
  popupTitle = '';
  popupFileStem = '';
  popupAgreementChecked = false;
  popupCoverDialogOpen = false;
  popupCoverApplied = false;
  materialReady = false;
  materialChecked = false;
  materialClickCount = 0;
  videoDialogOpenCount = 0;
  popupListStartedAt = 0;
  popupReloadCount = 0;
  popupReloadErrorUsed = false;
  preSelectedOldItems = 0;

  constructor(editorText: string, mode: MockMode = {}) {
    this.editorText = editorText;
    this.mode = mode;
    this.dialogFailuresRemaining = mode.dialogOpenFailures ?? 0;
    this.preSelectedOldItems = mode.preSelectedOldItems ?? 0;
    const residual = mode.residualPopupTargets ?? 0;
    for (let i = 0; i < residual; i++) {
      this.targets.push({
        targetId: `residual-popup-${i}`,
        type: 'page',
        url: `https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/videomsg_edit&action=video_edit&token=old${i}`,
      });
    }
  }

  private popupDisplayTitle(): string {
    return this.popupTitle || this.popupFileStem || 'demo';
  }

  private popupTarget() {
    return this.targets.find(t => t.targetId === this.popupTargetId);
  }

  private openPopupTarget() {
    if (!this.popupTarget()) {
      this.targets.push({
        targetId: this.popupTargetId,
        type: 'page',
        url: 'https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/videomsg_edit&action=video_edit&type=15&token=tok',
      });
    }
    this.popupState = 'waiting-file';
    this.events.push('popup-opened');
  }

  createSession(): EditorSession {
    const session: EditorSession = {
      sessionId: 'video-mock',
      targetId: 'video-mock-main',
      cdp: {
        send: async <T = any>(method: string, params?: Record<string, any>, options?: { sessionId?: string }): Promise<T> => {
          const sid = options?.sessionId || 'video-mock';
          const isPopup = sid === this.popupSessionId;
          if (method === 'Runtime.evaluate') {
            return { result: { value: isPopup ? this.evaluatePopup(String(params?.expression || '')) : this.evaluate(String(params?.expression || '')) } } as unknown as T;
          }
          if (method === 'Runtime.enable' || method === 'DOM.enable' || method === 'Page.enable') return {} as unknown as T;
          if (method === 'DOM.getDocument') return { root: { nodeId: 1 } } as unknown as T;
          if (method === 'DOM.querySelector') {
            const selector = String(params?.selector || '');
            this.queriedSelectors.push(selector);
            if (isPopup) {
              if (selector.includes('data-video-insert-target')) {
                return { nodeId: this.popupSelectedNodeId ?? 0 } as unknown as T;
              }
              return { nodeId: 0 } as unknown as T;
            }
            if (selector.includes('data-video-insert-target')) {
              return { nodeId: this.mainSelectedNodeId ?? 0 } as unknown as T;
            }
            if (selector.includes('accept*="video"')) {
              if (this.mode.hasVideoFileInput === false) return { nodeId: 0 } as unknown as T;
              return { nodeId: this.mode.videoInputNodeId ?? 77 } as unknown as T;
            }
            return { nodeId: 0 } as unknown as T;
          }
          if (method === 'DOM.setFileInputFiles') {
            const files = Array.from(params?.files || []) as string[];
            if (isPopup) {
              this.popupFileInputsSet.push({ nodeId: Number(params?.nodeId), files });
              const base = path.basename(files[0] || '');
              this.popupFileStem = path.parse(base).name;
              this.events.push(`popup-set-file:${base}`);
              if (this.mode.popupUploadFails) {
                this.popupState = 'failed';
              } else {
                this.popupState = 'uploading';
                this.popupUploadPolls = 0;
              }
              return {} as unknown as T;
            }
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
          if (method === 'Input.dispatchMouseEvent') {
            const x = Number(params?.x);
            const y = Number(params?.y);
            if (params?.type === 'mouseReleased') {
              if (isPopup) {
                // popup 内部协议兜底点击（正常不会走到）
                return {} as unknown as T;
              }
              if (x === 120 && y === 240) {
                this.mouseClicks++;
                this.events.push('mouse-click-video');
                if (!this.mode.mouseClickBlocked) this.performVideoButtonClick();
              } else if (x === 600 && y === 300) {
                if (this.preSelectedOldItems > 0) {
                  this.preSelectedOldItems--;
                  this.events.push('deselect-old-material');
                }
              } else {
                this.materialClickCount++;
                this.events.push('mouse-click-material');
                if (this.materialReady && !this.materialChecked) {
                  if (this.mode.materialCheckboxFailsOnce && this.materialClickCount === 1) {
                    // 模拟首次点击条目未选中，等待 label 坐标重试
                  } else {
                    this.materialChecked = true;
                  }
                }
              }
            }
            return {} as unknown as T;
          }
          if (method === 'Target.getTargets') {
            return { targetInfos: this.targets.map(t => ({ ...t })) } as unknown as T;
          }
          if (method === 'Target.attachToTarget') {
            const targetId = String(params?.targetId || '');
            this.attachedTargets.push(targetId);
            if (targetId === this.popupTargetId) return { sessionId: this.popupSessionId } as unknown as T;
            return { sessionId: `attached-${targetId}` } as unknown as T;
          }
          if (method === 'Target.activateTarget') {
            this.activatedTargets.push(String(params?.targetId || ''));
            return {} as unknown as T;
          }
          if (method === 'Target.closeTarget') {
            const targetId = String(params?.targetId || '');
            this.closedTargets.push(targetId);
            this.targets = this.targets.filter(t => t.targetId !== targetId);
            if (targetId === this.popupTargetId) this.popupState = 'closed';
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

  private performVideoButtonClick(): boolean {
    if (this.mode.videoButtonExists === false) return false;
    this.clickCounts.video++;
    this.events.push('click-video');
    if (this.dialogFailuresRemaining > 0) {
      this.dialogFailuresRemaining--;
      this.events.push('video-click-no-dialog');
      return true;
    }
    if (this.mode.unverifiedStage === 'open') this.state = 'unverified';
    else {
      this.state = 'dialog-open';
      this.videoDialogOpenCount++;
    }
    return true;
  }

  private elClickVideoButton(): boolean {
    if (this.mode.videoButtonExists === false) return false;
    this.elClickAttempts++;
    this.events.push('el-click-video');
    this.performVideoButtonClick();
    return true;
  }

  private clickUpload(): boolean {
    this.clickCounts.upload++;
    if (this.mode.uploadTabExists === false || this.state === 'unverified') return false;
    this.events.push('click-upload');
    if (this.mode.unverifiedStage === 'upload-tab') {
      this.state = 'unverified';
    } else if (this.mode.openPopup) {
      this.openPopupTarget();
    } else {
      this.state = 'waiting-file';
    }
    return true;
  }

  private clickText(labels: string[]) {
    if (labels.some(l => /发表/.test(l))) {
      this.events.push('click-publish-forbidden');
      return false;
    }
    if (labels.includes('上传视频') || labels.includes('本地上传')) {
      return this.clickUpload();
    }
    if (labels.includes('确定') || labels.includes('插入')) {
      this.clickCounts.confirm++;
      const readyForPopup = !!this.mode.openPopup && this.materialReady && this.materialChecked && this.state === 'dialog-open';
      const ready = this.state === 'ready' || readyForPopup;
      if (this.mode.confirmDisabled || !ready) return false;
      this.events.push('click-confirm');
      this.state = 'closed';
      this.performInsert();
      return true;
    }
    if (labels.includes('素材库')) {
      this.events.push('click-material-tab');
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

  private handleMainFileInputSelection(): any {
    const existingImage = this.mode.existingImageFileInput !== false;
    const entries: Array<{ accept: string; isNew: boolean; inDialog: boolean; frameFlag: boolean }> = [];
    if (existingImage) {
      entries.push({
        accept: this.mode.existingImageAccept ?? 'image/*',
        isNew: false,
        inDialog: false,
        frameFlag: false,
      });
    }
    const videoAvailable =
      this.mode.hasVideoFileInput !== false &&
      (this.state === 'waiting-file' || this.state === 'uploading' || this.state === 'ready');
    if (videoAvailable) {
      const accept = this.mode.newFileInputAccept !== undefined ? (this.mode.newFileInputAccept ?? '') : 'video/*';
      if (!acceptIsImageOnly(accept)) {
        entries.push({ accept, isNew: true, inDialog: false, frameFlag: false });
        this.mainSelectedNodeId = this.mode.videoInputNodeId ?? 77;
        return {
          found: true,
          marker: 'mock-marker',
          accept,
          isNew: true,
          inDialog: false,
          frameFlag: false,
          totalFileInputs: entries.length,
          crossOriginFrames: 0,
          entries,
        };
      }
    }
    this.mainSelectedNodeId = null;
    return {
      found: false,
      totalFileInputs: entries.length,
      crossOriginFrames: 0,
      entries,
    };
  }

  private handlePopupFileInputSelection(): any {
    const popupAvailable =
      this.popupState === 'waiting-file' || this.popupState === 'uploading' || this.popupState === 'ready';
    const accept = this.mode.popupFileInputAccept ?? 'video/*';
    if (!popupAvailable || acceptIsImageOnly(accept)) {
      this.popupSelectedNodeId = null;
      return { found: false, totalFileInputs: 0, crossOriginFrames: 0, entries: [] };
    }
    this.popupSelectedNodeId = 91;
    return {
      found: true,
      marker: 'mock-popup-marker',
      accept,
      isNew: true,
      inDialog: false,
      frameFlag: false,
      totalFileInputs: 1,
      crossOriginFrames: 0,
      entries: [{ accept, isNew: true, inDialog: false, frameFlag: false }],
    };
  }

  private handlePopupSnapshot(): any {
    if (this.popupState === 'uploading') {
      this.popupUploadPolls++;
      if (
        !this.mode.popupUploadNeverReady &&
        this.popupUploadPolls >= (this.mode.readyAfterPolls ?? 1)
      ) {
        this.popupState = 'ready';
      }
    }
    const title = this.popupDisplayTitle();
    switch (this.popupState) {
      case 'waiting-file':
        return { text: '添加视频', saveEnabled: 0, hasPreview: false, url: this.popupTarget()?.url || '' };
      case 'uploading':
        return {
          text: `${this.popupFileStem || 'video'}.mp4 0% 剩余时间:计算中`,
          saveEnabled: 0,
          hasPreview: false,
          url: this.popupTarget()?.url || '',
        };
      case 'ready':
        return {
          text: '视频上传成功，你可以继续编辑其它信息保存提交',
          saveEnabled: 1,
          hasPreview: true,
          url: this.popupTarget()?.url || '',
        };
      case 'failed':
        return { text: '上传失败，请重试', saveEnabled: 0, hasPreview: false, url: this.popupTarget()?.url || '' };
      case 'confirm-submit':
        return {
          text: '提交视频\n视频未声明原创 提交后不可补充声明\n视频标题 ' + title,
          saveEnabled: 1,
          hasPreview: true,
          url: this.popupTarget()?.url || '',
        };
      case 'list-transcoding':
      case 'list-ready':
      case 'list-failed':
        return {
          text:
            this.popupState === 'list-ready'
              ? `${title} 已通过 19:39`
              : this.popupState === 'list-failed'
                ? `${title} 审核未通过`
                : `${title} 转码中 19:39`,
          saveEnabled: 0,
          hasPreview: true,
          url: this.popupTarget()?.url || '',
        };
      default:
        return { text: '', saveEnabled: 0, hasPreview: false, url: '' };
    }
  }

  private handlePopupListSnapshot(): any {
    if (
      this.popupState === 'list-transcoding' &&
      this.mode.popupSlowNavMs &&
      this.popupListStartedAt &&
      Date.now() - this.popupListStartedAt < this.mode.popupSlowNavMs
    ) {
      return {
        videoListSnapshot: true,
        url: 'https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/videomsg_edit&action=video_edit&type=15&token=tok',
        text: '提交视频\n正在提交，请稍候',
      };
    }
    if (this.popupState === 'list-transcoding') {
      this.popupListPolls++;
      const reloadGateOk = !this.mode.popupListReadyOnlyAfterReload || this.popupReloadCount > 0;
      if (this.mode.popupListStatus === 'failed') {
        this.popupState = 'list-failed';
      } else if (
        this.mode.popupListStatus !== 'never' &&
        reloadGateOk &&
        (this.mode.popupListStatus === 'ready' ||
          this.popupListPolls >= (this.mode.popupListReadyAfterPolls ?? 1))
      ) {
        this.popupState = 'list-ready';
        this.materialReady = true;
      }
    }
    if (this.popupState === 'list-ready') this.materialReady = true;
    const title = this.popupDisplayTitle();
    const url =
      this.popupState === 'list-transcoding' || this.popupState === 'list-ready' || this.popupState === 'list-failed'
        ? 'https://mp.weixin.qq.com/cgi-bin/appmsg?action=list_video&type=15&token=tok'
        : this.popupTarget()?.url || '';
    const text =
      this.popupState === 'list-ready'
        ? `${title} 已通过 19:39`
        : this.popupState === 'list-failed'
          ? `${title} 审核未通过`
          : `${title} 转码中 19:39`;
    return { videoListSnapshot: true, url, text };
  }

  private handleInspectMaterial(): any {
    if (!this.materialReady) {
      return { found: false, itemCount: 0, titles: [], detail: 'title-not-found' };
    }
    if (this.mode.materialMissingFirstOpen && this.videoDialogOpenCount <= 2) {
      return { found: false, itemCount: 0, titles: [], detail: 'title-not-found' };
    }
    const title = this.popupDisplayTitle();
    if (this.mode.materialWrongTitle) {
      return { found: false, itemCount: 1, titles: ['其它旧视频'], detail: 'title-not-found' };
    }
    const oldSelected = this.preSelectedOldItems;
    const targetChecked = this.materialChecked;
    const selectedCount = oldSelected + (targetChecked ? 1 : 0);
    return {
      found: true,
      title,
      x: 500,
      y: 300,
      labelX: 450,
      labelY: 300,
      checked: targetChecked,
      selectedStyle: targetChecked,
      selectedCount,
      selectedText: selectedCount ? `已选择 ${selectedCount}/9条视频` : '',
      otherSelectedCount: oldSelected,
      otherSelectedX: oldSelected ? 600 : undefined,
      otherSelectedY: oldSelected ? 300 : undefined,
      otherSelectedTitle: oldSelected ? '旧素材' : undefined,
      confirmEnabled: targetChecked && !this.mode.confirmDisabled,
      itemCount: 1,
      titles: [title],
    };
  }

  private evaluatePopup(expr: string): any {
    if (!expr.trim().startsWith('try{')) new Function(`return ${expr}`);
    if (expr.includes('removeAttribute') && expr.includes('data-video-insert-target')) return true;
    if (expr.includes('isImageOnlyAccept')) return this.handlePopupFileInputSelection();
    if (expr.includes('saveEnabled') && expr.includes('hasPreview')) return this.handlePopupSnapshot();
    if (expr.includes('HTMLInputElement.prototype') && expr.includes('input[name="title"]')) {
      if (this.mode.popupTitleInputExists === false) return false;
      const title = JSON.parse(expr.match(/setter\.call\(target, ("(?:[^"\\]|\\.)*")\)/)![1]!);
      this.popupTitle = title;
      this.events.push(`popup-set-title:${title}`);
      return true;
    }
    if (expr.includes('input[name="title"]') && !expr.includes('HTMLInputElement.prototype')) {
      return this.popupTitle || null;
    }
    if (expr.includes('img.cover__options__item__image') || (expr.includes('.cover__options__item') && expr.includes('scrollIntoView'))) {
      if (!expr.includes('image-edit-dialog')) {
        if (this.mode.popupCoverMissing || this.popupState !== 'ready') return { found: false, clicked: false };
        this.popupCoverDialogOpen = true;
        this.events.push('select-popup-cover');
        return { found: true, clicked: true };
      }
    }
    if (expr.includes('image-edit-dialog')) {
      if (!this.popupCoverDialogOpen) return { done: false, dialogOpen: false };
      this.popupCoverDialogOpen = false;
      this.popupCoverApplied = true;
      this.events.push('click-cover-done');
      return { done: true, dialogOpen: false };
    }
    if (expr.includes('agreementTextRe') && expr.includes('labelFor')) {
      if (this.mode.agreementMissing) return { found: false, checked: false, clicked: false, textFound: false };
      if (this.popupAgreementChecked) return { found: true, checked: true, clicked: false, textFound: true };
      this.popupAgreementChecked = true;
      this.events.push('click-agreement');
      return { found: true, checked: true, clicked: true, textFound: true };
    }
    if (expr.includes('agreementTextRe') && expr.includes('scrollIntoView')) {
      return { x: 20, y: 20 };
    }
    if (expr.includes('return { found: !!cb, checked:')) {
      return { found: true, checked: this.popupAgreementChecked };
    }
    if (expr.includes("textOf(el) === '保存'")) {
      if (this.mode.popupSaveMissing || this.popupState !== 'ready') return false;
      this.popupState = 'confirm-submit';
      this.events.push('click-save');
      return true;
    }
    if (expr.includes('继续提交')) {
      if (this.popupState !== 'confirm-submit') return { clicked: false, dialogVisible: false };
      this.events.push('click-continue-submit');
      this.popupState = 'list-transcoding';
      this.popupListPolls = 0;
      this.popupListStartedAt = Date.now();
      this.popupReloadCount = 0;
      this.popupReloadErrorUsed = false;
      const target = this.popupTarget();
      if (target) target.url = 'https://mp.weixin.qq.com/cgi-bin/appmsg?action=list_video&type=15&token=tok';
      return { clicked: true, dialogVisible: true };
    }
    if (expr.includes('videoListSnapshot')) return this.handlePopupListSnapshot();
    if (expr.includes('location.reload()')) {
      this.events.push('popup-list-reload');
      if (this.mode.popupReloadFailsOnce && !this.popupReloadErrorUsed) {
        this.popupReloadErrorUsed = true;
        throw new Error('reload triggered JSON error page');
      }
      this.popupReloadCount++;
      return true;
    }
    return undefined;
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

    if (expr.includes('dialogSelectedCountProbe')) {
      return this.preSelectedOldItems + (this.materialChecked ? 1 : 0);
    }
    if (expr.includes('verifyVideoSelectionBeforeConfirmProbe')) {
      if (this.mode.dialogDisappearsBeforeConfirm) {
        this.state = 'closed';
        return { dialogPresent: false, found: false, selected: false, confirmEnabled: false };
      }
      if (this.mode.materialWrongTitle) {
        return { dialogPresent: true, found: false, selected: false, confirmEnabled: false, titles: ['其它旧视频'] };
      }
      const selected = this.mode.unselectedBeforeConfirm ? false : this.materialChecked;
      return {
        dialogPresent: true,
        found: true,
        selected,
        confirmEnabled: selected && !this.mode.confirmDisabled,
        title: this.popupDisplayTitle(),
        titles: [this.popupDisplayTitle()],
      };
    }
    // 关闭旧「选择视频」对话框
    if (expr.includes('dialogCloseButton')) {
      if (this.state === 'closed') return { hadDialog: false, clicked: false };
      this.state = 'closed';
      this.events.push('close-video-dialog');
      return { hadDialog: true, clicked: true };
    }
    // 对话框可见性（含关闭后轮询）
    if (expr.includes('dialogs.some') && expr.includes('选择视频')) {
      return this.state !== 'closed';
    }
    // 重开后素材列表条目检查
    if (expr.includes('more-video__item')) return this.handleInspectMaterial();

    // 视频按钮中心坐标（供真实鼠标点击）
    if (expr.includes('#js_editor_insertvideo')) {
      if (expr.includes('getBoundingClientRect')) {
        if (this.mode.videoButtonExists === false) return { found: false };
        return { found: true, x: 120, y: 240, width: 24, height: 24 };
      }
      if (expr.includes('.click()')) return this.elClickVideoButton();
      return this.performVideoButtonClick();
    }

    // 对话框状态快照
    if (expr.includes('confirmEnabled: confirm.length')) return this.dialogSnapshot();

    // clickText（上传入口/素材库/确认按钮）
    if (expr.includes('const labels =')) {
      const labels = JSON.parse(expr.match(/const labels = (\[[^\n]*\]);/)![1]!);
      return this.clickText(labels);
    }

    // 点击前记录已有 file input
    if (expr.includes('isImageOnlyAccept')) return this.handleMainFileInputSelection();
    if (expr.includes('__videoInsertBaseline')) {
      return { count: this.mode.existingImageFileInput !== false ? 1 : 0 };
    }
    if (expr.includes('removeAttribute') && expr.includes('data-video-insert-target')) return true;

    // 标题 input 设置（兼容旧 inline 流程）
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
    // 平台通用弹窗「未授权使用切换账号能力」不是未实名，不得误拦
    expect(classifyVideoDialogSnapshot({ text: '未授权使用切换账号能力', confirmEnabled: 0, hasPreview: false })).toBe('pending');
  });

  it('popup 上传状态：上传中百分比/剩余时间不得判 ready，成功文案+可用保存按钮才 ready', () => {
    expect(classifyVideoPopupSnapshot({ text: 'video_720p.mp4 0% 剩余时间:计算中', saveEnabled: 0, hasPreview: false })).toBe('uploading');
    expect(classifyVideoPopupSnapshot({ text: '正在上传 35%', saveEnabled: 1, hasPreview: true })).toBe('uploading');
    expect(classifyVideoPopupSnapshot({ text: '视频上传成功，你可以继续编辑其它信息保存提交', saveEnabled: 0, hasPreview: false })).toBe('pending');
    expect(classifyVideoPopupSnapshot({ text: '视频上传成功，你可以继续编辑其它信息保存提交', saveEnabled: 1, hasPreview: true })).toBe('ready');
    // 真实页面：上传成功后保存按钮因标题/封面/协议未填仍 disabled，但已有成功文案 + 预览，应判 ready
    expect(classifyVideoPopupSnapshot({ text: '添加视频\n视频上传成功，你可以继续编辑其它信息保存提交\n保存 预览 保存并发表', saveEnabled: 0, hasPreview: true })).toBe('ready');
    expect(classifyVideoPopupSnapshot({ text: '视频转码失败', saveEnabled: 0, hasPreview: false })).toBe('failed');
  });

  it('素材列表标题含不换行空格(NBSP)时仍能匹配并识别已通过/转码中', () => {
    const nbspTitle = 'Google Earth AI 功能演示（91 秒）';
    expect(classifyVideoListStatus(`${nbspTitle} 已通过 19:39`, ['Google Earth AI 功能演示（91 秒）']).status).toBe('ready');
    expect(classifyVideoListStatus(`${nbspTitle} 转码中 19:39`, ['Google Earth AI 功能演示（91 秒）']).status).toBe('pending');
  });

  it('素材列表状态：转码中/审核中继续等待，已通过才 ready，拒绝/失败报 failed', () => {
    expect(classifyVideoListStatus('新视频\nGoogle Earth AI 功能演示（91 秒） 转码中 19:39', ['Google Earth AI 功能演示（91 秒）']).status).toBe('pending');
    expect(classifyVideoListStatus('Google Earth AI 功能演示（91 秒） 已通过 19:39', ['Google Earth AI 功能演示（91 秒）']).status).toBe('ready');
    expect(classifyVideoListStatus('Google Earth AI 功能演示（91 秒） 审核未通过', ['Google Earth AI 功能演示（91 秒）']).status).toBe('failed');
    expect(classifyVideoListStatus('只有旧视频 已通过', ['Google Earth AI 功能演示（91 秒）']).status).toBe('missing');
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
    // 视频 input 必须在点击上传后按新增控件选中并设置绝对路径（同时排除既有图片 input）
    expect(page.queriedSelectors.some(s => s.includes('data-video-insert-target'))).toBe(true);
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

describe('clickText 真实可交互元素选择（离线假 DOM）', () => {
  function createFakeElement(
    tagName: string,
    text: string,
    rect: { left: number; top: number; width: number; height: number },
    clickLog: string[],
    opts: { id?: string; className?: string; children?: any[]; type?: string } = {}
  ): any {
    const el: any = {
      tagName,
      textContent: text,
      value: '',
      type: opts.type || '',
      className: opts.className || '',
      disabled: false,
      parentElement: null,
      children: opts.children || [],
      classList: { contains: () => false },
    };
    el.getBoundingClientRect = () => ({
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
    });
    el.closest = () => null;
    el.querySelectorAll = () => opts.children || [];
    el.querySelector = () => null;
    el.getAttribute = () => null;
    el.setAttribute = () => {};
    el.scrollIntoView = () => {};
    el.click = () => clickLog.push(opts.id || tagName);
    for (const child of opts.children || []) child.parentElement = el;
    return el;
  }

  function createFakeDomSession(elements: any[]): EditorSession {
    const editor = {
      getBoundingClientRect: () => ({ left: 0, top: 500, width: 800, height: 200, right: 800, bottom: 700 }),
    };
    const fakeDocument = {
      querySelector: (selector: string) => (selector.includes('ProseMirror') ? editor : null),
      querySelectorAll: () => elements,
    };
    const styles = () => ({ display: 'block', visibility: 'visible', pointerEvents: 'auto' });
    return {
      sessionId: 'fake-dom',
      cdp: {
        send: async <T = any>(method: string, params?: Record<string, any>): Promise<T> => {
          if (method === 'Runtime.evaluate') {
            const fn = new Function('document', 'getComputedStyle', `return ${String(params?.expression || '')}`);
            return { result: { value: fn(fakeDocument, styles) } } as unknown as T;
          }
          return {} as unknown as T;
        },
      },
    };
  }

  it('外层 DIV 与内层 BUTTON 同文本时选择 BUTTON（即使 BUTTON top 更靠下）', async () => {
    const clickLog: string[] = [];
    const button = createFakeElement(
      'BUTTON',
      '本地上传',
      { left: 20, top: 15, width: 100, height: 30 },
      clickLog,
      { id: 'BUTTON', className: 'weui-desktop-btn weui-desktop-btn_default' }
    );
    const wrapper = createFakeElement(
      'DIV',
      '本地上传',
      { left: 0, top: 10, width: 200, height: 40 },
      clickLog,
      { id: 'DIV', className: 'more-video__title', children: [button] }
    );
    const session = createFakeDomSession([wrapper, button]);
    const ok = await clickText(session, ['本地上传'], false);
    expect(ok).toBe(true);
    expect(clickLog).toEqual(['BUTTON']);
  });

  it('同优先级非交互元素取面积最小/最内层元素', async () => {
    const clickLog: string[] = [];
    const inner = createFakeElement('SPAN', '保存', { left: 10, top: 20, width: 40, height: 20 }, clickLog, { id: 'inner' });
    const outer = createFakeElement('DIV', '保存', { left: 0, top: 10, width: 100, height: 40 }, clickLog, { id: 'outer', children: [inner] });
    const session = createFakeDomSession([outer, inner]);
    const ok = await clickText(session, ['保存'], false);
    expect(ok).toBe(true);
    expect(clickLog).toEqual(['inner']);
  });
});

describe('insertVideosIntoProseMirror 新标签页（videomsg_edit）上传与回归', () => {
  const popupOptions = { dialogSettleMs: 0, pollIntervalMs: 5, uploadTimeoutMs: 300, insertTimeoutMs: 300 };

  it('完整多标签流程：仅认新增 popup → 上传/封面/标题/协议/仅点保存与继续提交 → 轮询已通过 → 重开对话框真实点击选中 → 确定插入', async () => {
    const file = makeVideoFile('demo.mp4');
    const title = 'Google Earth AI 功能演示（91 秒）';
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', {
      openPopup: true,
      residualPopupTargets: 2,
      popupListReadyAfterPolls: 2,
      existingImageFileInput: true,
    });
    const session = page.createSession();
    const { result, error, warnLogs } = await captureConsole(() =>
      insertVideosIntoProseMirror(
        session,
        [{ placeholder: 'WECHATVIDPH_1', localPath: file, title }],
        popupOptions
      )
    );
    expect(error).toBeUndefined();
    expect(result).toEqual({ inserted: 1, expected: 1 });
    // 只 attach 本次新增的 videomsg_edit 页，忽略点击前已残留的同 URL 页面
    expect(page.attachedTargets).toEqual(['popup-target-new']);
    // 文件只设置到 popup 的 input，主页面已有图片 input 未被误传
    expect(page.popupFileInputsSet).toEqual([{ nodeId: 91, files: [file] }]);
    expect(page.fileInputsSet).toHaveLength(0);
    expect(page.popupTitle).toBe(title);
    expect(page.popupAgreementChecked).toBe(true);
    expect(page.popupCoverApplied).toBe(true);
    // 仅关闭本次新增 popup，不关闭用户原有残留标签
    expect(page.closedTargets).toEqual(['popup-target-new']);
    expect(page.closedTargets.some(id => id.startsWith('residual-popup'))).toBe(false);
    expect(page.targets.some(t => t.targetId.startsWith('residual-popup'))).toBe(true);
    // 保存 → 继续提交 → 确定 的顺序正确，且绝不点击发表类按钮
    const saveIdx = page.events.indexOf('click-save');
    const submitIdx = page.events.indexOf('click-continue-submit');
    const confirmIdx = page.events.indexOf('click-confirm');
    expect(saveIdx).toBeGreaterThan(-1);
    expect(submitIdx).toBeGreaterThan(saveIdx);
    expect(confirmIdx).toBeGreaterThan(submitIdx);
    expect(page.events.filter(e => e === 'click-save')).toHaveLength(1);
    expect(page.events.some(e => /publish|发表/i.test(e))).toBe(false);
    expect(page.events).toContain('select-popup-cover');
    expect(page.events).toContain('click-cover-done');
    expect(page.events).toContain(`popup-set-title:${title}`);
    expect(page.events).toContain('click-agreement');
    expect(page.events).toContain('close-video-dialog');
    expect(page.events).toContain('mouse-click-material');
    expect(page.editorText).toBe('正文  尾');
    expect(page.editorText).not.toContain('⟦_anchor_vid_');
    expect(page.editorText).not.toContain('WECHATVIDPH_');
    expect(page.videos).toHaveLength(1);
    expect(page.activatedTargets).toContain('video-mock-main');
    expect(warnLogs.some(l => l.includes('⚠️'))).toBe(false);
  });

  it('点击「保存」后素材列表长时间转码中：不得当成功，超时报错并清理本次 popup/占位符', async () => {
    const file = makeVideoFile('slow.mp4');
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', {
      openPopup: true,
      residualPopupTargets: 1,
      popupListStatus: 'never',
    });
    const session = page.createSession();
    const { error } = await captureConsole(() =>
      insertVideosIntoProseMirror(
        session,
        [{ placeholder: 'WECHATVIDPH_1', localPath: file, title: '转码慢视频' }],
        { dialogSettleMs: 0, pollIntervalMs: 5, uploadTimeoutMs: 100, insertTimeoutMs: 100 }
      )
    );
    expect(error).toBeTruthy();
    expect(String(error.message)).toContain('[阶段:popup-list]');
    expect(String(error.message)).toContain('等待「已通过」超时');
    expect(String(error.message)).toContain('转码中');
    expect(page.events).toContain('click-continue-submit');
    expect(page.closedTargets).toEqual(['popup-target-new']);
    expect(page.closedTargets.some(id => id.startsWith('residual-popup'))).toBe(false);
    expect(page.editorText).toBe('正文 WECHATVIDPH_1 尾');
    expect(page.editorText).not.toContain('⟦_anchor_vid_');
  });

  it('素材列表明确拒绝/审核未通过时给出清晰错误并清理', async () => {
    const file = makeVideoFile('bad.mp4');
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', {
      openPopup: true,
      popupListStatus: 'failed',
    });
    const session = page.createSession();
    const { error } = await captureConsole(() =>
      insertVideosIntoProseMirror(
        session,
        [{ placeholder: 'WECHATVIDPH_1', localPath: file, title: '被拒视频' }],
        popupOptions
      )
    );
    expect(error).toBeTruthy();
    expect(String(error.message)).toContain('[阶段:popup-list]');
    expect(String(error.message)).toContain('未通过转码/审核');
    expect(page.closedTargets).toEqual(['popup-target-new']);
    expect(page.editorText).toBe('正文 WECHATVIDPH_1 尾');
  });

  it('popup 上传失败时保留失败语义并关闭本次 popup', async () => {
    const file = makeVideoFile('bad.mp4');
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', {
      openPopup: true,
      popupUploadFails: true,
    });
    const session = page.createSession();
    const { error } = await captureConsole(() =>
      insertVideosIntoProseMirror(
        session,
        [{ placeholder: 'WECHATVIDPH_1', localPath: file, title: '失败视频' }],
        popupOptions
      )
    );
    expect(error).toBeTruthy();
    expect(String(error.message)).toContain('[阶段:popup-upload]');
    expect(String(error.message)).toContain('上传失败或被平台拒绝');
    expect(page.closedTargets).toEqual(['popup-target-new']);
    expect(page.editorText).toBe('正文 WECHATVIDPH_1 尾');
  });

  it('重开对话框后只选标题精确匹配的新素材；无匹配标题时不乱选并报错', async () => {
    const file = makeVideoFile('wrong.mp4');
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', {
      openPopup: true,
      materialWrongTitle: true,
    });
    const session = page.createSession();
    const { error } = await captureConsole(() =>
      insertVideosIntoProseMirror(
        session,
        [{ placeholder: 'WECHATVIDPH_1', localPath: file, title: '目标标题' }],
        { dialogSettleMs: 0, pollIntervalMs: 5, uploadTimeoutMs: 200, insertTimeoutMs: 80 }
      )
    );
    expect(error).toBeTruthy();
    expect(String(error.message)).toContain('[阶段:select-video-material]');
    expect(String(error.message)).toContain('未选中标题匹配');
    expect(String(error.message)).toContain('其它旧视频');
    expect(page.closedTargets).toEqual(['popup-target-new']);
    expect(page.editorText).toBe('正文 WECHATVIDPH_1 尾');
    expect(page.videos).toHaveLength(0);
  });

  it('点击素材条目未选中时会用 label 坐标重试一次，选中后再确定插入', async () => {
    const file = makeVideoFile('retry.mp4');
    const title = '重试点击视频';
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', {
      openPopup: true,
      materialCheckboxFailsOnce: true,
    });
    const session = page.createSession();
    const { result, error } = await captureConsole(() =>
      insertVideosIntoProseMirror(
        session,
        [{ placeholder: 'WECHATVIDPH_1', localPath: file, title }],
        { dialogSettleMs: 0, pollIntervalMs: 5, uploadTimeoutMs: 200, insertTimeoutMs: 1200 }
      )
    );
    expect(error).toBeUndefined();
    expect(result).toEqual({ inserted: 1, expected: 1 });
    expect(page.materialClickCount).toBeGreaterThanOrEqual(2);
    expect(page.events.filter(e => e === 'mouse-click-material').length).toBeGreaterThanOrEqual(2);
    expect(page.closedTargets).toEqual(['popup-target-new']);
  });
});

describe('insertVideosIntoProseMirror file input / 鼠标点击回归', () => {
  const baseOptions = { dialogSettleMs: 0, pollIntervalMs: 5, uploadTimeoutMs: 200, insertTimeoutMs: 200 };

  it('视频按钮需走 CDP 真实鼠标点击；对话框未出现时重试一次后成功', async () => {
    const file = makeVideoFile('retry.mp4');
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', { dialogOpenFailures: 1, readyAfterPolls: 1 });
    const session = page.createSession();
    const { result, error } = await captureConsole(() =>
      insertVideosIntoProseMirror(session, [{ placeholder: 'WECHATVIDPH_1', localPath: file }], baseOptions)
    );
    expect(error).toBeUndefined();
    expect(result).toEqual({ inserted: 1, expected: 1 });
    expect(page.mouseClicks).toBe(2);
    expect(page.elClickAttempts).toBe(0);
    expect(page.clickCounts.video).toBe(2);
    expect(page.events).toContain('video-click-no-dialog');
  });

  it('真实鼠标点击失败时回退 el.click() 打开对话框', async () => {
    const file = makeVideoFile('fallback.mp4');
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', { mouseClickBlocked: true, readyAfterPolls: 1 });
    const session = page.createSession();
    const { result, error } = await captureConsole(() =>
      insertVideosIntoProseMirror(session, [{ placeholder: 'WECHATVIDPH_1', localPath: file }], baseOptions)
    );
    expect(error).toBeUndefined();
    expect(result).toEqual({ inserted: 1, expected: 1 });
    expect(page.events).toContain('el-click-video');
    expect(page.elClickAttempts).toBe(1);
    expect(page.mouseClicks).toBe(2);
  });

  it('点击上传前已有图片 input 且无新视频 input 时，绝不把图片 input 当视频输入上传', async () => {
    const file = makeVideoFile('demo.mp4');
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', {
      existingImageFileInput: true,
      hasVideoFileInput: false,
    });
    const session = page.createSession();
    const { error } = await captureConsole(() =>
      insertVideosIntoProseMirror(
        session,
        [{ placeholder: 'WECHATVIDPH_1', localPath: file }],
        { dialogSettleMs: 0, pollIntervalMs: 5, uploadTimeoutMs: 100, fileInputTimeoutMs: 30 }
      )
    );
    expect(error).toBeTruthy();
    expect(String(error.message)).toContain('[阶段:set-video-file]');
    expect(String(error.message)).toContain('未找到视频上传的 input');
    expect(page.fileInputsSet).toHaveLength(0);
    expect(page.events.some(e => e.startsWith('set-file:'))).toBe(false);
    expect(page.editorText).toBe('正文 WECHATVIDPH_1 尾');
  });

  it('点击上传后新增的 file input 即使 accept 为空或不含 video 也可被选中，且优先新增输入而非图片 input', async () => {
    for (const accept of ['', '.mp4,.mov,.m4v', '*/*']) {
      const file = makeVideoFile('demo.mp4');
      const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', {
        existingImageFileInput: true,
        existingImageAccept: 'image/*',
        newFileInputAccept: accept,
        videoInputNodeId: 88,
        readyAfterPolls: 1,
      });
      const session = page.createSession();
      const { result, error } = await captureConsole(() =>
        insertVideosIntoProseMirror(session, [{ placeholder: 'WECHATVIDPH_1', localPath: file }], baseOptions)
      );
      expect(error).toBeUndefined();
      expect(result).toEqual({ inserted: 1, expected: 1 });
      expect(page.fileInputsSet).toEqual([{ nodeId: 88, files: [file] }]);
      expect(page.fileInputsSet.some(x => x.nodeId === 55)).toBe(false);
    }
  });

  it('点击前残留的同 URL videomsg_edit 标签页不得被当作本次新增 popup', async () => {
    const file = makeVideoFile('demo.mp4');
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', {
      openPopup: false,
      residualPopupTargets: 1,
      existingImageFileInput: true,
      hasVideoFileInput: false,
    });
    const session = page.createSession();
    const { error } = await captureConsole(() =>
      insertVideosIntoProseMirror(
        session,
        [{ placeholder: 'WECHATVIDPH_1', localPath: file }],
        { dialogSettleMs: 0, pollIntervalMs: 5, uploadTimeoutMs: 100, fileInputTimeoutMs: 30 }
      )
    );
    expect(error).toBeTruthy();
    expect(String(error.message)).toContain('[阶段:set-video-file]');
    expect(String(error.message)).toContain('未找到视频上传的 input');
    expect(page.attachedTargets).toHaveLength(0);
    expect(page.closedTargets).toHaveLength(0);
    expect(page.fileInputsSet).toHaveLength(0);
  });
});

describe('insertVideosIntoProseMirror 返工回归（封面/协议必需、列表刷新安全、重开刷新与确认前校验）', () => {
  const popupBase = { dialogSettleMs: 0, pollIntervalMs: 5, uploadTimeoutMs: 300, insertTimeoutMs: 400 };

  function expectNeverPublish(page: MockVideoPage): void {
    expect(page.events.some(e => /发表|publish/i.test(e))).toBe(false);
  }

  it('上传成功后未出现推荐封面选项：必须抛出明确封面阶段错误，不点击保存', async () => {
    const file = makeVideoFile('nocover.mp4');
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', { openPopup: true, popupCoverMissing: true });
    const session = page.createSession();
    const { error } = await captureConsole(() =>
      insertVideosIntoProseMirror(
        session,
        [{ placeholder: 'WECHATVIDPH_1', localPath: file, title: '无封面视频' }],
        { dialogSettleMs: 0, pollIntervalMs: 5, uploadTimeoutMs: 100, insertTimeoutMs: 100 }
      )
    );
    expect(error).toBeTruthy();
    expect(String(error.message)).toContain('[阶段:popup-cover]');
    expect(String(error.message)).toContain('推荐封面');
    expect(page.events).not.toContain('click-save');
    expect(page.closedTargets).toEqual(['popup-target-new']);
    expect(page.editorText).toBe('正文 WECHATVIDPH_1 尾');
    expectNeverPublish(page);
  });

  it('协议勾选项缺失时：必须抛出明确协议阶段错误，不再仅警告后继续保存', async () => {
    const file = makeVideoFile('noagree.mp4');
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', { openPopup: true, agreementMissing: true });
    const session = page.createSession();
    const { error } = await captureConsole(() =>
      insertVideosIntoProseMirror(
        session,
        [{ placeholder: 'WECHATVIDPH_1', localPath: file, title: '未勾选协议视频' }],
        popupBase
      )
    );
    expect(error).toBeTruthy();
    expect(String(error.message)).toContain('[阶段:popup-agreement]');
    expect(String(error.message)).toContain('服务规则');
    expect(page.events).not.toContain('click-save');
    expect(page.closedTargets).toEqual(['popup-target-new']);
    expect(page.editorText).toBe('正文 WECHATVIDPH_1 尾');
    expectNeverPublish(page);
  });

  it('继续提交后慢导航期间不 reload；进入列表页转码中→已通过后正常完成', async () => {
    const file = makeVideoFile('slownav.mp4');
    const title = '慢导航视频';
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', {
      openPopup: true,
      popupSlowNavMs: 420,
      popupListReadyAfterPolls: 2,
    });
    const session = page.createSession();
    const { result, error } = await captureConsole(() =>
      insertVideosIntoProseMirror(
        session,
        [{ placeholder: 'WECHATVIDPH_1', localPath: file, title }],
        { dialogSettleMs: 0, pollIntervalMs: 5, uploadTimeoutMs: 1200, insertTimeoutMs: 500 }
      )
    );
    expect(error).toBeUndefined();
    expect(result).toEqual({ inserted: 1, expected: 1 });
    // 慢导航超过 reload 间隔，但未进入 list_video 前绝不 reload
    expect(page.events).not.toContain('popup-list-reload');
    expectNeverPublish(page);
  });

  it('进入素材列表后处于转码中会按需 reload，reload 后读取到已通过并完成插入', async () => {
    const file = makeVideoFile('reload.mp4');
    const title = '刷新后通过视频';
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', {
      openPopup: true,
      popupListReadyOnlyAfterReload: true,
    });
    const session = page.createSession();
    const { result, error } = await captureConsole(() =>
      insertVideosIntoProseMirror(
        session,
        [{ placeholder: 'WECHATVIDPH_1', localPath: file, title }],
        { dialogSettleMs: 0, pollIntervalMs: 5, uploadTimeoutMs: 1000, insertTimeoutMs: 400 }
      )
    );
    expect(error).toBeUndefined();
    expect(result).toEqual({ inserted: 1, expected: 1 });
    expect(page.events).toContain('popup-list-reload');
    expect(page.events.filter(e => e === 'popup-list-reload').length).toBeGreaterThanOrEqual(1);
    expectNeverPublish(page);
  });

  it('列表页 reload 触发异常/JSON 错误页时不会崩溃，继续轮询直到读取已通过', async () => {
    const file = makeVideoFile('reloaderr.mp4');
    const title = 'reload异常恢复视频';
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', {
      openPopup: true,
      popupListReadyOnlyAfterReload: true,
      popupReloadFailsOnce: true,
    });
    const session = page.createSession();
    const { result, error } = await captureConsole(() =>
      insertVideosIntoProseMirror(
        session,
        [{ placeholder: 'WECHATVIDPH_1', localPath: file, title }],
        { dialogSettleMs: 0, pollIntervalMs: 5, uploadTimeoutMs: 1500, insertTimeoutMs: 400 }
      )
    );
    expect(error).toBeUndefined();
    expect(result).toEqual({ inserted: 1, expected: 1 });
    expect(page.events.filter(e => e === 'popup-list-reload').length).toBeGreaterThanOrEqual(2);
    expectNeverPublish(page);
  });

  it('重开对话框首次列表未出现标题：关闭并再次重开刷新后出现，可选中并插入', async () => {
    const file = makeVideoFile('refresh.mp4');
    const title = '重开刷新视频';
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', {
      openPopup: true,
      materialMissingFirstOpen: true,
    });
    const session = page.createSession();
    const { result, error } = await captureConsole(() =>
      insertVideosIntoProseMirror(
        session,
        [{ placeholder: 'WECHATVIDPH_1', localPath: file, title }],
        { dialogSettleMs: 0, pollIntervalMs: 5, uploadTimeoutMs: 400, insertTimeoutMs: 900 }
      )
    );
    expect(error).toBeUndefined();
    expect(result).toEqual({ inserted: 1, expected: 1 });
    expect(page.videoDialogOpenCount).toBeGreaterThanOrEqual(3);
    expect(page.events.filter(e => e === 'close-video-dialog').length).toBeGreaterThanOrEqual(2);
    // 不再点击「素材库」tab
    expect(page.events).not.toContain('click-material-tab');
    expectNeverPublish(page);
  });

  it('重开前已预选旧素材：不得把旧选中当目标，先取消旧项再选中目标后才允许确定', async () => {
    const file = makeVideoFile('preselect.mp4');
    const title = '预选旧素材回归视频';
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', {
      openPopup: true,
      preSelectedOldItems: 1,
    });
    const session = page.createSession();
    const { result, error } = await captureConsole(() =>
      insertVideosIntoProseMirror(
        session,
        [{ placeholder: 'WECHATVIDPH_1', localPath: file, title }],
        { dialogSettleMs: 0, pollIntervalMs: 5, uploadTimeoutMs: 400, insertTimeoutMs: 900 }
      )
    );
    expect(error).toBeUndefined();
    expect(result).toEqual({ inserted: 1, expected: 1 });
    expect(page.preSelectedOldItems).toBe(0);
    expect(page.materialChecked).toBe(true);
    const deselectIdx = page.events.indexOf('deselect-old-material');
    const clickTargetIdx = page.events.indexOf('mouse-click-material');
    const confirmIdx = page.events.indexOf('click-confirm');
    expect(deselectIdx).toBeGreaterThan(-1);
    expect(clickTargetIdx).toBeGreaterThan(deselectIdx);
    expect(confirmIdx).toBeGreaterThan(clickTargetIdx);
    expect(page.clickCounts.confirm).toBe(1);
    expectNeverPublish(page);
  });

  it('点击确定前对话框消失：明确报错并回滚占位符，不点确定', async () => {
    const file = makeVideoFile('vanish.mp4');
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', {
      openPopup: true,
      dialogDisappearsBeforeConfirm: true,
    });
    const session = page.createSession();
    const { error } = await captureConsole(() =>
      insertVideosIntoProseMirror(
        session,
        [{ placeholder: 'WECHATVIDPH_1', localPath: file, title: '对话框消失视频' }],
        popupBase
      )
    );
    expect(error).toBeTruthy();
    expect(String(error.message)).toContain('[阶段:confirm-dialog]');
    expect(String(error.message)).toContain('对话框已消失');
    expect(page.clickCounts.confirm).toBe(0);
    expect(page.editorText).toBe('正文 WECHATVIDPH_1 尾');
    expect(page.editorText).not.toContain('⟦_anchor_vid_');
    expect(page.closedTargets).toEqual(['popup-target-new']);
    expectNeverPublish(page);
  });

  it('点击确定前目标项未选中：明确报错并回滚占位符，不点确定', async () => {
    const file = makeVideoFile('unselected.mp4');
    const page = new MockVideoPage('正文 WECHATVIDPH_1 尾', {
      openPopup: true,
      unselectedBeforeConfirm: true,
    });
    const session = page.createSession();
    const { error } = await captureConsole(() =>
      insertVideosIntoProseMirror(
        session,
        [{ placeholder: 'WECHATVIDPH_1', localPath: file, title: '未选中确认视频' }],
        popupBase
      )
    );
    expect(error).toBeTruthy();
    expect(String(error.message)).toContain('[阶段:confirm-dialog]');
    expect(String(error.message)).toContain('未处于选中状态');
    expect(page.clickCounts.confirm).toBe(0);
    expect(page.editorText).toBe('正文 WECHATVIDPH_1 尾');
    expect(page.editorText).not.toContain('⟦_anchor_vid_');
    expect(page.closedTargets).toEqual(['popup-target-new']);
    expectNeverPublish(page);
  });

  it('clickText 精确「保存」不会点击「保存并发表」', async () => {
    const clickLog: string[] = [];
    const publishBtn: any = {
      tagName: 'BUTTON',
      textContent: '保存并发表',
      value: '',
      type: '',
      className: 'weui-desktop-btn_primary',
      disabled: false,
      parentElement: null,
      children: [],
      classList: { contains: () => false },
      getBoundingClientRect: () => ({ left: 0, top: 10, width: 120, height: 30, right: 120, bottom: 40 }),
      closest: () => null,
      querySelectorAll: () => [],
      querySelector: () => null,
      getAttribute: () => null,
      setAttribute: () => {},
      scrollIntoView: () => {},
      click: () => clickLog.push('保存并发表'),
    };
    const saveBtn: any = {
      ...publishBtn,
      textContent: '保存',
      getBoundingClientRect: () => ({ left: 0, top: 50, width: 100, height: 30, right: 100, bottom: 80 }),
      click: () => clickLog.push('保存'),
    };
    const editor = { getBoundingClientRect: () => ({ left: 0, top: 500, width: 800, height: 200, right: 800, bottom: 700 }) };
    const fakeDocument = {
      querySelector: (selector: string) => (selector.includes('ProseMirror') ? editor : null),
      querySelectorAll: () => [publishBtn, saveBtn],
    };
    const session: EditorSession = {
      sessionId: 'fake-save',
      cdp: {
        send: async <T = any>(method: string, params?: Record<string, any>): Promise<T> => {
          if (method === 'Runtime.evaluate') {
            const fn = new Function('document', 'getComputedStyle', `return ${String(params?.expression || '')}`);
            return { result: { value: fn(fakeDocument, () => ({ display: 'block', visibility: 'visible', pointerEvents: 'auto' })) } } as unknown as T;
          }
          return {} as unknown as T;
        },
      },
    };
    const ok = await clickText(session, ['保存'], false);
    expect(ok).toBe(true);
    expect(clickLog).toEqual(['保存']);
  });
});
