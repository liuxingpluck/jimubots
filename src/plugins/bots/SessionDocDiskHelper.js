// @ts-check
/**
 * 积木 AI 会话人类可读审计文档磁盘定位与元数据抽取辅助工具（归属 bots 插件目录）：
 * 1. 核心职责：安全提取会话元信息、合并持久化与内存会话历史、扫描 `_step<N>.system.md` 与
 *    `_tool_<callId>.txt` 以及落盘超 3000 字符工具输出；
 * 2. 拆出原因：保持 SessionReadableDoc.js 严格控制在 <= 350 行；
 * 3. 核心导出：snapshotSessionMeta / buildFallbackMetaAndMessages / loadDiskPromptSnapshots /
 *    findExistingMarkdownFileName / searchSessionDocAcrossDays / scanExistingToolFiles /
 *    ensureSessionDocState / persistLongToolResults。
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as pathGuard from '../../utils/PathGuard.js';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as sessionDocRender from './SessionDocRender.js';

/** 匹配磁盘提示词快照文件名的后缀正则（提取步数）。 */
const STEP_PROMPT_SUFFIX_RE = /_step(\d+)\.system\.md$/u;

/** 匹配磁盘超长工具输出外部文件名的后缀正则（提取安全 Call ID）。 */
const TOOL_OUTPUT_SUFFIX_RE = /_tool_([A-Za-z0-9_-]+)\.txt$/u;

/**
 * 单步提示词审计快照条目类型。
 * @typedef {{
 *   readonly step: number,
 *   readonly promptRelPath: string,
 *   readonly totalChars: number,
 *   readonly reusedFromStep?: number,
 *   readonly segments: readonly import('../../types/Types.ts').PromptSegmentRecord[],
 * }} StepPromptRecord
 */

/**
 * 单个会话在内存中的审计文档追踪状态。
 * @typedef {{
 *   readonly steps: StepPromptRecord[],
 *   lastPromptText: string,
 *   lastPromptRelPath: string,
 *   lastPromptStep: number,
 *   visibleTools?: readonly string[],
 *   readonly usedToolCallFileIds: Map<string, string>,
 *   readonly writtenToolFiles: Map<string, string>,
 * }} SessionDocTrackState
 */

//==========================================================
//  1. 会话元信息快照与历史动态合并提取
//==========================================================

/**
 * 提取内存会话审计所需的结构化元信息快照。
 * 调用方：由同目录 SessionReadableDoc.js 及本文件 buildFallbackMetaAndMessages 调用。
 * @param {import('../../types/Types.ts').SessionInstance} session 内存会话实例。
 */
export function snapshotSessionMeta(session) {
  let botId = recordUtils.readNonEmptyText({ value: session.读取扩展数据('botId'), fallback: 'default' });
  if (botId.length === 0) {
    botId = 'default';
  }
  const botName = recordUtils.readNonEmptyText({ value: session.读取扩展数据('botName'), fallback: botId });
  const forkFromSessionId = recordUtils.readNonEmptyText({ value: session.读取扩展数据('forkFromSessionId') });
  let workspaceId = session.getWorkspaceId();
  if (workspaceId.length === 0) {
    workspaceId = 'default';
  }
  const channel = recordUtils.readNonEmptyText({ value: session.读取扩展数据('channel'), fallback: 'app' });
  const thinkingEffort = recordUtils.normalizeThinkingEffort({ value: session.读取扩展数据('thinkingEffort') });
  return {
    sessionId: session.row.id,
    kind: session.row.kind,
    forkFromSessionId,
    botId,
    botName,
    model: session.row.model,
    thinkingEffort,
    workspaceId,
    channel,
    state: session.row.state,
    steps: session.row.steps,
  };
}

/**
 * 将持久化详细记录与可选内存活跃会话合并为动态回溯渲染所需的元信息与消息数组。
 * 调用方：由同目录 SessionReadableDoc.js（历史会话动态回溯渲染分支）调用。
 * @param {{
 *   readonly sessionId: string,
 *   readonly detail?: import('../../types/Types.ts').StoredSessionDetail,
 *   readonly memSession?: import('../../types/Types.ts').SessionInstance,
 * }} input 会话编号、持久化详情与可选内存会话。
 */
