// @ts-check
/**
 * 积木 AI VGR 本地记忆库只读 SQLite 查询辅助（归属 ch_web_api 插件目录）：
 * 1. 核心职责：以 bun:sqlite 只读模式（readonly: true）打开独立的 VGR memory.db，
 *    查询最近入库文档片段摘要（/vgr/api/docs）与知识图谱实体/关系（/vgr/api/graph）；
 * 2. 安全边界：数据库缺失或表尚未初始化时优雅返回空数组不报错，且绝不向任何返回值或异常暴露宿主机路径。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as sqlite from 'bun:sqlite';
import * as recordUtils from '../../utils/RecordUtils.js';

/** 文档预览摘要保留的最大字符长度。 */
const DOC_PREVIEW_MAX_CHARS = 160;

/**
 * 从配置快照解析 VGR SQLite 数据库（memory.db）磁盘路径（不暴露给外部接口）。
 * 调用方：由 src/plugins/ch_web_api/VgrRoutes.js（GET /vgr/api/docs 与 /vgr/api/graph）调用。
 * 建议英文：resolveVgrDbPath
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} input 强类型总线门面句柄。
 * @returns {string} 存在且可读的 memory.db 路径；未配置或文件不存在时返回空串。
 */
export function resolveVgrDbPath(input) {
  const config = input.bus.ReadVal({
    from: 'ch_web_api',
    plugin: 'resources',
    key: 'config',
    reason: '读取配置快照解析 VGR 数据目录位置',
  });
  const vgrObj = recordUtils.toPlainObject(config.raw.vgr);
  const rawDataDir = recordUtils.readStringField({ record: vgrObj, keys: ['data_dir', 'dataDir'] });
  if (rawDataDir.length === 0) return '';

  let baseDir = rawDataDir;                                                    // 解析后的 VGR 数据根目录
  if (!path.isAbsolute(rawDataDir)) {
    const dataRoot = input.bus.ReadVal({
      from: 'ch_web_api', plugin: 'resources', key: 'root', reason: '解析相对 VGR 数据目录路径',
    });
    baseDir = path.resolve(dataRoot, rawDataDir);
  }
  for (const candidate of [path.join(baseDir, 'data', 'memory', 'memory.db'), path.join(baseDir, 'memory.db')]) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {
      continue;
    }
  }
  return '';
}

/**
 * 从 SQLite 行对象安全读取字符串列值。
 * @param {{ readonly row: Record<string, unknown>, readonly key: string }} input 行对象与列键名。
 * @returns {string} 字符串列值（空或非字符串回退空串）。
 */
function readColText(input) {
  const val = input.row[input.key];
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'bigint') return String(val);

  return '';
}

/**
 * 从 SQLite 行对象安全读取整数或有限数值列值。
 * @param {{ readonly row: Record<string, unknown>, readonly key: string }} input 行对象与列键名。
 * @returns {number} 有限数值（缺失或非法回退 0）。
 */
function readColNumber(input) {
  const val = input.row[input.key];
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'bigint') return Number(val);

  return 0;
}

/**
 * 查询只读 SQLite 数据库并返回全部行记录，自动确保语句 finalize。
 * @param {{
 *   readonly db: import('bun:sqlite').Database,
 *   readonly sql: string,
 *   readonly params: readonly import('bun:sqlite').SQLQueryBindings[],
 * }} input 只读数据库连接、SQL 文本与绑定参数数组。
 * @returns {Array<Record<string, unknown>>} 普通键值对象数组。
 */
function runReadonlyQuery(input) {
  const stmt = input.db.prepare(input.sql);
  try {
    return stmt.all(...input.params).map((rawRow) => recordUtils.toPlainObject(rawRow));
  } finally {
    stmt.finalize();
  }
}

/**
 * 检查只读 SQLite 库中指定物理表名列表是否全部存在。
 * @param {{ readonly db: import('bun:sqlite').Database, readonly tableNames: readonly string[] }} input 入参。
 * @returns {boolean} 全部存在返回 true。
 */
function hasAllTables(input) {
  const rows = runReadonlyQuery({
    db: input.db, sql: "SELECT name FROM sqlite_master WHERE type = 'table'", params: [],
  });
  /** @type {Set<string>} */
  const existing = new Set();
  for (const row of rows) {
    const name = readColText({ row, key: 'name' });
    if (name.length > 0) existing.add(name);
  }
  return input.tableNames.every((name) => existing.has(name));
}

