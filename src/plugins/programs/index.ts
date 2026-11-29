/**
 * 外部服务托管与探活统一插件（Cordis Service: programs）：
 * 1. 探活优先统一模型（Probe-First Hybrid）：凡登记 `probe` 或 `healthUrl` 的条目（含 `managed` 与 `external_probe`），
 *    只要端口/API 探活连通且非本容器派生子进程（`child === undefined`），即标为 `running` + `detectedExternal`
 *    并拦截 `start` 防撞车、`stop/restart` 返回 409 `external_not_controllable`；外部关闭后恢复 `stopped` 允许拉起；
 * 2. `managed` 模式：按 config.yaml 自动拉起外部服务（如 FRPC、工作台）、基于 SEC-05 探活与同生共死清理（0 孤儿残留）；
 * 3. `external_probe` 模式：纳管外部独立运行服务（如 AOBB :30098 控制台），启停返回 409，disposeAll 绝不触碰外部进程；
 * 4. 控制接口统一收紧为 SEC-01 requireBossAdmin，快照同时输出 status 与向后兼容 state 及 category/icon/note 元数据。
 */
import * as childProcess from 'node:child_process';
import * as fsSync from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import * as cordis from 'cordis';
import type { FastifyReply } from 'fastify';
import type { JimuHttpServer } from '../../Server.ts';
import * as checks from '../../utils/Checks.ts';
import type { ProgramItemConfig, ProgramMode, ProgramProbeConfig, ProgramWindowMode } from '../../utils/Checks.ts';
import * as netProxy from '../../utils/NetProxy.ts';
import * as security from '../../utils/Security.ts';
import * as sessionHelpers from '../../utils/SessionHelpers.ts';
import type { PluginContract } from '../Contract.ts';

/** 插件唯一标识名称。 */
export const name = 'programs';

/** 插件语义化版本号。 */
export const version = '0.8.1';

/** Cordis 注入依赖（需等待 resources 骨架服务就绪）。 */
export const inject = ['resources'] as const;

/** 10 秒可读静态插件契约（纯编译期校验对象字面量，零运行时开销）。 */
export const contract = {
  identity: {
    name,
    version,
    layer: 'L1',
    summary: '外部托管程序拉起、探活优先双模管理、周期健康巡检与同生共死清理插件',
  },
  entry: {
    function: 'apply',
    inject,
    optionalInject: [],
    coreServices: ['resources'],
  },
  reads: {
    configKeys: ['config.programs', 'config.raw.programs'],
    envVars: ['*sanitized'],
    tables: [],
    events: ['http/register', 'ready', 'config/reloaded'],
  },
  writes: {
    tables: [],
    sessionMetaKeys: [],
    spawnsSessions: [],
    events: [],
    services: ['programs'],
  },
  exits: {
    routes: [
      'GET /api/programs',
      'POST /api/programs/:name/start',
      'POST /api/programs/:name/stop',
      'POST /api/programs/:name/restart',
      'POST /api/programs/:name/probe',
    ],
    tools: [],
    gates: [],
    lifecycle: 'restart-only',
  },
  cleanup: 'ctx.effect 调用 disposeAll() 清除健康巡检定时器、注销 process.exit 监听并中止/回收托管子进程；HTTP 路由与 ready 需重启生效。',
} as const satisfies PluginContract;

declare module 'cordis' {
  interface Context {
    programs: ProgramsService;  /** 外部托管程序与只读探活服务 */
  }
}

/** 仓库根目录绝对路径推导（用于校验 cwd 回溯不得越出仓根）。 */
const REPO_ROOT_DIR = path.resolve(import.meta.dirname, '..', '..', '..');

/** 启动阶段等待 healthUrl 就绪的总超时时间（毫秒）。 */
const STARTUP_HEALTH_TIMEOUT_MS = 30_000;

/** 启动阶段轮询探活间隔（毫秒）。 */
const HEALTH_POLL_INTERVAL_MS = 150;

/** 单次 HTTP 健康探活请求默认超时时间（毫秒）。 */
const HEALTH_PROBE_REQUEST_TIMEOUT_MS = 2_000;

/** 运行期后台周期健康巡检默认基线间隔（毫秒）。 */
const PERIODIC_HEALTH_INTERVAL_MS = 10_000;

/** 未配置 healthUrl 时，spawn 后短暂观察进程未秒退的稳定窗口（毫秒）。 */
const NO_HEALTH_SETTLE_DELAY_MS = 80;

/** 发送 SIGTERM 后等待托管子进程优雅退出的宽限期（毫秒）。 */
const GRACEFUL_STOP_TIMEOUT_MS = 1_500;

/** 强杀子进程（taskkill / SIGKILL）后等待退出的兜底超时（毫秒）。 */
const FORCE_KILL_WAIT_TIMEOUT_MS = 2_000;

/** 子进程 stderr 尾部诊断日志最大保留字符数（防长跑内存膨胀）。 */
const MAX_STDERR_TAIL_CHARS = 2_000;

/** 运行期连续健康探活失败触发降级为 unhealthy 的阈值次数。 */
const MAX_PERIODIC_HEALTH_FAILURES = 3;

/** 探活或周期巡检最大并发槽位数。 */
const MAX_PROBE_CONCURRENCY = 4;

/** 宿主进程中需默认从托管子进程剥离的敏感凭据环境变量命名模式（防止宿主机 AI 密钥、云凭据、连接串或服务令牌意外泄漏）。 */
const SENSITIVE_HOST_ENV_KEY_RE = new RegExp(
  [
    '(?:^|_)(?:API_KEY|SECRET|SECRET_KEY|PRIVATE_KEY|PASSWORD|PASSWD|TOKEN|COOKIE)$',
    '(?:^|_)CREDENTIAL',
    '^AWS_SECRET',
    '^(?:DATABASE|REDIS)_URL$',
    '^JIMUBOTS_.*TOKEN$',
  ].join('|'),
  'iu',
);

/** 子进程脱敏环境变量构造入参（遵循 `#783`）。 */
export interface BuildSanitizedChildEnvInput {
  readonly hostEnv?: NodeJS.ProcessEnv;                        /** 宿主原始环境变量（缺省读取 process.env） */
  readonly explicitEnv?: Readonly<Record<string, string>>;     /** 程序配置中显式声明的环境变量覆盖映射 */
}

/**
 * 判断环境变量键名是否命中宿主敏感凭据模式（需默认从托管子进程隔离剥离）。
 * @param envKey 环境变量键名。
 * @returns 命中敏感凭据模式返回 true。
 */
export function isSensitiveHostEnvKey(envKey: string): boolean {
  return SENSITIVE_HOST_ENV_KEY_RE.test(envKey);
}

/**
 * 构造托管子进程脱敏环境变量表：
 * 先从宿主 `hostEnv` 剔除敏感凭据（`*_API_KEY`/`*_TOKEN`/`AWS_SECRET*`/`DATABASE_URL`/`REDIS_URL`/`*_CREDENTIAL*`/`*_COOKIE`），
 * 并在遍历宿主与叠加程序显式 `explicitEnv` 时均执行大小写去重（删旧键再写新键，绝不残留双键）。
 * @param input 包含可选宿主环境变量与程序显式环境变量的参数对象。
 * @returns 可安全传递给 `child_process.spawn` 的子进程环境变量对象。
 */
export function buildSanitizedChildEnv(input: BuildSanitizedChildEnvInput = {}): NodeJS.ProcessEnv {
  const sourceHostEnv = input.hostEnv ?? process.env;
  const sanitizedEnv: NodeJS.ProcessEnv = {};
  const lowerToCanonicalKey = new Map<string, string>();

  for (const [envKey, envValue] of Object.entries(sourceHostEnv)) {
    if (envValue === undefined) {
      continue;
    }
    if (checks.RESERVED_PROTO_KEYS.has(envKey)) {
      continue;
    }
    if (isSensitiveHostEnvKey(envKey)) {
      continue;
    }
    const lowerKey = envKey.toLowerCase();
    const existingHostKey = lowerToCanonicalKey.get(lowerKey);
    if (existingHostKey !== undefined && existingHostKey !== envKey) {
      delete sanitizedEnv[existingHostKey];
    }
    sanitizedEnv[envKey] = envValue;
    lowerToCanonicalKey.set(lowerKey, envKey);
  }

  if (input.explicitEnv !== undefined) {
    for (const [explicitKey, explicitValue] of Object.entries(input.explicitEnv)) {
      if (checks.RESERVED_PROTO_KEYS.has(explicitKey)) {
        continue;
      }
      if (typeof explicitValue !== 'string') {
        continue;
      }
      const lowerExplicitKey = explicitKey.toLowerCase();
      const existingConflictKey = lowerToCanonicalKey.get(lowerExplicitKey);
      if (existingConflictKey !== undefined && existingConflictKey !== explicitKey) {
        delete sanitizedEnv[existingConflictKey];
      }
      sanitizedEnv[explicitKey] = explicitValue;
      lowerToCanonicalKey.set(lowerExplicitKey, explicitKey);
    }
  }

  return sanitizedEnv;
}

/**
 * 从未知对象中安全提取纯字符串键值环境变量映射（跳过原型保留键与非字符串值）。
 * @param rawEnv 原始配置中的 `env` 字段值。
 * @returns 规范化字符串映射，无有效条目时返回 undefined。
 */
function extractStringEnvMap(rawEnv: unknown): Record<string, string> | undefined {
  if (!checks.isRecord(rawEnv)) return undefined;

  const extracted: Record<string, string> = {};
  let entryCount = 0;
  for (const [envKey, envValue] of Object.entries(rawEnv)) {
    if (checks.RESERVED_PROTO_KEYS.has(envKey)) {
      continue;
    }
    const cleanKey = envKey.trim();
    if (cleanKey.length === 0) {
      continue;
    }
    if (typeof envValue === 'string') {
      extracted[cleanKey] = envValue;
      entryCount += 1;
      continue;
    }
    if (typeof envValue === 'number' || typeof envValue === 'boolean') {
      extracted[cleanKey] = String(envValue);
      entryCount += 1;
    }
  }
  if (entryCount === 0) return undefined;

  return extracted;
}

/** 托管或外部探活程序当前运行状态。 */
export type ProgramRuntimeStatus = 'unknown' | 'stopped' | 'starting' | 'running' | 'unhealthy' | 'failed';

