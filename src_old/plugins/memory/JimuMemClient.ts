/**
 * jimumem（Rust VGR 向量图谱记忆引擎）协议客户端与配置适配器：
 * 1. 遵循 SEC-05（validateTrustedLocalServiceUrl + DNS 复验 + redirect: manual），支持本机受信任 :30188 与配置白名单端点；
 * 2. 完整对接 Rust jimumem 引擎 HTTP 协议（/health、/v1/health、/v1/ingest、/v1/remove、/v1/search、/v1/embed）并向后兼容模拟 VGR 协议；
 * 3. 提供符合 Checks.checkProgramsConfig 的 `programs`（name: jimumem）配置范例生成器与 SEC-02 脱敏状态快照。
 */
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';
import * as sessionHelpers from '../../utils/SessionHelpers.ts';

/** 记忆引擎官方组件与 programs 条目标准名称（老板 #30 拍板定名）。 */
export const JIMUMEM_PROGRAM_NAME = 'jimumem';

/** jimumem Rust 引擎默认受信任本地回环端口。 */
export const JIMUMEM_DEFAULT_PORT = security.TRUSTED_VGR_PORT;

/** jimumem Rust 引擎默认本地服务根地址。 */
export const JIMUMEM_DEFAULT_ENDPOINT = `http://127.0.0.1:${String(JIMUMEM_DEFAULT_PORT)}`;

/** jimumem 默认单次请求超时时间（毫秒）。 */
export const JIMUMEM_DEFAULT_TIMEOUT_MS = 1500;

/** 允许检索的三种模式集合（fast / hybrid / graph）。 */
export const JIMUMEM_SEARCH_MODES = ['fast', 'hybrid', 'graph'] as const;

/** jimumem 检索引擎模式枚举。 */
export type JimuMemSearchMode = (typeof JIMUMEM_SEARCH_MODES)[number];

/** 外部 HTTP fetch 函数签名（测试可注入离线或慢响应桩）。 */
export type JimuMemFetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/** jimumem 端点来源标识。 */
export type JimuMemEndpointSource = 'override' | 'config' | 'programs' | 'none';

/** jimumem 状态健康度枚举。 */
export type JimuMemHealthState = 'disabled' | 'online' | 'degraded' | 'blocked';

/** jimumem /health 返回的内部运行细节快照（绝不含敏感密钥）。 */
export interface JimuMemHealthDetail {
  readonly service: string;                             /** 引擎声明服务名称 */
  readonly version: string;                             /** 引擎语义化版本号 */
  readonly pid: number | null;                          /** 引擎进程 PID */
  readonly counts: Record<string, number>;              /** 引擎内部文档/实体/关系统计计数 */
  readonly embeddingReady: boolean;                     /** 本地向量嵌入模型是否就绪 */
  readonly embeddingModel: string;                      /** 嵌入模型名称 */
  readonly embeddingDim: number;                        /** 嵌入向量维度 */
  readonly embeddingError: string;                      /** 脱敏后的嵌入模型错误说明 */
  readonly graphEnabled: boolean;                       /** 图谱多跳检索开关状态 */
  readonly rerankEnabled: boolean;                      /** 重排器开关状态 */
  readonly defaultMode: JimuMemSearchMode;              /** 引擎默认检索模式 */
  readonly paused: boolean;                             /** 是否处于暂停摄取状态 */
  readonly rssMb: number | null;                        /** 常驻内存占用（MiB） */
}

/** `GET /api/memory/jimumem/status` 与 `memory.getJimuMemStatus()` 返回的完整状态快照。 */
export interface JimuMemStatusSnapshot {
  readonly name: string;                                   /** 官方记忆组件名称（jimumem） */
  readonly enabled: boolean;                               /** 是否已配置外部 jimumem 地址 */
  readonly endpoint: string | null;                        /** 归一化后的 jimumem 根地址 */
  readonly endpointSource: JimuMemEndpointSource;          /** 地址配置来源（override/config/programs/none） */
  readonly state: 'disabled' | 'ready' | 'blocked';        /** 基础 SEC-05 可用态（与 VgrStatusSnapshot 对齐） */
  readonly healthState: JimuMemHealthState;                /** 运行健康态（disabled/online/degraded/blocked） */
  readonly online: boolean;                                /** 最近或实时健康探活是否在线 */
  readonly degraded: boolean;                              /** 当前是否处于不可用/降级至本地 FTS5 状态 */
  readonly lastError: string;                              /** 最近一次脱敏后的拦截或降级错误摘要 */
  readonly lastProbeAt: number | null;                     /** 最近一次健康探活时间戳（毫秒） */
  readonly lastSuccessAt: number | null;                   /** 最近一次成功通信时间戳（毫秒） */
  readonly lastProbeLatencyMs: number | null;              /** 最近一次探活耗时（毫秒） */
  readonly timeoutMs: number;                              /** 单次外联超时毫秒数 */
  readonly defaultMode: JimuMemSearchMode;                 /** 默认检索模式（fast/hybrid/graph） */
  readonly health: JimuMemHealthDetail | null;             /** 远端 /health 详情快照 */
  readonly programExample: JimuMemProgramConfigExample;    /** `config.yaml` 中 `programs` 段标准配置范例 */
}

