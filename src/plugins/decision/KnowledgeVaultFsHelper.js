// @ts-check
/**
 * 积木 AI 层次化知识库查询与 Obsidian Markdown 磁盘文件系统辅助模块（归属 decision 插件目录）：
 * 1. 核心职责：提供知识节点跨机器人/多维条件查询、单文档详情与子文档查询、安全路径段清洗、
 *    YAML Frontmatter Markdown 生成、目录树遍历与空目录修剪；
 * 2. 拆出原因：与 KnowledgeVaultSync.js 低耦合协同，确保 KnowledgeVaultSync.js 严格 <= 380 行；
 * 3. 核心导出：DEFAULT_KB_BOT_ID / VAULT_REL_DIR / VAULT_NODE_FILE_RE / sanitizeVaultSlug /
 *    toPathCompareKey / readFrontmatterNodeId / collectMarkdownFiles / pruneEmptySubdirs /
 *    queryNodes / buildBotVaultPlan / writeVaultFileIfChanged / listKnowledgeDocs / getKnowledgeDoc。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'yaml';
import * as pathGuard from '../../utils/PathGuard.js';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as thinkingGraphStore from './ThinkingGraphStore.js';

/** 默认知识库归属机器人 ID。 */
export const DEFAULT_KB_BOT_ID = 'xiaohe';

/** 知识库磁盘镜像相对根目录名称。 */
export const VAULT_REL_DIR = 'knowledge/';

/** 匹配托管知识库 Markdown 文件名后缀的正则（`__<idTail6>.md`）。 */
export const VAULT_NODE_FILE_RE = /__([A-Za-z0-9_-]{4,12})\.md$/u;

/**
 * 将标题或机器人标识清洗为跨平台安全的文件夹或文件名段。
 * @param {{ readonly raw: string, readonly fallback: string }} input 原始名称与缺省兜底段名。
 * @returns {string} 安全的文件名片段（<= 60 字符）。
 */
