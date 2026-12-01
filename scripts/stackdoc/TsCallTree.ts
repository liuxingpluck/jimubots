/**
 * JimuBots #266 TypeScript 5.9 Compiler API 静态调用树与全函数索引提取器（scripts/stackdoc/TsCallTree.ts）：
 * 1. 基于 `ts.createProgram` 与 `TypeChecker` 提取 `src/**` 全部函数/方法/构造器/常量箭头函数的真实行号、签名与 JSDoc；
 * 2. 静态扫描 `src/plugins/**` 中全部 `ctx.on('<event>', ...)` 监听器及 `traceFn({ anchorKey })` 字面量锚点；
 * 3. 从 `src/plugins/Index.ts` AST 零副作用提取插件拓扑序与源码 SHA-256 摘要，彻底杜绝文档与代码漂移。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';
import type { FunctionIndexEntry } from '../../src/types/StackDoc.ts';

/** 单个从 TypeScript AST 提取的符号声明定位与文档信息。 */
export interface TsSymbolRecord {
  readonly file: string;          /** 仓库相对 POSIX 路径 */
  readonly symbol: string;        /** 限定符号名，如 Session.runOneStep */
  readonly startLine: number;     /** 声明起始行号（1 基，不含 JSDoc） */
  readonly endLine: number;       /** 声明结束行号（1 基） */
  readonly signature: string;     /** 签名字符串（上限 200 字符） */
  readonly docSummary: string;    /** JSDoc 首段；缺失为空串 */
  readonly docFull: string;       /** JSDoc 完整说明；缺失为空串 */
}

/** 单个从 `src/plugins/**` AST 扫描得到的 Cordis 事件监听器记录。 */
export interface TsEventListenerRecord {
  readonly eventName: string;      /** 事件名称字面量 */
  readonly pluginName: string;     /** 所属插件目录名 */
  readonly file: string;           /** 仓库相对 POSIX 路径 */
  readonly symbol: string;         /** 监听器所属类/函数或具名回调符号 */
  readonly startLine: number;      /** 监听注册或回调起始行号（1 基） */
  readonly endLine: number;        /** 监听注册或回调结束行号（1 基） */
  readonly signature: string;      /** 回调签名 */
  readonly docSummary: string;     /** 回调、前导注释或所在方法的首段说明 */
  readonly docFull: string;        /** 回调、前导注释或所在方法的完整说明 */
  readonly prepend: boolean;       /** 是否声明 prepend: true */
}

/** 单条 `traceFn({ anchorKey })` 源码调用点记录（用于 `--check` 锚点校验）。 */
export interface TsTraceFnCallRecord {
  readonly file: string;           /** 所在相对路径 */
  readonly line: number;           /** 所在行号（1 基） */
  readonly anchorKey: string;      /** 字面量 anchorKey；非字面量为空串 */
  readonly isLiteral: boolean;     /** anchorKey 是否为静态字符串字面量 */
}

/** 完整 TypeScript 项目 AST 分析快照。 */
export interface TsProjectAnalysis {
  readonly tsVersion: string;                                  /** typescript.version */
  readonly functionIndex: readonly FunctionIndexEntry[];       /** 全函数静态索引 */
  readonly symbolMap: ReadonlyMap<string, TsSymbolRecord>;     /** `${file}#${symbol}` -> 符号详情 */
  readonly listenersByEvent: ReadonlyMap<string, readonly TsEventListenerRecord[]>; /** 事件名 -> 监听器列表 */
  readonly traceFnCalls: readonly TsTraceFnCallRecord[];       /** 源码中全部 traceFn 调用点 */
  readonly topologicalPlugins: readonly string[];              /** AST 提取并拓扑排序的内置插件清单 */
  readonly sourceDigests: Readonly<Record<string, string>>;    /** 核心源码 SHA-256 摘要表 */
  readonly unresolvedCallCount: number;                        /** 无法静态解析的动态事件调用数 */
  readonly warnings: readonly string[];                        /** 告警列表 */
}

