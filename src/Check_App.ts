/**
 * 积木 AI 架构与边界自检门禁（同时支持 node 与 bun 直接执行）：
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
import * as eventTraceMod from './plugins/EventTrace.js';
import * as modelRunnerMod from './plugins/ModelRunner.js';
import * as sessionStoreMod from './plugins/SessionStore.js';
import * as storeMod from './plugins/Store.js';
import * as webApiMod from './plugins/ch_web_api.js';
import * as resourcesMod from './Resources.js';
import * as sessionsMod from './Sessions.js';
import * as toolsMod from './Tools.js';
import type { EventDispatchMode, ModuleManifest, SessionMessage } from './Types.ts';
import * as checkProbes from './utils/CheckRuntimeProbes.js';

/** 合法的事件投递语义与导出成员类别集合。 */
const VALID_DISPATCH_MODES = new Set<EventDispatchMode>(['serial', 'first', 'emit']);
const VALID_EXPORT_KINDS = new Set<string>(['method', 'readonly']);
const APP_DIR = path.dirname(url.fileURLToPath(import.meta.url));  //M 动态定位源码根目录

/** 允许直接使用底层 ctx 原语的基础设施/自检文件白名单。 */
const RAW_CTX_EXEMPT_FILES = new Set<string>([
  'Bus.ts',                   /** 总线显式门面本身封装 Cordis 原语 */
  'Check_App.ts',             /** 自检门禁脚本自身执行边界测试 */
  'plugins/EventTrace.js',    /** 可选独立旁听插件 */
]);

/** 从可能为 undefined 的正则捕获组中读取字符串。 */
function readCaptureText(raw: string | undefined): string {
  if (raw !== undefined) return raw;

  return '';
}

/** 从可能为 undefined 的索引中读取数字。 */
function readMatchIndex(raw: number | undefined): number {
  if (raw !== undefined) return raw;

  return 0;
}

/** 提取已挂载 HTTP 渠道内部的 Fastify 实例（供无端口路由 inject 自检）。 */
function resolveWebApiFastify(ctx: unknown): fastifyMod.FastifyInstance {
  const rec = ctx as { readonly webApi?: webApiMod.WebApiChannel };
  if (rec.webApi === undefined) {
    throw new Error('[Check_App] ctx.webApi 尚未挂载');
  }
  return rec.webApi.getFastifyForTest();
}

/** 递归收集指定目录下全部 .ts 与 .js 源码文件路径（按路径排序）。 */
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

