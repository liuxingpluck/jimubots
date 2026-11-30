/**
 * 受控命令执行核心模块（Cordis Service: exec，归属 runtime-tools 插件）：
 * 向 ctx.tools 注册 run_command 工具，严守 SEC-04（经 security.validateProjectCheckCommand 校验项目白名单，
 * 禁 cd &&、禁元字符与换行注入、cwd 锁死工作区根 realpath），使用 shell: false + windowsHide: true 派生子进程，
 * 超时强杀进程树、输出按字节上限截断防爆上下文，并支持与 approval 审批闸门协同执行 SEC-01 拦截。
 */
import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import type { Session } from '../../Sessions.ts';
import * as checks from '../../utils/Checks.ts';
import * as childEnv from '../../utils/ChildEnv.ts';
import * as security from '../../utils/Security.ts';
import type { ApprovalService } from '../security-gate/Approval.ts';
import type { WorkspaceInfo } from './Workspaces.ts';

declare module 'cordis' {
  interface Context {
    exec: ExecService;  /** 受控项目白名单命令执行服务 */
  }
}

/** 默认命令执行超时上限（30 秒）。 */
const DEFAULT_EXEC_TIMEOUT_MS = 30_000;

/** 允许设置的最大单次命令超时上限（5 分钟）。 */
const MAX_EXEC_TIMEOUT_MS = 300_000;

/** 单次命令输出保留的最大字节上限（32KB，防大输出撑爆模型上下文）。 */
const DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024;

/** 发送 SIGTERM 后等待子进程优雅退出的宽限时间（毫秒）。 */
const KILL_ESCALATION_DELAY_MS = 400;

/** 超时或中止强杀且进程已 exit 后，兜底强制关闭残留 stdio 管道的宽限时间（毫秒）。 */
const POST_EXIT_CLOSE_GRACE_MS = 200;

/** exec 模块运行期配置。 */
interface ExecRuntimeConfig {
  readonly defaultTimeoutMs: number;         /** 默认执行超时毫秒数 */
  readonly maxOutputBytes: number;           /** 命令输出截断字节上限 */
  readonly autoApproveWhitelist: boolean;    /** 白名单命令是否自动视为已预批 */
}

/** runCommand 单对象入参（遵循 `#783` 规范）。 */
export interface RunCommandInput {
  readonly session: Session;         /** 发起命令执行的会话实例 */
  readonly workspace?: string;       /** 可选目标工作区名（省略时用当前活跃工作区或 default） */
  readonly command: string;          /** 待执行的项目自检白名单命令 */
  readonly timeoutMs?: number;       /** 可选命令执行超时毫秒数 */
  readonly signal?: AbortSignal;     /** 可选外部中止信号 */
}

/** 受控命令执行结果摘要。 */
export interface ExecCommandResult {
  readonly ok: boolean;                 /** 是否退出码为 0 且未超时/未中止 */
  readonly command: string;             /** 通过 SEC-04 校验的标准命令 */
  readonly cwd: string;                 /** 锁死的 realpath(workspaceRoot) 工作目录 */
  readonly exitCode: number | null;     /** 进程退出码（被信号终止时为 null） */
  readonly timedOut: boolean;           /** 是否因超时被强杀 */
  readonly aborted: boolean;            /** 是否因外部信号中止 */
  readonly truncated: boolean;          /** 输出是否超出字节上限并被截断 */
  readonly output: string;              /** 合并后的 stdout/stderr 文本 */
  readonly durationMs: number;          /** 命令执行总耗时毫秒数 */
}

/** mountExec 幂等挂载入参对象（遵循 `#783` 规范）。 */
export interface MountExecInput {
  readonly ctx: cordis.Context;    /** Cordis 插件上下文句柄 */
  readonly rawConfig?: unknown;    /** 可选插件配置对象 */
}

/** 内部 spawnBounded 执行参数。 */
interface SpawnBoundedParams {
  readonly executable: string;          /** 可执行文件名称或绝对路径 */
  readonly args: readonly string[];     /** 命令参数数组 */
  readonly validatedCommand: string;    /** 校验通过的原始命令文本 */
  readonly cwd: string;                 /** 锁死的工作区真实根目录 */
  readonly timeoutMs: number;           /** 超时毫秒上限 */
  readonly signal?: AbortSignal;        /** 可选外部中止信号 */
}

/**
 * 解析并校验 exec 模块挂载配置。
 * @param rawConfig 插件配置对象。
 * @returns 归一化配置快照。
 */
