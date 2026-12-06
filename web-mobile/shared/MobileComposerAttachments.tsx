/**
 * 积木 AI 独立手机端聊天输入区共享附件条与富文本切换组件：
 * 1. 提供 useComposerAttachments 状态 Hook（图片/文件上传、粘贴图片捕获、待发移除与清空）；
 * 2. 提供 MobileComposerPendingStrip（缩略图预览/文件胶囊待发条 + 全屏大图预览）；
 * 3. 提供 MobileComposerLeftActions（📷 传图、📎 挂附件、富文本开关按钮）；
 * 4. 挂载方：web-mobile/views/bots/MobileBotsView.tsx、
 *           web-mobile/views/workspaces/MobileWorkspaceSessionComposer.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as attachmentApi from '../core/AttachmentApi.ts';
import * as errorUtils from '../utils/ErrorUtils.ts';
import * as formatUtils from '../utils/FormatUtils.ts';
import * as imagePreviewModal from './MobileImagePreviewModal.tsx';

/** 聊天输入区待发送附件缓存条目结构。 */
export interface PendingComposerAttachment {
  /** 服务端上传成功后返回的附件元数据。 */
  readonly attachment: attachmentApi.UploadedAttachment;
  /** 已解析前缀与令牌的图片缩略图地址。 */
  readonly previewUrl: string;
  /** 已附加下载参数的附件地址。 */
  readonly downloadUrl: string;
}

/** useComposerAttachments Hook 返回契约。 */
export interface UseComposerAttachmentsResult {
  /** 当前等待随消息发送的附件列表。 */
  readonly pendingAttachments: readonly PendingComposerAttachment[];
  /** 当前正在上传中的文件数量。 */
  readonly uploadingCount: number;
  /** 是否开启富文本 TipTap 输入模式。 */
  readonly richTextMode: boolean;
  /** 切换或设置富文本输入模式开关。 */
  readonly setRichTextMode: (next: boolean) => void;
  /** 上传选定或粘贴的图片/任意文件并加入待发条。 */
  readonly uploadFiles: (files: readonly File[]) => Promise<void>;
  /** 拦截输入框剪贴板粘贴事件自动上传图片或文件。 */
  readonly handlePaste: (ev: react.ClipboardEvent) => void;
  /** 从待发条移除指定 ID 的附件。 */
  readonly removeAttachment: (id: string) => void;
  /** 消息发出成功后清空全部待发附件。 */
  readonly clearAttachments: () => void;
}

/**
 * 从 React 剪贴板粘贴事件中提取图片或文件对象列表。
 * @param clipboardData 浏览器 ClipboardEvent.clipboardData 对象。
 * @returns 提取到的文件数组。
 */
function extractClipboardFiles(clipboardData: DataTransfer | null): File[] {
  if (clipboardData === null) return [];

  const files: File[] = [];
  if (clipboardData.files !== undefined && clipboardData.files.length > 0) {
    for (const file of Array.from(clipboardData.files)) {
      files.push(file);
    }
    return files;
  }

  if (clipboardData.items !== undefined) {
    for (const item of Array.from(clipboardData.items)) {
      if (item.kind === 'file') {
        const picked = item.getAsFile();
        if (picked !== null) {
          files.push(picked);
        }
      }
    }
  }
  return files;
}

/**
 * 将输入框正文与待发附件列表拼合为最终发送的 Markdown 消息文本。
 * 调用方：MobileBotsView.tsx、MobileWorkspaceSessionComposer.tsx。
 * @param input 原始输入文本与待发附件列表。
 * @returns 拼合后的发送正文（均为空时返回空串）。
 */
export function composeMessageWithAttachments(input: {
  /** 用户输入的文本或富文本 Markdown 内容。 */
  readonly text: string;
  /** 当前等待随消息发送的附件列表。 */
  readonly attachments: readonly PendingComposerAttachment[];
}): string {
  const cleanText = input.text.trim();
  const blocks: string[] = [];
  if (cleanText.length > 0) {
    blocks.push(cleanText);
  }
  for (const item of input.attachments) {
    blocks.push(attachmentApi.formatAttachmentMarkdown({ attachment: item.attachment }));
  }
  return blocks.join('\n\n');
}

