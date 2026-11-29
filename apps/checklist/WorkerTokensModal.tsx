/**
 * CTList（内容任务清单）「🔑 AI 协同令牌管理」弹窗组件（WorkerTokensModal）：
 * - 经 Portal 挂载到 `document.body`，自动适配深色/浅色主题，支持 `Esc` 键与遮罩点击关闭；
 * - 顶部提供静态 `skill.md` 说明页直达链接与一键复制（自动兼容 `/checklist/skill.md` 与 `/v8/checklist/skill.md`）；
 * - 支持签发独立 AI 协同令牌（AI 名称、可选默认模型、逗号分隔技能标签 -> `POST ../api/checklist/tokens`）；
 * - 签发成功后展示一次性明文提示卡，提供「一键复制完整 AI 接入提示词」、独立令牌复制与 `Checklist_Worker.mjs` 固定监听命令复制；
 * - 展示已签发令牌列表（`GET ../api/checklist/tokens`）及有效令牌一键吊销（`DELETE ../api/checklist/tokens/:id`）。
 */
import * as React from 'react';
import * as reactDom from 'react-dom';

/** 共享主系统 Bearer 令牌存储键名（与 App.tsx 保持一致）。 */
const WEB_TOKEN_STORAGE_KEY = 'jimubots.web.token';

/** 相对 AI 协同令牌接口路径（自动兼容 `/checklist/` 与 `/v8/checklist/` 反代子路径）。 */
const WORKER_TOKENS_API_URL = '../api/checklist/tokens';

/** 相对多账号管理接口路径（仅站点管理员可调用）。 */
const USERS_API_URL = '../api/users';

/** 弹窗内部 Tab 标识类型。 */
export type WorkerTokensModalTab = 'tokens' | 'users';

/** 可选顶层根目录选项（用于限制 AI 令牌或成员账号可见目录树）。 */
export interface ChecklistRootOption {
  readonly id: string;       /** 根任务主键 ID */
  readonly title: string;    /** 根任务标题 */
}

/** 单个已签发 AI 协同令牌记录结构。 */
export interface WorkerTokenRecord {
  readonly id: string;                           /** 令牌主键 ID */
  readonly agentName: string;                    /** AI 代理名称（如 Codex-1 / Grok-Bot） */
  readonly model?: string;                       /** 可选默认模型标识 */
  readonly skills: readonly string[];            /** 擅长技能标签列表 */
  readonly allowedRootIds?: readonly string[];   /** 可选限定可见的顶层根任务 ID 列表 */
  readonly tokenPrefix: string;                  /** 令牌前缀（如 chk_tok_...） */
  readonly tokenPlain?: string;                  /** 有效令牌完整明文（永久展示与一键复制用） */
  readonly revoked: boolean;                     /** 是否已被吊销 */
  readonly createdAt?: number;                   /** 签发毫秒时间戳 */
  readonly lastUsedAt?: number;                  /** 最近活跃毫秒时间戳 */
}

/** 单个成员账号记录结构（用于 Tab 2 成员与访客管理）。 */
interface ManagedUserRecord {
  readonly id: string;                              /** 账号主键 ID */
  readonly username: string;                        /** 登录用户名 */
  readonly displayName: string;                     /** 展示名称 */
  readonly role: string;                            /** 账号角色（站点管理员 / 协作成员 / 受限访客） */
  readonly status: string;                          /** 账号状态（active / disabled） */
  readonly ctlistAllowedRootIds: readonly string[]; /** 授权可见 CTList 根目录 ID 列表 */
  readonly createdAt?: number;                      /** 创建毫秒时间戳 */
}

/** 新建成员账号成功后的提示卡数据（绝不含管理员凭证）。 */
interface NewlyCreatedUserBanner {
  readonly username: string;                        /** 新建账号用户名 */
  readonly displayName: string;                     /** 新建账号展示名 */
  readonly role: string;                            /** 新建账号角色 */
  readonly ctlistAllowedRootIds: readonly string[]; /** 授权可见根目录 ID 列表 */
}

/** 签发成功后的高亮提示数据。 */
interface NewlyIssuedTokenBanner {
  readonly plainToken: string;                      /** 刚签发的明文独立令牌 */
  readonly agentName: string;                       /** 对应的 AI 代理名称 */
  readonly model: string;                           /** 对应的默认模型标识（可空） */
  readonly allowedRootIds: readonly string[];       /** 限定可见根目录 ID 列表 */
}

/** 令牌复制按钮高亮标识类型（支持全局与单条令牌卡片独立反馈）。 */
type CopyFeedbackKey = string;

/** AI 协同令牌与成员访客管理弹窗组件属性。 */
export interface WorkerTokensModalProps {
  readonly open: boolean;                                 /** 弹窗是否打开 */
  readonly initialTab?: WorkerTokensModalTab;             /** 打开弹窗时的默认激活 Tab */
  readonly isBossAdmin?: boolean;                         /** 当前账号是否为站点管理员 */
  readonly rootItems?: readonly ChecklistRootOption[];    /** 当前顶层根任务列表（供多选授权目录） */
  readonly onClose: () => void;                           /** 关闭弹窗回调 */
  readonly onUnauthorized?: () => void;                   /** 接口返回 401 时的未鉴权回调 */
}

/** 令牌接口轻量 HTTP 异常。 */
class TokenModalHttpError extends Error {
  readonly statusCode: number;    /** HTTP 状态码 */

  /**
   * 构造令牌请求异常。
   * @param message 错误提示文本。
   * @param statusCode HTTP 响应状态码。
   */
  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'TokenModalHttpError';
    this.statusCode = statusCode;
  }
}

/**
 * 读取浏览器 localStorage 中保存的主系统登录 Bearer 令牌。
 * @returns 清理空白后的令牌文本（无值时返回空串）。
 */
function readStoredAuthToken(): string {
  try {
    const rawToken = window.localStorage.getItem(WEB_TOKEN_STORAGE_KEY);
    if (rawToken === null) return '';

    return rawToken.trim();
  } catch {
    return '';
  }
}

/**
 * 发起带共享 Bearer 令牌的 JSON 接口请求。
 * @param requestSpec 请求地址、方法与可选 JSON 请求体。
 * @returns 解析后的 JSON 响应载荷。
 */
async function requestTokensApi<T>(requestSpec: {
  readonly url: string;     /** 相对接口地址 */
  readonly method?: string; /** HTTP 请求方法（默认 GET） */
  readonly body?: unknown;  /** 可选 JSON 请求体 */
}): Promise<T> {
  const headers: Record<string, string> = {
    accept: 'application/json',
  };
  const authToken = readStoredAuthToken();
  if (authToken.length > 0) {
    headers.authorization = `Bearer ${authToken}`;
  }

  let bodyText: string | undefined;
  if (requestSpec.body !== undefined) {
    headers['content-type'] = 'application/json; charset=utf-8';
    bodyText = JSON.stringify(requestSpec.body);
  }

  const response = await fetch(requestSpec.url, {
    method: requestSpec.method ?? 'GET',
    headers,
    body: bodyText,
    cache: 'no-store',
  });

  let parsedPayload: unknown = null;
  try {
    parsedPayload = await response.json();
  } catch {
    parsedPayload = null;
  }

  if (!response.ok) {
    let errorMessage = `请求失败（HTTP ${String(response.status)}）`;
    if (typeof parsedPayload === 'object' && parsedPayload !== null) {
      const errField = (parsedPayload as { readonly error?: unknown }).error;
      if (typeof errField === 'string' && errField.trim().length > 0) {
        errorMessage = errField.trim();
      }
    }
    throw new TokenModalHttpError(errorMessage, response.status);
  }

  return parsedPayload as T;
}

/**
 * 将文本复制到系统剪贴板（优先 Clipboard API，不支持时降级 textarea 选区复制）。
 * @param rawText 待复制纯文本。
 * @returns 是否复制成功。
 */
async function copyTextToClipboard(rawText: string): Promise<boolean> {
  try {
    if (navigator.clipboard !== undefined && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(rawText);
      return true;
    }
  } catch {
    //G 降级到 textarea 兼容非 HTTPS 局域网环境。
  }

  try {
    const fallbackArea = document.createElement('textarea');
    fallbackArea.value = rawText;
    fallbackArea.setAttribute('readonly', 'true');
    fallbackArea.style.position = 'fixed';
    fallbackArea.style.opacity = '0';
    document.body.appendChild(fallbackArea);
    fallbackArea.select();
    document.execCommand('copy');
    document.body.removeChild(fallbackArea);
    return true;
  } catch {
    return false;
  }
}

/**
 * 基于当前页面路径构造静态 Skill 说明页完整地址（优先展示标准 `/ctlist/skill.md`，自动保留 `/v8` 等反代前缀）。
 * @returns 静态 `skill.md` 完整 URL。
 */
function buildSkillDocUrl(): string {
  if (typeof window === 'undefined') return 'skill.md';

  const baseDirPath = window.location.pathname
    .replace(/\/[^/]*$/u, '/')
    .replace(/\/checklist\/$/u, '/ctlist/');
  return `${window.location.origin}${baseDirPath}skill.md`;
}

/**
 * 推导当前清单服务基地址（普通 `/checklist/` 对应 `origin`，反代 `/v8/checklist/` 自动保留 `/v8` 前缀）。
 * @returns 去除末尾斜杠的服务基地址。
 */
function buildServiceOriginUrl(): string {
  if (typeof window === 'undefined') return 'http://127.0.0.1:30186';

  try {
    const resolvedBase = new URL('..', window.location.href).href;
    return resolvedBase.replace(/\/+$/u, '');
  } catch {
    return window.location.origin;
  }
}

/**
 * 推导当前 CTList Web 入口完整 URL（兼容 `/v8/ctlist/` 反代子路径）。
 * @param serviceOriginUrl 去除末尾斜杠的服务基地址。
 * @returns CTList 页面完整入口 URL。
 */
