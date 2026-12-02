/**
 * 入口参数与配置一次性校验器：CLI 参数与 config.yaml 均在入口统一校验，内部模块零重复防御。
 */
import * as path from 'node:path';
import * as netProxy from './NetProxy.ts';
import * as security from './Security.ts';

/** JimuBots 默认监听地址（本机回环，防止触发防火墙弹窗）。 */
export const DEFAULT_HOST = '127.0.0.1';

/** JimuBots 主服务默认端口（独立端口段 30185~30189）。 */
export const DEFAULT_PORT = 30186;

/** JimuBots 默认同级数据目录名。 */
export const DEFAULT_DATA_DIR_NAME = 'jimubotsData';

/** JimuBots 默认 SQLite 数据库相对路径。 */
export const DEFAULT_DB_FILE = 'data/jimubots.db';

/** 合法工作区名称约束（禁止斜杠、空串或特殊穿越符）。 */
export const SAFE_WORKSPACE_NAME = /^[A-Za-z0-9_\-\u4e00-\u9fa5]+$/u;

/** 合法托管程序名称约束（禁止斜杠、空串、点号或特殊穿越符）。 */
export const SAFE_PROGRAM_NAME = /^[A-Za-z0-9_\-\u4e00-\u9fa5]+$/u;

/** 托管外部程序窗口打开模式。 */
export type ProgramWindowMode = 'embedded' | 'detachable' | 'external';

/** 外部/托管程序管理模式（managed 自托管启停 / external_probe 外部进程只读探活纳管）。 */
export type ProgramMode = 'managed' | 'external_probe';

/** 程序探活方式（tcp 端口连通 / http 状态码）。 */
export type ProgramProbeType = 'tcp' | 'http';

/** 单个外部/托管程序健康探活配置（入口一次性校验）。 */
export interface ProgramProbeConfig {
  readonly type: ProgramProbeType;             /** 探活方式（tcp / http） */
  readonly host: string;                       /** tcp 目标主机（默认仅回环） */
  readonly port: number;                       /** tcp 目标端口（禁运维端口段） */
  readonly url: string;                        /** http 探活 URL（已过 SEC-05 探活目标校验） */
  readonly expectStatus: readonly number[];    /** http 视为存活的显式状态码列表（空表示默认 2xx） */
  readonly intervalMs: number;                 /** 周期探活间隔毫秒数 */
  readonly timeoutMs: number;                  /** 单次探活超时毫秒数 */
  readonly allowLan: boolean;                  /** 是否允许局域网目标（默认 false） */
}

/** 允许的托管程序窗口模式集合。 */
const PROGRAM_WINDOW_MODES = new Set<string>([
  'embedded',      /** 嵌入工作台主界面容器内展示 */
  'detachable',    /** 支持内嵌与独立弹窗双向切换 */
  'external',      /** 仅通过外部浏览器独立打开 */
]);

/** 防止原型链污染的保留键名集合。 */
export const RESERVED_PROTO_KEYS = new Set([
  '__proto__',      /** 阻止写入原型链指针 */
  'constructor',    /** 阻止覆盖构造函数引用 */
  'prototype',      /** 阻止污染对象原型属性 */
]);

/**
 * 判断路径是否为绝对路径、根斜杠路径、UNC 或 Windows 盘符路径（含 `C:foo` 盘符相对路径）。
 * @param rawPath 待检测路径字符串。
 * @returns 命中任一非纯相对路径特征返回 true。
 */
export function isAbsoluteOrDrivePath(rawPath: string): boolean {
  //G 拦截 POSIX 根斜杠、反斜杠/UNC 路径、Windows 盘符与系统绝对路径。
  if (rawPath.startsWith('/') || rawPath.startsWith('\\')) return true;
  if (/^[A-Za-z]:/u.test(rawPath)) return true;

  return path.isAbsolute(rawPath);
}

/** 原始启动入参（来自 CLI 或测试调用）。 */
export interface RawServeInput {
  readonly host?: string;             /** HTTP 服务监听地址 */
  readonly port?: string | number;    /** HTTP 服务监听端口 */
  readonly dataDir?: string;          /** 数据根目录路径 */
  readonly token?: string;            /** 远端访问固定鉴权令牌 */
  readonly workerToken?: string;      /** 外部协同专用鉴权令牌（worker_relay） */
}

/** 经入口一次校验后的安全服务配置。 */
export interface ServeOptions {
  readonly host: string;           /** 已校验的 HTTP 监听地址 */
  readonly port: number;           /** 已校验的监听端口（允许 0 作临时端口） */
  readonly dataDir: string;        /** 已校验的数据目录路径 */
  readonly dataDirName: string;    /** 数据目录末段名称 */
  readonly token: string;          /** 远端访问固定鉴权令牌 */
  readonly workerToken: string;    /** 外部协同专用鉴权令牌（worker_relay） */
}

/** config.yaml 中单个插件挂载项。 */
export interface PluginMountConfig {
  readonly name: string;                       /** 内置插件唯一名称 */
  readonly config: Record<string, unknown>;    /** 传递给插件 apply 的配置对象 */
}

/** 数据库段配置。 */
export interface DbConfig {
  readonly dialect: 'sqlite' | 'mysql';    /** 数据库方言标识 */
  readonly file: string;                   /** 数据库相对路径或位置 */
}

/** 单个机器人配置项（零硬编码人名，完全由配置动态驱动）。 */
export interface BotConfig {
  readonly id: string;                            /** 机器人配置唯一 ID */
  readonly name: string;                          /** 机器人显示名称 */
  readonly model: string;                         /** 默认模型标识（如 provider/model） */
  readonly fallbackModels?: readonly string[];    /** 可选备用模型链（遇限流或临时故障时按序自动回退） */
  readonly systemPrompt: string;                  /** 机器人专属系统提示词 */
  readonly workspace: string;                     /** 默认绑定的工作区名称 */
}

/** 单个上游模型供应商配置项。 */
export interface ProviderConfig {
  readonly id: string;                   /** 供应商唯一 ID */
  readonly api: string;                  /** 遵循的 pi-ai 流协议标识 */
  readonly baseUrl: string;              /** 上游 API 根地址 */
  readonly apiKey: string;               /** 上游访问密钥 */
  readonly models: readonly string[];    /** 预声明的模型 ID 清单 */
  readonly proxy?: string;               /** 可选出站代理策略（inherit / direct / http://127.0.0.1:<port>） */
}

