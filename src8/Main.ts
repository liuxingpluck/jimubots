/**
 * src8 极简装配主入口（Cordis 4 骨架 + 事件插件装配）。
 */
import * as cordis from 'cordis';
import * as modelHttpPlugin from './plugins/ModelHttp.ts';
import * as resourcesMod from './Resources.ts';
import * as sessionsMod from './Sessions.ts';
import * as toolsMod from './Tools.ts';
import type { PluginStatus } from './Types.ts';

declare module 'cordis' {
  interface Events {
    ready(argv: string[]): void;  /** 骨架与内置事件插件挂载完成后的开工通知 */
  }
}

/** src8 应用装配可选参数。 */
export interface CreateApp8Options {
  readonly dataDir?: string;                                /** 数据目录路径（默认 jimubotsData） */
  readonly configPath?: string;                             /** 显式指定 config.yaml 路径（可选） */
  readonly configYaml?: string;                             /** 内联 YAML 文本（测试用，优先于磁盘） */
  readonly argv?: readonly string[];                        /** 透传给 ready 事件的命令行参数切片 */
  readonly extraPlugins?: readonly cordis.Plugin[];         /** 额外挂载的事件插件列表（可选） */
}

/** 已装配就绪的 src8 运行时句柄。 */
export interface JimuApp8 {
  readonly ctx: cordis.Context;    /** Cordis 4 插件运行时容器 */
  close(): Promise<void>;          /** 优雅释放所有插件与事件监听 */
}

/** 默认数据目录名（与线上 jimubotsData 保持一致）。 */
export const DEFAULT_DATA_DIR = 'jimubotsData';

/**
 * 装配 src8 纯净 Cordis 4 骨架（Resources / Tools / Sessions）与极简事件模型插件，并广播 ready。
 * @param options 启动目录、配置文件路径与可选扩展插件参数。
 * @returns 已就绪的 JimuApp8 控制句柄。
 */
export async function createApp8(options: CreateApp8Options = {}): Promise<JimuApp8> {
  const ctx = new cordis.Context();  //M Cordis 4 运行时总线容器
  try {
    await ctx.plugin(resourcesMod.Resources, {
      dir: options.dataDir ?? DEFAULT_DATA_DIR,  /** 数据目录路径 */
      configPath: options.configPath,            /** 可选显式 config.yaml 路径 */
      configYaml: options.configYaml,            /** 可选内联 YAML 文本 */
    });
    await ctx.plugin(toolsMod.Tools);            //M 挂载工具登记与关口三服务
    await ctx.plugin(sessionsMod.Sessions);      //M 挂载会话状态机与四关口循环服务

    //M 挂载事件驱动模型 Service 并登记在线状态。
    await ctx.plugin(modelHttpPlugin.ModelHttp);
    const modelStatus: PluginStatus = { name: 'model-http', state: 'ok', error: '' };
    ctx.resources.pluginStatus.push(modelStatus);

    for (const extraPlugin of options.extraPlugins ?? []) {
      await ctx.plugin(extraPlugin);
    }
  } catch (startupError: unknown) {
    //G 启动阶段任一插件挂载失败时，释放已挂载的 Cordis 容器防止半初始化泄漏。
    await ctx.fiber.dispose();
    throw startupError;
  }

  ctx.emit('ready', [...(options.argv ?? [])]);
  return {
    ctx,  /** 已装配完成的 Cordis 4 容器实例 */
    /**
     * 优雅关闭应用并释放所有插件与事件监听。
     */
    async close(): Promise<void> {
      await ctx.fiber.dispose();
    },
  };
}