/** 程序控制边界异常（如对 external_probe 调用启停返回 409 external_not_controllable）。 */
export class ProgramControlError extends Error {
  readonly statusCode: number;    /** 建议映射的 HTTP 响应状态码 */
  readonly code: string;          /** 结构化错误码 */

  /**
   * 构造程序控制边界异常实例。
   * @param statusCode HTTP 状态码。
   * @param code 错误标识码。
   * @param message 中文错误描述。
   */
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'ProgramControlError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** 托管或外部探活程序运行时快照（供 HTTP 接口、托盘菜单与壳子窗口管理器读取）。 */
export interface ProgramSnapshot {
  readonly name: string;                         /** 程序唯一名称 */
  readonly title: string;                        /** 界面与托盘显示名称 */
  readonly mode: ProgramMode;                    /** 管理模式（managed / external_probe） */
  readonly controllable: boolean;                /** 是否可由 JimuBots 执行启停控制 */
  readonly hasProbe: boolean;                    /** 是否已配置探活目标（probe 或 healthUrl） */
  readonly detectedExternal: boolean;            /** 是否为探活发现的外部独立运行进程 */
  readonly enabled: boolean;                     /** 是否在配置中启用 */
  readonly status: ProgramRuntimeStatus;         /** 当前运行态（unknown/stopped/starting/running/unhealthy/failed） */
  readonly state: ProgramRuntimeStatus;          /** 向后兼容状态字段（与 status 一致，供壳子托盘解析） */
  readonly pid: number | null;                   /** 存活子进程 PID（未运行或 external_probe 为 null） */
  readonly url: string | null;                   /** 可选界面访问地址 */
  readonly healthUrl: string | null;             /** 可选健康探活地址 */
  readonly windowMode: ProgramWindowMode;        /** 窗口打开模式（embedded/detachable/external） */
  readonly autoStart: boolean;                   /** 是否随 JimuBots 自动拉起 */
  readonly killOnExit: boolean;                  /** 主服务退出时是否连带终止子进程 */
  readonly category: string | null;              /** 可选展示分类元数据 */
  readonly icon: string | null;                  /** 可选展示图标元数据 */
  readonly note: string | null;                  /** 可选补充备注说明 */
  readonly startedAt: number | null;             /** 最近一次拉起的毫秒时间戳 */
  readonly lastError: string;                    /** 最近一次错误摘要（无错误为空串） */
  readonly restartCount: number;                 /** 累计重启次数 */
  readonly lastProbeAt: number | null;           /** 最近一次探活完成毫秒时间戳 */
  readonly lastProbeLatencyMs: number | null;    /** 最近一次探活耗时毫秒数 */
}

/** 内部程序可变状态记录。 */
interface ManagedProgramEntry {
  config: ProgramItemConfig;                       /** 当前生效的配置快照 */
  status: ProgramRuntimeStatus;                    /** 运行状态 */
  child: childProcess.ChildProcess | undefined;    /** 底层 Node ChildProcess 句柄 */
  pid: number | null;                              /** 当前子进程 PID */
  startedAt: number | null;                        /** 最近启动时间戳 */
  lastError: string;                               /** 最近错误描述 */
  restartCount: number;                            /** 累计重启计数 */
  hasStartedOnce: boolean;                         /** 是否已启动过至少一次 */
  intentionalStop: boolean;                        /** 是否为主动停止/关闭（区分意外崩溃） */
  exitPromise: Promise<void> | undefined;          /** 等待当前子进程彻底退出的 Promise */
  startupAbort: AbortController | undefined;       /** 启动期探活中止控制器 */
  stderrTail: string;                              /** 子进程 stderr 尾部缓冲（仅诊断用） */
  healthFailureStreak: number;                     /** 周期探活连续失败次数 */
  lastProbeAt: number | null;                      /** 最近探活完成毫秒时间戳 */
  lastProbeLatencyMs: number | null;               /** 最近探活耗时毫秒数 */
  lastProbeAttemptAt: number;                      /** 最近探活发起毫秒时间戳 */
  hasProbeSucceededOnce: boolean;                  /** 外部探活条目是否曾成功连通至少一次 */
  detectedExternal: boolean;                       /** 是否为探活发现的外部独立运行进程 */
}

/** 单次探活执行结果。 */
interface ProbeAttemptOutcome {
  readonly ok: boolean;              /** 是否判定为健康存活 */
  readonly errorSummary: string;     /** 失败时的脱敏错误类别摘要（绝不回显响应体） */
  readonly latencyMs: number;        /** 本次探活耗时毫秒数 */
}

/**
 * 判断指定 PID 对应的操作系统进程是否仍然存活。
 * @param pid 目标进程号。
 * @returns 存活返回 true，已退出（ESRCH）返回 false。
 */
function isProcessAlive(pid: number): boolean {
  //M 发送信号 0 仅探测 PID 是否仍由系统调度，不实际终止进程。
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * 可被 AbortSignal 提前唤醒的轻量延时等待（timer 自动 unref 并清理监听器）。
 * @param delayMs 等待毫秒数。
 * @param signal 可选外部中止信号。
 * @returns 完整等待结束返回 true，被中止返回 false。
 */
async function sleepWithAbort(delayMs: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted === true) return false;

  return new Promise<boolean>((resolve) => {
    let settled = false;
    //M 幂等结束等待并释放定时器与信号监听器，防止事件监听器泄漏。
    const finish = (completed: boolean): void => {
      if (settled) return;

      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(completed);
    };
    const onAbort = (): void => {
      finish(false);
    };
    const timer = setTimeout(() => {
      finish(true);
    }, delayMs);
    //M 定时器 unref，避免进程关停时被未触发的探活延时拖住无法退出。
    timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 在指定超时时间窗口内等待子进程退出 Promise 完成。
 * @param exitPromise 子进程退出 Promise。
 * @param timeoutMs 最大等待毫秒数。
 * @returns 超时前成功退出返回 true。
 */
async function waitForExitWithin(exitPromise: Promise<void>, timeoutMs: number): Promise<boolean> {
  let exited = false;
  //M 子进程提前退出或超时竞态完成后立即中止超时定时器，防止残留空转定时器。
  const controller = new AbortController();
  const exitWatcher = exitPromise.then(() => {
    exited = true;
    controller.abort();
  });
  const timeoutWatcher = sleepWithAbort(timeoutMs, controller.signal);
  await Promise.race([exitWatcher, timeoutWatcher]);
  controller.abort();
  return exited;
}

/**
 * 按平台强制终止进程（树）：Windows 使用 taskkill /PID /T /F 杀净整棵子进程树，POSIX 发送 SIGKILL。
 * @param pid 目标子进程 PID。
 * @param child 可选 ChildProcess 句柄。
 */
function forceKillPidTree(pid: number, child?: childProcess.ChildProcess): void {
  //M Windows 必须携带 /T 递归连带杀净孙子进程，避免脱离控制台产生孤儿进程。
  if (process.platform === 'win32') {
    try {
      childProcess.spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {
      //G taskkill 调用失败时回退到底层句柄强杀。
    }
    try {
      child?.kill('SIGKILL');
    } catch {
      //G 进程可能已在 taskkill 执行瞬间退出。
    }
    return;
  }

  //M POSIX 平台直接发送 SIGKILL 强制收割。
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    //G 忽略已退出的 ESRCH 错误。
  }
}

/**
 * 优雅终止并兜底强杀子进程（确保返回时子进程已真正退出，0 孤儿残留）。
 * @param child 子进程句柄。
 * @param exitPromise 绑定于 spawn 时刻的退出 Promise。
 */
async function killProcessTreeAsync(
  child: childProcess.ChildProcess,
  exitPromise: Promise<void>,
): Promise<void> {
  const pid = child.pid;
  if (pid === undefined || !isProcessAlive(pid)) {
    await waitForExitWithin(exitPromise, 100);
    return;
  }

  //M 1. 先发送 SIGTERM 通知子服务优雅收尾（关闭监听套接字并落盘）。
  try {
    child.kill('SIGTERM');
  } catch {
    //G 进程可能已退出，继续进入存活核验。
  }

  const exitedGracefully = await waitForExitWithin(exitPromise, GRACEFUL_STOP_TIMEOUT_MS);
  if (exitedGracefully && !isProcessAlive(pid)) return;

  //M 2. 宽限期后仍存活：Windows 杀净进程树，POSIX 发送 SIGKILL 强杀并等待彻底退出。
  forceKillPidTree(pid, child);
  await waitForExitWithin(exitPromise, FORCE_KILL_WAIT_TIMEOUT_MS);
}

/**
 * 向缓冲末尾追加子进程诊断日志并截断至固定上限，防止内存无限增长。
 * @param currentTail 当前尾部日志文本。
 * @param chunk 新收到的数据块。
 * @returns 截断后的尾部文本。
 */
function appendBoundedTail(currentTail: string, chunk: Buffer | string): string {
  const combined = currentTail + chunk.toString();
  if (combined.length <= MAX_STDERR_TAIL_CHARS) return combined;

  return combined.slice(-MAX_STDERR_TAIL_CHARS);
}

/**
 * 比较两份可选 ProgramProbeConfig 是否完全等价。
 * @param prevProbe 旧探活配置。
 * @param nextProbe 新探活配置。
 * @returns 等价返回 true。
 */
function isSameProbeConfig(
  prevProbe: ProgramProbeConfig | undefined,
  nextProbe: ProgramProbeConfig | undefined,
): boolean {
  if (prevProbe === undefined && nextProbe === undefined) return true;
  if (prevProbe === undefined || nextProbe === undefined) return false;
  if (prevProbe.type !== nextProbe.type) return false;
  if (prevProbe.host !== nextProbe.host) return false;
  if (prevProbe.port !== nextProbe.port) return false;
  if (prevProbe.url !== nextProbe.url) return false;
  if (prevProbe.intervalMs !== nextProbe.intervalMs) return false;
  if (prevProbe.timeoutMs !== nextProbe.timeoutMs) return false;
  if (prevProbe.allowLan !== nextProbe.allowLan) return false;
  if (prevProbe.expectStatus.length !== nextProbe.expectStatus.length) return false;

  for (let idx = 0; idx < prevProbe.expectStatus.length; idx += 1) {
    if (prevProbe.expectStatus[idx] !== nextProbe.expectStatus[idx]) return false;
  }
  return true;
}

/**
 * 比较两份可选程序显式环境变量映射是否完全一致（用于配置热重载检测 `programs[].env` 变更）。
 * @param prevEnv 旧环境变量映射。
 * @param nextEnv 新环境变量映射。
 * @returns 键值完全一致返回 true。
 */
function isSameEnvConfig(
  prevEnv: Readonly<Record<string, string>> | undefined,
  nextEnv: Readonly<Record<string, string>> | undefined,
): boolean {
  const prevEntries = Object.entries(prevEnv ?? {});
  const nextEntries = Object.entries(nextEnv ?? {});
  if (prevEntries.length !== nextEntries.length) return false;

  const nextMap = nextEnv ?? {};
  for (const [envKey, envVal] of prevEntries) {
    if (!Object.prototype.hasOwnProperty.call(nextMap, envKey)) return false;
    if (nextMap[envKey] !== envVal) return false;
  }
  return true;
}

/**
 * 比较两份程序启动或探活关键配置是否一致（用于 config/reloaded 时保留未改动的存活服务）。
 * @param prevConfig 旧配置。
 * @param nextConfig 新配置。
 * @returns mode、cwd、env、healthUrl、probe 与 command 均一致返回 true。
 */
export function isSameLaunchConfig(prevConfig: ProgramItemConfig, nextConfig: ProgramItemConfig): boolean {
  if (prevConfig.mode !== nextConfig.mode) return false;
  if (prevConfig.cwd !== nextConfig.cwd) return false;
  if (!isSameEnvConfig(prevConfig.env, nextConfig.env)) return false;
  if (prevConfig.healthUrl !== nextConfig.healthUrl) return false;
  if (!isSameProbeConfig(prevConfig.probe, nextConfig.probe)) return false;
  if (prevConfig.command.length !== nextConfig.command.length) return false;

  for (let idx = 0; idx < prevConfig.command.length; idx += 1) {
    if (prevConfig.command[idx] !== nextConfig.command[idx]) return false;
  }
  return true;
}

/**
 * 解析启动可执行文件（当配置使用 bun 时，必须解析出真实的 bun.exe，规避 PATH 中的 bun.cmd 壳脚本）。
 * @param rawCommandBin 配置命令首项。
 * @returns 可直接传给 spawn（shell=false）的可执行文件名称或路径。
 */
function resolveExecutable(rawCommandBin: string): string {
  if (rawCommandBin !== 'bun' || typeof Bun === 'undefined') return rawCommandBin;

  //M 首选 PATH 中的真实 bun.exe：shell=false 的 spawn 无法执行 bun.cmd / bun 这类壳脚本。
  const directExe = Bun.which('bun.exe');
  if (directExe !== null) return directExe;

  //M 回退：若 PATH 只命中 bun.cmd 壳脚本，则按 npm 全局包布局推导同目录下的真实 bun.exe。
  const resolvedShim = Bun.which('bun');
  if (resolvedShim !== null) {
    const candidateExe = path.join(path.dirname(resolvedShim), 'node_modules', 'bun', 'bin', 'bun.exe');
    if (fsSync.existsSync(candidateExe)) return candidateExe;
  }

  //M 末位回退：当前进程本身运行在 Bun 内核中时，直接复用 process.execPath。
  if (path.basename(process.execPath).toLowerCase().includes('bun')) return process.execPath;

  return rawCommandBin;
}

/**
 * 判断真实解析路径是否严格位于允许的根目录之内（SEC-03 防符号链接逃逸）。
 * @param realTarget 已 realpath 的目标路径。
 * @param realRoot 已 realpath 的根目录。
 * @returns 位于根目录内返回 true。
 */
function isRealPathInside(realTarget: string, realRoot: string): boolean {
  let prefix = realRoot + path.sep;
  if (realRoot.endsWith(path.sep)) {
    prefix = realRoot;
  }
  return realTarget === realRoot || realTarget.startsWith(prefix);
}

/**
 * 将底层探活异常归一化为安全脱敏的短错误分类编码（绝不暴露上游响应体）。
 * @param error 捕获的异常。
 * @returns 错误类别标签。
 */
function classifyProbeError(error: unknown): string {
  if (error instanceof security.SecurityError) return error.code;

  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.message.toLowerCase().includes('timeout')) {
      return 'timeout';
    }
    if (error.message.includes('ECONNREFUSED')) return 'refused';
  }
  return 'probe_failed';
}

/**
 * 执行一次轻量 TCP 端口连通性探活（仅握手即销毁套接字，不发送/接收应用数据）。
 * @param host 目标主机。
 * @param port 目标端口。
 * @param timeoutMs 超时毫秒数。
 * @param parentSignal 可选上层中止信号。
 * @returns 探活结果与耗时。
 */
async function probeTcpOnce(
  host: string,
  port: number,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<ProbeAttemptOutcome> {
  const startAt = Date.now();
  if (parentSignal?.aborted === true) return { ok: false, errorSummary: 'aborted', latencyMs: 0 };

  return new Promise<ProbeAttemptOutcome>((resolve) => {
    const socket = new net.Socket();
    let settled = false;

    /** 幂等销毁套接字与定时/中止监听器并收口返回。 */
    const finish = (ok: boolean, errorSummary: string): void => {
      if (settled) return;

      settled = true;
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onAbort);
      socket.removeAllListeners();
      socket.destroy();
      resolve({
        ok,
        errorSummary,
        latencyMs: Math.max(0, Date.now() - startAt),
      });
    };

    const onAbort = (): void => {
      finish(false, 'aborted');
    };
    const timer = setTimeout(() => {
      finish(false, 'timeout');
    }, timeoutMs);
    timer.unref();
    parentSignal?.addEventListener('abort', onAbort, { once: true });

    socket.once('connect', () => {
      finish(true, '');
    });
    socket.once('error', (err: Error) => {
      if (err.message.includes('ECONNREFUSED')) {
        finish(false, 'refused');
        return;
      }
      finish(false, 'probe_failed');
    });
    socket.connect({ host, port });
  });
}

/**
 * 执行一次单向直连 HTTP 健康探活（强制 fetchLoopbackDirect + redirect: manual，绝不读取/回传响应体）。
 * @param input 探活 URL、期望状态码、超时、局域网开关与可选中止信号。
 * @returns 探活结果与耗时。
 */
async function probeHttpOnce(input: {
  readonly url: string;                        /** HTTP 探活目标地址 */
  readonly expectStatus: readonly number[];    /** 显式期望状态码集合（空表示默认 2xx） */
  readonly timeoutMs: number;                  /** 单次请求超时毫秒数 */
  readonly allowLan: boolean;                  /** 是否允许局域网目标 */
  readonly parentSignal?: AbortSignal;         /** 可选上层中止信号 */
}): Promise<ProbeAttemptOutcome> {
  const startAt = Date.now();
  if (input.parentSignal?.aborted === true) {
    return { ok: false, errorSummary: 'aborted', latencyMs: 0 };
  }

  const requestController = new AbortController();
  const onParentAbort = (): void => {
    requestController.abort();
  };
  const timeoutTimer = setTimeout(() => {
    requestController.abort();
  }, input.timeoutMs);
  timeoutTimer.unref();
  input.parentSignal?.addEventListener('abort', onParentAbort, { once: true });

  try {
    const parsedTarget = security.validateProbeTarget(input.url, {
      allowLan: input.allowLan,
      allowQuery: true,
    });
    await security.assertSafeResolvedAddress(parsedTarget.hostname);

    //G 强制使用 fetchLoopbackDirect（proxy: false 绕过环境 HTTP_PROXY）且禁止跟随 3xx 重定向。
    const response = await netProxy.fetchLoopbackDirect(parsedTarget.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal: requestController.signal,
    });
    //G 立即丢弃并关闭响应体，绝不读取或回传任何上游正文内容，杜绝读型 SSRF。
    await response.body?.cancel().catch(() => undefined);

    let healthy = response.status >= 200 && response.status < 300;
    if (input.expectStatus.length > 0) {
      healthy = input.expectStatus.includes(response.status);
    }

    const latencyMs = Math.max(0, Date.now() - startAt);
    if (healthy) return { ok: true, errorSummary: '', latencyMs };

    return { ok: false, errorSummary: `status_${String(response.status)}`, latencyMs };
  } catch (error: unknown) {
    return {
      ok: false,
      errorSummary: classifyProbeError(error),
      latencyMs: Math.max(0, Date.now() - startAt),
    };
  } finally {
    clearTimeout(timeoutTimer);
    input.parentSignal?.removeEventListener('abort', onParentAbort);
  }
}

/**
 * 依据程序配置的 probe 或 healthUrl 执行单次探活（统一分派 TCP 与 HTTP 直连探活）。
 * @param cfg 程序配置条目。
 * @param parentSignal 可选上层中止信号。
 * @returns 探活结果，无探活目标时返回 undefined。
 */
async function probeConfigOnce(
  cfg: ProgramItemConfig,
  parentSignal?: AbortSignal,
): Promise<ProbeAttemptOutcome | undefined> {
  if (cfg.probe !== undefined) {
    if (cfg.probe.type === 'tcp') {
      return probeTcpOnce(cfg.probe.host, cfg.probe.port, cfg.probe.timeoutMs, parentSignal);
    }
    return probeHttpOnce({
      url: cfg.probe.url,
      expectStatus: cfg.probe.expectStatus,
      timeoutMs: cfg.probe.timeoutMs,
      allowLan: cfg.probe.allowLan,
      parentSignal,
    });
  }

  if (cfg.healthUrl !== undefined) {
    return probeHttpOnce({
      url: cfg.healthUrl,
      expectStatus: [],
      timeoutMs: HEALTH_PROBE_REQUEST_TIMEOUT_MS,
      allowLan: false,
      parentSignal,
    });
  }
  return undefined;
}

/**
 * 判断程序配置是否登记了探活目标（probe 或 healthUrl）。
 * @param programCfg 程序配置条目。
 * @returns 已配置任意探活目标返回 true。
 */
function hasProbeTarget(programCfg: ProgramItemConfig): boolean {
  return programCfg.probe !== undefined || programCfg.healthUrl !== undefined;
}

/**
 * 按受控并发度批处理执行异步任务列表（限制探活最大并发 ≤ 4）。
 * @param items 输入项数组。
 * @param concurrency 最大并发度。
 * @param worker 异步执行函数。
 */
async function runWithConcurrencyLimit<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;

  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;

