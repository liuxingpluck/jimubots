// @ts-check
/**
 * 积木 AI 层次化知识库与原生 Obsidian Markdown 文件夹双向镜像同步模块（归属 decision 插件目录）：
 * 1. 核心职责：将 thinking_nodes 全量或单节点实时镜像为 `<dataDir>/knowledge/<botId>/<ancestor>/<title>__<tail6>.md`，
 *    并在重命名、移动父级或级联删除时自动清理陈旧 `.md` 文件及空目录；
 * 2. 安全脱敏：提供 redactSecrets 擦除 sk-* / Bearer / app_secret / api_key / cli_* 等凭据，供批量导入复用；
 * 3. 核心导出：redactSecrets / syncAllNodesToVault / syncSingleNodeToVault / removeNodeFilesFromVault /
 *    batchImportKnowledgeNodes / upsertKnowledgeDoc（查询细节见 KnowledgeVaultFsHelper.js）。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as vaultFs from './KnowledgeVaultFsHelper.js';
import * as extHelper from './ThinkingGraphExtHelper.js';
import * as thinkingGraphStore from './ThinkingGraphStore.js';

/** 匹配外部应用 ID（如飞书 `cli_...`）凭据前缀的脱敏正则。 */
const CLI_SECRET_RE = /\bcli_[A-Za-z0-9]{8,}\b/gu;

/** 匹配常见 `api-key` / `app-secret` 键值对的脱敏补充正则。 */
const HYPHEN_SECRET_KV_RE = /((?:app[-_]?secret|api[-_]?key)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}\]\r\n]+)/giu;

/**
 * 统一擦除文本中的 API 密钥、Bearer 令牌、app_secret、api_key 与 cli_* 敏感凭据。
 * 调用方：由本文件 batchImportKnowledgeNodes 及离线探针调用。
 * @param {string} text 待脱敏原始文本。
 * @returns {string} 脱敏后的安全文本。
 */
export function redactSecrets(text) {
  if (typeof text !== 'string' || text.length === 0) return '';

  return recordUtils
    .scrubSecretText({ text })
    .replace(HYPHEN_SECRET_KV_RE, '$1***')
    .replace(CLI_SECRET_RE, 'cli_***');
}

/**
 * 收集受指定节点及其所有下级子孙影响的节点 ID 集合（防止父标题重命名后子文件路径脱节）。
 * @param {{
 *   readonly rootId: string,
 *   readonly nodes: readonly import('../../types/Types.ts').ThinkingNodeRecord[],
 * }} input 起始节点 ID 与同机器人全量节点列表。
 * @returns {Set<string>} 受影响节点 ID 集合。
 */
function collectAffectedSubtreeIds(input) {
  /** @type {Map<string, string[]>} */
  const childrenMap = new Map();
  for (const item of input.nodes) {
    if (item.parentId.length === 0) {
      continue;
    }
    let kids = childrenMap.get(item.parentId);
    if (kids === undefined) {
      kids = [];
      childrenMap.set(item.parentId, kids);
    }
    kids.push(item.id);
  }
  const affectedIds = new Set([input.rootId]);
  const queue = [input.rootId];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur === undefined) {
      continue;
    }
    const kids = childrenMap.get(cur);
    if (kids === undefined) {
      continue;
    }
    for (const kid of kids) {
      if (!affectedIds.has(kid)) {
        affectedIds.add(kid);
        queue.push(kid);
      }
    }
  }
  return affectedIds;
}

/**
 * 全量同步指定机器人（或全量机器人）的 `thinking_nodes` 至原生 Obsidian 文件夹，并清除陈旧 `.md`。
 * 调用方：由 Decision.syncKnowledgeDiskVault 及本文件 batchImportKnowledgeNodes 调用。
 * @param {{ readonly bus: import('../../Bus.ts').Bus, readonly botId?: string }} input 总线与可选机器人 ID。
 * @returns {import('../../types/Types.ts').KnowledgeSyncVaultResult} 同步回执摘要。
 */
