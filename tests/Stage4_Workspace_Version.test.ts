/**
 * Stage 4 版本唯一真相源与 Workspace 只读浏览接口单测：
 * 1. 验证仓根 version.json、src/utils/Version.ts、src/Server.ts 双版本导出及 /api/health 返回；
 * 2. 验证 bun build --compile 编译成单文件可执行程序后脱离仓根与外部 version.json 依然可内嵌读取；
 * 3. 验证 GET /api/workspaces、/tree、/file 正常浏览、目录排前+500条上限、64KB 截断、二进制 \0 检测、SEC-02 脱敏；
 * 4. 验证 SEC-01 未鉴权 401 与 SEC-03 目录穿越/盘符/绝对路径/符号链接逃逸拦截 403/400。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import * as mainMod from '../src/Main.ts';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';
import * as versionMod from '../src/utils/Version.ts';
import * as testTmp from './TestTmp.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** 校验工作区只读接口返回的单条目录/文件项结构。 */
interface WorkspaceTreeEntryResponse {
  name: string;
  path: string;
  kind: 'dir' | 'file';
  size: number;
  updatedAt: number;
}

/**
 * 以强类型返回发送 Fastify GET 注入请求（避免循环内 TS7022 推断报错）。
 * @param input Fastify 实例、目标 URL 与可选请求头/远端 IP（单对象入参 `#783`）。
 * @returns LightMyRequestResponse 响应对象。
 */
async function injectGet(input: {
  readonly fastify: FastifyInstance;
  readonly url: string;
  readonly remoteAddress?: string;
  readonly headers?: Record<string, string>;
}): Promise<LightMyRequestResponse> {
  return input.fastify.inject({
    method: 'GET',
    url: input.url,
    remoteAddress: input.remoteAddress,
    headers: input.headers,
  });
}

