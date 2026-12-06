// @ts-check
/**
 * 积木 AI Antigravity CLI 本地模型运行桥接器（归属 model-runner 插件目录）：
 * 1. 当供应商协议为 `api: 'agy-cli'` 时，经原生 `agy.exe -p <prompt> --output-format json --model <model>` 调用；
 * 2. 自动清理继承的 HTTP(S)/ALL_PROXY 环境变量，确保由同目录 `antigravity_proxy.dll` 走 7893 代理；
 * 3. 通过会话扩展键 `agyConversationId` 自动复用 `--conversation` 多轮上下文。
 */
import * as childProcess from 'node:child_process';
import * as path from 'node:path';
import * as recordUtils from '../../utils/RecordUtils.js';

/** 默认单次 CLI 调用超时毫秒数（120 秒）。 */
const DEFAULT_AGY_TIMEOUT_MS = 120_000;

/**
 * 动态推导 Antigravity CLI 可执行路径（环境变量优先，其次当前用户 LOCALAPPDATA 下的 agy 目录）。
 * @returns {string} 可执行文件绝对路径或命令名。
 */
function 解析默认Agy路径() {
  const envOverride = process.env.AGY_BIN_PATH;
  if (typeof envOverride === 'string' && envOverride.trim().length > 0) {
    return envOverride.trim();
  }
  const localAppData = process.env.LOCALAPPDATA;
  if (typeof localAppData === 'string' && localAppData.trim().length > 0) {
    return path.join(localAppData.trim(), 'agy', 'bin', 'agy.exe');
  }
  return 'agy.exe';
}

/**
 * 构造清理外层代理环境变量后的子进程环境字典，避免干扰 DLL 专属代理端口。
 * @returns {NodeJS.ProcessEnv} 清理完毕的环境变量字典。
 */
function 构造无代理子进程环境() {
  /** 复制后的子进程环境变量字典 @type {NodeJS.ProcessEnv} */
  const nextEnv = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (val !== undefined) {
      nextEnv[key] = val;
    }
  }
  delete nextEnv.HTTP_PROXY;
  delete nextEnv.HTTPS_PROXY;
  delete nextEnv.ALL_PROXY;
  delete nextEnv.http_proxy;
  delete nextEnv.https_proxy;
  delete nextEnv.all_proxy;
  return nextEnv;
}

/**
 * 根据是否已有可复用 conversation_id，组装传给 `agy -p` 的纯文本提示词。
 * @param {{
 *   readonly systemPrompts: readonly string[],
 *   readonly messages: readonly import('../../types/Types.ts').SessionMessage[],
 *   readonly hasConversation: boolean,
 * }} input 系统提示词、历史消息数组与是否复用多轮上下文。
 * @returns {string} 组装后的提示词正文。
 */
function 组装Cli提示词(input) {
  if (input.hasConversation) {
    for (let idx = input.messages.length - 1; idx >= 0; idx -= 1) {
      const msg = input.messages[idx];
      if (msg !== undefined && msg.role === 'user' && msg.text.trim().length > 0) {
        return msg.text.trim();
      }
    }
  }

  /** 系统提示词非空行列表 @type {string[]} */
  const sysLines = [];
  for (const rawSys of input.systemPrompts) {
    const clean = rawSys.trim();
    if (clean.length > 0) {
      sysLines.push(clean);
    }
  }
  /** 拼接后的完整文本片段列表 @type {string[]} */
  const blocks = [];
  if (sysLines.length > 0) {
    blocks.push(`[系统指令]\n${sysLines.join('\n\n')}`);
  }
  for (const msg of input.messages) {
    const cleanText = msg.text.trim();
    if (cleanText.length === 0) {
      continue;
    }
    if (msg.role === 'user' && sysLines.length === 0 && input.messages.length === 1) {
      blocks.push(cleanText);
      continue;
    }
    blocks.push(`[${msg.role}]\n${cleanText}`);
  }
  return blocks.join('\n\n');
}