/** 剥离单行与块级注释但保留换行符（保证静态扫描行号精确）。 */
function stripCommentsKeepLines(source: string): string {
  const withoutBlock = source.replace(/\/\*[\s\S]*?\*\//gu, (match) => match.replace(/[^\n]/gu, ' '));
  return withoutBlock.replace(/\/\/[^\n]*/gu, '');
}

/** 根据字符偏移计算 1 基源码行号。 */
function getLineNumberAt(text: string, index: number): string {
  const prefix = text.slice(0, index);
  return String(prefix.split('\n').length);
}

/** 校验单份 ModuleManifest 的字段完整性与枚举合法性。 */
function validateManifest(manifest: ModuleManifest, errors: string[]): void {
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

/** 扫描单个文件中的总线调用（bus.callFn / bus.readVal / bus.emit）并与 manifest 清单对账。 */
function scanBusUsages(
  relPath: string,
  cleanText: string,
  serviceExports: ReadonlyMap<string, ReadonlySet<string>>,
  fileEmits: ReadonlyMap<string, ReadonlySet<string>>,
  errors: string[],
): void {
  let declaredEmits = fileEmits.get(relPath);
  if (declaredEmits === undefined) {
    declaredEmits = new Set<string>();
  }
  const emitBlockRe = /\bbus\.emit\(\s*\{([\s\S]*?)\}\s*\)/gu;
  for (const match of cleanText.matchAll(emitBlockRe)) {
    const eventMatch = /\bevent:\s*['"]([^'"]+)['"]/u.exec(readCaptureText(match[1]));
    if (eventMatch !== null) {
      const eventName = readCaptureText(eventMatch[1]);
      if (!declaredEmits.has(eventName)) {
        const lineNo = getLineNumberAt(cleanText, readMatchIndex(match.index));
        errors.push(`[事件未声明] ${relPath}:${lineNo} bus.emit ${eventName}`);
      }
    }
  }

  const callBlockRe = /\bbus\.(callFn|readVal)\(\s*\{([\s\S]*?)\}\s*\)/gu;
  for (const match of cleanText.matchAll(callBlockRe)) {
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
    const allowSet = serviceExports.get(pluginName);
    if (allowSet === undefined || !allowSet.has(memberName)) {
      const lineNo = getLineNumberAt(cleanText, readMatchIndex(match.index));
      errors.push(`[静态边界违例] ${relPath}:${lineNo} 通过 bus 访问未导出成员 ${pluginName}.${memberName}`);
    }
  }
}

/** 执行全部静态扫描：零假桩词、禁止业务文件裸调 ctx、bus 静态导出与事件对账。 */
function runStaticScans(
  sourceFiles: readonly string[],
  serviceExports: ReadonlyMap<string, ReadonlySet<string>>,
  fileEmits: ReadonlyMap<string, ReadonlySet<string>>,
  errors: string[],
): void {
  const forbiddenWord = new RegExp(`\\b${'mo'}${'ck'}\\b`, 'iu');
  const bareServiceRe = /\bctx\.(resources|tools|sessions|model|trace|store|sessionStore|webApi)\.([\p{L}\p{N}_$]+)/gu;
  const bareEventRe = /\bctx\.(emit|serial|bail|parallel|on|once)\s*\(/gu;

  for (const filePath of sourceFiles) {
    const relPath = path.relative(APP_DIR, filePath).split(path.sep).join('/');
    const rawText = fs.readFileSync(filePath, 'utf8');
    const rawLines = rawText.split(/\r?\n/u);
    for (let index = 0; index < rawLines.length; index += 1) {
      if (forbiddenWord.test(readCaptureText(rawLines[index]))) {
        errors.push(`[禁区违例] ${relPath}:${String(index + 1)} 命中禁止词`);
      }
    }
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
        errors.push(`[硬门禁违例] ${relPath}:${lineNo} 禁止裸访问 ctx.${svcName}.${memName}，必须走 bus`);
      }
      for (const match of lineText.matchAll(bareEventRe)) {
        errors.push(`[硬门禁违例] ${relPath}:${lineNo} 禁止裸调用 ctx.${readCaptureText(match[1])}，必须走 bus`);
      }
    }
    scanBusUsages(relPath, cleanText, serviceExports, fileEmits, errors);
  }
}

/** 断言给定同步动作抛出含期望文本的错误，未抛出或消息不符时记录违例。 */
function assertThrowsExpected(label: string, expectedFragment: string, action: () => unknown, errors: string[]): void {
  try {
    action();
    errors.push(`[越权未拦截] ${label} 预期抛错但实际放行`);
  } catch (caught: unknown) {
    let message = String(caught);
    if (caught instanceof Error) { message = caught.message; }
    if (!message.includes(expectedFragment)) { errors.push(`[拦截文案不符] ${label} 实际错误：${message}`); }
  }
}

/** 验证清单自登记、20 位 ID、Bus 越权拦截、first 短路、两级日志、Store/HTTP 与 tool_calls。 */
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
      'resources', 'tools', 'sessions', 'store', 'session-store', 'model-runner', 'ch_web_api', 'app',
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

    assertThrowsExpected('bus.callFn 调用未导出私有方法', '拒绝访问未导出成员', () => {
      app.bus.callFn({
        from: 'check', plugin: 'sessions', fn: '清理多余空闲会话' as never,
        args: [] as never, reason: '边界负测：调用私有方法应被拒绝',
      });
    }, errors);
    assertThrowsExpected('bus.readVal 读取未导出私有属性', '拒绝访问未导出成员', () => {
      app.bus.readVal({
        from: 'check', plugin: 'sessions', key: 'sessionRecords' as never,
        reason: '边界负测：读取私有状态应被拒绝',
      });
    }, errors);
    assertThrowsExpected('bus.emit 发出未声明事件', '拒绝发出未声明事件', () => {
      app.bus.emit({
        from: 'tools', event: 'app/ready' as never, mode: 'emit',
        payload: { argv: [] } as never, reason: '边界负测：发出未声明事件应被拒绝',
      });
    }, errors);
  } finally {
    await app.close();
    fs.rmSync(tempCheckDir, { recursive: true, force: true });
  }

  await checkBusFirstAndLogFile(errors);
  await checkProbes.检查两级会话日志(errors);
  await checkProbes.检查存储与HTTP渠道(errors, resolveWebApiFastify);

  //M 验证 P0 修复：多步工具历史序列化必须保留 assistant.tool_calls。
  const pingCall = { id: 'tc_1', name: 'ping', arguments: { host: 'local' } };
  const history: SessionMessage[] = [
    { role: 'user', text: '查一下状态', timestamp: 1 },
    { role: 'assistant', text: '', toolCalls: [pingCall], timestamp: 2 },
    { role: 'toolResult', text: 'ok', toolCallId: 'tc_1', timestamp: 3 },
  ];
  const serialized = modelRunnerMod.buildOpenAiMessages([], history);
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

