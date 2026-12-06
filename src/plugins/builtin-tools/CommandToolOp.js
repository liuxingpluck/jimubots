// @ts-check
/**
 * 积木 AI 内置 CLI/Bash 命令执行工具实现（归属 plugins/builtin-tools 插件目录）：
 * 1. 核心职责：为内置 run_command 工具提供受控工作区命令执行能力，支持「自动模式」直跑与「审核确认模式」弹卡片请求用户允许；
 * 2. 安全边界：工作目录严格限制在当前会话工作区根目录内，强制超时上限、AbortSignal 强杀与 16KB 输出截断；
 * 3. 核心导出：执行命令（由 ToolSpecs.js 挂载到 run_command 工具回调）。
 */
import * as childProcess from 'node:child_process';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as sessionPathGuard from './SessionPathGuard.js';

/** 命令默认超时毫秒数（30 秒）。 */
const DEFAULT_CMD_TIMEOUT_MS = 30_000;

/** 命令允许配置的最大超时毫秒数（120 秒）。 */
const MAX_CMD_TIMEOUT_MS = 120_000;

/** 单次命令输出（stdout + stderr）最大保留字符上限（16KB，防撑爆模型上下文）。 */
const MAX_OUTPUT_CHARS = 16_384;

/** 任何模式（含自动模式）下均强制硬拦截的毁灭性高危命令正则清单，防止 AI 执行破坏系统的危险操作。 */
const DANGEROUS_COMMAND_PATTERNS = [
  /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+(\/|\*|~|\$home|\.\.)(\s|$)/iu,
  /\b(format|diskpart|bcdedit|cipher\s+\/w|mkfs(?:\.[a-z0-9]+)?|fdisk|parted)\b/iu,
  /\b(shutdown|restart-computer|stop-computer|reboot|poweroff|halt)\b/iu,
  /\breg\s+(delete|add)\s+hk(lm|cr|u)\b/iu,
  /\b(del|erase|rmdir|rd)\s+.*(\/[sqf]|c:\\|d:\\|f:\\)/iu,
  /\bremove-item\b.*-recurse.*\b([a-z]:\\|\/)\s*$/iu,
  /\bdd\s+if=/iu,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/u,
];

/**
 * 硬拦截毁灭性系统命令（即使在自动模式下也绝不放行）。
 * @param {string} commandText 待执行的 CLI/Bash 命令正文。
 * @returns {string} 若命中高危规则返回拦截原因，否则返回空串。
 */
function 检查高危命令拦截(commandText) {
  for (const pattern of DANGEROUS_COMMAND_PATTERNS) {
    if (pattern.test(commandText)) {
      return '命中的命令属于系统级高危破坏操作（格式化/关机/删根/改注册表等），已强制安全拦截';
    }
  }
  return '';
}

/**
 * 解析当前会话生效的执行模式（'auto' 自动执行 / 'approve' 审核卡片确认，默认 'approve'）。
 * @param {import('../../types/Types.ts').SessionInstance} session 当前会话实例。
 * @returns {'auto' | 'approve'} 规范化后的执行模式。
 */
function 解析会话执行模式(session) {
  const raw = session.读取扩展数据('executionMode');                           // 会话元数据中的执行模式标记
  if (raw === 'auto') return 'auto';

  return 'approve';
}

/**
 * 按当前操作系统选择非交互 Shell 可执行程序与参数列表。
 * @param {string} commandText 待执行的 CLI/Bash 命令正文。
 * @returns {{ readonly bin: string, readonly args: string[] }} 进程启动参数。
 */
function 构造Shell启动参数(commandText) {
  if (process.platform === 'win32') {
    return {
      bin: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', commandText],
    };
  }
  return {
    bin: 'bash',
    args: ['-lc', commandText],
  };
}

/**
 * 截断过长命令输出并附加截断提示，避免巨型输出撑爆上下文窗口。
 * @param {string} text 原始输出文本。
 * @returns {string} 安全长度内的文本。
 */
function 截断命令输出(text) {
  if (text.length <= MAX_OUTPUT_CHARS) return text;

  return `${text.slice(0, MAX_OUTPUT_CHARS)}\n…（输出过长，已截断至 ${String(MAX_OUTPUT_CHARS)} 字符）`;
}

/**
 * 在指定工作目录内安全运行单条 Shell 命令并收集退出码、stdout 与 stderr。
 * @param {{
 *   readonly command: string,
 *   readonly cwd: string,
 *   readonly timeoutMs: number,
 *   readonly signal: AbortSignal,
 * }} input 命令正文、工作目录、超时上限与中止信号。
 * @returns {Promise<{
 *   readonly exitCode: number,
 *   readonly stdout: string,
 *   readonly stderr: string,
 *   readonly timedOut: boolean,
 * }>} 执行结果。
 */
