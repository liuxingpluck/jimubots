/**
 * 积木 AI 架构与边界自检门禁（纯 Bun 运行时直跑：`bun src/Check_App.ts`）：
 * 1. 全目录（.ts + .js）零假桩词扫描与全部 Service manifest 合法性校验；
 * 2. 架构硬门禁：业务文件禁止裸 ctx.<service>.<member> 与裸 ctx.emit/serial/bail/parallel/on；
 * 3. 运行时校验：20 位 ID、Bus 越权拦截、first 短路、两级会话日志、Store+SessionStore、ch_web_api 与 tool_calls。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as url from 'node:url';
import * as cordis from 'cordis';
import type * as fastifyMod from 'fastify';
import * as busMod from './Bus.ts';
import * as mainMod from './Main.js';
import * as botsMod from './plugins/bots/Index.js';
import * as feishuMod from './plugins/ch_feishu/Index.js';
import * as webApiMod from './plugins/ch_web_api/Index.js';
import * as eventTraceMod from './plugins/event-trace/Index.js';
import * as modelRunnerMod from './plugins/model-runner/Index.js';
import * as sessionStoreMod from './plugins/session-store/Index.js';
import * as storeMod from './plugins/store/Index.js';
import * as workspacesMod from './plugins/workspaces/Index.js';
import * as resourcesMod from './Resources.js';
import * as sessionsMod from './Sessions.js';
import * as toolsMod from './Tools.js';
import type { EventDispatchMode, ModuleManifest, SessionMessage } from './Types.ts';
import * as botsProbes from './utils/CheckBotsProbes.js';
import * as appendInboxProbes from './utils/CheckAppendInboxProbes.js';
import * as audit590Probes from './utils/CheckAudit590Probes.js';
import * as auditDbWebProbes from './utils/CheckAuditDbWebProbes.js';
import * as feishuProbes from './utils/CheckFeishuProbes.js';
import * as p0Probes from './utils/CheckP0Probes.js';
import * as p1Probes from './utils/CheckP1Probes.js';
import * as checkProbes from './utils/CheckRuntimeProbes.js';
import * as toolsProbes from './utils/CheckToolsProbes.js';
import * as workspacesProbes from './utils/CheckWorkspacesProbes.js';

/** 合法的事件投递语义集合。 */
const VALID_DISPATCH_MODES = new Set<EventDispatchMode>(['serial', 'first', 'emit']);

/** 合法的模块导出成员类别集合。 */
const VALID_EXPORT_KINDS = new Set<string>(['method', 'readonly']);

/** 动态定位应用源码根目录绝对路径。 */
const APP_DIR = path.dirname(url.fileURLToPath(import.meta.url));

/** 允许直接使用底层 ctx 原语的基础设施/自检文件白名单。 */
const RAW_CTX_EXEMPT_FILES = new Set<string>([
  'Bus.ts',                          /** 总线显式门面本身封装 Cordis 原语 */
  'Check_App.ts',                    /** 自检门禁脚本自身执行边界测试 */
  'plugins/event-trace/Index.js',    /** 可选独立旁听插件 */
]);

/**
 * 从可能为 undefined 的正则捕获组中读取字符串。
 * @param raw 正则匹配捕获组原始值。
 * @returns 捕获组字符串（未定义时返回空串）。
 */
function readCaptureText(raw: string | undefined): string {
  if (raw !== undefined) return raw;

  return '';
}

/**
 * 从可能为 undefined 的正则匹配索引中读取偏移位置。
 * @param raw 正则 match.index 原始偏移值。
 * @returns 零基字符偏移索引（未定义时返回 0）。
 */
function readMatchIndex(raw: number | undefined): number {
  if (raw !== undefined) return raw;

  return 0;
}

/**
 * 提取已挂载 HTTP 渠道内部的 Fastify 实例（供无端口路由 inject 自检）。
 * @param ctx 已挂载服务的 Cordis 上下文对象。
 * @returns 用于无端口 HTTP 探针测试的 Fastify 实例。
 */
