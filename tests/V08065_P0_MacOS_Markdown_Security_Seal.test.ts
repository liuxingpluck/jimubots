/**
 * V0.8.065 P0 封口回归测试（#394 #395）：
 * 1. Tiptap Markdown 序列化净化（D1/D2）：还原 `&amp;`/`&lt;`/`&gt;`、剥离裸 URL 冗余包裹、还原 `@path` 与 Windows 路径转义；
 * 2. 聊天 Markdown 软换行插件（M1）：普通正文单 `\n` 渲染为 `<br/>`，完整保留代码块、行内代码与表格结构；
 * 3. Memory HTTP 路由权限收口（V1）：`/api/memory/*` 仅放行 `boss_admin`，严格以 403 拒绝 `member` 与 `guest`；
 * 4. 独立知识库服务回环 CSRF / DNS Rebinding 防护（V2/V3）：阻断伪造 `Host` 与跨站 `Origin`/`Sec-Fetch-Site`；
 * 5. `FileTools` 写审批 fail-closed（F7）：`requireWriteApproval: true` 且未挂载 `approval` 服务时抛出 503 `SEC-01` 且绝不落盘；
 * 6. Rust 桌面壳静态契约守卫：`lib.rs` 处理 macOS `RunEvent::Reopen`，`control_api.rs` 杜绝 `without_query[..7]`/`[..8]` 字节切片 panic。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as tiptapMarkdown from '@tiptap/markdown';
import * as tiptapStarterKit from '@tiptap/starter-kit';
import * as cordis from 'cordis';
import * as react from 'react';
import * as reactDomServer from 'react-dom/server';
import * as reactMarkdown from 'react-markdown';
import * as remarkGfm from 'remark-gfm';
import * as kbServerMod from '../apps/knowledge/server/Server.ts';
import * as kbStoreMod from '../apps/knowledge/server/Store.ts';
import * as mainMod from '../src/Main.ts';
import * as pluginsIndex from '../src/plugins/Index.ts';
import * as resourcesMod from '../src/Resources.ts';
import * as serverMod from '../src/Server.ts';
import * as sessionsMod from '../src/Sessions.ts';
import * as toolsMod from '../src/Tools.ts';
import * as checks from '../src/utils/Checks.ts';
import * as security from '../src/utils/Security.ts';
import * as tiptapMarkdownHelper from '../web/TiptapMarkdown.ts';
import * as testTmp from './TestTmp.ts';

/**
 * 构造启用 `memory` 插件与本地 HTTP 服务的隔离测试配置。
 * @returns YAML 配置文本。
 */
function buildMemoryAuthTestYaml(): string {
  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    '  token: "boss-secret-token-v08065"',
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'plugins:',
    '  - db',
    '  - memory',
  ].join('\n');
}