void test.describe('仓根 version.json 唯一版本真相源与 /api/health 双版本', () => {
  void test.it('version.json、Version.ts、Server.ts 与 GET /api/health 完全对齐', async () => {
    const versionJsonPath = path.join(REPO_ROOT, 'version.json');
    const diskJson = JSON.parse(fs.readFileSync(versionJsonPath, 'utf8')) as {
      appVersion: string;
      shellVersion: string;
    };
    assert.match(diskJson.appVersion, /^0\.8\.\d{3}$/u);
    assert.match(diskJson.shellVersion, /^0\.8\.\d{3}$/u);

    assert.equal(versionMod.APP_VERSION, diskJson.appVersion);
    assert.equal(versionMod.SHELL_VERSION, diskJson.shellVersion);
    assert.deepEqual(versionMod.getVersionSnapshot(), {
      appVersion: diskJson.appVersion,
      shellVersion: diskJson.shellVersion,
    });
    assert.equal(serverMod.APP_VERSION, versionMod.APP_VERSION);
    assert.equal(serverMod.SHELL_VERSION, versionMod.SHELL_VERSION);

    const srv = new serverMod.JimuHttpServer(
      checks.checkServeOptions({
        host: '127.0.0.1',
        port: 0,
        dataDir: 'jimubotsData',
      }),
    );
    const bound = await srv.start();
    try {
      const healthRes = await fetch(`http://${bound.host}:${bound.port}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as Record<string, unknown>;
      assert.deepEqual(healthJson, {
        ok: true,
        project: 'jimubots',
        engine: 'fastify',
        sourceDir: 'src',
        dataDirName: 'jimubotsData',
        port: bound.port,
        version: diskJson.appVersion,
        shellVersion: diskJson.shellVersion,
      });
    } finally {
      await srv.close();
    }
  });

  void test.it(
    'bun build --compile 单二进制编译后脱离仓根运行仍内嵌可读 version.json',
    { timeout: 60_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-version-bin-');
      try {
        const entryFile = path.join(tmpDir, 'probe-version.ts');
        const isolatedCwd = path.join(tmpDir, 'empty-cwd');
        fs.mkdirSync(isolatedCwd, { recursive: true });
        const versionModuleUrl = path.join(REPO_ROOT, 'src', 'utils', 'Version.ts').split(path.sep).join('/');
        const probeLines = [
          `import * as versionMod from '${versionModuleUrl}';`,
          'console.log(JSON.stringify({',
          '  appVersion: versionMod.APP_VERSION,',
          '  shellVersion: versionMod.SHELL_VERSION,',
          '  snapshot: versionMod.getVersionSnapshot(),',
          '}));',
        ];
        fs.writeFileSync(entryFile, probeLines.join('\n'), 'utf8');

        let exeSuffix = '';
        if (process.platform === 'win32') {
          exeSuffix = '.exe';
        }
        const outBinary = path.join(tmpDir, `probe-version${exeSuffix}`);
        const buildResult = await Bun.build({
          entrypoints: [entryFile],
          target: 'bun',
          compile: {
            outfile: outBinary,
            autoloadDotenv: false,
            autoloadBunfig: false,
          },
        });
        assert.equal(buildResult.success, true, `Bun.build 失败: ${JSON.stringify(buildResult.logs)}`);

        const proc = Bun.spawnSync([outBinary], {
          cwd: isolatedCwd,
          stdout: 'pipe',
          stderr: 'pipe',
        });
        assert.equal(proc.exitCode, 0, `单二进制运行失败: ${proc.stderr.toString()}`);
        const printed = JSON.parse(proc.stdout.toString().trim()) as {
          appVersion: string;
          shellVersion: string;
          snapshot: { appVersion: string; shellVersion: string };
        };
        assert.deepEqual(printed, {
          appVersion: versionMod.APP_VERSION,
          shellVersion: versionMod.SHELL_VERSION,
          snapshot: { appVersion: versionMod.APP_VERSION, shellVersion: versionMod.SHELL_VERSION },
        });
      } finally {
        //G Windows 执行完新编译的 .exe 后 Defender 可能短暂占用句柄，延迟重试清理防 EBUSY 误报。
        try {
          testTmp.removeTestTempDir(tmpDir);
        } catch {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 400);
          });
          try {
            testTmp.removeTestTempDir(tmpDir);
          } catch {
            //G 兜底忽略 Windows 安全软件瞬态句柄占用，不影响临时目录下次清理。
          }
        }
      }
    },
  );
});

void test.describe('Workspace 只读浏览 HTTP 接口（SEC-01 / SEC-02 / SEC-03）', () => {
  void test.it('正常浏览、目录排序与 500 上限、64KB 截断、二进制检测、密钥脱敏与安全拦截全通', async () => {
    const tmpDir = testTmp.createSymlinkTestTempDir('jimu-ws-browse-');
    const dataDir = path.join(tmpDir, 'data');
    const wsDir = path.join(dataDir, 'proj_ws');
    const outsideDir = path.join(tmpDir, 'outside');
    const secretToken = 'ws-browse-token-08001';

    try {
      fs.mkdirSync(path.join(wsDir, 'a_dir'), { recursive: true });
      fs.mkdirSync(path.join(wsDir, 'z_dir'), { recursive: true });
      fs.mkdirSync(path.join(wsDir, 'many_files'), { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      fs.writeFileSync(path.join(wsDir, 'alpha.txt'), 'hello-alpha\n', 'utf8');
      fs.writeFileSync(path.join(wsDir, 'beta.md'), '# Beta Doc\nnormal markdown content\n', 'utf8');
      fs.writeFileSync(path.join(wsDir, 'z_dir', 'nested.txt'), 'inside-nested', 'utf8');
      fs.writeFileSync(path.join(wsDir, 'blob.bin'), Buffer.from([0x41, 0x00, 0x42, 0x43]));

      //M 构造 70KB 多字节文本（含中文字符），测试 64KB 截断且末尾不断裂半个 UTF-8 字符。
      const largeContent = '积木工作区UTF8预览_'.repeat(3500);
      assert.equal(Buffer.byteLength(largeContent, 'utf8') > 64 * 1024, true);
      fs.writeFileSync(path.join(wsDir, 'large.txt'), largeContent, 'utf8');

      //M 构造包含敏感凭证字段的配置与环境变量文件，验证 SEC-02 预览脱敏。
      fs.writeFileSync(
        path.join(wsDir, 'secrets.yaml'),
        [
          'server:',
          '  host: 127.0.0.1',
          '  token: "raw-server-token-leak"',
          'auth:',
          '  password_scrypt: "scrypt$raw-hash-leak"',
          '  password_sha256: "sha256-raw-digest-leak"',
          'providers:',
          '  openai:',
          '    api_key: "sk-raw-openai-leak"',
          '    max_tokens: 4096',
        ].join('\n'),
        'utf8',
      );
      fs.writeFileSync(
        path.join(wsDir, '.env'),
        ['OPENAI_API_KEY=sk-env-raw-leak', 'APP_SECRET=feishu-env-leak', 'PORT=30186'].join('\n'),
        'utf8',
      );
      fs.writeFileSync(
        path.join(wsDir, 'secrets.json'),
        JSON.stringify({
          name: 'proj',
          password_scrypt: 'scrypt$json-leak',
          password_sha256: 'sha256-json-leak',
          api_key: 'sk-json-leak',
        }),
        'utf8',
      );

      //M 构造 510 个文件，验证 /tree 强制 500 条上限。
      for (let idx = 0; idx < 510; idx += 1) {
        const padded = String(idx).padStart(3, '0');
        fs.writeFileSync(path.join(wsDir, 'many_files', `f_${padded}.txt`), padded, 'utf8');
      }

      //M 构造工作区外敏感文件及越界符号链接（目录 + 文件 + 悬空链接）。
      const outsideSecret = path.join(outsideDir, 'secret.txt');
      fs.writeFileSync(outsideSecret, 'OUTSIDE_TOP_SECRET', 'utf8');
      testTmp.createDirSymlink(outsideDir, path.join(wsDir, 'escape-dir'));
      testTmp.createDirSymlink(path.join(outsideDir, 'missing-target'), path.join(wsDir, 'dangling-dir'));
      const hasFileSymlink = testTmp.tryCreateFileSymlink(outsideSecret, path.join(wsDir, 'escape-file.txt'));

      const configYaml = [
        'server:',
        '  host: 127.0.0.1',
        '  port: 0',
        `  token: "${secretToken}"`,
        'plugins:',
        '  - runtime-tools',
        'workspaces:',
        '  proj: proj_ws',
      ].join('\n');

      const app = await mainMod.createApp({
        dataDir,
        configYaml,
        host: '127.0.0.1',
        port: 0,
        token: secretToken,
        startHttp: true,
      });

      try {
        const server = app.server;
        assert.notEqual(server, undefined);
        const fastify = server?.getFastify();
        assert.notEqual(fastify, undefined);
        if (fastify === undefined) return;

        //G 1. SEC-01：远端未带令牌或带错令牌请求全部 401 拦截。
        const remoteUnauthList = await fastify.inject({
          method: 'GET',
          url: '/api/workspaces',
          remoteAddress: '198.51.100.20',
        });
        assert.equal(remoteUnauthList.statusCode, 401);
        assert.equal(remoteUnauthList.json<{ code: string }>().code, 'SEC-01');

        const remoteUnauthTree = await fastify.inject({
          method: 'GET',
          url: '/api/workspaces/proj/tree',
          remoteAddress: '198.51.100.20',
          headers: { authorization: 'Bearer wrong-token' },
        });
        assert.equal(remoteUnauthTree.statusCode, 401);
        assert.equal(remoteUnauthTree.json<{ code: string }>().code, 'SEC-01');

        const remoteUnauthFile = await fastify.inject({
          method: 'GET',
          url: '/api/workspaces/proj/file?path=alpha.txt',
          remoteAddress: '198.51.100.20',
        });
        assert.equal(remoteUnauthFile.statusCode, 401);
        assert.equal(remoteUnauthFile.json<{ code: string }>().code, 'SEC-01');

        //M 2. 经授权远端/本机正常访问 GET /api/workspaces，仅返回授权配置工作区且绝不泄露令牌。
        const authHeaders = { authorization: `Bearer ${secretToken}` };
        const listRes = await fastify.inject({
          method: 'GET',
          url: '/api/workspaces',
          remoteAddress: '198.51.100.20',
          headers: authHeaders,
        });
        assert.equal(listRes.statusCode, 200);
        assert.equal(listRes.body.includes(secretToken), false);
        const listJson = listRes.json<{ ok: boolean; workspaces: Array<{ name: string; root: string }> }>();
        assert.equal(listJson.ok, true);
        assert.equal(listJson.workspaces.some((item) => item.name === 'default'), true);
        const projItem = listJson.workspaces.find((item) => item.name === 'proj');
        assert.notEqual(projItem, undefined);
        assert.equal(projItem?.root, fs.realpathSync(wsDir));

        //M 3. GET /api/workspaces/proj/tree 正常浏览：目录排前、文件排后、按名排序、自动过滤越界符号链接。
        const rootTreeRes = await fastify.inject({
          method: 'GET',
          url: '/api/workspaces/proj/tree',
          remoteAddress: '198.51.100.20',
          headers: authHeaders,
        });
        assert.equal(rootTreeRes.statusCode, 200);
        const rootTreeJson = rootTreeRes.json<{
          ok: boolean;
          workspace: string;
          path: string;
          entries: WorkspaceTreeEntryResponse[];
        }>();
        assert.equal(rootTreeJson.ok, true);
        assert.equal(rootTreeJson.workspace, 'proj');
        assert.equal(rootTreeJson.path, '.');

        const entryNames = rootTreeJson.entries.map((entry) => entry.name);
        assert.equal(entryNames.includes('escape-dir'), false);
        assert.equal(entryNames.includes('dangling-dir'), false);
        assert.equal(entryNames.includes('escape-file.txt'), false);

        const dirEntries = rootTreeJson.entries.filter((entry) => entry.kind === 'dir');
        const fileEntries = rootTreeJson.entries.filter((entry) => entry.kind === 'file');
        assert.deepEqual(
          dirEntries.map((entry) => entry.name),
          ['a_dir', 'many_files', 'z_dir'],
        );
        //M 目录项必须全部排在文件项之前，且文件项自身按名称有序。
        const firstFileIndex = rootTreeJson.entries.findIndex((entry) => entry.kind === 'file');
        assert.equal(firstFileIndex, dirEntries.length);
        const sortedFileNames = [...fileEntries.map((entry) => entry.name)].sort((a, b) => a.localeCompare(b));
        assert.deepEqual(
          fileEntries.map((entry) => entry.name),
          sortedFileNames,
        );
        const alphaEntry = fileEntries.find((entry) => entry.name === 'alpha.txt');
        assert.equal(alphaEntry?.path, 'alpha.txt');
        assert.equal(alphaEntry?.size, Buffer.byteLength('hello-alpha\n', 'utf8'));
        assert.equal(typeof alphaEntry?.updatedAt, 'number');

        //M 子目录浏览与 500 条数量上限验证。
        const subTreeRes = await fastify.inject({
          method: 'GET',
          url: '/api/workspaces/proj/tree?path=z_dir',
          headers: authHeaders,
        });
        assert.equal(subTreeRes.statusCode, 200);
        const subTreeJson = subTreeRes.json<{
          ok: boolean;
          path: string;
          entries: WorkspaceTreeEntryResponse[];
        }>();
        assert.equal(subTreeJson.ok, true);
        assert.equal(subTreeJson.path, 'z_dir');
        assert.equal(subTreeJson.entries.length, 1);
        assert.equal(subTreeJson.entries[0].path, 'z_dir/nested.txt');

        const capTreeRes = await fastify.inject({
          method: 'GET',
          url: '/api/workspaces/proj/tree?path=many_files',
          headers: authHeaders,
        });
        assert.equal(capTreeRes.statusCode, 200);
        const capTreeJson = capTreeRes.json<{ entries: WorkspaceTreeEntryResponse[] }>();
        assert.equal(capTreeJson.entries.length, 500);

        //M 4. GET /api/workspaces/proj/file 正常文本、64KB 截断、二进制 \0 检测与 SEC-02 脱敏验证。
        const normalFileRes = await fastify.inject({
          method: 'GET',
          url: '/api/workspaces/proj/file?path=z_dir/nested.txt',
          headers: authHeaders,
        });
        assert.equal(normalFileRes.statusCode, 200);
        assert.deepEqual(normalFileRes.json(), {
          ok: true,
          workspace: 'proj',
          path: 'z_dir/nested.txt',
          size: Buffer.byteLength('inside-nested', 'utf8'),
          truncated: false,
          binary: false,
          content: 'inside-nested',
        });

        const binaryFileRes = await fastify.inject({
          method: 'GET',
          url: '/api/workspaces/proj/file?path=blob.bin',
          headers: authHeaders,
        });
        assert.equal(binaryFileRes.statusCode, 200);
        assert.deepEqual(binaryFileRes.json(), {
          ok: true,
          workspace: 'proj',
          path: 'blob.bin',
          size: 4,
          truncated: false,
          binary: true,
          content: '',
        });

        const largeFileRes = await fastify.inject({
          method: 'GET',
          url: '/api/workspaces/proj/file?path=large.txt',
          headers: authHeaders,
        });
        assert.equal(largeFileRes.statusCode, 200);
        const largeFileJson = largeFileRes.json<{
          ok: boolean;
          size: number;
          truncated: boolean;
          binary: boolean;
          content: string;
        }>();
        assert.equal(largeFileJson.ok, true);
        assert.equal(largeFileJson.size, Buffer.byteLength(largeContent, 'utf8'));
        assert.equal(largeFileJson.truncated, true);
        assert.equal(largeFileJson.binary, false);
        assert.equal(Buffer.byteLength(largeFileJson.content, 'utf8') <= 64 * 1024, true);
        assert.equal(largeFileJson.content.includes('\uFFFD'), false);

        for (const secretFileName of ['secrets.yaml', '.env', 'secrets.json']) {
          const secRes = await injectGet({
            fastify,
            url: `/api/workspaces/proj/file?path=${encodeURIComponent(secretFileName)}`,
            headers: authHeaders,
          });
          assert.equal(secRes.statusCode, 200);
          const secBody = secRes.json<{ content: string }>();
          assert.equal(secBody.content.includes('raw-server-token-leak'), false);
          assert.equal(secBody.content.includes('scrypt$raw-hash-leak'), false);
          assert.equal(secBody.content.includes('sha256-raw-digest-leak'), false);
          assert.equal(secBody.content.includes('sk-raw-openai-leak'), false);
          assert.equal(secBody.content.includes('sk-env-raw-leak'), false);
          assert.equal(secBody.content.includes('feishu-env-leak'), false);
          assert.equal(secBody.content.includes('scrypt$json-leak'), false);
          assert.equal(secBody.content.includes('sha256-json-leak'), false);
          assert.equal(secBody.content.includes('sk-json-leak'), false);
          assert.equal(secBody.content.includes('***'), true);
        }
        const yamlPreview = await fastify.inject({
          method: 'GET',
          url: '/api/workspaces/proj/file?path=secrets.yaml',
          headers: authHeaders,
        });
        assert.equal(yamlPreview.json<{ content: string }>().content.includes('max_tokens: 4096'), true);

        //G 5. SEC-03：拦截目录穿越 ..、盘符、绝对路径、符号链接逃逸及缺失/非法参数。
        const winDrivePayload = ['C', ':', '\\', 'Windows\\win.ini'].join('');
        const winDriveRelPayload = ['C', ':', 'foo.txt'].join('');
        const posixAbsPayload = ['/', 'etc', '/passwd'].join('');
        const backslashPayload = ['\\', 'Windows', '\\', 'System32'].join('');

        const traversalTargets = [
          '../outside',
          'z_dir/../../outside',
          winDrivePayload,
          winDriveRelPayload,
          posixAbsPayload,
          backslashPayload,
          'escape-dir',
        ];
        for (const badTarget of traversalTargets) {
          const badTreeRes = await injectGet({
            fastify,
            url: `/api/workspaces/proj/tree?path=${encodeURIComponent(badTarget)}`,
            headers: authHeaders,
          });
          assert.equal(badTreeRes.statusCode, 403, `tree 应拦截 403: ${badTarget}`);
          assert.equal(badTreeRes.json<{ code: string }>().code, 'SEC-03');
        }

        const fileAttacks = [
          '../outside/secret.txt',
          'z_dir/../../outside/secret.txt',
          winDrivePayload,
          winDriveRelPayload,
          posixAbsPayload,
          backslashPayload,
          'escape-dir/secret.txt',
        ];
        if (hasFileSymlink) {
          fileAttacks.push('escape-file.txt');
        }
        for (const badFile of fileAttacks) {
          const badFileRes = await injectGet({
            fastify,
            url: `/api/workspaces/proj/file?path=${encodeURIComponent(badFile)}`,
            headers: authHeaders,
          });
          assert.equal(badFileRes.statusCode, 403, `file 应拦截 403: ${badFile}`);
          assert.equal(badFileRes.json<{ code: string }>().code, 'SEC-03');
        }

        const missingParamRes = await fastify.inject({
          method: 'GET',
          url: '/api/workspaces/proj/file',
          headers: authHeaders,
        });
        assert.equal(missingParamRes.statusCode, 400);
        assert.equal(missingParamRes.json<{ code: string }>().code, 'SEC-03');

        const emptyParamRes = await fastify.inject({
          method: 'GET',
          url: '/api/workspaces/proj/file?path=',
          headers: authHeaders,
        });
        assert.equal(emptyParamRes.statusCode, 400);
        assert.equal(emptyParamRes.json<{ code: string }>().code, 'SEC-03');

        const treeOnFileRes = await fastify.inject({
          method: 'GET',
          url: '/api/workspaces/proj/tree?path=alpha.txt',
          headers: authHeaders,
        });
        assert.equal(treeOnFileRes.statusCode, 400);
        assert.equal(treeOnFileRes.json<{ code: string }>().code, 'SEC-03');

        const fileOnDirRes = await fastify.inject({
          method: 'GET',
          url: '/api/workspaces/proj/file?path=z_dir',
          headers: authHeaders,
        });
        assert.equal(fileOnDirRes.statusCode, 400);
        assert.equal(fileOnDirRes.json<{ code: string }>().code, 'SEC-03');

        const badWsNameRes = await fastify.inject({
          method: 'GET',
          url: '/api/workspaces/..%2Foutside/tree',
          headers: authHeaders,
        });
        assert.equal(badWsNameRes.statusCode, 403);
        assert.equal(badWsNameRes.json<{ code: string }>().code, 'SEC-03');

        const unknownWsRes = await fastify.inject({
          method: 'GET',
          url: '/api/workspaces/not_registered/tree',
          headers: authHeaders,
        });
        assert.equal(unknownWsRes.statusCode, 404);
        assert.equal(unknownWsRes.json<{ code: string }>().code, 'SEC-03');
      } finally {
        await app.close();
      }
    } finally {
      testTmp.removeTestTempDir(tmpDir);
    }
  });
});
