/**
 * 安全审批统一闸门插件（合并 decision 低思考预审 + approval SEC-01 人工审批硬闸门）：
 * 同时提供 `ctx.decision` 与 `ctx.approval` 两个 Cordis 服务，支持与旧版细粒度插件名
 * `'decision'` / `'approval'` 混配且保持 100% 幂等与零回归。
 */
import type * as cordis from 'cordis';
import * as checks from '../../utils/Checks.ts';
import type { PluginContract } from '../Contract.ts';
import * as approvalMod from './Approval.ts';
import * as decisionMod from './Decision.ts';

export * from './Approval.ts';
export * from './Decision.ts';
export * from './Redlines.ts';

/** 插件唯一标识名称。 */
export const name = 'security-gate';

/** 插件语义化版本号。 */
export const version = '0.8.20';

/** Cordis 前置依赖注入声明（无强依赖，按需协同 resources / sessions / db / http/register）。 */
export const inject = [] as const;

/** 10 秒可读静态插件契约（纯编译期校验对象字面量，零运行时开销）。 */
export const contract = {
  identity: {
    name,
    version,
    layer: 'L1',
    summary: '拉式安全审批统一闸门：Layer-1 硬红线 + decision 防注入预审 + approval 人工/JEV 自动放行漏斗',
  },
  entry: {
    function: 'apply',
    inject,
    optionalInject: ['db'],
    coreServices: ['resources', 'sessions'],
  },
  reads: {
    configKeys: [
      'config.raw.decision.model',
      'config.raw.decision.timeoutMs',
      'config.raw.approval.mode',
      'config.raw.security_gate.approval_mode',
      'plugins[security-gate].decision',
      'plugins[security-gate].approval.timeoutMs',
      'plugins[security-gate].approval.mode',
    ],
    envVars: [],
    tables: ['approval_settings'],
    events: ['http/register'],
  },
  writes: {
    tables: ['approval_settings'],
    sessionMetaKeys: [],
    spawnsSessions: ['decision'],
    events: ['decision/judged', 'approval/requested', 'approval/decided', 'trace/record'],
    services: ['decision', 'approval'],
  },
  exits: {
    routes: [
      'GET /api/approvals',
      'POST /api/approvals/:id/decide',
      'GET /api/approvals/settings',
      'PUT /api/approvals/settings',
    ],
    tools: [],
    gates: [],
    lifecycle: 'restart-only',
  },
  cleanup: 'ctx.effect 分别调用 decision.dispose() 中止在途预审与 approval.dispose() 取消挂起等待器并清定时器；Fastify 路由需重启生效。',
} as const satisfies PluginContract;

/**
 * 挂载 security-gate 安全审批统一闸门插件：依次幂等挂载 decision 预审服务与 approval 审批服务。
 * @param ctx Cordis 插件上下文句柄。
 * @param rawConfig 可选插件配置对象（支持平铺配置或 `{ decision, approval }` 分段配置）。
 */
export function apply(ctx: cordis.Context, rawConfig?: unknown): void {
  let decisionConfig: unknown = rawConfig;
  let approvalConfig: unknown = rawConfig;
  if (checks.isRecord(rawConfig)) {
    if (checks.isRecord(rawConfig.decision)) {
      decisionConfig = rawConfig.decision;
    }
    if (checks.isRecord(rawConfig.approval)) {
      approvalConfig = rawConfig.approval;
    }
  }

  decisionMod.mountDecision({ ctx, rawConfig: decisionConfig });
  approvalMod.mountApproval({ ctx, rawConfig: approvalConfig });
}
