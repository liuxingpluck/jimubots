// @ts-check
/**
 * 积木 AI 机器人配置校验、无损 YAML 写回与内存兜底同步工具（归属 src/utils/）：
 * 1. 核心职责：严格校验 Bot 局部更新补丁（workspace 安全段、webhook URL 协议、非空名称），
 *    基于 yaml.parseDocument 无损写回 config.yaml（完整保留注释、供应商密钥与其他段落）并原子替换落盘；
 * 2. 测试兼容：在纯内存内联 YAML 测试模式（无磁盘 config.yaml）时提供无损内存配置快照同步；
 * 3. 核心导出：创建带状态码错误 / 校验与规整Bot补丁 / 无损写回BotYaml / 原子写入文件 / 内存更新配置快照。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'yaml';
import * as pathGuard from './PathGuard.js';
import * as recordUtils from './RecordUtils.js';

/** 机器人配置允许写回的局部更新键集合。 */
const UPDATABLE_PATCH_KEYS = ['name', 'model', 'workspace', 'systemPrompt', 'relayWorker', 'webhooks'];

/** 外置中继节点在 YAML 中可能采用的兼容别名列表。 */
const RELAY_YAML_KEYS = ['relay_worker', 'relayWorker', 'external_worker', 'externalWorker'];

/**
 * 构造携带明确 HTTP 状态码（400/404）的业务校验错误对象。
 * 调用方：由 src/Resources.js（updateBotConfig）及本文件校验函数调用。
 * @param {{ readonly statusCode: number, readonly message: string }} input HTTP 状态码与安全错误说明。
 * @returns {Error & { statusCode: number }} 附带 statusCode 的错误实例。
 */
export function 创建带状态码错误(input) {
  const err = /** @type {Error & { statusCode: number }} */ (new Error(input.message));
  err.statusCode = input.statusCode;
  return err;
}

/**
 * 校验并规整单个 Webhook 配置列表（要求每项 name 非空且 url 合法以 http:// 或 https:// 开头）。
 * @param {unknown} rawWebhooks 原始 webhooks 入参值。
 * @returns {import('../types/Types.ts').BotWebhookConfig[]} 规整后的只读 Webhook 配置数组。
 */
function validateWebhooksList(rawWebhooks) {
  if (!Array.isArray(rawWebhooks)) {
    throw 创建带状态码错误({ statusCode: 400, message: '参数 webhooks 必须为数组' });
  }

  /** 校验并规整后的 Webhook 列表 @type {import('../types/Types.ts').BotWebhookConfig[]} */
  const cleanList = [];
  /** 经类型守卫收敛后的只读 Webhook 条目数组 @type {readonly unknown[]} */
  const webhookEntries = rawWebhooks;
  for (let index = 0; index < webhookEntries.length; index += 1) {
    const rawItem = webhookEntries[index];
    if (!recordUtils.isPlainObject(rawItem)) {
      throw 创建带状态码错误({ statusCode: 400, message: `webhooks[${String(index)}] 必须为对象` });
    }
    if (typeof rawItem.name !== 'string' || rawItem.name.trim().length === 0) {
      throw 创建带状态码错误({ statusCode: 400, message: `webhooks[${String(index)}].name 不能为空` });
    }
    if (typeof rawItem.url !== 'string') {
      throw 创建带状态码错误({ statusCode: 400, message: `webhooks[${String(index)}].url 必须为字符串` });
    }
    const cleanUrl = rawItem.url.trim();                                       // 裁剪空白后的 Webhook 地址
    const lowerUrl = cleanUrl.toLowerCase();
    if (!lowerUrl.startsWith('http://') && !lowerUrl.startsWith('https://')) {
      throw 创建带状态码错误({
        statusCode: 400,
        message: `webhooks[${String(index)}].url 必须以 http:// 或 https:// 开头`,
      });
    }
    try {
      const parsedUrl = new URL(cleanUrl);
      if (parsedUrl.hostname.length === 0) {
        throw new Error('missing_host');
      }
    } catch {
      throw 创建带状态码错误({
        statusCode: 400,
        message: `webhooks[${String(index)}].url 不是合法的 HTTP(S) URL`,
      });
    }

    let enabled = true;                                                        // Webhook 默认启用状态
    if (rawItem.enabled !== undefined) {
      if (typeof rawItem.enabled !== 'boolean') {
        throw 创建带状态码错误({ statusCode: 400, message: `webhooks[${String(index)}].enabled 必须为布尔值` });
      }
      enabled = rawItem.enabled;
    }

    let cleanId = '';                                                          // 规整后的 Webhook 唯一标识
    if (rawItem.id !== undefined) {
      if (typeof rawItem.id !== 'string') {
        throw 创建带状态码错误({ statusCode: 400, message: `webhooks[${String(index)}].id 必须为字符串` });
      }
      cleanId = rawItem.id.trim();
    }
    if (cleanId.length === 0) {
      cleanId = `wh_${recordUtils.generateId20()}`;
    }

    cleanList.push({
      id: cleanId,
      name: rawItem.name.trim(),
      url: cleanUrl,
      enabled,
    });
  }
  return cleanList;
}