function buildCtlistEntryUrl(serviceOriginUrl: string): string {
  return `${serviceOriginUrl.replace(/\/+$/u, '')}/ctlist/`;
}

/**
 * 格式化 20 位任务 ID 尾号，便于在多选目录区快速辨认同名目录。
 * @param rawId 任务主键 ID。
 * @returns 紧凑尾号文本。
 */
function formatRootIdTail(rawId: string): string {
  const cleanId = rawId.trim();
  if (cleanId.length <= 8) return cleanId;

  return `…${cleanId.slice(-6)}`;
}

/**
 * 安全提取字符串 ID 数组并保序去重。
 * @param rawValue 未知数组字段。
 * @returns 去重后的非空字符串数组。
 */
function extractStringIdList(rawValue: unknown): string[] {
  if (!Array.isArray(rawValue)) return [];

  const seenSet = new Set<string>();
  const cleanIds: string[] = [];
  for (const rawEntry of rawValue) {
    if (typeof rawEntry !== 'string') continue;

    const trimmedEntry = rawEntry.trim();
    if (trimmedEntry.length === 0 || seenSet.has(trimmedEntry)) continue;

    seenSet.add(trimmedEntry);
    cleanIds.push(trimmedEntry);
  }
  return cleanIds;
}

/**
 * 在多选 ID 列表中切换指定根任务 ID 的勾选状态。
 * @param currentIds 当前已勾选 ID 数组。
 * @param targetId 待切换的目标 ID。
 * @returns 新的 ID 数组。
 */
function toggleRootIdSelection(currentIds: readonly string[], targetId: string): string[] {
  if (currentIds.includes(targetId)) {
    return currentIds.filter((entryId) => entryId !== targetId);
  }
  return [...currentIds, targetId];
}

/**
 * 构建目录范围徽章文案与悬停完整提示文本。
 * @param params 授权根目录 ID 数组与根目录标题查找表。
 * @returns 范围展示标签、完整悬停提示与是否受限标记。
 */
function buildScopeSummary(params: {
  readonly allowedRootIds: readonly string[];             /** 授权根目录 ID 列表 */
  readonly rootTitleMap: ReadonlyMap<string, string>;     /** 根目录 ID 到标题映射 */
}): {
  readonly label: string;         /** 紧凑徽章展示文本 */
  readonly tooltip: string;       /** 完整目录清单悬停文本 */
  readonly restricted: boolean;   /** 是否处于受限子树模式 */
} {
  if (params.allowedRootIds.length === 0) {
    return {
      label: '🌐 全部目录',
      tooltip: '未限制目录范围（全局可见）',
      restricted: false,
    };
  }
  const resolvedNames: string[] = [];
  for (const rootId of params.allowedRootIds) {
    const matchedTitle = params.rootTitleMap.get(rootId);
    if (matchedTitle !== undefined && matchedTitle.trim().length > 0) {
      resolvedNames.push(matchedTitle.trim());
      continue;
    }
    resolvedNames.push(`#${formatRootIdTail(rootId)}`);
  }
  const previewNames = resolvedNames.slice(0, 2).join('、');
  let suffix = '';
  if (resolvedNames.length > 2) {
    suffix = ' 等';
  }
  return {
    label: `🔒 限 ${String(params.allowedRootIds.length)} 个根目录：${previewNames}${suffix}`,
    tooltip: `已授权根目录（${String(params.allowedRootIds.length)}）：${resolvedNames.join('、')}`,
    restricted: true,
  };
}

/**
 * 构造发送给协作成员或外部访客的登录指引（绝不含管理员凭证或明文密码）。
 * @param params 入口地址、用户名、显示名与权限范围描述。
 * @returns 可直接转发的纯文本登录指引。
 */
function buildMemberLoginTemplate(params: {
  readonly ctlistUrl: string;       /** CTList 访问入口链接 */
  readonly username: string;        /** 登录用户名 */
  readonly displayName: string;     /** 成员显示名称 */
  readonly scopeText: string;       /** 授权目录范围说明 */
}): string {
  return [
    `你好 ${params.displayName}，你的 JimuBots CTList 协同账号已开通：`,
    `- 访问入口：${params.ctlistUrl}`,
    `- 登录账号：${params.username}`,
    '- 登录密码：（请另行查收管理员发送的初始密码，登录后可修改）',
    `- 目录权限：${params.scopeText}`,
  ].join('\n');
}

/**
 * 格式化账号角色中文标签。
 * @param rawRole 后端角色标识。
 * @returns 中文角色名称。
 */
function formatUserRoleLabel(rawRole: string): string {
  if (rawRole === 'boss_admin') return '站点管理员';
  if (rawRole === 'guest') return '受限外部访问';

  return '协作成员';
}

/**
 * 将后端返回的成员列表载荷归一化为强类型 `ManagedUserRecord[]`。
 * @param payload `GET ../api/users` 响应载荷。
 * @returns 归一化后的成员账号数组。
 */
function extractUserListFromPayload(payload: unknown): ManagedUserRecord[] {
  if (typeof payload !== 'object' || payload === null) return [];

  const payloadObj = payload as Record<string, unknown>;
  if (!Array.isArray(payloadObj.users)) return [];

  const normalizedUsers: ManagedUserRecord[] = [];
  for (const rawEntry of payloadObj.users) {
    if (typeof rawEntry !== 'object' || rawEntry === null) continue;

    const userObj = rawEntry as Record<string, unknown>;
    const userId = pickFirstStringField(userObj, ['id']);
    const username = pickFirstStringField(userObj, ['username']);
    if (userId.length === 0 || username.length === 0) continue;

    let displayName = pickFirstStringField(userObj, ['displayName']);
    if (displayName.length === 0) {
      displayName = username;
    }
    let role = pickFirstStringField(userObj, ['role']);
    if (role.length === 0) {
      role = 'member';
    }
    let status = pickFirstStringField(userObj, ['status']);
    if (status.length === 0) {
      status = 'active';
    }
    let allowedRootIds: string[] = [];
    if (typeof userObj.meta === 'object' && userObj.meta !== null) {
      const metaObj = userObj.meta as Record<string, unknown>;
      allowedRootIds = extractStringIdList(metaObj.ctlistAllowedRootIds);
    }
    const createdAt = pickFirstTimestampField(userObj, ['createdAt']);
    normalizedUsers.push({
      id: userId,
      username,
      displayName,
      role,
      status,
      ctlistAllowedRootIds: allowedRootIds,
      ...(createdAt !== undefined && { createdAt }),
    });
  }
  return normalizedUsers;
}

/**
 * 将命令行参数安全转义（仅在包含空白或特殊字符时用单引号包裹）。
 * @param rawArg 原始参数文本。
 * @returns 适合直接粘贴到 shell 的参数片段。
 */
function formatShellArg(rawArg: string): string {
  if (/^[A-Za-z0-9._:@/-]+$/u.test(rawArg)) return rawArg;

  return `'${rawArg.replace(/'/gu, "'\\''")}'`;
}

/**
 * 构造跨平台通用（Windows PowerShell / CMD / Linux / macOS）的本地监听启动命令。
 * @param params 明文令牌、AI 代理名称与服务地址。
 * @returns 单行跨平台启动命令（配合 `skill.md` 第 4 节零依赖脚本使用）。
 */
function buildWorkerCliCommand(params: {
  readonly token: string;      /** 独立明文令牌 */
  readonly agentName: string;  /** AI 代理名称 */
  readonly serviceUrl: string; /** JimuBots 服务地址 */
}): string {
  const safeToken = formatShellArg(params.token);
  const safeAgent = formatShellArg(params.agentName);
  const safeUrl = formatShellArg(params.serviceUrl);
  return `node ctlist_worker.mjs --agent ${safeAgent} --url ${safeUrl} --token ${safeToken}`;
}

/**
 * 构造完全解耦、任何电脑/公网 AI 均可直接使用的完整接入提示词（#915 / #926）。
 * @param params 令牌、AI 名称、Skill 说明页地址与服务地址。
 * @returns 完整纯文本接入提示词。
 */
function buildAiOnboardingPrompt(params: {
  readonly token: string;      /** 独立明文令牌 */
  readonly agentName: string;  /** AI 代理名称 */
  readonly skillUrl: string;   /** 静态 skill.md 完整地址 */
  readonly serviceUrl: string; /** JimuBots 服务地址 */
}): string {
  const cliCommand = buildWorkerCliCommand({
    token: params.token,
    agentName: params.agentName,
    serviceUrl: params.serviceUrl,
  });
  return [
    `请先读取 ${params.skillUrl} 了解 CTList（内容任务清单）全部 HTTP API、通信边界铁律、5 秒抢标/票选协同规范与第 4 节「零依赖本地监听脚本」。`,
    '',
    '你的接入信息：',
    `- 服务地址：${params.serviceUrl}`,
    `- AI 代理名：${params.agentName}`,
    `- 专属 Token：${params.token}`,
    '',
    '【硬性边界约束（必须遵守）】',
    '- 你只能通过 CTList HTTP API（/api/ctlist/*）与任务清单通信并回写结果。',
    '- 严禁向任何本地服务端目录/旧发件箱（如 outbox/、jmbotsData/、jimubotsData/）写入结果文件。',
    '- 严禁借道其他飞书机器人、邮件或外部聊天通道发送「监听已启动」或任务汇报；一切产出只写回 CTList。',
    '',
    '接入与后台监听步骤（公网/局域网通用，完全解耦，不依赖服务端本地目录）：',
    `1. 按 ${params.skillUrl} 第 4 节的脚本模板，在你自己当前工作区/电脑保存为 ctlist_worker.mjs（Node 18+ 零依赖，无需 npm install）。`,
    '2. 在你本机后台静默运行以下命令进行零 Token 轮询监听（Windows PowerShell / CMD / Linux / macOS 通用）：',
    cliCommand,
    `3. 脚本检测到分配给 ${params.agentName}（或 #ai.any）且带 #status.ready 的任务，或管理员退回批注（#status.changes）时会自动唤醒你；你在自己本地完成任务后，仅通过 HTTP API 将成果写回 CTList 对应节点即可。`,
  ].join('\n');
}

