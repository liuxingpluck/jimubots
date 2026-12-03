// @ts-check
/**
 * 积木 AI 本地开发辅助路由模块（归属 ch_web_api 插件目录）：
 * 仅向本机回环请求提供 POST /api/dev/open-in-vscode，严格校验相对 src/ 源码路径后异步唤起 VSCode。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as chatHelpers from './ChatHelpers.js';

/** 允许在 VSCode 中打开的相对 src/ 源码位置白名单正则。 */
const SAFE_LOCATION_RE = /^[A-Za-z0-9_./-]+\.(?:js|ts|tsx|mjs):(\d+)$/u;

/** 当前模块所在目录与源码根目录（src/）。 */
const MODULE_DIR = path.dirname(url.fileURLToPath(import.meta.url));
const SRC_ROOT = fs.realpathSync.native(path.resolve(MODULE_DIR, '..', '..'));

/**
 * 判断真实路径是否严格位于指定根目录内部（Windows 下忽略大小写比较）。
 * @param {{ readonly root: string, readonly target: string }} input 根目录与目标真实路径。
 * @returns {boolean} 严格位于根目录内部返回 true。
 */
function 是否位于源码内部(input) {
  let rootPath = input.root;
  let targetPath = input.target;
  if (process.platform === 'win32') {
    rootPath = rootPath.toLowerCase();
    targetPath = targetPath.toLowerCase();
  }
  let prefix = `${rootPath}${path.sep}`;
  if (rootPath.endsWith(path.sep)) {
    prefix = rootPath;
  }
  return targetPath.startsWith(prefix);
}

/**
 * 解析唤起编辑器命令行参数列表（已配置且本机存在的文件优先使用，否则回退系统 PATH 的 code / code.cmd）。
 * 建议英文：resolveEditorCommands
 * @param {{
 *   readonly editorPath: string,
 *   readonly gotoArg: string,
 *   readonly platform?: string,
 * }} input 可选配置编辑器路径、跳转参数与可选平台标识。
 * @returns {readonly string[][]} 按优先级排列的启动命令列表。
 */
export function 解析编辑器启动命令(input) {
  const cleanEditorPath = input.editorPath.trim();
  if (cleanEditorPath.length > 0 && fs.existsSync(cleanEditorPath)) {
    try {
      if (fs.statSync(cleanEditorPath).isFile()) {
        return [[cleanEditorPath, '--reuse-window', '--goto', input.gotoArg]];
      }
    } catch {
      // 编辑器路径状态读取失败时回退默认 PATH 命令
    }
  }
  let targetPlatform = String(process.platform);
  if (input.platform !== undefined && input.platform.length > 0) {
    targetPlatform = input.platform;
  }
  /** @type {string[][]} */
  const commands = [['code', '--reuse-window', '--goto', input.gotoArg]];
  if (targetPlatform === 'win32') {
    commands.push(['code.cmd', '--reuse-window', '--goto', input.gotoArg]);
  }
  return commands;
}

/**
 * 异步唤起本机 VSCode 跳转到目标文件行号（不阻塞 HTTP 响应，支持 dev.editor_path 与 code.cmd 兜底）。
 * @param {{ readonly editorPath: string, readonly filePath: string, readonly lineStr: string }} input 路径与行号。
 */
function 唤起编辑器跳转(input) {
  const gotoArg = `${input.filePath}:${input.lineStr}`;
  const commands = 解析编辑器启动命令({ editorPath: input.editorPath, gotoArg });
  /** @type {unknown} */
  let lastError;
  for (const cmd of commands) {
    try {
      const proc = globalThis.Bun.spawn([...cmd], { stdout: 'ignore', stderr: 'ignore' });
      proc.unref();
      return;
    } catch (spawnErr) {
      lastError = spawnErr;
    }
  }
  if (lastError !== undefined) {
    throw new Error(recordUtils.getErrorMessage(lastError));
  }
}

/**
 * 注册本机开发调试路由（POST /api/dev/open-in-vscode），绝不向响应体暴露宿主机绝对路径。
 * 建议英文：registerDevRoutes
 * @param {{
 *   readonly app: import('fastify').FastifyInstance,
 *   readonly bus?: import('../../Bus.ts').Bus,
 * }} deps Fastify 实例与可选总线门面依赖。
 */
export function 注册开发调试路由(deps) {
  deps.app.post('/api/dev/open-in-vscode', async (req, reply) => {
    const headers = req.headers;
    const hasProxy = headers['x-forwarded-for'] !== undefined || headers.forwarded !== undefined;
    if (hasProxy || !chatHelpers.是否本机回环地址(req.ip)) {
      await reply.code(403).send({ ok: false, error: '仅允许本机回环请求打开编辑器' });
      return;
    }

    const body = recordUtils.toPlainObject(req.body);
    const location = recordUtils.readStringField({ record: body, keys: ['location'] });
    const matched = SAFE_LOCATION_RE.exec(location);
    if (matched === null || location.includes('..') || /^[A-Za-z]:/u.test(location)) {
      await reply.code(400).send({ ok: false, error: '非法的源码位置参数' });
      return;
    }

    const lineStr = matched[1];
    const lineNo = Number(lineStr);
    if (!Number.isInteger(lineNo) || lineNo < 1) {
      await reply.code(400).send({ ok: false, error: '行号必须为正整数' });
      return;
    }

    const relFile = location.slice(0, location.lastIndexOf(':'));
    if (relFile.startsWith('/')) {
      await reply.code(400).send({ ok: false, error: '不允许绝对路径' });
      return;
    }

    const resolvedPath = path.resolve(SRC_ROOT, relFile);
    if (!是否位于源码内部({ root: SRC_ROOT, target: resolvedPath })) {
      await reply.code(400).send({ ok: false, error: '源码路径越界' });
      return;
    }
    if (!fs.existsSync(resolvedPath)) {
      await reply.code(404).send({ ok: false, error: 'source_file_not_found' });
      return;
    }

    const realFile = fs.realpathSync.native(resolvedPath);
    const stat = fs.statSync(realFile);
    if (!stat.isFile() || !是否位于源码内部({ root: SRC_ROOT, target: realFile })) {
      await reply.code(400).send({ ok: false, error: '源码路径越界或不是普通文件' });
      return;
    }

    let editorPath = '';
    if (deps.bus !== undefined) {
      const config = deps.bus.readVal({
        from: 'ch_web_api',
        plugin: 'resources',
        key: 'config',
        reason: '读取可选 dev.editor_path 编辑器可执行路径配置',
      });
      if (config.dev !== undefined && config.dev.editorPath.length > 0) {
        editorPath = config.dev.editorPath;
      }
    }

    try {
      唤起编辑器跳转({ editorPath, filePath: realFile, lineStr });
    } catch {
      await reply.code(500).send({ ok: false, error: 'vscode_launch_failed' });
      return;
    }
    await reply.code(200).send({ ok: true, opened: location });
  });
}
