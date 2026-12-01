/**
 * JimuBots v0.8 按需向指定远端协同节点广播 `[SYSTEM_NOTICE]` 内部通知的运维 CLI 脚本：
 * 1. 仅在管理员需要下发能力更新或策略通知时手工调用（绝不随常规服务重启自动触发）；
 * 2. 通过 `POST /api/relay/peer-send` 逐一精准投递，自动附加 `[SYSTEM_NOTICE]` 清晰前缀标签；
 * 3. 严守零硬编码（`#188`）：全部目标节点、服务地址与 Bearer 令牌均经命令行或环境变量注入。
 *
 * 用法：
 *   bun scripts/Broadcast_Workers.ts --workers WorkerA,WorkerB --message "通知正文" \
 *     [--from PrimaryHub] [--url http://127.0.0.1:30186] [--token <Bearer>] [--dry-run]
 */

/** 默认发送方中控节点标识。 */
const DEFAULT_FROM_WORKER = 'PrimaryHub';

/** 默认 JimuBots v0.8 本地服务地址。 */
const DEFAULT_BASE_URL = 'http://127.0.0.1:30186';

/** 系统通知标准前缀标签。 */
export const SYSTEM_NOTICE_PREFIX = '[SYSTEM_NOTICE]';

/** 单次 HTTP 广播请求超时（毫秒）。 */
const REQUEST_TIMEOUT_MS = 15_000;

/** 命令行使用说明文本。 */
const BROADCAST_USAGE = [
  '用法：',
  '  bun scripts/Broadcast_Workers.ts --workers WorkerA,WorkerB --message "通知内容"'
    + ' [--from PrimaryHub] [--url http://127.0.0.1:30186] [--token <Bearer>] [--dry-run]',
  '',
  '参数：',
  '  --workers <list>   必填，逗号分隔的目标 workerId 列表（自动去重与去空白）',
  '  --message <text>   必填，系统通知正文（自动前置 [SYSTEM_NOTICE] 标签）',
  '  --from <worker>    可选，发送方节点名（默认读取 JIMUBOTS_FROM_WORKER 或 PrimaryHub）',
  '  --url <baseUrl>    可选，服务基址（默认读取 JIMUBOTS_URL 或 http://127.0.0.1:30186）',
  '  --token <bearer>   可选，Bearer 认证令牌（默认读取 JIMUBOTS_TOKEN）',
  '  --dry-run          仅预览待发载荷，不实际发起 HTTP 请求',
  '  -h, --help         显示本帮助信息',
].join('\n');

/** 解析后的按需系统广播 CLI 配置对象。 */
export interface BroadcastCliOptions {
  readonly workers: readonly string[];    /** 去重后的目标 workerId 列表 */
  readonly message: string;               /** 已附加 [SYSTEM_NOTICE] 前缀的完整通知正文 */
  readonly fromWorker: string;            /** 发送方节点标识 */
  readonly baseUrl: string;               /** 归一化后的 JimuBots 服务基址 */
  readonly token: string;                 /** 可选 Bearer 令牌 */
  readonly dryRun: boolean;               /** 是否仅预演不实际发送 */
  readonly showHelp: boolean;             /** 是否请求打印帮助文案 */
}

/** 单个目标节点的广播投递回执结果。 */
export interface BroadcastWorkerDeliveryResult {
  readonly workerId: string;       /** 目标消费节点 ID */
  readonly ok: boolean;            /** 本次投递是否成功 */
  readonly statusCode: number;     /** HTTP 响应状态码（网络异常或 dryRun 时为 0） */
  readonly messageId?: number;     /** 服务端落库的 relay_messages 主键 ID */
  readonly error?: string;         /** 失败时的精简错误说明 */
}

/** `parseBroadcastCliArgs` 单对象入参（遵循 `#783` 对象型入参规范）。 */
export interface ParseBroadcastCliArgsInput {
  readonly args: readonly string[];                           /** 命令行参数数组 */
  readonly env?: Readonly<Record<string, string | undefined>>; /** 可选环境变量字典 */
}

/** `broadcastSystemNotice` 单对象入参（遵循 `#783` 对象型入参规范）。 */
export interface BroadcastSystemNoticeInput {
  readonly options: BroadcastCliOptions;                      /** 校验后的广播配置 */
  readonly fetchImpl?: typeof fetch;                          /** 可选测试注入的 fetch 实现 */
}

/**
 * 读取 `--flag value` 或 `--flag=value` 形式的命令行参数值，缺失时抛错。
 * @param input 包含参数列表、当前下标与参数名的单对象入参。
 * @returns 解析出的字符串值与消费后的下标。
 */
