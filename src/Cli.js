// @ts-check
/**
 * 积木 AI 极简命令行对话入口：
 * 使用 Node/Bun 内置 node:util parseArgs 解析参数，经 Bus 强类型总线跑通一次真实模型对话。
 */
import * as util from 'node:util';
import * as mainMod from './Main.js';

/**
 * 使用 Node/Bun 内置 util.parseArgs 解析命令行参数切片为 CliOptions 结构。
 * @param {readonly string[]} argv 命令行参数切片（不含运行时与脚本路径）。
 * @returns {import('./Types.ts').CliOptions} 解析后的 CLI 配置选项。
 */
export function parseCliArgs(argv) {
  const parsed = util.parseArgs({
    args: [...argv],              /** 待解析的命令行参数切片 */
    allowPositionals: true,       /** 允许位置参数作为对话正文 */
    options: {
      data: { type: 'string' },      /** 数据目录路径参数 */
      config: { type: 'string' },    /** 显式 config.yaml 路径参数 */
      bot: { type: 'string' },       /** 机器人 ID 或名称参数 */
      model: { type: 'string' },     /** 模型标识覆盖参数 */
      prompt: { type: 'string' },    /** 可选命名提问文本参数 */
    },                             /** 命名命令行选项声明表 */
  });

  /** @type {string[]} */
  const parts = [];
  if (parsed.values.prompt !== undefined) {
    parts.push(parsed.values.prompt);
  }
  parts.push(...parsed.positionals);

  let dataDir = mainMod.DEFAULT_DATA_DIR;
  if (parsed.values.data !== undefined && parsed.values.data.length > 0) {
    dataDir = parsed.values.data;
  }

  return {
    dataDir,                                /** 数据目录路径 */
    configPath: parsed.values.config,       /** 可选显式 config.yaml 路径 */
    botId: parsed.values.bot,               /** 指定机器人 ID */
    model: parsed.values.model,             /** 可选模型覆盖 */
    message: parts.join(' ').trim(),        /** 待发送的对话文本 */
  };
}

/**
 * 执行一次命令行对话并输出模型回复文本。
 * @param {readonly string[]} argv 命令行参数切片。
 * @returns {Promise<number>} 进程退出码（0 成功，1 执行失败，2 缺少提问内容或未配置模型）。
 */
export async function runCli(argv) {
  const options = parseCliArgs(argv);
  //G 缺少提问文本时直接打印用法并退出 2，不进入多余交互循环。
  if (options.message.length === 0) {
    console.error('用法：node Cli.js [--data <dir>] [--bot <id>] [--model <provider/model>] "<提问内容>"');
    return 2;
  }

  const app = await mainMod.createApp({
    dataDir: options.dataDir,          /** 数据目录路径 */
    configPath: options.configPath,    /** 可选显式 config.yaml 路径 */
    argv,                              /** 透传命令行参数 */
  });

  try {
    const selectedBot = app.bus.callFn({
      from: 'cli',
      plugin: 'resources',
      fn: 'pickBot',
      args: [options.botId],
      reason: '按命令行参数或默认配置定位机器人',
    });

    //M 模型解析优先级：命令行 --model > 机器人默认 model。
    let activeModel = '';
    if (selectedBot !== undefined) {
      activeModel = selectedBot.model;
    }
    if (options.model !== undefined && options.model.length > 0) {
      activeModel = options.model;
    }
    //G 未指定模型且机器人配置缺少 model 时直接显式报错，绝不回落假实现。
    if (activeModel.length === 0) {
      console.error('[jimu] 未指定模型且 config.yaml 对应机器人未配置 model 字段。');
      return 2;
    }

    let systemPrompt = '';
    let botLabel = 'default';
    let botId = 'default';
    let botWorkspace = 'default';
    if (selectedBot !== undefined) {
      systemPrompt = selectedBot.systemPrompt;
      botLabel = selectedBot.name;
      botId = selectedBot.id;
      botWorkspace = selectedBot.workspace;
    }

    if (systemPrompt.length > 0) {
      app.bus.on({
        module: 'cli',
        event: 'session/before-model',
        handlerName: 'injectSystemPrompt',
        reason: '在模型调用前注入 config.yaml 对应机器人的系统提示词',
        handler: (request) => {
          request.system.push(systemPrompt);
        },
      });
    }

    const session = app.bus.callFn({
      from: 'cli',
      plugin: 'sessions',
      fn: 'create',
      args: [
        {
          model: activeModel,
          meta: {
            botId,
            botName: botLabel,
            workspace: botWorkspace,
            channel: 'cli',
          },
        },
      ],
      reason: '创建带 20 位时间有序编号的内存会话实例',
    });

    const loadedConfigPath = app.bus.readVal({
      from: 'cli',
      plugin: 'resources',
      key: 'configPath',
      reason: '读取当前生效的 config.yaml 磁盘路径用于启动摘要输出',
    });
    const loadedConfig = app.bus.readVal({
      from: 'cli',
      plugin: 'resources',
      key: 'config',
      reason: '读取当前生效的配置快照统计已加载供应商数量',
    });
    const sessionLogPath = app.bus.callFn({
      from: 'cli',
      plugin: 'sessions',
      fn: 'getLogPath',
      args: [session.row.id],
      reason: '获取当前会话的切片日志路径',
    });
    const providerCount = Object.keys(loadedConfig.providers).length;
    console.log(
      `[jimu] 已加载 ${loadedConfigPath} | id=${session.row.id} | bot=${botLabel}`
        + ` | model=${activeModel} | providers=${String(providerCount)}`,
    );
    if (sessionLogPath.length > 0) {
      console.log(`[jimu] 会话切片日志：${sessionLogPath}`);
    }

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
    .catch((/** @type {unknown} */ error) => {
      //G 兜底捕获未处理启动异常并输出简洁错误，防止打印失控堆栈。
      let detail = String(error);
      if (error instanceof Error) {
        detail = error.message;
      }
      console.error(`[jimu] 运行失败：${detail}`);
      process.exit(1);
    });
}