export function syncAllNodesToVault(input) {
  const knowledgeRoot = input.bus.CallFn({
    from: 'decision', plugin: 'resources', fn: 'getRuntimeDir', args: ['knowledge'],
    reason: '获取或创建 knowledge 原生 Obsidian 知识库根目录',
  });
  let targetScope = 'all';
  if (typeof input.botId === 'string' && input.botId.trim().length > 0 && input.botId.trim() !== 'all') {
    targetScope = input.botId.trim();
  }

  const nodes = vaultFs.queryNodes({ bus: input.bus, botId: targetScope });
  /** @type {Map<string, import('../../types/Types.ts').ThinkingNodeRecord[]>} */
  const grouped = new Map();
  for (const node of nodes) {
    let list = grouped.get(node.botId);
    if (list === undefined) {
      list = [];
      grouped.set(node.botId, list);
    }
    list.push(node);
  }
  if (targetScope !== 'all' && !grouped.has(targetScope)) {
    grouped.set(targetScope, []);
  }
  if (targetScope === 'all' && fs.existsSync(knowledgeRoot)) {
    for (const dirEntry of fs.readdirSync(knowledgeRoot, { withFileTypes: true })) {
      if (dirEntry.isDirectory() && !grouped.has(dirEntry.name)) {
        grouped.set(dirEntry.name, []);
      }
    }
  }

  let writtenFiles = 0;
  let removedFiles = 0;
  for (const [botId, botNodes] of grouped.entries()) {
    const plan = vaultFs.buildBotVaultPlan({ knowledgeRoot, botId, nodes: botNodes });
    const expectedMap = new Map(plan.entries.map((item) => [vaultFs.toPathCompareKey(item.absPath), item]));
    for (const existingFile of vaultFs.collectMarkdownFiles(plan.botDir)) {
      if (expectedMap.has(vaultFs.toPathCompareKey(existingFile))) {
        continue;
      }
      const isManaged =
        vaultFs.VAULT_NODE_FILE_RE.test(path.basename(existingFile))
        || vaultFs.readFrontmatterNodeId(existingFile).length > 0;
      if (isManaged) {
        fs.unlinkSync(existingFile);
        removedFiles += 1;
      }
    }
    for (const item of plan.entries) {
      if (vaultFs.writeVaultFileIfChanged({ absPath: item.absPath, markdown: item.markdown })) {
        writtenFiles += 1;
      }
    }
    vaultFs.pruneEmptySubdirs({ dirPath: plan.botDir, stopRoot: knowledgeRoot });
  }
  return { ok: true, botId: targetScope, vaultRelDir: vaultFs.VAULT_REL_DIR, writtenFiles, removedFiles };
}

/**
 * 同步单个新建/更新节点及其受影响子孙节点的原生 `.md` 镜像，并清除重命名或移动产生的旧 `.md` 文件。
 * 调用方：由 Decision.upsertThinkingNode 与 ThinkingGraphTools.js 在节点写盘后调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly node: import('../../types/Types.ts').ThinkingNodeRecord,
 * }} input 总线与节点记录。
 */
export function syncSingleNodeToVault(input) {
  const knowledgeRoot = input.bus.CallFn({
    from: 'decision', plugin: 'resources', fn: 'getRuntimeDir', args: ['knowledge'],
    reason: '同步单个思考与知识节点至 Obsidian 原生 Markdown 仓库',
  });
  const allBotNodes = vaultFs.queryNodes({ bus: input.bus, botId: input.node.botId });
  const affectedIds = collectAffectedSubtreeIds({ rootId: input.node.id, nodes: allBotNodes });
  const plan = vaultFs.buildBotVaultPlan({ knowledgeRoot, botId: input.node.botId, nodes: allBotNodes });

  /** @type {Map<string, typeof plan.entries[number]>} */
  const expectedAffected = new Map();
  /** @type {Set<string>} */
  const affectedTails = new Set();
  for (const item of plan.entries) {
    if (affectedIds.has(item.node.id)) {
      expectedAffected.set(vaultFs.toPathCompareKey(item.absPath), item);
      affectedTails.add(item.node.id.slice(-6));
    }
  }
  for (const existingFile of vaultFs.collectMarkdownFiles(plan.botDir)) {
    if (expectedAffected.has(vaultFs.toPathCompareKey(existingFile))) {
      continue;
    }
    const tailMatch = vaultFs.VAULT_NODE_FILE_RE.exec(path.basename(existingFile));
    const matchedTail = tailMatch !== null && tailMatch[1] !== undefined && affectedTails.has(tailMatch[1]);
    const fmId = vaultFs.readFrontmatterNodeId(existingFile);
    if (affectedIds.has(fmId) || (matchedTail && (fmId.length === 0 || affectedIds.has(fmId)))) {
      fs.unlinkSync(existingFile);
    }
  }
  for (const item of expectedAffected.values()) {
    vaultFs.writeVaultFileIfChanged({ absPath: item.absPath, markdown: item.markdown });
  }
  vaultFs.pruneEmptySubdirs({ dirPath: plan.botDir, stopRoot: knowledgeRoot });
}