export function sanitizeVaultSlug(input) {
  let stripped = '';
  for (let i = 0; i < input.raw.length; i += 1) {
    const code = input.raw.charCodeAt(i);
    if (code < 32) {
      stripped += '-';
      continue;
    }
    stripped += input.raw[i];
  }
  const clean = stripped
    .replace(/[<>:"/\\|?*]/gu, '-')
    .replace(/\.{2,}/gu, '.')
    .replace(/\s+/gu, ' ')
    .replace(/^[.\s-]+|[.\s-]+$/gu, '')
    .slice(0, 60)
    .trim();
  if (clean.length === 0 || clean === '.' || clean === '..') return input.fallback;
  if (pathGuard.RESERVED_DEVICE_RE.test(clean)) return `${clean}_doc`;

  return clean;
}

/**
 * 归一化路径比较键（Windows 下转为小写以便精确比对新旧文件路径）。
 * @param {string} targetPath 磁盘绝对路径。
 * @returns {string} 用于去重与比对的归一化路径键。
 */
export function toPathCompareKey(targetPath) {
  const resolved = path.resolve(targetPath);
  if (process.platform === 'win32') return resolved.toLowerCase();

  return resolved;
}

/**
 * 按节点数据生成带 YAML Frontmatter 的 Obsidian 原生 Markdown 全文。
 * @param {import('../../types/Types.ts').ThinkingNodeRecord} node 思考与知识库节点记录。
 * @returns {string} Markdown 文件完整内容。
 */
function buildNodeMarkdown(node) {
  const frontmatter = yaml
    .stringify({
      id: node.id,
      botId: node.botId,
      title: node.title,
      category: node.category,
      nodeType: node.nodeType,
      mandatory: node.mandatory,
      parentId: node.parentId,
      tags: [...node.tags],
      links: [...node.links],
      sourceUrl: node.sourceUrl,
      updatedAt: node.updatedAt,
    })
    .trimEnd();
  let body = '';
  const cleanSummary = node.summary.trim();
  if (cleanSummary.length > 0) {
    body = `${cleanSummary}\n`;
  }
  return `---\n${frontmatter}\n---\n\n${body}`;
}

/**
 * 从 Markdown 文件前导 YAML Frontmatter 提取 `id` 字段（仅读取首段元数据）。
 * @param {string} filePath Markdown 文件绝对路径。
 * @returns {string} 提取出的节点 ID（缺失或解析失败返回空串）。
 */
export function readFrontmatterNodeId(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(raw);
    if (match === null || match[1] === undefined) return '';

    /** @type {unknown} */
    const parsed = yaml.parse(match[1]);
    return recordUtils.readStringField({ record: recordUtils.toPlainObject(parsed), keys: ['id'] });
  } catch {
    return '';
  }
}

/**
 * 递归列出目录内全部 `.md` 文件绝对路径。
 * @param {string} dirPath 目标目录路径。
 * @returns {string[]} `.md` 文件绝对路径列表。
 */
export function collectMarkdownFiles(dirPath) {
  if (!fs.existsSync(dirPath)) return [];

  /** @type {string[]} */
  const out = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectMarkdownFiles(full));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * 自底向上清理知识库目录树中的空子目录（保留停止根路径本身）。
 * @param {{ readonly dirPath: string, readonly stopRoot: string }} input 当前目录与停止根路径。
 */
export function pruneEmptySubdirs(input) {
  if (!fs.existsSync(input.dirPath)) return;

  for (const entry of fs.readdirSync(input.dirPath, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      pruneEmptySubdirs({ dirPath: path.join(input.dirPath, entry.name), stopRoot: input.stopRoot });
    }
  }
  if (toPathCompareKey(input.dirPath) === toPathCompareKey(input.stopRoot)) return;
  if (fs.readdirSync(input.dirPath).length === 0) {
    fs.rmdirSync(input.dirPath);
  }
}

/**
 * 查询全部或指定机器人的思考图节点数组。
 * @param {{ readonly bus: import('../../Bus.ts').Bus, readonly botId?: string }} input 总线与可选机器人 ID。
 * @returns {import('../../types/Types.ts').ThinkingNodeRecord[]} 节点记录列表。
 */
export function queryNodes(input) {
  let cleanBot = '';
  if (typeof input.botId === 'string') {
    cleanBot = input.botId.trim();
  }
  if (cleanBot.length > 0 && cleanBot !== 'all') {
    const rows = input.bus.CallFn({
      from: 'decision', plugin: 'store', fn: 'queryAll',
      args: [{
        sql: 'SELECT * FROM thinking_nodes WHERE bot_id = ? ORDER BY sort_order ASC, created_at ASC',
        params: [cleanBot],
      }],
      reason: '按机器人读取知识库节点同步列表',
    });
    return rows.map((row) => thinkingGraphStore.转换节点行(row));
  }
  const allRows = input.bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'queryAll',
    args: [{ sql: 'SELECT * FROM thinking_nodes ORDER BY bot_id ASC, sort_order ASC, created_at ASC' }],
    reason: '跨机器人读取全量知识库节点列表',
  });
  return allRows.map((row) => thinkingGraphStore.转换节点行(row));
}

/**
 * 计算单个机器人在 `<knowledgeRoot>/<botSlug>/` 下的节点期望磁盘路径映射。
 * @param {{
 *   readonly knowledgeRoot: string,
 *   readonly botId: string,
 *   readonly nodes: readonly import('../../types/Types.ts').ThinkingNodeRecord[],
 * }} input 知识库根目录、机器人 ID 与该机器人全部节点。
 * @returns {{
 *   readonly botDir: string,
 *   readonly entries: ReadonlyArray<{
 *     readonly node: import('../../types/Types.ts').ThinkingNodeRecord,
 *     readonly absPath: string,
 *     readonly markdown: string,
 *   }>,
 * }} 机器人镜像根目录与节点路径内容列表。
 */
export function buildBotVaultPlan(input) {
  const botSlug = sanitizeVaultSlug({ raw: input.botId, fallback: 'default' });
  const botDir = path.resolve(input.knowledgeRoot, botSlug);
  const byId = new Map(input.nodes.map((node) => [node.id, node]));
  /**
   * @type {Array<{
   *   readonly node: import('../../types/Types.ts').ThinkingNodeRecord,
   *   readonly absPath: string,
   *   readonly markdown: string,
   * }>}
   */
  const entries = [];

  for (const node of input.nodes) {
    /** @type {string[]} */
    const ancestorSlugs = [];
    const seen = new Set([node.id]);
    let curParentId = node.parentId;
    while (curParentId.length > 0 && !seen.has(curParentId)) {
      seen.add(curParentId);
      const parentNode = byId.get(curParentId);
      if (parentNode === undefined) {
        break;
      }
      ancestorSlugs.unshift(sanitizeVaultSlug({ raw: parentNode.title, fallback: `dir_${parentNode.id.slice(-6)}` }));
      curParentId = parentNode.parentId;
    }

    const tail6 = node.id.slice(-6);
    const titleSlug = sanitizeVaultSlug({ raw: node.title, fallback: 'untitled' });
    const absPath = path.resolve(botDir, ...ancestorSlugs, `${titleSlug}__${tail6}.md`);
    if (!pathGuard.严格位于目录内({ rootPath: botDir, targetPath: absPath, allowRoot: false })) {
      continue;
    }
    entries.push({ node, absPath, markdown: buildNodeMarkdown(node) });
  }
  return { botDir, entries };
}

