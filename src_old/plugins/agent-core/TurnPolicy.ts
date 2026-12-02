/**
 * 单轮对话安全隔离策略工具模块（归属 `agent-core` 插件，对应 Spec #2 P0 非主人隔离）：
 * 1. 定义 `DEFAULT_GUEST_TOOLS` 最小只读工具白名单（严禁暴露 `run_command`、`write_file`、`send_desktop_notify`、
 *    `memory_put`、`memory_invalidate`、`feishu_send_file`、`spawn_subsession`、`swarm_*` 等主人级工具）；
 * 2. 提供 `before-model` 工具过滤、`before-tool` 二次阻断（纵深防御）及 `session.meta.turnPolicy` 安全读取能力；
 * 3. 保持主人私聊（`role === 'owner' && privateContext === true`）100% 全功能与零 KV-Cache 扰动。
 */
import type { ChatRequest, Session } from '../../Sessions.ts';
import type { TurnPolicy } from '../../types/AgentCore.ts';
import * as checks from '../../utils/Checks.ts';

export type { TurnPolicy } from '../../types/AgentCore.ts';

/** 非主人访客默认允许调用的最小只读工具白名单（绝不含命令执行、文件读写、桌面弹窗、记忆写入/失效与派生工具）。 */
export const DEFAULT_GUEST_TOOLS = ['memory_search', 'load_skill'] as const;

/** 非主人访客轮次在任何自定义白名单下都绝对禁止放行的高危主人专属工具集合。 */
export const HARD_DENIED_GUEST_TOOLS: ReadonlySet<string> = new Set<string>([
  'run_command',
  'write_file',
  'create_workspace',
  'use_workspace',
  'send_desktop_notify',
  'memory_put',
  'memory_invalidate',
  'feishu_send_file',
  'feishu_recall',
  'spawn_subsession',
  'read_session_history',
]);

/** 过滤工具列表入参（遵循 `#783` 单对象入参）。 */
export interface FilterToolsForTurnPolicyInput {
  readonly tools: ChatRequest['tools'];        /** 待原地过滤的工具清单 */
  readonly policy: TurnPolicy | undefined;     /** 本轮生效的隔离策略 */
}

/** 单工具调用权限校验入参（遵循 `#783` 单对象入参）。 */
export interface IsToolAllowedByTurnPolicyInput {
  readonly toolName: string;                   /** 目标工具名称 */
  readonly policy: TurnPolicy | undefined;     /** 本轮生效的隔离策略 */
}

/**
 * 运行期校验未知值是否为结构合法的 `TurnPolicy` 对象。
 * @param raw 待校验值。
 * @returns 合法返回 true。
 */
export function isValidTurnPolicy(raw: unknown): raw is TurnPolicy {
  if (!checks.isRecord(raw)) return false;
  if (raw.role !== 'owner' && raw.role !== 'guest') return false;
  if (typeof raw.privateContext !== 'boolean') return false;
  if (raw.memoryScopes !== undefined && !Array.isArray(raw.memoryScopes)) return false;
  if (raw.toolAllowlist !== undefined && !Array.isArray(raw.toolAllowlist)) return false;

  return true;
}

/**
 * 从 `session.getMeta('turnPolicy')` 安全读取并校验本轮隔离策略。
 * @param session 当前会话实例。
 * @returns 合法 `TurnPolicy` 对象或 undefined。
 */
export function readSessionTurnPolicy(session: Session): TurnPolicy | undefined {
  const raw = session.getMeta<unknown>('turnPolicy');
  if (!isValidTurnPolicy(raw)) return undefined;

  return raw;
}

/**
 * 解析当前策略下 guest 角色允许的工具集合（owner 返回 undefined 表示不限制）。
 * @param policy 本轮隔离策略。
 * @returns guest 允许工具名集合，或 owner 时返回 undefined。
 */
export function resolveGuestAllowedToolSet(policy: TurnPolicy | undefined): ReadonlySet<string> | undefined {
  if (policy === undefined || policy.role !== 'guest') return undefined;

  const sourceList = policy.toolAllowlist ?? DEFAULT_GUEST_TOOLS;
  const allowed = new Set<string>();
  for (const rawName of sourceList) {
    if (typeof rawName !== 'string') {
      continue;
    }
    const cleanName = rawName.trim();
    if (cleanName.length === 0 || HARD_DENIED_GUEST_TOOLS.has(cleanName)) {
      continue;
    }
    if (cleanName.startsWith('swarm_') || cleanName.startsWith('relay_')) {
      continue;
    }
    allowed.add(cleanName);
  }
  return allowed;
}

/**
 * 判断单次工具调用是否符合本轮 `TurnPolicy` 策略（guest 仅放行白名单且永不放行高危工具）。
 * @param input 工具名与本轮隔离策略。
 * @returns 允许调用返回 true，禁止返回 false。
 */
export function isToolAllowedByTurnPolicy(input: IsToolAllowedByTurnPolicyInput): boolean {
  const allowedSet = resolveGuestAllowedToolSet(input.policy);
  if (allowedSet === undefined) return true;

  const cleanName = input.toolName.trim();
  if (HARD_DENIED_GUEST_TOOLS.has(cleanName)) return false;
  if (cleanName.startsWith('swarm_') || cleanName.startsWith('relay_')) return false;

  return allowedSet.has(cleanName);
}

/**
 * 在 `session/before-model` 关口按 `TurnPolicy` 原地过滤暴露给模型的工具列表。
 * @param input 待过滤工具数组与本轮隔离策略。
 */
export function filterToolsForTurnPolicy(input: FilterToolsForTurnPolicyInput): void {
  const allowedSet = resolveGuestAllowedToolSet(input.policy);
  if (allowedSet === undefined) return;

  for (let idx = input.tools.length - 1; idx >= 0; idx -= 1) {
    const toolSpec = input.tools[idx];
    const permitted = isToolAllowedByTurnPolicy({
      toolName: toolSpec.name,
      policy: input.policy,
    });
    if (!permitted) {
      input.tools.splice(idx, 1);
    }
  }
}

/**
 * 判断某条基因变更通知是否归属主人私有文档（USER.md / MEMORY.md），非私有轮次必须过滤。
 * @param noticeText 基因变更提示文本。
 * @returns 属于私有基因文档返回 true。
 */
export function isPrivateGeneNotice(noticeText: string): boolean {
  return /\b(?:USER\.md|MEMORY\.md)\b/iu.test(noticeText);
}
