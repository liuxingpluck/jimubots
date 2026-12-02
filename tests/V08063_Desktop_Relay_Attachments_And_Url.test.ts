/**
 * V0.8.063 桌面端（web-ui）→ Relay 附件落盘、Tiptap 裸 URL 净化与多段回复 Markdown 渲染回归测试（#391 #392 #393 #394）：
 * 1. `POST /api/message` 携带 Base64 PNG 粘贴截图转发至外部 Relay 节点（XiaoHe）时，完整落盘至
 *    `<dataDir>/channels/web/files/<YYYY-MM-DD>/<shortSha8>_<safeName>`，回填 `localPath` 并追加 `[图片] @<path>`；
 * 2. 路径穿越文件名（如 `../../evil.png`）经净化并经 `resolveSafeWorkspacePath` 严格囚禁于 `channels/web/files/` 内；
 * 3. `dataBase64` 非图片附件落盘追加 `[文件] @<path>`，且正文已有同路径时不重复追加；
 * 4. Tiptap `@tiptap/markdown` + `cleanSerializedTiptapMarkdown` 保留裸 URL 下划线与原样链接（零 `\_`、零 `[url](url)`）；
 * 5. `web/Main.tsx` 多段回执 preamble 通过 `<sharedUi.MarkdownContent>` 渲染 Markdown 而非纯文本。
 */
import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as tiptapMarkdown from '@tiptap/markdown';
import * as tiptapStarterKit from '@tiptap/starter-kit';
import * as mainMod from '../src/Main.ts';
import * as relayAttachments from '../src/plugins/collab/RelayAttachments.ts';
import * as pluginsIndex from '../src/plugins/Index.ts';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';
import * as tiptapMarkdownHelper from '../web/TiptapMarkdown.ts';
import * as testTmp from './TestTmp.ts';

/** 构造最小合法 1x1 透明 PNG 二进制样本（用于端到端字节与 SHA-256 精确核对）。 */
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

/**
 * 构造启用 `web-api`、`agent-core` 与 `collab`（含 `exclusive_bots: xiaohe -> XiaoHe`）的隔离测试配置 YAML。
 * @returns YAML 配置文本。
 */
function buildDesktopRelayTestYaml(): string {
  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    '  token: ""',
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'workspaces:',
    '  proj: proj_files',
    'bots:',
    '  - id: xiaohe',
    '    name: 小贺',
    '    model: mock/echo',
    '    workspace: proj',
    'plugins:',
    '  - db',
    '  - runtime-tools',
    '  - mock-echo',
    '  - agent-core',
    '  - web-api',
    'relay:',
    '  exclusive_bots:',
    '    - bot: xiaohe',
    '      helper: XiaoHe',
  ].join('\n');
}

/**
 * 构造带真实 HTTP 路由（`POST /api/message` 与 `GET /api/relay/inbox`）的隔离测试应用。
 * @param dataDir 临时隔离数据目录绝对路径。
 * @returns 启动后的应用与关闭句柄。
 */
async function createDesktopRelayApp(dataDir: string): Promise<{
  readonly jimu: mainMod.JimuApp;          /** 核心应用实例 */
  readonly httpServer: serverMod.JimuHttpServer;    /** 本地 Fastify 服务 */
  close(): Promise<void>;                  /** 清理释放句柄 */
}> {
  const jimu = await mainMod.createApp({
    dataDir,
    configYaml: buildDesktopRelayTestYaml(),
    startHttp: false,
  });

  let httpServer: serverMod.JimuHttpServer | undefined;
  try {
    await jimu.ctx.plugin(pluginsIndex.getPlugin('collab')!);
    const serveOptions = checks.resolveServeStartupOptions({ host: '127.0.0.1', port: 0 }, jimu.ctx.resources.config);
    httpServer = new serverMod.JimuHttpServer(serveOptions);
    await jimu.ctx.serial('http/register', httpServer);
    await httpServer.start();

    const startedServer = httpServer;
    return {
      jimu,
      httpServer: startedServer,
      async close(): Promise<void> {
        await startedServer.close();
        await jimu.close();
      },
    };
  } catch (err: unknown) {
    if (httpServer !== undefined) {
      await httpServer.close();
    }
    await jimu.close();
    throw err;
  }
}