/**
 * 将节点 Markdown 写入磁盘（内容完全一致时跳过写盘）。
 * @param {{ readonly absPath: string, readonly markdown: string }} input 目标文件与全文。
 * @returns {boolean} 实际执行写盘返回 true，跳过返回 false。
 */
export function writeVaultFileIfChanged(input) {
  fs.mkdirSync(path.dirname(input.absPath), { recursive: true });
  if (fs.existsSync(input.absPath)) {
    const existing = fs.readFileSync(input.absPath, 'utf8');
    if (existing === input.markdown) return false;
  }
  fs.writeFileSync(input.absPath, input.markdown, 'utf8');
  return true;
}

/**
 * 查询知识库文档列表（支持跨机器人、parentId、category、tag 与关键词过滤）。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly query?: import('../../types/Types.ts').KnowledgeListQuery,
 * }} input 总线与查询过滤参数。
 * @returns {import('../../types/Types.ts').KnowledgeListResult} 筛选结果与当前分类/标签集合。
 */
export function listKnowledgeDocs(input) {
  const query = input.query ?? {};
  const scopedNodes = queryNodes({ bus: input.bus, botId: query.botId });
  const catSet = new Set();
  const tagSet = new Set();
  for (const node of scopedNodes) {
    if (node.category.length > 0) catSet.add(node.category);
    for (const tag of node.tags) tagSet.add(tag);
  }

  let qLower = '';
  if (typeof query.q === 'string' && query.q.trim().length > 0) {
    qLower = query.q.trim().toLowerCase();
  }
  let catFilter = '';
  if (typeof query.category === 'string' && query.category.trim().length > 0) {
    catFilter = query.category.trim().toLowerCase();
  }
  let tagFilter = '';
  if (typeof query.tag === 'string' && query.tag.trim().length > 0) {
    tagFilter = query.tag.trim().toLowerCase();
  }

  const items = scopedNodes.filter((node) => {
    if (query.parentId !== undefined && node.parentId !== query.parentId.trim()) return false;
    if (catFilter.length > 0 && node.category.toLowerCase() !== catFilter) return false;
    if (tagFilter.length > 0 && !node.tags.some((t) => t.toLowerCase() === tagFilter)) return false;
    if (qLower.length > 0) {
      const haystack = `${node.title}\n${node.summary}\n${node.category}\n${node.tags.join(' ')}\n${node.sourceUrl}`
        .toLowerCase();
      if (!haystack.includes(qLower)) return false;
    }
    return true;
  });
  return {
    count: items.length,
    vaultRelDir: VAULT_REL_DIR,
    categories: [...catSet].sort(),
    tags: [...tagSet].sort(),
    items,
  };
}

/**
 * 读取单条知识文档详情及直属下级子文档列表。
 * @param {{ readonly bus: import('../../Bus.ts').Bus, readonly id: string }} input 总线与文档 ID。
 * @returns {import('../../types/Types.ts').KnowledgeDocDetail | undefined} 文档详情与子节点，不存在返回 undefined。
 */
export function getKnowledgeDoc(input) {
  const cleanId = input.id.trim();
  if (cleanId.length === 0) return undefined;

  const row = input.bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'queryOne',
    args: [{ sql: 'SELECT * FROM thinking_nodes WHERE id = ?', params: [cleanId] }],
    reason: '读取单个知识库文档详情',
  });
  if (row === undefined) return undefined;

  const item = thinkingGraphStore.转换节点行(row);
  const childRows = input.bus.CallFn({
    from: 'decision', plugin: 'store', fn: 'queryAll',
    args: [{
      sql: 'SELECT * FROM thinking_nodes WHERE bot_id = ? AND parent_id = ? ORDER BY sort_order ASC, created_at ASC',
      params: [item.botId, item.id],
    }],
    reason: '读取知识库文档的直属下级子文档列表',
  });
  return { item, children: childRows.map((c) => thinkingGraphStore.转换节点行(c)) };
}
