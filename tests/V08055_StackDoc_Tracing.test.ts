/**
 * JimuBots #266 调用栈分层文档与全函数追踪综合单测与端到端测试（tests/V08055_StackDoc_Tracing.test.ts）：
 * 覆盖 ParamDiff SEC-02 脱敏、SpanContext ALS 异步因果、Rust/TS AST 零漂移提取、
 * StackDocMerge 确定性合流、StackDocView 过滤、StackDocRoutes SEC-01/SEC-03 鉴权与真实会话捕获 E2E。
 */
import * as testMod from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as cordis from 'cordis';
import * as buildStackDoc from '../apps/stack-doc/Build_Stack_Doc.ts';
import * as stackDocFilter from '../apps/stack-doc/StackDocFilter.ts';
import * as stackDocSnapshot from '../apps/stack-doc/StackDocSnapshot.ts';
import * as stackDocView from '../apps/stack-doc/StackDocView.ts';
import * as genStackDoc from '../scripts/Gen_Stack_Doc.ts';
import * as rustScanner from '../scripts/stackdoc/RustDocScanner.ts';
import * as mainMod from '../src/Main.ts';
import * as stackDocRoutes from '../src/plugins/playground/StackDocRoutes.ts';
import type {
  RuntimeSpanEvidence,
  StackDocBundle,
  StackDocChain,
  StackDocNodeParams,
} from '../src/types/StackDoc.ts';
import * as paramDiff from '../src/utils/ParamDiff.ts';
import * as spanContext from '../src/utils/SpanContext.ts';
import * as stackDocMerge from '../src/utils/StackDocMerge.ts';

/** 仓库根目录绝对路径（严格由 import.meta.dirname 推导，符合 JM007）。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/**
 * 创建隔离的临时测试目录并在用例结束后自动清理。
 * @param prefix 目录名前缀。
 * @returns 临时目录绝对路径。
 */
function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * 容错清理临时测试目录（规避 Windows 下 SQLite 句柄短时 EBUSY）。
 * @param dir 待清理目录绝对路径。
 */
function safeRemoveTempDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
  } catch {
    //G Windows 下偶发句柄延迟释放时跳过临时目录删除，不影响测试断言。
  }
}

testMod.describe('#266 ParamDiff SEC-02 脱敏与差分', () => {
  testMod.test('先脱敏再比较：敏感键恒为 ***REDACTED*** 且绝不泄露是否变化', () => {
    const before = {
      model: 'openai/gpt-4o',
      systemCount: 1,
      api_key: 'sk-old-secret-111111',
      nested: {
        authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.oldpayload.oldsignature',
        keep: 'same',
        removedField: 99,
      },
    };
    const after = {
      model: 'openai/gpt-4o',
      systemCount: 3,
      api_key: 'sk-new-secret-222222',
      addedField: 'hello',
      nested: {
        authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.newpayload.newsignature',
        keep: 'same',
      },
    };

    const res = paramDiff.computeParamDiff({ before, after });
    const serialized = JSON.stringify(res);
    testMod.expect(serialized).not.toContain('sk-old-secret');
    testMod.expect(serialized).not.toContain('sk-new-secret');
    testMod.expect(serialized).not.toContain('oldpayload');
    testMod.expect(serialized).not.toContain('newpayload');

    const apiKeyEntry = res.entries.find((e) => e.path === '/api_key');
    testMod.expect(apiKeyEntry).toBeDefined();
    testMod.expect(apiKeyEntry?.kind).toBe('redacted');
    testMod.expect(apiKeyEntry?.before).toBe(paramDiff.STACK_DOC_REDACTED);
    testMod.expect(apiKeyEntry?.after).toBe(paramDiff.STACK_DOC_REDACTED);

    const authEntry = res.entries.find((e) => e.path === '/nested/authorization');
    testMod.expect(authEntry?.kind).toBe('redacted');

    testMod.expect(res.summary.added).toBe(1);
    testMod.expect(res.summary.changed).toBe(1);
    testMod.expect(res.summary.removed).toBe(1);
    testMod.expect(res.summary.redacted).toBe(2);
    testMod.expect(res.summary.unchanged).toBeGreaterThanOrEqual(2);
  });

  testMod.test('深度/键数/字符串长度/数组上限与循环引用安全阻断', () => {
    const cyclic: Record<string, unknown> = {
      longText: 'x'.repeat(400),
      bigArr: Array.from({ length: 30 }, (_, idx) => idx),
      deep: { a: { b: { c: { d: { e: 'too-deep' } } } } },
    };
    cyclic.self = cyclic;

    const snap = paramDiff.redactParamSnapshot(cyclic, {
      maxDepth: 3,
      maxStringLen: 32,
      maxArrayItems: 5,
    });
    testMod.expect(snap.truncated).toBe(true);
    const obj = snap.value as Record<string, unknown>;
    testMod.expect(String(obj.longText)).toContain('***TRUNCATED(');
    testMod.expect(obj.self).toBe('[Circular]');
    testMod.expect(Array.isArray(obj.bigArr)).toBe(true);
    testMod.expect((obj.bigArr as unknown[]).length).toBe(6);
  });
});

testMod.describe('#266 SpanContext AsyncLocalStorage 因果传递', () => {
  testMod.test('无接收器时零包装直通，注册后跨 await/Promise.all/setTimeout/Cordis 保持父子因果且抑制态防递归', async () => {
    spanContext.setSpanSink(null);
    const passthroughVal = await spanContext.traceFn({
      anchorKey: 'test/passthrough',
      sessionId: '',
      params: { a: 1 },
      run: async () => 42,
    });
    testMod.expect(passthroughVal).toBe(42);
    testMod.expect(spanContext.getActiveSpan()).toBeUndefined();

    const started: Array<{ readonly spanId: string; readonly parentSpanId: string; readonly anchorKey: string }> = [];
    const ended: Array<{ readonly spanId: string; readonly status: string }> = [];

    spanContext.setSpanSink({
      onStart: (inp) => {
        started.push({
          spanId: inp.frame.spanId,
          parentSpanId: inp.frame.parentSpanId,
          anchorKey: inp.anchorKey,
        });
        //M 验证接收器内部已处于 suppressed 态，递归调用 traceFn 不会触发新跨度。
        void spanContext.traceFn({
          anchorKey: 'test/should-be-suppressed',
          sessionId: '',
          params: {},
          run: async () => undefined,
        });
      },
      onEnd: (inp) => {
        ended.push({ spanId: inp.frame.spanId, status: inp.status });
      },
    });

    try {
      const ctx = new cordis.Context();
      ctx.on('demo/serial' as never, (async () => {
        await spanContext.traceFn({
          anchorKey: 'test/cordis-listener',
          sessionId: 'ses_1',
          params: {},
          run: async () => 'ok',
        });
      }) as never);

      await spanContext.traceFn({
        anchorKey: 'test/root',
        sessionId: 'ses_1',
        params: { x: 1 },
        run: async () => {
          await Promise.all([
            spanContext.traceFn({
              anchorKey: 'test/child-a',
              sessionId: 'ses_1',
              params: {},
              run: async () => {
                await new Promise<void>((resolve) => {
                  setTimeout(resolve, 5);
                });
              },
            }),
            ctx.serial('demo/serial' as never),
          ]);
        },
      });

      testMod.expect(started.some((s) => s.anchorKey === 'test/should-be-suppressed')).toBe(false);
      const rootSpan = started.find((s) => s.anchorKey === 'test/root');
      const childA = started.find((s) => s.anchorKey === 'test/child-a');
      const cordisChild = started.find((s) => s.anchorKey === 'test/cordis-listener');
      testMod.expect(rootSpan).toBeDefined();
      testMod.expect(childA?.parentSpanId).toBe(rootSpan?.spanId);
      testMod.expect(cordisChild?.parentSpanId).toBe(rootSpan?.spanId);
      testMod.expect(ended.length).toBe(started.length);
    } finally {
      spanContext.setSpanSink(null);
    }
  });
});