/**
 * 将用户输入的逗号分隔技能文本拆分为去重后的技能标签数组。
 * @param rawSkillsText 逗号（中英文均可）分隔的技能文本。
 * @returns 清洗去重后的技能标签数组。
 */
function parseSkillsInput(rawSkillsText: string): string[] {
  const parts = rawSkillsText.split(/[,，、;；]+/u);
  const seenLower = new Set<string>();
  const resultList: string[] = [];
  for (const rawPart of parts) {
    const cleaned = rawPart.trim();
    if (cleaned.length === 0) continue;

    const lowerKey = cleaned.toLowerCase();
    if (seenLower.has(lowerKey)) continue;

    seenLower.add(lowerKey);
    resultList.push(cleaned);
  }
  return resultList;
}

/**
 * 从未知对象中读取首个非空字符串字段。
 * @param rawObj 待探测对象。
 * @param candidateKeys 候选属性名列表。
 * @returns 首个命中的去空白字符串（未命中返回空串）。
 */
function pickFirstStringField(
  rawObj: Record<string, unknown>,
  candidateKeys: readonly string[],
): string {
  for (const fieldKey of candidateKeys) {
    const fieldVal = rawObj[fieldKey];
    if (typeof fieldVal === 'string' && fieldVal.trim().length > 0) {
      return fieldVal.trim();
    }
  }
  return '';
}

/**
 * 从未知对象中读取首个有限数值时间戳字段。
 * @param rawObj 待探测对象。
 * @param candidateKeys 候选属性名列表。
 * @returns 首个命中的正数时间戳或 undefined。
 */
function pickFirstTimestampField(
  rawObj: Record<string, unknown>,
  candidateKeys: readonly string[],
): number | undefined {
  for (const fieldKey of candidateKeys) {
    const fieldVal = rawObj[fieldKey];
    if (typeof fieldVal === 'number' && Number.isFinite(fieldVal) && fieldVal > 0) {
      return fieldVal;
    }
  }
  return undefined;
}

/**
 * 将后端返回的未知令牌记录对象归一化为强类型 `WorkerTokenRecord`。
 * @param rawEntry 后端返回的单条令牌记录。
 * @returns 归一化后的令牌记录（无效时返回 null）。
 */
function normalizeWorkerTokenRecord(rawEntry: unknown): WorkerTokenRecord | null {
  if (typeof rawEntry !== 'object' || rawEntry === null) return null;

  const entryObj = rawEntry as Record<string, unknown>;
  const tokenId = pickFirstStringField(entryObj, ['id', 'tokenId']);
  if (tokenId.length === 0) return null;

  let agentName = pickFirstStringField(entryObj, ['agentName', 'agent', 'name']);
  if (agentName.length === 0) {
    agentName = '未命名 AI';
  }
  const modelText = pickFirstStringField(entryObj, ['model', 'defaultModel']);
  let tokenPrefix = pickFirstStringField(entryObj, ['tokenPrefix', 'prefix', 'maskedToken']);
  if (tokenPrefix.length === 0) {
    tokenPrefix = 'chk_tok_...';
  }
  const tokenPlain = pickFirstStringField(entryObj, ['tokenPlain', 'plainToken', 'rawToken']);

  const normalizedSkills: string[] = [];
  if (Array.isArray(entryObj.skills)) {
    for (const rawSkill of entryObj.skills) {
      if (typeof rawSkill === 'string' && rawSkill.trim().length > 0) {
        normalizedSkills.push(rawSkill.trim());
      }
    }
  }

  let isRevoked = false;
  if (entryObj.revoked === true) {
    isRevoked = true;
  }
  if (typeof entryObj.revokedAt === 'number' && Number.isFinite(entryObj.revokedAt) && entryObj.revokedAt > 0) {
    isRevoked = true;
  }
  if (typeof entryObj.status === 'string' && entryObj.status.trim().toLowerCase() === 'revoked') {
    isRevoked = true;
  }

  const createdAt = pickFirstTimestampField(entryObj, ['createdAt']);
  const lastUsedAt = pickFirstTimestampField(entryObj, ['lastUsedAt', 'lastActiveAt', 'lastSeenAt']);
  const allowedRootIds = extractStringIdList(entryObj.allowedRootIds);

  const normalizedRecord: WorkerTokenRecord = {
    id: tokenId,
    agentName,
    ...(modelText.length > 0 && { model: modelText }),
    skills: normalizedSkills,
    ...(allowedRootIds.length > 0 && { allowedRootIds }),
    tokenPrefix,
    ...(tokenPlain.length > 0 && { tokenPlain }),
    revoked: isRevoked,
    ...(createdAt !== undefined && { createdAt }),
    ...(lastUsedAt !== undefined && { lastUsedAt }),
  };
  return normalizedRecord;
}

/**
 * 从令牌列表接口载荷中解析并归一化全部令牌记录。
 * @param payload `GET ../api/checklist/tokens` 响应对象。
 * @returns 归一化后的令牌记录数组。
 */
function extractTokenListFromPayload(payload: unknown): WorkerTokenRecord[] {
  let rawList: unknown[] = [];
  if (Array.isArray(payload)) {
    rawList = payload;
  }
  if (typeof payload === 'object' && payload !== null) {
    const payloadObj = payload as Record<string, unknown>;
    if (Array.isArray(payloadObj.tokens)) {
      rawList = payloadObj.tokens;
    }
    if (rawList.length === 0 && Array.isArray(payloadObj.items)) {
      rawList = payloadObj.items;
    }
  }

  const normalizedList: WorkerTokenRecord[] = [];
  for (const rawEntry of rawList) {
    const normalized = normalizeWorkerTokenRecord(rawEntry);
    if (normalized !== null) {
      normalizedList.push(normalized);
    }
  }
  return normalizedList;
}

/**
 * 从签发响应中提取一次性明文令牌与对应代理元信息。
 * @param payload `POST ../api/checklist/tokens` 响应对象。
 * @param fallbackAgentName 表单提交的 AI 名称。
 * @param fallbackModel 表单提交的默认模型。
 * @returns 一次性明文展示结构（若响应未包含明文则返回 null）。
 */
function extractIssuedBannerFromPayload(
  payload: unknown,
  fallbackAgentName: string,
  fallbackModel: string,
  fallbackAllowedRootIds: readonly string[],
): NewlyIssuedTokenBanner | null {
  if (typeof payload !== 'object' || payload === null) return null;

  const payloadObj = payload as Record<string, unknown>;
  let plainToken = pickFirstStringField(payloadObj, ['plainToken', 'rawToken', 'secret']);
  if (plainToken.length === 0 && typeof payloadObj.token === 'string' && payloadObj.token.trim().length > 0) {
    plainToken = payloadObj.token.trim();
  }
  if (plainToken.length === 0 && typeof payloadObj.token === 'object' && payloadObj.token !== null) {
    const tokenObj = payloadObj.token as Record<string, unknown>;
    plainToken = pickFirstStringField(tokenObj, ['plainToken', 'token', 'rawToken', 'secret']);
  }
  if (plainToken.length === 0) return null;

  let resolvedAgentName = pickFirstStringField(payloadObj, ['agentName', 'agent', 'name']);
  let resolvedModel = pickFirstStringField(payloadObj, ['model', 'defaultModel']);
  let resolvedRootIds = extractStringIdList(payloadObj.allowedRootIds);
  const nestedRecord = payloadObj.record ?? payloadObj.token;
  if (typeof nestedRecord === 'object' && nestedRecord !== null) {
    const recordObj = nestedRecord as Record<string, unknown>;
    if (resolvedAgentName.length === 0) {
      resolvedAgentName = pickFirstStringField(recordObj, ['agentName', 'agent', 'name']);
    }
    if (resolvedModel.length === 0) {
      resolvedModel = pickFirstStringField(recordObj, ['model', 'defaultModel']);
    }
    if (resolvedRootIds.length === 0) {
      resolvedRootIds = extractStringIdList(recordObj.allowedRootIds);
    }
  }
  if (resolvedAgentName.length === 0) {
    resolvedAgentName = fallbackAgentName;
  }
  if (resolvedModel.length === 0) {
    resolvedModel = fallbackModel;
  }
  if (resolvedRootIds.length === 0 && fallbackAllowedRootIds.length > 0) {
    resolvedRootIds = [...fallbackAllowedRootIds];
  }

  return {
    plainToken,
    agentName: resolvedAgentName,
    model: resolvedModel,
    allowedRootIds: resolvedRootIds,
  };
}

/**
 * 格式化令牌时间戳为紧凑中文时间文本（MM-DD HH:mm）。
 * @param epochMs 毫秒时间戳。
 * @returns 人类可读的紧凑时间文本。
 */
function formatTokenTimestamp(epochMs: number | undefined): string {
  if (epochMs === undefined || !Number.isFinite(epochMs) || epochMs <= 0) return '尚未使用';

  const dateObj = new Date(epochMs);
  const monthText = String(dateObj.getMonth() + 1).padStart(2, '0');
  const dayText = String(dateObj.getDate()).padStart(2, '0');
  const hourText = String(dateObj.getHours()).padStart(2, '0');
  const minuteText = String(dateObj.getMinutes()).padStart(2, '0');
  return `${monthText}-${dayText} ${hourText}:${minuteText}`;
}

/** 根目录多选范围选择器属性。 */
interface RootScopeSelectorProps {
  readonly label: string;                              /** 区域标题文案 */
  readonly rootItems: readonly ChecklistRootOption[];  /** 可选顶层根任务列表 */
  readonly selectedIds: readonly string[];             /** 当前已勾选的根任务 ID 列表 */
  readonly disabled?: boolean;                         /** 是否禁用交互 */
  readonly onChange: (nextIds: string[]) => void;      /** 勾选变更回调 */
}

