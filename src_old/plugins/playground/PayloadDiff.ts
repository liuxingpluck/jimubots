/**
 * 模型请求与响应载荷结构化对比引擎（PayloadDiff.ts）：
 * 1. 对两次载荷执行字段级递归差异分析，精确标注 added / removed / changed / type_changed / unchanged；
 * 2. 对比前及输出中强制对 api_key、token、password、secret 等敏感字段执行 SEC-02 自动脱敏（掩码为 "***"），
 *    确保任何明文凭据绝不出现在对比结果或日志中；
 * 3. 拦截原型链污染保留键名并限制最大递归深度，保障大载荷对比安全稳定。
 */
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';

/** 单个字段的差异变化类型。 */
export type PayloadDiffChangeType = 'added' | 'removed' | 'changed' | 'type_changed' | 'unchanged';

/** 单条字段级差异结果明细。 */
export interface PayloadDiffEntry {
  readonly path: string;                         /** JSON 点分/下标路径（如 messages[1].text） */
  readonly key: string;                          /** 末段字段名或数组下标 */
  readonly changeType: PayloadDiffChangeType;    /** 差异类型 */
  readonly beforeValue?: unknown;                /** 脱敏后的左侧原始值 */
  readonly afterValue?: unknown;                 /** 脱敏后的右侧新值 */
  readonly masked: boolean;                      /** 该字段是否受敏感字段自动脱敏保护 */
  readonly valueTypeBefore?: string;             /** 左侧值类型标签 */
  readonly valueTypeAfter?: string;              /** 右侧值类型标签 */
}

/** `computePayloadDiff` 单对象入参（遵循 `#783` 规范）。 */
export interface ComputePayloadDiffInput {
  readonly left: unknown;                 /** 左侧基线载荷 */
  readonly right: unknown;                /** 右侧对比载荷 */
  readonly includeUnchanged?: boolean;    /** 是否保留未变更字段（默认 true） */
  readonly maxDepth?: number;             /** 最大递归深度上限（默认 16） */
}

/** 载荷字段级结构化对比完整输出结果。 */
export interface PayloadDiffResult {
  readonly summary: {
    readonly totalFields: number;                /** 参与统计的叶子/差异字段总数 */
    readonly added: number;                      /** 新增字段数 */
    readonly removed: number;                    /** 删除字段数 */
    readonly changed: number;                    /** 变更或类型变化字段数 */
    readonly unchanged: number;                  /** 保持不变的字段数 */
    readonly maskedCount: number;                /** 命中敏感字段自动脱敏的条数 */
  };                                                /** 差异统计摘要 */
  readonly entries: readonly PayloadDiffEntry[];    /** 字段级差异清单 */
  readonly maskedLeft: unknown;                     /** 完整脱敏后的左侧载荷副本 */
  readonly maskedRight: unknown;                    /** 完整脱敏后的右侧载荷副本 */
}

/** 默认最大递归深度上限。 */
const DEFAULT_MAX_DIFF_DEPTH = 16;

/**
 * 判断字段键名在载荷对比场景下是否需要敏感脱敏（排除 max_tokens 等模型参数）。
 * @param key 字段键名。
 * @returns 命中敏感凭证规则返回 true。
 */
function isSensitiveDiffKey(key: string): boolean {
  const cleanKey = key.trim();
  if (cleanKey.length === 0) return false;
  if (/^max[_-]?tokens?$/iu.test(cleanKey)) return false;

  return security.isSensitiveKeyName(cleanKey);
}

/**
 * 递归深拷贝并脱敏任意载荷值，用于安全输出 `maskedLeft` / `maskedRight` 与差异值展示。
 * @param value 任意载荷值。
 * @param forceMask 当前分支是否处于敏感字段子树下。
 * @param depth 当前递归深度。
 * @param maxDepth 最大递归深度。
 * @returns 脱敏后的安全 JSON 值。
 */
