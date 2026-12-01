/**
 * Stage 6 v0.8.032 Track F 控制面核心能力验收测试：
 * 1. 统一决策拍板中心（`/api/decisions*`、`/decisions` 302 直达、`/shell/notify` 异步降级、Cordis 事件、
 *    SEC-01 `requireBossAdmin` 强制裁决边界、CTList 块留痕、`ctx.relay` 唤醒与重启零迁移持久化）；
 * 2. CTList 块内 `@agr` / `@@外部AI` 一键派单（`POST /api/ctlist/items/:id/dispatch`）与人类块保存自动派单、
 *    autosave 幂等防重派、回执块自动写回及作用域越权拦截；
 * 3. 全渠道任务中枢 `TaskSourceRef` 幂等 `upsert` 入池（`TasksService.upsertTaskBySourceRef` 与
 *    `POST /api/tasks/upsert-source`：零 DB 结构变更 `#762`、多应用/多动作隔离、`done`/`cancelled` 终态防重开）。
 */
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import * as test from 'node:test';
import * as mainMod from '../src/Main.ts';
import * as ctlistPlugin from '../src/plugins/ctlist/index.ts';
import * as serverMod from '../src/Server.ts';
import * as checks from '../src/utils/Checks.ts';
import * as testTmp from './TestTmp.ts';

/** 清单项接口标准响应结构。 */
interface ChecklistItemResp {
  readonly ok: boolean;                             /** 请求成功标志 */
  readonly item: ctlistPlugin.ChecklistItem;        /** 清单项记录 */
}

/** 块操作接口响应结构。 */
interface ChecklistBlockResp {
  readonly ok: boolean;                                            /** 请求成功标志 */
  readonly item: ctlistPlugin.ChecklistItem;                       /** 更新后的清单项 */
  readonly block: ctlistPlugin.ChecklistBlock;                     /** 本次新增或更新的块 */
  readonly dispatched?: ctlistPlugin.DispatchedTargetOutcome[];    /** 可选触发的外部 AI 派单回执摘要 */
}

/** 决策列表接口响应结构。 */
interface DecisionsListResp {
  readonly ok: boolean;                                       /** 请求成功标志 */
  readonly count: number;                                     /** 当前过滤返回数量 */
  readonly pendingCount: number;                              /** 待拍板数量 */
  readonly resolvedCount: number;                             /** 已拍板数量 */
  readonly decisions: ctlistPlugin.DecisionCardRecord[];      /** 决策卡片数组 */
}

/** 创建决策卡片响应结构。 */
interface CreateDecisionResp {
  readonly ok: boolean;                                 /** 请求成功标志 */
  readonly item: ctlistPlugin.ChecklistItem;            /** 绑定或新建的清单项 */
  readonly decision: ctlistPlugin.DecisionCardRecord;   /** 新建的决策卡片 */
  readonly notified: boolean;                           /** /shell/notify 是否投递成功 */
  readonly notifyReason?: string;                       /** 未投递时的降级原因 */
}

/** 老板拍板响应结构。 */
interface ResolveDecisionResp {
  readonly ok: boolean;                                 /** 请求成功标志 */
  readonly item: ctlistPlugin.ChecklistItem;            /** 追加留痕块后的清单项 */
  readonly decision: ctlistPlugin.DecisionCardRecord;   /** 终态决策卡片 */
  readonly block: ctlistPlugin.ChecklistBlock;          /** 拍板留痕块 */
  readonly relayDispatched: boolean;                    /** 是否成功派发 Relay 唤醒通知 */
  readonly relayMessageId?: number;                     /** Relay 消息 ID */
}

/** 外部 AI 显式派单响应结构。 */
interface DispatchResp {
  readonly ok: boolean;                                       /** 请求成功标志 */
  readonly dispatched: ctlistPlugin.DispatchedTargetOutcome;  /** Relay 投递回执摘要 */
  readonly item: ctlistPlugin.ChecklistItem;                  /** 追加回执块后的清单项 */
  readonly block: ctlistPlugin.ChecklistBlock;                /** 回执块 */
}

/** 签发 Worker 令牌响应结构。 */
interface IssueWorkerTokenResp {
  readonly ok: boolean;                                       /** 请求成功标志 */
  readonly token: string;                                     /** 明文 chk_tok_ 令牌 */
  readonly record: ctlistPlugin.PublicChecklistWorkerToken;   /** 公开令牌元数据 */
}

/** 来源任务幂等入池接口响应结构。 */
interface UpsertSourceResp {
  readonly ok: boolean;                                 /** 请求成功标志 */
  readonly action: 'created' | 'updated' | 'replayed';  /** 入池操作结果 */
  readonly dedupeKey: string;                           /** 唯一去重键 */
  readonly task: ctlistPlugin.TaskRecord;               /** 任务记录快照 */
  readonly protectedTerminal: boolean;                  /** 是否触发终态防重开保护 */
}

/** 通用错误响应结构。 */
interface ErrorResp {
  readonly ok: boolean;       /** 失败标志 */
  readonly code?: string;     /** 结构化错误码 */
  readonly error: string;     /** 错误说明 */
}