  /** 单个工作协程从共享游标领取任务直至队列清空。 */
  const pump = async (): Promise<void> => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      await worker(items[idx]);
    }
  };

  const workers: Array<Promise<void>> = [];
  for (let i = 0; i < limit; i += 1) {
    workers.push(pump());
  }
  await Promise.all(workers);
}

/**
 * 将内部 ManagedProgramEntry 转换为对外只读 ProgramSnapshot（支持按角色脱敏探活地址）。
 * @param entry 程序内部运行记录。
 * @param redactProbeDetails 是否隐藏内部 healthUrl 探活细节（非 boss 角色）。
 * @returns 对外暴露的状态快照。
 */
function toProgramSnapshot(entry: ManagedProgramEntry, redactProbeDetails = false): ProgramSnapshot {
  let visibleHealthUrl: string | null = entry.config.healthUrl ?? null;
  if (redactProbeDetails) {
    visibleHealthUrl = null;
  }

  const isExternalDetected = entry.config.mode === 'managed' && entry.child === undefined && entry.detectedExternal;
  const isControllable = entry.config.mode === 'managed' && !isExternalDetected;
  return {
    name: entry.config.name,                          /** 程序唯一标识名 */
    title: entry.config.title,                        /** 托盘与窗口展示标题 */
    mode: entry.config.mode,                          /** 管理模式（managed / external_probe） */
    controllable: isControllable,                     /** 是否可由 JimuBots 启停控制 */
    hasProbe: hasProbeTarget(entry.config),           /** 是否已配置探活目标（probe 或 healthUrl） */
    detectedExternal: isExternalDetected,             /** 是否为探活发现的外部独立运行进程 */
    enabled: entry.config.enabled,                    /** 是否在配置中启用 */
    status: entry.status,                             /** 当前运行状态 */
    state: entry.status,                              /** 向后兼容状态字段（与 status 保持一致） */
    pid: entry.pid,                                   /** 当前存活子进程 PID（未运行为 null） */
    url: entry.config.url ?? null,                    /** 可选 Web 界面访问地址 */
    healthUrl: visibleHealthUrl,                      /** 可选 HTTP 健康探活地址（非 boss 脱敏为 null） */
    windowMode: entry.config.windowMode,              /** 窗口打开模式 */
    autoStart: entry.config.autoStart,                /** 是否随主服务自动拉起 */
    killOnExit: entry.config.killOnExit,              /** 主服务退出时是否连带强杀 */
    category: entry.config.category ?? null,          /** 可选展示分类元数据 */
    icon: entry.config.icon ?? null,                  /** 可选展示图标元数据 */
    note: entry.config.note ?? null,                  /** 可选补充备注说明 */
    startedAt: entry.startedAt,                       /** 最近启动毫秒时间戳 */
    lastError: entry.lastError,                       /** 最近一次失败原因摘要 */
    restartCount: entry.restartCount,                 /** 累计重启次数 */
    lastProbeAt: entry.lastProbeAt,                   /** 最近探活完成毫秒时间戳 */
    lastProbeLatencyMs: entry.lastProbeLatencyMs,     /** 最近探活耗时毫秒数 */
  };
}

