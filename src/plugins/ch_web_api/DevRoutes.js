// @ts-check
/**
 * 积木 AI 本地开发辅助路由（ch_web_api）：
 * 提供本机 POST /api/dev/open-in-vscode 源码或独立提示词文件（prompts/*）VSCode 跳转，
 * 并基于 dev.source_dir 解析有效源码根目录（绝不向远端或 /api/health 暴露宿主机路径）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';
import * as pathGuard from '../../utils/PathGuard.js';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as httpAuth from './HttpAuth.js';

/** 应用源码根目录绝对路径（未打包源码态直接对应仓库 src/）。 */
const SRC_ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..', '..');

/**
 * 判断路径是否属于 Bun 单文件编译生成的虚拟文件系统路径（不可直接传给 VSCode）。
 * @param {string} targetPath 待检测磁盘或虚拟路径。
 * @returns {boolean} 命中虚拟路径返回 true。
 */
function isBunVirtualRoot(targetPath) {
  const slash = targetPath.replace(/\\/gu, '/');
  return slash.includes('/~BUN/') || slash.includes('/$bunfs/');
}

/**
 * 解析当前生效的本地源码 src/ 根目录（优先 config.dev.sourceDir，未配置时回退未编译 SRC_ROOT）。
 * 调用方：由本文件、ApiRoutes.js（GET /api/health 与 PATCH /api/settings/dev）及自检探针调用。
 * @param {{ readonly bus?: import('../../Bus.ts').Bus }} [input] 可选总线实例。
 * @returns {{ readonly available: boolean, readonly srcRoot: string }} 源码可用标记与解析根目录。
 */
export function resolveEffectiveSourceRoot(input = {}) {
  let configuredSourceDir = '';                                                // config.yaml 中配置的源码仓根路径
  if (input.bus !== undefined) {
    const cfg = input.bus.ReadVal({
      from: 'ch_web_api',
      plugin: 'resources',
      key: 'config',
      reason: '解析本地开发源码根目录以判定源码跳转可用性',
    });
    if (cfg.dev !== undefined && typeof cfg.dev.sourceDir === 'string') {
      configuredSourceDir = cfg.dev.sourceDir.trim();
    }
  }

  if (configuredSourceDir.length > 0) {
    const configuredSrcRoot = path.resolve(configuredSourceDir, 'src');
    const available = fs.existsSync(path.join(configuredSrcRoot, 'Main.js'));
    return { available, srcRoot: configuredSrcRoot };
  }

  const uncompiledAvailable = !isBunVirtualRoot(SRC_ROOT) && fs.existsSync(path.join(SRC_ROOT, 'Main.js'));
  return { available: uncompiledAvailable, srcRoot: SRC_ROOT };
}

/**
 * 解析并校验允许跳转的本地文件绝对路径与行号（支持 src/ 源码与 <dataDir>/prompts/ 提示词文件）。
 * @param {{ readonly location: string, readonly bus?: import('../../Bus.ts').Bus }} input 相对位置文本与可选总线。
 * @returns {{ readonly ok: true, readonly absFile: string, readonly lineStr: string }
 *   | { readonly ok: false, readonly statusCode: number, readonly error: string }} 解析结果或语义错误码。
 */