function sanitizePayloadValue(
  value: unknown,
  forceMask: boolean,
  depth: number,
  maxDepth: number,
): unknown {
  if (value === undefined) return undefined;
  if (value === null) return null;

  if (forceMask) {
    if (typeof value === 'string' && value.length === 0) return '';

    if (Array.isArray(value)) {
      return value.map((item) => sanitizePayloadValue(item, true, depth + 1, maxDepth));
    }
    if (typeof value === 'object') {
      const maskedObj: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (!checks.RESERVED_PROTO_KEYS.has(k)) {
          maskedObj[k] = sanitizePayloadValue(v, true, depth + 1, maxDepth);
        }
      }
      return maskedObj;
    }
    return '***';
  }

  if (typeof value === 'string') return security.maskInlineSecrets(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= maxDepth) return '[MaxDepth]';

  if (Array.isArray(value)) {
    return value.map((item) => sanitizePayloadValue(item, false, depth + 1, maxDepth));
  }

  if (typeof value === 'object') {
    const outObj: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (checks.RESERVED_PROTO_KEYS.has(key) || entry === undefined) {
        continue;
      }
      const nextMask = isSensitiveDiffKey(key);
      outObj[key] = sanitizePayloadValue(entry, nextMask, depth + 1, maxDepth);
    }
    return outObj;
  }
  if (typeof value === 'bigint' || typeof value === 'symbol') return String(value);

  return '[UnsupportedValue]';
}

/**
 * 获取任意值的人类可读细粒度类型标签。
 * @param value 目标值。
 * @returns 类型标签（null / array / object / string / number / boolean / undefined）。
 */
function getPayloadValueType(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';

  return typeof value;
}

/**
 * 判断两个原始值是否在深度结构上完全相等（仅用于确定敏感字段内部是否发生变化，绝不输出明文）。
 * @param leftVal 左侧值。
 * @param rightVal 右侧值。
 * @param depth 当前递归深度。
 * @returns 深度相等返回 true。
 */
function areValuesDeepEqual(leftVal: unknown, rightVal: unknown, depth: number = 0): boolean {
  if (Object.is(leftVal, rightVal)) return true;
  if (depth >= 16) return false;

  if (leftVal === null || rightVal === null || typeof leftVal !== 'object' || typeof rightVal !== 'object') {
    return false;
  }

  if (Array.isArray(leftVal) || Array.isArray(rightVal)) {
    if (!Array.isArray(leftVal) || !Array.isArray(rightVal)) return false;
    if (leftVal.length !== rightVal.length) return false;

    for (let idx = 0; idx < leftVal.length; idx += 1) {
      if (!areValuesDeepEqual(leftVal[idx], rightVal[idx], depth + 1)) return false;
    }
    return true;
  }

  const leftKeys = Object.keys(leftVal as Record<string, unknown>).filter((k) => !checks.RESERVED_PROTO_KEYS.has(k));
  const rightKeys = Object.keys(rightVal as Record<string, unknown>).filter((k) => !checks.RESERVED_PROTO_KEYS.has(k));
  if (leftKeys.length !== rightKeys.length) return false;

  const leftRec = leftVal as Record<string, unknown>;
  const rightRec = rightVal as Record<string, unknown>;
  for (const key of leftKeys) {
    if (!Object.hasOwn(rightRec, key)) return false;
    if (!areValuesDeepEqual(leftRec[key], rightRec[key], depth + 1)) return false;
  }
  return true;
}

/**
 * 拼接子路径字符串（对象属性使用 `.key`，数组元素使用 `[idx]`）。
 * @param parentPath 父路径。
 * @param segment 键名或数组下标。
 * @param isArrayIndex 是否为数组下标。
 * @returns 完整路径字符串。
 */
function joinDiffPath(parentPath: string, segment: string, isArrayIndex: boolean): string {
  if (isArrayIndex) return `${parentPath}[${segment}]`;
  if (parentPath.length === 0) return segment;

  return `${parentPath}.${segment}`;
}

/** 递归扫描差异时的内部累积器。 */
interface DiffWalkContext {
  readonly entries: PayloadDiffEntry[];    /** 已收集的字段差异数组 */
  readonly maxDepth: number;               /** 最大允许递归深度 */
  added: number;                           /** 新增计数 */
  removed: number;                         /** 删除计数 */
  changed: number;                         /** 变更计数 */
  unchanged: number;                       /** 未变更计数 */
  maskedCount: number;                     /** 脱敏字段计数 */
}

/** 递归对比单个节点时的入参上下文。 */
interface WalkPayloadDiffParams {
  readonly path: string;                   /** 当前 JSON 点分或下标路径 */
  readonly key: string;                    /** 当前属性键名或数组下标 */
  readonly leftRaw: unknown;               /** 左侧原始节点值 */
  readonly rightRaw: unknown;              /** 右侧原始节点值 */
  readonly hasLeft: boolean;               /** 左侧是否存在该键 */
  readonly hasRight: boolean;              /** 右侧是否存在该键 */
  readonly inheritedSensitive: boolean;    /** 是否继承自敏感父级字段分支 */
  readonly depth: number;                  /** 当前递归深度 */
  readonly ctx: DiffWalkContext;           /** 差异累积统计上下文 */
}

