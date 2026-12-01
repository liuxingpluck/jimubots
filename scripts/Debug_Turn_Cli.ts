/**
 * JimuBots #354 纯内核直连对话调试 CLI（scripts/Debug_Turn_Cli.ts）：
 * 1. 仅拉起第 1 圈纯内核（`createApp({ dataDir, startHttp: false, plugins: kernelPlugins })`），不启 HTTP 服务、不连飞书 WebSocket；
 * 2. 直接调用 `ctx.bots.receiveMessage` 跑完一轮 `#debug` 对话，并通过 `stackdoc/collect` 事件桥提取全量脱敏跨度与真实变量；
 * 3. 严守 SEC-02 脱敏与零硬编码原则，结束后优雅执行 `app.close()` 退出。
 *
 * 用法：
 *   bun scripts/Debug_Turn_Cli.ts --data <dataDir> [--bot assistant] [--session <id>]
 *     [--model <m>] [--json] "#debug 请问你是什么模型？"
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as mainMod from '../src/Main.ts';
import type { StackDocCollectRequest } from '../src/types/StackDoc.ts';
import * as checks from '../src/utils/Checks.ts';
import * as configIO from '../src/utils/ConfigIO.ts';
import * as paramDiff from '../src/utils/ParamDiff.ts';

/** CLI 解析后的运行参数。 */
export interface DebugTurnCliOptions {
  readonly dataDir: string;        /** 数据目录路径（必填） */
  readonly bot?: string;           /** 可选目标机器人 ID 或名称 */
  readonly sessionId?: string;     /** 可选指定会话 ID */
  readonly model?: string;         /** 可选覆盖模型标识 */
  readonly jsonOutput: boolean;    /** 是否以纯 JSON 输出采集结果 */
  readonly text: string;           /** 用户输入的对话消息文本 */
}

/** 纯内核模式下自动排除的外圈网络/托管插件集合（不启 HTTP/飞书/协作/子进程）。 */
const OUTER_RING_PLUGINS = new Set<string>([
  'feishu',
  'web-api',
  'auth',
  'programs',
  'collab',
  'peer-node',
  'playground',
  'jev-decision',
]);

/**
 * 解析 `Debug_Turn_Cli.ts` 命令行参数（支持 `--data`、`--bot`、`--session`、`--model`、`--json` 及位置消息正文）。
 * @param rawArgs 命令行参数切片（不含运行时与脚本路径）。
 * @returns 强类型解析后的选项对象。
 */
export function parseDebugTurnCliArgs(rawArgs: readonly string[]): DebugTurnCliOptions {
  let dataDir = '';
  let bot: string | undefined;
  let sessionId: string | undefined;
  let model: string | undefined;
  let jsonOutput = false;
  const positional: string[] = [];

  for (let i = 0; i < rawArgs.length; i += 1) {
    const token = rawArgs[i] ?? '';
    if (token === '--json') {
      jsonOutput = true;
      continue;
    }
    if (token === '--data' || token === '--bot' || token === '--session' || token === '--model') {
      const nextVal = rawArgs[i + 1];
      if (nextVal === undefined || nextVal.startsWith('--')) {
        throw new Error(`参数 ${token} 缺少取值`);
      }
      if (token === '--data') {
        dataDir = nextVal.trim();
      }
      if (token === '--bot') {
        bot = nextVal.trim();
      }
      if (token === '--session') {
        sessionId = nextVal.trim();
      }
      if (token === '--model') {
        model = nextVal.trim();
      }
      i += 1;
      continue;
    }
    positional.push(token);
  }

  const text = positional.join(' ').trim();
  if (dataDir.length === 0) {
    throw new Error('缺少必填参数 --data <dataDir>');
  }
  if (text.length === 0) {
    throw new Error('缺少对话消息正文（例如 "#debug 请问你是什么模型？"）');
  }
  return {
    dataDir,
    ...(bot !== undefined && bot.length > 0 && { bot }),
    ...(sessionId !== undefined && sessionId.length > 0 && { sessionId }),
    ...(model !== undefined && model.length > 0 && { model }),
    jsonOutput,
    text,
  };
}

/**
 * 基于 `<dataDir>/config.yaml` 解析纯第 1 圈内核插件列表（排除外圈网络插件，强制保留 `db` / `trace` / `agent-core`）。
 * @param dataDir 数据根目录路径。
 * @returns 待挂载的内核插件名列表。
 */
export function resolveKernelPluginsForDataDir(dataDir: string): string[] {
  const absRoot = path.resolve(dataDir);
  const configPath = path.join(absRoot, 'config.yaml');
  let configured: string[] = ['db', 'trace', 'agent-core'];
  if (fs.existsSync(configPath)) {
    const cfg = configIO.readConfigFromDisk(configPath);
    configured = cfg.plugins.map((entry) => entry.name);
  }

  const kernelPlugins: string[] = [];
  for (const name of configured) {
    if (OUTER_RING_PLUGINS.has(name)) {
      continue;
    }
    if (!kernelPlugins.includes(name)) {
      kernelPlugins.push(name);
    }
  }
  for (const required of ['db', 'trace', 'agent-core']) {
    if (!kernelPlugins.includes(required)) {
      kernelPlugins.push(required);
    }
  }
  return kernelPlugins;
}