/**
 * 解析 `agy -p --output-format json` 标准输出末尾 JSON 对象。
 * @param {string} rawStdout 子进程标准输出全文。
 * @returns {{ readonly responseText: string, readonly conversationId: string }} 提取的文本与会话 ID。
 */
function 解析AgyJson输出(rawStdout) {
  const cleanOut = rawStdout.trim();
  if (cleanOut.length === 0) {
    return { responseText: '', conversationId: '' };
  }

  const lines = cleanOut.split(/\r?\n/gu);
  for (let idx = lines.length - 1; idx >= 0; idx -= 1) {
    const line = lines[idx];
    if (line === undefined) {
      continue;
    }
    const trimmedLine = line.trim();
    if (!trimmedLine.startsWith('{')) {
      continue;
    }
    try {
      /** 反序列化后的 CLI 输出对象 @type {unknown} */
      const decoded = JSON.parse(trimmedLine);
      const obj = recordUtils.toPlainObject(decoded);
      let responseText = '';
      if (typeof obj.response === 'string') {
        responseText = obj.response;
      }
      if (responseText.length === 0) {
        responseText = recordUtils.readStringField({ record: obj, keys: ['text', 'message'] });
      }
      const conversationId = recordUtils.readStringField({ record: obj, keys: ['conversation_id', 'conversationId'] });
      if (responseText.length > 0 || conversationId.length > 0) {
        return { responseText, conversationId };
      }
    } catch {
      continue;
    }
  }
  return { responseText: cleanOut, conversationId: '' };
}

/**
 * 启动 `agy.exe` 子进程并等待结构化结果返回（支持 AbortSignal 与超时强杀）。
 * @param {{
 *   readonly executablePath: string,
 *   readonly args: readonly string[],
 *   readonly timeoutMs: number,
 *   readonly signal: AbortSignal,
 * }} input 可执行文件路径、命令参数、超时时间与中止信号。
 * @returns {Promise<{ readonly responseText: string, readonly conversationId: string }>} 执行结果对象。
 */
function 执行Agy子进程(input) {
  if (input.signal.aborted) {
    return Promise.reject(new Error('上游模型请求已中止'));
  }

  return new Promise((resolve, reject) => {
    let settled = false;                                                       // 承诺是否已结算标记
    let timedOut = false;                                                      // 是否触发超时强杀标记
    /** 标准输出缓冲区数组 @type {Buffer[]} */
    const stdoutChunks = [];
    /** 标准错误缓冲区数组 @type {Buffer[]} */
    const stderrChunks = [];

    const child = childProcess.spawn(input.executablePath, [...input.args], {
      env: 构造无代理子进程环境(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const onAbort = () => {
      try {
        child.kill();
      } catch {
        // 忽略已退出进程强杀异常
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      onAbort();
    }, input.timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      input.signal.removeEventListener('abort', onAbort);
    };

    input.signal.addEventListener('abort', onAbort, { once: true });

    if (child.stdout !== null) {
      child.stdout.on('data', (/** @type {Uint8Array} */ chunk) => {
        stdoutChunks.push(Buffer.from(chunk));
      });
    }
    if (child.stderr !== null) {
      child.stderr.on('data', (/** @type {Uint8Array} */ chunk) => {
        stderrChunks.push(Buffer.from(chunk));
      });
    }

    child.on('error', (spawnErr) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`启动 agy CLI 失败：${recordUtils.getErrorMessage(spawnErr)}`));
    });

    child.on('close', (exitCode) => {
      if (settled) return;
      settled = true;
      cleanup();

      if (input.signal.aborted && !timedOut) {
        reject(new Error('上游模型请求已中止'));
        return;
      }
      if (timedOut) {
        reject(new Error(`agy CLI 请求超时（>${String(input.timeoutMs)}ms）`));
        return;
      }

      const stdoutText = Buffer.concat(stdoutChunks).toString('utf8');
      const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (exitCode !== 0) {
        const scrubbed = recordUtils.scrubSecretText({ text: stderrText || stdoutText }).slice(0, 300);
        reject(new Error(`agy CLI 返回异常退出码 ${String(exitCode)}：${scrubbed}`));
        return;
      }
      resolve(解析AgyJson输出(stdoutText));
    });
  });
}

