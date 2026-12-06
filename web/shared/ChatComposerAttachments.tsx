/**
 * 积木 AI 全站对话输入区共用附件挂载与工具栏插槽组件（ChatComposerAttachments）：
 * 1. 统一服务「机器人对话流」与「工作区多轮聊天区」，彻底消除两处输入栏重复代码；
 * 2. 顶部展示可点击预览、可移除的待发送图片缩略图与文件胶囊条，发送时自动拼合 Markdown 链接；
 * 3. 输入区左下角提供统一「+」添加图片/文件按钮与可选右侧插槽（如模型选择器），并支持 Ctrl+V 粘贴与拖拽上传；
 * 4. 调用方：web/plugins/bots-chat/ChatPane.tsx、web/plugins/workspaces/WorkspaceSessionComposer.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as attachmentApi from '../core/AttachmentApi.ts';
import type * as types from '../types/Types.ts';
import * as errorUtils from '../utils/ErrorUtils.ts';
import * as formatUtils from '../utils/FormatUtils.ts';
import * as attachmentLightbox from './AttachmentLightbox.tsx';
import * as composerKeyHelper from './ComposerKeyHelper.ts';
import * as markdownBody from './MarkdownBody.tsx';

/**
 * 从拖拽或剪贴板 DataTransfer 中提取文件对象列表。
 * @param input 包含 DataTransfer 对象的单对象入参。
 * @returns 文件数组。
 */
function extractTransferFiles(input: { readonly transfer: DataTransfer | null }): File[] {
  if (input.transfer === null) return [];

  const result: File[] = [];
  for (let idx = 0; idx < input.transfer.files.length; idx += 1) {
    const fileItem = input.transfer.files.item(idx);
    if (fileItem !== null) {
      result.push(fileItem);
    }
  }
  return result;
}

/**
 * 将输入文本与待发送附件列表拼合为最终发送的 Markdown 消息正文。
 * 调用方：web/plugins/bots-chat/ChatPane.tsx、web/plugins/workspaces/WorkspaceSessionComposer.tsx。
 * @param input 文本草稿与待发送附件列表。
 * @returns 拼合后的 Markdown 消息正文（纯空白返回空串）。
 */
export function mergeMessageWithAttachments(input: {
  /** 用户输入的正文草稿文本。 */
  readonly text: string;
  /** 待随消息一并发送的已上传附件列表。 */
  readonly attachments: readonly types.UploadedAttachment[];
}): string {
  const cleanText = input.text.trim();
  if (input.attachments.length === 0) return cleanText;

  const attLines = input.attachments.map((att) =>
    attachmentApi.formatAttachmentMarkdown({ attachment: att }),
  );
  const attBlock = attLines.join('\n');
  if (cleanText.length === 0) return attBlock;

  return `${cleanText}\n\n${attBlock}`;
}

/** 共享对话输入与附件挂载面板属性契约。 */
export interface ChatComposerPanelProps {
  /** 当前输入草稿文本（普通模式纯文本 / 富文本模式 Markdown）。 */
  readonly draft: string;
  /** 草稿内容变更回调。 */
  readonly onChangeDraft: (nextText: string) => void;
  /** 当前待发送附件队列。 */
  readonly attachments: readonly types.UploadedAttachment[];
  /** 更新待发送附件队列的状态更新器回调。 */
  readonly onChangeAttachments: (
    updater: (prev: readonly types.UploadedAttachment[]) => readonly types.UploadedAttachment[],
  ) => void;
  /** 输入框与上传控制是否禁用。 */
  readonly disabled: boolean;
  /** 消息是否正在发送中（决定发送按钮 loading 态）。 */
  readonly sending?: boolean;
  /** 输入框空态占位引导文本。 */
  readonly placeholder: string;
  /** 输入框无障碍朗读标签。 */
  readonly ariaLabel: string;
  /** 可选顶部控制栏插槽（如工作区 Bot/模型选择条）。 */
  readonly topControls?: react.ReactNode;
  /** 可选底部工具条扩展插槽（紧随「+」添加按钮之后，如模型选择器）。 */
  readonly toolbarExtra?: react.ReactNode;
  /** 可选固定嵌在输入框下方的语音输入控件插槽。 */
  readonly voiceSlot?: react.ReactNode;
  /** 可选底栏操作提示文案。 */
  readonly hintText?: react.ReactNode;
  /** 普通 TextArea 行高范围配置。 */
  readonly autoSize?: {
    /** 最小行数。 */
    readonly minRows: number;
    /** 最大行数。 */
    readonly maxRows: number;
  };
  /** 可选底层原生 HTMLTextAreaElement 引用回调。 */
  readonly textAreaRef?: (el: HTMLTextAreaElement | null) => void;
  /** 触发提交发送回调。 */
  readonly onSubmit: () => void;
}