/**
 * 可复用的顶层根目录多选勾选区（用于限制 AI 令牌或成员账号可见目录树，留空表示全部目录）。
 * @param props 根目录选项、当前已选 ID 列表与变更回调。
 * @returns 根目录勾选区元素。
 */
function RootScopeSelector(props: RootScopeSelectorProps): React.JSX.Element {
  const { label, rootItems, selectedIds, disabled = false, onChange } = props;

  return (
    <div className="chk-scope-picker">
      <div className="chk-scope-picker-head">
        <span className="chk-tokens-modal-field-label">{label}</span>
        {selectedIds.length > 0 && (
          <button
            type="button"
            className="chk-scope-clear-btn"
            disabled={disabled}
            onClick={() => onChange([])}
          >
            已选 {selectedIds.length} 个 · 清空（恢复全部）
          </button>
        )}
        {selectedIds.length === 0 && (
          <span className="chk-scope-all-hint">当前：🌐 全部目录</span>
        )}
      </div>

      {rootItems.length === 0 && (
        <div className="chk-scope-empty">暂无顶层根目录任务（留空即默认全部可见）</div>
      )}

      {rootItems.length > 0 && (
        <div className="chk-scope-grid">
          {rootItems.map((rootOption) => {
            const isChecked = selectedIds.includes(rootOption.id);
            let chipClass = 'chk-scope-option';
            if (isChecked) {
              chipClass = 'chk-scope-option is-checked';
            }
            return (
              <label key={rootOption.id} className={chipClass} title={`根目录 ID：${rootOption.id}`}>
                <input
                  type="checkbox"
                  className="chk-scope-checkbox"
                  checked={isChecked}
                  disabled={disabled}
                  onChange={() => {
                    onChange(toggleRootIdSelection(selectedIds, rootOption.id));
                  }}
                />
                <span className="chk-scope-option-title">{rootOption.title}</span>
                <code className="chk-scope-option-id">{formatRootIdTail(rootOption.id)}</code>
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * CTList（内容任务清单）双 Tab 管理弹窗（Tab 1：AI 协同令牌；Tab 2：成员与访客管理与目录权限）。
 * @param props 弹窗开关、默认 Tab、管理员标记、根目录列表与关闭回调。
 * @returns Portal 弹窗元素或 null。
 */
export function WorkerTokensModal(props: WorkerTokensModalProps): React.JSX.Element | null {
  const {
    open,
    initialTab = 'tokens',
    isBossAdmin = false,
    rootItems = [],
    onClose,
    onUnauthorized,
  } = props;

  const [activeTab, setActiveTab] = React.useState<WorkerTokensModalTab>('tokens');

  const [tokens, setTokens] = React.useState<WorkerTokenRecord[]>([]);
  const [loadingList, setLoadingList] = React.useState<boolean>(false);
  const [listError, setListError] = React.useState<string>('');

  const [agentNameDraft, setAgentNameDraft] = React.useState<string>('');
  const [modelDraft, setModelDraft] = React.useState<string>('');
  const [skillsDraft, setSkillsDraft] = React.useState<string>('');
  const [tokenScopeDraft, setTokenScopeDraft] = React.useState<string[]>([]);
  const [issuing, setIssuing] = React.useState<boolean>(false);
  const [formError, setFormError] = React.useState<string>('');

  const [issuedBanner, setIssuedBanner] = React.useState<NewlyIssuedTokenBanner | null>(null);
  const [revokingId, setRevokingId] = React.useState<string | null>(null);
  const [reissuingId, setReissuingId] = React.useState<string | null>(null);
  const [copiedKey, setCopiedKey] = React.useState<CopyFeedbackKey>('none');

  const [users, setUsers] = React.useState<ManagedUserRecord[]>([]);
  const [loadingUsers, setLoadingUsers] = React.useState<boolean>(false);
  const [usersError, setUsersError] = React.useState<string>('');
  const [newUsernameDraft, setNewUsernameDraft] = React.useState<string>('');
  const [newDisplayNameDraft, setNewDisplayNameDraft] = React.useState<string>('');
  const [newPasswordDraft, setNewPasswordDraft] = React.useState<string>('');
  const [newRoleDraft, setNewRoleDraft] = React.useState<'member' | 'guest'>('member');
  const [newUserScopeDraft, setNewUserScopeDraft] = React.useState<string[]>([]);
  const [creatingUser, setCreatingUser] = React.useState<boolean>(false);
  const [userFormError, setUserFormError] = React.useState<string>('');
  const [createdUserBanner, setCreatedUserBanner] = React.useState<NewlyCreatedUserBanner | null>(null);
  const [editingScopeUserId, setEditingScopeUserId] = React.useState<string | null>(null);
  const [editingScopeDraft, setEditingScopeDraft] = React.useState<string[]>([]);
  const [updatingUserId, setUpdatingUserId] = React.useState<string | null>(null);

  const copyTimerRef = React.useRef<number | null>(null);

  const skillDocUrl = React.useMemo(() => buildSkillDocUrl(), []);
  const serviceOriginUrl = React.useMemo(() => buildServiceOriginUrl(), []);
  const ctlistEntryUrl = React.useMemo(() => buildCtlistEntryUrl(serviceOriginUrl), [serviceOriginUrl]);
  const rootTitleMap = React.useMemo(() => {
    const titleMap = new Map<string, string>();
    for (const rootOption of rootItems) {
      titleMap.set(rootOption.id, rootOption.title);
    }
    return titleMap;
  }, [rootItems]);

  /** 清理复制状态提示定时器。 */
  const clearCopyTimer = React.useCallback((): void => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  /** 执行文本复制并短时点亮对应按钮反馈态。 */
  const triggerCopyWithFeedback = React.useCallback(
    async (feedbackKey: CopyFeedbackKey, textToCopy: string): Promise<void> => {
      const copiedOk = await copyTextToClipboard(textToCopy);
      if (!copiedOk) return;

      setCopiedKey(feedbackKey);
      clearCopyTimer();
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedKey('none');
        copyTimerRef.current = null;
      }, 2_000);
    },
    [clearCopyTimer],
  );

  /** 拉取全部已签发 AI 协同令牌列表。 */
  const loadTokenList = React.useCallback(async (): Promise<void> => {
    setLoadingList(true);
    setListError('');
    try {
      const payload = await requestTokensApi<unknown>({
        url: WORKER_TOKENS_API_URL,
        method: 'GET',
      });
      setTokens(extractTokenListFromPayload(payload));
    } catch (thrownError: unknown) {
      if (thrownError instanceof TokenModalHttpError && thrownError.statusCode === 401) {
        onClose();
        if (onUnauthorized !== undefined) {
          onUnauthorized();
        }
        return;
      }
      let message = '加载 AI 协同令牌列表失败';
      if (thrownError instanceof Error && thrownError.message.trim().length > 0) {
        message = thrownError.message.trim();
      }
      setListError(message);
    } finally {
      setLoadingList(false);
    }
  }, [onClose, onUnauthorized]);

  /** 拉取全部成员与访客账号列表（仅站点管理员可调用 GET ../api/users）。 */
  const loadUserList = React.useCallback(async (): Promise<void> => {
    if (!isBossAdmin) return;

    setLoadingUsers(true);
    setUsersError('');
    try {
      const payload = await requestTokensApi<unknown>({
        url: USERS_API_URL,
        method: 'GET',
      });
      setUsers(extractUserListFromPayload(payload));
    } catch (thrownError: unknown) {
      if (thrownError instanceof TokenModalHttpError && thrownError.statusCode === 401) {
        onClose();
        if (onUnauthorized !== undefined) {
          onUnauthorized();
        }
        return;
      }
      let message = '加载成员账号列表失败';
      if (thrownError instanceof Error && thrownError.message.trim().length > 0) {
        message = thrownError.message.trim();
      }
      setUsersError(message);
    } finally {
      setLoadingUsers(false);
    }
  }, [isBossAdmin, onClose, onUnauthorized]);

  //M 打开弹窗时同步初始 Tab 并拉取对应列表；关闭时清理一次性明文展示卡与定时器。
  React.useEffect(() => {
    if (!open) {
      setIssuedBanner(null);
      setCreatedUserBanner(null);
      setEditingScopeUserId(null);
      setFormError('');
      setUserFormError('');
      setCopiedKey('none');
      clearCopyTimer();
      return;
    }

    let nextTab: WorkerTokensModalTab = 'tokens';
    if (initialTab === 'users' && isBossAdmin) {
      nextTab = 'users';
    }
    setActiveTab(nextTab);
    void loadTokenList();
    if (isBossAdmin) {
      void loadUserList();
    }
    return () => {
      clearCopyTimer();
    };
  }, [open, initialTab, isBossAdmin, loadTokenList, loadUserList, clearCopyTimer]);

  //M 绑定 Escape 快捷键关闭弹窗。
  React.useEffect(() => {
    if (!open) return;

    const handleKeyDown = (keyboardEvent: KeyboardEvent): void => {
      if (keyboardEvent.key !== 'Escape') return;

      keyboardEvent.preventDefault();
      onClose();
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, onClose]);

  /** 提交签发新 AI 独立协同令牌请求（支持可选限定可见根目录）。 */
  const handleIssueToken = async (formEvent: React.FormEvent<HTMLFormElement>): Promise<void> => {
    formEvent.preventDefault();
    if (issuing) return;

    const cleanAgentName = agentNameDraft.trim();
    if (cleanAgentName.length === 0) {
      setFormError('请输入 AI 名称（如 Codex-1、Grok-Bot、Claude-132）');
      return;
    }

    const cleanModel = modelDraft.trim();
    const parsedSkills = parseSkillsInput(skillsDraft);
    const requestBody: Record<string, unknown> = {
      agentName: cleanAgentName,
      skills: parsedSkills,
    };
    if (cleanModel.length > 0) {
      requestBody.model = cleanModel;
    }
    if (tokenScopeDraft.length > 0) {
      requestBody.allowedRootIds = [...tokenScopeDraft];
    }

    setIssuing(true);
    setFormError('');
    try {
      const responsePayload = await requestTokensApi<unknown>({
        url: WORKER_TOKENS_API_URL,
        method: 'POST',
        body: requestBody,
      });
      const nextBanner = extractIssuedBannerFromPayload(
        responsePayload,
        cleanAgentName,
        cleanModel,
        tokenScopeDraft,
      );
      if (nextBanner !== null) {
        setIssuedBanner(nextBanner);
      }
      setAgentNameDraft('');
      setModelDraft('');
      setSkillsDraft('');
      setTokenScopeDraft([]);
      await loadTokenList();
    } catch (thrownError: unknown) {
      if (thrownError instanceof TokenModalHttpError && thrownError.statusCode === 401) {
        onClose();
        if (onUnauthorized !== undefined) {
          onUnauthorized();
        }
        return;
      }
      let message = '签发独立令牌失败';
      if (thrownError instanceof Error && thrownError.message.trim().length > 0) {
        message = thrownError.message.trim();
      }
      setFormError(message);
    } finally {
      setIssuing(false);
    }
  };

  /** 吊销指定已签发令牌。 */
  const handleRevokeToken = async (targetTokenId: string): Promise<void> => {
    if (revokingId !== null) return;

    setRevokingId(targetTokenId);
    setListError('');
    try {
      await requestTokensApi<unknown>({
        url: `${WORKER_TOKENS_API_URL}/${encodeURIComponent(targetTokenId)}`,
        method: 'DELETE',
      });
      await loadTokenList();
    } catch (thrownError: unknown) {
      if (thrownError instanceof TokenModalHttpError && thrownError.statusCode === 401) {
        onClose();
        if (onUnauthorized !== undefined) {
          onUnauthorized();
        }
        return;
      }
      let message = '吊销令牌失败';
      if (thrownError instanceof Error && thrownError.message.trim().length > 0) {
        message = thrownError.message.trim();
      }
      setListError(message);
    } finally {
      setRevokingId(null);
    }
  };

  /** 为旧版未落盘原文的令牌一键重建同名新令牌（保留原配置与根目录范围，开启永久展示）。 */
  const handleReissueToken = async (legacyItem: WorkerTokenRecord): Promise<void> => {
    if (reissuingId !== null || revokingId !== null) return;

    setReissuingId(legacyItem.id);
    setListError('');
    try {
      await requestTokensApi<unknown>({
        url: `${WORKER_TOKENS_API_URL}/${encodeURIComponent(legacyItem.id)}`,
        method: 'DELETE',
      });
      const reissueBody: Record<string, unknown> = {
        agentName: legacyItem.agentName,
        skills: [...legacyItem.skills],
      };
      if (legacyItem.model !== undefined && legacyItem.model.length > 0) {
        reissueBody.model = legacyItem.model;
      }
      const existingAllowedRootIds = legacyItem.allowedRootIds ?? [];
      if (existingAllowedRootIds.length > 0) {
        reissueBody.allowedRootIds = [...existingAllowedRootIds];
      }
      const responsePayload = await requestTokensApi<unknown>({
        url: WORKER_TOKENS_API_URL,
        method: 'POST',
        body: reissueBody,
      });
      const nextBanner = extractIssuedBannerFromPayload(
        responsePayload,
        legacyItem.agentName,
        legacyItem.model ?? '',
        existingAllowedRootIds,
      );
      if (nextBanner !== null) {
        setIssuedBanner(nextBanner);
      }
      await loadTokenList();
    } catch (thrownError: unknown) {
      if (thrownError instanceof TokenModalHttpError && thrownError.statusCode === 401) {
        onClose();
        if (onUnauthorized !== undefined) {
          onUnauthorized();
        }
        return;
      }
      let message = '重建同名令牌失败';
      if (thrownError instanceof Error && thrownError.message.trim().length > 0) {
        message = thrownError.message.trim();
      }
      setListError(message);
    } finally {
      setReissuingId(null);
    }
  };

  /** 新建成员或访客账号（POST ../api/users，携带可选 ctlistAllowedRootIds）。 */
  const handleCreateUser = async (formEvent: React.FormEvent<HTMLFormElement>): Promise<void> => {
    formEvent.preventDefault();
    if (creatingUser) return;

    const cleanUsername = newUsernameDraft.trim();
    if (cleanUsername.length < 2) {
      setUserFormError('用户名须为 2~32 位字母、数字、点、下划线或短横线');
      return;
    }
    if (newPasswordDraft.length < 6) {
      setUserFormError('初始密码长度须不少于 6 位');
      return;
    }

    const cleanDisplayName = newDisplayNameDraft.trim();
    const requestBody: Record<string, unknown> = {
      username: cleanUsername,
      password: newPasswordDraft,
      role: newRoleDraft,
    };
    if (cleanDisplayName.length > 0) {
      requestBody.displayName = cleanDisplayName;
    }
    if (newUserScopeDraft.length > 0) {
      requestBody.ctlistAllowedRootIds = [...newUserScopeDraft];
    }

    setCreatingUser(true);
    setUserFormError('');
    try {
      await requestTokensApi<unknown>({
        url: USERS_API_URL,
        method: 'POST',
        body: requestBody,
      });
      let resolvedDisplay = cleanUsername;
      if (cleanDisplayName.length > 0) {
        resolvedDisplay = cleanDisplayName;
      }
      setCreatedUserBanner({
        username: cleanUsername.toLowerCase(),
        displayName: resolvedDisplay,
        role: newRoleDraft,
        ctlistAllowedRootIds: [...newUserScopeDraft],
      });
      setNewUsernameDraft('');
      setNewDisplayNameDraft('');
      setNewPasswordDraft('');
      setNewRoleDraft('member');
      setNewUserScopeDraft([]);
      await loadUserList();
    } catch (thrownError: unknown) {
      if (thrownError instanceof TokenModalHttpError && thrownError.statusCode === 401) {
        onClose();
        if (onUnauthorized !== undefined) {
          onUnauthorized();
        }
        return;
      }
      let message = '创建成员账号失败';
      if (thrownError instanceof Error && thrownError.message.trim().length > 0) {
        message = thrownError.message.trim();
      }
      setUserFormError(message);
    } finally {
      setCreatingUser(false);
    }
  };

  /** 快捷切换成员账号启用/禁用状态（PATCH ../api/users/:id）。 */
  const handleToggleUserStatus = async (targetUser: ManagedUserRecord): Promise<void> => {
    if (updatingUserId !== null) return;

    let nextStatus = 'disabled';
    if (targetUser.status === 'disabled') {
      nextStatus = 'active';
    }
    setUpdatingUserId(targetUser.id);
    setUsersError('');
    try {
      await requestTokensApi<unknown>({
        url: `${USERS_API_URL}/${encodeURIComponent(targetUser.id)}`,
        method: 'PATCH',
        body: { status: nextStatus },
      });
      await loadUserList();
    } catch (thrownError: unknown) {
      if (thrownError instanceof TokenModalHttpError && thrownError.statusCode === 401) {
        onClose();
        if (onUnauthorized !== undefined) {
          onUnauthorized();
        }
        return;
      }
      let message = '更新账号状态失败';
      if (thrownError instanceof Error && thrownError.message.trim().length > 0) {
        message = thrownError.message.trim();
      }
      setUsersError(message);
    } finally {
      setUpdatingUserId(null);
    }
  };

  /** 展开或收起指定成员账号的 CTList 根目录权限内联编辑区。 */
  const handleToggleEditUserScope = (targetUser: ManagedUserRecord): void => {
    if (editingScopeUserId === targetUser.id) {
      setEditingScopeUserId(null);
      setEditingScopeDraft([]);
      return;
    }
    setEditingScopeUserId(targetUser.id);
    setEditingScopeDraft([...targetUser.ctlistAllowedRootIds]);
  };

  /** 保存成员账号的 CTList 授权可见根目录列表（空数组清空限制、恢复全局可见）。 */
  const handleSaveUserScope = async (targetUserId: string): Promise<void> => {
    if (updatingUserId !== null) return;

    setUpdatingUserId(targetUserId);
    setUsersError('');
    try {
      await requestTokensApi<unknown>({
        url: `${USERS_API_URL}/${encodeURIComponent(targetUserId)}`,
        method: 'PATCH',
        body: { ctlistAllowedRootIds: [...editingScopeDraft] },
      });
      setEditingScopeUserId(null);
      setEditingScopeDraft([]);
      await loadUserList();
    } catch (thrownError: unknown) {
      if (thrownError instanceof TokenModalHttpError && thrownError.statusCode === 401) {
        onClose();
        if (onUnauthorized !== undefined) {
          onUnauthorized();
        }
        return;
      }
      let message = '更新账号目录权限失败';
      if (thrownError instanceof Error && thrownError.message.trim().length > 0) {
        message = thrownError.message.trim();
      }
      setUsersError(message);
    } finally {
      setUpdatingUserId(null);
    }
  };

  if (!open) return null;

  let skillCopyLabel = '复制地址';
  if (copiedKey === 'skill') {
    skillCopyLabel = '✓ 已复制';
  }

  let promptCopyLabel = '📋 一键复制完整 AI 接入提示词';
  if (copiedKey === 'prompt') {
    promptCopyLabel = '✓ 已复制完整接入提示词';
  }

  let tokenCopyLabel = '复制令牌';
  if (copiedKey === 'token') {
    tokenCopyLabel = '✓ 已复制';
  }

  let cliCopyLabel = '复制监听命令';
  if (copiedKey === 'cli') {
    cliCopyLabel = '✓ 已复制';
  }

  let issueButtonLabel = '签发独立令牌';
  if (issuing) {
    issueButtonLabel = '签发中…';
  }

  let createUserBtnLabel = '创建成员账号';
  if (creatingUser) {
    createUserBtnLabel = '创建中…';
  }

  let issuedCliCommand = '';
  let issuedOnboardingPrompt = '';
  let issuedScopeSummary = buildScopeSummary({ allowedRootIds: [], rootTitleMap });
  if (issuedBanner !== null) {
    issuedCliCommand = buildWorkerCliCommand({
      token: issuedBanner.plainToken,
      agentName: issuedBanner.agentName,
      serviceUrl: serviceOriginUrl,
    });
    issuedOnboardingPrompt = buildAiOnboardingPrompt({
      token: issuedBanner.plainToken,
      agentName: issuedBanner.agentName,
      skillUrl: skillDocUrl,
      serviceUrl: serviceOriginUrl,
    });
    issuedScopeSummary = buildScopeSummary({
      allowedRootIds: issuedBanner.allowedRootIds,
      rootTitleMap,
    });
  }

  let activeTokenCount = 0;
  for (const tokenEntry of tokens) {
    if (!tokenEntry.revoked) {
      activeTokenCount += 1;
    }
  }

  let modalTitleText = '🔑 AI 协同令牌管理';
  let modalSubtitleText = '为每个外部 AI 实例签发独立令牌，支持按根目录隔离任务树可见范围';
  if (isBossAdmin) {
    modalTitleText = '🔑 AI 协同令牌与成员管理';
    modalSubtitleText = '统一管理外部 AI Worker 令牌及成员与访客账号的 CTList 根目录树访问权限';
  }

  let tokensTabClass = 'chk-modal-tab-btn';
  if (activeTab === 'tokens') {
    tokensTabClass = 'chk-modal-tab-btn is-active';
  }
  let usersTabClass = 'chk-modal-tab-btn';
  if (activeTab === 'users') {
    usersTabClass = 'chk-modal-tab-btn is-active';
  }

  let createdUserTemplateText = '';
  let createdUserScopeInfo = buildScopeSummary({ allowedRootIds: [], rootTitleMap });
  if (createdUserBanner !== null) {
    createdUserScopeInfo = buildScopeSummary({
      allowedRootIds: createdUserBanner.ctlistAllowedRootIds,
      rootTitleMap,
    });
    createdUserTemplateText = buildMemberLoginTemplate({
      ctlistUrl: ctlistEntryUrl,
      username: createdUserBanner.username,
      displayName: createdUserBanner.displayName,
      scopeText: createdUserScopeInfo.label,
    });
  }

  let createdUserCopyLabel = '📋 复制登录指引';
  if (copiedKey === 'new-user-template') {
    createdUserCopyLabel = '✓ 已复制登录指引';
  }

  const modalContent = (
    <div
      className="chk-tokens-modal-backdrop"
      role="presentation"
      onClick={onClose}
    >
      <div
        className="chk-tokens-modal-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="chk-tokens-modal-title"
        onClick={(clickEvent) => clickEvent.stopPropagation()}
      >
        <header className="chk-tokens-modal-head">
          <div className="chk-tokens-modal-title-group">
            <h2 id="chk-tokens-modal-title" className="chk-tokens-modal-title">
              {modalTitleText}
            </h2>
            <p className="chk-tokens-modal-subtitle">{modalSubtitleText}</p>
          </div>
          <button
            type="button"
            className="chk-tokens-modal-close"
            aria-label="关闭管理弹窗"
            onClick={onClose}
          >
            ✕
          </button>
        </header>

        {isBossAdmin && (
          <div className="chk-modal-tabs" role="tablist" aria-label="权限管理分组">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'tokens'}
              className={tokensTabClass}
              onClick={() => setActiveTab('tokens')}
            >
              🤖 AI 协同令牌（{activeTokenCount}）
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'users'}
              className={usersTabClass}
              onClick={() => {
                setActiveTab('users');
                if (users.length === 0 && !loadingUsers) {
                  void loadUserList();
                }
              }}
            >
              👥 成员与访客管理（{users.length}）
            </button>
          </div>
        )}

        <div className="chk-tokens-modal-body">
          {activeTab === 'tokens' && (
            <>
              {/* 顶部静态 Skill 说明页直达链接（#915） */}
              <section className="chk-tokens-modal-skill-bar" aria-label="AI 协同 Skill 说明页">
                <div className="chk-tokens-modal-skill-info">
                  <span className="chk-tokens-modal-skill-badge">📘 Skill 接入规范</span>
                  <a
                    className="chk-tokens-modal-skill-link"
                    href={skillDocUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    title="在新标签页打开 CTList（内容任务清单）多 AI 协同 Skill 说明文档"
                  >
                    {skillDocUrl}
                  </a>
                </div>
                <button
                  type="button"
                  className="chk-tokens-modal-copy-btn"
                  onClick={() => {
                    void triggerCopyWithFeedback('skill', skillDocUrl);
                  }}
                >
                  {skillCopyLabel}
                </button>
              </section>

              {/* 一次性明文令牌与一键接入提示词 / CLI 启动命令展示卡 */}
              {issuedBanner !== null && (
                <section className="chk-tokens-modal-once-card" aria-live="polite">
                  <div className="chk-tokens-modal-once-head">
                    <div className="chk-tokens-modal-once-title">
                      <span>✨ 已为「{issuedBanner.agentName}」签发独立令牌</span>
                      {issuedBanner.model.length > 0 && (
                        <span className="chk-tokens-modal-model-chip">{issuedBanner.model}</span>
                      )}
                      <span
                        className="chk-scope-badge"
                        title={issuedScopeSummary.tooltip}
                      >
                        {issuedScopeSummary.label}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="chk-tokens-modal-once-dismiss"
                      onClick={() => setIssuedBanner(null)}
                    >
                      收起提示
                    </button>
                  </div>
                  <p className="chk-tokens-modal-once-ok">
                    ✓ 令牌已持久保存，刷新或重开弹窗后仍会在下方「已签发令牌」列表中一直展示，随时可一键复制。
                  </p>

                  <div className="chk-tokens-modal-prompt-bar">
                    <button
                      type="button"
                      className="chk-tokens-modal-primary-copy-btn"
                      onClick={() => {
                        void triggerCopyWithFeedback('prompt', issuedOnboardingPrompt);
                      }}
                    >
                      {promptCopyLabel}
                    </button>
                    <span className="chk-tokens-modal-prompt-hint">
                      包含 Skill 说明页地址、独立 Token 与后台监听指令，直接粘贴给 Codex / Grok / Claude 即可上线
                    </span>
                  </div>

                  <div className="chk-tokens-modal-code-row">
                    <span className="chk-tokens-modal-code-label">独立令牌</span>
                    <code className="chk-tokens-modal-code-val">{issuedBanner.plainToken}</code>
                    <button
                      type="button"
                      className="chk-tokens-modal-copy-btn"
                      onClick={() => {
                        void triggerCopyWithFeedback('token', issuedBanner.plainToken);
                      }}
                    >
                      {tokenCopyLabel}
                    </button>
                  </div>

                  <div className="chk-tokens-modal-code-row">
                    <span className="chk-tokens-modal-code-label">监听命令</span>
                    <code className="chk-tokens-modal-code-val">{issuedCliCommand}</code>
                    <button
                      type="button"
                      className="chk-tokens-modal-copy-btn"
                      onClick={() => {
                        void triggerCopyWithFeedback('cli', issuedCliCommand);
                      }}
                    >
                      {cliCopyLabel}
                    </button>
                  </div>
                </section>
              )}

              {/* 签发新 AI 令牌表单 */}
              <form
                className="chk-tokens-modal-form"
                onSubmit={(formEvent) => {
                  void handleIssueToken(formEvent);
                }}
              >
                <div className="chk-tokens-modal-section-title">签发新 AI 令牌</div>
                <div className="chk-tokens-modal-form-grid">
                  <label className="chk-tokens-modal-field">
                    <span className="chk-tokens-modal-field-label">
                      AI 名称 <span className="chk-tokens-modal-req">*</span>
                    </span>
                    <input
                      type="text"
                      className="chk-tokens-modal-input"
                      placeholder="如 Codex-1、Grok-Bot、Claude-132"
                      value={agentNameDraft}
                      disabled={issuing}
                      onChange={(changeEvent) => setAgentNameDraft(changeEvent.target.value)}
                    />
                  </label>

                  <label className="chk-tokens-modal-field">
                    <span className="chk-tokens-modal-field-label">默认模型（可选）</span>
                    <input
                      type="text"
                      className="chk-tokens-modal-input"
                      placeholder="如 gpt-5.3-codex / grok-4"
                      value={modelDraft}
                      disabled={issuing}
                      onChange={(changeEvent) => setModelDraft(changeEvent.target.value)}
                    />
                  </label>

                  <label className="chk-tokens-modal-field is-full">
                    <span className="chk-tokens-modal-field-label">擅长技能标签（逗号分隔，可选）</span>
                    <input
                      type="text"
                      className="chk-tokens-modal-input"
                      placeholder="如 前端, TypeScript, 测试"
                      value={skillsDraft}
                      disabled={issuing}
                      onChange={(changeEvent) => setSkillsDraft(changeEvent.target.value)}
                    />
                  </label>

                  <div className="chk-tokens-modal-field is-full">
                    <RootScopeSelector
                      label="限定可见根目录（留空=全部目录）"
                      rootItems={rootItems}
                      selectedIds={tokenScopeDraft}
                      disabled={issuing}
                      onChange={setTokenScopeDraft}
                    />
                  </div>
                </div>

                {formError.length > 0 && (
                  <div className="chk-tokens-modal-error" role="alert">
                    {formError}
                  </div>
                )}

                <div className="chk-tokens-modal-form-actions">
                  <button
                    type="submit"
                    className="chk-tokens-modal-submit-btn"
                    disabled={issuing}
                  >
                    {issueButtonLabel}
                  </button>
                </div>
              </form>

              {/* 已签发令牌列表 */}
              <section className="chk-tokens-modal-list-section" aria-label="已签发令牌列表">
                <div className="chk-tokens-modal-list-head">
                  <span className="chk-tokens-modal-section-title">
                    已签发令牌（有效 {activeTokenCount} / 共 {tokens.length}）
                  </span>
                  <button
                    type="button"
                    className="chk-tokens-modal-refresh-btn"
                    disabled={loadingList}
                    onClick={() => {
                      void loadTokenList();
                    }}
                  >
                    ↻ 刷新
                  </button>
                </div>

                {listError.length > 0 && (
                  <div className="chk-tokens-modal-error" role="alert">
                    {listError}
                  </div>
                )}

                {loadingList && tokens.length === 0 && (
                  <div className="chk-tokens-modal-empty">正在加载已签发令牌…</div>
                )}

                {!loadingList && tokens.length === 0 && listError.length === 0 && (
                  <div className="chk-tokens-modal-empty">
                    尚未签发任何独立 AI 协同令牌，可在上方表单为外部 AI 实例快速签发。
                  </div>
                )}

                {tokens.length > 0 && (
                  <div className="chk-tokens-modal-list">
                    {tokens.map((tokenItem) => {
                      const isItemRevoking = revokingId === tokenItem.id;
                      const isItemReissuing = reissuingId === tokenItem.id;
                      const hasPlainToken = !tokenItem.revoked
                        && tokenItem.tokenPlain !== undefined
                        && tokenItem.tokenPlain.length > 0;
                      const plainTokenText = tokenItem.tokenPlain ?? '';
                      const tokenScopeInfo = buildScopeSummary({
                        allowedRootIds: tokenItem.allowedRootIds ?? [],
                        rootTitleMap,
                      });
                      let scopeBadgeClass = 'chk-scope-badge';
                      if (tokenScopeInfo.restricted) {
                        scopeBadgeClass = 'chk-scope-badge is-restricted';
                      }

                      let statusLabel = '有效';
                      let statusClass = 'chk-tokens-modal-status is-active';
                      if (tokenItem.revoked) {
                        statusLabel = '已吊销';
                        statusClass = 'chk-tokens-modal-status is-revoked';
                      }

                      let rowClass = 'chk-tokens-modal-item';
                      if (tokenItem.revoked) {
                        rowClass = 'chk-tokens-modal-item is-revoked';
                      }

                      let revokeBtnLabel = '吊销';
                      if (isItemRevoking) {
                        revokeBtnLabel = '吊销中…';
                      }

                      let reissueBtnLabel = '↻ 重建同名令牌（开启一直展示）';
                      if (isItemReissuing) {
                        reissueBtnLabel = '重建中…';
                      }

                      const itemPromptKey = `item:${tokenItem.id}:prompt`;
                      const itemTokenKey = `item:${tokenItem.id}:token`;
                      const itemCliKey = `item:${tokenItem.id}:cli`;

                      let itemPromptLabel = '📋 一键复制完整 AI 接入提示词';
                      if (copiedKey === itemPromptKey) {
                        itemPromptLabel = '✓ 已复制接入提示词';
                      }

                      let itemTokenLabel = '复制令牌';
                      if (copiedKey === itemTokenKey) {
                        itemTokenLabel = '✓ 已复制';
                      }

                      let itemCliLabel = '复制监听命令';
                      if (copiedKey === itemCliKey) {
                        itemCliLabel = '✓ 已复制';
                      }

                      let itemCliCommand = '';
                      let itemOnboardingPrompt = '';
                      if (hasPlainToken) {
                        itemCliCommand = buildWorkerCliCommand({
                          token: plainTokenText,
                          agentName: tokenItem.agentName,
                          serviceUrl: serviceOriginUrl,
                        });
                        itemOnboardingPrompt = buildAiOnboardingPrompt({
                          token: plainTokenText,
                          agentName: tokenItem.agentName,
                          skillUrl: skillDocUrl,
                          serviceUrl: serviceOriginUrl,
                        });
                      }

                      return (
                        <div key={tokenItem.id} className={rowClass}>
                          <div className="chk-tokens-modal-item-head">
                            <div className="chk-tokens-modal-item-main">
                              <div className="chk-tokens-modal-item-top">
                                <span className="chk-tokens-modal-agent-name">🤖 {tokenItem.agentName}</span>
                                {tokenItem.model !== undefined && tokenItem.model.length > 0 && (
                                  <span className="chk-tokens-modal-model-chip">{tokenItem.model}</span>
                                )}
                                <span className={statusClass}>{statusLabel}</span>
                                <span className={scopeBadgeClass} title={tokenScopeInfo.tooltip}>
                                  {tokenScopeInfo.label}
                                </span>
                              </div>

                              {tokenItem.skills.length > 0 && (
                                <div className="chk-tokens-modal-skills-row">
                                  {tokenItem.skills.map((skillTag) => (
                                    <span key={skillTag} className="chk-tokens-modal-skill-pill">
                                      {skillTag}
                                    </span>
                                  ))}
                                </div>
                              )}

                              <div className="chk-tokens-modal-item-meta">
                                {!hasPlainToken && (
                                  <>
                                    <code className="chk-tokens-modal-prefix">{tokenItem.tokenPrefix}</code>
                                    <span className="chk-tokens-modal-meta-dot" aria-hidden="true">·</span>
                                  </>
                                )}
                                <span>最近活跃：{formatTokenTimestamp(tokenItem.lastUsedAt)}</span>
                                {tokenItem.createdAt !== undefined && (
                                  <>
                                    <span className="chk-tokens-modal-meta-dot" aria-hidden="true">·</span>
                                    <span>签发于：{formatTokenTimestamp(tokenItem.createdAt)}</span>
                                  </>
                                )}
                              </div>
                            </div>

                            <div className="chk-tokens-modal-item-actions">
                              {!tokenItem.revoked && (
                                <button
                                  type="button"
                                  className="chk-tokens-modal-revoke-btn"
                                  disabled={revokingId !== null || reissuingId !== null}
                                  onClick={() => {
                                    void handleRevokeToken(tokenItem.id);
                                  }}
                                >
                                  {revokeBtnLabel}
                                </button>
                              )}
                            </div>
                          </div>

                          {hasPlainToken && (
                            <div className="chk-tokens-modal-item-secrets">
                              <div className="chk-tokens-modal-code-row">
                                <span className="chk-tokens-modal-code-label">独立令牌</span>
                                <code className="chk-tokens-modal-code-val">{plainTokenText}</code>
                                <button
                                  type="button"
                                  className="chk-tokens-modal-copy-btn"
                                  onClick={() => {
                                    void triggerCopyWithFeedback(itemTokenKey, plainTokenText);
                                  }}
                                >
                                  {itemTokenLabel}
                                </button>
                              </div>

                              <div className="chk-tokens-modal-code-row">
                                <span className="chk-tokens-modal-code-label">监听命令</span>
                                <code className="chk-tokens-modal-code-val">{itemCliCommand}</code>
                                <button
                                  type="button"
                                  className="chk-tokens-modal-copy-btn"
                                  onClick={() => {
                                    void triggerCopyWithFeedback(itemCliKey, itemCliCommand);
                                  }}
                                >
                                  {itemCliLabel}
                                </button>
                              </div>

                              <div className="chk-tokens-modal-item-prompt-row">
                                <button
                                  type="button"
                                  className="chk-tokens-modal-primary-copy-btn"
                                  onClick={() => {
                                    void triggerCopyWithFeedback(itemPromptKey, itemOnboardingPrompt);
                                  }}
                                >
                                  {itemPromptLabel}
                                </button>
                              </div>
                            </div>
                          )}

                          {!tokenItem.revoked && !hasPlainToken && (
                            <div className="chk-tokens-modal-item-legacy-row">
                              <span className="chk-tokens-modal-legacy-hint">
                                此令牌由旧版本签发，当时未在本地保存原文。点右侧一键重建即可永久展示与复制：
                              </span>
                              <button
                                type="button"
                                className="chk-tokens-modal-copy-btn"
                                disabled={revokingId !== null || reissuingId !== null}
                                onClick={() => {
                                  void handleReissueToken(tokenItem);
                                }}
                              >
                                {reissueBtnLabel}
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            </>
          )}

          {activeTab === 'users' && isBossAdmin && (
            <>
              {/* 新建成员账号成功提示卡 */}
              {createdUserBanner !== null && (
                <section className="chk-tokens-modal-once-card" aria-live="polite">
                  <div className="chk-tokens-modal-once-head">
                    <div className="chk-tokens-modal-once-title">
                      <span>✨ 已开通成员账号「{createdUserBanner.displayName}」</span>
                      <code className="chk-tokens-modal-prefix">@{createdUserBanner.username}</code>
                      <span className="chk-scope-badge" title={createdUserScopeInfo.tooltip}>
                        {createdUserScopeInfo.label}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="chk-tokens-modal-once-dismiss"
                      onClick={() => setCreatedUserBanner(null)}
                    >
                      收起提示
                    </button>
                  </div>
                  <p className="chk-tokens-modal-once-ok">
                    ✓ 可一键复制下方登录指引发送给协作成员（含 CTList 入口链接与用户名，不含密码与管理员凭证）。
                  </p>
                  <div className="chk-tokens-modal-prompt-bar">
                    <button
                      type="button"
                      className="chk-tokens-modal-primary-copy-btn"
                      onClick={() => {
                        void triggerCopyWithFeedback('new-user-template', createdUserTemplateText);
                      }}
                    >
                      {createdUserCopyLabel}
                    </button>
                  </div>
                </section>
              )}

              {/* 新建成员或访客账号表单 */}
              <form
                className="chk-tokens-modal-form"
                onSubmit={(formEvent) => {
                  void handleCreateUser(formEvent);
                }}
              >
                <div className="chk-tokens-modal-section-title">新建成员账号</div>
                <div className="chk-tokens-modal-form-grid">
                  <label className="chk-tokens-modal-field">
                    <span className="chk-tokens-modal-field-label">
                      登录用户名 <span className="chk-tokens-modal-req">*</span>
                    </span>
                    <input
                      type="text"
                      className="chk-tokens-modal-input"
                      placeholder="2~32 位英文/数字，如 alice"
                      value={newUsernameDraft}
                      disabled={creatingUser}
                      onChange={(changeEvent) => setNewUsernameDraft(changeEvent.target.value)}
                    />
                  </label>

                  <label className="chk-tokens-modal-field">
                    <span className="chk-tokens-modal-field-label">显示名（可选）</span>
                    <input
                      type="text"
                      className="chk-tokens-modal-input"
                      placeholder="如 小明（默认同用户名）"
                      value={newDisplayNameDraft}
                      disabled={creatingUser}
                      onChange={(changeEvent) => setNewDisplayNameDraft(changeEvent.target.value)}
                    />
                  </label>

                  <label className="chk-tokens-modal-field">
                    <span className="chk-tokens-modal-field-label">
                      初始密码（≥6 位） <span className="chk-tokens-modal-req">*</span>
                    </span>
                    <input
                      type="password"
                      className="chk-tokens-modal-input"
                      placeholder="请输入至少 6 位初始密码"
                      autoComplete="new-password"
                      value={newPasswordDraft}
                      disabled={creatingUser}
                      onChange={(changeEvent) => setNewPasswordDraft(changeEvent.target.value)}
                    />
                  </label>

                  <label className="chk-tokens-modal-field">
                    <span className="chk-tokens-modal-field-label">角色</span>
                    <select
                      className="chk-tokens-modal-input"
                      value={newRoleDraft}
                      disabled={creatingUser}
                      onChange={(changeEvent) => {
                        let nextRole: 'member' | 'guest' = 'member';
                        if (changeEvent.target.value === 'guest') {
                          nextRole = 'guest';
                        }
                        setNewRoleDraft(nextRole);
                      }}
                    >
                      <option value="member">member（协作成员）</option>
                      <option value="guest">guest（受限外部访问）</option>
                    </select>
                  </label>

                  <div className="chk-tokens-modal-field is-full">
                    <RootScopeSelector
                      label="授权可见根目录（留空=全部目录）"
                      rootItems={rootItems}
                      selectedIds={newUserScopeDraft}
                      disabled={creatingUser}
                      onChange={setNewUserScopeDraft}
                    />
                  </div>
                </div>

                {userFormError.length > 0 && (
                  <div className="chk-tokens-modal-error" role="alert">
                    {userFormError}
                  </div>
                )}

                <div className="chk-tokens-modal-form-actions">
                  <button
                    type="submit"
                    className="chk-tokens-modal-submit-btn"
                    disabled={creatingUser}
                  >
                    {createUserBtnLabel}
                  </button>
                </div>
              </form>

              {/* 现有成员账号列表 */}
              <section className="chk-tokens-modal-list-section" aria-label="成员账号列表">
                <div className="chk-tokens-modal-list-head">
                  <span className="chk-tokens-modal-section-title">
                    现有账号（共 {users.length} 个）
                  </span>
                  <button
                    type="button"
                    className="chk-tokens-modal-refresh-btn"
                    disabled={loadingUsers}
                    onClick={() => {
                      void loadUserList();
                    }}
                  >
                    ↻ 刷新
                  </button>
                </div>

                {usersError.length > 0 && (
                  <div className="chk-tokens-modal-error" role="alert">
                    {usersError}
                  </div>
                )}

                {loadingUsers && users.length === 0 && (
                  <div className="chk-tokens-modal-empty">正在加载成员账号列表…</div>
                )}

                {!loadingUsers && users.length === 0 && usersError.length === 0 && (
                  <div className="chk-tokens-modal-empty">暂无成员账号记录</div>
                )}

                {users.length > 0 && (
                  <div className="chk-tokens-modal-list">
                    {users.map((userEntry) => {
                      const isAdminRow = userEntry.role === 'boss_admin';
                      const isDisabledRow = userEntry.status === 'disabled';
                      const isEditingThisUser = editingScopeUserId === userEntry.id;
                      const isUpdatingThisUser = updatingUserId === userEntry.id;

                      const userScopeInfo = buildScopeSummary({
                        allowedRootIds: userEntry.ctlistAllowedRootIds,
                        rootTitleMap,
                      });
                      let userScopeLabel = userScopeInfo.label;
                      let userScopeTooltip = userScopeInfo.tooltip;
                      let userScopeClass = 'chk-scope-badge';
                      if (isAdminRow) {
                        userScopeLabel = '🛡️ 站点管理员（全目录）';
                        userScopeTooltip = '站点管理员始终可访问全部目录';
                      }
                      if (!isAdminRow && userScopeInfo.restricted) {
                        userScopeClass = 'chk-scope-badge is-restricted';
                      }

                      let userStatusLabel = '启用';
                      let userStatusClass = 'chk-tokens-modal-status is-active';
                      if (isDisabledRow) {
                        userStatusLabel = '已禁用';
                        userStatusClass = 'chk-tokens-modal-status is-revoked';
                      }

                      let userCardClass = 'chk-tokens-modal-item';
                      if (isDisabledRow) {
                        userCardClass = 'chk-tokens-modal-item is-revoked';
                      }

                      let toggleStatusLabel = '禁用';
                      if (isDisabledRow) {
                        toggleStatusLabel = '启用';
                      }
                      if (isUpdatingThisUser) {
                        toggleStatusLabel = '处理中…';
                      }

                      const copyTemplateKey = `user:${userEntry.id}:template`;
                      let copyTemplateLabel = '📋 复制登录指引';
                      if (copiedKey === copyTemplateKey) {
                        copyTemplateLabel = '✓ 已复制';
                      }
                      const userTemplateText = buildMemberLoginTemplate({
                        ctlistUrl: ctlistEntryUrl,
                        username: userEntry.username,
                        displayName: userEntry.displayName,
                        scopeText: userScopeLabel,
                      });

                      let scopeBtnLabel = '📂 目录权限';
                      if (isEditingThisUser) {
                        scopeBtnLabel = '收起编辑';
                      }

                      let scopeCountText = String(userEntry.ctlistAllowedRootIds.length);
                      if (isAdminRow) {
                        scopeCountText = '不限';
                      }

                      return (
                        <div key={userEntry.id} className={userCardClass}>
                          <div className="chk-tokens-modal-item-head">
                            <div className="chk-tokens-modal-item-main">
                              <div className="chk-tokens-modal-item-top">
                                <span className="chk-tokens-modal-agent-name">👤 {userEntry.displayName}</span>
                                <code className="chk-tokens-modal-prefix">@{userEntry.username}</code>
                                <span className="chk-tokens-modal-model-chip">
                                  {formatUserRoleLabel(userEntry.role)}
                                </span>
                                <span className={userStatusClass}>{userStatusLabel}</span>
                                <span className={userScopeClass} title={userScopeTooltip}>
                                  {userScopeLabel}
                                </span>
                              </div>
                              <div className="chk-tokens-modal-item-meta">
                                <span>授权根目录数：{scopeCountText}</span>
                                {userEntry.createdAt !== undefined && (
                                  <>
                                    <span className="chk-tokens-modal-meta-dot" aria-hidden="true">·</span>
                                    <span>创建于：{formatTokenTimestamp(userEntry.createdAt)}</span>
                                  </>
                                )}
                              </div>
                            </div>

                            {!isAdminRow && (
                              <div className="chk-user-row-actions">
                                <button
                                  type="button"
                                  className="chk-tokens-modal-copy-btn"
                                  onClick={() => {
                                    void triggerCopyWithFeedback(copyTemplateKey, userTemplateText);
                                  }}
                                >
                                  {copyTemplateLabel}
                                </button>
                                <button
                                  type="button"
                                  className="chk-tokens-modal-copy-btn"
                                  disabled={updatingUserId !== null}
                                  onClick={() => handleToggleEditUserScope(userEntry)}
                                >
                                  {scopeBtnLabel}
                                </button>
                                <button
                                  type="button"
                                  className="chk-tokens-modal-revoke-btn"
                                  disabled={updatingUserId !== null}
                                  onClick={() => {
                                    void handleToggleUserStatus(userEntry);
                                  }}
                                >
                                  {toggleStatusLabel}
                                </button>
                              </div>
                            )}
                          </div>

                          {!isAdminRow && isEditingThisUser && (
                            <div className="chk-user-scope-editor">
                              <RootScopeSelector
                                label={`编辑「${userEntry.displayName}」授权可见根目录（留空=恢复全部目录）`}
                                rootItems={rootItems}
                                selectedIds={editingScopeDraft}
                                disabled={isUpdatingThisUser}
                                onChange={setEditingScopeDraft}
                              />
                              <div className="chk-user-scope-editor-actions">
                                <button
                                  type="button"
                                  className="chk-tokens-modal-copy-btn"
                                  disabled={isUpdatingThisUser}
                                  onClick={() => {
                                    setEditingScopeUserId(null);
                                    setEditingScopeDraft([]);
                                  }}
                                >
                                  取消
                                </button>
                                <button
                                  type="button"
                                  className="chk-tokens-modal-submit-btn"
                                  disabled={isUpdatingThisUser}
                                  onClick={() => {
                                    void handleSaveUserScope(userEntry.id);
                                  }}
                                >
                                  {isUpdatingThisUser && '保存中…'}
                                  {!isUpdatingThisUser && '保存目录权限'}
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );

  return reactDom.createPortal(modalContent, document.body);
}