/**
 * 解析供应商配置中的可执行文件路径与超时参数。
 * @param {import('../../types/Types.ts').ProviderConfig} provider 供应商配置。
 * @returns {{ readonly executablePath: string, readonly timeoutMs: number }} 路径与超时毫秒数。
 */
function 读取Agy执行配置(provider) {
  let executablePath = 解析默认Agy路径();                                       // Antigravity CLI 可执行路径
  if (provider.baseUrl.trim().length > 0) {
    executablePath = provider.baseUrl.trim();
  }
  let timeoutMs = DEFAULT_AGY_TIMEOUT_MS;                                      // 单次调用超时毫秒数
  if (provider.timeout_ms !== undefined && Number.isFinite(provider.timeout_ms) && provider.timeout_ms > 0) {
    timeoutMs = Math.floor(provider.timeout_ms);
  }
  return { executablePath, timeoutMs };
}

/**
 * 为积木 AI 会话发起一次 `agy-cli` 多轮续聊或首轮推理（自动维护 conversation_id）。
 * 调用方：由 src/plugins/model-runner/Index.js 的 handleCallModel 调用。
 * @param {{
 *   readonly provider: import('../../types/Types.ts').ProviderConfig,
 *   readonly modelId: string,
 *   readonly request: import('../../types/Types.ts').ChatRequest,
 * }} input 供应商配置、目标模型名与对话请求载荷。
 * @returns {Promise<import('../../types/Types.ts').ModelAnswer>} 模型回复结果。
 */
export async function callAgyCliSession(input) {
  const execConfig = 读取Agy执行配置(input.provider);
  const rawConvId = input.request.session.读取扩展数据('agyConversationId');
  let existingConvId = '';                                                     // 已绑定的 CLI 多轮会话 ID
  if (typeof rawConvId === 'string' && rawConvId.trim().length > 0) {
    existingConvId = rawConvId.trim();
  }

  const promptText = 组装Cli提示词({
    systemPrompts: input.request.system,
    messages: input.request.messages,
    hasConversation: existingConvId.length > 0,
  });
  const cliArgs = ['-p', promptText, '--output-format', 'json', '--model', input.modelId];
  if (existingConvId.length > 0) {
    cliArgs.push('--conversation', existingConvId);
  }

  const outcome = await 执行Agy子进程({
    executablePath: execConfig.executablePath,
    args: cliArgs,
    timeoutMs: execConfig.timeoutMs,
    signal: input.request.signal,
  });
  if (outcome.conversationId.length > 0) {
    input.request.session.写入扩展数据({
      key: 'agyConversationId',
      value: outcome.conversationId,
    });
  }
  return { text: outcome.responseText, toolCalls: [] };
}

/**
 * 为 `completeSimple` 发起一次无状态单轮 `agy-cli` 补全调用。
 * 调用方：由 src/plugins/model-runner/Index.js 的 completeSimple 调用。
 * @param {{
 *   readonly provider: import('../../types/Types.ts').ProviderConfig,
 *   readonly modelId: string,
 *   readonly systemPrompt: string,
 *   readonly userPrompt: string,
 *   readonly timeoutMs: number,
 *   readonly signal: AbortSignal,
 * }} input 供应商配置、模型名、提示词与中止控制参数。
 * @returns {Promise<string>} 纯文本补全结果。
 */
export async function callAgyCliSimple(input) {
  const execConfig = 读取Agy执行配置(input.provider);
  const promptText = 组装Cli提示词({
    systemPrompts: [input.systemPrompt],
    messages: [{ role: 'user', text: input.userPrompt, timestamp: Date.now() }],
    hasConversation: false,
  });
  const cliArgs = ['-p', promptText, '--output-format', 'json', '--model', input.modelId];
  const outcome = await 执行Agy子进程({
    executablePath: execConfig.executablePath,
    args: cliArgs,
    timeoutMs: Math.min(execConfig.timeoutMs, input.timeoutMs),
    signal: input.signal,
  });
  return outcome.responseText;
}