testMod.describe('#266 RustDocScanner 与 Gen_Stack_Doc 静态零漂移验证', () => {
  testMod.test('Rust 状态机正确处理原始字符串、嵌套块注释、生命周期、impl<T> 与 CRLF', () => {
    const fixture = [
      '/// 顶层文档说明',
      'pub fn top_level<\'a>(s: &\'a str) -> &\'a str {',
      '    let raw = r#"contains } brace inside raw string"#;',
      '    /* outer /* nested } comment */ still comment */',
      '    let ch = \'}\';',
      '    s',
      '}',
      '',
      'impl<T> GenericBox<T> {',
      '    fn no_doc_fn(&self) {',
      '        let _ = "}";',
      '    }',
      '}',
    ].join('\r\n');

    const items = rustScanner.scanRustSource({
      fileRelPath: 'fixture.rs',
      sourceText: fixture,
    });
    testMod.expect(items.length).toBe(2);
    testMod.expect(items[0].symbol).toBe('top_level');
    testMod.expect(items[0].startLine).toBe(2);
    testMod.expect(items[0].endLine).toBe(7);
    testMod.expect(items[0].docSummary).toBe('顶层文档说明');

    testMod.expect(items[1].symbol).toBe('GenericBox::no_doc_fn');
    testMod.expect(items[1].startLine).toBe(10);
    testMod.expect(items[1].endLine).toBe(12);
    testMod.expect(items[1].docSummary).toBe('');
  });

  testMod.test(
    '真实 supervisor.rs 零漂移断言与 Gen_Stack_Doc 连续生成字节一致',
    () => {
      const relPath = 'apps/shell/src-tauri/src/supervisor.rs';
      const rawLines = fs.readFileSync(path.resolve(REPO_ROOT, relPath), 'utf8').split(/\r?\n/u);
      const rustItems = rustScanner.scanRustFile(REPO_ROOT, relPath);

      for (const targetFn of ['parse_cli_args', 'watch_loop', 'build_trial_command', 'spawn_backend']) {
        const found = rustItems.find((item) => item.name === targetFn);
        testMod.expect(found).toBeDefined();
        if (found !== undefined) {
          testMod.expect(rawLines[found.startLine - 1]).toContain(`fn ${targetFn}`);
          testMod.expect(rawLines[found.endLine - 1].trim().endsWith('}')).toBe(true);
        }
      }

      const runA = genStackDoc.generateStackDocSnapshot({ repoRoot: REPO_ROOT });
      const runB = genStackDoc.generateStackDocSnapshot({ repoRoot: REPO_ROOT });
      testMod.expect(runA.missingAnchors.length).toBe(0);
      testMod.expect(runA.invalidTraceFnAnchors.length).toBe(0);
      testMod.expect(runA.functions.length).toBeGreaterThan(100);
      testMod.expect(genStackDoc.normalizeBundleForDriftCheck(runA.bundle)).toBe(
        genStackDoc.normalizeBundleForDriftCheck(runB.bundle),
      );
    },
    20_000,
  );
});

testMod.describe('#266 StackDocMerge 确定性合流与 StackDocView 过滤', () => {
  testMod.test('打乱跨度顺序合流结果完全一致，正确展开多步循环、动态插件与孤儿跨度', () => {
    const generated = genStackDoc.generateStackDocSnapshot({ repoRoot: REPO_ROOT });
    const turnTemplate = generated.bundle.chains.find((c) => c.chainId === 'turn') as StackDocChain;
    const bootTemplate = generated.bundle.chains.find((c) => c.chainId === 'boot') as StackDocChain;

    const spans: RuntimeSpanEvidence[] = [
      {
        spanId: 'sp_2',
        parentSpanId: '',
        anchorKey: 'gate:session/before-model',
        source: 'gate_bracket',
        seq: 20,
        startedAtMs: 50,
        durationMs: 12.5,
        status: 'ok',
        sessionId: 'ses_demo',
        stepIndex: 1,
        blobHash: '',
        changedKeys: ['/systemCount'],
      },
      {
        spanId: 'sp_1',
        parentSpanId: '',
        anchorKey: 'gate:session/before-model',
        source: 'gate_bracket',
        seq: 10,
        startedAtMs: 10,
        durationMs: 8.2,
        status: 'ok',
        sessionId: 'ses_demo',
        stepIndex: 0,
        blobHash: '',
        changedKeys: ['/answer'],
      },
      {
        spanId: 'sp_orphan',
        parentSpanId: 'sp_1',
        anchorKey: 'custom/unanchored-fn',
        source: 'als_span',
        seq: 11,
        startedAtMs: 12,
        durationMs: 2.1,
        status: 'ok',
        sessionId: 'ses_demo',
        stepIndex: 0,
        blobHash: '',
        changedKeys: [],
      },
    ];
    const nodeParams: StackDocNodeParams[] = [
      {
        spanId: 'sp_1',
        paramsBefore: { systemCount: 1, answer: { present: false } },
        paramsAfter: { systemCount: 2, answer: { present: true } },
      },
      {
        spanId: 'sp_2',
        paramsBefore: { systemCount: 2 },
        paramsAfter: { systemCount: 3 },
      },
    ];

    const mergedA = stackDocMerge.mergeStackDocChain({
      staticChain: turnTemplate,
      spans,
      nodeParams,
      sessionId: 'ses_demo',
    });
    const mergedB = stackDocMerge.mergeStackDocChain({
      staticChain: turnTemplate,
      spans: [...spans].reverse(),
      nodeParams: [...nodeParams].reverse(),
      sessionId: 'ses_demo',
    });
    testMod.expect(JSON.stringify(mergedA)).toBe(JSON.stringify(mergedB));
    testMod.expect(mergedA.nodes.some((n) => n.instancePath === 'step#0')).toBe(true);
    testMod.expect(mergedA.nodes.some((n) => n.instancePath === 'step#1')).toBe(true);
    testMod.expect(mergedA.nodes.some((n) => n.unanchored && n.anchorId === 'custom/unanchored-fn')).toBe(true);

    //M Boot 动态插件列表测试：未观测插件标 not_observed，运行时新增插件标 unanchored。
    const mergedBoot = stackDocMerge.mergeStackDocChain({
      staticChain: bootTemplate,
      spans: [],
      nodeParams: [],
      pluginOrder: ['db', 'trace', 'custom-runtime-plugin'],
      bootArgv: ['src/Main.ts', 'serve', '--port', '30186'],
    });
    const customPluginNode = mergedBoot.nodes.find((n) => n.symbol === 'custom-runtime-plugin.apply');
    testMod.expect(customPluginNode?.unanchored).toBe(true);
    const notObsNode = mergedBoot.nodes.find(
      (n) => n.symbol === 'feishu.apply' && n.runtimeEvidence?.status === 'not_observed',
    );
    testMod.expect(notObsNode).toBeDefined();

    //M StackDocView 搜索过滤、overrides 优先级与实时变量摘要测试
    const overrides = new Map<string, boolean>([[mergedA.rootIds[0], false]]);
    const collapsedRows = stackDocView.computeVisibleRows({
      chain: mergedA,
      filter: {
        expandDepth: 5,
        overrides,
        searchQuery: '',
        stepFilter: 'all',
      },
    });
    testMod.expect(collapsedRows.length).toBe(1);

    const searchRows = stackDocView.computeVisibleRows({
      chain: mergedA,
      filter: {
        expandDepth: 1,
        overrides: new Map(),
        searchQuery: 'systemCount',
        stepFilter: 'all',
      },
    });
    testMod.expect(searchRows.some((r) => r.node.execKind === 'gate' && r.isMatchHighlight)).toBe(true);
    testMod.expect(searchRows[0].node.depth).toBe(0);

    const step0Rows = stackDocView.computeVisibleRows({
      chain: mergedA,
      filter: {
        expandDepth: 5,
        overrides: new Map(),
        searchQuery: '',
        stepFilter: 'step#0',
      },
    });
    testMod.expect(step0Rows.some((r) => r.node.instancePath.includes('step#0'))).toBe(true);
    testMod.expect(step0Rows.some((r) => r.node.instancePath.includes('step#1'))).toBe(false);

    const summary = stackDocView.summarizeChainRuntime(mergedA);
    testMod.expect(summary.capturedNodes).toBeGreaterThanOrEqual(2);
    testMod.expect(summary.variables.some((v) => v.key === 'sessionId' && v.value === 'ses_demo')).toBe(true);
    const capturedGateNode = mergedA.nodes.find(
      (n) => n.eventName === 'session/before-model' && n.runtimeEvidence !== null,
    );
    testMod.expect(capturedGateNode).toBeDefined();
    if (capturedGateNode !== undefined) {
      const inlineVars = stackDocView.extractNodeInlineVariables(capturedGateNode);
      testMod.expect(inlineVars.some((v) => v.key === 'systemCount')).toBe(true);
    }

    const invalidImport = stackDocView.parseImportedStackDocJson('{"meta":{"schemaVersion":2}}');
    testMod.expect(invalidImport.ok).toBe(false);
  });
});

