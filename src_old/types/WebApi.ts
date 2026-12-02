/**
 * Web API 与桌面通知插件（`web-api`）跨插件纯类型契约（零运行时代码）：
 * 供 `ctlist`、`agent-core` 等插件以 `import type` 引用桌面通知派发契约。
 */

/** 桌面通知入参对象（遵循 `#783` 单对象入参规范）。 */
export interface DesktopNotifyInput {
  readonly title: string;    /** 通知标题（最长截断至 120 字符） */
  readonly body: string;     /** 通知正文（最长截断至 500 字符） */
  readonly url?: string;     /** 可选跳转链接（仅允许 http:// 或 https://） */
}

/** 桌面通知发送结果对象。 */
export interface DesktopNotifyResult {
  readonly ok: boolean;           /** 接口调用是否正常完成（托盘离线降级仍为 true） */
  readonly delivered: boolean;    /** 桌面托盘是否成功接收并派发弹窗 */
  readonly reason?: string;       /** 未送达时的稳定原因编码（如 shell_offline） */
}

/** 挂于 `ctx.notifyDesktop` 的通知派发函数签名。 */
export type DesktopNotifyFn = (input: DesktopNotifyInput) => Promise<DesktopNotifyResult>;