/** 符合 `Checks.checkProgramsConfig` 规范的 `jimumem` 托管与外探配置范例集合。 */
export interface JimuMemProgramConfigExample {
  readonly managed: Record<string, unknown>;          /** 托管拉起模式配置对象（programs[].mode = managed） */
  readonly externalProbe: Record<string, unknown>;    /** 独立外部进程探活配置对象（programs[].mode = external_probe） */
  readonly yaml: string;                              /** 可直接粘贴到 config.yaml 的标准 YAML 示例文本 */
}

/** jimumem /health 单次探活返回结果。 */
export interface JimuMemProbeResult {
  readonly ok: boolean;                           /** 探活是否成功连通且健康 */
  readonly latencyMs: number;                     /** 本次探活往返耗时（毫秒） */
  readonly health: JimuMemHealthDetail | null;    /** 成功时解析出的健康详情 */
  readonly error: string;                         /** 失败时的脱敏错误摘要 */
}

/** jimumem /embed 接口返回结构。 */
export interface JimuMemEmbedResult {
  readonly vectors: readonly (readonly number[])[];    /** 文本对应的浮点向量数组 */
  readonly dim: number;                                /** 单个向量维度 */
  readonly model: string;                              /** 使用的嵌入模型名称 */
}

/** 构造 `JimuMemClient` 所需配置参数。 */
export interface JimuMemClientOptions {
  readonly fetchImpl: JimuMemFetchFn;                           /** 底层 fetch 执行函数 */
  readonly lookupFn?: security.DnsLookupFn;                     /** 可选 DNS 解析桩（SEC-05 复验用） */
  readonly timeoutMs: number;                                   /** 单次 HTTP 请求超时毫秒数 */
  readonly allowLan: boolean;                                   /** 是否放行局域网 RFC1918 的 jimumem 服务 */
  readonly trustedLocalServices: readonly string[];             /** 显式受信任的本地/局域网服务根地址列表 */
  readonly authToken?: string;                                  /** 可选内部认证令牌（绝不外泄） */
  readonly inflightControllers: Set<AbortController>;           /** 共享在途请求中止控制器集合 */
  readonly isDisposed: () => boolean;                           /** 查询宿主机插件是否已卸载的回调 */
  readonly scrubErrorText: (rawText: string) => string;         /** SEC-02 错误文本脱敏回调 */
}

/** `JimuMemClient.ingestDocs` 单对象入参（`#783`）。 */
export interface JimuMemIngestInput {
  readonly endpoint: string;                          /** 已通过 SEC-05 校验的根地址 */
  readonly docs: readonly JimuMemIngestDocInput[];    /** 待同步写入引擎的文档列表 */
}

/** 待写入 jimumem `/v1/ingest` 的单文档契约（兼顾 Rust VGR 与轻量记忆字段）。 */
export interface JimuMemIngestDocInput {
  readonly docId: string;                        /** JimuBots 文档主键 */
  readonly scope: string;                        /** JimuBots 隔离域 */
  readonly title: string;                        /** 脱敏后标题 */
  readonly content: string;                      /** 脱敏后正文 */
  readonly tags: readonly string[];              /** 归一化标签集合 */
  readonly source: string;                       /** 原始来源标识 */
  readonly version: number;                      /** 文档版本号 */
  readonly metadata: Record<string, unknown>;    /** 脱敏后扩展元数据 */
  readonly updatedAt: number;                    /** 最近更新毫秒时间戳 */
}

/** `JimuMemClient.removeDoc` 单对象入参（`#783`）。 */
export interface JimuMemRemoveInput {
  readonly endpoint: string;    /** 已通过 SEC-05 校验的根地址 */
  readonly docId: string;       /** 目标文档主键 */
  readonly reason: string;      /** 逻辑失效原因说明 */
}

/** `JimuMemClient.search` 单对象入参（`#783`）。 */
export interface JimuMemQueryInput {
  readonly endpoint: string;                /** 已通过 SEC-05 校验的根地址 */
  readonly query: string;                   /** 检索关键词 */
  readonly scope: string | undefined;       /** 可选隔离域过滤 */
  readonly tags: readonly string[];         /** 标签交集过滤 */
  readonly includeInvalidated: boolean;     /** 是否包含已失效记忆 */
  readonly hops: number;                    /** 图谱推理跳数 */
  readonly limit: number;                   /** 最大返回条数 */
  readonly mode: JimuMemSearchMode;         /** 期望检索模式（fast/hybrid/graph） */
}