void test.describe('V08063 Desktop -> Relay 附件落盘与 Tiptap 裸 URL 净化回归', () => {
  void test.it(
    '1. POST /api/message 携带 Base64 PNG 转发至 XiaoHe：落盘 channels/web/files/YYYY-MM-DD、回填 localPath 并追加 [图片] @path',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v08063-img-');
      try {
        const env = await createDesktopRelayApp(tmpDir);
        try {
          const originalBytes = Buffer.from(SAMPLE_PNG_BASE64, 'base64');
          const expectedSha256 = crypto.createHash('sha256').update(originalBytes).digest('hex');
          const dataUrl = `data:image/png;base64,${SAMPLE_PNG_BASE64}`;

          const sendRes = await env.httpServer.getFastify().inject({
            method: 'POST',
            url: '/api/message',
            payload: {
              bot: 'xiaohe',
              text: '请看这张桌面截图',
              attachments: [
                {
                  id: 'att_png_1',
                  name: 'screenshot-142501.png',
                  mimeType: 'image/png',
                  size: originalBytes.byteLength,
                  kind: 'image',
                  dataUrl,
                },
              ],
            },
          });
          assert.equal(sendRes.statusCode, 200, sendRes.body);
          const sendJson = sendRes.json<{
            readonly ok: boolean;
            readonly routedTo?: string;
            readonly relayMessageId?: number;
          }>();
          assert.equal(sendJson.ok, true);
          assert.equal(sendJson.routedTo, 'XiaoHe');
          assert.equal(typeof sendJson.relayMessageId, 'number');

          const inboxRes = await env.httpServer.getFastify().inject({
            method: 'GET',
            url: '/api/relay/inbox?workerId=XiaoHe&state=pending',
          });
          assert.equal(inboxRes.statusCode, 200, inboxRes.body);
          const inboxJson = inboxRes.json<{
            readonly ok: boolean;
            readonly items: ReadonlyArray<{
              readonly id: number;
              readonly text: string;
              readonly attachments: ReadonlyArray<{
                readonly name: string;
                readonly mimeType: string;
                readonly sizeBytes: number;
                readonly sha256: string;
                readonly localPath?: string;
              }>;
            }>;
          }>();
          assert.equal(inboxJson.ok, true);
          assert.equal(inboxJson.items.length, 1);

          const relayMsg = inboxJson.items[0];
          assert.notEqual(relayMsg, undefined);
          assert.equal(relayMsg.attachments.length, 1);

          const att = relayMsg.attachments[0];
          assert.notEqual(att, undefined);
          assert.equal(att.mimeType, 'image/png');
          assert.equal(att.sizeBytes, originalBytes.byteLength);
          assert.equal(att.sha256, expectedSha256);
          assert.equal(typeof att.localPath, 'string');

          const localPath = att.localPath as string;
          const expectedRoot = fs.realpathSync(path.join(tmpDir, 'channels', 'web', 'files'));
          assert.equal(localPath.startsWith(expectedRoot + path.sep), true);
          assert.equal(path.basename(localPath), `${expectedSha256.slice(0, 8)}_screenshot-142501.png`);
          assert.equal(fs.existsSync(localPath), true);

          const diskBytes = fs.readFileSync(localPath);
          assert.deepEqual(diskBytes, originalBytes);
          const diskSha = crypto.createHash('sha256').update(diskBytes).digest('hex');
          assert.equal(diskSha, expectedSha256);

          assert.equal(relayMsg.text.includes('请看这张桌面截图'), true);
          assert.equal(relayMsg.text.includes(`[图片] @${localPath}`), true);
        } finally {
          await env.close();
        }
      } finally {
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '2. 路径穿越文件名（../../evil.png）经净化并严格囚禁于 channels/web/files/ 内，且支持 dataBase64 非图片文件',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v08063-jail-');
      try {
        const env = await createDesktopRelayApp(tmpDir);
        try {
          const pngBytes = Buffer.from(SAMPLE_PNG_BASE64, 'base64');
          const expectedPngSha = crypto.createHash('sha256').update(pngBytes).digest('hex');

          //M 2a. 通过桌面端 POST /api/message 发送 ../../evil.png，必须被安全净化且留在 channels/web/files/ 下。
          const sendRes = await env.httpServer.getFastify().inject({
            method: 'POST',
            url: '/api/message',
            payload: {
              bot: 'xiaohe',
              text: '测试穿越文件名',
              attachments: [
                {
                  id: 'att_evil_1',
                  name: '../../evil.png',
                  mimeType: 'image/png',
                  size: pngBytes.byteLength,
                  kind: 'image',
                  dataUrl: `data:image/png;base64,${SAMPLE_PNG_BASE64}`,
                },
              ],
            },
          });
          assert.equal(sendRes.statusCode, 200, sendRes.body);

          const inbox = await env.jimu.ctx.relay.pollInbox({ workerId: 'XiaoHe', state: 'pending' });
          assert.equal(inbox.items.length, 1);
          const jailedPath = inbox.items[0]?.attachments[0]?.localPath ?? '';
          const webFilesRoot = fs.realpathSync(path.join(tmpDir, 'channels', 'web', 'files'));
          assert.equal(jailedPath.startsWith(webFilesRoot + path.sep), true);
          assert.equal(jailedPath.includes('..'), false);
          assert.equal(fs.readFileSync(jailedPath).equals(pngBytes), true);
          assert.equal(path.basename(jailedPath).startsWith(`${expectedPngSha.slice(0, 8)}_`), true);

          //M 2b. 直接调用 sanitizeRelayAttachmentFileName & persistRelayAttachments 核验穿越字符彻底剥离。
          const sanitizedEvil = relayAttachments.sanitizeRelayAttachmentFileName('../../evil.png', 'image/png');
          assert.equal(sanitizedEvil, 'evil.png');
          const sanitizedWin = relayAttachments.sanitizeRelayAttachmentFileName('..\\..\\..\\etc\\passwd', 'image/png');
          assert.equal(sanitizedWin, 'passwd.png');
          assert.equal(relayAttachments.sanitizeRelayAttachmentFileName('..', 'image/png'), 'attachment.png');

          //M 2c. 非图片附件通过 dataBase64 入队落盘，生成 [文件] @<localPath> 标记，且重复路径不重复追加。
          const pdfBytes = Buffer.from('%PDF-1.4\nhello\n', 'utf8');
          const pdfSha = crypto.createHash('sha256').update(pdfBytes).digest('hex');
          const pdfMsg = await env.jimu.ctx.relay.enqueueInbound({
            toWorker: 'XiaoHe',
            text: '请审阅这份方案',
            attachments: [
              {
                name: 'proposal.pdf',
                mimeType: 'application/pdf',
                sizeBytes: pdfBytes.byteLength,
                dataBase64: pdfBytes.toString('base64'),
              },
            ],
          });
          const pdfLocalPath = pdfMsg.attachments[0]?.localPath ?? '';
          assert.equal(pdfLocalPath.startsWith(webFilesRoot + path.sep), true);
          assert.equal(path.basename(pdfLocalPath), `${pdfSha.slice(0, 8)}_proposal.pdf`);
          assert.deepEqual(fs.readFileSync(pdfLocalPath), pdfBytes);
          assert.equal(pdfMsg.text.includes(`[文件] @${pdfLocalPath}`), true);

          //M 2d. 若正文已包含同一路径，不再重复追加标记行。
          const deduped = relayAttachments.persistRelayAttachments({
            dataDir: tmpDir,
            inputs: [
              {
                name: 'proposal.pdf',
                mimeType: 'application/pdf',
                sizeBytes: pdfBytes.byteLength,
                dataBase64: pdfBytes.toString('base64'),
              },
            ],
            validated: [
              {
                name: 'proposal.pdf',
                mimeType: 'application/pdf',
                sizeBytes: pdfBytes.byteLength,
                sha256: pdfSha,
              },
            ],
            text: `已附带 [文件] @${pdfLocalPath}`,
            timestampMs: pdfMsg.createdAt,
          });
          assert.equal(deduped.text, `已附带 [文件] @${pdfLocalPath}`);
        } finally {
          await env.close();
        }
      } finally {
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it('3. Tiptap Markdown 序列化保留裸 URL 下划线且不包裹冗余 [url](url)', () => {
    const manager = new tiptapMarkdown.MarkdownManager({
      extensions: [
        tiptapStarterKit.StarterKit.configure({
          link: { openOnClick: false, autolink: true },
        }),
      ],
    });
    const targetUrl = 'https://192.168.200.1:9325/?token=abc_def_123';

    //M 3a. 模拟粘贴裸 URL 后被 Tiptap Link autolink 标记的 ProseMirror 文档。
    const autolinkDoc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '请打开 ' },
            {
              type: 'text',
              text: targetUrl,
              marks: [{ type: 'link', attrs: { href: targetUrl } }],
            },
            { type: 'text', text: ' 查看' },
          ],
        },
      ],
    };
    const rawAutolinkMd = manager.serialize(autolinkDoc);
    assert.equal(rawAutolinkMd.includes('\\_'), true);
    assert.equal(rawAutolinkMd.includes(`[https://`), true);

    const cleanedAutolink = tiptapMarkdownHelper.cleanSerializedTiptapMarkdown(rawAutolinkMd);
    assert.equal(cleanedAutolink, `请打开 ${targetUrl} 查看`);
    assert.equal(cleanedAutolink.includes('\\_'), false);
    assert.equal(cleanedAutolink.includes(']('), false);

    //M 3b. 模拟未自动链接的纯文本裸 URL（含多个下划线）。
    const plainUrlDoc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: `登录地址：${targetUrl}` }],
        },
      ],
    };
    const rawPlainMd = manager.serialize(plainUrlDoc);
    assert.equal(rawPlainMd.includes('\\_'), true);
    const cleanedPlain = tiptapMarkdownHelper.cleanSerializedTiptapMarkdown(rawPlainMd);
    assert.equal(cleanedPlain, `登录地址：${targetUrl}`);

    //M 3c. 保留具名 Markdown 链接、图片语法、行内代码与围栏代码块不受影响。
    const mixedInput = [
      '访问 [登录入口](https://192.168.200.1:9325/?token=abc_def_123) 与 ![https://a.com/x.png](https://a.com/x.png)',
      '行内代码示例：`[https://a.com/x\\_1](https://a.com/x_1)`',
      '```md',
      '[https://b.com/y\\_2](https://b.com/y_2)',
      '```',
      '裸链接：[https://en.wikipedia.org/wiki/Foo\\_(bar)](https://en.wikipedia.org/wiki/Foo_(bar))',
    ].join('\n');
    const cleanedMixed = tiptapMarkdownHelper.cleanSerializedTiptapMarkdown(mixedInput);
    assert.equal(
      cleanedMixed,
      [
        '访问 [登录入口](https://192.168.200.1:9325/?token=abc_def_123) 与 ![https://a.com/x.png](https://a.com/x.png)',
        '行内代码示例：`[https://a.com/x\\_1](https://a.com/x_1)`',
        '```md',
        '[https://b.com/y\\_2](https://b.com/y_2)',
        '```',
        '裸链接：https://en.wikipedia.org/wiki/Foo_(bar)',
      ].join('\n'),
    );
  });

  void test.it('4. web/Main.tsx 多段回执 preamble 使用 MarkdownContent 渲染（#394）', () => {
    const mainSource = fs.readFileSync(path.resolve(import.meta.dirname, '../web/Main.tsx'), 'utf8');
    const preambleIdx = mainSource.indexOf('className="jb-assistant-preamble"');
    assert.equal(preambleIdx > 0, true);
    const snippet = mainSource.slice(preambleIdx, preambleIdx + 180);
    assert.equal(snippet.includes('<sharedUi.MarkdownContent markdownText={preambleText} />'), true);
  });
});
