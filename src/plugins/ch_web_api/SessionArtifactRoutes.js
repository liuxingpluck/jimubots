// @ts-check
/**
 * 积木 AI 会话提示词与超长工具输出只读读取路由（归属 ch_web_api 插件目录）：
 * 1. 核心职责：提供 GET /api/sessions/:id/prompt-artifact?file=<fileName> 供前端零弹窗内联预览
 *    `_step<N>.system.md` 系统提示词快照与 `_tool_<callId>.txt` 超长工具结果文件；
 * 2. 安全边界：强校验鉴权、sessionId 白名单、basename 后缀及前缀锁定，并通过 PathGuard 严格限制在
 *    `<logsDir>/sessions/<YYYY-MM-DD>/prompts/` 目录内，拒绝符号链接与目录穿越；
 * 3. 核心导出：注册会话提示词产物路由（由 src/plugins/ch_web_api/Index.js 装配调用）。
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as pathGuard from '../../utils/PathGuard.js';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as httpAuth from './HttpAuth.js';

/** 允许读取的提示词与工具快照文件名白名单正则。 */
const SAFE_ARTIFACT_NAME_RE = /^[A-Za-z0-9._-]+\.(md|txt|json)$/u;

/** 会话按天日志子目录格式校验正则（YYYY-MM-DD）。 */
const DAY_DIR_NAME_RE = /^\d{4}-\d{2}-\d{2}$/u;

/**
 * 规范化并校验客户端传入的 file 查询参数，剥离 `./prompts/` 或 `prompts/` 前缀并核验会话前缀。
 * @param {{ readonly rawFile: string, readonly sessionId: string }} input 原始 file 参数与目标会话 ID。
 * @returns {string | undefined} 合法 basename 文件名，不合法返回 undefined。
 */
function normalizeArtifactFileName(input) {
  let clean = input.rawFile.trim();                                            // 裁剪空白后的原始文件名参数
  if (clean.length === 0 || clean.includes('\0') || clean.includes('..')) {
    return undefined;
  }
  if (clean.startsWith('./prompts/')) {
    clean = clean.slice('./prompts/'.length);
  }
  if (clean.startsWith('prompts/')) {
    clean = clean.slice('prompts/'.length);
  }
  if (clean.includes('/') || clean.includes('\\')) return undefined;
  if (!SAFE_ARTIFACT_NAME_RE.test(clean)) return undefined;
  if (!clean.startsWith(`${input.sessionId}_`)) return undefined;

  return clean;
}

/**
 * 依据会话编号推断优先自然日目录（前 8 位为 YYYYMMDD 时优先命中），再倒序扫描全部自然日目录。
 * @param {{ readonly sessionsRoot: string, readonly sessionId: string }} input 会话日志根目录与会话 ID。
 * @returns {string[]} 候选 YYYY-MM-DD 目录名称列表。
 */
function listCandidateDayDirs(input) {
  if (!fs.existsSync(input.sessionsRoot)) return [];

  /** @type {string[]} */
  const allDays = [];
  for (const entry of fs.readdirSync(input.sessionsRoot, { withFileTypes: true })) {
    if (entry.isDirectory() && DAY_DIR_NAME_RE.test(entry.name)) {
      allDays.push(entry.name);
    }
  }
  allDays.sort((a, b) => b.localeCompare(a));

  if (/^\d{8}/u.test(input.sessionId)) {
    const inferredDay = [
      input.sessionId.slice(0, 4),
      input.sessionId.slice(4, 6),
      input.sessionId.slice(6, 8),
    ].join('-');
    const idx = allDays.indexOf(inferredDay);
    if (idx > 0) {
      allDays.splice(idx, 1);
      allDays.unshift(inferredDay);
    }
  }
  return allDays;
}

/**
 * 在 `<logsDir>/sessions/<YYYY-MM-DD>/prompts/<basename>` 中安全查找并读取单个产物文件。
 * @param {{ readonly bus: import('../../Bus.ts').Bus, readonly sessionId: string, readonly basename: string }} input
 * @returns {Promise<{
 *   readonly relPath: string,
 *   readonly content: string,
 *   readonly kind: 'system_prompt' | 'tool_output',
 * } | undefined>} 产物路径、文本正文与分类。
 */
async function readSessionPromptArtifact(input) {
  const logsDir = input.bus.CallFn({
    from: 'ch_web_api',
    plugin: 'resources',
    fn: 'getRuntimeDir',
    args: ['logs'],
    reason: '定位会话提示词快照与工具输出产物根目录',
  });
  const sessionsRoot = path.resolve(logsDir, 'sessions');
  const candidateDays = listCandidateDayDirs({ sessionsRoot, sessionId: input.sessionId });

  for (const dayName of candidateDays) {
    const promptsDir = path.resolve(sessionsRoot, dayName, 'prompts');
    if (!pathGuard.严格位于目录内({ rootPath: sessionsRoot, targetPath: promptsDir, allowRoot: false })) {
      continue;
    }
    const targetFile = path.resolve(promptsDir, input.basename);
    if (!pathGuard.严格位于目录内({ rootPath: promptsDir, targetPath: targetFile, allowRoot: false })) {
      continue;
    }
    const stat = pathGuard.安全读取链接状态({ targetPath: targetFile });
    if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) {
      continue;
    }

    const content = await fsp.readFile(targetFile, 'utf8');
    let kind = /** @type {'system_prompt' | 'tool_output'} */ ('tool_output');
    if (input.basename.endsWith('.system.md')) {
      kind = 'system_prompt';
    }
    return {
      relPath: `logs/sessions/${dayName}/prompts/${input.basename}`,
      content,
      kind,
    };
  }
  return undefined;
}

/**
 * 注册会话提示词快照与工具输出预览接口（GET /api/sessions/:id/prompt-artifact）。
 * 调用方：由 src/plugins/ch_web_api/Index.js 的 WebApiChannel.constructor 调用。
 * @param {{
 *   readonly app: import('fastify').FastifyInstance,
 *   readonly bus: import('../../Bus.ts').Bus,
 * }} deps Fastify 与总线。
 */
export function 注册会话产物路由(deps) {
  const { app, bus } = deps;

  app.get('/api/sessions/:id/prompt-artifact', async (req, reply) => {
    httpAuth.assertSessionRequestAuthorized({ bus, req });

    const params = recordUtils.toPlainObject(req.params);
    const sessionId = recordUtils.readStringField({ record: params, keys: ['id'] });
    if (!recordUtils.SAFE_SESSION_ID_RE.test(sessionId)) {
      await reply.code(400).send({ ok: false, error: '非法的会话编号参数' });
      return;
    }

    const query = recordUtils.toPlainObject(req.query);
    const rawFile = recordUtils.readStringField({ record: query, keys: ['file'] });
    const basename = normalizeArtifactFileName({ rawFile, sessionId });
    if (basename === undefined) {
      await reply.code(400).send({ ok: false, error: '非法的提示词或工具产物文件名参数' });
      return;
    }

    const found = await readSessionPromptArtifact({ bus, sessionId, basename });
    if (found === undefined) {
      await reply.code(404).send({ ok: false, error: 'artifact_not_found' });
      return;
    }

    await reply.code(200).send({
      ok: true,
      sessionId,
      fileName: basename,
      relPath: found.relPath,
      content: found.content,
      kind: found.kind,
    });
  });
}