function readFlagValue(input: {
  readonly rawArgs: readonly string[];    /** 原始命令行参数数组 */
  readonly index: number;                 /** 当前参数下标 */
  readonly flag: string;                  /** 参数标志名称 */
}): { readonly value: string; readonly nextIndex: number } {
  const current = input.rawArgs[input.index] ?? '';
  const eqPrefix = `${input.flag}=`;
  if (current.startsWith(eqPrefix)) {
    return { value: current.slice(eqPrefix.length), nextIndex: input.index };
  }

  const nextVal = input.rawArgs[input.index + 1];
  if (nextVal === undefined || nextVal.startsWith('--')) {
    throw new Error(`${input.flag} 缺少参数值`);
  }
  return { value: nextVal, nextIndex: input.index + 1 };
}

/**
 * 归一化服务基址并校验以 `http://` 或 `https://` 开头。
 * @param rawUrl 原始服务地址文本。
 * @returns 去除末尾斜杠的合法基址字符串。
 */
function normalizeServiceUrl(rawUrl: string): string {
  const cleaned = rawUrl.trim().replace(/\/+$/u, '');
  if (!cleaned.startsWith('http://') && !cleaned.startsWith('https://')) {
    throw new Error(`--url 必须以 http:// 或 https:// 开头，收到：${rawUrl}`);
  }
  return cleaned;
}

/**
 * 解析逗号分隔的目标 workerId 列表并去重、禁空与禁控制字符。
 * @param rawWorkers 原始 `--workers` 字符串。
 * @returns 去重后的合法目标 workerId 数组。
 */
function parseWorkerList(rawWorkers: string): string[] {
  const seen = new Set<string>();
  const workers: string[] = [];
  for (const part of rawWorkers.split(',')) {
    const clean = part.trim();
    if (clean.length === 0) {
      continue;
    }
    if (/[\0\r\n]/u.test(clean)) {
      throw new Error(`--workers 包含非法控制字符：${clean}`);
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      workers.push(clean);
    }
  }
  return workers;
}

/**
 * 确保系统通知正文带有清晰的 `[SYSTEM_NOTICE]` 前缀标签（已存在时不重复叠加）。
 * @param rawMessage 原始通知文本。
 * @returns 规范化后的系统通知正文。
 */
export function formatSystemNoticeText(rawMessage: string): string {
  const trimmed = rawMessage.trim();
  if (trimmed.length === 0) {
    throw new Error('--message 不能为空');
  }
  if (trimmed.startsWith(SYSTEM_NOTICE_PREFIX)) return trimmed;

  return `${SYSTEM_NOTICE_PREFIX} ${trimmed}`;
}

/**
 * 解析并校验 `Broadcast_Workers.ts` 命令行参数与环境变量。
 * @param input 命令行参数数组与可选环境变量对象（单对象入参 `#783`）。
 * @returns 归一化广播配置对象。
 */
export function parseBroadcastCliArgs(input: ParseBroadcastCliArgsInput): BroadcastCliOptions {
  const env = input.env ?? process.env;
  let fromWorker = DEFAULT_FROM_WORKER;
  if (typeof env.JIMUBOTS_FROM_WORKER === 'string' && env.JIMUBOTS_FROM_WORKER.trim().length > 0) {
    fromWorker = env.JIMUBOTS_FROM_WORKER.trim();
  }

  let baseUrl = DEFAULT_BASE_URL;
  if (typeof env.JIMUBOTS_URL === 'string' && env.JIMUBOTS_URL.trim().length > 0) {
    baseUrl = env.JIMUBOTS_URL.trim();
  }

  let token = '';
  if (typeof env.JIMUBOTS_TOKEN === 'string') {
    token = env.JIMUBOTS_TOKEN.trim();
  }

  let rawWorkers = '';
  let rawMessage = '';
  let dryRun = false;

  for (let idx = 0; idx < input.args.length; idx += 1) {
    const arg = input.args[idx] ?? '';
    if (arg === '-h' || arg === '--help') {
      return {
        workers: [],
        message: '',
        fromWorker,
        baseUrl: normalizeServiceUrl(baseUrl),
        token,
        dryRun: false,
        showHelp: true,
      };
    }
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--workers' || arg.startsWith('--workers=')) {
      const read = readFlagValue({ rawArgs: input.args, index: idx, flag: '--workers' });
      rawWorkers = read.value;
      idx = read.nextIndex;
      continue;
    }
    if (arg === '--message' || arg.startsWith('--message=')) {
      const read = readFlagValue({ rawArgs: input.args, index: idx, flag: '--message' });
      rawMessage = read.value;
      idx = read.nextIndex;
      continue;
    }
    if (arg === '--from' || arg.startsWith('--from=')) {
      const read = readFlagValue({ rawArgs: input.args, index: idx, flag: '--from' });
      fromWorker = read.value.trim();
      idx = read.nextIndex;
      continue;
    }
    if (arg === '--url' || arg.startsWith('--url=')) {
      const read = readFlagValue({ rawArgs: input.args, index: idx, flag: '--url' });
      baseUrl = read.value;
      idx = read.nextIndex;
      continue;
    }
    if (arg === '--token' || arg.startsWith('--token=')) {
      const read = readFlagValue({ rawArgs: input.args, index: idx, flag: '--token' });
      token = read.value.trim();
      idx = read.nextIndex;
      continue;
    }
    throw new Error(`未知参数：${arg}`);
  }

  const workers = parseWorkerList(rawWorkers);
  if (workers.length === 0) {
    throw new Error('必须通过 --workers 指定至少一个目标节点（例如 --workers WorkerA,WorkerB）');
  }
  if (fromWorker.length === 0 || /[\0\r\n]/u.test(fromWorker)) {
    throw new Error('--from 发送方节点名称非法或为空');
  }
  if (workers.includes(fromWorker)) {
    throw new Error(`--workers 中不能包含发送方自身节点：${fromWorker}`);
  }

  return {
    workers,
    message: formatSystemNoticeText(rawMessage),
    fromWorker,
    baseUrl: normalizeServiceUrl(baseUrl),
    token,
    dryRun,
    showHelp: false,
  };
}

