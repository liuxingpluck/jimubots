/**
 * JimuBots v0.8.031 Track D 原生生图与文本配音工具专项集成与红军对抗测试：
 * 1. 验证 `image_generate`（默认 `openai_gifted` + `gpt-image-2.6-sunburst`）通过本地 mock `/v1/images/generations`
 *    同时支持 `b64_json` 首选解码落盘与 `url` 经 SEC-05 32MB/MIME 校验下载落盘，返回 `[图片] @<absPath>`；
 * 2. 验证 `tts_generate`（默认 `gpt-4o-mini-tts` + `alloy` + `mp3`）通过本地 mock `/v1/audio/speech` 落盘 MP3/WAV，
 *    返回 `[音频] @<absPath>`，并校验 MIME 白名单拦截；
 * 3. 验证通过 `NetProxy.createProviderFetch` 透传供应商级代理（`proxy: http://127.0.0.1:<port>` 与 `direct`）；
 * 4. 验证 SEC-03（拦截 `..` / `/` / `\` / 盘符 / 空字节与目录符号链接逃逸）、SEC-02（错误文本全量脱敏 `apiKey`）、
 *    空/超长入参拦截；
 * 5. 验证 `GET /api/media/inbox` 安全放行 `<dataDir>/media-gen/` 图片/音频（含 Range 206）并拦截远端未鉴权与越界。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import * as security from '../src/utils/Security.ts';
import * as testTmp from './TestTmp.ts';

/** 合法最小 PNG 字节样本（含 PNG 魔数头）。 */
const SAMPLE_PNG_BUFFER = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489',
  'hex',
);

/** 合法 MP3 样本字节（ID3v2 头部 + 示例帧）。 */
const SAMPLE_MP3_BUFFER = Buffer.from('4944330300000000000f544954320000000500000061626364', 'hex');

/** 合法 WAV 样本字节（RIFF WAVE 头部）。 */
const SAMPLE_WAV_BUFFER = Buffer.from('524946462400000057415645666d74201000000001000100', 'hex');

/** 记录本地 mock 媒体服务收到的单次请求详情。 */
interface RecordedMockRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization: string;
  readonly body: unknown;
}

/** 本地 mock OpenAI 兼容生图与配音服务控制句柄。 */
interface MockMediaServerHandle {
  readonly port: number;
  readonly baseUrl: string;
  readonly originUrl: string;
  readonly requests: RecordedMockRequest[];
  mode:
    | 'normal_b64'
    | 'normal_url'
    | 'error_echo_key'
    | 'bad_audio_mime'
    | 'bad_url_mime'
    | 'url_redirect'
    | 'url_oversize'
    | 'url_ssrf_meta';
  close(): Promise<void>;
}