/** 单个托管或外部探活程序配置项（由 programs 插件统一管理拉起、周期探活与退出清理）。 */
export interface ProgramItemConfig {
  readonly name: string;                                  /** 程序唯一安全标识名 */
  readonly title: string;                                 /** 界面与托盘展示名称 */
  readonly mode: ProgramMode;                             /** 管理模式（managed / external_probe） */
  readonly enabled: boolean;                              /** 是否启用该条目 */
  readonly autoStart: boolean;                            /** 主服务就绪时是否自动拉起（external_probe 强制 false） */
  readonly command: readonly string[];                    /** 启动命令与参数数组（managed 必填；external_probe 为空数组） */
  readonly cwd?: string;                                  /** 可选相对工作目录（仅 managed，禁止 .. 穿越） */
  readonly env?: Readonly<Record<string, string>>;        /** 可选显式注入子进程的环境变量映射（仅 managed） */
  readonly url?: string;                                  /** 可选界面访问地址 */
  readonly healthUrl?: string;                            /** 可选健康探活地址 */
  readonly probe?: ProgramProbeConfig;                    /** 可选健康探活配置（external_probe 必填或由 healthUrl/url 推导） */
  readonly windowMode: ProgramWindowMode;                 /** 窗口模式（embedded / detachable / external） */
  readonly killOnExit: boolean;                           /** 主服务退出时是否连带终止子进程（external_probe 强制 false） */
  readonly category?: string;                             /** 可选展示分类元数据 */
  readonly icon?: string;                                 /** 可选展示图标元数据 */
  readonly note?: string;                                 /** 可选补充备注说明 */
}

/** config.yaml 经一次性校验后的强类型配置快照。 */
export interface JimuConfig {
  readonly server: {
    readonly host: string;           /** HTTP 监听地址 */
    readonly port: number;           /** HTTP 监听端口 */
    readonly token: string;          /** 远端访问固定鉴权令牌 */
    readonly workerToken: string;    /** 外部协同专用鉴权令牌（worker_relay） */
  };                                                               /** HTTP 服务监听与鉴权配置段 */
  readonly dataDirName: string;                                    /** 数据目录名称 */
  readonly plugins: readonly PluginMountConfig[];                  /** 启用的内置插件列表及配置 */
  readonly db: DbConfig;                                           /** 数据库连接与方言配置 */
  readonly workspaces: Readonly<Record<string, string>>;           /** 工作区名称到目录路径的映射 */
  readonly bots: readonly BotConfig[];                             /** 动态机器人配置清单 */
  readonly providers: Readonly<Record<string, ProviderConfig>>;    /** 上游模型供应商映射表 */
  readonly programs: readonly ProgramItemConfig[];                 /** 外部托管程序配置清单 */
  readonly raw: Record<string, unknown>;                           /** 原始 YAML 解析对象（供 /api/settings 脱敏展示） */
}

/**
 * 判断未知值是否为纯记录对象。
 * @param value 待判定值。
 * @returns 非 null 且非数组的对象返回 true。
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;

  return !Array.isArray(value);
}

/**
 * 校验监听地址：禁止空字符串或包含空白/控制字符。
 * @param rawHost 原始 host 入参。
 * @returns 合法监听地址。
 */
function checkHost(rawHost: string | undefined): string {
  if (rawHost === undefined) return DEFAULT_HOST;

  const trimmed = rawHost.trim();
  //G 空值或非法控制字符一律在入口拦截。
  if (trimmed.length === 0 || /[\s\r\n]/u.test(trimmed)) {
    throw new Error(`非法监听地址 host：${JSON.stringify(rawHost)}`);
  }
  return trimmed;
}

/**
 * 校验监听端口：允许 0（测试临时端口）与 1~65535 整数，拒绝 NaN/小数/越界值。
 * @param rawPort 原始端口入参。
 * @returns 合法端口号。
 */
function checkPort(rawPort: string | number | undefined): number {
  if (rawPort === undefined) return DEFAULT_PORT;

  //M 兼容 CLI 字符串形式端口入参，先验证纯十进制数字再核验合法端口区间。
  if (typeof rawPort === 'string') {
    const trimmed = rawPort.trim();
    if (!/^\d+$/u.test(trimmed)) {
      throw new Error(`非法端口参数（必须为非负整数）：${JSON.stringify(rawPort)}`);
    }
    const parsed = Number(trimmed);
    if (parsed < 0 || parsed > 65535) {
      throw new Error(`端口超出合法范围 0~65535：${parsed}`);
    }
    return parsed;
  }

  //G 数值型入参必须为 0~65535 整数（0 专供测试临时随机端口使用）。
  if (!Number.isInteger(rawPort) || rawPort < 0 || rawPort > 65535) {
    throw new Error(`端口超出合法范围 0~65535：${String(rawPort)}`);
  }
  return rawPort;
}

/**
 * 校验数据目录参数：禁止空值与目录穿越段 `..`（遵循 SEC-03 安全底线）。
 * @param rawDataDir 原始数据目录参数。
 * @returns 合法目录字符串与目录名。
 */
function checkDataDir(rawDataDir: string | undefined): { dataDir: string; dataDirName: string } {
  if (rawDataDir === undefined) {
    return {
      dataDir: DEFAULT_DATA_DIR_NAME,        /** 默认同级数据目录相对路径 */
      dataDirName: DEFAULT_DATA_DIR_NAME,    /** 默认数据目录名称 */
    };
  }

  const trimmed = rawDataDir.trim();
  if (trimmed.length === 0) {
    throw new Error('数据目录 --data 不能为空字符串。');
  }

  //G 贯彻 SEC-03：在入口拒绝任何含 `..` 路径段的数据目录输入。
  const segments = trimmed.split(/[\\/]/u);
  if (segments.includes('..')) {
    throw new Error(`数据目录禁止包含目录穿越段 \`..\`：${trimmed}`);
  }

  const dataDirName = path.basename(trimmed);
  if (dataDirName.length === 0) {
    throw new Error(`无法提取有效数据目录名：${trimmed}`);
  }
  return {
    dataDir: trimmed,    /** 校验通过的数据目录路径 */
    dataDirName,         /** 提取出的末段目录名称 */
  };
}

/**
 * 校验 config.yaml 的 plugins 列表配置。
 * @param rawPlugins 原始 plugins 字段。
 * @returns 规范化的插件挂载列表。
 */
function checkPluginsList(rawPlugins: unknown): PluginMountConfig[] {
  if (rawPlugins === undefined || rawPlugins === null) return [];

  if (!Array.isArray(rawPlugins)) {
    throw new Error('config.yaml 的 plugins 字段必须为数组。');
  }

  const result: PluginMountConfig[] = [];
  for (const item of rawPlugins) {
    //M 兼容简写字符串格式（如 "- mock-echo"）。
    if (typeof item === 'string' && item.trim().length > 0) {
      result.push({ name: item.trim(), config: {} });
      continue;
    }
    if (!isRecord(item) || typeof item.name !== 'string' || item.name.trim().length === 0) {
      throw new Error('config.yaml 的 plugins 项必须提供非空 name。');
    }
    //G 显式声明 disabled: true 的插件直接在配置解析期跳过，不进入挂载列表。
    if (item.disabled === true) {
      continue;
    }

    let cfg: Record<string, unknown> = {};
    if (isRecord(item.config)) {
      cfg = item.config;
    }
    result.push({ name: item.name.trim(), config: cfg });
  }
  return result;
}

