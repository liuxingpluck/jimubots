// @ts-check
/**
 * 积木 AI 工作区纯 Bun 文件操作集（归属 plugins/builtin-tools 插件目录）：
 * 1. 核心职责：提供 list_dir / read_file / search_files / write_file / edit_file / delete_file 六大标准工作区工具；
 * 2. 安全防线：内置路径级串行写互斥队列（防并发覆盖丢更新）、遍历预算控制与符号链接/密钥拦截；
 * 3. 核心导出：执行列出目录 / 执行读取文件 / 执行搜索文件 / 执行写入文件 / 执行编辑文件 /
 *    执行删除文件（全部由同目录 ToolSpecs.js 调用）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as pathGuard from '../../utils/PathGuard.js';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as sessionPathGuard from './SessionPathGuard.js';

/** 单文件读写上限（1 MiB）、检索命中上限（200）、检索遍历条目上限（3000）与目录列举上限。 */
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_SEARCH_HITS = 200;
const MAX_SEARCH_ENTRIES = 3000;
const MAX_DIR_ENTRIES = 500;
const MAX_DIR_SCAN_ENTRIES = 3000;
const SEARCH_YIELD_EVERY = 64;

/**
 * 按归一化小写真实路径串行化改写操作的队列尾部表。
 * @type {Map<string, Promise<void>>}
 */
const 路径写锁尾部表 = new Map();

/**
 * 工作区文件操作统一入参对象。
 * @typedef {Object} FileOpInput
 * @property {import('../../Bus.ts').Bus} bus 总线门面实例。
 * @property {import('../../types/Types.ts').SessionInstance} session 当前所属会话实例。
 * @property {Record<string, unknown>} args 结构化工具调用参数。
 * @property {AbortSignal} [signal] 可选会话中止控制信号。
 */

/**
 * 检查中止信号，已中止时立即抛出中文中断异常。
 * 建议英文：assertNotAborted
 * @param {{ readonly signal: AbortSignal | undefined, readonly message: string }} input 信号与错误文案。
 */
function 检查中止信号(input) {
  if (input.signal !== undefined && input.signal.aborted) {
    throw new Error(input.message);
  }
}

/**
 * 让出一次事件循环，防止大工作区遍历阻塞 HTTP 请求处理。
 * 建议英文：yieldEventLoop
 * @returns {Promise<void>} 下一轮事件循环兑现。
 */
function 让出事件循环() {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/**
 * 计算文件路径的进程内串行互斥锁键（沿已有祖先解析真实路径后归一化小写）。
 * 建议英文：resolveWriteLockKey
 * @param {{ readonly targetPath: string }} input 目标磁盘路径。
 * @returns {string} 归一化小写真实路径锁键。
 */
function 计算路径写锁键(input) {
  let cursor = path.resolve(input.targetPath);
  /** 尚未创建的后缀路径段栈 @type {string[]} */
  const pending = [];
  while (cursor.length > 0) {
    try {
      const realBase = fs.realpathSync.native(cursor);
      return path.join(realBase, ...pending.reverse()).toLowerCase();
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return path.resolve(input.targetPath).toLowerCase();
      }
      pending.push(path.basename(cursor));
      cursor = parent;
    }
  }
  return path.resolve(input.targetPath).toLowerCase();
}

/**
 * 在同一路径写锁内串行执行异步改写任务，杜绝并发写入或编辑静默丢更新。
 * 建议英文：runWithPathLock
 * @template T
 * @param {{ readonly filePath: string, readonly task: () => Promise<T> }} input 目标路径与读写任务。
 * @returns {Promise<T>} 异步任务返回值。
 */
async function 串行执行路径任务(input) {
  const lockKey = 计算路径写锁键({ targetPath: input.filePath });
  let previousTail = 路径写锁尾部表.get(lockKey);
  if (previousTail === undefined) {
    previousTail = Promise.resolve();
  }
  /** 释放当前路径锁的回调函数 @type {() => void} */
  let releaseLock = () => {};
  /** 当前锁节点的完成承诺 @type {Promise<void>} */
  const currentTail = new Promise((resolve) => {
    releaseLock = () => {
      resolve(undefined);
    };
  });
  路径写锁尾部表.set(lockKey, currentTail);
  await previousTail;
  try {
    return await input.task();
  } finally {
    releaseLock();
    if (路径写锁尾部表.get(lockKey) === currentTail) {
      路径写锁尾部表.delete(lockKey);
    }
  }
}