/** `JimuMemClient.embedTexts` 单对象入参（`#783`）。 */
export interface JimuMemEmbedInput {
  readonly endpoint: string;            /** 已通过 SEC-05 校验的根地址 */
  readonly texts: readonly string[];    /** 待计算嵌入向量的文本数组 */
}

/** 从 VGR `/v1/search` 解析出的单条命中数据。 */
export interface ParsedJimuMemHit {
  readonly docId: string;                        /** 命中文档主键 */
  readonly scope: string;                        /** 命中文档隔离域 */
  readonly title: string;                        /** 标题 */
  readonly content: string;                      /** 正文或片段内容 */
  readonly tags: readonly string[];              /** 标签列表 */
  readonly source: string;                       /** 来源标识 */
  readonly status: 'active' | 'invalidated';     /** 激活/失效状态 */
  readonly score: number;                        /** 相关性得分 */
  readonly hopsUsed: number;                     /** 多跳图谱推理跳数 */
  readonly graphRelations: readonly string[];    /** 关联实体路径列表 */
  readonly metadata: Record<string, unknown>;    /** 扩展元数据 */
}

/** 内部 HTTP JSON 请求参数。 */
interface RequestJsonInput {
  readonly endpoint: string;                       /** 根地址 */
  readonly routePath: string;                      /** 子路由路径 */
  readonly method: 'GET' | 'POST';                 /** HTTP 方法 */
  readonly body?: Record<string, unknown>;         /** 可选 POST JSON 请求体 */
}

/** 映射 JimuBots scope 到 Rust jimumem `(scope, bot, customer, session)` 的结果。 */
interface MappedJimuMemScope {
  readonly scope: 'history' | 'knowledge';    /** Rust jimumem 两段隔离域 */
  readonly bot: string;                       /** 机器人标识 */
  readonly customer: string;                  /** 客户/隔离空间标识 */
  readonly session: string;                   /** 会话标识 */
}

/** 解析 Rust jimumem 搜索响应元信息结果。 */
export interface ParsedJimuMemSearchMeta {
  readonly modeActual?: JimuMemSearchMode;     /** 引擎实际执行的检索模式 */
  readonly warnings: readonly string[];        /** 引擎返回的脱敏告警数组 */
}

/**
 * 校验并归一化 jimumem 检索模式字符串；非法值显式抛出校验异常。
 * @param rawMode 原始模式文本。
 * @returns 合法模式枚举值。
 */
export function normalizeJimuMemSearchMode(rawMode: unknown): JimuMemSearchMode {
  if (rawMode === 'fast' || rawMode === 'hybrid' || rawMode === 'graph') return rawMode;

  throw new Error(`memory：mode 只能为 fast / hybrid / graph，收到：${String(rawMode)}`);
}

/**
 * 将 JimuBots 隔离域映射到 Rust `jimumem` 所需隔离元组（保证 history 查询必带非空 customer）。
 * @param jimuScope JimuBots 文档或检索 scope（如 global / workspace:projA / bot:alpha / session:s1 / knowledge）。
 * @returns Rust 协议隔离四元组。
 */
export function mapJimuScopeToVgrFields(jimuScope: string | undefined): MappedJimuMemScope {
  const cleanScope = (jimuScope ?? 'global').trim();
  if (cleanScope === 'knowledge') return { scope: 'knowledge', bot: '', customer: '', session: '' };

  if (cleanScope.startsWith('bot:')) {
    return {
      scope: 'history',
      bot: cleanScope.slice('bot:'.length).trim(),
      customer: cleanScope,
      session: '',
    };
  }
  if (cleanScope.startsWith('session:')) {
    return {
      scope: 'history',
      bot: '',
      customer: cleanScope,
      session: cleanScope.slice('session:'.length).trim(),
    };
  }

  let effectiveCustomer = 'global';
  if (cleanScope.length > 0) {
    effectiveCustomer = cleanScope;
  }
  return {
    scope: 'history',
    bot: '',
    customer: effectiveCustomer,
    session: '',
  };
}

/**
 * 构造符合 `Checks.checkProgramsConfig` 的 `jimumem` 托管与外部探活配置范例（`config.yaml -> programs`）。
 * @returns 包含托管模式对象、外部探活模式对象及完整 YAML 片段的配置范例。
 */
