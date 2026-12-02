/**
 * src8 资源骨架服务（Cordis Service: resources）：
 * 负责无损加载现有 config.yaml、维护数据目录与在线插件状态表。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import * as configMod from './Config.ts';
import type { ConfigSnapshot, PluginStatus } from './Types.ts';

declare module 'cordis' {
  interface Context {
    resources: Resources;  /** 资源骨架服务实例 */
  }
  interface Events {
    'config/reloaded'(config: ConfigSnapshot): void;  /** 配置重载完成通知事件 */
  }
}

/** Resources 插件初始化参数。 */
export interface ResourcesConfig {
  readonly dir: string;            /** 数据根目录路径 */
  readonly configPath?: string;    /** 可选显式指定 config.yaml 路径（优先于 dir/config.yaml） */
  readonly configYaml?: string;    /** 可选内联 YAML 文本（优先于磁盘文件） */
}

/** 数据根目录下主配置文件默认文件名。 */
const CONFIG_FILE_NAME = 'config.yaml';

/** Cordis 资源服务：管理配置快照、运行时目录与插件在线状态。 */
export class Resources extends cordis.Service {
  readonly root: string;                         /** 数据根目录绝对路径 */
  readonly configPath: string;                   /** config.yaml 完整磁盘路径 */
  config: ConfigSnapshot;                        /** 当前只读加载的配置快照 */
  readonly pluginStatus: PluginStatus[] = [];    /** 已挂载插件状态表 */

  /**
   * 初始化资源骨架服务：按优先级加载内联 YAML、磁盘 config.yaml 或空默认配置（绝不改动原文件）。
   * @param ctx Cordis 上下文句柄。
   * @param options 数据目录与可选配置路径参数。
   */
  constructor(ctx: cordis.Context, options: ResourcesConfig) {
    super(ctx, 'resources');
    this.root = path.resolve(options.dir);
    let resolvedConfigPath = path.join(this.root, CONFIG_FILE_NAME);
    if (options.configPath !== undefined) {
      resolvedConfigPath = path.resolve(options.configPath);
    }
    this.configPath = resolvedConfigPath;

    //M 优先级 1：显式注入的内联 YAML 文本。
    if (options.configYaml !== undefined) {
      this.config = configMod.parseConfigYaml(options.configYaml);
      return;
    }

    //M 优先级 2：无损读取磁盘上已有的 config.yaml。
    if (fs.existsSync(this.configPath)) {
      this.config = configMod.readConfigFile(this.configPath);
      return;
    }

    //G 优先级 3：尚无配置文件时回落为空配置快照。
    this.config = configMod.parseConfigYaml('');
  }

  /**
   * 从磁盘重新读取 config.yaml 并广播 config/reloaded 事件通知所有插件刷新。
   * @returns 最新解析的配置快照。
   */
  reloadConfig(): ConfigSnapshot {
    const nextConfig = configMod.readConfigFile(this.configPath);
    this.config = nextConfig;
    this.ctx.emit('config/reloaded', nextConfig);
    return nextConfig;
  }

  /**
   * 单函数查询当前在线插件状态列表（供外部渠道如 ch_web_api / CLI 一次读取）。
   * @returns 当前所有插件状态快照副本。
   */
  listOnlinePlugins(): readonly PluginStatus[] {
    return this.pluginStatus.filter((entry) => entry.state === 'ok');
  }

  /**
   * 获取并按需创建运行时子目录（入口拦截 .. 与绝对路径防止目录穿越）。
   * @param subDir 相对数据根目录的子目录名。
   * @returns 确保存在的子目录绝对路径。
   */
  getRuntimeDir(subDir: string): string {
    const segments = subDir.split(/[\\/]/u);
    const hasInvalidPrefix = subDir.length === 0 || subDir.startsWith('\\') || /^[A-Za-z]:/u.test(subDir);
    if (hasInvalidPrefix || path.isAbsolute(subDir) || segments.includes('..')) {
      throw new Error(`非法运行时子目录名：${subDir}`);
    }
    const targetDir = path.join(this.root, subDir);
    fs.mkdirSync(targetDir, { recursive: true });
    return targetDir;
  }
}
