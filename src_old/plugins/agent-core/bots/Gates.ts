/**
 * Bots 生命周期事件与三道核心关口处理函数模块（归属 `agent-core/bots` L7 层）：
 * 封装 `config/reloaded`、`session/before-model`、`session/after-model` 与 `session/before-tool` 实际执行体，
 * 由 `Bots.ts` 构造函数按严格顺序同步注册。
 */
import type { ChatRequest } from '../../../Sessions.ts';
import type { ToolGate } from '../../../Tools.ts';
import * as sessionHelpers from '../../../utils/SessionHelpers.ts';
import * as turnPolicyMod from '../TurnPolicy.ts';
import * as promptAssembly from './PromptAssembly.ts';
import type { BotsRuntime } from './Runtime.ts';
import * as sessionCodec from './SessionCodec.ts';

/**
 * 配置热重载处理器：原子刷新机器人配置列表并同步入站合并窗口。
 * @param rt Bots 运行时状态容器。
 */
export function handleConfigReloaded(rt: BotsRuntime): void {
  try {
    rt.syncBotsFromConfig();
    rt.ingress.syncFromConfig();
  } catch (err: unknown) {
    console.warn(`[bots] 配置热重载机器人校验失败，已保留原有效机器人列表：${sessionHelpers.getErrorSummary(err)}`);
  }
}

/**
 * 关口一（前置优先）处理器：委托 `PromptAssembly` 完成系统词、窗口、附件与工具裁切。
 * @param rt Bots 运行时状态容器。
 * @param req 模型调用前的可变请求载荷。
 */
export async function handleBeforeModel(rt: BotsRuntime, req: ChatRequest): Promise<void> {
  await promptAssembly.applyBeforeModelGate(rt, req);
}

/**
 * 关口二处理器：模型返回后拦截 guest 访客会话中的任何工具调用，并核验 front 会话思考强度上限。
 * @param rt Bots 运行时状态容器。
 * @param req 模型返回后的请求载荷。
 */
export function handleAfterModel(rt: BotsRuntime, req: ChatRequest): void {
  const sid = req.session.row.id;
  if (req.session.row.kind === 'guest' || rt.activeGuestPeerSessions.has(sid)) {
    if (req.answer !== undefined && req.answer.toolCalls.length > 0) {
      req.answer.toolCalls.length = 0;
      if (req.answer.text.trim().length === 0) {
        req.answer.text = '您好，请问有什么可以帮您？';
      }
    }
    return;
  }

  if (req.session.row.kind !== 'front') return;

  const wasClamped = sessionCodec.guardFrontSessionMeta(req.session.row.meta);
  if (wasClamped) {
    rt.clampedThinkingSessions.add(req.session.row.id);
    rt.autoThinkingSessions.delete(req.session.row.id);
  }
}

/**
 * 关口三（前置优先）处理器：对 PeerApi 访客会话及飞书非主人 guest 轮次强制拒绝越权工具调用（纵深防御）。
 * @param rt Bots 运行时状态容器。
 * @param gate 工具执行前拦截载荷。
 */
export function handleBeforeTool(rt: BotsRuntime, gate: ToolGate): void {
  if (gate.session.row.kind === 'guest' || rt.activeGuestPeerSessions.has(gate.session.row.id)) {
    gate.stop = undefined;
    gate.deny = '访客客服会话禁止调用任何系统工具';
    return;
  }
  const activePolicy =
    rt.activeTurnPolicies.get(gate.session.row.id) ?? turnPolicyMod.readSessionTurnPolicy(gate.session);
  if (
    activePolicy !== undefined
    && !turnPolicyMod.isToolAllowedByTurnPolicy({ toolName: gate.call.name, policy: activePolicy })
  ) {
    gate.stop = undefined;
    gate.deny = `非主人访客轮次禁止调用受限工具：${gate.call.name}`;
  }
}
