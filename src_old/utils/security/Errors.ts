/**
 * JimuBots 原生 P0 安全守卫异常基类（SEC-01 ~ SEC-05 统一错误载体）。
 */

/** P0 安全铁律编号枚举。 */
export type SecurityRuleCode = 'SEC-01' | 'SEC-02' | 'SEC-03' | 'SEC-04' | 'SEC-05';

/** 安全策略拒绝异常，附带对应安全铁律编号与建议 HTTP 状态码。 */
export class SecurityError extends Error {
  readonly code: SecurityRuleCode;    /** 触发拦截的安全铁律编号 */
  readonly statusCode: number;        /** 建议映射的 HTTP 响应状态码 */

  /**
   * 构造带安全铁律编号与 HTTP 状态码的 SecurityError 实例。
   * @param code 命中的 P0 安全铁律编号。
   * @param statusCode 建议返回的 HTTP 状态码。
   * @param message 中文安全拦截说明。
   */
  constructor(code: SecurityRuleCode, statusCode: number, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'SecurityError';
    this.code = code;
    this.statusCode = statusCode;
  }
}
