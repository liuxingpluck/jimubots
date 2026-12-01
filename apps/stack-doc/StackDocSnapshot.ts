/**
 * JimuBots #366 调用栈快照导出脱敏与导入回放辅助库（apps/stack-doc/StackDocSnapshot.ts）：
 * 1. 按当前 `maskSecrets` 状态对导出的 `StackDocBundle` 执行深度敏感字段脱敏，避免灰化态导出泄露明文密钥；
 * 2. 生成规范快照文件名 `jimubots-stackdoc-<chain>-<YYYYMMDD-HHmmss>.json` 并通过浏览器 Blob 触发一键下载；
 * 3. 导入快照时自动识别包含实时跨度的调用链并切换视图标签，实现零摩擦离线回放。
 */
import type {
  ParamDiffEntry,
  RedactedJson,
  StackDocBundle,
  StackDocChain,
  StackDocChainId,
  StackDocNode,
} from '../../src/types/StackDoc.ts';
import * as stackDocView from './StackDocView.ts';

/** 导出脱敏统一占位符（与 SEC-02 脱敏契约一致）。 */
export const EXPORT_REDACTED_PLACEHOLDER = '***REDACTED***';

/** 浏览器触发快照下载入参。 */
export interface DownloadStackDocBundleInput {
  readonly bundle: StackDocBundle;    /** 当前查看的调用栈数据包 */
  readonly chain: string;             /** 当前视图链标识（boot / turn / review） */
  readonly maskSecrets: boolean;      /** 是否处于「灰化密钥」模式 */
}

/**
 * 将两位数字左侧补零（供导出时间戳文件名拼接）。
 * @param value 整数值。
 * @returns 至少两位的零填充字符串。
 */
function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * 构造导出 JSON 快照文件名：`jimubots-stackdoc-<chain>-<YYYYMMDD-HHmmss>.json`。
 * @param chain 当前视图链标识（如 `boot` / `turn` / `review`）。
 * @param now 可选基准时间（单测可注入固定时间）。
 * @returns 合法安全的文件名字符串。
 */
export function buildExportFilename(chain: string, now: Date = new Date()): string {
  const cleanChain = chain.trim().toLowerCase().replace(/[^a-z0-9_-]+/gu, '') || 'snapshot';
  const y = String(now.getFullYear());
  const mo = pad2(now.getMonth() + 1);
  const d = pad2(now.getDate());
  const hh = pad2(now.getHours());
  const mi = pad2(now.getMinutes());
  const ss = pad2(now.getSeconds());
  return `jimubots-stackdoc-${cleanChain}-${y}${mo}${d}-${hh}${mi}${ss}.json`;
}

/**
 * 对任意脱敏 JSON 值执行递归敏感字段清理（仅在用户开启「灰化密钥」导出时启用）。
 * @param val 待处理的 JSON 值。
 * @returns 脱敏后的安全 JSON 值。
 */
export function sanitizeRedactedJsonForExport(val: RedactedJson): RedactedJson {
  if (val === null || typeof val === 'boolean' || typeof val === 'number') {
    return val;
  }
  if (typeof val === 'string') {
    const masked = stackDocView.maskSensitiveVariableDisplay('', val);
    if (!masked.masked) return val;

    return masked.text.replaceAll('••••••••', EXPORT_REDACTED_PLACEHOLDER);
  }
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeRedactedJsonForExport(item));
  }

  const out: { [key: string]: RedactedJson } = {};
  for (const [key, childVal] of Object.entries(val)) {
    if (stackDocView.isSensitiveVariableKey(key)) {
      out[key] = EXPORT_REDACTED_PLACEHOLDER;
      continue;
    }
    out[key] = sanitizeRedactedJsonForExport(childVal);
  }
  return out;
}

/**
 * 对单条 `ParamDiffEntry` 执行导出前脱敏清理。
 * @param entry 原始差异条目。
 * @returns 脱敏后的差异条目。
 */