/** 最大函数签名保留字符数。 */
const MAX_SIG_LEN = 200;

/** 参与源码防漂移 SHA-256 摘要的关键核心文件清单。 */
const CORE_DIGEST_FILES: readonly string[] = [
  'src/Main.ts',
  'src/Resources.ts',
  'src/Tools.ts',
  'src/Sessions.ts',
  'src/Server.ts',
  'src/plugins/Index.ts',
  'apps/shell/src-tauri/src/supervisor.rs',
];

/**
 * 将磁盘绝对路径归一化为相对仓库根的 POSIX 正斜杠路径。
 * @param repoRoot 仓库根目录绝对路径。
 * @param absPath 目标文件绝对路径。
 * @returns 相对 POSIX 路径。
 */
export function getRelPosixPath(repoRoot: string, absPath: string): string {
  return path.relative(repoRoot, absPath).split(path.sep).join('/');
}

/**
 * 计算文件内容的 SHA-256 十六进制摘要（统一归一化 CRLF 为 LF 保证跨平台确定性）。
 * @param absPath 文件绝对路径。
 * @returns 16 进制 SHA-256 摘要；不存在返回空串。
 */
function computeFileDigest(absPath: string): string {
  if (!fs.existsSync(absPath)) return '';

  const normalizedText = fs.readFileSync(absPath, 'utf8').replace(/\r\n/gu, '\n');
  return crypto.createHash('sha256').update(normalizedText, 'utf8').digest('hex');
}

/**
 * 裁剪超长签名并压缩多余换行与连续空白。
 * @param raw 原始签名文本。
 * @returns 紧凑单行签名。
 */
function compactSignature(raw: string): string {
  const oneLine = raw.replace(/\s+/gu, ' ').trim();
  if (oneLine.length > MAX_SIG_LEN) return `${oneLine.slice(0, MAX_SIG_LEN - 1)}…`;

  return oneLine;
}

/**
 * 从 TypeScript AST 节点直接提取紧邻上方的完整 JSDoc 文本与首段摘要（无 JSDoc 返回空串）。
 * @param node 目标声明节点。
 * @param checker TypeScript 类型检查器。
 * @returns 首段摘要与完整文档说明。
 */
function extractJsDocInfo(node: ts.Node, checker: ts.TypeChecker): {
  readonly summary: string;
  readonly full: string;
} {
  const symNode = node as { name?: ts.Node; symbol?: ts.Symbol };
  let docText = '';
  if (symNode.name !== undefined) {
    const sym = checker.getSymbolAtLocation(symNode.name);
    if (sym !== undefined) {
      docText = ts.displayPartsToString(sym.getDocumentationComment(checker)).trim();
    }
  }
  if (docText.length === 0) {
    const jsDocs = ts.getJSDocCommentsAndTags(node);
    for (const tag of jsDocs) {
      if (ts.isJSDoc(tag) && tag.comment !== undefined) {
        const merged = (ts.getTextOfJSDocComment(tag.comment) ?? '').trim();
        if (merged.length > 0) {
          docText = merged;
          break;
        }
      }
    }
  }
  if (docText.length === 0) return { summary: '', full: '' };

  const full = docText.replace(/\r\n/gu, '\n').trim();
  const firstParagraph = full.split(/\n\s*\n/u)[0] ?? full;
  const summary = firstParagraph.replace(/\r?\n/gu, ' ').replace(/\s+/gu, ' ').trim();
  return { summary, full };
}

/**
 * 提取紧邻语句上方的前导单行注释（如 `//M ...` / `//G ...` / `// ...`），供事件监听注册点补充准确说明。
 * @param sf 源文件对象。
 * @param node 目标 AST 节点。
 * @returns 清理后的注释文本；无前导注释返回空串。
 */