export function buildFallbackMetaAndMessages(input) {
  if (input.memSession !== undefined) {
    let messages = [...input.memSession.messages];
    if (messages.length === 0 && input.detail !== undefined && input.detail.transcript.length > 0) {
      messages = [...input.detail.transcript];
    }
    return {
      meta: snapshotSessionMeta(input.memSession),
      messages,
    };
  }
  const detail = /** @type {import('../../types/Types.ts').StoredSessionDetail} */ (input.detail);
  let rawEffort = detail.meta.thinkingEffort;
  if (detail.thinkingEffort !== undefined) {
    rawEffort = detail.thinkingEffort;
  }
  let workspaceId = detail.workspace;
  if (typeof detail.workspaceId === 'string' && detail.workspaceId.trim().length > 0) {
    workspaceId = detail.workspaceId.trim();
  }
  let forkFromSessionId = '';
  const rawFork = detail.meta.forkFromSessionId;
  if (typeof rawFork === 'string' && rawFork.trim().length > 0) {
    forkFromSessionId = rawFork.trim();
  }
  return {
    meta: {
      sessionId: detail.id,
      kind: detail.kind,
      forkFromSessionId,
      botId: detail.botId,
      botName: detail.botName,
      model: detail.model,
      thinkingEffort: recordUtils.normalizeThinkingEffort({ value: rawEffort }),
      workspaceId,
      channel: detail.channel,
      state: detail.state,
      steps: detail.steps,
    },
    messages: [...detail.transcript],
  };
}

//==========================================================
//  2. prompts/ 目录快照、超长工具外置与主审计文档定位
//==========================================================

/**
 * 扫描并读取指定自然日 prompts/ 目录下属于目标会话的全部 `_step<N>.system.md` 快照清单。
 * 调用方：由同目录 SessionReadableDoc.js 与本文件 ensureSessionDocState 调用。
 * @param {{ readonly promptsDir: string, readonly sessionId: string, readonly dayText: string }} input 目录、会话 ID 与日期。
 * @returns {Promise<import('../../types/Types.ts').PromptSnapshotSummary[]>} 按步数升序排列的提示词快照列表。
 */
export async function loadDiskPromptSnapshots(input) {
  if (!fs.existsSync(input.promptsDir)) return [];

  const entries = await fsp.readdir(input.promptsDir, { withFileTypes: true });
  const prefix = `${input.sessionId}_step`;
  /** 收集到的磁盘提示词快照数组 @type {import('../../types/Types.ts').PromptSnapshotSummary[]} */
  const snapshots = [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(prefix)) {
      continue;
    }
    const stepMatch = STEP_PROMPT_SUFFIX_RE.exec(entry.name);
    if (stepMatch === null || stepMatch[1] === undefined) {
      continue;
    }
    const step = Number(stepMatch[1]);
    if (!Number.isInteger(step) || step <= 0) {
      continue;
    }
    const filePath = path.join(input.promptsDir, entry.name);
    if (!pathGuard.严格位于目录内({ rootPath: input.promptsDir, targetPath: filePath, allowRoot: false })) {
      continue;
    }
    const content = await fsp.readFile(filePath, 'utf8');
    snapshots.push({
      step,
      relPath: `logs/sessions/${input.dayText}/prompts/${entry.name}`,
      charCount: content.length,
      content,
    });
  }
  snapshots.sort((a, b) => a.step - b.step);
  return snapshots;
}

/**
 * 在自然日目录中定位现存 `<botId>_<sessionId>.md` 文件（兼容 mid-session 切换机器人后查找既有主文档）。
 * 调用方：由同目录 SessionReadableDoc.js 与本文件 searchSessionDocAcrossDays 调用。
 * @param {{ readonly dayDir: string, readonly botId: string, readonly sessionId: string }} input 目录、首选 Bot 与会话 ID。
 * @returns {string | undefined} 命中的文件名（如 `demo-bot_2026...md`），不存在时返回 undefined。
 */
export function findExistingMarkdownFileName(input) {
  if (!fs.existsSync(input.dayDir)) return undefined;

  if (sessionDocRender.SAFE_BOT_ID_RE.test(input.botId)) {
    const preferredName = `${input.botId}_${input.sessionId}.md`;
    const preferredPath = path.join(input.dayDir, preferredName);
    if (fs.existsSync(preferredPath)) return preferredName;
  }

  const suffix = `_${input.sessionId}.md`;
  for (const entry of fs.readdirSync(input.dayDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(suffix)) {
      const botPrefix = entry.name.slice(0, entry.name.length - suffix.length);
      if (sessionDocRender.SAFE_BOT_ID_RE.test(botPrefix)) return entry.name;
    }
  }
  return undefined;
}

/**
 * 扫描全部日期子目录定位非 20 位 ID 会话既有 `<botId>_<sessionId>.md` 文档。
 * 调用方：由同目录 SessionReadableDoc.js（getReadableDoc）调用。
 * @param {{ readonly sessionsRootDir: string, readonly sessionId: string }} input 会话日志根目录与目标会话 ID。
 * @returns {{ readonly dayText: string, readonly fileName: string } | undefined} 命中的日期目录与文件名。
 */
