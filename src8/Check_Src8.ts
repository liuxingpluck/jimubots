/**
 * src8 架构与边界自检门禁（同时支持 node 与 bun 直接执行）：
 * 1. 全目录零假桩词扫描；2. 全部 Service 的 static readonly manifest 校验；
 * 3. 运行时边界防火墙、first 短路与 tool_calls 序列化实测；
 * 4. 静态扫描外部 ctx.<service>.<member> 白名单与事件发出声明对账。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';
import * as cordis from 'cordis';
import * as contractMod from './Contract.ts';
import * as mainMod from './Main.ts';
import * as modelRunnerMod from './plugins/ModelRunner.ts';
import * as stackLoggerMod from './plugins/StackLogger.ts';
import * as resourcesMod from './Resources.ts';
import * as sessionsMod from './Sessions.ts';
import * as toolsMod from './Tools.ts';
import type { EventDispatchMode, ModuleManifest, SessionMessage } from './Types.ts';

/** 合法的事件投递语义与导出成员类别集合。 */
const VALID_DISPATCH_MODES = new Set<EventDispatchMode>(['serial', 'first', 'emit']);
const VALID_EXPORT_KINDS = new Set<string>(['method', 'readonly']);
const SRC8_DIR = path.dirname(url.fileURLToPath(import.meta.url));  //M 动态定位 src8 目录

/**
 * 递归收集指定目录下全部 .ts 源码文件路径（按路径排序）。
 * @param dirPath 起始扫描目录。
 * @returns 绝对路径数组。
 */
function collectTsFiles(dirPath: string): string[] {
  const collected: string[] = [];  //M 递归收集到的 .ts 文件路径
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collected.push(...collectTsFiles(fullPath));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith('.ts')) {
      collected.push(fullPath);
    }
  }
  return collected.sort();
}

/**
 * 剥离单行与块级注释但保留换行符（保证静态扫描行号精确）。
 * @param source 原始 TypeScript 源码文本。
 * @returns 保留行号结构的去注释文本。
 */