/**
 * 校验 config.yaml 的 db 数据库配置段。
 * @param rawDb 原始 db 字段。
 * @returns 规范化数据库配置。
 */
function checkDbConfig(rawDb: unknown): DbConfig {
  if (rawDb === undefined || rawDb === null) return { dialect: 'sqlite', file: DEFAULT_DB_FILE };

  if (!isRecord(rawDb)) {
    throw new Error('config.yaml 的 db 字段必须为对象。');
  }

  //M 校验数据库方言白名单（仅允许 sqlite 或 mysql，默认 sqlite）。
  let dialect: 'sqlite' | 'mysql' = 'sqlite';
  if (rawDb.dialect !== undefined) {
    if (rawDb.dialect !== 'sqlite' && rawDb.dialect !== 'mysql') {
      throw new Error(`不支持的数据库方言 db.dialect：${JSON.stringify(rawDb.dialect)}`);
    }
    dialect = rawDb.dialect;
  }

  //G SEC-03：数据库文件路径必须为相对数据目录的安全路径，禁止绝对路径、盘符、空字节与 `..`。
  let file = DEFAULT_DB_FILE;
  if (typeof rawDb.file === 'string' && rawDb.file.trim().length > 0) {
    const trimmed = rawDb.file.trim();
    const segments = trimmed.split(/[\\/]/u);
    if (trimmed.includes('\0') || isAbsoluteOrDrivePath(trimmed) || segments.includes('..')) {
      throw new Error(`db.file 必须为安全相对路径：${trimmed}`);
    }
    file = trimmed;
  }

  return {
    dialect,    /** 校验通过的数据库方言 */
    file,       /** 数据库相对路径或位置标识 */
  };
}

/**
 * 校验 config.yaml 的 workspaces 映射段（含合法名称与路径基础防穿越/禁盘符相对路径）。
 * @param rawWorkspaces 原始 workspaces 字段。
 * @returns 规范化的工作区名到路径映射。
 */
function checkWorkspacesConfig(rawWorkspaces: unknown): Record<string, string> {
  if (rawWorkspaces === undefined || rawWorkspaces === null) return {};

  if (!isRecord(rawWorkspaces)) {
    throw new Error('config.yaml 的 workspaces 字段必须为键值映射对象。');
  }

  const map: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawWorkspaces)) {
    const name = key.trim();
    //G 拦截非法工作区名与原型链保留键。
    if (name.length === 0 || RESERVED_PROTO_KEYS.has(name) || !SAFE_WORKSPACE_NAME.test(name)) {
      throw new Error(`非法工作区名：${key}`);
    }
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new Error(`workspaces.${name} 必须为非空路径字符串。`);
    }

    const wsPath = value.trim();
    //G 拦截 Windows 盘符相对路径（如 C:foo）与单反斜杠模糊根路径（\foo）。
    const isDriveRel = /^[A-Za-z]:(?![\\/])/u.test(wsPath);
    const isSingleBackslash = wsPath.startsWith('\\') && !wsPath.startsWith('\\\\');
    if (wsPath.includes('\0') || isDriveRel || isSingleBackslash) {
      throw new Error(`workspaces.${name} 包含非法盘符相对路径或单反斜杠根路径：${wsPath}`);
    }
    //G 相对路径工作区严禁包含 `..` 向上目录穿越。
    if (!isAbsoluteOrDrivePath(wsPath)) {
      const segments = wsPath.split(/[\\/]/u);
      if (segments.includes('..')) {
        throw new Error(`workspaces.${name} 相对工作区路径禁止包含 \`..\`：${wsPath}`);
      }
    }
    map[name] = wsPath;
  }
  return map;
}

/**
 * 校验 config.yaml 的 bots 动态机器人列表。
 * @param rawBots 原始 bots 字段。
 * @returns 规范化的机器人配置数组。
 */
function checkBotsConfig(rawBots: unknown): BotConfig[] {
  if (rawBots === undefined || rawBots === null) return [];

  if (!Array.isArray(rawBots)) {
    throw new Error('config.yaml 的 bots 字段必须为数组。');
  }

  const bots: BotConfig[] = [];
  for (const item of rawBots) {
    if (!isRecord(item) || typeof item.name !== 'string' || item.name.trim().length === 0) {
      throw new Error('config.yaml 的 bots 项必须提供非空 name。');
    }
    //M 解析机器人各字段（id 默认同 name，model 默认 mock/echo，systemPrompt 兼容蛇形与驼峰）。
    const botName = item.name.trim();
    let id = botName;
    if (typeof item.id === 'string' && item.id.trim().length > 0) {
      id = item.id.trim();
    }
    let model = 'mock/echo';
    if (typeof item.model === 'string' && item.model.trim().length > 0) {
      model = item.model.trim();
    }
    let systemPrompt = '';
    if (typeof item.system_prompt === 'string') {
      systemPrompt = item.system_prompt.trim();
    }
    if (typeof item.systemPrompt === 'string') {
      systemPrompt = item.systemPrompt.trim();
    }
    let workspace = 'default';
    if (typeof item.workspace === 'string' && item.workspace.trim().length > 0) {
      workspace = item.workspace.trim();
    }
    const fallbackModels: string[] = [];
    const rawFallbacks = item.fallbackModels ?? item.fallback_models;
    if (rawFallbacks !== undefined && rawFallbacks !== null) {
      if (!Array.isArray(rawFallbacks)) {
        throw new Error(`config.yaml 的 bots[${botName}].fallbackModels 必须为字符串数组。`);
      }
      const seenFallback = new Set<string>();
      for (const candidateModel of rawFallbacks) {
        if (typeof candidateModel === 'string' && candidateModel.trim().length > 0) {
          const cleanCandidate = candidateModel.trim();
          if (!seenFallback.has(cleanCandidate)) {
            seenFallback.add(cleanCandidate);
            fallbackModels.push(cleanCandidate);
          }
        }
      }
    }

    const botEntry: BotConfig = {
      id,               /** 机器人配置唯一 ID */
      name: botName,    /** 机器人显示名称 */
      model,            /** 默认使用的模型标识 */
      systemPrompt,     /** 机器人专属系统提示词 */
      workspace,        /** 默认绑定的工作区名 */
    };
    if (fallbackModels.length > 0) {
      bots.push({
        ...botEntry,
        fallbackModels,    /** 可选备用模型链 */
      });
      continue;
    }
    bots.push(botEntry);
  }
  return bots;
}

/**
 * 校验 config.yaml 的 providers 上游模型供应商映射。
 * @param rawProviders 原始 providers 字段。
 * @returns 规范化的供应商映射。
 */
