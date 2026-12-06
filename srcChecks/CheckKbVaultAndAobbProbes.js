// @ts-check
/**
 * 积木 AI 阶段一核心扩展全量自检探针（供 CheckSuiteRegistry.ts 调用）：
 * 1. 验证 dev.source_dir 解析、GET /api/health sourceAvailable（零路径泄漏）、PATCH /api/settings/dev
 *    无损写回、POST /api/dev/open-in-vscode source_dir_unavailable 404 及 TraceStack Bun 编译路径提取；
 * 2. 验证 GET /api/sessions/:id/prompt-artifact 内联提示词与超长工具产物读取及防穿越边界；
 * 3. 验证层次化知识库 /api/kb/* 全部 6 条接口、Obsidian 原生文件夹 .md 同步（改名/删除清理）与批导脱敏幂等；
 * 4. 验证 AOBB 插件 6 大工具全链路运行（keepAtLeastOne: true 强锁）与 /api/programs 伴生服务探测。
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import * as url from 'node:url';
import * as mainEntry from '../src/Main.js';
import * as configParser from '../src/utils/ConfigParser.js';
import * as recordUtils from '../src/utils/RecordUtils.js';
import * as staticCallMap from '../src/trace/callmap/StaticCallMap.js';

/** 仓库根目录绝对路径（仅在测试内部用于拼装合法 source_dir）。 */
const REPO_ROOT_DIR = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..');

/** 探针远端鉴权共享令牌。 */
const PROBE_TOKEN = 'phase1-kb-aobb-probe-token';

/**
 * 校验 AST 静态源码定位查表器（StaticCallMap）：核验精确命中、零宿主机绝对路径泄漏与未知键安全回退。
 * @param {string[]} errors 错误收集数组。
 */
function checkStaticCallMapLookup(errors) {
  if (staticCallMap.getStaticCallMapSize() < 100) {
    errors.push(`[StaticCallMap 容量异常] size=${String(staticCallMap.getStaticCallMapSize())}`);
  }
  const entryLoc = staticCallMap.resolveEntryLocation('POST /api/message/async');
  if (!entryLoc.startsWith('plugins/ch_web_api/SessionRoutes.js:')) {
    errors.push(`[StaticCallMap 入口定位失败] expected=plugins/ch_web_api/SessionRoutes.js:* actual=${entryLoc}`);
  }
  const callLoc = staticCallMap.resolveBusCallLocation({
    kind: 'CALL',
    from: 'app',
    target: 'resources.recordModuleManifest',
    reason: '初始化：集中登记应用总装入口插件能力声明',
  });
  if (!callLoc.startsWith('Main.js:')) {
    errors.push(`[StaticCallMap 调用点定位失败] expected=Main.js:* actual=${callLoc}`);
  }
  const fallbackLoc = staticCallMap.resolveBusCallLocation({
    kind: 'CALL',
    from: 'probe-dyn',
    target: 'demo.missing',
    reason: '不存在的动态调用测试',
  });
  if (fallbackLoc !== 'probe-dyn:0') {
    errors.push(`[StaticCallMap 回退格式失败] expected=probe-dyn:0 actual=${fallbackLoc}`);
  }

  const parsedDev = configParser.parseDevConfig({ source_dir: '/tmp/repo-a', editor_path: 'code.cmd' });
  if (parsedDev.sourceDir !== '/tmp/repo-a' || parsedDev.editorPath !== 'code.cmd') {
    errors.push(`[parseDevConfig 解析失败] ${JSON.stringify(parsedDev)}`);
  }
}

/**
 * 启动本地临时 HTTP 服务模拟 AOBB 控制台与伴生程序接口并记录每次请求路径和载荷。
 * @returns {Promise<{
 *   readonly server: http.Server,
 *   readonly port: number,
 *   readonly calls: Array<{ readonly method: string, readonly path: string, readonly body: Record<string, unknown> }>,
 * }>} 临时服务端句柄与请求记录数组。
 */