function stripCommentsKeepLines(source: string): string {
  const withoutBlock = source.replace(/\/\*[\s\S]*?\*\//gu, (match) => match.replace(/[^\n]/gu, ' '));
  return withoutBlock.replace(/\/\/[^\n]*/gu, '');
}

/**
 * 校验单份 ModuleManifest 的字段完整性与枚举合法性。
 * @param manifest 待校验的模块自声明能力清单。
 * @param errors 错误收集数组。
 */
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

/**
 * 执行全部静态扫描：零假桩词、外部 ctx.<service>.<member> 白名单与事件发出对账。
 * @param tsFiles 全部 .ts 文件路径列表。
 * @param serviceExports 服务键名 → 白名单集合映射。
 * @param fileEmits 相对文件路径 → 已声明发出事件集合映射。
 * @param errors 错误收集数组。
 */
function runStaticScans(
  tsFiles: readonly string[],
  serviceExports: ReadonlyMap<string, ReadonlySet<string>>,
  fileEmits: ReadonlyMap<string, ReadonlySet<string>>,
  errors: string[],
): void {
  const forbiddenWord = new RegExp(`\\b${'mo'}${'ck'}\\b`, 'iu');
  const accessPattern = /\bctx\.(resources|tools|sessions|model|stackLogger)\.([A-Za-z_$][A-Za-z0-9_$]*)/gu;
  const emitPatterns = [
    /\.(?:emit|serial|bail|parallel)\(\s*['"]((?:session\/|resources\/|app\/)[^'"]+)['"]/gu,
    /dispatchFirst\(\s*[^,]+,\s*['"]((?:session\/|resources\/|app\/)[^'"]+)['"]/gu,
  ];
  for (const filePath of tsFiles) {
    const relPath = path.relative(SRC8_DIR, filePath).split(path.sep).join('/');
    const rawText = fs.readFileSync(filePath, 'utf8');
    const rawLines = rawText.split(/\r?\n/u);
    for (let index = 0; index < rawLines.length; index += 1) {
      if (forbiddenWord.test(rawLines[index] ?? '')) {
        errors.push(`[禁区违例] ${relPath}:${String(index + 1)} 命中禁止词`);
      }
    }
    //G 自检脚本自身包含边界测试与事件探测语句，跳过静态自扫描避免误报。
    if (relPath === 'Check_Src8.ts') {
      continue;
    }
    const cleanLines = stripCommentsKeepLines(rawText).split(/\r?\n/u);
    const declaredEmits = fileEmits.get(relPath) ?? new Set<string>();
    for (let index = 0; index < cleanLines.length; index += 1) {
      const lineText = cleanLines[index] ?? '';
      const lineNo = String(index + 1);
      for (const match of lineText.matchAll(accessPattern)) {
        const allowSet = serviceExports.get(match[1] ?? '');
        if (allowSet === undefined || !allowSet.has(match[2] ?? '')) {
          errors.push(`[静态边界违例] ${relPath}:${lineNo} 访问未导出成员 ctx.${match[1] ?? ''}.${match[2] ?? ''}`);
        }
      }
      //G Contract.ts 仅封装通用派发原语而非业务事件源，跳过事件发出声明对账。
      if (relPath === 'Contract.ts') {
        continue;
      }
      for (const pattern of emitPatterns) {
        for (const match of lineText.matchAll(pattern)) {
          const eventName = match[1] ?? '';
          if (!declaredEmits.has(eventName)) {
            errors.push(`[事件未声明] ${relPath}:${lineNo} 发出未声明事件 ${eventName}`);
          }
        }
      }
    }
  }
}

/**
 * 断言给定回调抛出带 [src8 边界拦截] 前缀的异常，未抛错或前缀不匹配时记录失败。
 * @param label 检查项说明。
 * @param action 预期触发边界拦截的回调。
 * @param errors 错误收集数组。
 */
function assertBoundaryThrows(label: string, action: () => void, errors: string[]): void {
  try {
    action();
    errors.push(`[运行时边界失效] ${label} 未触发拦截`);
  } catch (caught: unknown) {
    //M 校验捕获到的异常文案必须包含统一边界拦截前缀。
    let message = String(caught);
    if (caught instanceof Error) {
      message = caught.message;
    }
    if (!message.includes(contractMod.BOUNDARY_ERROR_PREFIX)) {
      errors.push(`[运行时边界报错不符] ${label} 抛出：${message}`);
    }
  }
}

/**
 * 执行运行时边界拦截、清单自登记、first 派发短路与 tool_calls 序列化实测。
 * @param errors 错误收集数组。
 */
async function checkRuntimeContracts(errors: string[]): Promise<void> {
  const app = await mainMod.createApp8({ configYaml: '' });
  try {
    const manifestNames = app.ctx.resources.listModuleManifests().map((item) => item.name);
    for (const expectedName of ['resources', 'tools', 'sessions', 'model-runner', 'stack-logger', 'app']) {
      if (!manifestNames.includes(expectedName)) {
        errors.push(`[清单缺失] listModuleManifests 未包含模块 ${expectedName}`);
      }
    }
    const modelBindings = app.ctx.resources.listEventBindings('session/call-model');
    if (!modelBindings.some((item) => item.module === 'model-runner' && item.handler === 'handleCallModel')) {
      errors.push('[事件登记缺失] session/call-model 未自动登记 model-runner#handleCallModel');
    }
    const rObj = app.ctx.resources as unknown as Record<string, unknown>;
    const tObj = app.ctx.tools as unknown as Record<string, unknown>;
    const sObj = app.ctx.sessions as unknown as Record<string, unknown>;
    const mObj = app.ctx.model as unknown as Record<string, unknown>;
    assertBoundaryThrows('ctx.resources.undeclaredProbe', () => void rObj.undeclaredProbe, errors);
    assertBoundaryThrows('ctx.tools.toolSpecs', () => void tObj.toolSpecs, errors);
    assertBoundaryThrows('ctx.sessions.evictExcessIdle', () => void sObj.evictExcessIdle, errors);
    assertBoundaryThrows('ctx.sessions.sessionRecords', () => void sObj.sessionRecords, errors);
    assertBoundaryThrows('ctx.model.handleCallModel', () => void mObj.handleCallModel, errors);
    assertBoundaryThrows('overwrite ctx.resources.root', () => { rObj.root = 'forbidden'; }, errors);
  } finally {
    await app.close();
  }

  //M 验证 first 派发语义：首个监听者返回 true 收口后，第二个监听者绝不会被调用。
  const probeCtx = new cordis.Context();
  let secondCalls = 0;
  probeCtx.on('session/call-model', () => true);
  probeCtx.on('session/call-model', () => { secondCalls += 1; return true; });
  const handled = await contractMod.dispatchFirst(probeCtx, 'session/call-model', {} as never);
  await probeCtx.fiber.dispose();
  if (!handled || secondCalls !== 0) {
    errors.push(`[first 语义失效] handled=${String(handled)} secondCalls=${String(secondCalls)}`);
  }

  //M 验证 P0 修复：多步工具历史序列化必须保留 assistant.tool_calls。
  const pingCall = { id: 'tc_1', name: 'ping', arguments: { host: 'local' } };
  const history: SessionMessage[] = [
    { role: 'user', text: '查一下状态', timestamp: 1 },
    { role: 'assistant', text: '', toolCalls: [pingCall], timestamp: 2 },
    { role: 'toolResult', text: 'ok', toolCallId: 'tc_1', timestamp: 3 },
  ];
  const serialized = modelRunnerMod.buildOpenAiMessages([], history);
  if (serialized[1]?.role !== 'assistant' || serialized[1].tool_calls?.[0]?.function.name !== 'ping') {
    errors.push('[tool_calls 修复失效] buildOpenAiMessages 未保留 assistant.tool_calls');
  }
}

/**
 * 串联执行全部静态与运行时校验并输出清晰摘要。
 * @returns 退出码（0 全部通过，1 存在违例）。
 */
export async function runChecks(): Promise<number> {
  const errors: string[] = [];  //M 全量违规项收集数组
  const tsFiles = collectTsFiles(SRC8_DIR);
  const manifests: readonly ModuleManifest[] = [
    resourcesMod.Resources.manifest, toolsMod.Tools.manifest, sessionsMod.Sessions.manifest,
    modelRunnerMod.ModelRunner.manifest, stackLoggerMod.StackLogger.manifest, mainMod.APP_MANIFEST,
  ];
  const serviceExports = new Map<string, ReadonlySet<string>>();
  for (const manifest of manifests) {
    validateManifest(manifest, errors);
    if (manifest.serviceKey !== undefined) {
      serviceExports.set(manifest.serviceKey, new Set(manifest.exports.map((spec) => spec.name)));
    }
  }
  const fileEmits = new Map<string, ReadonlySet<string>>([
    ['Resources.ts', new Set(resourcesMod.Resources.manifest.emits.map((spec) => spec.event))],
    ['Tools.ts', new Set(toolsMod.Tools.manifest.emits.map((spec) => spec.event))],
    ['Sessions.ts', new Set(sessionsMod.Sessions.manifest.emits.map((spec) => spec.event))],
    ['plugins/ModelRunner.ts', new Set(modelRunnerMod.ModelRunner.manifest.emits.map((spec) => spec.event))],
    ['plugins/StackLogger.ts', new Set(stackLoggerMod.StackLogger.manifest.emits.map((spec) => spec.event))],
    ['Main.ts', new Set(mainMod.APP_MANIFEST.emits.map((spec) => spec.event))],
  ]);

  runStaticScans(tsFiles, serviceExports, fileEmits, errors);
  await checkRuntimeContracts(errors);
  if (errors.length > 0) {
    for (const issue of errors) {
      console.error(`FAIL ${issue}`);
    }
    return 1;
  }
  console.log(
    `[Check_Src8] PASS | files=${String(tsFiles.length)} | manifests=${String(manifests.length)}`
      + ' | boundary=OK | first-dispatch=OK | tool_calls=OK | zero-fake-stubs=OK',
  );
  return 0;
}

if (import.meta.main) {
  runChecks()
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      //G 兜底捕获自检执行期意外异常并返回失败退出码 1。
      console.error(`[Check_Src8] 运行异常：${String(error)}`);
      process.exit(1);
    });
}