function parseExecConfig(rawConfig: unknown): ExecRuntimeConfig {
  let defaultTimeoutMs = DEFAULT_EXEC_TIMEOUT_MS;
  let maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES;
  let autoApproveWhitelist = false;

  if (checks.isRecord(rawConfig)) {
    const rawTimeout = rawConfig.timeoutMs ?? rawConfig.timeout_ms;
    if (typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0) {
      defaultTimeoutMs = Math.min(Math.floor(rawTimeout), MAX_EXEC_TIMEOUT_MS);
    }
    const rawMaxOutput = rawConfig.maxOutputBytes ?? rawConfig.max_output_bytes;
    if (typeof rawMaxOutput === 'number' && Number.isFinite(rawMaxOutput) && rawMaxOutput > 0) {
      maxOutputBytes = Math.floor(rawMaxOutput);
    }
    if (rawConfig.autoApproveWhitelist === true || rawConfig.auto_approve_whitelist === true) {
      autoApproveWhitelist = true;
    }
  }

  return {
    defaultTimeoutMs,        /** 默认超时毫秒数 */
    maxOutputBytes,          /** 输出截断字节上限 */
    autoApproveWhitelist,    /** 白名单命令是否自动视为已预批 */
  };
}

/**
 * 解析命令执行目标工作区（Bot 与工作区平行解耦：优先入参 workspace -> 会话动态 meta.workspace -> 会话默认 -> default）。
 * @param ctx Cordis 上下文句柄。
 * @param session 当前会话实例。
 * @param requestedWorkspace 可选工具显式指定的工作区名称。
 * @returns 已登记的授权工作区信息。
 */
function resolveSessionWorkspace(
  ctx: cordis.Context,
  session: Session,
  requestedWorkspace?: string,
): WorkspaceInfo {
  let workspaceName = '';
  if (typeof requestedWorkspace === 'string' && requestedWorkspace.trim().length > 0) {
    workspaceName = requestedWorkspace.trim();
  }

  if (workspaceName.length === 0) {
    const metaWorkspace = session.getMeta('workspace');
    if (typeof metaWorkspace === 'string' && metaWorkspace.trim().length > 0) {
      workspaceName = metaWorkspace.trim();
    }
  }

  if (workspaceName.length === 0) {
    const rowRecord: unknown = session.row;
    const hasRowWs = checks.isRecord(rowRecord)
      && typeof rowRecord.workspace === 'string'
      && rowRecord.workspace.trim().length > 0;
    if (hasRowWs) {
      workspaceName = (rowRecord.workspace as string).trim();
    }
  }

  if (workspaceName.length === 0) {
    workspaceName = 'default';
  }

  const workspaceInfo = ctx.workspaces.getWorkspace(workspaceName);
  if (workspaceInfo === undefined) {
    throw new security.SecurityError('SEC-03', 404, `未登记的授权工作区：${workspaceName}`);
  }
  return workspaceInfo;
}

/**
 * 从会话行或扩展元数据提取关联机器人 ID（供审批记录归因）。
 * @param session 会话实例。
 * @returns 机器人 ID 文本。
 */
function getSessionBotId(session: Session): string {
  const rowRecord: unknown = session.row;
  if (checks.isRecord(rowRecord) && typeof rowRecord.botId === 'string' && rowRecord.botId.trim().length > 0) {
    return rowRecord.botId.trim();
  }

  const metaBotId = session.getMeta('botId');
  if (typeof metaBotId === 'string' && metaBotId.trim().length > 0) return metaBotId.trim();

  return '';
}

/**
 * 从会话行与 `turnPolicy` 推导触发者角色标识（`guest` 角色永不允许走 AI 自动审批放行）。
 * @param session 会话实例。
 * @returns 触发者角色字符串（guest / owner / undefined）。
 */
function getSessionActorRole(session: Session): string | undefined {
  if (session.row.kind === 'guest') return 'guest';

  const turnPolicy = session.getMeta<unknown>('turnPolicy');
  if (checks.isRecord(turnPolicy) && typeof turnPolicy.role === 'string' && turnPolicy.role.trim().length > 0) {
    return turnPolicy.role.trim().toLowerCase();
  }
  const activeActorRole = session.getMeta<unknown>('activeActorRole');
  if (typeof activeActorRole === 'string' && activeActorRole.trim().length > 0) {
    return activeActorRole.trim().toLowerCase();
  }
  return undefined;
}