/**
 * 渲染支持「+」上传图片/文件、粘贴与拖拽上传、待发胶囊条及底部插槽的统一对话输入面板。
 * 调用方：ChatPane.tsx、WorkspaceSessionComposer.tsx。
 * @param props 草稿、附件队列、控制开关与提交回调属性。
 * @returns 统一对话输入面板 JSX 元素。
 */
export function ChatComposerPanel(props: ChatComposerPanelProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 维护上传状态、拖拽高亮与灯箱预览目标
  //==========================================================
  /** 是否有文件正在上传至 ./api/attachments。 */
  const [uploading, setUploading] = react.useState<boolean>(false);
  /** 是否有文件拖拽悬停在输入盒上方。 */
  const [dragOver, setDragOver] = react.useState<boolean>(false);
  /** 待发送区缩略图点击放大预览目标。 */
  const [lightboxTarget, setLightboxTarget] = react.useState<
    attachmentLightbox.LightboxImageTarget | undefined
  >(undefined);

  /** 隐藏图片与通用附件统一文件选择 input 引用。 */
  const fileInputRef = react.useRef<HTMLInputElement | null>(null);
  /** 拖拽进出深度计数，避免经过子元素误关提示遮罩。 */
  const dragDepthRef = react.useRef<number>(0);

  //==========================================================
  //  2. 处理批量上传、剪贴板粘贴、文件选择器与移除待发附件
  //==========================================================
  const uploadFilesToPending = react.useCallback(
    async (files: readonly File[]): Promise<void> => {
      if (files.length === 0 || props.disabled) return;

      setUploading(true);
      const added: types.UploadedAttachment[] = [];
      try {
        for (const file of files) {
          const item = await attachmentApi.uploadAttachmentFile({ file });
          added.push(item);
        }
      } catch (err: unknown) {
        void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '上传附件失败' }));
      } finally {
        setUploading(false);
      }

      if (added.length > 0) {
        props.onChangeAttachments((prev) => [...prev, ...added]);
      }
    },
    [antdMsg, props.disabled, props.onChangeAttachments],
  );

  const handleFileInputChange = (ev: react.ChangeEvent<HTMLInputElement>): void => {
    const fileList = ev.target.files;
    if (fileList === null || fileList.length === 0) return;

    const picked: File[] = [];
    for (let idx = 0; idx < fileList.length; idx += 1) {
      const f = fileList.item(idx);
      if (f !== null) {
        picked.push(f);
      }
    }
    ev.target.value = '';
    if (picked.length > 0) {
      void uploadFilesToPending(picked);
    }
  };

  const handleRemovePending = (targetId: string): void => {
    props.onChangeAttachments((prev) => prev.filter((att) => att.id !== targetId));
  };

  const canSend =
    !props.disabled
    && !uploading
    && props.sending !== true
    && (props.draft.trim().length > 0 || props.attachments.length > 0);

  let resolvedAutoSize = { minRows: 2, maxRows: 12 };
  if (props.autoSize !== undefined) {
    resolvedAutoSize = props.autoSize;
  }

  //==========================================================
  //  3. 渲染待发送附件胶囊条、极速输入框与底部「+」挂载工具条
  //==========================================================
  return (
    <div
      className="jb-composer jb-composer-panel"
      data-drag-over={dragOver}
      onDragEnter={(ev) => {
        if (props.disabled) return;

        if (ev.dataTransfer.types.includes('Files')) {
          ev.preventDefault();
          dragDepthRef.current += 1;
          setDragOver(true);
        }
      }}
      onDragOver={(ev) => {
        if (props.disabled) return;

        if (ev.dataTransfer.types.includes('Files')) {
          ev.preventDefault();
        }
      }}
      onDragLeave={() => {
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) {
          setDragOver(false);
        }
      }}
      onDrop={(ev) => {
        dragDepthRef.current = 0;
        setDragOver(false);
        if (props.disabled) return;

        const files = extractTransferFiles({ transfer: ev.dataTransfer });
        if (files.length === 0) return;

        ev.preventDefault();
        void uploadFilesToPending(files);
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="jb-rt-hidden-input"
        aria-hidden="true"
        tabIndex={-1}
        onChange={handleFileInputChange}
      />

      {dragOver && (
        <div className="jb-rt-drop-overlay" aria-hidden="true">
          <span>松开即可添加到待发送附件</span>
        </div>
      )}

      {props.topControls}

      {props.attachments.length > 0 && (
        <div className="jb-composer-attachments" aria-label="待发送附件列表">
          {props.attachments.map((att) => {
            const sizeLabel = formatUtils.formatFileSize({ bytes: att.size });
            if (att.isImage) {
              const thumbSrc = attachmentApi.resolveAttachmentHref({ rawUrl: att.url, download: false });
              return (
                <div key={att.id} className="jb-composer-att-thumb">
                  <button
                    type="button"
                    className="jb-composer-att-thumb__preview"
                    title={`预览图片：${att.fileName}`}
                    onClick={() => setLightboxTarget({ rawSrc: att.url, alt: att.fileName })}
                  >
                    <img src={thumbSrc} alt={att.fileName} />
                  </button>
                  <span className="jb-composer-att-thumb__name" title={att.fileName}>
                    {att.fileName}
                  </span>
                  <button
                    type="button"
                    className="jb-composer-att-remove"
                    title="移除图片"
                    aria-label={`移除 ${att.fileName}`}
                    onClick={() => handleRemovePending(att.id)}
                  >
                    <antdIcons.CloseOutlined />
                  </button>
                </div>
              );
            }

            return (
              <div key={att.id} className="jb-composer-att-pill">
                <span className="jb-composer-att-pill__icon" aria-hidden="true">
                  {markdownBody.renderFileTypeIcon({ fileName: att.fileName })}
                </span>
                <span className="jb-composer-att-pill__name" title={att.fileName}>
                  {att.fileName}
                </span>
                <span className="jb-composer-att-pill__size">{sizeLabel}</span>
                <button
                  type="button"
                  className="jb-composer-att-remove"
                  title="移除附件"
                  aria-label={`移除 ${att.fileName}`}
                  onClick={() => handleRemovePending(att.id)}
                >
                  <antdIcons.CloseOutlined />
                </button>
              </div>
            );
          })}
        </div>
      )}

      <antd.Input.TextArea
        ref={(inst) => {
          if (props.textAreaRef === undefined) return;

          let textEl: HTMLTextAreaElement | null = null;
          if (inst !== null && inst.resizableTextArea !== undefined) {
            textEl = inst.resizableTextArea.textArea;
          }
          props.textAreaRef(textEl);
        }}
        variant="borderless"
        value={props.draft}
        disabled={props.disabled}
        autoSize={resolvedAutoSize}
        placeholder={props.placeholder}
        aria-label={props.ariaLabel}
        onChange={(ev) => props.onChangeDraft(ev.target.value)}
        onPaste={(ev) => {
          const files = extractTransferFiles({ transfer: ev.clipboardData });
          if (files.length === 0) return;

          ev.preventDefault();
          void uploadFilesToPending(files);
        }}
        onKeyDown={(ev) => {
          composerKeyHelper.handleEnterSubmitKeyDown({
            event: ev,
            onSubmit: () => {
              if (canSend) {
                props.onSubmit();
              }
            },
          });
        }}
      />

      <div className="jb-composer__foot">
        <div className="jb-composer__tools-left">
          <antd.Tooltip title="添加图片或文件（亦支持 Ctrl+V 粘贴或拖拽上传）">
            <button
              type="button"
              className="jb-composer-tool-btn jb-composer-tool-btn--add"
              aria-label="添加图片或文件附件"
              disabled={props.disabled || uploading}
              onClick={() => {
                if (fileInputRef.current !== null) {
                  fileInputRef.current.click();
                }
              }}
            >
              <antdIcons.PlusOutlined />
            </button>
          </antd.Tooltip>

          {props.voiceSlot}
          {props.toolbarExtra}

          {uploading && (
            <span className="jb-composer-uploading-pill">
              <antd.Spin size="small" />
              <span>上传中…</span>
            </span>
          )}

          {props.hintText !== undefined && (
            <span className="jb-composer__hint">{props.hintText}</span>
          )}
        </div>

        <span className="jb-composer__actions">
          <antd.Button
            type="primary"
            size="small"
            className="jb-composer__send-btn"
            icon={<antdIcons.SendOutlined />}
            loading={props.sending === true}
            disabled={!canSend}
            onClick={props.onSubmit}
          >
            发送
          </antd.Button>
        </span>
      </div>

      <attachmentLightbox.AttachmentLightbox
        target={lightboxTarget}
        onClose={() => setLightboxTarget(undefined)}
      />
    </div>
  );
}