testMod.describe('#266 外部插件包目录解析（<dataDir>/plugins/stack-doc）与实时 traceFn 锚点合流', () => {
  testMod.test('优先从 <dataDir>/plugins/stack-doc/ 加载外部插件包，产出 plugin.json 与 ZIP 并完成 traceFn 实测变量合流', async () => {
    const tempDataDir = createTempDir('jimu-stackdoc-extdata-');
    const pluginInstallDir = path.join(tempDataDir, 'plugins', 'stack-doc');
    const tempZipPath = path.join(tempDataDir, 'stack-doc-plugin.zip');

    try {
      const built = await buildStackDoc.buildStackDocApp({
        outDir: pluginInstallDir,
        zipOutPath: tempZipPath,
      });
      testMod.expect(fs.existsSync(built.manifestPath)).toBe(true);
      testMod.expect(fs.existsSync(built.zipPath)).toBe(true);

      const manifestObj = JSON.parse(fs.readFileSync(built.manifestPath, 'utf8')) as {
        readonly name: string;
        readonly route: string;
        readonly type: string;
      };
      testMod.expect(manifestObj.name).toBe('stack-doc');
      testMod.expect(manifestObj.route).toBe('/stack-doc/');
      testMod.expect(manifestObj.type).toBe('external-inspector-plugin');

      //M 验证 ZIP 文件头魔数 PK\x03\x04
      const zipHead = fs.readFileSync(tempZipPath).subarray(0, 4);
      testMod.expect(zipHead[0]).toBe(0x50);
      testMod.expect(zipHead[1]).toBe(0x4b);
      testMod.expect(zipHead[2]).toBe(0x03);
      testMod.expect(zipHead[3]).toBe(0x04);

      //M 验证 resolveStackDocLocation 优先命中 <dataDir>/plugins/stack-doc/ 而非 runtime/
      const located = stackDocRoutes.resolveStackDocLocation(undefined, tempDataDir);
      testMod.expect(located?.source).toBe('data-plugins');
      testMod.expect(located?.dir).toBe(path.resolve(pluginInstallDir));

      //M 启动完整应用（不传 stackDocDistDir 覆盖，验证自动从 <dataDir>/plugins/stack-doc/ 加载）
      const app = await mainMod.createApp({
        dataDir: tempDataDir,
        startHttp: true,
        host: '127.0.0.1',
        port: 0,
        token: 'boss-ext-token-08055',
        plugins: ['db', 'trace', 'playground', 'mock-echo'],
        configYaml: [
          'server:',
          '  host: 127.0.0.1',
          '  port: 0',
          '  token: boss-ext-token-08055',
          'plugins:',
          '  - name: db',
          '  - name: trace',
          '  - name: playground',
          '  - name: mock-echo',
        ].join('\n'),
      });

      try {
        const fastify = app.server?.getFastify();
        testMod.expect(fastify).toBeDefined();
        if (fastify === undefined) return;

        //M 1. 验证 manifest 接口返回 data-plugins 来源与清单（无宿主机路径泄漏）
        const manifestRes = await fastify.inject({
          method: 'GET',
          url: '/api/playground/stack-doc/manifest',
          remoteAddress: '10.0.0.9',
          headers: { authorization: 'Bearer boss-ext-token-08055' },
        });
        testMod.expect(manifestRes.statusCode).toBe(200);
        const manifestBody = manifestRes.json<{
          readonly ok: boolean;
          readonly source: string;
          readonly manifest: { readonly name: string; readonly type: string } | null;
        }>();
        testMod.expect(manifestBody.ok).toBe(true);
        testMod.expect(manifestBody.source).toBe('data-plugins');
        testMod.expect(manifestBody.manifest?.name).toBe('stack-doc');
        testMod.expect(JSON.stringify(manifestBody)).not.toContain(tempDataDir);

        //M 2. 模拟真实 traceFn 埋点（BotsService.receiveMessage 与 RelayService.enqueueInbound）触发后校验实测合流与变量提取
        const botsParams: Record<string, unknown> = {
          botId: 'assistant_1',
          sessionId: 'ses_tracefn_live',
          channel: 'feishu',
          workspace: 'default',
          model: 'mock/echo',
          textLength: 18,
          status: 'running',
        };
        await spanContext.traceFn({
          anchorKey: 'turn/src/plugins/agent-core/Bots.ts#BotsService.receiveMessage',
          sessionId: 'ses_tracefn_live',
          params: botsParams,
          run: async () => {
            botsParams.status = 'done';
            botsParams.replyLength = 64;
            botsParams.steps = 1;
          },
        });

        const relayParams: Record<string, unknown> = {
          channel: 'relay',
          direction: 'inbound',
          toWorker: 'worker-a',
          sessionId: 'ses_tracefn_live',
          textLength: 18,
          status: 'enqueueing',
        };
        await spanContext.traceFn({
          anchorKey: 'turn/src/plugins/collab/Relay.ts#RelayService.enqueueInbound',
          sessionId: 'ses_tracefn_live',
          params: relayParams,
          run: async () => {
            relayParams.relayMessageId = 101;
            relayParams.status = 'enqueued';
          },
        });

        const sessRes = await fastify.inject({
          method: 'GET',
          url: '/api/playground/stack-doc/sessions?limit=10',
          remoteAddress: '10.0.0.9',
          headers: { authorization: 'Bearer boss-ext-token-08055' },
        });
        testMod.expect(sessRes.statusCode).toBe(200);
        const sessJson = sessRes.json<{
          readonly sessions: ReadonlyArray<{ readonly sessionId: string; readonly spanCount: number }>;
        }>();
        const hasTraceSession = sessJson.sessions.some(
          (s) => s.sessionId === 'ses_tracefn_live' && s.spanCount >= 2,
        );
        testMod.expect(hasTraceSession).toBe(true);

        const turnRes = await fastify.inject({
          method: 'GET',
          url: '/api/playground/stack-doc?chain=turn&sessionId=ses_tracefn_live',
          remoteAddress: '10.0.0.9',
          headers: { authorization: 'Bearer boss-ext-token-08055' },
        });
        testMod.expect(turnRes.statusCode).toBe(200);
        const turnJson = turnRes.json<{ readonly ok: boolean; readonly bundle: StackDocBundle }>();
        const turnChain = turnJson.bundle.chains.find((c) => c.chainId === 'turn');
        testMod.expect(turnChain).toBeDefined();

        const botsRecvNode = turnChain?.nodes.find(
          (n) => n.anchorId === 'turn/src/plugins/agent-core/Bots.ts#BotsService.receiveMessage',
        );
        testMod.expect(botsRecvNode?.evidenceSource).toBe('hybrid_merged');
        testMod.expect(botsRecvNode?.unanchored).toBe(false);
        testMod.expect(botsRecvNode?.paramDiff.some((d) => d.path === '/status')).toBe(true);
        testMod.expect(botsRecvNode?.paramDiff.some((d) => d.path === '/replyLength')).toBe(true);

        const relayNode = turnChain?.nodes.find(
          (n) => n.anchorId === 'turn/src/plugins/collab/Relay.ts#RelayService.enqueueInbound',
        );
        testMod.expect(relayNode?.evidenceSource).toBe('hybrid_merged');
        testMod.expect(relayNode?.unanchored).toBe(false);

        const liveSummary = stackDocView.summarizeChainRuntime(turnChain);
        testMod.expect(liveSummary.variables.some((v) => v.key === 'botId' && v.value === 'assistant_1')).toBe(true);
        testMod.expect(liveSummary.variables.some((v) => v.key === 'channel' && v.value === 'feishu')).toBe(true);
      } finally {
        await app.close();
      }
    } finally {
      safeRemoveTempDir(tempDataDir);
    }
  });
});