/**
 * 解析可直接传入 child_process.spawn(shell: false) 的真实可执行文件路径及前置参数。
 * @param rawCommandParts 经 SEC-04 白名单拆分后的命令词列表。
 * @returns 真实可执行文件与参数数组。
 */
function resolveSpawnTarget(rawCommandParts: readonly string[]): { executable: string; args: string[] } {
  const bin = rawCommandParts[0];
  const restArgs = rawCommandParts.slice(1);

  if (bin === 'bun' && typeof Bun !== 'undefined') {
    if (process.platform === 'win32') {
      //G Windows 下优先直接复用当前运行的 bun.exe，避免 Bun.which 命中 .cmd 包装或额外 shim 进程。
      if (path.basename(process.execPath).toLowerCase() === 'bun.exe' && fs.existsSync(process.execPath)) {
        return { executable: process.execPath, args: restArgs };
      }

      const bunExe = Bun.which('bun.exe');
      if (bunExe !== null) return { executable: bunExe, args: restArgs };

      const bunCmd = Bun.which('bun');
      if (bunCmd !== null) {
        const npmBunExe = path.join(path.dirname(bunCmd), 'node_modules', 'bun', 'bin', 'bun.exe');
        if (fs.existsSync(npmBunExe)) return { executable: npmBunExe, args: restArgs };
      }
    }
    if (path.basename(process.execPath).toLowerCase() === 'bun' && fs.existsSync(process.execPath)) {
      return { executable: process.execPath, args: restArgs };
    }

    const directBun = Bun.which('bun');
    if (directBun !== null && !directBun.toLowerCase().endsWith('.cmd')) {
      return { executable: directBun, args: restArgs };
    }
  }

  if (bin === 'npm' && process.platform === 'win32') {
    let nodeExe: string | null = null;
    if (typeof Bun !== 'undefined') {
      nodeExe = Bun.which('node.exe');
    }
    const npmCli = path.join(path.dirname(nodeExe ?? process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (nodeExe !== null && fs.existsSync(npmCli)) {
      return { executable: nodeExe, args: [npmCli, ...restArgs] };
    }
  }

  return { executable: bin, args: restArgs };
}

/**
 * 兜底强杀仍未退出的子进程句柄（忽略已退出的异常处理）。
 * @param child 子进程句柄。
 */
function forceKillChildHandle(child: childProcess.ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;

  try {
    child.kill('SIGKILL');
  } catch {
    //G 忽略已退出进程的强杀异常。
  }
}

/**
 * Windows 平台强制清理子进程树：先执行 taskkill /PID /T /F 杀净整棵树，再按需回退句柄强杀。
 * @param child 子进程句柄。
 * @param pid 目标子进程 PID。
 * @param sync 是否在卸载阶段同步等待 taskkill 完成。
 */
function terminateWindowsChild(child: childProcess.ChildProcess, pid: number, sync: boolean): void {
  //G Windows 无 POSIX SIGTERM 优雅信号，且先 kill 父进程会令子进程孤儿化导致 /T 失效，必须先 taskkill /T /F。
  if (sync) {
    try {
      childProcess.spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 2_000,
      });
    } catch {
      //G 忽略已退出或不可达进程的 taskkill 异常。
    }
    forceKillChildHandle(child);
    return;
  }

  const fallbackTimer = setTimeout(() => {
    forceKillChildHandle(child);
  }, KILL_ESCALATION_DELAY_MS);
  fallbackTimer.unref();

  const clearFallback = (): void => {
    clearTimeout(fallbackTimer);
  };
  child.once('exit', clearFallback);

  try {
    const killer = childProcess.spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    const onKillerDone = (): void => {
      clearFallback();
      forceKillChildHandle(child);
    };
    killer.once('error', onKillerDone);
    killer.once('exit', onKillerDone);
  } catch {
    clearFallback();
    forceKillChildHandle(child);
  }
}

/**
 * POSIX 平台清理子进程组：先发 SIGTERM，宽限期内未退出再发 SIGKILL，并在 exit 时取消定时器防残留。
 * @param child 子进程句柄。
 * @param pid 目标子进程 PID（即 detached 进程组 PGID）。
 */
function terminatePosixChild(child: childProcess.ChildProcess, pid: number): void {
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      return;
    }
  }

  const escalateTimer = setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) return;

    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        //G 进程已于宽限期内退出，忽略 ESRCH。
      }
    }
  }, KILL_ESCALATION_DELAY_MS);
  escalateTimer.unref();

  child.once('exit', () => {
    clearTimeout(escalateTimer);
  });
}

