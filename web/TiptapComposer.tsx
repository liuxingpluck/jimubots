/**
 * JimuBots v0.8 Tiptap 富文本编辑器与聊天输入组件：
 * 基于 @tiptap/react + @tiptap/starter-kit + @tiptap/markdown + @tiptap/extensions (Placeholder)，
 * 支持所见即所得 Markdown 输入（粗体、斜体、列表、标题、行内代码、代码块、引用等）、
 * 中文输入法 IME 组字安全 Enter 发送 / Shift+Enter 换行、多模型下拉切换、
 * 图片/文件上传与 Ctrl+V 截图粘贴与拖拽放入，以及外部模板/任务正文双向同步。
 */
import * as antdIcons from '@ant-design/icons';
import * as tiptapExtensions from '@tiptap/extensions';
import * as tiptapMarkdown from '@tiptap/markdown';
import * as tiptapReact from '@tiptap/react';
import * as tiptapStarterKit from '@tiptap/starter-kit';
import * as antd from 'antd';
import * as react from 'react';
import * as api from './Api.ts';
import type * as types from './Types.ts';

/** 编辑器停手后自动保存本地未发草稿的默认防抖等待时长（3 秒）。 */
export const DRAFT_AUTO_SAVE_IDLE_MS = 3000;

/** 图片附件 Data URL 最大允许体积（4 MB）。 */
const MAX_IMAGE_ATTACHMENT_BYTES = 4 * 1024 * 1024;

/** 文本文件截断预览最大字节上限（32 KB）。 */
const MAX_TEXT_PREVIEW_BYTES = 32 * 1024;

/** 单条消息允许携带的最大附件数量上限。 */
const MAX_ATTACHMENTS_PER_MESSAGE = 10;

/** 附件文件选择框接受的图片与常见文档类型清单。 */
const ATTACHMENTS_INPUT_ACCEPT = [
  'image/*',
  '.txt',
  '.md',
  '.markdown',
  '.json',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.csv',
  '.log',
  '.yaml',
  '.yml',
  '.xml',
  '.html',
  '.css',
  '.sql',
  '.sh',
  '.toml',
  '.pdf',
].join(',');

/** 常见可安全按 UTF-8 读取截断预览的纯文本与代码后缀集合。 */
const TEXT_FILE_EXTENSIONS = new Set<string>([
  '.txt',
  '.md',
  '.markdown',
  '.json',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.csv',
  '.log',
  '.yaml',
  '.yml',
  '.xml',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.sql',
  '.sh',
  '.bash',
  '.toml',
  '.ini',
  '.conf',
  '.cfg',
  '.java',
  '.go',
  '.rs',
  '.c',
  '.cpp',
  '.h',
  '.hpp',
  '.vue',
  '.svelte',
]);

/** 常见图片后缀集合（用于缺失 MIME 类型时的回退识别）。 */
const IMAGE_FILE_EXTENSIONS = new Set<string>(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg']);

/** 图片 MIME 类型到默认扩展名的映射表（遵循 JM003 禁 switch）。 */
const IMAGE_MIME_TO_EXT: Readonly<Record<string, string>> = {
  'image/png': 'png',       /** PNG 图片 */
  'image/jpeg': 'jpg',      /** JPEG 图片 */
  'image/webp': 'webp',     /** WebP 图片 */
  'image/gif': 'gif',       /** GIF 动图 */
  'image/bmp': 'bmp',       /** BMP 位图 */
  'image/svg+xml': 'svg',   /** SVG 矢量图 */
};

/** 暴露给父组件的 Tiptap 输入框命令句柄。 */
export interface TiptapComposerHandle {
  readonly setContent: (markdownText: string) => void;    /** 填入 Markdown 正文并聚焦末尾 */
  readonly clear: () => void;                             /** 清空当前编辑器内容 */
  readonly focus: () => void;                             /** 聚焦编辑器光标 */
  readonly getMarkdown: () => string;                     /** 提取当前干净 Markdown 文本 */
  readonly flushDraft: () => void;                        /** 立即将当前未发草稿写入 localStorage */
}

/** 编辑器单轮提交附加选项（例如一键点亮 `#调试`）。 */
export interface TiptapComposerSendOptions {
  readonly debug?: boolean;    /** 本轮发送是否携带 #调试 轨迹录制标志 */
}

/** 编辑器提交消息回调签名（支持携带可选图片或文件附件列表与单轮提交选项）。 */
export type TiptapComposerSendHandler = (
  markdownText: string,
  attachments?: readonly types.ChatAttachment[],
  options?: TiptapComposerSendOptions,
) => Promise<boolean>;

/** TiptapComposer 组件属性契约。 */
export interface TiptapComposerProps {
  readonly composerRef?: react.Ref<TiptapComposerHandle>;    /** 命令式控制句柄引用 */
  readonly botLabel?: string;                                /** 目标机器人或主体显示名 */
  readonly placeholder: string;                              /** 空输入占位提示文案 */
  readonly sending: boolean;                                 /** 是否正在提交或等待后端响应 */
  readonly allowContinuousSend?: boolean;                    /** 是否允许非阻塞无限连续发问（永不锁死输入框与发送按钮） */
  readonly showStopButton?: boolean;                         /** 连续发问模式下是否在发送按钮旁显示「停止」按钮（仅内部 LLM 生成中展示） */
  readonly exclusiveHelper?: types.BotExclusiveHelperInfo;   /** 若当前 Bot 被外部 AI 独占接管，底部栏展示接管徽章替代本地模型选择器 */
  readonly disabled?: boolean;                               /** 是否禁用编辑与提交 */
  readonly syncKey?: string;                                 /** 外部正文同步主键（变更同步） */
  readonly initialContent?: string;                          /** 初始 Markdown 正文内容 */
  readonly draftKey?: string;                                /** 本地草稿键名（3 秒自动暂存） */
  readonly draftIdleMs?: number;                             /** 草稿自动保存防抖毫秒数 */
  readonly submitLabel?: string;                             /** 提交按钮文案（默认「发送」） */
  readonly submitDisabled?: boolean;                         /** 外部额外禁用提交按钮标记 */
  readonly allowEmptySubmit?: boolean;                       /** 是否允许空文本提交 */
  readonly clearOnSubmit?: boolean;                          /** 提交前是否清空编辑器 */
  readonly submitOnEnter?: boolean;                          /** 是否支持单按 Enter 提交 */
  readonly hideSubmitButton?: boolean;                       /** 是否隐藏内置提交按钮 */
  readonly compact?: boolean;                                /** 是否使用紧凑模式 */
  readonly hintText?: string;                                /** 自定义底部左侧提示文本 */
  readonly extraFooterLeft?: react.ReactNode;                /** 底部左侧附加控件插槽 */
  readonly modelOptions?: readonly string[];                 /** 可选模型列表（底部下拉） */
  readonly defaultModel?: string;                            /** 当前 Bot 默认模型（首项展示） */
  readonly selectedModel?: string;                           /** 当前选中的覆盖模型（空为默认） */
  readonly onChangeModel?: (nextModel: string) => void;      /** 切换模型下拉框回调 */
  readonly enableAttachments?: boolean;                       /** 是否启用图片/文件上传与粘贴 */
  readonly enableVoiceInput?: boolean;                        /** 是否启用语音转文字按钮（默认开启） */
  readonly enableDebugToggle?: boolean;                       /** 是否展示一键 #调试 单轮切换按钮 */
  readonly active?: boolean;                                  /** 当前所在视图是否激活（默认 true，失活即释放语音资源） */
  readonly onChangeMarkdown?: (markdownText: string) => void; /** 正文变化回调 */
  readonly onSend?: TiptapComposerSendHandler;                /** 提交回调（返回 true 表成功） */
  readonly onStop?: () => void;                               /** 运行中主动停止回调 */
}

/** 单条浏览器原生 SpeechRecognition 识别备选结果。 */
interface BrowserSpeechAlternative {
  readonly transcript: string;    /** 识别出的文本片段 */
}

/** 浏览器原生 SpeechRecognition 单条语句结果。 */
interface BrowserSpeechResult {
  readonly isFinal: boolean;                                      /** 是否已收口为最终结果 */
  readonly length: number;                                        /** 备选列表长度 */
  readonly [index: number]: BrowserSpeechAlternative | undefined; /** 索引访问备选文本 */
}

/** 浏览器原生 SpeechRecognition onresult 事件对象。 */
interface BrowserSpeechResultEvent {
  readonly results: {
    readonly length: number;                                      /** 语句列表总长度 */
    readonly [index: number]: BrowserSpeechResult | undefined;    /** 索引访问单句结果 */
  };
}

/** 浏览器原生 SpeechRecognition onerror 事件对象。 */
interface BrowserSpeechErrorEvent {
  readonly error?: string;    /** 错误码（如 not-allowed / network / no-speech） */
}

/** 浏览器原生 SpeechRecognition 实例接口（兼容 Chrome / Safari 前缀实现）。 */
interface BrowserSpeechRecognition {
  lang: string;                                                /** 识别语言（默认 zh-CN） */
  interimResults: boolean;                                     /** 是否流式输出中间识别文本 */
  continuous: boolean;                                         /** 是否连续识别多句 */
  onresult: ((ev: BrowserSpeechResultEvent) => void) | null;   /** 收到识别结果回调 */
  onerror: ((ev: BrowserSpeechErrorEvent) => void) | null;     /** 发生错误回调 */
  onend: (() => void) | null;                                  /** 识别结束回调 */
  start: () => void;                                           /** 启动识别 */
  stop: () => void;                                            /** 优雅停止并保留已有识别 */
  abort: () => void;                                           /** 立即中止识别 */
}

/** 浏览器原生 SpeechRecognition 构造函数签名。 */
type BrowserSpeechRecognitionCtor = new () => BrowserSpeechRecognition;

/** 语音输入按钮状态对应的 Tooltip 文案映射（遵循 JM001/JM003 禁用三元与 switch）。 */
const VOICE_TOOLTIP_MAP: Readonly<Record<'idle' | 'speech_api' | 'recording' | 'transcribing', string>> = {
  idle: '语音转文字输入',
  speech_api: '正在语音输入，点击结束',
  recording: '正在录音，点击停止并转文字',
  transcribing: '正在转写语音为文字…',
};

/** 录音兜底最大时长（秒）与上传体积保护上限（9.5 MiB）。 */
const MAX_VOICE_RECORDING_SECONDS = 120;
const MAX_VOICE_RECORDING_BYTES = Math.floor(9.5 * 1024 * 1024);

/**
 * 探测浏览器是否提供原生 Web Speech API 语音识别构造器。
 * @returns `SpeechRecognition` 或 `webkitSpeechRecognition` 构造器；不支持时返回 undefined。
 */
function resolveSpeechRecognitionCtor(): BrowserSpeechRecognitionCtor | undefined {
  if (typeof window === 'undefined') return undefined;

  const speechWin = window as unknown as {
    readonly SpeechRecognition?: BrowserSpeechRecognitionCtor;
    readonly webkitSpeechRecognition?: BrowserSpeechRecognitionCtor;
  };
  return speechWin.SpeechRecognition ?? speechWin.webkitSpeechRecognition;
}

/**
 * 检测当前浏览器环境是否支持 MediaRecorder 录音 + 麦克风采集（供原生语音识别不可用时兜底）。
 * @returns 具备录音采集能力返回 true。
 */
function canUseMediaRecorderFallback(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  if (typeof MediaRecorder === 'undefined') return false;

  return typeof navigator.mediaDevices?.getUserMedia === 'function';
}

/**
 * 检测当前是否处于浏览器的非安全上下文（如局域网 `http://` 访问，浏览器会禁用麦克风）。
 * @returns 明确处于非安全上下文时返回 true。
 */
function isInsecureVoiceContext(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.isSecureContext === 'boolean') return !window.isSecureContext;

  return false;
}