/**
 * 级联删除节点后清理磁盘 `<dataDir>/knowledge/<botId>/` 中对应的 Markdown 文件及空目录。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly botId: string,
 *   readonly nodeIds: readonly string[],
 * }} input 总线、机器人 ID 与已删节点清单。
 */
export function removeNodeFilesFromVault(input) {
  if (input.botId.trim().length === 0 || input.nodeIds.length === 0) return;

  const knowledgeRoot = input.bus.CallFn({
    from: 'decision', plugin: 'resources', fn: 'getRuntimeDir', args: ['knowledge'],
    reason: '清理已删除知识节点对应的 Obsidian Markdown 文件',
  });
  const botDir = path.resolve(knowledgeRoot, vaultFs.sanitizeVaultSlug({ raw: input.botId, fallback: 'default' }));
  const idSet = new Set(input.nodeIds);
  const tailSet = new Set(input.nodeIds.map((id) => id.slice(-6)));
  for (const existingFile of vaultFs.collectMarkdownFiles(botDir)) {
    const tailMatch = vaultFs.VAULT_NODE_FILE_RE.exec(path.basename(existingFile));
    const matchedTail = tailMatch !== null && tailMatch[1] !== undefined && tailSet.has(tailMatch[1]);
    const fmId = vaultFs.readFrontmatterNodeId(existingFile);
    if (idSet.has(fmId) || (matchedTail && (fmId.length === 0 || idSet.has(fmId)))) {
      fs.unlinkSync(existingFile);
    }
  }
  vaultFs.pruneEmptySubdirs({ dirPath: botDir, stopRoot: knowledgeRoot });
}

/**
 * 创建或更新单条知识库文档（兼容 content 正文别名并同步原生 Obsidian Markdown）。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly data: import('../../types/Types.ts').UpsertKnowledgeDocInput,
 * }} input 总线与知识库文档写入参数。
 * @returns {import('../../types/Types.ts').ThinkingNodeRecord} 保存后的节点记录。
 */
export function upsertKnowledgeDoc(input) {
  const data = input.data;
  let botId = data.botId.trim();
  if (botId.length === 0) botId = vaultFs.DEFAULT_KB_BOT_ID;
  let summary = data.summary;
  if (summary === undefined && typeof data.content === 'string') {
    summary = data.content;
  }
  let nodeType = data.nodeType;
  if (nodeType === undefined && (data.id === undefined || data.id.trim().length === 0)) {
    nodeType = 'knowledge';
  }
  const saved = thinkingGraphStore.保存思考节点({
    bus: input.bus,
    data: { ...data, botId, summary, nodeType },
  });
  syncSingleNodeToVault({ bus: input.bus, node: saved });
  return saved;
}

/**
 * 批量幂等导入树形知识文档（按 `(botId, parentId, title)` 幂等匹配，自动脱敏凭据并全量镜像到原生 `.md` 仓库）。
 * 调用方：由 Decision.batchImportKnowledge 与 KnowledgeApiRoutes.js（POST /api/kb/import）调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly input: import('../../types/Types.ts').KnowledgeBatchImportInput,
 * }} params 总线与批量导入入参。
 * @returns {import('../../types/Types.ts').KnowledgeBatchImportResult} 批量导入统计与结果清单。
 */