async function startLocalAobbServer() {
  /** @type {Array<{ readonly method: string, readonly path: string, readonly body: Record<string, unknown> }>} */
  const calls = [];
  const server = http.createServer((req, res) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on('data', (/** @type {unknown} */ chunk) => {
      if (Buffer.isBuffer(chunk)) chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      /** @type {Record<string, unknown>} */
      let body = {};
      if (raw.length > 0) {
        body = recordUtils.toPlainObject(JSON.parse(raw));
      }
      const reqUrl = req.url ?? '/';
      const method = req.method ?? 'GET';
      calls.push({ method, path: reqUrl, body });

      res.writeHead(200, { 'content-type': 'application/json' });
      if (reqUrl === '/api/v1/health') {
        res.end(JSON.stringify({ ok: true, service: 'aobb-dock' }));
        return;
      }
      if (reqUrl === '/api/v1/ai/instances') {
        res.end(JSON.stringify({ instances: [{ id: 'inst-1' }, { id: 'inst-2' }] }));
        return;
      }
      if (reqUrl === '/api/v1/ai/ensure') {
        res.end(JSON.stringify({ id: 'inst-1', status: 'running' }));
        return;
      }
      if (reqUrl.endsWith('/pages')) {
        res.end(JSON.stringify({ pages: [{ pageId: 'p1', url: 'https://example.com' }] }));
        return;
      }
      if (reqUrl.endsWith('/navigate')) {
        res.end(JSON.stringify({ navigated: true, url: body.url, reuseOwnTab: body.reuseOwnTab }));
        return;
      }
      if (reqUrl.endsWith('/snapshot')) {
        res.end(JSON.stringify({ title: 'Demo Page', elements: [{ ref: 'e1', text: 'OK' }] }));
        return;
      }
      if (reqUrl.endsWith('/act')) {
        res.end(JSON.stringify({ acted: true, action: body.action }));
        return;
      }
      if (reqUrl.endsWith('/pages/close')) {
        res.end(JSON.stringify({ closed: body.pageIds, keepAtLeastOne: body.keepAtLeastOne }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
  return { server, port: addr.port, calls };
}

/**
 * 校验 dev.source_dir 无损更新、/api/health sourceAvailable 与 open-in-vscode 条件拦截。
 * @param {{
 *   readonly fastify: import('fastify').FastifyInstance,
 *   readonly configPath: string,
 *   readonly tempDir: string,
 *   readonly errors: string[],
 * }} input Fastify 实例、磁盘配置文件路径、临时目录与错误收集数组。
 */
async function checkDevSettingsAndHealth(input) {
  const { fastify, configPath, tempDir, errors } = input;
  const h1 = await fastify.inject({ method: 'GET', url: '/api/health' });
  const h1Json = recordUtils.toPlainObject(JSON.parse(h1.body));
  if (h1.statusCode !== 200 || h1Json.sourceAvailable !== true || h1Json.sourceDir !== 'src') {
    errors.push(`[health sourceAvailable 异常] body=${h1.body}`);
  }
  if (h1.body.includes(REPO_ROOT_DIR) || h1.body.includes(tempDir)) {
    errors.push(`[health 路径泄漏] /api/health 响应不得包含宿主机绝对路径：${h1.body}`);
  }

  const remotePatch = await fastify.inject({
    method: 'PATCH', url: '/api/settings/dev', remoteAddress: '10.20.30.40',
    payload: { sourceDir: REPO_ROOT_DIR },
  });
  if (remotePatch.statusCode !== 401) {
    errors.push(`[PATCH /api/settings/dev 鉴权漏洞] status=${String(remotePatch.statusCode)}`);
  }

  const missingDir = path.join(tempDir, 'nonexistent-repo');
  const badPatch = await fastify.inject({
    method: 'PATCH', url: '/api/settings/dev',
    payload: { sourceDir: missingDir },
  });
  const badPatchJson = recordUtils.toPlainObject(JSON.parse(badPatch.body));
  if (badPatch.statusCode !== 200 || badPatchJson.ok !== true || badPatchJson.sourceAvailable !== false) {
    errors.push(`[PATCH /api/settings/dev 无效目录未标记不可用] body=${badPatch.body}`);
  }

  const unavailJump = await fastify.inject({
    method: 'POST', url: '/api/dev/open-in-vscode', payload: { location: 'Tools.js:1' },
  });
  const unavailJumpJson = recordUtils.toPlainObject(JSON.parse(unavailJump.body));
  if (unavailJump.statusCode !== 404 || unavailJumpJson.error !== 'source_dir_unavailable') {
    errors.push(
      `[open-in-vscode source_dir_unavailable 失败] status=${String(unavailJump.statusCode)}`
        + ` body=${unavailJump.body}`,
    );
  }

  const goodPatch = await fastify.inject({
    method: 'PATCH', url: '/api/settings/dev',
    payload: { sourceDir: REPO_ROOT_DIR, editorPath: 'code.cmd' },
  });
  const goodPatchJson = recordUtils.toPlainObject(JSON.parse(goodPatch.body));
  const diskYaml = fs.readFileSync(configPath, 'utf8');
  if (
    goodPatch.statusCode !== 200
    || goodPatchJson.sourceAvailable !== true
    || !diskYaml.includes('# 保留注释检查')
    || !diskYaml.includes('source_dir:')
  ) {
    errors.push(`[PATCH /api/settings/dev 无损写回失败] body=${goodPatch.body}`);
  }
}

/**
 * 校验 GET /api/sessions/:id/prompt-artifact 内联读取提示词快照与工具输出及安全拦截。
 * @param {{
 *   readonly fastify: import('fastify').FastifyInstance,
 *   readonly dataDir: string,
 *   readonly errors: string[],
 * }} input Fastify 实例、数据目录与错误收集数组。
 */
async function checkSessionPromptArtifacts(input) {
  const { fastify, dataDir, errors } = input;
  const sid = '20261206120000000001';
  const promptsDir = path.join(dataDir, 'logs', 'sessions', '2026-12-06', 'prompts');
  fs.mkdirSync(promptsDir, { recursive: true });
  const sysFile = `${sid}_step1.system.md`;
  const toolFile = `${sid}_tool_call99.txt`;
  fs.writeFileSync(path.join(promptsDir, sysFile), '# 系统提示词快照\n规则正文', 'utf8');
  fs.writeFileSync(path.join(promptsDir, toolFile), '工具长输出内容 123', 'utf8');

  const remoteRes = await fastify.inject({
    method: 'GET', url: `/api/sessions/${sid}/prompt-artifact?file=${sysFile}`, remoteAddress: '10.20.30.40',
  });
  if (remoteRes.statusCode !== 401) {
    errors.push(`[prompt-artifact 鉴权漏洞] status=${String(remoteRes.statusCode)}`);
  }

  const sysRes = await fastify.inject({
    method: 'GET',
    url: `/api/sessions/${sid}/prompt-artifact?file=${encodeURIComponent(`./prompts/${sysFile}`)}`,
  });
  const sysJson = recordUtils.toPlainObject(JSON.parse(sysRes.body));
  if (
    sysRes.statusCode !== 200
    || sysJson.ok !== true
    || sysJson.kind !== 'system_prompt'
    || sysJson.fileName !== sysFile
    || !String(sysJson.content).includes('系统提示词快照')
  ) {
    errors.push(`[prompt-artifact 系统提示词读取失败] status=${String(sysRes.statusCode)} body=${sysRes.body}`);
  }

  const toolRes = await fastify.inject({
    method: 'GET', url: `/api/sessions/${sid}/prompt-artifact?file=${toolFile}`,
  });
  const toolJson = recordUtils.toPlainObject(JSON.parse(toolRes.body));
  if (toolRes.statusCode !== 200 || toolJson.kind !== 'tool_output' || toolJson.content !== '工具长输出内容 123') {
    errors.push(`[prompt-artifact 工具产物读取失败] body=${toolRes.body}`);
  }

  const crossSessRes = await fastify.inject({
    method: 'GET', url: `/api/sessions/${sid}/prompt-artifact?file=20261206120000000002_step1.system.md`,
  });
  const badExtRes = await fastify.inject({
    method: 'GET', url: `/api/sessions/${sid}/prompt-artifact?file=${sid}_bad.exe`,
  });
  const missingRes = await fastify.inject({
    method: 'GET', url: `/api/sessions/${sid}/prompt-artifact?file=${sid}_step99.system.md`,
  });
  if (crossSessRes.statusCode !== 400 || badExtRes.statusCode !== 400 || missingRes.statusCode !== 404) {
    errors.push(
      `[prompt-artifact 边界异常] cross=${String(crossSessRes.statusCode)}`
        + ` ext=${String(badExtRes.statusCode)} nf=${String(missingRes.statusCode)}`,
    );
  }
}

/**
 * 校验层次化知识库 6 条 REST API、原生 Obsidian `.md` 同步、改名/级联删除清理与批导脱敏幂等。
 * @param {{
 *   readonly fastify: import('fastify').FastifyInstance,
 *   readonly dataDir: string,
 *   readonly errors: string[],
 * }} input Fastify 实例、数据目录与错误收集数组。
 */
async function checkKnowledgeBaseAndVault(input) {
  const { fastify, dataDir, errors } = input;
  const knowledgeRoot = path.join(dataDir, 'knowledge');

  // 1. 创建父文档与子文档并核验原生 Obsidian .md 文件结构与 Frontmatter。
  const rootRes = await fastify.inject({
    method: 'POST', url: '/api/kb/docs',
    payload: { title: '工程规范', category: '架构手册', content: '顶层规范正文', tags: ['规范'], sourceUrl: 'https://a.test/1' },
  });
  const rootJson = recordUtils.toPlainObject(JSON.parse(rootRes.body));
  const rootItem = recordUtils.toPlainObject(rootJson.item);
  const rootId = recordUtils.readStringField({ record: rootItem, keys: ['id'] });
  if (rootRes.statusCode !== 200 || rootItem.botId !== 'xiaohe' || rootItem.category !== '架构手册') {
    errors.push(`[POST /api/kb/docs 新建失败] body=${rootRes.body}`);
    return;
  }

  const childRes = await fastify.inject({
    method: 'POST', url: '/api/kb/docs',
    payload: { botId: 'xiaohe', parentId: rootId, title: '接口约束', content: '禁止裸写 SQL', tags: ['规范', 'sql'] },
  });
  const childItem = recordUtils.toPlainObject(recordUtils.toPlainObject(JSON.parse(childRes.body)).item);
  const childId = recordUtils.readStringField({ record: childItem, keys: ['id'] });
  const oldChildMd = path.join(knowledgeRoot, 'xiaohe', '工程规范', `接口约束__${childId.slice(-6)}.md`);
  if (!fs.existsSync(oldChildMd)) {
    errors.push(`[Obsidian 镜像缺失] 未生成子文档文件：${oldChildMd}`);
  }
  if (fs.existsSync(oldChildMd)) {
    const childMdText = fs.readFileSync(oldChildMd, 'utf8');
    if (!childMdText.includes(`parentId: ${rootId}`) || !childMdText.includes('禁止裸写 SQL')) {
      errors.push(`[Obsidian Frontmatter 内容异常] ${childMdText}`);
    }
  }

  // 2. 重命名父文档后，验证父目录与子文件自动迁移且陈旧 .md 被清除。
  await fastify.inject({
    method: 'POST', url: '/api/kb/docs',
    payload: { id: rootId, botId: 'xiaohe', title: '研发总纲' },
  });
  const movedChildMd = path.join(knowledgeRoot, 'xiaohe', '研发总纲', `接口约束__${childId.slice(-6)}.md`);
  if (fs.existsSync(oldChildMd) || !fs.existsSync(movedChildMd)) {
    errors.push('[Obsidian 重命名迁移失败] 旧目录文件未清理或新目录文件未生成');
  }

  // 3. 验证查询（跨 Bot、parentId、category、tag、q）与详情接口。
  const detailRes = await fastify.inject({ method: 'GET', url: `/api/kb/docs/${rootId}` });
  const detailJson = recordUtils.toPlainObject(JSON.parse(detailRes.body));
  /** @type {unknown[]} */
  let detailKids = [];
  if (Array.isArray(detailJson.children)) detailKids = detailJson.children;
  if (detailRes.statusCode !== 200 || detailKids.length !== 1) {
    errors.push(`[GET /api/kb/docs/:id 异常] body=${detailRes.body}`);
  }
  const listRes = await fastify.inject({ method: 'GET', url: '/api/kb/docs?botId=all&q=SQL&tag=sql' });
  const listJson = recordUtils.toPlainObject(JSON.parse(listRes.body));
  if (listRes.statusCode !== 200 || listJson.count !== 1 || listJson.vaultRelDir !== 'knowledge/') {
    errors.push(`[GET /api/kb/docs 检索异常] body=${listRes.body}`);
  }

  // 4. 验证批量幂等导入与自动凭据脱敏。
  const importPayload = {
    botId: 'xiaohe',
    items: [
      {
        title: '密钥合规测试',
        content: '禁止泄露 sk-abc123456789 与 Bearer tok998877 与 app_secret: sec123 与 api_key: ak456 与 cli_aa11223344',
        category: '安全',
        children: [{ title: '子规则', content: '保持脱敏' }],
      },
    ],
  };
  const imp1 = await fastify.inject({ method: 'POST', url: '/api/kb/import', payload: importPayload });
  const imp1Json = recordUtils.toPlainObject(JSON.parse(imp1.body));
  const imp2 = await fastify.inject({ method: 'POST', url: '/api/kb/import', payload: importPayload });
  const imp2Json = recordUtils.toPlainObject(JSON.parse(imp2.body));
  if (
    imp1.statusCode !== 200
    || imp1Json.created !== 2
    || imp2Json.created !== 0
    || imp2Json.updated !== 2
    || imp1.body.includes('sk-abc123456789')
    || imp1.body.includes('tok998877')
    || imp1.body.includes('sec123')
    || imp1.body.includes('ak456')
    || imp1.body.includes('cli_aa11223344')
  ) {
    errors.push(`[POST /api/kb/import 幂等或脱敏失败] imp1=${imp1.body} imp2=${imp2.body}`);
  }

  // 5. 写入陈旧孤儿文件测试 sync-disk 清理，并测试级联删除清除磁盘 .md。
  const stalePath = path.join(knowledgeRoot, 'xiaohe', '陈旧残留__dead99.md');
  fs.writeFileSync(stalePath, '---\nid: tg_dead99\n---\n', 'utf8');
  const syncRes = await fastify.inject({ method: 'POST', url: '/api/kb/sync-disk', payload: { botId: 'xiaohe' } });
  const syncJson = recordUtils.toPlainObject(JSON.parse(syncRes.body));
  if (syncRes.statusCode !== 200 || fs.existsSync(stalePath) || Number(syncJson.removedFiles) < 1) {
    errors.push(`[POST /api/kb/sync-disk 清理陈旧文件失败] body=${syncRes.body}`);
  }

  const delRes = await fastify.inject({ method: 'DELETE', url: `/api/kb/docs/${rootId}` });
  const delJson = recordUtils.toPlainObject(JSON.parse(delRes.body));
  /** @type {unknown[]} */
  let delIds = [];
  if (Array.isArray(delJson.deletedIds)) delIds = delJson.deletedIds;
  if (delRes.statusCode !== 200 || delIds.length !== 2 || fs.existsSync(movedChildMd)) {
    errors.push(`[DELETE /api/kb/docs/:id 级联删除失败] body=${delRes.body}`);
  }
}

/**
 * 校验 AOBB 插件清单、6 个浏览器工具联调执行及 keepAtLeastOne: true 强锁。
 * @param {{
 *   readonly app: import('../src/Bus.ts').JimuApp,
 *   readonly calls: Array<{ readonly method: string, readonly path: string, readonly body: Record<string, unknown> }>,
 *   readonly errors: string[],
 * }} input 应用实例、HTTP 桩调用轨迹与错误数组。
 */
async function checkAobbPluginAndTools(input) {
  const { app, calls, errors } = input;
  const registered = app.bus.CallFn({
    from: 'check', plugin: 'aobb', fn: 'listRegisteredToolNames', args: [],
    reason: '自检：读取 AOBB 插件已登记工具列表',
  });
  if (registered.length !== 6) {
    errors.push(`[AOBB 工具数量异常] expected=6 actual=${String(registered.length)}`);
  }

  const sess = app.bus.CallFn({
    from: 'check', plugin: 'sessions', fn: 'create',
    args: [{ kind: 'front', model: 'demo/m1', meta: { botId: 'xiaohe', workspace: 'default' } }],
    reason: '自检：创建会话验证 6 个 AOBB 工具执行契约',
  });
  sess.row.state = 'running';
  const signal = new AbortController().signal;
  /**
   * 辅助执行单个 AOBB 工具。
   * @param {{ readonly name: string, readonly args: Record<string, unknown> }} spec 工具名与入参。
   */
  const execTool = (spec) => app.bus.CallFn({
    from: 'check', plugin: 'tools', fn: 'execute',
    args: [{ call: { id: `tc_${spec.name}`, name: spec.name, arguments: spec.args }, session: sess, signal }],
    reason: `自检：执行 ${spec.name}`,
  });

  const statusOut = await execTool({ name: 'aobb_status', args: {} });
  const pagesOut = await execTool({ name: 'aobb_list_pages', args: {} });
  const navOut = await execTool({ name: 'aobb_navigate', args: { url: 'https://example.org' } });
  const snapOut = await execTool({ name: 'aobb_snapshot', args: { instanceId: 'inst-1', maxElements: 20 } });
  const actOut = await execTool({ name: 'aobb_act', args: { instanceId: 'inst-1', action: 'click', ref: 'e1' } });
  const closeOut = await execTool({
    name: 'aobb_close_pages', args: { instanceId: 'inst-1', pageIds: ['p2'], keepAtLeastOne: false },
  });
  sess.row.state = 'done';

  /** @type {readonly [string, import('../src/types/Types.ts').ToolOutcome][]} */
  const aobbChecks = [
    ['aobb_status', statusOut], ['aobb_list_pages', pagesOut], ['aobb_navigate', navOut],
    ['aobb_snapshot', snapOut], ['aobb_act', actOut], ['aobb_close_pages', closeOut],
  ];
  for (const [label, out] of aobbChecks) {
    if (out.isError) errors.push(`[AOBB 工具执行失败] ${label}: ${out.text}`);
  }
  const closeCall = calls.find((c) => c.path.endsWith('/pages/close'));
  if (closeCall === undefined || closeCall.body.keepAtLeastOne !== true) {
    errors.push('[AOBB keepAtLeastOne 安全锁失效] aobb_close_pages 未强制传入 keepAtLeastOne=true');
  }
  if (!pagesOut.text.includes('inst-1') || !pagesOut.text.includes('inst-2')) {
    errors.push(`[aobb_list_pages 多实例聚合失败] text=${pagesOut.text}`);
  }
}

/**
 * 串联执行阶段一全部新增特性回归探针（TraceStack / dev.source_dir / prompt-artifact / KB Vault / AOBB）。
 * 调用方：由 src/checks/CheckSuiteRegistry.ts 统一调度调用。
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 * @returns {Promise<void>} 探针执行完成承诺。
 */
export async function 检查阶段一扩展能力(input) {
  checkStaticCallMapLookup(input.errors);
  const aobbSrv = await startLocalAobbServer();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-phase1-kb-aobb-'));
  const configPath = path.join(tempDir, 'config.yaml');
  fs.writeFileSync(configPath, [
    '# 保留注释检查',
    'server:',
    `  token: ${PROBE_TOKEN}`,
    'bots:',
    '  - id: xiaohe',
    '    name: 萧和',
    '    model: demo/m1',
    '    workspace: default',
    'aobb:',
    `  base_url: http://127.0.0.1:${String(aobbSrv.port)}`,
  ].join('\n'), 'utf8');

  const app = await mainEntry.createApp({
    dataDir: tempDir,
    configPath,
    logDir: '',
    consoleLog: false,
    webApi: { enabled: true, port: 0, autoListen: false },
  });
  try {
    const fastify = /** @type {import('../src/plugins/ch_web_api/Index.js').WebApiChannel} */ (
      /** @type {unknown} */ (app.ctx.get('webApi'))
    ).getFastifyForTest();

    await checkDevSettingsAndHealth({ fastify, configPath, tempDir, errors: input.errors });
    await checkSessionPromptArtifacts({ fastify, dataDir: tempDir, errors: input.errors });
    await checkKnowledgeBaseAndVault({ fastify, dataDir: tempDir, errors: input.errors });
    await checkAobbPluginAndTools({ app, calls: aobbSrv.calls, errors: input.errors });
  } finally {
    await app.close();
    await new Promise((resolve) => aobbSrv.server.close(() => resolve(undefined)));
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