/**
 * 递归对比两份载荷并记录字段级变更（敏感键或敏感子树强制脱敏）。
 * @param params 当前路径、左右节点、敏感标记与累积器。
 */
function walkPayloadDiff(params: WalkPayloadDiffParams): void {
  const isSensitive = params.inheritedSensitive || isSensitiveDiffKey(params.key);
  let safeBefore: unknown;
  if (params.hasLeft) {
    safeBefore = sanitizePayloadValue(params.leftRaw, isSensitive, 0, params.ctx.maxDepth);
  }
  let safeAfter: unknown;
  if (params.hasRight) {
    safeAfter = sanitizePayloadValue(params.rightRaw, isSensitive, 0, params.ctx.maxDepth);
  }

  if (!params.hasLeft && params.hasRight) {
    params.ctx.added += 1;
    if (isSensitive) {
      params.ctx.maskedCount += 1;
    }
    params.ctx.entries.push({
      path: params.path || '(root)',
      key: params.key || '(root)',
      changeType: 'added',
      afterValue: safeAfter,
      masked: isSensitive,
      valueTypeAfter: getPayloadValueType(params.rightRaw),
    });
    return;
  }

  if (params.hasLeft && !params.hasRight) {
    params.ctx.removed += 1;
    if (isSensitive) {
      params.ctx.maskedCount += 1;
    }
    params.ctx.entries.push({
      path: params.path || '(root)',
      key: params.key || '(root)',
      changeType: 'removed',
      beforeValue: safeBefore,
      masked: isSensitive,
      valueTypeBefore: getPayloadValueType(params.leftRaw),
    });
    return;
  }

  //G 命中敏感字段时整枝收敛为单条脱敏对比记录，确保绝不暴露内部结构细节或明文值。
  if (isSensitive) {
    const equal = areValuesDeepEqual(params.leftRaw, params.rightRaw);
    params.ctx.maskedCount += 1;
    if (equal) {
      params.ctx.unchanged += 1;
      params.ctx.entries.push({
        path: params.path || '(root)',
        key: params.key || '(root)',
        changeType: 'unchanged',
        beforeValue: safeBefore,
        afterValue: safeAfter,
        masked: true,
        valueTypeBefore: getPayloadValueType(params.leftRaw),
        valueTypeAfter: getPayloadValueType(params.rightRaw),
      });
      return;
    }
    params.ctx.changed += 1;
    params.ctx.entries.push({
      path: params.path || '(root)',
      key: params.key || '(root)',
      changeType: 'changed',
      beforeValue: safeBefore,
      afterValue: safeAfter,
      masked: true,
      valueTypeBefore: getPayloadValueType(params.leftRaw),
      valueTypeAfter: getPayloadValueType(params.rightRaw),
    });
    return;
  }

  const leftType = getPayloadValueType(params.leftRaw);
  const rightType = getPayloadValueType(params.rightRaw);
  if (leftType !== rightType) {
    params.ctx.changed += 1;
    params.ctx.entries.push({
      path: params.path || '(root)',
      key: params.key || '(root)',
      changeType: 'type_changed',
      beforeValue: safeBefore,
      afterValue: safeAfter,
      masked: false,
      valueTypeBefore: leftType,
      valueTypeAfter: rightType,
    });
    return;
  }

  if (params.depth < params.ctx.maxDepth && Array.isArray(params.leftRaw) && Array.isArray(params.rightRaw)) {
    const maxLen = Math.max(params.leftRaw.length, params.rightRaw.length);
    if (maxLen === 0) {
      params.ctx.unchanged += 1;
      params.ctx.entries.push({
        path: params.path || '(root)',
        key: params.key || '(root)',
        changeType: 'unchanged',
        beforeValue: [],
        afterValue: [],
        masked: false,
        valueTypeBefore: 'array',
        valueTypeAfter: 'array',
      });
      return;
    }
    for (let idx = 0; idx < maxLen; idx += 1) {
      const idxStr = String(idx);
      walkPayloadDiff({
        path: joinDiffPath(params.path, idxStr, true),
        key: idxStr,
        leftRaw: params.leftRaw[idx],
        rightRaw: params.rightRaw[idx],
        hasLeft: idx < params.leftRaw.length,
        hasRight: idx < params.rightRaw.length,
        inheritedSensitive: false,
        depth: params.depth + 1,
        ctx: params.ctx,
      });
    }
    return;
  }

  if (
    params.depth < params.ctx.maxDepth
    && checks.isRecord(params.leftRaw)
    && checks.isRecord(params.rightRaw)
  ) {
    const allKeys = new Set<string>();
    for (const k of Object.keys(params.leftRaw)) {
      if (!checks.RESERVED_PROTO_KEYS.has(k) && params.leftRaw[k] !== undefined) {
        allKeys.add(k);
      }
    }
    for (const k of Object.keys(params.rightRaw)) {
      if (!checks.RESERVED_PROTO_KEYS.has(k) && params.rightRaw[k] !== undefined) {
        allKeys.add(k);
      }
    }

    if (allKeys.size === 0) {
      params.ctx.unchanged += 1;
      params.ctx.entries.push({
        path: params.path || '(root)',
        key: params.key || '(root)',
        changeType: 'unchanged',
        beforeValue: {},
        afterValue: {},
        masked: false,
        valueTypeBefore: 'object',
        valueTypeAfter: 'object',
      });
      return;
    }

    for (const childKey of [...allKeys].sort((a, b) => a.localeCompare(b))) {
      const childHasLeft = Object.hasOwn(params.leftRaw, childKey) && params.leftRaw[childKey] !== undefined;
      const childHasRight = Object.hasOwn(params.rightRaw, childKey) && params.rightRaw[childKey] !== undefined;
      walkPayloadDiff({
        path: joinDiffPath(params.path, childKey, false),
        key: childKey,
        leftRaw: params.leftRaw[childKey],
        rightRaw: params.rightRaw[childKey],
        hasLeft: childHasLeft,
        hasRight: childHasRight,
        inheritedSensitive: false,
        depth: params.depth + 1,
        ctx: params.ctx,
      });
    }
    return;
  }

  if (areValuesDeepEqual(safeBefore, safeAfter)) {
    params.ctx.unchanged += 1;
    params.ctx.entries.push({
      path: params.path || '(root)',
      key: params.key || '(root)',
      changeType: 'unchanged',
      beforeValue: safeBefore,
      afterValue: safeAfter,
      masked: false,
      valueTypeBefore: leftType,
      valueTypeAfter: rightType,
    });
    return;
  }

  params.ctx.changed += 1;
  params.ctx.entries.push({
    path: params.path || '(root)',
    key: params.key || '(root)',
    changeType: 'changed',
    beforeValue: safeBefore,
    afterValue: safeAfter,
    masked: false,
    valueTypeBefore: leftType,
    valueTypeAfter: rightType,
  });
}

