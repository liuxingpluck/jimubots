/**
 * 非业务 AST 审计工具：全仓扫描 src/ 中仅被调用 0 次或 1 次的函数（跨文件导出 & 核心文件内部碎片函数）。
 * 归属：f:\aidata\source\jimubots\srcTools\（严禁放入 src/ 业务目录）。
 * 输出：srcTools/output/single_caller_report.json
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';

/** 仓库根目录与源码根目录。 */
const REPO_ROOT = path.resolve(import.meta.dir, '..');
const SRC_ROOT = path.join(REPO_ROOT, 'src');
const OUTPUT_DIR = path.join(import.meta.dir, 'output');

/** 单次引用位置记录。 */
interface RefSite {
  readonly file: string;
  readonly line: number;
}

/** 候选内联/清理函数条目。 */
interface FunctionAuditEntry {
  readonly file: string;
  readonly name: string;
  readonly exported: boolean;
  readonly startLine: number;
  readonly endLine: number;
  readonly lineCount: number;
  readonly callerCount: number;
  readonly callers: readonly RefSite[];
}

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
 * 获取节点相对 src/ 的正斜杠路径。
 */
function toRelSrcPath(filePath: string): string {
  return path.relative(SRC_ROOT, path.resolve(filePath)).split(path.sep).join('/');
}

/**
 * 判断函数声明是否带 export 修饰符。
 */
function isExportedDecl(node: ts.FunctionDeclaration): boolean {
  if (node.modifiers === undefined) return false;
  return node.modifiers.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword);
}

/**
 * 判断是否属于框架约定保留的入口函数（不作为跨文件碎片误报）。
 */
function isExemptEntryFunction(relPath: string, fnName: string): boolean {
  if (relPath.startsWith('trace/callmap/StaticCallMap')) return true;
  if (relPath === 'Main.js' && (fnName === 'createApp' || fnName === 'runApp')) return true;
  if (relPath === 'Serve.js' && fnName === 'runServe') return true;
  if (/^register[A-Z]/u.test(fnName) || fnName === 'mountAllPlugins') return true;
  return false;
}

/**
 * 扫描全部源码中的函数声明与全仓引用点并写出 JSON 审计报告。
 */
function main(): void {
  const program = createSrcProgram();
  const checker = program.getTypeChecker();

  /** 键：symbol 对象 -> 声明元信息与引用集合。 */
  const tracked = new Map<
    ts.Symbol,
    {
      readonly file: string;
      readonly name: string;
      readonly exported: boolean;
      readonly startLine: number;
      readonly endLine: number;
      readonly declNode: ts.Identifier;
      readonly refs: RefSite[];
      readonly seenKeys: Set<string>;
    }
  >();

  const srcFiles: ts.SourceFile[] = [];
  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile) continue;
    const abs = path.resolve(sf.fileName);
    if (!abs.startsWith(SRC_ROOT + path.sep)) continue;
    srcFiles.push(sf);
  }

  // 1. 收集所有顶层函数声明。
  for (const sf of srcFiles) {
    const relPath = toRelSrcPath(sf.fileName);
    for (const stmt of sf.statements) {
      if (!ts.isFunctionDeclaration(stmt) || stmt.name === undefined) continue;
      const fnName = stmt.name.text;
      if (isExemptEntryFunction(relPath, fnName)) continue;

      const sym = checker.getSymbolAtLocation(stmt.name);
      if (sym === undefined) continue;

      const startLine = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
      const endLine = sf.getLineAndCharacterOfPosition(stmt.getEnd()).line + 1;
      tracked.set(sym, {
        file: relPath,
        name: fnName,
        exported: isExportedDecl(stmt),
        startLine,
        endLine,
        declNode: stmt.name,
        refs: [],
        seenKeys: new Set<string>(),
      });
    }
  }

  // 2. 全仓扫描所有标识符引用（自动穿透 import/re-export 别名，排除声明自身与透传 export）。
  for (const sf of srcFiles) {
    const relPath = toRelSrcPath(sf.fileName);
    function visit(node: ts.Node): void {
      if (ts.isIdentifier(node)) {
        const parent = node.parent;
        const isImportOrExport =
          ts.isImportSpecifier(parent) ||
          ts.isExportSpecifier(parent) ||
          ts.isImportClause(parent) ||
          ts.isNamespaceImport(parent);

        if (!isImportOrExport) {
          let sym = checker.getSymbolAtLocation(node);
          if (sym !== undefined && (sym.flags & ts.SymbolFlags.Alias) !== 0) {
            try {
              sym = checker.getAliasedSymbol(sym);
            } catch {
              // 忽略无法解析的别名
            }
          }
          if (sym !== undefined) {
            const entry = tracked.get(sym);
            if (entry !== undefined && node !== entry.declNode) {
              const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
              const siteKey = `${relPath}:${String(line)}`;
              if (!entry.seenKeys.has(siteKey)) {
                entry.seenKeys.add(siteKey);
                entry.refs.push({ file: relPath, line });
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(sf);
  }

  const zeroCallers: FunctionAuditEntry[] = [];
  const singleCrossFile: FunctionAuditEntry[] = [];
  const singleSameFile: FunctionAuditEntry[] = [];

  for (const entry of tracked.values()) {
    const record: FunctionAuditEntry = {
      file: entry.file,
      name: entry.name,
      exported: entry.exported,
      startLine: entry.startLine,
      endLine: entry.endLine,
      lineCount: entry.endLine - entry.startLine + 1,
      callerCount: entry.refs.length,
      callers: entry.refs,
    };

    if (entry.refs.length === 0) {
      zeroCallers.push(record);
      continue;
    }
    if (entry.refs.length === 1) {
      const onlyCaller = entry.refs[0];
      if (entry.exported && onlyCaller !== undefined && onlyCaller.file !== entry.file) {
        singleCrossFile.push(record);
      } else {
        singleSameFile.push(record);
      }
    }
  }

  const sortByFile = (a: FunctionAuditEntry, b: FunctionAuditEntry): number =>
    a.file.localeCompare(b.file) || a.startLine - b.startLine;

  zeroCallers.sort(sortByFile);
  singleCrossFile.sort(sortByFile);
  singleSameFile.sort(sortByFile);

  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const reportPath = path.join(OUTPUT_DIR, 'single_caller_report.json');
  fs.writeFileSync(
    reportPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        summary: {
          trackedFunctions: tracked.size,
          zeroCallers: zeroCallers.length,
          singleCrossFile: singleCrossFile.length,
          singleSameFile: singleSameFile.length,
        },
        zeroCallers,
        singleCrossFile,
        singleSameFile,
      },
      null,
      2,
    ),
    'utf8',
  );

  console.log(
    `[Audit_SingleCaller_Fns] tracked=${String(tracked.size)} | zero=${String(zeroCallers.length)}` +
      ` | singleCrossFile=${String(singleCrossFile.length)} | singleSameFile=${String(singleSameFile.length)}`,
  );
  console.log(`  report -> ${path.relative(REPO_ROOT, reportPath)}`);
  console.log('\n--- Top singleCrossFile candidates ---');
  for (const item of singleCrossFile.slice(0, 35)) {
    const caller = item.callers[0];
    console.log(
      `  ${item.file}:${String(item.startLine)}-${String(item.endLine)} (${String(item.lineCount)}L) ${item.name}` +
        `  <-- ONLY ${caller?.file ?? '?'}:${String(caller?.line ?? 0)}`,
    );
  }
}

if (import.meta.main) {
  main();
}
