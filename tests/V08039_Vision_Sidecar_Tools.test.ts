/**
 * JimuBots v0.8.039 Track A 本机回环视觉 Sidecar（vision-rs v0.2.0）工具接入与状态探测测试：
 * 1. 严格回环白名单校验：拒绝非回环地址（192.168.1.1 / example.com / 169.254.169.254 / 0.0.0.0 / 127.0.0.2）、
 *    非 http: 协议（file:// / https://）、运维端口段、内嵌账密及查询串，支持 programs/环境变量覆盖；
 * 2. 离线端口优雅降级：Sidecar 未启动时返回结构化 `{ available: false, reason: 'offline' }`，绝不抛未捕获异常；
 * 3. Mock Sidecar（node:http 监听 127.0.0.1:0）全链路联调 `GET /api/vision/status`、`registerFrame`、`vision_health`、
 *    `vision_find_color`、`vision_find_multi_color`、`vision_color_ratio`、`vision_find_template`；
 * 4. SEC-03 安全边界：路径穿越（`../secret.png`）、绝对路径、符号链接逃逸与未绑定工作区调用文件匹配被严格拒绝；
 * 5. 鉴权边界：`GET /api/vision/status` 仅允许 `boss_admin` / `member`，匿名 401，`guest` / `worker_relay` 403。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as path from 'node:path';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import * as visionMod from '../src/plugins/runtime-tools/VisionClient.ts';
import * as security from '../src/utils/Security.ts';
import * as testTmp from './TestTmp.ts';

/** 合法最小 PNG 字节样本（1x1 像素）。 */
const SAMPLE_PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489',
  'hex',
);

/** 合法最小模板 PNG 字节样本。 */
const SAMPLE_TEMPLATE_PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d494844520000000200000002080600000072b60d24',
  'hex',
);

/** 记录 Mock Sidecar 收到的 HTTP 请求摘要。 */
interface RecordedSidecarRequest {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

/** 本地 Mock vision-rs Sidecar 服务控制柄。 */
interface MockVisionSidecarHandle {
  readonly port: number;
  readonly baseUrl: string;
  readonly requests: RecordedSidecarRequest[];
  readonly frames: Set<string>;
  close(): Promise<void>;
}

/** 读取入站 HTTP 请求体 UTF-8 文本。 */
async function readRequestBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    if (Buffer.isBuffer(chunk)) {
      chunks.push(chunk);
      continue;
    }
    chunks.push(Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** 启动严格对齐 AOBB_SIDECAR_PROTOCOL.md 的本地 Mock vision-rs HTTP 服务（绑定 127.0.0.1:0）。 */
async function startMockVisionSidecar(): Promise<MockVisionSidecarHandle> {
  const requests: RecordedSidecarRequest[] = [];
  const frames = new Set<string>();
  let frameSeq = 0;

  const server = http.createServer((req, res) => {
    void (async () => {
      const reqMethod = req.method ?? 'GET';
      const reqUrl = req.url ?? '/';
      let parsedBody: unknown = undefined;
      if (reqMethod === 'POST') {
        const rawText = await readRequestBody(req);
        try {
          parsedBody = JSON.parse(rawText);
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, code: 4000, error: 'JSON 解析失败' }));
          return;
        }
      }

      requests.push({ method: reqMethod, path: reqUrl, body: parsedBody });

      if (reqMethod === 'GET' && reqUrl === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            version: '0.2.0',
            engine: 'vision-rs',
            cachedFrames: frames.size,
          }),
        );
        return;
      }

