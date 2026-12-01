/**
 * Stage 6 多账号认证与会话隔离全链路单测：
 * 1. 双驱动 Drizzle Schema（SQLite + MySQL）与 `#762` `schema_version` Fail-Fast 守卫；
 * 2. 管理员建号（支持 9 位短密码与 member/guest）→ 登录签发 `jbs_` 令牌 → 远端访问 `/api/tasks` & `/api/auth/me` 200 且零哈希泄露；
 * 3. 权限隔离：`member`/`guest` 访问 `/api/users` 与 `/api/settings/reload` 全部 403 `SEC-01`，`boss_admin` 放行；
 * 4. 防暴力破解：同 IP+用户名连续 5 次错密码触发第 6 次 429 `RATE_LIMITED`，成功登录后清空计数；
 * 5. `change-password` 改密吊销他端会话、禁用/删除账号立即吊销全部会话、最后一名活跃 `boss_admin` 保护与 `logout` 吊销；
 * 6. 兼容回归：`server.token`、`server.worker_token`（`worker_relay`）与本机回环免令牌鉴权 100% 零破坏；
 * 7. 跨设备用户偏好持久化（`GET / PATCH /api/auth/preferences`）：空库容错、增量合并、多账号隔离、本机兜底首位 `boss_admin`、防污染与 400/401 边界。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as drizzle from 'drizzle-orm';
import * as mainMod from '../src/Main.ts';
import * as authPlugin from '../src/plugins/auth/index.ts';
import * as pluginsIndex from '../src/plugins/Index.ts';
import * as webApiPlugin from '../src/plugins/web-api/index.ts';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';
import * as configIO from '../src/utils/ConfigIO.ts';
import * as testTmp from './TestTmp.ts';

/** 仓库根目录路径（通过相对当前测试文件推导，严守 JM007 无硬编码绝对路径）。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/**
 * 构造 Stage 6 认证测试隔离 YAML 配置。
 * @param options 令牌配置选项。
 * @returns YAML 字符串。
 */
function buildAuthConfigYaml(options?: {
  readonly bossToken?: string;
  readonly workerToken?: string;
}): string {
  const bossToken = options?.bossToken ?? '';
  const workerToken = options?.workerToken ?? '';
  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${bossToken}"`,
    `  worker_token: "${workerToken}"`,
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'workspaces:',
    '  proj: proj_files',
    'bots:',
    '  - id: alpha',
    '    name: 测试助手',
    '    model: mock/echo',
    '    workspace: proj',
    'plugins:',
    '  - db',
    '  - auth',
    '  - runtime-tools',
    '  - mock-echo',
    '  - agent-core',
    '  - ctlist',
    '  - web-api',
  ].join('\n');
}

/**
 * 装配含 db/auth/tasks/web-api 与 Fastify HTTP 服务的隔离测试环境。
 * @param options 测试目录与可选主/协同令牌。
 * @returns 启动就绪的应用、HTTP 服务与关闭回调。
 */
