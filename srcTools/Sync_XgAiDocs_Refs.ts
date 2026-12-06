/**
 * 非业务 AST 导读同步工具：
 * 1. 读取 srcTools/output/ast_templates.json 中的全仓精确符号起止行号与调用点；
 * 2. 自动将 ast_templates.json 同步至 F:\aidata\source\XGAIdocs\src\data\ast_templates.json；
 * 3. 自动校准 XGAIdocs 12 个章节中的 Bus 外部大写方法名与精确符号行号区间，并输出差异报告。
 * 归属：f:\aidata\source\jimubots\srcTools\（严禁放入 src/ 业务目录）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AstFileTemplate, AstSymbolInfo } from './Gen_Ast_CallMap.ts';

/** 路径常量。 */
const REPO_ROOT = path.resolve(import.meta.dir, '..');
const TEMPLATES_JSON = path.join(import.meta.dir, 'output', 'ast_templates.json');
const XGAIDOCS_ROOT = path.resolve(REPO_ROOT, '..', 'XGAIdocs');
const XGAIDOCS_CHAPTERS_DIR = path.join(XGAIDOCS_ROOT, 'src', 'chapters');
const XGAIDOCS_DATA_JSON = path.join(XGAIDOCS_ROOT, 'src', 'data', 'ast_templates.json');

/** JSON 模板文件结构。 */
interface AstTemplatesDoc {
  readonly generatedAt: string;
  readonly summary: Record<string, number>;
  readonly files: readonly AstFileTemplate[];
}

/** Bus 与 Tracer 外部方法小写 -> 大写及迁移路径正则替换表（用于同步 XGAIdocs 章节文案）。 */
const BUS_DOC_RENAMES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bbus\.mount\b/gu, 'bus.Mount'],
  [/\bBus\.mount\b/gu, 'Bus.Mount'],
  [/\bbus\.callFn\b/gu, 'bus.CallFn'],
  [/\bBus\.callFn\b/gu, 'Bus.CallFn'],
  [/\bbus\.readVal\b/gu, 'bus.ReadVal'],
  [/\bBus\.readVal\b/gu, 'Bus.ReadVal'],
  [/\bbus\.emit\b/gu, 'bus.Emit'],
  [/\bBus\.emit\b/gu, 'Bus.Emit'],
  [/\bbus\.on\b/gu, 'bus.On'],
  [/\bBus\.on\b/gu, 'Bus.On'],
  [/\bbus\.registerManifest\b/gu, 'bus.RegisterManifest'],
  [/\bBus\.registerManifest\b/gu, 'Bus.RegisterManifest'],
  [/\bbus\.setTraceSink\b/gu, 'bus.SetTraceSink'],
  [/\bBus\.setTraceSink\b/gu, 'Bus.SetTraceSink'],
  [/\bbus\.runWithScope\b/gu, 'bus.RunWithScope'],
  [/\bBus\.runWithScope\b/gu, 'Bus.RunWithScope'],
  [/\bbus\.runTraceEntry\b/gu, 'bus.RunTraceEntry'],
  [/\bBus\.runTraceEntry\b/gu, 'Bus.RunTraceEntry'],
  [/\bbus\.emitCustomLine\b/gu, 'bus.EmitCustomLine'],
  [/\bBus\.emitCustomLine\b/gu, 'Bus.EmitCustomLine'],
  [/\bbus\.writeDirectLine\b/gu, 'bus.WriteDirectLine'],
  [/\bBus\.writeDirectLine\b/gu, 'Bus.WriteDirectLine'],
  [/\bbus\.runSilent\b/gu, 'bus.RunSilent'],
  [/\bBus\.runSilent\b/gu, 'Bus.RunSilent'],
  [/\bBusTraceController\b/gu, 'Tracer'],
  [/src\/BusTraceHelper\.ts\b/gu, 'src/trace/Tracer.ts'],
  [/src\/Sessions\.js\b/gu, 'src/sessions/Sessions.js'],
  [/src\/SessionLoopHelper\.js\b/gu, 'src/sessions/LoopHelper.js'],
  [/src\/SessionStateHelper\.js\b/gu, 'src/sessions/StateHelper.js'],
  [/src\/SessionTurnHelper\.js\b/gu, 'src/sessions/TurnHelper.js'],
  [/src\/utils\/SessionTraceSink\.js\b/gu, 'src/sessions/SessionTraceSink.js'],
  [/src\/utils\/TraceFormat\.js\b/gu, 'src/trace/TraceFormat.js'],
  [/src\/utils\/TraceSummary\.js\b/gu, 'src/trace/TraceSummary.js'],
  [/src\/utils\/TracePayloadStore\.js\b/gu, 'src/trace/TracePayloadStore.js'],
  [/src\/utils\/TraceStepBuilder\.js\b/gu, 'src/trace/TraceStepBuilder.js'],
  [/src\/utils\/StaticCallMap\.js\b/gu, 'src/trace/callmap/StaticCallMap.js'],
  [/src\/Check_App\.ts\b/gu, 'srcChecks/Check_App.ts'],
  [/src\/CheckAttachmentProbes\.js\b/gu, 'srcChecks/CheckAttachmentProbes.js'],
  [/src\/CheckVgrProbes\.js\b/gu, 'srcChecks/CheckVgrProbes.js'],
  [/src\/checks\//gu, 'srcChecks/'],
];

