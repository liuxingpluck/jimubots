/**
 * Stage 6 CTList 多账号与 AI Worker Token 根目录树隔离验收单测（#958）：
 * 1. `boss_admin`（含本机回环、固定主令牌与管理员账号）查看与修改全部目录始终无限制；
 * 2. 带 `ctlistAllowedRootIds: [rootA]` 的 `member` 账号仅可见 `rootA` 及其子孙节点，
 *    跨目录读写/删/建块/建顶层任务/跨树移动全部 403 `FORBIDDEN_SCOPE`，清空限制后恢复全局可见；
 * 3. 带 `allowedRootIds: [rootA]` 的 `chk_tok_` Worker Token 仅可操作 `rootA` 子树，
 *    越界访问 `rootB` 返回 403 `FORBIDDEN_SCOPE`，且持久化到 `tokens.json`；
 * 4. 未配置 `allowedRootIds` 的 `member` 账号与旧版 Worker Token 100% 向后兼容；SSE 事件过滤防跨目录泄露。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import * as authPlugin from '../src/plugins/auth/index.ts';
import * as ctlistPlugin from '../src/plugins/ctlist/index.ts';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';
import * as testTmp from './TestTmp.ts';

/** 清单列表响应体结构。 */
interface ScopeListResponse {
  readonly ok: boolean;                             /** 请求成功标志 */
  readonly count: number;                           /** 返回条目数 */
  readonly items: ctlistPlugin.ChecklistItem[];     /** 可见清单条目列表 */
  readonly scopedRootIds?: readonly string[];       /** 受限模式下的授权根目录列表 */
}

/** 单条清单项响应体结构。 */
interface ScopeItemResponse {
  readonly ok: boolean;                           /** 请求成功标志 */
  readonly item: ctlistPlugin.ChecklistItem;      /** 目标清单条目 */
}

/** 块操作响应体结构。 */
interface ScopeBlockResponse {
  readonly ok: boolean;                             /** 请求成功标志 */
  readonly item: ctlistPlugin.ChecklistItem;        /** 更新后的清单项 */
  readonly block: ctlistPlugin.ChecklistBlock;      /** 目标块记录 */
}

/** 错误响应体结构。 */
interface ScopeErrorResponse {
  readonly ok: boolean;       /** 请求失败标志 */
  readonly code?: string;     /** 机器可读错误码 */
  readonly error: string;     /** 错误说明文本 */
}

/** 当前范围查询接口响应结构。 */
interface ScopeInfoResponse {
  readonly ok: boolean;                         /** 请求成功标志 */
  readonly restricted: boolean;                 /** 是否处于受限子树模式 */
  readonly scopedRootIds: readonly string[];    /** 受限根目录 ID 列表 */
  readonly role: string;                        /** 当前身份角色 */
}

/** Worker 令牌签发响应体结构。 */
interface WorkerTokenIssueResponse {
  readonly ok: boolean;                                        /** 请求成功标志 */
  readonly token: string;                                      /** 明文 chk_tok_ 令牌 */
  readonly record: ctlistPlugin.PublicChecklistWorkerToken;    /** 公开令牌元数据 */
}

/**
 * 构造含 `db`、`auth`、`ctlist` 的隔离测试 YAML 配置。
 * @param bossToken 远端管理员固定主令牌。
 * @returns YAML 配置文本。
 */
function buildScopeTestYaml(bossToken: string): string {
  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${bossToken}"`,
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'plugins:',
    '  - db',
    '  - auth',
    '  - ctlist',
  ].join('\n');
}

/**
 * 启动含 `db` + `auth` + `ctlist` 的无端口 Fastify inject 隔离测试环境。
 * @param envSpec 测试数据目录与远端管理员令牌。
 * @returns 应用实例、HTTP 服务实例与清理回调。
 */
