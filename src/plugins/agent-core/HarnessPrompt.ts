/**
 * DeepSeek Harness 基础身份系统提示词与 Bot 磁盘提示词文件安全解析模块（归属 agent-core 插件）：
 * 1. 提供源自 `deepseek-harness/packages/core/system-prompt/src/index.ts`（`harness:identity`，`HARNESS_IDENTITY = -1000`）
 *    的纯净 DeepSeek Harness 基础身份声明（已剥离 Harness 内置工具清单与工具使用说明，由 JimuBots 注入真实工具定义），
 *    供所有经由 `ModelPi` / `agent-core` 调用上游模型的 Bot 会话置于稳定前缀最顶部；
 * 2. 支持 `bots[].system_prompt_file` 与 `.md` / `./` / `bots/` 形式的 `bots[].system_prompt` 磁盘安全加载，
 *    严格执行 `SEC-03` 防 `..` 目录穿越、防盘符/绝对路径逃逸与 `realpathSync` 符号链接边界校验；
 * 3. 支持未显式配置提示词时默认绑定 `bots/<botId>/SOUL.md`，并暴露规范化真实路径供 `Bots.ts` 去重防止双重注入。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';

/**
 * 源自 DeepSeek Harness (`packages/core/system-prompt/src/index.ts`, `harness:identity`) 的基础身份提示词。
 * 仅保留 DeepSeek Harness 助手身份与核心协作原则，已完全剥离 Harness 自身的工具清单与工具调用指令段。
 */
export const DEEPSEEK_HARNESS_BASE_PROMPT = [
  'You are an AI agent powered by DeepSeek Harness.',
  'You are a helpful, accurate, and reliable AI assistant.',
  'Follow the persona, user preferences, and available tool definitions provided below.',
].join('\n');

/** 默认所有经由本地 API 模型调用的 Bot 会话均前置 DeepSeek Harness 基础身份提示词。 */
export const DEFAULT_HARNESS_BASE_PROMPT_ENABLED = true;

/** Bot 系统提示词解析来源类型（inline 内联文本 / file 磁盘文件 / default_soul 缺省绑定 SOUL.md）。 */
export type ResolvedBotPromptSource = 'inline' | 'file' | 'default_soul';

/** 解析单个 Bot 系统提示词后的结构化结果。 */
export interface ResolvedBotSystemPrompt {
  readonly text: string;                       /** 最终解析出的系统提示词文本（未命中或默认走 SOUL.md 时为空串） */
  readonly source: ResolvedBotPromptSource;    /** 系统提示词解析来源 */
  readonly realFilePath?: string;              /** 若从磁盘文件加载，记录其 canonical realpath（供与 SOUL.md 去重） */
  readonly configuredFilePath?: string;        /** 配置中原始声明的相对文件路径（仅 source === 'file' 时存在） */
}

/** 校验并读取单个受控提示词文件的入参（单对象入参 `#783`）。 */
export interface ResolveSafePromptFileInput {
  readonly dataDir: string;         /** JimuBots 受控数据根目录（`<dataDir>`） */
  readonly relativePath: string;    /** 配置声明的相对文件路径 */
  readonly fieldLabel: string;      /** 安全报错说明标签（如 bots[default].system_prompt_file） */
}

/** 受控提示词文件安全读取返回值。 */
export interface SafePromptFileReadResult {
  readonly realFilePath: string;    /** 通过 realpath 沙箱校验的物理路径 */
  readonly content: string;         /** 去除首尾空白后的 UTF-8 文件正文 */
}

/** 解析 Bot 配置系统提示词单对象入参（`#783`）。 */
export interface ResolveBotPromptInput {
  readonly dataDir: string;                  /** JimuBots 受控数据根目录 */
  readonly botId: string;                    /** 目标机器人 ID */
  readonly botName?: string;                 /** 可选目标机器人显示名 */
  readonly fallbackInlinePrompt?: string;    /** 可选来自已校验 BotConfig 的兜底系统提示词文本 */
  readonly rawBots: unknown;                 /** `ctx.resources.config.raw.bots` 原始配置数组 */
}

/** 读取 Bot `harness_base_prompt` 开关的单对象入参（`#783`）。 */
export interface ResolveHarnessEnabledInput {
  readonly rawBots: unknown;    /** `ctx.resources.config.raw.bots` 原始配置数组 */
  readonly botId: string;       /** 目标机器人 ID */
  readonly botName?: string;    /** 可选目标机器人显示名 */
}

