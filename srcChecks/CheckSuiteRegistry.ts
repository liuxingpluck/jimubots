/**
 * 积木 AI 自检门禁插件清单注册表与运行时探针总调度器（归属 src/checks/，供 src/Check_App.ts 调用）：
 * 1. 核心职责：集中维护全仓插件 ModuleManifest、fileEmits 对账映射、裸访问拦截服务名表与全部运行时探针调度；
 * 2. 拆出原因：保持 Check_App.ts 严格低于 600 行红线并清晰分层管理探针模块；
 * 3. 核心导出：BARE_SERVICE_NAMES / EXPECTED_CORE_MANIFEST_NAMES / buildStaticCheckCatalog / runAllProbeSuites。
 */
import type * as fastify from 'fastify';
import * as attachmentProbes from './CheckAttachmentProbes.js';
import * as vgrProbes from './CheckVgrProbes.js';
import * as mainEntry from '../src/Main.js';
import * as aobbPlugin from '../src/plugins/aobb/Index.js';
import * as botsPlugin from '../src/plugins/bots/Index.js';
import * as builtinToolsPlugin from '../src/plugins/builtin-tools/Index.js';
import * as feishuPlugin from '../src/plugins/ch_feishu/Index.js';
import * as webApiPlugin from '../src/plugins/ch_web_api/Index.js';
import * as checklistPlugin from '../src/plugins/checklist/Index.js';
import * as decisionPlugin from '../src/plugins/decision/Index.js';
import * as modelRunnerPlugin from '../src/plugins/model-runner/Index.js';
import * as schedulerPlugin from '../src/plugins/scheduler/Index.js';
import * as sessionStorePlugin from '../src/plugins/session-store/Index.js';
import * as storePlugin from '../src/plugins/store/Index.js';
import * as workspacesPlugin from '../src/plugins/workspaces/Index.js';
import * as resourcesPlugin from '../src/Resources.js';
import * as sessionsPlugin from '../src/sessions/Sessions.js';
import * as toolsPlugin from '../src/Tools.js';
import type { ModuleManifest } from '../src/types/Types.ts';
import * as appendInboxProbes from './CheckAppendInboxProbes.js';
import * as audit590Probes from './CheckAudit590Probes.js';
import * as auditDbWebProbes from './CheckAuditDbWebProbes.js';
import * as botsProbes from './CheckBotsProbes.js';
import * as checklistProbes from './CheckChecklistProbes.js';
import * as feishuProbes from './CheckFeishuProbes.js';
import * as kbVaultAobbProbes from './CheckKbVaultAndAobbProbes.js';
import * as p0Probes from './CheckP0Probes.js';
import * as p1Probes from './CheckP1Probes.js';
import * as promptBotTraceProbes from './CheckPromptBotTraceProbes.js';
import * as checkProbes from './CheckRuntimeProbes.js';
import * as schedulerProbes from './CheckSchedulerProbes.js';
import * as serveMobileProbes from './CheckServeAndMobileProbes.js';
import * as thinkingReadableProbes from './CheckThinkingAndReadableProbes.js';
import * as toolsProbes from './CheckToolsProbes.js';
import * as workspacesProbes from './CheckWorkspacesProbes.js';

/** 禁止业务源码通过 `ctx.<service>` 裸访问的受控服务键名列表。 */
export const BARE_SERVICE_NAMES: readonly string[] = [
  'resources', 'tools', 'sessions', 'builtinTools', 'aobb', 'model', 'store', 'sessionStore',
  'webApi', 'bots', 'feishu', 'workspaces', 'checklist', 'scheduler', 'decision',
];

/** 默认启动装配后必须在 Resources 中登记的核心插件名称列表。 */
export const EXPECTED_CORE_MANIFEST_NAMES: readonly string[] = [
  'resources', 'tools', 'sessions', 'builtin-tools', 'aobb', 'store', 'session-store',
  'model-runner', 'bots', 'workspaces', 'checklist', 'scheduler', 'decision', 'ch_web_api', 'app',
];

/**
 * 构建静态架构对账所需的全仓插件清单列表与按文件声明发出事件映射表。
 * 调用方：由 src/Check_App.ts 的 runChecks 调用。
 * @returns 包含全部插件清单与 fileEmits 映射的结果对象。
 */