/**
 * 通过 `POST /api/relay/peer-send` 向全部指定节点依次投递 `[SYSTEM_NOTICE]` 内部通知。
 * @param input 广播配置与可选测试 fetch 实现（单对象入参 `#783`）。
 * @returns 每个目标节点的投递结果数组。
 */
export async function broadcastSystemNotice(
  input: BroadcastSystemNoticeInput,
): Promise<readonly BroadcastWorkerDeliveryResult[]> {
  const { options } = input;
  const fetchFn = input.fetchImpl ?? fetch;
  const endpointUrl = `${options.baseUrl}/api/relay/peer-send`;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (options.token.length > 0) {
    headers.authorization = `Bearer ${options.token}`;
  }

  const results: BroadcastWorkerDeliveryResult[] = [];
  for (const targetWorker of options.workers) {
    if (options.dryRun) {
      results.push({
        workerId: targetWorker,
        ok: true,
        statusCode: 0,
      });
      continue;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, REQUEST_TIMEOUT_MS);

    try {
      const response = await fetchFn(endpointUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          fromWorker: options.fromWorker,
          toWorker: targetWorker,
          text: options.message,
        }),
        signal: controller.signal,
      });
      const rawText = await response.text();
      let parsedBody: Record<string, unknown> | undefined;
      try {
        const parsed: unknown = JSON.parse(rawText);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          parsedBody = parsed as Record<string, unknown>;
        }
      } catch {
        //G 非 JSON 响应体时保留原文用于错误摘要。
      }

      if (!response.ok || parsedBody?.ok !== true) {
        let errorMsg = `HTTP ${String(response.status)}`;
        if (typeof parsedBody?.error === 'string' && parsedBody.error.trim().length > 0) {
          errorMsg = parsedBody.error.trim();
        }
        results.push({
          workerId: targetWorker,
          ok: false,
          statusCode: response.status,
          error: errorMsg,
        });
        continue;
      }

      let messageId: number | undefined;
      const msgObj = parsedBody.message;
      if (msgObj !== null && typeof msgObj === 'object' && !Array.isArray(msgObj)) {
        const candidateId = (msgObj as Record<string, unknown>).id;
        if (typeof candidateId === 'number' && Number.isSafeInteger(candidateId)) {
          messageId = candidateId;
        }
      }
      results.push({
        workerId: targetWorker,
        ok: true,
        statusCode: response.status,
        messageId,
      });
    } catch (thrownErr: unknown) {
      let errText = String(thrownErr);
      if (thrownErr instanceof Error) {
        errText = thrownErr.message;
      }
      results.push({
        workerId: targetWorker,
        ok: false,
        statusCode: 0,
        error: errText,
      });
    } finally {
      clearTimeout(timer);
    }
  }
  return results;
}

/** CLI 主入口：解析参数并执行按需 `[SYSTEM_NOTICE]` 广播。 */
async function main(): Promise<void> {
  const options = parseBroadcastCliArgs({
    args: process.argv.slice(2),
    env: process.env,
  });
  if (options.showHelp) {
    console.log(BROADCAST_USAGE);
    return;
  }

  const deliveries = await broadcastSystemNotice({ options });
  let failedCount = 0;
  for (const item of deliveries) {
    if (options.dryRun) {
      console.log(`[dry-run] ${options.fromWorker} -> ${item.workerId}: ${options.message}`);
      continue;
    }
    if (item.ok) {
      let idTag = '';
      if (item.messageId !== undefined) {
        idTag = ` (#${String(item.messageId)})`;
      }
      console.log(`[broadcast] OK ${options.fromWorker} -> ${item.workerId}${idTag}`);
      continue;
    }
    failedCount += 1;
    console.error(`[broadcast] FAIL ${options.fromWorker} -> ${item.workerId}: ${item.error ?? 'unknown error'}`);
  }
  if (failedCount > 0) {
    process.exit(1);
  }
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    let detail = String(err);
    if (err instanceof Error) {
      detail = err.message;
    }
    console.error(`[broadcast] 参数或执行错误：${detail}`);
    process.exit(1);
  });
}