/**
 * 只读查询最近入库的 VGR 文档片段摘要清单（库文件或 docs 表不存在时返回空数组不报错）。
 * 调用方：由 src/plugins/ch_web_api/VgrRoutes.js（GET /vgr/api/docs）调用。
 * 建议英文：queryVgrDocs
 * @param {{
 *   readonly dbPath: string,
 *   readonly limit: number,
 *   readonly customer: string,
 *   readonly scope: string,
 * }} input 数据库路径、返回上限、可选客户命名空间过滤与可选范围过滤。
 * @returns {{
 *   readonly items: Array<{
 *     readonly id: number, readonly source: string, readonly scope: string,
 *     readonly bot: string, readonly customer: string, readonly title: string,
 *     readonly preview: string, readonly at: number, readonly graph: number, readonly hasVec: boolean,
 *   }>,
 * }} 文档片段摘要列表包装对象。
 */
export function queryVgrDocs(input) {
  if (input.dbPath.length === 0 || !fs.existsSync(input.dbPath)) return { items: [] };

  //==========================================================
  //  1. 以 readonly 只读模式打开 VGR memory.db 并检查 docs 表
  //==========================================================
  const db = new sqlite.Database(input.dbPath, { readonly: true });
  try {
    if (!hasAllTables({ db, tableNames: ['docs'] })) return { items: [] };

    //==========================================================
    //  2. 按可选 customer / scope 组装参数化过滤查询并裁剪预览文本
    //==========================================================
    /** 参数化 WHERE 条件片段 @type {string[]} */
    const conditions = [];
    /** 绑定参数数组 @type {Array<import('bun:sqlite').SQLQueryBindings>} */
    const params = [];
    if (input.customer.length > 0) {
      conditions.push('customer = ?');
      params.push(input.customer);
    }
    if (input.scope === 'knowledge' || input.scope === 'history') {
      conditions.push('scope = ?');
      params.push(input.scope);
    }
    let whereSql = '';                                                         // 拼接后的可选 WHERE 子句
    if (conditions.length > 0) whereSql = `WHERE ${conditions.join(' AND ')}`;
    params.push(input.limit);

    const sql = [
      'SELECT id, source, scope, bot, customer, title, substr(text, 1, 240) AS preview_raw,',
      '  at, graph, CASE WHEN vec IS NOT NULL THEN 1 ELSE 0 END AS has_vec',
      `FROM docs ${whereSql} ORDER BY at DESC, id DESC LIMIT ?`,
    ].join(' ');
    const items = runReadonlyQuery({ db, sql, params }).map((row) => ({
      id: readColNumber({ row, key: 'id' }),
      source: readColText({ row, key: 'source' }),
      scope: readColText({ row, key: 'scope' }),
      bot: readColText({ row, key: 'bot' }),
      customer: readColText({ row, key: 'customer' }),
      title: readColText({ row, key: 'title' }),
      preview: recordUtils.clipSingleLine({
        text: readColText({ row, key: 'preview_raw' }),
        maxChars: DOC_PREVIEW_MAX_CHARS,
      }),
      at: readColNumber({ row, key: 'at' }),
      graph: readColNumber({ row, key: 'graph' }),
      hasVec: readColNumber({ row, key: 'has_vec' }) === 1,
    }));
    return { items };
  } finally {
    db.close();
  }
}

/**
 * 累加图谱节点的无向关联边度数统计。
 * @param {{ readonly map: Map<number, number>, readonly nodeId: number }} input 度数映射表与节点 ID。
 */
function bumpDegree(input) {
  const prev = input.map.get(input.nodeId);
  if (prev !== undefined) {
    input.map.set(input.nodeId, prev + 1);
    return;
  }
  input.map.set(input.nodeId, 1);
}

/**
 * 只读读取 VGR 知识图谱实体节点与关系三元组（库文件或图谱表不存在时返回空集合不报错）。
 * 调用方：由 src/plugins/ch_web_api/VgrRoutes.js（GET /vgr/api/graph）调用。
 * 建议英文：queryVgrGraph
 * @param {{ readonly dbPath: string, readonly space: string, readonly limit: number }} input 入参。
 * @returns {{
 *   readonly spaces: string[],
 *   readonly nodes: Array<{
 *     readonly id: number, readonly name: string, readonly space: string, readonly degree: number,
 *   }>,
 *   readonly edges: Array<{
 *     readonly id: number, readonly source: number, readonly target: number,
 *     readonly label: string, readonly space: string,
 *   }>,
 * }} 图谱空间清单、节点数组与关系边数组。
 */