/**
 * 在原始 `config.yaml` 的 `bots` 数组中按 `id` 或 `name` 查找对应的原始配置对象。
 * @param rawBots `config.raw.bots` 原始值。
 * @param botId 目标机器人 ID。
 * @param botName 可选目标机器人显示名。
 * @returns 匹配的原始配置记录或 undefined。
 */
function findRawBotEntry(
  rawBots: unknown,
  botId: string,
  botName?: string,
): Record<string, unknown> | undefined {
  if (!Array.isArray(rawBots)) return undefined;

  const cleanId = botId.trim();
  const cleanName = (botName ?? '').trim();
  for (const entry of rawBots) {
    if (!checks.isRecord(entry)) {
      continue;
    }
    let entryId = '';
    if (typeof entry.id === 'string') {
      entryId = entry.id.trim();
    }
    let entryName = '';
    if (typeof entry.name === 'string') {
      entryName = entry.name.trim();
    }
    if (cleanId.length > 0 && (entryId === cleanId || entryName === cleanId)) return entry;
    if (cleanName.length > 0 && (entryId === cleanName || entryName === cleanName)) return entry;
  }
  return undefined;
}

/**
 * 解析目标机器人是否启用 DeepSeek Harness 基础身份系统提示词（默认 `true`，仅显式配置 `false` 时关闭）。
 * @param input 包含原始 bots 配置列表与机器人标识的单对象入参。
 * @returns 启用返回 `true`，显式关闭返回 `false`。
 */
export function isHarnessBasePromptEnabledForBot(input: ResolveHarnessEnabledInput): boolean {
  const rawEntry = findRawBotEntry(input.rawBots, input.botId, input.botName);
  if (rawEntry === undefined) return DEFAULT_HARNESS_BASE_PROMPT_ENABLED;

  if (typeof rawEntry.harness_base_prompt === 'boolean') return rawEntry.harness_base_prompt;
  if (typeof rawEntry.harnessBasePrompt === 'boolean') return rawEntry.harnessBasePrompt;

  return DEFAULT_HARNESS_BASE_PROMPT_ENABLED;
}

/**
 * 判断 `bots[].system_prompt` 字符串是否应作为磁盘文件路径解析：
 * 仅对单行且以 `.md` 结尾，或以 `./` / `.\` / `../` / `..\` / `bots/` / `bots\` / `genes/` / `genes\` 开头的路径生效，
 * 避免误伤多行或普通内联自然语言系统提示词。
 * @param rawPrompt 原始 `system_prompt` 字符串。
 * @returns 符合文件路径特征返回 true。
 */
export function isSystemPromptFilePathSpec(rawPrompt: string): boolean {
  const trimmed = rawPrompt.trim();
  if (trimmed.length === 0 || /[\r\n]/u.test(trimmed)) return false;

  const lower = trimmed.toLowerCase();
  if (lower.startsWith('./') || lower.startsWith('.\\')) return true;
  if (lower.startsWith('../') || lower.startsWith('..\\')) return true;
  if (lower.startsWith('bots/') || lower.startsWith('bots\\')) return true;
  if (lower.startsWith('genes/') || lower.startsWith('genes\\')) return true;
  if (lower.endsWith('.md')) return true;

  return false;
}

/**
 * 校验物理路径是否严格位于受控基准目录（canonical realpath）之内。
 * @param realBase 已解析的基准目录真实路径。
 * @param candidatePath 待校验的规范化路径。
 * @returns 处于受控目录边界内返回 true。
 */
function isPathInsideBaseDir(realBase: string, candidatePath: string): boolean {
  let prefix = realBase + path.sep;
  if (realBase.endsWith(path.sep)) {
    prefix = realBase;
  }
  if (process.platform === 'win32') {
    const lowerTarget = candidatePath.toLowerCase();
    const lowerBase = realBase.toLowerCase();
    const lowerPrefix = prefix.toLowerCase();
    return lowerTarget === lowerBase || lowerTarget.startsWith(lowerPrefix);
  }
  return candidatePath === realBase || candidatePath.startsWith(prefix);
}