function resolveWebApiFastify(ctx: unknown): fastifyMod.FastifyInstance {
  const rec = ctx as {
    readonly webApi?: webApiMod.WebApiChannel;  /** 可选已挂载 HTTP 渠道服务实例 */
  };
  if (rec.webApi === undefined) {
    throw new Error('[Check_App] ctx.webApi 尚未挂载');
  }
  return rec.webApi.getFastifyForTest();
}

/**
 * 递归收集指定目录下全部 `.ts` 与 `.js` 源码文件路径（按路径字典序排列）。
 * @param dirPath 待递归遍历的目录绝对路径。
 * @returns 排序后的源码文件绝对路径数组。
 */
function collectSourceFiles(dirPath: string): string[] {
  const collected: string[] = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collected.push(...collectSourceFiles(fullPath));
      continue;
    }
    if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.js'))) {
      collected.push(fullPath);
    }
  }
  return collected.sort();
}

/**
 * 剥离单行与块级注释但保留换行符（保证静态扫描报错行号精确对齐）。
 * @param source 原始源码全文。
 * @returns 去除注释内容且保留原行号分布的纯代码文本。
 */
function stripCommentsKeepLines(source: string): string {
  // 块注释内部只把非换行符替换为空格，确保后续字符偏移转行号完全精确。
  const withoutBlock = source.replace(/\/\*[\s\S]*?\*\//gu, (match) => match.replace(/[^\n]/gu, ' '));
  return withoutBlock.replace(/\/\/[^\n]*/gu, '');
}

/**
 * 根据零基字符偏移计算 1 基源码行号字符串。
 * @param params 源码全文与字符偏移索引。
 * @returns 1 基源码行号字符串。
 */
function getLineNumberAt(params: { readonly text: string; readonly index: number }): string {
  const prefix = params.text.slice(0, params.index);
  return String(prefix.split('\n').length);
}

/**
 * 校验单份 ModuleManifest 的字段完整性与枚举合法性。
 * @param params 待校验的模块清单与错误收集数组。
 * @returns 无返回值，发现不合法条目时追加错误信息至 errors。
 */
function validateManifest(params: { readonly manifest: ModuleManifest; readonly errors: string[] }): void {
  const manifest = params.manifest;
  const errors = params.errors;
  if (manifest.name.trim().length === 0) { errors.push('存在空 name 的 ModuleManifest'); }
  if (manifest.summary.trim().length === 0) { errors.push(`模块 ${manifest.name} 缺少 summary`); }
  if (manifest.emits.length + manifest.listens.length + manifest.exports.length === 0) {
    errors.push(`模块 ${manifest.name} 的 emits / listens / exports 不能全为空`);
  }
  for (const emitSpec of manifest.emits) {
    if (!VALID_DISPATCH_MODES.has(emitSpec.mode)) {
      errors.push(`模块 ${manifest.name} 事件 ${emitSpec.event} 的 mode 非法：${String(emitSpec.mode)}`);
    }
  }
  for (const exportSpec of manifest.exports) {
    if (!VALID_EXPORT_KINDS.has(exportSpec.kind)) {
      errors.push(`模块 ${manifest.name} 导出 ${exportSpec.name} 的 kind 非法：${String(exportSpec.kind)}`);
    }
  }
}

/**
 * 扫描单个文件中的总线调用（bus.callFn / bus.readVal / bus.emit）并与 manifest 清单静态对账。
 * @param params 相对路径、纯代码文本、导出白名单映射、事件映射与错误数组。
 * @returns 无返回值，发现未声明事件或越界访问时追加错误信息至 errors。
 */
function scanBusUsages(params: {
  readonly relPath: string;                                             /** 相对 src/ 的正斜杠路径 */
  readonly cleanText: string;                                           /** 已剥离注释保留行号的源码 */
  readonly serviceExports: ReadonlyMap<string, ReadonlySet<string>>;    /** 服务导出成员白名单映射 */
  readonly fileEmits: ReadonlyMap<string, ReadonlySet<string>>;         /** 文件声明发出事件映射 */
  readonly errors: string[];                                            /** 静态扫描违例收集数组 */
}): void {
  let declaredEmits = params.fileEmits.get(params.relPath);
  if (declaredEmits === undefined) {
    declaredEmits = new Set<string>();
  }
  // 核对模块内所有 bus.emit 调用的事件名是否已在该模块的 manifest.emits 中登记。
  const emitBlockRe = /\bbus\.emit\(\s*\{([\s\S]*?)\}\s*\)/gu;
  for (const match of params.cleanText.matchAll(emitBlockRe)) {
    const eventMatch = /\bevent:\s*['"]([^'"]+)['"]/u.exec(readCaptureText(match[1]));
    if (eventMatch !== null) {
      const eventName = readCaptureText(eventMatch[1]);
      if (!declaredEmits.has(eventName)) {
        const lineNo = getLineNumberAt({ text: params.cleanText, index: readMatchIndex(match.index) });
        params.errors.push(`[事件未声明] ${params.relPath}:${lineNo} bus.emit ${eventName}`);
      }
    }
  }

  // 核对所有跨模块 bus.callFn / bus.readVal 访问的成员是否列在目标服务 manifest.exports 白名单。
  const callBlockRe = /\bbus\.(callFn|readVal)\(\s*\{([\s\S]*?)\}\s*\)/gu;
  for (const match of params.cleanText.matchAll(callBlockRe)) {
    const body = readCaptureText(match[2]);
    const pluginMatch = /\bplugin:\s*['"]([\p{L}\p{N}_$-]+)['"]/u.exec(body);
    let memberKey = 'key';
    if (match[1] === 'callFn') {
      memberKey = 'fn';
    }
    const memberRe = new RegExp(`\\b${memberKey}:\\s*['"]([\\p{L}\\p{N}_$]+)['"]`, 'u');
    const memberMatch = memberRe.exec(body);
    if (pluginMatch === null || memberMatch === null) {
      continue;
    }

    const pluginName = readCaptureText(pluginMatch[1]);
    const memberName = readCaptureText(memberMatch[1]);
    const allowSet = params.serviceExports.get(pluginName);
    if (allowSet === undefined || !allowSet.has(memberName)) {
      const lineNo = getLineNumberAt({ text: params.cleanText, index: readMatchIndex(match.index) });
      params.errors.push(
        `[静态边界违例] ${params.relPath}:${lineNo} 通过 bus 访问未导出成员 ${pluginName}.${memberName}`,
      );
    }
  }
}

/**
 * 执行全部静态扫描：零假桩词校验、禁止业务文件裸调 ctx、bus 静态导出与事件对账。
 * @param params 源码文件列表、导出白名单映射、事件映射与错误收集数组。
 * @returns 无返回值，违规明细写入 errors。
 */
function runStaticScans(params: {
  readonly sourceFiles: readonly string[];                              /** 源码文件绝对路径列表 */
  readonly serviceExports: ReadonlyMap<string, ReadonlySet<string>>;    /** 服务导出白名单映射 */
  readonly fileEmits: ReadonlyMap<string, ReadonlySet<string>>;         /** 文件声明发出事件映射 */
  readonly errors: string[];                                            /** 静态扫描违例收集数组 */
}): void {
  // 运行时拼装禁止词正则，避免自身源码文本误触零假桩静态扫描。
  const forbiddenWord = new RegExp(`\\b${'mo'}${'ck'}\\b`, 'iu');
  const bareServices = 'resources|tools|sessions|model|trace|store|sessionStore|webApi|bots|feishu|workspaces';
  const bareServiceRe = new RegExp(`\\bctx\\.(${bareServices})\\.([\\p{L}\\p{N}_$]+)`, 'gu');
  const bareEventRe = /\bctx\.(emit|serial|bail|parallel|on|once)\s*\(/gu;

  for (const filePath of params.sourceFiles) {
    const relPath = path.relative(APP_DIR, filePath).split(path.sep).join('/');
    const rawText = fs.readFileSync(filePath, 'utf8');
    const rawLines = rawText.split(/\r?\n/u);
    for (let index = 0; index < rawLines.length; index += 1) {
      if (forbiddenWord.test(readCaptureText(rawLines[index]))) {
        params.errors.push(`[禁区违例] ${relPath}:${String(index + 1)} 命中禁止词`);
      }
    }
    // 放行底层基础设施与自检脚本自身使用 ctx 原语，其余业务与插件文件一律严格拦截。
    if (RAW_CTX_EXEMPT_FILES.has(relPath)) {
      continue;
    }

    const cleanText = stripCommentsKeepLines(rawText);
    const cleanLines = cleanText.split(/\r?\n/u);
    for (let index = 0; index < cleanLines.length; index += 1) {
      const lineText = readCaptureText(cleanLines[index]);
      const lineNo = String(index + 1);
      for (const match of lineText.matchAll(bareServiceRe)) {
        const svcName = readCaptureText(match[1]);
        const memName = readCaptureText(match[2]);
        params.errors.push(`[硬门禁违例] ${relPath}:${lineNo} 禁止裸访问 ctx.${svcName}.${memName}，必须走 bus`);
      }
      for (const match of lineText.matchAll(bareEventRe)) {
        params.errors.push(`[硬门禁违例] ${relPath}:${lineNo} 禁止裸调用 ctx.${readCaptureText(match[1])}，必须走 bus`);
      }
    }
    scanBusUsages({
      relPath,
      cleanText,
      serviceExports: params.serviceExports,
      fileEmits: params.fileEmits,
      errors: params.errors,
    });
  }
}

/**
 * 断言给定同步动作抛出含期望文本的错误，未抛出或消息不符时记录违例。
 * @param params 检查项标签、期望子串、同步动作与错误收集数组。
 * @returns 无返回值，断言失败时追加错误信息至 errors。
 */
function assertThrowsExpected(params: {
  readonly label: string;               /** 负测检查项可读名称 */
  readonly expectedFragment: string;    /** 期望抛错消息必须包含的子串 */
  readonly action: () => unknown;       /** 待执行且预期抛错的同步回调 */
  readonly errors: string[];            /** 契约违例消息收集数组 */
}): void {
  try {
    params.action();
    params.errors.push(`[越权未拦截] ${params.label} 预期抛错但实际放行`);
  } catch (caught: unknown) {
    let message = String(caught);
    if (caught instanceof Error) { message = caught.message; }
    if (!message.includes(params.expectedFragment)) {
      params.errors.push(`[拦截文案不符] ${params.label} 实际错误：${message}`);
    }
  }
}

/**
 * 验证清单自登记、20 位 ID、Bus 越权拦截、first 短路、两级日志、Store/HTTP 与 tool_calls。
 * @param errors 运行时契约违例消息收集数组。
 * @returns 全部运行时契约检查完成承诺（违规项追加至 errors）。
 */
async function checkRuntimeContracts(errors: string[]): Promise<void> {
  const tempCheckDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-check-app-'));
  const app = await mainMod.createApp({
    dataDir: tempCheckDir,
    configYaml: '',
    logDir: '',
    consoleLog: false,
    webApi: { enabled: true, port: 0, autoListen: false },
  });
  try {
    const manifests = app.bus.callFn({
      from: 'check', plugin: 'resources', fn: 'listModuleManifests', args: [], reason: '自检核验全部模块清单',
    });
    const manifestNames = manifests.map((item) => item.name);
    for (const expectedName of [
      'resources',
      'tools',
      'sessions',
      'store',
      'session-store',
      'model-runner',
      'bots',
      'workspaces',
      'ch_web_api',
      'app',
    ]) {
      if (!manifestNames.includes(expectedName)) {
        errors.push(`[清单缺失] listModuleManifests 未包含模块 ${expectedName}`);
      }
    }
    const modelBindings = app.bus.callFn({
      from: 'check', plugin: 'resources', fn: 'listEventBindings',
      args: ['session/call-model'], reason: '自检核验事件绑定登记',
    });
    if (!modelBindings.some((item) => item.module === 'model-runner' && item.handler === 'handleCallModel')) {
      errors.push('[事件登记缺失] session/call-model 未自动登记 model-runner#handleCallModel');
    }
    const probeSession = app.bus.callFn({
      from: 'check', plugin: 'sessions', fn: 'create',
      args: [{ model: 'xiaomi/mimo-v2.6-flash' }], reason: '自检验证 20 位有序会话 ID',
    });
    if (!/^\d{20}$/u.test(probeSession.row.id)) {
      errors.push(`[ID 规范违例] 默认会话 ID 必须为 20 位数字，实际：${probeSession.row.id}`);
    }

    assertThrowsExpected({
      label: 'bus.callFn 调用未导出私有方法',
      expectedFragment: '拒绝访问未导出成员',
      action: () => {
        app.bus.callFn({
          from: 'check', plugin: 'sessions', fn: '清理多余空闲会话' as never,
          args: [] as never, reason: '边界负测：调用私有方法应被拒绝',
        });
      },
      errors,
    });
    assertThrowsExpected({
      label: 'bus.readVal 读取未导出私有属性',
      expectedFragment: '拒绝访问未导出成员',
      action: () => {
        app.bus.readVal({
          from: 'check', plugin: 'sessions', key: 'sessionRecords' as never,
          reason: '边界负测：读取私有状态应被拒绝',
        });
      },
      errors,
    });
    assertThrowsExpected({
      label: 'bus.emit 发出未声明事件',
      expectedFragment: '拒绝发出未声明事件',
      action: () => {
        app.bus.emit({
          from: 'tools', event: 'app/ready' as never, mode: 'emit',
          payload: { argv: [] } as never, reason: '边界负测：发出未声明事件应被拒绝',
        });
      },
      errors,
    });
  } finally {
    await app.close();
    fs.rmSync(tempCheckDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  await checkBusFirstAndLogFile(errors);
  await checkProbes.检查两级会话日志(errors);
  await checkProbes.检查存储与HTTP渠道({ errors, getFastify: resolveWebApiFastify });
  await botsProbes.检查三段式提示词注入({ errors });
  await botsProbes.检查连发合并与并发会话操控({ errors, getFastify: resolveWebApiFastify });
  await p0Probes.检查聊天归档({ errors });
  await p0Probes.检查工具链补全与串行不短路({ errors });
  await p0Probes.检查本机来源校验({ errors, getFastify: resolveWebApiFastify });
  await p0Probes.检查会话地图与分叉血缘({ errors, getFastify: resolveWebApiFastify });
  p0Probes.检查单调编号与配置脱敏({ errors });
  await p1Probes.检查超长会话恢复与停机刷盘({ errors });
  await p1Probes.检查模型重试与步数停机({ errors });
  await toolsProbes.检查内建工具与开发路由({ errors, getFastify: resolveWebApiFastify });
  await appendInboxProbes.检查队列与统一收件({ errors });
  await feishuProbes.检查飞书渠道探针({ errors, getFastify: resolveWebApiFastify });
  await audit590Probes.检查590安全与并发边界({ errors });
  await auditDbWebProbes.检查590索引编辑器与多Bot迁移({ errors });
  await workspacesProbes.检查工作区插件闭环({ errors, getFastify: resolveWebApiFastify });

  // 验证多步工具历史序列化必须保留 assistant.tool_calls。
  const pingCall = { id: 'tc_1', name: 'ping', arguments: { host: 'local' } };
  const history: SessionMessage[] = [
    { role: 'user', text: '查一下状态', timestamp: 1 },
    { role: 'assistant', text: '', toolCalls: [pingCall], timestamp: 2 },
    { role: 'toolResult', text: 'ok', toolCallId: 'tc_1', timestamp: 3 },
  ];
  const serialized = modelRunnerMod.buildOpenAiMessages({ systemPrompts: [], messages: history });
  const assistantMsg = serialized[1];
  if (assistantMsg === undefined || assistantMsg.role !== 'assistant' || assistantMsg.tool_calls === undefined) {
    errors.push('[tool_calls 修复失效] buildOpenAiMessages 未保留 assistant.tool_calls');
  }
  if (assistantMsg !== undefined && assistantMsg.tool_calls !== undefined) {
    const firstToolCall = assistantMsg.tool_calls[0];
    if (firstToolCall === undefined || firstToolCall.function.name !== 'ping') {
      errors.push('[tool_calls 修复失效] buildOpenAiMessages 首条 tool_call 函数名不匹配');
    }
  }
}

/**
 * 实测 bus.emit + bus.on 的 first 短路语义、竖线缩进 [HANDLE] 日志以及按天日志文件落盘。
 * @param errors 契约违例消息收集数组。
 * @returns 校验完成承诺（违规项追加至 errors）。
 */
async function checkBusFirstAndLogFile(errors: string[]): Promise<void> {
  const tempLogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-bus-log-'));
  const probeCtx = new cordis.Context();
  const capturedLogs: string[] = [];
  const probeBus = new busMod.Bus(probeCtx, {
    logDir: tempLogDir, consoleLog: false, onLog: (line) => capturedLogs.push(line),
  });
  try {
    await probeBus.mount({
      plugin: resourcesMod.Resources, config: { dir: tempLogDir, configYaml: '', bus: probeBus },
      manifest: resourcesMod.Resources.manifest, reason: '自检挂载临时 Resources',
    });
    await probeBus.mount({
      plugin: toolsMod.Tools, config: { bus: probeBus },
      manifest: toolsMod.Tools.manifest, reason: '自检挂载临时 Tools',
    });
    await probeBus.mount({
      plugin: sessionsMod.Sessions, config: { bus: probeBus },
      manifest: sessionsMod.Sessions.manifest, reason: '自检挂载临时 Sessions',
    });

    let secondCalls = 0;
    probeBus.on({
      module: 'probe-a', event: 'session/call-model', handlerName: 'firstReply',
      reason: '首响应返回 true 并立即收口', handler: () => true,
    });
    probeBus.on({
      module: 'probe-b', event: 'session/call-model', handlerName: 'shouldSkip',
      reason: '验证 first 短路后绝不被触发', handler: () => { secondCalls += 1; return true; },
    });

    // 发出 first 模式事件，验证首个返回 true 的监听器立即截断后续监听执行。
    const handled = await probeBus.emit({
      from: 'sessions', event: 'session/call-model', mode: 'first',
      payload: {} as never, reason: '自检测试 first 短路与竖线日志输出',
    });
    if (!handled || secondCalls !== 0) {
      errors.push(`[first 语义失效] handled=${String(handled)} secondCalls=${String(secondCalls)}`);
    }
    const hasEmitLine = capturedLogs.some((line) => line.includes('[EMIT]') && line.includes('自检测试 first 短路'));
    const hasHandleLine = capturedLogs.some(
      (line) => line.includes('│   └─ [HANDLE]')
        && line.includes('Check_App.ts:')
        && line.includes('probe-a.firstReply')
        && line.includes('首响应返回 true 并立即收口'),
    );
    if (!hasEmitLine || !hasHandleLine) {
      errors.push('[竖线日志缺失] bus.emit + bus.on 未输出完整 [EMIT] 或缩进 [HANDLE] 日志');
    }
    if (!/jimu-\d{8}\.log$/u.test(probeBus.logFilePath) || !fs.existsSync(probeBus.logFilePath)) {
      errors.push(`[日志落盘失败] 未按天生成日志文件：${probeBus.logFilePath}`);
    }
    if (fs.existsSync(probeBus.logFilePath)) {
      const diskText = fs.readFileSync(probeBus.logFilePath, 'utf8');
      if (!diskText.includes('[EMIT]') || !diskText.includes('[HANDLE]')) {
        errors.push('[落盘内容缺失] 按天日志文件未写入 [EMIT] / [HANDLE] 记录');
      }
    }
  } finally {
    await probeCtx.fiber.dispose();
    fs.rmSync(tempLogDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * 串联执行全部静态与运行时校验并输出清晰摘要。
 * @returns 进程退出码（0 表示全量通过，1 表示存在违例或失败）。
 */
export async function runChecks(): Promise<number> {
  const errors: string[] = [];
  const sourceFiles = collectSourceFiles(APP_DIR);
  const manifests: readonly ModuleManifest[] = [
    resourcesMod.Resources.manifest, toolsMod.Tools.manifest, sessionsMod.Sessions.manifest,
    storeMod.Store.manifest, sessionStoreMod.SessionStore.manifest,
    modelRunnerMod.ModelRunner.manifest, eventTraceMod.EventTrace.manifest,
    botsMod.Bots.manifest, workspacesMod.Workspaces.manifest, webApiMod.WebApiChannel.manifest,
    feishuMod.ChFeishu.manifest, mainMod.APP_MANIFEST,
  ];
  const serviceExports = new Map<string, ReadonlySet<string>>();
  for (const manifest of manifests) {
    validateManifest({ manifest, errors });
    if (manifest.serviceKey !== undefined) {
      serviceExports.set(manifest.serviceKey, new Set(manifest.exports.map((spec) => spec.name)));
    }
  }
  const fileEmits = new Map<string, ReadonlySet<string>>([
    ['Resources.js', new Set(resourcesMod.Resources.manifest.emits.map((spec) => spec.event))],
    ['Tools.js', new Set(toolsMod.Tools.manifest.emits.map((spec) => spec.event))],
    ['Sessions.js', new Set(sessionsMod.Sessions.manifest.emits.map((spec) => spec.event))],
    ['plugins/store/Index.js', new Set(storeMod.Store.manifest.emits.map((spec) => spec.event))],
    ['plugins/session-store/Index.js', new Set(sessionStoreMod.SessionStore.manifest.emits.map((spec) => spec.event))],
    ['plugins/model-runner/Index.js', new Set(modelRunnerMod.ModelRunner.manifest.emits.map((spec) => spec.event))],
    ['plugins/event-trace/Index.js', new Set(eventTraceMod.EventTrace.manifest.emits.map((spec) => spec.event))],
    ['plugins/bots/Index.js', new Set(botsMod.Bots.manifest.emits.map((spec) => spec.event))],
    ['plugins/workspaces/Index.js', new Set(workspacesMod.Workspaces.manifest.emits.map((spec) => spec.event))],
    ['plugins/ch_web_api/Index.js', new Set(webApiMod.WebApiChannel.manifest.emits.map((spec) => spec.event))],
    ['plugins/ch_feishu/Index.js', new Set(feishuMod.ChFeishu.manifest.emits.map((spec) => spec.event))],
    ['Main.js', new Set(mainMod.APP_MANIFEST.emits.map((spec) => spec.event))],
  ]);

  runStaticScans({ sourceFiles, serviceExports, fileEmits, errors });
  await checkRuntimeContracts(errors);
  if (errors.length > 0) {
    for (const issue of errors) {
      console.error(`FAIL ${issue}`);
    }
    return 1;
  }
  console.log(
    `[Check_App] PASS | files=${String(sourceFiles.length)} | manifests=${String(manifests.length)}`
      + ' | bus-gate=OK | two-level-log=OK | store-sqlite=OK | ch_web_api=OK | tool_calls=OK'
      + ' | bots=OK | archive=OK | p0=OK',
  );
  return 0;
}

if (import.meta.main) {
  runChecks()
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      // 兜底捕获自检执行期意外异常并返回失败退出码 1。
      console.error(`[Check_App] 运行异常：${String(error)}`);
      process.exit(1);
    });
}
