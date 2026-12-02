/**
 * JimuBots #266 静态调用栈分层文档生成器（scripts/Gen_Stack_Doc.ts）：
 * 1. 调用 `TsCallTree` 与 `RustDocScanner` 从真实源码抽取 `boot` / `turn` 双链及全函数静态索引；
 * 2. 输出 `dist/stack-doc/stack-doc.static.json` 与 `dist/stack-doc/stack-doc.functions.json`；
 * 3. 支持 `--check` 漂移校验模式：忽略 `generatedAtIso` 执行字节级一致性校验，并核查全部 `traceFn` 字面量 `anchorKey`。
 */
import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  AstExtractionMeta,
  FunctionIndexEntry,
  StackDocArchitectureOverview,
  StackDocBundle,
  StackDocPluginSlotInfo,
} from '../src/types/StackDoc.ts';
import * as checkSkeleton from '../ztools/check-rules/Check_Skeleton.ts';
import * as guardContracts from './Guard_Plugin_Contracts.ts';
import * as rustScanner from './stackdoc/RustDocScanner.ts';
import * as manifest from './stackdoc/StackDocManifest.ts';
import * as tsCallTree from './stackdoc/TsCallTree.ts';

/** 生成器版本号。 */
export const GENERATOR_VERSION = '1.0.0';

/** `generateStackDocSnapshot` 单对象入参（遵循 `#783`）。 */
export interface GenerateStackDocInput {
  readonly repoRoot: string;            /** 仓库根目录绝对路径 */
  readonly generatedAtIso?: string;     /** 可选固定生成时间（测试确定性用） */
}

/** 静态调用栈生成产物。 */
export interface GenerateStackDocOutput {
  readonly bundle: StackDocBundle;                       /** 完整静态调用栈数据包 */
  readonly functions: readonly FunctionIndexEntry[];     /** 全函数静态索引列表 */
  readonly missingAnchors: readonly string[];            /** 未解析到的清单符号 */
  readonly invalidTraceFnAnchors: readonly string[];     /** 非法或漂移的 traceFn anchorKey */
}

/**
 * 读取仓库根目录 `package.json` 中的 `version` 字段。
 * @param repoRoot 仓库根目录。
 * @returns 版本号字符串。
 */
function readPackageVersion(repoRoot: string): string {
  const pkgPath = path.resolve(repoRoot, 'package.json');
  if (!fs.existsSync(pkgPath)) return '0.0.0';

  const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { readonly version?: unknown };
  if (typeof parsed.version === 'string' && parsed.version.trim().length > 0) {
    return parsed.version.trim();
  }
  return '0.0.0';
}

/**
 * 安全读取当前 git HEAD 短提交哈希；非 git 环境回退 `'unknown'`。
 * @param repoRoot 仓库根目录。
 * @returns 7~12 位短哈希或 `'unknown'`。
 */
function readGitShortCommit(repoRoot: string): string {
  try {
    const out = childProcess.execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    });
    const clean = out.trim();
    if (clean.length > 0) return clean;

    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * 归一化用于 `--check` 字节比对的 `StackDocBundle` 文本（清零 `generatedAtIso` 避免时间戳抖动）。
 * @param bundle 待序列化数据包。
 * @returns 规范化 JSON 字符串。
 */
export function normalizeBundleForDriftCheck(bundle: StackDocBundle): string {
  const normalized: StackDocBundle = {
    ...bundle,
    meta: {
      ...bundle.meta,
      generatedAtIso: '',
    },
  };
  return JSON.stringify(normalized, null, 2);
}

/** 核心四关口固定有序列表（对应 src/Sessions.ts 与 src/Tools.ts）。 */
const CORE_GATES_ORDER: readonly string[] = [
  'session/before-model',
  'session/after-model',
  'session/before-tool',
  'session/after-tool',
];

/** 会话生命周期广播事件列表（对应 src/Sessions.ts）。 */
const CORE_BROADCASTS_ORDER: readonly string[] = [
  'session/new-message',
  'session/change',
];

/**
 * 构建零漂移的核心底座行数与生产插件插槽总览快照（排除纯测试插件 `layer === 'test'`）。
 * @param repoRoot 仓库根目录。
 * @returns 确定性排序的 `StackDocArchitectureOverview`。
 */
export function buildArchitectureOverview(repoRoot: string): StackDocArchitectureOverview {
  const skeletonReport = checkSkeleton.checkSkeletonLines(repoRoot);
  const contractsReport = guardContracts.analyzePluginContracts(repoRoot);

  const plugins: StackDocPluginSlotInfo[] = [];
  for (const record of contractsReport.plugins) {
    const contract = record.contract;
    if (contract === undefined || contract.identity.layer === 'test') {
      continue;
    }
    plugins.push({
      name: contract.identity.name,
      version: contract.identity.version,
      layer: contract.identity.layer,
      summary: contract.identity.summary,
      gates: [...contract.exits.gates],
      services: [...contract.writes.services],
      events: [...contract.reads.events],
      emittedEvents: [...contract.writes.events],
      routeCount: contract.exits.routes.length,
      toolCount: contract.exits.tools.length,
      lifecycle: contract.exits.lifecycle,
    });
  }
  plugins.sort((a, b) => a.name.localeCompare(b.name));

  return {
    skeletonBudget: checkSkeleton.SKELETON_LINE_BUDGET,
    skeletonPureTotal: skeletonReport.total,
    skeletonRawTotal: skeletonReport.rawTotal,
    skeletonFiles: skeletonReport.items.map((item) => ({
      file: item.file,
      pureLines: item.pureLines,
      rawLines: item.rawLines,
    })),
    coreGates: [...CORE_GATES_ORDER],
    coreBroadcasts: [...CORE_BROADCASTS_ORDER],
    plugins,
  };
}