/**
 * 读取必填非空字符串参数。
 * @param {{ readonly args: Record<string, unknown>, readonly key: string, readonly trim?: boolean }} input 参数与键名。
 * @returns {string} 校验后的字符串值。
 */
function 读取必传文本(input) {
  const raw = input.args[input.key];
  if (typeof raw !== 'string') throw new Error(`参数 ${input.key} 必须为字符串`);
  let val = raw;
  if (input.trim !== false) {
    val = raw.trim();
  }
  if (val.length === 0) throw new Error(`参数 ${input.key} 不能为空`);
  return val;
}

/**
 * 解析可选正整数行号参数。
 * @param {{ readonly value: unknown, readonly name: string }} input 原始参数值与字段名。
 * @returns {number | undefined} 正整数或 undefined。
 */
function 解析可选正整数(input) {
  if (input.value === undefined) return undefined;
  if (typeof input.value !== 'number' || !Number.isInteger(input.value) || input.value < 1) {
    throw new Error(`参数 ${input.name} 必须为正整数`);
  }
  return input.value;
}

/**
 * 读取并校验常规 UTF-8 纯文本文件（≤ 1MB、拒读符号链接与二进制文件）。
 * @param {{ readonly filePath: string, readonly relPath: string }} input 真实路径与相对工作区路径。
 * @returns {string} 解码后的 UTF-8 文本。
 */
function 读取纯文本文件(input) {
  const stat = pathGuard.安全读取链接状态({ targetPath: input.filePath });
  if (stat === undefined) throw new Error(`文件不存在：${input.relPath}`);
  if (stat.isSymbolicLink()) throw new Error(`禁止访问符号链接：${input.relPath}`);
  if (!stat.isFile()) throw new Error(`目标不是普通文件：${input.relPath}`);
  if (stat.size > MAX_FILE_BYTES) throw new Error(`文件超过 1MB 读取上限：${input.relPath}`);
  const bytes = fs.readFileSync(input.filePath);
  if (bytes.includes(0)) throw new Error(`拒绝读取二进制文件：${input.relPath}`);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`拒绝读取非 UTF-8 二进制文件：${input.relPath}`);
  }
}

/**
 * 同目录临时文件原子写入（≤ 1MB，拒绝覆写符号链接或目录，并复核父目录未逃逸）。
 * @param {{
 *   readonly filePath: string,
 *   readonly relPath: string,
 *   readonly realRoot: string,
 *   readonly content: string,
 * }} input 目标路径、相对路径、工作区根路径与文本内容。
 * @returns {Promise<number>} 写入字节数。
 */
async function 原子写入文件(input) {
  const byteSize = Buffer.byteLength(input.content, 'utf8');
  if (byteSize > MAX_FILE_BYTES) throw new Error(`写入内容超过 1MB 上限（当前 ${String(byteSize)} 字节）`);
  const existing = pathGuard.安全读取链接状态({ targetPath: input.filePath });
  if (existing !== undefined) {
    if (existing.isSymbolicLink()) throw new Error(`禁止覆写符号链接：${input.relPath}`);
    if (existing.isDirectory()) throw new Error(`目标路径是目录，无法按文件写入：${input.relPath}`);
  }
  const parentDir = path.dirname(input.filePath);
  fs.mkdirSync(parentDir, { recursive: true });
  const realParent = fs.realpathSync.native(parentDir);
  if (!pathGuard.严格位于目录内({ rootPath: input.realRoot, targetPath: realParent, allowRoot: true })) {
    throw new Error(`写入父目录越界拦截：${input.relPath}`);
  }
  const tempName = `${pathGuard.TEMP_FILE_PREFIX}${recordUtils.generateId20()}-${String(process.pid)}`;
  const tempPath = path.join(realParent, tempName);
  try {
    await globalThis.Bun.write(tempPath, input.content);
    await fs.promises.rename(tempPath, input.filePath);
    return byteSize;
  } catch (err) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // 清理临时文件失败不影响原错误上抛。
    }
    throw err;
  }
}

/**
 * 校验并切入工作区安全目标（复用会话路径解析与敏感路径检查）。
 * @param {{ readonly input: FileOpInput, readonly allowRoot: boolean }} params 工具入参与根目录放行标志。
 * @returns {ReturnType<typeof sessionPathGuard.解析工作区安全路径>} 安全路径描述符。
 */