/**
 * 按平台强制结束在途子进程（Windows 立即树杀 taskkill /T /F；POSIX 先 SIGTERM 后升格 SIGKILL）。
 * @param child 子进程句柄。
 * @param sync 是否以同步方式强杀（用于 dispose 插件卸载兜底）。
 */
function terminateChildProcess(child: childProcess.ChildProcess, sync: boolean = false): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (child.exitCode !== null || child.signalCode !== null) return;

  if (process.platform === 'win32') {
    terminateWindowsChild(child, pid, sync);
    return;
  }

  terminatePosixChild(child, pid);
}

/**
 * 受控命令执行服务（Cordis Service: exec）。
 */
export class ExecService extends cordis.Service {
  private readonly defaultTimeoutMs: number;                                 /** 默认命令超时上限 */
  private readonly maxOutputBytes: number;                                   /** 输出最大字节上限 */
  private readonly autoApproveWhitelist: boolean;                            /** 是否自动预批白名单检查命令 */
  private readonly activeChildren = new Set<childProcess.ChildProcess>();    /** 在途子进程集合（供 dispose 清理） */
  private disposed = false;                                                  /** 服务是否已卸载 */

  /**
   * 初始化命令执行服务：登记 run_command 工具并绑定容器卸载清理钩子。
   * @param ctx Cordis 上下文句柄。
   * @param rawConfig 可选插件配置对象。
   */
  constructor(ctx: cordis.Context, rawConfig?: unknown) {
    super(ctx, 'exec');
    const parsedConfig = parseExecConfig(rawConfig);
    this.defaultTimeoutMs = parsedConfig.defaultTimeoutMs;
    this.maxOutputBytes = parsedConfig.maxOutputBytes;
    this.autoApproveWhitelist = parsedConfig.autoApproveWhitelist;

    this.registerTools();
    ctx.effect(() => {
      return () => {
        this.dispose();
      };
    });
  }

  /**
   * 执行经 SEC-04 白名单核验与可选 SEC-01 审批门控的项目检查命令（cwd 锁死工作区根 realpath）。
   * @param input 单对象命令执行参数。
   * @returns 结构化命令执行结果（含退出码、耗时与字节上限截断输出）。
   */
  async runCommand(input: RunCommandInput): Promise<ExecCommandResult> {
    if (this.disposed) {
      throw new Error('exec 服务已卸载，禁止派生新命令');
    }

    const workspaceInfo = resolveSessionWorkspace(this.ctx, input.session, input.workspace);
    const workspaceRealRoot = fs.realpathSync(workspaceInfo.root);

    //G SEC-04 核心防线：强制校验白名单、禁元字符/换行/cd && 且 realpath(cwd) === realpath(workspaceRoot)。
    const validatedCommand = security.validateProjectCheckCommand(
      workspaceRealRoot,
      workspaceRealRoot,
      input.command,
    );

    let timeoutMs = this.defaultTimeoutMs;
    if (input.timeoutMs !== undefined) {
      if (!Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0) {
        throw new Error('参数 timeoutMs 必须为正整数毫秒');
      }
      timeoutMs = Math.min(Math.floor(input.timeoutMs), MAX_EXEC_TIMEOUT_MS);
    }

    //G P0-b SEC-01 强门控（fail-closed）：approval 服务未挂载即拒绝执行，并彻底废除 session.meta.preApproved 旁路。
    const approvalService = this.getApprovalService();
    if (approvalService === undefined) {
      throw new security.SecurityError('SEC-01', 503, 'approval 审批服务未挂载，拒绝执行 run_command');
    }

    if (!this.autoApproveWhitelist) {
      const approvalDecision = await approvalService.requestApproval({
        kind: 'run_command',
        summary: `执行项目检查命令：${validatedCommand}`,
        detail: `workspace=${workspaceInfo.name}\ncwd=${workspaceRealRoot}\ncommand=${validatedCommand}`,
        sessionId: input.session.row.id,
        botId: getSessionBotId(input.session),
        workspace: workspaceInfo.name,
        actorRole: getSessionActorRole(input.session),
        signal: input.signal,
      });
      if (!approvalDecision.approved) {
        throw new security.SecurityError('SEC-01', 403, `命令执行未获审批通过：${approvalDecision.note}`);
      }
    }

    if (this.disposed || input.signal?.aborted === true) {
      throw new Error('未执行：会话已停止');
    }

    const commandParts = validatedCommand.split(/\s+/u);
    const spawnTarget = resolveSpawnTarget(commandParts);
    return this.spawnBounded({
      executable: spawnTarget.executable,
      args: spawnTarget.args,
      validatedCommand,
      cwd: workspaceRealRoot,
      timeoutMs,
      signal: input.signal,
    });
  }