export function buildStaticCheckCatalog(): {
  readonly manifests: readonly ModuleManifest[];                      /** 全仓插件自声明能力清单列表 */
  readonly fileEmits: ReadonlyMap<string, ReadonlySet<string>>;       /** 文件路径到声明发出事件名的只读映射 */
} {
  const manifests: readonly ModuleManifest[] = [
    resourcesPlugin.Resources.manifest,
    toolsPlugin.Tools.manifest,
    sessionsPlugin.Sessions.manifest,
    builtinToolsPlugin.BuiltinTools.manifest,
    aobbPlugin.AobbPlugin.manifest,
    storePlugin.Store.manifest,
    sessionStorePlugin.SessionStore.manifest,
    modelRunnerPlugin.ModelRunner.manifest,
    schedulerPlugin.Scheduler.manifest,
    botsPlugin.Bots.manifest,
    workspacesPlugin.Workspaces.manifest,
    checklistPlugin.Checklist.manifest,
    decisionPlugin.Decision.manifest,
    webApiPlugin.WebApiChannel.manifest,
    feishuPlugin.ChFeishu.manifest,
    mainEntry.APP_MANIFEST,
  ];
  const fileEmits = new Map<string, ReadonlySet<string>>([
    ['Resources.js', new Set(resourcesPlugin.Resources.manifest.emits.map((spec) => spec.event))],
    ['Tools.js', new Set(toolsPlugin.Tools.manifest.emits.map((spec) => spec.event))],
    ['sessions/Sessions.js', new Set(sessionsPlugin.Sessions.manifest.emits.map((spec) => spec.event))],
    [
      'plugins/builtin-tools/Index.js',
      new Set(builtinToolsPlugin.BuiltinTools.manifest.emits.map((spec) => spec.event)),
    ],
    ['plugins/aobb/Index.js', new Set(aobbPlugin.AobbPlugin.manifest.emits.map((spec) => spec.event))],
    ['plugins/store/Index.js', new Set(storePlugin.Store.manifest.emits.map((spec) => spec.event))],
    [
      'plugins/session-store/Index.js',
      new Set(sessionStorePlugin.SessionStore.manifest.emits.map((spec) => spec.event)),
    ],
    ['plugins/model-runner/Index.js', new Set(modelRunnerPlugin.ModelRunner.manifest.emits.map((spec) => spec.event))],
    ['plugins/bots/Index.js', new Set(botsPlugin.Bots.manifest.emits.map((spec) => spec.event))],
    ['plugins/workspaces/Index.js', new Set(workspacesPlugin.Workspaces.manifest.emits.map((spec) => spec.event))],
    ['plugins/checklist/Index.js', new Set(checklistPlugin.Checklist.manifest.emits.map((spec) => spec.event))],
    ['plugins/decision/Index.js', new Set(decisionPlugin.Decision.manifest.emits.map((spec) => spec.event))],
    ['plugins/scheduler/Index.js', new Set(schedulerPlugin.Scheduler.manifest.emits.map((spec) => spec.event))],
    ['plugins/ch_web_api/Index.js', new Set(webApiPlugin.WebApiChannel.manifest.emits.map((spec) => spec.event))],
    ['plugins/ch_feishu/Index.js', new Set(feishuPlugin.ChFeishu.manifest.emits.map((spec) => spec.event))],
    ['Main.js', new Set(mainEntry.APP_MANIFEST.emits.map((spec) => spec.event))],
  ]);
  return { manifests, fileEmits };
}

/**
 * 串联执行全部子系统与阶段一扩展能力回归探针套件。
 * 调用方：由 src/Check_App.ts 的 checkRuntimeContracts 调用。
 * @param params 错误收集数组与提取 Fastify 测试实例回调。
 * @returns 全部探针执行完成承诺。
 */
export async function runAllProbeSuites(params: {
  readonly errors: string[];                                          /** 契约违例消息收集数组 */
  readonly getFastify: (ctx: unknown) => fastify.FastifyInstance;     /** 提取 Fastify 实例回调 */
}): Promise<void> {
  const { errors, getFastify } = params;
  await checkProbes.检查两级会话日志(errors);
  await checkProbes.检查存储与HTTP渠道({ errors, getFastify });
  await botsProbes.检查三段式提示词注入({ errors });
  await botsProbes.检查连发合并与并发会话操控({ errors, getFastify });
  await p0Probes.检查聊天归档({ errors });
  await p0Probes.检查工具链补全与串行不短路({ errors });
  await p0Probes.检查本机来源校验({ errors, getFastify });
  await p0Probes.检查会话地图与分叉血缘({ errors, getFastify });
  p0Probes.检查单调编号与配置脱敏({ errors });
  await p1Probes.检查超长会话恢复与停机刷盘({ errors });
  await p1Probes.检查模型重试与步数停机({ errors });
  await toolsProbes.检查内建工具与开发路由({ errors, getFastify });
  await appendInboxProbes.检查队列与统一收件({ errors });
  await feishuProbes.检查飞书渠道探针({ errors, getFastify });
  await audit590Probes.检查590安全与并发边界({ errors });
  await auditDbWebProbes.检查590索引编辑器与多Bot迁移({ errors });
  await workspacesProbes.检查工作区插件闭环({ errors, getFastify });
  await checklistProbes.检查工作清单插件闭环({ errors, getFastify });
  await schedulerProbes.检查定时扫描插件闭环({ errors, getFastify });
  await promptBotTraceProbes.检查提示词配置与树形轨迹({ errors, getFastify });
  await serveMobileProbes.检查手机版托管与Serve入口({ errors, getFastify });
  await attachmentProbes.检查附件托管闭环({ errors, getFastify });
  await vgrProbes.检查Vgr网关与界面闭环({ errors, getFastify });
  await thinkingReadableProbes.检查思考强度与可读审计文档({ errors });
  await kbVaultAobbProbes.检查阶段一扩展能力({ errors });
}
