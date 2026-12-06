// @ts-check
/**
 * 积木 AI 极简命令行对话入口：
 * 1. 核心职责：解析 CLI 参数并经 Bus 强类型总线跑通单轮真实模型对话，CLI 模式下强制禁挂飞书长连接；
 * 2. 导入入口：Main.js（提供默认数据目录名 DEFAULT_DATA_DIR 与应用总装函数 createApp）；
 * 3. 核心函数：parseCliArgs（解析命令行参数）、runCli（执行单轮对话并在 finally 优雅停机）。
 */
import * as util from 'node:util';
import * as mainEntry from './Main.js';

/**
 * 使用 Bun 内置 util.parseArgs 解析命令行参数切片为 CliOptions 结构。
 * 调用方：由本文件 runCli 在解析命令行入参时直接调用。
 * @param {readonly string[]} argv 命令行参数切片（不含运行时与脚本路径）。
 * @returns {import('./types/Types.ts').CliOptions} 解析后的 CLI 配置选项。
 */
export function parseCliArgs(argv) {

  //==========================================================
  //  1. 解析命令行命名选项与位置参数
  //==========================================================
  const parsed = util.parseArgs({
    args: [...argv],              /** 待解析的命令行参数切片 */
    allowPositionals: true,       /** 允许位置参数作为对话正文 */
    options: {
      data: { type: 'string' },      /** 数据目录路径参数 */
      config: { type: 'string' },    /** 显式 config.yaml 路径参数 */
      bot: { type: 'string' },       /** 机器人 ID 或名称参数 */
      model: { type: 'string' },     /** 模型标识覆盖参数 */
      prompt: { type: 'string' },    /** 可选命名提问文本参数 */
    },                               /** 命名命令行选项声明表 */
  });

  //==========================================================
  //  2. 拼接提问正文并确定生效数据目录
  //==========================================================
  /** 汇总后的命令行提问文本片段数组 @type {string[]} */
  const parts = [];
  if (parsed.values.prompt !== undefined) {
    parts.push(parsed.values.prompt);
  }
  parts.push(...parsed.positionals);

  let dataDir = mainEntry.DEFAULT_DATA_DIR;                          // 生效的数据目录路径
  if (parsed.values.data !== undefined && parsed.values.data.length > 0) {
    dataDir = parsed.values.data;
  }

  //==========================================================
  //  3. 返回标准化 CLI 配置对象
  //==========================================================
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
 * 调用方：由本文件命令行直接入口（`if (import.meta.main)`）及 CLI 脚本测试调用。
 * @param {readonly string[]} argv 命令行参数切片。
 * @returns {Promise<number>} 进程退出码（0 成功，1 执行失败，2 缺少提问内容或未配置模型）。
 */
export async function runCli(argv) {

  //==========================================================
  //  1. 解析启动参数并校验提问正文非空
  //==========================================================
  const options = parseCliArgs(argv);                                // 解析后的 CLI 参数对象
  // 缺少提问文本时直接打印用法并退出 2，不进入多余交互循环。
  if (options.message.length === 0) {
    console.error('用法：bun src/Cli.js [--data <dir>] [--bot <id>] [--model <provider/model>] "<提问内容>"');
    return 2;
  }

  //==========================================================
  //  2. 装配应用实例（CLI 模式强制禁挂飞书长连接）
  //==========================================================
  const app = await mainEntry.createApp({
    dataDir: options.dataDir,          /** 数据目录路径 */
    configPath: options.configPath,    /** 可选显式 config.yaml 路径 */
    feishu: { enabled: false },        /** CLI 单次运行绝不挂载飞书 WS 长连接 */
    scheduler: { autoStart: false },   /** CLI 单次运行不启动后台定时扫描循环 */
    argv,                              /** 透传命令行参数 */
  });

  try {

    //==========================================================
    //  3. 定位目标机器人与生效模型，创建 20 位有序会话
    //==========================================================
    const resolvedBot = app.bus.CallFn({
      from: 'cli',
      plugin: 'resources',
      fn: 'resolveBotAndModel',
      args: [{ botId: options.botId, model: options.model, allowEmptyModel: true }],
      reason: '按命令行参数或默认配置统一解析机器人与生效模型',
    });
    const activeModel = resolvedBot.model;                           // 本轮生效的模型标识
    // 未指定模型且机器人配置缺少 model 时直接显式报错，绝不回落假实现。
    if (activeModel.length === 0) {
      console.error('[jimu] 未指定模型且 config.yaml 对应机器人未配置 model 字段。');
      return 2;
    }

    const botId = resolvedBot.botId;                                 // 机器人唯一标识
    const botLabel = resolvedBot.botName;                            // 机器人显示名称
    const botWorkspace = resolvedBot.workspace;                      // 机器人默认工作区名

    const session = app.bus.CallFn({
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
            workspaceId: botWorkspace,
            channel: 'cli',
          },
        },
      ],
      reason: '创建带 20 位时间有序编号的内存会话实例',
    });

    //==========================================================
    //  4. 输出启动摘要、发送消息并等待单轮主循环收工
    //==========================================================
    const loadedConfigPath = app.bus.ReadVal({
      from: 'cli',
      plugin: 'resources',
      key: 'configPath',
      reason: '读取当前生效的 config.yaml 磁盘路径用于启动摘要输出',
    });
    const loadedConfig = app.bus.ReadVal({
      from: 'cli',
      plugin: 'resources',
      key: 'config',
      reason: '读取当前生效的配置快照统计已加载供应商数量',
    });
    const sessionLogPath = app.bus.CallFn({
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

//==========================================================
//  直接运行入口：托管退出码与未捕获异常兜底输出
//==========================================================
if (import.meta.main) {
  runCli(process.argv.slice(2))
    .then((exitCode) => process.exit(exitCode))
    .catch((/** 命令行未捕获异常 @type {unknown} */ error) => {
      // 兜底捕获未处理启动异常并输出简洁错误，防止打印失控堆栈。
      let detail = String(error);                                    // 格式化后的中文错误摘要
      if (error instanceof Error) {
        detail = error.message;
      }
      console.error(`[jimu] 运行失败：${detail}`);
      process.exit(1);
    });
}
