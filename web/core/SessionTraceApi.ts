/**
 * 积木 AI 会话执行轨迹、可读审计 Markdown、脱敏载荷快照与本机源码跳转 API 模块（归位 web/core/）：
 * 1. 封装 GET ./api/sessions/:id/log、GET ./api/sessions/:id/readable-md、
 *    GET ./api/sessions/:id/prompt-artifact、GET ./api/logs/payload/:date/:file 与 POST ./api/dev/open-in-vscode；
 * 2. 全部采用单对象入参，统一透传至 web/core/ApiClient.ts 导出；
 * 3. 调用方：web/core/ApiClient.ts、web/stores/SessionLogStore.ts、
 *           web/shared/SessionLogDrawer.tsx、web/shared/SessionReadableMdPane.tsx、web/shared/InAppContentModal.tsx。
 */
import type * as types from '../types/Types.ts';
import * as httpBase from './HttpBase.ts';

/**
 * 规整可选静默布尔开关（内部辅助）。
 * @param input 可选配置对象。
 * @returns 是否静默输出日志。
 */
function isSilentFlag(input?: {
  /** 是否静默 HTTP 日志。 */
  readonly silent?: boolean;
}): boolean {
  return input !== undefined && input.silent === true;
}

/**
 * 读取指定 20 位会话的完整服务端切片执行轨迹日志（GET ./api/sessions/:id/log）。
 * 调用方：web/stores/SessionLogStore.ts、web/core/ApiClient.ts。
 * @param input 目标会话编号与可选静默开关。
 * @returns 切片文件路径与按行切分的日志正文。
 */
export async function fetchSessionLog(input: {
  /** 目标 20 位会话编号。 */
  readonly sessionId: string;
  /** 是否静默输出 HTTP 日志。 */
  readonly silent?: boolean;
}): Promise<types.SessionLogResponse> {
  const cleanId = encodeURIComponent(input.sessionId);
  const res = await httpBase.requestJson<Partial<types.SessionLogResponse>>({
    path: `./api/sessions/${cleanId}/log`,
    reason: '读取单会话完整服务端执行轨迹日志',
    silent: isSilentFlag(input),
  });
  let lines: readonly string[] = [];
  const rawLines: unknown = res.lines;
  if (res.lines !== undefined && Array.isArray(rawLines)) {
    lines = res.lines;
  }
  let logPath = '';
  if (typeof res.logPath === 'string') {
    logPath = res.logPath;
  }
  let treeSteps: readonly types.StructuredTraceStep[] | undefined;
  const rawTreeSteps: unknown = res.treeSteps;
  if (res.treeSteps !== undefined && Array.isArray(rawTreeSteps)) {
    treeSteps = res.treeSteps;
  }
  return {
    ok: res.ok === true,
    sessionId: input.sessionId,
    logPath,
    lines,
    treeSteps,
  };
}

/**
 * 规整并校验单条系统提示词注入快照条目（内部辅助）。
 * @param raw 后端返回的未知数组元素。
 * @returns 合法的提示词快照条目，非对象时返回 undefined。
 */
function normalizePromptSnapshotItem(raw: unknown): types.SessionPromptSnapshotItem | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;

  const rec = raw as Record<string, unknown>;
  let step = 0;
  if (typeof rec.step === 'number' && Number.isFinite(rec.step)) {
    step = rec.step;
  }
  let relPath = '';
  if (typeof rec.relPath === 'string') {
    relPath = rec.relPath;
  }
  let content = '';
  if (typeof rec.content === 'string') {
    content = rec.content;
  }
  let charCount = content.length;
  if (typeof rec.charCount === 'number' && Number.isFinite(rec.charCount)) {
    charCount = rec.charCount;
  }
  return {
    step,
    relPath,
    charCount,
    content,
  };
}

/**
 * 读取指定 20 位会话的可读审计 Markdown 与分步注入系统提示词快照（GET ./api/sessions/:id/readable-md）。
 * 调用方：web/shared/SessionReadableMdPane.tsx、web/core/ApiClient.ts。
 * @param input 目标会话编号与可选静默开关。
 * @returns 审计相对路径、完整 Markdown 正文与分步系统提示词快照列表。
 */