function checkProvidersConfig(rawProviders: unknown): Record<string, ProviderConfig> {
  if (rawProviders === undefined || rawProviders === null) return {};

  if (!isRecord(rawProviders)) {
    throw new Error('config.yaml 的 providers 字段必须为键值映射对象。');
  }

  const providers: Record<string, ProviderConfig> = {};
  for (const [id, entry] of Object.entries(rawProviders)) {
    const providerId = id.trim();
    //G 拦截空 ID、非对象条目以及原型链保留键。
    if (providerId.length === 0 || RESERVED_PROTO_KEYS.has(providerId) || !isRecord(entry)) {
      throw new Error(`providers.${id} 配置格式非法。`);
    }
    //M 默认协议取 openai-completions，并规整 base_url / api_key 与非空模型列表。
    let api = 'openai-completions';
    if (typeof entry.api === 'string' && entry.api.trim().length > 0) {
      api = entry.api.trim();
    }
    let baseUrl = '';
    if (typeof entry.base_url === 'string') {
      baseUrl = entry.base_url.trim();
    }
    let apiKey = '';
    if (typeof entry.api_key === 'string') {
      apiKey = entry.api_key.trim();
    }
    const models: string[] = [];
    if (Array.isArray(entry.models)) {
      for (const m of entry.models) {
        if (typeof m === 'string' && m.trim().length > 0) {
          models.push(m.trim());
        }
      }
    }
    const proxyPolicy = netProxy.resolveProviderProxyPolicy({
      rawProxy: entry.proxy,    /** 原始 proxy 字段值 */
      providerId,               /** 所属供应商 ID */
    });
    const providerItem: {
      id: string;            /** 供应商唯一 ID */
      api: string;           /** 使用的 pi-ai 流协议标识 */
      baseUrl: string;       /** 上游 API 根地址 */
      apiKey: string;        /** 上游访问密钥 */
      models: string[];      /** 预声明模型 ID 清单 */
      proxy?: string;        /** 可选出站代理策略字符串 */
    } = {
      id: providerId,    /** 供应商唯一 ID */
      api,               /** 使用的 pi-ai 流协议标识 */
      baseUrl,           /** 上游 API 根地址 */
      apiKey,            /** 上游访问密钥 */
      models,            /** 预声明模型 ID 清单 */
    };
    if (proxyPolicy.mode === 'direct') {
      providerItem.proxy = 'direct';
    }
    if (proxyPolicy.mode === 'url') {
      providerItem.proxy = proxyPolicy.url;
    }
    if (proxyPolicy.mode === 'inherit' && typeof entry.proxy === 'string' && entry.proxy.trim() === 'inherit') {
      providerItem.proxy = 'inherit';
    }
    providers[providerId] = providerItem;
  }
  return providers;
}

/**
 * 读取可选布尔字段（兼容 camelCase 与 snake_case，非布尔输入直接拦截）。
 * @param programRecord 单个托管程序原始配置对象。
 * @param snakeKey 蛇形字段名。
 * @param camelKey 驼峰字段名。
 * @param defaultValue 缺省默认值。
 * @param programName 所属托管程序名（用于错误定位）。
 * @returns 校验后的布尔值。
 */
function readProgramBoolean(
  programRecord: Record<string, unknown>,
  snakeKey: string,
  camelKey: string,
  defaultValue: boolean,
  programName: string,
): boolean {
  const camelVal = programRecord[camelKey];
  if (camelVal !== undefined && camelVal !== null) {
    if (typeof camelVal !== 'boolean') {
      throw new Error(`programs.${programName}.${camelKey} 必须为布尔值。`);
    }
    return camelVal;
  }

  const snakeVal = programRecord[snakeKey];
  if (snakeVal !== undefined && snakeVal !== null) {
    if (typeof snakeVal !== 'boolean') {
      throw new Error(`programs.${programName}.${snakeKey} 必须为布尔值。`);
    }
    return snakeVal;
  }

  return defaultValue;
}

/**
 * 读取并校验托管程序显示标题（缺省或空串回落为程序标识名）。
 * @param rawTitle 原始 title 字段值。
 * @param programName 托管程序标识名。
 * @returns 规范化标题字符串。
 */
function readProgramTitle(rawTitle: unknown, programName: string): string {
  if (rawTitle === undefined || rawTitle === null) return programName;

  if (typeof rawTitle !== 'string') {
    throw new Error(`programs.${programName}.title 必须为字符串。`);
  }

  const trimmedTitle = rawTitle.trim();
  if (trimmedTitle.length === 0) return programName;

  return trimmedTitle;
}

/** 禁止通过托管命令数组直调的 Shell 解释器可执行文件名集合（SEC-04）。 */
const FORBIDDEN_SHELL_INTERPRETERS = new Set([
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
  'sh',
  'bash',
  'zsh',
]);

/** 禁止与 Shell 解释器组合使用的内联脚本标志集合（SEC-04）。 */
const FORBIDDEN_SHELL_INLINE_FLAGS = new Set(['/c', '-c', '-command', '-encodedcommand', '-enc']);

/** 默认探活间隔（毫秒）。 */
const DEFAULT_PROGRAM_PROBE_INTERVAL_MS = 10_000;

/** 默认探活单次超时（毫秒）。 */
const DEFAULT_PROGRAM_PROBE_TIMEOUT_MS = 2_000;

/**
 * 校验程序管理模式字段（managed / external_probe，默认 managed）。
 * @param rawMode 原始 mode 字段值。
 * @param programName 程序标识名。
 * @returns 规范化模式值。
 */
function checkProgramMode(rawMode: unknown, programName: string): ProgramMode {
  if (rawMode === undefined || rawMode === null) return 'managed';

  if (typeof rawMode !== 'string') {
    throw new Error(`programs.${programName}.mode 必须为 managed | external_probe。`);
  }

  const trimmedMode = rawMode.trim();
  if (trimmedMode.length === 0 || trimmedMode === 'managed') return 'managed';
  if (trimmedMode === 'external_probe') return 'external_probe';

  throw new Error(`programs.${programName}.mode 不支持的值：${trimmedMode}`);
}

/**
 * 读取可选元数据字符串字段（category / icon / note），拦截控制字符与超长输入。
 * @param rawValue 原始字段值。
 * @param fieldName 字段名。
 * @param programName 程序标识名。
 * @param maxLen 允许最大长度。
 * @returns 清洗后的非空字符串或 undefined。
 */
function readProgramOptionalMeta(
  rawValue: unknown,
  fieldName: string,
  programName: string,
  maxLen: number,
): string | undefined {
  if (rawValue === undefined || rawValue === null) return undefined;

  if (typeof rawValue !== 'string') {
    throw new Error(`programs.${programName}.${fieldName} 必须为字符串。`);
  }
  if (/[\0\r\n]/u.test(rawValue)) {
    throw new Error(`programs.${programName}.${fieldName} 禁止包含换行或空字节。`);
  }

  const trimmed = rawValue.trim();
  if (trimmed.length === 0) return undefined;

  if (trimmed.length > maxLen) {
    throw new Error(`programs.${programName}.${fieldName} 长度超出上限（最大 ${String(maxLen)} 字符）。`);
  }
  return trimmed;
}

