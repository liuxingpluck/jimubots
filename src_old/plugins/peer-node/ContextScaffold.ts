/**
 * 3 目录连续性架构与公共文件原子工具（被 `HubService` 与 `SpokeClient` 复用）：
 * 1. 自动初始化 `<nodeRoot>/{soul/SOUL.md, memory/MEMORY.md, skills/SKILLS.md}`；
 * 2. 提供低 Token 紧凑索引读取（只读顶层索引头，历史长记忆由搜索工具按需调取）；
 * 3. 提供带 SEC-02 脱敏的 `chat-YYYY-MM-DD.md` Markdown 聊天日志追加与安全原子写盘。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as security from '../../utils/Security.ts';
import * as typesMod from './Types.ts';
import type { PeerContextIndexSnapshot, PeerToolName } from './Types.ts';

/** 单个顶层连续性索引文件最大直接读取字节上限（4 KiB，严防膨胀上下文）。 */
const MAX_INDEX_FILE_BYTES = 4096;

/** 目录额外 Markdown 文件列表最大返回条目数。 */
const MAX_EXTRA_INDEX_FILES = 200;

/**
 * 校验并规范化友机节点标识（拦截穿越字符、空白与非白名单字符）。
 * @param rawNodeId 原始节点 ID。
 * @returns 校验通过的规范化节点 ID。
 */
export function validatePeerNodeId(rawNodeId: unknown): string {
  if (typeof rawNodeId !== 'string') {
    throw new typesMod.PeerNodeError(400, 'BAD_NODE_ID', 'nodeId 必须为非空字符串');
  }

  const trimmed = rawNodeId.trim();
  if (!typesMod.SAFE_PEER_NODE_ID_RE.test(trimmed)) {
    throw new typesMod.PeerNodeError(
      400,
      'BAD_NODE_ID',
      'nodeId 仅允许字母数字起头，含字母、数字、下划线或短横线（1~64 位）',
    );
  }
  if (trimmed === '__proto__' || trimmed === 'constructor' || trimmed === 'prototype') {
    throw new typesMod.PeerNodeError(400, 'BAD_NODE_ID', `非法的保留 nodeId：${trimmed}`);
  }
  return trimmed;
}

/**
 * 过滤并去重远端友机允许工具白名单，仅保留 `PEER_TOOL_NAMES` 内登记的安全工具。
 * @param rawTools 可选原始工具名称列表。
 * @param fallbackReadOnly 当未传入列表时是否默认开启只读 4 项安全工具（禁默认开写/执行）。
 * @returns 归一化且去重的安全工具数组。
 */
export function normalizeAllowedPeerTools(
  rawTools: unknown,
  fallbackReadOnly: boolean,
): readonly PeerToolName[] {
  if (rawTools === undefined) {
    if (fallbackReadOnly) return [...typesMod.READ_ONLY_PEER_TOOLS];

    return [];
  }
  if (!Array.isArray(rawTools)) {
    throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'allowedTools 必须为字符串数组');
  }

  const seen = new Set<PeerToolName>();
  const out: PeerToolName[] = [];
  for (const item of rawTools) {
    if (typeof item !== 'string') {
      throw new typesMod.PeerNodeError(400, 'BAD_INPUT', 'allowedTools 数组元素必须为工具名字符串');
    }
    const clean = item.trim();
    if (!typesMod.PEER_TOOL_NAME_SET.has(clean)) {
      throw new typesMod.PeerNodeError(400, 'UNSUPPORTED_TOOL', `不支持的远端工具名：${clean}`);
    }
    const typedTool = clean as PeerToolName;
    if (!seen.has(typedTool)) {
      seen.add(typedTool);
      out.push(typedTool);
    }
  }
  return out;
}

/**
 * 解析友机本地独占的 `peer_node_local_policy` 策略（默认仅开放只读工具且禁用 `run_command`）。
 * @param rawPolicy 来自友机本地 `config.yaml` 的原始策略对象。
 * @returns 归一化后的友机本地策略对象。
 */