/** 模拟桌面 `/shell/notify` 收到的通知载荷记录。 */
interface MockShellNotifyHit {
  readonly title: string;    /** 通知标题 */
  readonly body: string;     /** 通知正文 */
  readonly url?: string;     /** 通知跳转链接 */
}

/**
 * 构造含 `db`、`auth`、`ctlist`、`collab` 与独立 `ports.shell` 的隔离测试 YAML。
 * @param spec 固定主令牌与桌面 Shell 控制口。
 * @returns YAML 配置字符串。
 */
function buildTrackFTestYaml(spec: {
  readonly bossToken: string;      /** 管理员固定主令牌 */
  readonly workerToken?: string;   /** 可选外部协同专用令牌（worker_relay） */
  readonly shellPort: number;      /** 隔离桌面通知端口 */
}): string {
  const lines = [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    `  token: "${spec.bossToken}"`,
  ];
  if (spec.workerToken !== undefined && spec.workerToken.length > 0) {
    lines.push(`  workerToken: "${spec.workerToken}"`);
  }
  lines.push(
    'ports:',
    `  shell: ${String(spec.shellPort)}`,
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'plugins:',
    '  - db',
    '  - auth',
    '  - ctlist',
    '  - collab',
  );
  return lines.join('\n');
}

/**
 * 启动本地临时 HTTP 桩服务以捕获 `/shell/notify` 桌面弹窗调用。
 * @returns 监听端口、收到记录数组与关闭回调。
 */
async function startMockShellNotifyServer(): Promise<{
  readonly port: number;
  readonly hits: MockShellNotifyHit[];
  close(): Promise<void>;
}> {
  const hits: MockShellNotifyHit[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/shell/notify') {
        const rawText = Buffer.concat(chunks).toString('utf8');
        const parsed = JSON.parse(rawText) as MockShellNotifyHit;
        hits.push(parsed);
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, delivered: true }));
        return;
      }
      res.statusCode = 404;
      res.end('not_found');
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      resolveListen();
    });
  });
  const addr = server.address();
  if (addr === null || typeof addr === 'string') {
    throw new Error('无法解析模拟 Shell 服务端口');
  }
  return {
    port: addr.port,
    hits,
    async close(): Promise<void> {
      await new Promise<void>((resolveClose) => {
        server.close(() => {
          resolveClose();
        });
      });
    },
  };
}

/**
 * 探测一个立即可用的本地闲置端口号（绑定后立刻关闭，用于验证 `/shell/notify` 离线静默降级）。
 * @returns 未监听的本地临时端口。
 */
async function allocateClosedLocalPort(): Promise<number> {
  const probeServer = http.createServer();
  await new Promise<void>((resolveListen, rejectListen) => {
    probeServer.once('error', rejectListen);
    probeServer.listen(0, '127.0.0.1', () => {
      resolveListen();
    });
  });
  const addr = probeServer.address();
  await new Promise<void>((resolveClose) => {
    probeServer.close(() => {
      resolveClose();
    });
  });
  if (addr === null || typeof addr === 'string') {
    throw new Error('无法分配临时闭口端口');
  }
  return addr.port;
}

/**
 * 启动无真实监听端口、支持 Fastify inject 与完整 插件 DAG 的隔离测试环境。
 * @param envSpec 测试目录、主令牌与桌面通知端口参数。
 * @returns JimuApp 实例、HTTP 服务实例与清理方法。
 */
