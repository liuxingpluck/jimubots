/**
 * 极简独立清单插件（Cordis Service: checklist）：
 * - 单文件 JSON 原子存储（`<dataDir>/checklist/items.json`，写 `.tmp` 后 `renameSync` 覆盖），零 SQLite 表；
 * - 支持 Jupyter 块式（Cell）人机平等共写流，并自动将旧版无 `blocks` 的 `content` 无损投影为首块；
 * - 提供受 SEC-01 `requireVerified` 保护的清单项与原子块 REST 接口；
 * - 自托管 `/checklist` 相对 302 跳转、`/checklist/` 与 `/checklist/assets/*` 独立静态页（严守 SEC-03）。
 */
import * as crypto from 'node:crypto';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as cordis from 'cordis';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { JimuHttpServer } from '../../Server.ts';
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';
import type * as authPlugin from '../auth/index.ts';
import type * as relayPlugin from '../collab/Relay.ts';
import type * as notifyPlugin from '../web-api/Notify.ts';

declare module 'cordis' {
  interface Context {
    checklist: ChecklistService;    /** 极简独立清单单文件 JSON 存储与静态托管服务 */
  }
  interface Events {
    'ctlist/decision-created'(payload: ChecklistDecisionCreatedEvent): void;      /** 统一决策卡片创建事件 */
    'ctlist/decision-resolved'(payload: ChecklistDecisionResolvedEvent): void;    /** 管理员决策拍板定案事件 */
    'ctlist/item-dispatched'(payload: ChecklistItemDispatchedEvent): void;        /** 清单任务派单外部 AI 事件 */
  }
}

/** 块作者角色类型（人写 / AI 写）。 */
export type ChecklistBlockAuthorRole = 'human' | 'ai';

/** 块级审核状态类型（通过 / 打回修改 / 批注评论）。 */
export type ChecklistBlockReviewStatus = 'approved' | 'changes_requested' | 'commented';

/** 块级审核反馈标注记录（附着在单块上，供管理员审核并触发 AI 及时响应）。 */
export interface ChecklistBlockReview {
  readonly status: ChecklistBlockReviewStatus;    /** 审核状态（approved/changes_requested/commented） */
  readonly note?: string;                         /** 管理员批注说明（≤500 字符） */
  readonly reviewer: string;                      /** 审核人名称 */
  readonly reviewedAt: number;                    /** 审核毫秒时间戳 */
}

/** 知识文档引用块（`type: 'kb_ref'`）结构化载荷定义。 */
export interface ChecklistKbRefBlockData {
  readonly docId: string;             /** 目标知识文档唯一标识（仅允许 ^[a-zA-Z0-9._-]{1,128}$ 且禁止 .. 与斜杠） */
  readonly title?: string;            /** 可选知识文档标题冗余副本（供离线预览与全文检索） */
  readonly headingAnchor?: string;    /** 可选知识文档小节锚点 */
  readonly urn?: string;              /** 自动归一化后的标准三栏 URN（jimu://kb/<docId>） */
}

/** Jupyter 块式共写单块（Cell）记录（支持一信息多视角 `views`、默认优先展示引擎 `type`、知识引用 `kb_ref` 与审核反馈）。 */
export interface ChecklistBlock {
  readonly id: string;                              /** 块唯一 ID（格式 blk_<10hex>） */
  readonly type?: string;                           /** 默认优先展示引擎标识（默认 markdown，支持 kb_ref 等） */
  readonly title?: string;                          /** 可选块级标题（最长 160 字符，空值不持久化） */
  readonly author: string;                          /** 块作者名称（如 用户 / AI） */
  readonly authorRole: ChecklistBlockAuthorRole;    /** 块作者角色（human 人写 / ai AI 写） */
  readonly content: string;                         /** Markdown 正文内容或摘录说明 */
  readonly data?: Record<string, unknown>;          /** 可选结构化 JSON 载荷（如画布节点边、导图树或 kb_ref 引用元数据） */
  readonly views?: Record<string, unknown>;         /** 可选多视角存储映射（按视角键存文本或结构化对象） */
  readonly review?: ChecklistBlockReview;           /** 可选管理员审核标注记录 */
  readonly createdAt: number;                       /** 创建毫秒时间戳 */
  readonly updatedAt: number;                       /** 最近修改毫秒时间戳 */
}

/** 清单任务多 AI 协同原子占坑租约锁记录。 */
export interface ChecklistItemClaim {
  readonly agent: string;         /** 当前认领该任务的 AI/执行者名称 */
  readonly claimedAt: number;     /** 首次占坑毫秒时间戳 */
  readonly leaseUntil: number;    /** 租约过期毫秒时间戳（超时自动释放防死锁） */
  readonly note?: string;         /** 可选工作说明（≤200 字符） */
}

/** 多 AI 竞标单条申标方案记录。 */
export interface ChecklistAuctionBid {
  readonly agent: string;          /** 竞标 AI 名称 */
  readonly model: string;          /** 拟使用模型 */
  readonly skills: string[];       /** 自述擅长技能标签 */
  readonly tools: string[];        /** 拟使用工具（如 AOBB / bash / web） */
  readonly plan: string;           /** 执行思路简述（≤600 字符） */
  readonly submittedAt: number;    /** 申标毫秒时间戳 */
}

/** 多 AI 竞标票选单条投票记录。 */
export interface ChecklistAuctionVote {
  readonly voter: string;          /** 投票 AI 名称（必须是本轮竞标者之一） */
  readonly targetAgent: string;    /** 被投 AI 名称（必须是本轮竞标者之一，可投己可投人） */
  readonly reason?: string;        /** 可选投票理由（≤300 字符） */
  readonly votedAt: number;        /** 投票毫秒时间戳 */
}

/** 多 AI 5 秒抢标窗口与公平票选仲裁状态记录。 */
export interface ChecklistAuctionState {
  readonly status: 'bidding' | 'voting' | 'decided';    /** 竞标状态 */
  readonly openedAt: number;                            /** 首标开启毫秒时间戳 */
  readonly bidWindowMs: number;                         /** 抢标窗口时长（默认 5000ms，范围 [20, 120000]） */
  readonly bidEndsAt: number;                           /** 抢标截止毫秒时间戳 */
  readonly voteWindowMs: number;                        /** 投票窗口时长（默认 15000ms，范围 [20, 120000]） */
  readonly voteEndsAt: number;                          /** 投票截止毫秒时间戳 */
  readonly bids: ChecklistAuctionBid[];                 /** 窗口内全部竞标方案 */
  readonly votes: ChecklistAuctionVote[];               /** 已收到的投票列表 */
  readonly winner?: string;                             /** 最终胜出执行者 */
  readonly decidedAt?: number;                          /** 结算毫秒时间戳 */
  readonly decisionSummary?: string;                    /** 胜出与平票破冰说明 */
}

/** 统一决策卡片状态类型（待拍板 / 已拍板）。 */
export type ChecklistDecisionStatus = 'pending' | 'resolved';

/** 统一决策卡片单个备选拍板方案。 */
export interface ChecklistDecisionOption {
  readonly key: string;              /** 选项唯一标识键（1~64 字符） */
  readonly label: string;            /** 选项按钮展示文案（1~80 字符） */
  readonly recommended?: boolean;    /** 是否为建议推荐方案标识 */
}

/** 附着于 CTList 任务节点上的统一决策拍板中心数据结构（落盘于 `items.json`，零 DB 迁移）。 */
export interface ChecklistItemDecision {
  readonly status: ChecklistDecisionStatus;       /** 当前决策状态（pending / resolved） */
  readonly summary: string;                       /** 决策背景简述（≤2000 字符） */
  readonly options: ChecklistDecisionOption[];    /** 可供点选的方案列表（1~8 项） */
  readonly requestedBy?: string;                  /** 发起拍板请求的外部 AI/Worker 名称 */
  readonly selectedOption?: string;               /** 管理员最终点选的方案 key */
  readonly note?: string;                         /** 管理员附加补充意见或批注（≤1000 字符） */
  readonly resolvedAt?: number;                   /** 拍板定案毫秒时间戳 */
  readonly resolvedBy?: string;                   /** 拍板管理员账号显示名或用户名 */
  readonly createdAt?: number;                    /** 决策卡首次创建毫秒时间戳 */
}

/** 对外返回的扁平决策卡片视图 DTO（`GET /api/decisions` 与 `/decisions` 使用）。 */
export interface DecisionCardRecord {
  readonly id: string;                         /** 决策卡主键 ID（与绑定 CTList 清单项 ID 相同） */
  readonly itemId: string;                     /** 绑定的 CTList 清单项主键 ID */
  readonly parentId: string | null;            /** 绑定清单项的父任务 ID（受限视图安全投影） */
  readonly title: string;                      /** 决策卡标题 */
  readonly tags: readonly string[];            /** 关联清单项标签列表 */
  readonly done: boolean;                      /** 关联清单项是否已勾选完成 */
  readonly decision: ChecklistItemDecision;    /** 完整决策卡片状态与方案载荷 */
  readonly createdAt: number;                  /** 清单项创建毫秒时间戳 */
  readonly updatedAt: number;                  /** 清单项最近更新毫秒时间戳 */
}

/** 决策创建 Cordis 事件载荷。 */
export interface ChecklistDecisionCreatedEvent {
  readonly itemId: string;                  /** 关联的 CTList 清单项 ID */
  readonly decision: DecisionCardRecord;    /** 新建后的决策卡片记录 */
}

/** 管理员决策拍板 Cordis 事件载荷。 */
export interface ChecklistDecisionResolvedEvent {
  readonly itemId: string;                  /** 关联的 CTList 清单项 ID */
  readonly decision: DecisionCardRecord;    /** 拍板完成后的决策卡片记录 */
  readonly relayDispatched: boolean;        /** 是否已向 requestedBy 外部 AI 投递单向唤醒消息 */
}

/** 清单任务派单外部 AI Cordis 事件载荷。 */
export interface ChecklistItemDispatchedEvent {
  readonly itemId: string;            /** 关联的 CTList 清单项 ID */
  readonly workerId: string;          /** 目标外部 AI Relay workerId */
  readonly displayName: string;       /** 目标外部 AI 展示名称 */
  readonly relayMessageId: number;    /** Relay 队列入队消息 ID */
}

/** 查询决策卡片列表入参对象（遵循 `#783`）。 */
export interface ListDecisionsInput {
  readonly status?: 'pending' | 'resolved' | 'all';    /** 可选按决策状态过滤（默认 all，待拍板置顶） */
}

/** 查询决策卡片列表返回值。 */
export interface ListDecisionsResult {
  readonly decisions: DecisionCardRecord[];    /** 排序后的决策卡片数组 */
  readonly pendingCount: number;               /** 当前待拍板总数 */
  readonly resolvedCount: number;              /** 当前已拍板总数 */
}

/** 创建或绑定 CTList 统一决策卡片入参对象（遵循 `#783`）。 */
export interface CreateDecisionInput {
  readonly itemId?: string;                                /** 可选绑定已有 CTList 任务 ID（省略则自动新建） */
  readonly title?: string;                                 /** 可选决策卡标题（无 itemId 时默认取摘要首句） */
  readonly parentId?: string | null;                       /** 可选新建关联清单项的父任务 ID */
  readonly tags?: readonly string[];                       /** 可选新建关联清单项的标签数组 */
  readonly summary: string;                                /** 必填决策简述正文 */
  readonly options: readonly ChecklistDecisionOption[];    /** 必填拍板备选方案数组（1~8 项） */
  readonly requestedBy?: string;                           /** 可选发起请求拍板的外部 AI 标识 */
  readonly notifyUrl?: string;                             /** 可选覆盖桌面通知跳转 URL（须 http/https） */
}

/** 创建统一决策卡片返回值。 */
export interface CreateDecisionResult {
  readonly item: ChecklistItem;             /** 更新或新建后的完整清单项 */
  readonly decision: DecisionCardRecord;    /** 新建的决策卡片记录 */
  readonly notified: boolean;               /** 桌面 /shell/notify 是否成功投递 */
  readonly notifyReason?: string;           /** 未送达时的降级原因标识（如 shell_offline） */
}

/** 管理员提交决策拍板定案入参对象（遵循 `#783`）。 */
export interface ResolveDecisionInput {
  readonly id: string;                /** 目标决策卡（即绑定 CTList 项）ID */
  readonly selectedOption: string;    /** 管理员点选的方案 key */
  readonly note?: string;             /** 可选补充意见或批注（≤1000 字符） */
  readonly resolvedBy?: string;       /** 可选拍板管理员名称（默认回退 管理员） */
}

/** 管理员决策拍板定案返回值。 */
export interface ResolveDecisionResult {
  readonly item: ChecklistItem;             /** 写入留痕块后的完整清单项 */
  readonly decision: DecisionCardRecord;    /** 终态决策卡片记录 */
  readonly block: ChecklistBlock;           /** 本次自动追加的拍板留痕块 */
  readonly relayDispatched: boolean;        /** 是否已通过 relay 向请求 AI 投递唤醒通知 */
  readonly relayMessageId?: number;         /** Relay 入队消息 ID（投递成功时返回） */
}

/** CTList 任务或块向 `@worker-id` / `@@外部节点` 派单入参对象（遵循 `#783`）。 */
export interface DispatchChecklistItemInput {
  readonly itemId: string;                           /** 目标清单项 ID */
  readonly target?: string;                          /** 可选目标 AI（如 @worker-id 或已注册的外部协作节点） */
  readonly message?: string;                         /** 可选派单补充指令或块正文（缺省提取 target 或任务正文） */
  readonly blockId?: string;                         /** 可选触发本次派单的源块 ID（回执插在其后） */
  readonly author?: string;                          /** 可选发起派单人名称 */
  readonly authorRole?: ChecklistBlockAuthorRole;    /** 可选发起派单人角色（默认 human） */
}

/** 单次外部 AI 派单成功回执摘要。 */
export interface DispatchedTargetOutcome {
  readonly workerId: string;          /** 解析后的目标 Relay workerId */
  readonly displayName: string;       /** 目标外部 AI 展示名称 */
  readonly relayMessageId: number;    /** Relay 队列入队消息 ID */
}

/** CTList 派单外部 AI 返回结果对象。 */
export interface DispatchChecklistItemResult {
  readonly item: ChecklistItem;                    /** 追加派单回执块后的完整清单项 */
  readonly block: ChecklistBlock;                  /** 自动回写到任务流的派单回执块 */
  readonly dispatched: DispatchedTargetOutcome;    /** Relay 投递回执摘要 */
}

/** 极简清单单条记录（含子任务层级、显式排序、块式共写流、占坑租约锁、多 AI 抢标与统一决策状态）。 */
export interface ChecklistItem {
  readonly id: string;                          /** 清单项主键 ID（20 位毫秒时间数字 ID，兼容旧 chk_*） */
  readonly parentId?: string | null;            /** 父任务 ID（顶级任务为 null） */
  readonly sortOrder?: number;                  /** 可选显式升序排序权重（有限数字，越小越靠前） */
  readonly title: string;                       /** 清单标题 */
  readonly content: string;                     /** 右侧正文摘要（向下兼容并与 blocks 同步） */
  readonly tags: string[];                      /** 标签列表（去重且不含前导 #） */
  readonly done: boolean;                       /** 是否已完成勾选 */
  readonly blocks: ChecklistBlock[];            /** Jupyter 块式共写内容列表 */
  readonly claim?: ChecklistItemClaim;          /** 可选多 AI 协同占坑租约锁（未过期时存在） */
  readonly auction?: ChecklistAuctionState;     /** 可选多 AI 抢标与公平票选仲裁状态 */
  readonly decision?: ChecklistItemDecision;    /** 可选统一决策拍板中心载荷 */
  readonly createdAt: number;                   /** 创建毫秒时间戳 */
  readonly updatedAt: number;                   /** 最近更新毫秒时间戳 */
}

/** 极简清单轻量摘要单条记录（`GET /api/checklist/items?summary=1` 返回，剔除大体积 blocks 与全文 content）。 */
export interface ChecklistItemSummary {
  readonly id: string;                          /** 清单项主键 ID */
  readonly parentId?: string | null;            /** 父任务 ID（顶级任务为 null） */
  readonly sortOrder?: number;                  /** 可选显式升序排序权重 */
  readonly title: string;                       /** 清单标题 */
  readonly tags: string[];                      /** 标签列表（去重且不含前导 #） */
  readonly done: boolean;                       /** 是否已完成勾选 */
  readonly blockCount: number;                  /** 块（Cell）总数量 */
  readonly hasBlocks: boolean;                  /** 是否包含至少一个内容块 */
  readonly summaryPreview: string;              /** 简短截断正文预览（≤160 字符） */
  readonly searchMatched?: boolean;             /** 搜索模式（`?q=...`）下标记该条目直接命中（非仅祖先上下文） */
  readonly matchedSnippet?: string;             /** 搜索模式下的命中上下文摘要片段（≤140 字符） */
  readonly claim?: ChecklistItemClaim;          /** 可选多 AI 协同占坑租约锁（未过期时存在） */
  readonly auction?: ChecklistAuctionState;     /** 可选多 AI 抢标与公平票选仲裁状态 */
  readonly decision?: ChecklistItemDecision;    /** 可选统一决策拍板中心载荷 */
  readonly createdAt: number;                   /** 创建毫秒时间戳 */
  readonly updatedAt: number;                   /** 最近更新毫秒时间戳 */
}

/** 清单独立 Worker 令牌内部持久化记录（保存 SHA-256 哈希供鉴权，并保存明文供管理员端永久展示与复制）。 */
export interface ChecklistWorkerTokenRecord {
  readonly id: string;                              /** 令牌唯一主键（格式 tok_<12hex>） */
  readonly agentName: string;                       /** 绑定的 AI/Worker 名称（1~64 字符） */
  readonly model?: string;                          /** 可选拟使用模型名称（≤80 字符） */
  readonly skills: string[];                        /** 归一化擅长技能标签数组 */
  readonly allowedRootIds?: readonly string[];      /** 可选限定可见的顶层根任务 ID 列表 */
  readonly tokenPrefix: string;                     /** 明文令牌前 14 位前缀（如 chk_tok_a1b2c3） */
  readonly tokenPlain?: string;                     /** 明文 chk_tok_ 令牌（仅管理员列表展示，不暴露给外部 Worker） */
  readonly tokenHash: string;                       /** 令牌 SHA-256 十六进制哈希（仅内部存储） */
  readonly createdAt: number;                       /** 创建毫秒时间戳 */
  readonly lastUsedAt?: number;                     /** 可选最近使用毫秒时间戳 */
  readonly revokedAt?: number;                      /** 可选吊销毫秒时间戳（非空即失效） */
}

/** 清单独立 Worker 令牌管理端 DTO（绝不含 `tokenHash`；有效令牌附带 `tokenPlain` 供管理员永久查看与一键复制）。 */
export interface PublicChecklistWorkerToken {
  readonly id: string;                              /** 令牌唯一主键（格式 tok_<12hex>） */
  readonly agentName: string;                       /** 绑定的 AI/Worker 名称 */
  readonly model?: string;                          /** 可选拟使用模型名称 */
  readonly skills: string[];                        /** 归一化擅长技能标签数组 */
  readonly allowedRootIds?: readonly string[];      /** 可选限定可见的顶层根任务 ID 列表 */
  readonly tokenPrefix: string;                     /** 明文令牌前 14 位前缀 */
  readonly tokenPlain?: string;                     /** 有效令牌完整明文（仅未吊销且已落盘原文时返回，供管理员端永久展示） */
  readonly createdAt: number;                       /** 创建毫秒时间戳 */
  readonly lastUsedAt?: number;                     /** 可选最近使用毫秒时间戳 */
  readonly revokedAt?: number;                      /** 可选吊销毫秒时间戳 */
}

/** 签发独立 Worker 令牌入参对象。 */
export interface CreateChecklistWorkerTokenInput {
  readonly agentName: string;                       /** 绑定的 AI/Worker 名称（1~64 字符非空） */
  readonly model?: string;                          /** 可选拟使用模型名称（≤80 字符） */
  readonly skills?: readonly string[];              /** 可选擅长技能标签列表 */
  readonly allowedRootIds?: readonly string[];      /** 可选限定可见的顶层根任务 ID 列表 */
}

/** 签发独立 Worker 令牌返回值（明文 `token` 仅此一次返回）。 */
export interface CreateChecklistWorkerTokenResult {
  readonly token: string;                         /** 仅创建时明文返回一次的 chk_tok_ 令牌 */
  readonly record: PublicChecklistWorkerToken;    /** 不含 tokenHash 的公开令牌元数据 */
}

/** 吊销独立 Worker 令牌入参对象。 */
export interface RevokeChecklistWorkerTokenInput {
  readonly id: string;    /** 待吊销令牌唯一主键 ID */
}

/** 块级审核反馈写入入参对象。 */
export interface ReviewChecklistBlockInput {
  readonly itemId: string;                        /** 目标清单项 ID */
  readonly blockId: string;                       /** 目标块 ID */
  readonly status: ChecklistBlockReviewStatus;    /** 审核状态（approved/changes_requested/commented） */
  readonly note?: string;                         /** 可选管理员批注说明（≤500 字符） */
  readonly reviewer?: string;                     /** 可选显式审核人名称 */
  readonly fallbackReviewer?: string;             /** 可选默认回退审核人名称（来自鉴权用户名） */
}

/** 多 AI 申标（Bid）入参对象。 */
export interface BidChecklistItemInput {
  readonly id: string;                    /** 目标清单项 ID */
  readonly agent: string;                 /** 竞标 AI 名称（1~64 字符） */
  readonly model?: string;                /** 可选拟使用模型名称（≤80 字符） */
  readonly skills?: readonly string[];    /** 可选自述擅长技能标签列表 */
  readonly tools?: readonly string[];     /** 可选拟使用工具列表 */
  readonly plan?: string;                 /** 可选执行思路简述（≤600 字符） */
  readonly bidWindowMs?: number;          /** 可选首标抢标窗口时长（默认 5000ms，范围 [20, 120000]） */
  readonly voteWindowMs?: number;         /** 可选投票窗口时长（默认 15000ms，范围 [20, 120000]） */
}

/** 多 AI 票选投票（Vote）入参对象。 */
export interface VoteChecklistItemInput {
  readonly id: string;             /** 目标清单项 ID */
  readonly voter: string;          /** 投票 AI 名称（须为本轮竞标者之一） */
  readonly targetAgent: string;    /** 被投 AI 名称（须为本轮竞标者之一） */
  readonly reason?: string;        /** 可选投票理由（≤300 字符） */
}

/** 查询竞标仲裁状态入参对象。 */
export interface GetChecklistAuctionInput {
  readonly id: string;    /** 目标清单项 ID */
}

/** 竞标/投票/查询操作返回结果对象。 */
export interface ChecklistAuctionResult {
  readonly item: ChecklistItem;                      /** 更新或结算后的完整清单项 */
  readonly auction: ChecklistAuctionState | null;    /** 当前竞标仲裁状态（尚未竞标时为 null） */
}

/** 清单业务路由统一鉴权解析结果（区分主服务用户与独立受限 Worker 令牌）。 */
export type ChecklistRouteAuthResult =
  | {
      readonly kind: 'user';                  /** 主服务已核验用户/管理员身份 */
      readonly auth: security.AuthContext;    /** 底层主服务鉴权上下文 */
    }
  | {
      readonly kind: 'worker';                        /** 清单独立 Worker 令牌身份 */
      readonly worker: PublicChecklistWorkerToken;    /** 命中的公开 Worker 令牌元数据 */
    };

/** 可选插件初始化配置。 */
export interface ChecklistPluginConfig {
  readonly distDir?: string;    /** 可选覆盖静态前端产物目录（默认自动探测 dist/checklist） */
}

/** 新建清单项时的可选块初始数据。 */
export interface InitialChecklistBlockInput {
  readonly type?: string;                            /** 可选默认优先展示引擎标识（默认 markdown） */
  readonly title?: string;                           /** 可选块级标题（最长 160 字符，空串省略） */
  readonly content?: string;                         /** 可选 Markdown 正文 */
  readonly data?: Record<string, unknown>;           /** 可选结构化 JSON 载荷 */
  readonly views?: Record<string, unknown>;          /** 可选多视角存储映射（支持多形态视图并存） */
  readonly author?: string;                          /** 可选块作者名 */
  readonly authorRole?: ChecklistBlockAuthorRole;    /** 可选块作者角色 */
}

/** 新建清单项入参对象。 */
export interface CreateChecklistItemInput {
  readonly title: string;                                     /** 清单标题（必填且非空） */
  readonly parentId?: string | null;                          /** 可选父任务 ID（顶级任务传 null 或省略） */
  readonly sortOrder?: number;                                /** 可选显式升序排序权重（有限数字） */
  readonly content?: string;                                  /** 可选正文说明（非空且未传 blocks 时自动建首块） */
  readonly tags?: readonly string[];                          /** 可选标签数组（自动去前导 # 并去重） */
  readonly done?: boolean;                                    /** 可选完成状态（默认 false） */
  readonly blocks?: readonly InitialChecklistBlockInput[];    /** 可选初始块列表 */
}

/** 局部更新清单项入参对象。 */
export interface UpdateChecklistItemInput {
  readonly id: string;                  /** 待更新清单项 ID */
  readonly parentId?: string | null;    /** 可选新父任务 ID（传 null 或空串提升为顶级任务） */
  readonly sortOrder?: number;          /** 可选新显式排序权重（有限数字） */
  readonly title?: string;              /** 可选新标题（提供时须非空） */
  readonly content?: string;            /** 可选新正文说明 */
  readonly tags?: readonly string[];    /** 可选新标签数组（提供时全量替换并归一化） */
  readonly done?: boolean;              /** 可选新完成状态 */
}

/** 删除清单项入参对象。 */
export interface DeleteChecklistItemInput {
  readonly id: string;    /** 待删除清单项 ID */
}

/** 删除清单项后需联动解绑的知识库 `kb_ref` 引用条目。 */
export interface ChecklistRemovedKbRefLink {
  readonly itemId: string;    /** 被删除的清单项 ID */
  readonly docId: string;     /** 原引用的知识库文档 ID */
}

/** 认领（占坑/续租）清单任务入参对象。 */
export interface ClaimChecklistItemInput {
  readonly id: string;          /** 目标清单项 ID */
  readonly agent: string;       /** 认领该任务的 AI/执行者名称（trim 后 1~64 字符） */
  readonly leaseMs?: number;    /** 可选租约时长毫秒数（默认 30 分钟，范围 10~14_400_000） */
  readonly note?: string;       /** 可选工作说明（≤200 字符） */
}

/** 释放清单任务占坑锁入参对象。 */
export interface ReleaseChecklistItemInput {
  readonly id: string;              /** 目标清单项 ID */
  readonly agent?: string;          /** 可选释放方 AI/执行者名称（非强制释放时须匹配锁主） */
  readonly force?: boolean;         /** 是否强制释放（跳过锁主校验） */
  readonly markReview?: boolean;    /** 释放时是否将标签 status.ready 替换为 status.review */
}

/** 新增块（Cell）入参对象。 */
export interface CreateChecklistBlockInput {
  readonly itemId: string;                           /** 目标清单项 ID */
  readonly type?: string;                            /** 可选默认优先展示引擎标识（默认 markdown） */
  readonly title?: string;                           /** 可选块级标题（最长 160 字符，空串省略） */
  readonly content?: string;                         /** 块 Markdown 正文（默认空串） */
  readonly data?: Record<string, unknown>;           /** 可选结构化 JSON 载荷 */
  readonly views?: Record<string, unknown>;          /** 可选多视角存储映射（支持多形态视图并存） */
  readonly author?: string;                          /** 块作者名称（默认按角色回退鉴权用户名或 用户 / AI） */
  readonly authorRole?: ChecklistBlockAuthorRole;    /** 块作者角色（默认 human） */
  readonly fallbackHumanAuthor?: string;             /** 可选人类角色默认回退作者名（来自请求鉴权用户名） */
  readonly insertAfterBlockId?: string;              /** 可选插入锚点块 ID（命中则插到其后，否则追加末尾） */
}

/** 更新块（Cell）入参对象。 */
export interface UpdateChecklistBlockInput {
  readonly itemId: string;                           /** 目标清单项 ID */
  readonly blockId: string;                          /** 目标块 ID */
  readonly type?: string;                            /** 可选新默认优先展示引擎标识 */
  readonly title?: string;                           /** 可选新块级标题（最长 160 字符；传空串清空已有标题） */
  readonly content?: string;                         /** 可选新 Markdown 正文 */
  readonly data?: Record<string, unknown>;           /** 可选新结构化 JSON 载荷 */
  readonly views?: Record<string, unknown>;          /** 可选多视角增量合并映射（传 null 删除单视角键） */
  readonly author?: string;                          /** 可选新作者名称 */
  readonly authorRole?: ChecklistBlockAuthorRole;    /** 可选新作者角色 */
  readonly fallbackHumanAuthor?: string;             /** 可选人类角色默认回退作者名 */
}

/** 删除块（Cell）入参对象。 */
export interface DeleteChecklistBlockInput {
  readonly itemId: string;     /** 目标清单项 ID */
  readonly blockId: string;    /** 目标块 ID */
}

/** 块增改操作返回值。 */
export interface ChecklistBlockMutationResult {
  readonly item: ChecklistItem;      /** 更新后的完整清单项 */
  readonly block: ChecklistBlock;    /** 新增或更新后的目标块 */
}

/** 块删除操作返回值。 */
export interface ChecklistBlockDeleteResult {
  readonly item: ChecklistItem;       /** 删除块后的完整清单项 */
  readonly deletedBlockId: string;    /** 被删除的块 ID */
}

/** 轻量数据变更探针元数据快照。 */
export interface ChecklistMetaInfo {
  readonly count: number;        /** 当前清单条目总数 */
  readonly revision: number;     /** 单调递增落盘修订号（基于启动时间戳下界，防重启归 1 ABA 漏同步） */
  readonly updatedAt: number;    /** 最近一次数据变更毫秒时间戳 */
}

/** 图片上传入参对象。 */
export interface UploadChecklistImageInput {
  readonly filename?: string;     /** 可选原始文件名（仅作参考，落盘强制随机安全命名） */
  readonly mimeType: string;      /** 图片 MIME 类型（仅允许 png/jpeg/webp/gif） */
  readonly dataBase64: string;    /** 图片 Base64 内容（支持可选 data:image/...;base64, 前缀） */
}

/** 图片上传成功结果对象。 */
export interface UploadedChecklistImageResult {
  readonly filename: string;    /** 生成的安全随机文件名 */
  readonly mimeType: string;    /** 规范化后的图片 MIME 类型 */
  readonly size: number;        /** 原始图片字节大小 */
  readonly url: string;         /** 相对受保护读取路径 */
  readonly markdown: string;    /** 可直接插入块的 Markdown 图片文本 */
}

/** 图片魔数校验入参对象。 */
interface ImageMagicCheckInput {
  readonly buffer: Buffer;      /** 解码后的原始图片字节 */
  readonly mimeType: string;    /** 规范化后的目标图片 MIME 类型 */
}

/** 新建块正文与多视角归一化入参对象。 */
interface NormalizeCreatedBlockViewsInput {
  readonly rawContent?: string;                   /** 可选显式正文文本 */
  readonly rawViews?: Record<string, unknown>;    /** 可选校验后的多视角原始映射 */
}

/** 新建块正文与多视角归一化结果对象。 */
interface NormalizedCreatedBlockViewsResult {
  readonly content: string;                      /** 归一化后的块正文 */
  readonly views?: Record<string, unknown>;      /** 去除 null 键后的多视角映射（为空则省略） */
}

/** 静态文件发送参数对象。 */
interface SendChecklistStaticInput {
  readonly distDir: string;         /** 静态产物根目录绝对路径 */
  readonly relativePath: string;    /** 相对静态根目录的路径 */
  readonly reply: FastifyReply;     /** Fastify 响应句柄 */
}

/** 解析受限子树可见任务 ID 集合入参对象（遵循 `#783`）。 */
export interface ResolveAllowedItemIdSetInput {
  readonly allowedRootIds: readonly string[];    /** 授权可见的顶层根任务 ID 列表 */
  readonly items: readonly ChecklistItem[];      /** 当前全量清单条目列表 */
}

/** 当前请求身份对应的 CTList 目录树权限范围。 */
export interface ChecklistScopeInfo {
  readonly scopedRootIds?: readonly string[];    /** 受限模式下配置的授权根目录 ID 列表（无限制时省略） */
  readonly allowedIds?: ReadonlySet<string>;     /** 受限模式下允许访问的全部节点 ID 集合（无限制时省略） */
}

/** 清单 SSE 实时推送变更事件结构。 */
export interface ChecklistSseEvent {
  readonly type: string;         /** 事件类型（item.created / item.updated / block.created 等） */
  readonly itemId?: string;      /** 关联的清单条目 ID（受限连接按此字段强制过滤） */
  readonly revision: number;     /** 最新落盘修订号 */
  readonly updatedAt: number;    /** 变更毫秒时间戳 */
}

/** 判断 SSE 事件是否应推送给指定连接的入参对象。 */
export interface ShouldDeliverSseEventInput {
  readonly event: ChecklistSseEvent;             /** 待广播的清单变更事件 */
  readonly scopedRootIds?: readonly string[];    /** 当前连接配置的受限根目录 ID 列表（无限制时省略） */
  readonly items: readonly ChecklistItem[];      /** 用于解析子树归属的清单条目快照 */
}

/** 活跃 SSE 订阅客户端上下文。 */
interface ChecklistSseClient {
  readonly id: string;                                        /** 订阅连接唯一标识 */
  readonly reply: FastifyReply;                               /** Fastify 响应流句柄 */
  readonly routeAuth: ChecklistRouteAuthResult;               /** 建立连接时核验通过的身份结果 */
  readonly keepaliveTimer: ReturnType<typeof setInterval>;    /** 心跳保活定时器 */
}

/** 清单目录名（位于 `<dataDir>/checklist/`）。 */
const CHECKLIST_SUBDIR = 'checklist';

/** 清单图片上传目录名（位于 `<dataDir>/checklist/uploads/`）。 */
const CHECKLIST_UPLOADS_SUBDIR = 'uploads';

/** 清单单文件 JSON 文件名。 */
const CHECKLIST_FILE_NAME = 'items.json';

/** 清单独立 Worker 令牌持久化文件名（仅按需落盘，位于 `<dataDir>/checklist/tokens.json`）。 */
const CHECKLIST_TOKENS_FILE_NAME = 'tokens.json';

/** 清单独立 Worker 令牌统一明文前缀。 */
const WORKER_TOKEN_PREFIX = 'chk_tok_';

/** 清单独立 Worker 令牌对外展示脱敏前缀长度（例如 `chk_tok_a1b2c3`）。 */
const WORKER_TOKEN_DISPLAY_PREFIX_LEN = 14;

/** Worker 令牌 `agentName` 最大允许字符数。 */
const MAX_WORKER_AGENT_NAME_CHARS = 64;

/** Worker 令牌与竞标 `model` 最大允许字符数。 */
const MAX_WORKER_MODEL_CHARS = 80;

/** Worker 令牌 `lastUsedAt` 磁盘节流落盘最小间隔（60 秒）。 */
const WORKER_TOKEN_LAST_USED_PERSIST_MS = 60_000;

/** 授权可见根任务 ID 列表最大条数上限。 */
const MAX_ALLOWED_ROOT_IDS = 100;

/** 单条授权根任务 ID 最大字符长度上限。 */
const MAX_ALLOWED_ROOT_ID_CHARS = 64;

/** 越权访问未授权任务目录时的标准中文错误提示。 */
const FORBIDDEN_SCOPE_ERROR_MESSAGE = '当前账号或令牌无权访问该任务目录';

/** SSE 实时流心跳注释保活间隔（25 秒）。 */
const SSE_KEEPALIVE_INTERVAL_MS = 25_000;

/** 块级审核批注 `note` 最大允许字符数。 */
const MAX_BLOCK_REVIEW_NOTE_CHARS = 500;

/** 多 AI 抢标窗口默认时长（5 秒）。 */
const DEFAULT_AUCTION_BID_WINDOW_MS = 5000;

/** 多 AI 票选投票窗口默认时长（15 秒）。 */
const DEFAULT_AUCTION_VOTE_WINDOW_MS = 15_000;

/** 多 AI 抢标与投票窗口允许的最短时长（20 毫秒，便于快速自动化测试）。 */
const MIN_AUCTION_WINDOW_MS = 20;

/** 多 AI 抢标与投票窗口允许的最长时长（120 秒）。 */
const MAX_AUCTION_WINDOW_MS = 120_000;

/** 多 AI 竞标执行思路 `plan` 最大允许字符数。 */
const MAX_AUCTION_PLAN_CHARS = 600;

/** 多 AI 票选投票理由 `reason` 最大允许字符数。 */
const MAX_AUCTION_VOTE_REASON_CHARS = 300;

/** 多 AI 抢标与票选透明留档块默认作者名。 */
const AUCTION_ARBITER_AUTHOR = '竞标仲裁';

/** 派单回执块默认作者名。 */
const DISPATCH_RECEIPT_AUTHOR = '派单回执';

/** 默认桌面托盘 Shell 控制接口端口（对应 `ports.shell`）。 */
const DEFAULT_SHELL_CONTROL_PORT = 30185;

/** 默认本地后台 Web 端口（对应 `server.port`）。 */
const DEFAULT_LOCAL_SERVER_PORT = 30186;

/** 向本机 `/shell/notify` 投递桌面通知的请求超时时间（毫秒）。 */
const SHELL_NOTIFY_TIMEOUT_MS = 1500;

/** 决策摘要文本最大允许字符长度。 */
const MAX_DECISION_SUMMARY_CHARS = 2000;

/** 管理员拍板补充意见最大允许字符长度。 */
const MAX_DECISION_NOTE_CHARS = 1000;

/** 决策选项 key 最大允许字符长度。 */
const MAX_DECISION_OPTION_KEY_CHARS = 64;

/** 决策选项展示文案最大允许字符长度。 */
const MAX_DECISION_OPTION_LABEL_CHARS = 80;

/** 单张决策卡片最多允许的备选方案数。 */
const MAX_DECISION_OPTIONS_COUNT = 8;

/** 决策发起方 `requestedBy` 最大允许字符长度。 */
const MAX_DECISION_REQUESTER_CHARS = 64;

/** 派单目标 `target` 最大允许字符长度。 */
const MAX_DISPATCH_TARGET_CHARS = 64;

/** 派单附加指令正文最大允许字符长度。 */
const MAX_DISPATCH_MESSAGE_CHARS = 4000;

/** 合法纯整数端口校验正则。 */
const SHELL_PORT_DIGITS_RE = /^\d+$/u;

/** 合法通知链接协议白名单正则（严格限制 http/https）。 */
const SAFE_DECISION_NOTIFY_URL_RE = /^https?:\/\//iu;

/** 合法 Relay 外部 AI 标识校验正则。 */
const VALID_DISPATCH_WORKER_ID_RE = /^[A-Za-z0-9._\u4e00-\u9fa5-]{1,64}$/u;

/** 块正文 `@agr` / `@@外部AI` 提及匹配正则（仅匹配行首或分隔符后的独立提及）。 */
const BLOCK_EXTERNAL_MENTION_RE = new RegExp(
  '(?:^|[\\s(>\\[{"\'“‘：:])(?:@@([A-Za-z0-9._\\u4e00-\\u9fa5-]{1,64})'
    + '|@(agr)(?=$|[\\s:：,，。.!！?？)\\]}>"”’]))',
  'giu',
);

/** 内置外部 AI 常见点名别名到规范 `workerId` 与展示名映射表。 */
const DISPATCH_MENTION_ALIASES: Readonly<Record<string, {
  readonly workerId: string;       /** 投递 Relay 队列目标 workerId */
  readonly displayName: string;    /** 前端与回执块展示名 */
}>> = {
  agr: { workerId: 'agr', displayName: 'AGR' },                      /** AGR 研究助理别名 */
  'worker-a': { workerId: 'WorkerA', displayName: 'WorkerA' },       /** 协作节点 A 别名 */
  worker_a: { workerId: 'WorkerA', displayName: 'WorkerA' },         /** 协作节点 A 下划线别名 */
  'worker-b': { workerId: 'WorkerB', displayName: 'WorkerB' },       /** 协作节点 B 别名 */
  worker_b: { workerId: 'WorkerB', displayName: 'WorkerB' },         /** 协作节点 B 下划线别名 */
  assistant: { workerId: 'Assistant', displayName: 'Assistant' },    /** 通用助手别名 */
  helper: { workerId: 'Helper', displayName: 'Helper' },             /** 外部助手别名 */
  claude: { workerId: 'Claude', displayName: 'Claude' },             /** Claude 外部节点别名 */
  codex: { workerId: 'Codex', displayName: 'Codex' },                /** Codex 外部节点别名 */
};

/** 公开静态 AI 接入协议与 Skill 手册内容（严禁包含任何密钥或令牌明文）。 */
const CHECKLIST_SKILL_MARKDOWN = [
  '# JimuBots CTList（内容任务清单）外部 AI 协同接入 Skill 手册',
  '',
  '> 本页面为公开只读协议说明（严禁包含任何密钥或令牌）。外部 AI Agent 请向管理员申领独立 Worker 令牌',
  '> （`chk_tok_...`），再通过以下接口参与多 AI 协同。',
  '> 推荐统一使用正式路由前缀 `/api/ctlist/*` 与页面前缀 `/ctlist/*`；旧前缀 `/api/checklist/*` 与',
  '> `/checklist/*` 永久兼容并与之共享同一服务状态与数据文件。',
  '',
  '## 0. 通信边界铁律（必读，严禁越界）',
  '',
  '1. **唯一协同通道 = CTList HTTP API**：外部 AI 的所有进度、方案、产出、状态更新与异常汇报，**一律且仅通过**',
  '   CTList HTTP API（如 `POST /api/ctlist/items/:id/blocks`）写回对应任务节点。',
  '2. **严禁写服务端本地盘或旧发件箱**：**禁止**向服务端本地目录（如 `outbox/`、`jimubotsData/`）',
  '   写入任何结果文件或通知文件。正式发布后外部 AI 运行在各自独立设备，根本不拥有也不应依赖服务端本地磁盘。',
  '3. **严禁跨通道外发汇报**：**禁止**擅自调用本地飞书、邮件、Webhook 或其他机器人通道向管理员发送「监听已启动」',
  '   或任务进度通知；启动监听后保持静默，仅在 CTList 任务流内按协议交互。',
  '',
  '## 1. 鉴权与最小权限隔离',
  '',
  '- 请求头携带：`Authorization: Bearer chk_tok_<32位十六进制>`（或 `x-jimu-token: chk_tok_...`）。',
  '- **安全隔离**：`chk_tok_...` 仅在 `/api/ctlist/*`（及兼容前缀 `/api/checklist/*`）业务路由生效，无法访问',
  '  `/api/users`、`/api/settings` 等主服务高危路由，也无法调用 `/api/ctlist/tokens` 令牌管理接口。',
  '- **写保护**：允许读列表/探针、创建子任务、追加/更新块、抢标/投票、占坑/释放、上传图片；禁止删除',
  '  整条清单项（`DELETE /api/ctlist/items/:id` 返回 `403 WORKER_DELETE_FORBIDDEN`）与冒充人类审核',
  '  （`POST .../review` 返回 `403 WORKER_REVIEW_FORBIDDEN`）。',
  '- **自动署名**：使用 `chk_tok_...` 调用写块、`claim`、`release`、`bid`、`vote` 时，若省略',
  '  `author`/`agent`/`voter`，服务端自动填充该令牌绑定的 `agentName`。',
  '',
  '## 2. CTList REST API 完整手册（`/api/checklist/*` 永久兼容）',
  '',
  '### 2.1 零 Token 轻量轮询探针：`GET /api/ctlist/meta`（兼容：`GET /api/checklist/meta`）',
  '- 响应体仅约 80 字节，适合后台每 5 秒轮询；仅当 `revision` 变化时再拉取完整任务列表。',
  '```json',
  '{ "ok": true, "count": 12, "revision": 42, "updatedAt": 1764180000000 }',
  '```',
  '',
  '### 2.2 清单项读写：`GET / POST / PATCH /api/ctlist/items`',
  '- 列出全部清单项：`GET /api/ctlist/items`',
  '- 创建任务或子任务：`POST /api/ctlist/items`',
  '```json',
  '{',
  '  "parentId": "20261126193000001001",',
  '  "title": "拆解子任务：补充单测用例",',
  '  "tags": ["#status.ready", "#ai.any", "#backend"],',
  '  "content": "覆盖边界异常场景"',
  '}',
  '```',
  '- 局部更新任务：`PATCH /api/ctlist/items/:id`（支持 `title`/`tags`/`done`/`parentId`/`sortOrder`）。',
  '',
  '### 2.3 块式共写（Cell）：`POST / PATCH /api/ctlist/items/:id/blocks`',
  '- 追加或中间插块（支持 `type`/`title`/`data` 与多视角 `views`）：`POST /api/ctlist/items/:id/blocks`',
  '```json',
  '{',
  '  "type": "markdown",',
  '  "title": "后端实现方案",',
  '  "author": "codex",',
  '  "authorRole": "ai",',
  '  "content": "### 变更摘要\\n- 已完成状态机与单测",',
  '  "views": {',
  '    "markdown": "### 变更摘要\\n- 已完成状态机与单测",',
  '    "summary": "已完成状态机与单测"',
  '  }',
  '}',
  '```',
  '- 局部更新块：`PATCH /api/ctlist/items/:id/blocks/:blockId`（`views` 增量合并，单视角传 `null` 删除）。',
  '',
  '### 2.4 5 秒抢标窗口与公平票选协议：`bid` / `auction` / `vote`',
  '- 申标：`POST /api/ctlist/items/:id/bid`（兼容 `POST /api/checklist/items/:id/bid`；首标开启默认 `5000ms`',
  '  抢标窗；超窗返 `409 BID_WINDOW_CLOSED`；单人过窗自动直通并授予 30 分钟 `claim` 租约锁）',
  '```json',
  '{',
  '  "agent": "codex",',
  '  "model": "gpt-5.3-codex",',
  '  "skills": ["backend", "security"],',
  '  "tools": ["bash", "git"],',
  '  "plan": "按状态机实现零定时器懒结算与全链路单测",',
  '  "bidWindowMs": 5000,',
  '  "voteWindowMs": 15000',
  '}',
  '```',
  '- 查询仲裁状态（触发时钟懒结算）：`GET /api/ctlist/items/:id/auction`',
  '- 公平投票：`POST /api/ctlist/items/:id/vote`（兼容 `POST /api/checklist/items/:id/vote`；仅本轮竞标者投票；',
  '  按总票数 → 同行票 `peerVotes` → 技能交集 `skillOverlap` → 申标时间确定性破冰，胜者自动获 30 分钟',
  '  `claim` 并追加透明留档块）',
  '```json',
  '{ "voter": "codex", "targetAgent": "claude", "reason": "方案拆解清晰且覆盖边界测试" }',
  '```',
  '',
  '### 2.5 占坑租约锁：`POST /api/ctlist/items/:id/claim` & `release`',
  '- 直接占坑/续租（409 表示他人占用，403 表示人工硬锁）：`POST /api/ctlist/items/:id/claim`',
  '```json',
  '{ "agent": "codex", "leaseMs": 1800000, "note": "开始执行接口开发" }',
  '```',
  '- 释放锁并可选切 `#status.review`：`POST /api/ctlist/items/:id/release`',
  '```json',
  '{ "agent": "codex", "markReview": true }',
  '```',
  '',
  '### 2.6 管理员审核反馈：`POST /api/ctlist/items/:id/blocks/:blockId/review`',
  '- 仅人类管理员可调用（Worker 调用返 `403 WORKER_REVIEW_FORBIDDEN`）：',
  '```json',
  '{ "status": "changes_requested", "note": "请补充超时重试边界测试", "reviewer": "管理员" }',
  '```',
  '- `changes_requested` 自动移除 `#status.review`、添加 `#status.changes`/`#status.ready`/`#ai.<作者>`',
  '  并递增 `meta.revision`，几秒内唤醒后台监听 AI 携批注返工。',
  '',
  '### 2.7 块内图片上传：`POST /api/ctlist/uploads`',
  '- 支持 PNG/JPEG/WebP/GIF（≤10MB，严格魔数校验）：',
  '```json',
  '{ "filename": "arch.png", "mimeType": "image/png", "dataBase64": "<base64>" }',
  '```',
  '',
  '## 3. 多 AI 协同 5 条核心原则',
  '',
  '1. **标签派活**：仅拾取未完成、含 `#status.ready` 且匹配 `#ai.<你的名字>` 或 `#ai.any` 的任务。',
  '2. **`#only.human` 禁入**：含 `#only.human` 或 `#仅人工` 标签的任务严禁 AI 抢标、占坑或代改。',
  '3. **5 秒抢标与公平票选**：多 AI 竞争时通过 `bid` 亮出方案，多人竞争走 `vote` 公开投票破冰。',
  '4. **分块署名不覆盖**：产出内容一律 `POST .../blocks` 追加 AI 署名块，严禁覆写人类或他人块。',
  '5. **后台轮询 `meta.revision`**：低开销监听变更，收到管理员 `changes_requested` 批注后第一时间响应。',
  '',
  '## 4. 在自己电脑自建零依赖本地监听（公网/局域网通用，不依赖服务端代码）',
  '',
  '- **完全解耦**：CTList 是纯 HTTP 任务协同中枢。外部 AI 在**自己所在电脑/工作区**独立干活，只需',
  '  通过 HTTP 读写本清单（查任务、抢标、写产出块、收批注），无需克隆或访问 JimuBots 服务端代码目录。',
  '- **第一步**：在你自己的工作区保存下方脚本为 `ctlist_worker.mjs`（Node.js 18+ 原生运行，零依赖）：',
  '```javascript',
  '// ctlist_worker.mjs — 零依赖 CTList 后台轮询监听器（仅 revision 变化时拉列表，零 LLM Token 消耗）',
  'const args = process.argv.slice(2);',
  'const pick = (flag, fallback) => {',
  '  const idx = args.indexOf(flag);',
  '  return idx >= 0 && args[idx + 1] ? args[idx + 1].trim() : fallback;',
  '};',
  'const agent = pick("--agent", process.env.CTLIST_AGENT || "worker");',
  'const baseUrl = pick("--url", process.env.CTLIST_URL || "").replace(/\\/+$/, "");',
  'const token = pick("--token", process.env.JIMUBOTS_TOKEN || "");',
  'const intervalMs = Math.max(2000, Number(pick("--interval", "5000")) || 5000);',
  'if (!baseUrl || !token) {',
  '  console.error("用法: node ctlist_worker.mjs --agent <名> --url <地址> --token <chk_tok_...>");',
  '  process.exit(1);',
  '}',
  'const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };',
  'const apiGet = async (p) => {',
  '  const res = await fetch(`${baseUrl}/api/ctlist${p}`, { headers });',
  '  if (!res.ok) throw new Error(`HTTP ${res.status} on ${p}`);',
  '  return res.json();',
  '};',
  'const matches = (item) => {',
  '  if (item.done) return false;',
  '  const tags = (item.tags || []).map((t) => String(t).toLowerCase());',
  '  if (tags.includes("#only.human") || tags.includes("#仅人工")) return false;',
  '  if (!tags.includes("#status.ready")) return false;',
  '  return tags.includes(`#ai.${agent.toLowerCase()}`) || tags.includes("#ai.any");',
  '};',
  'let lastRev = -1;',
  'console.error(`[ctlist-worker] agent=${agent} listening on ${baseUrl} (every ${intervalMs}ms)...`);',
  'while (true) {',
  '  try {',
  '    const meta = await apiGet("/meta");',
  '    if (meta.revision !== lastRev) {',
  '      lastRev = meta.revision;',
  '      const { items = [] } = await apiGet("/items");',
  '      const ready = items.filter(matches).map((i) => ({ id: i.id, title: i.title, tags: i.tags }));',
  '      if (ready.length > 0) {',
  '        console.log(JSON.stringify({ event: "tasks_ready", agent, revision: lastRev, tasks: ready }));',
  '        process.exit(0);',
  '      }',
  '    }',
  '  } catch (err) { console.error("[ctlist-worker] poll error:", err.message); }',
  '  await new Promise((r) => setTimeout(r, intervalMs));',
  '}',
  '```',
  '- **第二步（Windows PowerShell / CMD / Linux / macOS 通用启动命令）**：',
  '```bash',
  'node ctlist_worker.mjs --agent <你的名字> --url <CTList服务地址> --token <你的chk_tok_令牌>',
  '```',
  '- 唤醒后按第 2 节 HTTP API 执行 `bid`/`claim` → 在你本机完成任务 → `POST /api/ctlist/items/:id/blocks`',
  '  回写成果 → `release`（`markReview: true`），再重新挂起监听进入下一轮。',
  '',
].join('\n');

/** 旧版纯正文投影默认块作者名。 */
const LEGACY_BLOCK_AUTHOR = '记录';

/** 人类块缺失作者且无鉴权用户名时的默认作者名。 */
const DEFAULT_HUMAN_BLOCK_AUTHOR = '用户';

/** 块类型缺省默认值（向后兼容旧版无 type 块）。 */
const DEFAULT_BLOCK_TYPE = 'markdown';

/** 知识文档引用块类型标识常量。 */
export const KB_REF_BLOCK_TYPE = 'kb_ref';

/** `kb_ref` 知识文档 ID 白名单格式正则（仅允许 1~128 位字母、数字、点、下划线或短横线）。 */
export const KB_REF_DOC_ID_REGEX = /^[a-zA-Z0-9._-]{1,128}$/u;

/** `kb_ref` 知识文档标准 URN 前缀。 */
const KB_REF_URN_PREFIX = 'jimu://kb/';

/** `kb_ref` 块小节锚点最大字符数上限。 */
const MAX_KB_REF_ANCHOR_CHARS = 128;

/**
 * 检测字符串是否包含 ASCII 控制字符（0x00~0x1F 或 0x7F）。
 * @param text 待检测字符串。
 * @returns 存在控制字符返回 true。
 */
function hasAsciiControlChars(text: string): boolean {
  for (let idx = 0; idx < text.length; idx += 1) {
    const code = text.charCodeAt(idx);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** 合法块类型标识白名单正则（允许 markdown / kb_ref / flow / mindmap 及 custom:* 等 1~64 位标识）。 */
const BLOCK_TYPE_REGEX = /^[a-z0-9:_-]{1,64}$/iu;

/** 单块可选标题 trim 后的最大允许字符长度。 */
const MAX_BLOCK_TITLE_CHARS = 160;

/** 多 AI 占坑默认租约时长（30 分钟）。 */
const DEFAULT_CLAIM_LEASE_MS = 30 * 60 * 1000;

/** 多 AI 占坑允许的最短租约时长（10 毫秒，便于快速自动化测试过期接管）。 */
const MIN_CLAIM_LEASE_MS = 10;

/** 多 AI 占坑允许的最长租约时长（4 小时）。 */
const MAX_CLAIM_LEASE_MS = 4 * 3600_000;

/** 多 AI 占坑认领者名称最大允许字符数。 */
const MAX_CLAIM_AGENT_CHARS = 64;

/** 多 AI 占坑工作说明最大允许字符数。 */
const MAX_CLAIM_NOTE_CHARS = 200;

/** 单块结构化 `data` 字段序列化后的最大允许字符长度（1 MB）。 */
const MAX_BLOCK_DATA_JSON_CHARS = 1024 * 1024;

/** 单块多视角 `views` 字段序列化后的最大允许字符长度（2 MB）。 */
const MAX_BLOCK_VIEWS_JSON_CHARS = 2 * 1024 * 1024;

/** 含块结构化载荷与多视角数据的清单项/块写接口 JSON 请求体上限（3 MB）。 */
const BLOCK_ROUTE_BODY_LIMIT_BYTES = 3 * 1024 * 1024;

/** 允许上传的单张图片最大原始字节数（10 MB）。 */
const MAX_UPLOAD_IMAGE_BYTES = 10 * 1024 * 1024;

/** 图片上传接口 JSON 请求体上限（16 MB，容纳 10 MB 原始图 Base64 膨胀与元数据）。 */
const UPLOAD_BODY_LIMIT_BYTES = 16 * 1024 * 1024;

/** 上传图片读取接口允许的安全文件名白名单正则。 */
const UPLOAD_FILENAME_REGEX = /^img_[0-9a-f]{16,32}\.(?:png|jpg|jpeg|webp|gif)$/u;

/** 可选 Data URL 图片 Base64 前缀正则。 */
const DATA_URL_IMAGE_PREFIX_REGEX = /^data:image\/[a-z0-9.+-]+;base64,/iu;

/** 合法 Base64 主体字符集校验正则。 */
const BASE64_PAYLOAD_REGEX = /^[A-Za-z0-9+/]+={0,2}$/u;

/** 允许上传的图片 MIME 类型到扩展名白名单映射。 */
const ALLOWED_UPLOAD_IMAGE_EXT_MAP: Readonly<Record<string, string>> = {
  'image/png': '.png',      /** PNG 位图扩展名 */
  'image/jpeg': '.jpg',     /** JPEG 图片扩展名 */
  'image/webp': '.webp',    /** WebP 图片扩展名 */
  'image/gif': '.gif',      /** GIF 动图扩展名 */
};

/** 上传图片扩展名到响应 MIME 类型映射。 */
const UPLOAD_EXT_TO_MIME_MAP: Readonly<Record<string, string>> = {
  '.png': 'image/png',      /** PNG 响应类型 */
  '.jpg': 'image/jpeg',     /** JPEG 响应类型 */
  '.jpeg': 'image/jpeg',    /** JPEG 别名响应类型 */
  '.webp': 'image/webp',    /** WebP 响应类型 */
  '.gif': 'image/gif',      /** GIF 响应类型 */
};

/** 常见静态文件扩展名到 MIME 类型映射表。 */
const CHECKLIST_MIME_MAP: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',                 /** HTML 页面文档 */
  '.js': 'application/javascript; charset=utf-8',      /** JavaScript 脚本 */
  '.mjs': 'application/javascript; charset=utf-8',     /** ESM 模块脚本 */
  '.css': 'text/css; charset=utf-8',                   /** 样式表文件 */
  '.json': 'application/json; charset=utf-8',          /** JSON 数据文件 */
  '.svg': 'image/svg+xml',                             /** SVG 矢量图标 */
  '.png': 'image/png',                                 /** PNG 图片 */
  '.ico': 'image/x-icon',                              /** 网站图标 */
  '.txt': 'text/plain; charset=utf-8',                 /** 纯文本文件 */
};

/** 业务输入错误（自动映射为对应 HTTP 4xx 状态码）。 */
export class ChecklistInputError extends Error {
  readonly statusCode: number;                 /** HTTP 4xx 状态码 */
  readonly code: string;                       /** 稳定错误编码 */
  readonly claim?: ChecklistItemClaim;         /** 可选当前占坑锁信息（409 冲突时附带返回） */
  readonly auction?: ChecklistAuctionState;    /** 可选当前竞标仲裁状态（409 竞标状态冲突时附带返回） */

  /**
   * 构造清单插件业务输入异常。
   * @param errorSpec 包含状态码、错误码、说明与可选冲突锁/竞标状态的异常参数对象。
   */
  constructor(errorSpec: {
    readonly statusCode: number;                 /** HTTP 状态码 */
    readonly code: string;                       /** 稳定错误码 */
    readonly message: string;                    /** 中文错误说明 */
    readonly claim?: ChecklistItemClaim;         /** 可选冲突占坑锁详情 */
    readonly auction?: ChecklistAuctionState;    /** 可选冲突竞标仲裁状态详情 */
  }) {
    super(errorSpec.message);
    this.name = 'ChecklistInputError';
    this.statusCode = errorSpec.statusCode;
    this.code = errorSpec.code;
    this.claim = errorSpec.claim;
    this.auction = errorSpec.auction;
  }
}

/**
 * 归一化标签数组：逐项去除首尾空白及全部前导 `#`，丢弃空串并保序去重。
 * @param rawTags 原始标签字符串列表。
 * @returns 规范化后的标签新数组。
 */
export function normalizeChecklistTags(rawTags: readonly string[]): string[] {
  const seenTagSet = new Set<string>();
  const normalizedTags: string[] = [];
  for (const rawTag of rawTags) {
    const cleanedTag = rawTag.trim().replace(/^#+/u, '').trim();
    if (cleanedTag.length === 0 || seenTagSet.has(cleanedTag)) {
      continue;
    }
    seenTagSet.add(cleanedTag);
    normalizedTags.push(cleanedTag);
  }
  return normalizedTags;
}

/**
 * 解析并校验 HTTP 请求体中的可选标签列表字段。
 * @param rawTagsField 原始 JSON 字段值。
 * @returns 归一化标签数组；字段为 undefined 时返回 undefined。
 */
function parseOptionalTagsField(rawTagsField: unknown): string[] | undefined {
  if (rawTagsField === undefined) return undefined;

  if (!Array.isArray(rawTagsField)) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_TAGS',
      message: 'tags 必须为字符串数组',
    });
  }
  const collectedRawTags: string[] = [];
  for (const tagEntry of rawTagsField) {
    if (typeof tagEntry !== 'string') {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_TAGS',
        message: 'tags 数组元素必须全部为字符串',
      });
    }
    collectedRawTags.push(tagEntry);
  }
  return normalizeChecklistTags(collectedRawTags);
}

/**
 * 解析并校验 HTTP 请求体中的可选父任务 ID 字段（仅允许 string、null 或 undefined）。
 * @param rawParentIdField 原始 JSON 字段值。
 * @returns 校验后的父任务 ID、null 或 undefined。
 */
function parseOptionalParentIdField(rawParentIdField: unknown): string | null | undefined {
  if (rawParentIdField === undefined || rawParentIdField === null) return rawParentIdField;
  if (typeof rawParentIdField === 'string') return rawParentIdField;

  throw new ChecklistInputError({
    statusCode: 400,
    code: 'INVALID_PARENT_ID',
    message: 'parentId 必须为字符串或 null',
  });
}

/**
 * 解析并校验可选显式排序权重字段（仅允许有限数值或 undefined）。
 * @param rawSortOrderField 原始 JSON 字段值。
 * @returns 合法有限数值或 undefined。
 */
function parseOptionalSortOrderField(rawSortOrderField: unknown): number | undefined {
  if (rawSortOrderField === undefined) return undefined;

  if (typeof rawSortOrderField === 'number' && Number.isFinite(rawSortOrderField)) {
    return rawSortOrderField;
  }

  throw new ChecklistInputError({
    statusCode: 400,
    code: 'INVALID_SORT_ORDER',
    message: 'sortOrder 必须为有限数字',
  });
}

/**
 * 解析并校验可选块类型标识字段（允许 markdown/flow/mindmap 或匹配白名单的自定义标识）。
 * @param rawTypeField 原始 JSON 字段值。
 * @returns 合法块类型标识或 undefined。
 */
function parseOptionalBlockTypeField(rawTypeField: unknown): string | undefined {
  if (rawTypeField === undefined) return undefined;

  if (typeof rawTypeField !== 'string' || !BLOCK_TYPE_REGEX.test(rawTypeField)) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_BLOCK_TYPE',
      message: '块 type 必须为 1~64 位字母、数字、冒号、下划线或连字符',
    });
  }
  return rawTypeField;
}

/**
 * 解析并校验可选块级标题字段（须为字符串且 trim 后 ≤ 160 字符；允许传空串用于清空已有标题）。
 * @param rawTitleField 原始 JSON 字段值。
 * @returns 去除首尾空白后的块标题（可为空串表示清空）或 undefined。
 */
function parseOptionalBlockTitleField(rawTitleField: unknown): string | undefined {
  if (rawTitleField === undefined) return undefined;

  if (typeof rawTitleField !== 'string') {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_BLOCK_TITLE',
      message: '块 title 必须为字符串',
    });
  }
  const trimmedBlockTitle = rawTitleField.trim();
  if (trimmedBlockTitle.length > MAX_BLOCK_TITLE_CHARS) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_BLOCK_TITLE',
      message: '块 title 长度不能超过 160 个字符',
    });
  }
  return trimmedBlockTitle;
}

/**
 * 解析并校验可选块结构化 `data` 载荷字段（须为普通 JSON 对象且序列化体积 ≤ 1MB）。
 * @param rawDataField 原始 JSON 字段值。
 * @returns 深拷贝后的安全普通对象或 undefined。
 */
function parseOptionalBlockDataField(rawDataField: unknown): Record<string, unknown> | undefined {
  if (rawDataField === undefined) return undefined;

  if (!checks.isRecord(rawDataField)) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_BLOCK_DATA',
      message: '块 data 必须为普通 JSON 对象',
    });
  }
  let serializedData: string;
  try {
    serializedData = JSON.stringify(rawDataField);
  } catch {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_BLOCK_DATA',
      message: '块 data 无法序列化为合法 JSON 对象',
    });
  }
  if (typeof serializedData !== 'string' || !serializedData.startsWith('{')) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_BLOCK_DATA',
      message: '块 data 必须为普通 JSON 对象',
    });
  }
  if (serializedData.length > MAX_BLOCK_DATA_JSON_CHARS) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_BLOCK_DATA',
      message: '块 data JSON 体积不能超过 1MB',
    });
  }
  const clonedData = JSON.parse(serializedData) as unknown;
  if (!checks.isRecord(clonedData)) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_BLOCK_DATA',
      message: '块 data 必须为普通 JSON 对象',
    });
  }
  return clonedData;
}

/**
 * 解析并校验可选块多视角 `views` 载荷字段（须为普通对象、合法视角键、值仅允许字符串/对象/null，总体积 ≤ 2MB）。
 * @param rawViewsField 原始 JSON 字段值。
 * @returns 深拷贝后的安全多视角映射对象（保留 null 以便更新时删除单视角）或 undefined。
 */
function parseOptionalBlockViewsField(rawViewsField: unknown): Record<string, unknown> | undefined {
  if (rawViewsField === undefined) return undefined;

  if (!checks.isRecord(rawViewsField)) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_BLOCK_VIEWS',
      message: '块 views 必须为普通 JSON 对象',
    });
  }

  const cleanedViews: Record<string, unknown> = {};
  for (const [viewKey, rawViewValue] of Object.entries(rawViewsField)) {
    if (!BLOCK_TYPE_REGEX.test(viewKey) || checks.RESERVED_PROTO_KEYS.has(viewKey)) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_BLOCK_VIEWS',
        message: `块 views 视角键非法：${viewKey}`,
      });
    }
    if (rawViewValue === undefined) {
      continue;
    }
    const isAllowedValue = rawViewValue === null || typeof rawViewValue === 'string' || checks.isRecord(rawViewValue);
    if (!isAllowedValue) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_BLOCK_VIEWS',
        message: `块 views["${viewKey}"] 必须为字符串、普通 JSON 对象或 null`,
      });
    }
    cleanedViews[viewKey] = rawViewValue;
  }

  let serializedViews: string;
  try {
    serializedViews = JSON.stringify(cleanedViews);
  } catch {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_BLOCK_VIEWS',
      message: '块 views 无法序列化为合法 JSON 对象',
    });
  }
  if (typeof serializedViews !== 'string' || !serializedViews.startsWith('{')) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_BLOCK_VIEWS',
      message: '块 views 必须为普通 JSON 对象',
    });
  }
  if (serializedViews.length > MAX_BLOCK_VIEWS_JSON_CHARS) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_BLOCK_VIEWS',
      message: '块 views JSON 体积不能超过 2MB',
    });
  }
  const clonedViews = JSON.parse(serializedViews) as unknown;
  if (!checks.isRecord(clonedViews)) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_BLOCK_VIEWS',
      message: '块 views 必须为普通 JSON 对象',
    });
  }
  return clonedViews;
}

/**
 * 严格校验 `kb_ref` 知识文档引用块中的 `docId`（仅允许 `^[a-zA-Z0-9._-]{1,128}$`，拒绝 `..`、斜杠、空白与控制字符）。
 * @param docIdSpec 包含待校验 `docId` 的参数对象。
 * @returns 通过安全校验的 `docId` 字符串；非法时抛出 400 `ChecklistInputError`。
 */
export function validateKbRefDocId(docIdSpec: { readonly docId: unknown }): string {
  if (typeof docIdSpec.docId !== 'string') {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_KB_REF_DOC_ID',
      message: 'kb_ref 块 data.docId 必须为非空字符串',
    });
  }
  const rawDocId = docIdSpec.docId;
  //G 严禁静默 trim 掩盖含空白输入，同时拒绝孤点、连续点号 `..`、斜杠、反斜杠与控制字符防路径穿越与 XSS。
  if (
    rawDocId.length === 0
    || rawDocId === '.'
    || rawDocId.includes('..')
    || rawDocId.includes('/')
    || rawDocId.includes('\\')
    || hasAsciiControlChars(rawDocId)
    || !KB_REF_DOC_ID_REGEX.test(rawDocId)
  ) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_KB_REF_DOC_ID',
      message: 'kb_ref 块 data.docId 仅允许 1~128 位字母、数字、点、下划线或短横线，且禁止包含 ..、斜杠或空白',
    });
  }
  return rawDocId;
}

/**
 * 校验并归一化 `kb_ref` 知识文档引用块的结构化 `data` 载荷，自动归一化 `urn: "jimu://kb/" + docId`。
 * @param normalizeSpec 包含原始结构化 `data` 与可选块级回退标题的参数对象。
 * @returns 归一化后的安全 `kb_ref` 载荷对象。
 */
export function normalizeKbRefBlockData(normalizeSpec: {
  readonly rawData: Record<string, unknown> | undefined;    /** 块结构化载荷对象 */
  readonly fallbackTitle?: string;                          /** 可选块级标题兜底值 */
}): Record<string, unknown> {
  if (normalizeSpec.rawData === undefined || !checks.isRecord(normalizeSpec.rawData)) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_KB_REF_DATA',
      message: 'kb_ref 块必须提供包含合法 docId 的 data 对象',
    });
  }
  const safeDocId = validateKbRefDocId({ docId: normalizeSpec.rawData.docId });
  const normalizedData: Record<string, unknown> = {
    ...normalizeSpec.rawData,
    docId: safeDocId,
    urn: `${KB_REF_URN_PREFIX}${safeDocId}`,
  };

  if (normalizeSpec.rawData.title !== undefined) {
    if (typeof normalizeSpec.rawData.title !== 'string') {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_KB_REF_DATA',
        message: 'kb_ref 块 data.title 必须为字符串',
      });
    }
    const cleanDataTitle = normalizeSpec.rawData.title.trim();
    if (cleanDataTitle.length > MAX_BLOCK_TITLE_CHARS) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_KB_REF_DATA',
        message: 'kb_ref 块 data.title 长度不能超过 160 个字符',
      });
    }
    if (cleanDataTitle.length > 0) {
      normalizedData.title = cleanDataTitle;
    }
    if (cleanDataTitle.length === 0) {
      delete normalizedData.title;
    }
  }
  if (normalizedData.title === undefined && normalizeSpec.fallbackTitle !== undefined) {
    const cleanFallbackTitle = normalizeSpec.fallbackTitle.trim();
    if (cleanFallbackTitle.length > 0 && cleanFallbackTitle.length <= MAX_BLOCK_TITLE_CHARS) {
      normalizedData.title = cleanFallbackTitle;
    }
  }

  if (normalizeSpec.rawData.headingAnchor !== undefined) {
    if (typeof normalizeSpec.rawData.headingAnchor !== 'string') {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_KB_REF_DATA',
        message: 'kb_ref 块 data.headingAnchor 必须为字符串',
      });
    }
    const cleanAnchor = normalizeSpec.rawData.headingAnchor.trim().replace(/^#+/u, '').trim();
    if (cleanAnchor.length > MAX_KB_REF_ANCHOR_CHARS || hasAsciiControlChars(cleanAnchor)) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_KB_REF_DATA',
        message: 'kb_ref 块 data.headingAnchor 长度不能超过 128 个字符且不能含控制字符',
      });
    }
    if (cleanAnchor.length > 0) {
      normalizedData.headingAnchor = cleanAnchor;
    }
    if (cleanAnchor.length === 0) {
      delete normalizedData.headingAnchor;
    }
  }

  return normalizedData;
}

/**
 * 从待删除清单项集合中提取全部合法且去重的 `kb_ref` 知识文档引用（覆盖主 `data` 与多视角 `views.kb_ref`）。
 * @param collectSpec 包含待删除清单项数组的参数对象。
 * @returns 去重后的 `{ itemId, docId }` 列表，供前端或调用方异步解绑知识库反向链接。
 */
export function collectKbRefLinksFromItems(collectSpec: {
  readonly items: readonly ChecklistItem[];    /** 待删除的清单项列表 */
}): ChecklistRemovedKbRefLink[] {
  const seenKeys = new Set<string>();
  const collected: ChecklistRemovedKbRefLink[] = [];

  const pushIfValid = (itemId: string, rawDocId: unknown): void => {
    if (typeof rawDocId !== 'string') return;

    if (
      rawDocId.length === 0
      || rawDocId === '.'
      || rawDocId.includes('..')
      || rawDocId.includes('/')
      || rawDocId.includes('\\')
      || hasAsciiControlChars(rawDocId)
      || !KB_REF_DOC_ID_REGEX.test(rawDocId)
    ) {
      return;
    }
    const dedupeKey = `${itemId}\u0000${rawDocId}`;
    if (seenKeys.has(dedupeKey)) return;

    seenKeys.add(dedupeKey);
    collected.push({ itemId, docId: rawDocId });
  };

  for (const itemRecord of collectSpec.items) {
    for (const blockRecord of itemRecord.blocks) {
      if (blockRecord.type === KB_REF_BLOCK_TYPE && checks.isRecord(blockRecord.data)) {
        pushIfValid(itemRecord.id, blockRecord.data.docId);
      }
      if (checks.isRecord(blockRecord.views)) {
        const kbRefView = blockRecord.views[KB_REF_BLOCK_TYPE];
        if (checks.isRecord(kbRefView)) {
          pushIfValid(itemRecord.id, kbRefView.docId);
        }
      }
    }
  }

  return collected;
}

/**
 * 若多视角映射 `views` 中包含非空 `kb_ref` 视角，则对其载荷执行与主 `data` 等价的严格安全校验与 URN 归一化。
 * @param viewsSpec 包含待检查多视角映射与可选回退标题的参数对象。
 * @returns 归一化后的多视角映射或 undefined。
 */
function normalizeKbRefViewsIfPresent(viewsSpec: {
  readonly views: Record<string, unknown> | undefined;    /** 待检查的多视角映射 */
  readonly fallbackTitle?: string;                        /** 可选回退标题 */
}): Record<string, unknown> | undefined {
  if (viewsSpec.views === undefined) return undefined;

  if (!Object.prototype.hasOwnProperty.call(viewsSpec.views, KB_REF_BLOCK_TYPE)) {
    return viewsSpec.views;
  }

  const rawKbRefView = viewsSpec.views[KB_REF_BLOCK_TYPE];
  if (rawKbRefView === null || rawKbRefView === undefined) return viewsSpec.views;

  if (!checks.isRecord(rawKbRefView)) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_KB_REF_DATA',
      message: 'kb_ref 视角载荷必须为包含合法 docId 的 JSON 对象',
    });
  }
  const normalizedKbRefView = normalizeKbRefBlockData({
    rawData: rawKbRefView,
    fallbackTitle: viewsSpec.fallbackTitle,
  });
  return {
    ...viewsSpec.views,
    [KB_REF_BLOCK_TYPE]: normalizedKbRefView,
  };
}

/**
 * 从 `kb_ref` 块提取面向摘要预览的紧凑可读文本（包含文档标题、docId 与可选摘录说明）。
 * @param blockRecord 目标清单块记录。
 * @returns 非空摘要文本；非 `kb_ref` 块或无有效字段时返回空串。
 */
function buildKbRefPreviewText(blockRecord: ChecklistBlock): string {
  if (blockRecord.type !== KB_REF_BLOCK_TYPE) return '';

  let docId = '';
  let dataTitle = '';
  let headingAnchor = '';
  if (blockRecord.data !== undefined && checks.isRecord(blockRecord.data)) {
    if (typeof blockRecord.data.docId === 'string') {
      docId = blockRecord.data.docId.trim();
    }
    if (typeof blockRecord.data.title === 'string') {
      dataTitle = blockRecord.data.title.trim();
    }
    if (typeof blockRecord.data.headingAnchor === 'string') {
      headingAnchor = blockRecord.data.headingAnchor.trim().replace(/^#+/u, '').trim();
    }
  }
  let resolvedTitle = (blockRecord.title ?? '').trim();
  if (resolvedTitle.length === 0) {
    resolvedTitle = dataTitle;
  }
  const excerpt = blockRecord.content.trim();

  const headerParts: string[] = [];
  if (resolvedTitle.length > 0) {
    headerParts.push(resolvedTitle);
  }
  if (headingAnchor.length > 0) {
    headerParts.push(`#${headingAnchor}`);
  }
  if (docId.length > 0 && docId !== resolvedTitle) {
    headerParts.push(`(${docId})`);
  }
  const headerText = headerParts.join(' ');
  if (headerText.length > 0 && excerpt.length > 0) return `知识文档：${headerText} — ${excerpt}`;
  if (headerText.length > 0) return `知识文档：${headerText}`;

  return excerpt;
}

/**
 * 归一化新建块时的正文与多视角映射：移除 `null` 键并保持 `content` 与 `views.markdown` 一致。
 * @param normalizeInput 新建块的原始正文与已校验多视角对象。
 * @returns 归一化后的正文与可选多视角对象。
 */
function normalizeCreatedBlockContentAndViews(
  normalizeInput: NormalizeCreatedBlockViewsInput,
): NormalizedCreatedBlockViewsResult {
  const { rawContent, rawViews } = normalizeInput;
  if (rawViews === undefined) return { content: rawContent ?? '' };

  const cleanedViews: Record<string, unknown> = {};
  let viewCount = 0;
  for (const [viewKey, viewValue] of Object.entries(rawViews)) {
    if (viewValue === null || viewValue === undefined) {
      continue;
    }
    cleanedViews[viewKey] = viewValue;
    viewCount += 1;
  }
  if (viewCount === 0) return { content: rawContent ?? '' };

  let normalizedContent = rawContent ?? '';
  if (typeof cleanedViews.markdown === 'string') {
    if (rawContent === undefined || (normalizedContent.length === 0 && cleanedViews.markdown.length > 0)) {
      normalizedContent = cleanedViews.markdown;
    }
    if (rawContent !== undefined && normalizedContent.length > 0) {
      cleanedViews.markdown = normalizedContent;
    }
  }
  if (JSON.stringify(cleanedViews).length > MAX_BLOCK_VIEWS_JSON_CHARS) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_BLOCK_VIEWS',
      message: '块 views JSON 体积不能超过 2MB',
    });
  }
  return {
    content: normalizedContent,
    views: cleanedViews,
  };
}

/**
 * 校验并深拷贝磁盘 JSON 中的可选块多视角 `views` 对象（结构异常时静默忽略，兼容历史无 `views` 块）。
 * @param rawViews 磁盘未知 views 字段值。
 * @returns 合法深拷贝的 views 映射对象或 undefined。
 */
function parseStoredBlockViews(rawViews: unknown): Record<string, unknown> | undefined {
  if (rawViews === undefined || !checks.isRecord(rawViews)) return undefined;

  const cleanedViews: Record<string, unknown> = {};
  let validCount = 0;
  for (const [viewKey, viewValue] of Object.entries(rawViews)) {
    if (!BLOCK_TYPE_REGEX.test(viewKey) || checks.RESERVED_PROTO_KEYS.has(viewKey)) {
      continue;
    }
    if (typeof viewValue !== 'string' && !checks.isRecord(viewValue)) {
      continue;
    }
    cleanedViews[viewKey] = viewValue;
    validCount += 1;
  }
  if (validCount === 0) return undefined;

  try {
    const serializedViews = JSON.stringify(cleanedViews);
    if (
      typeof serializedViews !== 'string'
      || !serializedViews.startsWith('{')
      || serializedViews.length > MAX_BLOCK_VIEWS_JSON_CHARS
    ) {
      return undefined;
    }
    const clonedDiskViews = JSON.parse(serializedViews) as unknown;
    if (checks.isRecord(clonedDiskViews)) return clonedDiskViews;
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * 解析并校验可选块作者角色字段（仅允许 `human` 或 `ai`）。
 * @param rawRoleField 原始 JSON 字段值。
 * @returns 合法角色或 undefined。
 */
function parseOptionalAuthorRole(rawRoleField: unknown): ChecklistBlockAuthorRole | undefined {
  if (rawRoleField === undefined) return undefined;
  if (rawRoleField === 'human' || rawRoleField === 'ai') return rawRoleField;

  throw new ChecklistInputError({
    statusCode: 400,
    code: 'INVALID_AUTHOR_ROLE',
    message: 'authorRole 必须为 human 或 ai',
  });
}

/**
 * 按作者名、角色与可选鉴权用户名归一化最终显示作者名称。
 * @param authorSpec 原始作者名、角色与人类回退作者名对象。
 * @returns 非空作者名称。
 */
function resolveBlockAuthorName(authorSpec: {
  readonly rawAuthor?: string;                /** 可选原始作者名 */
  readonly role: ChecklistBlockAuthorRole;    /** 作者角色 */
  readonly fallbackHumanAuthor?: string;      /** 可选鉴权用户回退作者名 */
}): string {
  if (authorSpec.rawAuthor !== undefined) {
    const trimmedAuthor = authorSpec.rawAuthor.trim();
    if (trimmedAuthor.length > 0) return trimmedAuthor;
  }
  if (authorSpec.role === 'ai') return 'AI';

  if (authorSpec.fallbackHumanAuthor !== undefined) {
    const trimmedFallback = authorSpec.fallbackHumanAuthor.trim();
    if (trimmedFallback.length > 0) return trimmedFallback;
  }
  return DEFAULT_HUMAN_BLOCK_AUTHOR;
}

/**
 * 生成 `blk_<10hex>` 格式的唯一块主键 ID。
 * @param existingBlockIds 当前项内已存在的块 ID 集合。
 * @returns 唯一块 ID 字符串。
 */
function generateChecklistBlockId(existingBlockIds: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const candidateId = `blk_${crypto.randomBytes(5).toString('hex')}`;
    if (!existingBlockIds.has(candidateId)) return candidateId;
  }
  return `blk_${crypto.randomBytes(5).toString('hex')}`;
}

/**
 * 为旧版无 `blocks` 记录生成稳定的确定性投影块 ID（格式 `blk_<10hex>`）。
 * @param itemId 旧清单项 ID。
 * @returns 确定性块 ID。
 */
function buildLegacyProjectedBlockId(itemId: string): string {
  const hashHex = crypto.createHash('sha256').update(`legacy-block:${itemId}`).digest('hex').slice(0, 10);
  return `blk_${hashHex}`;
}

/**
 * 将块数组聚合为向下兼容的 Markdown 摘要文本（写入 `item.content`）。
 * @param blockList 当前块数组。
 * @returns 聚合后的正文字符串。
 */
function buildContentSummaryFromBlocks(blockList: readonly ChecklistBlock[]): string {
  const nonEmptySegments: string[] = [];
  for (const blockRecord of blockList) {
    if (blockRecord.content.trim().length > 0) {
      nonEmptySegments.push(blockRecord.content);
    }
  }
  return nonEmptySegments.join('\n\n');
}

/**
 * 深拷贝单块结构化 JSON 载荷（防外部引用修改污染内存状态）。
 * @param sourceData 原始结构化载荷对象。
 * @returns 独立深拷贝副本。
 */
function cloneBlockData(sourceData: Record<string, unknown>): Record<string, unknown> {
  return structuredClone(sourceData);
}

/**
 * 深拷贝单块多视角 `views` 载荷（防外部引用修改污染内存状态）。
 * @param sourceViews 原始多视角映射对象。
 * @returns 独立深拷贝副本。
 */
function cloneBlockViews(sourceViews: Record<string, unknown>): Record<string, unknown> {
  return structuredClone(sourceViews);
}

/**
 * 深拷贝单块审核标注记录（防外部引用修改污染内存状态）。
 * @param sourceReview 原始审核标注记录。
 * @returns 独立副本。
 */
function cloneChecklistBlockReview(sourceReview: ChecklistBlockReview): ChecklistBlockReview {
  let clonedReview: ChecklistBlockReview = {
    status: sourceReview.status,
    reviewer: sourceReview.reviewer,
    reviewedAt: sourceReview.reviewedAt,
  };
  if (sourceReview.note !== undefined && sourceReview.note.length > 0) {
    clonedReview = { ...clonedReview, note: sourceReview.note };
  }
  return clonedReview;
}

/**
 * 校验并解析磁盘 JSON 中的可选块级审核标注记录。
 * @param rawReview 磁盘未知 review 字段值。
 * @returns 合法的 ChecklistBlockReview 或 undefined。
 */
function parseStoredChecklistBlockReview(rawReview: unknown): ChecklistBlockReview | undefined {
  if (!checks.isRecord(rawReview)) return undefined;

  const rawStatus = rawReview.status;
  if (rawStatus !== 'approved' && rawStatus !== 'changes_requested' && rawStatus !== 'commented') {
    return undefined;
  }
  const rawReviewer = rawReview.reviewer;
  if (typeof rawReviewer !== 'string' || rawReviewer.trim().length === 0) return undefined;

  const rawReviewedAt = rawReview.reviewedAt;
  if (typeof rawReviewedAt !== 'number' || !Number.isFinite(rawReviewedAt)) return undefined;

  let parsedReview: ChecklistBlockReview = {
    status: rawStatus,
    reviewer: rawReviewer.trim(),
    reviewedAt: rawReviewedAt,
  };
  if (typeof rawReview.note === 'string') {
    const trimmedNote = rawReview.note.trim();
    if (trimmedNote.length > 0 && trimmedNote.length <= MAX_BLOCK_REVIEW_NOTE_CHARS) {
      parsedReview = { ...parsedReview, note: trimmedNote };
    }
  }
  return parsedReview;
}

/**
 * 深拷贝单条块记录（含可选 `title`、`data`、`views` 与 `review` 载荷）。
 * @param sourceBlock 原始块记录。
 * @returns 独立块副本。
 */
function cloneChecklistBlock(sourceBlock: ChecklistBlock): ChecklistBlock {
  let clonedBlock: ChecklistBlock = {
    id: sourceBlock.id,
    author: sourceBlock.author,
    authorRole: sourceBlock.authorRole,
    content: sourceBlock.content,
    createdAt: sourceBlock.createdAt,
    updatedAt: sourceBlock.updatedAt,
  };
  if (sourceBlock.type !== undefined) {
    clonedBlock = { ...clonedBlock, type: sourceBlock.type };
  }
  if (sourceBlock.title !== undefined && sourceBlock.title.length > 0) {
    clonedBlock = { ...clonedBlock, title: sourceBlock.title };
  }
  if (sourceBlock.data !== undefined) {
    clonedBlock = { ...clonedBlock, data: cloneBlockData(sourceBlock.data) };
  }
  if (sourceBlock.views !== undefined) {
    clonedBlock = { ...clonedBlock, views: cloneBlockViews(sourceBlock.views) };
  }
  if (sourceBlock.review !== undefined) {
    clonedBlock = { ...clonedBlock, review: cloneChecklistBlockReview(sourceBlock.review) };
  }
  return clonedBlock;
}

/**
 * 深拷贝单条多 AI 竞标方案记录。
 * @param sourceBid 原始竞标方案。
 * @returns 独立副本。
 */
function cloneChecklistAuctionBid(sourceBid: ChecklistAuctionBid): ChecklistAuctionBid {
  return {
    agent: sourceBid.agent,
    model: sourceBid.model,
    skills: [...sourceBid.skills],
    tools: [...sourceBid.tools],
    plan: sourceBid.plan,
    submittedAt: sourceBid.submittedAt,
  };
}

/**
 * 深拷贝单条多 AI 票选投票记录。
 * @param sourceVote 原始投票记录。
 * @returns 独立副本。
 */
function cloneChecklistAuctionVote(sourceVote: ChecklistAuctionVote): ChecklistAuctionVote {
  let clonedVote: ChecklistAuctionVote = {
    voter: sourceVote.voter,
    targetAgent: sourceVote.targetAgent,
    votedAt: sourceVote.votedAt,
  };
  if (sourceVote.reason !== undefined && sourceVote.reason.length > 0) {
    clonedVote = { ...clonedVote, reason: sourceVote.reason };
  }
  return clonedVote;
}

/**
 * 深拷贝多 AI 抢标与票选仲裁状态对象。
 * @param sourceAuction 原始竞标仲裁状态。
 * @returns 独立副本。
 */
function cloneChecklistAuctionState(sourceAuction: ChecklistAuctionState): ChecklistAuctionState {
  let clonedAuction: ChecklistAuctionState = {
    status: sourceAuction.status,
    openedAt: sourceAuction.openedAt,
    bidWindowMs: sourceAuction.bidWindowMs,
    bidEndsAt: sourceAuction.bidEndsAt,
    voteWindowMs: sourceAuction.voteWindowMs,
    voteEndsAt: sourceAuction.voteEndsAt,
    bids: sourceAuction.bids.map((bidEntry) => cloneChecklistAuctionBid(bidEntry)),
    votes: sourceAuction.votes.map((voteEntry) => cloneChecklistAuctionVote(voteEntry)),
  };
  if (sourceAuction.winner !== undefined && sourceAuction.winner.length > 0) {
    clonedAuction = { ...clonedAuction, winner: sourceAuction.winner };
  }
  if (sourceAuction.decidedAt !== undefined) {
    clonedAuction = { ...clonedAuction, decidedAt: sourceAuction.decidedAt };
  }
  if (sourceAuction.decisionSummary !== undefined && sourceAuction.decisionSummary.length > 0) {
    clonedAuction = { ...clonedAuction, decisionSummary: sourceAuction.decisionSummary };
  }
  return clonedAuction;
}

/**
 * 从未知数组字段中提取并归一化字符串标签数组（跳过非字符串项）。
 * @param rawArrayField 磁盘未知数组字段。
 * @returns 归一化后的字符串数组。
 */
function extractNormalizedStringList(rawArrayField: unknown): string[] {
  if (!Array.isArray(rawArrayField)) return [];

  const collectedStrings: string[] = [];
  for (const rawEntry of rawArrayField) {
    if (typeof rawEntry === 'string') {
      collectedStrings.push(rawEntry);
    }
  }
  return normalizeChecklistTags(collectedStrings);
}

/**
 * 校验并解析磁盘 JSON 中的可选多 AI 竞标仲裁状态。
 * @param rawAuction 磁盘 JSON 中的未知 auction 字段值。
 * @returns 合法的 ChecklistAuctionState 或 undefined。
 */
function parseStoredChecklistAuction(rawAuction: unknown): ChecklistAuctionState | undefined {
  if (!checks.isRecord(rawAuction)) return undefined;

  const rawStatus = rawAuction.status;
  if (rawStatus !== 'bidding' && rawStatus !== 'voting' && rawStatus !== 'decided') {
    return undefined;
  }

  const rawOpenedAt = rawAuction.openedAt;
  const rawBidWindowMs = rawAuction.bidWindowMs;
  const rawBidEndsAt = rawAuction.bidEndsAt;
  const rawVoteWindowMs = rawAuction.voteWindowMs;
  const rawVoteEndsAt = rawAuction.voteEndsAt;
  if (typeof rawOpenedAt !== 'number' || !Number.isFinite(rawOpenedAt)) return undefined;
  if (typeof rawBidWindowMs !== 'number' || !Number.isFinite(rawBidWindowMs)) return undefined;
  if (typeof rawBidEndsAt !== 'number' || !Number.isFinite(rawBidEndsAt)) return undefined;
  if (typeof rawVoteWindowMs !== 'number' || !Number.isFinite(rawVoteWindowMs)) return undefined;
  if (typeof rawVoteEndsAt !== 'number' || !Number.isFinite(rawVoteEndsAt)) return undefined;
  if (!Array.isArray(rawAuction.bids) || !Array.isArray(rawAuction.votes)) return undefined;

  const parsedBids: ChecklistAuctionBid[] = [];
  const seenBidAgents = new Set<string>();
  for (const rawBid of rawAuction.bids) {
    if (!checks.isRecord(rawBid) || typeof rawBid.agent !== 'string') {
      continue;
    }
    const normalizedAgent = rawBid.agent.trim();
    if (
      normalizedAgent.length === 0
      || normalizedAgent.length > MAX_CLAIM_AGENT_CHARS
      || seenBidAgents.has(normalizedAgent)
    ) {
      continue;
    }
    if (typeof rawBid.submittedAt !== 'number' || !Number.isFinite(rawBid.submittedAt)) {
      continue;
    }
    let normalizedModel = '';
    if (typeof rawBid.model === 'string') {
      normalizedModel = rawBid.model.trim().slice(0, MAX_WORKER_MODEL_CHARS);
    }
    let normalizedPlan = '';
    if (typeof rawBid.plan === 'string') {
      normalizedPlan = rawBid.plan.trim().slice(0, MAX_AUCTION_PLAN_CHARS);
    }
    seenBidAgents.add(normalizedAgent);
    parsedBids.push({
      agent: normalizedAgent,
      model: normalizedModel,
      skills: extractNormalizedStringList(rawBid.skills),
      tools: extractNormalizedStringList(rawBid.tools),
      plan: normalizedPlan,
      submittedAt: rawBid.submittedAt,
    });
  }

  const parsedVotes: ChecklistAuctionVote[] = [];
  const seenVoters = new Set<string>();
  for (const rawVote of rawAuction.votes) {
    if (!checks.isRecord(rawVote)) {
      continue;
    }
    if (typeof rawVote.voter !== 'string' || typeof rawVote.targetAgent !== 'string') {
      continue;
    }
    const normalizedVoter = rawVote.voter.trim();
    const normalizedTarget = rawVote.targetAgent.trim();
    const isInvalidVote =
      !seenBidAgents.has(normalizedVoter)
      || !seenBidAgents.has(normalizedTarget)
      || seenVoters.has(normalizedVoter);
    if (isInvalidVote) {
      continue;
    }
    if (typeof rawVote.votedAt !== 'number' || !Number.isFinite(rawVote.votedAt)) {
      continue;
    }
    seenVoters.add(normalizedVoter);
    let parsedVote: ChecklistAuctionVote = {
      voter: normalizedVoter,
      targetAgent: normalizedTarget,
      votedAt: rawVote.votedAt,
    };
    if (typeof rawVote.reason === 'string') {
      const trimmedReason = rawVote.reason.trim();
      if (trimmedReason.length > 0 && trimmedReason.length <= MAX_AUCTION_VOTE_REASON_CHARS) {
        parsedVote = { ...parsedVote, reason: trimmedReason };
      }
    }
    parsedVotes.push(parsedVote);
  }

  let parsedAuction: ChecklistAuctionState = {
    status: rawStatus,
    openedAt: rawOpenedAt,
    bidWindowMs: rawBidWindowMs,
    bidEndsAt: rawBidEndsAt,
    voteWindowMs: rawVoteWindowMs,
    voteEndsAt: rawVoteEndsAt,
    bids: parsedBids,
    votes: parsedVotes,
  };
  if (typeof rawAuction.winner === 'string' && rawAuction.winner.trim().length > 0) {
    parsedAuction = { ...parsedAuction, winner: rawAuction.winner.trim() };
  }
  if (typeof rawAuction.decidedAt === 'number' && Number.isFinite(rawAuction.decidedAt)) {
    parsedAuction = { ...parsedAuction, decidedAt: rawAuction.decidedAt };
  }
  if (typeof rawAuction.decisionSummary === 'string' && rawAuction.decisionSummary.trim().length > 0) {
    parsedAuction = { ...parsedAuction, decisionSummary: rawAuction.decisionSummary.trim() };
  }
  return parsedAuction;
}

/**
 * 提取 Fastify 单值请求头文本（数组头仅取首项）。
 * @param rawHeader Fastify 原始请求头值。
 * @returns 单字符串或 undefined。
 */
function getHeaderSingleValue(rawHeader: string | string[] | undefined): string | undefined {
  if (typeof rawHeader === 'string') return rawHeader;
  if (Array.isArray(rawHeader)) return rawHeader[0];

  return undefined;
}

/**
 * 计算独立 Worker 令牌的 SHA-256 十六进制哈希（绝不落盘明文令牌）。
 * @param rawPlainToken 明文 Worker 令牌。
 * @returns 64 位小写 SHA-256 十六进制字符串。
 */
function hashWorkerToken(rawPlainToken: string): string {
  return crypto.createHash('sha256').update(rawPlainToken, 'utf8').digest('hex');
}

/**
 * 恒定时间比对两个哈希字符串，消除时序侧信道风险。
 * @param leftText 左侧哈希文本。
 * @param rightText 右侧哈希文本。
 * @returns 完全相等返回 true。
 */
function constantTimeHashEqual(leftText: string, rightText: string): boolean {
  const leftBuf = Buffer.from(leftText, 'utf8');
  const rightBuf = Buffer.from(rightText, 'utf8');
  if (leftBuf.length !== rightBuf.length) return false;

  return crypto.timingSafeEqual(leftBuf, rightBuf);
}

/**
 * 解析并校验 HTTP 请求体中的可选 `allowedRootIds` 字段（最多 100 项，每项经清洗非空且 ≤ 64 字符）。
 * @param rawValue 原始 JSON 字段值。
 * @returns 去重后的合法根任务 ID 数组或 undefined。
 */
function parseOptionalAllowedRootIdsField(rawValue: unknown): string[] | undefined {
  if (rawValue === undefined) return undefined;

  if (!Array.isArray(rawValue)) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_ALLOWED_ROOT_IDS',
      message: 'allowedRootIds 必须为字符串数组',
    });
  }
  if (rawValue.length > MAX_ALLOWED_ROOT_IDS) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_ALLOWED_ROOT_IDS',
      message: `allowedRootIds 条数不能超过 ${String(MAX_ALLOWED_ROOT_IDS)}`,
    });
  }
  const seenRootIds = new Set<string>();
  const normalizedRootIds: string[] = [];
  for (const rawEntry of rawValue) {
    if (typeof rawEntry !== 'string') {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_ALLOWED_ROOT_IDS',
        message: 'allowedRootIds 数组元素必须全部为字符串',
      });
    }
    const cleanRootId = rawEntry.trim();
    if (cleanRootId.length === 0) {
      continue;
    }
    if (cleanRootId.length > MAX_ALLOWED_ROOT_ID_CHARS) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_ALLOWED_ROOT_IDS',
        message: `allowedRootIds 每项长度不能超过 ${String(MAX_ALLOWED_ROOT_ID_CHARS)} 字符`,
      });
    }
    if (seenRootIds.has(cleanRootId)) {
      continue;
    }
    seenRootIds.add(cleanRootId);
    normalizedRootIds.push(cleanRootId);
  }
  return normalizedRootIds;
}

/**
 * 宽容清洗磁盘或用户 `meta.ctlistAllowedRootIds` 中的未知授权根目录数组（不抛异常，空数组返回 undefined）。
 * @param rawValue 磁盘或元数据中的未知值。
 * @returns 非空去重后的合法根任务 ID 数组；未设置或为空返回 undefined。
 */
function sanitizeStoredAllowedRootIds(rawValue: unknown): string[] | undefined {
  if (!Array.isArray(rawValue)) return undefined;

  const seenRootIds = new Set<string>();
  const normalizedRootIds: string[] = [];
  for (const rawEntry of rawValue) {
    if (typeof rawEntry !== 'string') {
      continue;
    }
    const cleanRootId = rawEntry.trim();
    if (cleanRootId.length === 0 || cleanRootId.length > MAX_ALLOWED_ROOT_ID_CHARS) {
      continue;
    }
    if (seenRootIds.has(cleanRootId)) {
      continue;
    }
    seenRootIds.add(cleanRootId);
    normalizedRootIds.push(cleanRootId);
    if (normalizedRootIds.length >= MAX_ALLOWED_ROOT_IDS) {
      break;
    }
  }
  if (normalizedRootIds.length === 0) return undefined;

  return normalizedRootIds;
}

/**
 * 给定非空授权根任务 ID 列表与当前全量清单条目，通过 `parentId` 向下广度遍历收集全部允许访问的节点 ID 集合。
 * @param scopeInput 包含授权根目录 ID 列表与全量条目列表的参数对象。
 * @returns 允许访问的全部条目 ID 集合（含允许根任务本身及其全部子孙节点）。
 */
export function resolveAllowedItemIdSet(scopeInput: ResolveAllowedItemIdSetInput): Set<string> {
  const existingItemIdSet = new Set<string>();
  const childrenByParentId = new Map<string, string[]>();
  for (const itemRecord of scopeInput.items) {
    existingItemIdSet.add(itemRecord.id);
    const parentId = itemRecord.parentId ?? null;
    if (typeof parentId === 'string' && parentId.length > 0 && parentId !== itemRecord.id) {
      const childBucket = childrenByParentId.get(parentId);
      if (childBucket !== undefined) {
        childBucket.push(itemRecord.id);
        continue;
      }
      childrenByParentId.set(parentId, [itemRecord.id]);
    }
  }

  const allowedIdSet = new Set<string>();
  const bfsQueue: string[] = [];
  for (const rawRootId of scopeInput.allowedRootIds) {
    const cleanRootId = rawRootId.trim();
    if (cleanRootId.length === 0 || !existingItemIdSet.has(cleanRootId) || allowedIdSet.has(cleanRootId)) {
      continue;
    }
    allowedIdSet.add(cleanRootId);
    bfsQueue.push(cleanRootId);
  }

  let queueHead = 0;
  while (queueHead < bfsQueue.length) {
    const currentItemId = bfsQueue[queueHead];
    queueHead += 1;
    if (currentItemId === undefined) {
      continue;
    }
    const directChildIds = childrenByParentId.get(currentItemId);
    if (directChildIds === undefined) {
      continue;
    }
    for (const childId of directChildIds) {
      if (allowedIdSet.has(childId)) {
        continue;
      }
      allowedIdSet.add(childId);
      bfsQueue.push(childId);
    }
  }

  return allowedIdSet;
}

/** 摘要模式下 `summaryPreview` 最大截断字符数（Unicode 码点）。 */
const MAX_SUMMARY_PREVIEW_CHARS = 160;

/** 服务端全文搜索查询参数 `q` 最大允许字符数（Unicode 码点）。 */
const MAX_SEARCH_QUERY_CHARS = 200;

/** 服务端全文搜索命中上下文摘要 `matchedSnippet` 最大字符数（Unicode 码点）。 */
const MAX_SEARCH_SNIPPET_CHARS = 140;

/** 服务端全文搜索递归提取结构化块 `data` / `views` 文本的最大嵌套深度。 */
const MAX_SEARCH_DATA_DEPTH = 6;

/** 服务端全文搜索单条任务从结构化载荷提取的最大文本片段数。 */
const MAX_SEARCH_DATA_SEGMENTS = 240;

/** 列表 HTTP 响应缓存最大保存的 `(mode, scope)` 槽位数（防高基数多作用域内存增长）。 */
const MAX_ITEMS_RESPONSE_CACHE_ENTRIES = 64;

/** 匹配 Markdown 内联 `data:image/...` 大体量 Base64 片段正则（摘要预览与全文搜索自动剥离）。 */
const SUMMARY_DATA_IMAGE_URI_RE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/giu;

/** 规范化后的清单全文搜索查询结构。 */
interface NormalizedChecklistSearchQuery {
  readonly normalizedQuery: string;         /** 折叠空白后的小写规范化查询串 */
  readonly tokens: readonly string[];       /** 拆分后的非空小写关键词数组（AND 匹配） */
}

/** 服务端全文搜索匹配与祖先链保留结果。 */
interface ChecklistFullTextSearchResult {
  readonly items: readonly ChecklistItem[];                   /** 命中条目及其祖先节点（保持原始排序） */
  readonly matchedSnippetMap: ReadonlyMap<string, string>;    /** 直接命中条目 ID → 命中上下文片段 */
}

/**
 * 解析并校验 `GET /items` 可选全文搜索查询参数 `q`（支持空白拆分多词 AND，超 200 字符返回 400）。
 * @param rawQuery Fastify 解析后的 query 对象。
 * @returns 非空有效查询结构，缺省或纯空白返回 undefined。
 */
function parseSearchQueryParam(rawQuery: unknown): NormalizedChecklistSearchQuery | undefined {
  if (!checks.isRecord(rawQuery)) return undefined;

  const rawSearch = rawQuery.q;
  if (rawSearch === undefined || rawSearch === null) return undefined;

  let queryText = '';
  if (typeof rawSearch === 'string') {
    queryText = rawSearch;
  }
  if (Array.isArray(rawSearch) && typeof rawSearch[0] === 'string') {
    queryText = rawSearch[0];
  }
  const trimmed = queryText.trim();
  if (trimmed.length === 0) return undefined;

  if (Array.from(trimmed).length > MAX_SEARCH_QUERY_CHARS) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_SEARCH_QUERY',
      message: `搜索关键词 q 长度不能超过 ${String(MAX_SEARCH_QUERY_CHARS)} 字符`,
    });
  }

  const rawParts = trimmed.toLowerCase().split(/\s+/u);
  const tokens: string[] = [];
  for (const part of rawParts) {
    if (part.length > 0) {
      tokens.push(part);
    }
  }
  if (tokens.length === 0) return undefined;

  return {
    normalizedQuery: tokens.join(' '),
    tokens,
  };
}

/**
 * 剥离正文中的内联 `data:image/...;base64,...` 噪声，防止图片编码误命中搜索词或污染摘要。
 * @param rawText 原始文本。
 * @returns 剥离 Base64 图片噪声并压缩空白后的文本。
 */
function stripSearchDataImageNoise(rawText: string): string {
  return rawText.replace(SUMMARY_DATA_IMAGE_URI_RE, ' ').replace(/\s+/gu, ' ').trim();
}

/**
 * 递归从结构化块 `data` 或多视角 `views` 中安全提取可读文本片段（自动跳过 `data:image/` 与超深载荷）。
 * @param collectSpec 包含当前节点、嵌套深度与输出片段数组的参数对象。
 */
function collectSearchableDataSegments(collectSpec: {
  readonly node: unknown;         /** 当前遍历值 */
  readonly depth: number;         /** 当前递归深度 */
  readonly segments: string[];    /** 输出文本片段数组 */
}): void {
  if (collectSpec.segments.length >= MAX_SEARCH_DATA_SEGMENTS || collectSpec.depth > MAX_SEARCH_DATA_DEPTH) {
    return;
  }
  if (collectSpec.node === null || collectSpec.node === undefined) return;

  if (typeof collectSpec.node === 'string') {
    const trimmed = collectSpec.node.trim();
    if (trimmed.length === 0 || trimmed.toLowerCase().startsWith('data:image/')) return;

    const cleaned = stripSearchDataImageNoise(trimmed);
    if (cleaned.length > 0) {
      collectSpec.segments.push(cleaned);
    }
    return;
  }
  if (Array.isArray(collectSpec.node)) {
    for (const element of collectSpec.node) {
      collectSearchableDataSegments({
        node: element,
        depth: collectSpec.depth + 1,
        segments: collectSpec.segments,
      });
      if (collectSpec.segments.length >= MAX_SEARCH_DATA_SEGMENTS) return;
    }
    return;
  }
  if (typeof collectSpec.node === 'object') {
    const recordObj = collectSpec.node as Record<string, unknown>;
    for (const fieldValue of Object.values(recordObj)) {
      collectSearchableDataSegments({
        node: fieldValue,
        depth: collectSpec.depth + 1,
        segments: collectSpec.segments,
      });
      if (collectSpec.segments.length >= MAX_SEARCH_DATA_SEGMENTS) return;
    }
  }
}

/**
 * 从单条完整 `ChecklistItem` 收集全部可检索文本片段（标题、标签、正文、占坑说明与全部 `blocks[].title/content/data/views`）。
 * @param sourceItem 完整清单条目。
 * @returns 已剥离 Base64 图片噪声的文本片段数组。
 */
function collectItemSearchSegments(sourceItem: ChecklistItem): string[] {
  const segments: string[] = [];
  const cleanTitle = stripSearchDataImageNoise(sourceItem.title);
  if (cleanTitle.length > 0) {
    segments.push(cleanTitle);
  }
  for (const tagItem of sourceItem.tags) {
    const cleanTag = tagItem.trim().replace(/^#+/u, '').trim();
    if (cleanTag.length > 0) {
      segments.push(cleanTag, `#${cleanTag}`);
    }
  }
  const cleanContent = stripSearchDataImageNoise(sourceItem.content);
  if (cleanContent.length > 0) {
    segments.push(cleanContent);
  }
  if (sourceItem.claim !== undefined) {
    const cleanAgent = stripSearchDataImageNoise(sourceItem.claim.agent);
    if (cleanAgent.length > 0) {
      segments.push(cleanAgent);
    }
    if (sourceItem.claim.note !== undefined) {
      const cleanNote = stripSearchDataImageNoise(sourceItem.claim.note);
      if (cleanNote.length > 0) {
        segments.push(cleanNote);
      }
    }
  }
  for (const blockRecord of sourceItem.blocks) {
    if (blockRecord.title !== undefined) {
      const cleanBlockTitle = stripSearchDataImageNoise(blockRecord.title);
      if (cleanBlockTitle.length > 0) {
        segments.push(cleanBlockTitle);
      }
    }
    const cleanBlockContent = stripSearchDataImageNoise(blockRecord.content);
    if (cleanBlockContent.length > 0) {
      segments.push(cleanBlockContent);
    }
    //M 对 kb_ref 块显式优先索引 docId、文档标题、小节锚点与 URN，避免受前置大块结构化片段上限挤占。
    if (blockRecord.type === KB_REF_BLOCK_TYPE && blockRecord.data !== undefined && checks.isRecord(blockRecord.data)) {
      const kbFields = [
        blockRecord.data.title,
        blockRecord.data.docId,
        blockRecord.data.headingAnchor,
        blockRecord.data.urn,
      ];
      for (const rawField of kbFields) {
        if (typeof rawField === 'string') {
          const cleanField = stripSearchDataImageNoise(rawField);
          if (cleanField.length > 0) {
            segments.push(cleanField);
          }
        }
      }
    }
    if (blockRecord.data !== undefined) {
      collectSearchableDataSegments({
        node: blockRecord.data,
        depth: 0,
        segments,
      });
    }
    if (blockRecord.views !== undefined) {
      collectSearchableDataSegments({
        node: blockRecord.views,
        depth: 0,
        segments,
      });
    }
  }
  return segments;
}

/**
 * 围绕首个命中关键词截取不超过 140 字符（Unicode 码点）的上下文摘要片段。
 * @param snippetSpec 包含候选文本片段与小写搜索关键词数组的参数对象。
 * @returns 截取后的紧凑上下文片段。
 */
function buildMatchedSearchSnippet(snippetSpec: {
  readonly segments: readonly string[];    /** 已剥离 Base64 噪声的文本片段列表 */
  readonly tokens: readonly string[];      /** 小写关键词数组 */
}): string {
  const firstToken = snippetSpec.tokens[0] ?? '';
  let chosenSegment = snippetSpec.segments[0] ?? '';
  let matchIndex = -1;

  for (const segment of snippetSpec.segments) {
    const foundAt = segment.toLowerCase().indexOf(firstToken);
    if (foundAt >= 0) {
      chosenSegment = segment;
      matchIndex = foundAt;
      break;
    }
  }
  if (chosenSegment.length === 0) return '';

  const allCodePoints = Array.from(chosenSegment);
  if (allCodePoints.length <= MAX_SEARCH_SNIPPET_CHARS) return chosenSegment;

  let hitCharOffset = 0;
  if (matchIndex > 0) {
    hitCharOffset = Array.from(chosenSegment.slice(0, matchIndex)).length;
  }
  const leadingContext = 36;
  let startOffset = Math.max(0, hitCharOffset - leadingContext);
  if (startOffset + MAX_SEARCH_SNIPPET_CHARS > allCodePoints.length) {
    startOffset = Math.max(0, allCodePoints.length - MAX_SEARCH_SNIPPET_CHARS);
  }
  const hasLeadingEllipsis = startOffset > 0;
  let leadingReserve = 0;
  if (hasLeadingEllipsis) {
    leadingReserve = 1;
  }
  const maxBodyChars = MAX_SEARCH_SNIPPET_CHARS - leadingReserve;
  const endOffset = Math.min(allCodePoints.length, startOffset + maxBodyChars);
  const hasTrailingEllipsis = endOffset < allCodePoints.length;
  let trailingReserve = 0;
  if (hasTrailingEllipsis) {
    trailingReserve = 1;
  }
  const sliceLen = MAX_SEARCH_SNIPPET_CHARS - leadingReserve - trailingReserve;
  const bodyText = allCodePoints.slice(startOffset, startOffset + Math.max(1, sliceLen)).join('').trim();
  let prefix = '';
  if (hasLeadingEllipsis) {
    prefix = '…';
  }
  let suffix = '';
  if (hasTrailingEllipsis) {
    suffix = '…';
  }
  return `${prefix}${bodyText}${suffix}`;
}

/**
 * 在已完成权限作用域裁剪的可见条目上执行服务端全文检索，并自动保留全部命中条目的祖先链（确保树视图完整）。
 * @param searchSpec 包含可见清单条目列表与小写关键词数组的参数对象。
 * @returns 过滤后的有序清单条目与直接命中摘要映射。
 */
function filterItemsByFullTextSearch(searchSpec: {
  readonly items: readonly ChecklistItem[];    /** 已按权限裁剪并排序的可见清单条目 */
  readonly tokens: readonly string[];          /** 非空小写关键词数组（AND 匹配） */
}): ChecklistFullTextSearchResult {
  const itemById = new Map<string, ChecklistItem>();
  for (const record of searchSpec.items) {
    itemById.set(record.id, record);
  }

  const matchedSnippetMap = new Map<string, string>();
  for (const record of searchSpec.items) {
    const segments = collectItemSearchSegments(record);
    const haystackLower = segments.join('\n').toLowerCase();
    let allMatched = true;
    for (const token of searchSpec.tokens) {
      if (!haystackLower.includes(token)) {
        allMatched = false;
        break;
      }
    }
    if (!allMatched) {
      continue;
    }
    matchedSnippetMap.set(
      record.id,
      buildMatchedSearchSnippet({
        segments,
        tokens: searchSpec.tokens,
      }),
    );
  }

  //M 向上追溯所有直接命中条目的祖先节点，确保树形结构完整不悬空（且仅在可见集合内追溯，绝不越权）。
  const retainedIds = new Set<string>(matchedSnippetMap.keys());
  for (const matchedId of matchedSnippetMap.keys()) {
    const visitedIds = new Set<string>([matchedId]);
    let cursorRecord = itemById.get(matchedId);
    while (cursorRecord !== undefined) {
      const rawParentId = cursorRecord.parentId ?? null;
      if (rawParentId === null || rawParentId.length === 0 || visitedIds.has(rawParentId)) {
        break;
      }
      visitedIds.add(rawParentId);
      const parentRecord = itemById.get(rawParentId);
      if (parentRecord === undefined) {
        break;
      }
      retainedIds.add(parentRecord.id);
      cursorRecord = parentRecord;
    }
  }

  const filteredItems: ChecklistItem[] = [];
  for (const record of searchSpec.items) {
    if (retainedIds.has(record.id)) {
      filteredItems.push(record);
    }
  }

  return {
    items: filteredItems,
    matchedSnippetMap,
  };
}

/** 列表接口序列化缓存条目（按 `dataRevision` 与占坑租约有效期自动失效）。 */
interface CachedItemsHttpResponse {
  readonly revision: number;                  /** 缓存对应的数据修订号 */
  readonly earliestClaimExpiryMs?: number;    /** 缓存条目中最早即将过期的占坑锁毫秒时间戳 */
  readonly etag: string;                      /** 对应的弱 ETag 响应头值 */
  readonly payloadJson: string;               /** 预序列化后的 JSON 响应正文 */
}

/**
 * 判断查询参数是否显式开启摘要模式（`?summary=1` 或 `?summary=true`）。
 * @param rawQuery Fastify 解析后的 query 对象。
 * @returns 开启轻量摘要模式返回 true，缺省返回 false 保持 100% 全量兼容。
 */
function isSummaryQueryEnabled(rawQuery: unknown): boolean {
  if (!checks.isRecord(rawQuery)) return false;

  const rawSummary = rawQuery.summary;
  let summaryToken = '';
  if (typeof rawSummary === 'string') {
    summaryToken = rawSummary.trim().toLowerCase();
  }
  if (Array.isArray(rawSummary) && typeof rawSummary[0] === 'string') {
    summaryToken = rawSummary[0].trim().toLowerCase();
  }
  return summaryToken === '1' || summaryToken === 'true';
}

/**
 * 提取并截断单条清单项的简短纯文本摘要预览（剔除 Base64 图片串并按码点限长 160 字符）。
 * @param sourceItem 完整清单条目。
 * @returns 适合列表展示与搜索的轻量预览文本。
 */
function buildItemSummaryPreview(sourceItem: ChecklistItem): string {
  let candidateText = sourceItem.content;
  const firstBlock = sourceItem.blocks[0];
  if (
    firstBlock !== undefined
    && firstBlock.type === KB_REF_BLOCK_TYPE
    && sourceItem.content === buildContentSummaryFromBlocks(sourceItem.blocks)
  ) {
    const firstKbRefPreview = buildKbRefPreviewText(firstBlock);
    if (firstKbRefPreview.length > 0) {
      candidateText = firstKbRefPreview;
    }
  }
  if (candidateText.trim().length === 0) {
    for (const blockRecord of sourceItem.blocks) {
      if (blockRecord.type === KB_REF_BLOCK_TYPE) {
        const kbRefPreview = buildKbRefPreviewText(blockRecord);
        if (kbRefPreview.length > 0) {
          candidateText = kbRefPreview;
          break;
        }
      }
      if (blockRecord.content.trim().length > 0) {
        candidateText = blockRecord.content;
        break;
      }
      if (blockRecord.title !== undefined && blockRecord.title.trim().length > 0) {
        candidateText = blockRecord.title;
        break;
      }
    }
  }
  const strippedText = candidateText.replace(SUMMARY_DATA_IMAGE_URI_RE, '[image]');
  const compactText = strippedText.replace(/\s+/gu, ' ').trim();
  if (compactText.length === 0) return '';

  const codePoints = Array.from(compactText);
  if (codePoints.length <= MAX_SUMMARY_PREVIEW_CHARS) return compactText;

  return `${codePoints.slice(0, MAX_SUMMARY_PREVIEW_CHARS).join('')}…`;
}

/**
 * 将完整 `ChecklistItem` 投影为轻量摘要 `ChecklistItemSummary`（剔除 `blocks` 数组与全文 `content`）。
 * @param sourceItem 已按权限投影的完整清单条目。
 * @returns 保留树结构、状态、标签、占坑、竞标、决策与时间的摘要对象。
 */
export function toChecklistItemSummary(sourceItem: ChecklistItem): ChecklistItemSummary {
  const blockCount = sourceItem.blocks.length;
  let summaryRecord: ChecklistItemSummary = {
    id: sourceItem.id,
    parentId: sourceItem.parentId ?? null,
    title: sourceItem.title,
    tags: [...sourceItem.tags],
    done: sourceItem.done,
    blockCount,
    hasBlocks: blockCount > 0,
    summaryPreview: buildItemSummaryPreview(sourceItem),
    createdAt: sourceItem.createdAt,
    updatedAt: sourceItem.updatedAt,
  };
  if (sourceItem.sortOrder !== undefined) {
    summaryRecord = { ...summaryRecord, sortOrder: sourceItem.sortOrder };
  }
  if (sourceItem.claim !== undefined) {
    summaryRecord = { ...summaryRecord, claim: sourceItem.claim };
  }
  if (sourceItem.auction !== undefined) {
    summaryRecord = { ...summaryRecord, auction: sourceItem.auction };
  }
  if (sourceItem.decision !== undefined) {
    summaryRecord = { ...summaryRecord, decision: sourceItem.decision };
  }
  return summaryRecord;
}

/**
 * 基于模式标识、修订号与序列化正文哈希生成稳定的弱 `ETag`（RFC 9110 `W/"..."`）。
 * @param etagSpec 包含模式标记、修订号与序列化 JSON 文本的参数对象。
 * @returns 弱 ETag 字符串。
 */
function buildWeakPayloadEtag(etagSpec: {
  readonly modeTag: string;        /** 载荷模式标记（f 全量 / s 摘要 / d 单条明细） */
  readonly revision: number;       /** 当前清单落盘修订号 */
  readonly payloadJson: string;    /** 序列化后的响应 JSON 正文 */
}): string {
  const shortHash = crypto.createHash('sha256').update(etagSpec.payloadJson).digest('hex').slice(0, 16);
  return `W/"ct-${etagSpec.modeTag}-${String(etagSpec.revision)}-${shortHash}"`;
}

/**
 * 归一化单个 ETag 标记（按 RFC 9110 弱比较规则剥离可选前导 `W/`）。
 * @param rawTag 原始单个 ETag 标记文本。
 * @returns 归一化后的带引号不透明标识。
 */
function normalizeWeakEtagToken(rawTag: string): string {
  const trimmedTag = rawTag.trim();
  if (trimmedTag.startsWith('W/') || trimmedTag.startsWith('w/')) return trimmedTag.slice(2).trim();

  return trimmedTag;
}

/**
 * 判断请求头 `If-None-Match` 是否命中当前响应弱 `ETag`（支持多值逗号分隔、弱比较与 `*`）。
 * @param matchSpec 包含请求头原始值与当前弱 ETag 的参数对象。
 * @returns 命中返回 true（可返回 304 Not Modified）。
 */
function matchesIfNoneMatch(matchSpec: {
  readonly headerValue: string | string[] | undefined;    /** 请求头 if-none-match 原始值 */
  readonly etag: string;                                  /** 当前响应计算出的弱 ETag */
}): boolean {
  let rawHeader = '';
  if (typeof matchSpec.headerValue === 'string') {
    rawHeader = matchSpec.headerValue.trim();
  }
  if (Array.isArray(matchSpec.headerValue)) {
    rawHeader = matchSpec.headerValue.join(', ').trim();
  }
  if (rawHeader.length === 0) return false;

  const expectedOpaque = normalizeWeakEtagToken(matchSpec.etag);
  const candidateTokens = rawHeader.split(',');
  for (const rawCandidate of candidateTokens) {
    const trimmedCandidate = rawCandidate.trim();
    if (trimmedCandidate === '*') return true;
    if (normalizeWeakEtagToken(trimmedCandidate) === expectedOpaque) return true;
  }
  return false;
}

/**
 * 对受限子树视图中的单条清单副本做顶层安全投影：若 `parentId` 指向授权子树外则归一化为 `null`，避免泄露外部父 ID。
 * @param projectSpec 包含目标清单项与当前允许节点集合的参数对象。
 * @returns 适合受限视图展示的独立副本。
 */
function projectItemForScope(projectSpec: {
  readonly item: ChecklistItem;                 /** 目标清单项副本 */
  readonly allowedIds: ReadonlySet<string>;     /** 当前受限身份允许访问的节点 ID 集合 */
}): ChecklistItem {
  const rawParentId = projectSpec.item.parentId ?? null;
  if (rawParentId !== null && !projectSpec.allowedIds.has(rawParentId)) {
    return {
      ...projectSpec.item,
      parentId: null,
    };
  }
  return projectSpec.item;
}

/**
 * 判断一条清单 SSE 广播事件是否允许投递给指定连接（受限模式下严禁向客户端泄露子树外 `itemId` 的变更）。
 * @param checkInput 包含事件载荷、当前连接受限根目录列表与条目快照的参数对象。
 * @returns 允许投递返回 true，需要过滤丢弃返回 false。
 */
export function shouldDeliverChecklistSseEvent(checkInput: ShouldDeliverSseEventInput): boolean {
  const { event, scopedRootIds, items } = checkInput;
  if (scopedRootIds === undefined || scopedRootIds.length === 0) return true;
  if (event.itemId === undefined || event.itemId.trim().length === 0) return false;

  const allowedIds = resolveAllowedItemIdSet({
    allowedRootIds: scopedRootIds,
    items,
  });
  return allowedIds.has(event.itemId);
}

/**
 * 将内部 Worker 令牌记录转换为对外公开 DTO（严禁包含 `tokenHash`）。
 * @param sourceRecord 内部完整令牌记录。
 * @returns 脱敏后的公开令牌 DTO。
 */
function toPublicWorkerToken(sourceRecord: ChecklistWorkerTokenRecord): PublicChecklistWorkerToken {
  let publicRecord: PublicChecklistWorkerToken = {
    id: sourceRecord.id,
    agentName: sourceRecord.agentName,
    skills: [...sourceRecord.skills],
    tokenPrefix: sourceRecord.tokenPrefix,
    createdAt: sourceRecord.createdAt,
  };
  if (sourceRecord.allowedRootIds !== undefined && sourceRecord.allowedRootIds.length > 0) {
    publicRecord = { ...publicRecord, allowedRootIds: [...sourceRecord.allowedRootIds] };
  }
  const hasActivePlain = sourceRecord.revokedAt === undefined
    && sourceRecord.tokenPlain !== undefined
    && sourceRecord.tokenPlain.length > 0;
  if (hasActivePlain) {
    publicRecord = { ...publicRecord, tokenPlain: sourceRecord.tokenPlain };
  }
  if (sourceRecord.model !== undefined && sourceRecord.model.length > 0) {
    publicRecord = { ...publicRecord, model: sourceRecord.model };
  }
  if (sourceRecord.lastUsedAt !== undefined) {
    publicRecord = { ...publicRecord, lastUsedAt: sourceRecord.lastUsedAt };
  }
  if (sourceRecord.revokedAt !== undefined) {
    publicRecord = { ...publicRecord, revokedAt: sourceRecord.revokedAt };
  }
  return publicRecord;
}

/**
 * 生成 `tok_<12hex>` 格式的唯一 Worker 令牌主键 ID。
 * @param existingTokenIds 已存在的令牌主键集合。
 * @returns 唯一令牌主键字符串。
 */
function generateWorkerTokenId(existingTokenIds: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const candidateId = `tok_${crypto.randomBytes(6).toString('hex')}`;
    if (!existingTokenIds.has(candidateId)) return candidateId;
  }
  return `tok_${crypto.randomBytes(6).toString('hex')}`;
}

/**
 * 校验并反序列化磁盘 `tokens.json` 中的单条 Worker 令牌记录。
 * @param rawRecord 磁盘未知对象。
 * @returns 合法的 ChecklistWorkerTokenRecord 或 undefined。
 */
function parseStoredWorkerToken(rawRecord: unknown): ChecklistWorkerTokenRecord | undefined {
  if (!checks.isRecord(rawRecord)) return undefined;

  const rawId = rawRecord.id;
  const rawAgentName = rawRecord.agentName;
  const rawTokenPrefix = rawRecord.tokenPrefix;
  const rawTokenHash = rawRecord.tokenHash;
  const rawCreatedAt = rawRecord.createdAt;
  if (typeof rawId !== 'string' || rawId.trim().length === 0) return undefined;
  if (typeof rawAgentName !== 'string' || rawAgentName.trim().length === 0) return undefined;
  if (typeof rawTokenPrefix !== 'string' || rawTokenPrefix.trim().length === 0) return undefined;
  if (typeof rawTokenHash !== 'string' || !/^[0-9a-f]{64}$/iu.test(rawTokenHash)) return undefined;
  if (typeof rawCreatedAt !== 'number' || !Number.isFinite(rawCreatedAt)) return undefined;

  let parsedToken: ChecklistWorkerTokenRecord = {
    id: rawId.trim(),
    agentName: rawAgentName.trim().slice(0, MAX_WORKER_AGENT_NAME_CHARS),
    skills: extractNormalizedStringList(rawRecord.skills),
    tokenPrefix: rawTokenPrefix.trim(),
    tokenHash: rawTokenHash.toLowerCase(),
    createdAt: rawCreatedAt,
  };
  if (typeof rawRecord.tokenPlain === 'string') {
    const trimmedPlain = rawRecord.tokenPlain.trim();
    if (trimmedPlain.startsWith(WORKER_TOKEN_PREFIX) && trimmedPlain.length >= WORKER_TOKEN_DISPLAY_PREFIX_LEN) {
      parsedToken = { ...parsedToken, tokenPlain: trimmedPlain };
    }
  }
  if (typeof rawRecord.model === 'string') {
    const trimmedModel = rawRecord.model.trim();
    if (trimmedModel.length > 0 && trimmedModel.length <= MAX_WORKER_MODEL_CHARS) {
      parsedToken = { ...parsedToken, model: trimmedModel };
    }
  }
  if (typeof rawRecord.lastUsedAt === 'number' && Number.isFinite(rawRecord.lastUsedAt)) {
    parsedToken = { ...parsedToken, lastUsedAt: rawRecord.lastUsedAt };
  }
  if (typeof rawRecord.revokedAt === 'number' && Number.isFinite(rawRecord.revokedAt)) {
    parsedToken = { ...parsedToken, revokedAt: rawRecord.revokedAt };
  }
  const storedAllowedRootIds = sanitizeStoredAllowedRootIds(rawRecord.allowedRootIds);
  if (storedAllowedRootIds !== undefined) {
    parsedToken = { ...parsedToken, allowedRootIds: storedAllowedRootIds };
  }
  return parsedToken;
}

/**
 * 解析并校验 HTTP 请求体中的可选字符串数组字段（如 `skills` / `tools`）。
 * @param fieldSpec 包含原始值、字段名与错误码的参数对象。
 * @returns 归一化字符串数组或 undefined。
 */
function parseOptionalStringArrayField(fieldSpec: {
  readonly rawValue: unknown;    /** 原始 JSON 字段值 */
  readonly fieldName: string;    /** 字段中文或英文名 */
  readonly errorCode: string;    /** 校验失败错误码 */
}): string[] | undefined {
  if (fieldSpec.rawValue === undefined) return undefined;

  if (!Array.isArray(fieldSpec.rawValue)) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: fieldSpec.errorCode,
      message: `${fieldSpec.fieldName} 必须为字符串数组`,
    });
  }
  const collectedEntries: string[] = [];
  for (const rawEntry of fieldSpec.rawValue) {
    if (typeof rawEntry !== 'string') {
      throw new ChecklistInputError({
        statusCode: 400,
        code: fieldSpec.errorCode,
        message: `${fieldSpec.fieldName} 数组元素必须全部为字符串`,
      });
    }
    collectedEntries.push(rawEntry);
  }
  return normalizeChecklistTags(collectedEntries);
}

/**
 * 解析并校验可选竞标或投票窗口时长参数（钳位至 `[20, 120000]` 毫秒）。
 * @param windowSpec 包含原始数值、字段名与默认值的参数对象。
 * @returns 合法窗口毫秒数。
 */
function parseAuctionWindowMs(windowSpec: {
  readonly rawValue: unknown;      /** 原始 JSON 字段值 */
  readonly fieldName: string;      /** 参数名称 */
  readonly defaultMs: number;      /** 省略时的默认毫秒数 */
}): number {
  if (windowSpec.rawValue === undefined) return windowSpec.defaultMs;

  if (typeof windowSpec.rawValue !== 'number' || !Number.isFinite(windowSpec.rawValue)) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_AUCTION_WINDOW',
      message: `${windowSpec.fieldName} 必须为有限数字`,
    });
  }
  const flooredMs = Math.floor(windowSpec.rawValue);
  return Math.min(MAX_AUCTION_WINDOW_MS, Math.max(MIN_AUCTION_WINDOW_MS, flooredMs));
}

/**
 * 计算竞标者的技能列表与任务标签列表之间的忽略大小写交集数。
 * @param matchSpec 包含竞标者技能列表与任务标签列表的参数对象。
 * @returns 忽略大小写去重后的交集个数。
 */
function countAuctionSkillOverlap(matchSpec: {
  readonly skills: readonly string[];      /** 竞标 AI 自述技能列表 */
  readonly itemTags: readonly string[];    /** 目标清单任务标签列表 */
}): number {
  const lowerTagSet = new Set<string>();
  for (const tagEntry of matchSpec.itemTags) {
    const cleanedTag = tagEntry.trim().replace(/^#+/u, '').trim().toLowerCase();
    if (cleanedTag.length > 0) {
      lowerTagSet.add(cleanedTag);
    }
  }
  const matchedSkillSet = new Set<string>();
  for (const skillEntry of matchSpec.skills) {
    const cleanedSkill = skillEntry.trim().replace(/^#+/u, '').trim().toLowerCase();
    if (cleanedSkill.length > 0 && lowerTagSet.has(cleanedSkill)) {
      matchedSkillSet.add(cleanedSkill);
    }
  }
  return matchedSkillSet.size;
}

/** 票选候选人计票评分快照。 */
interface AuctionCandidateScore {
  readonly bid: ChecklistAuctionBid;    /** 对应的原始竞标方案 */
  readonly totalVotes: number;          /** 总得票数（含自投） */
  readonly peerVotes: number;           /** 同行他投票数（不含自投） */
  readonly skillOverlap: number;        /** 技能与任务标签忽略大小写交集数 */
}

/**
 * 构建单人直通抢标胜出的透明留档 Markdown 正文。
 * @param soleBid 唯一竞标方案。
 * @returns 结构化 Markdown 留档文本。
 */
function buildSoloAuctionAuditMarkdown(soleBid: ChecklistAuctionBid): string {
  let modelText = '未指定';
  if (soleBid.model.length > 0) {
    modelText = soleBid.model;
  }
  let skillsText = '无';
  if (soleBid.skills.length > 0) {
    skillsText = soleBid.skills.join(', ');
  }
  let toolsText = '无';
  if (soleBid.tools.length > 0) {
    toolsText = soleBid.tools.join(', ');
  }
  let planText = '（未填写）';
  if (soleBid.plan.length > 0) {
    planText = soleBid.plan;
  }
  return [
    `- **胜出执行者**：\`${soleBid.agent}\`（窗口内仅 1 位竞标者，单人直通自动授予 30 分钟占坑租约）`,
    `- **拟用模型**：${modelText}`,
    `- **擅长技能**：${skillsText}`,
    `- **拟用工具**：${toolsText}`,
    `- **执行思路**：${planText}`,
  ].join('\n');
}

/**
 * 构建多人抢标与公平票选仲裁结果的透明留档 Markdown 正文。
 * @param reportSpec 包含排序后计票榜、全部投票记录与胜出说明的参数对象。
 * @returns 结构化 Markdown 留档文本。
 */
function buildMultiAuctionAuditMarkdown(reportSpec: {
  readonly rankedScores: readonly AuctionCandidateScore[];    /** 按规则排好序的竞标计票榜 */
  readonly votes: readonly ChecklistAuctionVote[];            /** 全部投票明细 */
  readonly winner: string;                                    /** 最终胜出执行者 */
  readonly decisionSummary: string;                           /** 胜出与平票破冰依据 */
}): string {
  const lines: string[] = [
    `- **最终胜出执行者**：\`${reportSpec.winner}\`（已自动授予 30 分钟占坑租约）`,
    `- **裁决依据**：${reportSpec.decisionSummary}`,
    '',
    '### 竞标方案与计票明细',
  ];
  for (const scoreEntry of reportSpec.rankedScores) {
    const { bid, totalVotes, peerVotes, skillOverlap } = scoreEntry;
    let modelPart = '未指定';
    if (bid.model.length > 0) {
      modelPart = bid.model;
    }
    let skillsPart = '无';
    if (bid.skills.length > 0) {
      skillsPart = bid.skills.join(', ');
    }
    let toolsPart = '无';
    if (bid.tools.length > 0) {
      toolsPart = bid.tools.join(', ');
    }
    let planPart = '（未填写）';
    if (bid.plan.length > 0) {
      planPart = bid.plan;
    }
    const statLine =
      `- **${bid.agent}**（模型：${modelPart}｜总票 ${String(totalVotes)}｜同行票 ${String(peerVotes)}`
      + `｜技能匹配 ${String(skillOverlap)}）：技能 [${skillsPart}]；工具 [${toolsPart}]；方案：${planPart}`;
    lines.push(statLine);
  }
  lines.push('', '### 投票明细');
  if (reportSpec.votes.length === 0) {
    lines.push('- （投票窗口超时，期间未收到有效投票，已按技能匹配度与申标时间自动裁决）');
  }
  for (const voteEntry of reportSpec.votes) {
    let reasonSuffix = '';
    if (voteEntry.reason !== undefined && voteEntry.reason.length > 0) {
      reasonSuffix = `（理由：${voteEntry.reason}）`;
    }
    lines.push(`- \`${voteEntry.voter}\` → \`${voteEntry.targetAgent}\`${reasonSuffix}`);
  }
  return lines.join('\n');
}

/**
 * 深拷贝单条统一决策卡片结构（防止外部引用修改污染内存状态）。
 * @param sourceDecision 原始决策载荷。
 * @returns 独立副本。
 */
function cloneChecklistDecision(sourceDecision: ChecklistItemDecision): ChecklistItemDecision {
  let clonedDecision: ChecklistItemDecision = {
    status: sourceDecision.status,
    summary: sourceDecision.summary,
    options: sourceDecision.options.map((opt) => ({
      key: opt.key,
      label: opt.label,
      ...(opt.recommended === true && { recommended: true }),
    })),
  };
  if (sourceDecision.requestedBy !== undefined && sourceDecision.requestedBy.length > 0) {
    clonedDecision = { ...clonedDecision, requestedBy: sourceDecision.requestedBy };
  }
  if (sourceDecision.selectedOption !== undefined && sourceDecision.selectedOption.length > 0) {
    clonedDecision = { ...clonedDecision, selectedOption: sourceDecision.selectedOption };
  }
  if (sourceDecision.note !== undefined && sourceDecision.note.length > 0) {
    clonedDecision = { ...clonedDecision, note: sourceDecision.note };
  }
  if (sourceDecision.resolvedAt !== undefined) {
    clonedDecision = { ...clonedDecision, resolvedAt: sourceDecision.resolvedAt };
  }
  if (sourceDecision.resolvedBy !== undefined && sourceDecision.resolvedBy.length > 0) {
    clonedDecision = { ...clonedDecision, resolvedBy: sourceDecision.resolvedBy };
  }
  if (sourceDecision.createdAt !== undefined) {
    clonedDecision = { ...clonedDecision, createdAt: sourceDecision.createdAt };
  }
  return clonedDecision;
}

/**
 * 校验并标准化磁盘 JSON 中的可选统一决策卡片结构（向后兼容历史无 `decision` 条目）。
 * @param rawDecision 磁盘未知 decision 字段值。
 * @returns 合法的 ChecklistItemDecision 或 undefined。
 */
function parseStoredChecklistDecision(rawDecision: unknown): ChecklistItemDecision | undefined {
  if (!checks.isRecord(rawDecision)) return undefined;

  const rawStatus = rawDecision.status;
  if (rawStatus !== 'pending' && rawStatus !== 'resolved') return undefined;

  if (typeof rawDecision.summary !== 'string' || rawDecision.summary.trim().length === 0) {
    return undefined;
  }
  if (!Array.isArray(rawDecision.options) || rawDecision.options.length === 0) return undefined;

  const parsedOptions: ChecklistDecisionOption[] = [];
  const seenKeys = new Set<string>();
  for (const rawOpt of rawDecision.options) {
    if (!checks.isRecord(rawOpt) || typeof rawOpt.key !== 'string' || typeof rawOpt.label !== 'string') {
      continue;
    }
    const cleanKey = rawOpt.key.trim().slice(0, MAX_DECISION_OPTION_KEY_CHARS);
    const cleanLabel = rawOpt.label.trim().slice(0, MAX_DECISION_OPTION_LABEL_CHARS);
    if (cleanKey.length === 0 || cleanLabel.length === 0 || seenKeys.has(cleanKey)) {
      continue;
    }
    seenKeys.add(cleanKey);
    let parsedOpt: ChecklistDecisionOption = { key: cleanKey, label: cleanLabel };
    if (rawOpt.recommended === true) {
      parsedOpt = { ...parsedOpt, recommended: true };
    }
    parsedOptions.push(parsedOpt);
    if (parsedOptions.length >= MAX_DECISION_OPTIONS_COUNT) {
      break;
    }
  }
  if (parsedOptions.length === 0) return undefined;

  let normalizedDecision: ChecklistItemDecision = {
    status: rawStatus,
    summary: rawDecision.summary.trim().slice(0, MAX_DECISION_SUMMARY_CHARS),
    options: parsedOptions,
  };
  if (typeof rawDecision.requestedBy === 'string' && rawDecision.requestedBy.trim().length > 0) {
    normalizedDecision = {
      ...normalizedDecision,
      requestedBy: rawDecision.requestedBy.trim().slice(0, MAX_DECISION_REQUESTER_CHARS),
    };
  }
  if (typeof rawDecision.selectedOption === 'string' && rawDecision.selectedOption.trim().length > 0) {
    normalizedDecision = { ...normalizedDecision, selectedOption: rawDecision.selectedOption.trim() };
  }
  if (typeof rawDecision.note === 'string' && rawDecision.note.trim().length > 0) {
    normalizedDecision = { ...normalizedDecision, note: rawDecision.note.trim().slice(0, MAX_DECISION_NOTE_CHARS) };
  }
  if (typeof rawDecision.resolvedAt === 'number' && Number.isFinite(rawDecision.resolvedAt)) {
    normalizedDecision = { ...normalizedDecision, resolvedAt: rawDecision.resolvedAt };
  }
  if (typeof rawDecision.resolvedBy === 'string' && rawDecision.resolvedBy.trim().length > 0) {
    normalizedDecision = { ...normalizedDecision, resolvedBy: rawDecision.resolvedBy.trim() };
  }
  if (typeof rawDecision.createdAt === 'number' && Number.isFinite(rawDecision.createdAt)) {
    normalizedDecision = { ...normalizedDecision, createdAt: rawDecision.createdAt };
  }
  return normalizedDecision;
}

/**
 * 校验并解析 `POST /api/decisions` 中的 `options` 数组字段（1~8 项，key 唯一且非空）。
 * @param rawOptions 原始 JSON 字段值。
 * @returns 归一化后的备选方案数组。
 */
function parseDecisionOptionsInput(rawOptions: unknown): ChecklistDecisionOption[] {
  if (!Array.isArray(rawOptions) || rawOptions.length === 0) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_DECISION_OPTIONS',
      message: 'options 必须为至少包含 1 个备选方案的数组',
    });
  }
  if (rawOptions.length > MAX_DECISION_OPTIONS_COUNT) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_DECISION_OPTIONS',
      message: `options 条数不能超过 ${String(MAX_DECISION_OPTIONS_COUNT)}`,
    });
  }

  const parsedOptions: ChecklistDecisionOption[] = [];
  const seenKeys = new Set<string>();
  for (const rawOpt of rawOptions) {
    if (!checks.isRecord(rawOpt) || typeof rawOpt.key !== 'string' || typeof rawOpt.label !== 'string') {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_DECISION_OPTIONS',
        message: '每个 option 必须包含非空字符串 key 与 label',
      });
    }
    const cleanKey = rawOpt.key.trim();
    const cleanLabel = rawOpt.label.trim();
    if (cleanKey.length === 0 || cleanKey.length > MAX_DECISION_OPTION_KEY_CHARS) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_DECISION_OPTIONS',
        message: `option.key 必须为 1~${String(MAX_DECISION_OPTION_KEY_CHARS)} 字符非空字符串`,
      });
    }
    if (cleanLabel.length === 0 || cleanLabel.length > MAX_DECISION_OPTION_LABEL_CHARS) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_DECISION_OPTIONS',
        message: `option.label 必须为 1~${String(MAX_DECISION_OPTION_LABEL_CHARS)} 字符非空字符串`,
      });
    }
    if (seenKeys.has(cleanKey)) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_DECISION_OPTIONS',
        message: `option.key 不能重复：${cleanKey}`,
      });
    }
    seenKeys.add(cleanKey);
    let parsedOpt: ChecklistDecisionOption = { key: cleanKey, label: cleanLabel };
    if (rawOpt.recommended === true) {
      parsedOpt = { ...parsedOpt, recommended: true };
    }
    parsedOptions.push(parsedOpt);
  }
  return parsedOptions;
}

/**
 * 从 `ChecklistItem` 安全构建对外展示的扁平 `DecisionCardRecord`（含可选父 ID 安全投影）。
 * @param cardSpec 清单项与可选授权可见节点集合。
 * @returns 扁平决策卡片记录；若该条目无决策载荷则返回 undefined。
 */
function toDecisionCardRecord(cardSpec: {
  readonly item: ChecklistItem;                    /** 关联 CTList 清单项 */
  readonly allowedIds?: ReadonlySet<string>;       /** 可选受限子树允许访问节点集合 */
}): DecisionCardRecord | undefined {
  const { item, allowedIds } = cardSpec;
  if (item.decision === undefined) return undefined;

  let projectedParentId: string | null = item.parentId ?? null;
  if (projectedParentId !== null && allowedIds !== undefined && !allowedIds.has(projectedParentId)) {
    projectedParentId = null;
  }
  return {
    id: item.id,
    itemId: item.id,
    parentId: projectedParentId,
    title: item.title,
    tags: [...item.tags],
    done: item.done,
    decision: cloneChecklistDecision(item.decision),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

/**
 * 从配置快照 `config.raw` 解析整数字段端口（不合法时回落缺省值）。
 * @param portSpec 配置快照根对象、段名、字段名与默认值。
 * @returns 合法端口整数。
 */
function resolveConfiguredPort(portSpec: {
  readonly rawConfig: unknown;      /** resources.config.raw 对象 */
  readonly section: string;         /** 配置段名（ports / server） */
  readonly key: string;             /** 字段名 */
  readonly defaultPort: number;     /** 回退默认端口 */
}): number {
  if (!checks.isRecord(portSpec.rawConfig)) return portSpec.defaultPort;

  const sectionObj = portSpec.rawConfig[portSpec.section];
  if (!checks.isRecord(sectionObj)) return portSpec.defaultPort;

  const rawPort = sectionObj[portSpec.key];
  if (typeof rawPort === 'number' && Number.isInteger(rawPort)) {
    if (rawPort >= 1 && rawPort <= 65535) return rawPort;
  }
  if (typeof rawPort === 'string') {
    const trimmed = rawPort.trim();
    if (SHELL_PORT_DIGITS_RE.test(trimmed)) {
      const parsedPort = Number(trimmed);
      if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) return parsedPort;
    }
  }
  return portSpec.defaultPort;
}

/**
 * 清洗并截断桌面通知短文本字段（剔除空字节并按 Unicode 码点限长）。
 * @param text 原始文本。
 * @param maxChars 最大码点数上限。
 * @returns 安全截断文本。
 */
function sanitizeNotifyField(text: string, maxChars: number): string {
  const cleaned = text.replaceAll('\0', '').trim();
  const codePoints = Array.from(cleaned);
  if (codePoints.length <= maxChars) return cleaned;

  return codePoints.slice(0, maxChars).join('');
}

/**
 * 从块 Markdown 正文中提取所有不重复的 `@agr` 或 `@@外部AI` 点名标识（跳过围栏代码块与行内代码）。
 * @param markdownText 块正文文本。
 * @returns 按出现顺序去重后的目标名称列表。
 */
function extractBlockExternalMentions(markdownText: string): string[] {
  if (!markdownText.includes('@')) return [];

  const mentions: string[] = [];
  const seenLower = new Set<string>();
  const lines = markdownText.split('\n');
  let insideFence = false;
  for (const rawLine of lines) {
    const trimmedLine = rawLine.trimStart();
    if (trimmedLine.startsWith('```') || trimmedLine.startsWith('~~~')) {
      insideFence = !insideFence;
      continue;
    }
    if (insideFence) {
      continue;
    }
    //M 剥离行内反引号片段，避免示例文档里的 `@agr` 误触发真实派单。
    const plainLine = rawLine.replace(/`[^`]*`/gu, ' ');
    BLOCK_EXTERNAL_MENTION_RE.lastIndex = 0;
    let matched = BLOCK_EXTERNAL_MENTION_RE.exec(plainLine);
    while (matched !== null) {
      const rawTarget = (matched[1] ?? matched[2] ?? '').trim();
      if (rawTarget.length > 0) {
        const lowerKey = rawTarget.toLowerCase();
        if (!seenLower.has(lowerKey)) {
          seenLower.add(lowerKey);
          mentions.push(rawTarget);
        }
      }
      matched = BLOCK_EXTERNAL_MENTION_RE.exec(plainLine);
    }
  }
  return mentions;
}

/**
 * 深拷贝单条占坑租约锁记录（防外部修改污染内存状态）。
 * @param sourceClaim 原始占坑租约锁记录。
 * @returns 独立副本。
 */
function cloneChecklistClaim(sourceClaim: ChecklistItemClaim): ChecklistItemClaim {
  let clonedClaim: ChecklistItemClaim = {
    agent: sourceClaim.agent,
    claimedAt: sourceClaim.claimedAt,
    leaseUntil: sourceClaim.leaseUntil,
  };
  if (sourceClaim.note !== undefined && sourceClaim.note.length > 0) {
    clonedClaim = { ...clonedClaim, note: sourceClaim.note };
  }
  return clonedClaim;
}

/**
 * 读取未过期的有效占坑租约锁副本；若未占坑或租约已到期（`leaseUntil <= nowMs`）则自动省略返回 undefined。
 * @param claimSpec 包含原始占坑锁与可选当前毫秒时间戳的参数对象。
 * @returns 未过期的深拷贝占坑锁；已过期或缺失返回 undefined。
 */
function getActiveChecklistClaim(claimSpec: {
  readonly claim?: ChecklistItemClaim;    /** 可选待检查的占坑租约锁 */
  readonly nowMs?: number;                /** 可选比较基准毫秒时间戳（默认 Date.now()） */
}): ChecklistItemClaim | undefined {
  if (claimSpec.claim === undefined) return undefined;

  const checkNowMs = claimSpec.nowMs ?? Date.now();
  if (claimSpec.claim.leaseUntil <= checkNowMs) return undefined;

  return cloneChecklistClaim(claimSpec.claim);
}

/**
 * 校验并解析磁盘 JSON 中的可选占坑租约锁（格式残缺或租约已过期时自动省略防死锁残留）。
 * @param rawClaim 磁盘 JSON 中的未知 claim 字段值。
 * @returns 未过期的合法 ChecklistItemClaim；无效或过期返回 undefined。
 */
function parseStoredChecklistClaim(rawClaim: unknown): ChecklistItemClaim | undefined {
  if (!checks.isRecord(rawClaim)) return undefined;

  const rawAgent = rawClaim.agent;
  if (typeof rawAgent !== 'string') return undefined;

  const normalizedAgent = rawAgent.trim();
  if (normalizedAgent.length === 0 || normalizedAgent.length > MAX_CLAIM_AGENT_CHARS) {
    return undefined;
  }

  const rawClaimedAt = rawClaim.claimedAt;
  const rawLeaseUntil = rawClaim.leaseUntil;
  if (typeof rawClaimedAt !== 'number' || !Number.isFinite(rawClaimedAt)) return undefined;
  if (typeof rawLeaseUntil !== 'number' || !Number.isFinite(rawLeaseUntil)) return undefined;
  if (rawLeaseUntil <= Date.now()) return undefined;

  let parsedClaim: ChecklistItemClaim = {
    agent: normalizedAgent,
    claimedAt: rawClaimedAt,
    leaseUntil: rawLeaseUntil,
  };
  if (typeof rawClaim.note === 'string') {
    const trimmedNote = rawClaim.note.trim();
    if (trimmedNote.length > 0 && trimmedNote.length <= MAX_CLAIM_NOTE_CHARS) {
      parsedClaim = { ...parsedClaim, note: trimmedNote };
    }
  }
  return parsedClaim;
}

/**
 * 判断任务标签列表中是否包含人工硬锁标签（`only.human` 或 `仅人工`，忽略大小写与前导 `#`）。
 * @param tags 任务标签列表。
 * @returns 命中人工硬锁返回 true。
 */
function hasHumanOnlyLockTag(tags: readonly string[]): boolean {
  for (const tagEntry of tags) {
    const normalizedTag = tagEntry.trim().replace(/^#+/u, '').trim().toLowerCase();
    if (normalizedTag === 'only.human' || normalizedTag === '仅人工') return true;
  }
  return false;
}

/**
 * 深拷贝单条清单记录（确保外部修改不会污染内存状态，并自动省略已过期的占坑锁）。
 * @param sourceItem 原始清单记录。
 * @returns 独立副本。
 */
function cloneChecklistItem(sourceItem: ChecklistItem): ChecklistItem {
  const { claim: sourceClaim, auction: sourceAuction, decision: sourceDecision, ...restFields } = sourceItem;
  const activeClaim = getActiveChecklistClaim({ claim: sourceClaim });
  let clonedItem: ChecklistItem = {
    ...restFields,
    tags: [...sourceItem.tags],
    blocks: sourceItem.blocks.map((blockRecord) => cloneChecklistBlock(blockRecord)),
  };
  if (activeClaim !== undefined) {
    clonedItem = { ...clonedItem, claim: activeClaim };
  }
  if (sourceAuction !== undefined) {
    clonedItem = { ...clonedItem, auction: cloneChecklistAuctionState(sourceAuction) };
  }
  if (sourceDecision !== undefined) {
    clonedItem = { ...clonedItem, decision: cloneChecklistDecision(sourceDecision) };
  }
  return clonedItem;
}

/**
 * 校验并标准化磁盘 JSON 中的单条块记录（向后兼容缺失 `type`/`data` 的旧块）。
 * @param rawBlock 磁盘未知块对象。
 * @param fallbackTimeMs 缺失时间戳时的回退毫秒数。
 * @returns 合法的 ChecklistBlock；结构无效时返回 undefined。
 */
function parseStoredChecklistBlock(rawBlock: unknown, fallbackTimeMs: number): ChecklistBlock | undefined {
  if (!checks.isRecord(rawBlock)) return undefined;

  const rawBlockId = rawBlock.id;
  if (typeof rawBlockId !== 'string' || rawBlockId.trim().length === 0) return undefined;

  let normalizedType = DEFAULT_BLOCK_TYPE;
  if (typeof rawBlock.type === 'string' && BLOCK_TYPE_REGEX.test(rawBlock.type)) {
    normalizedType = rawBlock.type;
  }

  let normalizedTitle: string | undefined;
  if (typeof rawBlock.title === 'string') {
    const trimmedDiskTitle = rawBlock.title.trim();
    if (trimmedDiskTitle.length > 0 && trimmedDiskTitle.length <= MAX_BLOCK_TITLE_CHARS) {
      normalizedTitle = trimmedDiskTitle;
    }
  }

  let normalizedRole: ChecklistBlockAuthorRole = 'human';
  if (rawBlock.authorRole === 'ai') {
    normalizedRole = 'ai';
  }

  let rawAuthorName: string | undefined;
  if (typeof rawBlock.author === 'string') {
    rawAuthorName = rawBlock.author;
  }
  const normalizedAuthor = resolveBlockAuthorName({ rawAuthor: rawAuthorName, role: normalizedRole });

  let normalizedContent = '';
  if (typeof rawBlock.content === 'string') {
    normalizedContent = rawBlock.content;
  }

  let normalizedData: Record<string, unknown> | undefined;
  if (rawBlock.data !== undefined && checks.isRecord(rawBlock.data)) {
    try {
      const serializedData = JSON.stringify(rawBlock.data);
      if (
        typeof serializedData === 'string'
        && serializedData.startsWith('{')
        && serializedData.length <= MAX_BLOCK_DATA_JSON_CHARS
      ) {
        const clonedDiskData = JSON.parse(serializedData) as unknown;
        if (checks.isRecord(clonedDiskData)) {
          normalizedData = clonedDiskData;
        }
      }
    } catch {
      normalizedData = undefined;
    }
  }

  if (normalizedData !== undefined && normalizedType === KB_REF_BLOCK_TYPE) {
    //M 对磁盘历史 kb_ref 块做防御性 URN 归一化（不抛错、不丢旧项，100% 向后兼容旧 items.json）。
    if (typeof normalizedData.docId === 'string') {
      const diskDocId = normalizedData.docId;
      const isSafeDiskDocId = diskDocId.length > 0
        && diskDocId !== '.'
        && !diskDocId.includes('..')
        && !diskDocId.includes('/')
        && !diskDocId.includes('\\')
        && !hasAsciiControlChars(diskDocId)
        && KB_REF_DOC_ID_REGEX.test(diskDocId);
      if (isSafeDiskDocId) {
        normalizedData = {
          ...normalizedData,
          urn: `${KB_REF_URN_PREFIX}${diskDocId}`,
        };
      }
    }
  }

  const normalizedViews = parseStoredBlockViews(rawBlock.views);
  const normalizedReview = parseStoredChecklistBlockReview(rawBlock.review);

  let normalizedCreatedAt = fallbackTimeMs;
  if (typeof rawBlock.createdAt === 'number' && Number.isFinite(rawBlock.createdAt)) {
    normalizedCreatedAt = rawBlock.createdAt;
  }

  let normalizedUpdatedAt = normalizedCreatedAt;
  if (typeof rawBlock.updatedAt === 'number' && Number.isFinite(rawBlock.updatedAt)) {
    normalizedUpdatedAt = rawBlock.updatedAt;
  }

  let parsedBlock: ChecklistBlock = {
    id: rawBlockId.trim(),
    type: normalizedType,
    author: normalizedAuthor,
    authorRole: normalizedRole,
    content: normalizedContent,
    createdAt: normalizedCreatedAt,
    updatedAt: normalizedUpdatedAt,
  };
  if (normalizedTitle !== undefined) {
    parsedBlock = { ...parsedBlock, title: normalizedTitle };
  }
  if (normalizedData !== undefined) {
    parsedBlock = { ...parsedBlock, data: normalizedData };
  }
  if (normalizedViews !== undefined) {
    parsedBlock = { ...parsedBlock, views: normalizedViews };
  }
  if (normalizedReview !== undefined) {
    parsedBlock = { ...parsedBlock, review: normalizedReview };
  }
  return parsedBlock;
}

/**
 * 校验并标准化从磁盘 JSON 反序列化出的单条清单记录（自动兼容旧 `chk_*` ID 与无 `blocks` 旧项）。
 * @param rawRecord 磁盘 JSON 中的单条未知对象。
 * @returns 合法的 ChecklistItem；结构残缺时返回 undefined。
 */
function parseStoredChecklistItem(rawRecord: unknown): ChecklistItem | undefined {
  if (!checks.isRecord(rawRecord)) return undefined;

  const rawId = rawRecord.id;
  const rawTitle = rawRecord.title;
  if (typeof rawId !== 'string' || rawId.trim().length === 0) return undefined;
  if (typeof rawTitle !== 'string' || rawTitle.trim().length === 0) return undefined;

  let normalizedParentId: string | null = null;
  if (typeof rawRecord.parentId === 'string') {
    const trimmedParentId = rawRecord.parentId.trim();
    if (trimmedParentId.length > 0) {
      normalizedParentId = trimmedParentId;
    }
  }

  let normalizedSortOrder: number | undefined;
  if (typeof rawRecord.sortOrder === 'number' && Number.isFinite(rawRecord.sortOrder)) {
    normalizedSortOrder = rawRecord.sortOrder;
  }

  let normalizedContent = '';
  if (typeof rawRecord.content === 'string') {
    normalizedContent = rawRecord.content;
  }

  const rawTagList: string[] = [];
  if (Array.isArray(rawRecord.tags)) {
    for (const tagEntry of rawRecord.tags) {
      if (typeof tagEntry === 'string') {
        rawTagList.push(tagEntry);
      }
    }
  }

  let normalizedDone = false;
  if (typeof rawRecord.done === 'boolean') {
    normalizedDone = rawRecord.done;
  }

  const fallbackNow = Date.now();
  let normalizedCreatedAt = fallbackNow;
  if (typeof rawRecord.createdAt === 'number' && Number.isFinite(rawRecord.createdAt)) {
    normalizedCreatedAt = rawRecord.createdAt;
  }

  let normalizedUpdatedAt = normalizedCreatedAt;
  if (typeof rawRecord.updatedAt === 'number' && Number.isFinite(rawRecord.updatedAt)) {
    normalizedUpdatedAt = rawRecord.updatedAt;
  }

  const parsedBlocks: ChecklistBlock[] = [];
  const seenBlockIds = new Set<string>();
  if (Array.isArray(rawRecord.blocks)) {
    for (const rawBlock of rawRecord.blocks) {
      const validBlock = parseStoredChecklistBlock(rawBlock, normalizedCreatedAt);
      if (validBlock === undefined || seenBlockIds.has(validBlock.id)) {
        continue;
      }
      seenBlockIds.add(validBlock.id);
      parsedBlocks.push(validBlock);
    }
  }

  //M 向后兼容旧版 items.json：缺少 blocks 且旧 content 非空时，自动无损投影为第 1 个默认块。
  if (parsedBlocks.length === 0 && normalizedContent.trim().length > 0) {
    parsedBlocks.push({
      id: buildLegacyProjectedBlockId(rawId.trim()),
      type: DEFAULT_BLOCK_TYPE,
      author: LEGACY_BLOCK_AUTHOR,
      authorRole: 'ai',
      content: normalizedContent,
      createdAt: normalizedCreatedAt,
      updatedAt: normalizedUpdatedAt,
    });
  }

  const parsedClaim = parseStoredChecklistClaim(rawRecord.claim);
  const parsedAuction = parseStoredChecklistAuction(rawRecord.auction);
  const parsedDecision = parseStoredChecklistDecision(rawRecord.decision);
  let parsedItem: ChecklistItem = {
    id: rawId.trim(),
    parentId: normalizedParentId,
    title: rawTitle.trim(),
    content: normalizedContent,
    tags: normalizeChecklistTags(rawTagList),
    done: normalizedDone,
    blocks: parsedBlocks,
    createdAt: normalizedCreatedAt,
    updatedAt: normalizedUpdatedAt,
  };
  if (normalizedSortOrder !== undefined) {
    parsedItem = { ...parsedItem, sortOrder: normalizedSortOrder };
  }
  if (parsedClaim !== undefined) {
    parsedItem = { ...parsedItem, claim: parsedClaim };
  }
  if (parsedAuction !== undefined) {
    parsedItem = { ...parsedItem, auction: parsedAuction };
  }
  if (parsedDecision !== undefined) {
    parsedItem = { ...parsedItem, decision: parsedDecision };
  }
  return parsedItem;
}

/**
 * 解析新建项时的可选初始 blocks 数组字段（支持 `type` 与 `data` 多类型块载荷）。
 * @param rawBlocksField 请求体中的 blocks 字段。
 * @returns 校验后的初始块输入列表；未提供返回 undefined。
 */
function parseOptionalInitialBlocks(rawBlocksField: unknown): InitialChecklistBlockInput[] | undefined {
  if (rawBlocksField === undefined) return undefined;

  if (!Array.isArray(rawBlocksField)) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_BLOCKS',
      message: 'blocks 必须为对象数组',
    });
  }

  const initialBlocks: InitialChecklistBlockInput[] = [];
  for (const rawEntry of rawBlocksField) {
    if (!checks.isRecord(rawEntry)) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_BLOCKS',
        message: 'blocks 数组元素必须全部为对象',
      });
    }
    if (rawEntry.content !== undefined && typeof rawEntry.content !== 'string') {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_BLOCK_CONTENT',
        message: '块 content 必须为字符串',
      });
    }
    if (rawEntry.author !== undefined && typeof rawEntry.author !== 'string') {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_BLOCK_AUTHOR',
        message: '块 author 必须为字符串',
      });
    }
    const parsedType = parseOptionalBlockTypeField(rawEntry.type);
    const parsedTitle = parseOptionalBlockTitleField(rawEntry.title);
    const parsedData = parseOptionalBlockDataField(rawEntry.data);
    const parsedViews = parseOptionalBlockViewsField(rawEntry.views);
    const parsedRole = parseOptionalAuthorRole(rawEntry.authorRole);
    initialBlocks.push({
      type: parsedType,
      title: parsedTitle,
      content: rawEntry.content,
      data: parsedData,
      views: parsedViews,
      author: rawEntry.author,
      authorRole: parsedRole,
    });
  }
  return initialBlocks;
}

/**
 * 对清单条目数组做只读固有稳定升序拷贝：优先 `sortOrder` 升序（有值在前），其次 `createdAt` 升序，最后 `id` 升序。
 * @param sourceItems 原始清单数组。
 * @returns 排序后的独立拷贝数组。
 */
function sortChecklistItems(sourceItems: readonly ChecklistItem[]): ChecklistItem[] {
  const clonedItems = sourceItems.map((record) => cloneChecklistItem(record));
  clonedItems.sort((leftRecord, rightRecord) => {
    const leftSortOrder = leftRecord.sortOrder;
    const rightSortOrder = rightRecord.sortOrder;
    const leftHasOrder = typeof leftSortOrder === 'number' && Number.isFinite(leftSortOrder);
    const rightHasOrder = typeof rightSortOrder === 'number' && Number.isFinite(rightSortOrder);
    if (leftHasOrder && rightHasOrder && leftSortOrder !== rightSortOrder) {
      return leftSortOrder - rightSortOrder;
    }
    if (leftHasOrder && !rightHasOrder) return -1;
    if (!leftHasOrder && rightHasOrder) return 1;

    if (leftRecord.createdAt !== rightRecord.createdAt) {
      return leftRecord.createdAt - rightRecord.createdAt;
    }
    return leftRecord.id.localeCompare(rightRecord.id);
  });
  return clonedItems;
}

/**
 * 将给定毫秒时间戳格式化为 17 位 UTC 零填充毫秒时间前缀（`YYYYMMDDHHmmssSSS`）。
 * @param timestampMs 毫秒时间戳。
 * @returns 17 位纯数字时间前缀。
 */
function formatChecklistIdTimestamp(timestampMs: number): string {
  const dateObj = new Date(timestampMs);
  const yearText = String(dateObj.getUTCFullYear()).padStart(4, '0');
  const monthText = String(dateObj.getUTCMonth() + 1).padStart(2, '0');
  const dayText = String(dateObj.getUTCDate()).padStart(2, '0');
  const hourText = String(dateObj.getUTCHours()).padStart(2, '0');
  const minuteText = String(dateObj.getUTCMinutes()).padStart(2, '0');
  const secondText = String(dateObj.getUTCSeconds()).padStart(2, '0');
  const milliText = String(dateObj.getUTCMilliseconds()).padStart(3, '0');
  return `${yearText}${monthText}${dayText}${hourText}${minuteText}${secondText}${milliText}`;
}

/**
 * 生成 20 位纯数字时间顺序唯一清单项主键 ID（17 位 UTC 毫秒时间前缀 `YYYYMMDDHHmmssSSS` + 3 位随机数字）。
 * 若极罕见发生同毫秒碰撞，重试若干次后自动顺延 +1ms 保证严格单调且绝不死循环。
 * @param idSpec 包含已存在 ID 集合与可选时间戳的参数对象。
 * @returns 20 位纯数字唯一主键字符串。
 */
function generateChecklistId(idSpec: {
  readonly existingIdSet: ReadonlySet<string>;    /** 当前已存在的清单项 ID 集合 */
  readonly timestampMs?: number;                  /** 可选生成时间戳（默认当前毫秒时间） */
}): string {
  let currentTimestampMs = idSpec.timestampMs ?? Date.now();
  for (let msShift = 0; msShift < 16; msShift += 1) {
    const timePrefix = formatChecklistIdTimestamp(currentTimestampMs);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const randomSuffix = String(crypto.randomInt(0, 1000)).padStart(3, '0');
      const candidateId = `${timePrefix}${randomSuffix}`;
      if (!idSpec.existingIdSet.has(candidateId)) return candidateId;
    }
    currentTimestampMs += 1;
  }
  const fallbackPrefix = formatChecklistIdTimestamp(currentTimestampMs);
  const fallbackSuffix = String(crypto.randomInt(0, 1000)).padStart(3, '0');
  return `${fallbackPrefix}${fallbackSuffix}`;
}

/**
 * 提取请求 URL 中的查询字符串片段（含前导 `?`；无查询串时返回空串）。
 * @param rawUrl Fastify 原始请求 URL。
 * @returns 查询串后缀或空串。
 */
function getQuerySuffix(rawUrl: string): string {
  const queryIndex = rawUrl.indexOf('?');
  if (queryIndex < 0) return '';

  return rawUrl.slice(queryIndex);
}

/**
 * 按扩展名解析静态文件 MIME 类型。
 * @param filePath 文件磁盘路径。
 * @returns MIME 类型字符串。
 */
function getChecklistStaticMime(filePath: string): string {
  const extName = path.extname(filePath).toLowerCase();
  const matchedMime = CHECKLIST_MIME_MAP[extName];
  if (matchedMime !== undefined) return matchedMime;

  return 'application/octet-stream';
}

/**
 * 探测独立清单前端产物目录（依次检查显式配置、可执行文件同级、工作目录与仓根 dist/checklist）。
 * @param overrideDistDir 可选显式覆盖目录。
 * @returns 包含 index.html 的产物根目录绝对路径；未就绪时返回 null。
 */
export function resolveChecklistDistDir(overrideDistDir?: string): string | null {
  const candidateDirs: string[] = [];
  if (overrideDistDir !== undefined && overrideDistDir.trim().length > 0) {
    candidateDirs.push(path.resolve(overrideDistDir));
  }
  candidateDirs.push(
    path.resolve(path.dirname(process.execPath), 'checklist'),
    path.resolve(process.cwd(), 'dist', 'checklist'),
    path.resolve(import.meta.dirname, '..', '..', '..', 'dist', 'checklist'),
  );
  for (const candidateDir of candidateDirs) {
    const indexHtmlPath = path.join(candidateDir, 'index.html');
    if (fsSync.existsSync(indexHtmlPath)) return candidateDir;
  }
  return null;
}

/**
 * 安全发送独立清单静态文件（严守 SEC-03：拦截 `..`/空字节/绝对路径并核验 realpath 不越界）。
 * @param sendInput 静态目录、相对路径与 Fastify 响应参数对象。
 * @returns 已向响应写入结果返回 true；目标文件不存在返回 false。
 */
async function sendChecklistStaticFile(sendInput: SendChecklistStaticInput): Promise<boolean> {
  const { distDir, relativePath, reply } = sendInput;
  //G SEC-03：前置拦截空字节、反斜杠、盘符及 `..` 目录穿越路径段。
  if (
    relativePath.includes('\0')
    || relativePath.includes('..')
    || relativePath.includes('\\')
    || /^[A-Za-z]:/u.test(relativePath)
  ) {
    await reply.code(400).send({ ok: false, error: 'invalid_static_path' });
    return true;
  }

  let resolvedFilePath: string;
  try {
    resolvedFilePath = security.resolveSafeWorkspacePath(distDir, relativePath);
  } catch {
    await reply.code(403).send({ ok: false, error: 'forbidden_static_path' });
    return true;
  }

  try {
    const targetStat = await fs.stat(resolvedFilePath);
    if (!targetStat.isFile()) return false;

    //G SEC-03：核验 realpath 物理路径仍位于授权目录内，拦截符号链接越界读取。
    const realFilePath = await fs.realpath(resolvedFilePath);
    const realRootPath = await fs.realpath(distDir);
    const relFromRoot = path.relative(realRootPath, realFilePath);
    if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
      await reply.code(403).send({ ok: false, error: 'symlink_escape_blocked' });
      return true;
    }

    const fileBuffer = await fs.readFile(realFilePath);
    let cacheControlHeader = 'no-cache';
    if (relativePath.startsWith('assets/')) {
      cacheControlHeader = 'public, max-age=3600';
    }
    void reply.header('content-type', getChecklistStaticMime(realFilePath));
    void reply.header('cache-control', cacheControlHeader);
    await reply.code(200).send(fileBuffer);
    return true;
  } catch {
    return false;
  }
}

/**
 * 校验并提取原始 URL 路径中可能包含编码目录穿越的危险模式（防 `%2e%2e` 绕过）。
 * @param rawUrl Fastify 原始请求 URL。
 * @returns 检测到危险穿越编码时返回 true。
 */
function hasEncodedTraversal(rawUrl: string): boolean {
  const pathOnly = rawUrl.split('?')[0] ?? '';
  if (/%2e%2e|%2f\.\.|%5c|\.\.%2f|\.\.%5c|%00/iu.test(pathOnly)) return true;

  return false;
}

/**
 * 剥离可选 Data URL 前缀并严格解码上传图片 Base64 数据。
 * @param rawDataBase64 请求体中的 Base64 字符串。
 * @returns 解码后的图片二进制缓冲区。
 */
function decodeUploadBase64Image(rawDataBase64: string): Buffer {
  let payloadText = rawDataBase64.trim();
  if (payloadText.toLowerCase().startsWith('data:')) {
    if (!DATA_URL_IMAGE_PREFIX_REGEX.test(payloadText)) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_IMAGE',
        message: '图片 data URL 前缀格式非法',
      });
    }
    payloadText = payloadText.replace(DATA_URL_IMAGE_PREFIX_REGEX, '');
  }

  const compactBase64 = payloadText.replace(/\s+/gu, '');
  if (compactBase64.length === 0 || !BASE64_PAYLOAD_REGEX.test(compactBase64)) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_IMAGE',
      message: '图片 Base64 内容为空或包含非法字符',
    });
  }

  const decodedBuffer = Buffer.from(compactBase64, 'base64');
  if (decodedBuffer.length === 0 || decodedBuffer.length > MAX_UPLOAD_IMAGE_BYTES) {
    throw new ChecklistInputError({
      statusCode: 400,
      code: 'INVALID_IMAGE',
      message: '图片大小必须大于 0 字节且不超过 10MB',
    });
  }
  return decodedBuffer;
}

/**
 * 校验图片二进制缓冲区的文件头魔数是否与声明 MIME 类型一致。
 * @param magicInput 包含图片缓冲区与规范化 MIME 的参数对象。
 * @returns 魔数匹配返回 true。
 */
function matchesImageMagicBytes(magicInput: ImageMagicCheckInput): boolean {
  const { buffer, mimeType } = magicInput;
  if (mimeType === 'image/png') {
    return (
      buffer.length >= 4
      && buffer[0] === 0x89
      && buffer[1] === 0x50
      && buffer[2] === 0x4e
      && buffer[3] === 0x47
    );
  }
  if (mimeType === 'image/jpeg') {
    return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mimeType === 'image/gif') {
    return (
      buffer.length >= 4
      && buffer[0] === 0x47
      && buffer[1] === 0x49
      && buffer[2] === 0x46
      && buffer[3] === 0x38
    );
  }
  if (mimeType === 'image/webp') {
    return (
      buffer.length >= 12
      && buffer[0] === 0x52
      && buffer[1] === 0x49
      && buffer[2] === 0x46
      && buffer[3] === 0x46
      && buffer[8] === 0x57
      && buffer[9] === 0x45
      && buffer[10] === 0x42
      && buffer[11] === 0x50
    );
  }
  return false;
}

/**
 * 根据上传图片文件扩展名返回受控响应 MIME 类型。
 * @param filePath 图片文件路径。
 * @returns 合法图片 MIME 类型或兜底二进制类型。
 */
function getUploadImageMime(filePath: string): string {
  const extName = path.extname(filePath).toLowerCase();
  const matchedMime = UPLOAD_EXT_TO_MIME_MAP[extName];
  if (matchedMime !== undefined) return matchedMime;

  return 'application/octet-stream';
}

/**
 * 计算服务启动时轻量探针的初始最近更新时间戳（取现有条目最大 `updatedAt`，无条目时取 `Date.now()`）。
 * @param loadedItems 启动加载的清单条目列表。
 * @returns 初始最近变更毫秒时间戳。
 */
function resolveInitialMetaUpdatedAt(loadedItems: readonly ChecklistItem[]): number {
  let maxUpdatedAtMs = 0;
  for (const loadedRecord of loadedItems) {
    if (loadedRecord.updatedAt > maxUpdatedAtMs) {
      maxUpdatedAtMs = loadedRecord.updatedAt;
    }
  }
  if (maxUpdatedAtMs > 0) return maxUpdatedAtMs;

  return Date.now();
}

/** 进程内全局最高数据修订号水位线（确保同进程重启/重建实例时 revision 严格单调递增，防 ABA 漏同步）。 */
let highestProcessDataRevision = 0;

/**
 * 计算服务启动时的初始单调递增数据修订号：
 * 取 `(max(Date.now(), maxItemUpdatedAtMs) * 1000)` 与 `highestProcessDataRevision + 1` 的较大值，
 * 确保进程重启后 `revision` 永远不归 1 回退（兼容数字 `>` / `+ 1` / `!==` 比较且远小于 `MAX_SAFE_INTEGER`）。
 * @param loadedItems 启动加载的清单条目列表。
 * @returns 严格单调的初始数字修订号。
 */
function resolveInitialDataRevision(loadedItems: readonly ChecklistItem[]): number {
  let maxUpdatedAtMs = 0;
  for (const loadedRecord of loadedItems) {
    if (loadedRecord.updatedAt > maxUpdatedAtMs) {
      maxUpdatedAtMs = loadedRecord.updatedAt;
    }
  }
  const baseEpochRevision = Math.max(Date.now(), maxUpdatedAtMs) * 1000;
  const initialRevision = Math.max(baseEpochRevision, highestProcessDataRevision + 1);
  highestProcessDataRevision = initialRevision;
  return initialRevision;
}

/**
 * 极简独立清单服务：单文件 JSON 原子持久化 + 子任务层级 + 块式共写 + 独立 Worker 令牌 + 多 AI 抢标票选。
 */
export class ChecklistService extends cordis.Service {
  readonly storageDirPath: string;                                          /** 清单 JSON 目录路径（checklist） */
  readonly storageFilePath: string;                                         /** 清单单文件 JSON 路径（items.json） */
  readonly tokenStorageFilePath: string;                                    /** Worker 令牌 JSON 路径（tokens.json） */
  readonly uploadsDirPath: string;                                          /** 块内图片上传目录路径（uploads） */
  private readonly overrideDistDir?: string;                                /** 可选覆盖的静态前端产物目录 */
  private checklistItems: ChecklistItem[];                                  /** 内存中的最新清单条目切片 */
  private workerTokens: ChecklistWorkerTokenRecord[];                       /** 内存中的独立 Worker 令牌记录列表 */
  private lastCreatedTimestampMs: number;                                   /** 进程内单调递增创建时间戳游标（防同毫秒批量创建顺序抖动） */
  private dataRevision: number;                                             /** 单调递增落盘修订号（启动取时间戳下界，每次落盘 +1） */
  private lastMutatedAtMs: number;                                          /** 最近一次数据变更毫秒时间戳 */
  private readonly sseClients: Set<ChecklistSseClient>;                     /** 活跃 SSE 实时订阅客户端集合 */
  private readonly dispatchedBlockSignatures: Map<string, string>;          /** 块内外部 AI 自动派单签名映射 */
  private readonly listItemsCache: Map<string, CachedItemsHttpResponse>;    /** 列表接口 ETag 与序列化响应缓存 */

  /**
   * 初始化清单服务：加载既有 JSON 文件（按需加载令牌文件，不主动建空文件）并挂载 HTTP 路由事件。
   * @param ctx Cordis 上下文句柄。
   * @param pluginConfig 可选插件配置对象。
   */
  constructor(ctx: cordis.Context, pluginConfig?: ChecklistPluginConfig) {
    super(ctx, 'checklist');
    this.storageDirPath = path.join(ctx.resources.root, CHECKLIST_SUBDIR);
    this.storageFilePath = path.join(this.storageDirPath, CHECKLIST_FILE_NAME);
    this.tokenStorageFilePath = path.join(this.storageDirPath, CHECKLIST_TOKENS_FILE_NAME);
    this.uploadsDirPath = path.join(this.storageDirPath, CHECKLIST_UPLOADS_SUBDIR);
    this.overrideDistDir = pluginConfig?.distDir;
    this.checklistItems = this.loadItemsFromDisk();
    this.workerTokens = this.loadTokensFromDisk();
    this.lastCreatedTimestampMs = 0;
    this.dataRevision = resolveInitialDataRevision(this.checklistItems);
    this.lastMutatedAtMs = resolveInitialMetaUpdatedAt(this.checklistItems);
    this.sseClients = new Set();
    this.dispatchedBlockSignatures = new Map();
    this.listItemsCache = new Map();

    //M 监听 HTTP 服务启动前路由挂接事件，自包含注册清单 REST API 与独立前端静态页。
    ctx.on('http/register', (httpServer) => {
      this.registerHttpRoutes(httpServer);
    });
    //M 插件卸载时清理所有活跃 SSE 订阅连接与心跳定时器，防进程或单测退出挂起。
    ctx.effect(() => {
      return () => {
        this.closeAllSseClients();
      };
    });
  }

  /**
   * 按主键 ID 查询单条清单记录（先按时钟自动懒结算竞标态），不存在时返回 undefined。
   * @param itemId 清单项主键 ID。
   * @returns 独立克隆的清单项副本或 undefined。
   */
  getItemById(itemId: string): ChecklistItem | undefined {
    const itemIndex = this.checklistItems.findIndex((record) => record.id === itemId);
    if (itemIndex < 0) return undefined;

    const currentItem = this.checklistItems[itemIndex];
    if (currentItem?.auction !== undefined && currentItem.auction.status !== 'decided') {
      this.reconcileAuction({ itemIndex, nowMs: Date.now() });
    }
    const latestItem = this.checklistItems[itemIndex];
    if (latestItem === undefined) return undefined;

    return cloneChecklistItem(latestItem);
  }

  /**
   * 返回轻量数据变更探针元数据快照（条目总数、递增修订号与最近变更时间戳）。
   * @returns 只读元数据对象。
   */
  getMeta(): ChecklistMetaInfo {
    return {
      count: this.checklistItems.length,
      revision: this.dataRevision,
      updatedAt: this.lastMutatedAtMs,
    };
  }

  /**
   * 扫描并按当前时钟懒结算所有未定案的进行中竞标状态（若触发结算会自动落盘并递增 revision）。
   * @param nowMs 当前毫秒时间戳。
   */
  private reconcileActiveAuctions(nowMs: number): void {
    for (let itemIndex = 0; itemIndex < this.checklistItems.length; itemIndex += 1) {
      const candidateItem = this.checklistItems[itemIndex];
      if (candidateItem?.auction !== undefined && candidateItem.auction.status !== 'decided') {
        this.reconcileAuction({ itemIndex, nowMs });
      }
    }
  }

  /**
   * 获取或构建 `GET /items` 的可缓存序列化响应与弱 `ETag`（按修订号、模式与权限范围隔离缓存，零脏读）。
   * 当携带非空 `searchQuery` 时跳过共享列表缓存槽直接按权限裁剪结果计算响应与独立 `ETag`，严禁污染无 `q` 缓存。
   * @param cacheSpec 包含权限范围、是否摘要模式与可选全文搜索查询的参数对象。
   * @returns 携带弱 `ETag` 与预序列化 JSON 正文的缓存条目。
   */
  private getOrBuildItemsHttpResponse(cacheSpec: {
    readonly scopeInfo: ChecklistScopeInfo;                      /** 当前请求身份解析出的目录树权限范围 */
    readonly summaryOnly: boolean;                               /** 是否为 `?summary=1` 轻量摘要模式 */
    readonly searchQuery?: NormalizedChecklistSearchQuery;       /** 可选规范化全文搜索查询 */
  }): CachedItemsHttpResponse {
    const nowMs = Date.now();
    this.reconcileActiveAuctions(nowMs);

    let modeTag = 'f';
    if (cacheSpec.summaryOnly) {
      modeTag = 's';
    }
    let sortedRootIds: string[] | undefined;
    let scopeKey = 'all';
    if (cacheSpec.scopeInfo.scopedRootIds !== undefined) {
      sortedRootIds = [...cacheSpec.scopeInfo.scopedRootIds].sort();
      scopeKey = JSON.stringify(sortedRootIds);
    }

    const activeSearchQuery = cacheSpec.searchQuery;
    const cacheKey = `${modeTag}:${scopeKey}`;
    if (activeSearchQuery === undefined) {
      const existingCache = this.listItemsCache.get(cacheKey);
      if (
        existingCache !== undefined
        && existingCache.revision === this.dataRevision
        && (existingCache.earliestClaimExpiryMs === undefined || nowMs < existingCache.earliestClaimExpiryMs)
      ) {
        return existingCache;
      }
    }

    const sortedItems = sortChecklistItems(this.checklistItems);
    let visibleItems = sortedItems;
    if (cacheSpec.scopeInfo.allowedIds !== undefined && cacheSpec.scopeInfo.scopedRootIds !== undefined) {
      const scopedItems: ChecklistItem[] = [];
      for (const itemRecord of sortedItems) {
        if (!cacheSpec.scopeInfo.allowedIds.has(itemRecord.id)) {
          continue;
        }
        scopedItems.push(projectItemForScope({ item: itemRecord, allowedIds: cacheSpec.scopeInfo.allowedIds }));
      }
      visibleItems = scopedItems;
    }

    //M 携带非空搜索词 q 时：在受限权限可见集上执行全文检索并保留祖先链，直接返回不写入无 q 列表缓存槽。
    if (activeSearchQuery !== undefined) {
      const searchResult = filterItemsByFullTextSearch({
        items: visibleItems,
        tokens: activeSearchQuery.tokens,
      });
      let searchPayload: Record<string, unknown> = {
        ok: true,
        query: activeSearchQuery.normalizedQuery,
        matchedCount: searchResult.matchedSnippetMap.size,
        count: searchResult.items.length,
        items: searchResult.items,
      };
      if (cacheSpec.summaryOnly) {
        const matchedSummaries = searchResult.items.map((record) => {
          let summaryRecord = toChecklistItemSummary(record);
          const snippet = searchResult.matchedSnippetMap.get(record.id);
          if (snippet !== undefined) {
            summaryRecord = {
              ...summaryRecord,
              searchMatched: true,
            };
            if (snippet.length > 0) {
              summaryRecord = {
                ...summaryRecord,
                matchedSnippet: snippet,
              };
            }
          }
          return summaryRecord;
        });
        searchPayload = {
          ok: true,
          summary: true,
          query: activeSearchQuery.normalizedQuery,
          matchedCount: searchResult.matchedSnippetMap.size,
          count: matchedSummaries.length,
          items: matchedSummaries,
        };
      }
      if (sortedRootIds !== undefined) {
        searchPayload = {
          ...searchPayload,
          scopedRootIds: [...sortedRootIds],
        };
      }
      let searchModeTag = 'fq';
      if (cacheSpec.summaryOnly) {
        searchModeTag = 'sq';
      }
      const searchPayloadJson = JSON.stringify(searchPayload);
      const searchEtag = buildWeakPayloadEtag({
        modeTag: searchModeTag,
        revision: this.dataRevision,
        payloadJson: searchPayloadJson,
      });
      return {
        revision: this.dataRevision,
        etag: searchEtag,
        payloadJson: searchPayloadJson,
      };
    }

    let earliestClaimExpiryMs: number | undefined;
    for (const visibleRecord of visibleItems) {
      const claimExpiry = visibleRecord.claim?.leaseUntil;
      if (claimExpiry !== undefined && Number.isFinite(claimExpiry)) {
        if (earliestClaimExpiryMs === undefined || claimExpiry < earliestClaimExpiryMs) {
          earliestClaimExpiryMs = claimExpiry;
        }
      }
    }

    let responsePayload: Record<string, unknown> = {
      ok: true,
      count: visibleItems.length,
      items: visibleItems,
    };
    if (cacheSpec.summaryOnly) {
      const summaryItems = visibleItems.map((record) => toChecklistItemSummary(record));
      responsePayload = {
        ok: true,
        summary: true,
        count: summaryItems.length,
        items: summaryItems,
      };
    }
    if (sortedRootIds !== undefined) {
      responsePayload = {
        ...responsePayload,
        scopedRootIds: [...sortedRootIds],
      };
    }

    const payloadJson = JSON.stringify(responsePayload);
    const etag = buildWeakPayloadEtag({
      modeTag,
      revision: this.dataRevision,
      payloadJson,
    });
    const nextEntry: CachedItemsHttpResponse = {
      revision: this.dataRevision,
      earliestClaimExpiryMs,
      etag,
      payloadJson,
    };
    if (this.listItemsCache.size >= MAX_ITEMS_RESPONSE_CACHE_ENTRIES && !this.listItemsCache.has(cacheKey)) {
      this.listItemsCache.clear();
    }
    this.listItemsCache.set(cacheKey, nextEntry);
    return nextEntry;
  }

  /**
   * 列出当前全部清单条目（先按时钟自动懒结算进行中的竞标状态，再按固有稳定升序返回）。
   * @returns 排序后的只读清单条目数组。
   */
  listItems(): ChecklistItem[] {
    this.reconcileActiveAuctions(Date.now());
    return sortChecklistItems(this.checklistItems);
  }

  /**
   * 新建一条清单项并同步原子落盘至 `items.json`。
   * @param createInput 新建清单项参数对象（title 必填非空）。
   * @returns 新建并持久化后的清单项副本。
   */
  createItem(createInput: CreateChecklistItemInput): ChecklistItem {
    const trimmedTitle = createInput.title.trim();
    if (trimmedTitle.length === 0) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'TITLE_REQUIRED',
        message: '清单标题不能为空',
      });
    }

    const normalizedSortOrder = parseOptionalSortOrderField(createInput.sortOrder);
    const existingIds = new Set(this.checklistItems.map((record) => record.id));
    let normalizedParentId: string | null = null;
    if (typeof createInput.parentId === 'string') {
      const trimmedParentId = createInput.parentId.trim();
      if (trimmedParentId.length > 0) {
        if (!existingIds.has(trimmedParentId)) {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'PARENT_NOT_FOUND',
            message: `父任务不存在：${trimmedParentId}`,
          });
        }
        normalizedParentId = trimmedParentId;
      }
    }

    let createdAtMs = Date.now();
    if (createdAtMs <= this.lastCreatedTimestampMs) {
      createdAtMs = this.lastCreatedTimestampMs + 1;
    }
    this.lastCreatedTimestampMs = createdAtMs;

    const initialBlocks: ChecklistBlock[] = [];
    const usedBlockIds = new Set<string>();

    if (createInput.blocks !== undefined && createInput.blocks.length > 0) {
      for (const blockInput of createInput.blocks) {
        const blockRole: ChecklistBlockAuthorRole = blockInput.authorRole ?? 'human';
        const blockType = parseOptionalBlockTypeField(blockInput.type) ?? DEFAULT_BLOCK_TYPE;
        let blockTitle = parseOptionalBlockTitleField(blockInput.title);
        let blockData = parseOptionalBlockDataField(blockInput.data);
        if (blockType === KB_REF_BLOCK_TYPE) {
          blockData = normalizeKbRefBlockData({ rawData: blockData, fallbackTitle: blockTitle });
          if (
            (blockTitle === undefined || blockTitle.length === 0)
            && typeof blockData.title === 'string'
            && blockData.title.length > 0
          ) {
            blockTitle = blockData.title;
          }
        }
        const parsedBlockViews = normalizeKbRefViewsIfPresent({
          views: parseOptionalBlockViewsField(blockInput.views),
          fallbackTitle: blockTitle,
        });
        const normalizedContentViews = normalizeCreatedBlockContentAndViews({
          rawContent: blockInput.content,
          rawViews: parsedBlockViews,
        });
        const blockId = generateChecklistBlockId(usedBlockIds);
        usedBlockIds.add(blockId);
        let createdInitialBlock: ChecklistBlock = {
          id: blockId,
          type: blockType,
          author: resolveBlockAuthorName({ rawAuthor: blockInput.author, role: blockRole }),
          authorRole: blockRole,
          content: normalizedContentViews.content,
          createdAt: createdAtMs,
          updatedAt: createdAtMs,
        };
        if (blockTitle !== undefined && blockTitle.length > 0) {
          createdInitialBlock = { ...createdInitialBlock, title: blockTitle };
        }
        if (blockData !== undefined) {
          createdInitialBlock = { ...createdInitialBlock, data: blockData };
        }
        if (normalizedContentViews.views !== undefined) {
          createdInitialBlock = { ...createdInitialBlock, views: normalizedContentViews.views };
        }
        initialBlocks.push(createdInitialBlock);
      }
    }

    const rawContentText = createInput.content ?? '';
    if (initialBlocks.length === 0 && rawContentText.trim().length > 0) {
      const firstBlockId = generateChecklistBlockId(usedBlockIds);
      initialBlocks.push({
        id: firstBlockId,
        type: DEFAULT_BLOCK_TYPE,
        author: LEGACY_BLOCK_AUTHOR,
        authorRole: 'ai',
        content: rawContentText,
        createdAt: createdAtMs,
        updatedAt: createdAtMs,
      });
    }

    let summaryContent = rawContentText;
    if (summaryContent.length === 0 && initialBlocks.length > 0) {
      summaryContent = buildContentSummaryFromBlocks(initialBlocks);
    }

    const baseCreatedRecord: ChecklistItem = {
      id: generateChecklistId({ existingIdSet: existingIds, timestampMs: createdAtMs }),
      parentId: normalizedParentId,
      title: trimmedTitle,
      content: summaryContent,
      tags: normalizeChecklistTags(createInput.tags ?? []),
      done: createInput.done === true,
      blocks: initialBlocks,
      createdAt: createdAtMs,
      updatedAt: createdAtMs,
    };
    let createdRecord: ChecklistItem = baseCreatedRecord;
    if (normalizedSortOrder !== undefined) {
      createdRecord = { ...baseCreatedRecord, sortOrder: normalizedSortOrder };
    }
    this.checklistItems = [createdRecord, ...this.checklistItems];
    this.persistItemsAtomic();
    this.broadcastChecklistEvent({ type: 'item.created', itemId: createdRecord.id });
    return cloneChecklistItem(createdRecord);
  }

  /**
   * 按 ID 局部更新清单项并同步原子落盘至 `items.json`。
   * @param updateInput 局部更新参数对象。
   * @returns 更新后的清单项副本；目标不存在时返回 undefined。
   */
  updateItem(updateInput: UpdateChecklistItemInput): ChecklistItem | undefined {
    const targetIndex = this.checklistItems.findIndex((record) => record.id === updateInput.id);
    if (targetIndex < 0) return undefined;

    const currentRecord = this.checklistItems[targetIndex];
    if (currentRecord === undefined) return undefined;

    let nextTitle = currentRecord.title;
    if (updateInput.title !== undefined) {
      const trimmedTitle = updateInput.title.trim();
      if (trimmedTitle.length === 0) {
        throw new ChecklistInputError({
          statusCode: 400,
          code: 'TITLE_REQUIRED',
          message: '清单标题不能为空',
        });
      }
      nextTitle = trimmedTitle;
    }

    let nextParentId: string | null = currentRecord.parentId ?? null;
    if (updateInput.parentId !== undefined) {
      if (updateInput.parentId === null) {
        nextParentId = null;
      }
      if (typeof updateInput.parentId === 'string') {
        const trimmedParentId = updateInput.parentId.trim();
        if (trimmedParentId.length === 0) {
          nextParentId = null;
        }
        if (trimmedParentId.length > 0) {
          const itemByIdMap = new Map<string, ChecklistItem>();
          for (const candidateRecord of this.checklistItems) {
            itemByIdMap.set(candidateRecord.id, candidateRecord);
          }
          if (!itemByIdMap.has(trimmedParentId)) {
            throw new ChecklistInputError({
              statusCode: 400,
              code: 'PARENT_NOT_FOUND',
              message: `父任务不存在：${trimmedParentId}`,
            });
          }
          //G 向上追溯祖先链防自环与子孙成环。
          const visitedAncestorIds = new Set<string>();
          let ancestorCursorId: string | null = trimmedParentId;
          while (ancestorCursorId !== null) {
            if (ancestorCursorId === currentRecord.id) {
              throw new ChecklistInputError({
                statusCode: 400,
                code: 'INVALID_PARENT_CYCLE',
                message: '不能将父任务设为自身或其子孙任务',
              });
            }
            if (visitedAncestorIds.has(ancestorCursorId)) {
              break;
            }
            visitedAncestorIds.add(ancestorCursorId);
            const ancestorRecord = itemByIdMap.get(ancestorCursorId);
            ancestorCursorId = ancestorRecord?.parentId ?? null;
          }
          nextParentId = trimmedParentId;
        }
      }
    }

    let nextSortOrder = currentRecord.sortOrder;
    if (updateInput.sortOrder !== undefined) {
      nextSortOrder = parseOptionalSortOrderField(updateInput.sortOrder);
    }

    const nowMs = Date.now();
    let nextContent = currentRecord.content;
    let nextBlocks = currentRecord.blocks.map((blockRecord) => cloneChecklistBlock(blockRecord));
    if (updateInput.content !== undefined) {
      nextContent = updateInput.content;
      //M 兼容旧版单正文直写：当块数 ≤ 1 时同步首块正文及其 markdown 视角，避免读写视图不一致。
      if (nextBlocks.length === 1 && nextBlocks[0] !== undefined) {
        const currentFirstBlock = nextBlocks[0];
        let syncedFirstBlock: ChecklistBlock = {
          ...currentFirstBlock,
          content: nextContent,
          updatedAt: nowMs,
        };
        if (currentFirstBlock.views !== undefined && typeof currentFirstBlock.views.markdown === 'string') {
          syncedFirstBlock = {
            ...syncedFirstBlock,
            views: { ...currentFirstBlock.views, markdown: nextContent },
          };
        }
        nextBlocks[0] = syncedFirstBlock;
      }
      if (nextBlocks.length === 0 && nextContent.trim().length > 0) {
        nextBlocks = [
          {
            id: generateChecklistBlockId(new Set()),
            type: DEFAULT_BLOCK_TYPE,
            author: LEGACY_BLOCK_AUTHOR,
            authorRole: 'ai',
            content: nextContent,
            createdAt: nowMs,
            updatedAt: nowMs,
          },
        ];
      }
    }

    let nextTags = [...currentRecord.tags];
    if (updateInput.tags !== undefined) {
      nextTags = normalizeChecklistTags(updateInput.tags);
    }

    let nextDone = currentRecord.done;
    if (updateInput.done !== undefined) {
      nextDone = updateInput.done;
    }

    const baseUpdatedRecord: ChecklistItem = {
      id: currentRecord.id,
      parentId: nextParentId,
      title: nextTitle,
      content: nextContent,
      tags: nextTags,
      done: nextDone,
      blocks: nextBlocks,
      createdAt: currentRecord.createdAt,
      updatedAt: nowMs,
    };
    let updatedRecord: ChecklistItem = baseUpdatedRecord;
    if (nextSortOrder !== undefined) {
      updatedRecord = { ...updatedRecord, sortOrder: nextSortOrder };
    }
    const preservedClaim = getActiveChecklistClaim({ claim: currentRecord.claim, nowMs });
    if (preservedClaim !== undefined) {
      updatedRecord = { ...updatedRecord, claim: preservedClaim };
    }
    if (currentRecord.auction !== undefined) {
      updatedRecord = { ...updatedRecord, auction: cloneChecklistAuctionState(currentRecord.auction) };
    }
    if (currentRecord.decision !== undefined) {
      updatedRecord = { ...updatedRecord, decision: cloneChecklistDecision(currentRecord.decision) };
    }
    const nextItemList = [...this.checklistItems];
    nextItemList[targetIndex] = updatedRecord;
    this.checklistItems = nextItemList;
    this.persistItemsAtomic();
    this.broadcastChecklistEvent({ type: 'item.updated', itemId: updatedRecord.id });
    return cloneChecklistItem(updatedRecord);
  }

  /**
   * 按 ID 删除清单项并自动将其直接子任务提升至被删项的父级，随后原子落盘至 `items.json`。
   * @param deleteInput 删除参数对象。
   * @returns 删除成功返回 true；目标不存在返回 false。
   */
  deleteItem(deleteInput: DeleteChecklistItemInput): boolean {
    const targetIndex = this.checklistItems.findIndex((record) => record.id === deleteInput.id);
    if (targetIndex < 0) return false;

    const targetRecord = this.checklistItems[targetIndex];
    if (targetRecord === undefined) return false;

    const promotedParentId = targetRecord.parentId ?? null;
    const nowMs = Date.now();
    const nextItemList: ChecklistItem[] = [];
    for (const candidateRecord of this.checklistItems) {
      if (candidateRecord.id === deleteInput.id) {
        continue;
      }
      if (candidateRecord.parentId === deleteInput.id) {
        nextItemList.push({
          ...candidateRecord,
          parentId: promotedParentId,
          updatedAt: nowMs,
        });
        continue;
      }
      nextItemList.push(candidateRecord);
    }
    const snapshotBeforeDelete = this.checklistItems;
    this.checklistItems = nextItemList;
    this.persistItemsAtomic();
    this.broadcastChecklistEvent({
      type: 'item.deleted',
      itemId: deleteInput.id,
      snapshotItems: snapshotBeforeDelete,
    });
    return true;
  }

  /**
   * 原子占坑认领或续租指定清单任务（受人工硬锁守卫与防撞车互斥锁保护），随后原子落盘。
   * @param claimInput 认领参数对象（含目标任务 ID、agent、可选 leaseMs 与 note）。
   * @returns 认领或续租后的清单项副本；目标不存在返回 undefined。
   */
  claimItem(claimInput: ClaimChecklistItemInput): ChecklistItem | undefined {
    const normalizedAgent = claimInput.agent.trim();
    if (normalizedAgent.length === 0 || normalizedAgent.length > MAX_CLAIM_AGENT_CHARS) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_CLAIM_AGENT',
        message: 'agent 必须为 1~64 字符的非空字符串',
      });
    }

    let effectiveLeaseMs = DEFAULT_CLAIM_LEASE_MS;
    if (claimInput.leaseMs !== undefined) {
      if (typeof claimInput.leaseMs !== 'number' || !Number.isFinite(claimInput.leaseMs)) {
        throw new ChecklistInputError({
          statusCode: 400,
          code: 'INVALID_CLAIM_LEASE',
          message: 'leaseMs 必须为有限数字',
        });
      }
      const flooredLeaseMs = Math.floor(claimInput.leaseMs);
      effectiveLeaseMs = Math.min(MAX_CLAIM_LEASE_MS, Math.max(MIN_CLAIM_LEASE_MS, flooredLeaseMs));
    }

    let normalizedNote: string | undefined;
    if (claimInput.note !== undefined) {
      if (typeof claimInput.note !== 'string') {
        throw new ChecklistInputError({
          statusCode: 400,
          code: 'INVALID_CLAIM_NOTE',
          message: 'note 必须为字符串',
        });
      }
      const trimmedNote = claimInput.note.trim();
      if (trimmedNote.length > MAX_CLAIM_NOTE_CHARS) {
        throw new ChecklistInputError({
          statusCode: 400,
          code: 'INVALID_CLAIM_NOTE',
          message: 'note 长度不能超过 200 个字符',
        });
      }
      if (trimmedNote.length > 0) {
        normalizedNote = trimmedNote;
      }
    }

    const itemIndex = this.checklistItems.findIndex((record) => record.id === claimInput.id);
    if (itemIndex < 0) return undefined;

    const currentItem = this.checklistItems[itemIndex];
    if (currentItem === undefined) return undefined;

    //G 人工硬锁守卫：标记了 only.human 或 仅人工 的任务严禁 AI 认领。
    if (hasHumanOnlyLockTag(currentItem.tags)) {
      throw new ChecklistInputError({
        statusCode: 403,
        code: 'HUMAN_ONLY_LOCKED',
        message: '该任务标记了人工硬锁，禁止 AI 认领',
      });
    }

    //G 防撞车互斥锁：若存在未过期占坑且归属他人，拒绝争抢并附带当前锁详情。
    const nowMs = Date.now();
    const activeClaim = getActiveChecklistClaim({ claim: currentItem.claim, nowMs });
    if (activeClaim !== undefined && activeClaim.agent !== normalizedAgent) {
      throw new ChecklistInputError({
        statusCode: 409,
        code: 'ITEM_ALREADY_CLAIMED',
        message: `该任务已被 ${activeClaim.agent} 认领占用`,
        claim: activeClaim,
      });
    }

    let nextClaimedAt = nowMs;
    let nextNote = normalizedNote;
    if (activeClaim !== undefined) {
      nextClaimedAt = activeClaim.claimedAt;
      if (claimInput.note === undefined) {
        nextNote = activeClaim.note;
      }
    }

    let nextClaim: ChecklistItemClaim = {
      agent: normalizedAgent,
      claimedAt: nextClaimedAt,
      leaseUntil: nowMs + effectiveLeaseMs,
    };
    if (nextNote !== undefined && nextNote.length > 0) {
      nextClaim = { ...nextClaim, note: nextNote };
    }

    const updatedItem: ChecklistItem = {
      ...currentItem,
      claim: nextClaim,
      updatedAt: nowMs,
    };
    const nextItemList = [...this.checklistItems];
    nextItemList[itemIndex] = updatedItem;
    this.checklistItems = nextItemList;
    this.persistItemsAtomic();
    this.broadcastChecklistEvent({ type: 'item.claimed', itemId: updatedItem.id });
    return cloneChecklistItem(updatedItem);
  }

  /**
   * 释放指定清单任务的占坑租约锁（可选校验锁主，并支持将标签 `status.ready` 切换为 `status.review`）。
   * @param releaseInput 释放锁参数对象（含目标任务 ID、可选 agent、force 与 markReview）。
   * @returns 释放锁后的清单项副本；目标不存在返回 undefined。
   */
  releaseItem(releaseInput: ReleaseChecklistItemInput): ChecklistItem | undefined {
    const itemIndex = this.checklistItems.findIndex((record) => record.id === releaseInput.id);
    if (itemIndex < 0) return undefined;

    const currentItem = this.checklistItems[itemIndex];
    if (currentItem === undefined) return undefined;

    const nowMs = Date.now();
    const activeClaim = getActiveChecklistClaim({ claim: currentItem.claim, nowMs });
    const normalizedAgent = releaseInput.agent?.trim() ?? '';
    if (activeClaim !== undefined && releaseInput.force !== true && normalizedAgent !== activeClaim.agent) {
      throw new ChecklistInputError({
        statusCode: 409,
        code: 'CLAIM_OWNER_MISMATCH',
        message: `当前占坑锁归属 ${activeClaim.agent}，非锁主释放须指定 force: true`,
        claim: activeClaim,
      });
    }

    let nextTags = [...currentItem.tags];
    if (releaseInput.markReview === true) {
      const remainingTags: string[] = [];
      for (const tagEntry of currentItem.tags) {
        if (tagEntry.trim().toLowerCase() === 'status.ready') {
          continue;
        }
        remainingTags.push(tagEntry);
      }
      remainingTags.push('status.review');
      nextTags = normalizeChecklistTags(remainingTags);
    }

    const { claim: previousClaim, ...itemWithoutClaim } = currentItem;
    void previousClaim;
    const updatedItem: ChecklistItem = {
      ...itemWithoutClaim,
      tags: nextTags,
      updatedAt: nowMs,
    };
    const nextItemList = [...this.checklistItems];
    nextItemList[itemIndex] = updatedItem;
    this.checklistItems = nextItemList;
    this.persistItemsAtomic();
    this.broadcastChecklistEvent({ type: 'item.released', itemId: updatedItem.id });
    return cloneChecklistItem(updatedItem);
  }

  /**
   * 在指定清单项中新增一个块（支持 `type`/`data` 多类型块及 `insertAfterBlockId` 中间插块）。
   * @param blockInput 新增块参数对象。
   * @returns 更新后的清单项与新建块；目标清单项不存在返回 undefined。
   */
  createBlock(blockInput: CreateChecklistBlockInput): ChecklistBlockMutationResult | undefined {
    const itemIndex = this.checklistItems.findIndex((record) => record.id === blockInput.itemId);
    if (itemIndex < 0) return undefined;

    const currentItem = this.checklistItems[itemIndex];
    if (currentItem === undefined) return undefined;

    const normalizedType = parseOptionalBlockTypeField(blockInput.type) ?? DEFAULT_BLOCK_TYPE;
    let normalizedTitle = parseOptionalBlockTitleField(blockInput.title);
    let normalizedData = parseOptionalBlockDataField(blockInput.data);
    if (normalizedType === KB_REF_BLOCK_TYPE) {
      normalizedData = normalizeKbRefBlockData({ rawData: normalizedData, fallbackTitle: normalizedTitle });
      if (
        (normalizedTitle === undefined || normalizedTitle.length === 0)
        && typeof normalizedData.title === 'string'
        && normalizedData.title.length > 0
      ) {
        normalizedTitle = normalizedData.title;
      }
    }
    const parsedViews = normalizeKbRefViewsIfPresent({
      views: parseOptionalBlockViewsField(blockInput.views),
      fallbackTitle: normalizedTitle,
    });
    const normalizedContentViews = normalizeCreatedBlockContentAndViews({
      rawContent: blockInput.content,
      rawViews: parsedViews,
    });
    const nowMs = Date.now();
    const existingBlockIds = new Set(currentItem.blocks.map((blockRecord) => blockRecord.id));
    const authorRole: ChecklistBlockAuthorRole = blockInput.authorRole ?? 'human';
    let createdBlock: ChecklistBlock = {
      id: generateChecklistBlockId(existingBlockIds),
      type: normalizedType,
      author: resolveBlockAuthorName({
        rawAuthor: blockInput.author,
        role: authorRole,
        fallbackHumanAuthor: blockInput.fallbackHumanAuthor,
      }),
      authorRole,
      content: normalizedContentViews.content,
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    if (normalizedTitle !== undefined && normalizedTitle.length > 0) {
      createdBlock = { ...createdBlock, title: normalizedTitle };
    }
    if (normalizedData !== undefined) {
      createdBlock = { ...createdBlock, data: normalizedData };
    }
    if (normalizedContentViews.views !== undefined) {
      createdBlock = { ...createdBlock, views: normalizedContentViews.views };
    }

    const nextBlocks = currentItem.blocks.map((blockRecord) => cloneChecklistBlock(blockRecord));
    const anchorBlockId = blockInput.insertAfterBlockId?.trim() ?? '';
    let inserted = false;
    if (anchorBlockId.length > 0) {
      const anchorIndex = nextBlocks.findIndex((blockRecord) => blockRecord.id === anchorBlockId);
      if (anchorIndex >= 0) {
        nextBlocks.splice(anchorIndex + 1, 0, createdBlock);
        inserted = true;
      }
    }
    if (!inserted) {
      nextBlocks.push(createdBlock);
    }

    const updatedItem: ChecklistItem = {
      ...currentItem,
      content: buildContentSummaryFromBlocks(nextBlocks),
      blocks: nextBlocks,
      updatedAt: nowMs,
    };
    const nextItemList = [...this.checklistItems];
    nextItemList[itemIndex] = updatedItem;
    this.checklistItems = nextItemList;
    this.persistItemsAtomic();
    this.broadcastChecklistEvent({ type: 'block.created', itemId: updatedItem.id });
    return {
      item: cloneChecklistItem(updatedItem),
      block: cloneChecklistBlock(createdBlock),
    };
  }

  /**
   * 局部更新指定清单项内的单个块类型、正文、结构化载荷、作者或角色并原子落盘。
   * @param updateInput 更新块参数对象。
   * @returns 更新结果；清单项或块不存在返回 `item_not_found` / `block_not_found`。
   */
  updateBlock(
    updateInput: UpdateChecklistBlockInput,
  ): ChecklistBlockMutationResult | 'item_not_found' | 'block_not_found' {
    const itemIndex = this.checklistItems.findIndex((record) => record.id === updateInput.itemId);
    if (itemIndex < 0) return 'item_not_found';

    const currentItem = this.checklistItems[itemIndex];
    if (currentItem === undefined) return 'item_not_found';

    const blockIndex = currentItem.blocks.findIndex((blockRecord) => blockRecord.id === updateInput.blockId);
    if (blockIndex < 0) return 'block_not_found';

    const currentBlock = currentItem.blocks[blockIndex];
    if (currentBlock === undefined) return 'block_not_found';

    let nextBlockType = currentBlock.type ?? DEFAULT_BLOCK_TYPE;
    if (updateInput.type !== undefined) {
      nextBlockType = parseOptionalBlockTypeField(updateInput.type) ?? DEFAULT_BLOCK_TYPE;
    }

    let nextBlockTitle: string | undefined = currentBlock.title;
    const parsedPatchTitle = parseOptionalBlockTitleField(updateInput.title);
    if (parsedPatchTitle !== undefined) {
      nextBlockTitle = undefined;
      if (parsedPatchTitle.length > 0) {
        nextBlockTitle = parsedPatchTitle;
      }
    }

    let nextBlockData: Record<string, unknown> | undefined;
    if (currentBlock.data !== undefined) {
      nextBlockData = cloneBlockData(currentBlock.data);
    }
    if (updateInput.data !== undefined) {
      nextBlockData = parseOptionalBlockDataField(updateInput.data);
    }
    const explicitClearTitle = parsedPatchTitle !== undefined && parsedPatchTitle.length === 0;
    if (nextBlockType === KB_REF_BLOCK_TYPE) {
      if (updateInput.data === undefined && parsedPatchTitle !== undefined && nextBlockData !== undefined) {
        if (parsedPatchTitle.length > 0) {
          nextBlockData = { ...nextBlockData, title: parsedPatchTitle };
        }
        if (explicitClearTitle) {
          const withoutTitle = { ...nextBlockData };
          delete withoutTitle.title;
          nextBlockData = withoutTitle;
        }
      }
      nextBlockData = normalizeKbRefBlockData({ rawData: nextBlockData, fallbackTitle: nextBlockTitle });
      if (
        !explicitClearTitle
        && (nextBlockTitle === undefined || nextBlockTitle.length === 0)
        && typeof nextBlockData.title === 'string'
        && nextBlockData.title.length > 0
      ) {
        nextBlockTitle = nextBlockData.title;
      }
    }

    let nextBlockViews: Record<string, unknown> | undefined;
    if (currentBlock.views !== undefined) {
      nextBlockViews = cloneBlockViews(currentBlock.views);
    }
    const parsedPatchViews = normalizeKbRefViewsIfPresent({
      views: parseOptionalBlockViewsField(updateInput.views),
      fallbackTitle: nextBlockTitle,
    });
    if (parsedPatchViews !== undefined) {
      if (nextBlockViews === undefined) {
        nextBlockViews = {};
      }
      for (const [viewKey, viewValue] of Object.entries(parsedPatchViews)) {
        if (viewValue === null) {
          delete nextBlockViews[viewKey];
          continue;
        }
        nextBlockViews[viewKey] = viewValue;
      }
    }

    const nowMs = Date.now();
    const nextRole: ChecklistBlockAuthorRole = updateInput.authorRole ?? currentBlock.authorRole;
    let nextAuthor = currentBlock.author;
    if (updateInput.author !== undefined) {
      nextAuthor = resolveBlockAuthorName({
        rawAuthor: updateInput.author,
        role: nextRole,
        fallbackHumanAuthor: updateInput.fallbackHumanAuthor,
      });
    }
    let nextBlockContent = currentBlock.content;
    if (updateInput.content !== undefined) {
      nextBlockContent = updateInput.content;
      if (nextBlockViews !== undefined && typeof nextBlockViews.markdown === 'string') {
        nextBlockViews.markdown = nextBlockContent;
      }
    }
    if (updateInput.content === undefined && parsedPatchViews !== undefined) {
      if (typeof parsedPatchViews.markdown === 'string') {
        nextBlockContent = parsedPatchViews.markdown;
      }
    }

    if (nextBlockViews !== undefined) {
      if (Object.keys(nextBlockViews).length === 0) {
        nextBlockViews = undefined;
      }
      if (nextBlockViews !== undefined && JSON.stringify(nextBlockViews).length > MAX_BLOCK_VIEWS_JSON_CHARS) {
        throw new ChecklistInputError({
          statusCode: 400,
          code: 'INVALID_BLOCK_VIEWS',
          message: '合并后块 views JSON 体积不能超过 2MB',
        });
      }
    }

    let updatedBlock: ChecklistBlock = {
      id: currentBlock.id,
      type: nextBlockType,
      author: nextAuthor,
      authorRole: nextRole,
      content: nextBlockContent,
      createdAt: currentBlock.createdAt,
      updatedAt: nowMs,
    };
    if (nextBlockTitle !== undefined) {
      updatedBlock = { ...updatedBlock, title: nextBlockTitle };
    }
    if (nextBlockData !== undefined) {
      updatedBlock = { ...updatedBlock, data: nextBlockData };
    }
    if (nextBlockViews !== undefined) {
      updatedBlock = { ...updatedBlock, views: nextBlockViews };
    }
    if (currentBlock.review !== undefined) {
      updatedBlock = { ...updatedBlock, review: cloneChecklistBlockReview(currentBlock.review) };
    }

    const nextBlocks = currentItem.blocks.map((blockRecord) => cloneChecklistBlock(blockRecord));
    nextBlocks[blockIndex] = updatedBlock;

    const updatedItem: ChecklistItem = {
      ...currentItem,
      content: buildContentSummaryFromBlocks(nextBlocks),
      blocks: nextBlocks,
      updatedAt: nowMs,
    };
    const nextItemList = [...this.checklistItems];
    nextItemList[itemIndex] = updatedItem;
    this.checklistItems = nextItemList;
    this.persistItemsAtomic();
    this.broadcastChecklistEvent({ type: 'block.updated', itemId: updatedItem.id });
    return {
      item: cloneChecklistItem(updatedItem),
      block: cloneChecklistBlock(updatedBlock),
    };
  }

  /**
   * 删除指定清单项内的单个块并原子落盘。
   * @param deleteInput 删除块参数对象。
   * @returns 删除结果；清单项或块不存在返回 `item_not_found` / `block_not_found`。
   */
  deleteBlock(
    deleteInput: DeleteChecklistBlockInput,
  ): ChecklistBlockDeleteResult | 'item_not_found' | 'block_not_found' {
    const itemIndex = this.checklistItems.findIndex((record) => record.id === deleteInput.itemId);
    if (itemIndex < 0) return 'item_not_found';

    const currentItem = this.checklistItems[itemIndex];
    if (currentItem === undefined) return 'item_not_found';

    const blockIndex = currentItem.blocks.findIndex((blockRecord) => blockRecord.id === deleteInput.blockId);
    if (blockIndex < 0) return 'block_not_found';

    const nextBlocks = currentItem.blocks
      .filter((blockRecord) => blockRecord.id !== deleteInput.blockId)
      .map((blockRecord) => cloneChecklistBlock(blockRecord));
    const nowMs = Date.now();
    const updatedItem: ChecklistItem = {
      ...currentItem,
      content: buildContentSummaryFromBlocks(nextBlocks),
      blocks: nextBlocks,
      updatedAt: nowMs,
    };
    const nextItemList = [...this.checklistItems];
    nextItemList[itemIndex] = updatedItem;
    this.checklistItems = nextItemList;
    this.persistItemsAtomic();
    this.broadcastChecklistEvent({ type: 'block.deleted', itemId: updatedItem.id });
    return {
      item: cloneChecklistItem(updatedItem),
      deletedBlockId: deleteInput.blockId,
    };
  }

  /**
   * 为指定块写入管理员审核标注；当状态为 `changes_requested` 时自动切换任务标签并递增修订号以唤醒监听 AI。
   * @param reviewInput 块审核入参对象。
   * @returns 更新后的清单项与目标块；不存在时返回 `item_not_found` / `block_not_found`。
   */
  reviewBlock(
    reviewInput: ReviewChecklistBlockInput,
  ): ChecklistBlockMutationResult | 'item_not_found' | 'block_not_found' {
    const itemIndex = this.checklistItems.findIndex((record) => record.id === reviewInput.itemId);
    if (itemIndex < 0) return 'item_not_found';

    const currentItem = this.checklistItems[itemIndex];
    if (currentItem === undefined) return 'item_not_found';

    const blockIndex = currentItem.blocks.findIndex((blockRecord) => blockRecord.id === reviewInput.blockId);
    if (blockIndex < 0) return 'block_not_found';

    const currentBlock = currentItem.blocks[blockIndex];
    if (currentBlock === undefined) return 'block_not_found';

    if (
      reviewInput.status !== 'approved'
      && reviewInput.status !== 'changes_requested'
      && reviewInput.status !== 'commented'
    ) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_REVIEW_STATUS',
        message: '审核 status 必须为 approved、changes_requested 或 commented',
      });
    }

    let normalizedNote: string | undefined;
    if (reviewInput.note !== undefined) {
      const trimmedNote = reviewInput.note.trim();
      if (trimmedNote.length > MAX_BLOCK_REVIEW_NOTE_CHARS) {
        throw new ChecklistInputError({
          statusCode: 400,
          code: 'INVALID_REVIEW_NOTE',
          message: '审核批注 note 长度不能超过 500 个字符',
        });
      }
      if (trimmedNote.length > 0) {
        normalizedNote = trimmedNote;
      }
    }

    const reviewerName = resolveBlockAuthorName({
      rawAuthor: reviewInput.reviewer,
      role: 'human',
      fallbackHumanAuthor: reviewInput.fallbackReviewer,
    });
    const nowMs = Date.now();
    let blockReview: ChecklistBlockReview = {
      status: reviewInput.status,
      reviewer: reviewerName,
      reviewedAt: nowMs,
    };
    if (normalizedNote !== undefined) {
      blockReview = { ...blockReview, note: normalizedNote };
    }

    const reviewedBlock: ChecklistBlock = {
      ...cloneChecklistBlock(currentBlock),
      review: blockReview,
      updatedAt: nowMs,
    };
    const nextBlocks = currentItem.blocks.map((blockRecord) => cloneChecklistBlock(blockRecord));
    nextBlocks[blockIndex] = reviewedBlock;

    let nextTags = [...currentItem.tags];
    if (reviewInput.status === 'changes_requested') {
      const filteredTags: string[] = [];
      const lowerTagSet = new Set<string>();
      for (const existingTag of currentItem.tags) {
        const lowerTag = existingTag.trim().replace(/^#+/u, '').trim().toLowerCase();
        if (lowerTag === 'status.review') {
          continue;
        }
        filteredTags.push(existingTag);
        if (lowerTag.length > 0) {
          lowerTagSet.add(lowerTag);
        }
      }
      const requiredTags = ['status.changes', 'status.ready'];
      const trimmedBlockAuthor = currentBlock.author.trim();
      if (trimmedBlockAuthor.length > 0) {
        requiredTags.push(`ai.${trimmedBlockAuthor.toLowerCase()}`);
      }
      for (const requiredTag of requiredTags) {
        if (!lowerTagSet.has(requiredTag)) {
          filteredTags.push(requiredTag);
          lowerTagSet.add(requiredTag);
        }
      }
      nextTags = normalizeChecklistTags(filteredTags);
    }

    const updatedItem: ChecklistItem = {
      ...currentItem,
      tags: nextTags,
      blocks: nextBlocks,
      updatedAt: nowMs,
    };
    const nextItemList = [...this.checklistItems];
    nextItemList[itemIndex] = updatedItem;
    this.checklistItems = nextItemList;
    this.persistItemsAtomic();
    this.broadcastChecklistEvent({ type: 'block.reviewed', itemId: updatedItem.id });
    return {
      item: cloneChecklistItem(updatedItem),
      block: cloneChecklistBlock(reviewedBlock),
    };
  }

  /**
   * 汇总并返回当前全部绑定决策卡片的 CTList 条目列表（默认待拍板置顶，再按更新时间倒序）。
   * @param listInput 可选状态过滤条件与受限子树可见节点集合。
   * @returns 排序后的决策卡片数组及待拍板/已拍板计数。
   */
  listDecisions(
    listInput: ListDecisionsInput & { readonly allowedIds?: ReadonlySet<string> } = {},
  ): ListDecisionsResult {
    const filterStatus = listInput.status ?? 'all';
    let pendingCount = 0;
    let resolvedCount = 0;
    const collectedCards: DecisionCardRecord[] = [];

    for (const itemRecord of this.checklistItems) {
      if (itemRecord.decision === undefined) {
        continue;
      }
      if (listInput.allowedIds !== undefined && !listInput.allowedIds.has(itemRecord.id)) {
        continue;
      }
      const cardRecord = toDecisionCardRecord({
        item: itemRecord,
        allowedIds: listInput.allowedIds,
      });
      if (cardRecord === undefined) {
        continue;
      }
      if (cardRecord.decision.status === 'pending') {
        pendingCount += 1;
      }
      if (cardRecord.decision.status === 'resolved') {
        resolvedCount += 1;
      }
      if (filterStatus === 'pending' && cardRecord.decision.status !== 'pending') {
        continue;
      }
      if (filterStatus === 'resolved' && cardRecord.decision.status !== 'resolved') {
        continue;
      }
      collectedCards.push(cardRecord);
    }

    collectedCards.sort((leftCard, rightCard) => {
      let leftRank = 1;
      if (leftCard.decision.status === 'pending') {
        leftRank = 0;
      }
      let rightRank = 1;
      if (rightCard.decision.status === 'pending') {
        rightRank = 0;
      }
      if (leftRank !== rightRank) return leftRank - rightRank;

      if (rightCard.updatedAt !== leftCard.updatedAt) {
        return rightCard.updatedAt - leftCard.updatedAt;
      }
      return leftCard.id.localeCompare(rightCard.id);
    });

    return {
      decisions: collectedCards,
      pendingCount,
      resolvedCount,
    };
  }

  /**
   * 按卡片 ID（即绑定 CTList 项 ID）查询单张统一决策卡片详情。
   * @param getInput 包含卡片 ID 与可选授权节点集合的参数对象。
   * @returns 扁平决策卡片记录；不存在或未绑定决策时返回 undefined。
   */
  getDecisionById(getInput: {
    readonly id: string;                          /** 目标决策卡片（即清单项）ID */
    readonly allowedIds?: ReadonlySet<string>;    /** 可选受限子树允许节点集合 */
  }): DecisionCardRecord | undefined {
    const matchedItem = this.getItemById(getInput.id);
    if (matchedItem === undefined) return undefined;

    return toDecisionCardRecord({
      item: matchedItem,
      allowedIds: getInput.allowedIds,
    });
  }

  /**
   * 创建或绑定一张 CTList 统一决策卡片，落盘 `items.json`、广播 `ctlist/decision-created` 事件并异步通知 `/shell/notify`。
   * @param createInput 统一决策卡片创建参数对象（遵循 `#783`）。
   * @returns 新建或绑定决策后的清单项、卡片视图及桌面通知投递摘要。
   */
  async createDecision(createInput: CreateDecisionInput): Promise<CreateDecisionResult> {
    if (typeof createInput.summary !== 'string') {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_DECISION_SUMMARY',
        message: 'summary 必须为非空字符串',
      });
    }
    const cleanSummary = createInput.summary.trim();
    if (cleanSummary.length === 0 || cleanSummary.length > MAX_DECISION_SUMMARY_CHARS) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_DECISION_SUMMARY',
        message: `summary 必须为 1~${String(MAX_DECISION_SUMMARY_CHARS)} 字符非空字符串`,
      });
    }

    const parsedOptions = parseDecisionOptionsInput(createInput.options);

    let cleanRequestedBy: string | undefined;
    if (createInput.requestedBy !== undefined) {
      if (typeof createInput.requestedBy !== 'string') {
        throw new ChecklistInputError({
          statusCode: 400,
          code: 'INVALID_REQUESTED_BY',
          message: 'requestedBy 必须为字符串',
        });
      }
      const trimmedRequester = createInput.requestedBy.trim();
      if (trimmedRequester.length > MAX_DECISION_REQUESTER_CHARS) {
        throw new ChecklistInputError({
          statusCode: 400,
          code: 'INVALID_REQUESTED_BY',
          message: `requestedBy 长度不能超过 ${String(MAX_DECISION_REQUESTER_CHARS)} 字符`,
        });
      }
      if (trimmedRequester.length > 0) {
        cleanRequestedBy = trimmedRequester;
      }
    }

    let cleanNotifyUrl: string | undefined;
    if (createInput.notifyUrl !== undefined) {
      if (typeof createInput.notifyUrl !== 'string') {
        throw new ChecklistInputError({
          statusCode: 400,
          code: 'INVALID_NOTIFY_URL',
          message: 'notifyUrl 必须为字符串',
        });
      }
      const trimmedUrl = createInput.notifyUrl.trim();
      if (trimmedUrl.length > 0) {
        if (/[\r\n\0]/u.test(trimmedUrl) || !SAFE_DECISION_NOTIFY_URL_RE.test(trimmedUrl)) {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_NOTIFY_URL',
            message: 'notifyUrl 仅允许 http:// 或 https:// 协议且禁止换行或空字节',
          });
        }
        cleanNotifyUrl = sanitizeNotifyField(trimmedUrl, 512);
      }
    }

    let nowMs = Date.now();
    if (nowMs <= this.lastCreatedTimestampMs) {
      nowMs = this.lastCreatedTimestampMs + 1;
    }
    this.lastCreatedTimestampMs = nowMs;

    let decisionPayload: ChecklistItemDecision = {
      status: 'pending',
      summary: cleanSummary,
      options: parsedOptions,
      createdAt: nowMs,
    };
    if (cleanRequestedBy !== undefined) {
      decisionPayload = { ...decisionPayload, requestedBy: cleanRequestedBy };
    }

    let savedItem: ChecklistItem;
    const targetItemId = (createInput.itemId ?? '').trim();

    if (targetItemId.length > 0) {
      const targetIndex = this.checklistItems.findIndex((record) => record.id === targetItemId);
      if (targetIndex < 0) {
        throw new ChecklistInputError({
          statusCode: 404,
          code: 'ITEM_NOT_FOUND',
          message: `目标清单项不存在：${targetItemId}`,
        });
      }
      const currentRecord = this.checklistItems[targetIndex];
      if (currentRecord === undefined) {
        throw new ChecklistInputError({
          statusCode: 404,
          code: 'ITEM_NOT_FOUND',
          message: `目标清单项不存在：${targetItemId}`,
        });
      }

      const filteredTags = currentRecord.tags.filter((tagEntry) => tagEntry.toLowerCase() !== 'decision.resolved');
      const nextTags = normalizeChecklistTags([...filteredTags, 'decision.pending']);
      let nextTitle = currentRecord.title;
      if (typeof createInput.title === 'string' && createInput.title.trim().length > 0) {
        nextTitle = createInput.title.trim();
      }
      const updatedRecord: ChecklistItem = {
        ...currentRecord,
        title: nextTitle,
        tags: nextTags,
        decision: decisionPayload,
        updatedAt: nowMs,
      };
      const nextList = [...this.checklistItems];
      nextList[targetIndex] = updatedRecord;
      this.checklistItems = nextList;
      this.persistItemsAtomic();
      savedItem = cloneChecklistItem(updatedRecord);
    }

    if (targetItemId.length === 0) {
      let resolvedTitle = '';
      if (typeof createInput.title === 'string') {
        resolvedTitle = createInput.title.trim();
      }
      if (resolvedTitle.length === 0) {
        const firstLine = cleanSummary.split(/\r?\n/u)[0] ?? cleanSummary;
        resolvedTitle = Array.from(firstLine.trim()).slice(0, 48).join('');
      }

      const existingIds = new Set(this.checklistItems.map((record) => record.id));
      let normalizedParentId: string | null = null;
      if (typeof createInput.parentId === 'string') {
        const trimmedParentId = createInput.parentId.trim();
        if (trimmedParentId.length > 0) {
          if (!existingIds.has(trimmedParentId)) {
            throw new ChecklistInputError({
              statusCode: 400,
              code: 'PARENT_NOT_FOUND',
              message: `父任务不存在：${trimmedParentId}`,
            });
          }
          normalizedParentId = trimmedParentId;
        }
      }

      let authorLabel = LEGACY_BLOCK_AUTHOR;
      let authorRole: ChecklistBlockAuthorRole = 'ai';
      if (cleanRequestedBy !== undefined) {
        authorLabel = cleanRequestedBy;
        authorRole = 'ai';
      }
      const initialBlock: ChecklistBlock = {
        id: generateChecklistBlockId(new Set()),
        type: DEFAULT_BLOCK_TYPE,
        title: '待拍板决策摘要',
        author: authorLabel,
        authorRole,
        content: cleanSummary,
        createdAt: nowMs,
        updatedAt: nowMs,
      };
      const mergedTags = normalizeChecklistTags([...(createInput.tags ?? []), 'decision.pending']);
      const createdRecord: ChecklistItem = {
        id: generateChecklistId({ existingIdSet: existingIds, timestampMs: nowMs }),
        parentId: normalizedParentId,
        title: resolvedTitle,
        content: cleanSummary,
        tags: mergedTags,
        done: false,
        blocks: [initialBlock],
        decision: decisionPayload,
        createdAt: nowMs,
        updatedAt: nowMs,
      };
      this.checklistItems = [createdRecord, ...this.checklistItems];
      this.persistItemsAtomic();
      savedItem = cloneChecklistItem(createdRecord);
    }

    const cardRecord = toDecisionCardRecord({ item: savedItem! });
    this.broadcastChecklistEvent({ type: 'decision.created', itemId: savedItem!.id });
    if (cardRecord !== undefined) {
      this.ctx.emit('ctlist/decision-created', { itemId: savedItem!.id, decision: cardRecord });
    }

    const notifyOutcome = await this.notifyShellDecisionCreated({
      card: cardRecord!,
      notifyUrl: cleanNotifyUrl,
    });

    let createResult: CreateDecisionResult = {
      item: savedItem!,
      decision: cardRecord!,
      notified: notifyOutcome.delivered,
    };
    if (notifyOutcome.reason !== undefined) {
      createResult = { ...createResult, notifyReason: notifyOutcome.reason };
    }
    return createResult;
  }

  /**
   * 管理员提交决策拍板定案：写入 `decision.status='resolved'`、追加 CTList 拍板留痕块、
   * 并在存在 `requestedBy` 且 `ctx.get('relay')` 可用时派发单向唤醒通知。
   * @param resolveInput 拍板参数对象（遵循 `#783`）。
   * @returns 拍板定案结果与留痕块；卡片不存在返回 undefined。
   */
  async resolveDecision(resolveInput: ResolveDecisionInput): Promise<ResolveDecisionResult | undefined> {
    const cleanCardId = resolveInput.id.trim();
    if (cleanCardId.length === 0) return undefined;

    if (typeof resolveInput.selectedOption !== 'string' || resolveInput.selectedOption.trim().length === 0) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_DECISION_OPTION',
        message: 'selectedOption 必须为非空字符串',
      });
    }
    const targetOptionKey = resolveInput.selectedOption.trim();

    let cleanNote: string | undefined;
    if (resolveInput.note !== undefined) {
      if (typeof resolveInput.note !== 'string') {
        throw new ChecklistInputError({
          statusCode: 400,
          code: 'INVALID_DECISION_NOTE',
          message: 'note 必须为字符串',
        });
      }
      const trimmedNote = resolveInput.note.trim();
      if (trimmedNote.length > MAX_DECISION_NOTE_CHARS) {
        throw new ChecklistInputError({
          statusCode: 400,
          code: 'INVALID_DECISION_NOTE',
          message: `note 长度不能超过 ${String(MAX_DECISION_NOTE_CHARS)} 字符`,
        });
      }
      if (trimmedNote.length > 0) {
        cleanNote = trimmedNote;
      }
    }

    const itemIndex = this.checklistItems.findIndex((record) => record.id === cleanCardId);
    if (itemIndex < 0) return undefined;

    const currentItem = this.checklistItems[itemIndex];
    if (currentItem === undefined || currentItem.decision === undefined) return undefined;

    if (currentItem.decision.status === 'resolved') {
      throw new ChecklistInputError({
        statusCode: 409,
        code: 'DECISION_ALREADY_RESOLVED',
        message: '该决策卡已拍板定案，请勿重复提交',
      });
    }

    const matchedOption = currentItem.decision.options.find((opt) => opt.key === targetOptionKey);
    if (matchedOption === undefined) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_DECISION_OPTION',
        message: `无效的方案选项 key：${targetOptionKey}`,
      });
    }

    const nowMs = Date.now();
    let resolvedByName = '管理员';
    if (typeof resolveInput.resolvedBy === 'string' && resolveInput.resolvedBy.trim().length > 0) {
      resolvedByName = resolveInput.resolvedBy.trim().slice(0, 64);
    }

    let resolvedDecision: ChecklistItemDecision = {
      ...cloneChecklistDecision(currentItem.decision),
      status: 'resolved',
      selectedOption: matchedOption.key,
      resolvedAt: nowMs,
      resolvedBy: resolvedByName,
    };
    if (cleanNote !== undefined) {
      resolvedDecision = { ...resolvedDecision, note: cleanNote };
    }

    const mdLines: string[] = [
      `- **拍板结论**：**${matchedOption.label}**（\`${matchedOption.key}\`）`,
      `- **拍板人**：${resolvedByName}`,
      `- **拍板时间**：${new Date(nowMs).toISOString()}`,
    ];
    if (cleanNote !== undefined) {
      mdLines.push(`- **补充意见**：${cleanNote}`);
    }
    if (resolvedDecision.requestedBy !== undefined && resolvedDecision.requestedBy.length > 0) {
      mdLines.push(`- **唤醒目标**：\`${resolvedDecision.requestedBy}\``);
    }

    const existingBlockIds = new Set(currentItem.blocks.map((blockRecord) => blockRecord.id));
    const auditBlock: ChecklistBlock = {
      id: generateChecklistBlockId(existingBlockIds),
      type: DEFAULT_BLOCK_TYPE,
      title: '管理员决策拍板',
      author: resolvedByName,
      authorRole: 'human',
      content: mdLines.join('\n'),
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    const nextBlocks = [...currentItem.blocks.map((blockRecord) => cloneChecklistBlock(blockRecord)), auditBlock];
    const filteredTags = currentItem.tags.filter((tagEntry) => tagEntry.toLowerCase() !== 'decision.pending');
    const nextTags = normalizeChecklistTags([...filteredTags, 'decision.resolved']);

    const updatedItem: ChecklistItem = {
      ...currentItem,
      tags: nextTags,
      content: buildContentSummaryFromBlocks(nextBlocks),
      blocks: nextBlocks,
      decision: resolvedDecision,
      updatedAt: nowMs,
    };
    const nextList = [...this.checklistItems];
    nextList[itemIndex] = updatedItem;
    this.checklistItems = nextList;
    this.persistItemsAtomic();

    const clonedItem = cloneChecklistItem(updatedItem);
    const cardRecord = toDecisionCardRecord({ item: clonedItem })!;

    let relayDispatched = false;
    let relayMessageId: number | undefined;
    const requestedBy = resolvedDecision.requestedBy;
    const relaySvc = this.getOptionalRelayService();
    if (requestedBy !== undefined && requestedBy.length > 0 && relaySvc !== undefined) {
      try {
        const targetInfo = await this.resolveExternalAiTarget({
          rawTarget: requestedBy,
          relaySvc,
        });
        const noteText = cleanNote ?? '无补充说明';
        const wakeText = [
          `[决策拍板回执] 管理员已拍板「${updatedItem.title}」（CTList #${updatedItem.id}）`,
          `最终选择：${matchedOption.label} (${matchedOption.key})`,
          `补充意见：${noteText}`,
          '请根据上述拍板结果继续执行后续工作，并将进度写回 CTList 任务块。',
        ].join('\n');
        const relayRecord = await relaySvc.enqueueInbound({
          toWorker: targetInfo.workerId,
          fromWorker: 'boss_decision',
          taskId: updatedItem.id,
          text: wakeText,
        });
        relayDispatched = true;
        relayMessageId = relayRecord.id;
      } catch {
        relayDispatched = false;
      }
    }

    this.broadcastChecklistEvent({ type: 'decision.resolved', itemId: updatedItem.id });
    this.ctx.emit('ctlist/decision-resolved', {
      itemId: updatedItem.id,
      decision: cardRecord,
      relayDispatched,
    });

    let resolveResult: ResolveDecisionResult = {
      item: clonedItem,
      decision: cardRecord,
      block: cloneChecklistBlock(auditBlock),
      relayDispatched,
    };
    if (relayMessageId !== undefined) {
      resolveResult = { ...resolveResult, relayMessageId };
    }
    return resolveResult;
  }

  /**
   * 将指定 CTList 任务或其块内 `@agr` / `@@外部AI` 派单投递至 `ctx.relay` 队列，并回写派单回执块留痕。
   * @param dispatchInput 派单目标、指令正文与可选锚点块参数对象（遵循 `#783`）。
   * @returns 写入回执块后的清单项、回执块与投递明细；目标任务不存在返回 undefined。
   */
  async dispatchItemToExternalAi(
    dispatchInput: DispatchChecklistItemInput,
  ): Promise<DispatchChecklistItemResult | undefined> {
    const cleanItemId = dispatchInput.itemId.trim();
    const initialIndex = this.checklistItems.findIndex((record) => record.id === cleanItemId);
    if (initialIndex < 0) return undefined;

    const initialItem = this.checklistItems[initialIndex];
    if (initialItem === undefined) return undefined;

    let cleanMessage = '';
    if (dispatchInput.message !== undefined) {
      if (typeof dispatchInput.message !== 'string') {
        throw new ChecklistInputError({
          statusCode: 400,
          code: 'INVALID_DISPATCH_MESSAGE',
          message: 'message 必须为字符串',
        });
      }
      cleanMessage = dispatchInput.message.trim().slice(0, MAX_DISPATCH_MESSAGE_CHARS);
    }

    let rawTarget = (dispatchInput.target ?? '').trim();
    if (rawTarget.length === 0 && cleanMessage.length > 0) {
      const detected = extractBlockExternalMentions(cleanMessage);
      rawTarget = detected[0] ?? '';
    }
    if (rawTarget.length === 0 && initialItem.content.trim().length > 0) {
      const detected = extractBlockExternalMentions(initialItem.content);
      rawTarget = detected[0] ?? '';
    }
    if (rawTarget.length === 0) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_DISPATCH_TARGET',
        message: '请指定派单目标（如 @worker-id 或已注册的外部协作节点）',
      });
    }

    const relaySvc = this.getOptionalRelayService();
    if (relaySvc === undefined) {
      throw new ChecklistInputError({
        statusCode: 503,
        code: 'RELAY_UNAVAILABLE',
        message: '外部 AI 中继服务 relay 未启用，无法执行派单投递',
      });
    }

    const targetInfo = await this.resolveExternalAiTarget({
      rawTarget,
      relaySvc,
    });

    let effectiveInstruction = cleanMessage;
    if (effectiveInstruction.length === 0) {
      effectiveInstruction = initialItem.content.trim();
    }
    if (effectiveInstruction.length === 0) {
      effectiveInstruction = `请处理 CTList 任务「${initialItem.title}」`;
    }

    const senderLabel = (dispatchInput.author ?? '').trim() || 'ctlist';
    let fromWorker = 'ctlist';
    if (VALID_DISPATCH_WORKER_ID_RE.test(senderLabel)) {
      fromWorker = senderLabel;
    }

    const dispatchText = [
      `[CTList 任务派单] #${initialItem.id}「${initialItem.title}」`,
      `发起方：${senderLabel}`,
      `指派对象：${targetInfo.displayName} (${targetInfo.workerId})`,
      '',
      effectiveInstruction,
    ].join('\n');

    const relayRecord = await relaySvc.enqueueInbound({
      toWorker: targetInfo.workerId,
      fromWorker,
      taskId: initialItem.id,
      text: dispatchText,
    });

    //M 异步入队完成后重新按 ID 定位条目，确保与并发落盘状态保持一致。
    const latestIndex = this.checklistItems.findIndex((record) => record.id === cleanItemId);
    if (latestIndex < 0) return undefined;

    const latestItem = this.checklistItems[latestIndex];
    if (latestItem === undefined) return undefined;

    const nowMs = Date.now();
    const existingBlockIds = new Set(latestItem.blocks.map((blockRecord) => blockRecord.id));
    const instructionPreview = Array.from(effectiveInstruction.replace(/\s+/gu, ' ').trim())
      .slice(0, 120)
      .join('');
    const receiptMarkdown = [
      `- **已派单给**：**${targetInfo.displayName}**（\`${targetInfo.workerId}\`）`,
      `- **Relay 消息 ID**：\`#${String(relayRecord.id)}\``,
      `- **派单时间**：${new Date(nowMs).toISOString()}`,
      `- **派单摘要**：${instructionPreview}`,
    ].join('\n');

    const receiptBlock: ChecklistBlock = {
      id: generateChecklistBlockId(existingBlockIds),
      type: DEFAULT_BLOCK_TYPE,
      title: `派单回执 · ${targetInfo.displayName}`,
      author: DISPATCH_RECEIPT_AUTHOR,
      authorRole: 'ai',
      content: receiptMarkdown,
      createdAt: nowMs,
      updatedAt: nowMs,
    };

    const nextBlocks = latestItem.blocks.map((blockRecord) => cloneChecklistBlock(blockRecord));
    const anchorBlockId = (dispatchInput.blockId ?? '').trim();
    let inserted = false;
    if (anchorBlockId.length > 0) {
      const anchorIndex = nextBlocks.findIndex((blockRecord) => blockRecord.id === anchorBlockId);
      if (anchorIndex >= 0) {
        nextBlocks.splice(anchorIndex + 1, 0, receiptBlock);
        inserted = true;
      }
    }
    if (!inserted) {
      nextBlocks.push(receiptBlock);
    }

    const updatedItem: ChecklistItem = {
      ...latestItem,
      content: buildContentSummaryFromBlocks(nextBlocks),
      blocks: nextBlocks,
      updatedAt: nowMs,
    };
    const nextList = [...this.checklistItems];
    nextList[latestIndex] = updatedItem;
    this.checklistItems = nextList;
    this.persistItemsAtomic();

    const dispatchedOutcome: DispatchedTargetOutcome = {
      workerId: targetInfo.workerId,
      displayName: targetInfo.displayName,
      relayMessageId: relayRecord.id,
    };
    this.broadcastChecklistEvent({ type: 'item.dispatched', itemId: updatedItem.id });
    this.ctx.emit('ctlist/item-dispatched', {
      itemId: updatedItem.id,
      workerId: dispatchedOutcome.workerId,
      displayName: dispatchedOutcome.displayName,
      relayMessageId: dispatchedOutcome.relayMessageId,
    });

    return {
      item: cloneChecklistItem(updatedItem),
      block: cloneChecklistBlock(receiptBlock),
      dispatched: dispatchedOutcome,
    };
  }

  /**
   * 尝试检测人类写入/更新的块正文中是否包含 `@agr` / `@@外部AI` 点名指令；
   * 若存在且 Relay 已挂载且签名未重复投递，则自动派单并写入回执块（Relay 未加载时静默跳过）。
   * @param autoSpec 包含任务 ID、已落盘块与可选禁用开关的参数对象。
   * @returns 本次实际触发并成功的派单回执列表。
   */
  private async tryAutoDispatchMentionsForBlock(autoSpec: {
    readonly itemId: string;            /** 所属 CTList 任务 ID */
    readonly block: ChecklistBlock;     /** 已落盘的目标块快照 */
    readonly autoDispatch?: boolean;    /** 显式传 false 时跳过自动派单 */
  }): Promise<DispatchedTargetOutcome[]> {
    if (autoSpec.autoDispatch === false) return [];
    if (autoSpec.block.authorRole !== 'human') return [];
    if (autoSpec.block.author === DISPATCH_RECEIPT_AUTHOR) return [];

    const relaySvc = this.getOptionalRelayService();
    if (relaySvc === undefined) return [];

    const mentions = extractBlockExternalMentions(autoSpec.block.content);
    if (mentions.length === 0) return [];

    const normalizedContentSig = crypto
      .createHash('sha256')
      .update(autoSpec.block.content.trim(), 'utf8')
      .digest('hex');

    const outcomes: DispatchedTargetOutcome[] = [];
    for (const rawMention of mentions) {
      let resolvedTarget: { readonly workerId: string; readonly displayName: string };
      try {
        resolvedTarget = await this.resolveExternalAiTarget({
          rawTarget: rawMention,
          relaySvc,
        });
      } catch {
        continue;
      }

      const sigKey = `${autoSpec.itemId}:${autoSpec.block.id}:${resolvedTarget.workerId}`;
      if (this.dispatchedBlockSignatures.get(sigKey) === normalizedContentSig) {
        continue;
      }
      this.dispatchedBlockSignatures.set(sigKey, normalizedContentSig);

      try {
        const dispatchOutcome = await this.dispatchItemToExternalAi({
          itemId: autoSpec.itemId,
          target: resolvedTarget.workerId,
          message: autoSpec.block.content,
          blockId: autoSpec.block.id,
          author: autoSpec.block.author,
          authorRole: autoSpec.block.authorRole,
        });
        if (dispatchOutcome !== undefined) {
          outcomes.push(dispatchOutcome.dispatched);
        }
      } catch {
        this.dispatchedBlockSignatures.delete(sigKey);
      }
    }
    return outcomes;
  }

  /**
   * 按需安全获取可选挂载的 `relay` 服务（严禁静态强依赖以防插件 DAG 成环）。
   * @returns Relay 服务实例或 undefined。
   */
  private getOptionalRelayService(): relayPlugin.RelayService | undefined {
    return this.ctx.get('relay');
  }

  /**
   * 解析外部 AI 派单目标（支持通用别名、已注册 workerId / displayName 及 `@worker-id` 标识）。
   * @param targetSpec 包含原始目标标识与可选 Relay 服务实例的参数对象。
   * @returns 归一化后的 Relay `workerId` 与展示名称。
   */
  private async resolveExternalAiTarget(targetSpec: {
    readonly rawTarget: string;                      /** 原始输入或提及标识 */
    readonly relaySvc?: relayPlugin.RelayService;    /** 可选已就绪的 Relay 服务实例 */
  }): Promise<{ readonly workerId: string; readonly displayName: string }> {
    const cleaned = targetSpec.rawTarget.trim().replace(/^@+/u, '').trim();
    if (cleaned.length === 0 || cleaned.length > MAX_DISPATCH_TARGET_CHARS) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_DISPATCH_TARGET',
        message: `派单目标必须为 1~${String(MAX_DISPATCH_TARGET_CHARS)} 字符非空标识`,
      });
    }

    const lowerTarget = cleaned.toLowerCase();
    const aliasMatch = DISPATCH_MENTION_ALIASES[lowerTarget];

    if (targetSpec.relaySvc !== undefined) {
      const configuredHelper = targetSpec.relaySvc.resolveConfiguredHelper(cleaned);
      if (configuredHelper !== undefined) return configuredHelper;

      try {
        const workers = await targetSpec.relaySvc.listWorkers({ autoSweep: false });
        for (const worker of workers) {
          const workerIdLower = worker.workerId.toLowerCase();
          const workerNameLower = worker.displayName.trim().toLowerCase();
          const matchesDirect = workerIdLower === lowerTarget || workerNameLower === lowerTarget;
          const matchesAlias = aliasMatch !== undefined && workerIdLower === aliasMatch.workerId.toLowerCase();
          if (matchesDirect || matchesAlias) {
            let displayName = worker.workerId;
            if (worker.displayName.trim().length > 0) {
              displayName = worker.displayName.trim();
            }
            if (aliasMatch !== undefined && worker.displayName.trim().length === 0) {
              displayName = aliasMatch.displayName;
            }
            return { workerId: worker.workerId, displayName };
          }
        }
      } catch {
        //G 查询在线 worker 列表异常时降级到内置别名与合法 workerId 直投。
      }
    }

    if (aliasMatch !== undefined) return aliasMatch;

    if (!VALID_DISPATCH_WORKER_ID_RE.test(cleaned)) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_DISPATCH_TARGET',
        message: `派单目标包含不支持的字符：${cleaned}`,
      });
    }
    return { workerId: cleaned, displayName: cleaned };
  }

  /**
   * 异步 best-effort 向本机桌面托盘控制接口 `/shell/notify` 推送待拍板提醒（失败静默降级，绝不阻塞主流程）。
   * @param notifySpec 决策卡片摘要与可选跳转链接覆盖参数对象。
   * @returns 投递成功标记及未送达时的原因编码。
   */
  private async notifyShellDecisionCreated(notifySpec: {
    readonly card: DecisionCardRecord;    /** 新建决策卡片 */
    readonly notifyUrl?: string;          /** 可选自定义通知链接 */
  }): Promise<{ readonly delivered: boolean; readonly reason?: string }> {
    const title = sanitizeNotifyField(`【待拍板】${notifySpec.card.title}`, 120);
    let bodyPrefix = '';
    if (notifySpec.card.decision.requestedBy !== undefined && notifySpec.card.decision.requestedBy.length > 0) {
      bodyPrefix = `${notifySpec.card.decision.requestedBy} 请求拍板 · `;
    }
    const body = sanitizeNotifyField(`${bodyPrefix}${notifySpec.card.decision.summary}`, 500);

    let targetUrl = notifySpec.notifyUrl;
    if (targetUrl === undefined || targetUrl.length === 0) {
      const serverPort = resolveConfiguredPort({
        rawConfig: this.ctx.resources.config.raw,
        section: 'server',
        key: 'port',
        defaultPort: DEFAULT_LOCAL_SERVER_PORT,
      });
      targetUrl = sanitizeNotifyField(
        `http://127.0.0.1:${String(serverPort)}/decisions?id=${encodeURIComponent(notifySpec.card.id)}`,
        512,
      );
    }

    const notifyDesktopFn: notifyPlugin.DesktopNotifyFn | undefined = this.ctx.get('notifyDesktop');
    if (typeof notifyDesktopFn === 'function') {
      try {
        const result = await notifyDesktopFn({ title, body, url: targetUrl });
        return { delivered: result.delivered, reason: result.reason };
      } catch {
        return { delivered: false, reason: 'shell_offline' };
      }
    }

    const rawConfig = this.ctx.resources.config.raw;
    const hasExplicitShellPort = checks.isRecord(rawConfig)
      && checks.isRecord(rawConfig.ports)
      && rawConfig.ports.shell !== undefined;
    const isTestRunner = process.env.JIMUBOTS_DISABLE_SHELL_NOTIFY === '1'
      || process.env.NODE_ENV === 'test'
      || process.env.BUN_ENV === 'test'
      || process.env.VITEST === 'true'
      || process.argv.some((arg) => arg === 'test' || /\.test\.[cm]?[jt]sx?$/iu.test(arg));
    if (isTestRunner && !hasExplicitShellPort) return { delivered: false, reason: 'shell_offline' };

    const shellPort = resolveConfiguredPort({
      rawConfig,
      section: 'ports',
      key: 'shell',
      defaultPort: DEFAULT_SHELL_CONTROL_PORT,
    });
    const endpointUrl = `http://127.0.0.1:${String(shellPort)}/shell/notify`;
    const abortController = new AbortController();
    const timeoutHandle = setTimeout(() => {
      abortController.abort();
    }, SHELL_NOTIFY_TIMEOUT_MS);
    timeoutHandle.unref?.();

    try {
      const response = await fetch(endpointUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ title, body, url: targetUrl }),
        signal: abortController.signal,
      });
      if (!response.ok) return { delivered: false, reason: 'shell_error' };

      return { delivered: true };
    } catch {
      return { delivered: false, reason: 'shell_offline' };
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  /**
   * 列出全部独立 Worker 令牌的对外公开元数据（严禁包含 `tokenHash` 与明文令牌）。
   * @returns 公开令牌元数据列表。
   */
  listWorkerTokens(): PublicChecklistWorkerToken[] {
    return this.workerTokens.map((tokenRecord) => toPublicWorkerToken(tokenRecord));
  }

  /**
   * 签发一个新的清单独立 Worker 令牌（仅此次返回明文，磁盘只落盘 SHA-256 哈希）。
   * @param createInput 包含 agentName、可选 model 与 skills 的签发参数对象。
   * @returns 明文令牌与公开元数据对象。
   */
  createWorkerToken(createInput: CreateChecklistWorkerTokenInput): CreateChecklistWorkerTokenResult {
    const trimmedAgentName = createInput.agentName.trim();
    if (trimmedAgentName.length === 0 || trimmedAgentName.length > MAX_WORKER_AGENT_NAME_CHARS) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_WORKER_AGENT_NAME',
        message: 'agentName 必须为 1~64 字符的非空字符串',
      });
    }

    let normalizedModel: string | undefined;
    if (createInput.model !== undefined) {
      const trimmedModel = createInput.model.trim();
      if (trimmedModel.length > MAX_WORKER_MODEL_CHARS) {
        throw new ChecklistInputError({
          statusCode: 400,
          code: 'INVALID_WORKER_MODEL',
          message: 'model 长度不能超过 80 个字符',
        });
      }
      if (trimmedModel.length > 0) {
        normalizedModel = trimmedModel;
      }
    }

    const normalizedSkills = normalizeChecklistTags(createInput.skills ?? []);
    const normalizedAllowedRootIds = parseOptionalAllowedRootIdsField(createInput.allowedRootIds);
    const existingTokenIds = new Set(this.workerTokens.map((record) => record.id));
    const plainToken = `${WORKER_TOKEN_PREFIX}${crypto.randomBytes(16).toString('hex')}`;
    const tokenPrefix = plainToken.slice(0, WORKER_TOKEN_DISPLAY_PREFIX_LEN);
    const tokenHash = hashWorkerToken(plainToken);
    const nowMs = Date.now();

    let createdRecord: ChecklistWorkerTokenRecord = {
      id: generateWorkerTokenId(existingTokenIds),
      agentName: trimmedAgentName,
      skills: normalizedSkills,
      tokenPrefix,
      tokenPlain: plainToken,
      tokenHash,
      createdAt: nowMs,
    };
    if (normalizedModel !== undefined) {
      createdRecord = { ...createdRecord, model: normalizedModel };
    }
    if (normalizedAllowedRootIds !== undefined && normalizedAllowedRootIds.length > 0) {
      createdRecord = { ...createdRecord, allowedRootIds: normalizedAllowedRootIds };
    }

    this.workerTokens = [...this.workerTokens, createdRecord];
    this.persistTokensAtomic();
    return {
      token: plainToken,
      record: toPublicWorkerToken(createdRecord),
    };
  }

  /**
   * 立即吊销指定主键 ID 的独立 Worker 令牌并原子落盘（吊销后立刻失效）。
   * @param revokeInput 包含待吊销令牌 ID 的参数对象。
   * @returns 吊销后的公开令牌元数据；不存在返回 undefined。
   */
  revokeWorkerToken(revokeInput: RevokeChecklistWorkerTokenInput): PublicChecklistWorkerToken | undefined {
    const targetIndex = this.workerTokens.findIndex((record) => record.id === revokeInput.id);
    if (targetIndex < 0) return undefined;

    const currentRecord = this.workerTokens[targetIndex];
    if (currentRecord === undefined) return undefined;
    if (currentRecord.revokedAt !== undefined) return toPublicWorkerToken(currentRecord);

    const revokedRecord: ChecklistWorkerTokenRecord = {
      ...currentRecord,
      revokedAt: Date.now(),
    };
    const nextTokenList = [...this.workerTokens];
    nextTokenList[targetIndex] = revokedRecord;
    this.workerTokens = nextTokenList;
    this.persistTokensAtomic();
    return toPublicWorkerToken(revokedRecord);
  }

  /**
   * 核验明文 `chk_tok_...` Worker 令牌：经 SHA-256 恒定时间比对并确认未吊销，更新 `lastUsedAt`。
   * @param rawPlainToken 请求头提取的原始明文令牌。
   * @returns 命中有效令牌时返回公开元数据；无效或已吊销返回 undefined。
   */
  verifyWorkerToken(rawPlainToken: string): PublicChecklistWorkerToken | undefined {
    if (!rawPlainToken.startsWith(WORKER_TOKEN_PREFIX)) return undefined;

    const candidateHash = hashWorkerToken(rawPlainToken);
    let matchedIndex = -1;
    for (let recordIndex = 0; recordIndex < this.workerTokens.length; recordIndex += 1) {
      const candidateRecord = this.workerTokens[recordIndex];
      if (candidateRecord === undefined) {
        continue;
      }
      if (constantTimeHashEqual(candidateHash, candidateRecord.tokenHash)) {
        matchedIndex = recordIndex;
      }
    }
    if (matchedIndex < 0) return undefined;

    const matchedRecord = this.workerTokens[matchedIndex];
    if (matchedRecord === undefined || matchedRecord.revokedAt !== undefined) return undefined;

    const nowMs = Date.now();
    const prevLastUsedAt = matchedRecord.lastUsedAt;
    const updatedRecord: ChecklistWorkerTokenRecord = {
      ...matchedRecord,
      lastUsedAt: nowMs,
    };
    const nextTokenList = [...this.workerTokens];
    nextTokenList[matchedIndex] = updatedRecord;
    this.workerTokens = nextTokenList;
    if (prevLastUsedAt === undefined || nowMs - prevLastUsedAt >= WORKER_TOKEN_LAST_USED_PERSIST_MS) {
      this.persistTokensAtomic();
    }
    return toPublicWorkerToken(updatedRecord);
  }

  /**
   * 按当前时钟自动懒结算指定任务的抢标/票选状态机（零常驻定时器）：
   * - `bidding` 到期：单标直通胜出并授 30 分钟锁 + 留档块；多标推进至 `voting`；
   * - `voting` 全员投完或到期：按总票数 → 同行票 `peerVotes` → 技能交集 `skillOverlap` → 申标时间确定性破冰。
   * @param reconcileSpec 包含目标条目索引与当前毫秒时间戳的参数对象。
   * @returns 发生状态迁移并落盘返回 true，否则返回 false。
   */
  private reconcileAuction(reconcileSpec: {
    readonly itemIndex: number;    /** 目标任务在 checklistItems 中的下标 */
    readonly nowMs: number;        /** 当前结算毫秒时间戳 */
  }): boolean {
    const { itemIndex, nowMs } = reconcileSpec;
    let currentItem = this.checklistItems[itemIndex];
    if (currentItem === undefined || currentItem.auction === undefined) return false;

    let auction = currentItem.auction;
    let stateMutated = false;

    //M 阶段 1：抢标窗口到期判定（单人直通 vs 多人转入投票）。
    if (auction.status === 'bidding' && nowMs >= auction.bidEndsAt) {
      if (auction.bids.length === 1 && auction.bids[0] !== undefined) {
        const soleBid = auction.bids[0];
        const decisionSummary = `窗口内仅 ${soleBid.agent} 1 位竞标者，单人直通胜出并自动授予 30 分钟执行租约。`;
        const decidedAuction: ChecklistAuctionState = {
          ...cloneChecklistAuctionState(auction),
          status: 'decided',
          winner: soleBid.agent,
          decidedAt: nowMs,
          decisionSummary,
        };
        const grantedClaim: ChecklistItemClaim = {
          agent: soleBid.agent,
          claimedAt: nowMs,
          leaseUntil: nowMs + DEFAULT_CLAIM_LEASE_MS,
          note: '抢标单人直通胜出自动认领',
        };
        const existingBlockIds = new Set(currentItem.blocks.map((blockRecord) => blockRecord.id));
        const auditBlock: ChecklistBlock = {
          id: generateChecklistBlockId(existingBlockIds),
          type: DEFAULT_BLOCK_TYPE,
          title: '抢标结果（单人直通）',
          author: AUCTION_ARBITER_AUTHOR,
          authorRole: 'ai',
          content: buildSoloAuctionAuditMarkdown(soleBid),
          createdAt: nowMs,
          updatedAt: nowMs,
        };
        const nextBlocks = [...currentItem.blocks.map((blockRecord) => cloneChecklistBlock(blockRecord)), auditBlock];
        const settledItem: ChecklistItem = {
          ...currentItem,
          content: buildContentSummaryFromBlocks(nextBlocks),
          blocks: nextBlocks,
          claim: grantedClaim,
          auction: decidedAuction,
          updatedAt: nowMs,
        };
        const nextItemList = [...this.checklistItems];
        nextItemList[itemIndex] = settledItem;
        this.checklistItems = nextItemList;
        this.persistItemsAtomic();
        return true;
      }

      if (auction.bids.length >= 2) {
        const votingAuction: ChecklistAuctionState = {
          ...cloneChecklistAuctionState(auction),
          status: 'voting',
          voteEndsAt: auction.bidEndsAt + auction.voteWindowMs,
        };
        currentItem = {
          ...currentItem,
          auction: votingAuction,
          updatedAt: nowMs,
        };
        const nextItemList = [...this.checklistItems];
        nextItemList[itemIndex] = currentItem;
        this.checklistItems = nextItemList;
        auction = votingAuction;
        stateMutated = true;
      }
    }

    //M 阶段 2：投票全员完成或投票窗口到期，执行公平计票与确定性防平局破冰结算。
    const allBiddersVoted = auction.bids.length > 0 && auction.votes.length >= auction.bids.length;
    if (auction.status === 'voting' && (allBiddersVoted || nowMs >= auction.voteEndsAt)) {
      const rankedScores: AuctionCandidateScore[] = [];
      for (const bidEntry of auction.bids) {
        let totalVotes = 0;
        let peerVotes = 0;
        for (const voteEntry of auction.votes) {
          if (voteEntry.targetAgent === bidEntry.agent) {
            totalVotes += 1;
            if (voteEntry.voter !== voteEntry.targetAgent) {
              peerVotes += 1;
            }
          }
        }
        const skillOverlap = countAuctionSkillOverlap({
          skills: bidEntry.skills,
          itemTags: currentItem.tags,
        });
        rankedScores.push({
          bid: bidEntry,
          totalVotes,
          peerVotes,
          skillOverlap,
        });
      }

      rankedScores.sort((leftScore, rightScore) => {
        if (rightScore.totalVotes !== leftScore.totalVotes) {
          return rightScore.totalVotes - leftScore.totalVotes;
        }
        if (rightScore.peerVotes !== leftScore.peerVotes) {
          return rightScore.peerVotes - leftScore.peerVotes;
        }
        if (rightScore.skillOverlap !== leftScore.skillOverlap) {
          return rightScore.skillOverlap - leftScore.skillOverlap;
        }
        if (leftScore.bid.submittedAt !== rightScore.bid.submittedAt) {
          return leftScore.bid.submittedAt - rightScore.bid.submittedAt;
        }
        return leftScore.bid.agent.localeCompare(rightScore.bid.agent);
      });

      const topCandidate = rankedScores[0];
      if (topCandidate !== undefined) {
        const runnerUp = rankedScores[1];
        let tieBreakReason = '总得票领先胜出';
        if (runnerUp !== undefined && runnerUp.totalVotes === topCandidate.totalVotes) {
          tieBreakReason = '总票平局，按申标先后确定性破冰胜出';
          if (topCandidate.peerVotes > runnerUp.peerVotes) {
            tieBreakReason =
              `总票平局，按同行他投票 peerVotes`
              + `（${String(topCandidate.peerVotes)} > ${String(runnerUp.peerVotes)}）破冰胜出`;
          }
          if (
            topCandidate.peerVotes === runnerUp.peerVotes
            && topCandidate.skillOverlap > runnerUp.skillOverlap
          ) {
            tieBreakReason =
              `总票与同行票平局，按技能标签匹配度 skillOverlap`
              + `（${String(topCandidate.skillOverlap)} > ${String(runnerUp.skillOverlap)}）破冰胜出`;
          }
        }
        const decisionSummary =
          `${topCandidate.bid.agent} 胜出（总票 ${String(topCandidate.totalVotes)}，`
          + `同行票 ${String(topCandidate.peerVotes)}，技能匹配 ${String(topCandidate.skillOverlap)}）：${tieBreakReason}。`;

        const decidedAuction: ChecklistAuctionState = {
          ...cloneChecklistAuctionState(auction),
          status: 'decided',
          winner: topCandidate.bid.agent,
          decidedAt: nowMs,
          decisionSummary,
        };
        const grantedClaim: ChecklistItemClaim = {
          agent: topCandidate.bid.agent,
          claimedAt: nowMs,
          leaseUntil: nowMs + DEFAULT_CLAIM_LEASE_MS,
          note: '多 AI 竞标票选胜出自动认领',
        };
        const existingBlockIds = new Set(currentItem.blocks.map((blockRecord) => blockRecord.id));
        const auditBlock: ChecklistBlock = {
          id: generateChecklistBlockId(existingBlockIds),
          type: DEFAULT_BLOCK_TYPE,
          title: '多 AI 抢标与票选结果',
          author: AUCTION_ARBITER_AUTHOR,
          authorRole: 'ai',
          content: buildMultiAuctionAuditMarkdown({
            rankedScores,
            votes: auction.votes,
            winner: topCandidate.bid.agent,
            decisionSummary,
          }),
          createdAt: nowMs,
          updatedAt: nowMs,
        };
        const nextBlocks = [...currentItem.blocks.map((blockRecord) => cloneChecklistBlock(blockRecord)), auditBlock];
        const settledItem: ChecklistItem = {
          ...currentItem,
          content: buildContentSummaryFromBlocks(nextBlocks),
          blocks: nextBlocks,
          claim: grantedClaim,
          auction: decidedAuction,
          updatedAt: nowMs,
        };
        const nextItemList = [...this.checklistItems];
        nextItemList[itemIndex] = settledItem;
        this.checklistItems = nextItemList;
        this.persistItemsAtomic();
        return true;
      }
    }

    if (stateMutated) {
      this.persistItemsAtomic();
      return true;
    }
    return false;
  }

  /**
   * 查询指定任务的竞标仲裁状态（先按当前时钟执行懒结算）。
   * @param getInput 包含目标清单项 ID 的参数对象。
   * @returns 清单项与当前竞标状态；任务不存在返回 undefined。
   */
  getAuction(getInput: GetChecklistAuctionInput): ChecklistAuctionResult | undefined {
    const itemIndex = this.checklistItems.findIndex((record) => record.id === getInput.id);
    if (itemIndex < 0) return undefined;

    this.reconcileAuction({ itemIndex, nowMs: Date.now() });
    const latestItem = this.checklistItems[itemIndex];
    if (latestItem === undefined) return undefined;

    const clonedItem = cloneChecklistItem(latestItem);
    return {
      item: clonedItem,
      auction: clonedItem.auction ?? null,
    };
  }

  /**
   * 提交或更新多 AI 抢标方案（拦截人工硬锁与有效他人锁；首标开启默认 5 秒抢标窗口；超窗返 409）。
   * @param bidInput 抢标参数对象。
   * @returns 更新后的清单项与竞标状态；目标不存在返回 undefined。
   */
  bidItem(bidInput: BidChecklistItemInput): ChecklistAuctionResult | undefined {
    const normalizedAgent = bidInput.agent.trim();
    if (normalizedAgent.length === 0 || normalizedAgent.length > MAX_CLAIM_AGENT_CHARS) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_BID_AGENT',
        message: 'agent 必须为 1~64 字符的非空字符串',
      });
    }

    const normalizedModel = (bidInput.model ?? '').trim();
    if (normalizedModel.length > MAX_WORKER_MODEL_CHARS) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_BID_MODEL',
        message: 'model 长度不能超过 80 个字符',
      });
    }

    const normalizedPlan = (bidInput.plan ?? '').trim();
    if (normalizedPlan.length > MAX_AUCTION_PLAN_CHARS) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_BID_PLAN',
        message: 'plan 长度不能超过 600 个字符',
      });
    }

    const normalizedSkills = normalizeChecklistTags(bidInput.skills ?? []);
    const normalizedTools = normalizeChecklistTags(bidInput.tools ?? []);
    const bidWindowMs = parseAuctionWindowMs({
      rawValue: bidInput.bidWindowMs,
      fieldName: 'bidWindowMs',
      defaultMs: DEFAULT_AUCTION_BID_WINDOW_MS,
    });
    const voteWindowMs = parseAuctionWindowMs({
      rawValue: bidInput.voteWindowMs,
      fieldName: 'voteWindowMs',
      defaultMs: DEFAULT_AUCTION_VOTE_WINDOW_MS,
    });

    const itemIndex = this.checklistItems.findIndex((record) => record.id === bidInput.id);
    if (itemIndex < 0) return undefined;

    const nowMs = Date.now();
    this.reconcileAuction({ itemIndex, nowMs });

    const currentItem = this.checklistItems[itemIndex];
    if (currentItem === undefined) return undefined;

    //G 人工硬锁守卫：标记 only.human / 仅人工 的任务严禁 AI 抢标。
    if (hasHumanOnlyLockTag(currentItem.tags)) {
      throw new ChecklistInputError({
        statusCode: 403,
        code: 'HUMAN_ONLY_LOCKED',
        message: '该任务标记了人工硬锁，禁止 AI 抢标',
      });
    }

    //G 有效他人占坑锁守卫：已有他人有效认领锁时拒绝抢标。
    const activeClaim = getActiveChecklistClaim({ claim: currentItem.claim, nowMs });
    if (activeClaim !== undefined && activeClaim.agent !== normalizedAgent) {
      throw new ChecklistInputError({
        statusCode: 409,
        code: 'ITEM_ALREADY_CLAIMED',
        message: `该任务已被 ${activeClaim.agent} 认领占用`,
        claim: activeClaim,
      });
    }

    const currentAuction = currentItem.auction;
    //G 已进入投票期或抢标窗口已截止时，禁止迟到 AI 补标。
    if (currentAuction !== undefined && currentAuction.status === 'voting') {
      throw new ChecklistInputError({
        statusCode: 409,
        code: 'BID_WINDOW_CLOSED',
        message: '抢标窗口已关闭，当前处于票选阶段',
        auction: cloneChecklistAuctionState(currentAuction),
      });
    }
    if (currentAuction !== undefined && currentAuction.status === 'bidding' && nowMs >= currentAuction.bidEndsAt) {
      throw new ChecklistInputError({
        statusCode: 409,
        code: 'BID_WINDOW_CLOSED',
        message: '抢标窗口已关闭',
        auction: cloneChecklistAuctionState(currentAuction),
      });
    }

    let nextAuction: ChecklistAuctionState;
    if (currentAuction === undefined || currentAuction.status === 'decided') {
      const openingBid: ChecklistAuctionBid = {
        agent: normalizedAgent,
        model: normalizedModel,
        skills: normalizedSkills,
        tools: normalizedTools,
        plan: normalizedPlan,
        submittedAt: nowMs,
      };
      nextAuction = {
        status: 'bidding',
        openedAt: nowMs,
        bidWindowMs,
        bidEndsAt: nowMs + bidWindowMs,
        voteWindowMs,
        voteEndsAt: nowMs + bidWindowMs + voteWindowMs,
        bids: [openingBid],
        votes: [],
      };
    }
    if (currentAuction !== undefined && currentAuction.status === 'bidding') {
      const nextBids = currentAuction.bids.map((bidEntry) => cloneChecklistAuctionBid(bidEntry));
      const existingBidIndex = nextBids.findIndex((bidEntry) => bidEntry.agent === normalizedAgent);
      let submittedAtMs = nowMs;
      if (existingBidIndex >= 0 && nextBids[existingBidIndex] !== undefined) {
        submittedAtMs = nextBids[existingBidIndex].submittedAt;
      }
      const updatedBid: ChecklistAuctionBid = {
        agent: normalizedAgent,
        model: normalizedModel,
        skills: normalizedSkills,
        tools: normalizedTools,
        plan: normalizedPlan,
        submittedAt: submittedAtMs,
      };
      if (existingBidIndex >= 0) {
        nextBids[existingBidIndex] = updatedBid;
      }
      if (existingBidIndex < 0) {
        nextBids.push(updatedBid);
      }
      nextAuction = {
        ...cloneChecklistAuctionState(currentAuction),
        bids: nextBids,
      };
    }

    const updatedItem: ChecklistItem = {
      ...currentItem,
      auction: nextAuction!,
      updatedAt: nowMs,
    };
    const nextItemList = [...this.checklistItems];
    nextItemList[itemIndex] = updatedItem;
    this.checklistItems = nextItemList;
    this.persistItemsAtomic();
    this.broadcastChecklistEvent({ type: 'auction.bid', itemId: updatedItem.id });
    const clonedItem = cloneChecklistItem(updatedItem);
    return {
      item: clonedItem,
      auction: clonedItem.auction ?? null,
    };
  }

  /**
   * 在多 AI 票选阶段提交或修改投票（仅本轮竞标者互投或自投，全员投完立即结算并授锁）。
   * @param voteInput 投票参数对象。
   * @returns 更新或结算后的清单项与竞标状态；任务不存在返回 undefined。
   */
  voteItem(voteInput: VoteChecklistItemInput): ChecklistAuctionResult | undefined {
    const normalizedVoter = voteInput.voter.trim();
    const normalizedTargetAgent = voteInput.targetAgent.trim();
    if (normalizedVoter.length === 0 || normalizedTargetAgent.length === 0) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_VOTE_PARTICIPANT',
        message: 'voter 与 targetAgent 均为必填非空字符串',
      });
    }

    let normalizedReason: string | undefined;
    if (voteInput.reason !== undefined) {
      const trimmedReason = voteInput.reason.trim();
      if (trimmedReason.length > MAX_AUCTION_VOTE_REASON_CHARS) {
        throw new ChecklistInputError({
          statusCode: 400,
          code: 'INVALID_VOTE_REASON',
          message: '投票理由 reason 长度不能超过 300 个字符',
        });
      }
      if (trimmedReason.length > 0) {
        normalizedReason = trimmedReason;
      }
    }

    const itemIndex = this.checklistItems.findIndex((record) => record.id === voteInput.id);
    if (itemIndex < 0) return undefined;

    const nowMs = Date.now();
    this.reconcileAuction({ itemIndex, nowMs });

    const currentItem = this.checklistItems[itemIndex];
    if (currentItem === undefined) return undefined;

    const currentAuction = currentItem.auction;
    if (currentAuction === undefined || currentAuction.status !== 'voting') {
      throw new ChecklistInputError({
        statusCode: 409,
        code: 'AUCTION_NOT_VOTING',
        message: '当前任务不处于票选投票阶段',
        auction: currentAuction,
      });
    }

    const participantSet = new Set(currentAuction.bids.map((bidEntry) => bidEntry.agent));
    if (!participantSet.has(normalizedVoter) || !participantSet.has(normalizedTargetAgent)) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_VOTE_PARTICIPANT',
        message: '投票人 voter 与被投人 targetAgent 均必须为本轮竞标参与者',
      });
    }

    let newVote: ChecklistAuctionVote = {
      voter: normalizedVoter,
      targetAgent: normalizedTargetAgent,
      votedAt: nowMs,
    };
    if (normalizedReason !== undefined) {
      newVote = { ...newVote, reason: normalizedReason };
    }

    const nextVotes = currentAuction.votes.map((voteEntry) => cloneChecklistAuctionVote(voteEntry));
    const existingVoteIndex = nextVotes.findIndex((voteEntry) => voteEntry.voter === normalizedVoter);
    if (existingVoteIndex >= 0) {
      nextVotes[existingVoteIndex] = newVote;
    }
    if (existingVoteIndex < 0) {
      nextVotes.push(newVote);
    }

    const updatedAuction: ChecklistAuctionState = {
      ...cloneChecklistAuctionState(currentAuction),
      votes: nextVotes,
    };
    const updatedItem: ChecklistItem = {
      ...currentItem,
      auction: updatedAuction,
      updatedAt: nowMs,
    };
    const nextItemList = [...this.checklistItems];
    nextItemList[itemIndex] = updatedItem;
    this.checklistItems = nextItemList;

    //M 若全体竞标者均已投完，立即就地结算（内部落盘）；否则落盘当前投票进度。
    const settledNow = this.reconcileAuction({ itemIndex, nowMs });
    if (!settledNow) {
      this.persistItemsAtomic();
    }
    this.broadcastChecklistEvent({ type: 'auction.voted', itemId: updatedItem.id });

    const latestItem = this.checklistItems[itemIndex] ?? updatedItem;
    const clonedItem = cloneChecklistItem(latestItem);
    return {
      item: clonedItem,
      auction: clonedItem.auction ?? null,
    };
  }

  /**
   * 校验并原子保存块内上传图片至 `<dataDir>/checklist/uploads/` 目录。
   * @param uploadInput 上传图片 MIME 与 Base64 参数对象。
   * @returns 生成的安全文件名、相对路径与 Markdown 片段。
   */
  saveUploadedImage(uploadInput: UploadChecklistImageInput): UploadedChecklistImageResult {
    const normalizedMime = uploadInput.mimeType.trim().toLowerCase();
    const matchedExt = ALLOWED_UPLOAD_IMAGE_EXT_MAP[normalizedMime];
    if (matchedExt === undefined) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_IMAGE',
        message: '仅支持上传 PNG、JPEG、WebP 或 GIF 格式图片',
      });
    }

    const imageBuffer = decodeUploadBase64Image(uploadInput.dataBase64);
    if (!matchesImageMagicBytes({ buffer: imageBuffer, mimeType: normalizedMime })) {
      throw new ChecklistInputError({
        statusCode: 400,
        code: 'INVALID_IMAGE',
        message: '图片文件头魔数与声明 MIME 类型不符',
      });
    }

    fsSync.mkdirSync(this.uploadsDirPath, { recursive: true });
    const safeFileName = `img_${crypto.randomBytes(12).toString('hex')}${matchedExt}`;
    const targetFilePath = path.join(this.uploadsDirPath, safeFileName);
    const tempSuffix = `${String(process.pid)}.${String(Date.now())}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const tempFilePath = `${targetFilePath}.${tempSuffix}`;
    try {
      fsSync.writeFileSync(tempFilePath, imageBuffer);
      fsSync.renameSync(tempFilePath, targetFilePath);
    } catch (writeError: unknown) {
      fsSync.rmSync(tempFilePath, { force: true });
      throw writeError;
    }

    const relativeUrl = `../api/checklist/uploads/${safeFileName}`;
    return {
      filename: safeFileName,
      mimeType: normalizedMime,
      size: imageBuffer.length,
      url: relativeUrl,
      markdown: `![图片](${relativeUrl})`,
    };
  }

  /**
   * 启动时从 `<dataDir>/checklist/items.json` 加载数据；文件不存在时返回空数组。
   * @returns 加载并校验后的清单条目数组。
   */
  private loadItemsFromDisk(): ChecklistItem[] {
    fsSync.mkdirSync(this.storageDirPath, { recursive: true });
    if (!fsSync.existsSync(this.storageFilePath)) return [];

    const rawText = fsSync.readFileSync(this.storageFilePath, 'utf8').trim();
    if (rawText.length === 0) return [];

    const parsedJson = JSON.parse(rawText) as unknown;
    if (!Array.isArray(parsedJson)) {
      throw new Error(`清单数据文件格式损坏（根节点非数组）：${this.storageFilePath}`);
    }

    const loadedItems: ChecklistItem[] = [];
    const seenIds = new Set<string>();
    for (const rawRecord of parsedJson) {
      const validRecord = parseStoredChecklistItem(rawRecord);
      if (validRecord === undefined || seenIds.has(validRecord.id)) {
        continue;
      }
      seenIds.add(validRecord.id);
      loadedItems.push(validRecord);
    }

    //G 孤儿防护：若持久化数据中某项 parentId 指向自身或不存在的项，归一化为 null。
    const sanitizedItems: ChecklistItem[] = [];
    for (const loadedRecord of loadedItems) {
      const recordParentId = loadedRecord.parentId ?? null;
      if (recordParentId !== null && (recordParentId === loadedRecord.id || !seenIds.has(recordParentId))) {
        sanitizedItems.push({ ...loadedRecord, parentId: null });
        continue;
      }
      sanitizedItems.push(loadedRecord);
    }
    return sanitizedItems;
  }

  /**
   * 同步原子落盘：先写同目录 `.tmp` 临时文件，再 `renameSync` 覆盖目标 `items.json` 防半写损坏。
   * 落盘成功后同步递增内存 `dataRevision` 并刷新 `lastMutatedAtMs`。
   */
  private persistItemsAtomic(): void {
    fsSync.mkdirSync(this.storageDirPath, { recursive: true });
    const tempSuffix = `${String(process.pid)}.${String(Date.now())}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const tempFilePath = `${this.storageFilePath}.${tempSuffix}`;
    const serializedJson = `${JSON.stringify(this.checklistItems, null, 2)}\n`;
    try {
      fsSync.writeFileSync(tempFilePath, serializedJson, 'utf8');
      fsSync.renameSync(tempFilePath, this.storageFilePath);
    } catch (writeError: unknown) {
      fsSync.rmSync(tempFilePath, { force: true });
      throw writeError;
    }
    this.dataRevision += 1;
    this.listItemsCache.clear();
    if (this.dataRevision > highestProcessDataRevision) {
      highestProcessDataRevision = this.dataRevision;
    }
    this.lastMutatedAtMs = Date.now();
  }

  /**
   * 按需从 `<dataDir>/checklist/tokens.json` 加载独立 Worker 令牌记录；文件不存在时直接返回空数组且不建空文件。
   * @returns 加载并校验后的令牌记录数组。
   */
  private loadTokensFromDisk(): ChecklistWorkerTokenRecord[] {
    if (!fsSync.existsSync(this.tokenStorageFilePath)) return [];

    const rawText = fsSync.readFileSync(this.tokenStorageFilePath, 'utf8').trim();
    if (rawText.length === 0) return [];

    const parsedJson = JSON.parse(rawText) as unknown;
    if (!Array.isArray(parsedJson)) {
      throw new Error(`清单 Worker 令牌文件格式损坏（根节点非数组）：${this.tokenStorageFilePath}`);
    }

    const loadedTokens: ChecklistWorkerTokenRecord[] = [];
    const seenTokenIds = new Set<string>();
    for (const rawRecord of parsedJson) {
      const validRecord = parseStoredWorkerToken(rawRecord);
      if (validRecord === undefined || seenTokenIds.has(validRecord.id)) {
        continue;
      }
      seenTokenIds.add(validRecord.id);
      loadedTokens.push(validRecord);
    }
    return loadedTokens;
  }

  /**
   * 同步原子落盘独立 Worker 令牌文件（同目录 `.tmp` + `renameSync`），磁盘仅存 SHA-256 哈希，绝不落盘明文。
   */
  private persistTokensAtomic(): void {
    fsSync.mkdirSync(this.storageDirPath, { recursive: true });
    const tempSuffix = `${String(process.pid)}.${String(Date.now())}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const tempFilePath = `${this.tokenStorageFilePath}.${tempSuffix}`;
    const serializedJson = `${JSON.stringify(this.workerTokens, null, 2)}\n`;
    try {
      fsSync.writeFileSync(tempFilePath, serializedJson, 'utf8');
      fsSync.renameSync(tempFilePath, this.tokenStorageFilePath);
    } catch (writeError: unknown) {
      fsSync.rmSync(tempFilePath, { force: true });
      throw writeError;
    }
  }

  /**
   * 清单业务路由统一鉴权解析器：支持主服务已核验用户与独立受限 `chk_tok_...` Worker 令牌。
   * @param authSpec 包含 HTTP 服务实例与当前请求对象的参数对象。
   * @returns 区分 `user` 与 `worker` 的鉴权解析结果。
   */
  private resolveChecklistRouteAuth(authSpec: {
    readonly httpServer: JimuHttpServer;     /** 主服务 HTTP 实例 */
    readonly httpRequest: FastifyRequest;    /** 当前 Fastify 请求对象 */
  }): ChecklistRouteAuthResult {
    const baseAuth = authSpec.httpServer.getRequestAuth(authSpec.httpRequest);
    const providedToken = security.extractRequestToken(
      getHeaderSingleValue(authSpec.httpRequest.headers.authorization),
      getHeaderSingleValue(authSpec.httpRequest.headers['x-jimu-token']),
    );
    if (baseAuth.verified && (!baseAuth.isLocal || !providedToken.startsWith(WORKER_TOKEN_PREFIX))) {
      return { kind: 'user', auth: baseAuth };
    }
    if (providedToken.startsWith(WORKER_TOKEN_PREFIX)) {
      const matchedWorker = this.verifyWorkerToken(providedToken);
      if (matchedWorker !== undefined) return { kind: 'worker', worker: matchedWorker };

      throw new security.SecurityError('SEC-01', 401, '清单 Worker 令牌无效或已吊销');
    }
    security.requireVerified(baseAuth);
    return { kind: 'user', auth: baseAuth };
  }

  /**
   * 同步解析指定鉴权身份配置的受限根目录 ID 列表（无限制时返回 undefined）。
   * @param routeAuth 已核验的清单路由鉴权结果。
   * @returns 非空受限根目录 ID 数组或 undefined。
   */
  private resolveScopedRootIdsSync(routeAuth: ChecklistRouteAuthResult): readonly string[] | undefined {
    if (routeAuth.kind === 'worker') {
      const workerRootIds = sanitizeStoredAllowedRootIds(routeAuth.worker.allowedRootIds);
      if (workerRootIds !== undefined) return workerRootIds;

      return undefined;
    }

    //G boss_admin（含本机回环、固定主令牌与管理员账号）始终无目录限制。
    if (routeAuth.auth.role === 'boss_admin') return undefined;

    const targetUserId = routeAuth.auth.userId;
    if (targetUserId === undefined || targetUserId.length === 0) return undefined;

    const authService: authPlugin.AuthService | undefined = this.ctx.get('auth');
    if (authService === undefined) return undefined;

    const cachedUser = authService.getCachedUserById(targetUserId);
    if (cachedUser === undefined) return undefined;

    return sanitizeStoredAllowedRootIds(cachedUser.meta.ctlistAllowedRootIds);
  }

  /**
   * 解析当前鉴权身份对应的 CTList 目录树权限范围（向后兼容：未配置或空数组时无限制）。
   * @param routeAuth 已核验的清单路由鉴权结果。
   * @returns 包含可选 `scopedRootIds` 与 `allowedIds` 的范围快照。
   */
  private async resolveScopeForAuth(routeAuth: ChecklistRouteAuthResult): Promise<ChecklistScopeInfo> {
    if (routeAuth.kind === 'worker') {
      const workerRootIds = sanitizeStoredAllowedRootIds(routeAuth.worker.allowedRootIds);
      if (workerRootIds === undefined) return {};

      return {
        scopedRootIds: workerRootIds,
        allowedIds: resolveAllowedItemIdSet({
          allowedRootIds: workerRootIds,
          items: this.checklistItems,
        }),
      };
    }

    //G boss_admin（含本机回环、固定主令牌与管理员账号）始终无目录限制。
    if (routeAuth.auth.role === 'boss_admin') return {};

    const targetUserId = routeAuth.auth.userId;
    if (targetUserId === undefined || targetUserId.length === 0) return {};

    const authService: authPlugin.AuthService | undefined = this.ctx.get('auth');
    if (authService === undefined) return {};

    const publicUser = await authService.getUserById(targetUserId);
    if (publicUser === undefined) return {};

    const userRootIds = sanitizeStoredAllowedRootIds(publicUser.meta.ctlistAllowedRootIds);
    if (userRootIds === undefined) return {};

    return {
      scopedRootIds: userRootIds,
      allowedIds: resolveAllowedItemIdSet({
        allowedRootIds: userRootIds,
        items: this.checklistItems,
      }),
    };
  }

  /**
   * 强校验指定目标任务 ID 是否位于当前身份授权子树内；越权时抛出 `403 FORBIDDEN_SCOPE`。
   * @param checkSpec 包含权限范围快照与目标任务 ID 的参数对象。
   */
  private assertItemInScope(checkSpec: {
    readonly scope: ChecklistScopeInfo;    /** 当前请求解析出的目录树权限范围 */
    readonly itemId: string;               /** 待校验的目标清单任务 ID */
  }): void {
    if (checkSpec.scope.allowedIds === undefined) return;
    if (checkSpec.scope.allowedIds.has(checkSpec.itemId)) return;

    throw new ChecklistInputError({
      statusCode: 403,
      code: 'FORBIDDEN_SCOPE',
      message: FORBIDDEN_SCOPE_ERROR_MESSAGE,
    });
  }

  /**
   * 向全部已订阅 SSE 客户端按权限范围过滤广播清单变更事件（严禁向受限连接泄露子树外 `itemId`）。
   * @param eventSpec 包含事件类型、关联任务 ID 与可选删除前条目快照的参数对象。
   */
  private broadcastChecklistEvent(eventSpec: {
    readonly type: string;                                /** 变更事件类型 */
    readonly itemId?: string;                             /** 关联的清单项 ID */
    readonly snapshotItems?: readonly ChecklistItem[];    /** 可选删除前条目快照 */
  }): void {
    if (this.sseClients.size === 0) return;

    const sseEvent: ChecklistSseEvent = {
      type: eventSpec.type,
      ...(eventSpec.itemId !== undefined && { itemId: eventSpec.itemId }),
      revision: this.dataRevision,
      updatedAt: this.lastMutatedAtMs,
    };
    const itemsForScope = eventSpec.snapshotItems ?? this.checklistItems;
    const serializedFrame = `event: ${sseEvent.type}\ndata: ${JSON.stringify(sseEvent)}\n\n`;

    for (const sseClient of this.sseClients) {
      const scopedRootIds = this.resolveScopedRootIdsSync(sseClient.routeAuth);
      const canDeliver = shouldDeliverChecklistSseEvent({
        event: sseEvent,
        scopedRootIds,
        items: itemsForScope,
      });
      if (!canDeliver) {
        continue;
      }
      try {
        sseClient.reply.raw.write(serializedFrame);
      } catch {
        this.removeSseClient(sseClient);
      }
    }
  }

  /**
   * 移除单个 SSE 客户端并清理其心跳定时器。
   * @param sseClient 待清理的 SSE 客户端对象。
   */
  private removeSseClient(sseClient: ChecklistSseClient): void {
    clearInterval(sseClient.keepaliveTimer);
    this.sseClients.delete(sseClient);
  }

  /**
   * 关闭并清理全部活跃 SSE 订阅连接（服务卸载或测试关停时调用，防止连接悬挂）。
   */
  private closeAllSseClients(): void {
    for (const sseClient of [...this.sseClients]) {
      this.removeSseClient(sseClient);
      try {
        sseClient.reply.raw.end();
      } catch {
        //G 忽略已关闭套接字的结束异常。
      }
    }
  }

  /**
   * 令牌管理路由强制管理员鉴权（SEC-01 `requireBossAdmin`，且显式拦截任何 `chk_tok_` Worker 令牌）。
   * @param authSpec 包含 HTTP 服务实例与当前请求对象的参数对象。
   */
  private requireChecklistTokenAdmin(authSpec: {
    readonly httpServer: JimuHttpServer;     /** 主服务 HTTP 实例 */
    readonly httpRequest: FastifyRequest;    /** 当前 Fastify 请求对象 */
  }): void {
    const baseAuth = authSpec.httpServer.getRequestAuth(authSpec.httpRequest);
    security.requireBossAdmin(baseAuth);
    const providedToken = security.extractRequestToken(
      getHeaderSingleValue(authSpec.httpRequest.headers.authorization),
      getHeaderSingleValue(authSpec.httpRequest.headers['x-jimu-token']),
    );
    if (providedToken.startsWith(WORKER_TOKEN_PREFIX)) {
      throw new security.SecurityError('SEC-01', 403, '外部 Worker 令牌禁止管理令牌');
    }
  }

  /**
   * 统一发送清单 REST API 的输入校验异常；未知异常继续上抛由 Fastify 统一处理。
   * @param thrownError 捕获到的异常对象。
   * @param reply Fastify 响应句柄。
   */
  private async sendInputErrorOrRethrow(thrownError: unknown, reply: FastifyReply): Promise<void> {
    if (thrownError instanceof ChecklistInputError) {
      let errorPayload: Record<string, unknown> = {
        ok: false,
        code: thrownError.code,
        error: thrownError.message,
      };
      if (thrownError.claim !== undefined) {
        errorPayload = {
          ...errorPayload,
          claim: cloneChecklistClaim(thrownError.claim),
        };
      }
      if (thrownError.auction !== undefined) {
        errorPayload = {
          ...errorPayload,
          auction: cloneChecklistAuctionState(thrownError.auction),
        };
      }
      await reply.code(thrownError.statusCode).send(errorPayload);
      return;
    }
    throw thrownError;
  }

  /**
   * 在 Fastify 服务实例上双前缀自包含注册 CTList/Checklist REST API、统一决策拍板中心路由与独立前端静态页路由。
   * @param httpServer JimuBots 核心 HTTP 服务实例。
   */
  private registerHttpRoutes(httpServer: JimuHttpServer): void {
    this.registerDecisionAndRootRoutes({ httpServer });
    //M 同时注册 /api/checklist/* 与 /api/ctlist/*，共享同一 ChecklistService 实例与内存状态。
    for (const apiPrefix of ['/api/checklist', '/api/ctlist'] as const) {
      this.registerApiRoutesForPrefix({ httpServer, apiPrefix });
    }
    //M 同时托管 /checklist* 与 /ctlist* 独立静态页与公开 Skill 协议说明页。
    for (const uiSlug of ['checklist', 'ctlist'] as const) {
      this.registerStaticRoutesForSlug({ httpServer, uiSlug });
    }
  }

  /**
   * 校验当前请求是否具备主系统管理员权限（SEC-01 `requireBossAdmin` 且显式拦死 `chk_tok_` Worker 令牌）。
   * @param authSpec 包含 HTTP 服务实例与当前请求对象的参数对象。
   * @returns 校验通过的管理员鉴权上下文。
   */
  private requireDecisionResolveAdmin(authSpec: {
    readonly httpServer: JimuHttpServer;     /** 主服务 HTTP 实例 */
    readonly httpRequest: FastifyRequest;    /** 当前 Fastify 请求对象 */
  }): security.AuthContext {
    const providedToken = security.extractRequestToken(
      getHeaderSingleValue(authSpec.httpRequest.headers.authorization),
      getHeaderSingleValue(authSpec.httpRequest.headers['x-jimu-token']),
    );
    if (providedToken.startsWith(WORKER_TOKEN_PREFIX)) {
      const matchedWorker = this.verifyWorkerToken(providedToken);
      if (matchedWorker !== undefined) {
        throw new security.SecurityError('SEC-01', 403, '外部 Worker 令牌禁止执行管理员拍板裁决');
      }
      throw new security.SecurityError('SEC-01', 401, '清单 Worker 令牌无效或已吊销');
    }
    const baseAuth = authSpec.httpServer.getRequestAuth(authSpec.httpRequest);
    security.requireBossAdmin(baseAuth);
    return baseAuth;
  }

  /**
   * 构造保留既有参数并固定附带 `view=decisions` 的 `/decisions` 跳转查询字符串。
   * @param rawUrl Fastify 原始请求 URL。
   * @returns 归一化后的查询后缀（含前导 `?`）。
   */
  private buildDecisionsRedirectQuery(rawUrl: string): string {
    const rawSuffix = getQuerySuffix(rawUrl);
    let rawParamsText = '';
    if (rawSuffix.startsWith('?')) {
      rawParamsText = rawSuffix.slice(1);
    }
    const searchParams = new URLSearchParams(rawParamsText);
    searchParams.set('view', 'decisions');
    return `?${searchParams.toString()}`;
  }

  /**
   * 注册统一决策拍板中心后端 REST API（`/api/decisions*` 及 `/api/ctlist/decisions*`、`/api/checklist/decisions*` 兼容别名）
   * 与 `/decisions` 极简手机卡片视图入口跳转。
   * @param routeSpec 包含主服务 HTTP 实例的参数对象。
   */
  private registerDecisionAndRootRoutes(routeSpec: {
    readonly httpServer: JimuHttpServer;    /** 主服务 HTTP 实例 */
  }): void {
    const { httpServer } = routeSpec;
    const fastifyApp = httpServer.getFastify();

    //M D0a. GET /decisions -> 相对 302 跳转至 ctlist/?view=decisions（保留 ?id= 且兼容 /v8/ 反代）。
    fastifyApp.get('/decisions', async (httpRequest, reply) => {
      const querySuffix = this.buildDecisionsRedirectQuery(httpRequest.url);
      await reply.redirect(`ctlist/${querySuffix}`, 302);
    });

    //M D0b. GET /decisions/ -> 相对 302 跳转至 ../ctlist/?view=decisions（保留 ?id= 且兼容 /v8/ 反代）。
    fastifyApp.get('/decisions/', async (httpRequest, reply) => {
      const querySuffix = this.buildDecisionsRedirectQuery(httpRequest.url);
      await reply.redirect(`../ctlist/${querySuffix}`, 302);
    });

    const handleListDecisions = async (httpRequest: FastifyRequest, reply: FastifyReply): Promise<void> => {
      const routeAuth = this.resolveChecklistRouteAuth({ httpServer, httpRequest });
      try {
        const scopeInfo = await this.resolveScopeForAuth(routeAuth);
        const queryObj = (httpRequest.query ?? {}) as { readonly status?: unknown };
        let statusFilter: 'pending' | 'resolved' | 'all' = 'all';
        if (typeof queryObj.status === 'string') {
          const cleanStatus = queryObj.status.trim();
          if (cleanStatus !== 'pending' && cleanStatus !== 'resolved' && cleanStatus !== 'all') {
            throw new ChecklistInputError({
              statusCode: 400,
              code: 'INVALID_DECISION_STATUS',
              message: 'status 过滤参数仅允许 pending、resolved 或 all',
            });
          }
          statusFilter = cleanStatus;
        }
        const listResult = this.listDecisions({
          status: statusFilter,
          allowedIds: scopeInfo.allowedIds,
        });
        await reply.code(200).send({
          ok: true,
          count: listResult.decisions.length,
          pendingCount: listResult.pendingCount,
          resolvedCount: listResult.resolvedCount,
          decisions: listResult.decisions,
        });
      } catch (thrownError: unknown) {
        await this.sendInputErrorOrRethrow(thrownError, reply);
      }
    };

    const handleGetDecisionById = async (httpRequest: FastifyRequest, reply: FastifyReply): Promise<void> => {
      const routeAuth = this.resolveChecklistRouteAuth({ httpServer, httpRequest });
      try {
        const scopeInfo = await this.resolveScopeForAuth(routeAuth);
        const routeParams = httpRequest.params as { id?: string };
        const targetId = (routeParams.id ?? '').trim();
        this.assertItemInScope({ scope: scopeInfo, itemId: targetId });
        const matchedCard = this.getDecisionById({
          id: targetId,
          allowedIds: scopeInfo.allowedIds,
        });
        if (matchedCard === undefined) {
          await reply.code(404).send({ ok: false, error: 'decision_card_not_found' });
          return;
        }
        await reply.code(200).send({
          ok: true,
          decision: matchedCard,
        });
      } catch (thrownError: unknown) {
        await this.sendInputErrorOrRethrow(thrownError, reply);
      }
    };

    const handleCreateDecision = async (httpRequest: FastifyRequest, reply: FastifyReply): Promise<void> => {
      const routeAuth = this.resolveChecklistRouteAuth({ httpServer, httpRequest });
      try {
        const scopeInfo = await this.resolveScopeForAuth(routeAuth);
        if (!checks.isRecord(httpRequest.body)) {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_BODY',
            message: '请求体必须为 JSON 对象',
          });
        }
        const rawItemId = httpRequest.body.itemId;
        if (rawItemId !== undefined && typeof rawItemId !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_ITEM_ID',
            message: 'itemId 必须为字符串',
          });
        }
        const rawTitle = httpRequest.body.title;
        if (rawTitle !== undefined && typeof rawTitle !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_TITLE',
            message: 'title 必须为字符串',
          });
        }
        const parsedParentId = parseOptionalParentIdField(httpRequest.body.parentId);
        const parsedTags = parseOptionalTagsField(httpRequest.body.tags);
        const rawSummary = httpRequest.body.summary;
        if (typeof rawSummary !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_DECISION_SUMMARY',
            message: 'summary 必须为非空字符串',
          });
        }
        let rawRequestedBy = httpRequest.body.requestedBy;
        if (rawRequestedBy === undefined && routeAuth.kind === 'worker') {
          rawRequestedBy = routeAuth.worker.agentName;
        }
        if (rawRequestedBy !== undefined && typeof rawRequestedBy !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_REQUESTED_BY',
            message: 'requestedBy 必须为字符串',
          });
        }
        const rawNotifyUrl = httpRequest.body.notifyUrl;
        if (rawNotifyUrl !== undefined && typeof rawNotifyUrl !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_NOTIFY_URL',
            message: 'notifyUrl 必须为字符串',
          });
        }

        const cleanItemId = (rawItemId ?? '').trim();
        if (scopeInfo.allowedIds !== undefined) {
          if (cleanItemId.length > 0) {
            this.assertItemInScope({ scope: scopeInfo, itemId: cleanItemId });
          }
          if (cleanItemId.length === 0) {
            let trimmedParentId = '';
            if (typeof parsedParentId === 'string') {
              trimmedParentId = parsedParentId.trim();
            }
            if (trimmedParentId.length === 0 || !scopeInfo.allowedIds.has(trimmedParentId)) {
              throw new ChecklistInputError({
                statusCode: 403,
                code: 'FORBIDDEN_SCOPE',
                message: FORBIDDEN_SCOPE_ERROR_MESSAGE,
              });
            }
          }
        }

        const createdOutcome = await this.createDecision({
          itemId: rawItemId,
          title: rawTitle,
          parentId: parsedParentId,
          tags: parsedTags,
          summary: rawSummary,
          options: httpRequest.body.options as readonly ChecklistDecisionOption[],
          requestedBy: rawRequestedBy,
          notifyUrl: rawNotifyUrl,
        });
        await reply.code(201).send({
          ok: true,
          item: createdOutcome.item,
          decision: createdOutcome.decision,
          notified: createdOutcome.notified,
          ...(createdOutcome.notifyReason !== undefined && { notifyReason: createdOutcome.notifyReason }),
        });
      } catch (thrownError: unknown) {
        await this.sendInputErrorOrRethrow(thrownError, reply);
      }
    };

    const handleResolveDecision = async (httpRequest: FastifyRequest, reply: FastifyReply): Promise<void> => {
      const adminAuth = this.requireDecisionResolveAdmin({ httpServer, httpRequest });
      try {
        if (!checks.isRecord(httpRequest.body)) {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_BODY',
            message: '请求体必须为 JSON 对象',
          });
        }
        const rawSelectedOption = httpRequest.body.selectedOption;
        if (typeof rawSelectedOption !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_DECISION_OPTION',
            message: 'selectedOption 必须为非空字符串',
          });
        }
        const rawNote = httpRequest.body.note;
        if (rawNote !== undefined && typeof rawNote !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_DECISION_NOTE',
            message: 'note 必须为字符串',
          });
        }
        let resolvedBy = adminAuth.username;
        if (typeof httpRequest.body.resolvedBy === 'string' && httpRequest.body.resolvedBy.trim().length > 0) {
          resolvedBy = httpRequest.body.resolvedBy.trim();
        }
        const routeParams = httpRequest.params as { id?: string };
        const targetCardId = (routeParams.id ?? '').trim();
        const resolveOutcome = await this.resolveDecision({
          id: targetCardId,
          selectedOption: rawSelectedOption,
          note: rawNote,
          resolvedBy,
        });
        if (resolveOutcome === undefined) {
          await reply.code(404).send({ ok: false, error: 'decision_card_not_found' });
          return;
        }
        await reply.code(200).send({
          ok: true,
          item: resolveOutcome.item,
          decision: resolveOutcome.decision,
          block: resolveOutcome.block,
          relayDispatched: resolveOutcome.relayDispatched,
          ...(resolveOutcome.relayMessageId !== undefined && { relayMessageId: resolveOutcome.relayMessageId }),
        });
      } catch (thrownError: unknown) {
        await this.sendInputErrorOrRethrow(thrownError, reply);
      }
    };

    //M D1~D4：统一注册 /api/decisions* 及 /api/ctlist/decisions*、/api/checklist/decisions* 别名路由。
    for (const decisionBase of ['/api/decisions', '/api/ctlist/decisions', '/api/checklist/decisions'] as const) {
      fastifyApp.get(decisionBase, handleListDecisions);
      fastifyApp.get(`${decisionBase}/:id`, handleGetDecisionById);
      fastifyApp.post(decisionBase, handleCreateDecision);
      fastifyApp.post(`${decisionBase}/:id/resolve`, handleResolveDecision);
    }
  }

  /**
   * 在指定 API 前缀（`/api/checklist` 或 `/api/ctlist`）下注册全部清单 REST API。
   * @param routeSpec 包含 HTTP 服务实例与 API 路由前缀的参数对象。
   */
  private registerApiRoutesForPrefix(routeSpec: {
    readonly httpServer: JimuHttpServer;    /** 主服务 HTTP 实例 */
    readonly apiPrefix: string;             /** API 路由前缀（/api/checklist 或 /api/ctlist） */
  }): void {
    const { httpServer, apiPrefix } = routeSpec;
    const fastifyApp = httpServer.getFastify();

    //==========================================================
    //M 0. 独立 Worker 令牌管理 REST API（强制 SEC-01 requireBossAdmin，兼容 /tokens 与 /worker-tokens）
    //==========================================================

    const handleListTokens = async (httpRequest: FastifyRequest): Promise<Record<string, unknown>> => {
      this.requireChecklistTokenAdmin({ httpServer, httpRequest });
      const publicTokens = this.listWorkerTokens();
      return {
        ok: true,
        count: publicTokens.length,
        tokens: publicTokens,
      };
    };

    const handleCreateToken = async (httpRequest: FastifyRequest, reply: FastifyReply): Promise<void> => {
      this.requireChecklistTokenAdmin({ httpServer, httpRequest });
      try {
        if (!checks.isRecord(httpRequest.body)) {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_BODY',
            message: '请求体必须为 JSON 对象',
          });
        }
        const rawAgentName = httpRequest.body.agentName;
        if (typeof rawAgentName !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_WORKER_AGENT_NAME',
            message: 'agentName 必须为 1~64 字符的非空字符串',
          });
        }
        const rawModel = httpRequest.body.model;
        if (rawModel !== undefined && typeof rawModel !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_WORKER_MODEL',
            message: 'model 必须为字符串',
          });
        }
        const parsedSkills = parseOptionalStringArrayField({
          rawValue: httpRequest.body.skills,
          fieldName: 'skills',
          errorCode: 'INVALID_WORKER_SKILLS',
        });
        const parsedAllowedRootIds = parseOptionalAllowedRootIdsField(httpRequest.body.allowedRootIds);
        const issuedToken = this.createWorkerToken({
          agentName: rawAgentName,
          model: rawModel,
          skills: parsedSkills,
          allowedRootIds: parsedAllowedRootIds,
        });
        await reply.code(201).send({
          ok: true,
          token: issuedToken.token,
          record: issuedToken.record,
        });
      } catch (thrownError: unknown) {
        await this.sendInputErrorOrRethrow(thrownError, reply);
      }
    };

    const handleDeleteToken = async (httpRequest: FastifyRequest, reply: FastifyReply): Promise<void> => {
      this.requireChecklistTokenAdmin({ httpServer, httpRequest });
      const routeParams = httpRequest.params as { id?: string };
      const targetTokenId = (routeParams.id ?? '').trim();
      const revokedRecord = this.revokeWorkerToken({ id: targetTokenId });
      if (revokedRecord === undefined) {
        await reply.code(404).send({ ok: false, error: 'checklist_token_not_found' });
        return;
      }
      await reply.code(200).send({
        ok: true,
        revoked: true,
        id: revokedRecord.id,
      });
    };

    for (const tokenSlug of ['tokens', 'worker-tokens'] as const) {
      fastifyApp.get(`${apiPrefix}/${tokenSlug}`, handleListTokens);
      fastifyApp.post(`${apiPrefix}/${tokenSlug}`, handleCreateToken);
      fastifyApp.delete(`${apiPrefix}/${tokenSlug}/:id`, handleDeleteToken);
    }

    //==========================================================
    //M 1. 极简清单项与多 AI 抢标票选 REST API（统一走 resolveChecklistRouteAuth + 目录树范围强校验）
    //==========================================================

    //M 1a-00. GET ${apiPrefix}/scope：返回当前请求身份的 CTList 目录可见范围。
    fastifyApp.get(`${apiPrefix}/scope`, async (httpRequest) => {
      const routeAuth = this.resolveChecklistRouteAuth({ httpServer, httpRequest });
      const scopeInfo = await this.resolveScopeForAuth(routeAuth);
      let scopeRole = 'worker';
      if (routeAuth.kind === 'user') {
        scopeRole = routeAuth.auth.role;
      }
      return {
        ok: true,
        restricted: scopeInfo.scopedRootIds !== undefined,
        scopedRootIds: scopeInfo.scopedRootIds ?? [],
        role: scopeRole,
      };
    });

    //M 1a-0. GET ${apiPrefix}/meta：轻量数据变更探针（受限模式下仅计入授权子树内条目数）。
    fastifyApp.get(`${apiPrefix}/meta`, async (httpRequest) => {
      const routeAuth = this.resolveChecklistRouteAuth({ httpServer, httpRequest });
      const scopeInfo = await this.resolveScopeForAuth(routeAuth);
      const metaInfo = this.getMeta();
      let visibleCount = metaInfo.count;
      if (scopeInfo.allowedIds !== undefined) {
        visibleCount = scopeInfo.allowedIds.size;
      }
      return {
        ok: true,
        count: visibleCount,
        revision: metaInfo.revision,
        updatedAt: metaInfo.updatedAt,
      };
    });

    //M 1a. GET ${apiPrefix}/items：列出清单项（支持 ?summary=1 轻量摘要、?q= 服务端全文检索、弱 ETag/If-None-Match 304 与受限子树投影）。
    fastifyApp.get(`${apiPrefix}/items`, async (httpRequest, reply) => {
      const routeAuth = this.resolveChecklistRouteAuth({ httpServer, httpRequest });
      try {
        const scopeInfo = await this.resolveScopeForAuth(routeAuth);
        const summaryOnly = isSummaryQueryEnabled(httpRequest.query);
        const searchQuery = parseSearchQueryParam(httpRequest.query);
        const cachedResponse = this.getOrBuildItemsHttpResponse({
          scopeInfo,
          summaryOnly,
          searchQuery,
        });

        reply.header('etag', cachedResponse.etag);
        reply.header('cache-control', 'private, no-cache');
        reply.header('vary', 'Accept-Encoding, Authorization, X-Jimu-Token');
        if (matchesIfNoneMatch({ headerValue: httpRequest.headers['if-none-match'], etag: cachedResponse.etag })) {
          await reply.code(304).send();
          return;
        }
        await reply.code(200).type('application/json; charset=utf-8').send(cachedResponse.payloadJson);
      } catch (thrownError: unknown) {
        await this.sendInputErrorOrRethrow(thrownError, reply);
      }
    });

    //M 1a-1. GET ${apiPrefix}/items/:id：按主键查询单条完整清单项（含完整 blocks、弱 ETag 304 与受限模式 403 守卫）。
    fastifyApp.get(`${apiPrefix}/items/:id`, async (httpRequest, reply) => {
      const routeAuth = this.resolveChecklistRouteAuth({ httpServer, httpRequest });
      try {
        const scopeInfo = await this.resolveScopeForAuth(routeAuth);
        const routeParams = httpRequest.params as { id?: string };
        const targetId = (routeParams.id ?? '').trim();
        this.assertItemInScope({ scope: scopeInfo, itemId: targetId });
        const matchedItem = this.getItemById(targetId);
        if (matchedItem === undefined) {
          await reply.code(404).send({ ok: false, error: 'checklist_item_not_found' });
          return;
        }
        let responseItem = matchedItem;
        if (scopeInfo.allowedIds !== undefined) {
          responseItem = projectItemForScope({ item: matchedItem, allowedIds: scopeInfo.allowedIds });
        }
        const payloadJson = JSON.stringify({ ok: true, item: responseItem });
        const itemEtag = buildWeakPayloadEtag({
          modeTag: 'd',
          revision: this.dataRevision,
          payloadJson,
        });
        reply.header('etag', itemEtag);
        reply.header('cache-control', 'private, no-cache');
        reply.header('vary', 'Accept-Encoding, Authorization, X-Jimu-Token');
        if (matchesIfNoneMatch({ headerValue: httpRequest.headers['if-none-match'], etag: itemEtag })) {
          await reply.code(304).send();
          return;
        }
        await reply.code(200).type('application/json; charset=utf-8').send(payloadJson);
      } catch (thrownError: unknown) {
        await this.sendInputErrorOrRethrow(thrownError, reply);
      }
    });

    //M 1b. POST ${apiPrefix}/items：新建清单项或子任务（受限模式下强制要求 parentId 位于授权目录内）。
    fastifyApp.post(
      `${apiPrefix}/items`,
      { bodyLimit: BLOCK_ROUTE_BODY_LIMIT_BYTES },
      async (httpRequest, reply) => {
      const routeAuth = this.resolveChecklistRouteAuth({ httpServer, httpRequest });
      try {
        const scopeInfo = await this.resolveScopeForAuth(routeAuth);
        if (!checks.isRecord(httpRequest.body)) {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_BODY',
            message: '请求体必须为 JSON 对象',
          });
        }
        const rawTitle = httpRequest.body.title;
        if (typeof rawTitle !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'TITLE_REQUIRED',
            message: 'title 必须为非空字符串',
          });
        }
        const rawContent = httpRequest.body.content;
        if (rawContent !== undefined && typeof rawContent !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_CONTENT',
            message: 'content 必须为字符串',
          });
        }
        const rawDone = httpRequest.body.done;
        if (rawDone !== undefined && typeof rawDone !== 'boolean') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_DONE',
            message: 'done 必须为布尔值',
          });
        }
        const parsedParentId = parseOptionalParentIdField(httpRequest.body.parentId);
        //G 受限子树模式严禁在授权目录外新建顶层根任务，必须提供且命中 allowedIds 的 parentId。
        if (scopeInfo.allowedIds !== undefined) {
          let trimmedParentId = '';
          if (typeof parsedParentId === 'string') {
            trimmedParentId = parsedParentId.trim();
          }
          if (trimmedParentId.length === 0 || !scopeInfo.allowedIds.has(trimmedParentId)) {
            throw new ChecklistInputError({
              statusCode: 403,
              code: 'FORBIDDEN_SCOPE',
              message: FORBIDDEN_SCOPE_ERROR_MESSAGE,
            });
          }
        }
        const parsedSortOrder = parseOptionalSortOrderField(httpRequest.body.sortOrder);
        const parsedTags = parseOptionalTagsField(httpRequest.body.tags);
        const parsedBlocks = parseOptionalInitialBlocks(httpRequest.body.blocks);
        const createdItem = this.createItem({
          title: rawTitle,
          parentId: parsedParentId,
          sortOrder: parsedSortOrder,
          content: rawContent,
          tags: parsedTags,
          done: rawDone,
          blocks: parsedBlocks,
        });
        await reply.code(201).send({ ok: true, item: createdItem });
      } catch (thrownError: unknown) {
        await this.sendInputErrorOrRethrow(thrownError, reply);
      }
    });

    //M 1c. PATCH ${apiPrefix}/items/:id：局部更新（受限模式下校验目标与新 parentId 均在授权子树内）。
    fastifyApp.patch(`${apiPrefix}/items/:id`, async (httpRequest, reply) => {
      const routeAuth = this.resolveChecklistRouteAuth({ httpServer, httpRequest });
      try {
        const scopeInfo = await this.resolveScopeForAuth(routeAuth);
        if (!checks.isRecord(httpRequest.body)) {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_BODY',
            message: '请求体必须为 JSON 对象',
          });
        }
        const routeParams = httpRequest.params as { id?: string };
        const targetId = (routeParams.id ?? '').trim();
        this.assertItemInScope({ scope: scopeInfo, itemId: targetId });
        const rawTitle = httpRequest.body.title;
        if (rawTitle !== undefined && typeof rawTitle !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_TITLE',
            message: 'title 必须为非空字符串',
          });
        }
        const rawContent = httpRequest.body.content;
        if (rawContent !== undefined && typeof rawContent !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_CONTENT',
            message: 'content 必须为字符串',
          });
        }
        const rawDone = httpRequest.body.done;
        if (rawDone !== undefined && typeof rawDone !== 'boolean') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_DONE',
            message: 'done 必须为布尔值',
          });
        }
        const parsedParentId = parseOptionalParentIdField(httpRequest.body.parentId);
        //G 受限子树模式禁止将任务移到授权目录外或提升为顶层根节点。
        if (scopeInfo.allowedIds !== undefined && parsedParentId !== undefined) {
          let nextTrimmedParentId = '';
          if (typeof parsedParentId === 'string') {
            nextTrimmedParentId = parsedParentId.trim();
          }
          if (nextTrimmedParentId.length === 0 || !scopeInfo.allowedIds.has(nextTrimmedParentId)) {
            throw new ChecklistInputError({
              statusCode: 403,
              code: 'FORBIDDEN_SCOPE',
              message: FORBIDDEN_SCOPE_ERROR_MESSAGE,
            });
          }
        }
        const parsedSortOrder = parseOptionalSortOrderField(httpRequest.body.sortOrder);
        const parsedTags = parseOptionalTagsField(httpRequest.body.tags);
        const updatedItem = this.updateItem({
          id: targetId,
          parentId: parsedParentId,
          sortOrder: parsedSortOrder,
          title: rawTitle,
          content: rawContent,
          tags: parsedTags,
          done: rawDone,
        });
        if (updatedItem === undefined) {
          await reply.code(404).send({ ok: false, error: 'checklist_item_not_found' });
          return;
        }
        await reply.code(200).send({ ok: true, item: updatedItem });
      } catch (thrownError: unknown) {
        await this.sendInputErrorOrRethrow(thrownError, reply);
      }
    });

    //M 1d. DELETE ${apiPrefix}/items/:id：删除清单项（外部 Worker 禁止，受限账号须在授权子树内）。
    fastifyApp.delete(`${apiPrefix}/items/:id`, async (httpRequest, reply) => {
      const routeAuth = this.resolveChecklistRouteAuth({ httpServer, httpRequest });
      if (routeAuth.kind === 'worker' || routeAuth.auth.role === 'worker_relay') {
        await reply.code(403).send({
          ok: false,
          code: 'WORKER_DELETE_FORBIDDEN',
          error: '外部 Worker 令牌禁止删除整个清单项',
        });
        return;
      }
      try {
        const scopeInfo = await this.resolveScopeForAuth(routeAuth);
        const routeParams = httpRequest.params as { id?: string };
        const targetId = (routeParams.id ?? '').trim();
        this.assertItemInScope({ scope: scopeInfo, itemId: targetId });
        const targetItemBeforeDelete = this.getItemById(targetId);
        let removedKbRefLinks: ChecklistRemovedKbRefLink[] = [];
        if (targetItemBeforeDelete !== undefined) {
          removedKbRefLinks = collectKbRefLinksFromItems({ items: [targetItemBeforeDelete] });
        }
        const deleted = this.deleteItem({ id: targetId });
        if (!deleted) {
          await reply.code(404).send({ ok: false, error: 'checklist_item_not_found' });
          return;
        }
        await reply.code(200).send({
          ok: true,
          deleted: true,
          id: targetId,
          removedKbRefLinks,
        });
      } catch (thrownError: unknown) {
        await this.sendInputErrorOrRethrow(thrownError, reply);
      }
    });

    //M 1e. POST ${apiPrefix}/items/:id/claim：多 AI 原子占坑或续租（Worker 缺省 agent 自动填充）。
    fastifyApp.post(`${apiPrefix}/items/:id/claim`, async (httpRequest, reply) => {
      const routeAuth = this.resolveChecklistRouteAuth({ httpServer, httpRequest });
      try {
        let bodyRecord: Record<string, unknown> = {};
        if (httpRequest.body !== undefined) {
          if (!checks.isRecord(httpRequest.body)) {
            throw new ChecklistInputError({
              statusCode: 400,
              code: 'INVALID_BODY',
              message: '请求体必须为 JSON 对象',
            });
          }
          bodyRecord = httpRequest.body;
        }
        let rawAgent = bodyRecord.agent;
        if (rawAgent === undefined && routeAuth.kind === 'worker') {
          rawAgent = routeAuth.worker.agentName;
        }
        if (typeof rawAgent !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_CLAIM_AGENT',
            message: 'agent 必须为 1~64 字符的非空字符串',
          });
        }
        const rawLeaseMs = bodyRecord.leaseMs;
        if (rawLeaseMs !== undefined && (typeof rawLeaseMs !== 'number' || !Number.isFinite(rawLeaseMs))) {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_CLAIM_LEASE',
            message: 'leaseMs 必须为有限数字',
          });
        }
        const rawNote = bodyRecord.note;
        if (rawNote !== undefined && typeof rawNote !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_CLAIM_NOTE',
            message: 'note 必须为字符串',
          });
        }
        const routeParams = httpRequest.params as { id?: string };
        const targetId = (routeParams.id ?? '').trim();
        const scopeInfo = await this.resolveScopeForAuth(routeAuth);
        this.assertItemInScope({ scope: scopeInfo, itemId: targetId });
        const claimedItem = this.claimItem({
          id: targetId,
          agent: rawAgent,
          leaseMs: rawLeaseMs,
          note: rawNote,
        });
        if (claimedItem === undefined) {
          await reply.code(404).send({ ok: false, error: 'checklist_item_not_found' });
          return;
        }
        await reply.code(200).send({ ok: true, item: claimedItem });
      } catch (thrownError: unknown) {
        await this.sendInputErrorOrRethrow(thrownError, reply);
      }
    });

    //M 1f. POST ${apiPrefix}/items/:id/release：释放占坑锁并可选切 status.review（Worker 缺省 agent 自动填充）。
    fastifyApp.post(`${apiPrefix}/items/:id/release`, async (httpRequest, reply) => {
      const routeAuth = this.resolveChecklistRouteAuth({ httpServer, httpRequest });
      try {
        let bodyRecord: Record<string, unknown> = {};
        if (httpRequest.body !== undefined) {
          if (!checks.isRecord(httpRequest.body)) {
            throw new ChecklistInputError({
              statusCode: 400,
              code: 'INVALID_BODY',
              message: '请求体必须为 JSON 对象',
            });
          }
          bodyRecord = httpRequest.body;
        }
        let rawAgent = bodyRecord.agent;
        if (rawAgent === undefined && routeAuth.kind === 'worker') {
          rawAgent = routeAuth.worker.agentName;
        }
        if (rawAgent !== undefined && typeof rawAgent !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_CLAIM_AGENT',
            message: 'agent 必须为字符串',
          });
        }
        const rawForce = bodyRecord.force;
        if (rawForce !== undefined && typeof rawForce !== 'boolean') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_CLAIM_FORCE',
            message: 'force 必须为布尔值',
          });
        }
        const rawMarkReview = bodyRecord.markReview;
        if (rawMarkReview !== undefined && typeof rawMarkReview !== 'boolean') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_MARK_REVIEW',
            message: 'markReview 必须为布尔值',
          });
        }
        const routeParams = httpRequest.params as { id?: string };
        const targetId = (routeParams.id ?? '').trim();
        const scopeInfo = await this.resolveScopeForAuth(routeAuth);
        this.assertItemInScope({ scope: scopeInfo, itemId: targetId });
        const releasedItem = this.releaseItem({
          id: targetId,
          agent: rawAgent,
          force: rawForce,
          markReview: rawMarkReview,
        });
        if (releasedItem === undefined) {
          await reply.code(404).send({ ok: false, error: 'checklist_item_not_found' });
          return;
        }
        await reply.code(200).send({ ok: true, item: releasedItem });
      } catch (thrownError: unknown) {
        await this.sendInputErrorOrRethrow(thrownError, reply);
      }
    });

    //M 1g. POST ${apiPrefix}/items/:id/bid：提交或更新多 AI 抢标方案（默认 5 秒窗口）。
    fastifyApp.post(`${apiPrefix}/items/:id/bid`, async (httpRequest, reply) => {
      const routeAuth = this.resolveChecklistRouteAuth({ httpServer, httpRequest });
      try {
        let bodyRecord: Record<string, unknown> = {};
        if (httpRequest.body !== undefined) {
          if (!checks.isRecord(httpRequest.body)) {
            throw new ChecklistInputError({
              statusCode: 400,
              code: 'INVALID_BODY',
              message: '请求体必须为 JSON 对象',
            });
          }
          bodyRecord = httpRequest.body;
        }
        let rawAgent = bodyRecord.agent;
        if (rawAgent === undefined && routeAuth.kind === 'worker') {
          rawAgent = routeAuth.worker.agentName;
        }
        if (typeof rawAgent !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_BID_AGENT',
            message: 'agent 必须为 1~64 字符的非空字符串',
          });
        }
        let rawModel = bodyRecord.model;
        if (rawModel === undefined && routeAuth.kind === 'worker' && routeAuth.worker.model !== undefined) {
          rawModel = routeAuth.worker.model;
        }
        if (rawModel !== undefined && typeof rawModel !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_BID_MODEL',
            message: 'model 必须为字符串',
          });
        }
        let parsedSkills = parseOptionalStringArrayField({
          rawValue: bodyRecord.skills,
          fieldName: 'skills',
          errorCode: 'INVALID_BID_SKILLS',
        });
        if (parsedSkills === undefined && routeAuth.kind === 'worker' && routeAuth.worker.skills.length > 0) {
          parsedSkills = [...routeAuth.worker.skills];
        }
        const parsedTools = parseOptionalStringArrayField({
          rawValue: bodyRecord.tools,
          fieldName: 'tools',
          errorCode: 'INVALID_BID_TOOLS',
        });
        const rawPlan = bodyRecord.plan;
        if (rawPlan !== undefined && typeof rawPlan !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_BID_PLAN',
            message: 'plan 必须为字符串',
          });
        }
        const rawBidWindowMs = bodyRecord.bidWindowMs;
        if (rawBidWindowMs !== undefined && (typeof rawBidWindowMs !== 'number' || !Number.isFinite(rawBidWindowMs))) {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_AUCTION_WINDOW',
            message: 'bidWindowMs 必须为有限数字',
          });
        }
        const rawVoteWindowMs = bodyRecord.voteWindowMs;
        if (
          rawVoteWindowMs !== undefined
          && (typeof rawVoteWindowMs !== 'number' || !Number.isFinite(rawVoteWindowMs))
        ) {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_AUCTION_WINDOW',
            message: 'voteWindowMs 必须为有限数字',
          });
        }
        const routeParams = httpRequest.params as { id?: string };
        const targetId = (routeParams.id ?? '').trim();
        const scopeInfo = await this.resolveScopeForAuth(routeAuth);
        this.assertItemInScope({ scope: scopeInfo, itemId: targetId });
        const bidResult = this.bidItem({
          id: targetId,
          agent: rawAgent,
          model: rawModel,
          skills: parsedSkills,
          tools: parsedTools,
          plan: rawPlan,
          bidWindowMs: rawBidWindowMs,
          voteWindowMs: rawVoteWindowMs,
        });
        if (bidResult === undefined) {
          await reply.code(404).send({ ok: false, error: 'checklist_item_not_found' });
          return;
        }
        await reply.code(200).send({
          ok: true,
          item: bidResult.item,
          auction: bidResult.auction,
        });
      } catch (thrownError: unknown) {
        await this.sendInputErrorOrRethrow(thrownError, reply);
      }
    });

    //M 1h. GET ${apiPrefix}/items/:id/auction：触发时钟懒结算并返回当前抢标与票选仲裁状态。
    fastifyApp.get(`${apiPrefix}/items/:id/auction`, async (httpRequest, reply) => {
      const routeAuth = this.resolveChecklistRouteAuth({ httpServer, httpRequest });
      try {
        const scopeInfo = await this.resolveScopeForAuth(routeAuth);
        const routeParams = httpRequest.params as { id?: string };
        const targetId = (routeParams.id ?? '').trim();
        this.assertItemInScope({ scope: scopeInfo, itemId: targetId });
        const auctionResult = this.getAuction({ id: targetId });
        if (auctionResult === undefined) {
          await reply.code(404).send({ ok: false, error: 'checklist_item_not_found' });
          return;
        }
        await reply.code(200).send({
          ok: true,
          item: auctionResult.item,
          auction: auctionResult.auction,
        });
      } catch (thrownError: unknown) {
        await this.sendInputErrorOrRethrow(thrownError, reply);
      }
    });

    //M 1i. POST ${apiPrefix}/items/:id/vote：提交多 AI 票选投票（全员投完立即结算并授锁）。
    fastifyApp.post(`${apiPrefix}/items/:id/vote`, async (httpRequest, reply) => {
      const routeAuth = this.resolveChecklistRouteAuth({ httpServer, httpRequest });
      try {
        if (!checks.isRecord(httpRequest.body)) {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_BODY',
            message: '请求体必须为 JSON 对象',
          });
        }
        let rawVoter = httpRequest.body.voter;
        if (rawVoter === undefined && routeAuth.kind === 'worker') {
          rawVoter = routeAuth.worker.agentName;
        }
        if (typeof rawVoter !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_VOTE_PARTICIPANT',
            message: 'voter 必须为非空字符串',
          });
        }
        const rawTargetAgent = httpRequest.body.targetAgent;
        if (typeof rawTargetAgent !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_VOTE_PARTICIPANT',
            message: 'targetAgent 必须为非空字符串',
          });
        }
        const rawReason = httpRequest.body.reason;
        if (rawReason !== undefined && typeof rawReason !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_VOTE_REASON',
            message: 'reason 必须为字符串',
          });
        }
        const routeParams = httpRequest.params as { id?: string };
        const targetId = (routeParams.id ?? '').trim();
        const scopeInfo = await this.resolveScopeForAuth(routeAuth);
        this.assertItemInScope({ scope: scopeInfo, itemId: targetId });
        const voteResult = this.voteItem({
          id: targetId,
          voter: rawVoter,
          targetAgent: rawTargetAgent,
          reason: rawReason,
        });
        if (voteResult === undefined) {
          await reply.code(404).send({ ok: false, error: 'checklist_item_not_found' });
          return;
        }
        await reply.code(200).send({
          ok: true,
          item: voteResult.item,
          auction: voteResult.auction,
        });
      } catch (thrownError: unknown) {
        await this.sendInputErrorOrRethrow(thrownError, reply);
      }
    });

    //M 1j. POST ${apiPrefix}/items/:id/dispatch：CTList 任务/块内 @agr / @@外部AI 一键派单与回执块回写。
    fastifyApp.post(`${apiPrefix}/items/:id/dispatch`, async (httpRequest, reply) => {
      const routeAuth = this.resolveChecklistRouteAuth({ httpServer, httpRequest });
      try {
        const scopeInfo = await this.resolveScopeForAuth(routeAuth);
        let bodyRecord: Record<string, unknown> = {};
        if (httpRequest.body !== undefined) {
          if (!checks.isRecord(httpRequest.body)) {
            throw new ChecklistInputError({
              statusCode: 400,
              code: 'INVALID_BODY',
              message: '请求体必须为 JSON 对象',
            });
          }
          bodyRecord = httpRequest.body;
        }
        const rawTarget = bodyRecord.target;
        if (rawTarget !== undefined && typeof rawTarget !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_DISPATCH_TARGET',
            message: 'target 必须为字符串',
          });
        }
        let rawMessage = bodyRecord.message;
        if (rawMessage === undefined) {
          rawMessage = bodyRecord.content;
        }
        if (rawMessage !== undefined && typeof rawMessage !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_DISPATCH_MESSAGE',
            message: 'message 必须为字符串',
          });
        }
        const rawBlockId = bodyRecord.blockId;
        if (rawBlockId !== undefined && typeof rawBlockId !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_BLOCK_ID',
            message: 'blockId 必须为字符串',
          });
        }
        let senderAuthor = 'ctlist';
        let senderRole: ChecklistBlockAuthorRole = 'human';
        if (routeAuth.kind === 'worker') {
          senderAuthor = routeAuth.worker.agentName;
          senderRole = 'ai';
        }
        if (routeAuth.kind === 'user' && routeAuth.auth.username !== undefined) {
          const cleanUser = routeAuth.auth.username.trim();
          if (cleanUser.length > 0) {
            senderAuthor = cleanUser;
          }
        }
        if (typeof bodyRecord.author === 'string' && bodyRecord.author.trim().length > 0) {
          senderAuthor = bodyRecord.author.trim();
        }

        const routeParams = httpRequest.params as { id?: string };
        const targetItemId = (routeParams.id ?? '').trim();
        this.assertItemInScope({ scope: scopeInfo, itemId: targetItemId });
        const dispatchOutcome = await this.dispatchItemToExternalAi({
          itemId: targetItemId,
          target: rawTarget,
          message: rawMessage,
          blockId: rawBlockId,
          author: senderAuthor,
          authorRole: senderRole,
        });
        if (dispatchOutcome === undefined) {
          await reply.code(404).send({ ok: false, error: 'checklist_item_not_found' });
          return;
        }
        await reply.code(200).send({
          ok: true,
          dispatched: dispatchOutcome.dispatched,
          item: dispatchOutcome.item,
          block: dispatchOutcome.block,
        });
      } catch (thrownError: unknown) {
        await this.sendInputErrorOrRethrow(thrownError, reply);
      }
    });

    //==========================================================
    //M 2. 原子块（Cell）共写与管理员审核反馈 REST API
    //==========================================================

    //M 2a. POST ${apiPrefix}/items/:id/blocks：追加或按 insertAfterBlockId 插入新块（支持 Worker 自动署名与 @agr/@@ 自动派单）。
    fastifyApp.post(
      `${apiPrefix}/items/:id/blocks`,
      { bodyLimit: BLOCK_ROUTE_BODY_LIMIT_BYTES },
      async (httpRequest, reply) => {
      const routeAuth = this.resolveChecklistRouteAuth({ httpServer, httpRequest });
      try {
        let bodyRecord: Record<string, unknown> = {};
        if (httpRequest.body !== undefined) {
          if (!checks.isRecord(httpRequest.body)) {
            throw new ChecklistInputError({
              statusCode: 400,
              code: 'INVALID_BODY',
              message: '请求体必须为 JSON 对象',
            });
          }
          bodyRecord = httpRequest.body;
        }
        const rawContent = bodyRecord.content;
        if (rawContent !== undefined && typeof rawContent !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_BLOCK_CONTENT',
            message: 'content 必须为字符串',
          });
        }
        const rawAuthor = bodyRecord.author;
        if (rawAuthor !== undefined && typeof rawAuthor !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_BLOCK_AUTHOR',
            message: 'author 必须为字符串',
          });
        }
        const rawInsertAfter = bodyRecord.insertAfterBlockId;
        if (rawInsertAfter !== undefined && typeof rawInsertAfter !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_INSERT_AFTER',
            message: 'insertAfterBlockId 必须为字符串',
          });
        }
        const parsedType = parseOptionalBlockTypeField(bodyRecord.type);
        const parsedTitle = parseOptionalBlockTitleField(bodyRecord.title);
        const parsedData = parseOptionalBlockDataField(bodyRecord.data);
        const parsedViews = parseOptionalBlockViewsField(bodyRecord.views);
        const parsedRole = parseOptionalAuthorRole(bodyRecord.authorRole);
        let effectiveRole = parsedRole;
        let effectiveAuthor = rawAuthor;
        let fallbackHumanAuthor: string | undefined;
        const hasExplicitAuthor = rawAuthor !== undefined && rawAuthor.trim().length > 0;
        if (routeAuth.kind === 'worker') {
          if (effectiveRole === undefined) {
            effectiveRole = 'ai';
          }
          if (!hasExplicitAuthor) {
            effectiveAuthor = routeAuth.worker.agentName;
          }
        }
        if (routeAuth.kind === 'user') {
          fallbackHumanAuthor = routeAuth.auth.username;
          //M 若未显式传非空作者且非 AI 角色，优先回退到当前已鉴权请求用户名。
          if (!hasExplicitAuthor && effectiveRole !== 'ai' && routeAuth.auth.username !== undefined) {
            const trimmedAuthUsername = routeAuth.auth.username.trim();
            if (trimmedAuthUsername.length > 0) {
              effectiveAuthor = trimmedAuthUsername;
            }
          }
        }
        const routeParams = httpRequest.params as { id?: string };
        const targetItemId = (routeParams.id ?? '').trim();
        const scopeInfo = await this.resolveScopeForAuth(routeAuth);
        this.assertItemInScope({ scope: scopeInfo, itemId: targetItemId });
        const createdOutcome = this.createBlock({
          itemId: targetItemId,
          type: parsedType,
          title: parsedTitle,
          content: rawContent,
          data: parsedData,
          views: parsedViews,
          author: effectiveAuthor,
          authorRole: effectiveRole,
          fallbackHumanAuthor,
          insertAfterBlockId: rawInsertAfter,
        });
        if (createdOutcome === undefined) {
          await reply.code(404).send({ ok: false, error: 'checklist_item_not_found' });
          return;
        }
        const dispatchedList = await this.tryAutoDispatchMentionsForBlock({
          itemId: targetItemId,
          block: createdOutcome.block,
          autoDispatch: bodyRecord.autoDispatch !== false,
        });
        const finalItem = this.getItemById(targetItemId) ?? createdOutcome.item;
        await reply.code(201).send({
          ok: true,
          item: finalItem,
          block: createdOutcome.block,
          ...(dispatchedList.length > 0 && { dispatched: dispatchedList }),
        });
      } catch (thrownError: unknown) {
        await this.sendInputErrorOrRethrow(thrownError, reply);
      }
    });

    //M 2b. PATCH ${apiPrefix}/items/:id/blocks/:blockId：更新指定块类型/内容/载荷/作者/角色。
    fastifyApp.patch(
      `${apiPrefix}/items/:id/blocks/:blockId`,
      { bodyLimit: BLOCK_ROUTE_BODY_LIMIT_BYTES },
      async (httpRequest, reply) => {
      const routeAuth = this.resolveChecklistRouteAuth({ httpServer, httpRequest });
      try {
        if (!checks.isRecord(httpRequest.body)) {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_BODY',
            message: '请求体必须为 JSON 对象',
          });
        }
        const rawContent = httpRequest.body.content;
        if (rawContent !== undefined && typeof rawContent !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_BLOCK_CONTENT',
            message: 'content 必须为字符串',
          });
        }
        const rawAuthor = httpRequest.body.author;
        if (rawAuthor !== undefined && typeof rawAuthor !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_BLOCK_AUTHOR',
            message: 'author 必须为字符串',
          });
        }
        const parsedType = parseOptionalBlockTypeField(httpRequest.body.type);
        const parsedTitle = parseOptionalBlockTitleField(httpRequest.body.title);
        const parsedData = parseOptionalBlockDataField(httpRequest.body.data);
        const parsedViews = parseOptionalBlockViewsField(httpRequest.body.views);
        const parsedRole = parseOptionalAuthorRole(httpRequest.body.authorRole);
        let fallbackHumanAuthor: string | undefined;
        if (routeAuth.kind === 'user') {
          fallbackHumanAuthor = routeAuth.auth.username;
        }
        const routeParams = httpRequest.params as { id?: string; blockId?: string };
        const targetItemId = (routeParams.id ?? '').trim();
        const targetBlockId = (routeParams.blockId ?? '').trim();
        const scopeInfo = await this.resolveScopeForAuth(routeAuth);
        this.assertItemInScope({ scope: scopeInfo, itemId: targetItemId });
        const updateOutcome = this.updateBlock({
          itemId: targetItemId,
          blockId: targetBlockId,
          type: parsedType,
          title: parsedTitle,
          content: rawContent,
          data: parsedData,
          views: parsedViews,
          author: rawAuthor,
          authorRole: parsedRole,
          fallbackHumanAuthor,
        });
        if (updateOutcome === 'item_not_found') {
          await reply.code(404).send({ ok: false, error: 'checklist_item_not_found' });
          return;
        }
        if (updateOutcome === 'block_not_found') {
          await reply.code(404).send({ ok: false, error: 'checklist_block_not_found' });
          return;
        }
        const dispatchedList = await this.tryAutoDispatchMentionsForBlock({
          itemId: targetItemId,
          block: updateOutcome.block,
          autoDispatch: httpRequest.body.autoDispatch !== false,
        });
        const finalItem = this.getItemById(targetItemId) ?? updateOutcome.item;
        await reply.code(200).send({
          ok: true,
          item: finalItem,
          block: updateOutcome.block,
          ...(dispatchedList.length > 0 && { dispatched: dispatchedList }),
        });
      } catch (thrownError: unknown) {
        await this.sendInputErrorOrRethrow(thrownError, reply);
      }
    });

    //M 2c. DELETE ${apiPrefix}/items/:id/blocks/:blockId：删除指定块（受限模式下须位于授权目录内）。
    fastifyApp.delete(`${apiPrefix}/items/:id/blocks/:blockId`, async (httpRequest, reply) => {
      const routeAuth = this.resolveChecklistRouteAuth({ httpServer, httpRequest });
      try {
        const scopeInfo = await this.resolveScopeForAuth(routeAuth);
        const routeParams = httpRequest.params as { id?: string; blockId?: string };
        const targetItemId = (routeParams.id ?? '').trim();
        const targetBlockId = (routeParams.blockId ?? '').trim();
        this.assertItemInScope({ scope: scopeInfo, itemId: targetItemId });
        const deleteOutcome = this.deleteBlock({ itemId: targetItemId, blockId: targetBlockId });
        if (deleteOutcome === 'item_not_found') {
          await reply.code(404).send({ ok: false, error: 'checklist_item_not_found' });
          return;
        }
        if (deleteOutcome === 'block_not_found') {
          await reply.code(404).send({ ok: false, error: 'checklist_block_not_found' });
          return;
        }
        await reply.code(200).send({
          ok: true,
          item: deleteOutcome.item,
          deletedBlockId: deleteOutcome.deletedBlockId,
        });
      } catch (thrownError: unknown) {
        await this.sendInputErrorOrRethrow(thrownError, reply);
      }
    });

    //M 2d. POST ${apiPrefix}/items/:id/blocks/:blockId/review：管理员审核标注（外部 Worker 禁止，返回 403）。
    fastifyApp.post(`${apiPrefix}/items/:id/blocks/:blockId/review`, async (httpRequest, reply) => {
      const routeAuth = this.resolveChecklistRouteAuth({ httpServer, httpRequest });
      if (routeAuth.kind === 'worker' || routeAuth.auth.role === 'worker_relay') {
        await reply.code(403).send({
          ok: false,
          code: 'WORKER_REVIEW_FORBIDDEN',
          error: '外部 Worker 令牌禁止执行审核标注操作',
        });
        return;
      }
      try {
        if (!checks.isRecord(httpRequest.body)) {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_BODY',
            message: '请求体必须为 JSON 对象',
          });
        }
        const rawStatus = httpRequest.body.status;
        if (rawStatus !== 'approved' && rawStatus !== 'changes_requested' && rawStatus !== 'commented') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_REVIEW_STATUS',
            message: '审核 status 必须为 approved、changes_requested 或 commented',
          });
        }
        const rawNote = httpRequest.body.note;
        if (rawNote !== undefined && typeof rawNote !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_REVIEW_NOTE',
            message: '审核批注 note 必须为字符串',
          });
        }
        const rawReviewer = httpRequest.body.reviewer;
        if (rawReviewer !== undefined && typeof rawReviewer !== 'string') {
          throw new ChecklistInputError({
            statusCode: 400,
            code: 'INVALID_REVIEWER',
            message: 'reviewer 必须为字符串',
          });
        }
        const routeParams = httpRequest.params as { id?: string; blockId?: string };
        const targetItemId = (routeParams.id ?? '').trim();
        const targetBlockId = (routeParams.blockId ?? '').trim();
        const scopeInfo = await this.resolveScopeForAuth(routeAuth);
        this.assertItemInScope({ scope: scopeInfo, itemId: targetItemId });
        const reviewOutcome = this.reviewBlock({
          itemId: targetItemId,
          blockId: targetBlockId,
          status: rawStatus,
          note: rawNote,
          reviewer: rawReviewer,
          fallbackReviewer: routeAuth.auth.username,
        });
        if (reviewOutcome === 'item_not_found') {
          await reply.code(404).send({ ok: false, error: 'checklist_item_not_found' });
          return;
        }
        if (reviewOutcome === 'block_not_found') {
          await reply.code(404).send({ ok: false, error: 'checklist_block_not_found' });
          return;
        }
        await reply.code(200).send({
          ok: true,
          item: reviewOutcome.item,
          block: reviewOutcome.block,
        });
      } catch (thrownError: unknown) {
        await this.sendInputErrorOrRethrow(thrownError, reply);
      }
    });

    //==========================================================
    //M 3. 块内图片上传与受保护读取接口（严格 SEC-01 + SEC-03）
    //==========================================================

    //M 3a. POST ${apiPrefix}/uploads：接收 Base64 图片并校验 MIME/大小/魔数后原子落盘（附带 itemId 时校验目录权限）。
    fastifyApp.post(
      `${apiPrefix}/uploads`,
      { bodyLimit: UPLOAD_BODY_LIMIT_BYTES },
      async (httpRequest, reply) => {
        const routeAuth = this.resolveChecklistRouteAuth({ httpServer, httpRequest });
        try {
          const scopeInfo = await this.resolveScopeForAuth(routeAuth);
          if (!checks.isRecord(httpRequest.body)) {
            throw new ChecklistInputError({
              statusCode: 400,
              code: 'INVALID_BODY',
              message: '请求体必须为 JSON 对象',
            });
          }
          const rawUploadItemId = httpRequest.body.itemId;
          if (rawUploadItemId !== undefined) {
            if (typeof rawUploadItemId !== 'string') {
              throw new ChecklistInputError({
                statusCode: 400,
                code: 'INVALID_ITEM_ID',
                message: 'itemId 必须为字符串',
              });
            }
            const trimmedUploadItemId = rawUploadItemId.trim();
            if (trimmedUploadItemId.length > 0) {
              this.assertItemInScope({ scope: scopeInfo, itemId: trimmedUploadItemId });
            }
          }
          const rawFilename = httpRequest.body.filename;
          if (rawFilename !== undefined && typeof rawFilename !== 'string') {
            throw new ChecklistInputError({
              statusCode: 400,
              code: 'INVALID_IMAGE',
              message: 'filename 必须为字符串',
            });
          }
          const rawMimeType = httpRequest.body.mimeType;
          if (typeof rawMimeType !== 'string') {
            throw new ChecklistInputError({
              statusCode: 400,
              code: 'INVALID_IMAGE',
              message: 'mimeType 必须为字符串',
            });
          }
          const rawDataBase64 = httpRequest.body.dataBase64;
          if (typeof rawDataBase64 !== 'string') {
            throw new ChecklistInputError({
              statusCode: 400,
              code: 'INVALID_IMAGE',
              message: 'dataBase64 必须为字符串',
            });
          }
          const uploadedResult = this.saveUploadedImage({
            filename: rawFilename,
            mimeType: rawMimeType,
            dataBase64: rawDataBase64,
          });
          await reply.code(201).send({
            ok: true,
            filename: uploadedResult.filename,
            mimeType: uploadedResult.mimeType,
            size: uploadedResult.size,
            url: uploadedResult.url,
            markdown: uploadedResult.markdown,
          });
        } catch (thrownError: unknown) {
          await this.sendInputErrorOrRethrow(thrownError, reply);
        }
      },
    );

    //M 3b. GET ${apiPrefix}/uploads/:filename：经统一鉴权 + 文件名白名单 + SEC-03 realpath 读取图片。
    fastifyApp.get(`${apiPrefix}/uploads/:filename`, async (httpRequest, reply) => {
      this.resolveChecklistRouteAuth({ httpServer, httpRequest });
      if (hasEncodedTraversal(httpRequest.url)) {
        await reply.code(400).send({ ok: false, error: 'invalid_upload_filename' });
        return;
      }
      const routeParams = httpRequest.params as { filename?: string };
      const requestedFilename = routeParams.filename ?? '';
      if (!UPLOAD_FILENAME_REGEX.test(requestedFilename)) {
        await reply.code(400).send({ ok: false, error: 'invalid_upload_filename' });
        return;
      }
      if (!fsSync.existsSync(this.uploadsDirPath)) {
        await reply.code(404).send({ ok: false, error: 'checklist_upload_not_found' });
        return;
      }

      let resolvedUploadPath: string;
      try {
        resolvedUploadPath = security.resolveSafeWorkspacePath(this.uploadsDirPath, requestedFilename);
      } catch (resolveError: unknown) {
        if (resolveError instanceof security.SecurityError && resolveError.statusCode === 404) {
          await reply.code(404).send({ ok: false, error: 'checklist_upload_not_found' });
          return;
        }
        await reply.code(403).send({ ok: false, error: 'forbidden_upload_path' });
        return;
      }

      try {
        const uploadStat = await fs.stat(resolvedUploadPath);
        if (!uploadStat.isFile()) {
          await reply.code(404).send({ ok: false, error: 'checklist_upload_not_found' });
          return;
        }
        //G SEC-03：二次 realpath 核验真实物理路径仍在 uploads 目录内。
        const realUploadPath = await fs.realpath(resolvedUploadPath);
        const realUploadsRoot = await fs.realpath(this.uploadsDirPath);
        const relFromUploads = path.relative(realUploadsRoot, realUploadPath);
        if (relFromUploads.startsWith('..') || path.isAbsolute(relFromUploads)) {
          await reply.code(403).send({ ok: false, error: 'symlink_escape_blocked' });
          return;
        }
        const imageBuffer = await fs.readFile(realUploadPath);
        void reply.header('content-type', getUploadImageMime(realUploadPath));
        void reply.header('x-content-type-options', 'nosniff');
        void reply.header('cache-control', 'private, max-age=86400');
        await reply.code(200).send(imageBuffer);
      } catch {
        await reply.code(404).send({ ok: false, error: 'checklist_upload_not_found' });
      }
    });

    //==========================================================
    //M 3c. GET ${apiPrefix}/events：SSE 实时变更流（受限模式下严禁向客户端泄露子树外 itemId 变更）
    //==========================================================
    fastifyApp.get(`${apiPrefix}/events`, async (httpRequest, reply) => {
      const routeAuth = this.resolveChecklistRouteAuth({ httpServer, httpRequest });
      const scopeInfo = await this.resolveScopeForAuth(routeAuth);

      reply.hijack();
      reply.raw.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });

      const connectedPayload = {
        ok: true,
        revision: this.dataRevision,
        updatedAt: this.lastMutatedAtMs,
        restricted: scopeInfo.scopedRootIds !== undefined,
        ...(scopeInfo.scopedRootIds !== undefined && { scopedRootIds: [...scopeInfo.scopedRootIds] }),
      };
      reply.raw.write(`event: connected\ndata: ${JSON.stringify(connectedPayload)}\n\n`);

      const clientId = `sse_${crypto.randomBytes(6).toString('hex')}`;
      const keepaliveTimer = setInterval(() => {
        try {
          reply.raw.write(': ping\n\n');
        } catch {
          this.removeSseClient(sseClient);
        }
      }, SSE_KEEPALIVE_INTERVAL_MS);
      keepaliveTimer.unref?.();

      const sseClient: ChecklistSseClient = {
        id: clientId,
        reply,
        routeAuth,
        keepaliveTimer,
      };
      this.sseClients.add(sseClient);

      httpRequest.raw.on('close', () => {
        this.removeSseClient(sseClient);
      });
    });
  }

  /**
   * 在指定页面路径段（`checklist` 或 `ctlist`）下注册独立静态前端与公开 Skill 协议路由。
   * @param routeSpec 包含 HTTP 服务实例与页面路径段的参数对象。
   */
  private registerStaticRoutesForSlug(routeSpec: {
    readonly httpServer: JimuHttpServer;    /** 主服务 HTTP 实例 */
    readonly uiSlug: string;                /** 页面路径段（checklist 或 ctlist） */
  }): void {
    const { httpServer, uiSlug } = routeSpec;
    const fastifyApp = httpServer.getFastify();

    //M 4a. GET /${uiSlug}/skill.md：公开免鉴权静态 AI 接入协议说明页（严禁含任何密钥/令牌）。
    fastifyApp.get(`/${uiSlug}/skill.md`, async (_httpRequest, reply) => {
      void reply.header('content-type', 'text/markdown; charset=utf-8');
      void reply.header('cache-control', 'no-cache');
      await reply.code(200).send(CHECKLIST_SKILL_MARKDOWN);
    });

    //M 4b. RFC 3986 相对 302 跳转：/${uiSlug} 跳 ${uiSlug}/（公网 /v8/${uiSlug} 精准跳 /v8/${uiSlug}/）。
    fastifyApp.get(`/${uiSlug}`, async (httpRequest, reply) => {
      const querySuffix = getQuerySuffix(httpRequest.url);
      await reply.redirect(`${uiSlug}/${querySuffix}`, 302);
    });

    //M 4c. 清单入口 HTML 页：实时探测 dist/checklist/index.html。
    const serveChecklistIndex = async (_httpRequest: FastifyRequest, reply: FastifyReply): Promise<void> => {
      const distDir = resolveChecklistDistDir(this.overrideDistDir);
      if (distDir === null) {
        await reply.code(503).send({
          ok: false,
          error: 'checklist_ui_not_built',
          hint: '请先运行 bun apps/checklist/Build_Checklist.ts 构建 dist/checklist/。',
        });
        return;
      }
      const served = await sendChecklistStaticFile({ distDir, relativePath: 'index.html', reply });
      if (!served) {
        await reply.code(404).send({ ok: false, error: 'checklist_index_not_found' });
      }
    };

    fastifyApp.get(`/${uiSlug}/`, serveChecklistIndex);
    fastifyApp.get(`/${uiSlug}/index.html`, serveChecklistIndex);

    //M 4d. 清单打包静态资源（/${uiSlug}/assets/*）：强制经 SEC-03 双重核验。
    fastifyApp.get(`/${uiSlug}/assets/*`, async (httpRequest, reply) => {
      if (hasEncodedTraversal(httpRequest.url)) {
        await reply.code(400).send({ ok: false, error: 'invalid_static_path' });
        return;
      }
      const distDir = resolveChecklistDistDir(this.overrideDistDir);
      if (distDir === null) {
        await reply.code(404).send({ ok: false, error: 'checklist_ui_not_built' });
        return;
      }
      const wildcardParams = httpRequest.params as { '*'?: string };
      const wildcardPath = wildcardParams['*'] ?? '';
      const served = await sendChecklistStaticFile({
        distDir,
        relativePath: `assets/${wildcardPath}`,
        reply,
      });
      if (!served) {
        await reply.code(404).send({ ok: false, error: 'checklist_asset_not_found' });
      }
    });
  }
}

/** mountChecklist 幂等挂载入参对象（遵循 `#783` 规范）。 */
export interface MountChecklistInput {
  readonly ctx: cordis.Context;    /** Cordis 插件上下文句柄 */
  readonly rawConfig?: unknown;    /** 可选插件配置对象（支持 distDir） */
}

/**
 * 幂等挂载 checklist 极简独立清单服务（已挂载时直接返回，避免 ctlist 与 checklist 混配重复注册路由）。
 * @param input 包含 Cordis 插件上下文与可选配置对象的挂载入参。
 */
export function mountChecklist(input: MountChecklistInput): void {
  if (input.ctx.get('checklist') !== undefined) return;

  let typedConfig: ChecklistPluginConfig | undefined;
  if (checks.isRecord(input.rawConfig) && typeof input.rawConfig.distDir === 'string') {
    typedConfig = { distDir: input.rawConfig.distDir };
  }
  new ChecklistService(input.ctx, typedConfig);
}
