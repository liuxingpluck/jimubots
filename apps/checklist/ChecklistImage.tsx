/**
 * CTList（内容任务清单）受保护图片上传、鉴权拉取缓存与灯箱放大组件（ChecklistImage）：
 * - `uploadChecklistImage(file)`：通过 FileReader 转 base64 调用 `POST ../api/checklist/uploads`（携带共享 Bearer 令牌）；
 * - `ChecklistAuthImage`：对 `../api/checklist/uploads/` 与 `../api/ctlist/uploads/` 路径走 Bearer 鉴权拉取并缓存 ObjectURL，非本站路径直接渲染 `<img>`；
 * - 支持点击图片弹出全屏暗色灯箱预览（点击遮罩、关闭按钮或按 Escape 键关闭）。
 */
import * as React from 'react';
import * as reactDom from 'react-dom';

/** 共享主系统 Bearer 令牌存储键名。 */
const WEB_TOKEN_STORAGE_KEY = 'jimubots.web.token';

/** 相对图片上传接口路径。 */
const UPLOADS_API_URL = '../api/checklist/uploads';

/** 受保护清单上传图片相对前缀列表（同时兼容历史 `checklist` 与新品牌 `ctlist` 路径）。 */
const PROTECTED_UPLOAD_PREFIXES: readonly string[] = [
  '../api/checklist/uploads/',
  '../api/ctlist/uploads/',
];

/** 允许上传的图片 MIME 白名单。 */
const ALLOWED_IMAGE_MIME_SET: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

/** MIME 类型到默认扩展名的映射表（供剪贴板匿名截图生成默认文件名）。 */
const MIME_EXT_MAP: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

/** 单张图片上传返回契约。 */
export interface UploadedChecklistImage {
  readonly url: string;         /** 服务端返回的受保护相对图片路径 */
  readonly markdown: string;    /** 可直接插入的 Markdown 图片语法 */
  readonly filename: string;    /** 存储文件名 */
}

/** 受保护图片展示组件属性。 */
export interface ChecklistAuthImageProps {
  readonly src?: string;          /** 图片地址（支持受保护相对路径或普通 URL） */
  readonly alt?: string;          /** 图片替代文本 */
  readonly className?: string;    /** 可选额外样式类 */
}

/** 模块级已鉴权图片 ObjectURL 缓存（src -> blob:...）。 */
const authBlobUrlCache = new Map<string, string>();

/** 模块级进行中的鉴权拉取去重表（src -> Promise<blobUrl>）。 */
const inflightBlobRequests = new Map<string, Promise<string>>();

/**
 * 读取本地存储的共享 Bearer 令牌。
 * @returns 令牌字符串（无则返回空串）。
 */
function readChecklistBearerToken(): string {
  try {
    const rawToken = window.localStorage.getItem(WEB_TOKEN_STORAGE_KEY);
    if (rawToken !== null) return rawToken.trim();
  } catch {
    return '';
  }
  return '';
}

/**
 * 判断文件 MIME 类型是否属于允许上传的图片格式。
 * @param mimeType 文件 MIME 字符串。
 * @returns 是否允许上传。
 */
export function isSupportedChecklistImageMime(mimeType: string): boolean {
  return ALLOWED_IMAGE_MIME_SET.has(mimeType.trim().toLowerCase());
}

/**
 * 通过 FileReader 将浏览器 File 对象读取为纯 Base64 字符串（剥离 data URL 前缀）。
 * @param sourceFile 待读取的图片文件。
 * @returns 纯 Base64 编码字符串。
 */
function readFileAsBase64(sourceFile: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const fileReader = new FileReader();
    fileReader.onload = () => {
      if (typeof fileReader.result !== 'string') {
        reject(new Error('读取图片数据失败'));
        return;
      }
      const commaIndex = fileReader.result.indexOf(',');
      if (commaIndex < 0) {
        reject(new Error('图片编码格式异常'));
        return;
      }
      resolve(fileReader.result.slice(commaIndex + 1));
    };
    fileReader.onerror = () => {
      reject(new Error('读取图片文件失败'));
    };
    fileReader.readAsDataURL(sourceFile);
  });
}

/**
 * 为上传文件生成安全可读的文件名（剪贴板截图无文件名时自动补全扩展名）。
 * @param sourceFile 原始文件对象。
 * @param normalizedMime 规范化 MIME 类型。
 * @returns 文件名字符串。
 */
function resolveUploadFilename(sourceFile: File, normalizedMime: string): string {
  const trimmedName = sourceFile.name.trim();
  if (trimmedName.length > 0) return trimmedName;

  const extName = MIME_EXT_MAP[normalizedMime] ?? 'png';
  return `screenshot-${String(Date.now())}.${extName}`;
}