export function buildJimuMemProgramConfigExample(): JimuMemProgramConfigExample {
  const managed: Record<string, unknown> = {
    name: JIMUMEM_PROGRAM_NAME,
    title: 'JimuMem 向量图谱记忆引擎',
    mode: 'managed',
    enabled: true,
    auto_start: true,
    kill_on_exit: true,
    command: [JIMUMEM_PROGRAM_NAME, 'serve', '--runtime', '{dataDir}', '--port', String(JIMUMEM_DEFAULT_PORT)],
    url: `${JIMUMEM_DEFAULT_ENDPOINT}/`,
    health_url: `${JIMUMEM_DEFAULT_ENDPOINT}/health`,
    window_mode: 'external',
    category: 'memory',
    note: 'Rust VGR 混合记忆检索引擎（默认绑定 :30188，离线时自动无感降级至本地 SQLite FTS5）。',
    probe: {
      type: 'http',
      url: `${JIMUMEM_DEFAULT_ENDPOINT}/health`,
      expect_status: [200],
      interval_ms: 10_000,
      timeout_ms: JIMUMEM_DEFAULT_TIMEOUT_MS,
      allow_lan: false,
    },
  };

  const externalProbe: Record<string, unknown> = {
    name: JIMUMEM_PROGRAM_NAME,
    title: 'JimuMem 向量图谱记忆引擎',
    mode: 'external_probe',
    enabled: true,
    url: `${JIMUMEM_DEFAULT_ENDPOINT}/`,
    health_url: `${JIMUMEM_DEFAULT_ENDPOINT}/health`,
    window_mode: 'external',
    category: 'memory',
    note: '连接本机已独立运行的 jimumem Rust VGR 服务（:30188）。',
    probe: {
      type: 'http',
      url: `${JIMUMEM_DEFAULT_ENDPOINT}/health`,
      expect_status: [200],
      interval_ms: 10_000,
      timeout_ms: JIMUMEM_DEFAULT_TIMEOUT_MS,
      allow_lan: false,
    },
  };

  const yamlText = [
    'programs:',
    `  - name: ${JIMUMEM_PROGRAM_NAME}`,
    '    title: JimuMem 向量图谱记忆引擎',
    '    mode: external_probe',
    '    enabled: true',
    `    url: ${JIMUMEM_DEFAULT_ENDPOINT}/`,
    `    health_url: ${JIMUMEM_DEFAULT_ENDPOINT}/health`,
    '    category: memory',
    '    probe:',
    '      type: http',
    `      url: ${JIMUMEM_DEFAULT_ENDPOINT}/health`,
    '      expect_status: [200]',
    '      interval_ms: 10000',
    `      timeout_ms: ${String(JIMUMEM_DEFAULT_TIMEOUT_MS)}`,
    '      allow_lan: false',
  ].join('\n');

  return {
    managed,
    externalProbe,
    yaml: yamlText,
  };
}

/**
 * 从 `config.yaml` 的 `programs` 配置数组中自动发现已启用的 `jimumem` 服务端点。
 * @param programs 已校验的托管程序配置数组。
 * @returns 规范化的根地址或 undefined。
 */