async function createScopeTestEnv(envSpec: {
  readonly dataDir: string;      /** 隔离临时数据目录 */
  readonly bossToken: string;    /** 固定主鉴权令牌 */
}): Promise<{
  readonly jimu: mainMod.JimuApp;
  readonly httpServer: serverMod.JimuHttpServer;
  close(): Promise<void>;
}> {
  const yamlText = buildScopeTestYaml(envSpec.bossToken);
  fs.writeFileSync(path.join(envSpec.dataDir, 'config.yaml'), yamlText, 'utf8');
  const jimu = await mainMod.createApp({
    dataDir: envSpec.dataDir,
    configYaml: yamlText,
    startHttp: false,
  });

  try {
    const serveOptions = checks.resolveServeStartupOptions({ host: '127.0.0.1', port: 0 }, jimu.ctx.resources.config);
    const httpServer = new serverMod.JimuHttpServer(serveOptions);
    await jimu.ctx.serial('http/register', httpServer);
    return {
      jimu,
      httpServer,
      async close(): Promise<void> {
        await httpServer.close();
        await jimu.close();
      },
    };
  } catch (thrownError: unknown) {
    await jimu.close();
    throw thrownError;
  }
}

void test.describe('Stage 6 CTList 多账号与 Worker Token 目录树隔离（#958）', () => {
  void test.it(
    '1. boss_admin 无限制 + 受限 member 账号子树隔离、写保护、清空恢复与向后兼容',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('ctlist-scope-users');
      const bossFixedToken = 'boss-scope-fixed-token-958';
      const env = await createScopeTestEnv({ dataDir: tmpDir, bossToken: bossFixedToken });

      try {
        const fastifyApp = env.httpServer.getFastify();
        const remoteAddr = '10.20.30.40';
        const bossHeaders = { authorization: `Bearer ${bossFixedToken}` };

        //M 1a. 准备两棵独立目录树：rootA -> childA1 -> grandChildA1，以及 rootB -> childB1（含块）。
        const rootARes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/ctlist/items',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { title: '目录 A：朋友项目' },
        });
        assert.equal(rootARes.statusCode, 201);
        const rootA = rootARes.json<ScopeItemResponse>().item;

        const childA1Res = await fastifyApp.inject({
          method: 'POST',
          url: '/api/ctlist/items',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { title: '目录 A 子任务 1', parentId: rootA.id },
        });
        assert.equal(childA1Res.statusCode, 201);
        const childA1 = childA1Res.json<ScopeItemResponse>().item;

        const grandA1Res = await fastifyApp.inject({
          method: 'POST',
          url: '/api/ctlist/items',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { title: '目录 A 孙任务 1', parentId: childA1.id },
        });
        assert.equal(grandA1Res.statusCode, 201);
        const grandA1 = grandA1Res.json<ScopeItemResponse>().item;

        const rootBRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/ctlist/items',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { title: '目录 B：老板私密项目', content: '私密初始正文' },
        });
        assert.equal(rootBRes.statusCode, 201);
        const rootB = rootBRes.json<ScopeItemResponse>().item;
        const rootBBlockId = rootB.blocks[0]?.id ?? '';
        assert.ok(rootBBlockId.length > 0);

        const childB1Res = await fastifyApp.inject({
          method: 'POST',
          url: '/api/ctlist/items',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { title: '目录 B 子任务 1', parentId: rootB.id },
        });
        assert.equal(childB1Res.statusCode, 201);
        const childB1 = childB1Res.json<ScopeItemResponse>().item;

        //M 1b. 创建老板账号（boss_admin）、受限朋友账号（仅 rootA）与未限目录旧兼容成员账号。
        const bossUserRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/users',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: {
            username: 'boss_owner',
            password: 'boss-password-123',
            displayName: '老板',
            role: 'boss_admin',
            ctlistAllowedRootIds: [rootA.id],
          },
        });
        assert.equal(bossUserRes.statusCode, 201);

        const friendUserRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/users',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: {
            username: 'friend_a',
            password: 'friend-password-123',
            displayName: '朋友 A',
            role: 'member',
            meta: { note: 'keep-me' },
            ctlistAllowedRootIds: [`  ${rootA.id}  `, rootA.id, ''],
          },
        });
        assert.equal(friendUserRes.statusCode, 201);
        const friendUser = friendUserRes.json<{ ok: boolean; user: authPlugin.PublicUser }>().user;
        assert.deepEqual(friendUser.meta.ctlistAllowedRootIds, [rootA.id]);
        assert.equal(friendUser.meta.note, 'keep-me');

        const legacyMemberRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/users',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: {
            username: 'legacy_member',
            password: 'legacy-password-123',
            displayName: '未限成员',
            role: 'member',
          },
        });
        assert.equal(legacyMemberRes.statusCode, 201);

        //M 1c. 分别登录拿到三个账号的 jbs_ 会话令牌。
        const bossLoginRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/auth/login',
          remoteAddress: remoteAddr,
          payload: { username: 'boss_owner', password: 'boss-password-123' },
        });
        assert.equal(bossLoginRes.statusCode, 200);
        const bossSessionToken = bossLoginRes.json<{ token: string }>().token;

        const friendLoginRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/auth/login',
          remoteAddress: remoteAddr,
          payload: { username: 'friend_a', password: 'friend-password-123' },
        });
        assert.equal(friendLoginRes.statusCode, 200);
        const friendSessionToken = friendLoginRes.json<{ token: string }>().token;

        const legacyLoginRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/auth/login',
          remoteAddress: remoteAddr,
          payload: { username: 'legacy_member', password: 'legacy-password-123' },
        });
        assert.equal(legacyLoginRes.statusCode, 200);
        const legacySessionToken = legacyLoginRes.json<{ token: string }>().token;

        //M 1d. 验证 boss_admin 账号即使 meta 配了 ctlistAllowedRootIds 仍始终无限制。
        const bossItemsRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/ctlist/items',
          remoteAddress: remoteAddr,
          headers: { authorization: `Bearer ${bossSessionToken}` },
        });
        assert.equal(bossItemsRes.statusCode, 200);
        const bossItemsJson = bossItemsRes.json<ScopeListResponse>();
        assert.equal(bossItemsJson.count, 5);
        assert.equal(bossItemsJson.scopedRootIds, undefined);

        //M 1e. 验证受限朋友账号：仅可见 rootA 子树 3 项，完全看不到 rootB 与 childB1。
        const friendHeaders = { authorization: `Bearer ${friendSessionToken}` };
        const friendScopeRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/ctlist/scope',
          remoteAddress: remoteAddr,
          headers: friendHeaders,
        });
        assert.equal(friendScopeRes.statusCode, 200);
        const friendScopeJson = friendScopeRes.json<ScopeInfoResponse>();
        assert.equal(friendScopeJson.restricted, true);
        assert.deepEqual(friendScopeJson.scopedRootIds, [rootA.id]);

        const friendListRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/ctlist/items',
          remoteAddress: remoteAddr,
          headers: friendHeaders,
        });
        assert.equal(friendListRes.statusCode, 200);
        const friendListJson = friendListRes.json<ScopeListResponse>();
        assert.deepEqual(friendListJson.scopedRootIds, [rootA.id]);
        const friendVisibleIds = new Set(friendListJson.items.map((entry) => entry.id));
        assert.equal(friendVisibleIds.size, 3);
        assert.equal(friendVisibleIds.has(rootA.id), true);
        assert.equal(friendVisibleIds.has(childA1.id), true);
        assert.equal(friendVisibleIds.has(grandA1.id), true);
        assert.equal(friendVisibleIds.has(rootB.id), false);
        assert.equal(friendVisibleIds.has(childB1.id), false);

        const friendMetaRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/ctlist/meta',
          remoteAddress: remoteAddr,
          headers: friendHeaders,
        });
        assert.equal(friendMetaRes.statusCode, 200);
        assert.equal(friendMetaRes.json<{ count: number }>().count, 3);

        //M 1f. 越权读写/删除/建块/改块/删块/审核 rootB 全部返回 403 FORBIDDEN_SCOPE。
        const forbiddenRequests = [
          { method: 'GET' as const, url: `/api/ctlist/items/${rootB.id}` },
          { method: 'PATCH' as const, url: `/api/ctlist/items/${rootB.id}`, payload: { title: '篡改 B' } },
          { method: 'DELETE' as const, url: `/api/ctlist/items/${rootB.id}` },
          { method: 'POST' as const, url: `/api/ctlist/items/${rootB.id}/blocks`, payload: { content: '越权块' } },
          {
            method: 'PATCH' as const,
            url: `/api/ctlist/items/${rootB.id}/blocks/${rootBBlockId}`,
            payload: { content: '越权改块' },
          },
          { method: 'DELETE' as const, url: `/api/ctlist/items/${rootB.id}/blocks/${rootBBlockId}` },
          {
            method: 'POST' as const,
            url: `/api/ctlist/items/${rootB.id}/blocks/${rootBBlockId}/review`,
            payload: { status: 'commented', note: '越权审核' },
          },
          { method: 'POST' as const, url: '/api/ctlist/items', payload: { title: '试图建顶层根任务' } },
          {
            method: 'POST' as const,
            url: '/api/ctlist/items',
            payload: { title: '试图挂在 B 下', parentId: rootB.id },
          },
          { method: 'PATCH' as const, url: `/api/ctlist/items/${childA1.id}`, payload: { parentId: null } },
          { method: 'PATCH' as const, url: `/api/ctlist/items/${childA1.id}`, payload: { parentId: rootB.id } },
        ];
        for (const reqSpec of forbiddenRequests) {
          const forbiddenRes = await fastifyApp.inject({
            method: reqSpec.method,
            url: reqSpec.url,
            remoteAddress: remoteAddr,
            headers: friendHeaders,
            payload: reqSpec.payload,
          });
          const failMsg = `预期 403 但收到 ${String(forbiddenRes.statusCode)}: ${reqSpec.method} ${reqSpec.url}`;
          assert.equal(forbiddenRes.statusCode, 403, failMsg);
          const errJson = forbiddenRes.json<ScopeErrorResponse>();
          assert.equal(errJson.code, 'FORBIDDEN_SCOPE');
        }

        //M 1g. 在 rootA 授权目录内新建子任务、读写块与删除子任务全部成功。
        const friendSubRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/ctlist/items',
          remoteAddress: remoteAddr,
          headers: friendHeaders,
          payload: { title: '朋友新建子任务', parentId: rootA.id },
        });
        assert.equal(friendSubRes.statusCode, 201);
        const friendSubItem = friendSubRes.json<ScopeItemResponse>().item;
        assert.equal(friendSubItem.parentId, rootA.id);

        const friendBlockRes = await fastifyApp.inject({
          method: 'POST',
          url: `/api/ctlist/items/${friendSubItem.id}/blocks`,
          remoteAddress: remoteAddr,
          headers: friendHeaders,
          payload: { content: '朋友写入的协作正文' },
        });
        assert.equal(friendBlockRes.statusCode, 201);
        const friendBlock = friendBlockRes.json<ScopeBlockResponse>().block;
        assert.equal(friendBlock.content, '朋友写入的协作正文');

        const friendDelSubRes = await fastifyApp.inject({
          method: 'DELETE',
          url: `/api/ctlist/items/${friendSubItem.id}`,
          remoteAddress: remoteAddr,
          headers: friendHeaders,
        });
        assert.equal(friendDelSubRes.statusCode, 200);

        //M 1h. 验证 SEC-01：非 boss_admin 调 /api/users 仍返回 403。
        const nonAdminUsersRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/users',
          remoteAddress: remoteAddr,
          headers: friendHeaders,
        });
        assert.equal(nonAdminUsersRes.statusCode, 403);

        //M 1i. 未配置 ctlistAllowedRootIds 的旧 member 账号 100% 向后兼容（全局可见）。
        const legacyItemsRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/ctlist/items',
          remoteAddress: remoteAddr,
          headers: { authorization: `Bearer ${legacySessionToken}` },
        });
        assert.equal(legacyItemsRes.statusCode, 200);
        assert.equal(legacyItemsRes.json<ScopeListResponse>().count, 5);

        //M 1j. 管理员清空 friend_a 的目录限制（传空数组 []）后，原有 meta.note 保留且 friend_a 恢复全局可见。
        const clearScopeRes = await fastifyApp.inject({
          method: 'PATCH',
          url: `/api/users/${friendUser.id}`,
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { ctlistAllowedRootIds: [] },
        });
        assert.equal(clearScopeRes.statusCode, 200);
        const clearedUser = clearScopeRes.json<{ ok: boolean; user: authPlugin.PublicUser }>().user;
        assert.equal(clearedUser.meta.note, 'keep-me');
        assert.equal(clearedUser.meta.ctlistAllowedRootIds, undefined);

        const friendUnrestrictedRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/ctlist/items',
          remoteAddress: remoteAddr,
          headers: friendHeaders,
        });
        assert.equal(friendUnrestrictedRes.statusCode, 200);
        assert.equal(friendUnrestrictedRes.json<ScopeListResponse>().count, 5);
      } finally {
        await env.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '2. 带 allowedRootIds 的 chk_tok_ Worker Token 子树隔离、认领/竞标/写块校验与向后兼容',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('ctlist-scope-worker');
      const bossFixedToken = 'boss-worker-scope-token-958';
      const env = await createScopeTestEnv({ dataDir: tmpDir, bossToken: bossFixedToken });

      try {
        const fastifyApp = env.httpServer.getFastify();
        const remoteAddr = '10.20.30.41';
        const bossHeaders = { authorization: `Bearer ${bossFixedToken}` };

        //M 2a. 创建两棵目录树：rootA -> childA1 与 rootB。
        const rootA = (
          await fastifyApp.inject({
            method: 'POST',
            url: '/api/ctlist/items',
            remoteAddress: remoteAddr,
            headers: bossHeaders,
            payload: { title: 'AI 授权树 A', tags: ['status.ready', 'ai.any'] },
          })
        ).json<ScopeItemResponse>().item;

        const childA1 = (
          await fastifyApp.inject({
            method: 'POST',
            url: '/api/ctlist/items',
            remoteAddress: remoteAddr,
            headers: bossHeaders,
            payload: { title: 'AI 授权子任务 A1', parentId: rootA.id, tags: ['status.ready', 'ai.any'] },
          })
        ).json<ScopeItemResponse>().item;

        const rootB = (
          await fastifyApp.inject({
            method: 'POST',
            url: '/api/ctlist/items',
            remoteAddress: remoteAddr,
            headers: bossHeaders,
            payload: { title: '未授权树 B', tags: ['status.ready', 'ai.any'] },
          })
        ).json<ScopeItemResponse>().item;

        //M 2b. 通过 POST /api/ctlist/worker-tokens 签发受限令牌（仅限 rootA）与不限目录旧版兼容令牌。
        const scopedTokenRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/ctlist/worker-tokens',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: {
            agentName: 'Scoped-Codex',
            model: 'gpt-5.3-codex',
            skills: ['backend'],
            allowedRootIds: [rootA.id],
          },
        });
        assert.equal(scopedTokenRes.statusCode, 201);
        const scopedTokenPayload = scopedTokenRes.json<WorkerTokenIssueResponse>();
        assert.deepEqual(scopedTokenPayload.record.allowedRootIds, [rootA.id]);
        const scopedWorkerHeaders = { authorization: `Bearer ${scopedTokenPayload.token}` };

        const legacyTokenRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/ctlist/tokens',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { agentName: 'Legacy-Worker', skills: ['backend'] },
        });
        assert.equal(legacyTokenRes.statusCode, 201);
        const legacyWorkerHeaders = {
          authorization: `Bearer ${legacyTokenRes.json<WorkerTokenIssueResponse>().token}`,
        };

        //M 2c. 受限 Worker 只能看到 rootA 与 childA1，看不到 rootB；且在 rootA 子树内 claim/bid/写块全部成功。
        const workerListRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/ctlist/items',
          remoteAddress: remoteAddr,
          headers: scopedWorkerHeaders,
        });
        assert.equal(workerListRes.statusCode, 200);
        const workerListJson = workerListRes.json<ScopeListResponse>();
        assert.equal(workerListJson.count, 2);
        assert.deepEqual(workerListJson.scopedRootIds, [rootA.id]);
        assert.equal(workerListJson.items.some((entry) => entry.id === rootB.id), false);

        const claimARes = await fastifyApp.inject({
          method: 'POST',
          url: `/api/ctlist/items/${childA1.id}/claim`,
          remoteAddress: remoteAddr,
          headers: scopedWorkerHeaders,
          payload: { note: '处理授权子树任务' },
        });
        assert.equal(claimARes.statusCode, 200);

        const blockARes = await fastifyApp.inject({
          method: 'POST',
          url: `/api/ctlist/items/${childA1.id}/blocks`,
          remoteAddress: remoteAddr,
          headers: scopedWorkerHeaders,
          payload: { content: 'AI 产出块内容' },
        });
        assert.equal(blockARes.statusCode, 201);

        const releaseARes = await fastifyApp.inject({
          method: 'POST',
          url: `/api/ctlist/items/${childA1.id}/release`,
          remoteAddress: remoteAddr,
          headers: scopedWorkerHeaders,
          payload: { markReview: true },
        });
        assert.equal(releaseARes.statusCode, 200);

        const bidARes = await fastifyApp.inject({
          method: 'POST',
          url: `/api/ctlist/items/${rootA.id}/bid`,
          remoteAddress: remoteAddr,
          headers: scopedWorkerHeaders,
          payload: { plan: '执行方案', bidWindowMs: 5000 },
        });
        assert.equal(bidARes.statusCode, 200);

        //M 2d. 受限 Worker 访问 rootB（查询/认领/竞标/查询仲裁/投票/写块/无 parentId 新建）一律 403 FORBIDDEN_SCOPE。
        const workerForbiddenCalls = [
          { method: 'GET' as const, url: `/api/ctlist/items/${rootB.id}` },
          { method: 'POST' as const, url: `/api/ctlist/items/${rootB.id}/claim`, payload: {} },
          { method: 'POST' as const, url: `/api/ctlist/items/${rootB.id}/release`, payload: {} },
          { method: 'POST' as const, url: `/api/ctlist/items/${rootB.id}/bid`, payload: { plan: '越权抢标' } },
          { method: 'GET' as const, url: `/api/ctlist/items/${rootB.id}/auction` },
          {
            method: 'POST' as const,
            url: `/api/ctlist/items/${rootB.id}/vote`,
            payload: { targetAgent: 'Scoped-Codex' },
          },
          { method: 'POST' as const, url: `/api/ctlist/items/${rootB.id}/blocks`, payload: { content: '越权块' } },
          { method: 'POST' as const, url: '/api/ctlist/items', payload: { title: '越权顶层任务' } },
        ];
        for (const reqSpec of workerForbiddenCalls) {
          const forbiddenRes = await fastifyApp.inject({
            method: reqSpec.method,
            url: reqSpec.url,
            remoteAddress: remoteAddr,
            headers: scopedWorkerHeaders,
            payload: reqSpec.payload,
          });
          assert.equal(forbiddenRes.statusCode, 403);
          assert.equal(forbiddenRes.json<ScopeErrorResponse>().code, 'FORBIDDEN_SCOPE');
        }

        //M 2e. 未配置 allowedRootIds 的旧版 Worker Token 100% 向后兼容，能看到全部 3 条任务。
        const legacyWorkerListRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/ctlist/items',
          remoteAddress: remoteAddr,
          headers: legacyWorkerHeaders,
        });
        assert.equal(legacyWorkerListRes.statusCode, 200);
        assert.equal(legacyWorkerListRes.json<ScopeListResponse>().count, 3);

        //M 2f. 校验 tokens.json 持久化了 allowedRootIds 字段。
        const tokensFilePath = path.join(tmpDir, 'checklist', 'tokens.json');
        const rawTokensJson = JSON.parse(fs.readFileSync(tokensFilePath, 'utf8')) as Array<{
          readonly agentName?: string;
          readonly allowedRootIds?: readonly string[];
        }>;
        const persistedScoped = rawTokensJson.find((entry) => entry.agentName === 'Scoped-Codex');
        assert.deepEqual(persistedScoped?.allowedRootIds, [rootA.id]);
      } finally {
        await env.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it('3. resolveAllowedItemIdSet 子树遍历与 SSE 事件跨目录防泄露过滤', () => {
    const sampleItems: ctlistPlugin.ChecklistItem[] = [
      {
        id: 'root_a',
        parentId: null,
        title: '根 A',
        content: '',
        tags: [],
        done: false,
        blocks: [],
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'child_a',
        parentId: 'root_a',
        title: '子 A',
        content: '',
        tags: [],
        done: false,
        blocks: [],
        createdAt: 2,
        updatedAt: 2,
      },
      {
        id: 'grand_a',
        parentId: 'child_a',
        title: '孙 A',
        content: '',
        tags: [],
        done: false,
        blocks: [],
        createdAt: 3,
        updatedAt: 3,
      },
      {
        id: 'root_b',
        parentId: null,
        title: '根 B',
        content: '',
        tags: [],
        done: false,
        blocks: [],
        createdAt: 4,
        updatedAt: 4,
      },
      {
        id: 'child_b',
        parentId: 'root_b',
        title: '子 B',
        content: '',
        tags: [],
        done: false,
        blocks: [],
        createdAt: 5,
        updatedAt: 5,
      },
    ];

    const allowedSet = ctlistPlugin.resolveAllowedItemIdSet({
      allowedRootIds: ['root_a'],
      items: sampleItems,
    });
    assert.deepEqual([...allowedSet].sort(), ['child_a', 'grand_a', 'root_a']);

    //M 受限 SSE 连接仅放行授权子树内 itemId，严禁泄露 root_b / child_b 或无 itemId 的通知。
    assert.equal(
      ctlistPlugin.shouldDeliverChecklistSseEvent({
        event: { type: 'block.created', itemId: 'grand_a', revision: 2, updatedAt: 10 },
        scopedRootIds: ['root_a'],
        items: sampleItems,
      }),
      true,
    );
    assert.equal(
      ctlistPlugin.shouldDeliverChecklistSseEvent({
        event: { type: 'block.created', itemId: 'child_b', revision: 3, updatedAt: 11 },
        scopedRootIds: ['root_a'],
        items: sampleItems,
      }),
      false,
    );
    assert.equal(
      ctlistPlugin.shouldDeliverChecklistSseEvent({
        event: { type: 'meta.changed', revision: 4, updatedAt: 12 },
        scopedRootIds: ['root_a'],
        items: sampleItems,
      }),
      false,
    );
    //M 无限制连接（boss_admin 或未配置目录限制）全量放行。
    assert.equal(
      ctlistPlugin.shouldDeliverChecklistSseEvent({
        event: { type: 'block.created', itemId: 'child_b', revision: 3, updatedAt: 11 },
        scopedRootIds: undefined,
        items: sampleItems,
      }),
      true,
    );
  });
});