/**
 * 将图片文件转为 Base64 并上传至 `POST ../api/checklist/uploads`（自动附带共享 Bearer 令牌）。
 * @param file 用户粘贴、拖拽或选择的图片文件。
 * @returns 上传后的相对 URL、Markdown 文本与文件名。
 */
export async function uploadChecklistImage(file: File): Promise<UploadedChecklistImage> {
  const normalizedMime = file.type.trim().toLowerCase();
  if (!ALLOWED_IMAGE_MIME_SET.has(normalizedMime)) {
    throw new Error('仅支持 PNG、JPEG、WebP 或 GIF 图片');
  }

  const dataBase64 = await readFileAsBase64(file);
  const uploadFilename = resolveUploadFilename(file, normalizedMime);
  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': 'application/json; charset=utf-8',
  };
  const authToken = readChecklistBearerToken();
  if (authToken.length > 0) {
    headers.authorization = `Bearer ${authToken}`;
  }

  const response = await fetch(UPLOADS_API_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      filename: uploadFilename,
      mimeType: normalizedMime,
      dataBase64,
    }),
    cache: 'no-store',
  });

  let parsedBody: unknown = null;
  try {
    parsedBody = await response.json();
  } catch {
    parsedBody = null;
  }

  if (!response.ok) {
    let errorMessage = `图片上传失败（HTTP ${String(response.status)}）`;
    if (typeof parsedBody === 'object' && parsedBody !== null) {
      const serverError = (parsedBody as { readonly error?: unknown }).error;
      if (typeof serverError === 'string' && serverError.trim().length > 0) {
        errorMessage = serverError;
      }
    }
    throw new Error(errorMessage);
  }

  if (typeof parsedBody !== 'object' || parsedBody === null) {
    throw new Error('图片上传响应格式异常');
  }

  const responseRecord = parsedBody as {
    readonly url?: unknown;
    readonly markdown?: unknown;
    readonly filename?: unknown;
  };
  if (typeof responseRecord.url !== 'string' || responseRecord.url.trim().length === 0) {
    throw new Error('图片上传响应缺少地址');
  }

  const returnedUrl = responseRecord.url.trim();
  let returnedFilename = uploadFilename;
  if (typeof responseRecord.filename === 'string' && responseRecord.filename.trim().length > 0) {
    returnedFilename = responseRecord.filename.trim();
  }
  let returnedMarkdown = `![${returnedFilename}](${returnedUrl})`;
  if (typeof responseRecord.markdown === 'string' && responseRecord.markdown.trim().length > 0) {
    returnedMarkdown = responseRecord.markdown.trim();
  }

  return {
    url: returnedUrl,
    markdown: returnedMarkdown,
    filename: returnedFilename,
  };
}

/**
 * 带 Bearer 鉴权拉取受保护上传图片并缓存为浏览器 ObjectURL。
 * @param imageSrc 受保护相对图片地址。
 * @returns 可直接赋给 `<img src>` 的 ObjectURL。
 */
async function fetchProtectedImageBlobUrl(imageSrc: string): Promise<string> {
  const cachedUrl = authBlobUrlCache.get(imageSrc);
  if (cachedUrl !== undefined) return cachedUrl;

  const existingRequest = inflightBlobRequests.get(imageSrc);
  if (existingRequest !== undefined) return existingRequest;

  const loadPromise = (async (): Promise<string> => {
    const headers: Record<string, string> = {};
    const authToken = readChecklistBearerToken();
    if (authToken.length > 0) {
      headers.authorization = `Bearer ${authToken}`;
    }

    const response = await fetch(imageSrc, {
      method: 'GET',
      headers,
      cache: 'no-store',
    });
    if (!response.ok) {
      throw new Error(`图片拉取失败（HTTP ${String(response.status)}）`);
    }

    const imageBlob = await response.blob();
    const objectUrl = URL.createObjectURL(imageBlob);
    authBlobUrlCache.set(imageSrc, objectUrl);
    return objectUrl;
  })();

  inflightBlobRequests.set(imageSrc, loadPromise);
  try {
    const resolvedUrl = await loadPromise;
    return resolvedUrl;
  } finally {
    inflightBlobRequests.delete(imageSrc);
  }
}

/** 灯箱全屏预览属性。 */
interface ImageLightboxProps {
  readonly src: string;          /** 预览图片地址（普通 URL 或 ObjectURL） */
  readonly alt: string;          /** 底部说明文本 */
  readonly onClose: () => void;  /** 关闭灯箱回调 */
}

/**
 * 全屏暗色图片灯箱预览（通过 Portal 挂载到 body，支持点遮罩或按 Escape 关闭）。
 * @param props 灯箱属性。
 * @returns Portal 元素。
 */