function 解析工具路径(params) {
  let rawPath = '.';
  if (!params.allowRoot) rawPath = 读取必传文本({ args: params.input.args, key: 'path', trim: false });
  if (params.allowRoot && typeof params.input.args.path === 'string' && params.input.args.path.length > 0) {
    rawPath = params.input.args.path;
  }
  return sessionPathGuard.解析工作区安全路径({
    bus: params.input.bus, session: params.input.session, rawPath,
    allowRoot: params.allowRoot, checkSensitive: true,
  });
}

/**
 * 流式列出工作区内指定目录（默认根目录）的直接子目录与文件，受扫描预算与中止信号约束。
 * 调用方：由 src/plugins/builtin-tools/ToolSpecs.js 的 list_dir 工具回调调用。
 * @param {FileOpInput} input 总线、当前会话、工具参数与中止信号。
 * @returns {Promise<string>} 格式化的目录条目清单文本。
 */
export async function 执行列出目录(input) {
  检查中止信号({ signal: input.signal, message: '列目录操作已随会话停止而中止' });
  const guard = 解析工具路径({ input, allowRoot: true });
  const dirStat = pathGuard.安全读取链接状态({ targetPath: guard.resolvedPath });
  if (dirStat === undefined) throw new Error(`目录不存在：${guard.relPath}`);
  if (!dirStat.isDirectory()) throw new Error(`目标不是目录：${guard.relPath}`);

  /**
   * 工作区直接子目录输出行数组。
   * @type {string[]}
   */
  const dirLines = [];
  /**
   * 工作区直接文件输出行数组。
   * @type {string[]}
   */
  const fileLines = [];
  const dir = await fs.promises.opendir(guard.resolvedPath);
  let scannedCount = 0;
  let scanTruncated = false;
  try {
    for await (const entry of dir) {
      检查中止信号({ signal: input.signal, message: '列目录操作已随会话停止而中止' });
      if (scannedCount >= MAX_DIR_SCAN_ENTRIES) {
        scanTruncated = true;
        break;
      }
      scannedCount += 1;
      if (entry.isSymbolicLink() || entry.name.toLowerCase().startsWith(pathGuard.TEMP_FILE_PREFIX)) continue;
      if (pathGuard.是否敏感文件名({ fileName: entry.name })) continue;
      if (entry.isDirectory()) {
        dirLines.push(`[DIR]  ${entry.name}/`);
        continue;
      }
      if (!entry.isFile()) continue;
      const itemStat = pathGuard.安全读取链接状态({ targetPath: path.join(guard.resolvedPath, entry.name) });
      let sizeVal = 0;
      if (itemStat !== undefined) sizeVal = itemStat.size;
      fileLines.push(`[FILE] ${entry.name} (${String(sizeVal)} B)`);
    }
  } finally {
    try {
      await dir.close();
    } catch {
      // 句柄已自动关闭时忽略关闭异常。
    }
  }
  dirLines.sort();
  fileLines.sort();
  const combined = [...dirLines, ...fileLines];
  if (combined.length === 0) return `工作区目录 ${guard.relPath} 为空目录。`;
  const lines = [`工作区(${guard.workspaceName}) ${guard.relPath}（共 ${String(combined.length)} 项）：`];
  lines.push(...combined.slice(0, MAX_DIR_ENTRIES));
  if (combined.length > MAX_DIR_ENTRIES || scanTruncated) {
    lines.push(`…（已截断，仅展示前 ${String(Math.min(combined.length, MAX_DIR_ENTRIES))} 项）`);
  }
  return lines.join('\n');
}

/**
 * 读取工作区内 UTF-8 纯文本文件内容（≤ 1MB，支持 startLine/endLine 行号切片）。
 * 调用方：由 src/plugins/builtin-tools/ToolSpecs.js 的 read_file 工具回调调用。
 * @param {FileOpInput} input 总线、当前会话与工具参数。
 * @returns {string} 带行号的文件内容文本。
 */