  /**
   * 插件卸载时强力清理所有仍在运行的受控子进程，确保零孤儿残留。
   */
  dispose(): void {
    this.disposed = true;
    for (const child of this.activeChildren) {
      terminateChildProcess(child, true);
    }
    this.activeChildren.clear();
  }

  /**
   * 向 ctx.tools 注册 run_command 工具（通过 Cordis effect 自动随插件卸载）。
   */
  private registerTools(): void {
    this.ctx.tools.register({
      name: 'run_command',
      description: '在指定工作区（默认当前活跃工作区或 default）根目录执行白名单项目自检命令',
      parameters: {
        type: 'object',
        properties: {
          workspace: { type: 'string', description: '可选目标工作区名称（省略时用当前活跃工作区或 default）' },
          command: { type: 'string', description: '待执行的白名单项目自检命令' },
          timeoutMs: {
            type: 'integer',
            minimum: 100,
            maximum: MAX_EXEC_TIMEOUT_MS,
            description: '可选执行超时毫秒数',
          },
        },
        required: ['command'],
        additionalProperties: false,
      },
      requiredParams: ['command'],
      sessionKinds: ['front', 'work', 'background'],
      /** 执行 run_command 工具调用。 */
      run: async (args, session, signal) => {
        if (typeof args.command !== 'string') {
          throw new Error('参数 command 必须为字符串');
        }
        let workspace: string | undefined;
        if (typeof args.workspace === 'string') {
          workspace = args.workspace;
        }
        let timeoutMs: number | undefined;
        if (typeof args.timeoutMs === 'number') {
          timeoutMs = args.timeoutMs;
        }
        const execResult = await this.runCommand({
          session,
          workspace,
          command: args.command,
          timeoutMs,
          signal,
        });

        let truncatedNotice = '';
        if (execResult.truncated) {
          truncatedNotice = `\n... [输出超过 ${String(this.maxOutputBytes)} bytes 上限已截断]`;
        }

        if (execResult.timedOut) {
          throw new Error(`命令执行超时（${String(timeoutMs ?? this.defaultTimeoutMs)}ms）\n${execResult.output}`);
        }
        if (execResult.aborted) {
          throw new Error(`命令执行被中止\n${execResult.output}`);
        }
        if (execResult.exitCode !== 0) {
          throw new Error(`命令退出码 ${String(execResult.exitCode)}\n${execResult.output}${truncatedNotice}`);
        }

        return `退出码: 0 (耗时 ${String(execResult.durationMs)}ms)\n${execResult.output}${truncatedNotice}`;
      },
    });
  }

