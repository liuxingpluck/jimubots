/**
 * 非业务 AST 重构工具：将全仓 Bus 外部公开方法统一迁移为 Go 风格首字母大写（PascalCase）。
 * 归属：f:\aidata\source\jimubots\srcTools\（严禁放入 src/ 业务目录）。
 * 用法：bun srcTools/AstBusCodemod.ts [--dry-run]
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';

/** 仓库根目录绝对路径。 */
const REPO_ROOT = path.resolve(import.meta.dir, '..');

/** 源码根目录绝对路径。 */
const SRC_ROOT = path.join(REPO_ROOT, 'src');

/** 12 个 Bus 外部公开方法小写 -> 首字母大写映射表（内部方法保持小写不变）。 */
export const BUS_PUBLIC_METHOD_MAP: Readonly<Record<string, string>> = {
  registerManifest: 'RegisterManifest',
  setTraceSink: 'SetTraceSink',
  mount: 'Mount',
  callFn: 'CallFn',
  readVal: 'ReadVal',
  emit: 'Emit',
  on: 'On',
  runWithScope: 'RunWithScope',
  runTraceEntry: 'RunTraceEntry',
  emitCustomLine: 'EmitCustomLine',
  writeDirectLine: 'WriteDirectLine',
  runSilent: 'RunSilent',
};

/** 单个源码偏移替换项。 */
interface TextReplacement {
  readonly start: number;
  readonly end: number;
  readonly oldName: string;
  readonly newName: string;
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
 * 判定属性访问左侧表达式是否为 Bus 实例（优先使用 TS TypeChecker 精确类型判定）。
 */
function isBusReceiver(expr: ts.Expression, checker: ts.TypeChecker): boolean {
  const type = checker.getTypeAtLocation(expr);
  const symbolName = type.getSymbol()?.getName();
  if (symbolName === 'Bus') return true;

  if (type.isUnion()) {
    for (const part of type.types) {
      if (part.getSymbol()?.getName() === 'Bus') return true;
    }
  }

  const typeText = checker.typeToString(type);
  if (typeText === 'Bus' || typeText.endsWith('.Bus')) return true;

  // 兜底：若 JS 文件中某变量类型退化为 any，仅匹配显式 bus 命名且绝不误伤 ctx / tracer / req / ws 等对象。
  if ((type.flags & ts.TypeFlags.Any) !== 0) {
    const rawText = expr.getText().trim();
    if (rawText === 'bus' || rawText === 'probeBus' || rawText.endsWith('.bus')) {
      return true;
    }
  }
  return false;
}

/**
 * 在单个 SourceFile 内收集全部需要首字母大写的 Bus 方法声明与调用点替换项。
 */
function collectFileReplacements(sf: ts.SourceFile, checker: ts.TypeChecker): TextReplacement[] {
  const edits: TextReplacement[] = [];
  const relPath = path.relative(SRC_ROOT, sf.fileName).split(path.sep).join('/');
  const isBusFile = relPath === 'Bus.ts';

  function visit(node: ts.Node, insideBusClass: boolean): void {
    let nextInsideBus = insideBusClass;
    if (isBusFile && ts.isClassDeclaration(node) && node.name?.text === 'Bus') {
      nextInsideBus = true;
    }

    if (nextInsideBus && ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) {
      const mapped = BUS_PUBLIC_METHOD_MAP[node.name.text];
      if (mapped !== undefined) {
        edits.push({
          start: node.name.getStart(sf),
          end: node.name.getEnd(),
          oldName: node.name.text,
          newName: mapped,
        });
      }
    }

    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) {
      const mapped = BUS_PUBLIC_METHOD_MAP[node.name.text];
      if (mapped !== undefined) {
        const isSelfBusCall = nextInsideBus && node.expression.kind === ts.SyntaxKind.ThisKeyword;
        if (isSelfBusCall || isBusReceiver(node.expression, checker)) {
          edits.push({
            start: node.name.getStart(sf),
            end: node.name.getEnd(),
            oldName: node.name.text,
            newName: mapped,
          });
        }
      }
    }

    ts.forEachChild(node, (child) => visit(child, nextInsideBus));
  }

  visit(sf, false);
  return edits;
}

/**
 * 执行全仓 Bus 外部公开方法首字母大写迁移。
 */
function main(): void {
  const dryRun = process.argv.includes('--dry-run');
  const program = createSrcProgram();
  const checker = program.getTypeChecker();

  let totalFiles = 0;
  let totalEdits = 0;
  const countsByMethod = new Map<string, number>();

  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile) continue;
    const normalizedFile = path.resolve(sf.fileName);
    if (!normalizedFile.startsWith(SRC_ROOT + path.sep)) continue;

    const edits = collectFileReplacements(sf, checker);
    if (edits.length === 0) continue;

    // 按偏移降序去重替换，100% 保留原有注释与排版。
    const sorted = [...edits].sort((a, b) => b.start - a.start);
    let content = fs.readFileSync(normalizedFile, 'utf8');
    let lastStart = Number.MAX_SAFE_INTEGER;
    let applied = 0;
    for (const edit of sorted) {
      if (edit.end > lastStart) continue;
      content = `${content.slice(0, edit.start)}${edit.newName}${content.slice(edit.end)}`;
      lastStart = edit.start;
      applied += 1;
      countsByMethod.set(edit.newName, (countsByMethod.get(edit.newName) ?? 0) + 1);
    }

    if (!dryRun && applied > 0) {
      fs.writeFileSync(normalizedFile, content, 'utf8');
    }
    totalFiles += 1;
    totalEdits += applied;
  }

  const modeTag = dryRun ? 'DRY-RUN' : 'APPLIED';
  console.log(`[AstBusCodemod] ${modeTag} | files=${String(totalFiles)} | edits=${String(totalEdits)}`);
  for (const [methodName, count] of [...countsByMethod.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  - Bus.${methodName}: ${String(count)}`);
  }
}

if (import.meta.main) {
  main();
}