/**
 * 格式化并打印一轮纯内核 `#debug` 对话的回复摘要与全链路捕获跨度及变量（全部经过 SEC-02 脱敏）。
 * @param options 已解析的 CLI 运行参数。
 * @returns 进程退出码（0 表示成功）。
 */
export async function runDebugTurnCli(options: DebugTurnCliOptions): Promise<number> {
  checks.checkServeOptions({ dataDir: options.dataDir });
  const kernelPlugins = resolveKernelPluginsForDataDir(options.dataDir);
  const app = await mainMod.createApp({
    dataDir: options.dataDir,
    startHttp: false,
    plugins: kernelPlugins,
    argv: process.argv.slice(2),
  });

  try {
    const botsSvc = app.ctx.get('bots');
    if (botsSvc === undefined) {
      throw new Error('agent-core（bots）服务未挂载，无法执行直连对话');
    }

    const result = await botsSvc.receiveMessage({
      text: options.text,
      bot: options.bot,
      sessionId: options.sessionId,
      model: options.model,
      debug: true,
      actor: {
        verified: true,
        isLocal: true,
        role: 'boss_admin',
        reason: 'debug_turn_cli',
      },
    });

    const collectReq: StackDocCollectRequest = {
      chainId: 'turn',
      sessionId: result.sessionId,
      maxSpans: 512,
      spans: [],
      nodeParams: [],
      pluginOrder: [],
      recentSessions: [],
      recentTurns: [],
      responded: false,
    };
    await app.ctx.serial('stackdoc/collect', collectReq);

    const paramsMap = new Map(collectReq.nodeParams.map((item) => [item.spanId, item]));
    const safeReply = paramDiff.redactParamString(result.reply, 4000).text;
    const safeInput = paramDiff.redactParamString(options.text, 2000).text;

    if (options.jsonOutput) {
      const payload = {
        ok: result.ok,
        bot: result.bot,
        sessionId: result.sessionId,
        status: result.status,
        steps: result.steps,
        input: safeInput,
        reply: safeReply,
        kernelPlugins,
        spans: collectReq.spans.map((span) => {
          const pair = paramsMap.get(span.spanId);
          return {
            ...span,
            paramsBefore: pair?.paramsBefore ?? null,
            paramsAfter: pair?.paramsAfter ?? null,
          };
        }),
      };
      console.log(JSON.stringify(payload, null, 2));
      return 0;
    }

    const toolCountStr = String(result.toolRecords.length);
    console.log('============================================================');
    console.log(`[debug-turn-cli] 纯第 1 圈内核直连调试完成（plugins=${kernelPlugins.join(', ')}）`);
    console.log(`  bot       : ${result.bot}`);
    console.log(`  sessionId : ${result.sessionId}`);
    console.log(`  status    : ${result.status} (steps=${String(result.steps)}, tools=${toolCountStr})`);
    console.log(`  input     : ${safeInput}`);
    console.log(`  reply     : ${safeReply}`);
    console.log(`  spans     : ${String(collectReq.spans.length)} 条`);
    console.log('============================================================');

    for (let idx = 0; idx < collectReq.spans.length; idx += 1) {
      const span = collectReq.spans[idx];
      if (span === undefined) {
        continue;
      }
      const pair = paramsMap.get(span.spanId);
      let durText = '-';
      if (span.durationMs !== null) {
        durText = `${span.durationMs.toFixed(1)}ms`;
      }
      console.log(
        `\n[${String(idx + 1)}/${String(collectReq.spans.length)}] ${span.anchorKey} `
          + `(status=${span.status}, dur=${durText}, step=${String(span.stepIndex)})`,
      );
      if (pair !== undefined && pair.paramsBefore !== null) {
        console.log(`  before: ${JSON.stringify(pair.paramsBefore, null, 2)}`);
      }
      if (pair !== undefined && pair.paramsAfter !== null) {
        console.log(`  after : ${JSON.stringify(pair.paramsAfter, null, 2)}`);
      }
    }
    return 0;
  } finally {
    await app.close();
  }
}

const isCliEntry =
  process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isCliEntry) {
  try {
    const opts = parseDebugTurnCliArgs(process.argv.slice(2));
    const exitCode = await runDebugTurnCli(opts);
    process.exit(exitCode);
  } catch (err: unknown) {
    let reason = String(err);
    if (err instanceof Error) {
      reason = err.message;
    }
    console.error(`[debug-turn-cli] 执行失败：${reason}`);
    console.error(
      '用法：bun scripts/Debug_Turn_Cli.ts --data <dataDir> [--bot <id>]'
        + ' [--session <id>] [--model <m>] [--json] "<message>"',
    );
    process.exit(2);
  }
}
