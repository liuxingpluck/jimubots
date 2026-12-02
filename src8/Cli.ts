/**
 * src8 极简命令行对话入口：
 * 使用 Node/Bun 内置 node:util parseArgs 解析参数，经 Cordis 事件总线跑通一次对话。
 */
import * as util from 'node:util';
import * as mainMod from './Main.ts';

/** 解析后的 CLI 启动参数。 */
export interface CliOptions {
  readonly dataDir: string;        /** 数据目录路径（默认 jimubotsData） */
  readonly configPath?: string;    /** 可选显式 config.yaml 路径 */
  readonly botId?: string;         /** 指定使用的机器人 ID 或名称 */
  readonly model?: string;         /** 可选覆盖使用的模型标识（provider/model） */
  readonly trace: boolean;         /** 是否开启竖线时间轴事件追踪（--trace） */
  readonly traceFile?: string;     /** 可选事件 JSONL 落盘路径（--trace-file） */
  readonly message: string;        /** 待发送的对话文本 */
}

/**
 * 使用 Node/Bun 内置 util.parseArgs 解析命令行参数切片为 CliOptions 结构。
 * @param argv 命令行参数切片（不含运行时与脚本路径）。
 * @returns 解析后的 CLI 配置选项。
 */
export function parseCliArgs(argv: readonly string[]): CliOptions {
  const parsed = util.parseArgs({
    args: [...argv],              /** 待解析的命令行参数切片 */
    allowPositionals: true,       /** 允许位置参数作为对话正文 */
    options: {
      data: { type: 'string' },          /** 数据目录路径参数 */
      config: { type: 'string' },        /** 显式 config.yaml 路径参数 */
      bot: { type: 'string' },           /** 机器人 ID 或名称参数 */
      model: { type: 'string' },         /** 模型标识覆盖参数 */
      prompt: { type: 'string' },        /** 可选命名提问文本参数 */
      trace: { type: 'boolean' },        /** 开启竖线时间轴事件追踪开关 */
      'trace-file': { type: 'string' },  /** 可选事件追踪 JSONL 落盘路径 */
    },                                   /** 命名命令行选项声明表 */
  });

  const parts: string[] = [];  //M 合并 --prompt 与位置参数作为最终对话正文
  if (parsed.values.prompt !== undefined) {
    parts.push(parsed.values.prompt);
  }
  parts.push(...parsed.positionals);

  const traceFile = parsed.values['trace-file'];
  return {
    dataDir: parsed.values.data ?? mainMod.DEFAULT_DATA_DIR,       /** 数据目录路径 */
    configPath: parsed.values.config,                              /** 可选显式 config.yaml 路径 */
    botId: parsed.values.bot,                                      /** 指定机器人 ID */
    model: parsed.values.model,                                    /** 可选模型覆盖 */
    trace: parsed.values.trace === true || traceFile !== undefined, /** 开启事件追踪 */
    traceFile,                                                     /** 可选事件落盘路径 */
    message: parts.join(' ').trim(),                               /** 待发送的对话文本 */
  };
}

/**
 * 执行一次命令行对话并输出模型回复文本。
 * @param argv 命令行参数切片。
 * @returns 进程退出码（0 成功，1 执行失败，2 缺少提问内容或未配置模型）。
 */
export async function runCli(argv: readonly string[]): Promise<number> {
  const options = parseCliArgs(argv);
  //G 缺少提问文本时直接打印用法并退出 2，不进入多余交互循环。
  if (options.message.length === 0) {
    console.error(
      '用法：bun src8/Cli.ts [--data <dir>] [--bot <id>] [--model <provider/model>] [--trace] "<提问内容>"',
    );
    return 2;
  }

  const app = await mainMod.createApp8({
    dataDir: options.dataDir,        /** 数据目录路径 */
    configPath: options.configPath,  /** 可选显式 config.yaml 路径 */
    argv,                            /** 透传命令行参数 */
    traceEvents: options.trace,      /** 可选竖线时间轴事件追踪开关 */
    traceFile: options.traceFile,    /** 可选事件 JSONL 落盘路径 */
  });

  try {
    const selectedBot = app.ctx.resources.pickBot(options.botId);
    const activeModel = options.model ?? selectedBot?.model ?? '';
    //G 未指定模型且机器人配置缺少 model 时直接显式报错，绝不回落假实现。
    if (activeModel.length === 0) {
      console.error('[src8] 未指定模型且 config.yaml 对应机器人未配置 model 字段。');
      return 2;
    }
    const systemPrompt = selectedBot?.systemPrompt ?? '';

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
    console.log(
      `[src8] 已加载 ${app.ctx.resources.configPath} | id=${session.row.id} | bot=${botLabel}`
        + ` | model=${activeModel} | providers=${String(Object.keys(app.ctx.resources.config.providers).length)}`,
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
      //G 兜底捕获未处理启动异常并输出简洁错误，防止打印失控堆栈。
      let detail = String(error);
      if (error instanceof Error) {
        detail = error.message;
      }
      console.error(`[src8] 运行失败：${detail}`);
      process.exit(1);
    });
}
