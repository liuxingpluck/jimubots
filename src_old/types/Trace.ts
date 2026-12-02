/**
 * 事件轨迹观测插件（`trace`）跨插件纯类型契约（零运行时代码）：
 * 供 `web-api`、`agent-core` 等下游插件以 `import type` 引用轨迹录制模式与事件条目结构。
 */

/** 事件轨迹录制模式（on_demand 按需录制 / all 全量录制）。 */
export type TraceRecordMode = 'on_demand' | 'all';

/** 事件轨迹查询排序方向（asc 按 seq 升序 / desc 按 seq 倒序最新在顶）。 */
export type TraceSortOrder = 'asc' | 'desc';

/** 自定义 `trace/record` 事件及 `recordEvent` 服务的单对象入参契约（`#783`）。 */
export interface TraceRecordPayload {
  readonly sessionId?: string;                   /** 关联会话唯一 ID（全局事件可省略） */
  readonly eventName: string;                    /** 事件名称（如 context-fit/assemble） */
  readonly kind: string;                         /** 事件分类标识（如 dispatch / context-fit / snapshot） */
  readonly source: string;                       /** 事件来源模块、文件或函数标识 */
  readonly facts?: Record<string, unknown>;      /** 提取出的关键运行变量字典 */
  readonly snapshot?: unknown;                   /** 完整原始快照载荷（将脱敏并按 SHA-256 去重落库） */
}

/** 对外返回的脱敏结构化事件轨迹条目。 */
export interface TraceEventItem {
  readonly seq: number;                          /** 全局单调递增事件序号 */
  readonly sessionId: string | null;             /** 关联会话 ID（无关联会话为 null） */
  readonly eventName: string;                    /** 事件名称 */
  readonly kind: string;                         /** 事件分类标识 */
  readonly source: string;                       /** 事件来源位置或模块 */
  readonly facts: Record<string, unknown>;       /** 已脱敏的关键运行变量字典 */
  readonly changedKeys: readonly string[];       /** 相比同会话历史发生变化的变量键名列表 */
  readonly blobHash: string | null;              /** 关联去重快照哈希（无快照为 null） */
  readonly createdAt: number;                    /** 事件入库毫秒时间戳 */
}
