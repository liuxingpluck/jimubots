/**
 * JimuBots #266 Rust 源码轻量状态机扫描器（scripts/stackdoc/RustDocScanner.ts）：
 * 1. 不引入 Rust 工具链，通过词法状态机精确匹配花括号（支持 CRLF、嵌套块注释、原始字符串 r#"..."#、生命周期 'a）；
 * 2. 提取 `supervisor.rs` 等 Rust 文件中全部顶层与 `impl` 块内函数（含真实起止行号、签名与 `///` 文档首段）；
 * 3. 无 `///` 文档注释时严格输出空串 `''`，绝不手写捏造文案。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** 单条 Rust 函数扫描结果。 */
export interface RustFunctionItem {
  readonly file: string;           /** 仓库相对 POSIX 路径 */
  readonly name: string;           /** 纯函数名（不含 impl 前缀） */
  readonly implTarget: string;     /** 所属 impl 类型名；顶层函数为空串 */
  readonly symbol: string;         /** 限定符号名（如 BackendSupervisor::spawn_backend） */
  readonly startLine: number;      /** fn 声明起始行号（1 基） */
  readonly endLine: number;        /** 函数体闭合花括号行号（1 基） */
  readonly signature: string;      /** 裁剪至 200 字符的函数签名 */
  readonly docSummary: string;     /** 紧邻 fn 上方的 /// 文档首段；缺失为空串 */
  readonly docFull: string;        /** 紧邻 fn 上方的完整 /// 文档；缺失为空串 */
}

/** `scanRustSource` 单对象入参（遵循 `#783`）。 */
export interface ScanRustSourceInput {
  readonly fileRelPath: string;    /** 仓库相对 POSIX 路径 */
  readonly sourceText: string;     /** Rust 源码全文 */
}

/** 内部 impl 作用域栈帧。 */
interface ImplScopeFrame {
  readonly targetName: string;     /** impl 目标结构体/枚举名称 */
  readonly braceDepth: number;     /** impl 块打开后的花括号深度 */
}

/** 待闭合函数追踪帧。 */
interface PendingFnFrame {
  readonly name: string;           /** 纯函数名 */
  readonly implTarget: string;     /** 所属 impl 类型 */
  readonly startLine: number;      /** fn 声明行号 */
  readonly signature: string;      /** 函数头签名 */
  readonly docSummary: string;     /** 提取的文档首段 */
  readonly docFull: string;        /** 提取的完整文档 */
  openBraceDepth: number;          /** 函数体 `{` 后的花括号深度；尚未遇到 `{` 时为 -1 */
}

/** 匹配 Rust 函数项声明行。 */
const RUST_FN_DECL_RE = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/u;