/**
 * 校验并规整 Bot 局部更新补丁，返回合并后的新 BotConfig 与规范化补丁对象。
 * 调用方：由 src/Resources.js 的 Resources.updateBotConfig 调用。
 * @param {{
 *   readonly existingBot: import('../types/Types.ts').BotConfig,
 *   readonly patch: unknown,
 * }} input 当前机器人配置与待校验补丁对象。
 * @returns {{
 *   readonly nextBot: import('../types/Types.ts').BotConfig,
 *   readonly normalizedPatch: import('../types/Types.ts').BotConfigPatch,
 * }} 更新后的完整机器人配置与规范化局部补丁。
 */
export function 校验与规整Bot补丁(input) {

  //==========================================================
  //  1. 检查补丁对象合法性与至少包含一个可更新字段
  //==========================================================
  if (!recordUtils.isPlainObject(input.patch)) {
    throw 创建带状态码错误({ statusCode: 400, message: '更新机器人配置 patch 必须为对象' });
  }
  const rawPatch = input.patch;                                                // 原始局部更新补丁字典
  const hasAnyField = UPDATABLE_PATCH_KEYS.some((key) => rawPatch[key] !== undefined);
  if (!hasAnyField) {
    throw 创建带状态码错误({ statusCode: 400, message: '至少需要提供一个可更新的机器人配置字段' });
  }

  //==========================================================
  //  2. 逐项严格校验 name / model / workspace / systemPrompt / relayWorker / webhooks
  //==========================================================
  const prev = input.existingBot;                                              // 更新前的机器人配置基准
  let nextName = prev.name;                                                    // 更新后显示名称
  /** 待写回 YAML 的规整名称补丁 @type {string | undefined} */
  let patchName;
  if (rawPatch.name !== undefined) {
    if (typeof rawPatch.name !== 'string' || rawPatch.name.trim().length === 0) {
      throw 创建带状态码错误({ statusCode: 400, message: '机器人 name 不能为空' });
    }
    nextName = rawPatch.name.trim();
    patchName = nextName;
  }

  let nextModel = prev.model;                                                  // 更新后默认模型标识
  /** 待写回 YAML 的规整模型补丁 @type {string | undefined} */
  let patchModel;
  if (rawPatch.model !== undefined) {
    if (typeof rawPatch.model !== 'string') {
      throw 创建带状态码错误({ statusCode: 400, message: '参数 model 必须为字符串' });
    }
    nextModel = rawPatch.model.trim();
    patchModel = nextModel;
  }

  let nextWorkspace = prev.workspace;                                          // 更新后默认工作区名称
  /** 待写回 YAML 的规整工作区补丁 @type {string | undefined} */
  let patchWorkspace;
  if (rawPatch.workspace !== undefined) {
    if (typeof rawPatch.workspace !== 'string') {
      throw 创建带状态码错误({ statusCode: 400, message: '参数 workspace 必须为字符串' });
    }
    const cleanWs = rawPatch.workspace.trim();                                 // 裁剪空白后的工作区标识
    if (cleanWs.length > 0) {
      if (!pathGuard.SAFE_WORKSPACE_ID_RE.test(cleanWs) || pathGuard.RESERVED_DEVICE_RE.test(cleanWs)) {
        throw 创建带状态码错误({
          statusCode: 400,
          message: `非法工作区名称（仅允许 1-48 位字母/数字/_/-）：${cleanWs}`,
        });
      }
      nextWorkspace = cleanWs;
    }
    if (cleanWs.length === 0) {
      nextWorkspace = 'default';
    }
    patchWorkspace = nextWorkspace;
  }

  let nextSystemPrompt = prev.systemPrompt;                                    // 更新后专属系统提示词
  /** 待写回 YAML 的规整提示词补丁 @type {string | undefined} */
  let patchSystemPrompt;
  if (rawPatch.systemPrompt !== undefined) {
    if (typeof rawPatch.systemPrompt !== 'string') {
      throw 创建带状态码错误({ statusCode: 400, message: '参数 systemPrompt 必须为字符串' });
    }
    nextSystemPrompt = rawPatch.systemPrompt;
    patchSystemPrompt = nextSystemPrompt;
  }

  let nextRelayWorker = prev.relayWorker;                                      // 更新后外置中继工作节点
  /** 待写回 YAML 的规整外置中继补丁（空串表示删除该字段） @type {string | undefined} */
  let patchRelayWorker;
  if (rawPatch.relayWorker !== undefined) {
    if (typeof rawPatch.relayWorker !== 'string') {
      throw 创建带状态码错误({ statusCode: 400, message: '参数 relayWorker 必须为字符串' });
    }
    const cleanRelay = rawPatch.relayWorker.trim();
    if (cleanRelay.length > 0) {
      nextRelayWorker = cleanRelay;
      patchRelayWorker = cleanRelay;
    }
    if (cleanRelay.length === 0) {
      nextRelayWorker = undefined;
      patchRelayWorker = '';
    }
  }

  let nextWebhooks = prev.webhooks;                                            // 更新后 Webhook 配置列表
  /** 待写回 YAML 的规整 Webhook 列表补丁 @type {readonly import('../types/Types.ts').BotWebhookConfig[] | undefined} */
  let patchWebhooks;
  if (rawPatch.webhooks !== undefined) {
    const validatedHooks = validateWebhooksList(rawPatch.webhooks);
    nextWebhooks = validatedHooks;
    patchWebhooks = validatedHooks;
  }

  return {
    nextBot: {
      id: prev.id,
      name: nextName,
      model: nextModel,
      fallbackModels: prev.fallbackModels,
      systemPrompt: nextSystemPrompt,
      workspace: nextWorkspace,
      relayWorker: nextRelayWorker,
      webhooks: nextWebhooks,
    },
    normalizedPatch: {
      name: patchName,
      model: patchModel,
      workspace: patchWorkspace,
      systemPrompt: patchSystemPrompt,
      relayWorker: patchRelayWorker,
      webhooks: patchWebhooks,
    },
  };
}