testMod.describe('#266 StackDocRoutes SEC-01/SEC-03 与真实运行时捕获 E2E', () => {
  testMod.test('构建产物检查 + 鉴权矩阵 + SEC-03 路径穿越 + 真实会话四关口 Before➔After 捕获', async () => {
    const tempOutDir = createTempDir('jimu-stackdoc-dist-');
    const tempDataDir = createTempDir('jimu-stackdoc-data-');
    const tempDataNoTrace = createTempDir('jimu-stackdoc-notrace-');

    try {
      //M 1. 构建独立 IIFE 页面并核验零 CDN / 零根绝对路径 / 内联 JSON 转义。
      const built = await buildStackDoc.buildStackDocApp({ outDir: tempOutDir });
      const htmlText = fs.readFileSync(path.join(tempOutDir, 'index.html'), 'utf8');
      testMod.expect(htmlText).toContain('id="stack-doc-static"');
      testMod.expect(htmlText).toContain(built.jsAsset);
      testMod.expect(htmlText).not.toContain('src="/assets/');
      testMod.expect(htmlText).not.toContain('type="module"');

      //M 2. 启动带 db + trace + playground + mock-echo 的完整真实应用。
      const app = await mainMod.createApp({
        dataDir: tempDataDir,
        startHttp: true,
        host: '127.0.0.1',
        port: 0,
        token: 'boss-main-token-08055',
        plugins: ['db', 'trace', 'playground', 'mock-echo'],
        configYaml: [
          'server:',
          '  host: 127.0.0.1',
          '  port: 0',
          '  token: boss-main-token-08055',
          '  worker_token: worker-relay-token-08055',
          'plugins:',
          '  - name: db',
          '  - name: trace',
          '  - name: playground',
          '    config:',
          `      stackDocDistDir: ${JSON.stringify(tempOutDir)}`,
          '  - name: mock-echo',
        ].join('\n'),
      });

      try {
        const fastify = app.server?.getFastify();
        testMod.expect(fastify).toBeDefined();
        if (fastify === undefined) return;

        //M 2a. 相对 302 跳转（兼容 /v8/stack-doc 子路径反代）
        const redirectRes = await fastify.inject({
          method: 'GET',
          url: '/stack-doc?tab=turn',
        });
        testMod.expect(redirectRes.statusCode).toBe(302);
        testMod.expect(redirectRes.headers.location).toBe('stack-doc/?tab=turn');

        //M 2b. /stack-doc/ 页面携带 no-store 与严格 CSP
        const indexRes = await fastify.inject({
          method: 'GET',
          url: '/stack-doc/',
        });
        testMod.expect(indexRes.statusCode).toBe(200);
        testMod.expect(indexRes.headers['cache-control']).toBe('no-store');
        testMod.expect(String(indexRes.headers['content-security-policy'])).toContain("frame-ancestors 'none'");

        //M 2c. SEC-03：拒绝编码穿越与非白名单扩展名
        const travRes = await fastify.inject({
          method: 'GET',
          url: '/stack-doc/assets/..%2fstack-doc.static.json',
        });
        testMod.expect(travRes.statusCode).toBe(403);

        //M 2d. SEC-01 鉴权矩阵：远端匿名 401、worker_relay 403、guest 403、member 降级 static_only、boss_admin 完整合流
        const unauthRes = await fastify.inject({
          method: 'GET',
          url: '/api/playground/stack-doc?chain=boot',
          remoteAddress: '10.0.0.8',
        });
        testMod.expect(unauthRes.statusCode).toBe(401);

        const workerRes = await fastify.inject({
          method: 'GET',
          url: '/api/playground/stack-doc?chain=boot',
          remoteAddress: '10.0.0.8',
          headers: { authorization: 'Bearer worker-relay-token-08055' },
        });
        testMod.expect(workerRes.statusCode).toBe(403);

        //M 注入可插拔账号会话令牌解析器验证 guest (403) 与 member (200 static_only)
        app.server?.setSessionTokenResolver((rawToken: string) => {
          if (rawToken === 'test-guest-token') {
            return { verified: true, isLocal: false, role: 'guest', reason: 'test_guest' };
          }
          if (rawToken === 'test-member-token') {
            return { verified: true, isLocal: false, role: 'member', reason: 'test_member' };
          }
          return undefined;
        });

        const guestRes = await fastify.inject({
          method: 'GET',
          url: '/api/playground/stack-doc?chain=turn',
          remoteAddress: '10.0.0.8',
          headers: { authorization: 'Bearer test-guest-token' },
        });
        testMod.expect(guestRes.statusCode).toBe(403);

        const memberRes = await fastify.inject({
          method: 'GET',
          url: '/api/playground/stack-doc?chain=turn',
          remoteAddress: '10.0.0.8',
          headers: { authorization: 'Bearer test-member-token' },
        });
        testMod.expect(memberRes.statusCode).toBe(200);
        const memberBody = memberRes.json<{ readonly ok: boolean; readonly bundle: StackDocBundle }>();
        testMod.expect(memberBody.ok).toBe(true);
        testMod.expect(memberBody.bundle.evidenceMode).toBe('static_only');
        testMod.expect(memberBody.bundle.downgradeReason).toBe('insufficient_role');

        //M 3. 运行一轮真实对话（包含系统提示词注入 + 工具调用四关口），再查 BossAdmin API 验证真实捕获！
        app.ctx.tools.register({
          name: 'stackdoc_demo_tool',
          description: '演示工具',
          sessionKinds: ['front'],
          run: async () => 'tool-ok-result',
        });
        app.ctx.on('session/before-model', (req) => {
          req.system.push('injected-system-prompt');
        });

        const ses = app.ctx.sessions.create({ id: 'ses_e2e_stackdoc', kind: 'front', model: 'mock/echo' });
        ses.send('请帮我验证调用栈捕获');
        await ses.run();

        const sessionsRes = await fastify.inject({
          method: 'GET',
          url: '/api/playground/stack-doc/sessions?limit=10',
          remoteAddress: '10.0.0.8',
          headers: { authorization: 'Bearer boss-main-token-08055' },
        });
        testMod.expect(sessionsRes.statusCode).toBe(200);
        const sessionsBody = sessionsRes.json<{
          readonly ok: boolean;
          readonly traceEnabled: boolean;
          readonly sessions: ReadonlyArray<{ readonly sessionId: string }>;
        }>();
        testMod.expect(sessionsBody.traceEnabled).toBe(true);
        testMod.expect(sessionsBody.sessions.some((s) => s.sessionId === 'ses_e2e_stackdoc')).toBe(true);

        const turnRes = await fastify.inject({
          method: 'GET',
          url: '/api/playground/stack-doc?chain=turn&sessionId=ses_e2e_stackdoc',
          remoteAddress: '10.0.0.8',
          headers: { authorization: 'Bearer boss-main-token-08055' },
        });
        testMod.expect(turnRes.statusCode).toBe(200);
        const turnBody = turnRes.json<{ readonly ok: boolean; readonly bundle: StackDocBundle }>();
        testMod.expect(turnBody.ok).toBe(true);
        testMod.expect(turnBody.bundle.evidenceMode).toBe('runtime_merged');

        const turnChain = turnBody.bundle.chains.find((c) => c.chainId === 'turn');
        testMod.expect(turnChain).toBeDefined();
        testMod.expect(turnChain?.runtimeSpanCount).toBeGreaterThan(0);

        const beforeModelNode = turnChain?.nodes.find(
          (n) => n.eventName === 'session/before-model' && n.runtimeEvidence !== null,
        );
        testMod.expect(beforeModelNode).toBeDefined();
        testMod.expect(beforeModelNode?.evidenceSource).toBe('hybrid_merged');
        testMod.expect(beforeModelNode?.runtimeEvidence?.durationMs).toBeGreaterThanOrEqual(0);
        testMod.expect(beforeModelNode?.paramDiff.length).toBeGreaterThan(0);

        //M 严守 SEC-02：运行时投影绝不复制用户原始对话原文。
        testMod.expect(JSON.stringify(turnBody.bundle)).not.toContain('请帮我验证调用栈捕获');
      } finally {
        await app.close();
      }

      //M 4. 验证 trace 插件未启用时自动降级 trace_disabled（零跨插件崩溃）。
      const appNoTrace = await mainMod.createApp({
        dataDir: tempDataNoTrace,
        startHttp: true,
        host: '127.0.0.1',
        port: 0,
        plugins: ['playground'],
        configYaml: [
          'server:',
          '  host: 127.0.0.1',
          '  port: 0',
          'plugins:',
          '  - name: playground',
          '    config:',
          `      stackDocDistDir: ${JSON.stringify(tempOutDir)}`,
        ].join('\n'),
      });
      try {
        const fastify = appNoTrace.server?.getFastify();
        testMod.expect(fastify).toBeDefined();
        if (fastify === undefined) return;

        const bootRes = await fastify.inject({
          method: 'GET',
          url: '/api/playground/stack-doc?chain=boot',
        });
        testMod.expect(bootRes.statusCode).toBe(200);
        const body = bootRes.json<{ readonly ok: boolean; readonly bundle: StackDocBundle }>();
        testMod.expect(body.bundle.evidenceMode).toBe('static_only');
        testMod.expect(body.bundle.downgradeReason).toBe('trace_disabled');
      } finally {
        await appNoTrace.close();
      }
    } finally {
      safeRemoveTempDir(tempOutDir);
      safeRemoveTempDir(tempDataDir);
      safeRemoveTempDir(tempDataNoTrace);
    }
  });
});