async function createTrackFTestEnv(envSpec: {
  readonly dataDir: string;        /** 临时隔离数据目录 */
  readonly bossToken: string;      /** 管理员固定主令牌 */
  readonly workerToken?: string;   /** 可选外部协同专用令牌 */
  readonly shellPort: number;      /** 桌面通知测试端口 */
}): Promise<{
  readonly jimu: mainMod.JimuApp;
  readonly httpServer: serverMod.JimuHttpServer;
  close(): Promise<void>;
}> {
  const yamlText = buildTrackFTestYaml({
    bossToken: envSpec.bossToken,
    workerToken: envSpec.workerToken,
    shellPort: envSpec.shellPort,
  });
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

void test.describe('Stage 6 v0.8.032 Track F 统一决策中心、AI 派单与 TaskSourceRef 幂等入池', () => {
  void test.it(
    '1. 统一决策拍板中心：建卡 + /shell/notify 通知与离线降级 + SEC-01 老板独占拍板 + 块留痕 + Relay 唤醒 + 重启持久化',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('trackf-decisions');
      const bossToken = 'boss-decision-fixed-token-032';
      const relayWorkerToken = 'worker-relay-decision-token-032';
      const mockShell = await startMockShellNotifyServer();
      let env = await createTrackFTestEnv({
        dataDir: tmpDir,
        bossToken,
        workerToken: relayWorkerToken,
        shellPort: mockShell.port,
      });

      const remoteAddr = '10.20.30.50';
      const bossHeaders = { authorization: `Bearer ${bossToken}` };
      const relayWorkerHeaders = { authorization: `Bearer ${relayWorkerToken}` };

      try {
        const fastifyApp = env.httpServer.getFastify();
        const relaySvc = env.jimu.ctx.get('relay');
        assert.ok(relaySvc !== undefined);

        await relaySvc.registerWorker({
          workerId: 'XiaoHe',
          displayName: '萧何',
          capabilities: ['plan', 'review'],
        });

        const createdEvents: ctlistPlugin.ChecklistDecisionCreatedEvent[] = [];
        const resolvedEvents: ctlistPlugin.ChecklistDecisionResolvedEvent[] = [];
        env.jimu.ctx.on('ctlist/decision-created', (payload) => {
          createdEvents.push(payload);
        });
        env.jimu.ctx.on('ctlist/decision-resolved', (payload) => {
          resolvedEvents.push(payload);
        });

        //M 1a. 准备隔离根目录与授权 Worker 令牌 + 普通 member 账号，覆盖 SEC-01 权限边界。
        const rootARes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/ctlist/items',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { title: '生产发布目录 A' },
        });
        assert.equal(rootARes.statusCode, 201);
        const rootA = rootARes.json<ChecklistItemResp>().item;

        const childARes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/ctlist/items',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { title: '是否切换新网关灰度', parentId: rootA.id },
        });
        assert.equal(childARes.statusCode, 201);
        const childA = childARes.json<ChecklistItemResp>().item;

        const rootBRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/ctlist/items',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { title: '私密目录 B' },
        });
        assert.equal(rootBRes.statusCode, 201);
        const rootB = rootBRes.json<ChecklistItemResp>().item;

        const workerTokenRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/ctlist/tokens',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: {
            agentName: '萧何',
            allowedRootIds: [rootA.id],
          },
        });
        assert.equal(workerTokenRes.statusCode, 201);
        const workerToken = workerTokenRes.json<IssueWorkerTokenResp>().token;
        const workerHeaders = { authorization: `Bearer ${workerToken}` };

        const memberUser = await env.jimu.ctx.auth.createUser({
          username: 'viewer_member',
          password: 'MemberPass_2026!',
          displayName: '普通成员',
          role: 'member',
        });
        const memberLogin = await env.jimu.ctx.auth.login({
          username: memberUser.username,
          password: 'MemberPass_2026!',
        });
        assert.ok(memberLogin !== null);
        const memberHeaders = { authorization: `Bearer ${memberLogin.token}` };

        //M 1b. 未鉴权远端访问全部 401 SEC-01。
        const unauthList = await fastifyApp.inject({
          method: 'GET',
          url: '/api/decisions',
          remoteAddress: remoteAddr,
        });
        assert.equal(unauthList.statusCode, 401);

        const unauthResolve = await fastifyApp.inject({
          method: 'POST',
          url: `/api/decisions/${childA.id}/resolve`,
          remoteAddress: remoteAddr,
          payload: { selectedOption: 'opt_a' },
        });
        assert.equal(unauthResolve.statusCode, 401);

        //M 1c. 受限 Worker 越界向未授权 rootB 提拍板被 403 FORBIDDEN_SCOPE 拦截。
        const outOfScopeCreate = await fastifyApp.inject({
          method: 'POST',
          url: '/api/decisions',
          remoteAddress: remoteAddr,
          headers: workerHeaders,
          payload: {
            itemId: rootB.id,
            summary: '越界创建拍板',
            options: [{ key: 'go', label: '放行' }],
          },
        });
        assert.equal(outOfScopeCreate.statusCode, 403);
        assert.equal(outOfScopeCreate.json<ErrorResp>().code, 'FORBIDDEN_SCOPE');

        //M 1d. 受限 Worker 向授权子项 childA 发起拍板，触发桌面 /shell/notify 通知与 Cordis 事件。
        const createRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/decisions',
          remoteAddress: remoteAddr,
          headers: workerHeaders,
          payload: {
            itemId: childA.id,
            summary: '1) 灰度节点 CPU 下降 18%。\n2) P99 延迟稳定 42ms。\n3) 建议扩流到 50% 观测 1 小时。',
            options: [
              { key: 'expand_50', label: '扩流至 50%', recommended: true },
              { key: 'hold_10', label: '维持 10% 观察' },
              { key: 'rollback', label: '立刻回滚' },
            ],
          },
        });
        assert.equal(createRes.statusCode, 201);
        const createdPayload = createRes.json<CreateDecisionResp>();
        assert.equal(createdPayload.ok, true);
        assert.equal(createdPayload.decision.id, childA.id);
        assert.equal(createdPayload.decision.decision.status, 'pending');
        assert.equal(createdPayload.decision.decision.requestedBy, '萧何');
        assert.equal(createdPayload.notified, true);
        assert.equal(mockShell.hits.length, 1);
        assert.ok(mockShell.hits[0]?.title.includes('待拍板'));
        assert.ok(mockShell.hits[0]?.url?.includes(`/decisions?id=${childA.id}`));
        assert.equal(createdEvents.length, 1);
        assert.equal(createdEvents[0]?.itemId, childA.id);

        //M 1e. 测试 /decisions 与 /decisions/ 相对 302 跳转（兼容手机固定链接与 /v8 反代）。
        const redirectRoot = await fastifyApp.inject({
          method: 'GET',
          url: `/decisions?id=${childA.id}`,
          remoteAddress: remoteAddr,
        });
        assert.equal(redirectRoot.statusCode, 302);
        assert.equal(redirectRoot.headers.location, `ctlist/?id=${childA.id}&view=decisions`);

        const redirectSlash = await fastifyApp.inject({
          method: 'GET',
          url: `/decisions/?id=${childA.id}`,
          remoteAddress: remoteAddr,
        });
        assert.equal(redirectSlash.statusCode, 302);
        assert.equal(redirectSlash.headers.location, `../ctlist/?id=${childA.id}&view=decisions`);

        //M 1f. 模拟第二个拍板卡（已拍板对照，校验待拍板置顶排序）。
        const secondCreate = await fastifyApp.inject({
          method: 'POST',
          url: '/api/decisions',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: {
            title: '历史已拍板事项',
            summary: '第一句摘要。第二句摘要。第三句摘要。',
            options: [
              { key: 'yes', label: '同意', recommended: true },
              { key: 'no', label: '拒绝' },
            ],
          },
        });
        assert.equal(secondCreate.statusCode, 201);
        const secondId = secondCreate.json<CreateDecisionResp>().decision.id;

        //M 1g. SEC-01 强守卫：chk_tok_ Worker 与普通 member 严禁调用 POST /api/decisions/:id/resolve（403）。
        const workerResolveRes = await fastifyApp.inject({
          method: 'POST',
          url: `/api/decisions/${childA.id}/resolve`,
          remoteAddress: remoteAddr,
          headers: workerHeaders,
          payload: { selectedOption: 'expand_50' },
        });
        assert.equal(workerResolveRes.statusCode, 403);

        const memberResolveRes = await fastifyApp.inject({
          method: 'POST',
          url: `/api/decisions/${childA.id}/resolve`,
          remoteAddress: remoteAddr,
          headers: memberHeaders,
          payload: { selectedOption: 'expand_50' },
        });
        assert.equal(memberResolveRes.statusCode, 403);

        //M 1h. 管理员老板拍板定案：写入 resolved + CTList 块留痕 + 广播事件 + Relay 唤醒请求 AI。
        const bossResolveRes = await fastifyApp.inject({
          method: 'POST',
          url: `/api/decisions/${childA.id}/resolve`,
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: {
            selectedOption: 'expand_50',
            note: '批准扩流至 50%，同步盯紧错误率',
          },
        });
        assert.equal(bossResolveRes.statusCode, 200);
        const resolvedBody = bossResolveRes.json<ResolveDecisionResp>();
        assert.equal(resolvedBody.ok, true);
        assert.equal(resolvedBody.decision.decision.status, 'resolved');
        assert.equal(resolvedBody.decision.decision.selectedOption, 'expand_50');
        assert.equal(resolvedBody.decision.decision.note, '批准扩流至 50%，同步盯紧错误率');
        assert.ok(typeof resolvedBody.decision.decision.resolvedAt === 'number');
        assert.equal(resolvedBody.decision.decision.resolvedBy, '管理员');
        assert.equal(resolvedBody.block.title, '管理员决策拍板');
        assert.equal(resolvedBody.block.author, '管理员');
        assert.equal(resolvedBody.block.authorRole, 'human');
        assert.ok(resolvedBody.block.content.includes('扩流至 50%'));
        assert.equal(resolvedBody.relayDispatched, true);
        assert.ok(typeof resolvedBody.relayMessageId === 'number');
        assert.equal(resolvedEvents.length, 1);

        //M 校验 Relay 队列确实收到了给 XiaoHe 的单向唤醒通知，且文案使用通用「管理员已拍板」。
        const xiaoheInbox = await relaySvc.pollInbox({ workerId: 'XiaoHe', state: 'pending' });
        assert.equal(xiaoheInbox.items.length, 1);
        assert.equal(xiaoheInbox.items[0]?.taskId, childA.id);
        assert.ok(xiaoheInbox.items[0]?.text.includes('管理员已拍板'));
        assert.ok(xiaoheInbox.items[0]?.text.includes('expand_50'));
        assert.ok(xiaoheInbox.items[0]?.text.includes('批准扩流至 50%'));

        //M 1h-2. 验证 worker_relay 令牌权限对齐：可合法读写 /api/decisions、/api/ctlist/decisions、
        //M /api/checklist/items，但调用 resolve 及 tokens 管理接口仍严格被 403 拦截。
        const relayChecklistRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/checklist/items',
          remoteAddress: remoteAddr,
          headers: relayWorkerHeaders,
        });
        assert.equal(relayChecklistRes.statusCode, 200);

        const relayDeniedTokensRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/checklist/tokens',
          remoteAddress: remoteAddr,
          headers: relayWorkerHeaders,
        });
        assert.equal(relayDeniedTokensRes.statusCode, 403);

        const relayListDecisionsRes = await fastifyApp.inject({
          method: 'GET',
          url: '/api/decisions',
          remoteAddress: remoteAddr,
          headers: relayWorkerHeaders,
        });
        assert.equal(relayListDecisionsRes.statusCode, 200);

        const relayGetDecisionRes = await fastifyApp.inject({
          method: 'GET',
          url: `/api/decisions/${childA.id}`,
          remoteAddress: remoteAddr,
          headers: relayWorkerHeaders,
        });
        assert.equal(relayGetDecisionRes.statusCode, 200);

        const relayCreateDecisionRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/decisions',
          remoteAddress: remoteAddr,
          headers: relayWorkerHeaders,
          payload: {
            title: 'worker_relay 发起决策卡',
            summary: '协同节点请求确认发布策略',
            options: [
              { key: 'canary', label: '先灰度', recommended: true },
              { key: 'full', label: '全量发布' },
            ],
          },
        });
        assert.equal(relayCreateDecisionRes.statusCode, 201);
        const relayCreatedId = relayCreateDecisionRes.json<CreateDecisionResp>().decision.id;

        const relayCtlistDecisionsGetRes = await fastifyApp.inject({
          method: 'GET',
          url: `/api/ctlist/decisions/${relayCreatedId}`,
          remoteAddress: remoteAddr,
          headers: relayWorkerHeaders,
        });
        assert.equal(relayCtlistDecisionsGetRes.statusCode, 200);
        assert.equal(
          relayCtlistDecisionsGetRes.json<{ ok: boolean; decision: ctlistPlugin.DecisionCardRecord }>().decision.id,
          relayCreatedId,
        );

        const relayCtlistDecisionsPostRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/ctlist/decisions',
          remoteAddress: remoteAddr,
          headers: relayWorkerHeaders,
          payload: {
            title: 'ctlist 别名建决策卡',
            summary: '验证 /api/ctlist/decisions 与 /api/decisions 共享状态',
            options: [{ key: 'ack', label: '知悉' }],
          },
        });
        assert.equal(relayCtlistDecisionsPostRes.statusCode, 201);

        const relayResolveBlockedRes = await fastifyApp.inject({
          method: 'POST',
          url: `/api/decisions/${relayCreatedId}/resolve`,
          remoteAddress: remoteAddr,
          headers: relayWorkerHeaders,
          payload: { selectedOption: 'canary' },
        });
        assert.equal(relayResolveBlockedRes.statusCode, 403);

        const relayAliasResolveBlockedRes = await fastifyApp.inject({
          method: 'POST',
          url: `/api/ctlist/decisions/${relayCreatedId}/resolve`,
          remoteAddress: remoteAddr,
          headers: relayWorkerHeaders,
          payload: { selectedOption: 'canary' },
        });
        assert.equal(relayAliasResolveBlockedRes.statusCode, 403);

        //M 严防 worker_relay 绕过删除与块审核写保护（均须返回 403 明确拒绝码）。
        const relayDeleteBlockedRes = await fastifyApp.inject({
          method: 'DELETE',
          url: `/api/checklist/items/${relayCreatedId}`,
          remoteAddress: remoteAddr,
          headers: relayWorkerHeaders,
        });
        assert.equal(relayDeleteBlockedRes.statusCode, 403);
        assert.equal(relayDeleteBlockedRes.json<{ code?: string }>().code, 'WORKER_DELETE_FORBIDDEN');

        const relayReviewBlockedRes = await fastifyApp.inject({
          method: 'POST',
          url: `/api/checklist/items/${childA.id}/blocks/${resolvedBody.block.id}/review`,
          remoteAddress: remoteAddr,
          headers: relayWorkerHeaders,
          payload: { status: 'approved', note: '伪造审核拦截测试' },
        });
        assert.equal(relayReviewBlockedRes.statusCode, 403);
        assert.equal(relayReviewBlockedRes.json<{ code?: string }>().code, 'WORKER_REVIEW_FORBIDDEN');

        //M 重复提交同一已拍板卡片返回 409，防双击重复写块与重复唤醒。
        const duplicateResolveRes = await fastifyApp.inject({
          method: 'POST',
          url: `/api/decisions/${childA.id}/resolve`,
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { selectedOption: 'hold_10' },
        });
        assert.equal(duplicateResolveRes.statusCode, 409);
        assert.equal(duplicateResolveRes.json<ErrorResp>().code, 'DECISION_ALREADY_RESOLVED');

        //M GET /api/decisions 默认待拍板（secondId）排在已拍板（childA）之前。
        const listAfterResolve = await fastifyApp.inject({
          method: 'GET',
          url: '/api/decisions',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        assert.equal(listAfterResolve.statusCode, 200);
        const listJson = listAfterResolve.json<DecisionsListResp>();
        assert.equal(listJson.pendingCount, 3);
        assert.equal(listJson.resolvedCount, 1);
        assert.equal(listJson.decisions[listJson.decisions.length - 1]?.id, childA.id);
        assert.equal(listJson.decisions.some((entry) => entry.id === secondId), true);

        //M 1i. 重启进程再加载（零 DB 迁移，直接从 items.json 恢复）并验证 /shell/notify 离线降级不阻塞。
        await env.close();
        const closedPort = await allocateClosedLocalPort();
        env = await createTrackFTestEnv({
          dataDir: tmpDir,
          bossToken,
          shellPort: closedPort,
        });
        const restartedFastify = env.httpServer.getFastify();

        const persistedGet = await restartedFastify.inject({
          method: 'GET',
          url: `/api/decisions/${childA.id}`,
          remoteAddress: remoteAddr,
          headers: bossHeaders,
        });
        assert.equal(persistedGet.statusCode, 200);
        const persistedCard = persistedGet.json<{ ok: boolean; decision: ctlistPlugin.DecisionCardRecord }>();
        assert.equal(persistedCard.decision.decision.status, 'resolved');
        assert.equal(persistedCard.decision.decision.selectedOption, 'expand_50');

        //M Shell 离线时 POST /api/decisions 静默降级（notified=false, reason=shell_offline）不阻塞不报错。
        const offlineNotifyCreate = await restartedFastify.inject({
          method: 'POST',
          url: '/api/decisions',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: {
            title: '离线降级验证卡',
            summary: '桌面壳未运行也应秒建卡片返回 201。',
            options: [{ key: 'ok', label: '确认', recommended: true }],
          },
        });
        assert.equal(offlineNotifyCreate.statusCode, 201);
        const offlineBody = offlineNotifyCreate.json<CreateDecisionResp>();
        assert.equal(offlineBody.notified, false);
        assert.equal(offlineBody.notifyReason, 'shell_offline');
      } finally {
        await env.close();
        await mockShell.close();
      }
    },
  );

  void test.it(
    '2. CTList 块内 @agr / @@外部AI 一键派单、自动派单回写与防自动保存重发',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('trackf-dispatch');
      const bossToken = 'boss-dispatch-fixed-token-032';
      const closedPort = await allocateClosedLocalPort();
      const env = await createTrackFTestEnv({
        dataDir: tmpDir,
        bossToken,
        shellPort: closedPort,
      });

      const remoteAddr = '10.20.30.51';
      const bossHeaders = { authorization: `Bearer ${bossToken}` };

      try {
        const fastifyApp = env.httpServer.getFastify();
        const relaySvc = env.jimu.ctx.get('relay');
        assert.ok(relaySvc !== undefined);

        await relaySvc.registerWorker({
          workerId: 'HanXin',
          displayName: '韩信',
          capabilities: ['coding'],
        });

        const dispatchEvents: ctlistPlugin.ChecklistItemDispatchedEvent[] = [];
        env.jimu.ctx.on('ctlist/item-dispatched', (payload) => {
          dispatchEvents.push(payload);
        });

        const itemRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/ctlist/items',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { title: '压测与性能诊断任务' },
        });
        assert.equal(itemRes.statusCode, 201);
        const taskItem = itemRes.json<ChecklistItemResp>().item;

        //M 2a-0. 未指定派单目标时返回通用开源说明（不含硬编码私人名称/内部代号）。
        const missingTargetDispatchRes = await fastifyApp.inject({
          method: 'POST',
          url: `/api/ctlist/items/${taskItem.id}/dispatch`,
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: {},
        });
        assert.equal(missingTargetDispatchRes.statusCode, 400);
        assert.equal(
          missingTargetDispatchRes.json<ErrorResp>().error,
          '请指定派单目标（如 @worker-id 或已注册的外部协作节点）',
        );

        //M 2a. 显式调用 POST /api/ctlist/items/:id/dispatch 派单给 @@韩信。
        const explicitDispatchRes = await fastifyApp.inject({
          method: 'POST',
          url: `/api/ctlist/items/${taskItem.id}/dispatch`,
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: {
            target: '@@韩信',
            message: '请完成数据库连接池压测并回填指标表',
          },
        });
        assert.equal(explicitDispatchRes.statusCode, 200);
        const explicitDispatch = explicitDispatchRes.json<DispatchResp>();
        assert.equal(explicitDispatch.dispatched.workerId, 'HanXin');
        assert.equal(explicitDispatch.dispatched.displayName, '韩信');
        assert.equal(explicitDispatch.block.author, '派单回执');
        assert.equal(explicitDispatch.block.authorRole, 'ai');
        assert.ok(explicitDispatch.block.content.includes('HanXin'));
        assert.equal(dispatchEvents.length, 1);

        const hanxinInbox = await relaySvc.pollInbox({ workerId: 'HanXin', state: 'pending' });
        assert.equal(hanxinInbox.items.length, 1);
        assert.equal(hanxinInbox.items[0]?.taskId, taskItem.id);
        assert.ok(hanxinInbox.items[0]?.text.includes('数据库连接池压测'));

        //M 2b. 新建人类评论块含 `@agr ` 时自动识别派单给 `agr` 并写入派单回执块。
        const createBlockRes = await fastifyApp.inject({
          method: 'POST',
          url: `/api/ctlist/items/${taskItem.id}/blocks`,
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: {
            type: 'markdown',
            authorRole: 'human',
            content: '@agr 请调研主流边缘网关并发吞吐极限并输出对比报告',
          },
        });
        assert.equal(createBlockRes.statusCode, 201);
        const createdBlockJson = createBlockRes.json<ChecklistBlockResp>();
        assert.equal(createdBlockJson.dispatched?.length, 1);
        assert.equal(createdBlockJson.dispatched?.[0]?.workerId, 'agr');
        assert.ok(createdBlockJson.item.blocks.some((blk) => blk.author === '派单回执' && blk.content.includes('agr')));

        const agrInboxFirst = await relaySvc.pollInbox({ workerId: 'agr', state: 'pending' });
        assert.equal(agrInboxFirst.items.length, 1);
        assert.ok(agrInboxFirst.items[0]?.text.includes('边缘网关并发吞吐极限'));

        //M 2c. 相同块内容重复 PATCH（模拟 3s 自动保存）不得重复入队；更新内容包含 `@@周小灵` 则派单新目标。
        const samePatchRes = await fastifyApp.inject({
          method: 'PATCH',
          url: `/api/ctlist/items/${taskItem.id}/blocks/${createdBlockJson.block.id}`,
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: {
            content: '@agr 请调研主流边缘网关并发吞吐极限并输出对比报告',
          },
        });
        assert.equal(samePatchRes.statusCode, 200);
        assert.equal(samePatchRes.json<ChecklistBlockResp>().dispatched, undefined);

        const agrInboxAfterSamePatch = await relaySvc.pollInbox({ workerId: 'agr', state: 'pending' });
        assert.equal(agrInboxAfterSamePatch.items.length, 1);

        //M 更新新文本点名 @@worker-b -> 自动派单到 WorkerB。
        const mentionWorkerBPatch = await fastifyApp.inject({
          method: 'PATCH',
          url: `/api/ctlist/items/${taskItem.id}/blocks/${createdBlockJson.block.id}`,
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: {
            content: '@@worker-b 请同步验收前端按钮触控区',
          },
        });
        assert.equal(mentionWorkerBPatch.statusCode, 200);
        assert.equal(mentionWorkerBPatch.json<ChecklistBlockResp>().dispatched?.[0]?.workerId, 'WorkerB');
        const workerBInbox = await relaySvc.pollInbox({ workerId: 'WorkerB', state: 'pending' });
        assert.equal(workerBInbox.items.length, 1);

        //M 2d. 作用域隔离：绑定到未授权范围外的 Worker Token 调 dispatch 必须返回 403 FORBIDDEN_SCOPE。
        const otherRootRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/ctlist/items',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { title: '授权范围根目录' },
        });
        const otherRootId = otherRootRes.json<ChecklistItemResp>().item.id;
        const scopedTokenRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/ctlist/tokens',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: { agentName: '限定助手', allowedRootIds: [otherRootId] },
        });
        const scopedToken = scopedTokenRes.json<IssueWorkerTokenResp>().token;
        const forbiddenDispatch = await fastifyApp.inject({
          method: 'POST',
          url: `/api/ctlist/items/${taskItem.id}/dispatch`,
          remoteAddress: remoteAddr,
          headers: { authorization: `Bearer ${scopedToken}` },
          payload: { target: 'agr' },
        });
        assert.equal(forbiddenDispatch.statusCode, 403);
      } finally {
        await env.close();
      }
    },
  );

  void test.it(
    '3. TaskSourceRef 全渠道幂等 upsert 入池：零 DB 迁移 #762、精确去重、多应用隔离与 done/cancelled 终态防重开保护',
    { timeout: 30_000 },
    async () => {
      const tmpDir = testTmp.createTestTempDir('trackf-task-source-upsert');
      const bossToken = 'boss-upsert-fixed-token-032';
      const closedPort = await allocateClosedLocalPort();
      const env = await createTrackFTestEnv({
        dataDir: tmpDir,
        bossToken,
        shellPort: closedPort,
      });

      const remoteAddr = '10.20.30.52';
      const bossHeaders = { authorization: `Bearer ${bossToken}` };

      try {
        const fastifyApp = env.httpServer.getFastify();
        const tasksSvc = env.jimu.ctx.get('tasks');
        assert.ok(tasksSvc !== undefined);

        //M 3a. 核验 #762 零 DB 迁移：schema_version 仍为 v1。
        const schemaVer = await env.jimu.ctx.db.getSchemaVersion(ctlistPlugin.TASKS_SCHEMA_COMPONENT);
        assert.equal(schemaVer?.version, 1);

        //M 3b. 未鉴权调用 POST /api/tasks/upsert-source 返回 401 SEC-01。
        const unauthRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/tasks/upsert-source',
          remoteAddress: remoteAddr,
          payload: {
            sourceRef: { channel: 'feishu', appId: 'cli_a', conversationId: 'oc_1', eventId: 'om_1' },
            title: '未授权入池尝试',
          },
        });
        assert.equal(unauthRes.statusCode, 401);

        //M 3c. 首次 HTTP upsert-source 创建新任务（created）。
        const baseSourceRef = {
          channel: 'feishu',
          tenantId: 'tnt_01',
          appId: 'cli_alpha',
          conversationId: 'oc_group_1',
          eventId: 'om_msg_100',
          actionId: 'act_1',
        };
        const firstRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/tasks/upsert-source',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: {
            sourceRef: baseSourceRef,
            title: '客户报价审批跟进',
            description: '来自飞书会话的第一条任务指令',
            executor: 'bot',
            tags: ['feishu', 'sales'],
            priority: 1,
          },
        });
        assert.equal(firstRes.statusCode, 200);
        const firstJson = firstRes.json<UpsertSourceResp>();
        assert.equal(firstJson.ok, true);
        assert.equal(firstJson.action, 'created');
        assert.equal(firstJson.protectedTerminal, false);
        assert.equal(firstJson.task.meta.dedupeKey, firstJson.dedupeKey);

        //M 模拟中间态推进到 doing（重复入池未传 status 时不得回退为 todo）。
        await tasksSvc.claimTask({ id: firstJson.task.id, owner: 'HanXin', actor: 'bot' });

        //M 3d. 相同 sourceRef 再次投递相同负载 -> 精确命中去重返回 replayed，数据库仍只有 1 条且保留 doing 进度。
        const replayRes = await fastifyApp.inject({
          method: 'POST',
          url: '/api/tasks/upsert-source',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: {
            sourceRef: baseSourceRef,
            title: '客户报价审批跟进',
            description: '来自飞书会话的第一条任务指令',
            executor: 'bot',
            tags: ['feishu', 'sales'],
            priority: 1,
          },
        });
        assert.equal(replayRes.statusCode, 200);
        const replayJson = replayRes.json<UpsertSourceResp>();
        assert.equal(replayJson.action, 'replayed');
        assert.equal(replayJson.task.id, firstJson.task.id);
        assert.equal(replayJson.task.status, 'doing');
        const tasksAfterReplay = await tasksSvc.listTasks();
        assert.equal(tasksAfterReplay.length, 1);

        //M 3e. 相同 sourceRef 带新字段变更 -> 原位更新（updated），不建重复行。
        const updateRes = await tasksSvc.upsertTaskBySourceRef({
          sourceRef: baseSourceRef,
          title: '客户报价审批跟进（加急 P0）',
          priority: 0,
        });
        assert.equal(updateRes.action, 'updated');
        assert.equal(updateRes.task.id, firstJson.task.id);
        assert.equal(updateRes.task.priority, 0);
        const tasksAfterUpdate = await tasksSvc.listTasks();
        assert.equal(tasksAfterUpdate.length, 1);

        //M 3f. 同一 eventId 分属不同 appId 或不同 actionId -> 各自独立建项不串单。
        const secondAppRes = await tasksSvc.upsertTaskBySourceRef({
          sourceRef: { ...baseSourceRef, appId: 'cli_beta' },
          title: '另一个飞书应用的同消息任务',
        });
        assert.equal(secondAppRes.action, 'created');
        assert.notEqual(secondAppRes.task.id, firstJson.task.id);

        const secondActionRes = await tasksSvc.upsertTaskBySourceRef({
          sourceRef: { ...baseSourceRef, actionId: 'act_2' },
          title: '同消息第二项动作任务',
        });
        assert.equal(secondActionRes.action, 'created');
        assert.notEqual(secondActionRes.task.id, firstJson.task.id);

        //M 3g. 终态防重开保护：将任务标为 done 与 cancelled 后再投递同来源（甚至显式传 status='todo'），绝不重开！
        await tasksSvc.updateTask({ id: firstJson.task.id, status: 'done', resultSummary: '已完成交付' });
        const replayAfterDone = await fastifyApp.inject({
          method: 'POST',
          url: '/api/tasks/upsert-source',
          remoteAddress: remoteAddr,
          headers: bossHeaders,
          payload: {
            sourceRef: baseSourceRef,
            title: '试图重开已完成任务',
            status: 'todo',
          },
        });
        assert.equal(replayAfterDone.statusCode, 200);
        const doneProtected = replayAfterDone.json<UpsertSourceResp>();
        assert.equal(doneProtected.action, 'replayed');
        assert.equal(doneProtected.protectedTerminal, true);
        assert.equal(doneProtected.task.status, 'done');
        assert.equal(doneProtected.task.title, '客户报价审批跟进（加急 P0）');
        assert.ok(doneProtected.task.completedAt !== null);

        await tasksSvc.updateTask({ id: secondActionRes.task.id, status: 'cancelled' });
        const replayAfterCancel = await tasksSvc.upsertTaskBySourceRef({
          sourceRef: { ...baseSourceRef, actionId: 'act_2' },
          title: '试图重开已取消任务',
          status: 'todo',
        });
        assert.equal(replayAfterCancel.action, 'replayed');
        assert.equal(replayAfterCancel.protectedTerminal, true);
        assert.equal(replayAfterCancel.task.status, 'cancelled');

        //M 3h. 人类专属护栏：bot 源事件严禁将 humanOnly=true 任务直接改写或执行。
        const humanTaskRes = await tasksSvc.upsertTaskBySourceRef({
          sourceRef: { ...baseSourceRef, actionId: 'act_human_1' },
          title: '需老板线下签字确认',
          humanOnly: true,
        });
        assert.equal(humanTaskRes.action, 'created');
        assert.equal(humanTaskRes.task.executor, 'human');
        await assert.rejects(
          async () => {
            await tasksSvc.upsertTaskBySourceRef({
              sourceRef: { ...baseSourceRef, actionId: 'act_human_1' },
              title: '机器人企图越权修改人类任务',
              actor: 'bot',
            });
          },
          (err: unknown) => err instanceof ctlistPlugin.TasksError && err.code === 'HUMAN_ONLY_GUARD',
        );
      } finally {
        await env.close();
      }
    },
  );
});
