/**
 * Tiptap Markdown 序列化净化辅助模块：
 * 1. 自动链接节点可视文本与 `href` 一致（裸 URL）时直接输出裸 URL，不再包裹 `[url](url)`；
 * 2. 还原 `@tiptap/markdown` 在 `http://` / `https://` 裸 URL 中插入的 `\_`、`\*`、`\~` 反斜杠转义；
 * 3. 完整跳过围栏代码块（``` / ~~~）与行内代码（`...`），保留具名链接与图片语法。
 */
import type * as tiptapReact from '@tiptap/react';

/** 匹配裸 HTTP(S) URL 正则（排除空白与尖括号，保留内部可能被转义的 `\_` / `\*` / `\~`）。 */
const BARE_HTTP_URL_RE = /https?:\/\/[^\s<>]+/giu;

/** 判断链接目标是否为 HTTP(S) URL。 */
const HTTP_URL_PREFIX_RE = /^https?:\/\//iu;

/** 匹配 Markdown 文本中反斜杠转义的可转义符号。 */
const MARKDOWN_ESCAPED_CHAR_RE = /\\([\\`*_[\]~])/gu;

/** 匹配 URL 内部不应出现的下划线/星号/波浪号反斜杠转义。 */
const URL_ESCAPED_INLINE_RE = /\\([_*~])/gu;

/** 匹配任意反引号行内代码片段的辅助函数。 */
function countCharRun(text: string, startIdx: number, targetChar: string): number {
  let len = 0;
  while (text[startIdx + len] === targetChar) {
    len += 1;
  }
  return len;
}

/**
 * 仅对普通非代码文本中的裸 `http://` / `https://` URL 还原 `\_`、`\*`、`\~` 反斜杠转义。
 * @param plainText 不含代码块与已处理 Markdown 链接的普通文本。
 * @returns 裸 URL 反转义后的文本。
 */
function unescapeBareUrlsInPlainText(plainText: string): string {
  if (!plainText.includes('://')) return plainText;

  return plainText.replace(BARE_HTTP_URL_RE, (matchedUrl) => matchedUrl.replace(URL_ESCAPED_INLINE_RE, '$1'));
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
 * 剥离非代码文本段中裸 URL 的 `[url](url)` 包裹，并还原普通文本中裸 URL 的 `\_` / `\*` / `\~` 转义。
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
    out += unescapeBareUrlsInPlainText(segment.slice(plainStart, pos));
    const rawLabel = segment.slice(pos + 1, bounds.closeBracket);
    const rawDest = segment.slice(bounds.closeBracket + 2, bounds.linkEnd - 1);
    const isBareHttpLink =
      rawDest.length > 0
      && !/\s/u.test(rawDest)
      && HTTP_URL_PREFIX_RE.test(rawDest)
      && rawLabel.replace(MARKDOWN_ESCAPED_CHAR_RE, '$1') === rawDest;

    let replacement = segment.slice(pos, bounds.linkEnd);
    if (isBareHttpLink) {
      replacement = rawDest;
    }
    out += replacement;
    plainStart = bounds.linkEnd;
    pos = bounds.linkEnd;
  }

  return out + unescapeBareUrlsInPlainText(segment.slice(plainStart));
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
 * 净化 Tiptap 序列化产出的 Markdown：剥离裸 URL 的冗余 `[url](url)` 包裹，
 * 还原 URL 内部被误转义的 `\_` / `\*` / `\~`，并完整保留围栏代码块、行内代码与具名链接。
 * @param rawMarkdown Tiptap `getMarkdown()` 返回的原始 Markdown 文本。
 * @returns 适合直接发送与复制粘贴的干净 Markdown 文本。
 */
export function cleanSerializedTiptapMarkdown(rawMarkdown: string): string {
  if (rawMarkdown.length === 0 || !rawMarkdown.includes('://')) return rawMarkdown;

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
