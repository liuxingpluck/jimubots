/**
 * 非业务 AST 静态源码定位表与分层导读 JSON 模板生成器：
 * 1. 静态扫描 src/ 下全部 Bus.Mount / CallFn / ReadVal / Emit / On 与入站入口定位调用，生成纯数据静态映射表；
 * 2. 预计算定宽对齐前缀列（42 列路径 + 40 列调用链 + 40 列中文理由标签），让运行期 99% 静态调用 O(1) 零算宽直出；
 * 3. 彻底替代运行期 new Error().stack 与 APP_DIR 路径猜测，确保单文件 .exe 编译后行号 100% 精准零偏移；
 * 4. 同步输出 srcTools/output/ast_templates.json（全仓模块/类/函数起止行号与调用链模板，供 AI 导读与 XGAIdocs 消费）。
 * 归属：f:\aidata\source\jimubots\srcTools\（严禁将任何 AST 解析代码放入 src/）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';

/** 仓库与源码目录路径。 */
const REPO_ROOT = path.resolve(import.meta.dir, '..');
const SRC_ROOT = path.join(REPO_ROOT, 'src');
const CALLMAP_DIR = path.join(SRC_ROOT, 'trace', 'callmap');
const OUTPUT_DIR = path.join(import.meta.dir, 'output');

/** 竖线日志各列固定等宽显示宽度（与 src/trace/TraceFormat.js 保持严格一致）。 */
const LOC_COLUMN_WIDTH = 42;
const HEAD_COLUMN_WIDTH = 40;
const REASON_COLUMN_WIDTH = 40;

/** 单个静态数据分片的最大源码行数上限（严格保证远低于 600 行红线）。 */
const MAX_LINES_PER_SHARD = 480;

/** 单条静态 Bus 调用点记录。 */
export interface AstBusCallSite {
  readonly kind: 'MOUNT' | 'CALL' | 'READ' | 'EMIT' | 'ON' | 'ENTRY';
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly enclosingFn: string;
  readonly from: string;
  readonly target: string;
  readonly mode?: string;
  readonly reason: string;
  readonly reasonPrefix: string;
  readonly isTemplateReason: boolean;
  readonly exactKey: string;
  readonly fallbackKey: string;
}

/** 单个导出或内部函数 AST 签名摘要。 */
export interface AstSymbolInfo {
  readonly name: string;
  readonly kind: 'class' | 'method' | 'function' | 'const';
  readonly exported: boolean;
  readonly startLine: number;
  readonly endLine: number;
  readonly lineCount: number;
  readonly summary: string;
}

/** 单个源码文件的分层模板节点。 */
export interface AstFileTemplate {
  readonly file: string;
  readonly totalLines: number;
  readonly symbols: readonly AstSymbolInfo[];
  readonly busCalls: readonly AstBusCallSite[];
}

/** 静态定位条目（二元组仅含 loc，三元组额外包含预格式化定宽前缀列）。 */
type ShardEntry = readonly [string, string] | readonly [string, string, string];

/**
 * 加载主工程 tsconfig.json 并构建完整类型感知 Program。
 */
function createSrcProgram(): ts.Program {
  const configPath = path.join(REPO_ROOT, 'tsconfig.json');
  const readRes = ts.readConfigFile(configPath, ts.sys.readFile);
  if (readRes.error !== undefined) {
    throw new Error(`读取 tsconfig.json 失败: ${ts.flattenDiagnosticMessageText(readRes.error.messageText, '\n')}`);
  }
  const parsed = ts.parseJsonConfigFileContent(readRes.config, ts.sys, REPO_ROOT);
  return ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options });
}

/**
 * 相对 src/ 的正斜杠路径。
 */
function toRelSrcPath(filePath: string): string {
  return path.relative(SRC_ROOT, path.resolve(filePath)).split(path.sep).join('/');
}

/**
 * 计算混合中英文文本的等宽终端显示宽度（ASCII 计 1，宽字符计 2）。
 */
function getDisplayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code !== undefined && code <= 0x7f) {
      width += 1;
    } else {
      width += 2;
    }
  }
  return width;
}

/**
 * 按等宽终端显示列宽右侧补齐空格。
 */
function padDisplayWidth(text: string, minWidth: number): string {
  const current = getDisplayWidth(text);
  if (current >= minWidth) return text;

  return `${text}${' '.repeat(minWidth - current)}`;
}

/**
 * 预格式化总线日志理由列（统一标签+冒号空格前缀并定宽对齐到 40 列）。
 */
function formatReasonColumn(rawReason: string): string {
  const trimmed = rawReason.trim();
  const prefixMatch = /^(初始化|说明|响应|监听|请求)：\s*(.*)$/u.exec(trimmed);
  const labeled = prefixMatch !== null ? `${prefixMatch[1]}： ${prefixMatch[2]}` : `说明： ${trimmed}`;
  return padDisplayWidth(labeled, REASON_COLUMN_WIDTH);
}