export function resolvePeerNodeLocalPolicy(rawPolicy: unknown): typesMod.PeerNodeLocalPolicy {
  if (typeof rawPolicy !== 'object' || rawPolicy === null || Array.isArray(rawPolicy)) {
    return {
      allowTools: [...typesMod.READ_ONLY_PEER_TOOLS],
      allowRunCommand: false,
    };
  }

  const rec = rawPolicy as Record<string, unknown>;
  const allowRunCommand = rec.allow_run_command === true || rec.allowRunCommand === true;
  const rawAllowList = rec.allow_tools ?? rec.allowTools;
  let allowTools: readonly PeerToolName[] = [...typesMod.READ_ONLY_PEER_TOOLS];
  if (rawAllowList !== undefined) {
    try {
      allowTools = normalizeAllowedPeerTools(rawAllowList, false);
    } catch {
      allowTools = [...typesMod.READ_ONLY_PEER_TOOLS];
    }
  }
  if (!allowRunCommand) {
    allowTools = allowTools.filter((tool) => tool !== 'run_command');
  }

  let kbDirs: readonly string[] | undefined;
  const rawKbDirs = rec.kb_dirs ?? rec.kbDirs;
  if (Array.isArray(rawKbDirs)) {
    const cleanDirs: string[] = [];
    for (const item of rawKbDirs) {
      if (typeof item !== 'string') {
        continue;
      }
      const clean = item.trim();
      if (clean.length > 0 && !clean.includes('\0') && !clean.split(/[\\/]/u).includes('..')) {
        cleanDirs.push(clean);
      }
    }
    kbDirs = cleanDirs;
  }

  return {
    allowTools,
    allowRunCommand,
    ...(kbDirs !== undefined && { kbDirs }),
  };
}

/**
 * 计算 Hub 下发授权工具与 Spoke 本地自我保护策略的严格交集（`effective = hubGrant ∩ localPolicy`）。
 * @param hubGrant Hub 下发的工具白名单。
 * @param localPolicy 友机本地自我保护策略。
 * @returns 实际允许在友机执行的有效工具清单。
 */
export function intersectPeerAllowedTools(
  hubGrant: readonly PeerToolName[],
  localPolicy: typesMod.PeerNodeLocalPolicy,
): readonly PeerToolName[] {
  const localSet = new Set<PeerToolName>(localPolicy.allowTools);
  const out: PeerToolName[] = [];
  for (const tool of hubGrant) {
    if (tool === 'run_command' && !localPolicy.allowRunCommand) {
      continue;
    }
    if (localSet.has(tool) && !out.includes(tool)) {
      out.push(tool);
    }
  }
  return out;
}

/**
 * 原子写入 UTF-8 文本文件（先以 wx 独占创建同目录临时文件再 rename，保留既有文件权限）。
 * @param filePath 目标文件绝对路径。
 * @param content 待写入 UTF-8 内容。
 */