  /**
   * 以 shell: false + windowsHide: true 派生子进程，收集受字节上限保护的合并输出并控制超时强杀。
   * @param params 已校验的 spawn 执行参数。
   * @returns 命令执行结果对象。
   */
  private spawnBounded(params: SpawnBoundedParams): Promise<ExecCommandResult> {
    const startAt = Date.now();

    return new Promise<ExecCommandResult>((resolve, reject) => {
      let child: childProcess.ChildProcess;
      try {
        //G P0-b 强制通过白名单 ChildEnv 隔离宿主密钥/凭据环境变量，杜绝子进程继承 process.env。
        const sanitizedEnv = childEnv.buildChildEnv({
          hostEnv: process.env,
          forcedEnv: childEnv.EXEC_FORCED_CHILD_ENV,
        });
        child = childProcess.spawn(params.executable, [...params.args], {
          cwd: params.cwd,                           /** 锁死 realpath(workspaceRoot) */
          env: sanitizedEnv,                         /** 严格白名单子进程环境变量 */
          shell: false,                              /** 严禁启动 shell 解析防止注入 */
          detached: process.platform !== 'win32',    /** POSIX 独立进程组便于整组强杀 */
          windowsHide: true,                         /** Windows 下隐藏控制台黑框 */
          stdio: ['ignore', 'pipe', 'pipe'],         /** 禁 stdin，管道收集 stdout/stderr */
        });
      } catch (spawnError: unknown) {
        if (spawnError instanceof Error) {
          reject(spawnError);
          return;
        }
        reject(new Error(String(spawnError)));
        return;
      }

      this.activeChildren.add(child);
      const outputChunks: Buffer[] = [];
      let collectedBytes = 0;
      let truncated = false;
      let timedOut = false;
      let aborted = false;
      let settled = false;

      const appendChunk = (chunk: Buffer | string): void => {
        let buf = chunk;
        if (typeof buf === 'string') {
          buf = Buffer.from(buf, 'utf8');
        }
        if (collectedBytes >= this.maxOutputBytes) {
          truncated = true;
          return;
        }
        const remaining = this.maxOutputBytes - collectedBytes;
        if (buf.length > remaining) {
          outputChunks.push(buf.subarray(0, remaining));
          collectedBytes += remaining;
          truncated = true;
          return;
        }
        outputChunks.push(buf);
        collectedBytes += buf.length;
      };

      child.stdout?.on('data', appendChunk);
      child.stderr?.on('data', appendChunk);

      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let postExitCloseTimer: ReturnType<typeof setTimeout> | undefined;

      const schedulePostExitCloseGuard = (exitCode: number | null): void => {
        if (settled || postExitCloseTimer !== undefined) return;
        if (!timedOut && !aborted) return;

        //G 超时或外部中止强杀后若仍有残余句柄占用管道导致 close 延迟，200ms 后强制销毁流避免死等。
        postExitCloseTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          settleResult(exitCode);
        }, POST_EXIT_CLOSE_GRACE_MS);
        postExitCloseTimer.unref();
      };

      const onAbort = (): void => {
        aborted = true;
        if (child.exitCode !== null || child.signalCode !== null) {
          schedulePostExitCloseGuard(child.exitCode);
          return;
        }
        terminateChildProcess(child);
      };

      const cleanupListeners = (): void => {
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
        if (postExitCloseTimer !== undefined) {
          clearTimeout(postExitCloseTimer);
          postExitCloseTimer = undefined;
        }
        params.signal?.removeEventListener('abort', onAbort);
        this.activeChildren.delete(child);
      };

      const settleResult = (exitCode: number | null): void => {
        if (settled) return;

        settled = true;
        cleanupListeners();
        const combinedOutput = Buffer.concat(outputChunks).toString('utf8');
        resolve({
          ok: exitCode === 0 && !timedOut && !aborted,    /** 仅退出码为 0 且未超时/中止为 true */
          command: params.validatedCommand,               /** 校验通过的命令文本 */
          cwd: params.cwd,                                /** 锁死的工作区根目录 */
          exitCode,                                       /** 进程退出码 */
          timedOut,                                       /** 是否超时 */
          aborted,                                        /** 是否外部中止 */
          truncated,                                      /** 是否按字节上限截断 */
          output: combinedOutput,                         /** 合并输出文本 */
          durationMs: Date.now() - startAt,               /** 总耗时毫秒数 */
        });
      };

      timeoutTimer = setTimeout(() => {
        timedOut = true;
        if (child.exitCode !== null || child.signalCode !== null) {
          schedulePostExitCloseGuard(child.exitCode);
          return;
        }
        terminateChildProcess(child);
      }, params.timeoutMs);
      timeoutTimer.unref();

      params.signal?.addEventListener('abort', onAbort, { once: true });

      child.once('error', (procError: Error) => {
        if (settled) return;

        settled = true;
        cleanupListeners();
        reject(procError);
      });

      child.once('exit', (exitCode) => {
        schedulePostExitCloseGuard(exitCode);
      });

      child.once('close', (exitCode) => {
        settleResult(exitCode);
      });
    });
  }

  /**
   * 安全获取可选挂载的 approval 审批服务实例（未挂载时返回 undefined）。
   * @returns ApprovalService 实例或 undefined。
   */
  private getApprovalService(): ApprovalService | undefined {
    return this.ctx.get('approval');
  }
}

/**
 * 幂等挂载 exec 受控命令执行服务（已挂载时直接返回，防止与 runtime-tools 混配时重复注册工具）。
 * @param input 包含 Cordis 插件上下文与可选配置对象的挂载入参。
 */
export function mountExec(input: MountExecInput): void {
  if (input.ctx.get('exec') !== undefined) return;

  new ExecService(input.ctx, input.rawConfig);
}