/**
 * 剥离括号与类型断言包装，获取底层表达式。
 */
function unwrapExpression(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isAsExpression(cur) || ts.isParenthesizedExpression(cur)) {
    cur = cur.expression;
  }
  return cur;
}

/**
 * 提取节点紧邻 JSDoc 首行中文摘要。
 */
function readJsDocSummary(node: ts.Node, sf: ts.SourceFile): string {
  const fullText = sf.getFullText();
  const ranges = ts.getLeadingCommentRanges(fullText, node.getFullStart());
  if (ranges === undefined || ranges.length === 0) return '';
  const last = ranges[ranges.length - 1];
  if (last === undefined) return '';
  const raw = fullText.slice(last.pos, last.end);
  const lines = raw
    .replace(/^\/\*\*?/u, '')
    .replace(/\*\/$/u, '')
    .split(/\r?\n/u)
    .map((line) => line.replace(/^\s*\*?\s?/u, '').trim())
    .filter((line) => line.length > 0 && !line.startsWith('@'));
  return lines[0] ?? '';
}

/**
 * 向上查找调用点所在的最近函数或方法名称。
 */
function findEnclosingFunctionName(node: ts.Node): string {
  let cur: ts.Node | undefined = node.parent;
  while (cur !== undefined) {
    if (ts.isMethodDeclaration(cur) && ts.isIdentifier(cur.name)) {
      const cls = cur.parent;
      const clsName = ts.isClassDeclaration(cls) && cls.name !== undefined ? cls.name.text : '';
      return clsName.length > 0 ? `${clsName}.${cur.name.text}` : cur.name.text;
    }
    if (ts.isConstructorDeclaration(cur)) {
      const cls = cur.parent;
      const clsName = ts.isClassDeclaration(cls) && cls.name !== undefined ? cls.name.text : '';
      return clsName.length > 0 ? `${clsName}.constructor` : 'constructor';
    }
    if (ts.isFunctionDeclaration(cur) && cur.name !== undefined) {
      return cur.name.text;
    }
    if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name)) {
      return cur.name.text;
    }
    cur = cur.parent;
  }
  return '<top-level>';
}

/**
 * 读取对象字面量中指定键的表达式。
 */
function readObjectProp(obj: ts.ObjectLiteralExpression, propName: string): ts.Expression | undefined {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : '';
      if (key === propName) return prop.initializer;
    }
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === propName) {
      return prop.name;
    }
  }
  return undefined;
}

/**
 * 将字符串字面量或字符串拼接/模板表达式提取为静态文本或前缀。
 */
function extractStringInfo(
  expr: ts.Expression | undefined,
  checker: ts.TypeChecker,
): { readonly exact: string; readonly prefix: string; readonly isTemplate: boolean } {
  if (expr === undefined) return { exact: '', prefix: '', isTemplate: false };

  const unwrapped = unwrapExpression(expr);
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return { exact: unwrapped.text, prefix: unwrapped.text, isTemplate: false };
  }
  if (ts.isTemplateExpression(unwrapped)) {
    return { exact: '', prefix: unwrapped.head.text, isTemplate: true };
  }
  if (ts.isBinaryExpression(unwrapped) && unwrapped.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = extractStringInfo(unwrapped.left, checker);
    const right = extractStringInfo(unwrapped.right, checker);
    if (left.exact.length > 0 && right.exact.length > 0) {
      const combined = `${left.exact}${right.exact}`;
      return { exact: combined, prefix: combined, isTemplate: false };
    }
    if (left.prefix.length > 0) {
      return { exact: '', prefix: left.prefix, isTemplate: true };
    }
  }
  const type = checker.getTypeAtLocation(unwrapped);
  if (type.isStringLiteral()) {
    return { exact: type.value, prefix: type.value, isTemplate: false };
  }
  return { exact: '', prefix: '', isTemplate: true };
}

/**
 * 从 bus.Mount({ manifest }) 表达式静态解析插件清单中的真实 name 字段。
 */