/**
 * 执行完整 AST + Rust 静态扫描，生成双链数据包、全函数索引及锚点健康检查结果。
 * @param input 仓库根目录与可选固定生成时间。
 * @returns 生成结果对象。
 */
export function generateStackDocSnapshot(input: GenerateStackDocInput): GenerateStackDocOutput {
  const tsAnalysis = tsCallTree.analyzeTsProject(input.repoRoot);
  const rustItems = rustScanner.scanRustFile(input.repoRoot, manifest.RUST_SUPERVISOR_REL_PATH);
  const built = manifest.buildManifestChains(tsAnalysis, rustItems);
  const architecture = buildArchitectureOverview(input.repoRoot);

  const invalidTraceFnAnchors: string[] = [];
  for (const call of tsAnalysis.traceFnCalls) {
    if (!call.isLiteral || call.anchorKey.length === 0) {
      invalidTraceFnAnchors.push(`${call.file}:${String(call.line)} (非字面量 anchorKey)`);
      continue;
    }
    if (!built.anchorKeySet.has(call.anchorKey)) {
      invalidTraceFnAnchors.push(`${call.file}:${String(call.line)} (未知 anchorKey=${call.anchorKey})`);
    }
  }

  let runtimeAnchorCount = 0;
  for (const chain of built.chains) {
    runtimeAnchorCount += chain.nodes.length;
  }

  const warnings: string[] = [...tsAnalysis.warnings];
  for (const missing of built.missingAnchors) {
    warnings.push(`清单锚点未解析：${missing}`);
  }

  const meta: AstExtractionMeta = {
    schemaVersion: 1,
    generatorVersion: GENERATOR_VERSION,
    appVersion: readPackageVersion(input.repoRoot),
    tsVersion: tsAnalysis.tsVersion,
    gitCommit: readGitShortCommit(input.repoRoot),
    generatedAtIso: input.generatedAtIso ?? new Date().toISOString(),
    sourceDigests: tsAnalysis.sourceDigests,
    unresolvedCallCount: tsAnalysis.unresolvedCallCount,
    warnings,
    functionIndexCount: tsAnalysis.functionIndex.length,
    runtimeAnchorCount,
  };

  const bundle: StackDocBundle = {
    meta,
    chains: built.chains,
    evidenceMode: 'static_only',
    downgradeReason: '',
    architecture,
  };

  return {
    bundle,
    functions: tsAnalysis.functionIndex,
    missingAnchors: built.missingAnchors,
    invalidTraceFnAnchors,
  };
}

/** 写入静态产物文件的单对象入参（遵循 `#783`）。 */
export interface WriteStackDocArtifactsInput {
  readonly repoRoot: string;       /** 仓库根目录 */
  readonly outDir?: string;        /** 可选输出目录（默认 dist/stack-doc） */
  readonly checkOnly?: boolean;    /** 为 true 时执行 --check 漂移校验而不写盘 */
}

/**
 * 生成并写盘（或 `--check` 校验）`stack-doc.static.json` 与 `stack-doc.functions.json`。
 * @param input 仓库根、输出目录与校验标志。
 * @returns 生成输出摘要。
 */
export function runGenStackDoc(input: WriteStackDocArtifactsInput): GenerateStackDocOutput {
  const outDir = input.outDir ?? path.resolve(input.repoRoot, 'dist', 'stack-doc');
  const staticJsonPath = path.join(outDir, 'stack-doc.static.json');
  const functionsJsonPath = path.join(outDir, 'stack-doc.functions.json');
  const generated = generateStackDocSnapshot({ repoRoot: input.repoRoot });

  if (generated.missingAnchors.length > 0) {
    throw new Error(`Gen_Stack_Doc：存在未解析清单锚点：${generated.missingAnchors.join(', ')}`);
  }
  if (generated.invalidTraceFnAnchors.length > 0) {
    throw new Error(`Gen_Stack_Doc：存在非法 traceFn 锚点：${generated.invalidTraceFnAnchors.join(', ')}`);
  }

  if (input.checkOnly === true) {
    if (!fs.existsSync(staticJsonPath)) {
      throw new Error(`Gen_Stack_Doc --check 失败：缺少快照文件 ${staticJsonPath}`);
    }
    const existingBundle = JSON.parse(fs.readFileSync(staticJsonPath, 'utf8')) as StackDocBundle;
    const expectedText = normalizeBundleForDriftCheck(generated.bundle);
    const actualText = normalizeBundleForDriftCheck(existingBundle);
    if (expectedText !== actualText) {
      throw new Error('Gen_Stack_Doc --check 失败：磁盘 stack-doc.static.json 与当前源码 AST 存在漂移，请重新运行 gen:stack-doc');
    }
    return generated;
  }

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(staticJsonPath, `${JSON.stringify(generated.bundle, null, 2)}\n`, 'utf8');
  fs.writeFileSync(functionsJsonPath, `${JSON.stringify(generated.functions, null, 2)}\n`, 'utf8');
  return generated;
}

const isCliEntry =
  process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isCliEntry) {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const checkOnly = process.argv.includes('--check');
  const result = runGenStackDoc({ repoRoot, checkOnly });
  const bootCount = result.bundle.chains[0]?.nodes.length ?? 0;
  const turnCount = result.bundle.chains[1]?.nodes.length ?? 0;
  let modeLabel = '已生成';
  if (checkOnly) {
    modeLabel = '校验通过';
  }
  console.log(
    `[stack-doc] ${modeLabel}：boot=${String(bootCount)} nodes, turn=${String(turnCount)} nodes, `
      + `functions=${String(result.functions.length)}, unresolved=${String(result.bundle.meta.unresolvedCallCount)}`,
  );
}