/**
 * 对两次模型调用或请求载荷执行字段级结构化对比，并强制 SEC-02 自动脱敏全部敏感字段。
 * @param input 左右待对比载荷与可选过滤参数（`#783` 单对象入参）。
 * @returns 脱敏后的字段级差异清单、汇总计数及安全载荷副本。
 */
export function computePayloadDiff(input: ComputePayloadDiffInput): PayloadDiffResult {
  let maxDepth = DEFAULT_MAX_DIFF_DEPTH;
  if (input.maxDepth !== undefined && Number.isFinite(input.maxDepth) && input.maxDepth >= 1) {
    maxDepth = Math.min(32, Math.floor(input.maxDepth));
  }

  const walkCtx: DiffWalkContext = {
    entries: [],
    maxDepth,
    added: 0,
    removed: 0,
    changed: 0,
    unchanged: 0,
    maskedCount: 0,
  };

  walkPayloadDiff({
    path: '',
    key: '',
    leftRaw: input.left,
    rightRaw: input.right,
    hasLeft: input.left !== undefined,
    hasRight: input.right !== undefined,
    inheritedSensitive: false,
    depth: 0,
    ctx: walkCtx,
  });

  const includeUnchanged = input.includeUnchanged !== false;
  let visibleEntries = walkCtx.entries;
  if (!includeUnchanged) {
    visibleEntries = walkCtx.entries.filter((entry) => entry.changeType !== 'unchanged');
  }

  const totalFields = walkCtx.added + walkCtx.removed + walkCtx.changed + walkCtx.unchanged;
  return {
    summary: {
      totalFields,
      added: walkCtx.added,
      removed: walkCtx.removed,
      changed: walkCtx.changed,
      unchanged: walkCtx.unchanged,
      maskedCount: walkCtx.maskedCount,
    },
    entries: visibleEntries,
    maskedLeft: sanitizePayloadValue(input.left, false, 0, maxDepth),
    maskedRight: sanitizePayloadValue(input.right, false, 0, maxDepth),
  };
}