async function createAuthTestEnv(options: {
  readonly dataDir: string;
  readonly bossToken?: string;
  readonly workerToken?: string;
}): Promise<{
  readonly jimu: mainMod.JimuApp;
  readonly httpServer: serverMod.JimuHttpServer;
  close(): Promise<void>;
}> {
  const yamlText = buildAuthConfigYaml({
    bossToken: options.bossToken,
    workerToken: options.workerToken,
  });
  fs.writeFileSync(path.join(options.dataDir, 'config.yaml'), yamlText, 'utf8');
  const jimu = await mainMod.createApp({
    dataDir: options.dataDir,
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

void test.describe('Stage 6 多账号认证、会话隔离与用户管理 API', () => {
  void test.it(
    '1. 双驱动 Drizzle Schema（SQLite + MySQL）、scrypt 工具、config.example.yaml 与 #762 schema_version 守卫',
    { timeout: 30_000 },
    async () => {
      //M 1a. 校验 Drizzle SQLite / MySQL 双驱动表定义与方言 DDL 完整性。
      assert.equal(authPlugin.AUTH_SCHEMA_COMPONENT, 'auth');
      assert.equal(authPlugin.AUTH_SCHEMA_VERSION, 1);
      assert.equal(drizzle.getTableName(authPlugin.users), 'users');
      assert.equal(drizzle.getTableName(authPlugin.authSessions), 'auth_sessions');
      assert.equal(drizzle.getTableName(authPlugin.usersMysql), 'users');
      assert.equal(drizzle.getTableName(authPlugin.authSessionsMysql), 'auth_sessions');
      assert.equal(authPlugin.usersTable.tableName, 'users');
      assert.equal(authPlugin.authSessionsTable.tableName, 'auth_sessions');

      const ddlObj = authPlugin.AUTH_LATEST_DDL as { readonly sqlite: string; readonly mysql: string };
      assert.match(ddlObj.sqlite, /idx_users_username/u);
      assert.match(ddlObj.sqlite, /idx_users_role_status/u);
      assert.match(ddlObj.sqlite, /idx_auth_sessions_user/u);
      assert.match(ddlObj.sqlite, /idx_auth_sessions_expires/u);
      assert.match(ddlObj.mysql, /ENGINE=InnoDB DEFAULT CHARSET=utf8mb4/u);
      assert.match(ddlObj.mysql, /idx_users_username/u);
      assert.match(ddlObj.mysql, /idx_auth_sessions_expires/u);

      //M 1b. 校验 scrypt 哈希与 timingSafeEqual 核验（支持 9 位短密码，随机盐不重复）。
      const hashOne = authPlugin.hashPassword('demo9pass');
      const hashTwo = authPlugin.hashPassword('demo9pass');
      assert.match(hashOne, /^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/u);
      assert.notEqual(hashOne, hashTwo);
      assert.equal(authPlugin.verifyPassword('demo9pass', hashOne), true);
      assert.equal(authPlugin.verifyPassword('wrong9pw!', hashOne), false);
      assert.equal(authPlugin.verifyPassword('demo9pass', 'invalid-hash-format'), false);

      //M 1c. 校验 config.example.yaml 可正常解析且 auth 紧随 db 之后挂载。
      const exampleYaml = fs.readFileSync(path.join(REPO_ROOT, 'config.example.yaml'), 'utf8');
      const parsedExample = configIO.parseAndCheckConfigYaml(exampleYaml);
      const pluginNames = parsedExample.plugins.map((entry) => entry.name);
      const dbIdx = pluginNames.indexOf('db');
      const authIdx = pluginNames.indexOf('auth');
      assert.equal(dbIdx >= 0, true);
      assert.equal(authIdx, dbIdx + 1);

      //M 1d. 校验 #762 schema_version 空库初始化 + 版本不匹配 Fail-Fast 绝不改库。
      const tmpDir = testTmp.createTestTempDir('jimu-s6-auth-schema-');
      try {
        const env = await createAuthTestEnv({ dataDir: tmpDir });
        try {
          const verRow = await env.jimu.ctx.db.getSchemaVersion('auth');
          assert.notEqual(verRow, undefined);
          assert.equal(verRow?.version, 1);

          // 故意写入不匹配版本号，模拟代码与库版本漂移
          await env.jimu.ctx.db.execute('UPDATE schema_version SET version = ? WHERE component = ?', [99, 'auth']);
        } finally {
          await env.close();
        }

        // 重启时应立刻 Fail-Fast 拒启，且严禁把版本号改回 1
        let failedOnMismatch = false;
        try {
          const brokenEnv = await createAuthTestEnv({ dataDir: tmpDir });
          await brokenEnv.close();
        } catch (thrownError: unknown) {
          failedOnMismatch = true;
          assert.match(String(thrownError), /Schema 版本不匹配|Schema version mismatch/u);
        }
        assert.equal(failedOnMismatch, true);
      } finally {
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '2. 建号（含 9 位短密码与重名 409）→ 登录签发 jbs_ 令牌 → 远端访问 /api/tasks 与 /api/auth/me 200 且零哈希泄露',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-auth-login-');
      const env = await createAuthTestEnv({ dataDir: tmpDir, bossToken: 'boss-fixed-token-01' });

      try {
        const app = env.httpServer.getFastify();

        //M 2a. 本机回环管理员创建 boss_admin / member / guest 账号（均含 9 位短密码）。
        const createAdminRes = await app.inject({
          method: 'POST',
          url: '/api/users',
          payload: {
            username: 'BossUser',
            password: 'demo9pass',
            displayName: '主管理员',
            role: 'boss_admin',
          },
        });
        assert.equal(createAdminRes.statusCode, 201);
        assert.equal(createAdminRes.body.includes('passwordScrypt'), false);
        assert.equal(createAdminRes.body.includes('password_scrypt'), false);
        const adminUser = createAdminRes.json<{ ok: boolean; user: authPlugin.PublicUser }>().user;
        assert.equal(adminUser.username, 'bossuser');
        assert.equal(adminUser.role, 'boss_admin');

        //M 2b. 大小写不同同名账号必须返回 409 USERNAME_EXISTS。
        const dupRes = await app.inject({
          method: 'POST',
          url: '/api/users',
          payload: {
            username: 'bossuser',
            password: 'other9pwd',
            role: 'member',
          },
        });
        assert.equal(dupRes.statusCode, 409);
        assert.equal(dupRes.json<{ code: string }>().code, 'USERNAME_EXISTS');

        const createMemberRes = await app.inject({
          method: 'POST',
          url: '/api/users',
          payload: {
            username: 'friend_m1',
            password: 'mem9_pass',
            displayName: '协作好友',
            role: 'member',
            allowedWorkspaces: ['proj'],
          },
        });
        assert.equal(createMemberRes.statusCode, 201);

        //M 2c. 远端 POST /api/auth/login 登录 member 账号，签发 jbs_ 令牌且数据库仅存 SHA-256 摘要。
        const loginRes = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          remoteAddress: '203.0.113.10',
          headers: { 'user-agent': 'JimuTestClient/1.0' },
          payload: { username: 'FRIEND_M1', password: 'mem9_pass' },
        });
        assert.equal(loginRes.statusCode, 200);
        assert.equal(loginRes.body.includes('passwordScrypt'), false);
        assert.equal(loginRes.body.includes('password_scrypt'), false);
        const loginJson = loginRes.json<{
          ok: boolean;
          token: string;
          expiresAt: number;
          user: authPlugin.PublicUser;
        }>();
        assert.equal(loginJson.ok, true);
        assert.equal(loginJson.token.startsWith('jbs_'), true);
        assert.equal(loginJson.token.length, 68);
        assert.equal(loginJson.expiresAt > Date.now(), true);
        assert.equal(loginJson.user.username, 'friend_m1');
        assert.deepEqual(loginJson.user.allowedWorkspaces, ['proj']);

        //M 校验 auth_sessions 库表仅存 SHA-256 摘要，不存明文令牌。
        const storedSessions = await env.jimu.ctx.db.findMany(authPlugin.authSessionsTable);
        assert.equal(storedSessions.length, 1);
        assert.equal(storedSessions[0].tokenHash, authPlugin.hashSessionToken(loginJson.token));
        assert.notEqual(storedSessions[0].tokenHash, loginJson.token);

        //M 2d. 携带 jbs_ 令牌远端访问 GET /api/tasks 与 GET /api/auth/me 均 200 放行且零哈希泄露。
        const tasksRes = await app.inject({
          method: 'GET',
          url: '/api/tasks',
          remoteAddress: '203.0.113.10',
          headers: { authorization: `Bearer ${loginJson.token}` },
        });
        assert.equal(tasksRes.statusCode, 200);
        assert.equal(tasksRes.json<{ ok: boolean }>().ok, true);

        const meRemoteRes = await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          remoteAddress: '203.0.113.10',
          headers: { 'x-jimu-token': loginJson.token },
        });
        assert.equal(meRemoteRes.statusCode, 200);
        assert.equal(meRemoteRes.body.includes('passwordScrypt'), false);
        const meRemoteJson = meRemoteRes.json<{
          ok: boolean;
          authenticated: boolean;
          role: string;
          isLocal: boolean;
          user: authPlugin.PublicUser;
        }>();
        assert.equal(meRemoteJson.authenticated, true);
        assert.equal(meRemoteJson.role, 'member');
        assert.equal(meRemoteJson.isLocal, false);
        assert.equal(meRemoteJson.user.username, 'friend_m1');

        //M 2e. 本机回环显式携带有效 jbs_ 令牌时，/api/auth/me 精准识别该账号身份而非匿名本机。
        const meLocalWithTokenRes = await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          remoteAddress: '127.0.0.1',
          headers: { authorization: `Bearer ${loginJson.token}` },
        });
        assert.equal(meLocalWithTokenRes.statusCode, 200);
        const meLocalWithTokenJson = meLocalWithTokenRes.json<{
          role: string;
          isLocal: boolean;
          user: authPlugin.PublicUser;
        }>();
        assert.equal(meLocalWithTokenJson.isLocal, true);
        assert.equal(meLocalWithTokenJson.role, 'member');
        assert.equal(meLocalWithTokenJson.user.username, 'friend_m1');

        //M 2f. GET /api/users 返回列表绝不泄露 passwordScrypt。
        const listRes = await app.inject({ method: 'GET', url: '/api/users' });
        assert.equal(listRes.statusCode, 200);
        assert.equal(listRes.body.includes('passwordScrypt'), false);
        assert.equal(listRes.body.includes('password_scrypt'), false);
        assert.equal(listRes.json<{ users: authPlugin.PublicUser[] }>().users.length, 2);
      } finally {
        await env.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '3. 权限隔离：member 与 guest 访问管理/配置写接口全拦 403 SEC-01，boss_admin 账号放行',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-auth-rbac-');
      const env = await createAuthTestEnv({ dataDir: tmpDir });

      try {
        const app = env.httpServer.getFastify();

        await env.jimu.ctx.auth.createUser({
          username: 'admin_a',
          password: 'admin9pwd',
          role: 'boss_admin',
        });
        await env.jimu.ctx.auth.createUser({
          username: 'member_b',
          password: 'memb9_pwd',
          role: 'member',
        });
        await env.jimu.ctx.auth.createUser({
          username: 'guest_c',
          password: 'gest9_pwd',
          role: 'guest',
        });

        const adminLogin = await env.jimu.ctx.auth.login({ username: 'admin_a', password: 'admin9pwd' });
        const memberLogin = await env.jimu.ctx.auth.login({ username: 'member_b', password: 'memb9_pwd' });
        const guestLogin = await env.jimu.ctx.auth.login({ username: 'guest_c', password: 'gest9_pwd' });

        //G member 与 guest 均被拦截 403 SEC-01
        for (const nonAdminToken of [memberLogin.token, guestLogin.token]) {
          const usersGetRes = await app.inject({
            method: 'GET',
            url: '/api/users',
            remoteAddress: '198.51.100.20',
            headers: { authorization: `Bearer ${nonAdminToken}` },
          });
          assert.equal(usersGetRes.statusCode, 403);
          assert.equal(usersGetRes.json<{ code: string }>().code, 'SEC-01');

          const usersPostRes = await app.inject({
            method: 'POST',
            url: '/api/users',
            remoteAddress: '198.51.100.20',
            headers: { authorization: `Bearer ${nonAdminToken}` },
            payload: { username: 'hacker', password: 'hack9pass', role: 'boss_admin' },
          });
          assert.equal(usersPostRes.statusCode, 403);
          assert.equal(usersPostRes.json<{ code: string }>().code, 'SEC-01');

          const reloadRes = await app.inject({
            method: 'POST',
            url: '/api/settings/reload',
            remoteAddress: '198.51.100.20',
            headers: { authorization: `Bearer ${nonAdminToken}` },
          });
          assert.equal(reloadRes.statusCode, 403);
          assert.equal(reloadRes.json<{ code: string }>().code, 'SEC-01');
        }

        //M boss_admin 账号会话令牌在远端访问管理与配置重载接口全部放行 200 / 201。
        const adminUsersRes = await app.inject({
          method: 'GET',
          url: '/api/users',
          remoteAddress: '198.51.100.20',
          headers: { authorization: `Bearer ${adminLogin.token}` },
        });
        assert.equal(adminUsersRes.statusCode, 200);
        assert.equal(adminUsersRes.json<{ users: authPlugin.PublicUser[] }>().users.length, 3);

        const adminCreateRes = await app.inject({
          method: 'POST',
          url: '/api/users',
          remoteAddress: '198.51.100.20',
          headers: { authorization: `Bearer ${adminLogin.token}` },
          payload: { username: 'teammate', password: 'team9pass', role: 'member' },
        });
        assert.equal(adminCreateRes.statusCode, 201);

        const adminReloadRes = await app.inject({
          method: 'POST',
          url: '/api/settings/reload',
          remoteAddress: '198.51.100.20',
          headers: { authorization: `Bearer ${adminLogin.token}` },
        });
        assert.equal(adminReloadRes.statusCode, 200);
      } finally {
        await env.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '4. 防暴力破解：同 IP+用户名连续 5 次错密码触发第 6 次 429 RATE_LIMITED，成功登录后清空计数',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-auth-ratelimit-');
      const env = await createAuthTestEnv({ dataDir: tmpDir });

      try {
        const app = env.httpServer.getFastify();
        await env.jimu.ctx.auth.createUser({
          username: 'target_u',
          password: 'right9pwd',
          role: 'member',
        });

        //M 连续 5 次错误密码均返回 401。
        for (let attempt = 1; attempt <= 5; attempt += 1) {
          const failRes = await app.inject({
            method: 'POST',
            url: '/api/auth/login',
            remoteAddress: '198.51.100.77',
            payload: { username: 'target_u', password: `wrong_${String(attempt)}pw` },
          });
          assert.equal(failRes.statusCode, 401);
          assert.equal(failRes.json<{ code: string }>().code, 'INVALID_CREDENTIALS');
        }

        //G 第 6 次请求（即使换了正确密码）仍直接返回 429 RATE_LIMITED 并附 retryAfterSec。
        const lockedRes = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          remoteAddress: '198.51.100.77',
          payload: { username: 'target_u', password: 'right9pwd' },
        });
        assert.equal(lockedRes.statusCode, 429);
        const lockedJson = lockedRes.json<{ ok: boolean; code: string; retryAfterSec: number }>();
        assert.equal(lockedJson.ok, false);
        assert.equal(lockedJson.code, 'RATE_LIMITED');
        assert.equal(lockedJson.retryAfterSec > 0, true);

        //M 另一客户端 IP 失败 3 次后成功登录会清空失败记录，再失败 3 次仍不触发锁定。
        for (let idx = 1; idx <= 3; idx += 1) {
          const r = await app.inject({
            method: 'POST',
            url: '/api/auth/login',
            remoteAddress: '198.51.100.88',
            payload: { username: 'target_u', password: 'bad9_pass' },
          });
          assert.equal(r.statusCode, 401);
        }
        const okRes = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          remoteAddress: '198.51.100.88',
          payload: { username: 'target_u', password: 'right9pwd' },
        });
        assert.equal(okRes.statusCode, 200);

        for (let idx = 1; idx <= 3; idx += 1) {
          const r = await app.inject({
            method: 'POST',
            url: '/api/auth/login',
            remoteAddress: '198.51.100.88',
            payload: { username: 'target_u', password: 'bad9_pass' },
          });
          assert.equal(r.statusCode, 401);
        }
      } finally {
        await env.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '5. change-password 改密、禁用/删除立即吊销会话、保护最后一名 boss_admin 与 logout 吊销',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-auth-lifecycle-');
      const env = await createAuthTestEnv({ dataDir: tmpDir });

      try {
        const app = env.httpServer.getFastify();

        const soleAdmin = await env.jimu.ctx.auth.createUser({
          username: 'only_boss',
          password: 'boss9init',
          role: 'boss_admin',
        });
        const memberUser = await env.jimu.ctx.auth.createUser({
          username: 'worker_m',
          password: 'init9pass',
          role: 'member',
        });
        const guestUser = await env.jimu.ctx.auth.createUser({
          username: 'viewer_g',
          password: 'view9pass',
          role: 'guest',
        });

        //M 5a. member 两端登录，改密后保留当前会话、立刻吊销另一端会话。
        const sessionA = await env.jimu.ctx.auth.login({ username: 'worker_m', password: 'init9pass' });
        const sessionB = await env.jimu.ctx.auth.login({ username: 'worker_m', password: 'init9pass' });

        const changeRes = await app.inject({
          method: 'POST',
          url: '/api/auth/change-password',
          remoteAddress: '203.0.113.55',
          headers: { authorization: `Bearer ${sessionA.token}` },
          payload: { oldPassword: 'init9pass', newPassword: 'next9pass' },
        });
        assert.equal(changeRes.statusCode, 200);
        assert.equal(changeRes.json<{ ok: boolean }>().ok, true);

        const stillValidA = await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          remoteAddress: '203.0.113.55',
          headers: { authorization: `Bearer ${sessionA.token}` },
        });
        assert.equal(stillValidA.statusCode, 200);

        const revokedB = await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          remoteAddress: '203.0.113.55',
          headers: { authorization: `Bearer ${sessionB.token}` },
        });
        assert.equal(revokedB.statusCode, 401);

        //M 旧密码不可再登录，新密码可登录。
        const oldPwdLogin = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          remoteAddress: '203.0.113.55',
          payload: { username: 'worker_m', password: 'init9pass' },
        });
        assert.equal(oldPwdLogin.statusCode, 401);

        const newPwdLogin = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          remoteAddress: '203.0.113.55',
          payload: { username: 'worker_m', password: 'next9pass' },
        });
        assert.equal(newPwdLogin.statusCode, 200);

        //M 5b. 禁用 member 账号立即清除其全部会话（原令牌立刻 401）。
        const disableRes = await app.inject({
          method: 'PATCH',
          url: `/api/users/${memberUser.id}`,
          payload: { status: 'disabled' },
        });
        assert.equal(disableRes.statusCode, 200);
        assert.equal(disableRes.json<{ user: authPlugin.PublicUser }>().user.status, 'disabled');

        const afterDisableMe = await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          remoteAddress: '203.0.113.55',
          headers: { authorization: `Bearer ${sessionA.token}` },
        });
        assert.equal(afterDisableMe.statusCode, 401);

        //M 5c. 删除 guest 账号立即清除其全部会话（原令牌立刻 401）。
        const guestSession = await env.jimu.ctx.auth.login({ username: 'viewer_g', password: 'view9pass' });
        const deleteGuestRes = await app.inject({
          method: 'DELETE',
          url: `/api/users/${guestUser.id}`,
        });
        assert.equal(deleteGuestRes.statusCode, 200);

        const afterDeleteMe = await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          remoteAddress: '203.0.113.55',
          headers: { authorization: `Bearer ${guestSession.token}` },
        });
        assert.equal(afterDeleteMe.statusCode, 401);

        //G 5d. 保护最后一个活跃 boss_admin 不可禁用、不可降权、不可删除（均返回 400 LAST_BOSS_ADMIN）。
        const disableLastBoss = await app.inject({
          method: 'PATCH',
          url: `/api/users/${soleAdmin.id}`,
          payload: { status: 'disabled' },
        });
        assert.equal(disableLastBoss.statusCode, 400);
        assert.equal(disableLastBoss.json<{ code: string }>().code, 'LAST_BOSS_ADMIN');

        const demoteLastBoss = await app.inject({
          method: 'PATCH',
          url: `/api/users/${soleAdmin.id}`,
          payload: { role: 'member' },
        });
        assert.equal(demoteLastBoss.statusCode, 400);
        assert.equal(demoteLastBoss.json<{ code: string }>().code, 'LAST_BOSS_ADMIN');

        const deleteLastBoss = await app.inject({
          method: 'DELETE',
          url: `/api/users/${soleAdmin.id}`,
        });
        assert.equal(deleteLastBoss.statusCode, 400);
        assert.equal(deleteLastBoss.json<{ code: string }>().code, 'LAST_BOSS_ADMIN');

        //M 新增第二个 boss_admin 后，才允许删除第一个。
        await env.jimu.ctx.auth.createUser({
          username: 'backup_boss',
          password: 'back9boss',
          role: 'boss_admin',
        });
        const deleteFirstBoss = await app.inject({
          method: 'DELETE',
          url: `/api/users/${soleAdmin.id}`,
        });
        assert.equal(deleteFirstBoss.statusCode, 200);

        //M 5e. logout 立即吊销当前会话令牌，且重复调用保持幂等 200。
        const backupSession = await env.jimu.ctx.auth.login({ username: 'backup_boss', password: 'back9boss' });
        const logoutRes = await app.inject({
          method: 'POST',
          url: '/api/auth/logout',
          remoteAddress: '203.0.113.55',
          headers: { authorization: `Bearer ${backupSession.token}` },
        });
        assert.equal(logoutRes.statusCode, 200);

        const afterLogoutMe = await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          remoteAddress: '203.0.113.55',
          headers: { authorization: `Bearer ${backupSession.token}` },
        });
        assert.equal(afterLogoutMe.statusCode, 401);

        const logoutAgain = await app.inject({
          method: 'POST',
          url: '/api/auth/logout',
          remoteAddress: '203.0.113.55',
          headers: { authorization: `Bearer ${backupSession.token}` },
        });
        assert.equal(logoutAgain.statusCode, 200);
      } finally {
        await env.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '6. 兼容回归：原有 server.token、worker_relay 与本机回环免令牌鉴权 100% 零破坏',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-auth-compat-');
      const bossToken = 'compat-boss-token-001';
      const workerToken = 'compat-worker-token-002';
      const env = await createAuthTestEnv({ dataDir: tmpDir, bossToken, workerToken });

      try {
        const app = env.httpServer.getFastify();

        //M 6a. 本机回环免令牌 -> boss_admin + local-admin 合成身份。
        const localMe = await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          remoteAddress: '127.0.0.1',
        });
        assert.equal(localMe.statusCode, 200);
        const localMeJson = localMe.json<{ role: string; isLocal: boolean; user: authPlugin.SyntheticAuthUser }>();
        assert.equal(localMeJson.role, 'boss_admin');
        assert.equal(localMeJson.isLocal, true);
        assert.equal(localMeJson.user.username, 'local-admin');

        //M 6b. 远端 server.token -> boss_admin + token-admin 合成身份，且可访问 /api/users。
        const tokenMe = await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          remoteAddress: '198.51.100.99',
          headers: { authorization: `Bearer ${bossToken}` },
        });
        assert.equal(tokenMe.statusCode, 200);
        const tokenMeJson = tokenMe.json<{ role: string; isLocal: boolean; user: authPlugin.SyntheticAuthUser }>();
        assert.equal(tokenMeJson.role, 'boss_admin');
        assert.equal(tokenMeJson.isLocal, false);
        assert.equal(tokenMeJson.user.username, 'token-admin');

        const tokenUsers = await app.inject({
          method: 'GET',
          url: '/api/users',
          remoteAddress: '198.51.100.99',
          headers: { authorization: `Bearer ${bossToken}` },
        });
        assert.equal(tokenUsers.statusCode, 200);

        //M 6c. 远端 worker_relay 访问非协同接口（/api/tasks、/api/auth/me、/api/users）均 403；boss_admin 可查任务。
        const bossTasks = await app.inject({
          method: 'GET',
          url: '/api/tasks',
          remoteAddress: '198.51.100.99',
          headers: { authorization: `Bearer ${bossToken}` },
        });
        assert.equal(bossTasks.statusCode, 200);

        const workerTasks = await app.inject({
          method: 'GET',
          url: '/api/tasks',
          remoteAddress: '198.51.100.99',
          headers: { authorization: `Bearer ${workerToken}` },
        });
        assert.equal(workerTasks.statusCode, 403);
        assert.equal(workerTasks.json<{ code: string }>().code, 'SEC-01');

        const workerMe = await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          remoteAddress: '198.51.100.99',
          headers: { authorization: `Bearer ${workerToken}` },
        });
        assert.equal(workerMe.statusCode, 403);
        assert.equal(workerMe.json<{ code: string }>().code, 'SEC-01');

        const workerUsers = await app.inject({
          method: 'GET',
          url: '/api/users',
          remoteAddress: '198.51.100.99',
          headers: { authorization: `Bearer ${workerToken}` },
        });
        assert.equal(workerUsers.statusCode, 403);
        assert.equal(workerUsers.json<{ code: string }>().code, 'SEC-01');

        //G 6d. 远端无令牌或伪造令牌一律 401 SEC-01。
        const anonMe = await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          remoteAddress: '198.51.100.99',
        });
        assert.equal(anonMe.statusCode, 401);
        assert.equal(anonMe.json<{ code: string }>().code, 'SEC-01');

        const fakeTokenMe = await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          remoteAddress: '198.51.100.99',
          headers: { authorization: 'Bearer jbs_0000000000000000000000000000000000000000000000000000000000000000' },
        });
        assert.equal(fakeTokenMe.statusCode, 401);
        assert.equal(fakeTokenMe.json<{ code: string }>().code, 'SEC-01');

        //M 6e. 确保 ctlistPlugin / webApiPlugin 类型引用与注册完整可用。
        assert.equal(pluginsIndex.getPlugin('ctlist')?.name, 'ctlist');
        assert.equal(webApiPlugin.name, 'web-api');
      } finally {
        await env.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '7. 跨设备用户偏好持久化（GET / PATCH /api/auth/preferences）：增量合并、账号隔离、本机兜底与 400/401 守卫',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-auth-prefs-');
      const bossToken = 'prefs-boss-token-001';
      const env = await createAuthTestEnv({ dataDir: tmpDir, bossToken });

      try {
        const app = env.httpServer.getFastify();

        //M 7a. 空库（尚无任何账号）时读写偏好均不报错阻塞前端，返回 persisted: false。
        const emptyGetRes = await app.inject({
          method: 'GET',
          url: '/api/auth/preferences',
          remoteAddress: '127.0.0.1',
        });
        assert.equal(emptyGetRes.statusCode, 200);
        assert.deepEqual(emptyGetRes.json(), {
          ok: true,
          persisted: false,
          username: '',
          preferences: {},
        });

        const emptyPatchRes = await app.inject({
          method: 'PATCH',
          url: '/api/auth/preferences',
          remoteAddress: '127.0.0.1',
          payload: { completedGuides: ['welcome'] },
        });
        assert.equal(emptyPatchRes.statusCode, 200);
        assert.deepEqual(emptyPatchRes.json(), {
          ok: true,
          persisted: false,
          username: '',
          preferences: { completedGuides: ['welcome'] },
        });

        //M 7b. 创建首位 boss_admin（admin_one）、第二位 boss_admin（admin_two）与普通成员（member_u），均附带非 preferences 扩展 meta。
        await env.jimu.ctx.auth.createUser({
          username: 'admin_one',
          password: 'admin1pass',
          displayName: '主管理员',
          role: 'boss_admin',
          meta: { department: 'core' },
        });
        await env.jimu.ctx.auth.createUser({
          username: 'admin_two',
          password: 'adm29pass',
          displayName: '副管理员',
          role: 'boss_admin',
        });
        await env.jimu.ctx.auth.createUser({
          username: 'member_u',
          password: 'mem9_pass',
          displayName: '协作成员',
          role: 'member',
          meta: { badge: 'm1' },
        });

        const adminOneLogin = await env.jimu.ctx.auth.login({ username: 'admin_one', password: 'admin1pass' });
        const adminTwoLogin = await env.jimu.ctx.auth.login({ username: 'admin_two', password: 'adm29pass' });
        const memberLogin = await env.jimu.ctx.auth.login({ username: 'member_u', password: 'mem9_pass' });

        //M 7c. 账号登录态初始 GET 返回空偏好对象。
        const memberInitRes = await app.inject({
          method: 'GET',
          url: '/api/auth/preferences',
          remoteAddress: '203.0.113.41',
          headers: { authorization: `Bearer ${memberLogin.token}` },
        });
        assert.equal(memberInitRes.statusCode, 200);
        assert.deepEqual(memberInitRes.json(), {
          ok: true,
          persisted: true,
          username: 'member_u',
          preferences: {},
        });

        //M 7d. 首次 PATCH（包装格式 { preferences: ... }）写入 taskFilterViews + enumTagGroups + completedGuides。
        const initialPrefs = {
          taskFilterViews: [{ id: 'v1', name: '今日紧急', statuses: ['todo', 'doing'] }],
          enumTagGroups: [{ key: 'priority', items: ['P0', 'P1'] }],
          completedGuides: ['intro-v1'],
        };
        const memberPatchOne = await app.inject({
          method: 'PATCH',
          url: '/api/auth/preferences',
          remoteAddress: '203.0.113.41',
          headers: { authorization: `Bearer ${memberLogin.token}` },
          payload: { preferences: initialPrefs },
        });
        assert.equal(memberPatchOne.statusCode, 200);
        assert.deepEqual(memberPatchOne.json(), {
          ok: true,
          persisted: true,
          username: 'member_u',
          preferences: initialPrefs,
        });

        //M 7e. 二次 PATCH（顶层键值格式 + 原型污染键）增量合并保留已有键，并过滤 constructor / prototype / __proto__。
        const pollutedJsonBody = [
          '{"completedGuides":["intro-v1","kanban-v2"],"compactMode":true,',
          '"constructor":{"evil":true},"prototype":{"bad":true}}',
        ].join('');
        const memberPatchTwo = await app.inject({
          method: 'PATCH',
          url: '/api/auth/preferences',
          remoteAddress: '203.0.113.41',
          headers: {
            authorization: `Bearer ${memberLogin.token}`,
            'content-type': 'application/json',
          },
          payload: pollutedJsonBody,
        });
        assert.equal(memberPatchTwo.statusCode, 200);
        const expectedMergedMemberPrefs = {
          taskFilterViews: initialPrefs.taskFilterViews,
          enumTagGroups: initialPrefs.enumTagGroups,
          completedGuides: ['intro-v1', 'kanban-v2'],
          compactMode: true,
        };
        assert.deepEqual(memberPatchTwo.json(), {
          ok: true,
          persisted: true,
          username: 'member_u',
          preferences: expectedMergedMemberPrefs,
        });

        //G 服务层直调验证 __proto__ / constructor / prototype 三类原型链保留键全被过滤且不污染 Object.prototype。
        const protoPayload = JSON.parse(
          '{"__proto__":{"polluted":true},"constructor":{"evil":true},"prototype":{"bad":true}}',
        ) as Record<string, unknown>;
        const protoSanitizedRes = await env.jimu.ctx.auth.patchPreferences({
          auth: {
            verified: true,
            isLocal: false,
            role: 'member',
            reason: 'session_token_verified',
            userId: memberLogin.user.id,
          },
          preferences: protoPayload,
        });
        assert.deepEqual(protoSanitizedRes.preferences, expectedMergedMemberPrefs);
        assert.equal('polluted' in ({} as Record<string, unknown>), false);

        //M 验证二次读取一致，且原有非 preferences 扩展字段 meta.badge 完好保留。
        const memberGetAfter = await app.inject({
          method: 'GET',
          url: '/api/auth/preferences',
          remoteAddress: '203.0.113.42',
          headers: { authorization: `Bearer ${memberLogin.token}` },
        });
        assert.equal(memberGetAfter.statusCode, 200);
        assert.deepEqual(memberGetAfter.json(), {
          ok: true,
          persisted: true,
          username: 'member_u',
          preferences: expectedMergedMemberPrefs,
        });

        const memberMeRes = await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          remoteAddress: '203.0.113.42',
          headers: { authorization: `Bearer ${memberLogin.token}` },
        });
        assert.equal(memberMeRes.statusCode, 200);
        const memberMeJson = memberMeRes.json<{ user: authPlugin.PublicUser }>();
        assert.equal(memberMeJson.user.meta.badge, 'm1');

        //M 7f. 不同账号之间偏好完全隔离：admin_one 登录态读到空对象，不受 member_u 污染。
        const adminOneInitRes = await app.inject({
          method: 'GET',
          url: '/api/auth/preferences',
          remoteAddress: '203.0.113.50',
          headers: { authorization: `Bearer ${adminOneLogin.token}` },
        });
        assert.equal(adminOneInitRes.statusCode, 200);
        assert.deepEqual(adminOneInitRes.json(), {
          ok: true,
          persisted: true,
          username: 'admin_one',
          preferences: {},
        });

        //M 7g. 本机回环兜底读写首位活跃 boss_admin（admin_one），与远端账号登录及主令牌 100% 跨端同步。
        const localPatchRes = await app.inject({
          method: 'PATCH',
          url: '/api/auth/preferences',
          remoteAddress: '127.0.0.1',
          payload: {
            preferences: {
              taskFilterViews: [{ id: 'boss-view', name: '全局总览' }],
              completedGuides: ['boss-tour'],
            },
          },
        });
        assert.equal(localPatchRes.statusCode, 200);
        assert.deepEqual(localPatchRes.json(), {
          ok: true,
          persisted: true,
          username: 'admin_one',
          preferences: {
            taskFilterViews: [{ id: 'boss-view', name: '全局总览' }],
            completedGuides: ['boss-tour'],
          },
        });

        //M 手机端用 admin_one 账号令牌登录即可读到本机回环写入的偏好，且 meta.department 完整保留。
        const adminOneMobileGetRes = await app.inject({
          method: 'GET',
          url: '/api/auth/preferences',
          remoteAddress: '203.0.113.66',
          headers: { authorization: `Bearer ${adminOneLogin.token}` },
        });
        assert.equal(adminOneMobileGetRes.statusCode, 200);
        assert.deepEqual(adminOneMobileGetRes.json(), {
          ok: true,
          persisted: true,
          username: 'admin_one',
          preferences: {
            taskFilterViews: [{ id: 'boss-view', name: '全局总览' }],
            completedGuides: ['boss-tour'],
          },
        });

        const adminOneMeRes = await app.inject({
          method: 'GET',
          url: '/api/auth/me',
          remoteAddress: '203.0.113.66',
          headers: { authorization: `Bearer ${adminOneLogin.token}` },
        });
        assert.equal(adminOneMeRes.statusCode, 200);
        assert.equal(adminOneMeRes.json<{ user: authPlugin.PublicUser }>().user.meta.department, 'core');

        //M 远端固定主令牌 bossToken 同样命中首位 boss_admin（admin_one），而第二位 admin_two 仍保持隔离。
        const bossTokenGetRes = await app.inject({
          method: 'GET',
          url: '/api/auth/preferences',
          remoteAddress: '203.0.113.67',
          headers: { authorization: `Bearer ${bossToken}` },
        });
        assert.equal(bossTokenGetRes.statusCode, 200);
        assert.equal(bossTokenGetRes.json<{ username: string }>().username, 'admin_one');

        const adminTwoGetRes = await app.inject({
          method: 'GET',
          url: '/api/auth/preferences',
          remoteAddress: '203.0.113.68',
          headers: { authorization: `Bearer ${adminTwoLogin.token}` },
        });
        assert.equal(adminTwoGetRes.statusCode, 200);
        assert.deepEqual(adminTwoGetRes.json(), {
          ok: true,
          persisted: true,
          username: 'admin_two',
          preferences: {},
        });

        //G 7h. 超大载荷（> 256KB）与非法入参必须拦截返回 400。
        const oversizedRes = await app.inject({
          method: 'PATCH',
          url: '/api/auth/preferences',
          remoteAddress: '203.0.113.41',
          headers: { authorization: `Bearer ${memberLogin.token}` },
          payload: { preferences: { blob: 'x'.repeat(270 * 1024) } },
        });
        assert.equal(oversizedRes.statusCode, 400);
        assert.equal(oversizedRes.json<{ code: string }>().code, 'PREFERENCES_TOO_LARGE');

        const arrayBodyRes = await app.inject({
          method: 'PATCH',
          url: '/api/auth/preferences',
          remoteAddress: '203.0.113.41',
          headers: {
            authorization: `Bearer ${memberLogin.token}`,
            'content-type': 'application/json',
          },
          payload: JSON.stringify(['not', 'an', 'object']),
        });
        assert.equal(arrayBodyRes.statusCode, 400);
        assert.equal(arrayBodyRes.json<{ code: string }>().code, 'BAD_INPUT');

        const invalidWrapperRes = await app.inject({
          method: 'PATCH',
          url: '/api/auth/preferences',
          remoteAddress: '203.0.113.41',
          headers: { authorization: `Bearer ${memberLogin.token}` },
          payload: { preferences: 'not-a-record' },
        });
        assert.equal(invalidWrapperRes.statusCode, 400);
        assert.equal(invalidWrapperRes.json<{ code: string }>().code, 'BAD_INPUT');

        //G 7i. 远端匿名访问 GET / PATCH /api/auth/preferences 均拦 401 SEC-01。
        const anonGetRes = await app.inject({
          method: 'GET',
          url: '/api/auth/preferences',
          remoteAddress: '203.0.113.99',
        });
        assert.equal(anonGetRes.statusCode, 401);
        assert.equal(anonGetRes.json<{ code: string }>().code, 'SEC-01');

        const anonPatchRes = await app.inject({
          method: 'PATCH',
          url: '/api/auth/preferences',
          remoteAddress: '203.0.113.99',
          payload: { completedGuides: ['hack'] },
        });
        assert.equal(anonPatchRes.statusCode, 401);
        assert.equal(anonPatchRes.json<{ code: string }>().code, 'SEC-01');
      } finally {
        await env.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );
});