export function 执行读取文件(input) {
  检查中止信号({ signal: input.signal, message: '读取操作已随会话停止而中止' });
  const guard = 解析工具路径({ input, allowRoot: false });
  const startLine = 解析可选正整数({ value: input.args.startLine, name: 'startLine' });
  const endLine = 解析可选正整数({ value: input.args.endLine, name: 'endLine' });
  if (startLine !== undefined && endLine !== undefined && startLine > endLine) {
    throw new Error('startLine 不能大于 endLine');
  }
  const text = 读取纯文本文件({ filePath: guard.resolvedPath, relPath: guard.relPath });
  if (text.length === 0) return `文件 ${guard.relPath}（空文件，0 字节）`;

  const allLines = text.split(/\r?\n/u);
  let fromLine = 1;
  let toLine = allLines.length;
  if (startLine !== undefined) fromLine = startLine;
  if (endLine !== undefined) toLine = Math.min(endLine, allLines.length);
  if (fromLine > allLines.length) return `文件 ${guard.relPath} 共 ${String(allLines.length)} 行，起始行超出。`;
  const out = [`文件：${guard.relPath}（第 ${String(fromLine)}-${String(toLine)} 行，共 ${String(allLines.length)} 行）`];
  for (let idx = fromLine - 1; idx < toLine; idx += 1) out.push(`${String(idx + 1)}: ${allLines[idx]}`);
  return out.join('\n');
}

/**
 * 在工作区内执行纯字面量文本检索（免疫 ReDoS，受 3000 项遍历预算与中止信号约束）。
 * 调用方：由 src/plugins/builtin-tools/ToolSpecs.js 的 search_files 工具回调调用。
 * @param {FileOpInput} input 总线、当前会话、工具参数与中止信号。
 * @returns {Promise<string>} 检索命中清单文本。
 */
export async function 执行搜索文件(input) {
  检查中止信号({ signal: input.signal, message: '检索已随会话停止而中止' });
  const query = 读取必传文本({ args: input.args, key: 'query', trim: false });
  const guard = 解析工具路径({ input, allowRoot: true });
  /**
   * 命中的文本位置行集合。
   * @type {string[]}
   */
  const hits = [];
  const queue = [guard.resolvedPath];
  const visitedDirs = new Set();
  let visitedEntries = 0;
  let budgetHit = false;
  while (queue.length > 0 && hits.length < MAX_SEARCH_HITS) {
    检查中止信号({ signal: input.signal, message: '检索已随会话停止而中止' });
    if (visitedEntries >= MAX_SEARCH_ENTRIES) {
      budgetHit = true;
      break;
    }
    visitedEntries += 1;
    if (visitedEntries % SEARCH_YIELD_EVERY === 0) await 让出事件循环();
    const curPath = queue.pop();
    if (curPath === undefined) continue;
    const stat = pathGuard.安全读取链接状态({ targetPath: curPath });
    if (stat === undefined || stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      const realDir = fs.realpathSync.native(curPath);
      if (!pathGuard.严格位于目录内({ rootPath: guard.realRoot, targetPath: realDir, allowRoot: true })) continue;
      const dirKey = realDir.toLowerCase();
      if (visitedDirs.has(dirKey)) continue;
      visitedDirs.add(dirKey);
      const entries = await fs.promises.readdir(curPath, { withFileTypes: true });
      entries.sort((a, b) => b.name.localeCompare(a.name));
      for (const entry of entries) {
        const lowerName = entry.name.toLowerCase();
        const skipName = entry.isSymbolicLink() || lowerName.startsWith(pathGuard.TEMP_FILE_PREFIX);
        if (skipName || pathGuard.SKIP_DIR_NAMES.has(lowerName)) continue;
        if (pathGuard.是否敏感文件名({ fileName: entry.name })) continue;
        queue.push(path.join(curPath, entry.name));
      }
      continue;
    }
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
    const relFile = path.relative(guard.realRoot, curPath).split(path.sep).join('/');
    let loadedText;
    try {
      loadedText = 读取纯文本文件({ filePath: curPath, relPath: relFile });
    } catch {
      continue;
    }
    const lines = loadedText.split(/\r?\n/u);
    for (let idx = 0; idx < lines.length; idx += 1) {
      if (!lines[idx].includes(query)) continue;
      hits.push(`${relFile}:${String(idx + 1)}: ${lines[idx].trim().slice(0, 180)}`);
      if (hits.length >= MAX_SEARCH_HITS) break;
    }
  }
  if (hits.length === 0) {
    if (budgetHit) {
      return `在 ${guard.relPath} 中未找到匹配 "${query}" 的内容（已达 ${String(MAX_SEARCH_ENTRIES)} 项遍历预算上限，请缩小 path 范围）。`;
    }
    return `在 ${guard.relPath} 中未找到匹配 "${query}" 的内容。`;
  }
  const out = [`匹配 "${query}" 共 ${String(hits.length)} 处：`, ...hits];
  if (hits.length >= MAX_SEARCH_HITS) out.push(`…（命中已达 ${String(MAX_SEARCH_HITS)} 条上限）`);
  if (budgetHit) out.push(`…（已达 ${String(MAX_SEARCH_ENTRIES)} 项遍历预算上限，请缩小 path 范围）`);
  return out.join('\n');
}

