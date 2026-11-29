/**
 * v0.8.044 专项验收单测：JEV × AOBB 三层解耦 System-1/System-2 浏览器控制架构
 * 1. Layer 1（JevChoiceEngine）：
 *    - 合法 A/B/C 单选与保留项（ESCALATE_S2 / ESCALATE_HUMAN / DONE）强制注入、严格 tools=[] 与无状态执行；
 *    - 非法选项键防幻觉回落 ESCALATE_S2（INVALID_OPTION）、解析异常回落（PARSE_ERROR）、
 *      低置信度回落（LOW_CONFIDENCE）、超时回落（TIMEOUT）及上游异常回落（MODEL_ERROR）；
 *    - 原生 TypeSafe SystemOne（POST https://api.typesafe.ai/v1/systemone）完整协议（state + choices + criteria
 *      请求体与 answers.next_action.{choice, confidence, probabilities} + usage 解析）+ OpenAI /v1/chat/completions 回退
 *      + NetProxy 每供应商代理集成（providers.jev.proxy = http://127.0.0.1:7892 且零密钥泄露）。
 * 2. Layer 2（AobbAtomicAdapter）：
 *    - 多浏览器/标签页紧凑快照（严格过滤停机实例与未授权配置，绝不拉起或关闭浏览器）；
 *    - S0 确定性人工门禁（CAPTCHA / Google Reauth / 登录 / 支付 / 高危不可逆操作）< 5ms 精准拦截；
 *    - readonly 只读安全锁硬拦截 input / mutating / sensitive 动作，同时放行 scroll / switch_tab / safe click / navigate。
 * 3. Layer 3（DualLoopOrchestrator + 插件/工具/HTTP 鉴权）：
 *    - 多步内环成功达成 DONE、中途 ESCALATE_S2 携轨迹与末帧快照交接、S0 命中 ESCALATE_HUMAN 零模型秒停、maxSteps 上限收口；
 *    - 插件索引注册不破坏 12 生产插件基线、aobb_fast_loop 工具隔离及 POST /api/jev/choose + /api/jev/browser-loop 鉴权矩阵。
 */
import * as assert from 'node:assert/strict';
import * as test from 'bun:test';
import * as yaml from 'yaml';
import * as mainMod from '../src/Main.ts';
import * as pluginsIndex from '../src/plugins/Index.ts';
import * as jevDecisionMod from '../src/plugins/jev-decision/index.ts';
import * as testTmp from './TestTmp.ts';

/** 构造隔离的测试配置 YAML（支持配置官方 TypeSafe JEV、OpenAI 兼容备用供应商与插件列表）。 */
function buildJevTestYaml(input: {
  readonly adminToken?: string;
  readonly workerToken?: string;
  readonly includeJevProvider?: boolean;
  readonly jevApi?: string;
  readonly jevBaseUrl?: string;
  readonly jevProxy?: string;
  readonly includeOpenAiCompatProvider?: boolean;
  readonly plugins: readonly unknown[];
}): string {
  const providersObj: Record<string, unknown> = {};
  if (input.includeJevProvider !== false) {
    providersObj.jev = {
      api: input.jevApi ?? 'typesafe-systemone',
      base_url: input.jevBaseUrl ?? 'https://api.typesafe.ai/v1',
      api_key: 'ts-jev-official-secret-test-999999',
      proxy: input.jevProxy ?? 'http://127.0.0.1:7892',
      models: ['jev-latest'],
    };
  }
  if (input.includeOpenAiCompatProvider === true) {
    providersObj.openai_decisions = {
      api: 'openai-decisions',
      base_url: 'https://api.openai.com/v1',
      api_key: 'sk-openai-decisions-secret-test-666666',
      proxy: 'http://127.0.0.1:7892',
      models: ['gpt-5-mini'],
    };
    providersObj.openrouter = {
      api: 'openai-completions',
      base_url: 'https://openrouter.example/api/v1',
      api_key: 'sk-openrouter-secret-test-888888',
      proxy: 'http://127.0.0.1:7892',
      models: ['gpt-4o-mini'],
    };
  }

  return yaml.stringify({
    server: {
      host: '127.0.0.1',
      port: 0,
      token: input.adminToken ?? '',
      worker_token: input.workerToken ?? '',
    },
    storage: {
      data_dir_name: 'jimubotsData',
    },
    db: {
      dialect: 'sqlite',
      file: 'data/jimubots.db',
    },
    workspaces: {
      proj: 'proj_files',
    },
    programs: [],
    channels: {
      feishu: {
        enabled: false,
        app_id: '',
        app_secret: '',
      },
    },
    providers: providersObj,
    bots: [],
    plugins: input.plugins,
  });
}

/** 构造可编程离线 AOBB 传输层测试桩。 */
function createMockAobbTransport(input: {
  readonly instances: readonly jevDecisionMod.AobbTransportInstanceRecord[];
  readonly pagesByProfile: Readonly<Record<string, readonly jevDecisionMod.AobbTabSummary[]>>;
  readonly snapshots: readonly jevDecisionMod.AobbRawSnapshotResponse[];
}): {
  readonly transport: jevDecisionMod.AobbTransport;
  readonly recordedActs: Array<{
    readonly profileId: string;
    readonly action: string;
    readonly ref?: string;
    readonly text?: string;
  }>;
  readonly recordedActivates: Array<{ readonly profileId: string; readonly tabId: string }>;
  readonly recordedNavigates: Array<{ readonly profileId: string; readonly url: string }>;
  getSnapshotCallCount(): number;
} {
  let snapshotIdx = 0;
  let snapshotCalls = 0;
  const recordedActs: Array<{
    readonly profileId: string;
    readonly action: string;
    readonly ref?: string;
    readonly text?: string;
  }> = [];
  const recordedActivates: Array<{ readonly profileId: string; readonly tabId: string }> = [];
  const recordedNavigates: Array<{ readonly profileId: string; readonly url: string }> = [];

  const transport: jevDecisionMod.AobbTransport = {
    async listInstances() {
      return input.instances;
    },
    async listPages(pageInput) {
      return input.pagesByProfile[pageInput.profileId] ?? [];
    },
    async snapshotPage() {
      snapshotCalls += 1;
      const snap = input.snapshots[Math.min(snapshotIdx, input.snapshots.length - 1)];
      snapshotIdx += 1;
      return snap;
    },
    async act(actInput) {
      recordedActs.push({
        profileId: actInput.profileId,
        action: actInput.action,
        ...(actInput.ref !== undefined && { ref: actInput.ref }),
        ...(actInput.text !== undefined && { text: actInput.text }),
      });
      return { ok: true, pageId: actInput.tabId, detail: `mock-act:${actInput.action}` };
    },
    async navigate(navInput) {
      recordedNavigates.push({ profileId: navInput.profileId, url: navInput.url });
      return { ok: true, pageId: navInput.tabId ?? 'tab_nav', url: navInput.url };
    },
    async activateTab(tabInput) {
      recordedActivates.push({ profileId: tabInput.profileId, tabId: tabInput.tabId });
      return { ok: true, tabId: tabInput.tabId };
    },
  };

  return {
    transport,
    recordedActs,
    recordedActivates,
    recordedNavigates,
    getSnapshotCallCount: () => snapshotCalls,
  };
}

/** 兼容 Fastify inject 与 Bun fetch 代理扩展测试的轻量响应快照类型。 */
interface InjectedHttpSnapshot {
  readonly statusCode: number;    /** HTTP 状态码 */
  readonly body: string;          /** 原始响应体文本 */
}

/** 具有 inject 方法的 Fastify 最小视图（规避链式 Promise 返回导致 TS7022）。 */
interface FastifyWithInject {
  inject(opts: Record<string, unknown>): Promise<InjectedHttpSnapshot>;
}