export function searchSessionDocAcrossDays(input) {
  if (!fs.existsSync(input.sessionsRootDir)) return undefined;

  for (const dirEntry of fs.readdirSync(input.sessionsRootDir, { withFileTypes: true })) {
    if (!dirEntry.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/u.test(dirEntry.name)) {
      continue;
    }
    const dayDir = path.join(input.sessionsRootDir, dirEntry.name);
    const hitName = findExistingMarkdownFileName({ dayDir, botId: '', sessionId: input.sessionId });
    if (hitName !== undefined) return { dayText: dirEntry.name, fileName: hitName };
  }
  return undefined;
}

/**
 * 扫描指定会话已落盘的外部工具结果文件映射，供冷重启续写与动态渲染保留可点击链接。
 * 调用方：由同目录 SessionReadableDoc.js 与本文件 ensureSessionDocState 调用。
 * @param {{ readonly promptsDir: string, readonly sessionId: string }} input 提示词与工具目录及会话 ID。
 * @returns {Map<string, string>} callId -> 相对链接映射。
 */
export function scanExistingToolFiles(input) {
  /** 已落盘的外部工具输出文件映射表 @type {Map<string, string>} */
  const result = new Map();
  if (!fs.existsSync(input.promptsDir)) return result;

  const prefix = `${input.sessionId}_tool_`;
  for (const entry of fs.readdirSync(input.promptsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.startsWith(prefix)) {
      continue;
    }
    const match = TOOL_OUTPUT_SUFFIX_RE.exec(entry.name);
    if (match !== null && match[1] !== undefined) {
      result.set(match[1], `./prompts/${entry.name}`);
    }
  }
  return result;
}

/**
 * 获取或初始化会话文档追踪态，并从磁盘加载冷重启前已有快照与外部工具文件映射。
 * 调用方：由同目录 SessionReadableDoc.js 调用。
 * @param {{
 *   readonly docStates: Map<string, SessionDocTrackState>,
 *   readonly sessionId: string,
 *   readonly promptsDir: string,
 *   readonly dayText: string,
 * }} input 状态映射、会话 ID、快照目录与日期字符串。
 * @returns {Promise<SessionDocTrackState>} 会话审计文档追踪态。
 */
export async function ensureSessionDocState(input) {
  const existing = input.docStates.get(input.sessionId);
  if (existing !== undefined) return existing;

  /** @type {SessionDocTrackState} */
  const fresh = {
    steps: [],
    lastPromptText: '',
    lastPromptRelPath: '',
    lastPromptStep: 0,
    visibleTools: undefined,
    usedToolCallFileIds: new Map(),
    writtenToolFiles: scanExistingToolFiles({ promptsDir: input.promptsDir, sessionId: input.sessionId }),
  };
  const priorSnaps = await loadDiskPromptSnapshots({
    promptsDir: input.promptsDir,
    sessionId: input.sessionId,
    dayText: input.dayText,
  });
  for (const snap of priorSnaps) {
    const fileRel = `./prompts/${path.posix.basename(snap.relPath)}`;
    fresh.steps.push({ step: snap.step, promptRelPath: fileRel, totalChars: snap.charCount, segments: [] });
    fresh.lastPromptText = snap.content;
    fresh.lastPromptRelPath = fileRel;
    fresh.lastPromptStep = snap.step;
  }
  input.docStates.set(input.sessionId, fresh);
  return fresh;
}

/**
 * 将超出 3000 字符的工具输出写入 `./prompts/<sessionId>_tool_<safeCallId>.txt` 并登记映射。
 * 调用方：由同目录 SessionReadableDoc.js 调用。
 * @param {{
 *   readonly sessionId: string,
 *   readonly promptsDir: string,
 *   readonly messages: readonly import('../../types/Types.ts').SessionMessage[],
 *   readonly state: SessionDocTrackState,
 * }} input 会话消息、目录与缓存状态。
 */
export async function persistLongToolResults(input) {
  let seq = 0;
  for (const msg of input.messages) {
    if (msg.role !== 'toolResult' || typeof msg.toolCallId !== 'string' || msg.toolCallId.length === 0) {
      continue;
    }
    seq += 1;
    const fullText = recordUtils.scrubSecretText({ text: msg.text });
    if (fullText.length <= sessionDocRender.MAX_TOOL_RESULT_PREVIEW_CHARS) {
      continue;
    }
    if (input.state.writtenToolFiles.has(msg.toolCallId)) {
      continue;
    }
    const safeId = sessionDocRender.sanitizeToolCallIdForFile({
      callId: msg.toolCallId,
      seq,
      usedNames: input.state.usedToolCallFileIds,
    });
    const fileName = `${input.sessionId}_tool_${safeId}.txt`;
    const absPath = path.join(input.promptsDir, fileName);
    if (!pathGuard.严格位于目录内({ rootPath: input.promptsDir, targetPath: absPath, allowRoot: false })) {
      continue;
    }
    await fsp.writeFile(absPath, fullText, 'utf8');
    input.state.writtenToolFiles.set(msg.toolCallId, `./prompts/${fileName}`);
  }
}