function 运行子进程命令(input) {
  return new Promise((resolve, reject) => {
    const launch = 构造Shell启动参数(input.command);                           // 跨平台非交互 Shell 参数
    const child = childProcess.spawn(launch.bin, launch.args, {
      cwd: input.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdoutBuf = '';                                                        // 累积标准输出缓冲
    let stderrBuf = '';                                                        // 累积标准错误缓冲
    let timedOut = false;                                                      // 是否因超时被终止
    let settled = false;                                                       // 幂等收口标记

    const killChild = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // 忽略进程已退出的清理异常。
      }
    };

    const onAbort = () => {
      killChild();
    };
    input.signal.addEventListener('abort', onAbort, { once: true });

    const timerId = setTimeout(() => {
      timedOut = true;
      killChild();
    }, input.timeoutMs);

    const finish = (/** @type {() => void} */ cb) => {
      if (settled) return;
      settled = true;
      clearTimeout(timerId);
      input.signal.removeEventListener('abort', onAbort);
      cb();
    };

    child.stdout.on('data', (chunk) => {
      if (stdoutBuf.length <= MAX_OUTPUT_CHARS + 512) {
        stdoutBuf += String(chunk);
      }
    });
    child.stderr.on('data', (chunk) => {
      if (stderrBuf.length <= MAX_OUTPUT_CHARS + 512) {
        stderrBuf += String(chunk);
      }
    });
    child.on('error', (err) => {
      finish(() => reject(err));
    });
    child.on('close', (code) => {
      finish(() => {
        let exitCode = 0;
        if (typeof code === 'number') {
          exitCode = code;
        }
        resolve({
          exitCode,
          stdout: 截断命令输出(stdoutBuf.trimEnd()),
          stderr: 截断命令输出(stderrBuf.trimEnd()),
          timedOut,
        });
      });
    });
  });
}

/**
 * 内置 run_command 工具主入口：校验命令与工作区目录，按模式决定是否弹审核卡片请求允许，再执行并返回摘要。
 * 调用方：由 src/plugins/builtin-tools/ToolSpecs.js 的 run_command 工具调用。
 * 建议英文：executeRunCommand
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly approvalStore: import('./CommandApprovalStore.js').CommandApprovalStore,
 *   readonly session: import('../../types/Types.ts').SessionInstance,
 *   readonly args: Record<string, unknown>,
 *   readonly signal: AbortSignal,
 * }} input 总线、审核状态机、会话、工具入参与中止信号。
 * @returns {Promise<string>} 格式化后的命令执行结果或用户拒绝说明。
 */
export async function 执行命令(input) {

  //==========================================================
  //  1. 校验命令正文、工作区子目录与超时参数边界
  //==========================================================
  const command = recordUtils.readStringField({ record: input.args, keys: ['command', 'cmd'] });
  if (command.length === 0) {
    throw new Error('参数 command 不能为空');
  }
  const dangerReason = 检查高危命令拦截(command);                              // 毁灭性系统命令硬拦截检查
  if (dangerReason.length > 0) {
    throw new Error(dangerReason);
  }
  const relCwd = recordUtils.readStringField({ record: input.args, keys: ['cwd', 'path'] });
  const targetDir = sessionPathGuard.解析工作区安全路径({
    bus: input.bus,
    session: input.session,
    rawPath: relCwd,
    allowRoot: true,
    checkSensitive: false,
  });
  let timeoutMs = DEFAULT_CMD_TIMEOUT_MS;                                      // 本次命令执行超时上限
  const rawTimeout = Number(input.args.timeoutMs);
  if (Number.isFinite(rawTimeout) && rawTimeout >= 1_000) {
    timeoutMs = Math.min(Math.floor(rawTimeout), MAX_CMD_TIMEOUT_MS);
  }
  const reason = recordUtils.readStringField({ record: input.args, keys: ['reason', 'description'] });

  //==========================================================
  //  2. 按会话执行模式判断是否弹出审核卡片请求用户允许
  //==========================================================
  const mode = 解析会话执行模式(input.session);                                // 当前会话生效的执行模式
  if (mode === 'approve' && !input.approvalStore.isSessionAutoApproved(input.session.row.id)) {
    const botId = recordUtils.readNonEmptyText({ value: input.session.读取扩展数据('botId'), fallback: 'default' });
    const decision = await input.approvalStore.requestApproval({
      sessionId: input.session.row.id,
      botId,
      toolName: 'run_command',
      command,
      cwd: targetDir.relPath,
      reason,
      signal: input.signal,
    });
    if (!decision.approved) {
      let denyDetail = '用户拒绝了该命令的执行请求';
      if (decision.note.length > 0) {
        denyDetail = decision.note;
      }
      return `未执行命令（${denyDetail}）：${command}`;
    }
    if (decision.decision === 'approve_all') {
      input.session.写入扩展数据({ key: 'executionMode', value: 'auto' });
    }
  }

  //==========================================================
  //  3. 执行命令并返回结构化退出码与输出摘要
  //==========================================================
  if (input.signal.aborted) {
    throw new Error('会话已停止，取消执行命令');
  }
  const result = await 运行子进程命令({
    command,
    cwd: targetDir.resolvedPath,
    timeoutMs,
    signal: input.signal,
  });
  const lines = [
    `cwd: ${targetDir.relPath}`,
    `exitCode: ${String(result.exitCode)}`,
  ];
  if (result.timedOut) {
    lines.push(`status: 命令超时中止（>${String(timeoutMs)}ms）`);
  }
  if (result.stdout.length > 0) {
    lines.push(`stdout:\n${result.stdout}`);
  }
  if (result.stderr.length > 0) {
    lines.push(`stderr:\n${result.stderr}`);
  }
  if (result.stdout.length === 0 && result.stderr.length === 0) {
    lines.push('output: （无输出）');
  }
  return lines.join('\n');
}