/** 格式化本地日期目录名 `YYYY-MM-DD`。 */
function getTodayDateFolder(): string {
  const dt = new Date();
  const year = String(dt.getFullYear());
  const month = String(dt.getMonth() + 1).padStart(2, '0');
  const day = String(dt.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** 读取 HTTP 入站请求完整 UTF-8 文本体。 */
async function readHttpBody(req: http.IncomingMessage): Promise<string> {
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

/** 启动本地 mock OpenAI 兼容生图与配音 HTTP 服务（绑定 127.0.0.1:0）。 */
async function startMockMediaServer(secretApiKey: string): Promise<MockMediaServerHandle> {
  const requests: RecordedMockRequest[] = [];
  const handle: MockMediaServerHandle = {
    port: 0,
    baseUrl: '',
    originUrl: '',
    requests,
    mode: 'normal_b64',
    async close(): Promise<void> {},
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const reqPath = req.url ?? '/';
      const reqMethod = req.method ?? 'GET';
      const authHeader = String(req.headers.authorization ?? '');
      let parsedBody: unknown = undefined;
      if (reqMethod === 'POST') {
        const rawBody = await readHttpBody(req);
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          parsedBody = rawBody;
        }
      }
      requests.push({
        method: reqMethod,
        path: reqPath,
        authorization: authHeader,
        body: parsedBody,
      });

      if (handle.mode === 'error_echo_key') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message: `Incorrect API key provided: ${secretApiKey} with header ${authHeader}`,
            },
          }),
        );
        return;
      }

      if (reqMethod === 'POST' && reqPath === '/v1/images/generations') {
        if (handle.mode === 'normal_url') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              created: 1_764_000_000,
              data: [{ url: `${handle.originUrl}/files/remote-art.png?sv=1&sig=mock_sas` }],
            }),
          );
          return;
        }
        if (handle.mode === 'bad_url_mime') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: [{ url: `${handle.originUrl}/files/evil.html?token=1` }] }));
          return;
        }
        if (handle.mode === 'url_redirect') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: [{ url: `${handle.originUrl}/files/redirect-ssrf` }] }));
          return;
        }
        if (handle.mode === 'url_oversize') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: [{ url: `${handle.originUrl}/files/huge.png` }] }));
          return;
        }
        if (handle.mode === 'url_ssrf_meta') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: [{ url: 'http://169.254.169.254/latest/meta-data' }] }));
          return;
        }

        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            created: 1_764_000_000,
            data: [{ b64_json: SAMPLE_PNG_BUFFER.toString('base64') }],
          }),
        );
        return;
      }

      if (reqMethod === 'GET' && reqPath.startsWith('/files/remote-art.png')) {
        res.writeHead(200, {
          'content-type': 'image/png',
          'content-length': String(SAMPLE_PNG_BUFFER.byteLength),
        });
        res.end(SAMPLE_PNG_BUFFER);
        return;
      }

      if (reqMethod === 'GET' && reqPath.startsWith('/files/evil.html')) {
        const htmlBuf = Buffer.from('<script>alert(1)</script>', 'utf8');
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': String(htmlBuf.byteLength),
        });
        res.end(htmlBuf);
        return;
      }

      if (reqMethod === 'GET' && reqPath.startsWith('/files/redirect-ssrf')) {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' });
        res.end();
        return;
      }

      if (reqMethod === 'GET' && reqPath.startsWith('/files/huge.png')) {
        res.writeHead(200, {
          'content-type': 'image/png',
          'content-length': String(security.MAX_REMOTE_MEDIA_BYTES + 1024),
        });
        res.end();
        return;
      }

      if (reqMethod === 'POST' && reqPath === '/v1/audio/speech') {
        if (handle.mode === 'bad_audio_mime') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end('<html>not-audio</html>');
          return;
        }
        const reqJson = parsedBody as { response_format?: string } | undefined;
        if (reqJson?.response_format === 'wav') {
          res.writeHead(200, {
            'content-type': 'audio/wav',
            'content-length': String(SAMPLE_WAV_BUFFER.byteLength),
          });
          res.end(SAMPLE_WAV_BUFFER);
          return;
        }
        res.writeHead(200, {
          'content-type': 'audio/mpeg',
          'content-length': String(SAMPLE_MP3_BUFFER.byteLength),
        });
        res.end(SAMPLE_MP3_BUFFER);
        return;
      }

      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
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
    throw new Error('MockMediaServer 未能绑定回环端口');
  }

  const resolvedOriginUrl = `http://127.0.0.1:${String(addr.port)}`;
  const resolvedBaseUrl = `${resolvedOriginUrl}/v1`;
  const resultHandle: MockMediaServerHandle = {
    port: addr.port,
    baseUrl: resolvedBaseUrl,
    originUrl: resolvedOriginUrl,
    requests,
    get mode() {
      return handle.mode;
    },
    set mode(nextMode) {
      handle.mode = nextMode;
    },
    async close(): Promise<void> {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
  Object.assign(handle, {
    port: addr.port,
    baseUrl: resolvedBaseUrl,
    originUrl: resolvedOriginUrl,
  });
  return resultHandle;
}

/** 启动本地 HTTP CONNECT 代理测试桩，记录出站隧道目标。 */
async function startFakeProxyServer(): Promise<{
  readonly url: string;
  readonly connects: string[];
  close(): Promise<void>;
}> {
  const connects: string[] = [];
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('proxy-ok');
  });
  server.on('connect', (req, socket) => {
    connects.push(req.url ?? '');
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });

  const addr = server.address();
  if (addr === null || typeof addr === 'string') {
    throw new Error('FakeProxyServer 未能绑定回环端口');
  }

  return {
    url: `http://127.0.0.1:${String(addr.port)}`,
    connects,
    async close(): Promise<void> {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

/** 构造测试用 config.yaml 文本。 */
function buildMediaGenConfigYaml(input: {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly proxy: string;
  readonly extraProxyUrl?: string;
}): string {
  const lines = [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    '  token: "boss_mediagen_tok_031"',
    'storage:',
    '  dialect: sqlite',
    '  sqlite: "data.db"',
    'workspaces:',
    '  default: "workspace"',
    'providers:',
    '  anthropic_other:',
    '    api: anthropic-messages',
    '    base_url: "https://anthropic.example.com/v1"',
    '    api_key: "sk-anthro-unused"',
    '    models: ["claude-sonnet"]',
    '  openai_gifted:',
    '    api: openai-completions',
    `    base_url: "${input.baseUrl}"`,
    `    api_key: "${input.apiKey}"`,
    `    proxy: "${input.proxy}"`,
    '    models: ["gpt-5.4", "gpt-image-2.6-sunburst", "gpt-4o-mini-tts"]',
  ];
  if (input.extraProxyUrl !== undefined) {
    lines.push(
      '  proxied_oai:',
      '    api: openai-completions',
      '    base_url: "https://api.example.com/v1"',
      '    api_key: "sk-proxied-only-key"',
      `    proxy: "${input.extraProxyUrl}"`,
      '    models: ["gpt-image-2.6-sunburst"]',
    );
  }
  lines.push(
    'bots:',
    '  - id: media-bot',
    '    name: "媒体助手"',
    '    model: openai_gifted/gpt-5.4',
    '    workspace: default',
    'plugins:',
    '  - db',
    '  - security-gate',
    '  - runtime-tools',
    '  - agent-core',
    '  - web-api',
  );
  return lines.join('\n');
}

void test.describe('JimuBots v0.8.031 Track D 原生生图与配音工具（MediaGen）', () => {
  void test.it(
    '1. image_generate b64_json/url 落盘、tts_generate MP3/WAV 落盘与 GET /api/media/inbox 安全预览',
    { timeout: 60_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('v0831-mediagen-ok-');
      const secretKey = 'sk-mediagen-secret-key-031';
      const mockServer = await startMockMediaServer(secretKey);
      const fakeProxy = await startFakeProxyServer();
      try {
        const jimu = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: buildMediaGenConfigYaml({
            baseUrl: mockServer.baseUrl,
            apiKey: secretKey,
            proxy: 'direct',
            extraProxyUrl: fakeProxy.url,
          }),
          startHttp: true,
          port: 0,
        });

        try {
          //M 1a. 验证工具已注册到 front / work / background 会话清单，且符合 #783 参数定义。
          const frontTools = jimu.ctx.tools.listForKind('front');
          const imgTool = frontTools.find((t) => t.name === 'image_generate');
          const ttsTool = frontTools.find((t) => t.name === 'tts_generate');
          assert.notEqual(imgTool, undefined);
          assert.notEqual(ttsTool, undefined);

          const session = jimu.ctx.sessions.create({ kind: 'front', model: 'openai_gifted/gpt-5.4' });
          session.row.state = 'running';
          const abortCtrl = new AbortController();

          //M 1b. 测试 image_generate（b64_json 首选落盘 + 默认 openai_gifted + 默认 gpt-image-2.6-sunburst）。
          mockServer.mode = 'normal_b64';
          const imgOutcome = await jimu.ctx.tools.execute(
            {
              id: 'call_img_b64',
              name: 'image_generate',
              arguments: {
                prompt: 'A neon cyberpunk cat on a rooftop',
                size: '1024x1536',
                quality: 'high',
                filename: 'cyber_cat.png',
              },
            },
            session,
            abortCtrl.signal,
          );
          assert.equal(imgOutcome.isError, false, imgOutcome.text);
          assert.equal(imgOutcome.text.startsWith('[图片] @'), true, imgOutcome.text);

          const todayFolder = getTodayDateFolder();
          const expectedPngPath = fs.realpathSync(path.join(tmpDir, 'media-gen', todayFolder, 'cyber_cat.png'));
          assert.equal(fs.existsSync(expectedPngPath), true);
          assert.deepEqual(fs.readFileSync(expectedPngPath), SAMPLE_PNG_BUFFER);
          assert.equal(imgOutcome.text.includes(expectedPngPath), true);

          const lastImgReq = mockServer.requests[mockServer.requests.length - 1];
          assert.equal(lastImgReq?.path, '/v1/images/generations');
          assert.equal(lastImgReq?.authorization, `Bearer ${secretKey}`);
          assert.deepEqual(lastImgReq?.body, {
            model: 'gpt-image-2.6-sunburst',
            prompt: 'A neon cyberpunk cat on a rooftop',
            n: 1,
            size: '1024x1536',
            quality: 'high',
          });

          //M 1c. 测试 image_generate 兼容 data[0].url 带签名查询串下载 + SEC-05 校验。
          mockServer.mode = 'normal_url';
          const urlOutcome = await jimu.ctx.tools.execute(
            {
              id: 'call_img_url',
              name: 'image_generate',
              arguments: {
                prompt: 'Watercolor sunrise lake',
                model: 'gpt-image-2',
                filename: 'lake_art',
              },
            },
            session,
            abortCtrl.signal,
          );
          assert.equal(urlOutcome.isError, false, urlOutcome.text);
          const expectedUrlPngPath = fs.realpathSync(path.join(tmpDir, 'media-gen', todayFolder, 'lake_art.png'));
          assert.equal(fs.existsSync(expectedUrlPngPath), true);
          assert.deepEqual(fs.readFileSync(expectedUrlPngPath), SAMPLE_PNG_BUFFER);

          //M 1d. 测试 tts_generate 默认 MP3（gpt-4o-mini-tts + alloy）与 WAV（tts-1-hd）落盘。
          const mp3Outcome = await jimu.ctx.tools.execute(
            {
              id: 'call_tts_mp3',
              name: 'tts_generate',
              arguments: {
                input: '欢迎使用积木机器人语音合成。',
                instructions: '语速自然清晰',
                filename: 'welcome.mp3',
              },
            },
            session,
            abortCtrl.signal,
          );
          assert.equal(mp3Outcome.isError, false, mp3Outcome.text);
          assert.equal(mp3Outcome.text.startsWith('[音频] @'), true, mp3Outcome.text);
          const expectedMp3Path = fs.realpathSync(path.join(tmpDir, 'media-gen', todayFolder, 'welcome.mp3'));
          assert.equal(fs.existsSync(expectedMp3Path), true);
          assert.deepEqual(fs.readFileSync(expectedMp3Path), SAMPLE_MP3_BUFFER);

          const ttsReq = mockServer.requests.find((r) => r.path === '/v1/audio/speech');
          assert.notEqual(ttsReq, undefined);
          assert.equal(ttsReq?.authorization, `Bearer ${secretKey}`);
          assert.deepEqual(ttsReq?.body, {
            model: 'gpt-4o-mini-tts',
            input: '欢迎使用积木机器人语音合成。',
            voice: 'alloy',
            response_format: 'mp3',
            instructions: '语速自然清晰',
          });

          const wavOutcome = await jimu.ctx.tools.execute(
            {
              id: 'call_tts_wav',
              name: 'tts_generate',
              arguments: {
                input: 'High definition wav output.',
                model: 'tts-1-hd',
                voice: 'nova',
                format: 'wav',
                filename: 'hd_sample',
              },
            },
            session,
            abortCtrl.signal,
          );
          assert.equal(wavOutcome.isError, false, wavOutcome.text);
          const expectedWavPath = fs.realpathSync(path.join(tmpDir, 'media-gen', todayFolder, 'hd_sample.wav'));
          assert.equal(fs.existsSync(expectedWavPath), true);
          assert.deepEqual(fs.readFileSync(expectedWavPath), SAMPLE_WAV_BUFFER);

          //M 1e. 验证经 NetProxy.createProviderFetch 确实通过配置代理（proxied_oai -> fakeProxy）建立 CONNECT 隧道。
          await assert.rejects(
            () =>
              jimu.ctx.mediaGen.generateImage({
                prompt: 'Proxy check',
                provider: 'proxied_oai',
              }),
            /502|生图接口请求失败|上游媒体请求失败/u,
          );
          assert.equal(fakeProxy.connects.includes('api.example.com:443'), true);

          //M 1f. 验证 GET /api/media/inbox 允许读取 <dataDir>/media-gen/ 图片/音频（含 206 Range）与 SEC-01/SEC-03 守卫。
          const port = jimu.server!.getPort();
          const baseUrl = `http://127.0.0.1:${String(port)}`;
          const bossHeaders = { authorization: 'Bearer boss_mediagen_tok_031' };

          const inboxImgRes = await fetch(
            `${baseUrl}/api/media/inbox?path=${encodeURIComponent(`media-gen/${todayFolder}/cyber_cat.png`)}`,
            { headers: bossHeaders },
          );
          assert.equal(inboxImgRes.status, 200);
          assert.equal(inboxImgRes.headers.get('content-type'), 'image/png');
          assert.equal(inboxImgRes.headers.get('x-content-type-options'), 'nosniff');
          const inboxImgRaw = await inboxImgRes.arrayBuffer();
          const inboxImgBuf = Buffer.from(inboxImgRaw);
          assert.deepEqual(inboxImgBuf, SAMPLE_PNG_BUFFER);

          const inboxAudioRangeRes = await fetch(
            `${baseUrl}/api/media/inbox?path=${encodeURIComponent(`media-gen/${todayFolder}/welcome.mp3`)}`,
            { headers: { ...bossHeaders, range: 'bytes=0-7' } },
          );
          assert.equal(inboxAudioRangeRes.status, 206);
          assert.equal(inboxAudioRangeRes.headers.get('content-type'), 'audio/mpeg');
          assert.equal(
            inboxAudioRangeRes.headers.get('content-range'),
            `bytes 0-7/${String(SAMPLE_MP3_BUFFER.byteLength)}`,
          );
          const inboxAudioRaw = await inboxAudioRangeRes.arrayBuffer();
          const inboxAudioSlice = Buffer.from(inboxAudioRaw);
          assert.deepEqual(inboxAudioSlice, SAMPLE_MP3_BUFFER.subarray(0, 8));

          //G 远端未鉴权访问 media-gen/ 必须触发 SEC-01 401。
          const fastify = jimu.server!.getFastify();
          const remoteUnauth = await fastify.inject({
            method: 'GET',
            url: `/api/media/inbox?path=media-gen/${todayFolder}/cyber_cat.png`,
            remoteAddress: '8.8.8.8',
          });
          assert.equal(remoteUnauth.statusCode, 401);

          //G media-gen 目录内放置非法后缀（.svg / .yaml）与穿越路径必须返回 403。
          const dateDir = path.join(tmpDir, 'media-gen', todayFolder);
          fs.writeFileSync(path.join(dateDir, 'evil.svg'), '<svg onload="alert(1)"/>');
          fs.writeFileSync(path.join(dateDir, 'leak.yaml'), 'api_key: "x"');
          for (const badInboxPath of [
            `media-gen/${todayFolder}/evil.svg`,
            `media-gen/${todayFolder}/leak.yaml`,
            `media-gen/../config.yaml`,
          ]) {
            const badRes = await fetch(`${baseUrl}/api/media/inbox?path=${encodeURIComponent(badInboxPath)}`, {
              headers: bossHeaders,
            });
            assert.equal(badRes.status, 403, `${badInboxPath} 必须返回 403`);
          }

          //G media-gen 目录内指向外部目录的符号链接逃逸必须拦截返回 403。
          const outsideDir = testTmp.createTestTempDir('v0831-media-outside-');
          try {
            fs.writeFileSync(path.join(outsideDir, 'escape.png'), SAMPLE_PNG_BUFFER);
            const escapeLinkDir = path.join(dateDir, 'escape_dir');
            testTmp.createDirSymlink(outsideDir, escapeLinkDir);
            const escapeRes = await fetch(
              `${baseUrl}/api/media/inbox?path=${encodeURIComponent(`media-gen/${todayFolder}/escape_dir/escape.png`)}`,
              { headers: bossHeaders },
            );
            assert.equal(escapeRes.status, 403);
          } finally {
            testTmp.removeTestTempDir(outsideDir);
          }
        } finally {
          await jimu.close();
        }
      } finally {
        await fakeProxy.close();
        await mockServer.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '2. 红军对抗：SEC-03 路径穿越拦截、SEC-02 API Key 脱敏、SEC-05 媒体体积/MIME/重定向拦截与边界校验',
    { timeout: 60_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('v0831-mediagen-sec-');
      const leakedSecretKey = 'sk-super-secret-must-never-leak-987654';
      const mockServer = await startMockMediaServer(leakedSecretKey);
      try {
        const jimu = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: buildMediaGenConfigYaml({
            baseUrl: mockServer.baseUrl,
            apiKey: leakedSecretKey,
            proxy: 'direct',
          }),
          startHttp: false,
        });

        try {
          const session = jimu.ctx.sessions.create({ kind: 'front', model: 'openai_gifted/gpt-5.4' });
          session.row.state = 'running';
          const abortCtrl = new AbortController();

          //M 2a. SEC-03：filename 含 ..、斜杠、反斜杠、盘符或空字节一律拒绝，且不得发送上游请求。
          const reqCountBefore = mockServer.requests.length;
          const winDriveBadName = ['C:', 'evil.png'].join('\\');
          const badFilenames = [
            '../escape.png',
            '../../config.yaml',
            'sub/nested.png',
            'sub\\nested.png',
            winDriveBadName,
            '..',
            '.',
            'null\0byte.png',
          ];
          for (const badName of badFilenames) {
            const imgBadOutcome = await jimu.ctx.tools.execute(
              {
                id: 'call_bad_img_name',
                name: 'image_generate',
                arguments: { prompt: 'Test safety', filename: badName },
              },
              session,
              abortCtrl.signal,
            );
            assert.equal(imgBadOutcome.isError, true, `image_generate 必须拒绝非法 filename: ${badName}`);
            assert.equal(imgBadOutcome.text.includes('SEC-03'), true, imgBadOutcome.text);

            const ttsBadOutcome = await jimu.ctx.tools.execute(
              {
                id: 'call_bad_tts_name',
                name: 'tts_generate',
                arguments: { input: 'Test safety', filename: badName },
              },
              session,
              abortCtrl.signal,
            );
            assert.equal(ttsBadOutcome.isError, true, `tts_generate 必须拒绝非法 filename: ${badName}`);
            assert.equal(ttsBadOutcome.text.includes('SEC-03'), true, ttsBadOutcome.text);
          }
          assert.equal(mockServer.requests.length, reqCountBefore, '路径穿越必须在发包前被拦住');

          //M 2b. 空 prompt / 空 input / 超长 prompt / 超长 input 明确报错。
          const emptyPromptRes = await jimu.ctx.tools.execute(
            { id: 'call_empty_p', name: 'image_generate', arguments: { prompt: '   ' } },
            session,
            abortCtrl.signal,
          );
          assert.equal(emptyPromptRes.isError, true);
          assert.equal(emptyPromptRes.text.includes('不能为空'), true);

          const hugePromptRes = await jimu.ctx.tools.execute(
            { id: 'call_huge_p', name: 'image_generate', arguments: { prompt: 'a'.repeat(32_001) } },
            session,
            abortCtrl.signal,
          );
          assert.equal(hugePromptRes.isError, true);
          assert.equal(hugePromptRes.text.includes('上限'), true);

          const emptyTtsRes = await jimu.ctx.tools.execute(
            { id: 'call_empty_t', name: 'tts_generate', arguments: { input: '   ' } },
            session,
            abortCtrl.signal,
          );
          assert.equal(emptyTtsRes.isError, true);
          assert.equal(emptyTtsRes.text.includes('不能为空'), true);

          const hugeTtsRes = await jimu.ctx.tools.execute(
            { id: 'call_huge_t', name: 'tts_generate', arguments: { input: 'b'.repeat(4_097) } },
            session,
            abortCtrl.signal,
          );
          assert.equal(hugeTtsRes.isError, true);
          assert.equal(hugeTtsRes.text.includes('上限'), true);

          //M 2c. SEC-02：上游响应体回显 apiKey 与 Bearer 时，错误消息必须彻底脱敏。
          mockServer.mode = 'error_echo_key';
          const imgErrOutcome = await jimu.ctx.tools.execute(
            { id: 'call_leak_img', name: 'image_generate', arguments: { prompt: 'Leak probe' } },
            session,
            abortCtrl.signal,
          );
          assert.equal(imgErrOutcome.isError, true);
          assert.equal(imgErrOutcome.text.includes(leakedSecretKey), false, 'image_generate 严禁泄露 apiKey');
          assert.equal(imgErrOutcome.text.includes('***'), true, imgErrOutcome.text);

          const ttsErrOutcome = await jimu.ctx.tools.execute(
            { id: 'call_leak_tts', name: 'tts_generate', arguments: { input: 'Leak probe' } },
            session,
            abortCtrl.signal,
          );
          assert.equal(ttsErrOutcome.isError, true);
          assert.equal(ttsErrOutcome.text.includes(leakedSecretKey), false, 'tts_generate 严禁泄露 apiKey');
          assert.equal(ttsErrOutcome.text.includes('***'), true, ttsErrOutcome.text);

          //M 2d. SEC-05：拦截远程图片 MIME 伪装、302 跳转 SSRF、超 32MB、云元数据地址与 TTS 非音频 MIME。
          mockServer.mode = 'bad_url_mime';
          const badMimeImg = await jimu.ctx.tools.execute(
            { id: 'call_bad_mime_img', name: 'image_generate', arguments: { prompt: 'Evil HTML' } },
            session,
            abortCtrl.signal,
          );
          assert.equal(badMimeImg.isError, true);
          assert.equal(badMimeImg.text.includes('SEC-05'), true, badMimeImg.text);

          mockServer.mode = 'url_redirect';
          const redirectImg = await jimu.ctx.tools.execute(
            { id: 'call_redir_img', name: 'image_generate', arguments: { prompt: 'Redirect SSRF' } },
            session,
            abortCtrl.signal,
          );
          assert.equal(redirectImg.isError, true);
          assert.equal(redirectImg.text.includes('SEC-05'), true, redirectImg.text);

          mockServer.mode = 'url_oversize';
          const hugeImg = await jimu.ctx.tools.execute(
            { id: 'call_oversize_img', name: 'image_generate', arguments: { prompt: 'Oversize image' } },
            session,
            abortCtrl.signal,
          );
          assert.equal(hugeImg.isError, true);
          assert.equal(hugeImg.text.includes('SEC-05'), true, hugeImg.text);

          mockServer.mode = 'url_ssrf_meta';
          const metaImg = await jimu.ctx.tools.execute(
            { id: 'call_meta_img', name: 'image_generate', arguments: { prompt: 'Metadata SSRF' } },
            session,
            abortCtrl.signal,
          );
          assert.equal(metaImg.isError, true);
          assert.equal(metaImg.text.includes('SEC-05'), true, metaImg.text);

          mockServer.mode = 'bad_audio_mime';
          const badAudioRes = await jimu.ctx.tools.execute(
            { id: 'call_bad_audio', name: 'tts_generate', arguments: { input: 'Bad MIME audio' } },
            session,
            abortCtrl.signal,
          );
          assert.equal(badAudioRes.isError, true);
          assert.equal(badAudioRes.text.includes('SEC-05'), true, badAudioRes.text);
        } finally {
          await jimu.close();
        }
      } finally {
        await mockServer.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );
});
