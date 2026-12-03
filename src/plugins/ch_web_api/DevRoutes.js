// @ts-check
/** 积木 AI 本地开发辅助路由（ch_web_api）：提供本机 POST /api/dev/open-in-vscode 源码跳转。 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as chatHelpers from './ChatHelpers.js';

const SRC_ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..', '..');

/**
 * 注册本机开发调试路由（绝不暴露宿主机绝对路径）。
 * @param {{ readonly app: import('fastify').FastifyInstance, readonly bus?: import('../../Bus.ts').Bus }} deps
 */
export function 注册开发调试路由(deps) {
  deps.app.post('/api/dev/open-in-vscode', async (req, reply) => {
    // ==================== 1. 仅放行本机并校验 src/ 相对路径 ====================
    if (!chatHelpers.是否本机回环地址(req.ip)) {
      await reply.code(403).send({ ok: false, error: '仅允许本机请求打开编辑器' });
      return;
    }
    const location = recordUtils.readStringField({ record: recordUtils.toPlainObject(req.body), keys: ['location'] });
    const colonIdx = location.lastIndexOf(':');                                  // 路径与行号分隔位置
    const relFile = location.slice(0, colonIdx);                                 // 相对 src/ 的源码路径
    const lineStr = location.slice(colonIdx + 1);                                // 跳转目标行号字符串
    if (colonIdx <= 0 || !/^\d+$/u.test(lineStr) || Number(lineStr) < 1
      || location.includes('..') || path.isAbsolute(relFile) || relFile.includes(':')) {
      await reply.code(400).send({ ok: false, error: '非法的源码位置参数' });
      return;
    }
    const absFile = path.resolve(SRC_ROOT, relFile);                             // 目标源码绝对路径
    if (!absFile.startsWith(`${SRC_ROOT}${path.sep}`)) {
      await reply.code(400).send({ ok: false, error: '源码路径越界' });
      return;
    }
    if (!fs.existsSync(absFile)) {
      await reply.code(404).send({ ok: false, error: 'source_file_not_found' });
      return;
    }
    // ==================== 2. 解析编辑器路径并异步唤起跳转 ====================
    let editorCmd = 'code';                                                      // 默认编辑器命令
    if (process.platform === 'win32') editorCmd = 'code.cmd';
    if (deps.bus !== undefined) {
      const cfg = deps.bus.readVal({ from: 'ch_web_api', plugin: 'resources', key: 'config', reason: '读取编辑器' });
      if (cfg.dev !== undefined && cfg.dev.editorPath.length > 0) editorCmd = cfg.dev.editorPath;
    }
    try {
      const gotoArg = `${absFile}:${lineStr}`;                                   // VSCode --goto 参数
      globalThis.Bun.spawn([editorCmd, '--reuse-window', '--goto', gotoArg], { stdout: 'ignore', stderr: 'ignore' })
        .unref();
    } catch { await reply.code(500).send({ ok: false, error: 'vscode_launch_failed' }); return; }
    await reply.code(200).send({ ok: true, opened: location });
  });
}