/**
 * 读取并校验探活数值参数（如 interval_ms / timeout_ms）。
 * @param probeRecord probe 原始配置对象。
 * @param snakeKey 蛇形字段名。
 * @param camelKey 驼峰字段名。
 * @param defaultValue 缺省值。
 * @param minValue 允许最小值。
 * @param maxValue 允许最大值。
 * @param programName 程序标识名。
 * @returns 校验后的整数值。
 */
function readProbeInteger(
  probeRecord: Record<string, unknown>,
  snakeKey: string,
  camelKey: string,
  defaultValue: number,
  minValue: number,
  maxValue: number,
  programName: string,
): number {
  let rawNum = probeRecord[camelKey];
  let usedKey = camelKey;
  if (rawNum === undefined || rawNum === null) {
    rawNum = probeRecord[snakeKey];
    usedKey = snakeKey;
  }
  if (rawNum === undefined || rawNum === null) return defaultValue;

  if (typeof rawNum !== 'number' || !Number.isInteger(rawNum) || rawNum < minValue || rawNum > maxValue) {
    throw new Error(
      `programs.${programName}.probe.${usedKey} 必须为 ${String(minValue)}~${String(maxValue)} 的整数。`,
    );
  }
  return rawNum;
}

/**
 * 解析并校验 HTTP 探活期望状态码列表（缺省为空数组，表示默认接受 2xx）。
 * @param probeRecord probe 原始配置对象。
 * @param programName 程序标识名。
 * @returns 状态码数组。
 */
function readProbeExpectStatus(probeRecord: Record<string, unknown>, programName: string): number[] {
  const rawExpect = probeRecord.expectStatus ?? probeRecord.expect_status ?? probeRecord.expect;
  if (rawExpect === undefined || rawExpect === null) return [];

  if (!Array.isArray(rawExpect)) {
    throw new Error(`programs.${programName}.probe.expect 必须为状态码整数数组。`);
  }

  const codes: number[] = [];
  for (const item of rawExpect) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 100 || item > 599) {
      throw new Error(`programs.${programName}.probe.expect 状态码必须为 100~599 整数。`);
    }
    codes.push(item);
  }
  return codes;
}

/**
 * 校验结构化程序探活配置（支持 tcp / http 两种模式及 SEC-05 探活目标约束）。
 * @param rawProbe 原始 probe 字段值。
 * @param fallbackHttpUrl 可选兜底 HTTP 探活 URL（来自 health_url 或 url）。
 * @param programName 程序标识名。
 * @returns 校验通过的 ProgramProbeConfig，未配置则返回 undefined。
 */
function checkProgramProbeConfig(
  rawProbe: unknown,
  fallbackHttpUrl: string | undefined,
  programName: string,
): ProgramProbeConfig | undefined {
  if (rawProbe === undefined || rawProbe === null) return undefined;

  if (!isRecord(rawProbe)) {
    throw new Error(`programs.${programName}.probe 必须为对象。`);
  }

  let probeType: ProgramProbeType | undefined;
  if (rawProbe.type !== undefined && rawProbe.type !== null) {
    if (rawProbe.type !== 'tcp' && rawProbe.type !== 'http') {
      throw new Error(`programs.${programName}.probe.type 仅支持 tcp | http。`);
    }
    probeType = rawProbe.type;
  }
  if (probeType === undefined) {
    if (rawProbe.port !== undefined && rawProbe.url === undefined) {
      probeType = 'tcp';
    }
    if (probeType === undefined) {
      probeType = 'http';
    }
  }

  const allowLan = readProgramBoolean(rawProbe, 'allow_lan', 'allowLan', false, programName);
  const intervalMs = readProbeInteger(
    rawProbe,
    'interval_ms',
    'intervalMs',
    DEFAULT_PROGRAM_PROBE_INTERVAL_MS,
    50,
    3_600_000,
    programName,
  );
  const timeoutMs = readProbeInteger(
    rawProbe,
    'timeout_ms',
    'timeoutMs',
    DEFAULT_PROGRAM_PROBE_TIMEOUT_MS,
    50,
    30_000,
    programName,
  );

  if (probeType === 'tcp') {
    let rawHost = '127.0.0.1';
    if (rawProbe.host !== undefined && rawProbe.host !== null) {
      if (typeof rawProbe.host !== 'string' || rawProbe.host.trim().length === 0) {
        throw new Error(`programs.${programName}.probe.host 必须为非空主机字符串。`);
      }
      rawHost = rawProbe.host.trim();
    }
    if (typeof rawProbe.port !== 'number' || !Number.isInteger(rawProbe.port)) {
      throw new Error(`programs.${programName}.probe.port 必须为整数端口。`);
    }
    const safeTcp = security.validateTcpProbeTarget({
      host: rawHost,          /** TCP 探活主机 */
      port: rawProbe.port,    /** TCP 探活端口 */
      allowLan,               /** 是否允许局域网目标 */
    });
    return {
      type: 'tcp',              /** TCP 端口探活 */
      host: safeTcp.host,       /** 已校验主机地址 */
      port: safeTcp.port,       /** 已校验端口号 */
      url: '',                  /** TCP 模式无 HTTP URL */
      expectStatus: [],         /** TCP 模式无状态码列表 */
      intervalMs,               /** 周期探活间隔 */
      timeoutMs,                /** 单次探活超时 */
      allowLan,                 /** 是否允许局域网目标 */
    };
  }

  let candidateUrl = '';
  if (typeof rawProbe.url === 'string' && rawProbe.url.trim().length > 0) {
    candidateUrl = rawProbe.url.trim();
  }
  if (candidateUrl.length === 0 && rawProbe.url !== undefined && rawProbe.url !== null) {
    throw new Error(`programs.${programName}.probe.url 必须为非空 URL 字符串。`);
  }
  if (candidateUrl.length === 0 && fallbackHttpUrl !== undefined) {
    candidateUrl = fallbackHttpUrl;
  }
  if (candidateUrl.length === 0) {
    throw new Error(`programs.${programName}.probe (http) 必须提供有效 url。`);
  }

  const parsedTarget = security.validateProbeTarget(candidateUrl, { allowLan });
  const expectStatus = readProbeExpectStatus(rawProbe, programName);
  return {
    type: 'http',                      /** HTTP 状态码探活 */
    host: '',                          /** HTTP 模式不使用 tcp host */
    port: 0,                           /** HTTP 模式不使用 tcp port */
    url: parsedTarget.toString(),      /** 已通过 SEC-05 校验的探活 URL */
    expectStatus,                      /** 视为存活的期望状态码列表 */
    intervalMs,                        /** 周期探活间隔 */
    timeoutMs,                         /** 单次探活超时 */
    allowLan,                          /** 是否允许局域网目标 */
  };
}

/**
 * 校验托管程序命令数组（必填非空字符串数组，严禁控制字符、反引号、`$(` 与 Shell 解释器内联脚本）。
 * @param rawCommand 原始 command 字段值。
 * @param programName 托管程序标识名。
 * @returns 规范化不可变命令参数数组。
 */