/**
 * 外部服务托管与探活双模服务（Cordis Service: programs）：
 * 统一管理自托管子进程生命周期、只读外部进程周期探活、热重载同步、SEC-01 控制接口以及同生共死进程清理。
 */
export class ProgramsService extends cordis.Service {
  private readonly programEntries = new Map<string, ManagedProgramEntry>();    /** 程序名 → 运行态与子进程记录 */
  private readonly opQueue = new sessionHelpers.SerialKeyQueue();              /** 按程序名串行化启停/重载队列锁 */
  private healthTimer: ReturnType<typeof setInterval> | undefined;             /** 周期健康探活定时器 */
  private healthTickIntervalMs = PERIODIC_HEALTH_INTERVAL_MS;                  /** 当前生效的巡检滴答周期 */
  private isDisposing = false;                                                 /** 容器是否已进入关停清理流程 */
  private readonly boundProcessExit: () => void;                               /** 进程意外退出兜底清理回调引用 */

  /**
   * 初始化外部服务托管插件：加载初始配置、挂载路由、监听 ready 与配置热刷新，并注册同生共死清理钩子。
   * @param ctx Cordis 上下文句柄。
   */
  constructor(ctx: cordis.Context) {
    super(ctx, 'programs');
    //M 绑定进程级意外退出回调引用，以便容器正常 disposeAll 时能精确解除注册。
    this.boundProcessExit = (): void => {
      this.handleUnexpectedProcessExit();
    };
    this.loadInitialEntries();

    //M 挂接 /api/programs 及启停/探活控制 HTTP 路由。
    ctx.on('http/register', (server: JimuHttpServer) => {
      this.registerRoutes(server);
    });
    //M 主服务全部就绪后启动周期探活巡检、立即首探外部服务并并行拉起 autoStart 托管程序。
    ctx.on('ready', () => {
      this.startPeriodicHealthCheck();
      void this.probeExternalPrograms();
      void this.startAutoPrograms();
    });
    //M 配置重载时按需平滑同步增删改托管与探活条目集合。
    ctx.on('config/reloaded', (nextConfig: checks.JimuConfig) => {
      void this.syncFromConfig(nextConfig);
    });

    //M 同生共死防孤儿双保险：正常卸载走异步 disposeAll，进程骤停走同步 exit 强杀（仅 managed）。
    process.once('exit', this.boundProcessExit);
    ctx.effect(() => {
      return async () => {
        await this.disposeAll();
      };
    });
  }

  /**
   * 列出当前全部托管与外部探活程序的运行状态快照（按 config.yaml 声明顺序）。
   * @param options 可选视角脱敏参数（非 boss 隐藏 healthUrl）。
   * @returns 程序状态快照数组。
   */
  listPrograms(options?: { readonly redactProbeDetails?: boolean }): ProgramSnapshot[] {
    const snapshots: ProgramSnapshot[] = [];
    const shouldRedact = options?.redactProbeDetails === true;
    for (const programEntry of this.programEntries.values()) {
      snapshots.push(toProgramSnapshot(programEntry, shouldRedact));
    }
    return snapshots;
  }

  /**
   * 按名称查询单个程序当前状态快照。
   * @param programName 程序标识名。
   * @returns 状态快照，未配置则返回 undefined。
   */
  getProgram(programName: string): ProgramSnapshot | undefined {
    const cleanName = programName.trim();
    const programEntry = this.programEntries.get(cleanName);
    if (programEntry === undefined) return undefined;

    return toProgramSnapshot(programEntry);
  }

  /**
   * 启动全部已启用且配置了 autoStart 的 managed 托管程序（跳过 external_probe）。
   */
  async startAutoPrograms(): Promise<void> {
    if (this.isDisposing) return;

    const autoStartNames: string[] = [];
    for (const programEntry of this.programEntries.values()) {
      if (programEntry.config.mode === 'managed' && programEntry.config.enabled && programEntry.config.autoStart) {
        autoStartNames.push(programEntry.config.name);
      }
    }

    await Promise.all(
      autoStartNames.map(async (programName) => {
        try {
          await this.startProgram(programName);
        } catch {
          //G 单程序拉起失败已记录至 lastError 与 failed 状态，不拖垮主服务和其他托管服务。
        }
      }),
    );
  }

  /**
   * 立即对全部外部探活条目及配置了 probe/healthUrl 的非本容器托管条目执行一轮并发受控探活（≤ 4 并发）。
   */
  async probeExternalPrograms(): Promise<void> {
    if (this.isDisposing) return;

    const targetNames: string[] = [];
    for (const programEntry of this.programEntries.values()) {
      if (programEntry.config.mode === 'external_probe' && programEntry.config.enabled) {
        targetNames.push(programEntry.config.name);
        continue;
      }
      if (
        programEntry.config.mode === 'managed'
        && programEntry.child === undefined
        && hasProbeTarget(programEntry.config)
      ) {
        targetNames.push(programEntry.config.name);
      }
    }

    await runWithConcurrencyLimit(targetNames, MAX_PROBE_CONCURRENCY, async (programName) => {
      if (this.isDisposing) return;

      try {
        await this.probeProgram(programName);
      } catch {
        //G 单条目探活失败已收敛于条目状态，不阻塞其余探活条目。
      }
    });
  }

  /**
   * 对指定程序执行一次即时探活并刷新其状态与耗时指标。
   * 除 external_probe 外，所有配置了 probe/healthUrl 且非本容器子进程托管（child === undefined）的 managed 条目均支持探活。
   * @param programName 程序标识名。
   * @returns 更新后的程序状态快照。
   */
  async probeProgram(programName: string): Promise<ProgramSnapshot> {
    const cleanName = programName.trim();
    return this.opQueue.run(cleanName, async () => {
      const programEntry = this.requireEntry(cleanName);
      if (this.isDisposing) return toProgramSnapshot(programEntry);

      const isHybridProbeManaged =
        programEntry.config.mode === 'managed'
        && programEntry.child === undefined
        && hasProbeTarget(programEntry.config);
      if (!programEntry.config.enabled && !isHybridProbeManaged) {
        throw new ProgramControlError(400, 'program_disabled', `程序 ${cleanName} 当前已在配置中禁用（enabled: false）`);
      }

      const probeStartMs = Date.now();
      programEntry.lastProbeAttemptAt = probeStartMs;
      const outcome = await probeConfigOnce(programEntry.config);
      if (outcome === undefined) {
        throw new ProgramControlError(400, 'probe_not_configured', `程序 ${cleanName} 未配置探活目标（probe/healthUrl）`);
      }

      this.applyProbeOutcome(programEntry, outcome);
      return toProgramSnapshot(programEntry);
    });
  }