function extractLeadingLineComment(sf: ts.SourceFile, node: ts.Node): string {
  const fullText = sf.getFullText();
  let stmtNode: ts.Node = node;
  if (node.parent !== undefined && ts.isExpressionStatement(node.parent)) {
    stmtNode = node.parent;
  }
  const ranges = ts.getLeadingCommentRanges(fullText, stmtNode.getFullStart());
  if (ranges === undefined || ranges.length === 0) return '';

  const lines: string[] = [];
  for (const r of ranges) {
    const raw = fullText.slice(r.pos, r.end).trim();
    if (raw.startsWith('//')) {
      const cleaned = raw.replace(/^\/\/[MGBD]?\s*/u, '').trim();
      if (cleaned.length > 0 && !cleaned.startsWith('====')) {
        lines.push(cleaned);
      }
    }
  }
  return lines.join(' ').trim();
}

/**
 * 为事件监听注册点提取最贴近的真实文档说明：优先调用点自身 JSDoc -> 前导 `//M` 注释 -> 外层方法/构造器/类 JSDoc。
 * @param sf 源文件对象。
 * @param node `ctx.on(...)` 调用节点。
 * @param checker TypeScript 类型检查器。
 * @returns 首段摘要与完整文档说明。
 */
function extractListenerDocInfo(
  sf: ts.SourceFile,
  node: ts.Node,
  checker: ts.TypeChecker,
): { readonly summary: string; readonly full: string } {
  const own = extractJsDocInfo(node, checker);
  if (own.summary.length > 0) return own;

  const leading = extractLeadingLineComment(sf, node);
  if (leading.length > 0) return { summary: leading, full: leading };

  let cursor: ts.Node | undefined = node.parent;
  while (cursor !== undefined) {
    if (
      ts.isMethodDeclaration(cursor)
      || ts.isConstructorDeclaration(cursor)
      || ts.isFunctionDeclaration(cursor)
      || ts.isClassDeclaration(cursor)
    ) {
      const enclosingDoc = extractJsDocInfo(cursor, checker);
      if (enclosingDoc.summary.length > 0) return enclosingDoc;
    }
    cursor = cursor.parent;
  }
  return { summary: '', full: '' };
}

/**
 * 获取 AST 节点在源文件中的 1 基起止行号（起始行不含前导注释与空白）。
 * @param sf 源文件对象。
 * @param node AST 节点。
 * @returns 1 基起止行号对象。
 */
function getNodeLineRange(sf: ts.SourceFile, node: ts.Node): { readonly startLine: number; readonly endLine: number } {
  const startPos = node.getStart(sf, false);
  const endPos = Math.max(startPos, node.getEnd() - 1);
  const startLine = sf.getLineAndCharacterOfPosition(startPos).line + 1;
  const endLine = sf.getLineAndCharacterOfPosition(endPos).line + 1;
  return { startLine, endLine };
}

/**
 * 通过 TypeChecker 提取函数类节点的标准签名字符串；失败时回退源码声明头。
 * @param node 函数/方法/构造器/箭头函数节点。
 * @param checker 类型检查器。
 * @param sf 源文件。
 * @returns 紧凑签名文本。
 */
function getFunctionSignature(
  node: ts.SignatureDeclaration,
  checker: ts.TypeChecker,
  sf: ts.SourceFile,
): string {
  const sig = checker.getSignatureFromDeclaration(node);
  if (sig !== undefined) return compactSignature(checker.signatureToString(sig));

  const raw = node.getText(sf);
  const braceIdx = raw.indexOf('{');
  if (braceIdx > 0) return compactSignature(raw.slice(0, braceIdx));

  return compactSignature(raw);
}

/**
 * 判断函数体内的某节点最近的外层类/函数上下文名称。
 * @param node 任意 AST 节点。
 * @returns 限定上下文名（如 `BotsService.constructor`）。
 */