/**
 * 按最终选定的音频 MIME 构造单个 MediaRecorder 实例，避免重复构造导致音轨占用异常。
 * @param audioStream 麦克风采集到的媒体流。
 * @param mimeType 探测出的浏览器支持音频 MIME（未指定时回退浏览器默认编码）。
 * @returns 新建的 MediaRecorder 实例。
 */
function createAudioRecorder(audioStream: MediaStream, mimeType: string | undefined): MediaRecorder {
  if (mimeType !== undefined) return new MediaRecorder(audioStream, { mimeType });

  return new MediaRecorder(audioStream);
}

/**
 * 将字节大小格式化为易读紧凑体积文案（如 `512 B`、`14.2 KB`、`1.8 MB`）。
 * @param byteCount 文件字节大小。
 * @returns 格式化后的文件体积文本。
 */
export function formatAttachmentSize(byteCount: number): string {
  if (!Number.isFinite(byteCount) || byteCount <= 0) return '0 B';
  if (byteCount < 1024) return `${String(Math.round(byteCount))} B`;
  if (byteCount < 1024 * 1024) return `${(byteCount / 1024).toFixed(1)} KB`;

  return `${(byteCount / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * 提取文件名的小写扩展名（含前导点，无扩展名返回空串）。
 * @param fileName 原始文件名。
 * @returns 小写扩展名（如 `.png`、`.md`）。
 */
function getLowerFileExtension(fileName: string): string {
  const trimmed = fileName.trim();
  const dotIdx = trimmed.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === trimmed.length - 1) return '';

  return trimmed.slice(dotIdx).toLowerCase();
}

/**
 * 判断文件是否为图片类型（按 MIME 前缀或常见图片扩展名判定）。
 * @param targetFile 浏览器 File 对象。
 * @returns 为图片返回 true。
 */
function isImageAttachmentFile(targetFile: File): boolean {
  if (targetFile.type.toLowerCase().startsWith('image/')) return true;

  return IMAGE_FILE_EXTENSIONS.has(getLowerFileExtension(targetFile.name));
}

/**
 * 判断非图片文件是否适合按 UTF-8 读取截断文本预览供模型分析。
 * @param targetFile 浏览器 File 对象。
 * @returns 可按纯文本读取返回 true。
 */
function isTextReadableAttachmentFile(targetFile: File): boolean {
  const lowerMime = targetFile.type.toLowerCase();
  if (lowerMime.startsWith('text/')) return true;

  if (
    lowerMime === 'application/json'
    || lowerMime === 'application/xml'
    || lowerMime === 'application/javascript'
    || lowerMime === 'application/typescript'
    || lowerMime === 'application/yaml'
    || lowerMime === 'application/x-yaml'
  ) {
    return true;
  }

  return TEXT_FILE_EXTENSIONS.has(getLowerFileExtension(targetFile.name));
}

/**
 * 为剪贴板粘贴的截图自动生成带时分秒后缀的清晰文件名（如 `screenshot-194501.png`）。
 * @param mimeType 剪贴板图片的 MIME 类型。
 * @returns 格式化后的截图文件名。
 */
function buildPastedScreenshotName(mimeType: string): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  const ext = IMAGE_MIME_TO_EXT[mimeType.toLowerCase()] ?? 'png';
  return `screenshot-${hh}${mm}${ss}.${ext}`;
}

/**
 * 使用 FileReader 将指定文件或切片异步读取为 Data URL 字符串。
 * @param blob 待读取的文件或 Blob 对象。
 * @returns Base64 Data URL 字符串。
 */
function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
        return;
      }
      reject(new Error('无法解析图片数据'));
    };
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(blob);
  });
}

/**
 * 使用 FileReader 按 UTF-8 读取文件前 maxBytes 字节作为模型可读文本预览。
 * @param targetFile 原始文本或代码文件。
 * @param maxBytes 最大读取字节数（≤32KB）。
 * @returns 截断后的 UTF-8 文本预览内容。
 */
function readFileHeadAsText(targetFile: File, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const slicedBlob = targetFile.slice(0, maxBytes);
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
        return;
      }
      resolve('');
    };
    reader.onerror = () => reject(new Error('读取文本文件失败'));
    reader.readAsText(slicedBlob, 'utf-8');
  });
}

/**
 * 估算 Data URL 字符串对应的原始二进制字节大小。
 * @param dataUrl Base64 Data URL 字符串。
 * @returns 估算字节数。
 */
function estimateDataUrlBytes(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx < 0) return dataUrl.length;

  const base64Part = dataUrl.slice(commaIdx + 1);
  return Math.floor((base64Part.length * 3) / 4);
}

/**
 * 当图片体积超过 4MB 时尝试使用离屏 Canvas 等比缩放与 JPEG 压缩，控制载荷在 ≤4MB 内。
 * @param rawDataUrl 原始图片 Data URL。
 * @returns 压缩后的 Data URL、MIME 与体积；压缩后仍超限或无法压缩时返回 undefined。
 */
function compressOversizedImage(
  rawDataUrl: string,
): Promise<{ readonly dataUrl: string; readonly mimeType: string; readonly size: number } | undefined> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const maxSide = 1920;
        let targetWidth = img.naturalWidth;
        let targetHeight = img.naturalHeight;
        if (targetWidth <= 0 || targetHeight <= 0) {
          resolve(undefined);
          return;
        }
        if (targetWidth > maxSide || targetHeight > maxSide) {
          const ratio = Math.min(maxSide / targetWidth, maxSide / targetHeight);
          targetWidth = Math.max(1, Math.round(targetWidth * ratio));
          targetHeight = Math.max(1, Math.round(targetHeight * ratio));
        }

        const canvas = document.createElement('canvas');
        canvas.width = targetWidth;
        canvas.height = targetHeight;
        const ctx = canvas.getContext('2d');
        if (ctx === null) {
          resolve(undefined);
          return;
        }
        ctx.drawImage(img, 0, 0, targetWidth, targetHeight);

        const qualities = [0.85, 0.7, 0.55];
        for (const quality of qualities) {
          const compressedUrl = canvas.toDataURL('image/jpeg', quality);
          const estimatedSize = estimateDataUrlBytes(compressedUrl);
          if (estimatedSize <= MAX_IMAGE_ATTACHMENT_BYTES) {
            resolve({
              dataUrl: compressedUrl,
              mimeType: 'image/jpeg',
              size: estimatedSize,
            });
            return;
          }
        }
        resolve(undefined);
      } catch {
        resolve(undefined);
      }
    };
    img.onerror = () => resolve(undefined);
    img.src = rawDataUrl;
  });
}

/** 单个浏览器 File 转换为 ChatAttachment 的结果包装。 */
interface ConvertAttachmentResult {
  readonly attachment?: types.ChatAttachment;    /** 转换成功的附件对象 */
  readonly warning?: string;                     /** 超限或读取失败时的中文提示 */
}

/**
 * 将浏览器 File 对象转换为标准 ChatAttachment（图片含 ≤4MB dataUrl，文本含 ≤32KB textPreview）。
 * @param targetFile 原始文件对象。
 * @param fromPaste 是否来源于剪贴板粘贴（用于自动命名 screenshot-HHmmss.png）。
 * @param seqNumber 本批次防重递增序号。
 * @returns 转换结果对象。
 */
async function convertFileToChatAttachment(
  targetFile: File,
  fromPaste: boolean,
  seqNumber: number,
): Promise<ConvertAttachmentResult> {
  const uniqueId = `att_${String(Date.now())}_${String(seqNumber)}_${Math.random().toString(36).slice(2, 7)}`;
  const isImage = isImageAttachmentFile(targetFile);
  let resolvedMime = targetFile.type.trim();
  if (resolvedMime.length === 0) {
    resolvedMime = 'application/octet-stream';
    if (isImage) {
      resolvedMime = 'image/png';
    }
  }

  let resolvedName = targetFile.name.trim();
  const isGenericPasteName =
    fromPaste
    && (resolvedName.length === 0
      || resolvedName.toLowerCase() === 'image.png'
      || resolvedName.toLowerCase() === 'blob');
  if (isImage && (resolvedName.length === 0 || isGenericPasteName)) {
    resolvedName = buildPastedScreenshotName(resolvedMime);
  }
  if (resolvedName.length === 0) {
    resolvedName = `file-${String(seqNumber)}`;
  }

  if (isImage) {
    try {
      const rawDataUrl = await readBlobAsDataUrl(targetFile);
      let finalDataUrl = rawDataUrl;
      let finalMime = resolvedMime;
      let finalSize = targetFile.size;

      const exceedsImageLimit =
        targetFile.size > MAX_IMAGE_ATTACHMENT_BYTES || estimateDataUrlBytes(rawDataUrl) > MAX_IMAGE_ATTACHMENT_BYTES;
      if (exceedsImageLimit) {
        const compressed = await compressOversizedImage(rawDataUrl);
        if (compressed === undefined) {
          return {
            warning: `图片「${resolvedName}」超过 4MB 且压缩后仍超限，已跳过`,
          };
        }
        finalDataUrl = compressed.dataUrl;
        finalMime = compressed.mimeType;
        finalSize = compressed.size;
      }

      return {
        attachment: {
          id: uniqueId,
          name: resolvedName,
          mimeType: finalMime,
          size: finalSize,
          kind: 'image',
          dataUrl: finalDataUrl,
        },
      };
    } catch {
      return {
        warning: `读取图片「${resolvedName}」失败，已跳过`,
      };
    }
  }

  let textPreview: string | undefined;
  if (isTextReadableAttachmentFile(targetFile)) {
    try {
      const headText = await readFileHeadAsText(targetFile, MAX_TEXT_PREVIEW_BYTES);
      if (headText.length > 0) {
        textPreview = headText;
      }
    } catch {
      textPreview = undefined;
    }
  }

  return {
    attachment: {
      id: uniqueId,
      name: resolvedName,
      mimeType: resolvedMime,
      size: targetFile.size,
      kind: 'file',
      textPreview,
    },
  };
}

/**
 * 从 Tiptap 编辑器实例提取干净的 Markdown 正文（优先使用 getMarkdown，缺省时回退 getText）。
 * @param editorInstance Tiptap 编辑器实例。
 * @returns 去除首尾空白后的 Markdown 文本。
 */
function extractEditorMarkdown(editorInstance: tiptapReact.Editor | null): string {
  if (editorInstance === null) return '';

  const maybeMarkdownFn = (editorInstance as { readonly getMarkdown?: () => string }).getMarkdown;
  if (typeof maybeMarkdownFn === 'function') return maybeMarkdownFn.call(editorInstance).trim();

  return editorInstance.getText().trim();
}

/**
 * 将 Markdown 字符串填入 Tiptap 编辑器（可选是否将光标定位到末尾）。
 * @param editorInstance Tiptap 编辑器实例。
 * @param markdownText 目标 Markdown 文本。
 * @param focusEnd 是否聚焦编辑器末尾。
 */
function applyMarkdownContent(
  editorInstance: tiptapReact.Editor | null,
  markdownText: string,
  focusEnd = true,
): void {
  if (editorInstance === null) return;

  if (markdownText.length === 0) {
    editorInstance.commands.clearContent(false);
  }
  if (markdownText.length > 0) {
    editorInstance.commands.setContent(markdownText, { contentType: 'markdown' });
  }
  if (focusEnd) {
    editorInstance.commands.focus('end');
  }
}

/**
 * 构建支持中文输入法 IME 防误触的 Enter 发送 / Shift+Enter 换行 / Mod-Enter 快捷键扩展。
 * @param onEnterSendRef 最新提交触发器引用。
 * @param submitOnEnterRef 是否启用单按 Enter 提交开关引用。
 * @param isImeComposing 读取当前是否处于 IME 组字选词状态的回调。
 * @returns Tiptap 键盘扩展实例。
 */
function createSendOnEnterExtension(
  onEnterSendRef: react.RefObject<() => void>,
  submitOnEnterRef: react.RefObject<boolean>,
  isImeComposing: () => boolean,
): tiptapReact.Extension {
  /** 与 Tiptap 原生回车等价的换行命令链（含代码块与列表项延续）。 */
  const insertNewline = ({ editor }: { readonly editor: tiptapReact.Editor }): boolean =>
    editor.commands.first(({ commands }) => [
      () => commands.newlineInCode(),
      () => commands.splitListItem('listItem'),
      () => commands.createParagraphNear(),
      () => commands.liftEmptyBlock(),
      () => commands.splitBlock(),
    ]);

  return tiptapReact.Extension.create({
    name: 'jbSendOnEnter',
    priority: 1000,
    /** 注册 Enter 发送、Mod-Enter 提交与 Shift-Enter / Alt-Enter 换行快捷键。 */
    addKeyboardShortcuts() {
      return {
        /** 在启用 submitOnEnter 且非输入法组字状态下拦截 Enter 并触发提交。 */
        Enter: ({ editor }) => {
          if (!submitOnEnterRef.current) return false;
          //G 中文输入法 IME 组字选词回车交还输入法本身处理，绝不提前发送半截拼音。
          if (isImeComposing() || editor.view.composing) return false;

          onEnterSendRef.current();
          return true;
        },
        /** 多行富文本正文模式下支持 Ctrl/Cmd+Enter 快捷保存或提交。 */
        'Mod-Enter': ({ editor }) => {
          if (isImeComposing() || editor.view.composing) return false;

          onEnterSendRef.current();
          return true;
        },
        'Shift-Enter': insertNewline,
        'Alt-Enter': insertNewline,
      };
    },
  });
}

/**
 * JimuBots 主聊天与任务共用的 Tiptap 所见即所得富文本编辑组件。
 * @param props 组件属性。
 * @returns 包含附件预览条、富文本编辑器、模型下拉选择、附件上传与提交按钮的容器视图。
 */
export function TiptapComposer(props: TiptapComposerProps): react.JSX.Element {
  const { message } = antd.App.useApp();
  const initialHasContent = (props.initialContent ?? '').trim().length > 0;
  const [hasContent, setHasContent] = react.useState<boolean>(initialHasContent);
  const [draftStatusLabel, setDraftStatusLabel] = react.useState<string | undefined>(undefined);
  const [attachments, setAttachments] = react.useState<types.ChatAttachment[]>([]);
  const [isDragOver, setIsDragOver] = react.useState<boolean>(false);
  const [previewAttachment, setPreviewAttachment] = react.useState<types.ChatAttachment | undefined>(undefined);
  const [voicePhase, setVoicePhase] = react.useState<'idle' | 'speech_api' | 'recording' | 'transcribing'>('idle');
  const [recordingSeconds, setRecordingSeconds] = react.useState<number>(0);
  const [debugTurnEnabled, setDebugTurnEnabled] = react.useState<boolean>(false);

  //M 使用 ref 持有最新回调函数、草稿键、附件队列与 IME 组字标志，避免重建编辑器导致输入焦点或撤销栈丢失。
  const placeholderRef = react.useRef<string>(props.placeholder);
  const sendingRef = react.useRef<boolean>(props.sending);
  const allowContinuousSendRef = react.useRef<boolean>(props.allowContinuousSend === true);
  const disabledRef = react.useRef<boolean>(props.disabled === true);
  const clearOnSubmitRef = react.useRef<boolean>(props.clearOnSubmit !== false);
  const allowEmptyRef = react.useRef<boolean>(props.allowEmptySubmit === true);
  const submitOnEnterRef = react.useRef<boolean>(props.submitOnEnter !== false);
  const enableAttachmentsRef = react.useRef<boolean>(props.enableAttachments === true);
  const enableDebugToggleRef = react.useRef<boolean>(props.enableDebugToggle === true);
  const debugTurnEnabledRef = react.useRef<boolean>(debugTurnEnabled);
  const draftKeyRef = react.useRef<string | undefined>(props.draftKey);
  const draftIdleMsRef = react.useRef<number>(props.draftIdleMs ?? DRAFT_AUTO_SAVE_IDLE_MS);
  const onSendRef = react.useRef<TiptapComposerSendHandler | undefined>(props.onSend);
  const onChangeRef = react.useRef<((markdownText: string) => void) | undefined>(props.onChangeMarkdown);
  const imeComposingRef = react.useRef<boolean>(false);
  const keydownImeRef = react.useRef<boolean>(false);
  const triggerSendRef = react.useRef<() => void>(() => undefined);
  const addAttachmentFilesRef = react.useRef<(files: readonly File[], fromPaste: boolean) => Promise<void>>(
    async () => undefined,
  );
  const attachmentsRef = react.useRef<readonly types.ChatAttachment[]>(attachments);
  const attachmentSeqRef = react.useRef<number>(0);
  const dragDepthRef = react.useRef<number>(0);
  const fileInputRef = react.useRef<HTMLInputElement | null>(null);
  const imageInputRef = react.useRef<HTMLInputElement | null>(null);
  const speechRecRef = react.useRef<BrowserSpeechRecognition | null>(null);
  const mediaRecorderRef = react.useRef<MediaRecorder | null>(null);
  const mediaStreamRef = react.useRef<MediaStream | null>(null);
  const audioChunksRef = react.useRef<Blob[]>([]);
  const recordingTimerRef = react.useRef<number | undefined>(undefined);
  const voiceBaseMarkdownRef = react.useRef<string>('');
  const speechRecognizedAnyRef = react.useRef<boolean>(false);
  const voiceSessionTokenRef = react.useRef<number>(0);
  const voicePhaseRef = react.useRef<'idle' | 'speech_api' | 'recording' | 'transcribing'>(voicePhase);
  const suppressingSyncUpdateRef = react.useRef<boolean>(false);
  const suppressingDraftOnSubmitRef = react.useRef<boolean>(false);
  const lastAppliedSyncKeyRef = react.useRef<string | undefined>(undefined);
  const appliedDraftKeyRef = react.useRef<string | undefined>(undefined);
  const draftTimerRef = react.useRef<number | undefined>(undefined);
  const draftDirtyRef = react.useRef<boolean>(false);
  const editorRef = react.useRef<tiptapReact.Editor | null>(null);

  placeholderRef.current = props.placeholder;
  sendingRef.current = props.sending;
  allowContinuousSendRef.current = props.allowContinuousSend === true;
  disabledRef.current = props.disabled === true;
  clearOnSubmitRef.current = props.clearOnSubmit !== false;
  allowEmptyRef.current = props.allowEmptySubmit === true;
  submitOnEnterRef.current = props.submitOnEnter !== false;
  enableAttachmentsRef.current = props.enableAttachments === true;
  enableDebugToggleRef.current = props.enableDebugToggle === true;
  debugTurnEnabledRef.current = debugTurnEnabled;
  draftKeyRef.current = props.draftKey;
  draftIdleMsRef.current = props.draftIdleMs ?? DRAFT_AUTO_SAVE_IDLE_MS;
  onSendRef.current = props.onSend;
  onChangeRef.current = props.onChangeMarkdown;
  attachmentsRef.current = attachments;
  voicePhaseRef.current = voicePhase;

  /** 清理尚未触发的本地草稿自动保存防抖定时器。 */
  const clearDraftTimer = react.useCallback((): void => {
    if (draftTimerRef.current !== undefined) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = undefined;
    }
  }, []);

  /** 批量解析用户选择、粘贴或拖入的图片与文档，校验体积后并入待发送附件队列。 */
  const addAttachmentFiles = react.useCallback(
    async (fileList: readonly File[], fromPaste: boolean): Promise<void> => {
      if (!enableAttachmentsRef.current || fileList.length === 0) return;

      const remainingSlots = MAX_ATTACHMENTS_PER_MESSAGE - attachmentsRef.current.length;
      if (remainingSlots <= 0) {
        void message.warning(`单条消息最多支持 ${String(MAX_ATTACHMENTS_PER_MESSAGE)} 个附件`);
        return;
      }

      const filesToProcess = fileList.slice(0, remainingSlots);
      if (fileList.length > remainingSlots) {
        void message.warning(`超出单条附件上限（${String(MAX_ATTACHMENTS_PER_MESSAGE)} 个），已截取前 ${String(remainingSlots)} 个`);
      }

      const addedItems: types.ChatAttachment[] = [];
      for (const fileEntry of filesToProcess) {
        attachmentSeqRef.current += 1;
        const converted = await convertFileToChatAttachment(fileEntry, fromPaste, attachmentSeqRef.current);
        if (converted.warning !== undefined) {
          void message.warning(converted.warning);
        }
        if (converted.attachment !== undefined) {
          addedItems.push(converted.attachment);
        }
      }

      if (addedItems.length === 0) return;

      setAttachments((prevList) => [...prevList, ...addedItems].slice(0, MAX_ATTACHMENTS_PER_MESSAGE));
    },
    [message],
  );

  addAttachmentFilesRef.current = addAttachmentFiles;

  /** 从待发送附件队列中移除指定 ID 的附件。 */
  const handleRemoveAttachment = react.useCallback((attachmentId: string): void => {
    setAttachments((prevList) => prevList.filter((item) => item.id !== attachmentId));
  }, []);

  const isContinuousMode = props.allowContinuousSend === true;
  const isInputBlocked = props.disabled === true || (!isContinuousMode && props.sending);

  const editor = tiptapReact.useEditor({
    extensions: [
      tiptapStarterKit.StarterKit.configure({
        link: { openOnClick: false, autolink: true },
      }),
      tiptapExtensions.Placeholder.configure({
        placeholder: () => placeholderRef.current,
        showOnlyWhenEditable: false,
      }),
      tiptapMarkdown.Markdown,
      createSendOnEnterExtension(
        triggerSendRef,
        submitOnEnterRef,
        () => imeComposingRef.current || keydownImeRef.current,
      ),
    ],
    editable: !isInputBlocked,
    onUpdate: ({ editor: currentEditor }) => {
      const extracted = extractEditorMarkdown(currentEditor);
      setHasContent(extracted.length > 0);
      if (suppressingSyncUpdateRef.current) return;

      onChangeRef.current?.(extracted);
      if (suppressingDraftOnSubmitRef.current) return;

      const currentDraftKey = draftKeyRef.current;
      if (currentDraftKey === undefined || currentDraftKey.trim().length === 0) return;

      //M 键盘停手满 draftIdleMs（默认 3 秒）自动将未发草稿暂存至 localStorage（绝不自动发送）。
      draftDirtyRef.current = true;
      setDraftStatusLabel(undefined);
      clearDraftTimer();
      draftTimerRef.current = window.setTimeout(() => {
        draftTimerRef.current = undefined;
        if (draftKeyRef.current !== currentDraftKey) return;

        api.saveComposerDraft(currentDraftKey, extracted);
        draftDirtyRef.current = false;
        if (extracted.trim().length > 0) {
          setDraftStatusLabel('草稿已暂存');
          return;
        }
        setDraftStatusLabel(undefined);
      }, draftIdleMsRef.current);
    },
    editorProps: {
      attributes: {
        class: 'jb-editor',
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-label': '富文本 Markdown 编辑器',
      },
      /** 拦截剪贴板截图/图片与文件粘贴并转入预览队列；粘贴纯文本时完全放行不干扰。 */
      handlePaste: (_view, event) => {
        if (!enableAttachmentsRef.current) return false;

        if (disabledRef.current || (!allowContinuousSendRef.current && sendingRef.current)) {
          return false;
        }

        const clipboard = event.clipboardData;
        if (clipboard === null) return false;

        const imageFiles: File[] = [];
        const otherFiles: File[] = [];
        for (const item of Array.from(clipboard.items)) {
          if (item.kind !== 'file') {
            continue;
          }
          const extractedFile = item.getAsFile();
          if (extractedFile === null) {
            continue;
          }
          if (isImageAttachmentFile(extractedFile)) {
            imageFiles.push(extractedFile);
            continue;
          }
          otherFiles.push(extractedFile);
        }

        if (imageFiles.length > 0) {
          event.preventDefault();
          void addAttachmentFilesRef.current(imageFiles, true);
          return true;
        }

        const plainText = clipboard.getData('text/plain').trim();
        if (otherFiles.length > 0 && plainText.length === 0) {
          event.preventDefault();
          void addAttachmentFilesRef.current(otherFiles, true);
          return true;
        }

        return false;
      },
      /** 拦截拖拽落入编辑区的本地图片与文件，统一加入附件队列并阻止浏览器默认跳转。 */
      handleDrop: (_view, event) => {
        if (!enableAttachmentsRef.current) return false;

        if (disabledRef.current || (!allowContinuousSendRef.current && sendingRef.current)) {
          return false;
        }

        const droppedFiles = event.dataTransfer?.files;
        if (droppedFiles === undefined || droppedFiles.length === 0) return false;

        event.preventDefault();
        event.stopPropagation();
        dragDepthRef.current = 0;
        setIsDragOver(false);
        void addAttachmentFilesRef.current(Array.from(droppedFiles), false);
        return true;
      },
      handleDOMEvents: {
        /** 记录输入法组字开始，防止选词回车误发送。 */
        compositionstart: () => {
          imeComposingRef.current = true;
          return false;
        },
        /** 组字上屏结束后立即恢复回车发送能力。 */
        compositionend: () => {
          imeComposingRef.current = false;
          keydownImeRef.current = false;
          return false;
        },
        /** 兜底识别部分 WebView / 浏览器在 keydown.isComposing 或 keyCode 229 上的组字信号。 */
        keydown: (_view, event) => {
          keydownImeRef.current = event.isComposing || event.keyCode === 229;
          return false;
        },
      },
    },
  });

  editorRef.current = editor;

  //M 同步可编辑状态并在切换机器人或占位文案时刷新 Placeholder 装饰器。
  react.useEffect(() => {
    if (editor === null) return;

    editor.setEditable(!isInputBlocked);
  }, [editor, isInputBlocked]);

  react.useEffect(() => {
    if (editor === null || editor.isDestroyed) return;

    editor.view.dispatch(editor.state.tr);
  }, [editor, props.placeholder]);

  //M 当外部 syncKey 变更（如切换选中的任务或重新打开弹窗）时，无闪烁同步初始 Markdown 正文。
  react.useEffect(() => {
    if (editor === null || editor.isDestroyed) return;
    if (props.syncKey === undefined) return;
    if (lastAppliedSyncKeyRef.current === props.syncKey) return;

    lastAppliedSyncKeyRef.current = props.syncKey;
    suppressingSyncUpdateRef.current = true;
    const nextInitial = props.initialContent ?? '';
    applyMarkdownContent(editor, nextInitial, false);
    setHasContent(nextInitial.trim().length > 0);
    suppressingSyncUpdateRef.current = false;
  }, [editor, props.syncKey, props.initialContent]);

  //M 当 draftKey 变更（切入不同会话或任务）时，先落盘旧草稿、清空待发附件再恢复目标键名的未发草稿。
  react.useEffect(() => {
    if (editor === null || editor.isDestroyed) return;
    if (props.draftKey === undefined || props.draftKey.trim().length === 0) return;
    if (appliedDraftKeyRef.current === props.draftKey) return;

    const prevDraftKey = appliedDraftKeyRef.current;
    if (prevDraftKey !== undefined && draftDirtyRef.current) {
      clearDraftTimer();
      api.saveComposerDraft(prevDraftKey, extractEditorMarkdown(editor));
      draftDirtyRef.current = false;
    }
    clearDraftTimer();

    appliedDraftKeyRef.current = props.draftKey;
    const restoredDraft = api.loadComposerDraft(props.draftKey);
    suppressingSyncUpdateRef.current = true;
    applyMarkdownContent(editor, restoredDraft, false);
    setHasContent(restoredDraft.trim().length > 0);
    setAttachments([]);
    setDebugTurnEnabled(false);
    suppressingSyncUpdateRef.current = false;
    draftDirtyRef.current = false;
    if (restoredDraft.trim().length > 0) {
      setDraftStatusLabel('已恢复草稿');
      return;
    }
    setDraftStatusLabel(undefined);
  }, [editor, props.draftKey, clearDraftTimer]);

  /** 立即清理录音秒表、媒体流音轨与 Web Speech 识别句柄，防止页面卸载或切换后麦克风常亮泄漏。 */
  const cleanupVoiceResources = react.useCallback((): void => {
    voiceSessionTokenRef.current += 1;
    if (recordingTimerRef.current !== undefined) {
      window.clearInterval(recordingTimerRef.current);
      recordingTimerRef.current = undefined;
    }
    if (speechRecRef.current !== null) {
      try {
        speechRecRef.current.abort();
      } catch {
        //G 忽略已停止识别器的清理异常。
      }
      speechRecRef.current = null;
    }
    if (mediaRecorderRef.current !== null && mediaRecorderRef.current.state !== 'inactive') {
      try {
        mediaRecorderRef.current.stop();
      } catch {
        //G 忽略已停止录音器的清理异常。
      }
    }
    mediaRecorderRef.current = null;
    if (mediaStreamRef.current !== null) {
      for (const mediaTrack of mediaStreamRef.current.getTracks()) {
        mediaTrack.stop();
      }
      mediaStreamRef.current = null;
    }
    audioChunksRef.current = [];
  }, []);

  //M 组件卸载时清除定时器与语音资源，并将尚未落盘的未发草稿立即写入 localStorage，防丢字。
  react.useEffect(() => {
    return () => {
      cleanupVoiceResources();
      clearDraftTimer();
      const activeKey = appliedDraftKeyRef.current ?? draftKeyRef.current;
      if (activeKey === undefined || activeKey.trim().length === 0) return;
      if (!draftDirtyRef.current) return;

      const currentEditor = editorRef.current;
      if (currentEditor === null || currentEditor.isDestroyed) return;

      api.saveComposerDraft(activeKey, extractEditorMarkdown(currentEditor));
      draftDirtyRef.current = false;
    };
  }, [clearDraftTimer, cleanupVoiceResources]);

  const isComposerActive = props.active !== false;

  //M 当切换主 Tab 或手机端退回会话列表页使编辑器失活时，立刻清理语音/麦克风资源并复位状态。
  react.useEffect(() => {
    if (isComposerActive) return;

    cleanupVoiceResources();
    voicePhaseRef.current = 'idle';
    setVoicePhase('idle');
    setRecordingSeconds(0);
  }, [isComposerActive, cleanupVoiceResources]);

  /** 将识别到的语音文字流式/追加填入编辑器并保持草稿与内容态同步。 */
  const applyVoiceMarkdownToEditor = react.useCallback((nextMarkdown: string): void => {
    const currentEditor = editorRef.current;
    if (currentEditor === null || currentEditor.isDestroyed) return;

    applyMarkdownContent(currentEditor, nextMarkdown, true);
    setHasContent(extractEditorMarkdown(currentEditor).length > 0);
  }, []);

  /**
   * 兜底录音 + `POST ./api/audio/transcribe` 语音转文字流程（适配 iOS Safari / 微信 / 飞书内置 WebView）。
   * @param sessionToken 本轮语音采集会话递增序号。
   */
  const startMediaRecorderStt = react.useCallback(
    async (sessionToken: number): Promise<void> => {
      if (!canUseMediaRecorderFallback()) {
        setVoicePhase('idle');
        void message.warning('当前浏览器不支持原生语音识别或录音采集，请改用支持麦克风的现代浏览器');
        return;
      }

      let audioStream: MediaStream;
      try {
        audioStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch {
        if (voiceSessionTokenRef.current === sessionToken) {
          setVoicePhase('idle');
        }
        void message.warning('无法获取麦克风权限，请在系统或浏览器设置中允许访问麦克风');
        return;
      }

      if (voiceSessionTokenRef.current !== sessionToken) {
        for (const mediaTrack of audioStream.getTracks()) {
          mediaTrack.stop();
        }
        return;
      }

      mediaStreamRef.current = audioStream;
      audioChunksRef.current = [];
      const chosenMime = api.pickSupportedAudioRecorderMimeType((mime) => MediaRecorder.isTypeSupported(mime));
      let recorder: MediaRecorder;
      try {
        recorder = createAudioRecorder(audioStream, chosenMime);
      } catch {
        for (const mediaTrack of audioStream.getTracks()) {
          mediaTrack.stop();
        }
        mediaStreamRef.current = null;
        if (voiceSessionTokenRef.current === sessionToken) {
          setVoicePhase('idle');
        }
        void message.warning('当前设备音频录制初始化失败，请直接键盘输入');
        return;
      }

      mediaRecorderRef.current = recorder;
      setRecordingSeconds(0);
      setVoicePhase('recording');

      let elapsedSec = 0;
      recordingTimerRef.current = window.setInterval(() => {
        elapsedSec += 1;
        setRecordingSeconds(elapsedSec);
        if (elapsedSec >= MAX_VOICE_RECORDING_SECONDS && recorder.state === 'recording') {
          recorder.stop();
        }
      }, 1000);

      recorder.ondataavailable = (dataEv: BlobEvent): void => {
        if (dataEv.data.size > 0) {
          audioChunksRef.current.push(dataEv.data);
        }
      };

      recorder.onerror = (): void => {
        cleanupVoiceResources();
        setVoicePhase('idle');
        void message.warning('录音过程中断，请重新尝试');
      };

      recorder.onstop = (): void => {
        if (recordingTimerRef.current !== undefined) {
          window.clearInterval(recordingTimerRef.current);
          recordingTimerRef.current = undefined;
        }
        for (const mediaTrack of audioStream.getTracks()) {
          mediaTrack.stop();
        }
        if (mediaStreamRef.current === audioStream) {
          mediaStreamRef.current = null;
        }
        if (mediaRecorderRef.current === recorder) {
          mediaRecorderRef.current = null;
        }

        if (voiceSessionTokenRef.current !== sessionToken) {
          audioChunksRef.current = [];
          return;
        }

        const recordedChunks = [...audioChunksRef.current];
        audioChunksRef.current = [];
        if (recordedChunks.length === 0) {
          setVoicePhase('idle');
          void message.info('未录制到有效语音内容');
          return;
        }

        const resolvedMime = recorder.mimeType || chosenMime || 'audio/webm';
        const audioBlob = new Blob(recordedChunks, { type: resolvedMime });
        if (audioBlob.size > MAX_VOICE_RECORDING_BYTES) {
          setVoicePhase('idle');
          void message.warning('单段语音超过 9.5 MB 限制，请分段录入后再试');
          return;
        }

        setVoicePhase('transcribing');
        void (async () => {
          try {
            const audioDataUrl = await readBlobAsDataUrl(audioBlob);
            if (voiceSessionTokenRef.current !== sessionToken) return;

            const sttRes = await api.transcribeAudio({
              audioBase64: audioDataUrl,
              mimeType: resolvedMime,
              language: 'zh',
            });
            if (voiceSessionTokenRef.current !== sessionToken) return;

            const cleanText = sttRes.text.trim();
            if (cleanText.length === 0) {
              void message.info('未识别到清晰语音内容，请靠近麦克风重试');
              return;
            }
            const currentBase = extractEditorMarkdown(editorRef.current);
            const nextMarkdown = api.mergeVoiceTranscriptText({
              baseText: currentBase,
              spokenText: cleanText,
            });
            applyVoiceMarkdownToEditor(nextMarkdown);
          } catch (sttErr: unknown) {
            const isNotConfiguredStt =
              sttErr instanceof api.JimuApiError
              && (sttErr.code === 'STT_NOT_CONFIGURED' || sttErr.statusCode === 501);
            if (isNotConfiguredStt) {
              void message.warning(sttErr.message);
              return;
            }
            let errText = '请稍后重试';
            if (sttErr instanceof Error && sttErr.message.trim().length > 0) {
              errText = sttErr.message;
            }
            void message.warning(`语音转文字失败：${errText}`);
          } finally {
            if (voiceSessionTokenRef.current === sessionToken) {
              setVoicePhase('idle');
              setRecordingSeconds(0);
            }
          }
        })();
      };

      recorder.start(300);
    },
    [applyVoiceMarkdownToEditor, cleanupVoiceResources, message],
  );

  /** 一键开启或停止语音转文字（优先原生 SpeechRecognition 流式识别，降级录音直传后端转写）。 */
  const handleToggleVoiceInput = react.useCallback((): void => {
    if (isInputBlocked || voicePhase === 'transcribing') return;

    if (voicePhase === 'speech_api') {
      try {
        speechRecRef.current?.stop();
      } catch {
        //G 忽略停止原生识别器的偶发异常。
      }
      speechRecRef.current = null;
      setVoicePhase('idle');
      return;
    }

    if (voicePhase === 'recording') {
      if (mediaRecorderRef.current !== null && mediaRecorderRef.current.state !== 'inactive') {
        mediaRecorderRef.current.stop();
        return;
      }
      setVoicePhase('idle');
      return;
    }

    if (isInsecureVoiceContext()) {
      void message.warning('局域网 HTTP 环境下浏览器会禁用麦克风，请通过本机或 HTTPS 访问以使用语音转文字');
      return;
    }

    const sessionToken = voiceSessionTokenRef.current + 1;
    voiceSessionTokenRef.current = sessionToken;
    voiceBaseMarkdownRef.current = extractEditorMarkdown(editorRef.current);
    speechRecognizedAnyRef.current = false;

    const SpeechCtor = resolveSpeechRecognitionCtor();
    if (SpeechCtor !== undefined) {
      try {
        const recognition = new SpeechCtor();
        recognition.lang = 'zh-CN';
        recognition.interimResults = true;
        recognition.continuous = true;

        recognition.onresult = (resEvent: BrowserSpeechResultEvent): void => {
          if (voiceSessionTokenRef.current !== sessionToken) return;

          const segments: string[] = [];
          for (let idx = 0; idx < resEvent.results.length; idx += 1) {
            const altText = resEvent.results[idx]?.[0]?.transcript ?? '';
            if (altText.length > 0) {
              segments.push(altText);
            }
          }
          const spoken = segments.join('').trim();
          if (spoken.length === 0) return;

          speechRecognizedAnyRef.current = true;
          const nextMd = api.mergeVoiceTranscriptText({
            baseText: voiceBaseMarkdownRef.current,
            spokenText: spoken,
          });
          applyVoiceMarkdownToEditor(nextMd);
        };

        recognition.onerror = (errEvent: BrowserSpeechErrorEvent): void => {
          if (voiceSessionTokenRef.current !== sessionToken) return;

          speechRecRef.current = null;
          const errCode = errEvent.error ?? '';
          if (errCode === 'aborted') {
            setVoicePhase('idle');
            return;
          }
          if (errCode === 'no-speech') {
            setVoicePhase('idle');
            void message.info('未检测到语音输入');
            return;
          }
          if (errCode === 'not-allowed' || errCode === 'audio-capture') {
            setVoicePhase('idle');
            void message.warning('麦克风权限未开启或未检测到可用麦克风');
            return;
          }

          //G 部分 WebView / 受限网络下原生 SpeechRecognition 返回 service/network 不可用，若尚无产出则自动降级录音兜底。
          if (!speechRecognizedAnyRef.current && canUseMediaRecorderFallback()) {
            void startMediaRecorderStt(sessionToken);
            return;
          }
          setVoicePhase('idle');
          void message.warning('浏览器语音识别暂不可用，请重试或改用键盘输入');
        };

        recognition.onend = (): void => {
          if (speechRecRef.current !== recognition) return;

          speechRecRef.current = null;
          if (voiceSessionTokenRef.current === sessionToken) {
            setVoicePhase('idle');
          }
        };

        speechRecRef.current = recognition;
        voicePhaseRef.current = 'speech_api';
        setVoicePhase('speech_api');
        recognition.start();
        return;
      } catch {
        speechRecRef.current = null;
      }
    }

    void startMediaRecorderStt(sessionToken);
  }, [applyVoiceMarkdownToEditor, isInputBlocked, message, startMediaRecorderStt, voicePhase]);

  /** 提取干净 Markdown 与附件后提交：支持仅发附件不写字，失败时自动恢复文本与附件。 */
  const submitCurrentMarkdown = react.useCallback((): void => {
    if (editor === null || onSendRef.current === undefined) return;
    if (disabledRef.current || (!allowContinuousSendRef.current && sendingRef.current)) return;

    const markdownText = extractEditorMarkdown(editor);
    const submittedAttachments = [...attachmentsRef.current];
    const hasAnyPayload = markdownText.length > 0 || submittedAttachments.length > 0;
    if (!hasAnyPayload && !allowEmptyRef.current) return;

    if (voicePhaseRef.current === 'speech_api' && speechRecRef.current !== null) {
      voiceSessionTokenRef.current += 1;
      try {
        speechRecRef.current.stop();
      } catch {
        //G 忽略发送前自动收口原生语音识别的异常。
      }
      speechRecRef.current = null;
      voicePhaseRef.current = 'idle';
      setVoicePhase('idle');
    }

    const submittedDraftKey = draftKeyRef.current;
    clearDraftTimer();
    draftDirtyRef.current = false;
    setDraftStatusLabel(undefined);

    const shouldClear = clearOnSubmitRef.current;
    const isDebugTurn = enableDebugToggleRef.current && debugTurnEnabledRef.current;
    if (shouldClear) {
      suppressingDraftOnSubmitRef.current = true;
      editor.commands.clearContent(true);
      suppressingDraftOnSubmitRef.current = false;
      setHasContent(false);
      setAttachments([]);
      if (isDebugTurn) {
        setDebugTurnEnabled(false);
      }
    }

    let attachmentsArg: readonly types.ChatAttachment[] | undefined;
    if (submittedAttachments.length > 0) {
      attachmentsArg = submittedAttachments;
    }
    let sendOptionsArg: TiptapComposerSendOptions | undefined;
    if (isDebugTurn) {
      sendOptionsArg = { debug: true };
    }

    void onSendRef.current(markdownText, attachmentsArg, sendOptionsArg).then((sendSucceeded) => {
      if (sendSucceeded) {
        if (submittedDraftKey !== undefined && submittedDraftKey.trim().length > 0) {
          api.clearComposerDraft(submittedDraftKey);
        }
        return;
      }
      if (!shouldClear || editor.isDestroyed) return;

      //G 仅当用户尚未重新输入其它内容或新附件时自动恢复失败草稿与附件，防止覆盖新编辑。
      if (markdownText.length > 0 && extractEditorMarkdown(editor).length === 0) {
        applyMarkdownContent(editor, markdownText, true);
        setHasContent(true);
        if (submittedDraftKey !== undefined && submittedDraftKey.trim().length > 0) {
          api.saveComposerDraft(submittedDraftKey, markdownText);
          draftDirtyRef.current = false;
        }
      }
      if (submittedAttachments.length > 0 && attachmentsRef.current.length === 0) {
        setAttachments(submittedAttachments);
      }
      if (isDebugTurn && !debugTurnEnabledRef.current) {
        setDebugTurnEnabled(true);
      }
    });
  }, [editor, clearDraftTimer]);

  triggerSendRef.current = submitCurrentMarkdown;

  //M 向父组件暴露 setContent / clear / focus / getMarkdown / flushDraft 句柄。
  react.useImperativeHandle(
    props.composerRef,
    () => ({
      /** 将引导词或草稿以 Markdown 解析填入编辑器并聚焦末尾。 */
      setContent: (markdownText: string): void => {
        if (editor === null) return;

        applyMarkdownContent(editor, markdownText, true);
        setHasContent(extractEditorMarkdown(editor).length > 0);
      },
      /** 清空编辑器全部内容与待发送附件。 */
      clear: (): void => {
        if (editor === null) return;

        clearDraftTimer();
        draftDirtyRef.current = false;
        editor.commands.clearContent(true);
        setHasContent(false);
        setAttachments([]);
        setDebugTurnEnabled(false);
        setDraftStatusLabel(undefined);
      },
      /** 聚焦输入光标到编辑器。 */
      focus: (): void => {
        editor?.commands.focus();
      },
      /** 提取当前编辑器中的干净 Markdown 文本。 */
      getMarkdown: (): string => extractEditorMarkdown(editor),
      /** 立即将当前未发草稿同步写入 localStorage（供页面自动刷新前防丢字调用）。 */
      flushDraft: (): void => {
        clearDraftTimer();
        const activeKey = appliedDraftKeyRef.current ?? draftKeyRef.current;
        if (activeKey === undefined || activeKey.trim().length === 0) return;
        if (editor === null || editor.isDestroyed) return;

        const currentMd = extractEditorMarkdown(editor);
        api.saveComposerDraft(activeKey, currentMd);
        draftDirtyRef.current = false;
        if (currentMd.trim().length > 0) {
          setDraftStatusLabel('草稿已暂存');
          return;
        }
        setDraftStatusLabel(undefined);
      },
    }),
    [editor, clearDraftTimer],
  );

  /** 处理隐藏文件选择框变更并将所选文件加入待发送附件队列。 */
  const handleFileInputChange = (ev: react.ChangeEvent<HTMLInputElement>): void => {
    const pickedFiles = ev.target.files;
    if (pickedFiles !== null && pickedFiles.length > 0) {
      void addAttachmentFiles(Array.from(pickedFiles), false);
    }
    ev.target.value = '';
  };

  /** 判断拖拽载荷是否包含本地文件。 */
  const hasTransferFiles = (dataTransfer: DataTransfer): boolean => {
    return Array.from(dataTransfer.types).includes('Files');
  };

  /** 拖拽进入输入框区域时高亮虚线边框。 */
  const handleDragEnter = (ev: react.DragEvent<HTMLDivElement>): void => {
    if (props.enableAttachments !== true || isInputBlocked) return;
    if (!hasTransferFiles(ev.dataTransfer)) return;

    ev.preventDefault();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  };

  /** 拖拽经过输入框区域时允许放置复制。 */
  const handleDragOver = (ev: react.DragEvent<HTMLDivElement>): void => {
    if (props.enableAttachments !== true || isInputBlocked) return;
    if (!hasTransferFiles(ev.dataTransfer)) return;

    ev.preventDefault();
    ev.dataTransfer.dropEffect = 'copy';
  };

  /** 拖拽离开输入框区域时递减深度并取消高亮。 */
  const handleDragLeave = (ev: react.DragEvent<HTMLDivElement>): void => {
    if (props.enableAttachments !== true) return;
    if (!hasTransferFiles(ev.dataTransfer)) return;

    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragOver(false);
    }
  };

  /** 拖拽松手在输入框非编辑区（如预览条/底部工具栏）时接收文件附件。 */
  const handleContainerDrop = (ev: react.DragEvent<HTMLDivElement>): void => {
    if (props.enableAttachments !== true || isInputBlocked) return;

    dragDepthRef.current = 0;
    setIsDragOver(false);
    const droppedFiles = ev.dataTransfer.files;
    if (droppedFiles.length === 0) return;

    ev.preventDefault();
    ev.stopPropagation();
    void addAttachmentFiles(Array.from(droppedFiles), false);
  };

  let composerBoxClass = 'jb-composer';
  if (props.compact === true) {
    composerBoxClass = `${composerBoxClass} jb-composer--compact`;
  }
  if (isInputBlocked) {
    composerBoxClass = `${composerBoxClass} jb-composer--disabled`;
  }
  if (isDragOver) {
    composerBoxClass = `${composerBoxClass} jb-composer--drag-over`;
  }

  let resolvedHint = 'Markdown 所见即所得 · Enter 发送 · Shift+Enter 换行';
  if (props.botLabel !== undefined && props.botLabel.trim().length > 0) {
    resolvedHint = `发送给 ${props.botLabel}`;
  }
  if (props.hintText !== undefined) {
    resolvedHint = props.hintText;
  }

  const hasExclusiveTakeover = props.exclusiveHelper !== undefined;
  const showModelSelector = props.onChangeModel !== undefined && !hasExclusiveTakeover;
  const normalizedSelectedModel = (props.selectedModel ?? '').trim();
  const modelSelectOptions: string[] = [];
  const seenModels = new Set<string>();
  for (const rawOpt of props.modelOptions ?? []) {
    const cleanOpt = rawOpt.trim();
    if (cleanOpt.length === 0 || seenModels.has(cleanOpt)) {
      continue;
    }
    seenModels.add(cleanOpt);
    modelSelectOptions.push(cleanOpt);
  }
  if (normalizedSelectedModel.length > 0 && !seenModels.has(normalizedSelectedModel)) {
    modelSelectOptions.unshift(normalizedSelectedModel);
  }

  let defaultModelOptionLabel = '默认';
  if (props.defaultModel !== undefined && props.defaultModel.trim().length > 0) {
    defaultModelOptionLabel = `默认（${props.defaultModel.trim()}）`;
  }

  const showSubmitShortcut = props.botLabel !== undefined && props.hintText === undefined;
  let debugActiveAttr = 'false';
  if (debugTurnEnabled) {
    debugActiveAttr = 'true';
  }
  const resolvedSubmitLabel = props.submitLabel ?? '发送';
  const hasAttachments = attachments.length > 0;
  const submitBlocked =
    isInputBlocked
    || props.submitDisabled === true
    || (!hasContent && !hasAttachments && props.allowEmptySubmit !== true);

  let showStopButton = props.sending && props.onStop !== undefined;
  if (isContinuousMode) {
    showStopButton = props.showStopButton === true && props.onStop !== undefined;
  }
  const showSendButton = props.hideSubmitButton !== true && (isContinuousMode || !showStopButton);
  const showStopAction = props.hideSubmitButton !== true && showStopButton;

  return (
    <div
      className={composerBoxClass}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleContainerDrop}
    >
      {isDragOver && (
        <div className="jb-composer__drop-overlay" aria-live="polite">
          <antdIcons.PaperClipOutlined />
          <span>松手添加图片或文件附件</span>
        </div>
      )}

      {props.enableAttachments === true && (
        <>
          <input
            ref={imageInputRef}
            type="file"
            multiple
            accept="image/*"
            className="jb-visually-hidden"
            aria-label="选择或拍摄图片上传"
            onChange={handleFileInputChange}
          />
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={ATTACHMENTS_INPUT_ACCEPT}
            className="jb-visually-hidden"
            aria-label="选择要上传的图片或文件"
            onChange={handleFileInputChange}
          />
        </>
      )}

      {attachments.length > 0 && (
        <div className="jb-att-strip" aria-label="待发送附件列表">
          {attachments.map((attItem) => {
            const formattedSize = formatAttachmentSize(attItem.size);
            if (attItem.kind === 'image' && attItem.dataUrl !== undefined) {
              return (
                <div
                  key={attItem.id}
                  className="jb-att-thumb"
                  title={`${attItem.name} (${formattedSize}) · 点击查看大图`}
                >
                  <button
                    type="button"
                    className="jb-att-thumb__btn"
                    aria-label={`放大预览图片 ${attItem.name}`}
                    onClick={() => setPreviewAttachment(attItem)}
                  >
                    <img src={attItem.dataUrl} alt={attItem.name} className="jb-att-thumb__img" />
                  </button>
                  <button
                    type="button"
                    className="jb-att-remove-btn"
                    aria-label={`移除附件 ${attItem.name}`}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      handleRemoveAttachment(attItem.id);
                    }}
                  >
                    ×
                  </button>
                </div>
              );
            }

            return (
              <div
                key={attItem.id}
                className="jb-att-file-pill"
                title={`${attItem.name} (${formattedSize})`}
              >
                <span className="jb-att-file-pill__icon" aria-hidden="true">
                  <antdIcons.FileTextOutlined />
                </span>
                <span className="jb-att-file-pill__name">{attItem.name}</span>
                <span className="jb-att-file-pill__size">{formattedSize}</span>
                <button
                  type="button"
                  className="jb-att-file-pill__remove"
                  aria-label={`移除附件 ${attItem.name}`}
                  onClick={() => handleRemoveAttachment(attItem.id)}
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>
      )}

      <tiptapReact.EditorContent
        editor={editor}
        className="jb-editor-wrap"
        onScrollCapture={(ev) => {
          const scrollEl = ev.target;
          if (scrollEl instanceof HTMLElement) {
            ev.currentTarget.toggleAttribute('data-scrolled', scrollEl.scrollTop > 0);
          }
        }}
      />

      <div className="jb-composer__foot">
        <div className="jb-composer__tools-left">
          {props.enableAttachments === true && (
            <>
              <antd.Tooltip title="上传图片或拍照（移动端直接调起相册/相机）">
                <button
                  type="button"
                  className="jb-composer__attach-btn"
                  disabled={isInputBlocked}
                  aria-label="上传图片或拍照"
                  onClick={() => imageInputRef.current?.click()}
                >
                  <antdIcons.PictureOutlined />
                </button>
              </antd.Tooltip>

              <antd.Tooltip title="上传图片或文件（支持 Ctrl+V 粘贴截图 / 拖拽放入）">
                <button
                  type="button"
                  className="jb-composer__attach-btn"
                  disabled={isInputBlocked}
                  aria-label="添加图片或文件附件"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <antdIcons.PaperClipOutlined />
                </button>
              </antd.Tooltip>
            </>
          )}

          {props.enableVoiceInput !== false && (
            <antd.Tooltip title={VOICE_TOOLTIP_MAP[voicePhase]}>
              <button
                type="button"
                className="jb-composer__voice-btn"
                data-voice-state={voicePhase}
                disabled={isInputBlocked || voicePhase === 'transcribing'}
                aria-label="语音转文字输入"
                aria-pressed={voicePhase === 'speech_api' || voicePhase === 'recording'}
                onClick={handleToggleVoiceInput}
              >
                {voicePhase === 'transcribing' && <antdIcons.LoadingOutlined />}
                {voicePhase !== 'transcribing' && <antdIcons.AudioOutlined />}
                {voicePhase === 'speech_api' && <span className="jb-composer__voice-label">识别中</span>}
                {voicePhase === 'recording' && (
                  <span className="jb-composer__voice-label">
                    {api.formatAudioRecordingClock(recordingSeconds)}
                  </span>
                )}
                {voicePhase === 'transcribing' && <span className="jb-composer__voice-label">转写中</span>}
              </button>
            </antd.Tooltip>
          )}

          {props.exclusiveHelper !== undefined && (
            <span
              className="jb-composer__takeover-pill"
              title={`该机器人已由外部 AI「${props.exclusiveHelper.displayName}」（${props.exclusiveHelper.workerId}）独占接管直通`}
            >
              <span className="jb-composer__takeover-dot" aria-hidden="true" />
              <span>已由 {props.exclusiveHelper.displayName} 接管（外部 AI 直通）</span>
            </span>
          )}

          {showModelSelector && (
            <select
              className="jb-composer__model-select"
              value={normalizedSelectedModel}
              disabled={isInputBlocked}
              aria-label="选择本轮对话使用的模型"
              title={normalizedSelectedModel || defaultModelOptionLabel}
              onChange={(ev) => props.onChangeModel?.(ev.target.value)}
            >
              <option value="">{defaultModelOptionLabel}</option>
              {modelSelectOptions.map((modelId) => (
                <option key={modelId} value={modelId}>
                  {modelId}
                </option>
              ))}
            </select>
          )}

          {props.enableDebugToggle === true && (
            <antd.Tooltip title="点亮后本轮发送携带 #调试，自动录制详细轨迹并在回复末尾展示追踪（发送后自动复位）">
              <button
                type="button"
                className="jb-composer__debug-pill"
                data-debug-active={debugActiveAttr}
                disabled={isInputBlocked}
                aria-pressed={debugTurnEnabled}
                aria-label="切换本轮 #调试 模式"
                onClick={() => setDebugTurnEnabled((prevFlag) => !prevFlag)}
              >
                #调试
              </button>
            </antd.Tooltip>
          )}

          <div className="jb-composer__hint">
            {props.extraFooterLeft}
            {!showModelSelector && !hasExclusiveTakeover && <span>{resolvedHint}</span>}
            {showSubmitShortcut && (
              <span className="jb-composer__shortcut">
                Enter 发送 · Shift+Enter 换行 · 支持末尾加 #调试
              </span>
            )}
            {draftStatusLabel !== undefined && (
              <span className="jb-composer__draft-pill">{draftStatusLabel}</span>
            )}
          </div>
        </div>

        <div className="jb-composer__actions-right">
          {showStopAction && (
            <antd.Tooltip title="仅停止本地模型生成；已派发给外部 AI 的消息无法在此撤回">
              <antd.Button
                type="primary"
                danger
                size="small"
                icon={<antdIcons.StopOutlined />}
                aria-label="停止本地模型生成"
                onClick={props.onStop}
              >
                停止生成
              </antd.Button>
            </antd.Tooltip>
          )}
          {showSendButton && (
            <antd.Button
              type="primary"
              size="small"
              icon={<antdIcons.SendOutlined />}
              loading={!isContinuousMode && props.sending}
              disabled={submitBlocked}
              onClick={submitCurrentMarkdown}
            >
              {resolvedSubmitLabel}
            </antd.Button>
          )}
        </div>
      </div>

      <antd.Modal
        open={previewAttachment !== undefined}
        title={previewAttachment?.name ?? '图片预览'}
        footer={null}
        centered
        width="auto"
        className="jb-lightbox-modal"
        onCancel={() => setPreviewAttachment(undefined)}
      >
        {previewAttachment?.dataUrl !== undefined && (
          <div className="jb-lightbox-body">
            <img
              src={previewAttachment.dataUrl}
              alt={previewAttachment.name}
              className="jb-lightbox-img"
            />
            <div className="jb-lightbox-meta">
              <span>{previewAttachment.name}</span>
              <span>{formatAttachmentSize(previewAttachment.size)}</span>
            </div>
          </div>
        )}
      </antd.Modal>
    </div>
  );
}