export function writeFileAtomicSecure(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const suffix = `${String(process.pid)}_${String(Date.now())}_${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = `${filePath}.tmp.${suffix}`;

  let mode: number;
  try {
    mode = fs.statSync(filePath).mode & 0o777;
  } catch {
    mode = 0o600;
  }

  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode, flag: 'wx' });
    fs.renameSync(tmpPath, filePath);
  } catch (err: unknown) {
    if (fs.existsSync(tmpPath)) {
      fs.rmSync(tmpPath, { force: true });
    }
    throw err;
  }
}

/**
 * 从节点目录路径推导（或读取显式传入的）统一 `channels/remote/` 镜像所需的 `(dataDir, safeNodeId)`。
 * @param baseDir 节点本地目录（如 `<dataDir>/peers/<nodeId>` 或 `<dataDir>/peers/spoke/<nodeId>`）。
 * @param explicitDataDir 可选显式数据根目录。
 * @param explicitNodeId 可选显式节点 ID。
 * @returns 解析成功返回 `{ dataDir, safeNodeId }`，否则返回 undefined。
 */
function resolveRemoteChannelMirrorTarget(
  baseDir: string,
  explicitDataDir?: string,
  explicitNodeId?: string,
): { readonly dataDir: string; readonly safeNodeId: string } | undefined {
  let dataDir = explicitDataDir?.trim() ?? '';
  let nodeId = explicitNodeId?.trim() ?? '';
  if (dataDir.length === 0 || nodeId.length === 0) {
    const resolvedBase = path.resolve(baseDir);
    const baseName = path.basename(resolvedBase);
    const parentDir = path.dirname(resolvedBase);
    const parentName = path.basename(parentDir);
    if (parentName === 'peers') {
      if (dataDir.length === 0) {
        dataDir = path.dirname(parentDir);
      }
      if (nodeId.length === 0) {
        nodeId = baseName;
      }
    }
    if (parentName === 'spoke' && path.basename(path.dirname(parentDir)) === 'peers') {
      if (dataDir.length === 0) {
        dataDir = path.dirname(path.dirname(parentDir));
      }
      if (nodeId.length === 0) {
        nodeId = baseName;
      }
    }
  }
  if (dataDir.length === 0 || !typesMod.SAFE_PEER_NODE_ID_RE.test(nodeId)) return undefined;

  if (nodeId === '__proto__' || nodeId === 'constructor' || nodeId === 'prototype') {
    return undefined;
  }

  return { dataDir, safeNodeId: nodeId };
}

/**
 * 向节点审计或本地目录追加一条格式化 Markdown 对话记录（自动按 UTC 日期分片、缩进续行防伪造并过 SEC-02 脱敏），
 * 同时镜像写入统一渠道目录 `<dataDir>/channels/remote/<safeNodeId>/chats/<YYYY-MM-DD>.md`。
 * @param input 目录路径、角色标签、消息正文及时间戳单对象入参（`#783`）。
 * @returns 实际写入的每日 Markdown 文件绝对路径（`<baseDir>/chat-YYYY-MM-DD.md`）。
 */
export function appendDailyChatMarkdown(input: {
  readonly baseDir: string;        /** 节点聊天记录存放根目录 */
  readonly senderLabel: string;    /** 对话行显示的发送方名称 */
  readonly text: string;           /** 原始消息正文 */
  readonly timestamp?: number;     /** 可选毫秒时间戳 */
  readonly dataDir?: string;       /** 可选显式数据根目录（缺省自动由 baseDir 推导） */
  readonly nodeId?: string;        /** 可选显式友机节点 ID（缺省自动由 baseDir 推导） */
}): string {
  let ts = Date.now();
  if (typeof input.timestamp === 'number' && Number.isFinite(input.timestamp) && input.timestamp > 0) {
    ts = input.timestamp;
  }
  let iso: string;
  try {
    iso = new Date(ts).toISOString();
  } catch {
    iso = new Date().toISOString();
  }
  const datePart = iso.slice(0, 10);
  const timePart = iso.slice(11, 19);
  const filePath = path.join(input.baseDir, `chat-${datePart}.md`);
  fs.mkdirSync(input.baseDir, { recursive: true });

  const headerNeeded = !fs.existsSync(filePath);
  const safeBody = security.maskInlineSecrets(input.text).replaceAll('\r\n', '\n').trimEnd().replaceAll('\n', '\n    ');
  const entryLine = `- [${timePart} UTC] **${input.senderLabel}**: ${safeBody}`;
  const lines: string[] = [];
  if (headerNeeded) {
    lines.push(`# Peer Chat Log (${datePart})`, '');
  }
  lines.push(entryLine);
  fs.appendFileSync(filePath, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });

  //M 同步镜像至统一渠道目录 <dataDir>/channels/remote/<safeNodeId>/chats/<YYYY-MM-DD>.md（SEC-03 越界防护）。
  const mirrorTarget = resolveRemoteChannelMirrorTarget(input.baseDir, input.dataDir, input.nodeId);
  if (mirrorTarget !== undefined) {
    try {
      const remoteRoot = path.join(mirrorTarget.dataDir, 'channels', 'remote');
      const relChatsDir = path.join(mirrorTarget.safeNodeId, 'chats');
      fs.mkdirSync(path.join(remoteRoot, relChatsDir), { recursive: true });
      const safeChatsDir = security.resolveSafeWorkspacePath(remoteRoot, relChatsDir);
      const mirrorPath = path.join(safeChatsDir, `${datePart}.md`);
      if (path.dirname(mirrorPath) === safeChatsDir) {
        const mirrorHeaderNeeded = !fs.existsSync(mirrorPath);
        const mirrorLines: string[] = [];
        if (mirrorHeaderNeeded) {
          mirrorLines.push(`# Remote Peer Chat Log (${mirrorTarget.safeNodeId} · ${datePart})`, '');
        }
        mirrorLines.push(entryLine);
        fs.appendFileSync(mirrorPath, `${mirrorLines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
      }
    } catch {
      //G 统一渠道镜像写盘失败不影响主审计日志写入。
    }
  }
  return filePath;
}

/**
 * 按需写入默认模板文件（仅当目标文件不存在时写入，绝不覆盖用户手动维护的索引文件）。
 * @param filePath 目标文件路径。
 * @param defaultText 初始 Markdown 模板正文。
 */
function ensureSeedMarkdownFile(filePath: string, defaultText: string): void {
  if (fs.existsSync(filePath)) return;

  writeFileAtomicSecure(filePath, defaultText);
}

/**
 * 为指定节点初始化或补全 3 目录连续性骨架：`soul/SOUL.md`、`memory/MEMORY.md`、`skills/SKILLS.md`。
 * @param input 所属端侧、节点 ID 与连续性根目录（`#783` 单对象入参）。
 */
export function ensurePeerContextScaffold(input: {
  readonly scope: 'hub' | 'spoke';    /** hub 或 spoke 端标识 */
  readonly nodeId: string;            /** 节点唯一 ID */
  readonly nodeDir: string;           /** 节点独立根目录 */
}): void {
  const soulDir = path.join(input.nodeDir, 'soul');
  const memoryDir = path.join(input.nodeDir, 'memory');
  const skillsDir = path.join(input.nodeDir, 'skills');
  fs.mkdirSync(soulDir, { recursive: true });
  fs.mkdirSync(memoryDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });

  const soulDefault = [
    `# SOUL (${input.nodeId})`,
    '',
    `- Role Scope: ${input.scope}`,
    '- Tone: Clear, concise, collaborative, security-first.',
    '- Boundary: Stay within authorized workspace and never expose tokens or private credentials.',
    '',
  ].join('\n');

  const memoryDefault = [
    `# MEMORY Index (${input.nodeId})`,
    '',
    '> Compact rolling index only. Store detailed notes as topic `.md` files in `memory/`',
    '> and retrieve on demand via `memory_search` instead of loading full history into prompts.',
    '',
  ].join('\n');

  const skillsDefault = [
    `# SKILLS Catalog (${input.nodeId})`,
    '',
    '> Compact skill catalog only. Place detailed runbooks in `skills/*.md`',
    '> and query on demand via `kb_search`.',
    '',
  ].join('\n');

  ensureSeedMarkdownFile(path.join(soulDir, 'SOUL.md'), soulDefault);
  ensureSeedMarkdownFile(path.join(memoryDir, 'MEMORY.md'), memoryDefault);
  ensureSeedMarkdownFile(path.join(skillsDir, 'SKILLS.md'), skillsDefault);
}

/**
 * 有界且防符号链接/命名管道阻塞地读取紧凑 Markdown 索引文件内容（超长截断至 4 KiB）。
 * @param filePath Markdown 索引文件路径。
 * @param realRoot 节点连续性目录真实根路径。
 * @returns 截取后的 UTF-8 索引文本（不存在或越界返回空串）。
 */
function readBoundedIndexFile(filePath: string, realRoot: string): string {
  let fd: number | undefined;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    fd = fs.openSync(filePath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return '';

    const real = fs.realpathSync(filePath);
    let rootNorm = realRoot + path.sep;
    let realNorm = real;
    if (process.platform === 'win32') {
      rootNorm = rootNorm.toLowerCase();
      realNorm = realNorm.toLowerCase();
    }
    if (!realNorm.startsWith(rootNorm)) return '';

    const toRead = Math.min(st.size, MAX_INDEX_FILE_BYTES);
    const buf = Buffer.alloc(toRead);
    const bytesRead = fs.readSync(fd, buf, 0, toRead, 0);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    if (st.size > MAX_INDEX_FILE_BYTES) return `${text}\n...(truncated)`;

    return text;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        //G 忽略关闭描述符异常。
      }
    }
  }
}

/**
 * 列出指定子目录下除主索引文件外的所有 `.md` 文件相对名称，供按需检索提示（上限 200 条）。
 * @param dirPath 目标目录绝对路径。
 * @param indexFileName 需排除的顶层索引文件名。
 * @returns 排序后的 Markdown 文件名列表。
 */
function listExtraMarkdownFiles(dirPath: string, indexFileName: string): readonly string[] {
  if (!fs.existsSync(dirPath)) return [];

  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    const names: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      if (!entry.name.toLowerCase().endsWith('.md')) {
        continue;
      }
      if (entry.name.toUpperCase() === indexFileName) {
        continue;
      }
      names.push(entry.name);
    }
    names.sort();
    return names.slice(0, MAX_EXTRA_INDEX_FILES);
  } catch {
    return [];
  }
}