function resolveAllowedOpenTarget(input) {
  const location = input.location;                                             // 客户端传入的相对路径位置串
  if (location.length === 0 || location.includes('..') || location.includes('\0')) {
    return { ok: false, statusCode: 400, error: '非法的源码位置参数' };
  }

  let relFile = location;                                                      // 剥离行号后的相对文件路径
  let lineStr = '1';                                                           // 目标跳转行号字符串
  const colonIdx = location.lastIndexOf(':');
  const isPromptOnly = location.startsWith('prompts/') && colonIdx < 0;
  if (!isPromptOnly) {
    if (colonIdx <= 0) {
      return { ok: false, statusCode: 400, error: '非法的源码位置参数' };
    }
    relFile = location.slice(0, colonIdx);
    lineStr = location.slice(colonIdx + 1);
    if (!/^\d+$/u.test(lineStr) || Number(lineStr) < 1) {
      return { ok: false, statusCode: 400, error: '非法的源码位置参数' };
    }
  }
  if (path.isAbsolute(relFile) || relFile.includes(':') || relFile.startsWith('/') || relFile.startsWith('\\')) {
    return { ok: false, statusCode: 400, error: '非法的源码位置参数' };
  }

  //==========================================================
  //  1. 兼容 prompts/ 提示词相对路径（严格锁定在 <dataDir>/prompts/ 内）
  //==========================================================
  if (relFile.startsWith('prompts/') && input.bus !== undefined) {
    const promptsRoot = input.bus.CallFn({
      from: 'ch_web_api',
      plugin: 'resources',
      fn: 'getRuntimeDir',
      args: ['prompts'],
      reason: '解析提示词根目录以在编辑器打开独立提示词文件',
    });
    const subRel = relFile.slice('prompts/'.length);                           // 剥离 prompts/ 前缀后的子路径
    const absPrompt = path.resolve(promptsRoot, subRel);
    if (!pathGuard.严格位于目录内({ rootPath: promptsRoot, targetPath: absPrompt, allowRoot: false })) {
      return { ok: false, statusCode: 400, error: '提示词路径越界' };
    }
    if (!fs.existsSync(absPrompt) || !fs.statSync(absPrompt).isFile()) {
      return { ok: false, statusCode: 404, error: 'source_file_not_found' };
    }
    return { ok: true, absFile: absPrompt, lineStr };
  }

  //==========================================================
  //  2. 默认按有效源码根目录解析 src/ 相对路径（不可用返回 404 source_dir_unavailable）
  //==========================================================
  const resolvedSource = resolveEffectiveSourceRoot({ bus: input.bus });
  if (!resolvedSource.available) {
    return { ok: false, statusCode: 404, error: 'source_dir_unavailable' };
  }

  const absSrc = path.resolve(resolvedSource.srcRoot, relFile);
  if (!pathGuard.严格位于目录内({ rootPath: resolvedSource.srcRoot, targetPath: absSrc, allowRoot: false })) {
    return { ok: false, statusCode: 400, error: '源码路径越界' };
  }
  if (!fs.existsSync(absSrc)) {
    return { ok: false, statusCode: 404, error: 'source_file_not_found' };
  }
  return { ok: true, absFile: absSrc, lineStr };
}

/**
 * 注册本机开发调试路由（绝不暴露宿主机绝对路径）。
 * 调用方：由 src/plugins/ch_web_api/Index.js 的 WebApiChannel.constructor 调用。
 * @param {{ readonly app: import('fastify').FastifyInstance, readonly bus?: import('../../Bus.ts').Bus }} deps 依赖。
 */
export function 注册开发调试路由(deps) {
  deps.app.post('/api/dev/open-in-vscode', async (req, reply) => {

    //==========================================================
    //  1. 仅放行本机并校验 src/ 或 prompts/ 相对路径
    //==========================================================
    if (!httpAuth.是否本机回环地址(req.ip)) {
      await reply.code(403).send({ ok: false, error: '仅允许本机请求打开编辑器' });
      return;
    }
    const location = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.body), keys: ['location'] });
    const target = resolveAllowedOpenTarget({ location, bus: deps.bus });
    if (!target.ok) {
      await reply.code(target.statusCode).send({ ok: false, error: target.error });
      return;
    }

    //==========================================================
    //  2. 解析编辑器路径并异步唤起跳转
    //==========================================================
    let editorCmd = 'code';                                                      // 默认编辑器命令
    if (process.platform === 'win32') editorCmd = 'code.cmd';
    if (deps.bus !== undefined) {
      const cfg = deps.bus.ReadVal({ from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '读取编辑器' });
      if (cfg.dev !== undefined && cfg.dev.editorPath.length > 0) editorCmd = cfg.dev.editorPath;
    }
    try {
      const gotoArg = `${target.absFile}:${target.lineStr}`;                     // VSCode --goto 参数
      globalThis.Bun.spawn([editorCmd, '--reuse-window', '--goto', gotoArg], { stdout: 'ignore', stderr: 'ignore' })
        .unref();
    } catch {
      await reply.code(500).send({ ok: false, error: 'vscode_launch_failed' });
      return;
    }
    await reply.code(200).send({ ok: true, opened: location });
  });
}