/**
 * 在 YAMLMap 中原地更新标量字段（保留原行内注释与其余键值对）；若键不存在则新增节点。
 * @param {{
 *   readonly doc: import('yaml').Document,
 *   readonly map: import('yaml').YAMLMap,
 *   readonly key: string,
 *   readonly value: string,
 * }} input YAML 文档、目标映射节点、键名与新字符串值。
 */
function setScalarPreserveComment(input) {
  for (const pair of input.map.items) {
    if (!yaml.isScalar(pair.key) || pair.key.value !== input.key) {
      continue;
    }
    if (yaml.isScalar(pair.value)) {
      pair.value.value = input.value;
      if (input.value.includes('\n')) {
        pair.value.type = yaml.Scalar.BLOCK_LITERAL;
      }
      if (!input.value.includes('\n') && pair.value.type === yaml.Scalar.BLOCK_LITERAL) {
        pair.value.type = yaml.Scalar.PLAIN;
      }
      return;
    }
    const replacementNode = input.doc.createNode(input.value);
    if (yaml.isScalar(replacementNode) && input.value.includes('\n')) {
      replacementNode.type = yaml.Scalar.BLOCK_LITERAL;
    }
    pair.value = replacementNode;
    return;
  }
  const node = input.doc.createNode(input.value);
  if (yaml.isScalar(node) && input.value.includes('\n')) {
    node.type = yaml.Scalar.BLOCK_LITERAL;
  }
  input.map.set(input.key, node);
}