/**
 * 原子写入工作区文件（≤ 1MB，受路径级串行写锁保护）。
 * 调用方：由 src/plugins/builtin-tools/ToolSpecs.js 的 write_file 工具回调调用。
 * @param {FileOpInput} input 总线、当前会话与工具参数。
 * @returns {Promise<string>} 写入结果摘要。
 */
export async function 执行写入文件(input) {
  检查中止信号({ signal: input.signal, message: '写入操作已随会话停止而中止' });
  const guard = 解析工具路径({ input, allowRoot: false });
  if (typeof input.args.content !== 'string') throw new Error('参数 content 必须为字符串');
  const content = input.args.content;
  const bytes = await 串行执行路径任务({
    filePath: guard.resolvedPath,
    task: () => 原子写入文件({ filePath: guard.resolvedPath, relPath: guard.relPath, realRoot: guard.realRoot, content }),
  });
  return `已写入文件：${guard.relPath}（${String(bytes)} 字节）`;
}

/**
 * 精确替换工作区纯文本文件中的唯一匹配片段（读-改-写全程持路径级串行写锁）。
 * 调用方：由 src/plugins/builtin-tools/ToolSpecs.js 的 edit_file 工具回调调用。
 * @param {FileOpInput} input 总线、当前会话与工具参数。
 * @returns {Promise<string>} 编辑结果摘要。
 */
export async function 执行编辑文件(input) {
  检查中止信号({ signal: input.signal, message: '编辑操作已随会话停止而中止' });
  const guard = 解析工具路径({ input, allowRoot: false });
  const oldText = 读取必传文本({ args: input.args, key: 'oldText', trim: false });
  if (typeof input.args.newText !== 'string') throw new Error('参数 newText 必须为字符串');
  const newText = input.args.newText;
  return 串行执行路径任务({
    filePath: guard.resolvedPath,
    task: async () => {
      const text = 读取纯文本文件({ filePath: guard.resolvedPath, relPath: guard.relPath });
      const firstIdx = text.indexOf(oldText);
      if (firstIdx === -1) throw new Error(`未在 ${guard.relPath} 中找到待替换文本（oldText）`);
      if (text.indexOf(oldText, firstIdx + oldText.length) !== -1) throw new Error(`${guard.relPath} 存在多处匹配，请扩大上下文`);
      const nextText = `${text.slice(0, firstIdx)}${newText}${text.slice(firstIdx + oldText.length)}`;
      await 原子写入文件({
        filePath: guard.resolvedPath,
        relPath: guard.relPath,
        realRoot: guard.realRoot,
        content: nextText,
      });
      return `已精确修改文件：${guard.relPath}`;
    },
  });
}

/**
 * 删除工作区内的普通文件（拒绝删除根目录、目录或符号链接，受路径级串行写锁保护）。
 * 调用方：由 src/plugins/builtin-tools/ToolSpecs.js 的 delete_file 工具回调调用。
 * @param {FileOpInput} input 总线、当前会话与工具参数。
 * @returns {Promise<string>} 删除结果摘要。
 */
export async function 执行删除文件(input) {
  检查中止信号({ signal: input.signal, message: '删除操作已随会话停止而中止' });
  const guard = 解析工具路径({ input, allowRoot: false });
  return 串行执行路径任务({
    filePath: guard.resolvedPath,
    task: async () => {
      const stat = pathGuard.安全读取链接状态({ targetPath: guard.resolvedPath });
      if (stat === undefined) throw new Error(`文件不存在：${guard.relPath}`);
      if (stat.isSymbolicLink()) throw new Error(`拒绝删除符号链接：${guard.relPath}`);
      if (stat.isDirectory()) throw new Error(`delete_file 仅支持删除普通文件，不支持删除目录：${guard.relPath}`);
      await fs.promises.unlink(guard.resolvedPath);
      return `已删除文件：${guard.relPath}`;
    },
  });
}