/**
 * 读取指定友机节点的 3 目录紧凑连续性索引（`soul/SOUL.md` + `memory/MEMORY.md` + `skills/SKILLS.md`）。
 * @param input 包含 `scope`、`nodeId` 与 `nodeDir` 的单对象入参（`#783`）。
 * @returns 低 Token 连续性索引快照与可选按需检索文件名清单。
 */
export function loadPeerContextIndex(input: {
  readonly scope: 'hub' | 'spoke';    /** 所属端侧标识 */
  readonly nodeId: string;            /** 目标节点 ID */
  readonly nodeDir: string;           /** 节点连续性目录路径 */
}): PeerContextIndexSnapshot {
  ensurePeerContextScaffold(input);
  const realRoot = fs.realpathSync(input.nodeDir);
  return {
    scope: input.scope,
    nodeId: input.nodeId,
    rootDir: realRoot,
    soulSummary: readBoundedIndexFile(path.join(realRoot, 'soul', 'SOUL.md'), realRoot),
    memoryIndex: readBoundedIndexFile(path.join(realRoot, 'memory', 'MEMORY.md'), realRoot),
    skillsIndex: readBoundedIndexFile(path.join(realRoot, 'skills', 'SKILLS.md'), realRoot),
    memoryFiles: listExtraMarkdownFiles(path.join(realRoot, 'memory'), 'MEMORY.MD'),
    skillFiles: listExtraMarkdownFiles(path.join(realRoot, 'skills'), 'SKILLS.MD'),
  };
}
