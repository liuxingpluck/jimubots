/**
 * src8 极简命令行对话入口：
 * 由 Resources 无损直读现有 config.yaml，传入一句话即可经 Cordis 事件总线跑通一次对话。
 */
import * as mainMod from './Main.ts';

/** 解析后的 CLI 启动参数。 */
export interface CliOptions {
  readonly dataDir: string;        /** 数据目录路径（默认 jimubotsData） */
  readonly configPath?: string;    /** 可选显式 config.yaml 路径 */
  readonly botId?: string;         /** 指定使用的机器人 ID 或名称 */
  readonly model?: string;         /** 可选覆盖使用的模型标识（provider/model） */
  readonly message: string;        /** 待发送的对话文本 */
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
  const positional: string[] = [];  //M 位置参数拼接为对话文本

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

  return {
    dataDir,                               /** 数据目录路径 */
    configPath,                            /** 可选显式 config.yaml 路径 */
    botId,                                 /** 指定机器人 ID */
    model,                                 /** 可选模型覆盖 */
    message: positional.join(' ').trim(),  /** 待发送的对话文本 */
  };
}

/**
 * 执行一次命令行对话并输出模型回复文本。
 * @param argv 命令行参数切片。
 * @returns 进程退出码（0 成功，1 执行失败，2 缺少提问内容）。
 */
export async function runCli(argv: readonly string[]): Promise<number> {
  const options = parseCliArgs(argv);
  //G 缺少提问文本时输出用法提示并返回参数错误码 2。
  if (options.message.length === 0) {
    console.error('用法：bun src8/Cli.ts [--data <dir>] [--bot <id>] [--model <provider/model>] "<提问内容>"');
    return 2;
  }

  const app = await mainMod.createApp8({
    dataDir: options.dataDir,        /** 数据目录路径 */
    configPath: options.configPath,  /** 可选显式 config.yaml 路径 */
    argv,                            /** 透传命令行参数 */
  });

  try {
    const selectedBot = app.ctx.resources.pickBot(options.botId);
    const activeModel = options.model ?? selectedBot?.model ?? '';
    //G 命令行与机器人配置均未指定模型时直接退出，严禁回落假模型。
    if (activeModel.length === 0) {
      console.error('[src8] 未指定模型且 config.yaml 对应机器人未配置 model 字段。');
      return 2;
    }
    const systemPrompt = selectedBot?.systemPrompt ?? '';

    //M 仅当机器人配置了系统提示词时，在 session/before-model 前置注入并登记监听。
    if (systemPrompt.length > 0) {
      app.ctx.resources.recordEventBinding({
        event: 'session/before-model',  /** 前置注入提示词事件 */
        module: 'cli',                  /** 所属模块名称 */
        handler: 'injectSystemPrompt',  /** 响应函数名称 */
      });
      app.ctx.on('session/before-model', (request) => {
        request.system.push(systemPrompt);
      });
    }

    const session = app.ctx.sessions.create({ model: activeModel });
    const botLabel = selectedBot?.name ?? 'default';
    const providerCount = Object.keys(app.ctx.resources.config.providers).length;
    const onlinePlugins = app.ctx.resources.listOnlinePlugins().map((p) => p.name).join(',');
    const manifestCount = app.ctx.resources.listModuleManifests().length;
    console.log(
      `[src8] 已加载 ${app.ctx.resources.configPath} | bot=${botLabel} | model=${activeModel}`
        + ` | providers=${String(providerCount)} | manifests=${String(manifestCount)} | plugins=${onlinePlugins}`,
    );

    session.send(options.message);
    const row = await session.run();
    console.log(row.reply);
    if (row.state === 'done') return 0;

    return 1;
  } finally {
    await app.close();
  }
}

if (import.meta.main) {
  runCli(process.argv.slice(2))
    .then((exitCode) => process.exit(exitCode))
    .catch((error: unknown) => {
      //G 捕获 CLI 未处理异常并统一输出可读错误摘要后返回退出码 1。
      let detail = String(error);
      if (error instanceof Error) {
        detail = error.message;
      }
      console.error(`[src8] 运行失败：${detail}`);
      process.exit(1);
    });
}