/**
 * 使用 yaml.parseDocument 无损定位目标机器人节点并写回局部字段，完整保留注释、供应商密钥与其他段落。
 * 调用方：由 src/Resources.js 的 Resources.updateBotConfig 调用。
 * @param {{
 *   readonly yamlText: string,
 *   readonly targetBotId: string,
 *   readonly nextBot: import('../types/Types.ts').BotConfig,
 *   readonly patch: import('../types/Types.ts').BotConfigPatch,
 * }} input 原始 config.yaml 文本、目标机器人 ID、更新后配置与局部补丁。
 * @returns {string} 保留原注释与结构的最新 YAML 文本。
 */
export function 无损写回BotYaml(input) {

  //==========================================================
  //  1. 解析 YAML AST 并在 bots 序列中定位目标机器人 YAMLMap 节点
  //==========================================================
  const doc = yaml.parseDocument(input.yamlText);
  const botsNode = doc.get('bots', true);
  if (!yaml.isSeq(botsNode)) {
    throw 创建带状态码错误({ statusCode: 404, message: `config.yaml 缺少 bots 配置，找不到机器人：${input.targetBotId}` });
  }

  /** 命中的目标机器人 YAMLMap 节点 @type {import('yaml').YAMLMap | undefined} */
  let targetMap;
  for (const item of botsNode.items) {
    if (!yaml.isMap(item)) {
      continue;
    }
    const rawId = item.get('id');
    const rawName = item.get('name');
    let itemId = '';                                                           // 当前节点解析出的机器人唯一 ID
    if (typeof rawId === 'string' && rawId.trim().length > 0) {
      itemId = rawId.trim();
    }
    if (itemId.length === 0 && typeof rawName === 'string' && rawName.trim().length > 0) {
      itemId = rawName.trim();
    }
    if (itemId === input.targetBotId) {
      targetMap = item;
      break;
    }
  }
  if (targetMap === undefined) {
    throw 创建带状态码错误({ statusCode: 404, message: `config.yaml 中找不到机器人：${input.targetBotId}` });
  }

  //==========================================================
  //  2. 无损更新已传入的局部字段并序列化回保留注释的 YAML 文本
  //==========================================================
  const patch = input.patch;
  if (patch.name !== undefined) {
    setScalarPreserveComment({ doc, map: targetMap, key: 'name', value: input.nextBot.name });
  }
  if (patch.model !== undefined) {
    setScalarPreserveComment({ doc, map: targetMap, key: 'model', value: input.nextBot.model });
  }
  if (patch.workspace !== undefined) {
    setScalarPreserveComment({ doc, map: targetMap, key: 'workspace', value: input.nextBot.workspace });
  }
  if (patch.systemPrompt !== undefined) {
    let promptKey = 'system_prompt';                                           // 保持原文件驼峰/蛇形键名习惯
    if (targetMap.has('systemPrompt') && !targetMap.has('system_prompt')) {
      promptKey = 'systemPrompt';
    }
    setScalarPreserveComment({ doc, map: targetMap, key: promptKey, value: input.nextBot.systemPrompt });
  }
  if (patch.relayWorker !== undefined) {
    let existingRelayKey = '';                                                 // 原文件已存在的 relayWorker 键名
    for (const candidateKey of RELAY_YAML_KEYS) {
      if (targetMap.has(candidateKey)) {
        existingRelayKey = candidateKey;
        break;
      }
    }
    if (patch.relayWorker.length === 0) {
      for (const candidateKey of RELAY_YAML_KEYS) {
        targetMap.delete(candidateKey);
      }
    }
    if (patch.relayWorker.length > 0) {
      let targetKey = 'relay_worker';
      if (existingRelayKey.length > 0) {
        targetKey = existingRelayKey;
      }
      setScalarPreserveComment({ doc, map: targetMap, key: targetKey, value: patch.relayWorker });
    }
  }
  if (patch.webhooks !== undefined) {
    const plainHooks = patch.webhooks.map((hook) => ({
      id: hook.id,
      name: hook.name,
      url: hook.url,
      enabled: hook.enabled,
    }));
    const hooksNode = doc.createNode(plainHooks);
    let updatedExistingPair = false;
    for (const pair of targetMap.items) {
      if (yaml.isScalar(pair.key) && pair.key.value === 'webhooks') {
        pair.value = hooksNode;
        updatedExistingPair = true;
        break;
      }
    }
    if (!updatedExistingPair) {
      targetMap.set('webhooks', hooksNode);
    }
  }
  return doc.toString();
}