function resolveManifestModuleName(expr: ts.Expression | undefined, checker: ts.TypeChecker): string {
  if (expr === undefined) return '*';

  const unwrapped = unwrapExpression(expr);
  if (ts.isObjectLiteralExpression(unwrapped)) {
    const directName = extractStringInfo(readObjectProp(unwrapped, 'name'), checker).exact;
    if (directName.length > 0) return directName;
  }

  const sym = checker.getSymbolAtLocation(unwrapped);
  if (sym !== undefined) {
    for (const decl of sym.declarations ?? []) {
      let initExpr: ts.Expression | undefined;
      if (ts.isPropertyDeclaration(decl) || ts.isVariableDeclaration(decl) || ts.isPropertyAssignment(decl)) {
        initExpr = decl.initializer;
      }
      if (initExpr !== undefined) {
        const initUnwrapped = unwrapExpression(initExpr);
        if (ts.isObjectLiteralExpression(initUnwrapped)) {
          const declName = extractStringInfo(readObjectProp(initUnwrapped, 'name'), checker).exact;
          if (declName.length > 0) return declName;
        }
      }
    }
  }

  const nameProp = checker.getTypeAtLocation(unwrapped).getProperty('name');
  if (nameProp !== undefined) {
    const propType = checker.getTypeOfSymbolAtLocation(nameProp, unwrapped);
    if (propType.isStringLiteral()) return propType.value;
  }
  return '*';
}

/**
 * 判断属性访问左侧是否为 Bus 实例。
 */
function isBusReceiver(expr: ts.Expression, checker: ts.TypeChecker): boolean {
  const type = checker.getTypeAtLocation(expr);
  if (type.getSymbol()?.getName() === 'Bus') return true;
  const text = checker.typeToString(type);
  if (text === 'Bus' || text.endsWith('.Bus')) return true;
  if ((type.flags & ts.TypeFlags.Any) !== 0) {
    const raw = expr.getText().trim();
    return raw === 'bus' || raw === 'probeBus' || raw.endsWith('.bus');
  }
  return false;
}

/**
 * 扫描单个源码文件，提取所有函数/类符号和 Bus 调用点。
 */
