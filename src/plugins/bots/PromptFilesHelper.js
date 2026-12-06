// @ts-check
/**
 * 积木 AI 独立系统提示词文件目录助手（归属 bots 插件目录）：
 * 1. 核心职责：在数据根目录 <dataDir>/prompts/ 自动种入 01_dsh_base.md 与 02_jimu_override.md（已存在不覆盖），
 *    并优先读取可选机器人专属文件 prompts/bots/<botId>.md（缺失或为空时回退 config.yaml 内联 systemPrompt）；
 * 2. 安全边界：严格校验 botId 白名单与符号链接防逃逸，对外仅返回 prompts/ 相对路径，绝不泄露宿主机绝对路径；
 * 3. 核心导出：PROMPT_DIR_PREFIX / 初始化提示词目录 / 解析机器人提示词清单。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as pathGuard from '../../utils/PathGuard.js';
import * as harnessPrompt from './HarnessPrompt.js';

/** 提示词存储相对根目录前缀（统一展示给前端与轨迹日志）。 */
export const PROMPT_DIR_PREFIX = 'prompts/';

/** 第一段 DeepSeek Harness 原始英文基础提示词默认文件名。 */
export const DSH_BASE_FILE_NAME = '01_dsh_base.md';

/** 第二段积木 AI 身份、工具与画布覆盖提示词默认文件名。 */
export const JIMU_OVERRIDE_FILE_NAME = '02_jimu_override.md';

/** 机器人专属提示词文件所在子目录名。 */
const BOTS_SUBDIR_NAME = 'bots';

/** 机器人文件 ID 安全白名单正则（仅允许字母、数字、下划线与连字符，防止目录穿越）。 */
const SAFE_BOT_ID_RE = /^[\p{L}\p{N}_-]{1,64}$/u;

/**
 * 若目标提示词文件尚不存在，则以独占写方式自动种入默认内容（已存在时尊重磁盘内容绝不覆盖）。
 * @param {{ readonly filePath: string, readonly content: string }} input 目标文件路径与默认提示词正文。
 */
function writeDefaultPromptIfMissing(input) {
  if (fs.existsSync(input.filePath)) return;

  try {
    fs.writeFileSync(input.filePath, input.content, { encoding: 'utf8', flag: 'wx' });
  } catch (err) {
    if (typeof err === 'object' && err !== null && Reflect.get(err, 'code') === 'EEXIST') {
      return;
    }
    throw err;
  }
}

/**
 * 安全读取本地提示词文件正文（拒绝符号链接与目录，缺失或异常时返回空串）。
 * @param {string} filePath 提示词文件完整路径。
 * @returns {string} 裁剪首尾空白后的文本内容或空串。
 */
function readSafePromptText(filePath) {
  const stat = pathGuard.安全读取链接状态({ targetPath: filePath });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) return '';

  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * 按优先级解析机器人专属提示词段：磁盘 prompts/bots/<botId>.md 非空优先，否则回退内联 systemPrompt。
 * @param {{
 *   readonly promptsDir: string,
 *   readonly botId: string,
 *   readonly botSystemPrompt: string,
 * }} input 提示词根目录、机器人 ID 与 config.yaml 内联提示词。
 * @returns {{ readonly text: string, readonly relPath: string } | undefined} 命中的提示词文本与相对来源路径。
 */
function resolveBotSpecificPrompt(input) {
  if (input.promptsDir.length > 0 && SAFE_BOT_ID_RE.test(input.botId)) {
    const botsDir = path.resolve(input.promptsDir, BOTS_SUBDIR_NAME);      // 机器人专属提示词子目录
    const botFile = path.resolve(botsDir, `${input.botId}.md`);            // 目标机器人专属提示词文件路径
    const isWithinBotsDir = pathGuard.严格位于目录内({
      rootPath: botsDir,
      targetPath: botFile,
      allowRoot: false,
    });
    if (isWithinBotsDir) {
      const diskText = readSafePromptText(botFile);
      if (diskText.length > 0) {
        return {
          text: diskText,
          relPath: `${PROMPT_DIR_PREFIX}${BOTS_SUBDIR_NAME}/${input.botId}.md`,
        };
      }
    }
  }

  const inlineText = input.botSystemPrompt.trim();                         // config.yaml 中的内联提示词正文
  if (inlineText.length > 0) {
    return {
      text: inlineText,
      relPath: 'inline:config.yaml',
    };
  }
  return undefined;
}

