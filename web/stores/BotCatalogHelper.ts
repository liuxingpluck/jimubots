/**
 * 积木 AI 机器人模型偏好本地缓存与工具清单辅助模块：
 * 负责按机器人读写 localStorage 选定模型映射，保持 BotStore 主切片精简。
 */

/** localStorage 记录按机器人选定模型的键名。 */
const SELECTED_MODEL_BY_BOT_KEY = 'jimubots.web.selectedModelByBot';

/** 防止原型链污染的保留键集合。 */
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * 从 localStorage 读取按机器人保存的模型覆盖映射表。
 * @returns 机器人 ID 到模型标识的只读字典。
 */
export function readSavedModelByBot(): Record<string, string> {
  try {
    if (typeof window === 'undefined' || window.localStorage === undefined) return {};

    const rawText = window.localStorage.getItem(SELECTED_MODEL_BY_BOT_KEY);
    if (rawText === null || rawText.trim().length === 0) return {};

    const parsed: unknown = JSON.parse(rawText);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};

    const nextMap: Record<string, string> = {};
    for (const [botId, modelVal] of Object.entries(parsed)) {
      if (RESERVED_KEYS.has(botId) || typeof modelVal !== 'string') {
        continue;
      }
      const cleanBot = botId.trim();
      const cleanModel = modelVal.trim();
      if (cleanBot.length > 0 && cleanModel.length > 0) {
        nextMap[cleanBot] = cleanModel;
      }
    }
    return nextMap;
  } catch {
    return {};
  }
}

/**
 * 将按机器人选定的模型覆盖映射写入 localStorage。
 * @param input 待持久化的映射表。
 */
export function persistSavedModelByBot(input: { readonly map: Readonly<Record<string, string>> }): void {
  try {
    if (typeof window === 'undefined' || window.localStorage === undefined) return;

    window.localStorage.setItem(SELECTED_MODEL_BY_BOT_KEY, JSON.stringify(input.map));
  } catch {
    return;
  }
}
