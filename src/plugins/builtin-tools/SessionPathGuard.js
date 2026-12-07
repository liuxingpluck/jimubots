// @ts-check
/**
 * 积木 AI 内建文件工具会话工作区路径解析守卫（归属 plugins/builtin-tools 插件目录）：
 * 1. 核心职责：将当前会话绑定的工作区编号安全映射至 <dataDir>/workspaces/<ws> 真实路径，
 *    并复用 src/utils/PathGuard.js 拦截越界、盘符、符号链接逃逸与核心密钥文件访问；
 * 2. 核心导出：解析会话工作区根目录 / 解析工作区安全路径（由同目录 FileToolOps.js 与离线安全探针调用）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as pathGuard from '../../utils/PathGuard.js';

/**
 * 解析当前会话绑定的工作区根目录真实磁盘路径（显式以 builtin-tools 身份经 Bus 访问 resources）。
 * 调用方：由本文件 解析工作区安全路径 调用。
 * 建议英文：resolveSessionWorkspaceRoot
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly session: import('../../types/Types.ts').SessionInstance,
 * }} input 总线门面与当前会话实例。
 * @returns {{ readonly workspaceName: string, readonly realRoot: string }} 工作区名称与真实根路径。
 */
export function 解析会话工作区根目录(input) {

  //==========================================================
  //  1. 归一化读取并校验工作区目录名（优先 workspaceId，兼容 workspace）
  //==========================================================
  let workspaceName = input.session.getWorkspaceId();                          // 会话归一化工作区标识
  if (workspaceName.length === 0) {
    workspaceName = 'default';
  }
  const wsSegments = pathGuard.校验相对路径段({ rawPath: workspaceName, allowRoot: false });
  if (wsSegments.length !== 1) {
    throw new Error(`非法工作区名称：${workspaceName}`);
  }
  const safeWsName = wsSegments[0];                                            // 单段安全工作区目录名

  //==========================================================
  //  2. 经 resources 定位 channels/ 总根目录并映射到 ws_<工作区>
  //==========================================================
  const channelsDir = input.bus.CallFn({
    from: 'builtin-tools',
    plugin: 'resources',
    fn: 'getRuntimeDir',
    args: ['channels'],
    reason: '内建文件工具获取渠道统一根目录路径',
  });
  const realChannelsRoot = fs.realpathSync.native(channelsDir);                // channels 总根目录真实路径
  const wsCandidate = path.resolve(realChannelsRoot, `ws_${safeWsName}`);      // 目标工作区候选路径 channels/ws_<id>
  if (!pathGuard.严格位于目录内({ rootPath: realChannelsRoot, targetPath: wsCandidate, allowRoot: false })) {
    throw new Error(`工作区目录越界：${safeWsName}`);
  }
  fs.mkdirSync(wsCandidate, { recursive: true });
  return { workspaceName: safeWsName, realRoot: fs.realpathSync.native(wsCandidate) };
}

/**
 * 解析并校验工作区内部安全路径：防 `..` 逃逸、防符号链接越界并拦截核心密钥文件读写。
 * 调用方：由 src/plugins/builtin-tools/FileToolOps.js 与离线探针 CheckToolsProbes.js 调用。
 * 建议英文：resolveSafeWorkspacePath
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly session: import('../../types/Types.ts').SessionInstance,
 *   readonly rawPath: string,
 *   readonly allowRoot?: boolean,
 *   readonly checkSensitive?: boolean,
 * }} input 总线、会话与相对路径入参。
 * @returns {{
 *   readonly workspaceName: string,
 *   readonly realRoot: string,
 *   readonly resolvedPath: string,
 *   readonly relPath: string,
 * }} 校验后的真实工作区路径描述符。
 */
export function 解析工作区安全路径(input) {

  //==========================================================
  //  1. 校验相对路径段并拦截核心密钥文件名
  //==========================================================
  const ws = 解析会话工作区根目录({ bus: input.bus, session: input.session });
  const segments = pathGuard.校验相对路径段({ rawPath: input.rawPath, allowRoot: input.allowRoot === true });
  if (segments.length === 0) {
    return { workspaceName: ws.workspaceName, realRoot: ws.realRoot, resolvedPath: ws.realRoot, relPath: '.' };
  }
  const relPath = segments.join('/');                                          // 规范化正斜杠相对路径
  if (input.checkSensitive !== false && segments.some((seg) => pathGuard.是否敏感文件名({ fileName: seg }))) {
    throw new Error(`禁止读写敏感文件：${relPath}`);
  }

  //==========================================================
  //  2. 校验候选路径与已有实体的真实路径严格落在工作区根目录内
  //==========================================================
  const resolvedPath = path.resolve(ws.realRoot, ...segments);                 // 拼接后的目标绝对路径
  if (!pathGuard.严格位于目录内({ rootPath: ws.realRoot, targetPath: resolvedPath, allowRoot: false })) {
    throw new Error(`路径越界拦截：${relPath}`);
  }
  if (fs.existsSync(resolvedPath)) {
    const realTarget = fs.realpathSync.native(resolvedPath);                   // 已存在目标的真实磁盘路径
    if (!pathGuard.严格位于目录内({ rootPath: ws.realRoot, targetPath: realTarget, allowRoot: false })) {
      throw new Error(`符号链接逃逸拦截：${relPath}`);
    }
  }
  return { workspaceName: ws.workspaceName, realRoot: ws.realRoot, resolvedPath, relPath };
}