function checkProgramCommand(rawCommand: unknown, programName: string): string[] {
  if (!Array.isArray(rawCommand) || rawCommand.length === 0) {
    throw new Error(`programs.${programName}.command 必须为非空字符串数组。`);
  }

  const commandArgs: string[] = [];
  for (const rawCommandPart of rawCommand) {
    //G 拦截空字节、换行符、反引号与 `$(` 替换符（保留 {dataDir} 供运行期替换）。
    if (
      typeof rawCommandPart !== 'string'
      || rawCommandPart.trim().length === 0
      || /[\0\r\n`]/u.test(rawCommandPart)
      || rawCommandPart.includes('$(')
    ) {
      throw new Error(`programs.${programName}.command 每项必须为不含控制字符、反引号或 \`$(\` 的非空字符串。`);
    }
    commandArgs.push(rawCommandPart.trim());
  }

  //G SEC-04：禁止借托管程序直接拉起 cmd/powershell/sh/bash 内联脚本，阻断壳解释器绕过。
  const binName = path.basename(commandArgs[0]).toLowerCase();
  if (FORBIDDEN_SHELL_INTERPRETERS.has(binName)) {
    const hasInlineFlag = commandArgs
      .slice(1)
      .some((argPart) => FORBIDDEN_SHELL_INLINE_FLAGS.has(argPart.toLowerCase()));
    if (hasInlineFlag) {
      throw new Error(`programs.${programName}.command 禁止通过 Shell 解释器执行内联脚本（${binName}）。`);
    }
  }
  return commandArgs;
}

/**
 * 校验托管程序可选相对工作目录（禁止绝对路径、盘符、空字节与 `..` 目录穿越）。
 * @param rawCwd 原始 cwd 字段值。
 * @param programName 托管程序标识名。
 * @returns 安全相对工作目录或 undefined。
 */
function checkProgramCwd(rawCwd: unknown, programName: string): string | undefined {
  if (rawCwd === undefined || rawCwd === null) return undefined;

  if (typeof rawCwd !== 'string') {
    throw new Error(`programs.${programName}.cwd 必须为相对路径字符串。`);
  }

  const trimmedCwd = rawCwd.trim();
  if (trimmedCwd.length === 0) {
    throw new Error(`programs.${programName}.cwd 不能为空字符串。`);
  }

  //G SEC-03：仅放行安全相对目录，拦截绝对路径、盘符、空字节与 `..` 穿越。
  const cwdSegments = trimmedCwd.split(/[\\/]/u);
  if (trimmedCwd.includes('\0') || isAbsoluteOrDrivePath(trimmedCwd) || cwdSegments.includes('..')) {
    throw new Error(`programs.${programName}.cwd 禁止绝对路径、盘符或 \`..\` 目录穿越：${trimmedCwd}`);
  }
  return trimmedCwd;
}

/**
 * 读取并经 SEC-05 外链校验器核验托管程序 URL 字段（放行本机非运维端口及受信任 VGR :30188）。
 * @param programRecord 单个托管程序原始配置对象。
 * @param snakeKey 蛇形字段名。
 * @param camelKey 驼峰字段名。
 * @param programName 托管程序标识名。
 * @param allowQuery 是否允许 URL 携带查询串。
 * @param allowLan 是否允许显式配置的局域网受信任 VGR 端口。
 * @returns 校验通过的 URL 字符串或 undefined。
 */
function readProgramUrl(
  programRecord: Record<string, unknown>,
  snakeKey: string,
  camelKey: string,
  programName: string,
  allowQuery: boolean,
  allowLan = false,
): string | undefined {
  let rawUrlValue = programRecord[camelKey];
  let usedFieldName = camelKey;
  if (rawUrlValue === undefined || rawUrlValue === null) {
    rawUrlValue = programRecord[snakeKey];
    usedFieldName = snakeKey;
  }
  if (rawUrlValue === undefined || rawUrlValue === null) return undefined;

  if (typeof rawUrlValue !== 'string') {
    throw new Error(`programs.${programName}.${usedFieldName} 必须为 URL 字符串。`);
  }

  const trimmedUrl = rawUrlValue.trim();
  if (trimmedUrl.length === 0) return undefined;

  //G 统一走 SEC-05 外链校验器：拦云元数据、控制运维端口段与非法协议，放行 30184 与本机 VGR :30188。
  security.validateOutboundUrl(trimmedUrl, {
    allowQuery,
    allowTrustedVgr: true,
    allowLanForTrustedVgr: allowLan,
  });
  return trimmedUrl;
}

/**
 * 校验托管程序窗口模式字段（embedded / detachable / external，默认 detachable）。
 * @param programRecord 单个托管程序原始配置对象。
 * @param programName 托管程序标识名。
 * @returns 规范化窗口模式枚举值。
 */
function checkProgramWindowMode(programRecord: Record<string, unknown>, programName: string): ProgramWindowMode {
  let rawMode = programRecord.windowMode;
  let usedFieldName = 'windowMode';
  if (rawMode === undefined || rawMode === null) {
    rawMode = programRecord.window_mode;
    usedFieldName = 'window_mode';
  }
  if (rawMode === undefined || rawMode === null) return 'detachable';

  if (typeof rawMode !== 'string') {
    throw new Error(`programs.${programName}.${usedFieldName} 必须为 embedded | detachable | external。`);
  }

  const trimmedMode = rawMode.trim();
  if (!PROGRAM_WINDOW_MODES.has(trimmedMode)) {
    throw new Error(`programs.${programName}.${usedFieldName} 不支持的值：${trimmedMode}`);
  }
  return trimmedMode as ProgramWindowMode;
}

/**
 * 校验托管程序可选显式环境变量映射（拒绝非对象、原型链保留键与非法嵌套值）。
 * @param rawEnv 原始 `env` 字段值。
 * @param programName 托管程序标识名。
 * @returns 规范化字符串键值映射或 undefined。
 */
function checkProgramEnv(rawEnv: unknown, programName: string): Record<string, string> | undefined {
  if (rawEnv === undefined || rawEnv === null) return undefined;

  if (!isRecord(rawEnv)) {
    throw new Error(`programs.${programName}.env 必须为键值映射对象。`);
  }

  const normalizedEnv: Record<string, string> = {};
  let entryCount = 0;
  for (const [envKey, envValue] of Object.entries(rawEnv)) {
    const cleanKey = envKey.trim();
    if (cleanKey.length === 0 || RESERVED_PROTO_KEYS.has(cleanKey)) {
      throw new Error(`programs.${programName}.env 包含非法环境变量键名：${envKey}`);
    }
    if (typeof envValue === 'string') {
      normalizedEnv[cleanKey] = envValue;
      entryCount += 1;
      continue;
    }
    if (typeof envValue === 'number' || typeof envValue === 'boolean') {
      normalizedEnv[cleanKey] = String(envValue);
      entryCount += 1;
      continue;
    }
    throw new Error(`programs.${programName}.env.${cleanKey} 必须为字符串、数字或布尔值。`);
  }
  if (entryCount === 0) return undefined;

  return normalizedEnv;
}