      if (reqMethod === 'POST' && reqUrl === '/v1/frames') {
        const bodyObj = (parsedBody ?? {}) as Record<string, unknown>;
        if (typeof bodyObj.data !== 'string' && typeof bodyObj.path !== 'string') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, code: 4000, error: '缺少源图字段' }));
          return;
        }
        frameSeq += 1;
        const frameId = `mock-frame-${String(frameSeq)}`;
        frames.add(frameId);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            frame_id: frameId,
            width: 320,
            height: 200,
            created_ms: Date.now(),
            cachedFrames: frames.size,
            elapsed_ms: 1.8,
          }),
        );
        return;
      }

      const bodyRec = (parsedBody ?? {}) as Record<string, unknown>;
      let usedFrameId = '';
      if (typeof bodyRec.frame_id === 'string') {
        usedFrameId = bodyRec.frame_id;
      }
      if (usedFrameId.length > 0 && !frames.has(usedFrameId)) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 4100, error: '帧不存在或已淘汰' }));
        return;
      }
      const cacheHit = usedFrameId.length > 0;

      if (reqMethod === 'POST' && reqUrl === '/v1/find-color') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            command: 'find-color',
            matches: [{ x: 100, y: 60, rgb: [255, 34, 0], score: 1.0 }],
            count: 1,
            cache_hit: cacheHit,
            elapsed_ms: 0.25,
          }),
        );
        return;
      }

      if (reqMethod === 'POST' && reqUrl === '/v1/find-multi-color') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            command: 'find-multi-color',
            matches: [{ x: 112, y: 68, matched_offsets: 2, total_offsets: 2, score: 0.98 }],
            count: 1,
            cache_hit: cacheHit,
            elapsed_ms: 0.42,
          }),
        );
        return;
      }

      if (reqMethod === 'POST' && reqUrl === '/v1/color-ratio') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            command: 'color-ratio',
            matched_pixels: 25,
            total_pixels: 100,
            ratio: 0.25,
            cache_hit: cacheHit,
            elapsed_ms: 0.12,
          }),
        );
        return;
      }

      if (reqMethod === 'POST' && (reqUrl === '/v1/find-template' || reqUrl === '/v1/find-image')) {
        if (typeof bodyRec.template_data !== 'string' && typeof bodyRec.template !== 'string') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, code: 4000, error: '缺少模板来源' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            command: 'find-image',
            matches: [{ x: 92, y: 52, width: 40, height: 20, matched_scale: 1.0, score: 0.97 }],
            count: 1,
            cache_hit: cacheHit,
            elapsed_ms: 3.4,
          }),
        );
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 4004, error: '未知路由' }));
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });

  const addr = server.address();
  if (addr === null || typeof addr === 'string') {
    throw new Error('MockVisionSidecar 未能绑定 127.0.0.1 临时端口');
  }

  return {
    port: addr.port,
    baseUrl: `http://127.0.0.1:${String(addr.port)}`,
    requests,
    frames,
    async close(): Promise<void> {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

/** 分配一个本机回环已关闭的临时端口，用于验证 Sidecar 离线优雅降级。 */
async function getClosedLoopbackPort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const addr = probe.address();
  await new Promise<void>((resolve) => {
    probe.close(() => {
      resolve();
    });
  });
  if (addr === null || typeof addr === 'string') {
    throw new Error('未能分配离线回环端口');
  }
  return addr.port;
}

/** 构造集成测试用 config.yaml（启用 auth + runtime-tools，配置 boss 与 worker 令牌及可选 vision-rs 探活项）。 */
function buildVisionConfigYaml(input: {
  readonly visionProbeUrl?: string;
  readonly bossToken?: string;
  readonly workerToken?: string;
}): string {
  const bossToken = input.bossToken ?? 'boss_vision_token_039';
  const workerToken = input.workerToken ?? 'worker_vision_token_039';
  const lines = [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${bossToken}"`,
    `  worker_token: "${workerToken}"`,
    'db:',
    '  dialect: sqlite',
    '  file: "data/jimubots.db"',
    'workspaces:',
    '  default: "workspace"',
  ];

  if (input.visionProbeUrl !== undefined) {
    lines.push(
      'programs:',
      '  - name: vision-rs',
      '    title: "本机视觉 Sidecar"',
      '    mode: external_probe',
      '    enabled: true',
      '    probe:',
      '      type: http',
      `      url: "${input.visionProbeUrl}"`,
    );
  }

  lines.push(
    'plugins:',
    '  - db',
    '  - auth',
    '  - runtime-tools',
  );
  return lines.join('\n');
}

void test.describe('JimuBots v0.8.039 Track A 视觉 Sidecar 客户端、工具沙箱与状态路由', () => {
  void test.it('1. 严格回环白名单校验：拒绝非回环地址与非 http: 协议，支持 programs 与环境变量覆盖', () => {
    const blockedUrls = [
      'http://192.168.1.1:30198',
      'http://example.com',
      'http://example.com:30198',
      'file:///etc/passwd',
      'https://127.0.0.1:30198',
      'ftp://127.0.0.1:30198',
      'http://169.254.169.254/latest/meta-data',
      'http://0.0.0.0:30198',
      'http://127.0.0.2:30198',
      'http://127.0.0.1:30186',
      'http://user:pass@127.0.0.1:30198',
      'http://127.0.0.1:30198?debug=1',
      'http://127.0.0.1:30198#frag',
      'http://127.0.0.1:30198/v1/extra',
      'not-a-valid-url',
    ];

    for (const badUrl of blockedUrls) {
      assert.throws(
        () => visionMod.validateVisionBaseUrl(badUrl),
        (err: unknown) => err instanceof security.SecurityError && err.code === 'SEC-05',
        `应拒绝非法地址：${badUrl}`,
      );
      assert.throws(
        () => new visionMod.VisionSidecarClient({ baseUrl: badUrl }),
        (err: unknown) => err instanceof security.SecurityError && err.code === 'SEC-05',
        `构造客户端时应拒绝非法地址：${badUrl}`,
      );
    }

    assert.equal(visionMod.validateVisionBaseUrl('http://127.0.0.1:30198'), 'http://127.0.0.1:30198');
    assert.equal(visionMod.validateVisionBaseUrl('http://127.0.0.1:30198/health'), 'http://127.0.0.1:30198');
    assert.equal(visionMod.validateVisionBaseUrl('http://localhost:30198/'), 'http://localhost:30198');
    assert.equal(visionMod.validateVisionBaseUrl('http://[::1]:30198'), 'http://[::1]:30198');

    const resolvedFromProgram = visionMod.resolveVisionBaseUrl({
      programs: [
        {
          name: 'vision-sidecar',
          title: 'Vision',
          mode: 'external_probe',
          enabled: true,
          autoStart: false,
          command: [],
          windowMode: 'external',
          killOnExit: false,
          probe: {
            type: 'http',
            host: '127.0.0.1',
            port: 30201,
            url: 'http://127.0.0.1:30201/health',
            expectStatus: [200],
            intervalMs: 10000,
            timeoutMs: 1500,
            allowLan: false,
          },
        },
      ],
    });
    assert.equal(resolvedFromProgram, 'http://127.0.0.1:30201');

    const resolvedFromEnv = visionMod.resolveVisionBaseUrl({
      envUrl: 'http://localhost:30202',
    });
    assert.equal(resolvedFromEnv, 'http://localhost:30202');

    const resolvedDefault = visionMod.resolveVisionBaseUrl({});
    assert.equal(resolvedDefault, 'http://127.0.0.1:30198');

    //M 兼容 Probe-First Hybrid：mode === 'managed' 且配置合法 probe/healthUrl 时，即使 enabled === false 也纳入识别。
    const resolvedHybridManaged = visionMod.resolveVisionBaseUrl({
      programs: [
        {
          name: 'vision-rs',
          title: 'Vision Hybrid',
          mode: 'managed',
          enabled: false,
          autoStart: false,
          command: ['vision-rs'],
          windowMode: 'external',
          killOnExit: false,
          probe: {
            type: 'http',
            host: '127.0.0.1',
            port: 30205,
            url: 'http://127.0.0.1:30205/health',
            expectStatus: [200],
            intervalMs: 10000,
            timeoutMs: 1500,
            allowLan: false,
          },
        },
      ],
    });
    assert.equal(resolvedHybridManaged, 'http://127.0.0.1:30205');

    //M 禁用态 external_probe 仍不纳入识别，回退默认地址。
    const resolvedDisabledExternal = visionMod.resolveVisionBaseUrl({
      programs: [
        {
          name: 'vision-rs',
          title: 'Disabled External',
          mode: 'external_probe',
          enabled: false,
          autoStart: false,
          command: [],
          windowMode: 'external',
          killOnExit: false,
          probe: {
            type: 'http',
            host: '127.0.0.1',
            port: 30206,
            url: 'http://127.0.0.1:30206/health',
            expectStatus: [200],
            intervalMs: 10000,
            timeoutMs: 1500,
            allowLan: false,
          },
        },
      ],
    });
    assert.equal(resolvedDisabledExternal, 'http://127.0.0.1:30198');
  });

  void test.it('2. 离线端口优雅降级：客户端、vision_health 工具与 /api/vision/status 均返回 offline 且不抛异常', async () => {
    const closedPort = await getClosedLoopbackPort();
    const closedUrl = `http://127.0.0.1:${String(closedPort)}`;
    const client = new visionMod.VisionSidecarClient({
      baseUrl: closedUrl,
      healthTimeoutMs: 800,
      requestTimeoutMs: 800,
    });

    const health = await client.getHealth();
    assert.equal(health.available, false);
    assert.equal(health.baseUrl, closedUrl);
    assert.equal(health.version, '');
    assert.equal(health.cachedFrames, 0);
    assert.equal(health.reason, 'offline');
    assert.equal(typeof health.latencyMs, 'number');

    const colorRes = await client.findColor({
      frameId: 'F-offline',
      color: '#FF2200',
    });
    assert.equal(colorRes.ok, false);
    assert.equal(colorRes.available, false);
    assert.equal(colorRes.reason, 'offline');

    const tmpDir = testTmp.createTestTempDir('v08039-vision-offline-');
    const prevEnvUrl = process.env.JIMUBOTS_VISION_URL;
    delete process.env.JIMUBOTS_VISION_URL;
    try {
      const app = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildVisionConfigYaml({ visionProbeUrl: `${closedUrl}/health` }),
        startHttp: true,
        port: 0,
      });
      try {
        if (app.server === undefined) {
          throw new Error('HTTP server 未启动');
        }
        const statusRes = await app.server.getFastify().inject({
          method: 'GET',
          url: '/api/vision/status',
          remoteAddress: '127.0.0.1',
        });
        assert.equal(statusRes.statusCode, 200);
        const statusJson = statusRes.json<{
          ok: boolean;
          available: boolean;
          baseUrl: string;
          version: string;
          cachedFrames: number;
          latencyMs: number;
          reason?: string;
        }>();
        assert.equal(statusJson.ok, true);
        assert.equal(statusJson.available, false);
        assert.equal(statusJson.baseUrl, closedUrl);
        assert.equal(statusJson.version, '');
        assert.equal(statusJson.cachedFrames, 0);
        assert.equal(statusJson.reason, 'offline');
        assert.equal(typeof statusJson.latencyMs, 'number');

        const session = app.ctx.sessions.create({ kind: 'front', model: 'mock/echo' });
        session.row.state = 'running';
        const outcome = await app.ctx.tools.execute(
          { id: 'call_health_offline', name: 'vision_health', arguments: {} },
          session,
          new AbortController().signal,
        );
        assert.equal(outcome.isError, false);
        const parsed = JSON.parse(outcome.text) as { ok: boolean; available: boolean; reason?: string };
        assert.equal(parsed.ok, true);
        assert.equal(parsed.available, false);
        assert.equal(parsed.reason, 'offline');
      } finally {
        await app.close();
      }
    } finally {
      if (prevEnvUrl === undefined) {
        delete process.env.JIMUBOTS_VISION_URL;
      }
      if (prevEnvUrl !== undefined) {
        process.env.JIMUBOTS_VISION_URL = prevEnvUrl;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  void test.it(
    '3. Mock Sidecar 全链路联调：/api/vision/status、registerFrame 与 5 个原生视觉工具往返',
    { timeout: 30_000 },
    async () => {
      const sidecar = await startMockVisionSidecar();
      const tmpDir = testTmp.createTestTempDir('v08039-vision-e2e-');
      const prevEnvUrl = process.env.JIMUBOTS_VISION_URL;
      process.env.JIMUBOTS_VISION_URL = sidecar.baseUrl;

      try {
        const app = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: buildVisionConfigYaml({}),
          startHttp: true,
          port: 0,
        });
        try {
          //M 3a. 核验 6 个只读视觉工具均已注册到 front/work/background，且不对 guest 暴露，且描述不含内部代号 SEC-03。
          const frontTools = app.ctx.tools.listForKind('front');
          const frontNames = new Set(frontTools.map((item) => item.name));
          const expectedVisionTools = [
            'vision_health',
            'vision_register_frame',
            'vision_find_color',
            'vision_find_multi_color',
            'vision_color_ratio',
            'vision_find_template',
          ];
          for (const toolName of expectedVisionTools) {
            assert.equal(frontNames.has(toolName), true, `缺少注册工具：${toolName}`);
            const summary = frontTools.find((item) => item.name === toolName);
            assert.equal(
              JSON.stringify(summary).includes('SEC-03'),
              false,
              `工具 ${toolName} 描述与参数不应暴露内部代号 SEC-03`,
            );
          }
          const guestNames = new Set(app.ctx.tools.listForKind('guest').map((item) => item.name));
          assert.equal(guestNames.has('vision_health'), false);
          assert.equal(guestNames.has('vision_register_frame'), false);

          //M 3b. 准备绑定工作区内的测试源图与模板图。
          const wsInfo = app.ctx.workspaces.getWorkspace('default');
          assert.notEqual(wsInfo, undefined);
          const wsRoot = (wsInfo as { readonly root: string }).root;
          const imgDir = path.join(wsRoot, 'fixtures');
          fs.mkdirSync(imgDir, { recursive: true });
          fs.writeFileSync(path.join(imgDir, 'frame.png'), SAMPLE_PNG_BYTES);
          fs.writeFileSync(path.join(imgDir, 'confirm.png'), SAMPLE_TEMPLATE_PNG_BYTES);

          //M 3c. 客户端上传一帧，核验 cachedFrames 与 /api/vision/status 联动。
          const client = app.ctx.vision.getClient();
          const uploaded = await client.registerFrame({ data: SAMPLE_PNG_BYTES.toString('base64') });
          assert.equal(uploaded.ok, true);
          if (!uploaded.ok) {
            throw new Error('registerFrame 预期成功');
          }
          assert.equal(uploaded.frameId, 'mock-frame-1');
          assert.equal(uploaded.cachedFrames, 1);

          if (app.server === undefined) {
            throw new Error('HTTP server 未启动');
          }
          const statusRes = await app.server.getFastify().inject({
            method: 'GET',
            url: '/api/vision/status',
            remoteAddress: '127.0.0.1',
          });
          assert.equal(statusRes.statusCode, 200);
          const statusBody = statusRes.json<{
            ok: boolean;
            available: boolean;
            baseUrl: string;
            version: string;
            cachedFrames: number;
            latencyMs: number;
          }>();
          assert.equal(statusBody.ok, true);
          assert.equal(statusBody.available, true);
          assert.equal(statusBody.baseUrl, sidecar.baseUrl);
          assert.equal(statusBody.version, '0.2.0');
          assert.equal(statusBody.cachedFrames, 1);
          assert.equal(typeof statusBody.latencyMs, 'number');

          const session = app.ctx.sessions.create({
            kind: 'front',
            model: 'mock/echo',
            meta: { workspace: 'default' },
          });
          session.row.state = 'running';
          const signal = new AbortController().signal;

          //M 3d. vision_health 工具。
          const healthOut = await app.ctx.tools.execute(
            { id: 'c_health', name: 'vision_health', arguments: {} },
            session,
            signal,
          );
          assert.equal(healthOut.isError, false);
          const healthJson = JSON.parse(healthOut.text) as { available: boolean; version: string; engine: string };
          assert.equal(healthJson.available, true);
          assert.equal(healthJson.version, '0.2.0');
          assert.equal(healthJson.engine, 'vision-rs');

          //M 3d2. vision_register_frame 工具上传工作区图片并返回可复用 frameId。
          const regFrameOut = await app.ctx.tools.execute(
            {
              id: 'c_reg_frame',
              name: 'vision_register_frame',
              arguments: { imagePath: 'fixtures/frame.png' },
            },
            session,
            signal,
          );
          assert.equal(regFrameOut.isError, false);
          const regFrameJson = JSON.parse(regFrameOut.text) as {
            ok: boolean;
            frameId: string;
            cachedFrames: number;
          };
          assert.equal(regFrameJson.ok, true);
          assert.equal(regFrameJson.frameId, 'mock-frame-2');
          assert.equal(regFrameJson.cachedFrames, 2);

          //M 3d3. VisionClient.findMultiColor 自动剔除空字符串 tolerance，避免拼出非法 #FF0000-。
          const emptyTolRes = await client.findMultiColor({
            frameId: regFrameJson.frameId,
            first: '#FF2200',
            offsets: [
              { dx: 5, dy: 0, color: '#00FF00', tolerance: '' },
              { dx: 0, dy: 5, color: '#0000FF', tolerance: '   ' },
              { dx: 2, dy: 2, color: '#112233', tolerance: ' 050505 ' },
            ],
          });
          assert.equal(emptyTolRes.ok, true);
          const lastEmptyTolReq = sidecar.requests[sidecar.requests.length - 1];
          assert.equal(lastEmptyTolReq.path, '/v1/find-multi-color');
          const sentOffsets = (lastEmptyTolReq.body as { offsets: Array<Record<string, unknown>> }).offsets;
          assert.equal(Object.hasOwn(sentOffsets[0] ?? {}, 'tolerance'), false);
          assert.equal(Object.hasOwn(sentOffsets[1] ?? {}, 'tolerance'), false);
          assert.equal(sentOffsets[2]?.tolerance, '050505');

          //M 3e. vision_find_color 工具（frameId 缓存复用 + workspace imagePath）。
          const findColorOut = await app.ctx.tools.execute(
            {
              id: 'c_color_frame',
              name: 'vision_find_color',
              arguments: {
                frameId: uploaded.frameId,
                color: '#FF2200-050505',
                roi: { x: 80, y: 40, width: 40, height: 40 },
                stepX: 1,
                stepY: 1,
                mode: 'first',
              },
            },
            session,
            signal,
          );
          assert.equal(findColorOut.isError, false);
          const findColorJson = JSON.parse(findColorOut.text) as {
            ok: boolean;
            command: string;
            count: number;
            cacheHit: boolean;
            matches: Array<{ x: number; y: number; rgb: number[] }>;
          };
          assert.equal(findColorJson.ok, true);
          assert.equal(findColorJson.command, 'find-color');
          assert.equal(findColorJson.count, 1);
          assert.equal(findColorJson.cacheHit, true);
          assert.equal(findColorJson.matches[0]?.x, 100);
          assert.deepEqual(findColorJson.matches[0]?.rgb, [255, 34, 0]);

          const findColorPathOut = await app.ctx.tools.execute(
            {
              id: 'c_color_path',
              name: 'vision_find_color',
              arguments: {
                imagePath: 'fixtures/frame.png',
                color: '#FF2200',
              },
            },
            session,
            signal,
          );
          assert.equal(findColorPathOut.isError, false);
          const lastColorReq = sidecar.requests[sidecar.requests.length - 1];
          assert.equal(lastColorReq.path, '/v1/find-color');
          assert.equal(
            (lastColorReq.body as { data?: string }).data,
            SAMPLE_PNG_BYTES.toString('base64'),
          );

          //M 3f. vision_find_multi_color 工具。
          const multiOut = await app.ctx.tools.execute(
            {
              id: 'c_multi',
              name: 'vision_find_multi_color',
              arguments: {
                frameId: uploaded.frameId,
                first: '#FF2200',
                offsets: [
                  { dx: 5, dy: 0, color: '#00FF00', tolerance: '050505' },
                  { dx: 0, dy: 5, color: '#0000FF' },
                ],
                sim: 0.95,
                mode: 'best',
              },
            },
            session,
            signal,
          );
          assert.equal(multiOut.isError, false);
          const multiJson = JSON.parse(multiOut.text) as {
            ok: boolean;
            command: string;
            matches: Array<{ x: number; y: number; matchedOffsets: number; totalOffsets: number }>;
          };
          assert.equal(multiJson.ok, true);
          assert.equal(multiJson.command, 'find-multi-color');
          assert.equal(multiJson.matches[0]?.matchedOffsets, 2);
          assert.equal(multiJson.matches[0]?.totalOffsets, 2);

          //M 3g. vision_color_ratio 工具。
          const ratioOut = await app.ctx.tools.execute(
            {
              id: 'c_ratio',
              name: 'vision_color_ratio',
              arguments: {
                frameId: uploaded.frameId,
                color: '#FF2200',
                roi: { x: 100, y: 60, width: 10, height: 10 },
                stepX: 1,
                stepY: 1,
              },
            },
            session,
            signal,
          );
          assert.equal(ratioOut.isError, false);
          const ratioJson = JSON.parse(ratioOut.text) as {
            ok: boolean;
            command: string;
            matchedPixels: number;
            totalPixels: number;
            ratio: number;
          };
          assert.equal(ratioJson.ok, true);
          assert.equal(ratioJson.command, 'color-ratio');
          assert.equal(ratioJson.matchedPixels, 25);
          assert.equal(ratioJson.totalPixels, 100);
          assert.equal(ratioJson.ratio, 0.25);

          //M 3h. vision_find_template 工具（frameId 复用缓存 + workspace templatePath 沙箱读取）。
          const tplOut = await app.ctx.tools.execute(
            {
              id: 'c_template',
              name: 'vision_find_template',
              arguments: {
                frameId: uploaded.frameId,
                templatePath: 'fixtures/confirm.png',
                roi: { x: 80, y: 40, width: 180, height: 100 },
                threshold: 0.85,
                nmsIou: 0.3,
                maxResults: 5,
                scales: [1.0],
                metric: 'rgb_ncc',
                transparent: 'none',
              },
            },
            session,
            signal,
          );
          assert.equal(tplOut.isError, false);
          const tplJson = JSON.parse(tplOut.text) as {
            ok: boolean;
            command: string;
            count: number;
            matches: Array<{
              x: number;
              y: number;
              width: number;
              height: number;
              matchedScale: number;
              score: number;
            }>;
          };
          assert.equal(tplJson.ok, true);
          assert.equal(tplJson.command, 'find-image');
          assert.equal(tplJson.count, 1);
          assert.equal(tplJson.matches[0]?.x, 92);
          assert.equal(tplJson.matches[0]?.matchedScale, 1.0);
          assert.equal(tplJson.matches[0]?.score, 0.97);

          const lastTplReq = sidecar.requests[sidecar.requests.length - 1];
          assert.equal(lastTplReq.path, '/v1/find-template');
          const tplBody = lastTplReq.body as Record<string, unknown>;
          assert.equal(tplBody.frame_id, uploaded.frameId);
          assert.equal(tplBody.template_data, SAMPLE_TEMPLATE_PNG_BYTES.toString('base64'));
          assert.equal(tplBody.nms_iou, 0.3);
          assert.equal(tplBody.max_results, 5);

          //M 3i. 已淘汰 frameId 返回协议 404 / code 4100。
          const evicted = await client.findColor({ frameId: 'evicted-frame-999', color: '#FF2200' });
          assert.equal(evicted.ok, false);
          assert.equal(evicted.available, true);
          assert.equal(evicted.statusCode, 404);
          assert.equal(evicted.code, 4100);
        } finally {
          await app.close();
        }
      } finally {
        await sidecar.close();
        if (prevEnvUrl === undefined) {
          delete process.env.JIMUBOTS_VISION_URL;
        }
        if (prevEnvUrl !== undefined) {
          process.env.JIMUBOTS_VISION_URL = prevEnvUrl;
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  void test.it(
    '4. SEC-03 安全边界：路径穿越（../secret.png）、符号链接逃逸与未绑定工作区调用均被严格拒绝',
    { timeout: 30_000 },
    async () => {
      const sidecar = await startMockVisionSidecar();
      const tmpDir = testTmp.createTestTempDir('v08039-vision-sec03-');
      const prevEnvUrl = process.env.JIMUBOTS_VISION_URL;
      process.env.JIMUBOTS_VISION_URL = sidecar.baseUrl;

      try {
        const app = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: buildVisionConfigYaml({}),
          startHttp: true,
          port: 0,
        });
        try {
          const wsInfo = app.ctx.workspaces.getWorkspace('default');
          assert.notEqual(wsInfo, undefined);
          const wsRoot = (wsInfo as { readonly root: string }).root;

          //M 在工作区外部放置秘密图片，构造 ../secret.png 越界靶子。
          const secretOutsidePath = path.join(path.dirname(wsRoot), 'secret.png');
          fs.writeFileSync(secretOutsidePath, SAMPLE_PNG_BYTES);
          fs.writeFileSync(path.join(wsRoot, 'inside.png'), SAMPLE_PNG_BYTES);

          const client = app.ctx.vision.getClient();
          const uploaded = await client.registerFrame({ data: SAMPLE_PNG_BYTES.toString('base64') });
          assert.equal(uploaded.ok, true);
          let validFrameId = '';
          if (uploaded.ok) {
            validFrameId = uploaded.frameId;
          }
          const reqCountBeforeAttacks = sidecar.requests.length;

          const signal = new AbortController().signal;

          //G 4a. 未绑定工作区会话调用 imagePath / templatePath 必须被 SEC-03 严格拒绝。
          const unboundSession = app.ctx.sessions.create({ kind: 'front', model: 'mock/echo' });
          unboundSession.row.state = 'running';

          const unboundImageOut = await app.ctx.tools.execute(
            {
              id: 'sec_unbound_img',
              name: 'vision_find_color',
              arguments: { imagePath: 'inside.png', color: '#FF2200' },
            },
            unboundSession,
            signal,
          );
          assert.equal(unboundImageOut.isError, true);
          assert.match(unboundImageOut.text, /SEC-03/u);

          const unboundTemplateOut = await app.ctx.tools.execute(
            {
              id: 'sec_unbound_tpl',
              name: 'vision_find_template',
              arguments: { frameId: validFrameId, templatePath: 'inside.png' },
            },
            unboundSession,
            signal,
          );
          assert.equal(unboundTemplateOut.isError, true);
          assert.match(unboundTemplateOut.text, /SEC-03/u);

          //G 4b. 已绑定工作区会话的 ../secret.png 与绝对路径穿越必须被 SEC-03 严格拒绝。
          const boundSession = app.ctx.sessions.create({
            kind: 'front',
            model: 'mock/echo',
            meta: { workspace: 'default' },
          });
          boundSession.row.state = 'running';

          const traversalColorOut = await app.ctx.tools.execute(
            {
              id: 'sec_trav_color',
              name: 'vision_find_color',
              arguments: { imagePath: '../secret.png', color: '#FF2200' },
            },
            boundSession,
            signal,
          );
          assert.equal(traversalColorOut.isError, true);
          assert.match(traversalColorOut.text, /SEC-03/u);

          const traversalTplOut = await app.ctx.tools.execute(
            {
              id: 'sec_trav_tpl',
              name: 'vision_find_template',
              arguments: { frameId: validFrameId, templatePath: '../secret.png' },
            },
            boundSession,
            signal,
          );
          assert.equal(traversalTplOut.isError, true);
          assert.match(traversalTplOut.text, /SEC-03/u);

          const absPathOut = await app.ctx.tools.execute(
            {
              id: 'sec_abs_path',
              name: 'vision_color_ratio',
              arguments: { imagePath: secretOutsidePath, color: '#FF2200' },
            },
            boundSession,
            signal,
          );
          assert.equal(absPathOut.isError, true);
          assert.match(absPathOut.text, /SEC-03/u);

          //G 4c. 符号链接逃逸校验（Windows 无管理员权限建软链失败时安全跳过）。
          const symlinkTarget = path.join(wsRoot, 'escape_link.png');
          let symlinkCreated = false;
          try {
            fs.symlinkSync(secretOutsidePath, symlinkTarget, 'file');
            symlinkCreated = true;
          } catch {
            symlinkCreated = false;
          }
          if (symlinkCreated) {
            const symlinkOut = await app.ctx.tools.execute(
              {
                id: 'sec_symlink',
                name: 'vision_find_color',
                arguments: { imagePath: 'escape_link.png', color: '#FF2200' },
              },
              boundSession,
              signal,
            );
            assert.equal(symlinkOut.isError, true);
            assert.match(symlinkOut.text, /SEC-03/u);
          }

          //G 上述全部攻击均在本地 SEC-03 沙箱层拦截，不得向 Sidecar 发出任何请求。
          assert.equal(sidecar.requests.length, reqCountBeforeAttacks);

          //G 4c2. 单张超大 imageData（> 15 MiB）与双图合计超 15 MiB（8 MiB + 8 MiB）均在本地拦截拒绝。
          const oversizedSingleData = 'A'.repeat(15 * 1024 * 1024 + 16);
          const oversizedSingleOut = await app.ctx.tools.execute(
            {
              id: 'sec_oversize_single',
              name: 'vision_find_color',
              arguments: { imageData: oversizedSingleData, color: '#FF2200' },
            },
            boundSession,
            signal,
          );
          assert.equal(oversizedSingleOut.isError, true);
          assert.match(oversizedSingleOut.text, /SEC-03/u);

          const halfOversizedData = 'B'.repeat(8 * 1024 * 1024);
          const combinedOversizedOut = await app.ctx.tools.execute(
            {
              id: 'sec_oversize_combined',
              name: 'vision_find_template',
              arguments: { imageData: halfOversizedData, templateData: halfOversizedData },
            },
            boundSession,
            signal,
          );
          assert.equal(combinedOversizedOut.isError, true);
          assert.match(combinedOversizedOut.text, /SEC-03/u);
          assert.equal(sidecar.requests.length, reqCountBeforeAttacks);

          //M 4d. 未绑定工作区会话仍可直接传 frameId 复用 Sidecar 8 帧 LRU 内存缓存（不触碰本地文件系统）。
          const unboundCacheOut = await app.ctx.tools.execute(
            {
              id: 'ok_unbound_frameid',
              name: 'vision_find_color',
              arguments: { frameId: validFrameId, color: '#FF2200' },
            },
            unboundSession,
            signal,
          );
          assert.equal(unboundCacheOut.isError, false);
        } finally {
          await app.close();
        }
      } finally {
        await sidecar.close();
        if (prevEnvUrl === undefined) {
          delete process.env.JIMUBOTS_VISION_URL;
        }
        if (prevEnvUrl !== undefined) {
          process.env.JIMUBOTS_VISION_URL = prevEnvUrl;
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  void test.it(
    '5. 鉴权边界：GET /api/vision/status 匿名 401，guest / worker_relay 403，boss_admin / member 200',
    { timeout: 30_000 },
    async () => {
      const sidecar = await startMockVisionSidecar();
      const tmpDir = testTmp.createTestTempDir('v08039-vision-auth-');
      const bossToken = 'boss_vision_auth_039';
      const workerToken = 'worker_vision_auth_039';
      const prevEnvUrl = process.env.JIMUBOTS_VISION_URL;
      process.env.JIMUBOTS_VISION_URL = sidecar.baseUrl;

      try {
        const app = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: buildVisionConfigYaml({ bossToken, workerToken }),
          startHttp: true,
          port: 0,
        });
        try {
          await app.ctx.auth.createUser({
            username: 'vision_member',
            password: 'member9_pass',
            role: 'member',
          });
          await app.ctx.auth.createUser({
            username: 'vision_guest',
            password: 'guest9_pass',
            role: 'guest',
          });
          const memberLogin = await app.ctx.auth.login({
            username: 'vision_member',
            password: 'member9_pass',
          });
          const guestLogin = await app.ctx.auth.login({
            username: 'vision_guest',
            password: 'guest9_pass',
          });

          if (app.server === undefined) {
            throw new Error('HTTP server 未启动');
          }
          const fastify = app.server.getFastify();

          //G 5a. 远端匿名请求 -> 401 SEC-01。
          const anonRes = await fastify.inject({
            method: 'GET',
            url: '/api/vision/status',
            remoteAddress: '198.51.100.39',
          });
          assert.equal(anonRes.statusCode, 401);
          assert.equal(anonRes.json<{ code: string }>().code, 'SEC-01');

          //G 5b. guest 角色 -> 403 SEC-01。
          const guestRes = await fastify.inject({
            method: 'GET',
            url: '/api/vision/status',
            remoteAddress: '198.51.100.39',
            headers: { authorization: `Bearer ${guestLogin.token}` },
          });
          assert.equal(guestRes.statusCode, 403);
          assert.equal(guestRes.json<{ code: string }>().code, 'SEC-01');

          //G 5c. worker_relay 角色（远端与本机显式携带均拦截） -> 403 SEC-01。
          const workerRemoteRes = await fastify.inject({
            method: 'GET',
            url: '/api/vision/status',
            remoteAddress: '198.51.100.39',
            headers: { authorization: `Bearer ${workerToken}` },
          });
          assert.equal(workerRemoteRes.statusCode, 403);
          assert.equal(workerRemoteRes.json<{ code: string }>().code, 'SEC-01');

          const workerLocalRes = await fastify.inject({
            method: 'GET',
            url: '/api/vision/status',
            remoteAddress: '127.0.0.1',
            headers: { authorization: `Bearer ${workerToken}` },
          });
          assert.equal(workerLocalRes.statusCode, 403);
          assert.equal(workerLocalRes.json<{ code: string }>().code, 'SEC-01');

          //M 5d. member 角色 -> 200 ok: true。
          const memberRes = await fastify.inject({
            method: 'GET',
            url: '/api/vision/status',
            remoteAddress: '198.51.100.39',
            headers: { authorization: `Bearer ${memberLogin.token}` },
          });
          assert.equal(memberRes.statusCode, 200);
          assert.equal(memberRes.json<{ ok: boolean; available: boolean }>().ok, true);
          assert.equal(memberRes.json<{ ok: boolean; available: boolean }>().available, true);

          //M 5e. boss_admin（远端主令牌与本机回环） -> 200 ok: true。
          const bossRemoteRes = await fastify.inject({
            method: 'GET',
            url: '/api/vision/status',
            remoteAddress: '198.51.100.39',
            headers: { authorization: `Bearer ${bossToken}` },
          });
          assert.equal(bossRemoteRes.statusCode, 200);
          assert.equal(bossRemoteRes.json<{ ok: boolean; available: boolean }>().ok, true);

          const bossLocalRes = await fastify.inject({
            method: 'GET',
            url: '/api/vision/status',
            remoteAddress: '127.0.0.1',
          });
          assert.equal(bossLocalRes.statusCode, 200);
          assert.equal(bossLocalRes.json<{ ok: boolean; available: boolean }>().ok, true);

          //G 5f. 非法 JIMUBOTS_VISION_URL 时 getHealth / vision_health / GET /api/vision/status 均收敛为 invalid_url 不抛错。
          process.env.JIMUBOTS_VISION_URL = 'http://example.com:30198';
          const invalidUrlStatusRes = await fastify.inject({
            method: 'GET',
            url: '/api/vision/status',
            remoteAddress: '127.0.0.1',
          });
          assert.equal(invalidUrlStatusRes.statusCode, 200);
          const invalidUrlStatus = invalidUrlStatusRes.json<{
            ok: boolean;
            available: boolean;
            reason?: string;
            error?: string;
          }>();
          assert.equal(invalidUrlStatus.ok, true);
          assert.equal(invalidUrlStatus.available, false);
          assert.equal(invalidUrlStatus.reason, 'invalid_url');
          assert.equal(typeof invalidUrlStatus.error, 'string');
          assert.ok((invalidUrlStatus.error ?? '').length > 0);

          const invalidSession = app.ctx.sessions.create({ kind: 'front', model: 'mock/echo' });
          invalidSession.row.state = 'running';
          const invalidToolOut = await app.ctx.tools.execute(
            { id: 'c_health_invalid_url', name: 'vision_health', arguments: {} },
            invalidSession,
            new AbortController().signal,
          );
          assert.equal(invalidToolOut.isError, false);
          const invalidToolJson = JSON.parse(invalidToolOut.text) as {
            ok: boolean;
            available: boolean;
            reason?: string;
            error?: string;
          };
          assert.equal(invalidToolJson.ok, true);
          assert.equal(invalidToolJson.available, false);
          assert.equal(invalidToolJson.reason, 'invalid_url');
          assert.ok((invalidToolJson.error ?? '').length > 0);
        } finally {
          await app.close();
        }
      } finally {
        await sidecar.close();
        if (prevEnvUrl === undefined) {
          delete process.env.JIMUBOTS_VISION_URL;
        }
        if (prevEnvUrl !== undefined) {
          process.env.JIMUBOTS_VISION_URL = prevEnvUrl;
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );
});