/**
 * 校验候选文件是否存在并拦截符号链接越界逃逸，安全读取 UTF-8 文本（SEC-03）。
 * @param input 包含基准真实目录、候选物理路径与报错标签的单对象入参。
 * @returns 文件存在且通过边界校验时返回 `{ realFilePath, content }`；不存在返回 undefined。
 */
function readCandidatePromptFileStrict(input: {
  readonly realDataDir: string;      /** `<dataDir>` 真实物理路径 */
  readonly candidatePath: string;    /** 候选文件绝对路径 */
  readonly fieldLabel: string;       /** 安全报错标签 */
}): SafePromptFileReadResult | undefined {
  let lstatInfo: fs.Stats;
  try {
    lstatInfo = fs.lstatSync(input.candidatePath);
  } catch (error: unknown) {
    const errCode = (error as NodeJS.ErrnoException | undefined)?.code;
    if (errCode === 'ENOENT' || errCode === 'ENOTDIR') return undefined;

    throw new security.SecurityError('SEC-03', 403, `${input.fieldLabel} 无法安全访问目标提示词路径`);
  }

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(input.candidatePath);
  } catch {
    if (lstatInfo.isSymbolicLink()) {
      throw new security.SecurityError('SEC-03', 403, `${input.fieldLabel} 禁止通过失效或非法符号链接读取提示词文件`);
    }
    return undefined;
  }

  if (!isPathInsideBaseDir(input.realDataDir, realTarget)) {
    throw new security.SecurityError('SEC-03', 403, `${input.fieldLabel} 真实路径越出 dataDir 受控沙箱边界`);
  }

  const statInfo = fs.statSync(realTarget);
  if (!statInfo.isFile()) {
    throw new security.SecurityError('SEC-03', 403, `${input.fieldLabel} 目标路径不是普通文件`);
  }

  const content = fs.readFileSync(realTarget, 'utf8').trim();
  return {
    realFilePath: realTarget,
    content,
  };
}

/**
 * 按 `SEC-03` 严格校验相对 `<dataDir>` 的系统提示词文件路径并安全读取内容：
 * 拦截空字节、换行控制字符、绝对路径、Windows 盘符路径、`..` 穿越段及符号链接越界逃逸；
 * 当相对路径以 `bots/` 开头且 `<dataDir>/bots/...` 不存在时，自动兼容回查 `<dataDir>/genes/bots/...`。
 * @param input 包含数据根目录、相对路径与错误标签的单对象入参。
 * @returns 文件存在且安全时返回 `{ realFilePath, content }`；合法相对路径文件尚未创建时优雅返回 undefined。
 */
export function resolveSafePromptFilePath(
  input: ResolveSafePromptFileInput,
): SafePromptFileReadResult | undefined {
  const trimmed = input.relativePath.trim();
  if (trimmed.length === 0 || /[\0\r\n]/u.test(trimmed)) {
    throw new security.SecurityError('SEC-03', 400, `${input.fieldLabel} 不能为空或包含非法控制字符`);
  }
  if (checks.isAbsoluteOrDrivePath(trimmed)) {
    throw new security.SecurityError('SEC-03', 403, `${input.fieldLabel} 禁止使用绝对路径或盘符路径：${trimmed}`);
  }

  const rawSegments = trimmed.split(/[\\/]/u);
  for (const segment of rawSegments) {
    if (segment === '..') {
      throw new security.SecurityError('SEC-03', 403, `${input.fieldLabel} 禁止包含目录穿越段 \`..\`：${trimmed}`);
    }
  }

  const normalizedRel = rawSegments
    .filter((segment) => segment.length > 0 && segment !== '.')
    .join('/');
  if (normalizedRel.length === 0) {
    throw new security.SecurityError('SEC-03', 403, `${input.fieldLabel} 必须指向具体提示词文件：${trimmed}`);
  }

  let realDataDir = path.resolve(input.dataDir);
  if (fs.existsSync(input.dataDir)) {
    realDataDir = fs.realpathSync(input.dataDir);
  }

  const primaryCandidate = path.resolve(realDataDir, normalizedRel);
  if (!isPathInsideBaseDir(realDataDir, primaryCandidate)) {
    throw new security.SecurityError('SEC-03', 403, `${input.fieldLabel} 解析路径越出 dataDir 边界：${trimmed}`);
  }

  const primaryRead = readCandidatePromptFileStrict({
    realDataDir,
    candidatePath: primaryCandidate,
    fieldLabel: input.fieldLabel,
  });
  if (primaryRead !== undefined) return primaryRead;

  //M 兼容 `bots/<botId>/SOUL.md` 写法与 `<dataDir>/genes/bots/<botId>/SOUL.md` 磁盘基因目录布局。
  if (normalizedRel.startsWith('bots/')) {
    const genesCandidate = path.resolve(realDataDir, 'genes', normalizedRel);
    if (!isPathInsideBaseDir(realDataDir, genesCandidate)) {
      throw new security.SecurityError('SEC-03', 403, `${input.fieldLabel} 解析路径越出 dataDir 边界：${trimmed}`);
    }
    return readCandidatePromptFileStrict({
      realDataDir,
      candidatePath: genesCandidate,
      fieldLabel: input.fieldLabel,
    });
  }

  return undefined;
}