/** 匹配 Rust `impl` 块头部（含可选泛型参数与 `Trait for Target` 写法）。 */
const RUST_IMPL_DECL_RE =
  /^\s*(?:unsafe\s+)?impl(?:<[^>{]*>)?\s+(?:[A-Za-z_][\w:<>,\s&']*\s+for\s+)?([A-Za-z_]\w*)/u;

/** 匹配 Rust 属性标注行（如 `#[cfg(test)]` / `#[allow(...)]`），保留待用 `///` 文档。 */
const RUST_ATTR_LINE_RE = /^\s*#\[/u;

/** 最大函数签名保留字符数。 */
const MAX_SIGNATURE_LEN = 200;

/**
 * 将连续收集的 `///` 文档行整理为首段摘要文本；空数组返回空串。
 * @param docLines 原始 `///` 注释内容行。
 * @returns 首段文档字符串。
 */
function formatRustDocSummary(docLines: readonly string[]): string {
  if (docLines.length === 0) return '';

  const paragraphParts: string[] = [];
  for (const rawLine of docLines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      if (paragraphParts.length > 0) {
        break;
      }
      continue;
    }
    paragraphParts.push(trimmed);
  }
  return paragraphParts.join(' ').trim();
}

/**
 * 从 `fn` 声明起始行向后提取完整函数签名（截至首个 `{` 或 `;`），并规范化空白与上限长度。
 * @param lines 源码行数组。
 * @param startIdx 0 基起始行索引。
 * @returns 单行紧凑函数签名。
 */
function extractRustSignature(lines: readonly string[], startIdx: number): string {
  const parts: string[] = [];
  const maxLookAhead = Math.min(lines.length, startIdx + 12);
  for (let i = startIdx; i < maxLookAhead; i += 1) {
    const line = (lines[i] ?? '').trim();
    const bracePos = line.indexOf('{');
    const semiPos = line.indexOf(';');
    let stopPos = -1;
    if (bracePos >= 0 && semiPos >= 0) {
      stopPos = Math.min(bracePos, semiPos);
    }
    if (bracePos >= 0 && semiPos < 0) {
      stopPos = bracePos;
    }
    if (bracePos < 0 && semiPos >= 0) {
      stopPos = semiPos;
    }
    if (stopPos >= 0) {
      const prefix = line.slice(0, stopPos).trim();
      if (prefix.length > 0) {
        parts.push(prefix);
      }
      break;
    }
    if (line.length > 0) {
      parts.push(line);
    }
  }
  const joined = parts.join(' ').replace(/\s+/gu, ' ').trim();
  if (joined.length > MAX_SIGNATURE_LEN) return `${joined.slice(0, MAX_SIGNATURE_LEN - 1)}…`;

  return joined;
}

/** 词法状态机跨行持久状态。 */
interface RustLexerState {
  blockCommentDepth: number;    /** 嵌套块注释深度 */
  inString: boolean;            /** 是否位于普通双引号字符串内 */
  rawStringHashes: number;      /** 原始字符串 `r###"..."###` 的 `#` 数量；-1 表示不在原始字符串内 */
}

/**
 * 扫描单行 Rust 源码，剥离注释/字符串/字符字面量，仅返回真实代码字符（用于精准统计 `{`、`}` 与 `;`）。
 * @param line 单行文本。
 * @param state 跨行词法状态（就地更新）。
 * @returns 该行中的真实代码字符列表。
 */
function scanRustCodeTokensInLine(line: string, state: RustLexerState): string[] {
  const tokens: string[] = [];
  let i = 0;
  const len = line.length;

  while (i < len) {
    const ch = line[i] ?? '';
    let next = '';
    if (i + 1 < len) {
      next = line[i + 1] ?? '';
    }

    //M 1. 嵌套块注释 `/* ... */`
    if (state.blockCommentDepth > 0) {
      if (ch === '/' && next === '*') {
        state.blockCommentDepth += 1;
        i += 2;
        continue;
      }
      if (ch === '*' && next === '/') {
        state.blockCommentDepth -= 1;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    //M 2. 原始字符串 `r#"..."#`
    if (state.rawStringHashes >= 0) {
      if (ch === '"') {
        let hashes = 0;
        while (hashes < state.rawStringHashes && i + 1 + hashes < len && line[i + 1 + hashes] === '#') {
          hashes += 1;
        }
        if (hashes === state.rawStringHashes) {
          state.rawStringHashes = -1;
          i += 1 + hashes;
          continue;
        }
      }
      i += 1;
      continue;
    }

    //M 3. 普通字符串 `"..."`
    if (state.inString) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        state.inString = false;
      }
      i += 1;
      continue;
    }

    //M 4. 行注释 `//`
    if (ch === '/' && next === '/') {
      break;
    }

    //M 5. 块注释起始 `/*`
    if (ch === '/' && next === '*') {
      state.blockCommentDepth = 1;
      i += 2;
      continue;
    }

    //M 6. 原始字符串起始 `r"..."` / `r#"..."#` / `br#"..."#`
    if (ch === 'r' || (ch === 'b' && next === 'r')) {
      let probe = i + 1;
      if (ch === 'b') {
        probe = i + 2;
      }
      let hashCount = 0;
      while (probe < len && line[probe] === '#') {
        hashCount += 1;
        probe += 1;
      }
      if (probe < len && line[probe] === '"') {
        let prevChar = '';
        if (i > 0) {
          prevChar = line[i - 1] ?? '';
        }
        const isIdentPrev = /[A-Za-z0-9_]/u.test(prevChar);
        if (!isIdentPrev) {
          state.rawStringHashes = hashCount;
          i = probe + 1;
          continue;
        }
      }
    }

    //M 7. 普通字符串起始 `"`
    if (ch === '"') {
      state.inString = true;
      i += 1;
      continue;
    }

    //M 8. 字符字面量 `'x'` / `'\n'` / `'\x7f'` vs 生命周期 `'a`
    if (ch === '\'') {
      if (next === '\\') {
        const closePos = line.indexOf('\'', i + 2);
        if (closePos > i && closePos - i <= 12) {
          i = closePos + 1;
          continue;
        }
      }
      if (i + 2 < len && line[i + 1] !== '\'' && line[i + 2] === '\'') {
        i += 3;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === '{' || ch === '}' || ch === ';') {
      tokens.push(ch);
    }
    i += 1;
  }

  return tokens;
}

/**
 * 扫描一段 Rust 源码文本并提取所有函数项（含 `impl` 限定名、真实起止行号、签名与 `///` 文档首段）。
 * @param input 相对路径与源码文本。
 * @returns 按源码出现顺序排列的 RustFunctionItem 数组。
 */
export function scanRustSource(input: ScanRustSourceInput): RustFunctionItem[] {
  const lines = input.sourceText.split(/\r?\n/u);
  const lexer: RustLexerState = {
    blockCommentDepth: 0,
    inString: false,
    rawStringHashes: -1,
  };

  const results: RustFunctionItem[] = [];
  const implStack: ImplScopeFrame[] = [];
  const pendingFns: PendingFnFrame[] = [];
  let pendingImplTarget = '';
  let pendingDocLines: string[] = [];
  let braceDepth = 0;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const rawLine = lines[lineIdx] ?? '';
    const trimmed = rawLine.trim();
    const lineNo = lineIdx + 1;
    const inMultilineLiteral = lexer.blockCommentDepth > 0 || lexer.inString || lexer.rawStringHashes >= 0;

    if (!inMultilineLiteral) {
      if (trimmed.startsWith('///') && !trimmed.startsWith('////')) {
        pendingDocLines.push(trimmed.slice(3));
      }
      if (trimmed.length === 0) {
        pendingDocLines = [];
      }

      const implMatch = RUST_IMPL_DECL_RE.exec(rawLine);
      if (implMatch !== null && !trimmed.startsWith('//')) {
        pendingImplTarget = implMatch[1] ?? '';
        pendingDocLines = [];
      }

      const fnMatch = RUST_FN_DECL_RE.exec(rawLine);
      if (fnMatch !== null && !trimmed.startsWith('//')) {
        let currentImpl = '';
        const topImpl = implStack[implStack.length - 1];
        if (topImpl !== undefined) {
          currentImpl = topImpl.targetName;
        }
        const docSummary = formatRustDocSummary(pendingDocLines);
        const docFull = pendingDocLines.map((line) => line.trim()).join('\n').trim();
        pendingDocLines = [];
        pendingFns.push({
          name: fnMatch[1] ?? '',
          implTarget: currentImpl,
          startLine: lineNo,
          signature: extractRustSignature(lines, lineIdx),
          docSummary,
          docFull,
          openBraceDepth: -1,
        });
      }

      const isDocOrAttr =
        trimmed.startsWith('///')
        || trimmed.length === 0
        || RUST_ATTR_LINE_RE.test(rawLine)
        || fnMatch !== null;
      if (!isDocOrAttr) {
        pendingDocLines = [];
      }
    }

    const codeTokens = scanRustCodeTokensInLine(rawLine, lexer);
    for (const token of codeTokens) {
      if (token === '{') {
        braceDepth += 1;
        if (pendingImplTarget.length > 0) {
          implStack.push({ targetName: pendingImplTarget, braceDepth });
          pendingImplTarget = '';
        }
        for (const fnFrame of pendingFns) {
          if (fnFrame.openBraceDepth === -1) {
            fnFrame.openBraceDepth = braceDepth;
            break;
          }
        }
        continue;
      }

      if (token === ';') {
        //M trait 声明中的无体 `fn foo(...);` 在遇到分号时直接落盘。
        for (let idx = pendingFns.length - 1; idx >= 0; idx -= 1) {
          const fnFrame = pendingFns[idx];
          if (fnFrame === undefined) {
            continue;
          }
          if (fnFrame.openBraceDepth === -1) {
            let symbol = fnFrame.name;
            if (fnFrame.implTarget.length > 0) {
              symbol = `${fnFrame.implTarget}::${fnFrame.name}`;
            }
            results.push({
              file: input.fileRelPath,
              name: fnFrame.name,
              implTarget: fnFrame.implTarget,
              symbol,
              startLine: fnFrame.startLine,
              endLine: lineNo,
              signature: fnFrame.signature,
              docSummary: fnFrame.docSummary,
              docFull: fnFrame.docFull,
            });
            pendingFns.splice(idx, 1);
            break;
          }
        }
        continue;
      }

      if (token === '}') {
        for (let idx = pendingFns.length - 1; idx >= 0; idx -= 1) {
          const fnFrame = pendingFns[idx];
          if (fnFrame === undefined) {
            continue;
          }
          if (fnFrame.openBraceDepth === braceDepth) {
            let symbol = fnFrame.name;
            if (fnFrame.implTarget.length > 0) {
              symbol = `${fnFrame.implTarget}::${fnFrame.name}`;
            }
            results.push({
              file: input.fileRelPath,
              name: fnFrame.name,
              implTarget: fnFrame.implTarget,
              symbol,
              startLine: fnFrame.startLine,
              endLine: lineNo,
              signature: fnFrame.signature,
              docSummary: fnFrame.docSummary,
              docFull: fnFrame.docFull,
            });
            pendingFns.splice(idx, 1);
          }
        }

        const topImpl = implStack[implStack.length - 1];
        if (topImpl !== undefined && topImpl.braceDepth === braceDepth) {
          implStack.pop();
        }
        if (braceDepth > 0) {
          braceDepth -= 1;
        }
      }
    }
  }

  results.sort((a, b) => a.startLine - b.startLine);
  return results;
}

/**
 * 扫描磁盘上的 Rust 源文件并返回全部提取到的函数条目。
 * @param repoRoot 仓库根目录绝对路径。
 * @param relPath 相对仓库根的 POSIX 路径（如 `apps/shell/src-tauri/src/supervisor.rs`）。
 * @returns RustFunctionItem 列表；文件不存在返回空数组。
 */
export function scanRustFile(repoRoot: string, relPath: string): RustFunctionItem[] {
  const absPath = path.resolve(repoRoot, relPath);
  if (!fs.existsSync(absPath)) return [];

  const text = fs.readFileSync(absPath, 'utf8');
  return scanRustSource({ fileRelPath: relPath, sourceText: text });
}