function analyzeSourceFile(sf: ts.SourceFile, checker: ts.TypeChecker): AstFileTemplate {
  const relPath = toRelSrcPath(sf.fileName);
  const fullText = sf.getFullText();
  const totalLines = fullText.split(/\r?\n/u).length;
  const symbols: AstSymbolInfo[] = [];
  const busCalls: AstBusCallSite[] = [];

  for (const stmt of sf.statements) {
    const startLine = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
    const endLine = sf.getLineAndCharacterOfPosition(stmt.getEnd()).line + 1;
    const exported =
      ts.canHaveModifiers(stmt) &&
      (ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);

    if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined) {
      symbols.push({
        name: stmt.name.text,
        kind: 'function',
        exported,
        startLine,
        endLine,
        lineCount: endLine - startLine + 1,
        summary: readJsDocSummary(stmt, sf),
      });
    } else if (ts.isClassDeclaration(stmt) && stmt.name !== undefined) {
      symbols.push({
        name: stmt.name.text,
        kind: 'class',
        exported,
        startLine,
        endLine,
        lineCount: endLine - startLine + 1,
        summary: readJsDocSummary(stmt, sf),
      });
      for (const member of stmt.members) {
        if (ts.isMethodDeclaration(member) && member.body !== undefined && ts.isIdentifier(member.name)) {
          const mStart = sf.getLineAndCharacterOfPosition(member.getStart(sf)).line + 1;
          const mEnd = sf.getLineAndCharacterOfPosition(member.getEnd()).line + 1;
          symbols.push({
            name: `${stmt.name.text}.${member.name.text}`,
            kind: 'method',
            exported,
            startLine: mStart,
            endLine: mEnd,
            lineCount: mEnd - mStart + 1,
            summary: readJsDocSummary(member, sf),
          });
        }
      }
    } else if (ts.isVariableStatement(stmt) && exported) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          symbols.push({
            name: decl.name.text,
            kind: 'const',
            exported: true,
            startLine,
            endLine,
            lineCount: endLine - startLine + 1,
            summary: readJsDocSummary(stmt, sf),
          });
        }
      }
    }
  }

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const propName = node.expression.name.text;
      const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;

      // 捕获静态入站入口定位调用：tracer.ResolveEntryLocation('...') / staticCallMap.resolveEntryLocation('...')
      if ((propName === 'ResolveEntryLocation' || propName === 'resolveEntryLocation') && node.arguments.length >= 1) {
        const arg0 = node.arguments[0];
        const info = extractStringInfo(arg0, checker);
        if (info.exact.length > 0) {
          busCalls.push({
            kind: 'ENTRY',
            file: relPath,
            startLine,
            endLine,
            enclosingFn: findEnclosingFunctionName(node),
            from: 'entry',
            target: info.exact,
            reason: info.exact,
            reasonPrefix: info.exact,
            isTemplateReason: false,
            exactKey: `ENTRY|${info.exact}`,
            fallbackKey: `ENTRY|${info.exact}`,
          });
        }
      }

      // 捕获 Bus 外部核心调用：Mount / CallFn / ReadVal / Emit / On
      const normalized = propName.toLowerCase();
      const isTrackedBusMethod =
        normalized === 'mount' ||
        normalized === 'callfn' ||
        normalized === 'readval' ||
        normalized === 'emit' ||
        normalized === 'on';

      if (isTrackedBusMethod && isBusReceiver(node.expression.expression, checker) && node.arguments.length >= 1) {
        const firstArg = node.arguments[0];
        if (firstArg !== undefined && ts.isObjectLiteralExpression(firstArg)) {
          const reasonInfo = extractStringInfo(readObjectProp(firstArg, 'reason'), checker);
          const enclosingFn = findEnclosingFunctionName(node);

          if (normalized === 'mount') {
            const modName = resolveManifestModuleName(readObjectProp(firstArg, 'manifest'), checker);
            const exactKey = modName !== '*' && reasonInfo.exact.length > 0 ? `MOUNT|${modName}|${reasonInfo.exact}` : '';
            busCalls.push({
              kind: 'MOUNT',
              file: relPath,
              startLine,
              endLine,
              enclosingFn,
              from: modName,
              target: modName,
              reason: reasonInfo.exact,
              reasonPrefix: reasonInfo.prefix,
              isTemplateReason: reasonInfo.isTemplate,
              exactKey,
              fallbackKey: modName !== '*' ? `MOUNT_FB|${modName}` : '',
            });
          } else if (normalized === 'callfn') {
            const from = extractStringInfo(readObjectProp(firstArg, 'from'), checker).exact || '*';
            const plugin = extractStringInfo(readObjectProp(firstArg, 'plugin'), checker).exact || '*';
            const fn = extractStringInfo(readObjectProp(firstArg, 'fn'), checker).exact || '*';
            const target = `${plugin}.${fn}`;
            const exactKey = reasonInfo.exact.length > 0 ? `CALL|${from}|${target}|${reasonInfo.exact}` : '';
            busCalls.push({
              kind: 'CALL',
              file: relPath,
              startLine,
              endLine,
              enclosingFn,
              from,
              target,
              reason: reasonInfo.exact,
              reasonPrefix: reasonInfo.prefix,
              isTemplateReason: reasonInfo.isTemplate,
              exactKey,
              fallbackKey: `CALL_FB|${from}|${target}`,
            });
          } else if (normalized === 'readval') {
            const from = extractStringInfo(readObjectProp(firstArg, 'from'), checker).exact || '*';
            const plugin = extractStringInfo(readObjectProp(firstArg, 'plugin'), checker).exact || '*';
            const key = extractStringInfo(readObjectProp(firstArg, 'key'), checker).exact || '*';
            const target = `${plugin}.${key}`;
            const exactKey = reasonInfo.exact.length > 0 ? `READ|${from}|${target}|${reasonInfo.exact}` : '';
            busCalls.push({
              kind: 'READ',
              file: relPath,
              startLine,
              endLine,
              enclosingFn,
              from,
              target,
              reason: reasonInfo.exact,
              reasonPrefix: reasonInfo.prefix,
              isTemplateReason: reasonInfo.isTemplate,
              exactKey,
              fallbackKey: `READ_FB|${from}|${target}`,
            });
          } else if (normalized === 'emit') {
            const from = extractStringInfo(readObjectProp(firstArg, 'from'), checker).exact || '*';
            const event = extractStringInfo(readObjectProp(firstArg, 'event'), checker).exact || '*';
            const mode = extractStringInfo(readObjectProp(firstArg, 'mode'), checker).exact || '*';
            const exactKey = reasonInfo.exact.length > 0 ? `EMIT|${from}|${event}|${reasonInfo.exact}` : '';
            busCalls.push({
              kind: 'EMIT',
              file: relPath,
              startLine,
              endLine,
              enclosingFn,
              from,
              target: event,
              mode,
              reason: reasonInfo.exact,
              reasonPrefix: reasonInfo.prefix,
              isTemplateReason: reasonInfo.isTemplate,
              exactKey,
              fallbackKey: `EMIT_FB|${from}|${event}`,
            });
          } else if (normalized === 'on') {
            const mod = extractStringInfo(readObjectProp(firstArg, 'module'), checker).exact || '*';
            const event = extractStringInfo(readObjectProp(firstArg, 'event'), checker).exact || '*';
            const handlerName = extractStringInfo(readObjectProp(firstArg, 'handlerName'), checker).exact || '*';
            const target = `${event}#${handlerName}`;
            const exactKey = reasonInfo.exact.length > 0 ? `ON|${mod}|${target}|${reasonInfo.exact}` : '';
            busCalls.push({
              kind: 'ON',
              file: relPath,
              startLine,
              endLine,
              enclosingFn,
              from: mod,
              target,
              reason: reasonInfo.exact,
              reasonPrefix: reasonInfo.prefix,
              isTemplateReason: reasonInfo.isTemplate,
              exactKey,
              fallbackKey: `ON_FB|${mod}|${target}`,
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return { file: relPath, totalLines, symbols, busCalls };
}

/**
 * 为静态 Bus 调用生成定宽对齐的预计算列字符串（42 列路径 + 40 列调用链 + 40 列中文理由标签）。
 */
function buildPreformattedColumns(site: AstBusCallSite, loc: string): string {
  if (site.kind === 'ENTRY' || site.exactKey.length === 0) return '';
  if (site.from.includes('*') || site.target.includes('*')) return '';
  if (site.kind === 'EMIT' && (site.mode === undefined || site.mode.includes('*'))) return '';

  let headText = site.from;
  if (site.kind === 'CALL' || site.kind === 'READ') {
    headText = `${site.from} -> ${site.target}`;
  } else if (site.kind === 'EMIT') {
    headText = `${site.from} -> ${site.target} [${site.mode ?? ''}]`;
  } else if (site.kind === 'ON') {
    const hashIdx = site.target.indexOf('#');
    const handlerName = hashIdx >= 0 ? site.target.slice(hashIdx + 1) : site.target;
    headText = `${site.from}.${handlerName}`;
  }
  const locCol = padDisplayWidth(loc, LOC_COLUMN_WIDTH);
  const headCol = padDisplayWidth(headText, HEAD_COLUMN_WIDTH);
  const reasonCol = formatReasonColumn(site.reason);
  return `${locCol} ${headCol} | ${reasonCol}`;
}

/**
 * 将较长字符串按安全行宽折行拼接为合法 JS 表达式，确保每行严格 <= 120 字符。
 */
function formatJsStringExpr(value: string, indent: string): string {
  const escaped = JSON.stringify(value);
  if (indent.length + escaped.length <= 112) {
    return escaped;
  }
  const chunkSize = 55;
  const chunks: string[] = [];
  for (let i = 0; i < value.length; i += chunkSize) {
    chunks.push(JSON.stringify(value.slice(i, i + chunkSize)));
  }
  return chunks.join(`\n${indent}  + `);
}

/**
 * 优先在 ` | ` 分隔处拆分预计算定宽列，兼顾高压缩行数与单行 <= 120 字符约束。
 */
function formatPreformattedColsExpr(cols: string, indent: string): string {
  const barIdx = cols.indexOf(' | ');
  if (barIdx > 0) {
    const headPart = cols.slice(0, barIdx + 3);
    const tailPart = cols.slice(barIdx + 3);
    const firstJson = JSON.stringify(headPart);
    const secondJson = JSON.stringify(tailPart);
    if (indent.length + firstJson.length <= 114 && indent.length + 4 + secondJson.length <= 114) {
      return `${firstJson}\n${indent}  + ${secondJson}`;
    }
  }
  return formatJsStringExpr(cols, indent);
}

/**
 * 将单条分片条目格式化为满足 ESLint 行宽限制的 JS 数组文本行列表。
 */
function formatShardEntryLines(entry: ShardEntry): string[] {
  const key = entry[0];
  const loc = entry[1];
  const cols = entry[2];
  if (cols === undefined || cols.length === 0) {
    const oneLine = `  [${JSON.stringify(key)}, ${JSON.stringify(loc)}],`;
    if (oneLine.length <= 118) return [oneLine];

    return [
      '  [',
      `    ${formatJsStringExpr(key, '    ')},`,
      `    ${JSON.stringify(loc)},`,
      '  ],',
    ];
  }

  const headPrefix = `  [${JSON.stringify(key)}, ${JSON.stringify(loc)},`;
  if (headPrefix.length <= 118) {
    const colsExpr = formatPreformattedColsExpr(cols, '    ');
    const colsLines = colsExpr.split('\n');
    const lastIdx = colsLines.length - 1;
    colsLines[lastIdx] = `${colsLines[lastIdx] ?? ''}],`;
    return [headPrefix, ...colsLines.map((l, idx) => (idx === 0 ? `    ${l}` : l))];
  }

  const colsExpr = formatPreformattedColsExpr(cols, '    ');
  return [
    '  [',
    `    ${formatJsStringExpr(key, '    ')},`,
    `    ${JSON.stringify(loc)},`,
    `    ${colsExpr},`,
    '  ],',
  ];
}

/**
 * 生成单个纯数据分片文件（满足 @ts-check + 零三元 + 每行 <= 120 字符 + 总行 <= 520 行）。
 */
function renderShardFile(shardIndex: number, entryLineBlocks: readonly (readonly string[])[]): string {
  const lines: string[] = [
    '// @ts-check',
    '/**',
    ` * 积木 AI Bus 静态源码定位数据分片 #${String(shardIndex)}（由 srcTools/Gen_Ast_CallMap.ts 自动生成）。`,
    ' * 1. 本文件仅含静态定位与预计算定宽列纯数据，零 AST 解析与运行期算宽开销；',
    ' * 2. 请勿手工修改行号；每次重构源码后运行 `npm run ast:gen` 自动校准。',
    ' */',
    '',
    '/** 静态调用键 -> [loc] 或 [loc, 预计算定宽列] 元组数组 */',
    '/** @type {readonly (readonly [string, string] | readonly [string, string, string])[]} */',
    `export const STATIC_CALL_SHARD_${String(shardIndex)} = [`,
  ];

  for (const block of entryLineBlocks) {
    lines.push(...block);
  }
  lines.push('];');
  lines.push('');
  return lines.join('\n');
}

/**
 * 生成主查表入口 src/trace/callmap/StaticCallMap.js（O(1) 精确查表 + 预格式化定宽列直出，零 Error.stack）。
 */
function renderMainLookupFile(
  shardCount: number,
  prefixEntries: readonly (readonly [string, string])[],
): string {
  const imports: string[] = [];
  const shardSpreads: string[] = [];
  for (let i = 1; i <= shardCount; i += 1) {
    imports.push(`import { STATIC_CALL_SHARD_${String(i)} } from './StaticCallMapShard${String(i)}.js';`);
    shardSpreads.push(`  ...STATIC_CALL_SHARD_${String(i)},`);
  }

  const prefixLines: string[] = [];
  for (const [prefKey, loc] of prefixEntries) {
    const oneLine = `  [${JSON.stringify(prefKey)}, ${JSON.stringify(loc)}],`;
    if (oneLine.length <= 118) {
      prefixLines.push(oneLine);
    } else {
      prefixLines.push('  [');
      prefixLines.push(`    ${formatJsStringExpr(prefKey, '    ')},`);
      prefixLines.push(`    ${JSON.stringify(loc)},`);
      prefixLines.push('  ],');
    }
  }

  return [
    '// @ts-check',
    '/**',
    ' * 积木 AI Bus 零堆栈 O(1) 静态源码定位与预计算定宽列查表器（由 srcTools/Gen_Ast_CallMap.ts 自动生成）。',
    ' * 1. 核心职责：按调用特征键从预生成静态映射表 O(1) 返回相对 src/ 行号及 42+40+40 预对齐前缀列；',
    ' * 2. 编译无损：完全不依赖运行期 new Error().stack 与 import.meta.url，单文件 .exe 编译后零行号漂移；',
    ' * 3. 核心导出：resolveBusCallSite / resolveBusCallLocation / resolveEntryLocation / getStaticCallMapSize。',
    ' */',
    ...imports,
    '',
    '/** @typedef {{ readonly loc: string, readonly cols: string }} StaticCallSite */',
    '',
    '/** 全仓静态调用定位与预对齐列 O(1) 哈希索引表 @type {Map<string, StaticCallSite>} */',
    'const STATIC_CALL_INDEX = new Map();',
    'for (const entry of [',
    ...shardSpreads,
    ']) {',
    "  let cols = '';",
    '  if (entry[2] !== undefined) {',
    '    cols = entry[2];',
    '  }',
    '  STATIC_CALL_INDEX.set(entry[0], { loc: entry[1], cols });',
    '}',
    '',
    '/** 模板字面量理由的前缀匹配表 @type {readonly (readonly [string, string])[]} */',
    'const STATIC_PREFIX_LIST = [',
    ...prefixLines,
    '];',
    '',
    '/**',
    ' * 返回静态映射表当前收录的总键数量（供自检与健康核验使用）。',
    ' * @returns {number} 静态定位键总数。',
    ' */',
    'export function getStaticCallMapSize() {',
    '  return STATIC_CALL_INDEX.size;',
    '}',
    '',
    '/**',
    ' * 根据入站入口唯一标识（如 POST /api/message/async）O(1) 查出真实相对 src/ 文件与行号。',
    ' * 调用方：由 ch_web_api/SessionRoutes.js、WorkspaceRoutes.js、HttpTrace.js 与 ch_feishu/Index.js 调用。',
    ' * @param {string} entryKey 入站入口标识串。',
    ' * @returns {string} 相对 src/ 的源码路径:行号（永不包含宿主机绝对路径）。',
    ' */',
    'export function resolveEntryLocation(entryKey) {',
    '  const hit = STATIC_CALL_INDEX.get(`ENTRY|${entryKey}`);',
    '  if (hit !== undefined) return hit.loc;',
    '',
    '  return `entry:${entryKey}:0`;',
    '}',
    '',
    '/**',
    ' * 根据 Bus 调用元数据 O(1) 静态查表解析源码相对路径:行号及预计算定宽对齐列（零 Error.stack 与算宽开销）。',
    ' * 调用方：由 src/Bus.ts 经 Tracer 统一门面调用。',
    ' * @param {{',
    " *   readonly kind: 'MOUNT' | 'CALL' | 'READ' | 'EMIT' | 'ON',",
    ' *   readonly from: string,',
    ' *   readonly target: string,',
    ' *   readonly reason: string,',
    ' * }} input 本次总线调用类别、调用方、目标与中文业务理由。',
    ' * @returns {StaticCallSite} 源码定位与可选预计算定宽列前缀（动态调用 cols 为空串）。',
    ' */',
    'export function resolveBusCallSite(input) {',
    "  if (input.kind === 'MOUNT') {",
    '    const mountExact = STATIC_CALL_INDEX.get(`MOUNT|${input.from}|${input.reason}`);',
    '    if (mountExact !== undefined) return mountExact;',
    '',
    '    const mountFallback = STATIC_CALL_INDEX.get(`MOUNT_FB|${input.target}`);',
    '    if (mountFallback !== undefined) return mountFallback;',
    '',
    "    return { loc: `${input.from}:0`, cols: '' };",
    '  }',
    '',
    '  // 1. 优先命中 (kind, from, target, reason) 全字段精确静态键（O(1) 返回 loc 与预计算定宽列）。',
    '  const exactKey = `${input.kind}|${input.from}|${input.target}|${input.reason}`;',
    '  const exactHit = STATIC_CALL_INDEX.get(exactKey);',
    '  if (exactHit !== undefined) return exactHit;',
    '',
    '  // 2. 命中动态模板字面量理由的前缀匹配（例如带变量的 reason）。',
    '  const prefixHead = `${input.kind}|${input.from}|${input.target}|`;',
    '  for (const pair of STATIC_PREFIX_LIST) {',
    '    const prefKey = pair[0];',
    '    if (prefKey.startsWith(prefixHead) && exactKey.startsWith(prefKey)) {',
    "      return { loc: pair[1], cols: '' };",
    '    }',
    '  }',
    '',
    '  // 3. 回退到 (kind, from, target) 模块级主调用点。',
    '  const fbHit = STATIC_CALL_INDEX.get(`${input.kind}_FB|${input.from}|${input.target}`);',
    '  if (fbHit !== undefined) return fbHit;',
    '',
    "  return { loc: `${input.from}:0`, cols: '' };",
    '}',
    '',
    '/**',
    ' * 根据 Bus 调用元数据 O(1) 静态查表解析真实源码相对路径与行号（兼容仅需 loc 的调用点）。',
    ' * @param {{',
    " *   readonly kind: 'MOUNT' | 'CALL' | 'READ' | 'EMIT' | 'ON',",
    ' *   readonly from: string,',
    ' *   readonly target: string,',
    ' *   readonly reason: string,',
    ' * }} input 本次总线调用类别、调用方、目标与中文业务理由。',
    ' * @returns {string} 相对 src/ 的源码文件:行号。',
    ' */',
    'export function resolveBusCallLocation(input) {',
    '  return resolveBusCallSite(input).loc;',
    '}',
    '',
  ].join('\n');
}

/**
 * 清理旧的 StaticCallMap*.js（同时清理 src/trace/callmap/ 与旧遗留目录 src/utils/）。
 */
function cleanOldCallMapFiles(): void {
  fs.mkdirSync(CALLMAP_DIR, { recursive: true });
  for (const name of fs.readdirSync(CALLMAP_DIR)) {
    if (/^StaticCallMap(?:Shard\d+)?\.js$/u.test(name)) {
      fs.unlinkSync(path.join(CALLMAP_DIR, name));
    }
  }
  const legacyUtilsDir = path.join(SRC_ROOT, 'utils');
  if (fs.existsSync(legacyUtilsDir)) {
    for (const name of fs.readdirSync(legacyUtilsDir)) {
      if (/^StaticCallMap(?:Shard\d+)?\.js$/u.test(name)) {
        fs.unlinkSync(path.join(legacyUtilsDir, name));
      }
    }
  }
}

/**
 * 执行 AST 静态扫描、写出静态查表分片文件与 JSON 导读模板。
 */
function main(): void {
  const program = createSrcProgram();
  const checker = program.getTypeChecker();

  const fileTemplates: AstFileTemplate[] = [];
  const exactMap = new Map<string, readonly [string, string]>();
  const fallbackMap = new Map<string, string>();
  const prefixMap = new Map<string, string>();
  const collisions: Array<{ readonly key: string; readonly first: string; readonly second: string }> = [];

  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile) continue;
    const abs = path.resolve(sf.fileName);
    if (!abs.startsWith(SRC_ROOT + path.sep)) continue;
    const relPath = toRelSrcPath(abs);
    if (relPath.startsWith('trace/callmap/StaticCallMap')) continue;

    const tpl = analyzeSourceFile(sf, checker);
    fileTemplates.push(tpl);

    for (const site of tpl.busCalls) {
      const loc = `${site.file}:${String(site.startLine)}`;
      if (site.exactKey.length > 0) {
        const existing = exactMap.get(site.exactKey);
        if (existing !== undefined && existing[0] !== loc) {
          collisions.push({ key: site.exactKey, first: existing[0], second: loc });
        } else {
          const cols = buildPreformattedColumns(site, loc);
          exactMap.set(site.exactKey, [loc, cols]);
        }
      }
      if (site.isTemplateReason && site.reasonPrefix.length > 0 && site.kind !== 'MOUNT' && site.kind !== 'ENTRY') {
        const prefKey = `${site.kind}|${site.from}|${site.target}|${site.reasonPrefix}`;
        if (!prefixMap.has(prefKey)) {
          prefixMap.set(prefKey, loc);
        }
      }
      if (site.fallbackKey.length > 0 && !fallbackMap.has(site.fallbackKey)) {
        fallbackMap.set(site.fallbackKey, loc);
      }
    }
  }

  fileTemplates.sort((a, b) => a.file.localeCompare(b.file));

  // 合并精确键（含预计算列）与回退键并按字典序排序，稳定输出分片。
  const allStaticEntries: ShardEntry[] = [];
  for (const [k, [loc, cols]] of exactMap.entries()) {
    allStaticEntries.push(cols.length > 0 ? [k, loc, cols] : [k, loc]);
  }
  for (const [k, loc] of fallbackMap.entries()) {
    if (!exactMap.has(k)) allStaticEntries.push([k, loc]);
  }
  allStaticEntries.sort((a, b) => a[0].localeCompare(b[0]));

  const prefixEntries = [...prefixMap.entries()].sort((a, b) => b[0].length - a[0].length);

  cleanOldCallMapFiles();
  const formattedBlocks = allStaticEntries.map((entry) => formatShardEntryLines(entry));
  const shardGroups: Array<Array<readonly string[]>> = [];
  let currentGroup: Array<readonly string[]> = [];
  let currentLines = 14;
  for (const block of formattedBlocks) {
    if (currentGroup.length > 0 && currentLines + block.length > MAX_LINES_PER_SHARD) {
      shardGroups.push(currentGroup);
      currentGroup = [];
      currentLines = 14;
    }
    currentGroup.push(block);
    currentLines += block.length;
  }
  if (currentGroup.length > 0) shardGroups.push(currentGroup);
  if (shardGroups.length === 0) shardGroups.push([]);

  let shardCount = 0;
  for (const group of shardGroups) {
    shardCount += 1;
    const shardPath = path.join(CALLMAP_DIR, `StaticCallMapShard${String(shardCount)}.js`);
    fs.writeFileSync(shardPath, renderShardFile(shardCount, group), 'utf8');
  }
  fs.writeFileSync(path.join(CALLMAP_DIR, 'StaticCallMap.js'), renderMainLookupFile(shardCount, prefixEntries), 'utf8');

  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const totalBusCalls = fileTemplates.reduce((acc, item) => acc + item.busCalls.length, 0);
  const totalSymbols = fileTemplates.reduce((acc, item) => acc + item.symbols.length, 0);
  const preformattedCount = allStaticEntries.filter((e) => e[2] !== undefined && e[2].length > 0).length;
  const templatesPath = path.join(OUTPUT_DIR, 'ast_templates.json');
  fs.writeFileSync(
    templatesPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        summary: {
          files: fileTemplates.length,
          symbols: totalSymbols,
          busCalls: totalBusCalls,
          staticKeys: allStaticEntries.length,
          preformattedKeys: preformattedCount,
          prefixKeys: prefixEntries.length,
          shards: shardCount,
          exactCollisions: collisions.length,
        },
        collisions,
        files: fileTemplates,
      },
      null,
      2,
    ),
    'utf8',
  );

  console.log(
    `[Gen_Ast_CallMap] files=${String(fileTemplates.length)} | symbols=${String(totalSymbols)}` +
      ` | busCalls=${String(totalBusCalls)} | staticKeys=${String(allStaticEntries.length)}` +
      ` | preformatted=${String(preformattedCount)} | shards=${String(shardCount)}` +
      ` | exactCollisions=${String(collisions.length)}`,
  );
  if (collisions.length > 0) {
    for (const col of collisions.slice(0, 15)) {
      console.log(`  [collision] ${col.key} -> ${col.first} vs ${col.second}`);
    }
  }
}

if (import.meta.main) {
  main();
}
