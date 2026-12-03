// @ts-check
/**
 * 积木 AI 会话地图数据查询与内存合并适配器（归属 ch_web_api 插件目录）：
 * 委托底层 SessionMapDb 完成分批 SQLite 统计查询与内存运行态合并。
 */
import * as sessionMapDb from '../../utils/SessionMapDb.js';

/** @typedef {import('../../utils/SessionMapDb.js').DbSessionStats} DbSessionStats */

export const parseId20TimestampMs = sessionMapDb.parseId20TimestampMs;
export const 查询地图消息统计 = sessionMapDb.查询地图消息统计;
export const mergeStoredAndMemorySessions = sessionMapDb.mergeStoredAndMemorySessions;
