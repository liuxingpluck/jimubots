// @ts-check
/**
 * 积木 AI 会话地图快照组装适配器（归属 ch_web_api 插件目录）：
 * 委托底层 SessionMapCore 生成受控字节短预览、多 Bot 归属轨迹与分叉血缘图谱。
 */
import * as sessionMapCore from '../../utils/SessionMapCore.js';

/** @typedef {import('../../utils/SessionMapCore.js').SessionMapNode} SessionMapNode */
/** @typedef {import('../../utils/SessionMapCore.js').SessionMapEdge} SessionMapEdge */

export const 截断单行预览 = sessionMapCore.截断单行预览;
export const assembleMapGraph = sessionMapCore.assembleMapGraph;