/**
 * 统一解析单个 Bot 的配置系统提示词（按优先级：`system_prompt_file` > 文件路径型 `system_prompt` > 内联 `system_prompt` > 缺省 `SOUL.md`）。
 * @param input 包含 dataDir、botId、botName、兜底内联提示词与原始 bots 配置的单对象入参。
 * @returns 结构化的提示词文本、来源类型与可选真实文件路径。
 */
export function resolveBotConfiguredSystemPrompt(input: ResolveBotPromptInput): ResolvedBotSystemPrompt {
  const rawEntry = findRawBotEntry(input.rawBots, input.botId, input.botName);
  const botLabel = `bots[${input.botId}]`;

  //M 1. 优先处理显式声明的 `system_prompt_file` / `systemPromptFile`。
  let explicitFileSpec = '';
  if (rawEntry !== undefined) {
    if (rawEntry.system_prompt_file !== undefined && rawEntry.system_prompt_file !== null) {
      if (typeof rawEntry.system_prompt_file !== 'string') {
        throw new security.SecurityError('SEC-03', 400, `${botLabel}.system_prompt_file 必须为字符串`);
      }
      explicitFileSpec = rawEntry.system_prompt_file.trim();
    }
    if (rawEntry.systemPromptFile !== undefined && rawEntry.systemPromptFile !== null) {
      if (typeof rawEntry.systemPromptFile !== 'string') {
        throw new security.SecurityError('SEC-03', 400, `${botLabel}.systemPromptFile 必须为字符串`);
      }
      explicitFileSpec = rawEntry.systemPromptFile.trim();
    }
  }

  if (explicitFileSpec.length > 0) {
    const fileResult = resolveSafePromptFilePath({
      dataDir: input.dataDir,
      relativePath: explicitFileSpec,
      fieldLabel: `${botLabel}.system_prompt_file`,
    });
    return {
      text: fileResult?.content ?? '',
      source: 'file',
      realFilePath: fileResult?.realFilePath,
      configuredFilePath: explicitFileSpec,
    };
  }

  //M 2. 解析 `system_prompt` / `systemPrompt`：若为 `.md` 或 `./` / `bots/` 路径则自动按受控文件读取。
  let rawInlineOrPath = (input.fallbackInlinePrompt ?? '').trim();
  if (rawEntry !== undefined) {
    if (typeof rawEntry.system_prompt === 'string') {
      rawInlineOrPath = rawEntry.system_prompt.trim();
    }
    if (typeof rawEntry.systemPrompt === 'string') {
      rawInlineOrPath = rawEntry.systemPrompt.trim();
    }
  }

  if (rawInlineOrPath.length > 0 && isSystemPromptFilePathSpec(rawInlineOrPath)) {
    const fileResult = resolveSafePromptFilePath({
      dataDir: input.dataDir,
      relativePath: rawInlineOrPath,
      fieldLabel: `${botLabel}.system_prompt`,
    });
    return {
      text: fileResult?.content ?? '',
      source: 'file',
      realFilePath: fileResult?.realFilePath,
      configuredFilePath: rawInlineOrPath,
    };
  }

  if (rawInlineOrPath.length > 0) {
    return {
      text: rawInlineOrPath,
      source: 'inline',
    };
  }

  //M 3. 均未显式配置时自动绑定 `bots/<botId>/SOUL.md`（由 GenesService 负责加载与 MD5 溯源）。
  return {
    text: '',
    source: 'default_soul',
  };
}