testMod.describe('#351 Rich Boot 跨度、按句单轮追踪、#调试深度采集与 VS Code 跳转', () => {
  testMod.test('ParamDiff 调试标记检测与脱敏预览 + StackDocView VS Code 链接与下拉文案构造', () => {
    testMod.expect(paramDiff.isStackDocDebugText('#调试 查一下当前状态')).toBe(true);
    testMod.expect(paramDiff.isStackDocDebugText('请帮我看看 #debug 状态')).toBe(true);
    testMod.expect(paramDiff.isStackDocDebugText('普通问题 #debugger 不算')).toBe(false);
    testMod.expect(paramDiff.isStackDocDebugText('普通对话消息')).toBe(false);

    const safePreview = paramDiff.buildRedactedTextPreview(
      '#调试 检查密钥 sk-secret-abcdef123456\n第二行内容',
      80,
    );
    testMod.expect(safePreview).not.toContain('sk-secret-abcdef123456');
    testMod.expect(safePreview).toContain('***REDACTED***');
    testMod.expect(safePreview).not.toContain('\n');

    const demoRepoRoot = path.join(REPO_ROOT, 'apps', 'stack-doc');
    const vsUrlWin = stackDocView.buildVsCodeFileUrl({
      sourceRoot: `${demoRepoRoot}\\`,
      file: 'src/plugins/trace/StackSpans.ts',
      startLine: 128,
    });
    const expectedPosixRoot = encodeURI(demoRepoRoot.replaceAll('\\', '/'));
    testMod.expect(vsUrlWin).toBe(`vscode://file/${expectedPosixRoot}/src/plugins/trace/StackSpans.ts:128`);

    testMod.expect(
      stackDocView.buildVsCodeFileUrl({ sourceRoot: '', file: 'src/Main.ts', startLine: 1 }),
    ).toBe('');
    testMod.expect(
      stackDocView.buildVsCodeFileUrl({ sourceRoot: demoRepoRoot, file: '(runtime)', startLine: 1 }),
    ).toBe('');
    testMod.expect(
      stackDocView.buildVsCodeFileUrl({ sourceRoot: demoRepoRoot, file: '../secret.txt', startLine: 1 }),
    ).toBe('');

    const turnLabel = stackDocView.formatTurnOptionLabel({
      turnId: 'turn_1',
      sessionId: 'ses_feishu_abc',
      userTextPreview: '#调试 查一下状态',
      channel: 'feishu',
      botId: 'assistant_1',
      isDebug: true,
      startedAtMs: new Date(2026, 11, 2, 2, 43, 0).getTime(),
      durationMs: 42,
      spanCount: 6,
      replyPreview: '正常',
    });
    testMod.expect(turnLabel).toContain('[#调试]');
    testMod.expect(turnLabel).toContain('「#调试 查一下状态」');
    testMod.expect(turnLabel).toContain('飞书');
    testMod.expect(turnLabel).toContain('42ms');
    testMod.expect(turnLabel).not.toContain('ses_feishu_abc');

    const bootLabel = stackDocView.formatBootOptionLabel({
      startedAtMs: new Date(2026, 11, 2, 2, 45, 12).getTime(),
      pluginCount: 14,
      mode: 'Binary',
      bootDurationMs: 18.4,
    });
    testMod.expect(bootLabel).toContain('本次启动');
    testMod.expect(bootLabel).toContain('14 插件');
  });

  testMod.test('启动自动记录真实 Boot 变量 + 同会话双轮消息 ?turnId= 严格隔离 + #调试深度变量 + loopback sourceRoot', async () => {
    const tempOutDir = createTempDir('jimu-stackdoc-351-dist-');
    const tempDataDir = createTempDir('jimu-stackdoc-351-data-');

    try {
      await buildStackDoc.buildStackDocApp({ outDir: tempOutDir });
      const app = await mainMod.createApp({
        dataDir: tempDataDir,
        startHttp: true,
        host: '127.0.0.1',
        port: 0,
        token: 'boss-351-token',
        plugins: ['db', 'trace', 'playground', 'mock-echo'],
        configYaml: [
          'server:',
          '  host: 127.0.0.1',
          '  port: 0',
          '  token: boss-351-token',
          'plugins:',
          '  - name: db',
          '  - name: trace',
          '  - name: playground',
          '    config:',
          `      stackDocDistDir: ${JSON.stringify(tempOutDir)}`,
          '  - name: mock-echo',
        ].join('\n'),
      });

      try {
        const fastify = app.server?.getFastify();
        testMod.expect(fastify).toBeDefined();
        if (fastify === undefined) return;

        //M 1. 验证 Boot Chain 自动记录丰富实测变量与 bootSummary，且 loopback 返回 sourceRoot，远端绝不返回
        const bootLocalRes = await fastify.inject({
          method: 'GET',
          url: '/api/playground/stack-doc?chain=boot',
          remoteAddress: '127.0.0.1',
        });
        testMod.expect(bootLocalRes.statusCode).toBe(200);
        const bootLocalBody = bootLocalRes.json<{ readonly ok: boolean; readonly bundle: StackDocBundle }>();
        testMod.expect(bootLocalBody.bundle.evidenceMode).toBe('runtime_merged');
        testMod.expect(bootLocalBody.bundle.bootSummary).toBeDefined();
        testMod.expect(bootLocalBody.bundle.bootSummary?.pluginCount).toBeGreaterThanOrEqual(4);
        testMod.expect(typeof bootLocalBody.bundle.sourceRoot).toBe('string');
        testMod.expect((bootLocalBody.bundle.sourceRoot ?? '').length).toBeGreaterThan(0);

        const bootChain = bootLocalBody.bundle.chains.find((c) => c.chainId === 'boot');
        testMod.expect(bootChain).toBeDefined();
        for (const anchorId of [
          'boot/supervisor.rs#BackendSupervisor::spawn_backend',
          'boot/src/Main.ts#runMain',
          'boot/src/utils/Checks.ts#parseServeArgs',
          'boot/src/utils/Checks.ts#checkServeOptions',
          'boot/src/Main.ts#createApp',
          'boot/src/Resources.ts#Resources.constructor',
          'boot/src/Tools.ts#Tools.constructor',
          'boot/src/Sessions.ts#Sessions.constructor',
          'boot/src/plugins/Index.ts#sortPluginsByDependencies',
          'boot/src/Server.ts#JimuHttpServer.start',
          'boot/event:ready',
        ]) {
          const matchedNode = bootChain?.nodes.find((n) => n.anchorId === anchorId);
          testMod.expect(matchedNode?.evidenceSource).toBe('hybrid_merged');
          testMod.expect(matchedNode?.paramsAfter).not.toBeNull();
          if (matchedNode !== undefined) {
            const rows = stackDocView.extractInspectorVariableRows(matchedNode);
            testMod.expect(rows.length).toBeGreaterThan(0);
          }
        }

        //M 1b. #354~#357 专项断言：spawn_backend 完整路径/命令 + createApp 真实变量 + 0 空白 docSummary + loopback reveal
        const spawnNode = bootChain?.nodes.find(
          (n) => n.anchorId === 'boot/supervisor.rs#BackendSupervisor::spawn_backend',
        );
        const spawnAfter = spawnNode?.paramsAfter as Record<string, unknown> | null;
        testMod.expect(typeof spawnAfter?.execPath).toBe('string');
        testMod.expect(String(spawnAfter?.execPath).length).toBeGreaterThan(0);
        testMod.expect(typeof spawnAfter?.cwd).toBe('string');
        testMod.expect(Array.isArray(spawnAfter?.rawArgv)).toBe(true);
        testMod.expect(typeof spawnAfter?.fullCommandLine).toBe('string');

        const createAppNode = bootChain?.nodes.find((n) => n.anchorId === 'boot/src/Main.ts#createApp');
        const createAppAfter = createAppNode?.paramsAfter as Record<string, unknown> | null;
        testMod.expect(createAppAfter?.phase).toBeUndefined();
        testMod.expect(createAppAfter?.appOptions).toBeDefined();
        testMod.expect(Array.isArray(createAppAfter?.orderedPluginNames)).toBe(true);
        testMod.expect(Array.isArray(createAppAfter?.['ctx.resources.pluginStatus'])).toBe(true);

        const resNode = bootChain?.nodes.find((n) => n.anchorId === 'boot/src/Resources.ts#Resources.constructor');
        const resAfter = resNode?.paramsAfter as Record<string, unknown> | null;
        testMod.expect(resAfter?.['this.root']).toBeDefined();
        testMod.expect(resAfter?.['this.configPath']).toBeDefined();
        testMod.expect(resAfter?.['this.config']).toBeDefined();
        //M 默认未传 revealSecrets=1 时，严格执行 SEC-02 脱敏，不泄露 server.token。
        testMod.expect(JSON.stringify(resAfter)).not.toContain('boss-351-token');

        //M 本机回环 boss_admin 显式请求 ?revealSecrets=1 可查看内存明文；远端请求必须忽略仍严格脱敏！
        const bootRevealLocal = await fastify.inject({
          method: 'GET',
          url: '/api/playground/stack-doc?chain=boot&revealSecrets=1',
          remoteAddress: '127.0.0.1',
        });
        testMod.expect(bootRevealLocal.statusCode).toBe(200);
        const revealLocalBundle = bootRevealLocal.json<{ readonly bundle: StackDocBundle }>().bundle;
        testMod.expect(revealLocalBundle.secretsRevealed).toBe(true);
        const revealResNode = revealLocalBundle.chains
          .find((c) => c.chainId === 'boot')
          ?.nodes.find((n) => n.anchorId === 'boot/src/Resources.ts#Resources.constructor');
        testMod.expect(JSON.stringify(revealResNode?.paramsAfter)).toContain('boss-351-token');

        const bootRevealRemote = await fastify.inject({
          method: 'GET',
          url: '/api/playground/stack-doc?chain=boot&revealSecrets=1',
          remoteAddress: '10.0.0.9',
          headers: { authorization: 'Bearer boss-351-token' },
        });
        testMod.expect(bootRevealRemote.statusCode).toBe(200);
        const revealRemoteBundle = bootRevealRemote.json<{ readonly bundle: StackDocBundle }>().bundle;
        testMod.expect(revealRemoteBundle.secretsRevealed).toBeUndefined();
        testMod.expect(JSON.stringify(revealRemoteBundle)).not.toContain('boss-351-token');

        //M 校验 boot 与 turn 双链 100% 节点具备非空中文 docSummary，并验证洋葱圈分层与 6 大核心检查点分类纯函数。
        for (const ch of bootLocalBody.bundle.chains) {
          const emptyDocNodes = ch.nodes.filter((n) => n.docSummary.trim().length === 0);
          testMod.expect(emptyDocNodes.length).toBe(0);
        }
        const turnStaticChain = bootLocalBody.bundle.chains.find((c) => c.chainId === 'turn');
        testMod.expect(turnStaticChain).toBeDefined();
        if (turnStaticChain !== undefined) {
          const botsNode = turnStaticChain.nodes.find(
            (n) => n.anchorId === 'turn/src/plugins/agent-core/Bots.ts#BotsService.receiveMessage',
          );
          const beforeModelGate = turnStaticChain.nodes.find((n) => n.anchorId === 'turn/gate:session/before-model');
          const afterModelGate = turnStaticChain.nodes.find((n) => n.anchorId === 'turn/gate:session/after-model');
          const beforeToolGate = turnStaticChain.nodes.find((n) => n.anchorId === 'turn/gate:session/before-tool');
          const doneEvtNode = turnStaticChain.nodes.find((n) => n.anchorId === 'turn/event:session/change~done');
          const feishuNode = turnStaticChain.nodes.find(
            (n) => n.anchorId === 'turn/src/plugins/feishu/index.ts#FeishuService',
          );
          const webApiNode = turnStaticChain.nodes.find(
            (n) => n.anchorId === 'turn/src/plugins/web-api/index.ts#WebApiService',
          );
          testMod.expect(botsNode !== undefined && stackDocView.getCoreCheckpointInfo(botsNode)?.index).toBe(1);
          const cp2 = beforeModelGate !== undefined && stackDocView.getCoreCheckpointInfo(beforeModelGate)?.index;
          const cp4 = afterModelGate !== undefined && stackDocView.getCoreCheckpointInfo(afterModelGate)?.index;
          const cp5 = beforeToolGate !== undefined && stackDocView.getCoreCheckpointInfo(beforeToolGate)?.index;
          testMod.expect(cp2).toBe(2);
          testMod.expect(cp4).toBe(4);
          testMod.expect(cp5).toBe(5);
          testMod.expect(doneEvtNode !== undefined && stackDocView.getCoreCheckpointInfo(doneEvtNode)?.index).toBe(6);
          testMod.expect(botsNode !== undefined && stackDocView.classifyOnionLayer(botsNode).layerId).toBe('ring1');
          const gateLayer = beforeModelGate !== undefined && stackDocView.classifyOnionLayer(beforeModelGate).layerId;
          testMod.expect(gateLayer).toBe('ring0');
          testMod.expect(feishuNode !== undefined && stackDocView.classifyOnionLayer(feishuNode).layerId).toBe('ring3');
          testMod.expect(webApiNode !== undefined && stackDocView.classifyOnionLayer(webApiNode).layerId).toBe('ring2');
          testMod.expect(spawnNode !== undefined && stackDocView.classifyOnionLayer(spawnNode).layerId).toBe('shell');
        }

        const manifestRemoteRes = await fastify.inject({
          method: 'GET',
          url: '/api/playground/stack-doc/manifest',
          remoteAddress: '10.0.0.9',
          headers: { authorization: 'Bearer boss-351-token' },
        });
        const manifestRemoteBody = manifestRemoteRes.json<{ readonly sourceRoot?: string }>();
        testMod.expect(manifestRemoteBody.sourceRoot).toBeUndefined();

        //M 2. 同一会话内执行两轮独立消息（第 1 轮普通消息，第 2 轮 #调试 消息），验证按句独立追踪与 ?turnId= 严格过滤
        const turn1Params: Record<string, unknown> = {
          botId: 'assistant_1',
          sessionId: 'ses_multi_turn_351',
          channel: 'feishu',
          userTextPreview: paramDiff.buildRedactedTextPreview('第一句普通查询天气', 120),
          isDebug: false,
          status: 'running',
        };
        await spanContext.traceFn({
          anchorKey: 'turn/src/plugins/agent-core/Bots.ts#BotsService.receiveMessage',
          sessionId: 'ses_multi_turn_351',
          params: turn1Params,
          run: async () => {
            turn1Params.status = 'done';
            turn1Params.replyPreview = '今日晴朗';
            turn1Params.replyLength = 4;
          },
        });

        const turn2Params: Record<string, unknown> = {
          botId: 'assistant_1',
          sessionId: 'ses_multi_turn_351',
          channel: 'feishu',
          userTextPreview: paramDiff.buildRedactedTextPreview('#调试 检查路由与状态 sk-demo-secret999', 120),
          isDebug: true,
          parsedCommand: '#调试',
          status: 'running',
        };
        await spanContext.traceFn({
          anchorKey: 'turn/src/plugins/agent-core/Bots.ts#BotsService.receiveMessage',
          sessionId: 'ses_multi_turn_351',
          params: turn2Params,
          run: async () => {
            const ses = app.ctx.sessions.create({ id: 'ses_multi_turn_351', kind: 'front', model: 'mock/echo' });
            ses.send('#调试 检查路由与状态');
            await ses.run();
            turn2Params.status = 'done';
            turn2Params.replyPreview = '路由健康正常';
            turn2Params.answerPreview = '路由健康正常';
            turn2Params.replyLength = 6;
          },
        });

        const sessRes = await fastify.inject({
          method: 'GET',
          url: '/api/playground/stack-doc/sessions?limit=20',
          remoteAddress: '127.0.0.1',
        });
        testMod.expect(sessRes.statusCode).toBe(200);
        const sessBody = sessRes.json<{
          readonly ok: boolean;
          readonly turns: ReadonlyArray<{
            readonly turnId: string;
            readonly sessionId: string;
            readonly userTextPreview: string;
            readonly isDebug: boolean;
            readonly channel: string;
          }>;
        }>();
        testMod.expect(sessBody.ok).toBe(true);
        const turn1 = sessBody.turns.find((t) => t.userTextPreview.includes('第一句普通查询天气'));
        const turn2 = sessBody.turns.find((t) => t.userTextPreview.includes('#调试 检查路由与状态'));
        testMod.expect(turn1).toBeDefined();
        testMod.expect(turn2).toBeDefined();
        testMod.expect(turn1?.isDebug).toBe(false);
        testMod.expect(turn2?.isDebug).toBe(true);
        testMod.expect(turn2?.userTextPreview).not.toContain('sk-demo-secret999');

        if (turn1 !== undefined && turn2 !== undefined) {
          const t1Res = await fastify.inject({
            method: 'GET',
            url: `/api/playground/stack-doc?chain=turn&turnId=${turn1.turnId}`,
            remoteAddress: '127.0.0.1',
          });
          testMod.expect(t1Res.statusCode).toBe(200);
          const t1Bundle = t1Res.json<{ readonly bundle: StackDocBundle }>().bundle;
          const t1Chain = t1Bundle.chains.find((c) => c.chainId === 'turn');
          const t1BotsNode = t1Chain?.nodes.find(
            (n) => n.anchorId === 'turn/src/plugins/agent-core/Bots.ts#BotsService.receiveMessage',
          );
          testMod.expect(JSON.stringify(t1BotsNode?.paramsAfter)).toContain('今日晴朗');
          testMod.expect(JSON.stringify(t1BotsNode?.paramsAfter)).not.toContain('路由健康正常');

          const t2Res = await fastify.inject({
            method: 'GET',
            url: `/api/playground/stack-doc?chain=turn&turnId=${turn2.turnId}`,
            remoteAddress: '127.0.0.1',
          });
          testMod.expect(t2Res.statusCode).toBe(200);
          const t2Bundle = t2Res.json<{ readonly bundle: StackDocBundle }>().bundle;
          const t2Chain = t2Bundle.chains.find((c) => c.chainId === 'turn');
          const t2AfterModel = t2Chain?.nodes.find(
            (n) => n.eventName === 'session/after-model' && n.runtimeEvidence !== null,
          );
          testMod.expect(t2AfterModel).toBeDefined();
          testMod.expect(JSON.stringify(t2AfterModel?.paramsAfter)).toContain('answerPreview');
        }
      } finally {
        await app.close();
      }
    } finally {
      safeRemoveTempDir(tempOutDir);
      safeRemoveTempDir(tempDataDir);
    }
  });
});