/** 实测 bus.emit + bus.on 的 first 短路语义、竖线缩进 [HANDLE] 日志以及按天日志文件落盘。 */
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

    const handled = await probeBus.emit({
      from: 'sessions', event: 'session/call-model', mode: 'first',
      payload: {} as never, reason: '自检测试 first 短路与竖线日志输出',
    });
    if (!handled || secondCalls !== 0) {
      errors.push(`[first 语义失效] handled=${String(handled)} secondCalls=${String(secondCalls)}`);
    }
    const hasEmitLine = capturedLogs.some((line) => line.includes('[EMIT]') && line.includes('自检测试 first 短路'));
    const hasHandleLine = capturedLogs.some(
      (line) => line.includes('│   └─ [HANDLE] probe-a.firstReply') && line.includes('首响应返回 true 并立即收口'),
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
    fs.rmSync(tempLogDir, { recursive: true, force: true });
  }
}

/** 串联执行全部静态与运行时校验并输出清晰摘要。 */
export async function runChecks(): Promise<number> {
  const errors: string[] = [];
  const sourceFiles = collectSourceFiles(APP_DIR);
  const manifests: readonly ModuleManifest[] = [
    resourcesMod.Resources.manifest, toolsMod.Tools.manifest, sessionsMod.Sessions.manifest,
    storeMod.Store.manifest, sessionStoreMod.SessionStore.manifest,
    modelRunnerMod.ModelRunner.manifest, eventTraceMod.EventTrace.manifest,
    webApiMod.WebApiChannel.manifest, mainMod.APP_MANIFEST,
  ];
  const serviceExports = new Map<string, ReadonlySet<string>>();
  for (const manifest of manifests) {
    validateManifest(manifest, errors);
    if (manifest.serviceKey !== undefined) {
      serviceExports.set(manifest.serviceKey, new Set(manifest.exports.map((spec) => spec.name)));
    }
  }
  const fileEmits = new Map<string, ReadonlySet<string>>([
    ['Resources.js', new Set(resourcesMod.Resources.manifest.emits.map((spec) => spec.event))],
    ['Tools.js', new Set(toolsMod.Tools.manifest.emits.map((spec) => spec.event))],
    ['Sessions.js', new Set(sessionsMod.Sessions.manifest.emits.map((spec) => spec.event))],
    ['plugins/Store.js', new Set(storeMod.Store.manifest.emits.map((spec) => spec.event))],
    ['plugins/SessionStore.js', new Set(sessionStoreMod.SessionStore.manifest.emits.map((spec) => spec.event))],
    ['plugins/ModelRunner.js', new Set(modelRunnerMod.ModelRunner.manifest.emits.map((spec) => spec.event))],
    ['plugins/EventTrace.js', new Set(eventTraceMod.EventTrace.manifest.emits.map((spec) => spec.event))],
    ['plugins/ch_web_api.js', new Set(webApiMod.WebApiChannel.manifest.emits.map((spec) => spec.event))],
    ['Main.js', new Set(mainMod.APP_MANIFEST.emits.map((spec) => spec.event))],
  ]);

  runStaticScans(sourceFiles, serviceExports, fileEmits, errors);
  await checkRuntimeContracts(errors);
  if (errors.length > 0) {
    for (const issue of errors) {
      console.error(`FAIL ${issue}`);
    }
    return 1;
  }
  console.log(
    `[Check_App] PASS | files=${String(sourceFiles.length)} | manifests=${String(manifests.length)}`
      + ' | bus-gate=OK | two-level-log=OK | store-sqlite=OK | ch_web_api=OK | tool_calls=OK',
  );
  return 0;
}

if (import.meta.main) {
  runChecks()
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      //G 兜底捕获自检执行期意外异常并返回失败退出码 1。
      console.error(`[Check_App] 运行异常：${String(error)}`);
      process.exit(1);
    });
}