export function queryVgrGraph(input) {
  if (input.dbPath.length === 0 || !fs.existsSync(input.dbPath)) {
    return { spaces: [], nodes: [], edges: [] };
  }

  //==========================================================
  //  1. 以 readonly 模式打开库并读取去重空间清单
  //==========================================================
  const db = new sqlite.Database(input.dbPath, { readonly: true });
  try {
    if (!hasAllTables({ db, tableNames: ['entities', 'relations'] })) {
      return { spaces: [], nodes: [], edges: [] };
    }
    const spaceRows = runReadonlyQuery({
      db, sql: 'SELECT space FROM entities UNION SELECT space FROM relations ORDER BY space ASC', params: [],
    });
    /** @type {string[]} */
    const spaces = [];
    for (const row of spaceRows) {
      const sp = readColText({ row, key: 'space' });
      if (sp.length > 0) spaces.push(sp);
    }

    //==========================================================
    //  2. 读取关系三元组与实体索引并计算节点度数
    //==========================================================
    let spaceFilterSql = '';                                                   // 可选空间过滤 WHERE 子句
    /** @type {Array<import('bun:sqlite').SQLQueryBindings>} */
    const spaceParams = [];
    if (input.space.length > 0) {
      spaceFilterSql = 'WHERE space = ?';
      spaceParams.push(input.space);
    }
    const relSql = `SELECT id, space, text, subj, obj FROM relations ${spaceFilterSql} ORDER BY id DESC LIMIT ?`;
    const relRows = runReadonlyQuery({ db, sql: relSql, params: [...spaceParams, input.limit] });
    const entSql = `SELECT id, space, name FROM entities ${spaceFilterSql} ORDER BY id DESC`;
    const entRows = runReadonlyQuery({ db, sql: entSql, params: spaceParams });

    /** @type {Map<number, { id: number, name: string, space: string }>} */
    const entityById = new Map();
    for (const row of entRows) {
      const id = readColNumber({ row, key: 'id' });
      entityById.set(id, { id, name: readColText({ row, key: 'name' }), space: readColText({ row, key: 'space' }) });
    }

    /** @type {Array<{ id: number, source: number, target: number, label: string, space: string }>} */
    const edges = [];
    /** @type {Map<number, number>} */
    const degreeMap = new Map();
    for (const row of relRows) {
      const source = readColNumber({ row, key: 'subj' });
      const target = readColNumber({ row, key: 'obj' });
      if (!entityById.has(source) || !entityById.has(target)) {
        continue;
      }
      edges.push({
        id: readColNumber({ row, key: 'id' }),
        source,
        target,
        label: readColText({ row, key: 'text' }),
        space: readColText({ row, key: 'space' }),
      });
      bumpDegree({ map: degreeMap, nodeId: source });
      bumpDegree({ map: degreeMap, nodeId: target });
    }

    //==========================================================
    //  3. 聚合连边涉及节点与孤立节点并按度数降序输出
    //==========================================================
    /** @type {Set<number>} */
    const pickedIds = new Set();
    for (const edge of edges) {
      pickedIds.add(edge.source);
      pickedIds.add(edge.target);
    }
    for (const entityId of entityById.keys()) {
      if (pickedIds.size >= input.limit) {
        break;
      }
      pickedIds.add(entityId);
    }
    /** @type {Array<{ id: number, name: string, space: string, degree: number }>} */
    const nodes = [];
    for (const id of pickedIds) {
      const info = entityById.get(id);
      if (info === undefined) {
        continue;
      }
      const deg = degreeMap.get(id);
      let degree = 0;                                                          // 节点在当前子图中的度数
      if (deg !== undefined) degree = deg;
      nodes.push({ id: info.id, name: info.name, space: info.space, degree });
    }
    nodes.sort((a, b) => {
      if (b.degree !== a.degree) return b.degree - a.degree;

      return b.id - a.id;
    });
    return { spaces, nodes, edges };
  } finally {
    db.close();
  }
}