  /**
   * 拉起指定托管程序（幂等：自有子进程 running 或外部探活已存活时直接返回当前状态不重复 spawn 撞车；external_probe 返回 409）。
   * @param programName 托管程序标识名。
   * @returns 启动后状态快照。
   */
  async startProgram(programName: string): Promise<ProgramSnapshot> {
    const cleanName = programName.trim();
    return this.opQueue.run(cleanName, async () => {
      const programEntry = this.requireEntry(cleanName);
      this.assertControllableEntry(programEntry);
      if (this.isDisposing) return toProgramSnapshot(programEntry);

      //G 1. 幂等防重拉：自有托管子进程仍处于 running/starting/unhealthy 且 PID 存活时直接返回快照。
      if (
        (programEntry.status === 'running' || programEntry.status === 'starting' || programEntry.status === 'unhealthy')
        && programEntry.pid !== null
        && isProcessAlive(programEntry.pid)
      ) {
        return toProgramSnapshot(programEntry);
      }

      //G 2. 探活优先防撞车：非本容器拉起但配置了 probe/healthUrl 时，先探活确认外部未存活再拉起。
      if (programEntry.child === undefined && hasProbeTarget(programEntry.config)) {
        programEntry.lastProbeAttemptAt = Date.now();
        const preLaunchOutcome = await probeConfigOnce(programEntry.config);
        if (this.isDisposing) return toProgramSnapshot(programEntry);

        if (preLaunchOutcome !== undefined && preLaunchOutcome.ok) {
          this.applyProbeOutcome(programEntry, preLaunchOutcome);
          return toProgramSnapshot(programEntry);
        }
        if (preLaunchOutcome !== undefined && programEntry.detectedExternal) {
          this.applyProbeOutcome(programEntry, preLaunchOutcome);
        }
      }

      if (!programEntry.config.enabled) {
        throw new ProgramControlError(400, 'program_disabled', `托管程序 ${cleanName} 当前已在配置中禁用（enabled: false）`);
      }

      //M 非首次启动则视为重新拉起，累加重启次数便于托盘排查。
      if (programEntry.hasStartedOnce) {
        programEntry.restartCount += 1;
      }
      await this.launchEntryLocked(programEntry);
      return toProgramSnapshot(programEntry);
    });
  }

  /**
   * 优雅停止指定托管程序（external_probe 或外部独立运行进程返回 409 external_not_controllable，绝不误杀）。
   * @param programName 托管程序标识名。
   * @returns 停止后状态快照。
   */
  async stopProgram(programName: string): Promise<ProgramSnapshot> {
    const cleanName = programName.trim();
    return this.opQueue.run(cleanName, async () => {
      const programEntry = this.requireEntry(cleanName);
      this.assertControllableEntry(programEntry);
      if (programEntry.child === undefined && programEntry.detectedExternal) {
        throw new ProgramControlError(
          409,
          'external_not_controllable',
          `程序 ${cleanName} 由外部独立启动，当前仅处于探活观测态，不可由此处强杀停止`,
        );
      }

      await this.stopEntryLocked(programEntry);
      return toProgramSnapshot(programEntry);
    });
  }

  /**
   * 重启指定托管程序（先彻底停止旧进程再重新拉起，并递增 restartCount；external_probe 或外部运行态返回 409）。
   * @param programName 托管程序标识名。
   * @returns 重启后状态快照。
   */
  async restartProgram(programName: string): Promise<ProgramSnapshot> {
    const cleanName = programName.trim();
    return this.opQueue.run(cleanName, async () => {
      const programEntry = this.requireEntry(cleanName);
      this.assertControllableEntry(programEntry);
      if (this.isDisposing) return toProgramSnapshot(programEntry);

      if (programEntry.child === undefined && programEntry.detectedExternal) {
        throw new ProgramControlError(
          409,
          'external_not_controllable',
          `程序 ${cleanName} 由外部独立启动，当前仅处于探活观测态，不可由此处强杀重启`,
        );
      }
      if (programEntry.child === undefined && hasProbeTarget(programEntry.config)) {
        programEntry.lastProbeAttemptAt = Date.now();
        const preRestartOutcome = await probeConfigOnce(programEntry.config);
        if (this.isDisposing) return toProgramSnapshot(programEntry);

        if (preRestartOutcome !== undefined && preRestartOutcome.ok) {
          this.applyProbeOutcome(programEntry, preRestartOutcome);
          throw new ProgramControlError(
            409,
            'external_not_controllable',
            `程序 ${cleanName} 正在由外部独立运行，不可由此处强杀重启`,
          );
        }
      }
      if (!programEntry.config.enabled) {
        throw new ProgramControlError(400, 'program_disabled', `托管程序 ${cleanName} 当前已在配置中禁用（enabled: false）`);
      }

      await this.stopEntryLocked(programEntry);
      programEntry.restartCount += 1;
      await this.launchEntryLocked(programEntry);
      return toProgramSnapshot(programEntry);
    });
  }

  /**
   * 响应 config/reloaded 热刷新托管与探活程序集合：
   * 保留未改动的存活服务、停掉已移除或禁用服务、重拉启动命令变更项、自动拉起/探活新增启用项。
   * @param nextConfig 最新配置快照（缺省读取 ctx.resources.config）。
   */
  async syncFromConfig(nextConfig?: checks.JimuConfig): Promise<void> {
    if (this.isDisposing) return;

    await this.opQueue.run('__sync__', async () => {
      if (this.isDisposing) return;

      const activeConfig = nextConfig ?? this.ctx.resources.config;
      const nextConfigMap = new Map<string, ProgramItemConfig>(
        activeConfig.programs.map((programItem) => [programItem.name, programItem]),
      );
      const removedNames: string[] = [];
      for (const existingName of this.programEntries.keys()) {
        if (!nextConfigMap.has(existingName)) {
          removedNames.push(existingName);
        }
      }

      //M 1. 先停掉已从配置中移除的托管服务（跳过 external_probe 与外部探活进程）并移除条目。
      await Promise.all(
        removedNames.map(async (removedName) => {
          await this.opQueue.run(removedName, async () => {
            const existingEntry = this.programEntries.get(removedName);
            if (existingEntry === undefined) return;

            if (existingEntry.config.mode === 'managed' && existingEntry.child !== undefined) {
              await this.stopEntryLocked(existingEntry);
            }
            this.programEntries.delete(removedName);
          });
        }),
      );

      //M 2. 按新配置顺序对齐：未改动存活服务不重拉，禁用或变更项先停，新增/新启用项纳入拉起或首探。
      const toStartNames: string[] = [];
      const toProbeNames: string[] = [];
      const reorderedEntries = new Map<string, ManagedProgramEntry>();
      for (const nextProgramCfg of activeConfig.programs) {
        const existingEntry = this.programEntries.get(nextProgramCfg.name);
        if (existingEntry === undefined) {
          const createdEntry = this.createInitialEntry(nextProgramCfg);
          reorderedEntries.set(nextProgramCfg.name, createdEntry);
          if (nextProgramCfg.mode === 'managed' && nextProgramCfg.enabled && nextProgramCfg.autoStart) {
            toStartNames.push(nextProgramCfg.name);
          }
          if (
            nextProgramCfg.mode === 'managed'
            && !(nextProgramCfg.enabled && nextProgramCfg.autoStart)
            && hasProbeTarget(nextProgramCfg)
          ) {
            toProbeNames.push(nextProgramCfg.name);
          }
          if (nextProgramCfg.mode === 'external_probe' && nextProgramCfg.enabled) {
            toProbeNames.push(nextProgramCfg.name);
          }
          continue;
        }

        reorderedEntries.set(nextProgramCfg.name, existingEntry);
        await this.opQueue.run(nextProgramCfg.name, async () => {
          const prevCfg = existingEntry.config;
          const launchChanged = !isSameLaunchConfig(prevCfg, nextProgramCfg);
          const wasManaged = prevCfg.mode === 'managed';
          const isManagedLive =
            wasManaged
            && (existingEntry.status === 'running'
              || existingEntry.status === 'starting'
              || existingEntry.status === 'unhealthy')
            && existingEntry.pid !== null
            && isProcessAlive(existingEntry.pid);

          //M 若从 managed 切为 external_probe 或在 managed 下禁用/改启动参数，先彻底收割旧托管子进程。
          if (wasManaged && (!nextProgramCfg.enabled || nextProgramCfg.mode === 'external_probe' || launchChanged)) {
            if (isManagedLive || existingEntry.child !== undefined) {
              await this.stopEntryLocked(existingEntry);
            }
          }

          existingEntry.config = nextProgramCfg;
          if (nextProgramCfg.mode === 'external_probe') {
            existingEntry.detectedExternal = false;
            if (!nextProgramCfg.enabled) {
              existingEntry.status = 'stopped';
              existingEntry.lastError = '';
              existingEntry.healthFailureStreak = 0;
              return;
            }
            if (launchChanged || !prevCfg.enabled || prevCfg.mode !== 'external_probe') {
              existingEntry.status = 'unknown';
              existingEntry.lastError = '';
              existingEntry.healthFailureStreak = 0;
              existingEntry.hasProbeSucceededOnce = false;
              toProbeNames.push(nextProgramCfg.name);
            }
            return;
          }

          if (launchChanged && existingEntry.child === undefined) {
            existingEntry.detectedExternal = false;
            existingEntry.status = 'stopped';
            existingEntry.lastError = '';
            existingEntry.healthFailureStreak = 0;
          }
          if (!nextProgramCfg.enabled) {
            if (launchChanged && existingEntry.child === undefined && hasProbeTarget(nextProgramCfg)) {
              toProbeNames.push(nextProgramCfg.name);
            }
            return;
          }
          if (isManagedLive && !launchChanged) return;

          if (nextProgramCfg.autoStart) {
            toStartNames.push(nextProgramCfg.name);
            return;
          }
          if (existingEntry.child === undefined && hasProbeTarget(nextProgramCfg)) {
            toProbeNames.push(nextProgramCfg.name);
          }
        });
      }

      //M 3. 原子替换条目的声明顺序，确保 /api/programs 列表与 config.yaml 顺序一致。
      this.programEntries.clear();
      for (const [programName, programEntry] of reorderedEntries.entries()) {
        this.programEntries.set(programName, programEntry);
      }

      if (this.isDisposing) return;

      if (this.healthTimer !== undefined) {
        this.restartPeriodicHealthCheck();
      }

      //M 4. 并行拉起新启用 managed 服务与立即首探新启用 external_probe 服务。
      await Promise.all([
        ...toStartNames.map(async (programName) => {
          try {
            await this.startProgram(programName);
          } catch {
            //G 单程序拉起失败已记录至条目状态。
          }
        }),
        runWithConcurrencyLimit(toProbeNames, MAX_PROBE_CONCURRENCY, async (programName) => {
          try {
            await this.probeProgram(programName);
          } catch {
            //G 单条目探活失败已收敛于条目状态。
          }
        }),
      ]);
    });
  }

