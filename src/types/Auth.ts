/**
 * 多账号认证插件（`auth`）跨插件纯类型契约（零运行时代码）：
 * 供其他插件以 `import type` 引用账号角色、状态及用户与会话行结构。
 */

/** 账号角色联合类型。 */
export type UserRole = 'boss_admin' | 'member' | 'guest';

/** 账号启用状态联合类型。 */
export type UserStatus = 'active' | 'disabled';

/** users 表强类型物理行记录（JS 属性映射）。 */
export interface UserRow {
  readonly id: string;                       /** 账号主键 ID（usr_xxx） */
  readonly username: string;                 /** 归一化小写登录用户名（全局唯一） */
  readonly displayName: string;              /** 界面展示名称 */
  readonly role: string;                     /** 账号角色（boss_admin / member / guest） */
  readonly passwordScrypt: string;           /** scrypt 密码哈希字符串（绝不对外透出） */
  readonly status: string;                   /** 账号状态（active / disabled） */
  readonly allowedWorkspacesJson: string;    /** 授权工作区白名单 JSON 数组 */
  readonly metaJson: string;                 /** 扩展元数据 JSON 对象 */
  readonly createdAt: number;                /** 账号创建毫秒时间戳 */
  readonly updatedAt: number;                /** 账号最近更新毫秒时间戳 */
}

/** auth_sessions 表强类型物理行记录（JS 属性映射）。 */
export interface AuthSessionRow {
  readonly id: string;                  /** 认证会话主键 ID */
  readonly userId: string;              /** 关联账号主键 ID */
  readonly tokenSha256: string;         /** 会话令牌 SHA-256 十六进制摘要 */
  readonly userAgent: string;           /** 客户端 User-Agent 截断摘要 */
  readonly expiresAt: number;           /** 会话过期毫秒时间戳 */
  readonly revokedAt: number | null;    /** 主动吊销毫秒时间戳（未吊销为 null） */
  readonly createdAt: number;           /** 创建毫秒时间戳 */
}