export async function fetchSessionReadableMd(input: {
  /** 目标 20 位会话编号。 */
  readonly sessionId: string;
  /** 是否静默输出 HTTP 日志。 */
  readonly silent?: boolean;
}): Promise<types.SessionReadableMdResponse> {
  const trimmedId = input.sessionId.trim();
  const cleanId = encodeURIComponent(trimmedId);
  const res = await httpBase.requestJson<Partial<types.SessionReadableMdResponse>>({
    path: `./api/sessions/${cleanId}/readable-md`,
    reason: '读取单会话人类可读审计 Markdown 与系统提示词快照',
    silent: isSilentFlag(input),
  });
  let resolvedId = trimmedId;
  if (typeof res.sessionId === 'string' && res.sessionId.trim().length > 0) {
    resolvedId = res.sessionId.trim();
  }
  let relPath = '';
  if (typeof res.relPath === 'string') {
    relPath = res.relPath;
  }
  let markdown = '';
  if (typeof res.markdown === 'string') {
    markdown = res.markdown;
  }
  const promptSnapshots: types.SessionPromptSnapshotItem[] = [];
  const rawSnapshots: unknown = res.promptSnapshots;
  if (res.promptSnapshots !== undefined && Array.isArray(rawSnapshots)) {
    for (const item of rawSnapshots) {
      const normalized = normalizePromptSnapshotItem(item);
      if (normalized !== undefined) {
        promptSnapshots.push(normalized);
      }
    }
  }
  return {
    ok: res.ok === true,
    sessionId: resolvedId,
    relPath,
    markdown,
    promptSnapshots,
  };
}

/**
 * 读取指定 20 位会话关联的提示词快照或超长工具返回全文（GET ./api/sessions/:id/prompt-artifact）。
 * 调用方：web/shared/InAppContentModal.tsx、web/core/ApiClient.ts。
 * @param input 目标 20 位会话编号、提示词或工具返回相对路径与可选静默开关。
 * @returns 完整正文文本与字符统计响应。
 */
export async function fetchSessionPromptArtifact(input: {
  /** 目标 20 位会话唯一编号。 */
  readonly sessionId: string;
  /** 相对会话目录下的提示词或工具输出路径（如 ./prompts/...）。 */
  readonly file: string;
  /** 是否静默输出 HTTP 日志。 */
  readonly silent?: boolean;
}): Promise<types.SessionPromptArtifactResponse> {
  const trimmedId = input.sessionId.trim();
  const safeId = encodeURIComponent(trimmedId);
  const cleanFile = input.file.trim();
  const encodedFile = encodeURIComponent(cleanFile);
  const res = await httpBase.requestJson<Partial<types.SessionPromptArtifactResponse> & {
    readonly text?: unknown;
  }>({
    path: `./api/sessions/${safeId}/prompt-artifact?file=${encodedFile}`,
    reason: '弹窗读取会话提示词快照或超长工具返回正文',
    silent: isSilentFlag(input),
  });
  let content = '';
  if (typeof res.content === 'string') {
    content = res.content;
  }
  if (content.length === 0 && typeof res.text === 'string') {
    content = res.text;
  }
  let resolvedFile = cleanFile;
  if (typeof res.file === 'string' && res.file.trim().length > 0) {
    resolvedFile = res.file.trim();
  }
  let charCount = content.length;
  if (typeof res.charCount === 'number' && Number.isFinite(res.charCount)) {
    charCount = res.charCount;
  }
  return {
    ok: res.ok === true,
    sessionId: trimmedId,
    file: resolvedFile,
    content,
    charCount,
  };
}

/**
 * 读取单条总线日志对应的脱敏完整载荷 JSON 快照（GET ./api/logs/payload/:date/:file）。
 * 调用方：web/shared/SessionLogDrawer.tsx、web/core/ApiClient.ts。
 * @param input 日期目录名（8 位数字）与 JSON 文件名。
 * @returns 脱敏后的完整 JSON 数据对象。
 */
export async function fetchLogPayload(input: {
  /** 8 位日期目录名（YYYYMMDD）。 */
  readonly date: string;
  /** 载荷快照 JSON 文件名。 */
  readonly file: string;
}): Promise<unknown> {
  const safeDate = encodeURIComponent(input.date);
  const safeFile = encodeURIComponent(input.file);
  const res = await httpBase.requestJson<{ readonly data?: unknown }>({
    path: `./api/logs/payload/${safeDate}/${safeFile}`,
    reason: '查看总线载荷完整脱敏 JSON 快照',
    silent: true,
  });
  return res.data;
}

/**
 * 通知本地后端在 VSCode 中打开轨迹记录对应的相对源码位置（仅允许本机回环请求）。
 * 调用方：web/shared/SessionLogDrawer.tsx、web/core/ApiClient.ts。
 * @param input 相对 src/ 的源码位置字符串（如 plugins/ch_web_api/ChatHelpers.js:218）。
 * @returns 已打开确认结果。
 */
export function openInVscode(input: {
  /** 相对 src/ 的源码文件路径与行号。 */
  readonly location: string;
}): Promise<{ readonly ok: boolean; readonly opened: string }> {
  return httpBase.requestJson<{ readonly ok: boolean; readonly opened: string }>({
    path: './api/dev/open-in-vscode',
    method: 'POST',
    body: { location: input.location },
    reason: '在本机 VSCode 中打开轨迹代码位置',
  });
}