/**
 * 以单对象入参发起 Fastify POST JSON 注入请求并解析响应。
 * @param input 实例、路由、远程 IP、请求头与载荷。
 * @returns 状态码与解析后的 JSON 对象。
 */
async function postInjectedJson(input: {
  readonly fastify: unknown;                             /** Fastify 实例 */
  readonly url: string;                                  /** 请求路由 */
  readonly remoteAddress: string;                        /** 模拟来源 IP */
  readonly headers?: Readonly<Record<string, string>>;   /** 可选请求头 */
  readonly payload: Readonly<Record<string, unknown>>;   /** JSON 请求体 */
}): Promise<{ readonly statusCode: number; readonly json: Record<string, unknown> }> {
  const runner = input.fastify as FastifyWithInject;
  const res = await runner.inject({
    method: 'POST',
    url: input.url,
    remoteAddress: input.remoteAddress,
    ...(input.headers !== undefined && { headers: input.headers }),
    payload: input.payload,
  });
  return {
    statusCode: res.statusCode,
    json: JSON.parse(res.body) as Record<string, unknown>,
  };
}

/** 安全读取 fetch Init 中的 headers 映射（兼容 Record 与 Web Headers）。 */
function readHeaderLower(headers: HeadersInit | undefined, nameLower: string): string {
  if (headers === undefined) return '';
  if (headers instanceof Headers) return headers.get(nameLower) ?? '';

  if (Array.isArray(headers)) {
    for (const [k, v] of headers) {
      if (k.toLowerCase() === nameLower) return v;
    }
    return '';
  }

  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === nameLower) return v;
  }
  return '';
}

/** 安全提取 `fetch` 首个入参的字符串 URL（规避直接对 Request 对象 stringify）。 */
function extractRequestUrlString(resource: RequestInfo | URL): string {
  if (typeof resource === 'string') return resource;
  if (resource instanceof URL) return resource.toString();

  return resource.url;
}

