/**
 * 离线回声与四关口验证插件：注册 echo_upper 工具（含完整参数 Schema）并仅追踪 mock/* 关口轨迹，防内存泄漏。
 */
import type * as cordis from 'cordis';
import type { AnsweredRequest, ChatRequest } from '../../Sessions.ts';
import type { ToolDone, ToolGate } from '../../Tools.ts';
import type { PluginContract } from '../Contract.ts';

/** 插件唯一标识名称。 */
export const name = 'mock-echo';

/** 插件语义化版本号。 */
export const version = '0.1.0';

/** Cordis 注入依赖（需等待 tools 与 sessions 骨架服务就绪）。 */
export const inject = ['tools', 'sessions'] as const;

/** 10 秒可读静态插件契约（纯编译期校验对象字面量，零运行时开销）。 */
export const contract = {
  identity: {
    name,
    version,
    layer: 'test',
    summary: '离线回声与四关口闭环验证测试辅助插件（仅测试启用）',
  },
  entry: {
    function: 'apply',
    inject,
    optionalInject: [],
    coreServices: ['tools', 'sessions'],
  },
  reads: {
    configKeys: [],
    envVars: [],
    tables: [],
    events: [
      'ready',
      'session/before-model',
      'session/after-model',
      'session/before-tool',
      'session/after-tool',
    ],
  },
  writes: {
    tables: [],
    sessionMetaKeys: [],
    spawnsSessions: [],
    events: [],
    services: [],
  },
  exits: {
    routes: [],
    tools: ['echo_upper'],
    gates: [
      'session/before-model',
      'session/after-model',
      'session/before-tool',
      'session/after-tool',
    ],
    lifecycle: 'hot-reloadable',
  },
  cleanup: 'echo_upper 工具经 Tools.ts ctx.effect 自动注销；测试间可通过 resetTrace() 重置环形缓冲。',
} as const satisfies PluginContract;

/** 环形追踪数组最大保留条数，防止长期运行内存无界增长。 */
export const MAX_TRACE_ENTRIES = 200;

/** 记录最近运行期间经过的 mock/* 关口轨迹（供测试与调试观测）。 */
export const lastTrace: string[] = [];

/** 触发工具调用的用户消息前缀。 */
const TOOL_TRIGGER_PREFIX = 'use-tool:';

/**
 * 向环形追踪数组写入单条事件，超出上限时淘汰最旧条目。
 * @param entry 事件标签。
 */
function pushTrace(entry: string): void {
  //M 超出上限时剔除头部最旧记录，保持固定环形缓冲大小。
  if (lastTrace.length >= MAX_TRACE_ENTRIES) {
    lastTrace.splice(0, lastTrace.length - MAX_TRACE_ENTRIES + 1);
  }
  lastTrace.push(entry);
}

/**
 * 清空最近一次关口轨迹记录。
 */
export function resetTrace(): void {
  lastTrace.length = 0;
}

/**
 * 挂载 mock-echo 插件：登记示例工具并监听 ready 及 mock/* 的四个会话关口。
 * @param ctx Cordis 插件上下文。
 */
export function apply(ctx: cordis.Context): void {
  //M 登记示例工具 echo_upper：将文本转为大写并加前缀返回（附完整 JSON Schema）。
  ctx.tools.register({
    name: 'echo_upper',                         /** 工具唯一名 */
    description: '将输入文本转为大写并返回（离线闭环验证专用工具）',    /** 透传给模型的工具描述 */
    parameters: {
      type: 'object',    /** 入参根节点类型 */
      properties: {
        text: { type: 'string', description: '待转为大写的原始文本' },    /** 待转大写原始文本字段 */
      },
      required: ['text'],               /** 必填入参字段列表 */
      additionalProperties: false,      /** 禁止多余未声明参数 */
    },
    requiredParams: ['text'],           /** 运行期必填参数校验列表 */
    sessionKinds: ['front', 'work'],    /** 允许前台与后台工作会话调用 */
    /** 执行工具：校验 text 为字符串并返回 `UPPER:<TEXT>`。 */
    run(args) {
      const raw = args.text;
      //G 参数类型守卫：拒绝非字符串入参。
      if (typeof raw !== 'string') {
        throw new Error('text 必须为字符串');
      }
      return `UPPER:${raw.toUpperCase()}`;
    },
  });

  //M 监听开工通知事件 ready。
  ctx.on('ready', () => {
    pushTrace('ready');
  });

  //M 关口一（before-model）：仅接管并记录 mock/* 模型请求。
  ctx.on('session/before-model', (req: ChatRequest) => {
    //G 非 mock/* 模型交给 model-pi 等真实模型插件处理。
    if (!req.model.startsWith('mock/')) return;

    pushTrace(`before-model:${req.session.row.steps}`);
    //G 已有上游插件写入 answer 时直接放行。
    if (req.answer !== undefined) return;

    const latest = req.messages[req.messages.length - 1];
    if (latest === undefined) {
      req.answer = {
        text: 'mock:empty',    /** 无消息时的空会话占位回复 */
        toolCalls: [],         /** 无工具调用 */
      };
      return;
    }

    //M 收到工具结果后汇总为最终自然语言回答。
    if (latest.role === 'toolResult') {
      req.answer = {
        text: `final(${latest.text})`,    /** 包装工具结果作为最终自然语言回答 */
        toolCalls: [],                    /** 工具闭环已完成，不再继续调工具 */
      };
      return;
    }

    //M 用户消息带 use-tool: 前缀时，第一步主动发起 echo_upper 工具调用。
    if (latest.role === 'user' && latest.text.startsWith(TOOL_TRIGGER_PREFIX)) {
      const payload = latest.text.slice(TOOL_TRIGGER_PREFIX.length).trim();
      req.answer = {
        text: 'calling echo_upper',
        //M 构造单步工具调用指令，触发关口三与关口四验证。
        toolCalls: [{ id: `call_${req.session.row.steps}`, name: 'echo_upper', arguments: { text: payload } }],
      };
      return;
    }

    //M 普通文本消息直接回声返回。
    req.answer = {
      text: `echo:${latest.text}`,    /** 带 mock 前缀的回声回复 */
      toolCalls: [],                  /** 不发起任何工具调用 */
    };
  });

  //M 关口二（after-model）：仅记录 mock/* 模型响应。
  ctx.on('session/after-model', (req: AnsweredRequest) => {
    if (!req.model.startsWith('mock/')) return;

    pushTrace(`after-model:${req.session.row.steps}`);
  });

  //M 关口三（before-tool）：仅记录 mock/* 会话的工具拦截检查。
  ctx.on('session/before-tool', (gate: ToolGate) => {
    if (!gate.session.row.model.startsWith('mock/')) return;

    pushTrace(`before-tool:${gate.call.name}`);
  });

  //M 关口四（after-tool）：仅记录 mock/* 会话的工具执行结果。
  ctx.on('session/after-tool', (done: ToolDone) => {
    if (!done.session.row.model.startsWith('mock/')) return;

    //M 区分工具成功与失败标签，供闭环测试断言。
    let tag = 'ok';
    if (done.outcome.isError) {
      tag = 'err';
    }
    pushTrace(`after-tool:${done.call.name}:${tag}`);
  });
}