function sanitizeParamDiffEntryForExport(entry: ParamDiffEntry): ParamDiffEntry {
  const cleanKey = entry.path.replace(/^\//u, '');
  if (entry.kind === 'redacted' || stackDocView.isSensitiveVariableKey(cleanKey)) {
    return {
      ...entry,
      kind: 'redacted',
      before: EXPORT_REDACTED_PLACEHOLDER,
      after: EXPORT_REDACTED_PLACEHOLDER,
    };
  }
  return {
    ...entry,
    before: sanitizeRedactedJsonForExport(entry.before),
    after: sanitizeRedactedJsonForExport(entry.after),
  };
}

/**
 * 对单个 `StackDocNode` 执行导出前脱敏清理并同步更新 `diffSummary`。
 * @param node 原始节点。
 * @returns 脱敏后的节点。
 */
function sanitizeNodeForExport(node: StackDocNode): StackDocNode {
  const nextDiff = node.paramDiff.map((entry) => sanitizeParamDiffEntryForExport(entry));
  let added = 0;
  let changed = 0;
  let removed = 0;
  let redacted = 0;
  for (const item of nextDiff) {
    if (item.kind === 'added') added += 1;
    else if (item.kind === 'changed') changed += 1;
    else if (item.kind === 'removed') removed += 1;
    else if (item.kind === 'redacted') redacted += 1;
  }
  return {
    ...node,
    paramsBefore: sanitizeRedactedJsonForExport(node.paramsBefore),
    paramsAfter: sanitizeRedactedJsonForExport(node.paramsAfter),
    paramDiff: nextDiff,
    diffSummary: {
      added,
      changed,
      removed,
      redacted: Math.max(redacted, node.diffSummary.redacted),
      unchanged: node.diffSummary.unchanged,
    },
  };
}

/**
 * 按当前 `maskSecrets` 开关准备可导出的 `StackDocBundle`：
 * - `maskSecrets === false` 时原样导出当前查看的数据包；
 * - `maskSecrets === true` 时递归脱敏全部敏感变量与差异项，并清除 `secretsRevealed` 标志。
 * @param bundle 当前查看的数据包。
 * @param maskSecrets 是否处于灰化密钥模式。
 * @returns 可直接序列化下载的 `StackDocBundle`。
 */
export function prepareBundleForExport(bundle: StackDocBundle, maskSecrets: boolean): StackDocBundle {
  if (!maskSecrets) return bundle;

  const sanitizedChains: StackDocChain[] = bundle.chains.map((chain) => ({
    ...chain,
    nodes: chain.nodes.map((node) => sanitizeNodeForExport(node)),
  }));
  const { secretsRevealed: _removedFlag, ...restBundle } = bundle;
  void _removedFlag;
  return {
    ...restBundle,
    chains: sanitizedChains,
  };
}

/**
 * 导入快照后自动推断最适合优先展示的链路标签：
 * 若仅某一条链包含运行时跨度，则自动跳转到该链；否则保持当前链路（架构评审页则切回首条链）。
 * @param bundle 导入成功的调用栈数据包。
 * @param currentTab 当前激活的标签。
 * @returns 推荐激活的链路标签（`boot` 或 `turn`）。
 */
export function detectImportedPreferredTab(
  bundle: StackDocBundle,
  currentTab: StackDocChainId | 'review',
): StackDocChainId {
  const bootChain = bundle.chains.find((c) => c.chainId === 'boot');
  const turnChain = bundle.chains.find((c) => c.chainId === 'turn');
  const bootCount = bootChain?.runtimeSpanCount ?? 0;
  const turnCount = turnChain?.runtimeSpanCount ?? 0;

  if (turnCount > 0 && bootCount === 0) return 'turn';
  if (bootCount > 0 && turnCount === 0) return 'boot';
  if (currentTab === 'boot' && bootChain !== undefined) return 'boot';
  if (currentTab === 'turn' && turnChain !== undefined) return 'turn';

  return bundle.chains[0]?.chainId ?? 'boot';
}

/**
 * 在浏览器中通过 Blob + `<a download>` 一键触发当前调用栈 JSON 快照文件下载。
 * @param input 数据包、当前链路名与密钥灰化状态。
 * @returns 实际触发下载的文件名。
 */
export function downloadStackDocBundle(input: DownloadStackDocBundleInput): string {
  const prepared = prepareBundleForExport(input.bundle, input.maskSecrets);
  const filename = buildExportFilename(input.chain);
  const jsonText = `${JSON.stringify(prepared, null, 2)}\n`;
  const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
  const objectUrl = URL.createObjectURL(blob);

  try {
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = filename;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  } finally {
    window.setTimeout(() => {
      URL.revokeObjectURL(objectUrl);
    }, 1000);
  }
  return filename;
}