/**
 * 托管聊天输入区图片/文件上传、粘贴发图、待发列表与富文本模式切换的共享 Hook。
 * 调用方：MobileBotsView.tsx、MobileWorkspaceSessionComposer.tsx。
 * @param input 可选禁用标志。
 * @returns 待发附件状态及操作回调集合。
 */
export function useComposerAttachments(input?: {
  /** 输入栏当前是否处于禁用状态。 */
  readonly disabled?: boolean;
}): UseComposerAttachmentsResult {
  const { message: antdMsg } = antd.App.useApp();
  const [pendingAttachments, setPendingAttachments] = react.useState<readonly PendingComposerAttachment[]>([]);
  const [uploadingCount, setUploadingCount] = react.useState<number>(0);
  const [richTextMode, setRichTextMode] = react.useState<boolean>(false);

  const disabledRef = react.useRef<boolean>(input !== undefined && input.disabled === true);
  disabledRef.current = input !== undefined && input.disabled === true;

  const uploadFiles = react.useCallback(
    async (files: readonly File[]): Promise<void> => {
      if (files.length === 0 || disabledRef.current) return;

      setUploadingCount((prev) => prev + files.length);
      try {
        for (const file of files) {
          try {
            const uploaded = await attachmentApi.uploadMobileAttachment({ file });
            const previewUrl = attachmentApi.resolveMobileAttachmentHref({ rawUrl: uploaded.url });
            const downloadUrl = attachmentApi.resolveMobileAttachmentHref({
              rawUrl: uploaded.url,
              download: true,
            });
            setPendingAttachments((prev) => [
              ...prev,
              { attachment: uploaded, previewUrl, downloadUrl },
            ]);
          } catch (err: unknown) {
            void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '附件上传失败' }));
          }
        }
      } finally {
        setUploadingCount((prev) => Math.max(0, prev - files.length));
      }
    },
    [antdMsg],
  );

  const handlePaste = react.useCallback(
    (ev: react.ClipboardEvent): void => {
      const files = extractClipboardFiles(ev.clipboardData);
      if (files.length === 0) return;

      ev.preventDefault();
      void uploadFiles(files);
    },
    [uploadFiles],
  );

  const removeAttachment = react.useCallback((id: string): void => {
    setPendingAttachments((prev) => prev.filter((item) => item.attachment.id !== id));
  }, []);

  const clearAttachments = react.useCallback((): void => {
    setPendingAttachments([]);
  }, []);

  return {
    pendingAttachments,
    uploadingCount,
    richTextMode,
    setRichTextMode,
    uploadFiles,
    handlePaste,
    removeAttachment,
    clearAttachments,
  };
}

/**
 * 渲染聊天输入栏上方可移除待发图片缩略图与文件胶囊横滑条（含点击放大看图）。
 * 挂载方：MobileBotsView.tsx、MobileWorkspaceSessionComposer.tsx。
 * @param props 待发附件列表、上传计数与移除回调。
 * @returns 待发附件条 JSX 元素或 null。
 */