function getEnclosingSymbolName(node: ts.Node): string {
  const parts: string[] = [];
  let cursor: ts.Node | undefined = node.parent;
  while (cursor !== undefined) {
    if (ts.isMethodDeclaration(cursor) && ts.isIdentifier(cursor.name)) {
      parts.unshift(cursor.name.text);
    }
    if (ts.isConstructorDeclaration(cursor)) {
      parts.unshift('constructor');
    }
    if (ts.isFunctionDeclaration(cursor) && cursor.name !== undefined) {
      parts.unshift(cursor.name.text);
    }
    if (ts.isClassDeclaration(cursor) && cursor.name !== undefined) {
      parts.unshift(cursor.name.text);
    }
    cursor = cursor.parent;
  }
  return parts.join('.');
}

/**
 * 提取静态字符串字面量节点值；非静态字面量返回 undefined。
 * @param expr AST 表达式。
 * @returns 字面量字符串或 undefined。
 */
function getStaticStringLiteral(expr: ts.Expression | undefined): string | undefined {
  if (expr === undefined) return undefined;
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;

  return undefined;
}

/**
 * 解析 `ctx.on(event, handler, options)` 第三参数中的 `prepend` 布尔标记。
 * @param arg 第三参数表达式。
 * @returns 明确为 true 时返回 true。
 */