export function batchImportKnowledgeNodes(params) {
  let botId = vaultFs.DEFAULT_KB_BOT_ID;
  if (typeof params.input.botId === 'string' && params.input.botId.trim().length > 0) {
    botId = params.input.botId.trim();
  }
  let actor = 'kb-import';
  if (typeof params.input.actor === 'string' && params.input.actor.trim().length > 0) {
    actor = params.input.actor.trim();
  }

  const existingNodes = vaultFs.queryNodes({ bus: params.bus, botId });
  /** @type {Map<string, import('../../types/Types.ts').ThinkingNodeRecord>} */
  const byParentAndTitle = new Map();
  /** @type {Map<string, import('../../types/Types.ts').ThinkingNodeRecord>} */
  const byTitle = new Map();
  for (const node of existingNodes) {
    byParentAndTitle.set(`${node.parentId}\0${node.title}`, node);
    if (!byTitle.has(node.title)) {
      byTitle.set(node.title, node);
    }
  }

  let created = 0;
  let updated = 0;
  /** @type {import('../../types/Types.ts').ThinkingNodeRecord[]} */
  const importedItems = [];

  /**
   * 递归导入单层知识条目列表。
   * @param {{
   *   readonly list: readonly import('../../types/Types.ts').KnowledgeBatchImportItem[],
   *   readonly fallbackParentId: string,
   * }} step 当前层条目列表与父节点 ID。
   */
  const importLayer = (step) => {
    for (const rawItem of step.list) {
      if (!recordUtils.isPlainObject(rawItem) || typeof rawItem.title !== 'string') {
        continue;
      }
      const cleanTitle = redactSecrets(rawItem.title).trim().slice(0, extHelper.TITLE_MAX_CHARS);
      if (cleanTitle.length === 0) {
        continue;
      }

      let resolvedParentId = step.fallbackParentId;
      if (typeof rawItem.parentId === 'string' && rawItem.parentId.trim().length > 0) {
        resolvedParentId = rawItem.parentId.trim();
      }
      if (
        (typeof rawItem.parentId !== 'string' || rawItem.parentId.trim().length === 0)
        && typeof rawItem.parentTitle === 'string'
        && rawItem.parentTitle.trim().length > 0
      ) {
        const cleanParentTitle = redactSecrets(rawItem.parentTitle).trim().slice(0, extHelper.TITLE_MAX_CHARS);
        const matchedParent = byTitle.get(cleanParentTitle);
        if (matchedParent !== undefined) {
          resolvedParentId = matchedParent.id;
        }
      }

      const existing = byParentAndTitle.get(`${resolvedParentId}\0${cleanTitle}`);
      let rawBody = '';
      if (typeof rawItem.content === 'string') rawBody = rawItem.content;
      if (typeof rawItem.content !== 'string' && typeof rawItem.summary === 'string') rawBody = rawItem.summary;
      const cleanSummary = redactSecrets(rawBody);
      let cleanSourceUrl = '';
      if (typeof rawItem.sourceUrl === 'string') cleanSourceUrl = redactSecrets(rawItem.sourceUrl).trim();
      let cleanTags;
      if (Array.isArray(rawItem.tags)) {
        cleanTags = rawItem.tags
          .filter((tag) => typeof tag === 'string')
          .map((tag) => redactSecrets(tag).trim())
          .filter((tag) => tag.length > 0);
      }

      let resolvedNodeType = rawItem.nodeType;
      if (resolvedNodeType === undefined && existing === undefined) resolvedNodeType = 'knowledge';

      const saved = thinkingGraphStore.保存思考节点({
        bus: params.bus,
        data: {
          id: existing?.id, botId, parentId: resolvedParentId, nodeType: resolvedNodeType,
          category: rawItem.category, title: cleanTitle, summary: cleanSummary, mandatory: rawItem.mandatory,
          sortOrder: rawItem.sortOrder, tags: cleanTags, links: rawItem.links, sourceUrl: cleanSourceUrl, actor,
        },
      });
      if (existing !== undefined) updated += 1;
      if (existing === undefined) created += 1;
      byParentAndTitle.set(`${saved.parentId}\0${saved.title}`, saved);
      byTitle.set(saved.title, saved);
      importedItems.push(saved);

      if (Array.isArray(rawItem.children) && rawItem.children.length > 0) {
        importLayer({ list: rawItem.children, fallbackParentId: saved.id });
      }
    }
  };

  importLayer({ list: params.input.items, fallbackParentId: '' });
  const syncRes = syncAllNodesToVault({ bus: params.bus, botId });
  return {
    ok: true, botId, created, updated,
    total: importedItems.length, syncedFiles: syncRes.writtenFiles, items: importedItems,
  };
}
