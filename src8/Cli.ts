/**
 * src8 极简命令行对话入口：
 * 无损直读现有 config.yaml，支持单句提问与交互式多轮终端对话，通过 Cordis 事件总线跑通完整会话。
 */
import * as readline from 'node:readline/promises';
import * as mainMod from './Main.ts';
import type { BotConfig, ConfigSnapshot } from './Types.ts';

/** 解析后的 CLI 启动参数。 */
export interface CliOptions {
  readonly dataDir: string;        /** 数据目录路径（默认 jimubotsData） */
  readonly configPath?: string;    /** 可选显式 config.yaml 路径 */
  readonly botId?: string;         /** 指定使用的机器人 ID 或名称 */
  readonly model?: string;         /** 可选覆盖使用的模型标识（provider/model） */
  readonly message?: string;       /** 单轮提问文本（省略则进入终端交互模式） */
}

/**
 * 解析命令行参数切片为 CliOptions 结构。
 * @param argv 命令行参数切片（不含运行时与脚本路径）。
 * @returns 解析后的 CLI 配置选项。
 */
export function parseCliArgs(argv: readonly string[]): CliOptions {
  let dataDir = mainMod.DEFAULT_DATA_DIR;
  let configPath: string | undefined;
  let botId: string | undefined;
  let model: string | undefined;
  const positional: string[] = [];  //M 位置参数拼接为单轮提问文本

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? '';
    if (token === '--data' && argv[index + 1] !== undefined) {
      dataDir = argv[index + 1] ?? dataDir;
      index += 1;
      continue;
    }
    if (token === '--config' && argv[index + 1] !== undefined) {
      configPath = argv[index + 1];
      index += 1;
      continue;
    }
    if (token === '--bot' && argv[index + 1] !== undefined) {
      botId = argv[index + 1];
      index += 1;
      continue;
    }
    if (token === '--model' && argv[index + 1] !== undefined) {
      model = argv[index + 1];
      index += 1;
      continue;
    }
    if (token === '--prompt' && argv[index + 1] !== undefined) {
      positional.push(argv[index + 1] ?? '');
      index += 1;
      continue;
    }
    positional.push(token);
  }

  const cleanMessage = positional.join(' ').trim();
  let message: string | undefined;
  if (cleanMessage.length > 0) {
    message = cleanMessage;
  }
  return {
    dataDir,      /** 数据目录路径 */
    configPath,   /** 可选显式 config.yaml 路径 */
    botId,        /** 指定机器人 ID */
    model,        /** 可选模型覆盖 */
    message,      /** 单轮提问文本 */
  };
}

/**
 * 按 CLI 参数从 config.yaml 中定位目标机器人配置（未指定时默认取第一个机器人）。
 * @param config 已加载的配置快照。
 * @param botId 可选机器人 ID 或显示名。
 * @returns 命中的 BotConfig 或 undefined。
 */
function pickBot(config: ConfigSnapshot, botId: string | undefined): BotConfig | undefined {
  if (botId !== undefined) return config.bots.find((bot) => bot.id === botId || bot.name === botId);

  return config.bots[0];
}

/**
 * 执行一轮命令行会话并输出回复文本。
 * @param app 已启动的 src8 应用实例。
 * @param options 解析后的 CLI 参数。
 * @returns 进程退出码（0 表示成功，1 表示模型调用失败）。
 */
export async function runCli(argv: readonly string[]): Promise<number> {
  const options = parseCliArgs(argv);
  const app = await mainMod.createApp8({
    dataDir: options.dataDir,        /** 数据目录路径 */
    configPath: options.configPath,  /** 可选显式 config.yaml 路径 */
    argv,                            /** 透传命令行参数 */
  });

  try {
    const selectedBot = pickBot(app.ctx.resources.config, options.botId);
    const activeModel = options.model ?? selectedBot?.model ?? 'mock/echo';
    const systemPrompt = selectedBot?.systemPrompt ?? '';

    //M 通过关口一事件为本轮会话注入机器人系统提示词（纯事件协作示范）。
    if (systemPrompt.length > 0) {
      app.ctx.on('session/before-model', (request) => {
        request.system.push(systemPrompt);
      }, { prepend: true });
    }

    const session = app.ctx.sessions.create({ model: activeModel });
    const botLabel = selectedBot?.name ?? 'default';
    console.log(
      `[src8] 已加载 ${app.ctx.resources.configPath} | bot=${botLabel} | model=${activeModel}`
        + ` | providers=${String(Object.keys(app.ctx.resources.config.providers).length)}`
        + ` | plugins=${app.ctx.resources.listOnlinePlugins().map((p) => p.name).join(',')}`,
    );

    //M 模式 1：单轮命令行提问，跑完即退出。
    if (options.message !== undefined) {
      session.send(options.message);
      const row = await session.run();
      console.log(row.reply);
      if (row.state === 'done') return 0;

      return 1;
    }

    //M 模式 2：终端多轮交互对话，输入 exit 或 quit 优雅退出。
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      console.log('[src8] 进入交互模式（输入 exit 或 quit 退出）');
      for (;;) {
        const userLine = (await rl.question('\n你> ')).trim();
        if (userLine.length === 0) {
          continue;
        }
        if (userLine === 'exit' || userLine === 'quit') {
          break;
        }
        session.send(userLine);
        const row = await session.run();
        console.log(`\n${botLabel}> ${row.reply}`);
      }
    } finally {
      rl.close();
    }
    return 0;
  } finally {
    await app.close();
  }
}

if (import.meta.main) {
  runCli(process.argv.slice(2))
    .then((exitCode) => process.exit(exitCode))
    .catch((error: unknown) => {
      let detail = String(error);
      if (error instanceof Error) {
        detail = error.message;
      }
      console.error(`[src8] 运行失败：${detail}`);
      process.exit(1);
    });
}
