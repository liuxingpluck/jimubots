/**
 * Tiptap Markdown 序列化净化辅助模块：
 * 1. 还原 `@tiptap/markdown` 对非代码文本插入的 `&amp;` / `&lt;` / `&gt;` HTML 实体编码；
 * 2. 自动链接节点可视文本与 `href` 一致（裸 URL）时直接输出裸 URL，不再包裹 `[url](url)`；
 * 3. 还原裸 URL、`@path` 引用、Windows 盘符与 POSIX 路径中的 `\_` / `\*` / `\~` / `\\` 反斜杠转义；
 * 4. 完整跳过围栏代码块（``` / ~~~）与行内代码（`...`），保留具名链接与图片语法。
 */
import type * as tiptapReact from '@tiptap/react';

/** 需要在序列化后还原的路径/链接令牌（http(s) URL、@文件引用、Windows 盘符、POSIX 相对/绝对路径）。 */
const PATH_LIKE_TOKEN_RE = /(?:https?:\/\/|@|[A-Za-z]:\\|~?\.{0,2}\/)[^\s<>]+/giu;

/** 判断链接目标是否为 HTTP(S) URL。 */
const HTTP_URL_PREFIX_RE = /^https?:\/\//iu;

/** 匹配 Markdown 文本中反斜杠转义的可转义符号。 */
const MARKDOWN_ESCAPED_CHAR_RE = /\\([\\`*_[\]~])/gu;

/** 路径与 URL 令牌内部被误转义的 Markdown 字符。 */
const PATH_ESCAPED_CHAR_RE = /\\([\\_*~[\]])/gu;

/** 判断序列化文本是否需要净化（含 URL、Tiptap HTML 实体或路径反斜杠转义）。 */
const NEEDS_CLEAN_RE = /:\/\/|&(?:amp|lt|gt);|\\[\\_*~[\]]/u;

/** Tiptap encodeHtmlEntities 还原表（`&amp;` 必须最后还原，防止二次解码用户原文 `&lt;`）。 */
const TIPTAP_ENTITY_RESTORES: readonly (readonly [RegExp, string])[] = [
  [/&lt;/gu, '<'],
  [/&gt;/gu, '>'],
  [/&amp;/gu, '&'],
];

/**
 * 还原 Tiptap 对非代码文本的 HTML 实体编码（`&lt;` / `&gt;` / `&amp;`），
 * 保证 LLM 与 Relay 收到用户原文（渲染端 react-markdown 会把 raw HTML 转为纯文本）。
 * @param encodedText 非代码 Markdown 文本片段。
 * @returns 实体还原后的文本。
 */
export function decodeTiptapEntities(encodedText: string): string {
  if (!encodedText.includes('&')) return encodedText;

  let decodedText = encodedText;
  for (const [entityRe, plainChar] of TIPTAP_ENTITY_RESTORES) {
    decodedText = decodedText.replace(entityRe, plainChar);
  }
  return decodedText;
}

/** 匹配任意反引号行内代码片段的辅助函数。 */
function countCharRun(text: string, startIdx: number, targetChar: string): number {
  let len = 0;
  while (text[startIdx + len] === targetChar) {
    len += 1;
  }
  return len;
}

/**
 * 对普通非代码文本还原 Tiptap HTML 实体，并消除裸 URL、`@path` 与本地路径内部的反斜杠转义。
 * @param plainText 不含代码块与已处理 Markdown 链接的普通文本。
 * @returns 实体解码与路径反转义后的文本。
 */
function unescapePlainTextTokens(plainText: string): string {
  const decodedText = decodeTiptapEntities(plainText);
  return decodedText.replace(PATH_LIKE_TOKEN_RE, (matchedToken) => matchedToken.replace(PATH_ESCAPED_CHAR_RE, '$1'));
}

/**
 * 判断 `segment[bracketIdx]` 之前是否存在未转义的 `!`（即 Markdown 图片语法 `![alt](url)`）。
 * @param segment 待扫描文本段。
 * @param bracketIdx `[` 所在下标。
 * @returns 为图片语法前缀返回 true。
 */
function isPrecededByUnescapedBang(segment: string, bracketIdx: number): boolean {
  if (bracketIdx <= 0 || segment[bracketIdx - 1] !== '!') return false;

  let slashCount = 0;
  for (let back = bracketIdx - 2; back >= 0 && segment[back] === '\\'; back -= 1) {
    slashCount += 1;
  }
  return slashCount % 2 === 0;
}

/**
 * 在非代码文本段中从 `startIdx` 处尝试解析 `[label](dest)` 链接区间（支持平衡括号）。
 * @param segment 待扫描文本段。
 * @param startIdx 起始 `[` 下标。
 * @returns 解析出的 `{ closeBracket, linkEnd }`；不是合法链接返回 undefined。
 */
function findMarkdownLinkBounds(
  segment: string,
  startIdx: number,
): { readonly closeBracket: number; readonly linkEnd: number } | undefined {
  let closeBracket = startIdx + 1;
  while (closeBracket < segment.length && segment[closeBracket] !== '\n') {
    if (segment[closeBracket] === '\\') {
      closeBracket += 2;
      continue;
    }
    if (segment[closeBracket] === ']') {
      break;
    }
    closeBracket += 1;
  }
  if (segment[closeBracket] !== ']' || segment[closeBracket + 1] !== '(') return undefined;

  let parenDepth = 1;
  let cursor = closeBracket + 2;
  while (cursor < segment.length && parenDepth > 0 && segment[cursor] !== '\n') {
    if (segment[cursor] === '\\') {
      cursor += 2;
      continue;
    }
    if (segment[cursor] === '(') {
      parenDepth += 1;
    }
    if (segment[cursor] === ')') {
      parenDepth -= 1;
    }
    cursor += 1;
  }
  if (parenDepth !== 0) return undefined;

  return { closeBracket, linkEnd: cursor };
}

/**
 * 剥离非代码文本段中裸 URL 的 `[url](url)` 包裹，解码 Tiptap HTML 实体，并还原裸 URL 与路径令牌中的反斜杠转义。
 * @param segment 不含围栏代码块或行内代码的纯 Markdown 文本段。
 * @returns 净化后的文本段。
 */
function cleanNonCodeMarkdownSegment(segment: string): string {
  let out = '';
  let plainStart = 0;
  let pos = 0;

  while (pos < segment.length) {
    if (segment[pos] !== '[' || isPrecededByUnescapedBang(segment, pos)) {
      pos += 1;
      continue;
    }
    const bounds = findMarkdownLinkBounds(segment, pos);
    if (bounds === undefined) {
      pos += 1;
      continue;
    }
    out += unescapePlainTextTokens(segment.slice(plainStart, pos));
    const rawLabel = segment.slice(pos + 1, bounds.closeBracket);
    const rawDest = segment.slice(bounds.closeBracket + 2, bounds.linkEnd - 1);
    const decodedLabel = decodeTiptapEntities(rawLabel);
    const decodedDest = decodeTiptapEntities(rawDest);
    const isBareHttpLink =
      decodedDest.length > 0
      && !/\s/u.test(decodedDest)
      && HTTP_URL_PREFIX_RE.test(decodedDest)
      && decodedLabel.replace(MARKDOWN_ESCAPED_CHAR_RE, '$1') === decodedDest;

    let replacement = `[${decodedLabel}](${decodedDest})`;
    if (isBareHttpLink) {
      replacement = decodedDest;
    }
    out += replacement;
    plainStart = bounds.linkEnd;
    pos = bounds.linkEnd;
  }

  return out + unescapePlainTextTokens(segment.slice(plainStart));
}

/**
 * 按反引号行内代码跨度拆分文本，仅净化代码跨度之外的区域。
 * @param blockText 不含围栏代码块的 Markdown 文本。
 * @returns 净化后的文本。
 */
function cleanInlineMarkdownKeepingCodeSpans(blockText: string): string {
  let out = '';
  let plainStart = 0;
  let pos = 0;

  while (pos < blockText.length) {
    if (blockText[pos] !== '`') {
      pos += 1;
      continue;
    }
    const tickCount = countCharRun(blockText, pos, '`');
    let search = pos + tickCount;
    let closingPos = -1;
    while (search < blockText.length) {
      if (blockText[search] !== '`') {
        search += 1;
        continue;
      }
      const runLen = countCharRun(blockText, search, '`');
      if (runLen === tickCount) {
        closingPos = search + runLen;
        break;
      }
      search += runLen;
    }
    if (closingPos < 0) {
      pos += tickCount;
      continue;
    }
    out += cleanNonCodeMarkdownSegment(blockText.slice(plainStart, pos)) + blockText.slice(pos, closingPos);
    plainStart = closingPos;
    pos = closingPos;
  }

  return out + cleanNonCodeMarkdownSegment(blockText.slice(plainStart));
}

/**
 * 净化 Tiptap 序列化产出的 Markdown：解码 `&amp;` / `&lt;` / `&gt;` 实体、剥离裸 URL 的冗余 `[url](url)` 包裹、
 * 还原 URL 与 `@path` / 本地路径内被误转义的反斜杠，并完整保留围栏代码块、行内代码与具名链接。
 * @param rawMarkdown Tiptap `getMarkdown()` 返回的原始 Markdown 文本。
 * @returns 适合直接发送与复制粘贴的干净 Markdown 文本。
 */
export function cleanSerializedTiptapMarkdown(rawMarkdown: string): string {
  if (rawMarkdown.length === 0 || !NEEDS_CLEAN_RE.test(rawMarkdown)) return rawMarkdown;

  const outChunks: string[] = [];
  let normalBuffer: string[] = [];
  let activeFenceChar = '';
  let activeFenceLen = 0;

  for (const line of rawMarkdown.split('\n')) {
    const trimmedStart = line.trimStart();
    if (activeFenceChar.length === 0) {
      const openMatch = /^(`{3,}|~{3,})/u.exec(trimmedStart);
      if (openMatch !== null) {
        if (normalBuffer.length > 0) {
          outChunks.push(cleanInlineMarkdownKeepingCodeSpans(normalBuffer.join('\n')));
          normalBuffer = [];
        }
        const fenceToken = openMatch[1] ?? '```';
        activeFenceChar = fenceToken[0] ?? '`';
        activeFenceLen = fenceToken.length;
        outChunks.push(line);
        continue;
      }
      normalBuffer.push(line);
      continue;
    }

    outChunks.push(line);
    if (new RegExp(`^${activeFenceChar}{${String(activeFenceLen)},}\\s*$`, 'u').test(trimmedStart)) {
      activeFenceChar = '';
      activeFenceLen = 0;
    }
  }

  if (normalBuffer.length > 0) {
    outChunks.push(cleanInlineMarkdownKeepingCodeSpans(normalBuffer.join('\n')));
  }
  return outChunks.join('\n');
}

/**
 * 从 Tiptap 编辑器实例提取干净的 Markdown 正文（优先使用 getMarkdown 并执行 URL 净化，缺省回退 getText）。
 * @param editorInstance Tiptap 编辑器实例。
 * @returns 去除首尾空白且保留干净裸 URL 的 Markdown 文本。
 */
export function extractEditorMarkdown(editorInstance: tiptapReact.Editor | null): string {
  if (editorInstance === null) return '';

  const maybeMarkdownFn = (editorInstance as { readonly getMarkdown?: () => string }).getMarkdown;
  if (typeof maybeMarkdownFn === 'function') {
    return cleanSerializedTiptapMarkdown(maybeMarkdownFn.call(editorInstance).trim());
  }

  return editorInstance.getText().trim();
}

/** mdast 轻量节点结构（仅声明软换行插件用到的字段，避免新增 @types/mdast 依赖）。 */
export interface MdastLiteNode {
  type: string;                    /** 节点类型（text / code / inlineCode / break 等） */
  value?: string;                  /** 文本节点内容 */
  children?: MdastLiteNode[];      /** 子节点列表 */
}

/** 不拆分软换行的字面量节点类型集合（保留代码块、行内代码与原始 HTML 的原样换行）。 */
const SOFT_BREAK_SKIP_TYPES = new Set<string>(['code', 'inlineCode', 'html']);

/**
 * 递归将 mdast 文本节点中的单个 `\n` 软换行拆分为 `break` 节点（等价 remark-breaks，零新增依赖），
 * 完整跳过围栏代码块、行内代码与原始 HTML 节点，不影响表格与列表结构。
 * @param parentNode 当前 mdast 父节点。
 */
export function splitSoftBreaks(parentNode: MdastLiteNode): void {
  const childList = parentNode.children;
  if (childList === undefined) return;

  const nextChildren: MdastLiteNode[] = [];
  for (const childNode of childList) {
    if (SOFT_BREAK_SKIP_TYPES.has(childNode.type)) {
      nextChildren.push(childNode);
      continue;
    }
    if (childNode.type !== 'text' || childNode.value === undefined || !childNode.value.includes('\n')) {
      splitSoftBreaks(childNode);
      nextChildren.push(childNode);
      continue;
    }
    childNode.value.replace(/\r\n/gu, '\n').split('\n').forEach((linePart, partIdx) => {
      if (partIdx > 0) {
        nextChildren.push({ type: 'break' });
      }
      if (linePart.length > 0) {
        nextChildren.push({ type: 'text', value: linePart });
      }
    });
  }
  parentNode.children = nextChildren;
}

/**
 * remark 软换行插件：让聊天气泡普通正文中的单个 `\n` 渲染为 `<br />`，保留代码块、表格与列表语义。
 * @returns mdast 树变换函数。
 */
export function remarkSoftBreaks(): (treeRoot: unknown) => void {
  return (treeRoot) => {
    if (typeof treeRoot === 'object' && treeRoot !== null && !Array.isArray(treeRoot)) {
      splitSoftBreaks(treeRoot as MdastLiteNode);
    }
  };
}
