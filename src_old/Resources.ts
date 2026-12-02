/**
 * 资源骨架服务（Cordis Service: resources）：
 * 负责以 yaml 解析并一次性校验 config.yaml、支持安全重读刷新快照、维护运行时目录与插件状态。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import * as checks from './utils/Checks.ts';
import * as configIO from './utils/ConfigIO.ts';

declare module 'cordis' {
  interface Context {
    resources: Resources;  /** 资源骨架服务实例 */
  }
  interface Events {
    'config/reloaded'(config: checks.JimuConfig): void;  /** 配置重读或写盘后刷新快照通知 */
  }
}

/** Resources 插件初始化参数。 */
export interface ResourcesConfig {
  readonly dir: string;            /** 数据根目录路径 */
  readonly configYaml?: string;    /** 内联 YAML 配置文本（优先于磁盘文件） */
}

/** 单个插件的挂载状态记录。 */
export interface PluginStatus {
  readonly name: string;     /** 插件名称 */
  state: 'ok' | 'failed';    /** 挂载状态（ok 成功 / failed 失败） */
  error: string;             /** 挂载失败时的错误摘要 */
}

/** 数据根目录下主配置文件默认文件名。 */
const CONFIG_FILE_NAME = 'config.yaml';

/** Cordis 资源服务：管理配置快照、运行时目录与插件状态表。 */
export class Resources extends cordis.Service {
  readonly root: string;                         /** 数据根目录绝对路径 */
  readonly configPath: string;                   /** config.yaml 完整磁盘路径 */
  config: checks.JimuConfig;                     /** 当前已校验生效的配置快照 */
  readonly pluginStatus: PluginStatus[] = [];    /** 内置插件挂载状态汇总表 */

  /**
   * 初始化资源骨架服务：解析运行时根目录，并按优先级加载内联 YAML、磁盘 config.yaml 或默认本机配置。
   * @param ctx Cordis 上下文句柄。
   * @param resourcesOptions 数据目录与可选内联 YAML 配置参数。
   */
  constructor(ctx: cordis.Context, resourcesOptions: ResourcesConfig) {
    super(ctx, 'resources');
    //==========================================================
    //M 解析运行目录并读取一次性校验的配置快照
    //==========================================================
    this.root = path.resolve(resourcesOptions.dir);
    this.configPath = path.join(this.root, CONFIG_FILE_NAME);

    //M 优先级 1：优先使用启动选项中直接注入的内联 YAML 文本。
    if (resourcesOptions.configYaml !== undefined) {
      this.config = configIO.parseAndCheckConfigYaml(resourcesOptions.configYaml);
      return;
    }

    //M 优先级 2：读取数据目录下已有 config.yaml 并执行一次性结构校验。
    if (fs.existsSync(this.configPath)) {
      this.config = configIO.readConfigFromDisk(this.configPath);
      return;
    }

    //G 优先级 3：首次运行尚未生成 config.yaml 时，回落到安全本机默认配置（127.0.0.1:30186）。
    this.config = checks.checkYamlConfig(undefined);
  }

  /**
   * 安全重读磁盘 config.yaml：先校验结构与 SEC-02 供应商密钥防劫持，全部通过后才替换快照并广播 config/reloaded。
   * @returns 校验并合并后的最新配置快照。
   */
  reloadConfig(): checks.JimuConfig {
    const reloadedConfig = configIO.readConfigFromDisk(this.configPath);  //M 磁盘新配置快照
    //G 校验供应商 base_url 变更未复用旧 api_key（SEC-02）。
    const verifiedProviders = configIO.verifyProviderSecretUpdates(this.config.providers, reloadedConfig.providers);
    //M 将校验后的供应商密钥表合入新快照并广播 config/reloaded 通知插件同步。
    const mergedConfig: checks.JimuConfig = { ...reloadedConfig, providers: verifiedProviders };
    this.applyConfig(mergedConfig);
    return mergedConfig;
  }

  /**
   * 将已校验的配置快照写入内存并通知订阅插件同步刷新。
   * @param nextConfig 已校验通过的新配置快照。
   */
  applyConfig(nextConfig: checks.JimuConfig): void {
    //M 先替换内存快照再广播事件，确保监听器读取 ctx.resources.config 时已是最新的。
    this.config = nextConfig;
    this.ctx.emit('config/reloaded', nextConfig);
  }

  /**
   * 获取并按需创建运行时子目录（入口拦截 .. 路径段、绝对路径与盘符以防目录穿越）。
   * @param subDir 相对数据根目录的子目录名称。
   * @returns 确保存在的子目录绝对路径。
   */
  getRuntimeDir(subDir: string): string {
    //G SEC-03：入口拦停空串、盘符、反斜杠、绝对路径及 `..` 目录穿越段。
    const pathSegments = subDir.split(/[\\/]/u);  //M 切分路径段检测目录穿越
    const hasInvalidPrefix = subDir.length === 0 || subDir.startsWith('\\') || /^[A-Za-z]:/u.test(subDir);
    if (hasInvalidPrefix || path.isAbsolute(subDir) || pathSegments.includes('..')) {
      throw new Error(`非法运行时子目录名：${subDir}`);
    }

    //M 确保目标运行目录存在后返回标准化绝对路径。
    const runtimeDirPath = path.join(this.root, subDir);  //M 目标运行时子目录完整路径
    fs.mkdirSync(runtimeDirPath, { recursive: true });
    return runtimeDirPath;
  }
}