  /**
   * 销毁容器时的同生共死清理：停止定时器、中止全部探活、仅清理 managed 且 killOnExit !== false 的子进程，跳过 external_probe。
   */
  async disposeAll(): Promise<void> {
    if (this.isDisposing) return;

    //M 1. 置位停机标志，清理周期探活定时器与进程级 exit 兜底钩子。
    this.isDisposing = true;
    if (this.healthTimer !== undefined) {
      clearInterval(this.healthTimer);
      this.healthTimer = undefined;
    }
    process.off('exit', this.boundProcessExit);

    //M 2. 立即中止所有正在进行的启动期探活循环；仅收集 managed 且 killOnExit === true 的清理列表。
    const cleanupNames: string[] = [];
    for (const programEntry of this.programEntries.values()) {
      programEntry.startupAbort?.abort();
      if (programEntry.config.mode === 'managed' && programEntry.config.killOnExit) {
        cleanupNames.push(programEntry.config.name);
      }
    }

    //M 3. 并行杀净所有托管子进程树并等其彻底退出，external_probe 外部进程绝不触碰。
    await Promise.all(
      cleanupNames.map(async (programName) => {
        await this.opQueue.run(programName, async () => {
          const programEntry = this.programEntries.get(programName);
          if (programEntry === undefined || programEntry.config.mode !== 'managed') return;

          await this.stopEntryLocked(programEntry);
        });
      }),
    );
  }

  /**
   * 从 Resources 初始配置创建运行态条目（managed 初始 stopped；external_probe 初始 unknown）。
   */
  private loadInitialEntries(): void {
    for (const programCfg of this.ctx.resources.config.programs) {
      this.programEntries.set(programCfg.name, this.createInitialEntry(programCfg));
    }
  }

  /**
   * 构造单个托管或外部探活程序的初始状态对象。
   * @param programCfg 已通过 Checks 校验的程序配置。
   * @returns 初始 ManagedProgramEntry。
   */
  private createInitialEntry(programCfg: ProgramItemConfig): ManagedProgramEntry {
    let initialStatus: ProgramRuntimeStatus = 'stopped';
    if (programCfg.mode === 'external_probe' && programCfg.enabled) {
      initialStatus = 'unknown';
    }

    return {
      config: programCfg,              /** 当前生效的程序配置 */
      status: initialStatus,           /** 初始状态（managed 为 stopped，启用 external_probe 为 unknown） */
      child: undefined,                /** 尚未派生子进程句柄 */
      pid: null,                       /** 未分配子进程 PID */
      startedAt: null,                 /** 尚未启动过 */
      lastError: '',                   /** 无错误摘要 */
      restartCount: 0,                 /** 初始重启计数归零 */
      hasStartedOnce: false,           /** 尚未执行过首次启动 */
      intentionalStop: false,          /** 非主动停止标志 */
      exitPromise: undefined,          /** 无子进程退出等待期 */
      startupAbort: undefined,         /** 无启动探活控制器 */
      stderrTail: '',                  /** 诊断日志尾部缓冲区置空 */
      healthFailureStreak: 0,          /** 连续健康探活失败计数归零 */
      lastProbeAt: null,               /** 尚未完成过探活 */
      lastProbeLatencyMs: null,        /** 尚无探活耗时 */
      lastProbeAttemptAt: 0,           /** 尚无探活发起时间戳 */
      hasProbeSucceededOnce: false,    /** 尚未探活成功过 */
      detectedExternal: false,         /** 尚未发现外部运行进程 */
    };
  }

  /**
   * 查找并断言指定名称的程序条目存在。
   * @param programName 程序标识名。
   * @returns 对应的 ManagedProgramEntry。
   */
  private requireEntry(programName: string): ManagedProgramEntry {
    const programEntry = this.programEntries.get(programName);
    if (programEntry === undefined) {
      throw new Error(`未找到托管程序：${programName}`);
    }
    return programEntry;
  }

  /**
   * 校验目标条目属于受托管模式（external_probe 禁止启停操作，抛出 409 external_not_controllable）。
   * @param programEntry 程序内部条目。
   */
  private assertControllableEntry(programEntry: ManagedProgramEntry): void {
    if (programEntry.config.mode === 'external_probe') {
      throw new ProgramControlError(
        409,
        'external_not_controllable',
        `外部探活程序 ${programEntry.config.name} 仅支持只读探活，不支持启停控制`,
      );
    }
  }

  /**
   * 将单次探活结果应用到程序条目状态机（支持外部发现态、running ⇄ unhealthy 滞回与 stopped 恢复）。
   * @param programEntry 程序内部条目。
   * @param outcome 本次探活结果。
   * @param options 可选来源标记（periodic=true 时对外部发现态应用 3 次失败滞回，手动探活立即收敛）。
   */
  private applyProbeOutcome(
    programEntry: ManagedProgramEntry,
    outcome: ProbeAttemptOutcome,
    options?: { readonly periodic?: boolean },
  ): void {
    programEntry.lastProbeAt = Date.now();
    programEntry.lastProbeLatencyMs = outcome.latencyMs;

    if (outcome.ok) {
      programEntry.healthFailureStreak = 0;
      programEntry.hasProbeSucceededOnce = true;
      programEntry.status = 'running';
      programEntry.lastError = '';
      if (programEntry.config.mode === 'managed' && programEntry.child === undefined) {
        programEntry.detectedExternal = true;
      }
      return;
    }

    if (programEntry.config.mode === 'external_probe') {
      if (!programEntry.hasProbeSucceededOnce) {
        programEntry.status = 'stopped';
        programEntry.lastError = outcome.errorSummary;
        return;
      }

      programEntry.healthFailureStreak += 1;
      if (programEntry.healthFailureStreak >= MAX_PERIODIC_HEALTH_FAILURES) {
        programEntry.status = 'unhealthy';
        programEntry.lastError = outcome.errorSummary;
      }
      return;
    }

    //M managed 非本容器拉起态（child === undefined）：
    //M 手动探活或 preLaunch 失败立刻恢复 stopped；周期探活对已发现外部进程使用 3 次失败滞回防瞬断抖动。
    if (programEntry.child === undefined) {
      if (!programEntry.detectedExternal) {
        programEntry.healthFailureStreak = 0;
        return;
      }

      if (options?.periodic === true) {
        programEntry.healthFailureStreak += 1;
        if (programEntry.healthFailureStreak < MAX_PERIODIC_HEALTH_FAILURES) return;
      }

      programEntry.healthFailureStreak = 0;
      programEntry.detectedExternal = false;
      programEntry.status = 'stopped';
      programEntry.lastError = '';
      return;
    }

    //G managed 存活子进程周期探活连续 3 次失败降级为 unhealthy，1 次成功即恢复 running。
    programEntry.healthFailureStreak += 1;
    if (programEntry.healthFailureStreak >= MAX_PERIODIC_HEALTH_FAILURES) {
      programEntry.status = 'unhealthy';
      programEntry.lastError = `健康探活连续 ${String(programEntry.healthFailureStreak)} 次失败（${outcome.errorSummary}）`;
    }
  }

  /**
   * 在程序串行锁内派生子进程并等待就绪（有 probe/healthUrl 则轮询探活，否则短暂核验未立即崩溃）。
   * @param programEntry 托管程序内部条目。
   */
  private async launchEntryLocked(programEntry: ManagedProgramEntry): Promise<void> {
    if (this.isDisposing) return;

    //M 1. 初始化启动态字段与独立启动期中止控制器。
    const startupAbort = new AbortController();
    programEntry.startupAbort = startupAbort;
    programEntry.detectedExternal = false;
    programEntry.intentionalStop = false;
    programEntry.status = 'starting';
    programEntry.lastError = '';
    programEntry.stderrTail = '';
    programEntry.healthFailureStreak = 0;
    programEntry.startedAt = Date.now();
    programEntry.hasStartedOnce = true;

    //M 2. 替换运行期 {dataDir} 占位符并解析安全工作目录（R10：父目录回溯严格限定在仓根，realpath 锁边界）。
    const dataDirPath = this.ctx.resources.root;
    const rawCommand = programEntry.config.command;
    const executable = resolveExecutable(rawCommand[0].replaceAll('{dataDir}', dataDirPath));
    const commandArgs = rawCommand.slice(1).map((argItem) => argItem.replaceAll('{dataDir}', dataDirPath));
    let baseCwd = process.cwd();
    const firstArg = commandArgs[0];
    if (
      programEntry.config.cwd === undefined
      && firstArg !== undefined
      && !firstArg.startsWith('-')
      && !path.isAbsolute(firstArg)
      && !fsSync.existsSync(path.resolve(baseCwd, firstArg))
    ) {
      const parentDir = path.resolve(baseCwd, '..');
      if (
        fsSync.existsSync(REPO_ROOT_DIR)
        && fsSync.realpathSync(parentDir) === fsSync.realpathSync(REPO_ROOT_DIR)
        && fsSync.existsSync(path.resolve(parentDir, firstArg))
      ) {
        baseCwd = parentDir;
      }
    }

    let resolvedCwd = baseCwd;
    if (programEntry.config.cwd !== undefined) {
      resolvedCwd = path.resolve(baseCwd, programEntry.config.cwd);
      try {
        const realTargetCwd = fsSync.realpathSync(resolvedCwd);
        const realBaseCwd = fsSync.realpathSync(baseCwd);
        const insideRepo = fsSync.existsSync(REPO_ROOT_DIR)
          && isRealPathInside(realTargetCwd, fsSync.realpathSync(REPO_ROOT_DIR));
        const insideData = fsSync.existsSync(dataDirPath)
          && isRealPathInside(realTargetCwd, fsSync.realpathSync(dataDirPath));
        const insideBase = isRealPathInside(realTargetCwd, realBaseCwd);
        if (!insideRepo && !insideData && !insideBase) {
          programEntry.status = 'failed';
          programEntry.lastError = `[SEC-03] 托管程序 cwd 越出仓根或数据目录边界：${programEntry.config.cwd}`;
          programEntry.startupAbort = undefined;
          return;
        }
        resolvedCwd = realTargetCwd;
      } catch (cwdErr: unknown) {
        programEntry.status = 'failed';
        programEntry.lastError = sessionHelpers.getErrorSummary(cwdErr);
        programEntry.startupAbort = undefined;
        return;
      }
    }

    //G 3. 构造脱敏环境变量（剥离宿主 AI 密钥与服务令牌，仅叠加程序配置显式声明的 env），并禁用 shell: true 与黑框。
    const explicitProgramEnv = this.resolveExplicitProgramEnv(programEntry.config);
    const childEnv = buildSanitizedChildEnv({
      hostEnv: process.env,
      explicitEnv: explicitProgramEnv,
    });
    let spawnedChild: childProcess.ChildProcess;
    try {
      spawnedChild = childProcess.spawn(executable, commandArgs, {
        cwd: resolvedCwd,                     /** 子进程工作目录 */
        env: childEnv,                        /** 脱敏后的子进程环境变量 */
        shell: false,                         /** 严禁开启 shell 解析防注入 */
        windowsHide: true,                    /** 隐藏 Windows 控制台黑框 */
        stdio: ['ignore', 'pipe', 'pipe'],    /** 关闭 stdin，管道收集 stdout/stderr */
      });
    } catch (spawnError: unknown) {
      programEntry.status = 'failed';
      programEntry.lastError = sessionHelpers.getErrorSummary(spawnError);
      programEntry.pid = null;
      programEntry.child = undefined;
      programEntry.startupAbort = undefined;
      return;
    }

    //M 4. 立即绑定子进程退出与日志排空监听器，防止早退事件丢失。
    programEntry.child = spawnedChild;
    programEntry.pid = spawnedChild.pid ?? null;
    programEntry.exitPromise = this.bindChildLifecycle(programEntry, spawnedChild);

    //M 5. 有 probe / healthUrl 时轮询探活直至就绪；无探活目标时短暂观察未秒退即标为 running。
    try {
      if (programEntry.config.probe !== undefined || programEntry.config.healthUrl !== undefined) {
        await this.waitForHealthReady(programEntry, startupAbort.signal);
        return;
      }

      const settledCleanly = await sleepWithAbort(NO_HEALTH_SETTLE_DELAY_MS, startupAbort.signal);
      if (!settledCleanly || this.isDisposing) return;

      if (programEntry.child === spawnedChild && programEntry.pid !== null && isProcessAlive(programEntry.pid)) {
        programEntry.status = 'running';
        programEntry.lastError = '';
      }
    } finally {
      if (programEntry.startupAbort === startupAbort) {
        programEntry.startupAbort = undefined;
      }
    }
  }

