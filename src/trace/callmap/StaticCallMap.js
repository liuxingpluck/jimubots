// @ts-check
/**
 * 积木 AI Bus 零堆栈 O(1) 静态源码定位与预计算定宽列查表器（由 srcTools/Gen_Ast_CallMap.ts 自动生成）。
 * 1. 核心职责：按调用特征键从预生成静态映射表 O(1) 返回相对 src/ 行号及 42+40+40 预对齐前缀列；
 * 2. 编译无损：完全不依赖运行期 new Error().stack 与 import.meta.url，单文件 .exe 编译后零行号漂移；
 * 3. 核心导出：resolveBusCallSite / resolveBusCallLocation / resolveEntryLocation / getStaticCallMapSize。
 */
import { STATIC_CALL_SHARD_1 } from './StaticCallMapShard1.js';
import { STATIC_CALL_SHARD_2 } from './StaticCallMapShard2.js';
import { STATIC_CALL_SHARD_3 } from './StaticCallMapShard3.js';

/** @typedef {{ readonly loc: string, readonly cols: string }} StaticCallSite */

/** 全仓静态调用定位与预对齐列 O(1) 哈希索引表 @type {Map<string, StaticCallSite>} */
const STATIC_CALL_INDEX = new Map();
for (const entry of [
  ...STATIC_CALL_SHARD_1,
  ...STATIC_CALL_SHARD_2,
  ...STATIC_CALL_SHARD_3,
]) {
  let cols = '';
  if (entry[2] !== undefined) {
    cols = entry[2];
  }
  STATIC_CALL_INDEX.set(entry[0], { loc: entry[1], cols });
}

/** 模板字面量理由的前缀匹配表 @type {readonly (readonly [string, string])[]} */
const STATIC_PREFIX_LIST = [
  ["CALL|session-store|store.runSql|在线兼容迁移：为旧库 sessions 表补齐 ", "plugins/session-store/MessageQueryHelper.js:136"],
  ["CALL|builtin-tools|tools.register|初始化：向 tools 骨架登记内建工具 ", "plugins/builtin-tools/Index.js:85"],
  ["CALL|scheduler|resources.resolveBotAndModel|触发定时任务 ", "plugins/scheduler/SchedulerOps.js:365"],
  ["CALL|aobb|tools.register|登记 AOBB 浏览器工具 ", "plugins/aobb/AobbTools.js:35"],
  ["CALL|scheduler|sessions.create|定时任务 ", "plugins/scheduler/SchedulerOps.js:407"],
];

/**
 * 返回静态映射表当前收录的总键数量（供自检与健康核验使用）。
 * @returns {number} 静态定位键总数。
 */
export function getStaticCallMapSize() {
  return STATIC_CALL_INDEX.size;
}

/**
 * 根据入站入口唯一标识（如 POST /api/message/async）O(1) 查出真实相对 src/ 文件与行号。
 * 调用方：由 ch_web_api/SessionRoutes.js、WorkspaceRoutes.js、HttpTrace.js 与 ch_feishu/Index.js 调用。
 * @param {string} entryKey 入站入口标识串。
 * @returns {string} 相对 src/ 的源码路径:行号（永不包含宿主机绝对路径）。
 */
export function resolveEntryLocation(entryKey) {
  const hit = STATIC_CALL_INDEX.get(`ENTRY|${entryKey}`);
  if (hit !== undefined) return hit.loc;

  return `entry:${entryKey}:0`;
}

/**
 * 根据 Bus 调用元数据 O(1) 静态查表解析源码相对路径:行号及预计算定宽对齐列（零 Error.stack 与算宽开销）。
 * 调用方：由 src/Bus.ts 经 Tracer 统一门面调用。
 * @param {{
 *   readonly kind: 'MOUNT' | 'CALL' | 'READ' | 'EMIT' | 'ON',
 *   readonly from: string,
 *   readonly target: string,
 *   readonly reason: string,
 * }} input 本次总线调用类别、调用方、目标与中文业务理由。
 * @returns {StaticCallSite} 源码定位与可选预计算定宽列前缀（动态调用 cols 为空串）。
 */
export function resolveBusCallSite(input) {
  if (input.kind === 'MOUNT') {
    const mountExact = STATIC_CALL_INDEX.get(`MOUNT|${input.from}|${input.reason}`);
    if (mountExact !== undefined) return mountExact;

    const mountFallback = STATIC_CALL_INDEX.get(`MOUNT_FB|${input.target}`);
    if (mountFallback !== undefined) return mountFallback;

    return { loc: `${input.from}:0`, cols: '' };
  }

  // 1. 优先命中 (kind, from, target, reason) 全字段精确静态键（O(1) 返回 loc 与预计算定宽列）。
  const exactKey = `${input.kind}|${input.from}|${input.target}|${input.reason}`;
  const exactHit = STATIC_CALL_INDEX.get(exactKey);
  if (exactHit !== undefined) return exactHit;

  // 2. 命中动态模板字面量理由的前缀匹配（例如带变量的 reason）。
  const prefixHead = `${input.kind}|${input.from}|${input.target}|`;
  for (const pair of STATIC_PREFIX_LIST) {
    const prefKey = pair[0];
    if (prefKey.startsWith(prefixHead) && exactKey.startsWith(prefKey)) {
      return { loc: pair[1], cols: '' };
    }
  }

  // 3. 回退到 (kind, from, target) 模块级主调用点。
  const fbHit = STATIC_CALL_INDEX.get(`${input.kind}_FB|${input.from}|${input.target}`);
  if (fbHit !== undefined) return fbHit;

  return { loc: `${input.from}:0`, cols: '' };
}

/**
 * 根据 Bus 调用元数据 O(1) 静态查表解析真实源码相对路径与行号（兼容仅需 loc 的调用点）。
 * @param {{
 *   readonly kind: 'MOUNT' | 'CALL' | 'READ' | 'EMIT' | 'ON',
 *   readonly from: string,
 *   readonly target: string,
 *   readonly reason: string,
 * }} input 本次总线调用类别、调用方、目标与中文业务理由。
 * @returns {string} 相对 src/ 的源码文件:行号。
 */
export function resolveBusCallLocation(input) {
  return resolveBusCallSite(input).loc;
}
