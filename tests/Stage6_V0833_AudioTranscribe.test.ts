/**
 * JimuBots v0.8.033 Track I 后端语音转文字兜底接口专项测试（`POST /api/audio/transcribe`）：
 * 1. 本地 mock OpenAI 兼容 `/audio/transcriptions` 上游实测 200 转写成功（含 Data URL 与模型回退 `whisper-1`）；
 * 2. 体积防护：超出 10 MiB 解码音频与超大 Base64 字符串一律拒绝（413 `AUDIO_TOO_LARGE`）；
 * 3. 格式校验：非法 MIME（如 `image/png`、`text/html`、`video/mp4`）与畸形 Base64 返回 400；
 * 4. 优雅降级：未配置可用语音转写供应商时返回清晰结构化 501 `STT_NOT_CONFIGURED`；
 * 5. SEC-01 / SEC-02：未鉴权 401、`worker_relay` 与 `guest` 拒绝 403、`member` 与 `boss_admin` 放行，上游异常错误零密钥泄露。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';
import * as testTmp from './TestTmp.ts';

/** 启动本地 mock OpenAI `/v1/audio/transcriptions` HTTP 上游服务，记录请求详情并按配置响应。 */
async function startMockSttServer(handler: (reqInfo: {
  readonly method: string;
  readonly url: string;
  readonly authHeader: string;
  readonly contentType: string;
  readonly bodyText: string;
}) => { readonly status: number; readonly body: unknown }): Promise<{
  readonly baseUrl: string;
  readonly capturedRequests: Array<{
    readonly method: string;
    readonly url: string;
    readonly authHeader: string;
    readonly contentType: string;
    readonly bodyText: string;
  }>;
  close(): Promise<void>;
}> {
  const capturedRequests: Array<{
    readonly method: string;
    readonly url: string;
    readonly authHeader: string;
    readonly contentType: string;
    readonly bodyText: string;
  }> = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const authHeader = req.headers.authorization ?? '';
      const contentType = req.headers['content-type'] ?? '';
      const reqInfo = {
        method: req.method ?? '',
        url: req.url ?? '',
        authHeader,
        contentType,
        bodyText,
      };
      capturedRequests.push(reqInfo);

      const outcome = handler(reqInfo);
      res.writeHead(outcome.status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(outcome.body));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (addr === null || typeof addr === 'string') {
    throw new Error('mock STT server 绑定端口失败');
  }

  return {
    baseUrl: `http://127.0.0.1:${String(addr.port)}/v1`,
    capturedRequests,
    close(): Promise<void> {
      return new Promise((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

/** 构造带或不带 STT 上游供应商及认证插件的隔离 YAML 配置。 */
function buildSttConfigYaml(options: {
  readonly bossToken: string;
  readonly workerToken: string;
  readonly providerBlock?: string;
}): string {
  const providersSection = options.providerBlock ?? 'providers: {}';
  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${options.bossToken}"`,
    `  worker_token: "${options.workerToken}"`,
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'workspaces:',
    '  proj: proj_files',
    providersSection,
    'bots:',
    '  - id: alpha',
    '    name: 语音测试助手',
    '    model: mock/echo',
    '    workspace: proj',
    'plugins:',
    '  - db',
    '  - auth',
    '  - runtime-tools',
    '  - mock-echo',
    '  - agent-core',
    '  - web-api',
  ].join('\n');
}

/** 装配含 auth + bots + web-api 与 Fastify 的隔离测试环境。 */
async function createSttTestEnv(options: {
  readonly dataDir: string;
  readonly bossToken: string;
  readonly workerToken: string;
  readonly providerBlock?: string;
}): Promise<{
  readonly jimu: mainMod.JimuApp;
  readonly httpServer: serverMod.JimuHttpServer;
  close(): Promise<void>;
}> {
  const yamlText = buildSttConfigYaml({
    bossToken: options.bossToken,
    workerToken: options.workerToken,
    providerBlock: options.providerBlock,
  });
  fs.writeFileSync(path.join(options.dataDir, 'config.yaml'), yamlText, 'utf8');
  const jimu = await mainMod.createApp({
    dataDir: options.dataDir,
    configYaml: yamlText,
    startHttp: false,
  });
  try {
    const serveOpts = checks.resolveServeStartupOptions({ host: '127.0.0.1', port: 0 }, jimu.ctx.resources.config);
    const httpServer = new serverMod.JimuHttpServer(serveOpts);
    await jimu.ctx.serial('http/register', httpServer);
    return {
      jimu,
      httpServer,
      async close(): Promise<void> {
        await httpServer.close();
        await jimu.close();
      },
    };
  } catch (err: unknown) {
    await jimu.close();
    throw err;
  }
}

void test.describe('Stage 6 v0.8.033 后端语音转文字兜底接口 POST /api/audio/transcribe', () => {
  void test.it(
    '1. 本地 mock 上游实测 200 转写成功（含 multipart/form-data、Data URL、语言与 whisper-1 模型回退）',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v0833-stt-ok-');
      const bossToken = 'stt-boss-token-001';
      const workerToken = 'stt-worker-token-002';
      let forceModelNotFoundOnce = false;

      const mockStt = await startMockSttServer((reqInfo) => {
        if (forceModelNotFoundOnce && reqInfo.bodyText.includes('gpt-4o-mini-transcribe')) {
          forceModelNotFoundOnce = false;
          return {
            status: 404,
            body: { error: { message: 'model gpt-4o-mini-transcribe not found' } },
          };
        }
        return {
          status: 200,
          body: { text: '你好，这是语音转文字测试结果。' },
        };
      });

      const providerBlock = [
        'providers:',
        '  claude-only:',
        '    api: anthropic-messages',
        '    base_url: https://anthropic.example.com',
        '    api_key: sk-anthropic-ignore',
        '    models: [claude-sonnet]',
        '  stt-openai:',
        '    api: openai-completions',
        `    base_url: ${mockStt.baseUrl}`,
        '    api_key: sk-stt-mock-secret',
        '    models: [gpt-4o-mini]',
      ].join('\n');

      try {
        const env = await createSttTestEnv({
          dataDir: tmpDir,
          bossToken,
          workerToken,
          providerBlock,
        });
        try {
          const app = env.httpServer.getFastify();
          const sampleAudioBase64 = Buffer.from('WEBM_OPUS_AUDIO_BYTES_DEMO').toString('base64');

          //M 1a. 正常调用：自动选中配置的 OpenAI 兼容供应商并经 multipart/form-data 发往 /audio/transcriptions。
          const okRes = await app.inject({
            method: 'POST',
            url: '/api/audio/transcribe',
            remoteAddress: '198.51.100.40',
            headers: { authorization: `Bearer ${bossToken}` },
            payload: {
              audioBase64: sampleAudioBase64,
              mimeType: 'audio/webm;codecs=opus',
              language: 'zh',
            },
          });
          assert.equal(okRes.statusCode, 200);
          const okJson = okRes.json<{ ok: boolean; text: string; providerId: string; model: string }>();
          assert.equal(okJson.ok, true);
          assert.equal(okJson.text, '你好，这是语音转文字测试结果。');
          assert.equal(okJson.providerId, 'stt-openai');
          assert.equal(okJson.model, 'gpt-4o-mini-transcribe');

          assert.equal(mockStt.capturedRequests.length, 1);
          const firstReq = mockStt.capturedRequests[0];
          assert.equal(firstReq?.method, 'POST');
          assert.equal(firstReq?.url, '/v1/audio/transcriptions');
          assert.equal(firstReq?.authHeader, 'Bearer sk-stt-mock-secret');
          assert.equal(firstReq?.contentType.includes('multipart/form-data'), true);
          assert.equal(firstReq?.bodyText.includes('WEBM_OPUS_AUDIO_BYTES_DEMO'), true);
          assert.equal(firstReq?.bodyText.includes('name="language"'), true);

          //M 1b. 支持 Data URL 与 video/webm，以及当上游不支持 gpt-4o-mini-transcribe 时自动回退 whisper-1。
          forceModelNotFoundOnce = true;
          const fallbackRes = await app.inject({
            method: 'POST',
            url: '/api/audio/transcribe',
            remoteAddress: '127.0.0.1',
            payload: {
              audioBase64: `data:video/webm;codecs=vp8,opus;base64,${sampleAudioBase64}`,
              providerId: 'stt-openai',
            },
          });
          assert.equal(fallbackRes.statusCode, 200);
          const fallbackJson = fallbackRes.json<{ ok: boolean; text: string; model: string }>();
          assert.equal(fallbackJson.ok, true);
          assert.equal(fallbackJson.model, 'whisper-1');
          assert.equal(mockStt.capturedRequests.length, 3);
        } finally {
          await env.close();
        }
      } finally {
        await mockStt.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '2. 体积拦截（>10 MiB 413）、非法 MIME（400）、畸形 Base64（400）与未鉴权/权限隔离（401/403）',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v0833-stt-guard-');
      const bossToken = 'stt-boss-guard-001';
      const workerToken = 'stt-worker-guard-002';
      const mockStt = await startMockSttServer(() => ({
        status: 500,
        body: { error: { message: 'upstream failed with sk-guard-secret-999' } },
      }));
      const providerBlock = [
        'providers:',
        '  openai:',
        '    api: openai-completions',
        `    base_url: ${mockStt.baseUrl}`,
        '    api_key: sk-guard-secret-999',
        '    models: [whisper-1]',
      ].join('\n');

      try {
        const env = await createSttTestEnv({
          dataDir: tmpDir,
          bossToken,
          workerToken,
          providerBlock,
        });
        try {
          const app = env.httpServer.getFastify();
          await env.jimu.ctx.auth.createUser({
            username: 'stt_member',
            password: 'MemberPass_0833!',
            role: 'member',
          });
          await env.jimu.ctx.auth.createUser({
            username: 'stt_guest',
            password: 'GuestPass_0833!',
            role: 'guest',
          });
          const memberLogin = await env.jimu.ctx.auth.login({
            username: 'stt_member',
            password: 'MemberPass_0833!',
          });
          const guestLogin = await env.jimu.ctx.auth.login({
            username: 'stt_guest',
            password: 'GuestPass_0833!',
          });

          const validSample = Buffer.from('AUDIO_OK').toString('base64');

          //G 2a. 未鉴权 401 SEC-01。
          const unauthRes = await app.inject({
            method: 'POST',
            url: '/api/audio/transcribe',
            remoteAddress: '198.51.100.41',
            payload: { audioBase64: validSample },
          });
          assert.equal(unauthRes.statusCode, 401);
          assert.equal(unauthRes.json<{ code: string }>().code, 'SEC-01');

          //G 2b. worker_relay 与 guest 一律拒绝 403 SEC-01。
          const workerRes = await app.inject({
            method: 'POST',
            url: '/api/audio/transcribe',
            remoteAddress: '198.51.100.41',
            headers: { authorization: `Bearer ${workerToken}` },
            payload: { audioBase64: validSample },
          });
          assert.equal(workerRes.statusCode, 403);
          assert.equal(workerRes.json<{ code: string }>().code, 'SEC-01');

          const guestRes = await app.inject({
            method: 'POST',
            url: '/api/audio/transcribe',
            remoteAddress: '198.51.100.41',
            headers: { authorization: `Bearer ${guestLogin.token}` },
            payload: { audioBase64: validSample },
          });
          assert.equal(guestRes.statusCode, 403);
          assert.equal(guestRes.json<{ code: string }>().code, 'SEC-01');

          //G 2c. 非法 MIME 与畸形 Base64 返回 400（且不触发上游请求）。
          for (const badMime of ['image/png', 'text/html', 'video/mp4', 'audio/svg+xml', 'application/octet-stream']) {
            const badMimeRes = await app.inject({
              method: 'POST',
              url: '/api/audio/transcribe',
              remoteAddress: '198.51.100.41',
              headers: { authorization: `Bearer ${memberLogin.token}` },
              payload: { audioBase64: validSample, mimeType: badMime },
            });
            assert.equal(badMimeRes.statusCode, 400, `非法 MIME ${badMime} 必须拒绝 400`);
            assert.equal(badMimeRes.json<{ code: string }>().code, 'INVALID_AUDIO_MIME');
          }

          const badBase64Res = await app.inject({
            method: 'POST',
            url: '/api/audio/transcribe',
            remoteAddress: '198.51.100.41',
            headers: { authorization: `Bearer ${memberLogin.token}` },
            payload: { audioBase64: 'not-valid!base64@@@', mimeType: 'audio/mp4' },
          });
          assert.equal(badBase64Res.statusCode, 400);
          assert.equal(badBase64Res.json<{ code: string }>().code, 'INVALID_AUDIO_BASE64');

          //G 2d. 超过 10 MiB 音频载荷返回 413 AUDIO_TOO_LARGE（防大包 OOM）。
          const oversizedBuf = Buffer.alloc(10 * 1024 * 1024 + 16, 0x41);
          const oversizedRes = await app.inject({
            method: 'POST',
            url: '/api/audio/transcribe',
            remoteAddress: '198.51.100.41',
            headers: { authorization: `Bearer ${memberLogin.token}` },
            payload: {
              audioBase64: oversizedBuf.toString('base64'),
              mimeType: 'audio/webm',
            },
          });
          assert.equal(oversizedRes.statusCode, 413);
          assert.equal(oversizedRes.json<{ code: string }>().code, 'AUDIO_TOO_LARGE');
          assert.equal(mockStt.capturedRequests.length, 0);

          //G 2e. member 可合法触达上游，且上游 500 错误体经 SEC-02 脱敏绝不泄露 apiKey。
          const upstreamErrRes = await app.inject({
            method: 'POST',
            url: '/api/audio/transcribe',
            remoteAddress: '198.51.100.41',
            headers: { authorization: `Bearer ${memberLogin.token}` },
            payload: { audioBase64: validSample, mimeType: 'audio/wav' },
          });
          assert.equal(upstreamErrRes.statusCode, 502);
          assert.equal(upstreamErrRes.json<{ code: string }>().code, 'STT_UPSTREAM_ERROR');
          assert.equal(upstreamErrRes.body.includes('sk-guard-secret-999'), false);
        } finally {
          await env.close();
        }
      } finally {
        await mockStt.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '3. 未配置可用语音转写供应商时返回结构化 501 STT_NOT_CONFIGURED 优雅降级',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v0833-stt-501-');
      const bossToken = 'stt-boss-501-001';
      const workerToken = 'stt-worker-501-002';
      //M 故意仅配置非 OpenAI 协议以及缺少 api_key 的 OpenAI 供应商，验证均不误选并返回 501。
      const providerBlock = [
        'providers:',
        '  anthropic-only:',
        '    api: anthropic-messages',
        '    base_url: https://anthropic.example.com',
        '    api_key: sk-ant-123',
        '    models: [claude-sonnet]',
        '  openai-nokey:',
        '    api: openai-completions',
        '    base_url: https://api.example.com/v1',
        '    api_key: ""',
        '    models: [whisper-1]',
      ].join('\n');

      try {
        const env = await createSttTestEnv({
          dataDir: tmpDir,
          bossToken,
          workerToken,
          providerBlock,
        });
        try {
          const app = env.httpServer.getFastify();
          const sampleAudioBase64 = Buffer.from('WEBM_BYTES').toString('base64');

          const notConfiguredRes = await app.inject({
            method: 'POST',
            url: '/api/audio/transcribe',
            remoteAddress: '198.51.100.42',
            headers: { authorization: `Bearer ${bossToken}` },
            payload: { audioBase64: sampleAudioBase64, mimeType: 'audio/webm' },
          });
          assert.equal(notConfiguredRes.statusCode, 501);
          const bodyJson = notConfiguredRes.json<{ ok: boolean; code: string; error: string }>();
          assert.equal(bodyJson.ok, false);
          assert.equal(bodyJson.code, 'STT_NOT_CONFIGURED');
          assert.equal(bodyJson.error.includes('语音转文字'), true);
        } finally {
          await env.close();
        }
      } finally {
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '4. 优先选择声明 whisper/transcribe 模型的供应商，并用 new URL 规范拼接保留 ?api-version= 查询参数',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v0833-stt-url-');
      const bossToken = 'stt-boss-url-001';
      const workerToken = 'stt-worker-url-002';

      const chatOnlyOpenAi = await startMockSttServer(() => ({
        status: 500,
        body: { error: { message: 'should not hit chat-only openai' } },
      }));
      const azureWhisperMock = await startMockSttServer(() => ({
        status: 200,
        body: { text: '带查询参数的专属语音供应商识别成功' },
      }));

      const providerBlock = [
        'providers:',
        '  openai:',
        '    api: openai-completions',
        `    base_url: ${chatOnlyOpenAi.baseUrl}`,
        '    api_key: sk-chat-only-key',
        '    models: [gpt-4o]',
        '  azure-stt:',
        '    api: openai-completions',
        `    base_url: ${azureWhisperMock.baseUrl}/openai/deployments/whisper?api-version=2024-06-01`,
        '    api_key: sk-azure-stt-key',
        '    models: [whisper-1]',
      ].join('\n');

      try {
        const env = await createSttTestEnv({
          dataDir: tmpDir,
          bossToken,
          workerToken,
          providerBlock,
        });
        try {
          const app = env.httpServer.getFastify();
          const sampleAudioBase64 = Buffer.from('AZURE_WHISPER_DEMO').toString('base64');

          const res = await app.inject({
            method: 'POST',
            url: '/api/audio/transcribe',
            remoteAddress: '127.0.0.1',
            payload: {
              audioBase64: sampleAudioBase64,
              mimeType: 'audio/webm',
            },
          });
          assert.equal(res.statusCode, 200);
          const json = res.json<{ ok: boolean; text: string; providerId: string; model: string }>();
          assert.equal(json.ok, true);
          assert.equal(json.providerId, 'azure-stt');
          assert.equal(json.model, 'whisper-1');
          assert.equal(json.text, '带查询参数的专属语音供应商识别成功');

          assert.equal(chatOnlyOpenAi.capturedRequests.length, 0);
          assert.equal(azureWhisperMock.capturedRequests.length, 1);
          assert.equal(
            azureWhisperMock.capturedRequests[0]?.url,
            '/v1/openai/deployments/whisper/audio/transcriptions?api-version=2024-06-01',
          );
        } finally {
          await env.close();
        }
      } finally {
        await chatOnlyOpenAi.close();
        await azureWhisperMock.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );
});