  /**
   * 提取托管程序显式声明的 `env` 环境变量映射（优先读取配置项自身 `env`，兜底读取 `config.raw.programs[].env`）。
   * @param programCfg 目标托管程序配置项。
   * @returns 显式环境变量映射或 undefined。
   */
  private resolveExplicitProgramEnv(programCfg: ProgramItemConfig): Record<string, string> | undefined {
    const directEnv = extractStringEnvMap(programCfg.env);
    if (directEnv !== undefined) return directEnv;

    const rawPrograms = this.ctx.resources.config.raw.programs;
    if (!Array.isArray(rawPrograms)) return undefined;

    for (const rawItem of rawPrograms) {
      if (!checks.isRecord(rawItem) || typeof rawItem.name !== 'string') {
        continue;
      }
      if (rawItem.name.trim() !== programCfg.name) {
        continue;
      }
      return extractStringEnvMap(rawItem.env);
    }
    return undefined;
  }

  /**
   * 绑定子进程 stdout/stderr 排空、error 与 exit 事件处理并返回进程彻底退出的 Promise。
   * @param programEntry 托管程序内部条目。
   * @param child 刚派生的 ChildProcess 实例。
   * @returns 子进程退出完成时 resolve 的 Promise。
   */
  private bindChildLifecycle(
    programEntry: ManagedProgramEntry,
    child: childProcess.ChildProcess,
  ): Promise<void> {
    //M 持续排空 stdout/stderr，避免子进程输出撑满管道缓冲导致死锁。
    child.stdout?.resume();
    child.stderr?.on('data', (chunk: Buffer | string) => {
      programEntry.stderrTail = appendBoundedTail(programEntry.stderrTail, chunk);
    });

    return new Promise<void>((resolveExit) => {
      let exitSettled = false;
      const settleExit = (): void => {
        if (exitSettled) return;

        exitSettled = true;
        resolveExit();
      };

      child.once('error', (procError: Error) => {
        //G 仅处理当前活跃子进程句柄的事件，防止重启后旧进程延迟回调覆盖新进程状态。
        if (programEntry.child !== child) {
          settleExit();
          return;
        }
        if (!programEntry.intentionalStop) {
          programEntry.status = 'failed';
          programEntry.lastError = procError.message;
        }
        programEntry.child = undefined;
        programEntry.pid = null;
        programEntry.startupAbort?.abort();
        settleExit();
      });

      child.once('exit', (exitCode: number | null, exitSignal: NodeJS.Signals | null) => {
        //G 忽略已过期旧子进程句柄的退出回调。
        if (programEntry.child !== child) {
          settleExit();
          return;
        }

        programEntry.child = undefined;
        programEntry.pid = null;
        //M 主动停止或主服务关停期间的退出正常收口为 stopped，否则记为意外崩溃 failed。
        if (programEntry.intentionalStop || this.isDisposing) {
          programEntry.status = 'stopped';
          programEntry.lastError = '';
          programEntry.startupAbort?.abort();
          settleExit();
          return;
        }

        const tailSummary = programEntry.stderrTail.trim();
        let detail = `托管进程意外退出（code=${String(exitCode)}, signal=${String(exitSignal)}）`;
        if (tailSummary.length > 0) {
          detail = `${detail}：${tailSummary}`;
        }
        programEntry.status = 'failed';
        programEntry.lastError = detail;
        programEntry.startupAbort?.abort();
        settleExit();
      });
    });
  }

  /**
   * 在启动宽限期内轮询托管服务探活目标，首次成功即标为 running，超时则清理并标为 failed。
   * @param programEntry 托管程序内部条目。
   * @param abortSignal 启动中止信号。
   */
  private async waitForHealthReady(
    programEntry: ManagedProgramEntry,
    abortSignal: AbortSignal,
  ): Promise<void> {
    const deadlineMs = Date.now() + STARTUP_HEALTH_TIMEOUT_MS;
    while (Date.now() < deadlineMs) {
      if (this.isDisposing || abortSignal.aborted) return;
      if (programEntry.child === undefined || programEntry.pid === null) return;

      programEntry.lastProbeAttemptAt = Date.now();
      const outcome = await probeConfigOnce(programEntry.config, abortSignal);
      if (this.isDisposing || abortSignal.aborted) return;

      if (outcome !== undefined) {
        programEntry.lastProbeAt = Date.now();
        programEntry.lastProbeLatencyMs = outcome.latencyMs;
        if (outcome.ok && programEntry.child !== undefined && programEntry.pid !== null) {
          programEntry.status = 'running';
          programEntry.lastError = '';
          programEntry.healthFailureStreak = 0;
          programEntry.hasProbeSucceededOnce = true;
          return;
        }
      }

      const canContinue = await sleepWithAbort(HEALTH_POLL_INTERVAL_MS, abortSignal);
      if (!canContinue) return;
    }

    if (this.isDisposing || abortSignal.aborted) return;

    //G 启动宽限期超时：先杀净尚未就绪的残留子进程，再置为 failed 状态避免泄漏僵尸服务。
    await this.stopEntryLocked(programEntry);
    programEntry.status = 'failed';
    const targetDesc = programEntry.config.healthUrl ?? programEntry.config.probe?.url ?? programEntry.config.name;
    programEntry.lastError = `健康探活超时（${String(STARTUP_HEALTH_TIMEOUT_MS)}ms）：${targetDesc}`;
  }

  /**
   * 在串行锁内彻底终止指定托管条目的子进程，并清理引用将状态置为 stopped。
   * @param programEntry 托管程序内部条目。
   */
  private async stopEntryLocked(programEntry: ManagedProgramEntry): Promise<void> {
    if (programEntry.config.mode !== 'managed') return;

    if (programEntry.child === undefined && programEntry.pid === null && programEntry.detectedExternal) {
      return;
    }

    //M 先中止可能还在跑的启动探活，并置 intentionalStop 避免 exit 回调误标为 failed。
    programEntry.startupAbort?.abort();
    programEntry.intentionalStop = true;

    const child = programEntry.child;
    const exitPromise = programEntry.exitPromise ?? Promise.resolve();
    const trackedPid = programEntry.pid;
    if (child !== undefined) {
      await killProcessTreeAsync(child, exitPromise);
    }
    //G 兜底：若 child 引用已被清除但 PID 仍存活，按 PID 强杀进程树。
    if (child === undefined && trackedPid !== null && isProcessAlive(trackedPid)) {
      forceKillPidTree(trackedPid);
    }

    programEntry.child = undefined;
    programEntry.pid = null;
    programEntry.exitPromise = undefined;
    programEntry.detectedExternal = false;
    programEntry.status = 'stopped';
    programEntry.lastError = '';
    programEntry.healthFailureStreak = 0;
  }

  /**
   * 计算全部配置条目所需的最小周期巡检间隔（不低于 100ms、不超过 10s）。
   * @returns 定时器触发周期毫秒数。
   */
  private computeHealthTickMs(): number {
    let minInterval = PERIODIC_HEALTH_INTERVAL_MS;
    for (const entry of this.programEntries.values()) {
      const isHybridManaged = entry.config.mode === 'managed' && hasProbeTarget(entry.config);
      if ((entry.config.enabled || isHybridManaged) && entry.config.probe !== undefined) {
        if (entry.config.probe.intervalMs < minInterval) {
          minInterval = entry.config.probe.intervalMs;
        }
      }
    }
    return Math.max(100, minInterval);
  }

  /**
   * 启动后台周期健康探活定时器（timer 已 unref，容器销毁时清理）。
   */
  private startPeriodicHealthCheck(): void {
    if (this.isDisposing || this.healthTimer !== undefined) return;

    this.healthTickIntervalMs = this.computeHealthTickMs();
    this.healthTimer = setInterval(() => {
      void this.runPeriodicHealthCycle();
    }, this.healthTickIntervalMs);
    this.healthTimer.unref();
  }

  /**
   * 配置热更新后按需重置巡检定时器周期。
   */
  private restartPeriodicHealthCheck(): void {
    const nextTickMs = this.computeHealthTickMs();
    if (nextTickMs === this.healthTickIntervalMs && this.healthTimer !== undefined) return;

    if (this.healthTimer !== undefined) {
      clearInterval(this.healthTimer);
      this.healthTimer = undefined;
    }
    this.startPeriodicHealthCheck();
  }