/**
 * 通过同目录临时文件 + rename 原子写盘（防止半截写盘损坏 config.yaml）。
 * 调用方：由 src/Resources.js 的 Resources.updateBotConfig 调用。
 * @param {{ readonly filePath: string, readonly content: string }} input 目标磁盘文件路径与文本内容。
 */
export function 原子写入文件(input) {
  const dirPath = path.dirname(input.filePath);                                // 目标文件所在目录
  fs.mkdirSync(dirPath, { recursive: true });
  const tempFileName = `.tmp-jimu-${String(process.pid)}-${String(Date.now())}-${path.basename(input.filePath)}`;
  const tempPath = path.join(dirPath, tempFileName);                           // 同盘同目录临时文件路径
  try {
    fs.writeFileSync(tempPath, input.content, 'utf8');
    fs.renameSync(tempPath, input.filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch {
      // 忽略清理临时文件时的二次错误。
    }
    throw err;
  }
}

/**
 * 纯内存测试模式下无磁盘 config.yaml 时，同步更新 ConfigSnapshot 副本中的 bots 与 raw.bots。
 * 调用方：由 src/Resources.js 的 Resources.updateBotConfig 在内存测试模式调用。
 * @param {{
 *   readonly config: import('../types/Types.ts').ConfigSnapshot,
 *   readonly botId: string,
 *   readonly nextBot: import('../types/Types.ts').BotConfig,
 * }} input 当前配置快照、目标机器人 ID 与更新后机器人配置。
 * @returns {import('../types/Types.ts').ConfigSnapshot} 更新后的只读配置快照副本。
 */
export function 内存更新配置快照(input) {
  const nextBots = input.config.bots.map((bot) => {
    if (bot.id === input.botId) return input.nextBot;

    return bot;
  });

  const nextRaw = { ...input.config.raw };                                     // 浅拷贝原始配置根字典
  if (Array.isArray(input.config.raw.bots)) {
    /** 经类型守卫收敛后的只读原始机器人配置列表 @type {readonly unknown[]} */
    const rawBots = input.config.raw.bots;
    nextRaw.bots = rawBots.map((rawItem) => {
      if (!recordUtils.isPlainObject(rawItem)) return rawItem;

      let itemId = recordUtils.readStringField({ record: rawItem, keys: ['id'] });
      if (itemId.length === 0) {
        itemId = recordUtils.readStringField({ record: rawItem, keys: ['name'] });
      }
      if (itemId !== input.botId) return rawItem;

      /** 合并更新字段后的原始 YAML 机器人字典副本 @type {Record<string, unknown>} */
      const updatedRaw = {
        ...rawItem,
        id: input.nextBot.id,
        name: input.nextBot.name,
        model: input.nextBot.model,
        workspace: input.nextBot.workspace,
        system_prompt: input.nextBot.systemPrompt,
      };
      if (input.nextBot.relayWorker !== undefined && input.nextBot.relayWorker.length > 0) {
        updatedRaw.relay_worker = input.nextBot.relayWorker;
      }
      if (input.nextBot.relayWorker === undefined || input.nextBot.relayWorker.length === 0) {
        delete updatedRaw.relay_worker;
        delete updatedRaw.relayWorker;
      }
      if (input.nextBot.webhooks !== undefined) {
        updatedRaw.webhooks = input.nextBot.webhooks.map((hook) => ({ ...hook }));
      }
      return updatedRaw;
    });
  }
  return {
    providers: input.config.providers,
    bots: nextBots,
    channels: input.config.channels,
    dev: input.config.dev,
    raw: nextRaw,
  };
}

/**
 * 校验并规整本地开发配置更新入参（sourceDir 与 editorPath 至少提供一项）。
 * @param {{
 *   readonly existingDev?: import('../types/Types.ts').DevConfig,
 *   readonly input: unknown,
 * }} params 当前开发配置与局部更新请求对象。
 * @returns {{
 *   readonly nextDev: import('../types/Types.ts').DevConfig,
 *   readonly patch: import('../types/Types.ts').UpdateDevConfigInput,
 * }} 规整后的开发配置与补丁对象。
 */
export function 校验与规整Dev配置(params) {
  if (!recordUtils.isPlainObject(params.input)) {
    throw 创建带状态码错误({ statusCode: 400, message: '更新开发配置参数必须为对象' });
  }
  const raw = params.input;
  const hasSource = raw.sourceDir !== undefined;
  const hasEditor = raw.editorPath !== undefined;
  if (!hasSource && !hasEditor) {
    throw 创建带状态码错误({ statusCode: 400, message: '至少需要提供 sourceDir 或 editorPath' });
  }

  let nextSource = '';                                                         // 更新后源码目录路径
  let nextEditor = '';                                                         // 更新后编辑器路径
  if (params.existingDev !== undefined) {
    nextSource = params.existingDev.sourceDir;
    nextEditor = params.existingDev.editorPath;
  }

  /** @type {string | undefined} */
  let patchSource;
  if (hasSource) {
    if (typeof raw.sourceDir !== 'string' || raw.sourceDir.includes('\0')) {
      throw 创建带状态码错误({ statusCode: 400, message: '参数 sourceDir 必须为合法字符串' });
    }
    nextSource = raw.sourceDir.trim();
    patchSource = nextSource;
  }

  /** @type {string | undefined} */
  let patchEditor;
  if (hasEditor) {
    if (typeof raw.editorPath !== 'string' || raw.editorPath.includes('\0')) {
      throw 创建带状态码错误({ statusCode: 400, message: '参数 editorPath 必须为合法字符串' });
    }
    nextEditor = raw.editorPath.trim();
    patchEditor = nextEditor;
  }

  return {
    nextDev: { editorPath: nextEditor, sourceDir: nextSource },
    patch: { sourceDir: patchSource, editorPath: patchEditor },
  };
}

/**
 * 使用 yaml.parseDocument 无损定位或创建 dev 节点并写回 source_dir / editor_path。
 * @param {{
 *   readonly yamlText: string,
 *   readonly patch: import('../types/Types.ts').UpdateDevConfigInput,
 * }} input 原始 YAML 文本与开发配置补丁。
 * @returns {string} 保留原注释与结构的最新 YAML 文本。
 */
export function 无损写回DevYaml(input) {
  const doc = yaml.parseDocument(input.yamlText);
  let devNode = doc.get('dev', true);
  if (!yaml.isMap(devNode)) {
    const freshMap = doc.createNode({});
    doc.set('dev', freshMap);
    devNode = doc.get('dev', true);
  }
  if (!yaml.isMap(devNode)) return doc.toString();

  if (input.patch.sourceDir !== undefined) {
    let sourceKey = 'source_dir';
    if (devNode.has('sourceDir') && !devNode.has('source_dir')) {
      sourceKey = 'sourceDir';
    }
    setScalarPreserveComment({ doc, map: devNode, key: sourceKey, value: input.patch.sourceDir });
  }
  if (input.patch.editorPath !== undefined) {
    let editorKey = 'editor_path';
    if (devNode.has('editorPath') && !devNode.has('editor_path')) {
      editorKey = 'editorPath';
    }
    setScalarPreserveComment({ doc, map: devNode, key: editorKey, value: input.patch.editorPath });
  }
  return doc.toString();
}

/**
 * 纯内存测试模式下无磁盘 config.yaml 时，同步更新 ConfigSnapshot 副本中的 dev 与 raw.dev。
 * @param {{
 *   readonly config: import('../types/Types.ts').ConfigSnapshot,
 *   readonly nextDev: import('../types/Types.ts').DevConfig,
 *   readonly patch: import('../types/Types.ts').UpdateDevConfigInput,
 * }} input 当前配置快照、最新开发配置与局部补丁。
 * @returns {import('../types/Types.ts').ConfigSnapshot} 更新后的只读配置快照副本。
 */
export function 内存更新Dev配置快照(input) {
  const nextRaw = { ...input.config.raw };
  const devRaw = { ...recordUtils.toPlainObject(nextRaw.dev) };
  if (input.patch.sourceDir !== undefined) {
    devRaw.source_dir = input.nextDev.sourceDir;
  }
  if (input.patch.editorPath !== undefined) {
    devRaw.editor_path = input.nextDev.editorPath;
  }
  nextRaw.dev = devRaw;
  return {
    providers: input.config.providers,
    bots: input.config.bots,
    channels: input.config.channels,
    dev: input.nextDev,
    raw: nextRaw,
  };
}