function parsePrependFlag(arg: ts.Expression | undefined): boolean {
  if (arg === undefined) return false;
  if (arg.kind === ts.SyntaxKind.TrueKeyword) return true;

  if (ts.isObjectLiteralExpression(arg)) {
    for (const prop of arg.properties) {
      if (
        ts.isPropertyAssignment(prop)
        && ts.isIdentifier(prop.name)
        && prop.name.text === 'prepend'
        && prop.initializer.kind === ts.SyntaxKind.TrueKeyword
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 从 `src/plugins/Index.ts` 及各插件入口文件的 AST 提取插件清单与拓扑排序（零模块执行副作用）。
 * @param repoRoot 仓库根目录。
 * @param program TS 编译程序实例。
 * @returns 拓扑排序后的内置插件名列表。
 */
function extractTopologicalPluginsFromAst(repoRoot: string, program: ts.Program): string[] {
  const indexAbs = path.resolve(repoRoot, 'src', 'plugins', 'Index.ts');
  const indexSf = program.getSourceFile(indexAbs);
  if (indexSf === undefined) return [];

  const canonicalNames: string[] = [];
  const extensionNames: string[] = [];
  const serviceToPlugins = new Map<string, string[]>();

  const extractMapKeys = (init: ts.Expression): string[] => {
    const keys: string[] = [];
    if (!ts.isNewExpression(init) || init.arguments === undefined || init.arguments.length === 0) {
      return keys;
    }

    const firstArg = init.arguments[0];
    if (firstArg === undefined || !ts.isArrayLiteralExpression(firstArg)) return keys;

    for (const elem of firstArg.elements) {
      if (!ts.isArrayLiteralExpression(elem) || elem.elements.length === 0) {
        continue;
      }
      const keyLit = getStaticStringLiteral(elem.elements[0]);
      if (keyLit !== undefined) {
        keys.push(keyLit);
      }
    }
    return keys;
  };

  const extractServiceMap = (init: ts.Expression): void => {
    if (!ts.isNewExpression(init) || init.arguments === undefined || init.arguments.length === 0) {
      return;
    }

    const firstArg = init.arguments[0];
    if (firstArg === undefined || !ts.isArrayLiteralExpression(firstArg)) return;

    for (const elem of firstArg.elements) {
      if (!ts.isArrayLiteralExpression(elem) || elem.elements.length < 2) {
        continue;
      }
      const svcName = getStaticStringLiteral(elem.elements[0]);
      const pluginsArr = elem.elements[1];
      if (svcName === undefined || pluginsArr === undefined || !ts.isArrayLiteralExpression(pluginsArr)) {
        continue;
      }
      const targets: string[] = [];
      for (const pElem of pluginsArr.elements) {
        const pName = getStaticStringLiteral(pElem);
        if (pName !== undefined) {
          targets.push(pName);
        }
      }
      serviceToPlugins.set(svcName, targets);
    }
  };

  for (const stmt of indexSf.statements) {
    if (!ts.isVariableStatement(stmt)) {
      continue;
    }
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || decl.initializer === undefined) {
        continue;
      }
      if (decl.name.text === 'CANONICAL_PLUGINS') {
        canonicalNames.push(...extractMapKeys(decl.initializer));
      }
      if (decl.name.text === 'EXTENSION_PLUGINS') {
        extensionNames.push(...extractMapKeys(decl.initializer));
      }
      if (decl.name.text === 'SERVICE_TO_PLUGINS') {
        extractServiceMap(decl.initializer);
      }
    }
  }

  const allPlugins = [...canonicalNames, ...extensionNames];
  const hardDepsByPlugin = new Map<string, string[]>();
  const optDepsByPlugin = new Map<string, string[]>();

  const readStringArrayConst = (sf: ts.SourceFile, constName: string): string[] => {
    for (const stmt of sf.statements) {
      if (!ts.isVariableStatement(stmt)) {
        continue;
      }
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || decl.name.text !== constName || decl.initializer === undefined) {
          continue;
        }
        let expr = decl.initializer;
        if (ts.isAsExpression(expr)) {
          expr = expr.expression;
        }
        if (!ts.isArrayLiteralExpression(expr)) return [];

        const items: string[] = [];
        for (const elem of expr.elements) {
          const lit = getStaticStringLiteral(elem);
          if (lit !== undefined) {
            items.push(lit);
          }
        }
        return items;
      }
    }
    return [];
  };

  for (const pluginName of allPlugins) {
    const pluginAbs = path.resolve(repoRoot, 'src', 'plugins', pluginName, 'index.ts');
    const pluginSf = program.getSourceFile(pluginAbs);
    if (pluginSf === undefined) {
      hardDepsByPlugin.set(pluginName, []);
      optDepsByPlugin.set(pluginName, []);
      continue;
    }
    const injectServices = readStringArrayConst(pluginSf, 'inject');
    const optServices = readStringArrayConst(pluginSf, 'optionalInject');
    const hard: string[] = [];
    for (const svc of injectServices) {
      for (const p of serviceToPlugins.get(svc) ?? []) {
        if (p !== pluginName && !hard.includes(p)) {
          hard.push(p);
        }
      }
    }
    const opt: string[] = [];
    for (const svc of optServices) {
      for (const p of serviceToPlugins.get(svc) ?? []) {
        if (p !== pluginName && !opt.includes(p)) {
          opt.push(p);
        }
      }
    }
    hardDepsByPlugin.set(pluginName, hard);
    optDepsByPlugin.set(pluginName, opt);
  }

  //M 与 src/plugins/Index.ts::sortPluginDependencyGraph 保持一致的 DFS 拓扑排序。
  const selected = new Set<string>(allPlugins);
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: string[] = [];

  const visit = (pName: string): void => {
    if (visited.has(pName) || visiting.has(pName)) return;

    visiting.add(pName);
    for (const dep of hardDepsByPlugin.get(pName) ?? []) {
      if (selected.has(dep)) {
        visit(dep);
      }
    }
    for (const optDep of optDepsByPlugin.get(pName) ?? []) {
      if (selected.has(optDep) && !visiting.has(optDep)) {
        visit(optDep);
      }
    }
    visiting.delete(pName);
    visited.add(pName);
    ordered.push(pName);
  };

  for (const pName of allPlugins) {
    visit(pName);
  }
  return ordered;
}

/**
 * 扫描单个 TypeScript 源文件，收集全函数索引、符号表、Cordis 事件监听器与 `traceFn` 调用点。
 * @param sf 源文件对象。
 * @param relPath 相对仓库根的 POSIX 路径。
 * @param checker 类型检查器。
 * @param functionIndex 输出全函数索引数组。
 * @param symbolMap 输出符号索引映射。
 * @param listenersByEvent 输出事件监听器映射。
 * @param traceFnCalls 输出 traceFn 调用记录数组。
 * @param warnings 输出告警列表。
 * @returns 本文件发现的无法静态解析调用数。
 */