/**
 * 确保独立提示词目录 <dataDir>/prompts/ 存在，并自动种入 01_dsh_base.md 与 02_jimu_override.md。
 * 调用方：由 src/plugins/bots/Index.js 的 Bots.constructor 在插件初始化阶段调用。
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} input 强类型总线门面实例。
 * @returns {string} 已确保存在的 prompts 磁盘目录路径。
 */
export function 初始化提示词目录(input) {

  //==========================================================
  //  1. 经 Resources 骨架获取或创建 <dataDir>/prompts/ 运行时目录
  //==========================================================
  const promptsDir = input.bus.CallFn({
    from: 'bots',
    plugin: 'resources',
    fn: 'getRuntimeDir',
    args: ['prompts'],
    reason: '初始化：确保独立系统提示词目录 <dataDir>/prompts/ 存在',
  });

  //==========================================================
  //  2. 幂等种入默认 DeepSeek Harness 基础段与积木 AI 覆盖段
  //==========================================================
  writeDefaultPromptIfMissing({
    filePath: path.join(promptsDir, DSH_BASE_FILE_NAME),
    content: harnessPrompt.HARNESS_BASE_PROMPT,
  });
  writeDefaultPromptIfMissing({
    filePath: path.join(promptsDir, JIMU_OVERRIDE_FILE_NAME),
    content: harnessPrompt.JIMU_OVERRIDE_PROMPT,
  });
  return promptsDir;
}

/**
 * 解析指定机器人前三段静态提示词正文与相对路径清单（第 1 段强制 DSH 英文、第 2 段覆盖、第 3 段机器人专属）。
 * 调用方：由 src/plugins/bots/Index.js 的 injectBotPrompt 与 getPromptFiles 共同调用。
 * @param {{
 *   readonly promptsDir: string,
 *   readonly botId: string,
 *   readonly botSystemPrompt: string,
 * }} input 提示词根目录路径、机器人 ID 与 config.yaml 内联 systemPrompt。
 * @returns {{
 *   readonly contents: string[],
 *   readonly segments: import('../../types/Types.ts').PromptSegmentRecord[],
 *   readonly paths: string[],
 * }} 待注入的提示词正文数组、结构化分段明细与相对路径列表。
 */
export function 解析机器人提示词清单(input) {

  //==========================================================
  //  1. 加载第 1 段 DeepSeek Harness 基础提示词（prompts/01_dsh_base.md）
  //==========================================================
  let baseText = '';                                                       // 第 1 段基础提示词正文
  if (input.promptsDir.length > 0) {
    baseText = readSafePromptText(path.join(input.promptsDir, DSH_BASE_FILE_NAME));
  }
  if (baseText.length === 0) {
    baseText = harnessPrompt.HARNESS_BASE_PROMPT;
  }

  //==========================================================
  //  2. 加载第 2 段积木 AI 身份工具覆盖提示词（prompts/02_jimu_override.md）
  //==========================================================
  let overrideText = '';                                                   // 第 2 段覆盖提示词正文
  if (input.promptsDir.length > 0) {
    overrideText = readSafePromptText(path.join(input.promptsDir, JIMU_OVERRIDE_FILE_NAME));
  }
  if (overrideText.length === 0) {
    overrideText = harnessPrompt.JIMU_OVERRIDE_PROMPT;
  }

  const contents = [baseText, overrideText];                               // 按顺序待注入的提示词文本列表
  /** 按顺序记录的结构化提示词注入清单 @type {import('../../types/Types.ts').PromptSegmentRecord[]} */
  const segments = [
    {
      order: 1,
      name: 'dsh_base',
      path: `${PROMPT_DIR_PREFIX}${DSH_BASE_FILE_NAME}`,
      chars: baseText.length,
    },
    {
      order: 2,
      name: 'jimu_override',
      path: `${PROMPT_DIR_PREFIX}${JIMU_OVERRIDE_FILE_NAME}`,
      chars: overrideText.length,
    },
  ];
  const paths = [
    `${PROMPT_DIR_PREFIX}${DSH_BASE_FILE_NAME}`,
    `${PROMPT_DIR_PREFIX}${JIMU_OVERRIDE_FILE_NAME}`,
  ];                                                                       // 纯相对路径清单（供 /api/bots 返回）

  //==========================================================
  //  3. 按需追加第 3 段机器人专属提示词（磁盘文件优先，回退内联配置）
  //==========================================================
  const botSpecific = resolveBotSpecificPrompt(input);
  if (botSpecific !== undefined) {
    contents.push(botSpecific.text);
    segments.push({
      order: 3,
      name: 'bot_prompt',
      path: botSpecific.relPath,
      chars: botSpecific.text.length,
    });
    paths.push(botSpecific.relPath);
  }
  return { contents, segments, paths };
}