function ImageLightbox(props: ImageLightboxProps): React.JSX.Element {
  React.useEffect(() => {
    const handleKeyDown = (keyboardEvent: KeyboardEvent): void => {
      if (keyboardEvent.key !== 'Escape') return;

      keyboardEvent.preventDefault();
      props.onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [props.onClose]);

  const lightboxNode = (
    <div
      className="chk-lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="图片全屏预览"
      onClick={() => props.onClose()}
    >
      <button
        type="button"
        className="chk-lightbox-close"
        aria-label="关闭预览"
        onClick={(clickEvent) => {
          clickEvent.stopPropagation();
          props.onClose();
        }}
      >
        ×
      </button>
      <div
        className="chk-lightbox-stage"
        onClick={(clickEvent) => {
          clickEvent.stopPropagation();
        }}
      >
        <img className="chk-lightbox-img" src={props.src} alt={props.alt} />
        {props.alt.length > 0 && <div className="chk-lightbox-caption">{props.alt}</div>}
      </div>
    </div>
  );

  return reactDom.createPortal(lightboxNode, document.body);
}

/**
 * 判断图片地址是否属于受保护的清单上传路径（同时兼容 `../api/checklist/uploads/` 与 `../api/ctlist/uploads/`）。
 * @param imageSrc 清理空白后的图片路径。
 * @returns 是否需要走 Bearer 鉴权拉取。
 */
export function isProtectedChecklistUploadPath(imageSrc: string): boolean {
  for (const uploadPrefix of PROTECTED_UPLOAD_PREFIXES) {
    if (imageSrc.startsWith(uploadPrefix)) return true;
  }
  return false;
}

/**
 * 清单鉴权图片组件：
 * - 以 `../api/checklist/uploads/` 或 `../api/ctlist/uploads/` 开头时走 Bearer fetch 拉取并复用模块级 ObjectURL 缓存；
 * - 其余路径直接普通 `<img>` 渲染；
 * - 点击图片触发全屏暗色灯箱预览。
 * @param props 图片组件属性。
 * @returns 图片展示元素。
 */
export function ChecklistAuthImage(props: ChecklistAuthImageProps): React.JSX.Element {
  const rawSrc = (props.src ?? '').trim();
  const altText = (props.alt ?? '').trim();
  const isProtectedPath = isProtectedChecklistUploadPath(rawSrc);

  const [resolvedSrc, setResolvedSrc] = React.useState<string>(() => {
    if (!isProtectedPath) return rawSrc;

    return authBlobUrlCache.get(rawSrc) ?? '';
  });
  const [loadFailed, setLoadFailed] = React.useState<boolean>(false);
  const [lightboxOpen, setLightboxOpen] = React.useState<boolean>(false);

  React.useEffect(() => {
    if (!isProtectedPath) {
      setResolvedSrc(rawSrc);
      setLoadFailed(false);
      return;
    }

    const cached = authBlobUrlCache.get(rawSrc);
    if (cached !== undefined) {
      setResolvedSrc(cached);
      setLoadFailed(false);
      return;
    }

    let cancelled = false;
    setResolvedSrc('');
    setLoadFailed(false);
    void fetchProtectedImageBlobUrl(rawSrc)
      .then((blobUrl) => {
        if (cancelled) return;

        setResolvedSrc(blobUrl);
      })
      .catch(() => {
        if (cancelled) return;

        setLoadFailed(true);
      });

    return () => {
      cancelled = true;
    };
  }, [rawSrc, isProtectedPath]);

  if (rawSrc.length === 0) {
    return <span className="chk-img-status">无效图片地址</span>;
  }

  if (loadFailed) {
    return <span className="chk-img-status is-error">图片加载失败（{altText || '无标题'}）</span>;
  }

  if (isProtectedPath && resolvedSrc.length === 0) {
    return <span className="chk-img-status">图片加载中…</span>;
  }

  let imgClassName = 'chk-auth-img';
  if (props.className !== undefined && props.className.length > 0) {
    imgClassName = `chk-auth-img ${props.className}`;
  }

  return (
    <span className="chk-auth-img-wrap">
      <img
        className={imgClassName}
        src={resolvedSrc}
        alt={altText}
        loading="lazy"
        title="点击放大查看"
        onClick={(clickEvent) => {
          clickEvent.stopPropagation();
          setLightboxOpen(true);
        }}
        onDoubleClick={(dblEvent) => {
          dblEvent.stopPropagation();
        }}
      />
      {lightboxOpen && (
        <ImageLightbox
          src={resolvedSrc}
          alt={altText}
          onClose={() => setLightboxOpen(false)}
        />
      )}
    </span>
  );
}