function scanSingleSourceFile(
  sf: ts.SourceFile,
  relPath: string,
  checker: ts.TypeChecker,
  functionIndex: FunctionIndexEntry[],
  symbolMap: Map<string, TsSymbolRecord>,
  listenersByEvent: Map<string, TsEventListenerRecord[]>,
  traceFnCalls: TsTraceFnCallRecord[],
  warnings: string[],
): number {
  let unresolved = 0;

  const registerSymbol = (record: TsSymbolRecord): void => {
    const mapKey = `${record.file}#${record.symbol}`;
    if (!symbolMap.has(mapKey)) {
      symbolMap.set(mapKey, record);
    }
    functionIndex.push({
      file: record.file,
      symbol: record.symbol,
      startLine: record.startLine,
      endLine: record.endLine,
      signature: record.signature,
      docSummary: record.docSummary,
    });
  };

  const isPluginFile = relPath.startsWith('src/plugins/');
  let pluginName = '';
  if (isPluginFile) {
    const segs = relPath.split('/');
    pluginName = segs[2] ?? '';
  }

  const visit = (node: ts.Node, currentClass: string): void => {
    //M 1. 顶层或嵌套函数声明
    if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
      const symName = node.name.text;
      const range = getNodeLineRange(sf, node);
      const doc = extractJsDocInfo(node, checker);
      registerSymbol({
        file: relPath,
        symbol: symName,
        startLine: range.startLine,
        endLine: range.endLine,
        signature: getFunctionSignature(node, checker, sf),
        docSummary: doc.summary,
        docFull: doc.full,
      });
    }

    //M 2. 类声明及其构造器、方法、箭头函数属性
    if (ts.isClassDeclaration(node) && node.name !== undefined) {
      const className = node.name.text;
      const classRange = getNodeLineRange(sf, node);
      const classDoc = extractJsDocInfo(node, checker);
      symbolMap.set(`${relPath}#${className}`, {
        file: relPath,
        symbol: className,
        startLine: classRange.startLine,
        endLine: classRange.endLine,
        signature: `class ${className}`,
        docSummary: classDoc.summary,
        docFull: classDoc.full,
      });

      for (const member of node.members) {
        if (ts.isConstructorDeclaration(member)) {
          const range = getNodeLineRange(sf, member);
          const doc = extractJsDocInfo(member, checker);
          registerSymbol({
            file: relPath,
            symbol: `${className}.constructor`,
            startLine: range.startLine,
            endLine: range.endLine,
            signature: getFunctionSignature(member, checker, sf),
            docSummary: doc.summary || classDoc.summary,
            docFull: doc.full || classDoc.full,
          });
        }
        if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) {
          const range = getNodeLineRange(sf, member);
          const doc = extractJsDocInfo(member, checker);
          registerSymbol({
            file: relPath,
            symbol: `${className}.${member.name.text}`,
            startLine: range.startLine,
            endLine: range.endLine,
            signature: getFunctionSignature(member, checker, sf),
            docSummary: doc.summary,
            docFull: doc.full,
          });
        }
        if (
          ts.isPropertyDeclaration(member)
          && ts.isIdentifier(member.name)
          && member.initializer !== undefined
          && (ts.isArrowFunction(member.initializer) || ts.isFunctionExpression(member.initializer))
        ) {
          const range = getNodeLineRange(sf, member);
          const doc = extractJsDocInfo(member, checker);
          registerSymbol({
            file: relPath,
            symbol: `${className}.${member.name.text}`,
            startLine: range.startLine,
            endLine: range.endLine,
            signature: getFunctionSignature(member.initializer, checker, sf),
            docSummary: doc.summary,
            docFull: doc.full,
          });
        }
      }

      ts.forEachChild(node, (child) => visit(child, className));
      return;
    }

    //M 3. 顶层 const 声明（含 isMainEntry 锚点与箭头函数常量）
    if (ts.isVariableStatement(node) && currentClass.length === 0) {
      for (const decl of node.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || decl.initializer === undefined) {
          continue;
        }
        if (decl.name.text === 'isMainEntry' && relPath === 'src/Main.ts') {
          const range = getNodeLineRange(sf, node);
          const doc = extractJsDocInfo(node, checker);
          symbolMap.set(`${relPath}#isMainEntry`, {
            file: relPath,
            symbol: 'isMainEntry',
            startLine: range.startLine,
            endLine: range.endLine,
            signature: 'const isMainEntry: boolean = import.meta.main',
            docSummary: doc.summary,
            docFull: doc.full,
          });
        }
        if (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) {
          const range = getNodeLineRange(sf, node);
          const doc = extractJsDocInfo(node, checker);
          registerSymbol({
            file: relPath,
            symbol: decl.name.text,
            startLine: range.startLine,
            endLine: range.endLine,
            signature: getFunctionSignature(decl.initializer, checker, sf),
            docSummary: doc.summary,
            docFull: doc.full,
          });
        }
      }
    }

    //M 4. 扫描 Cordis 事件监听 `ctx.on(...)` 与动态事件派发告警
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const methodName = node.expression.name.text;
      if (methodName === 'on' || methodName === 'serial' || methodName === 'emit' || methodName === 'parallel') {
        const receiverText = node.expression.expression.getText(sf);
        const looksLikeCordisCtx =
          receiverText === 'ctx' || receiverText.endsWith('.ctx') || receiverText === 'context';
        if (looksLikeCordisCtx && node.arguments.length >= 1) {
          const eventLit = getStaticStringLiteral(node.arguments[0]);
          if (eventLit === undefined) {
            unresolved += 1;
            const lineNo = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
            warnings.push(`动态事件名无法静态解析：${relPath}:${String(lineNo)} (${methodName})`);
          }
          if (eventLit !== undefined && methodName === 'on' && isPluginFile && pluginName.length > 0) {
            const range = getNodeLineRange(sf, node);
            const handlerExpr = node.arguments[1];
            let handlerSig = `on('${eventLit}', handler)`;
            if (
              handlerExpr !== undefined
              && (ts.isArrowFunction(handlerExpr) || ts.isFunctionExpression(handlerExpr))
            ) {
              handlerSig = getFunctionSignature(handlerExpr, checker, sf);
            }
            const enclosing = getEnclosingSymbolName(node);
            let listenerSymbol = `${pluginName}.on(${eventLit})`;
            if (enclosing.length > 0) {
              listenerSymbol = `${pluginName}::${enclosing}`;
            }
            const listenerDoc = extractListenerDocInfo(sf, node, checker);
            const list = listenersByEvent.get(eventLit) ?? [];
            list.push({
              eventName: eventLit,
              pluginName,
              file: relPath,
              symbol: listenerSymbol,
              startLine: range.startLine,
              endLine: range.endLine,
              signature: handlerSig,
              docSummary: listenerDoc.summary,
              docFull: listenerDoc.full,
              prepend: parsePrependFlag(node.arguments[2]),
            });
            listenersByEvent.set(eventLit, list);
          }
        }
      }
    }

    //M 5. 扫描 `traceFn({ anchorKey: '...' })` 调用点供 `--check` 校验
    if (ts.isCallExpression(node)) {
      let isTraceFnCall = false;
      if (ts.isIdentifier(node.expression) && node.expression.text === 'traceFn') {
        isTraceFnCall = true;
      }
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'traceFn') {
        isTraceFnCall = true;
      }
      const firstTraceArg = node.arguments[0];
      if (isTraceFnCall && firstTraceArg !== undefined && ts.isObjectLiteralExpression(firstTraceArg)) {
        const lineNo = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        let anchorKey = '';
        let isLiteral = false;
        for (const prop of firstTraceArg.properties) {
          if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === 'anchorKey') {
            const lit = getStaticStringLiteral(prop.initializer);
            if (lit !== undefined) {
              anchorKey = lit;
              isLiteral = true;
            }
          }
        }
        traceFnCalls.push({ file: relPath, line: lineNo, anchorKey, isLiteral });
      }
    }

    ts.forEachChild(node, (child) => visit(child, currentClass));
  };

  visit(sf, '');
  return unresolved;
}