/**
 * 校验 config.yaml 的 programs 外部托管程序列表（入口一次性全量校验）。
 * @param rawPrograms 原始 programs 字段。
 * @returns 规范化的托管程序配置数组。
 */
export function checkProgramsConfig(rawPrograms: unknown): ProgramItemConfig[] {
  if (rawPrograms === undefined || rawPrograms === null) return [];

  if (!Array.isArray(rawPrograms)) {
    throw new Error('config.yaml 的 programs 字段必须为数组。');
  }

  const programList: ProgramItemConfig[] = [];
  const seenProgramNames = new Set<string>();
  for (const rawProgramEntry of rawPrograms) {
    if (!isRecord(rawProgramEntry) || typeof rawProgramEntry.name !== 'string') {
      throw new Error('config.yaml 的 programs 项必须提供字符串类型 name。');
    }

    const programName = rawProgramEntry.name.trim();
    //G 拦截非法程序名、原型保留键以及重复登记的托管程序名。
    if (programName.length === 0 || RESERVED_PROTO_KEYS.has(programName) || !SAFE_PROGRAM_NAME.test(programName)) {
      throw new Error(`非法托管程序名 programs[].name：${rawProgramEntry.name}`);
    }
    if (seenProgramNames.has(programName)) {
      throw new Error(`config.yaml 的 programs 存在重复程序名：${programName}`);
    }
    seenProgramNames.add(programName);

    //M 依次校验全部字段并兼容 snake_case / camelCase 与 managed / external_probe 双模。
    const title = readProgramTitle(rawProgramEntry.title, programName);
    const mode = checkProgramMode(rawProgramEntry.mode, programName);
    const enabled = readProgramBoolean(rawProgramEntry, 'enabled', 'enabled', true, programName);
    const defaultLifecycleBool = mode === 'managed';
    const autoStart = readProgramBoolean(rawProgramEntry, 'auto_start', 'autoStart', defaultLifecycleBool, programName);
    const killOnExit = readProgramBoolean(
      rawProgramEntry,
      'kill_on_exit',
      'killOnExit',
      defaultLifecycleBool,
      programName,
    );
    let programAllowLan = false;
    if (isRecord(rawProgramEntry.probe)) {
      const probeRec = rawProgramEntry.probe;
      if (probeRec.allowLan === true || probeRec.allow_lan === true) {
        programAllowLan = true;
      }
    }
    const url = readProgramUrl(rawProgramEntry, 'url', 'url', programName, true, programAllowLan);
    const rawHealthUrl = readProgramUrl(
      rawProgramEntry,
      'health_url',
      'healthUrl',
      programName,
      false,
      programAllowLan,
    );
    const windowMode = checkProgramWindowMode(rawProgramEntry, programName);
    const category = readProgramOptionalMeta(rawProgramEntry.category, 'category', programName, 64);
    const icon = readProgramOptionalMeta(rawProgramEntry.icon, 'icon', programName, 64);
    const note = readProgramOptionalMeta(rawProgramEntry.note, 'note', programName, 500);

    let command: string[] = [];
    let cwd: string | undefined;
    let env: Record<string, string> | undefined;
    let probe = checkProgramProbeConfig(rawProgramEntry.probe, rawHealthUrl ?? url, programName);

    if (mode === 'external_probe') {
      //G external_probe 只探活纳管外部已有服务，严禁夹带 command/cwd 或启用自拉起/强杀。
      if (rawProgramEntry.command !== undefined && rawProgramEntry.command !== null) {
        throw new Error(`programs.${programName}.command 在 external_probe 模式下禁止配置。`);
      }
      if (rawProgramEntry.cwd !== undefined && rawProgramEntry.cwd !== null) {
        throw new Error(`programs.${programName}.cwd 在 external_probe 模式下禁止配置。`);
      }
      if (autoStart) {
        throw new Error(`programs.${programName}.auto_start 在 external_probe 模式下禁止为 true。`);
      }
      if (killOnExit) {
        throw new Error(`programs.${programName}.kill_on_exit 在 external_probe 模式下禁止为 true。`);
      }
      if (probe === undefined) {
        const fallbackProbeTarget = rawHealthUrl ?? url;
        if (fallbackProbeTarget === undefined) {
          throw new Error(`programs.${programName} 在 external_probe 模式下必须配置 probe 或 health_url/url。`);
        }
        const allowFallbackQuery = rawHealthUrl === undefined && url !== undefined;
        const validatedFallback = security.validateProbeTarget(fallbackProbeTarget, {
          allowQuery: allowFallbackQuery,
        });
        probe = {
          type: 'http',
          host: '',
          port: 0,
          url: validatedFallback.toString(),
          expectStatus: [],
          intervalMs: DEFAULT_PROGRAM_PROBE_INTERVAL_MS,
          timeoutMs: DEFAULT_PROGRAM_PROBE_TIMEOUT_MS,
          allowLan: false,
        };
      }
    }

    if (mode === 'managed') {
      command = checkProgramCommand(rawProgramEntry.command, programName);
      cwd = checkProgramCwd(rawProgramEntry.cwd, programName);
      env = checkProgramEnv(rawProgramEntry.env, programName);
      if (rawHealthUrl !== undefined) {
        security.validateProbeTarget(rawHealthUrl, { allowLan: probe?.allowLan ?? false });
      }
    }

    let resolvedHealthUrl = rawHealthUrl;
    if (resolvedHealthUrl === undefined && probe !== undefined && probe.type === 'http') {
      resolvedHealthUrl = probe.url;
    }

    programList.push({
      name: programName,               /** 托管程序唯一标识名 */
      title,                           /** 托盘与窗口展示标题 */
      mode,                            /** 管理模式（managed / external_probe） */
      enabled,                         /** 是否启用 */
      autoStart,                       /** 主服务就绪时是否自动拉起 */
      command,                         /** 启动命令与参数数组 */
      cwd,                             /** 可选安全相对工作目录 */
      env,                             /** 可选显式环境变量映射 */
      url,                             /** 可选界面访问地址 */
      healthUrl: resolvedHealthUrl,    /** 可选健康探活地址 */
      probe,                           /** 可选健康探活配置 */
      windowMode,                      /** 窗口打开模式 */
      killOnExit,                      /** 主服务退出时是否连带强杀 */
      category,                        /** 可选展示分类元数据 */
      icon,                            /** 可选展示图标元数据 */
      note,                            /** 可选补充备注说明 */
    });
  }
  return programList;
}

/**
 * 一次性校验并归一化 `serve` 命令的全部运行参数。
 * @param input 原始入参对象。
 * @returns 供 JimuHttpServer 直接信任使用的标准配置。
 */