  /**
   * 执行一轮周期健康探活（受控并发 ≤ 4）：
   * 1. managed：巡检配置了 probe/healthUrl 的非本容器托管态（无论 enabled）及存活子进程态；
   * 2. external_probe：巡检所有已启用且到达 intervalMs 窗口的外部探活条目。
   */
  private async runPeriodicHealthCycle(): Promise<void> {
    if (this.isDisposing) return;

    const nowMs = Date.now();
    const candidates: ManagedProgramEntry[] = [];
    for (const entry of this.programEntries.values()) {
      if (entry.config.mode === 'external_probe' && !entry.config.enabled) {
        continue;
      }
      if (entry.config.mode === 'managed' && !hasProbeTarget(entry.config)) {
        continue;
      }

      const intervalMs = entry.config.probe?.intervalMs ?? PERIODIC_HEALTH_INTERVAL_MS;
      if (nowMs - entry.lastProbeAttemptAt < intervalMs) {
        continue;
      }

      if (entry.config.mode === 'external_probe') {
        candidates.push(entry);
        continue;
      }

      //M 非本容器子进程托管态（child === undefined）统一纳入周期探活，不因 enabled:false 而漏探。
      if (entry.child === undefined) {
        if (entry.status !== 'starting') {
          candidates.push(entry);
        }
        continue;
      }

      const isLiveManagedStatus = entry.status === 'running' || entry.status === 'unhealthy';
      if (isLiveManagedStatus && entry.pid !== null && isProcessAlive(entry.pid)) {
        candidates.push(entry);
      }
    }

    await runWithConcurrencyLimit(candidates, MAX_PROBE_CONCURRENCY, async (programEntry) => {
      if (this.isDisposing) return;

      const entryName = programEntry.config.name;
      const configBeforeProbe = programEntry.config;
      const childRefBeforeProbe = programEntry.child;
      if (programEntry.config.mode === 'managed') {
        if (childRefBeforeProbe === undefined && programEntry.status === 'starting') return;

        if (childRefBeforeProbe !== undefined) {
          if (programEntry.pid === null || !isProcessAlive(programEntry.pid)) return;
          if (programEntry.status !== 'running' && programEntry.status !== 'unhealthy') return;
        }
      }

      programEntry.lastProbeAttemptAt = Date.now();
      const outcome = await probeConfigOnce(configBeforeProbe);
      if (outcome === undefined || this.isDisposing) return;

      //M P1-1：写回条目状态按程序名通过 opQueue 串行化，防止与 startProgram/stopProgram/syncFromConfig 竞态覆盖。
      await this.opQueue.run(entryName, async () => {
        if (this.isDisposing) return;

        const latestEntry = this.programEntries.get(entryName);
        if (latestEntry !== programEntry) return;
        if (!isSameLaunchConfig(configBeforeProbe, programEntry.config)) return;

        if (programEntry.config.mode === 'managed') {
          if (programEntry.child !== childRefBeforeProbe) return;
          if (programEntry.status === 'starting') return;

          if (
            programEntry.child !== undefined
            && programEntry.status !== 'running'
            && programEntry.status !== 'unhealthy'
          ) {
            return;
          }
        }
        this.applyProbeOutcome(programEntry, outcome, { periodic: true });
      });
    });
  }

  /**
   * 进程意外退出时的最后防线：同步强杀全部 managed 且 killOnExit !== false 的存活托管子进程（跳过 external_probe）。
   */
  private handleUnexpectedProcessExit(): void {
    this.isDisposing = true;
    for (const programEntry of this.programEntries.values()) {
      programEntry.startupAbort?.abort();
      if (programEntry.config.mode !== 'managed' || !programEntry.config.killOnExit) {
        continue;
      }
      const trackedPid = programEntry.pid;
      if (trackedPid !== null && isProcessAlive(trackedPid)) {
        forceKillPidTree(trackedPid, programEntry.child);
      }
    }
  }

  /**
   * 通过 http/register 事件向 Fastify 5 挂载清单与控制路由：
   * 读接口 requireVerified（非 boss 隐藏 healthUrl），启停/探活控制接口全部收紧为 SEC-01 requireBossAdmin。
   * @param server JimuHttpServer 实例。
   */
  private registerRoutes(server: JimuHttpServer): void {
    const app = server.getFastify();

    //M 1. GET /api/programs：返回全部程序运行态、双模元信息与窗口模式（非 boss_admin 脱敏 healthUrl）。
    app.get('/api/programs', async (req) => {
      const requestAuth = server.getRequestAuth(req);
      security.requireVerified(requestAuth);
      const redactProbeDetails = requestAuth.role !== 'boss_admin';
      return {
        ok: true,                                                     /** 请求成功标志 */
        programs: this.listPrograms({ redactProbeDetails }),          /** 全部程序运行态快照列表 */
      };
    });

    //M 2. POST /api/programs/:name/start：按名称启动托管程序（收紧为 boss_admin，external_probe 返回 409）。
    app.post<{ Params: { name: string } }>('/api/programs/:name/start', async (req, reply) => {
      security.requireBossAdmin(server.getRequestAuth(req));
      await this.handleControlAction(req.params.name, 'start', reply);
    });

    //M 3. POST /api/programs/:name/stop：按名称停止托管程序（收紧为 boss_admin，external_probe 返回 409）。
    app.post<{ Params: { name: string } }>('/api/programs/:name/stop', async (req, reply) => {
      security.requireBossAdmin(server.getRequestAuth(req));
      await this.handleControlAction(req.params.name, 'stop', reply);
    });

    //M 4. POST /api/programs/:name/restart：按名称重启托管程序（收紧为 boss_admin，external_probe 返回 409）。
    app.post<{ Params: { name: string } }>('/api/programs/:name/restart', async (req, reply) => {
      security.requireBossAdmin(server.getRequestAuth(req));
      await this.handleControlAction(req.params.name, 'restart', reply);
    });

    //M 5. POST /api/programs/:name/probe：立即执行一次探活并刷新状态（收紧为 boss_admin）。
    app.post<{ Params: { name: string } }>('/api/programs/:name/probe', async (req, reply) => {
      security.requireBossAdmin(server.getRequestAuth(req));
      const cleanName = req.params.name.trim();
      const currentSnapshot = this.getProgram(cleanName);
      if (currentSnapshot === undefined) {
        await reply.code(404).send({ ok: false, error: 'program_not_found' });
        return;
      }

      try {
        const resultSnapshot = await this.probeProgram(cleanName);
        await reply.code(200).send({
          ok: true,                    /** 即时探活执行成功标志 */
          program: resultSnapshot,     /** 最新程序运行态快照 */
        });
      } catch (error: unknown) {
        const handled = await this.replyProgramControlError({
          error,                     /** 捕获的控制异常 */
          programName: cleanName,    /** 当前目标程序名 */
          reply,                     /** Fastify 响应句柄 */
        });
        if (handled) return;

        throw error;
      }
    });
  }

  /**
   * 若异常属于 ProgramControlError，统一映射为对应 HTTP 状态码与结构化错误响应。
   * @param input 异常对象、程序名与响应句柄。
   * @returns 已处理并写入响应返回 true，否则返回 false。
   */
  private async replyProgramControlError(input: {
    readonly error: unknown;         /** 捕获到的异常对象 */
    readonly programName: string;    /** 目标程序标识名 */
    readonly reply: FastifyReply;    /** Fastify 响应句柄 */
  }): Promise<boolean> {
    if (!(input.error instanceof ProgramControlError)) return false;

    await input.reply.code(input.error.statusCode).send({
      ok: false,
      error: input.error.code,
      code: input.error.code,
      message: input.error.message,
      program: this.getProgram(input.programName),
    });
    return true;
  }

  /**
   * 统一处理 start / stop / restart 控制路由的查找、409 外部边界拦截、禁用拦截与状态码映射。
   * @param rawName 路由路径参数中的程序名称。
   * @param action 目标控制动作。
   * @param reply Fastify 响应句柄。
   */
  private async handleControlAction(
    rawName: string,
    action: 'start' | 'stop' | 'restart',
    reply: FastifyReply,
  ): Promise<void> {
    const cleanName = rawName.trim();
    const currentSnapshot = this.getProgram(cleanName);
    if (currentSnapshot === undefined) {
      await reply.code(404).send({ ok: false, error: 'program_not_found' });
      return;
    }

    //G external_probe 条目严禁启停或杀进程，统一返回 409 external_not_controllable。
    if (currentSnapshot.mode === 'external_probe') {
      await reply.code(409).send({
        ok: false,
        error: 'external_not_controllable',
        code: 'external_not_controllable',
        program: currentSnapshot,
      });
      return;
    }

    //G 非探活发现态的禁用程序禁止重启，直接返回 400。
    if (action === 'restart' && !currentSnapshot.enabled && !currentSnapshot.detectedExternal) {
      await reply.code(400).send({
        ok: false,                                           /** 操作拒绝标志 */
        error: `托管程序 ${cleanName} 当前已禁用（enabled: false）`,    /** 禁用提示详情 */
      });
      return;
    }

    let resultSnapshot: ProgramSnapshot | undefined;
    try {
      if (action === 'start') {
        resultSnapshot = await this.startProgram(cleanName);
      }
      if (action === 'stop') {
        resultSnapshot = await this.stopProgram(cleanName);
      }
      if (action === 'restart') {
        resultSnapshot = await this.restartProgram(cleanName);
      }
    } catch (error: unknown) {
      const handled = await this.replyProgramControlError({
        error,                     /** 捕获的控制异常 */
        programName: cleanName,    /** 当前目标程序名 */
        reply,                     /** Fastify 响应句柄 */
      });
      if (handled) return;

      throw error;
    }
    if (resultSnapshot === undefined) return;

    //G 启动或重启最终落入 failed 状态时返回 500 并附带失败快照，方便前端展示排查信息。
    if (action !== 'stop' && resultSnapshot.status === 'failed') {
      await reply.code(500).send({
        ok: false,                           /** 启动失败标志 */
        error: resultSnapshot.lastError,     /** 最近错误原因摘要 */
        program: resultSnapshot,             /** 包含失败态的最新程序快照 */
      });
      return;
    }

    await reply.code(200).send({
      ok: true,                    /** 控制动作执行成功标志 */
      program: resultSnapshot,     /** 最新托管程序状态快照 */
    });
  }
}

/**
 * 挂载 programs 插件并提供 ctx.programs 外部服务托管与探活能力。
 * @param ctx Cordis 插件上下文。
 */
export function apply(ctx: cordis.Context): void {
  new ProgramsService(ctx);
}