testMod.describe('#366 StackDoc v5 快照导出脱敏与导入回放', () => {
  testMod.test('导出文件名规范 + maskSecrets 深度脱敏 + 导入自动切换实测链路', () => {
    const fixedDate = new Date(2026, 11, 2, 6, 30, 9);
    testMod.expect(stackDocSnapshot.buildExportFilename('turn', fixedDate)).toBe(
      'jimubots-stackdoc-turn-20261202-063009.json',
    );
    testMod.expect(stackDocSnapshot.buildExportFilename('boot', fixedDate)).toBe(
      'jimubots-stackdoc-boot-20261202-063009.json',
    );

    const generated = genStackDoc.generateStackDocSnapshot({ repoRoot: REPO_ROOT });
    const turnChain = generated.bundle.chains.find((c) => c.chainId === 'turn') as StackDocChain;
    const sampleNode = turnChain.nodes[0];
    testMod.expect(sampleNode).toBeDefined();

    const bundleWithSecret: StackDocBundle = {
      ...generated.bundle,
      evidenceMode: 'runtime_merged',
      secretsRevealed: true,
      chains: generated.bundle.chains.map((chain) => {
        if (chain.chainId !== 'turn') return chain;

        return {
          ...chain,
          runtimeSpanCount: 3,
          nodes: chain.nodes.map((n, idx) => {
            if (idx !== 0) return n;

            return {
              ...n,
              paramsBefore: { apiKey: 'sk-live-secret-999999', note: 'Bearer tok_abc123456789' },
              paramsAfter: {
                apiKey: 'sk-live-secret-999999',
                nested: { token: 'boss-plaintext-token', workerToken: 'worker-secret-888', ok: true },
                cmd: 'jimubots serve --token super-secret-cli-val',
              },
              paramDiff: [
                {
                  path: '/apiKey',
                  kind: 'changed',
                  before: 'sk-live-secret-111111',
                  after: 'sk-live-secret-999999',
                  truncated: false,
                },
              ],
            };
          }),
        };
      }),
    };

    //M 未开启灰化密钥时保留当前展示内容
    const rawExport = stackDocSnapshot.prepareBundleForExport(bundleWithSecret, false);
    testMod.expect(JSON.stringify(rawExport)).toContain('sk-live-secret-999999');

    //M 开启灰化密钥时深度脱敏敏感键与内联凭据，并移除 secretsRevealed 标记
    const maskedExport = stackDocSnapshot.prepareBundleForExport(bundleWithSecret, true);
    const maskedJson = JSON.stringify(maskedExport);
    testMod.expect(maskedExport.secretsRevealed).toBeUndefined();
    testMod.expect(maskedJson).not.toContain('sk-live-secret-999999');
    testMod.expect(maskedJson).not.toContain('sk-live-secret-111111');
    testMod.expect(maskedJson).not.toContain('tok_abc123456789');
    testMod.expect(maskedJson).not.toContain('boss-plaintext-token');
    testMod.expect(maskedJson).not.toContain('super-secret-cli-val');
    testMod.expect(maskedJson).toContain(stackDocSnapshot.EXPORT_REDACTED_PLACEHOLDER);

    //M 导入回放闭环：解析为 imported 模式，并自动识别仅 turn 有跨度时切至 turn 视图
    const imported = stackDocView.parseImportedStackDocJson(maskedJson);
    testMod.expect(imported.ok).toBe(true);
    if (imported.ok) {
      testMod.expect(imported.bundle.evidenceMode).toBe('imported');
      testMod.expect(stackDocSnapshot.detectImportedPreferredTab(imported.bundle, 'boot')).toBe('turn');
    }
  });
});