export function checkServeOptions(input: RawServeInput): ServeOptions {
  //M 依次校验监听地址、端口与数据目录，任一非法即在入口显式抛错。
  const host = checkHost(input.host);
  const port = checkPort(input.port);
  const dataInfo = checkDataDir(input.dataDir);
  const token = (input.token ?? '').trim();
  const workerToken = (input.workerToken ?? '').trim();
  return {
    host,                                  /** 校验通过的 HTTP 监听地址 */
    port,                                  /** 校验通过的监听端口 */
    dataDir: dataInfo.dataDir,             /** 数据根目录路径 */
    dataDirName: dataInfo.dataDirName,     /** 数据目录末段名称 */
    token,                                 /** 远端访问固定鉴权令牌 */
    workerToken,                           /** 外部协同专用鉴权令牌（worker_relay） */
  };
}

/**
 * 合并 CLI 显式参数与 config.yaml 兜底配置，并执行一次性启动选项校验（CLI 未传字段不覆盖 config.yaml）。
 * @param cli CLI 或上层显式传入的原始参数（未传字段须保持 undefined）。
 * @param cfg 已加载的 config.yaml 配置快照。
 * @returns 校验通过的最终 ServeOptions。
 */
export function resolveServeStartupOptions(cli: RawServeInput, cfg?: JimuConfig): ServeOptions {
  return checkServeOptions({
    host: cli.host ?? cfg?.server.host,                         /** CLI 显式 host 优先，缺省回落 config.yaml */
    port: cli.port ?? cfg?.server.port,                         /** CLI 显式 port 优先，缺省回落 config.yaml */
    dataDir: cli.dataDir ?? cfg?.dataDirName,                   /** CLI 显式 dataDir 优先，缺省回落 config.yaml */
    token: cli.token ?? cfg?.server.token,                      /** CLI 显式 token 优先，缺省回落 config.yaml */
    workerToken: cli.workerToken ?? cfg?.server.workerToken,    /** CLI 显式 workerToken 优先，缺省回落 config.yaml */
  });
}

/**
 * 一次性校验从 YAML 文档解析出的原始配置对象（错误信息不回显敏感原文）。
 * @param written YAML 解析后的原始值。
 * @returns 供 Resources 服务持有的强类型配置快照。
 */
export function checkYamlConfig(written: unknown): JimuConfig {
  //M 首次运行或配置文件为空时，返回零预填密钥的本机安全默认配置快照。
  if (written === null || written === undefined) {
    return {
      server: { host: DEFAULT_HOST, port: DEFAULT_PORT, token: '', workerToken: '' },
      dataDirName: DEFAULT_DATA_DIR_NAME,                               /** 默认同级数据目录名 */
      plugins: [],                                                      /** 默认不强绑内置插件 */
      db: { dialect: 'sqlite', file: DEFAULT_DB_FILE },                 /** 默认 SQLite 落盘位置 */
      workspaces: {},                                                   /** 默认仅启用内置 default 工作区 */
      bots: [],                                                         /** 默认空机器人清单 */
      providers: {},                                                    /** 默认零预填上游密钥 */
      programs: [],                                                     /** 默认空外部托管程序清单 */
      raw: {},                                                          /** 空原始配置对象 */
    };
  }
  if (!isRecord(written)) {
    throw new Error('config.yaml 顶层内容必须为键值映射对象。');
  }

  //M 提取 server 与 storage 顶层段落，随后逐段送入专项校验器。
  let srv: Record<string, unknown> = {};
  if (isRecord(written.server)) {
    srv = written.server;
  }
  let storage: Record<string, unknown> = {};
  if (isRecord(written.storage)) {
    storage = written.storage;
  }

  let rawHost: string | undefined;
  if (typeof srv.host === 'string') {
    rawHost = srv.host;
  }
  let rawPort: string | number | undefined;
  if (typeof srv.port === 'number' || typeof srv.port === 'string') {
    rawPort = srv.port;
  }
  let rawToken = '';
  if (typeof srv.token === 'string') {
    rawToken = srv.token.trim();
  }
  let rawWorkerToken = '';
  if (typeof srv.worker_token === 'string') {
    rawWorkerToken = srv.worker_token.trim();
  }
  if (rawWorkerToken.length === 0 && typeof srv.workerToken === 'string') {
    rawWorkerToken = srv.workerToken.trim();
  }
  let rawDataName: string | undefined;
  if (typeof storage.data_dir_name === 'string') {
    rawDataName = storage.data_dir_name;
  }

  const host = checkHost(rawHost);
  const port = checkPort(rawPort);
  const dataInfo = checkDataDir(rawDataName);
  const plugins = checkPluginsList(written.plugins);
  const db = checkDbConfig(written.db);
  const workspaces = checkWorkspacesConfig(written.workspaces);
  const bots = checkBotsConfig(written.bots);
  const providers = checkProvidersConfig(written.providers);
  const programs = checkProgramsConfig(written.programs);

  return {
    server: { host, port, token: rawToken, workerToken: rawWorkerToken },
    dataDirName: dataInfo.dataDirName,          /** 校验后的数据目录名 */
    plugins,                                    /** 规范化的插件挂载列表 */
    db,                                         /** 规范化的数据库方言与路径配置 */
    workspaces,                                 /** 校验后的工作区路径映射 */
    bots,                                       /** 动态机器人配置数组 */
    providers,                                  /** 上游模型供应商映射表 */
    programs,                                   /** 外部托管程序配置列表 */
    raw: written,                               /** 保留原始 YAML 视图供 /api/settings 脱敏展示 */
  };
}

/**
 * 解析 `serve` 子命令参数表为原始配置对象。
 * @param args 子命令后面的参数切片。
 * @returns 待入口校验的原始参数。
 */
export function parseServeArgs(args: readonly string[]): RawServeInput {
  let dataDir: string | undefined;
  let port: string | undefined;
  let host: string | undefined;
  let token: string | undefined;
  let workerToken: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    const value = args[i + 1];
    if (
      flag === '--data'
      || flag === '--port'
      || flag === '--host'
      || flag === '--token'
      || flag === '--worker-token'
    ) {
      //G 选项缺少紧随参数值时立即拒绝。
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`参数 ${flag} 缺少取值。`);
      }
      if (flag === '--data') {
        dataDir = value;
      }
      if (flag === '--port') {
        port = value;
      }
      if (flag === '--host') {
        host = value;
      }
      if (flag === '--token') {
        token = value;
      }
      if (flag === '--worker-token') {
        workerToken = value;
      }
      i += 1;
      continue;
    }

    throw new Error(`不支持的命令行参数：${flag}`);
  }
  const parsedArgs: {
    dataDir?: string;        /** 数据根目录参数 */
    port?: string;           /** 监听端口参数 */
    host?: string;           /** 监听地址参数 */
    token?: string;          /** 主鉴权令牌参数 */
    workerToken?: string;    /** 外部协同令牌参数 */
  } = { dataDir, port, host };
  if (token !== undefined) {
    parsedArgs.token = token;
  }
  if (workerToken !== undefined) {
    parsedArgs.workerToken = workerToken;
  }
  return parsedArgs;
}