void test.describe('V08065 P0 macOS / Markdown / Security Seal', () => {
  void test.it('1. TiptapMarkdown D1/D2：裸 URL 含 &amp; 与下划线保持干净，@path 与 Windows 路径不误转义', () => {
    const manager = new tiptapMarkdown.MarkdownManager({
      extensions: [
        tiptapStarterKit.StarterKit.configure({
          link: { openOnClick: false, autolink: true },
        }),
      ],
    });

    const queryUrl = 'https://example.com/p?a=1&b=2_c';
    const autolinkDoc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '链接：' },
            {
              type: 'text',
              text: queryUrl,
              marks: [{ type: 'link', attrs: { href: queryUrl } }],
            },
          ],
        },
      ],
    };
    const rawAutolinkMd = manager.serialize(autolinkDoc);
    assert.equal(rawAutolinkMd.includes('&amp;'), true);
    const cleanedAutolink = tiptapMarkdownHelper.cleanSerializedTiptapMarkdown(rawAutolinkMd);
    assert.equal(cleanedAutolink, `链接：${queryUrl}`);
    assert.equal(cleanedAutolink.includes('&amp;'), false);
    assert.equal(cleanedAutolink.includes('\\_'), false);
    assert.equal(cleanedAutolink.includes(']('), false);

    //M @path 引用、Windows 盘符路径、实体表达式均还原，行内代码与围栏代码块保持原样。
    const sampleWinPath = ['C:', 'Users', 'a_b', 'run_test.ts'].join('\\');
    const pathText = `请检查 @/repo/my_file.ts 与 ${sampleWinPath} 以及 a < b && c`;
    const pathDoc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: pathText }],
        },
      ],
    };
    const rawPathMd = manager.serialize(pathDoc);
    const cleanedPath = tiptapMarkdownHelper.cleanSerializedTiptapMarkdown(rawPathMd);
    assert.equal(cleanedPath, pathText);

    //M 具名链接保留链接结构并解码标签内 &amp;，代码块内实体与反斜杠不改动。
    const mixedRaw = [
      '详见 [Docs &amp; Guide](https://example.com/p?a=1&b=2_c)',
      '行内：`@/repo/my\\_file.ts &amp; ok`',
      '```txt',
      'https://example.com/p?a=1&amp;b=2\\_c',
      '@/repo/my\\_file.ts',
      '```',
    ].join('\n');
    assert.equal(
      tiptapMarkdownHelper.cleanSerializedTiptapMarkdown(mixedRaw),
      [
        '详见 [Docs & Guide](https://example.com/p?a=1&b=2_c)',
        '行内：`@/repo/my\\_file.ts &amp; ok`',
        '```txt',
        'https://example.com/p?a=1&amp;b=2\\_c',
        '@/repo/my\\_file.ts',
        '```',
      ].join('\n'),
    );
  });

  void test.it('2. MarkdownContent / remarkSoftBreaks M1：单换行渲染为 <br/> 且保留代码块与表格结构', () => {
    //M 2a. 核验 web/SharedUi.tsx 的 MarkdownContent 已挂载 tiptapMarkdown.remarkSoftBreaks 插件。
    const sharedUiSource = fs.readFileSync(path.resolve(import.meta.dirname, '../web/SharedUi.tsx'), 'utf8');
    assert.equal(sharedUiSource.includes('tiptapMarkdown.remarkSoftBreaks'), true);

    //M 2b. 使用与 MarkdownContent 同款的 react-markdown + remarkGfm + remarkSoftBreaks 渲染验证单换行、代码块与表格。
    const complexMd = [
      '第一行内容\n第二行内容\n第三行内容',
      '',
      '```ts',
      'const line1 = 1;',
      'const line2 = 2;',
      '```',
      '',
      '| 列A | 列B |',
      '| --- | --- |',
      '| 值1 | 值2 |',
    ].join('\n');
    const complexHtml = reactDomServer.renderToStaticMarkup(
      react.createElement(
        reactMarkdown.default,
        { remarkPlugins: [remarkGfm.default, tiptapMarkdownHelper.remarkSoftBreaks] },
        complexMd,
      ),
    );
    assert.match(complexHtml, /第一行内容<br\s*\/>\s*第二行内容<br\s*\/>\s*第三行内容/u);
    assert.match(complexHtml, /<pre><code[^>]*>const line1 = 1;\nconst line2 = 2;\n<\/code><\/pre>/u);
    assert.equal(complexHtml.includes('<table>'), true);
    assert.equal(complexHtml.includes('<td>值1</td>'), true);

    //M 2c. 直接测试 splitSoftBreaks 树变换跳过 code / inlineCode 节点。
    const fakeTree: tiptapMarkdownHelper.MdastLiteNode = {
      type: 'root',
      children: [
        { type: 'paragraph', children: [{ type: 'text', value: 'A\nB' }] },
        { type: 'code', value: 'x\ny' },
        { type: 'inlineCode', value: 'p\nq' },
      ],
    };
    tiptapMarkdownHelper.splitSoftBreaks(fakeTree);
    const paraChildren = fakeTree.children?.[0]?.children ?? [];
    assert.deepEqual(paraChildren, [
      { type: 'text', value: 'A' },
      { type: 'break' },
      { type: 'text', value: 'B' },
    ]);
    assert.equal(fakeTree.children?.[1]?.value, 'x\ny');
    assert.equal(fakeTree.children?.[2]?.value, 'p\nq');
  });

  void test.it('3. Memory HTTP 路由 V1：guest 与 member 一律 403 拒绝，boss_admin 正常放行', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-v08065-mem-auth-');
    try {
      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildMemoryAuthTestYaml(),
        startHttp: false,
      });
      let httpServer: serverMod.JimuHttpServer | undefined;
      try {
        const serveOptions = checks.resolveServeStartupOptions(
          { host: '127.0.0.1', port: 0 },
          jimu.ctx.resources.config,
        );
        httpServer = new serverMod.JimuHttpServer(serveOptions);
        httpServer.setSessionTokenResolver((rawToken: string) => {
          if (rawToken === 'session-member-v08065') {
            return { verified: true, isLocal: false, role: 'member', reason: 'session_member', userId: 'u_member' };
          }
          if (rawToken === 'session-guest-v08065') {
            return { verified: true, isLocal: false, role: 'guest', reason: 'session_guest', userId: 'u_guest' };
          }
          return undefined;
        });
        await jimu.ctx.serial('http/register', httpServer);
        await httpServer.start();

        const fastify = httpServer.getFastify();

        //M 先用 boss_admin 令牌写入一条测试记忆。
        const bossPut = await fastify.inject({
          method: 'POST',
          url: '/api/memory/put',
          remoteAddress: '10.0.0.12',
          headers: { authorization: 'Bearer boss-secret-token-v08065' },
          payload: { docId: 'v08065_doc', title: '管理员私密记忆', content: '仅管理员可见内容', scope: 'global' },
        });
        assert.equal(bossPut.statusCode, 200, bossPut.body);

        const bossSearch = await fastify.inject({
          method: 'GET',
          url: '/api/memory/search?q=%E7%AE%A1%E7%90%86%E5%91%98',
          remoteAddress: '10.0.0.12',
          headers: { authorization: 'Bearer boss-secret-token-v08065' },
        });
        assert.equal(bossSearch.statusCode, 200, bossSearch.body);

        const routesToGuard: ReadonlyArray<{
          readonly method: 'GET' | 'POST';    /** 请求方法 */
          readonly url: string;               /** 路由地址 */
          readonly payload?: Record<string, unknown>;    /** 可选请求体 */
        }> = [
          { method: 'GET', url: '/api/memory/jimumem/status?probe=false' },
          { method: 'GET', url: '/api/memory/search?q=test' },
          { method: 'GET', url: '/api/memory/v08065_doc' },
          { method: 'POST', url: '/api/memory/put', payload: { content: '越权写入' } },
          { method: 'POST', url: '/api/memory/invalidate', payload: { docId: 'v08065_doc' } },
        ];

        for (const nonAdminToken of ['session-member-v08065', 'session-guest-v08065']) {
          for (const route of routesToGuard) {
            const res = await fastify.inject({
              method: route.method,
              url: route.url,
              remoteAddress: '10.0.0.12',
              headers: { authorization: `Bearer ${nonAdminToken}` },
              payload: route.payload,
            });
            assert.equal(res.statusCode, 403, `${nonAdminToken} -> ${route.method} ${route.url}: ${res.body}`);
          }
        }
      } finally {
        if (httpServer !== undefined) {
          await httpServer.close();
        }
        await jimu.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('4. 独立 KB 服务 V2/V3：回环请求强制核验 Host / Origin / Sec-Fetch-Site，阻断 DNS Rebinding 与 CSRF', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-v08065-kb-csrf-');
    try {
      const store = new kbStoreMod.KnowledgeStore({ dataDir: tmpDir });
      let shutdownTriggered = false;
      const kbServer = new kbServerMod.KnowledgeServer({
        store,
        host: '127.0.0.1',
        port: 0,
        token: '',
        dataDirName: 'jimubotsData',
        onShutdownRequested: () => {
          shutdownTriggered = true;
        },
      });
      await kbServer.start();
      try {
        const fastify = kbServer.getFastify();

        //M 4a. DNS Rebinding：伪造 Host 头访问 /api/kb/export 必须被 403 SEC-01 拦下。
        const rebindRes = await fastify.inject({
          method: 'GET',
          url: '/api/kb/export',
          remoteAddress: '127.0.0.1',
          headers: { host: 'evil-rebind.example' },
        });
        assert.equal(rebindRes.statusCode, 403, rebindRes.body);
        assert.equal(rebindRes.json<{ readonly code?: string }>().code, 'SEC-01');

        //M 4b. 跨站 Origin / Sec-Fetch-Site 触发 /api/kb/admin/shutdown 必须 403 拒绝且不触发关停。
        const csrfOriginRes = await fastify.inject({
          method: 'POST',
          url: '/api/kb/admin/shutdown',
          remoteAddress: '127.0.0.1',
          headers: { origin: 'https://evil.example' },
        });
        assert.equal(csrfOriginRes.statusCode, 403, csrfOriginRes.body);

        const csrfSiteRes = await fastify.inject({
          method: 'POST',
          url: '/api/kb/admin/shutdown',
          remoteAddress: '127.0.0.1',
          headers: { 'sec-fetch-site': 'cross-site' },
        });
        assert.equal(csrfSiteRes.statusCode, 403, csrfSiteRes.body);
        assert.equal(shutdownTriggered, false);

        //M 4c. 合法本机回环访问仍正常放行。
        const okRes = await fastify.inject({
          method: 'GET',
          url: '/api/kb/export',
          remoteAddress: '127.0.0.1',
        });
        assert.equal(okRes.statusCode, 200, okRes.body);
      } finally {
        await kbServer.close();
        store.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('5. FileTools #429 可插拔关口：未加载 security-gate 完全放行，加载后 requireWriteApproval=true 拒绝即阻断落盘', async () => {
    const tmpDir = testTmp.createTestTempDir('jimu-v08065-ft-pluggable-');
    try {
      const wsDir = path.join(tmpDir, 'ws_proj');
      fs.mkdirSync(wsDir, { recursive: true });

      //M 5a. 未加载 security-gate（按 #429 显式剥离）：即使配置 requireWriteApproval=true 亦完全放行，不抛 503。
      const ctxNoGate = new cordis.Context();
      try {
        await ctxNoGate.plugin(resourcesMod.Resources, {
          dir: tmpDir,
          configYaml: ['workspaces:', '  proj: ws_proj'].join('\n'),
        });
        await ctxNoGate.plugin(toolsMod.Tools);
        await ctxNoGate.plugin(sessionsMod.Sessions);
        await ctxNoGate.plugin(pluginsIndex.getPlugin('runtime-tools')!, {
          fileTools: { requireWriteApproval: true },
        });
        ctxNoGate.emit('ready', []);

        const session = ctxNoGate.sessions.create({ kind: 'front' });
        session.row.state = 'running';
        const rowTarget = session.row as unknown as Record<string, unknown>;
        rowTarget.workspace = 'proj';
        rowTarget.botId = 'test-bot';

        const okText = await ctxNoGate.fileTools.writeFile({
          session,
          path: 'unloaded-gate-allowed.txt',
          content: 'allowed-without-gate',
        });
        assert.match(okText, /已写入 unloaded-gate-allowed\.txt/u);
        assert.equal(fs.readFileSync(path.join(wsDir, 'unloaded-gate-allowed.txt'), 'utf8'), 'allowed-without-gate');
      } finally {
        await ctxNoGate.fiber.dispose();
      }

      //M 5b. 加载 security-gate 后，requireWriteApproval=true 必须走审批并在拒绝时阻断落盘（SEC-01）。
      const ctxWithGate = new cordis.Context();
      try {
        await ctxWithGate.plugin(resourcesMod.Resources, {
          dir: tmpDir,
          configYaml: ['workspaces:', '  proj: ws_proj'].join('\n'),
        });
        await ctxWithGate.plugin(toolsMod.Tools);
        await ctxWithGate.plugin(sessionsMod.Sessions);
        await ctxWithGate.plugin(pluginsIndex.getPlugin('security-gate')!, { approval: { timeoutMs: 200 } });
        await ctxWithGate.plugin(pluginsIndex.getPlugin('runtime-tools')!, {
          fileTools: { requireWriteApproval: true },
        });
        ctxWithGate.emit('ready', []);

        ctxWithGate.on('approval/requested', (record) => {
          ctxWithGate.approval.decideApproval({
            auth: { verified: true, isLocal: true, role: 'boss_admin', reason: 'token_verified' },
            requestId: record.id,
            approve: false,
            note: '测试拒绝写入',
          });
        });

        const session = ctxWithGate.sessions.create({ kind: 'front' });
        session.row.state = 'running';
        const rowTarget = session.row as unknown as Record<string, unknown>;
        rowTarget.workspace = 'proj';
        rowTarget.botId = 'test-bot';

        await assert.rejects(
          () => ctxWithGate.fileTools.writeFile({ session, path: 'should-not-exist.txt', content: 'blocked' }),
          (caught: unknown) =>
            caught instanceof security.SecurityError && caught.code === 'SEC-01' && caught.statusCode === 403,
        );
        assert.equal(fs.existsSync(path.join(wsDir, 'should-not-exist.txt')), false);
      } finally {
        await ctxWithGate.fiber.dispose();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });

  void test.it('6. Rust 桌面壳静态契约：lib.rs 处理 macOS RunEvent::Reopen 且 control_api.rs 无不安全字节切片', () => {
    const libRsPath = path.resolve(import.meta.dirname, '../apps/shell/src-tauri/src/lib.rs');
    const controlApiRsPath = path.resolve(import.meta.dirname, '../apps/shell/src-tauri/src/control_api.rs');
    const libRs = fs.readFileSync(libRsPath, 'utf8');
    const controlApiRs = fs.readFileSync(controlApiRsPath, 'utf8');

    assert.match(libRs, /#\[cfg\(target_os = "macos"\)\]\s*(?:tauri::)?RunEvent::Reopen\s*\{\s*has_visible_windows/u);
    assert.equal(libRs.includes('show_and_focus_main(app)'), true);

    assert.equal(controlApiRs.includes('without_query[..7]'), false);
    assert.equal(controlApiRs.includes('without_query[..8]'), false);
    assert.equal(controlApiRs.includes('without_query.get(..7)'), true);
    assert.equal(controlApiRs.includes('without_query.get(..8)'), true);
  });
});