testMod.describe('#374 StackDoc v6 仅看走过的剪枝、未执行核心暗灰与纯中文派发徽章', () => {
  testMod.test('HTTP 轮次默认隐藏未执行的飞书/中继分支并保留完整祖先链，切换全部分支可还原', () => {
    const generated = genStackDoc.generateStackDocSnapshot({ repoRoot: REPO_ROOT });
    const staticTurn = generated.bundle.chains.find((c) => c.chainId === 'turn') as StackDocChain;
    testMod.expect(stackDocFilter.hasChainRuntimeSpans(staticTurn)).toBe(false);

    //M 构造一轮纯 HTTP 对话跨度（未经过 FeishuService 与 RelayService）
    const httpSpans: RuntimeSpanEvidence[] = [
      {
        spanId: 'sp_http_bots',
        parentSpanId: '',
        anchorKey: 'turn/src/plugins/agent-core/Bots.ts#BotsService.receiveMessage',
        source: 'als_span',
        seq: 1,
        startedAtMs: 10,
        durationMs: 25,
        status: 'ok',
        sessionId: 'ses_onion_min_demo',
        stepIndex: -1,
        blobHash: '',
        changedKeys: ['/status'],
      },
      {
        spanId: 'sp_http_bm',
        parentSpanId: 'sp_http_bots',
        anchorKey: 'gate:session/before-model',
        source: 'gate_bracket',
        seq: 2,
        startedAtMs: 15,
        durationMs: 4,
        status: 'ok',
        sessionId: 'ses_onion_min_demo',
        stepIndex: 0,
        blobHash: '',
        changedKeys: ['/systemCount'],
      },
      {
        spanId: 'sp_http_am',
        parentSpanId: 'sp_http_bots',
        anchorKey: 'gate:session/after-model',
        source: 'gate_bracket',
        seq: 3,
        startedAtMs: 22,
        durationMs: 3,
        status: 'ok',
        sessionId: 'ses_onion_min_demo',
        stepIndex: 0,
        blobHash: '',
        changedKeys: ['/answer'],
      },
    ];

    const mergedHttpTurn = stackDocMerge.mergeStackDocChain({
      staticChain: staticTurn,
      spans: httpSpans,
      nodeParams: [],
      sessionId: 'ses_onion_min_demo',
    });
    testMod.expect(stackDocFilter.hasChainRuntimeSpans(mergedHttpTurn)).toBe(true);

    //M 1. 开启 executedOnly=true：保留已执行节点与全部祖先，彻底剔除未执行的飞书与中继分支
    const executedOnlyRows = stackDocFilter.computeFilteredVisibleRows({
      chain: mergedHttpTurn,
      filter: {
        expandDepth: 99,
        overrides: new Map(),
        searchQuery: '',
        stepFilter: 'all',
      },
      executedOnly: true,
    });
    const executedOnlySymbols = new Set(executedOnlyRows.map((row) => row.node.symbol));
    testMod.expect(executedOnlySymbols.has('WebApiService')).toBe(true);
    testMod.expect(executedOnlySymbols.has('BotsService')).toBe(true);
    testMod.expect(executedOnlySymbols.has('BotsService.receiveMessage')).toBe(true);
    testMod.expect(executedOnlyRows.some((row) => row.node.eventName === 'session/before-model')).toBe(true);
    testMod.expect(executedOnlyRows.some((row) => row.node.eventName === 'session/after-model')).toBe(true);
    testMod.expect(executedOnlySymbols.has('FeishuService')).toBe(false);
    testMod.expect(executedOnlySymbols.has('FeishuService.handleInboundEvent')).toBe(false);
    testMod.expect(executedOnlySymbols.has('RelayService.enqueueInbound')).toBe(false);
    testMod.expect(executedOnlySymbols.has('RelayService.replyMessage')).toBe(false);

    //M 2. 切换 executedOnly=false（显示全部分支）：飞书与中继静态分支完整还原
    const allBranchRows = stackDocFilter.computeFilteredVisibleRows({
      chain: mergedHttpTurn,
      filter: {
        expandDepth: 99,
        overrides: new Map(),
        searchQuery: '',
        stepFilter: 'all',
      },
      executedOnly: false,
    });
    const allSymbols = new Set(allBranchRows.map((row) => row.node.symbol));
    testMod.expect(allSymbols.has('FeishuService')).toBe(true);
    testMod.expect(allSymbols.has('RelayService.enqueueInbound')).toBe(true);
    testMod.expect(allSymbols.has('RelayService.replyMessage')).toBe(true);

    //M 3. 纯静态链（无运行时跨度）即使 executedOnly=true 也保留完整蓝图树，绝不空屏
    const staticRows = stackDocFilter.computeFilteredVisibleRows({
      chain: staticTurn,
      filter: {
        expandDepth: 99,
        overrides: new Map(),
        searchQuery: '',
        stepFilter: 'all',
      },
      executedOnly: true,
    });
    testMod.expect(staticRows.length).toBe(staticTurn.nodes.length);

    //M 4. 核心检查点高亮门控：实测轮次中未执行的 RelayService.replyMessage 严禁亮金色边框
    const executedBotsNode = mergedHttpTurn.nodes.find(
      (n) => n.anchorId === 'turn/src/plugins/agent-core/Bots.ts#BotsService.receiveMessage',
    );
    const unexecutedRelayReplyNode = mergedHttpTurn.nodes.find(
      (n) => n.anchorId === 'turn/src/plugins/collab/Relay.ts#RelayService.replyMessage',
    );
    testMod.expect(executedBotsNode).toBeDefined();
    testMod.expect(unexecutedRelayReplyNode).toBeDefined();
    if (executedBotsNode !== undefined && unexecutedRelayReplyNode !== undefined) {
      testMod.expect(
        stackDocFilter.shouldHighlightCoreCheckpoint({ node: executedBotsNode, hasRuntimeSpans: true }),
      ).toBe(true);
      testMod.expect(
        stackDocFilter.shouldHighlightCoreCheckpoint({ node: unexecutedRelayReplyNode, hasRuntimeSpans: true }),
      ).toBe(false);
      //M 纯静态视图（零跨度）下仍允许保留核心检查点蓝图高亮
      testMod.expect(
        stackDocFilter.shouldHighlightCoreCheckpoint({ node: unexecutedRelayReplyNode, hasRuntimeSpans: false }),
      ).toBe(true);
    }

    //M 5. 纯中文派发徽章文案断言
    testMod.expect(stackDocFilter.formatExecKindLabel('entry')).toBe('入口');
    testMod.expect(stackDocFilter.formatExecKindLabel('seq')).toBe('直接调用');
    testMod.expect(stackDocFilter.formatExecKindLabel('event')).toBe('广播通知 emit');
    testMod.expect(stackDocFilter.formatExecKindLabel('gate')).toBe('顺序关卡 serial');
    testMod.expect(stackDocFilter.formatExecKindLabel('seq', 'serial')).toBe('顺序关卡 serial');
    testMod.expect(stackDocFilter.formatExecKindLabel('parallel')).toBe('并行广播');
    testMod.expect(stackDocFilter.formatExecKindLabel('external_shell')).toBe('桌面外壳');
  });
});