export function resolveJimuMemEndpointFromPrograms(
  programs: readonly checks.ProgramItemConfig[] | undefined,
): { readonly endpoint: string; readonly allowLan: boolean } | undefined {
  if (programs === undefined || programs.length === 0) return undefined;

  for (const programEntry of programs) {
    if (programEntry.name !== JIMUMEM_PROGRAM_NAME) {
      continue;
    }
    const hasProbeTarget =
      programEntry.probe !== undefined
      || (programEntry.healthUrl !== undefined && programEntry.healthUrl.trim().length > 0);
    if (!programEntry.enabled && !(programEntry.mode === 'managed' && hasProbeTarget)) {
      continue;
    }

    let rawCandidate = programEntry.healthUrl ?? programEntry.url;
    if (rawCandidate === undefined && programEntry.probe !== undefined && programEntry.probe.type === 'http') {
      rawCandidate = programEntry.probe.url;
    }
    if (rawCandidate === undefined && programEntry.probe !== undefined && programEntry.probe.type === 'tcp') {
      let tcpHost = programEntry.probe.host;
      if (tcpHost.includes(':') && !tcpHost.startsWith('[')) {
        tcpHost = `[${tcpHost}]`;
      }
      rawCandidate = `http://${tcpHost}:${String(programEntry.probe.port)}`;
    }
    if (rawCandidate === undefined || rawCandidate.trim().length === 0) return undefined;

    try {
      const parsedUrl = new URL(rawCandidate);
      return {
        endpoint: parsedUrl.origin,
        allowLan: programEntry.probe?.allowLan === true,
      };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * 去除 URL 尾随斜杠并严格通过 SEC-05 受信任本地服务地址校验（放行本机 :30188 与配置白名单，封禁运维控制端口与 SSRF）。
 * @param input 待校验 URL 及白名单选项。
 * @returns 校验通过的规范化根地址（无尾随斜杠）。
 */
export function normalizeAndValidateJimuMemUrl(input: {
  readonly rawUrl: string;                                          /** 待校验根地址或子路径 URL */
  readonly trustedOptions?: security.TrustedLocalServiceOptions;    /** 可选局域网及显式白名单选项 */
}): string {
  const trimmedUrl = input.rawUrl.trim().replace(/\/+$/u, '');
  if (trimmedUrl.length === 0) {
    throw new security.SecurityError('SEC-05', 400, 'jimumem endpoint 不能为空字符串');
  }
  const parsedUrl = security.validateTrustedLocalServiceUrl(trimmedUrl, input.trustedOptions);
  return parsedUrl.toString().replace(/\/+$/u, '');
}

/**
 * 安全解析 Rust `/health`（及轻量 VGR 健康响应）体并执行 SEC-02 脱敏。
 * @param input 响应 JSON 载荷及错误文本脱敏器。
 * @returns 标准 `JimuMemHealthDetail` 或 null。
 */
export function parseJimuMemHealthPayload(input: {
  readonly payload: unknown;                            /** 健康探针 JSON 响应体 */
  readonly scrubText: (rawText: string) => string;      /** 脱敏回调函数 */
}): JimuMemHealthDetail | null {
  if (!checks.isRecord(input.payload)) return null;

  const payload = input.payload;
  const countsMap: Record<string, number> = {};
  if (checks.isRecord(payload.counts)) {
    for (const [countKey, countVal] of Object.entries(payload.counts)) {
      if (typeof countVal === 'number' && Number.isFinite(countVal)) {
        countsMap[countKey] = countVal;
      }
    }
  }

  let embeddingReady = false;
  let embeddingModel = '';
  let embeddingDim = 0;
  let embeddingError = '';
  if (checks.isRecord(payload.embedding)) {
    embeddingReady = payload.embedding.ready === true;
    if (typeof payload.embedding.model === 'string') {
      embeddingModel = input.scrubText(payload.embedding.model.trim());
    }
    if (typeof payload.embedding.dim === 'number' && Number.isFinite(payload.embedding.dim)) {
      embeddingDim = payload.embedding.dim;
    }
    if (typeof payload.embedding.error === 'string') {
      embeddingError = input.scrubText(payload.embedding.error.trim());
    }
  }

  let serviceName = JIMUMEM_PROGRAM_NAME;
  if (typeof payload.service === 'string' && payload.service.trim().length > 0) {
    serviceName = input.scrubText(payload.service.trim());
  }

  let engineVersion = '';
  if (typeof payload.version === 'string') {
    engineVersion = input.scrubText(payload.version.trim());
  }

  let pidVal: number | null = null;
  if (typeof payload.pid === 'number' && Number.isInteger(payload.pid) && payload.pid > 0) {
    pidVal = payload.pid;
  }

  let defaultMode: JimuMemSearchMode = 'hybrid';
  if (payload.defaultMode === 'fast' || payload.defaultMode === 'hybrid' || payload.defaultMode === 'graph') {
    defaultMode = payload.defaultMode;
  }

  let rssMb: number | null = null;
  if (typeof payload.rssMb === 'number' && Number.isFinite(payload.rssMb) && payload.rssMb >= 0) {
    rssMb = payload.rssMb;
  }

  return {
    service: serviceName,
    version: engineVersion,
    pid: pidVal,
    counts: countsMap,
    embeddingReady,
    embeddingModel,
    embeddingDim,
    embeddingError,
    graphEnabled: payload.graph !== false,
    rerankEnabled: payload.rerank === true,
    defaultMode,
    paused: payload.paused === true,
    rssMb,
  };
}

/**
 * 解析外部检索响应中的引擎执行模式与脱敏告警信息。
 * @param input 响应对象与脱敏函数。
 * @returns 模式与告警摘要。
 */
export function parseJimuMemSearchMeta(input: {
  readonly payload: unknown;                            /** 搜索 JSON 响应 */
  readonly scrubText: (rawText: string) => string;      /** 脱敏回调函数 */
}): ParsedJimuMemSearchMeta {
  if (!checks.isRecord(input.payload)) return { warnings: [] };

  let modeActual: JimuMemSearchMode | undefined;
  const rawMode = input.payload.mode;
  if (rawMode === 'fast' || rawMode === 'hybrid' || rawMode === 'graph') {
    modeActual = rawMode;
  }

  const warnings: string[] = [];
  if (Array.isArray(input.payload.warnings)) {
    for (const warningEntry of input.payload.warnings) {
      if (typeof warningEntry === 'string' && warningEntry.trim().length > 0) {
        warnings.push(input.scrubText(warningEntry.trim()));
      }
    }
  }

  return { modeActual, warnings };
}

/**
 * 归一化单条搜索命中中的 docId（兼容 JimuBots `docId`/`doc_id`、字符串 `id` 与 Rust Citation `source`）。
 * @param rawEntry 原始命中记录对象。
 * @returns 非空文档主键或空串。
 */
function extractHitDocId(rawEntry: Record<string, unknown>): string {
  if (typeof rawEntry.docId === 'string' && rawEntry.docId.trim().length > 0) {
    return rawEntry.docId.trim();
  }
  if (typeof rawEntry.doc_id === 'string' && rawEntry.doc_id.trim().length > 0) {
    return rawEntry.doc_id.trim();
  }
  if (typeof rawEntry.id === 'string' && rawEntry.id.trim().length > 0) return rawEntry.id.trim();

  if (typeof rawEntry.source === 'string' && rawEntry.source.trim().length > 0) {
    return rawEntry.source.trim();
  }
  return '';
}

/**
 * 将引擎返回的 scope 还原为 JimuBots 逻辑 scope（兼容 mock 原样 scope 与 Rust history/customer 字段）。
 * @param rawEntry 原始命中对象。
 * @param defaultScope 请求时缺省隔离域。
 * @returns 还原后的 JimuBots scope。
 */
function resolveHitScope(rawEntry: Record<string, unknown>, defaultScope: string): string {
  if (typeof rawEntry.scope !== 'string' || rawEntry.scope.trim().length === 0) return defaultScope;

  const trimmedScope = rawEntry.scope.trim();
  //M Rust Citation 固定返回 scope = "history" | "knowledge" 并用 customer 承载 JimuBots scope。
  if (trimmedScope === 'history') {
    if (typeof rawEntry.customer === 'string' && rawEntry.customer.trim().length > 0) {
      return rawEntry.customer.trim();
    }
    if (typeof rawEntry.bot === 'string' && rawEntry.bot.trim().length > 0) {
      return `bot:${rawEntry.bot.trim()}`;
    }
    return defaultScope;
  }
  return trimmedScope;
}

/**
 * 安全解析 VGR / jimumem `/v1/search` 响应体为标准化命中列表，全部文本强制过 SEC-02 脱敏。
 * @param input 响应对象、默认隔离域及脱敏/标准化回调。
 * @returns 解析并通过脱敏的命中条目数组。
 */
export function parseJimuMemSearchHits(input: {
  readonly payload: unknown;                                                       /** 引擎响应 JSON 对象 */
  readonly defaultScope: string;                                                   /** 请求缺省隔离域 */
  readonly scrubText: (rawText: string) => string;                                 /** SEC-02 文本脱敏函数 */
  readonly sanitizeMeta: (rawMeta: unknown) => Record<string, unknown>;            /** SEC-02 元数据脱敏函数 */
  readonly normalizeTags: (rawTags: unknown) => string[];                          /** 标签归一化函数 */
}): ParsedJimuMemHit[] {
  if (!checks.isRecord(input.payload)) return [];

  const payload = input.payload;
  let rawList: unknown;
  if (Array.isArray(payload.hits)) {
    rawList = payload.hits;
  }
  if (rawList === undefined && Array.isArray(payload.items)) {
    rawList = payload.items;
  }
  if (rawList === undefined && Array.isArray(payload.results)) {
    rawList = payload.results;
  }
  if (!Array.isArray(rawList)) return [];

  const parsedHits: ParsedJimuMemHit[] = [];
  for (const rawEntry of rawList) {
    if (!checks.isRecord(rawEntry)) {
      continue;
    }

    const docId = extractHitDocId(rawEntry);
    if (docId.length === 0) {
      continue;
    }

    let rawContent = '';
    if (typeof rawEntry.content === 'string') {
      rawContent = rawEntry.content;
    }
    if (rawContent.length === 0 && typeof rawEntry.text === 'string') {
      rawContent = rawEntry.text;
    }
    if (rawContent.length === 0 && typeof rawEntry.snippet === 'string') {
      rawContent = rawEntry.snippet;
    }

    const hitScope = resolveHitScope(rawEntry, input.defaultScope);

    let hitTitle = '';
    if (typeof rawEntry.title === 'string') {
      hitTitle = rawEntry.title;
    }

    let hitSource = 'vgr';
    if (typeof rawEntry.originSource === 'string' && rawEntry.originSource.trim().length > 0) {
      hitSource = rawEntry.originSource;
    }
    if (hitSource === 'vgr' && typeof rawEntry.source === 'string' && rawEntry.source.trim().length > 0) {
      hitSource = rawEntry.source;
    }

    let hitStatus: 'active' | 'invalidated' = 'active';
    if (rawEntry.status === 'invalidated') {
      hitStatus = 'invalidated';
    }

    let hitScore = 2;
    if (typeof rawEntry.score === 'number' && Number.isFinite(rawEntry.score)) {
      hitScore = rawEntry.score;
    }

    let hopsUsed = 1;
    const rawHops = rawEntry.hopsUsed ?? rawEntry.hops;
    if (typeof rawHops === 'number' && Number.isInteger(rawHops) && rawHops > 0) {
      hopsUsed = rawHops;
    }

    const relations: string[] = [];
    const rawRel = rawEntry.graphRelations ?? rawEntry.relations;
    if (Array.isArray(rawRel)) {
      for (const relEntry of rawRel) {
        if (typeof relEntry === 'string' && relEntry.trim().length > 0) {
          relations.push(input.scrubText(relEntry.trim()));
        }
      }
    }

    let tags: string[] = [];
    if (Array.isArray(rawEntry.tags)) {
      tags = input.normalizeTags(rawEntry.tags);
    }

    let metadata: Record<string, unknown> = {};
    if (checks.isRecord(rawEntry.metadata)) {
      metadata = input.sanitizeMeta(rawEntry.metadata);
    }
    if (Array.isArray(rawEntry.via)) {
      const cleanVia: string[] = [];
      for (const viaStep of rawEntry.via) {
        if (typeof viaStep === 'string' && viaStep.trim().length > 0) {
          cleanVia.push(input.scrubText(viaStep.trim()));
        }
      }
      if (cleanVia.length > 0) {
        metadata = { ...metadata, jimumemVia: cleanVia };
      }
    }

    parsedHits.push({
      docId,
      scope: hitScope,
      title: input.scrubText(hitTitle),
      content: input.scrubText(rawContent),
      tags,
      source: input.scrubText(hitSource),
      status: hitStatus,
      score: hitScore,
      hopsUsed,
      graphRelations: relations,
      metadata,
    });
  }
  return parsedHits;
}

/**
 * jimumem（Rust VGR）HTTP 协议客户端：统一封装 SEC-05 外链防绕过、超时中止、健康探活与双协议报文适配。
 */
export class JimuMemClient {
  private readonly clientOptions: JimuMemClientOptions;    /** 客户端连接与安全守卫配置 */

  /**
   * 初始化 jimumem HTTP 客户端。
   * @param clientOptions 包含 fetchImpl、SEC-05 选项与超时配置的客户端入参。
   */
  constructor(clientOptions: JimuMemClientOptions) {
    this.clientOptions = clientOptions;
  }

  /**
   * 探测外部 jimumem 引擎健康状态（优先 `/health`，404 时兼容回落 `/v1/health`），任何网络错误绝不抛异常。
   * @param input 含受信任根地址的探活入参。
   * @returns 包含在线状态、耗时与脱敏健康明细的探活结果。
   */
  async probeHealth(input: { readonly endpoint: string }): Promise<JimuMemProbeResult> {
    const startAt = Date.now();
    try {
      let rawPayload: unknown;
      try {
        rawPayload = await this.requestJson({
          endpoint: input.endpoint,
          routePath: '/health',
          method: 'GET',
        });
      } catch (primaryErr: unknown) {
        if (primaryErr instanceof Error && primaryErr.message.includes('HTTP 404')) {
          rawPayload = await this.requestJson({
            endpoint: input.endpoint,
            routePath: '/v1/health',
            method: 'GET',
          });
        }
        if (rawPayload === undefined) {
          throw primaryErr;
        }
      }

      const latencyMs = Math.max(0, Date.now() - startAt);
      if (checks.isRecord(rawPayload) && rawPayload.ok === false) {
        const rawErr = rawPayload.error;
        let reason = 'jimumem 健康检查返回 ok=false';
        if (typeof rawErr === 'string' && rawErr.trim().length > 0) {
          reason = this.clientOptions.scrubErrorText(rawErr.trim());
        }
        return {
          ok: false,
          latencyMs,
          health: parseJimuMemHealthPayload({
            payload: rawPayload,
            scrubText: this.clientOptions.scrubErrorText,
          }),
          error: reason,
        };
      }

      const detail = parseJimuMemHealthPayload({
        payload: rawPayload,
        scrubText: this.clientOptions.scrubErrorText,
      });
      return {
        ok: true,
        latencyMs,
        health: detail,
        error: '',
      };
    } catch (error: unknown) {
      const latencyMs = Math.max(0, Date.now() - startAt);
      const rawSummary = sessionHelpers.getErrorSummary(error);
      return {
        ok: false,
        latencyMs,
        health: null,
        error: this.clientOptions.scrubErrorText(rawSummary),
      };
    }
  }

  /**
   * 向 jimumem `/v1/ingest` 同步推送脱敏文档（同时携带 Rust VGR 必填 `text/at/start/end/customer` 与 JimuBots 字段）。
   * @param input 目标端点与待写入文档集合。
   */
  async ingestDocs(input: JimuMemIngestInput): Promise<void> {
    const formattedDocs = input.docs.map((doc) => {
      const mapped = mapJimuScopeToVgrFields(doc.scope);
      return {
        docId: doc.docId,
        scope: doc.scope,
        vgrScope: mapped.scope,
        bot: mapped.bot,
        customer: mapped.customer,
        session: mapped.session,
        source: doc.docId,
        originSource: doc.source,
        title: doc.title,
        text: doc.content,
        content: doc.content,
        tags: doc.tags,
        version: doc.version,
        metadata: doc.metadata,
        at: doc.updatedAt,
        start: 0,
        end: doc.content.length,
      };
    });

    await this.requestJson({
      endpoint: input.endpoint,
      routePath: '/v1/ingest',
      method: 'POST',
      body: { docs: formattedDocs },
    });
  }

  /**
   * 通知 jimumem `/v1/remove` 摘除指定文档索引（同时兼容 `docId` 与 Rust 必填 `source` 键名）。
   * @param input 目标端点、文档主键及失效原因。
   */
  async removeDoc(input: JimuMemRemoveInput): Promise<void> {
    await this.requestJson({
      endpoint: input.endpoint,
      routePath: '/v1/remove',
      method: 'POST',
      body: {
        docId: input.docId,
        source: input.docId,
        reason: input.reason,
      },
    });
  }

  /**
   * 调用 jimumem `/v1/search` 执行快速/混合/图谱检索，返回原始响应对象供上游解析与本地过滤融合。
   * @param input 检索端点与条件参数对象。
   * @returns 原始响应 JSON 对象。
   */
  async search(input: JimuMemQueryInput): Promise<unknown> {
    const mapped = mapJimuScopeToVgrFields(input.scope);
    const requestPayload: Record<string, unknown> = {
      query: input.query,
      scope: input.scope ?? 'all',
      mode: input.mode,
      tags: input.tags,
      includeInvalidated: input.includeInvalidated,
      hops: input.hops,
      limit: input.limit,
    };

    if (mapped.scope !== 'knowledge') {
      requestPayload.customer = mapped.customer;
    }
    if (mapped.bot.length > 0) {
      requestPayload.bot = mapped.bot;
    }
    if (mapped.session.length > 0) {
      requestPayload.session = mapped.session;
    }

    return this.requestJson({
      endpoint: input.endpoint,
      routePath: '/v1/search',
      method: 'POST',
      body: requestPayload,
    });
  }

  /**
   * 调用 jimumem `/v1/embed` 计算文本本地向量表示（最多 32 条）。
   * @param input 目标端点与文本数组。
   * @returns 向量数组、维度与模型名称。
   */
  async embedTexts(input: JimuMemEmbedInput): Promise<JimuMemEmbedResult> {
    const payload = await this.requestJson({
      endpoint: input.endpoint,
      routePath: '/v1/embed',
      method: 'POST',
      body: { texts: input.texts },
    });
    if (!checks.isRecord(payload) || !Array.isArray(payload.vectors)) {
      throw new Error('jimumem /v1/embed 响应缺少 vectors 数组');
    }

    const vectors: number[][] = [];
    for (const rawVec of payload.vectors) {
      if (!Array.isArray(rawVec)) {
        continue;
      }
      const nums: number[] = [];
      for (const dimVal of rawVec) {
        if (typeof dimVal === 'number' && Number.isFinite(dimVal)) {
          nums.push(dimVal);
        }
      }
      vectors.push(nums);
    }

    let dim = 0;
    if (typeof payload.dim === 'number' && Number.isInteger(payload.dim) && payload.dim >= 0) {
      dim = payload.dim;
    }
    if (dim === 0 && vectors.length > 0) {
      dim = vectors[0]?.length ?? 0;
    }

    let model = '';
    if (typeof payload.model === 'string') {
      model = this.clientOptions.scrubErrorText(payload.model.trim());
    }

    return { vectors, dim, model };
  }

  /**
   * 执行带 SEC-05 全套防护（URL 校验、DNS 解析 IP 复验、redirect: manual、超时中止）的 HTTP JSON 请求。
   * @param input 请求目标、方法与可选 JSON 体。
   * @returns 解析后的响应 JSON 值。
   */
  private async requestJson(input: RequestJsonInput): Promise<unknown> {
    if (this.clientOptions.isDisposed()) {
      throw new Error('memory 服务已停机');
    }

    const targetUrl = `${input.endpoint}${input.routePath}`;
    const parsedUrl = security.validateTrustedLocalServiceUrl(targetUrl, {
      allowLan: this.clientOptions.allowLan,
      trustedLocalServices: this.clientOptions.trustedLocalServices,
    });
    await security.assertSafeResolvedAddress(parsedUrl.hostname, this.clientOptions.lookupFn);

    const controller = new AbortController();
    this.clientOptions.inflightControllers.add(controller);
    const timeoutTimer = setTimeout(() => {
      controller.abort();
    }, this.clientOptions.timeoutMs);
    timeoutTimer.unref();

    const headers: Record<string, string> = {};
    if (input.method === 'POST') {
      headers['content-type'] = 'application/json';
    }
    if (this.clientOptions.authToken !== undefined && this.clientOptions.authToken.length > 0) {
      headers.authorization = `Bearer ${this.clientOptions.authToken}`;
    }

    const requestInit: RequestInit = {
      method: input.method,
      headers,
      signal: controller.signal,
      redirect: 'manual',
    };
    if (input.body !== undefined) {
      requestInit.body = JSON.stringify(input.body);
    }

    try {
      const response = await this.clientOptions.fetchImpl(parsedUrl.toString(), requestInit);
      //G SEC-05：严禁跟随 3xx 重定向跳转。
      security.assertNoOutboundRedirect(response);
      if (!response.ok) {
        throw new Error(`jimumem 响应状态异常 HTTP ${String(response.status)}`);
      }
      const parsedBody = (await response.json()) as unknown;
      return parsedBody;
    } finally {
      clearTimeout(timeoutTimer);
      this.clientOptions.inflightControllers.delete(controller);
    }
  }
}