void test.describe('v0.8.044：JEV × AOBB 三层解耦 System-1/System-2 浏览器控制验收', () => {
  void test.it(
    '1. Layer 1 JevChoiceEngine：合法单选、防幻觉/低置信度/超时降级 + 原生 TypeSafe SystemOne 与 OpenAI 代理直连',
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v08044-layer1-');
      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildJevTestYaml({
          includeJevProvider: true,
          jevApi: 'openai-completions',
          jevBaseUrl: 'https://api.typesafe.ai/v1',
          jevProxy: 'http://127.0.0.1:7892',
          includeOpenAiCompatProvider: true,
          plugins: ['jev-decision'],
        }),
        startHttp: false,
      });

      try {
        const svc = jimu.ctx.jevDecision;
        const baseOptions: readonly jevDecisionMod.JevChoiceOption[] = [
          { key: 'A', action: 'click', label: '[button] 下一页', riskLevel: 'safe' },
          { key: 'B', action: 'scroll', label: '[scroll] 向下滚动', riskLevel: 'safe' },
          { key: 'C', action: 'click', label: '[link] 打开 API 文档', riskLevel: 'safe' },
        ];

        //M 1a. 合法选项单选：验证强制注入三大保留项、tools=[]、敏感词脱敏与自动识别 typesafe.ai。
        let capturedToolsLen = -1;
        let capturedValidKeys: readonly string[] = [];
        let capturedProxy = '';
        let capturedProtocol = '';
        const okChoice = await svc.choose({
          goal: '进入 API 文档页',
          contextSummary: '当前在开源项目首页，可见导航链接。Bearer sk-should-be-masked-secret-123456',
          options: baseOptions,
          runner: (runnerInput) => {
            capturedToolsLen = runnerInput.tools.length;
            capturedValidKeys = runnerInput.validKeys;
            capturedProxy = runnerInput.proxyDisplay ?? '';
            capturedProtocol = runnerInput.protocol ?? '';
            assert.equal(runnerInput.userPrompt.includes('sk-should-be-masked-secret-123456'), false);
            const stateJsonText = JSON.stringify(runnerInput.classifierContext.state);
            assert.equal(stateJsonText.includes('sk-should-be-masked-secret-123456'), false);
            return JSON.stringify({
              selectedKey: 'C',
              confidence: 0.91,
              reason: '匹配到打开 API 文档链接',
            });
          },
        });
        assert.equal(capturedToolsLen, 0);
        assert.equal(capturedProxy, 'http://127.0.0.1:7892');
        assert.equal(capturedProtocol, 'typesafe-system-one');
        assert.deepEqual(capturedValidKeys, ['A', 'B', 'C', 'ESCALATE_S2', 'ESCALATE_HUMAN', 'DONE']);
        assert.equal(okChoice.selectedKey, 'C');
        assert.equal(okChoice.isReserved, false);
        assert.equal(okChoice.selectedOption?.action, 'click');
        assert.equal(okChoice.confidence, 0.91);
        assert.equal(okChoice.toolsCount, 0);
        assert.equal(okChoice.stateless, true);

        //M 1b. 防幻觉校验：模型返回不在白名单内的选项键 -> 自动安全降级 ESCALATE_S2 (INVALID_OPTION)。
        const invalidChoice = await svc.choose({
          goal: '进入 API 文档页',
          contextSummary: '首页快照',
          options: baseOptions,
          runner: () => ({
            selectedKey: 'Z',
            confidence: 0.96,
            reason: '幻想出选项 Z',
          }),
        });
        assert.equal(invalidChoice.selectedKey, 'ESCALATE_S2');
        assert.equal(invalidChoice.isReserved, true);
        assert.equal(invalidChoice.fallbackReason, 'INVALID_OPTION');

        //M 1c. 低置信度（< 0.72）自动降级 ESCALATE_S2 (LOW_CONFIDENCE)。
        const lowConfChoice = await svc.choose({
          goal: '进入 API 文档页',
          contextSummary: '首页快照',
          options: baseOptions,
          runner: () => ({
            selectedKey: 'A',
            confidence: 0.58,
            reason: '不太确定是否需要翻页',
          }),
        });
        assert.equal(lowConfChoice.selectedKey, 'ESCALATE_S2');
        assert.equal(lowConfChoice.isReserved, true);
        assert.equal(lowConfChoice.fallbackReason, 'LOW_CONFIDENCE');

        //M 1d. 超时自动降级 ESCALATE_S2 (TIMEOUT)，并触发 AbortSignal 中止上游请求。
        let abortedOnTimeout = false;
        const timeoutChoice = await svc.choose({
          goal: '进入 API 文档页',
          contextSummary: '首页快照',
          options: baseOptions,
          timeoutMs: 500,
          runner: async (runnerInput) => {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 900);
              runnerInput.signal.addEventListener(
                'abort',
                () => {
                  abortedOnTimeout = true;
                  clearTimeout(timer);
                  resolve();
                },
                { once: true },
              );
            });
            return { selectedKey: 'A', confidence: 0.95 };
          },
        });
        assert.equal(abortedOnTimeout, true);
        assert.equal(timeoutChoice.selectedKey, 'ESCALATE_S2');
        assert.equal(timeoutChoice.fallbackReason, 'TIMEOUT');

        //M 1e. 经由 @earendil-works/pi-ai 原生 typesafe-system-one classify() + NetProxy 7892 实测。
        let tsFetchedUrl = '';
        let tsFetchedProxy: unknown;
        let tsAuthHeader = '';
        let tsSentBody: Record<string, unknown> = {};
        const tsChoice = await svc.choose({
          goal: '点击下一页按钮',
          contextSummary: '第 1 页列表已加载完成',
          options: baseOptions,
          providerId: 'jev',
          fetchImpl: async (resource, init) => {
            tsFetchedUrl = extractRequestUrlString(resource);
            tsFetchedProxy = (init as { readonly proxy?: unknown } | undefined)?.proxy;
            tsAuthHeader = readHeaderLower(init?.headers, 'authorization');
            if (typeof init?.body === 'string') {
              tsSentBody = JSON.parse(init.body) as Record<string, unknown>;
            }
            return new Response(
              JSON.stringify({
                model: 'jev-1.14.0',
                answers: {
                  next_action: {
                    type: 'choice',
                    choice: 'A',
                    confidence: 0.99,
                    probabilities: {
                      A: 0.99,
                      B: 0.0,
                      C: 0.0,
                      ESCALATE_S2: 0.0,
                      ESCALATE_HUMAN: 0.01,
                      DONE: 0.0,
                    },
                  },
                },
                usage: { input_tokens: 442, output_tokens: 69 },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        });
        assert.equal(tsFetchedUrl, 'https://api.typesafe.ai/v1/systemone');
        assert.equal(tsFetchedProxy, 'http://127.0.0.1:7892');
        assert.equal(tsAuthHeader, 'Bearer ts-jev-official-secret-test-999999');
        assert.equal(tsSentBody.model, 'jev-latest');
        const tsSentState = tsSentBody.state as Readonly<Record<string, unknown>>;
        assert.equal(tsSentState.goal, '点击下一页按钮');
        const tsQuestions = tsSentBody.questions as {
          readonly next_action: {
            readonly type: string;
            readonly instructions: string;
            readonly criteria: Readonly<Record<string, string>>;
          };
        };
        assert.equal(tsQuestions.next_action.type, 'choice');
        assert.equal(typeof tsQuestions.next_action.instructions, 'string');
        const criteriaKeys = Object.keys(tsQuestions.next_action.criteria);
        assert.deepEqual(criteriaKeys, ['A', 'B', 'C', 'ESCALATE_S2', 'ESCALATE_HUMAN', 'DONE']);
        for (const keyName of criteriaKeys) {
          assert.equal(typeof tsQuestions.next_action.criteria[keyName], 'string');
          assert.equal((tsQuestions.next_action.criteria[keyName] ?? '').length > 0, true);
        }
        assert.equal(tsChoice.selectedKey, 'A');
        assert.equal(tsChoice.confidence, 0.99);
        assert.equal(tsChoice.probabilities?.A, 0.99);
        assert.equal(tsChoice.probabilities?.ESCALATE_HUMAN, 0.01);
        assert.equal(tsChoice.usage?.inputTokens, 442);
        assert.equal(tsChoice.usage?.outputTokens, 69);
        assert.equal(tsChoice.modelUsed, 'jev/jev-1.14.0');
        assert.equal(tsChoice.protocolUsed, 'typesafe-system-one');
        assert.equal(tsChoice.providerIdUsed, 'jev');
        assert.equal(tsChoice.proxyUsed, 'http://127.0.0.1:7892');

        //M 1f. TypeSafe 三大原语（Bool/noul + Choice + Score）单轮并发评估（经 pi-ai classify 与 NetProxy 7892）。
        let batchWireTypes: Record<string, string> = {};
        let batchImageHeader = '';
        const multiPrimitiveRes = await svc.classifyQuestions({
          providerId: 'jev',
          state: { pageTitle: 'API Reference', step: 2 },
          images: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
          questions: {
            goal_done: {
              type: 'bool',
              instructions: 'Determine whether the API reference section is visible.',
              criteria: { true: 'API reference visible', false: 'Not visible yet' },
            },
            next_action: {
              type: 'choice',
              instructions: 'Choose next action',
              criteria: { A: 'Click API Docs', ESCALATE_S2: 'Need S2', DONE: 'Already there' },
            },
            relevance_score: {
              type: 'score',
              instructions: 'Score relevance to goal',
              criteria: ['irrelevant', 'partial', 'exact match'],
            },
          },
          fetchImpl: async (_resource, init) => {
            batchImageHeader = readHeaderLower(init?.headers, 'typesafe-danger-zone-images');
            if (typeof init?.body === 'string') {
              const wirePayload = JSON.parse(init.body) as {
                readonly questions: Readonly<Record<string, { readonly type: string }>>;
              };
              batchWireTypes = {
                goal_done: wirePayload.questions.goal_done?.type ?? '',
                next_action: wirePayload.questions.next_action?.type ?? '',
                relevance_score: wirePayload.questions.relevance_score?.type ?? '',
              };
            }
            return new Response(
              JSON.stringify({
                model: 'jev-1.14.0',
                answers: {
                  goal_done: { type: 'noul', noul: 0.94 },
                  next_action: {
                    type: 'choice',
                    choice: 'DONE',
                    confidence: 0.95,
                    probabilities: { A: 0.03, ESCALATE_S2: 0.02, DONE: 0.95 },
                  },
                  relevance_score: { type: 'score', score: 1.92, confidence: 0.91 },
                },
                usage: { input_tokens: 310, output_tokens: 45 },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        });
        assert.equal(batchImageHeader, 'true');
        assert.equal(batchWireTypes.goal_done, 'noul');
        assert.equal(batchWireTypes.next_action, 'choice');
        assert.equal(batchWireTypes.relevance_score, 'score');
        assert.equal(multiPrimitiveRes.stopReason, 'stop');
        assert.equal(multiPrimitiveRes.modelUsed, 'jev/jev-1.14.0');
        assert.equal(multiPrimitiveRes.answers.goal_done?.type, 'bool');
        if (multiPrimitiveRes.answers.goal_done?.type === 'bool') {
          assert.equal(multiPrimitiveRes.answers.goal_done.probability, 0.94);
        }
        assert.equal(multiPrimitiveRes.answers.relevance_score?.type, 'score');

        //M 1g. pi-ai 原生 OpenAI Decisions（POST /v1/decisions）路由实测。
        let decUrl = '';
        let decProxy: unknown;
        const decChoice = await svc.choose({
          goal: '点击下一步',
          contextSummary: '向导第一页',
          options: baseOptions,
          providerId: 'openai_decisions',
          fetchImpl: async (resource, init) => {
            decUrl = extractRequestUrlString(resource);
            decProxy = (init as { readonly proxy?: unknown } | undefined)?.proxy;
            return new Response(
              JSON.stringify({
                answers: [
                  {
                    name: 'next_action',
                    type: 'choice',
                    choice: 'A',
                    confidence: 0.93,
                    probabilities: [
                      { value: 'A', probability: 0.93 },
                      { value: 'B', probability: 0.04 },
                      { value: 'C', probability: 0.01 },
                      { value: 'ESCALATE_S2', probability: 0.01 },
                      { value: 'ESCALATE_HUMAN', probability: 0.0 },
                      { value: 'DONE', probability: 0.01 },
                    ],
                  },
                ],
                usage: { input_tokens: 210, output_tokens: 18 },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        });
        assert.equal(decUrl, 'https://api.openai.com/v1/decisions');
        assert.equal(decProxy, 'http://127.0.0.1:7892');
        assert.equal(decChoice.selectedKey, 'A');
        assert.equal(decChoice.protocolUsed, 'openai-decisions');

        //M 1h. OpenAI 兼容回退协议实测（POST /v1/chat/completions + tools=[] + NetProxy 7892）。
        let oaiFetchedUrl = '';
        let oaiFetchedProxy: unknown;
        let oaiToolsEmpty = false;
        const oaiChoice = await svc.choose({
          goal: '选择滚动页面',
          contextSummary: '长文档页面',
          options: baseOptions,
          providerId: 'openrouter',
          fetchImpl: async (resource, init) => {
            oaiFetchedUrl = extractRequestUrlString(resource);
            oaiFetchedProxy = (init as { readonly proxy?: unknown } | undefined)?.proxy;
            let rawBodyText = '{}';
            if (typeof init?.body === 'string') {
              rawBodyText = init.body;
            }
            const reqPayload = JSON.parse(rawBodyText) as { tools?: unknown[] };
            oaiToolsEmpty = Array.isArray(reqPayload.tools) && reqPayload.tools.length === 0;
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        selectedKey: 'B',
                        confidence: 0.88,
                        reason: '经由 LA 代理调用兼容端点选中滚动',
                      }),
                    },
                  },
                ],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        });
        assert.equal(oaiFetchedUrl, 'https://openrouter.example/api/v1/chat/completions');
        assert.equal(oaiFetchedProxy, 'http://127.0.0.1:7892');
        assert.equal(oaiToolsEmpty, true);
        assert.equal(oaiChoice.selectedKey, 'B');
        assert.equal(oaiChoice.protocolUsed, 'openai-completions');
        assert.equal(oaiChoice.providerIdUsed, 'openrouter');

        //M 1i. 上游 HTTP 异常自动安全降级 ESCALATE_S2 (MODEL_ERROR)，绝不抛出或泄露密钥。
        const netErrChoice = await svc.choose({
          goal: '选择滚动页面',
          contextSummary: '长文档页面',
          options: baseOptions,
          providerId: 'jev',
          fetchImpl: async () => {
            return new Response('upstream bad gateway ts-jev-official-secret-test-999999 sk-leak-test-77777', {
              status: 502,
            });
          },
        });
        assert.equal(netErrChoice.selectedKey, 'ESCALATE_S2');
        assert.equal(netErrChoice.fallbackReason, 'MODEL_ERROR');
        assert.equal(netErrChoice.reason.includes('sk-leak-test-77777'), false);
      } finally {
        await jimu.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
    60_000,
  );

  void test.it(
    '2. Layer 2 AobbAtomicAdapter：白名单多实例/标签页紧凑快照、S0 五类人工门禁检测与 readonly 硬阻断',
    async () => {
      const adapter = new jevDecisionMod.AobbAtomicAdapter();
      const mock = createMockAobbTransport({
        instances: [
          { profileId: 'profile-us-west', name: '演示实例A', cdpPort: 19201, running: true },
          { profileId: 'profile-us-east', name: '常用B', cdpPort: 19202, running: true },
          { profileId: 'stopped_profile', name: '已停机配置', cdpPort: 0, running: false },
          { profileId: 'private_admin_profile', name: '未授权私密配置', cdpPort: 19299, running: true },
          { profileId: 'spoofed_profile_id', name: 'profile-us-west', cdpPort: 19298, running: true },
        ],
        pagesByProfile: {
          'profile-us-west': [
            {
              tabId: 'tab_1',
              title: '文档首页 Bearer sk-secret-tab-888888',
              url: 'https://docs.example.com/v1',
              active: true,
            },
            { tabId: 'tab_2', title: '发布日志', url: 'https://docs.example.com/changelog', active: false },
          ],
          'profile-us-east': [{ tabId: 'tab_9', title: '看板视图', url: 'https://board.example.com/view', active: true }],
          private_admin_profile: [
            { tabId: 'tab_secret', title: '私密后台', url: 'https://admin.internal/secret', active: true },
          ],
          spoofed_profile_id: [
            { tabId: 'tab_spoof', title: '伪装名称泄露页', url: 'https://spoof.internal/leak', active: true },
          ],
        },
        snapshots: [
          {
            pageId: 'tab_1',
            url: 'https://docs.example.com/v1',
            title: '文档首页',
            elements: [
              { ref: 'e1', tag: 'a', role: 'link', text: 'API 参考', href: '/api' },
              { ref: 'e2', tag: 'input', role: 'textbox', placeholder: '搜索文档' },
              { ref: 'e3', tag: 'button', role: 'button', text: '提交表单' },
            ],
          },
          {
            pageId: 'tab_c',
            url: 'https://shop.example.com/challenge',
            title: 'Verify you are human - Cloudflare',
            elements: [{ ref: 'cf1', tag: 'cf-turnstile', role: 'region', text: '滑动验证' }],
          },
          {
            pageId: 'tab_g',
            url: 'https://accounts.google.com/v3/signin/challenge/pwd',
            title: "Verify it's you - Google Account",
            elements: [{ ref: 'g1', tag: 'input', role: 'textbox', inputType: 'password', ariaLabel: '密码' }],
          },
          {
            pageId: 'tab_l',
            url: 'https://app.example.com/login',
            title: '系统登录',
            elements: [{ ref: 'l1', tag: 'input', role: 'textbox', inputType: 'password', ariaLabel: '密码' }],
          },
          {
            pageId: 'tab_p',
            url: 'https://billing.example.com/checkout',
            title: '订单收银台',
            elements: [{ ref: 'p1', tag: 'button', role: 'button', text: '立即支付（Stripe）' }],
          },
          {
            pageId: 'tab_d',
            url: 'https://console.example.com/danger',
            title: '危险操作区',
            elements: [{ ref: 'd1', tag: 'button', role: 'button', text: '永久删除账号' }],
          },
        ],
      });
      adapter.setTransport(mock.transport);

      //M 2a. 验证 listInstancesAndTabs 仅保留运行态且命中白名单的实例，严格屏蔽未授权与停机实例并脱敏密钥。
      const allowedProfiles = ['profile-us-west', 'profile-us-east', 'stopped_profile'];
      const instSnap = await adapter.listInstancesAndTabs({ allowedProfiles });
      assert.equal(instSnap.instances.length, 2);
      assert.equal(instSnap.instances.some((inst) => inst.profileId === 'private_admin_profile'), false);
      assert.equal(instSnap.instances.some((inst) => inst.profileId === 'spoofed_profile_id'), false);
      assert.equal(instSnap.instances.some((inst) => inst.profileId === 'stopped_profile'), false);
      assert.equal(instSnap.compactText.includes('spoof.internal'), false);
      assert.equal(instSnap.totalTabs, 3);
      assert.equal(instSnap.compactText.includes('sk-secret-tab-888888'), false);

      //M 2b. 未授权实例直接拒绝观测。
      await assert.rejects(
        () =>
          adapter.observeActivePage({
            profileId: 'private_admin_profile',
            allowedProfiles,
          }),
        (err: unknown) => err instanceof jevDecisionMod.AobbAdapterError && err.statusCode === 403,
      );

      //M 2c. 常规页面观测：正确生成 A/B/C + D(scroll) 选项，且写操作标注 mutating。
      const normalObs = await adapter.observeActivePage({
        profileId: 'profile-us-west',
        tabId: 'tab_1',
        allowedProfiles,
      });
      assert.equal(normalObs.humanGate, undefined);
      assert.equal(normalObs.options.length, 4);
      assert.equal(normalObs.options[0]?.key, 'A');
      assert.equal(normalObs.options[0]?.action, 'click');
      assert.equal(normalObs.options[0]?.riskLevel, 'safe');
      assert.equal(normalObs.options[1]?.key, 'B');
      assert.equal(normalObs.options[1]?.action, 'input');
      assert.equal(normalObs.options[1]?.riskLevel, 'mutating');
      assert.equal(normalObs.options[2]?.key, 'C');
      assert.equal(normalObs.options[2]?.riskLevel, 'mutating');
      assert.equal(normalObs.options[3]?.key, 'D');
      assert.equal(normalObs.options[3]?.action, 'scroll');

      //M 2d. S0 人工门禁检测：CAPTCHA / Google Reauth / 登录 / 支付 / 高危不可逆操作全部精准命中。
      const expectedGates: readonly jevDecisionMod.AobbHumanGateReason[] = [
        'captcha_verification',
        'google_reauth',
        'login_authentication',
        'payment_checkout',
        'high_risk_irreversible_action',
      ];
      for (const expectedGate of expectedGates) {
        const gateObs = await adapter.observeActivePage({
          profileId: 'profile-us-west',
          allowedProfiles,
        });
        assert.equal(gateObs.humanGate?.gateReason, expectedGate);
      }

      //M 2e. readonly 模式硬拦截 input 与 mutating/sensitive 动作（零底层 act 调用），放行安全只读动作。
      const blockedInput = await adapter.executeAtomicAction({
        profileId: 'profile-us-west',
        tabId: 'tab_1',
        mode: 'readonly',
        allowedProfiles,
        option: normalObs.options[1],
        inputValue: 'test query',
      });
      assert.equal(blockedInput.ok, false);
      assert.equal(blockedInput.executed, false);
      assert.equal(blockedInput.blocked, true);
      assert.equal(blockedInput.blockReason, 'READONLY_MUTATION_BLOCKED');

      const blockedSubmit = await adapter.executeAtomicAction({
        profileId: 'profile-us-west',
        tabId: 'tab_1',
        mode: 'readonly',
        allowedProfiles,
        option: normalObs.options[2],
      });
      assert.equal(blockedSubmit.blocked, true);
      assert.equal(blockedSubmit.blockReason, 'READONLY_MUTATION_BLOCKED');
      assert.equal(mock.recordedActs.length, 0);

      //M 验证安全点击、滚动、切标签与合法导航在 readonly 下正常执行。
      const safeClick = await adapter.executeAtomicAction({
        profileId: 'profile-us-west',
        tabId: 'tab_1',
        mode: 'readonly',
        allowedProfiles,
        option: normalObs.options[0],
      });
      assert.equal(safeClick.ok, true);
      assert.equal(safeClick.blocked, false);

      const safeSwitch = await adapter.executeAtomicAction({
        profileId: 'profile-us-west',
        tabId: 'tab_1',
        mode: 'readonly',
        allowedProfiles,
        option: {
          key: 'S',
          action: 'switch_tab',
          label: '切至 tab_2',
          riskLevel: 'safe',
          targetTabId: 'tab_2',
        },
      });
      assert.equal(safeSwitch.ok, true);
      assert.equal(safeSwitch.tabId, 'tab_2');
      assert.equal(mock.recordedActivates.length, 1);

      const unsafeNav = await adapter.executeAtomicAction({
        profileId: 'profile-us-west',
        tabId: 'tab_2',
        mode: 'readonly',
        allowedProfiles,
        option: {
          key: 'N',
          action: 'navigate',
          label: '导航到云元数据',
          riskLevel: 'safe',
          targetUrl: 'http://169.254.169.254/latest/meta-data',
        },
      });
      assert.equal(unsafeNav.blocked, true);
      assert.equal(unsafeNav.blockReason, 'UNSAFE_NAVIGATION_URL');
    },
    60_000,
  );

  void test.it(
    '3. Layer 3 DualLoopOrchestrator：多步 DONE、中途 ESCALATE_S2、S0 ESCALATE_HUMAN 秒停及 maxSteps 上限',
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v08044-layer3-');
      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildJevTestYaml({
          includeJevProvider: true,
          plugins: ['jev-decision'],
        }),
        startHttp: false,
      });

      try {
        const svc = jimu.ctx.jevDecision;
        const allowedProfiles = ['profile-us-west'];

        //M 3a. 多步内环成功达成 DONE（click -> click -> DONE）。
        const doneMock = createMockAobbTransport({
          instances: [{ profileId: 'profile-us-west', name: '演示实例A', cdpPort: 19201, running: true }],
          pagesByProfile: {
            'profile-us-west': [{ tabId: 'tab_1', title: '首页', url: 'https://docs.example.com/', active: true }],
          },
          snapshots: [
            {
              pageId: 'tab_1',
              url: 'https://docs.example.com/',
              title: '首页',
              elements: [{ ref: 'e_docs', tag: 'a', role: 'link', text: '进入指南' }],
            },
            {
              pageId: 'tab_1',
              url: 'https://docs.example.com/guide',
              title: '使用指南',
              elements: [{ ref: 'e_api', tag: 'a', role: 'link', text: '查看 API' }],
            },
            {
              pageId: 'tab_1',
              url: 'https://docs.example.com/guide/api',
              title: 'API 文档',
              elements: [{ ref: 'e_ver', tag: 'button', role: 'button', text: 'v0.8 参考' }],
            },
          ],
        });
        svc.setAobbTransport(doneMock.transport);

        let doneStepIdx = 0;
        const doneResult = await svc.runBrowserLoop({
          goal: '进入 API 文档页',
          mode: 'readonly',
          allowedProfiles,
          maxSteps: 6,
          choiceRunner: () => {
            doneStepIdx += 1;
            if (doneStepIdx <= 2) {
              return { selectedKey: 'A', confidence: 0.92, reason: `第 ${String(doneStepIdx)} 步点击目标链接` };
            }
            return { selectedKey: 'DONE', confidence: 0.96, reason: '已抵达 API 文档页，子目标达成' };
          },
        });
        assert.equal(doneResult.status, 'done');
        assert.equal(doneResult.escalatesToS2, false);
        assert.equal(doneResult.requiresHuman, false);
        assert.equal(doneResult.stepsExecuted, 2);
        assert.equal(doneResult.trace.length, 2);
        assert.equal(doneResult.finalObservation?.url, 'https://docs.example.com/guide/api');

        //M 3b. 中途 ESCALATE_S2 交接：第 1 步点击后，第 2 步低置信度自动升级，携带轨迹与末帧快照交回外环慢模型。
        const s2Mock = createMockAobbTransport({
          instances: [{ profileId: 'profile-us-west', name: '演示实例A', cdpPort: 19201, running: true }],
          pagesByProfile: {
            'profile-us-west': [{ tabId: 'tab_1', title: '目录', url: 'https://docs.example.com/toc', active: true }],
          },
          snapshots: [
            {
              pageId: 'tab_1',
              url: 'https://docs.example.com/toc',
              title: '目录',
              elements: [{ ref: 'e1', tag: 'a', role: 'link', text: '架构说明' }],
            },
            {
              pageId: 'tab_1',
              url: 'https://docs.example.com/arch',
              title: '架构说明',
              elements: [{ ref: 'e2', tag: 'button', role: 'button', text: '未知参数 A' }],
            },
          ],
        });
        svc.setAobbTransport(s2Mock.transport);

        let s2StepIdx = 0;
        const s2Result = await svc.runBrowserLoop({
          goal: '核对复杂费用逻辑',
          mode: 'readonly',
          allowedProfiles,
          choiceRunner: () => {
            s2StepIdx += 1;
            if (s2StepIdx === 1) return { selectedKey: 'A', confidence: 0.9, reason: '先打开架构说明页' };

            return { selectedKey: 'A', confidence: 0.45, reason: '页面分支信息不足以确定选择' };
          },
        });
        assert.equal(s2Result.status, 'escalate_s2');
        assert.equal(s2Result.escalatesToS2, true);
        assert.equal(s2Result.fallbackReason, 'LOW_CONFIDENCE');
        assert.equal(s2Result.stepsExecuted, 1);
        assert.equal(s2Result.trace.length, 1);
        assert.equal(s2Result.finalObservation?.url, 'https://docs.example.com/arch');

        //M 3c. S0 门禁中途秒停：第 1 步点完后第 2 步跳到 Google Reauth 页，零 LLM 调用立即返回 escalate_human。
        const gateMock = createMockAobbTransport({
          instances: [{ profileId: 'profile-us-west', name: '演示实例A', cdpPort: 19201, running: true }],
          pagesByProfile: {
            'profile-us-west': [{ tabId: 'tab_1', title: '控制台', url: 'https://app.example.com/', active: true }],
          },
          snapshots: [
            {
              pageId: 'tab_1',
              url: 'https://app.example.com/',
              title: '控制台',
              elements: [{ ref: 'e1', tag: 'a', role: 'link', text: '进入设置' }],
            },
            {
              pageId: 'tab_1',
              url: 'https://accounts.google.com/v3/signin/reauth',
              title: "Verify it's you",
              elements: [{ ref: 'pwd', tag: 'input', role: 'textbox', inputType: 'password', ariaLabel: 'Password' }],
            },
          ],
        });
        svc.setAobbTransport(gateMock.transport);

        let choiceModelCalls = 0;
        const humanStopResult = await svc.runBrowserLoop({
          goal: '查看安全设置',
          mode: 'readonly',
          allowedProfiles,
          choiceRunner: () => {
            choiceModelCalls += 1;
            return { selectedKey: 'A', confidence: 0.92, reason: '点击进入设置' };
          },
        });
        assert.equal(humanStopResult.status, 'escalate_human');
        assert.equal(humanStopResult.requiresHuman, true);
        assert.equal(humanStopResult.humanGate?.gateReason, 'google_reauth');
        assert.equal(choiceModelCalls, 1);
        assert.equal(humanStopResult.stepsExecuted, 1);

        //M 3d. maxSteps 上限控制：连续滚动达 3 步上限后自动退出并交回外环慢模型。
        const capMock = createMockAobbTransport({
          instances: [{ profileId: 'profile-us-west', name: '演示实例A', cdpPort: 19201, running: true }],
          pagesByProfile: {
            'profile-us-west': [{ tabId: 'tab_1', title: '长文章', url: 'https://docs.example.com/long', active: true }],
          },
          snapshots: [
            {
              pageId: 'tab_1',
              url: 'https://docs.example.com/long',
              title: '长文章',
              elements: [{ ref: 'e1', tag: 'a', role: 'link', text: '章节1' }],
            },
          ],
        });
        svc.setAobbTransport(capMock.transport);

        const cappedResult = await svc.runBrowserLoop({
          goal: '一直向下浏览',
          mode: 'readonly',
          allowedProfiles,
          maxSteps: 3,
          choiceRunner: () => ({ selectedKey: 'B', confidence: 0.9, reason: '继续向下滚动一屏' }),
        });
        assert.equal(cappedResult.status, 'max_steps_reached');
        assert.equal(cappedResult.escalatesToS2, true);
        assert.equal(cappedResult.stepsExecuted, 3);
        assert.equal(cappedResult.trace.length, 3);
        assert.equal(cappedResult.maxSteps, 3);
      } finally {
        await jimu.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
    60_000,
  );

  void test.it(
    '4. 插件索引兼容性、aobb_fast_loop 工具隔离与 HTTP 接口 SEC-01 鉴权矩阵',
    async () => {
      //M 4a. 保持 CANONICAL_PLUGINS 精确 12 项不变，同时 getPlugin("jev-decision") 可正常解析。
      assert.equal(pluginsIndex.listBuiltinPlugins().length, 12);
      assert.equal(pluginsIndex.getPlugin('jev-decision')?.name, 'jev-decision');

      const tmpDir = testTmp.createTestTempDir('jimu-v08044-http-auth-');
      const adminToken = 'boss-admin-jev-token-2026';
      const workerToken = 'worker-relay-jev-token-2026';

      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildJevTestYaml({
          adminToken,
          workerToken,
          includeJevProvider: true,
          plugins: ['db', 'auth', 'jev-decision'],
        }),
        startHttp: true,
      });

      try {
        const fastify = jimu.server?.getFastify();
        assert.notEqual(fastify, undefined);
        if (fastify === undefined) return;

        //M 4b. 验证 aobb_fast_loop 工具仅对 front/work/background 可见，严禁对 guest 暴露。
        assert.equal(jimu.ctx.tools.listForKind('front').some((t) => t.name === 'aobb_fast_loop'), true);
        assert.equal(jimu.ctx.tools.listForKind('work').some((t) => t.name === 'aobb_fast_loop'), true);
        assert.equal(jimu.ctx.tools.listForKind('background').some((t) => t.name === 'aobb_fast_loop'), true);
        assert.equal(jimu.ctx.tools.listForKind('guest').some((t) => t.name === 'aobb_fast_loop'), false);

        //M 4c. 注入离线回调与传输桩，验证 /api/jev/choose 与 /api/jev/browser-loop 的 SEC-01 全角色鉴权。
        jimu.ctx.jevDecision.setChoiceRunner(() => ({
          selectedKey: 'DONE',
          confidence: 0.95,
          reason: '测试态确认完成',
        }));
        const mock = createMockAobbTransport({
          instances: [{ profileId: 'profile-us-west', name: '演示实例A', cdpPort: 19201, running: true }],
          pagesByProfile: {
            'profile-us-west': [{ tabId: 'tab_1', title: '首页', url: 'https://docs.example.com/', active: true }],
          },
          snapshots: [
            {
              pageId: 'tab_1',
              url: 'https://docs.example.com/',
              title: '首页',
              elements: [{ ref: 'e1', tag: 'a', role: 'link', text: '文档' }],
            },
          ],
        });
        jimu.ctx.jevDecision.setAobbTransport(mock.transport);

        await jimu.ctx.auth.createUser({
          username: 'jev_guest',
          password: 'guest_password_123',
          role: 'guest',
        });
        await jimu.ctx.auth.createUser({
          username: 'jev_member',
          password: 'member_password_123',
          role: 'member',
        });
        await jimu.ctx.auth.createUser({
          username: 'jev_boss',
          password: 'boss_password_123',
          role: 'boss_admin',
        });
        const guestLogin = await jimu.ctx.auth.login({ username: 'jev_guest', password: 'guest_password_123' });
        const memberLogin = await jimu.ctx.auth.login({ username: 'jev_member', password: 'member_password_123' });
        const bossLogin = await jimu.ctx.auth.login({ username: 'jev_boss', password: 'boss_password_123' });

        const choosePayload: Record<string, unknown> = {
          goal: '选择最佳动作',
          contextSummary: '测试背景',
          options: [{ key: 'A', action: 'click', label: '点击链接' }],
        };
        const loopPayload: Record<string, unknown> = {
          goal: '读取当前页面',
          mode: 'readonly',
          allowedProfiles: ['profile-us-west'],
        };

        const routeChecks: ReadonlyArray<{ readonly url: string; readonly payload: Record<string, unknown> }> = [
          { url: '/api/jev/choose', payload: choosePayload },
          { url: '/api/jev/browser-loop', payload: loopPayload },
        ];

        for (const checkItem of routeChecks) {
          //M 远端未鉴权（含伪造 X-Forwarded-For）-> 401 SEC-01。
          const anonRes = await postInjectedJson({
            fastify,
            url: checkItem.url,
            remoteAddress: '198.51.100.88',
            headers: { 'x-forwarded-for': '127.0.0.1' },
            payload: checkItem.payload,
          });
          assert.equal(anonRes.statusCode, 401);
          assert.equal(anonRes.json.code, 'SEC-01');

          //M guest / member / worker_relay -> 403 SEC-01（仅 boss_admin 放行）。
          const guestRes = await postInjectedJson({
            fastify,
            url: checkItem.url,
            remoteAddress: '198.51.100.88',
            headers: { authorization: `Bearer ${guestLogin.token}` },
            payload: checkItem.payload,
          });
          assert.equal(guestRes.statusCode, 403);

          const memberRes = await postInjectedJson({
            fastify,
            url: checkItem.url,
            remoteAddress: '198.51.100.88',
            headers: { authorization: `Bearer ${memberLogin.token}` },
            payload: checkItem.payload,
          });
          assert.equal(memberRes.statusCode, 403);

          const workerRes = await postInjectedJson({
            fastify,
            url: checkItem.url,
            remoteAddress: '198.51.100.88',
            headers: { authorization: `Bearer ${workerToken}` },
            payload: checkItem.payload,
          });
          assert.equal(workerRes.statusCode, 403);

          //M boss_admin 账号令牌与固定管理员主令牌 -> 200。
          const bossAccountRes = await postInjectedJson({
            fastify,
            url: checkItem.url,
            remoteAddress: '198.51.100.88',
            headers: { authorization: `Bearer ${bossLogin.token}` },
            payload: checkItem.payload,
          });
          assert.equal(bossAccountRes.statusCode, 200);
          assert.equal(bossAccountRes.json.ok, true);

          const adminTokenRes = await postInjectedJson({
            fastify,
            url: checkItem.url,
            remoteAddress: '198.51.100.88',
            headers: { authorization: `Bearer ${adminToken}` },
            payload: checkItem.payload,
          });
          assert.equal(adminTokenRes.statusCode, 200);
        }

        //M 4d. 验证零 sessions 表创建，严格保持无状态执行。
        assert.equal(jimu.ctx.sessions.list().length, 0);

        //M 4e. A-P0-01 回归：未配置插件级 allowedProfiles 时，aobb_fast_loop 工具路径必须 fail-closed 拒绝（403）。
        const unconfiguredToolSession = jimu.ctx.sessions.create({ kind: 'front' });
        unconfiguredToolSession.row.state = 'running';
        const failClosedToolRes = await jimu.ctx.tools.execute(
          {
            id: 'call_ap001_failclosed',
            name: 'aobb_fast_loop',
            arguments: {
              goal: '尝试绕过空白名单读取实例',
              allowedProfiles: ['profile-us-west'],
            },
          },
          unconfiguredToolSession,
          new AbortController().signal,
        );
        assert.equal(failClosedToolRes.isError, true);
        assert.equal(failClosedToolRes.text.includes('PROFILE_ALLOWLIST_REQUIRED'), true);
      } finally {
        await jimu.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
    60_000,
  );

  void test.it(
    '5. Wave 1 安全加固：defaultAllowedProfiles 硬上限交集、aobb_fast_loop 降权锁定与 readonly 紧缩分类',
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v08044-wave1-hardening-');
      const adminToken = 'boss-admin-wave1-token-2026';
      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildJevTestYaml({
          adminToken,
          includeJevProvider: true,
          plugins: [
            'db',
            'auth',
            {
              name: 'jev-decision',
              config: {
                allowedProfiles: ['profile-us-west'],
              },
            },
          ],
        }),
        startHttp: true,
      });

      try {
        const svc = jimu.ctx.jevDecision;
        const fastify = jimu.server?.getFastify();
        assert.notEqual(fastify, undefined);
        if (fastify === undefined) return;

        //M 5a. 工具 schema 的 minConfidence 下限已收紧至 0.72。
        const frontTool = jimu.ctx.tools.listForKind('front').find((t) => t.name === 'aobb_fast_loop');
        assert.notEqual(frontTool, undefined);
        const toolSchema = frontTool?.parameters as
          | { readonly properties?: Record<string, { readonly minimum?: number }> }
          | undefined;
        assert.equal(toolSchema?.properties?.minConfidence?.minimum, 0.72);

        const mock = createMockAobbTransport({
          instances: [
            { profileId: 'profile-us-west', name: '授权实例', cdpPort: 19201, running: true },
            { profileId: 'profile-admin-secret', name: '越权私密实例', cdpPort: 19299, running: true },
          ],
          pagesByProfile: {
            'profile-us-west': [{ tabId: 'tab_1', title: '工作区', url: 'https://docs.example.com/', active: true }],
            'profile-admin-secret': [
              { tabId: 'tab_s', title: '私密', url: 'https://secret.example.com/', active: true },
            ],
          },
          snapshots: [
            {
              pageId: 'tab_1',
              url: 'https://docs.example.com/',
              title: '工作区',
              elements: [
                { ref: 'e_btn', tag: 'button', role: 'button', text: 'Continue' },
                { ref: 'e_link', tag: 'a', role: 'link', text: '文档指南', href: '/guide' },
              ],
            },
          ],
        });
        svc.setAobbTransport(mock.transport);

        //M 5b. defaultAllowedProfiles 作为硬上限：交集为空必须 403，且混合提交越权 profileId 同样 403。
        const emptyIntersectRes = await postInjectedJson({
          fastify,
          url: '/api/jev/browser-loop',
          remoteAddress: '127.0.0.1',
          headers: { authorization: `Bearer ${adminToken}` },
          payload: {
            goal: '尝试越权访问私密实例',
            mode: 'readonly',
            allowedProfiles: ['profile-admin-secret'],
          },
        });
        assert.equal(emptyIntersectRes.statusCode, 403);
        assert.equal(emptyIntersectRes.json.code, 'PROFILE_NOT_ALLOWED');

        const widenProfileIdRes = await postInjectedJson({
          fastify,
          url: '/api/jev/browser-loop',
          remoteAddress: '127.0.0.1',
          headers: { authorization: `Bearer ${adminToken}` },
          payload: {
            goal: '混合列表夹带越权 profileId',
            mode: 'readonly',
            allowedProfiles: ['profile-us-west', 'profile-admin-secret'],
            profileId: 'profile-admin-secret',
          },
        });
        assert.equal(widenProfileIdRes.statusCode, 403);
        assert.equal(widenProfileIdRes.json.code, 'PROFILE_NOT_ALLOWED');

        svc.setChoiceRunner(() => ({
          selectedKey: 'DONE',
          confidence: 0.95,
          reason: '验证交集后仅操作授权实例',
        }));
        const narrowedRes = await postInjectedJson({
          fastify,
          url: '/api/jev/browser-loop',
          remoteAddress: '127.0.0.1',
          headers: { authorization: `Bearer ${adminToken}` },
          payload: {
            goal: '混合列表裁切为交集',
            mode: 'readonly',
            allowedProfiles: ['profile-us-west', 'profile-admin-secret'],
          },
        });
        assert.equal(narrowedRes.statusCode, 200);
        assert.equal(narrowedRes.json.profileId, 'profile-us-west');

        //M 5c. LLM 工具调用（aobb_fast_loop）：越权 profile 拒绝；minConfidence=0 钳制 >=0.72；mode=interactive 强制降 readonly。
        const session = jimu.ctx.sessions.create({ kind: 'front' });
        session.row.state = 'running';

        const toolForbidden = await jimu.ctx.tools.execute(
          {
            id: 'call_w1_forbid',
            name: 'aobb_fast_loop',
            arguments: {
              goal: '越权读取私密实例',
              allowedProfiles: ['profile-admin-secret'],
            },
          },
          session,
          new AbortController().signal,
        );
        assert.equal(toolForbidden.isError, true);

        svc.setChoiceRunner(() => ({
          selectedKey: 'A',
          confidence: 0.65,
          reason: '注入诱导低置信度点击',
        }));
        const toolLowConf = await jimu.ctx.tools.execute(
          {
            id: 'call_w1_lowconf',
            name: 'aobb_fast_loop',
            arguments: {
              goal: '尝试把 minConfidence 压到 0',
              mode: 'interactive',
              minConfidence: 0,
              allowedProfiles: ['profile-us-west'],
            },
          },
          session,
          new AbortController().signal,
        );
        assert.equal(toolLowConf.isError, false);
        const lowConfParsed = JSON.parse(toolLowConf.text) as {
          readonly ok: boolean;
          readonly result: jevDecisionMod.DualLoopBrowserTaskResult;
        };
        assert.equal(lowConfParsed.result.status, 'escalate_s2');
        assert.equal(lowConfParsed.result.fallbackReason, 'LOW_CONFIDENCE');
        assert.equal(mock.recordedActs.length, 0);

        svc.setChoiceRunner(() => ({
          selectedKey: 'A',
          confidence: 0.96,
          reason: '尝试点击 Continue 按钮',
        }));
        const toolForcedReadonly = await jimu.ctx.tools.execute(
          {
            id: 'call_w1_readonly',
            name: 'aobb_fast_loop',
            arguments: {
              goal: '工具声明 interactive 但未开启 allowToolInteractive',
              mode: 'interactive',
              minConfidence: 0,
              allowedProfiles: ['profile-us-west'],
            },
          },
          session,
          new AbortController().signal,
        );
        assert.equal(toolForcedReadonly.isError, false);
        const forcedRoParsed = JSON.parse(toolForcedReadonly.text) as {
          readonly result: jevDecisionMod.DualLoopBrowserTaskResult;
        };
        assert.equal(forcedRoParsed.result.status, 'escalate_s2');
        assert.equal(forcedRoParsed.result.trace[0]?.blocked, true);
        assert.equal(mock.recordedActs.length, 0);
      } finally {
        await jimu.close();
        testTmp.removeTestTempDir(tmpDir);
      }

      //M 5d. 验证插件显式配置 allowToolInteractive=true 时允许工具进入 interactive，但 minConfidence 仍钳制 >= 0.72。
      const tmpInteractiveDir = testTmp.createTestTempDir('jimu-v08044-wave1-interactive-');
      const interactiveApp = await mainMod.createApp({
        dataDir: tmpInteractiveDir,
        configYaml: buildJevTestYaml({
          includeJevProvider: true,
          plugins: [
            {
              name: 'jev-decision',
              config: {
                allowedProfiles: ['profile-us-west'],
                allowToolInteractive: true,
              },
            },
          ],
        }),
        startHttp: false,
      });
      try {
        const interactiveMock = createMockAobbTransport({
          instances: [{ profileId: 'profile-us-west', name: '授权实例', cdpPort: 19201, running: true }],
          pagesByProfile: {
            'profile-us-west': [{ tabId: 'tab_1', title: '操作页', url: 'https://docs.example.com/', active: true }],
          },
          snapshots: [
            {
              pageId: 'tab_1',
              url: 'https://docs.example.com/',
              title: '操作页',
              elements: [{ ref: 'e_btn', tag: 'button', role: 'button', text: 'Continue' }],
            },
          ],
        });
        interactiveApp.ctx.jevDecision.setAobbTransport(interactiveMock.transport);
        let stepCounter = 0;
        interactiveApp.ctx.jevDecision.setChoiceRunner(() => {
          stepCounter += 1;
          if (stepCounter === 1) return { selectedKey: 'A', confidence: 0.9, reason: '执行按钮' };

          return { selectedKey: 'DONE', confidence: 0.95, reason: '完成' };
        });
        const interSession = interactiveApp.ctx.sessions.create({ kind: 'front' });
        interSession.row.state = 'running';
        const interRes = await interactiveApp.ctx.tools.execute(
          {
            id: 'call_w1_allow_inter',
            name: 'aobb_fast_loop',
            arguments: {
              goal: '允许工具 interactive 后点击 Continue',
              mode: 'interactive',
              minConfidence: 0.1,
              allowedProfiles: ['profile-us-west'],
            },
          },
          interSession,
          new AbortController().signal,
        );
        assert.equal(interRes.isError, false);
        assert.equal(interactiveMock.recordedActs.length, 1);
      } finally {
        await interactiveApp.close();
        testTmp.removeTestTempDir(tmpInteractiveDir);
      }

      //M 5e. 验证 AobbAtomicAdapter 收紧后的 readonly 风险分类：button/动作词/危险 href 全部 mutating 拦截，纯读导航/分页/tab 为 safe。
      const adapter = new jevDecisionMod.AobbAtomicAdapter();
      const riskMock = createMockAobbTransport({
        instances: [{ profileId: 'profile-us-west', name: '测试', cdpPort: 19201, running: true }],
        pagesByProfile: {
          'profile-us-west': [{ tabId: 'tab_1', title: '测试页', url: 'https://app.example.com/', active: true }],
        },
        snapshots: [
          {
            pageId: 'tab_1',
            url: 'https://app.example.com/',
            title: '测试页',
            elements: [
              { ref: 'e_sub', tag: 'button', role: 'button', inputType: 'submit', text: 'Submit' },
              { ref: 'e_cont', tag: 'button', role: 'button', text: 'Continue' },
              { ref: 'e_acc', tag: 'button', role: 'button', text: 'Accept' },
              { ref: 'e_app', tag: 'button', role: 'button', text: 'Approve' },
              { ref: 'e_mrg', tag: 'button', role: 'button', text: 'Merge' },
              { ref: 'e_cfm', tag: 'button', role: 'button', text: 'Confirm' },
              { ref: 'e_buy', tag: 'button', role: 'button', text: 'Buy' },
              { ref: 'e_del', tag: 'button', role: 'button', text: 'Delete' },
              { ref: 'e_rem', tag: 'button', role: 'button', text: 'Remove' },
              { ref: 'e_grt', tag: 'button', role: 'button', text: 'Grant' },
              { ref: 'e_ico', tag: 'button', role: 'button', text: '' },
              { ref: 'e_href_del', tag: 'a', role: 'link', text: 'OK', href: '/settings/account/delete?confirm=1' },
              { ref: 'e_href_js', tag: 'a', role: 'link', text: 'View details', href: 'javascript:void(0)' },
              { ref: 'e_safe_nav', tag: 'a', role: 'link', text: '阅读 API 文档', href: '/docs/api' },
              { ref: 'e_safe_page', tag: 'button', role: 'button', text: '下一页' },
              { ref: 'e_safe_tab', tag: 'div', role: 'tab', text: '运行概览' },
            ],
          },
        ],
      });
      adapter.setTransport(riskMock.transport);

      const obs = await adapter.observeActivePage({
        profileId: 'profile-us-west',
        tabId: 'tab_1',
        maxOptions: 20,
        allowedProfiles: ['profile-us-west'],
      });

      const byRef = new Map(obs.options.map((opt) => [opt.targetRef, opt]));
      for (const mutRef of [
        'e_sub',
        'e_cont',
        'e_acc',
        'e_app',
        'e_mrg',
        'e_cfm',
        'e_buy',
        'e_del',
        'e_rem',
        'e_grt',
        'e_ico',
        'e_href_del',
        'e_href_js',
      ]) {
        const opt = byRef.get(mutRef);
        assert.notEqual(opt, undefined, `missing option for ${mutRef}`);
        assert.notEqual(opt?.riskLevel, 'safe', `${mutRef} must NOT be safe in readonly`);
        if (opt !== undefined) {
          const execRes = await adapter.executeAtomicAction({
            profileId: 'profile-us-west',
            tabId: 'tab_1',
            mode: 'readonly',
            allowedProfiles: ['profile-us-west'],
            option: opt,
          });
          assert.equal(execRes.blocked, true, `${mutRef} must be blocked in readonly`);
        }
      }

      for (const safeRef of ['e_safe_nav', 'e_safe_page', 'e_safe_tab']) {
        const opt = byRef.get(safeRef);
        assert.notEqual(opt, undefined, `missing safe option for ${safeRef}`);
        assert.equal(opt?.riskLevel, 'safe', `${safeRef} should remain safe`);
        if (opt !== undefined) {
          const execRes = await adapter.executeAtomicAction({
            profileId: 'profile-us-west',
            tabId: 'tab_1',
            mode: 'readonly',
            allowedProfiles: ['profile-us-west'],
            option: opt,
          });
          assert.equal(execRes.blocked, false, `${safeRef} must execute in readonly`);
        }
      }
    },
    60_000,
  );
});