/**
 * 构建 `src/<relFile>` -> `symbolName` -> `AstSymbolInfo` 查找表。
 */
function buildSymbolIndex(doc: AstTemplatesDoc): Map<string, Map<string, AstSymbolInfo>> {
  const index = new Map<string, Map<string, AstSymbolInfo>>();
  for (const fileEntry of doc.files) {
    const key = `src/${fileEntry.file}`;
    const map = new Map<string, AstSymbolInfo>();
    for (const sym of fileEntry.symbols) {
      map.set(sym.name, sym);
      const shortName = sym.name.includes('.') ? sym.name.split('.').pop() : sym.name;
      if (shortName !== undefined && !map.has(shortName)) {
        map.set(shortName, sym);
      }
    }
    index.set(key, map);
  }
  return index;
}

/**
 * 从 FunctionCard 的 name 字段提取核心符号名（如 `bus.Mount(params)` -> `Mount`）。
 */
function extractTargetSymbolName(cardName: string): string {
  const cleaned = cardName.replace(/\(.*$/u, '').trim();
  const parts = cleaned.split(/[.\s:/]+/u).filter((p) => p.length > 0);
  const last = parts[parts.length - 1];
  return last ?? '';
}

/**
 * 同步 XGAIdocs JSON 模板与章节代码引用。
 */
function main(): void {
  if (!fs.existsSync(TEMPLATES_JSON)) {
    throw new Error('未找到 srcTools/output/ast_templates.json，请先运行 bun srcTools/Gen_Ast_CallMap.ts');
  }
  const rawDoc = JSON.parse(fs.readFileSync(TEMPLATES_JSON, 'utf8')) as AstTemplatesDoc;

  // 1. 同步 ast_templates.json 到 XGAIdocs/src/data/
  if (fs.existsSync(XGAIDOCS_ROOT)) {
    fs.mkdirSync(path.dirname(XGAIDOCS_DATA_JSON), { recursive: true });
    fs.writeFileSync(XGAIDOCS_DATA_JSON, JSON.stringify(rawDoc, null, 2), 'utf8');
    console.log(`[Sync_XgAiDocs_Refs] synced template JSON -> ${XGAIDOCS_DATA_JSON}`);
  } else {
    console.log('[Sync_XgAiDocs_Refs] 未检测到 sibling XGAIdocs 仓库，跳过章节同步');
    return;
  }

  const symbolIndex = buildSymbolIndex(rawDoc);
  const fileLineCounts = new Map<string, number>();
  for (const f of rawDoc.files) {
    fileLineCounts.set(`src/${f.file}`, f.totalLines);
  }

  // 2. 遍历所有章节文件，更新 Bus 外部大写命名并按 AST 符号表自动校准 FunctionCard 定义行号。
  const chapterFiles = fs
    .readdirSync(XGAIDOCS_CHAPTERS_DIR)
    .filter((name) => /^ch\d+.*\.ts$/u.test(name))
    .sort();

  let updatedFiles = 0;
  let updatedRefs = 0;
  const warnings: string[] = [];

  for (const fileName of chapterFiles) {
    const fullPath = path.join(XGAIDOCS_CHAPTERS_DIR, fileName);
    const original = fs.readFileSync(fullPath, 'utf8');
    let next = original;

    for (const [pattern, replacement] of BUS_DOC_RENAMES) {
      next = next.replace(pattern, replacement);
    }

    // 匹配 FunctionCard 块末尾的 ref（紧跟在 name: '...' 所属卡片内），按 AST 符号精确刷新 start/end 与 label。
    const lines = next.split(/\r?\n/u);
    let currentCardSymbol = '';
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? '';
      const nameMatch = /^\s*name:\s*'([^']+)'/u.exec(line);
      if (nameMatch !== null && nameMatch[1] !== undefined) {
        currentCardSymbol = extractTargetSymbolName(nameMatch[1]);
        continue;
      }

      const refMatch = /^(\s*ref:\s*\{\s*label:\s*')([^']+)('\s*,\s*file:\s*')([^']+)('\s*,\s*start:\s*)(\d+)(\s*,\s*end:\s*)(\d+)(\s*\},?)$/u.exec(
        line,
      );
      if (refMatch === null) continue;

      const prefix = refMatch[1] ?? '';
      const label = refMatch[2] ?? '';
      const mid1 = refMatch[3] ?? '';
      const fileRel = refMatch[4] ?? '';
      const mid2 = refMatch[5] ?? '';
      const oldStart = Number(refMatch[6] ?? '1');
      const mid3 = refMatch[7] ?? '';
      const oldEnd = Number(refMatch[8] ?? '1');
      const suffix = refMatch[9] ?? '';

      let maxLine = fileLineCounts.get(fileRel);
      if (maxLine === undefined && fileRel.startsWith('srcChecks/')) {
        const diskCheckPath = path.join(REPO_ROOT, fileRel);
        if (fs.existsSync(diskCheckPath)) {
          maxLine = fs.readFileSync(diskCheckPath, 'utf8').split(/\r?\n/u).length;
        }
      }
      if (maxLine === undefined) {
        warnings.push(`${fileName}:L${String(i + 1)} 引用文件不存在 -> ${fileRel}`);
        continue;
      }

      // 若是当前 FunctionCard 的定义 ref（非调用点 label），且 AST 查到同名符号，自动精确更新起止行号。
      const isCallerRef = label.includes('调用点') || label.includes('示例调用');
      const fileSyms = symbolIndex.get(fileRel);
      let newStart = oldStart;
      let newEnd = oldEnd;
      let newLabel = label;

      if (!isCallerRef && currentCardSymbol.length > 0 && fileSyms !== undefined) {
        const sym = fileSyms.get(currentCardSymbol);
        if (sym !== undefined) {
          newStart = sym.startLine;
          newEnd = sym.endLine;
          const baseName = path.basename(fileRel);
          if (/:\d+-\d+$/u.test(label)) {
            newLabel = `${baseName}:${String(newStart)}-${String(newEnd)}`;
          }
          currentCardSymbol = '';
        }
      }

      // 防止任意切片的 end 超过最新文件总行数。
      if (newEnd > maxLine) {
        newEnd = maxLine;
        if (newStart > newEnd) newStart = Math.max(1, newEnd - 20);
        if (/:\d+-\d+$/u.test(newLabel)) {
          newLabel = newLabel.replace(/:\d+-\d+$/u, `:${String(newStart)}-${String(newEnd)}`);
        }
      }

      if (newStart !== oldStart || newEnd !== oldEnd || newLabel !== label) {
        lines[i] = `${prefix}${newLabel}${mid1}${fileRel}${mid2}${String(newStart)}${mid3}${String(newEnd)}${suffix}`;
        updatedRefs += 1;
      }
    }

    const rebuilt = lines.join('\n');
    if (rebuilt !== original) {
      fs.writeFileSync(fullPath, rebuilt, 'utf8');
      updatedFiles += 1;
    }
  }

  console.log(
    `[Sync_XgAiDocs_Refs] chapters=${String(chapterFiles.length)} | updatedFiles=${String(updatedFiles)}` +
      ` | updatedRefs=${String(updatedRefs)} | warnings=${String(warnings.length)}`,
  );
  for (const w of warnings) {
    console.log(`  [warn] ${w}`);
  }
}

if (import.meta.main) {
  main();
}
