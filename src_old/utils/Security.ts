/**
 * JimuBots（积木Bot）原生 P0 安全守卫库统一出口（SEC-01 ~ SEC-05 兼容桶文件）：
 * 实际实现已按职责拆分为 `src/utils/security/*.ts` 各独立小模块，本文件保持 100% 向后兼容重导出。
 */
export * from './security/Errors.ts';
export {
  WORKER_RELAY_ALLOWED_ROUTE_PREFIXES,
  assertConfigWriteAllowed,
  assertWorkerRelayRouteAllowed,
  decideApproval,
  extractRequestToken,
  isLocalAddress,
  isWorkerRelayAllowedPath,
  matchExplicitWorkerToken,
  normalizeStrictRoutePath,
  requireBossAdmin,
  requireLocalVerified,
  requireVerified,
  verifyRequestAuth,
} from './security/Auth.ts';
export type {
  ApprovalDecisionInput,
  AuthContext,
  AuthRole,
  MatchExplicitWorkerTokenInput,
  RequestAuthInput,
  WorkerRelayRouteInput,
} from './security/Auth.ts';
export * from './security/LoopbackTrust.ts';
export * from './security/Redact.ts';
export * from './security/PathGuard.ts';
export * from './security/CommandGuard.ts';
export {
  ALLOWED_MEDIA_MIMES,
  MAX_REMOTE_MEDIA_BYTES,
  TRUSTED_VGR_PORT,
  assertNoOutboundRedirect,
  assertSafeResolvedAddress,
  isBlockedOutboundHost,
  isLoopbackHostLiteral,
  safeOutboundFetch,
  validateMediaResponse,
  validateOutboundUrl,
  validateTrustedLocalServiceUrl,
} from './security/Outbound.ts';
export type {
  DnsLookupFn,
  OutboundUrlValidationOptions,
  ProbeTargetOptions,
  TrustedLocalServiceOptions,
} from './security/Outbound.ts';
export * from './security/Probe.ts';
export * from './security/KnowledgeGateway.ts';