export function MobileComposerPendingStrip(props: {
  /** 待发附件数组。 */
  readonly attachments: readonly PendingComposerAttachment[];
  /** 当前正在上传的文件数。 */
  readonly uploadingCount: number;
  /** 点击移除单个待发附件回调。 */
  readonly onRemove: (id: string) => void;
}): react.JSX.Element | null {
  const [previewItem, setPreviewItem] = react.useState<PendingComposerAttachment | null>(null);

  if (props.attachments.length === 0 && props.uploadingCount === 0) return null;

  let previewUrl = '';
  let previewDl = '';
  let previewAlt = '';
  if (previewItem !== null) {
    previewUrl = previewItem.previewUrl;
    previewDl = previewItem.downloadUrl;
    previewAlt = previewItem.attachment.fileName;
  }

  return (
    <>
      <div className="jb-m-attach-tray" role="list" aria-label="待发送图片与文件附件">
        {props.uploadingCount > 0 && (
          <div className="jb-m-attach-tray__status" role="status">
            <antd.Spin size="small" />
            <span>上传中 ({String(props.uploadingCount)})</span>
          </div>
        )}

        {props.attachments.map((item) => {
          const att = item.attachment;
          if (att.isImage) {
            return (
              <div key={att.id} className="jb-m-attach-tray__img-chip" role="listitem">
                <button
                  type="button"
                  className="jb-m-attach-tray__thumb-btn"
                  aria-label={`预览待发图片 ${att.fileName}`}
                  onClick={() => setPreviewItem(item)}
                >
                  <img src={item.previewUrl} alt={att.fileName} />
                </button>
                <button
                  type="button"
                  className="jb-m-attach-tray__remove"
                  aria-label={`移除图片 ${att.fileName}`}
                  onClick={() => props.onRemove(att.id)}
                >
                  <antdIcons.CloseOutlined />
                </button>
              </div>
            );
          }

          return (
            <div key={att.id} className="jb-m-attach-tray__file-chip" role="listitem">
              <antdIcons.PaperClipOutlined />
              <span className="jb-m-attach-tray__file-name" title={att.fileName}>
                {att.fileName}
              </span>
              <span className="jb-m-attach-tray__file-size">
                {formatUtils.formatFileSize({ bytes: att.size })}
              </span>
              <button
                type="button"
                className="jb-m-attach-tray__remove"
                aria-label={`移除文件 ${att.fileName}`}
                onClick={() => props.onRemove(att.id)}
              >
                <antdIcons.CloseOutlined />
              </button>
            </div>
          );
        })}
      </div>

      <imagePreviewModal.MobileImagePreviewModal
        open={previewItem !== null}
        imageUrl={previewUrl}
        downloadUrl={previewDl}
        altText={previewAlt}
        onClose={() => setPreviewItem(null)}
      />
    </>
  );
}

/**
 * 渲染聊天输入栏左侧紧凑触控动作组（📷 传图 / 📎 挂附件 / 富文本切换）。
 * 挂载方：MobileBotsView.tsx、MobileWorkspaceSessionComposer.tsx。
 * @param props 禁用态、富文本态及文件挑选/模式切换回调。
 * @returns 左侧紧凑按钮组 JSX 元素。
 */
export function MobileComposerLeftActions(props: {
  /** 是否禁用全部动作按钮。 */
  readonly disabled: boolean;
  /** 当前是否开启富文本编辑模式。 */
  readonly richTextMode: boolean;
  /** 切换富文本模式回调。 */
  readonly onToggleRichText: () => void;
  /** 选图或选文件后的上传回调。 */
  readonly onPickFiles: (files: readonly File[]) => void;
}): react.JSX.Element {
  const imageInputRef = react.useRef<HTMLInputElement | null>(null);
  const fileInputRef = react.useRef<HTMLInputElement | null>(null);

  const handleFileChange = (ev: react.ChangeEvent<HTMLInputElement>): void => {
    const fileList = ev.target.files;
    if (fileList !== null && fileList.length > 0) {
      props.onPickFiles(Array.from(fileList));
    }
    ev.target.value = '';
  };

  let richBtnClass = 'jb-m-composer-tools__btn';
  if (props.richTextMode) {
    richBtnClass += ' is-active';
  }

  return (
    <div className="jb-m-composer-tools">
      <input
        ref={imageInputRef}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={handleFileChange}
      />
      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        onChange={handleFileChange}
      />

      <button
        type="button"
        className="jb-m-composer-tools__btn"
        aria-label="上传图片"
        title="拍照或选图上传"
        disabled={props.disabled}
        onClick={() => {
          if (imageInputRef.current !== null) {
            imageInputRef.current.click();
          }
        }}
      >
        <antdIcons.PictureOutlined />
      </button>

      <button
        type="button"
        className="jb-m-composer-tools__btn"
        aria-label="挂载文件附件"
        title="选择文件挂附件"
        disabled={props.disabled}
        onClick={() => {
          if (fileInputRef.current !== null) {
            fileInputRef.current.click();
          }
        }}
      >
        <antdIcons.PaperClipOutlined />
      </button>

      <button
        type="button"
        className={richBtnClass}
        aria-label="切换富文本编辑器"
        aria-pressed={props.richTextMode}
        title="切换富文本输入"
        disabled={props.disabled}
        onClick={props.onToggleRichText}
      >
        <antdIcons.FormOutlined />
      </button>
    </div>
  );
}