/**
 * 使用 TypeScript 5.9 Compiler API 分析仓库全部 `src/**` 源码，产出全函数索引、事件监听器与防漂移摘要。
 * @param repoRoot 仓库根目录绝对路径。
 * @returns 完整 TypeScript AST 分析结果。
 */
export function analyzeTsProject(repoRoot: string): TsProjectAnalysis {
  const tsconfigPath = path.resolve(repoRoot, 'tsconfig.json');
  const readRes = ts.readConfigFile(tsconfigPath, (filePath) => fs.readFileSync(filePath, 'utf8'));
  if (readRes.error !== undefined) {
    throw new Error(`无法读取 tsconfig.json：${ts.flattenDiagnosticMessageText(readRes.error.messageText, '\n')}`);
  }
  const parsedConfig = ts.parseJsonConfigFileContent(readRes.config, ts.sys, repoRoot);
  const srcFiles = parsedConfig.fileNames.filter((filePath) => {
    const rel = getRelPosixPath(repoRoot, filePath);
    return rel.startsWith('src/') && rel.endsWith('.ts');
  });
  srcFiles.sort((a, b) => a.localeCompare(b));

  const program = ts.createProgram(srcFiles, parsedConfig.options);
  const checker = program.getTypeChecker();

  const functionIndex: FunctionIndexEntry[] = [];
  const symbolMap = new Map<string, TsSymbolRecord>();
  const listenersByEvent = new Map<string, TsEventListenerRecord[]>();
  const traceFnCalls: TsTraceFnCallRecord[] = [];
  const warnings: string[] = [];
  let unresolvedCallCount = 0;

  for (const absFile of srcFiles) {
    const sf = program.getSourceFile(absFile);
    if (sf === undefined) {
      continue;
    }
    const relPath = getRelPosixPath(repoRoot, absFile);
    unresolvedCallCount += scanSingleSourceFile(
      sf,
      relPath,
      checker,
      functionIndex,
      symbolMap,
      listenersByEvent,
      traceFnCalls,
      warnings,
    );
  }

  functionIndex.sort((a, b) => {
    if (a.file !== b.file) return a.file.localeCompare(b.file);
    if (a.startLine !== b.startLine) return a.startLine - b.startLine;

    return a.symbol.localeCompare(b.symbol);
  });

  for (const [eventName, listeners] of listenersByEvent.entries()) {
    listeners.sort((a, b) => {
      if (a.prepend !== b.prepend) {
        if (a.prepend) return -1;

        return 1;
      }
      if (a.file !== b.file) return a.file.localeCompare(b.file);

      return a.startLine - b.startLine;
    });
    listenersByEvent.set(eventName, listeners);
  }

  const topologicalPlugins = extractTopologicalPluginsFromAst(repoRoot, program);
  const sourceDigests: Record<string, string> = {};
  for (const relFile of CORE_DIGEST_FILES) {
    const digest = computeFileDigest(path.resolve(repoRoot, relFile));
    if (digest.length > 0) {
      sourceDigests[relFile] = digest;
    }
  }

  return {
    tsVersion: ts.version,
    functionIndex,
    symbolMap,
    listenersByEvent,
    traceFnCalls,
    topologicalPlugins,
    sourceDigests,
    unresolvedCallCount,
    warnings,
  };
}
