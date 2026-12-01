/**
 * Stage 6 插件体系强契约验收测试（12 正式生产插件 + 2 扩展插件 + mock-echo，零旧兼容别名残留）：
 * 1. 精确 12 插件清单与 `config.example.yaml` 100% 对齐 + 2 扩展插件（`jev-decision` / `peer-node`）+ `mock-echo` 按需可解析 + 防原型链污染；
 * 2. 全部 12 插件倒序冷启 + 真实 HTTP（`127.0.0.1:0`）路由零冲突 + `#762` 7 条基线 `schema_version` 冻结与二次重启零迁移；
 * 3. 12 个已移除旧插件名全量返回 `undefined` 且配置挂载标记 `failed`，5 组合并主插件幂等重挂与 12+2 全量协同零冲突；
 * 4. `ctlist` 独立零库模式 vs 带 `db` 双模 vs `enableTasks: false` vs 已移除旧名 `checklist` 不再挂载；
 * 5. 关口一（`session/before-model`）在 `agent-core` 内运行期执行顺序锁定：`bots` → `contextFit` → `modelPi`。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'bun:test';
import * as piAi from '@earendil-works/pi-ai';
import * as yaml from 'yaml';
import * as mainMod from '../src/Main.ts';
import * as agentCorePlugin from '../src/plugins/agent-core/index.ts';
import * as pluginsIndex from '../src/plugins/Index.ts';
import type { TraceRecordPayload } from '../src/plugins/trace/index.ts';
import * as testTmp from './TestTmp.ts';

/** JimuBots 仓库根目录（当前单测位于 `tests/`）。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** 正式内置生产插件精确 12 项基线清单（与 `config.example.yaml` 顺序严格一致）。 */
const EXPECTED_CANONICAL_PLUGINS: readonly string[] = [
  'db',
  'auth',
  'security-gate',
  'programs',
  'runtime-tools',
  'trace',
  'memory',
  'ctlist',
  'agent-core',
  'collab',
  'feishu',
  'web-api',
];

/** 2 个可选按需启用的扩展插件清单。 */
const EXPECTED_EXTENSION_PLUGINS: readonly string[] = ['jev-decision', 'peer-node'];

/** 已彻底移除的 12 个旧细粒度插件名全集（均不可再解析或挂载）。 */
const EXPECTED_REMOVED_LEGACY_NAMES: readonly string[] = [
  'decision',
  'approval',
  'workspaces',
  'file-tools',
  'exec',
  'bots',
  'model-pi',
  'context-fit',
  'checklist',
  'tasks',
  'relay',
  'swarm',
];

/** `#762` 8 条基线数据库组件与冻结版本号映射（bots 严守 v3，新增独立 session_queue@1）。 */
const EXPECTED_SCHEMA_VERSIONS: Readonly<Record<string, number>> = {
  auth: 1,             /** 多账号登录与会话表基线版本 */
  bots: 3,             /** 机器人会话分叉与消息表基线版本 */
  memory: 1,           /** FTS5 记忆底座表基线版本 */
  relay: 1,            /** 跨机协同收件箱表基线版本 */
  session_queue: 1,    /** 会话持久化 FIFO 队列与全局幂等表基线版本 */
  swarm: 1,            /** 后台蜂群批次与锁表基线版本 */
  tasks: 1,            /** 统一任务控制面表基线版本 */
  trace: 1,            /** 全量事件 seq 快照表基线版本 */
};

/** 单个 YAML 插件条目类型（支持字符串或 `{ name, config? }` 对象）。 */
type YamlPluginEntry =
  | string
  | {
      readonly name: string;                       /** 插件唯一标识名称 */
      readonly config?: Record<string, unknown>;   /** 可选插件局部配置段 */
    };

/** 构造测试配置 YAML 的入参对象（遵循 `#783` 单对象入参规范）。 */
interface BuildConsolidationYamlInput {
  readonly plugins: readonly YamlPluginEntry[];    /** 待挂载的插件条目数组 */
  readonly token?: string;                         /** 可选主管理鉴权令牌 */
  readonly includeDemoProvider?: boolean;          /** 是否注入离线可测供应商与机器人配置 */
  readonly demoBotSystemPrompt?: string;           /** 离线测试机器人系统提示词 */
}

/** 数据库 `schema_version` 查询行结构。 */
interface SchemaVersionQueryRow extends Record<string, unknown> {
  readonly component: string;      /** 组件唯一名称 */
  readonly version: number;        /** 冻结整数版本号 */
  readonly updated_at: number;     /** 落盘毫秒时间戳 */
}

/**
 * 构造插件瘦身验收测试专用 YAML 配置（绑定 `127.0.0.1:0`、关闭飞书长连接、清空托管程序）。
 * @param input YAML 构造参数对象。
 * @returns 序列化后的 YAML 文本。
 */
function buildConsolidationTestYaml(input: BuildConsolidationYamlInput): string {
  const docObject: Record<string, unknown> = {
    server: {
      host: '127.0.0.1',             /** 强制本机回环监听防防火墙弹窗 */
      port: 0,                       /** 使用临时空闲端口避免冲突 */
      token: input.token ?? '',      /** 管理接口访问令牌 */
      worker_token: '',              /** 节点协同令牌留空 */
    },
    storage: {
      data_dir_name: 'jimubotsData', /** 隔离数据目录标识 */
    },
    db: {
      dialect: 'sqlite',             /** 默认 SQLite 方言 */
      file: 'data/jimubots.db',      /** 数据目录下隔离 SQLite 文件 */
    },
    workspaces: {
      default: 'workspace',          /** 默认授权工作区相对路径 */
    },
    programs: [],                    /** 测试期不拉起外部子进程 */
    channels: {
      feishu: {
        enabled: false,              /** 严禁测试期建立飞书外部长连接 */
        app_id: '',                  /** 测试留空 */
        app_secret: '',              /** 测试留空 */
      },
    },
    plugins: input.plugins,          /** 测试目标插件装配序列 */
  };

  if (input.includeDemoProvider === true) {
    docObject.providers = {
      stub: {
        api: 'openai-completions',           /** 离线测试协议类型 */
        base_url: 'https://api.example.com/v1', /** 合法外链占位地址（通过 SEC-05 校验） */
        api_key: 'sk-phase5-offline-stub',   /** 离线占位密钥（绝不发外网请求） */
        models: ['order-model'],             /** 测试声明模型 ID */
      },
    };
    docObject.bots = [
      {
        id: 'order-bot',                                          /** 关口顺序验收专用机器人 ID */
        name: '顺序验证机',                                         /** 机器人展示名称 */
        model: 'stub/order-model',                                /** 绑定离线 stub 供应商模型 */
        system_prompt: input.demoBotSystemPrompt ?? 'BOT_PROMPT', /** 由 bots 关口一注入的系统提示词 */
        workspace: 'default',                                     /** 绑定默认工作区 */
      },
    ];
  }

  return yaml.stringify(docObject);
}

/**
 * 解析 YAML 配置对象中的 `plugins:` 数组为规范插件名列表。
 * @param parsedYaml 已解析的 YAML 根对象。
 * @returns 插件名顺序数组。
 */
function extractPluginNamesFromYaml(parsedYaml: unknown): string[] {
  assert.equal(typeof parsedYaml, 'object');
  assert.notEqual(parsedYaml, null);
  const rawPlugins = (parsedYaml as { plugins?: unknown }).plugins;
  assert.equal(Array.isArray(rawPlugins), true);

  const extractedNames: string[] = [];
  for (const rawEntry of rawPlugins as unknown[]) {
    if (typeof rawEntry === 'string') {
      extractedNames.push(rawEntry);
      continue;
    }
    assert.equal(typeof rawEntry, 'object');
    assert.notEqual(rawEntry, null);
    const entryName = (rawEntry as { name?: unknown }).name;
    assert.equal(typeof entryName, 'string');
    extractedNames.push(entryName as string);
  }
  return extractedNames;
}

/**
 * 校验给定插件拓扑排序结果严格无环且满足每个插件声明的 `inject` 与 `optionalInject` 前置顺序。
 * @param input 包含原始列表与排序后列表的校验参数。
 */
function assertValidTopologicalOrder(input: {
  readonly rawNames: readonly string[];     /** 输入插件名集合 */
  readonly orderedNames: readonly string[]; /** `sortPluginsByDependencies` 产出序列 */
}): void {
  const { rawNames, orderedNames } = input;
  const uniqueRawSet = new Set(rawNames);
  assert.equal(orderedNames.length, uniqueRawSet.size);
  assert.equal(new Set(orderedNames).size, orderedNames.length);

  const positionMap = new Map<string, number>();
  for (let index = 0; index < orderedNames.length; index += 1) {
    positionMap.set(orderedNames[index], index);
  }

  //M 校验核心跨层依赖边：db 先于所有库依赖插件，security-gate 先于 runtime-tools，agent-core 先于 collab/feishu/web-api。
  const dbIndex = positionMap.get('db') ?? -1;
  const securityGateIndex = positionMap.get('security-gate') ?? -1;
  const runtimeToolsIndex = positionMap.get('runtime-tools') ?? -1;
  const ctlistIndex = positionMap.get('ctlist') ?? -1;
  const agentCoreIndex = positionMap.get('agent-core') ?? -1;
  const collabIndex = positionMap.get('collab') ?? -1;
  const feishuIndex = positionMap.get('feishu') ?? -1;
  const webApiIndex = positionMap.get('web-api') ?? -1;

  for (const dbConsumer of ['auth', 'trace', 'memory', 'ctlist', 'agent-core', 'collab']) {
    const consumerIndex = positionMap.get(dbConsumer) ?? -1;
    assert.equal(dbIndex >= 0 && dbIndex < consumerIndex, true, `db 必须排在 ${dbConsumer} 之前`);
  }
  assert.equal(securityGateIndex < runtimeToolsIndex, true, 'security-gate 必须排在 runtime-tools 之前');
  assert.equal(runtimeToolsIndex < agentCoreIndex, true, 'runtime-tools 必须排在 agent-core 之前');
  assert.equal(ctlistIndex < collabIndex, true, 'ctlist 必须排在 collab 之前');
  assert.equal(agentCoreIndex < collabIndex, true, 'agent-core 必须排在 collab 之前');
  assert.equal(agentCoreIndex < feishuIndex, true, 'agent-core 必须排在 feishu 之前');
  assert.equal(agentCoreIndex < webApiIndex, true, 'agent-core 必须排在 web-api 之前');
}

/**
 * 从当前已挂载应用的数据库读取全部 `schema_version` 记录并按 `component` 升序返回。
 * @param jimuApp 已启动且包含 `db` 服务的 JimuApp 实例。
 * @returns `schema_version` 排序行数组。
 */
async function querySchemaVersions(jimuApp: mainMod.JimuApp): Promise<SchemaVersionQueryRow[]> {
  return jimuApp.ctx.db.query<SchemaVersionQueryRow>(
    'SELECT component, version, updated_at FROM schema_version ORDER BY component ASC',
  );
}

/**
 * 收集指定会话类型下已注册的工具名称数组（保序）。
 * @param input 包含应用上下文与会话类型的入参对象。
 * @returns 工具名称数组。
 */
function listToolNamesForKind(input: {
  readonly jimuApp: mainMod.JimuApp; /** 已启动的应用实例 */
  readonly sessionKind: string;      /** 会话类型（front / background） */
}): string[] {
  return input.jimuApp.ctx.tools.listForKind(input.sessionKind).map((toolSummary) => toolSummary.name);
}

void test.describe('Stage 6 插件体系强契约验收（12 正式插件 + 2 扩展插件 + 零旧别名残留）', () => {
  void test.it(
    '用例 1：精确 12 插件清单与 config.example.yaml 100% 对齐、2 扩展与 mock-echo 可解析、拓扑无环且拒绝旧别名与原型链污染',
    () => {
      //M 1a. 断言 listBuiltinPlugins() 严格返回 12 个正式生产插件，零混入扩展插件、mock-echo 与 12 个已移除旧名。
      const builtinSummaries = pluginsIndex.listBuiltinPlugins();
      const builtinNames = builtinSummaries.map((pluginSummary) => pluginSummary.name);
      assert.equal(builtinNames.length, 12);
      assert.deepEqual(builtinNames, [...EXPECTED_CANONICAL_PLUGINS]);
      assert.equal(builtinNames.includes('mock-echo'), false);
      for (const extPluginName of EXPECTED_EXTENSION_PLUGINS) {
        assert.equal(builtinNames.includes(extPluginName), false, `正式清单不应包含扩展插件 ${extPluginName}`);
      }
      for (const removedLegacyName of EXPECTED_REMOVED_LEGACY_NAMES) {
        assert.equal(builtinNames.includes(removedLegacyName), false, `正式清单绝不应包含已移除旧名 ${removedLegacyName}`);
      }

      //M 1b. 读取根目录 config.example.yaml，断言前 12 项与正式基线严格一致、auth 紧随 db，且开箱挂载 peer-node 扩展。
      const exampleConfigPath = path.join(REPO_ROOT, 'config.example.yaml');
      const exampleConfigText = fs.readFileSync(exampleConfigPath, 'utf8');
      const parsedExampleConfig: unknown = yaml.parse(exampleConfigText);
      const examplePluginNames = extractPluginNamesFromYaml(parsedExampleConfig);

      assert.equal(examplePluginNames.length, 13);
      assert.deepEqual(examplePluginNames, [...EXPECTED_CANONICAL_PLUGINS, 'peer-node']);
      assert.equal(examplePluginNames.indexOf('db'), 0);
      assert.equal(examplePluginNames.indexOf('auth'), 1);
      assert.equal(examplePluginNames.includes('mock-echo'), false);
      for (const removedLegacyName of EXPECTED_REMOVED_LEGACY_NAMES) {
        assert.equal(examplePluginNames.includes(removedLegacyName), false);
      }

      //M 1c. 倒序输入 sortPluginsByDependencies 验证严格无环且拓扑依赖顺序完全有效。
      const reversedPluginNames = [...examplePluginNames].reverse();
      const sortedPluginNames = pluginsIndex.sortPluginsByDependencies(reversedPluginNames);
      assertValidTopologicalOrder({
        rawNames: reversedPluginNames,
        orderedNames: sortedPluginNames,
      });

      //M 1d. 防原型链污染 + 已移除旧名全返回 undefined + 2 扩展插件与 mock-echo 均可解析。
      assert.equal(pluginsIndex.getPlugin('toString'), undefined);
      assert.equal(pluginsIndex.getPlugin('__proto__'), undefined);
      assert.equal(pluginsIndex.getPlugin('constructor'), undefined);
      for (const removedLegacyName of EXPECTED_REMOVED_LEGACY_NAMES) {
        assert.equal(
          pluginsIndex.getPlugin(removedLegacyName),
          undefined,
          `已移除旧名 ${removedLegacyName} 必须返回 undefined`,
        );
      }

      for (const extPluginName of EXPECTED_EXTENSION_PLUGINS) {
        const extModule = pluginsIndex.getPlugin(extPluginName);
        assert.notEqual(extModule, undefined, `扩展插件 ${extPluginName} 必须可解析`);
        assert.equal(extModule?.name, extPluginName);
      }

      const mockEchoModule = pluginsIndex.getPlugin('mock-echo');
      assert.notEqual(mockEchoModule, undefined);
      assert.equal(mockEchoModule?.name, 'mock-echo');

      //M P0-2 解耦验收：playground 独立注册于 EXTENSION_PLUGINS，不再由 collab 越界挂载。
      const playgroundModule = pluginsIndex.getPlugin('playground');
      assert.notEqual(playgroundModule, undefined, '扩展插件 playground 必须独立可解析');
      assert.equal(playgroundModule?.name, 'playground');
    },
  );

  void test.it(
    '用例 2：全部 12 插件倒序冷启 + 真实 HTTP（127.0.0.1:0）无冲突 + #762 7 条基线表版本冻结与二次重启零迁移',
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-p5-12full-');
      const bossToken = 'jimu-phase5-boss-token-2026';
      const reversedPlugins = [...EXPECTED_CANONICAL_PLUGINS].reverse();
      const fullConfigYaml = buildConsolidationTestYaml({
        plugins: reversedPlugins,
        token: bossToken,
      });

      let firstApp: mainMod.JimuApp | undefined;
      let restartedApp: mainMod.JimuApp | undefined;
      try {
        //M 2a. 以 12 插件倒序冷启并真实监听 127.0.0.1:0。
        firstApp = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: fullConfigYaml,
          startHttp: true,
          port: 0,
        });

        assert.equal(firstApp.ctx.resources.pluginStatus.length, 12);
        for (const statusItem of firstApp.ctx.resources.pluginStatus) {
          assert.equal(
            statusItem.state,
            'ok',
            `插件 ${statusItem.name} 启动应为 ok，实际为 ${statusItem.state}：${statusItem.error}`,
          );
        }

        //M 2b. 真实 HTTP 请求核验全部核心插件端点（带鉴权头），断言零路由冲突且全部返回 200。
        const listenPort = firstApp.server?.getPort() ?? 0;
        assert.equal(listenPort > 0, true);
        const baseUrl = `http://127.0.0.1:${String(listenPort)}`;
        const authHeaders = { authorization: `Bearer ${bossToken}` };

        const probeRoutes: readonly string[] = [
          '/api/health',
          '/api/users',
          '/api/approvals',
          '/api/programs',
          '/api/workspaces',
          '/api/bots',
          '/api/ctlist/meta',
          '/api/tasks',
          '/api/relay/workers',
          '/api/swarm/batches',
          '/api/feishu/status',
          '/api/memory/search?q=phase5',
        ];
        for (const routePath of probeRoutes) {
          const httpResponse = await fetch(`${baseUrl}${routePath}`, { headers: authHeaders });
          assert.equal(httpResponse.status, 200, `路由 ${routePath} 应返回 200，实际为 ${String(httpResponse.status)}`);
        }

        //M 2c. 校验 SQLite schema_version 精确落盘并冻结 8 条基线记录（bots=3 不变 + session_queue=1）。
        const initialVersionRows = await querySchemaVersions(firstApp);
        assert.equal(initialVersionRows.length, 8);
        const versionMap: Record<string, number> = {};
        const initialUpdatedAtMap = new Map<string, number>();
        for (const row of initialVersionRows) {
          versionMap[row.component] = row.version;
          initialUpdatedAtMap.set(row.component, row.updated_at);
        }
        assert.deepEqual(versionMap, EXPECTED_SCHEMA_VERSIONS);

        //M 2d. 关闭后在同数据目录二次倒序重启：全部 12 插件 ok 且 8 条 schema_version 零迁移直通（updated_at 不变）。
        await firstApp.close();
        firstApp = undefined;

        restartedApp = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: fullConfigYaml,
          startHttp: true,
          port: 0,
        });
        assert.equal(restartedApp.ctx.resources.pluginStatus.length, 12);
        for (const statusItem of restartedApp.ctx.resources.pluginStatus) {
          assert.equal(statusItem.state, 'ok', `二次重启插件 ${statusItem.name} 应为 ok`);
        }

        const restartedVersionRows = await querySchemaVersions(restartedApp);
        assert.equal(restartedVersionRows.length, 8);
        for (const row of restartedVersionRows) {
          assert.equal(row.version, EXPECTED_SCHEMA_VERSIONS[row.component]);
          assert.equal(
            row.updated_at,
            initialUpdatedAtMap.get(row.component),
            `二次重启 ${row.component} 的 updated_at 应保持不变（零迁移直通）`,
          );
        }

        const restartPort = restartedApp.server?.getPort() ?? 0;
        const restartHealthRes = await fetch(`http://127.0.0.1:${String(restartPort)}/api/health`);
        assert.equal(restartHealthRes.status, 200);
      } finally {
        if (restartedApp !== undefined) {
          await restartedApp.close();
        }
        if (firstApp !== undefined) {
          await firstApp.close();
        }
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '用例 3：已移除旧名拒绝挂载 + 5 组合并主插件幂等重挂 + 12 正式与 2 扩展协同零冲突',
    async () => {
      //M 3a. 逐一断言 12 个已移除旧名均返回 undefined，且在配置中使用时会精准记为 failed 而不污染生产插件。
      const removedDir = testTmp.createTestTempDir('jimu-s6-p5-removed-');
      const baselineDir = testTmp.createTestTempDir('jimu-s6-p5-base-');
      const fullExtDir = testTmp.createTestTempDir('jimu-s6-p5-ext-');

      const consolidatedPlugins: readonly string[] = [
        'security-gate',
        'runtime-tools',
        'ctlist',
        'agent-core',
        'collab',
      ];
      const canonicalGroupPlugins: readonly string[] = ['db', ...consolidatedPlugins, 'web-api'];
      const fullWithExtensionsPlugins: readonly string[] = [
        ...EXPECTED_EXTENSION_PLUGINS,
        ...EXPECTED_CANONICAL_PLUGINS,
      ].reverse();

      let removedCheckApp: mainMod.JimuApp | undefined;
      let baselineApp: mainMod.JimuApp | undefined;
      let fullExtApp: mainMod.JimuApp | undefined;
      try {
        removedCheckApp = await mainMod.createApp({
          dataDir: removedDir,
          configYaml: buildConsolidationTestYaml({ plugins: ['db', ...EXPECTED_REMOVED_LEGACY_NAMES] }),
          startHttp: false,
        });
        const removedStatusMap = new Map(
          removedCheckApp.ctx.resources.pluginStatus.map((statusItem) => [statusItem.name, statusItem]),
        );
        assert.equal(removedStatusMap.get('db')?.state, 'ok');
        for (const removedName of EXPECTED_REMOVED_LEGACY_NAMES) {
          assert.equal(pluginsIndex.getPlugin(removedName), undefined);
          assert.equal(removedStatusMap.get(removedName)?.state, 'failed', `已移除旧名 ${removedName} 状态必须为 failed`);
        }

        //M 3b. 启动 5 组合并主插件 + db + web-api（含真实 HTTP 路由），验证全部底层服务就绪且幂等重调 apply 零冲突。
        baselineApp = await mainMod.createApp({
          dataDir: baselineDir,
          configYaml: buildConsolidationTestYaml({ plugins: canonicalGroupPlugins }),
          startHttp: true,
          port: 0,
        });
        assert.equal(baselineApp.ctx.resources.pluginStatus.length, canonicalGroupPlugins.length);
        for (const statusItem of baselineApp.ctx.resources.pluginStatus) {
          assert.equal(statusItem.state, 'ok', `插件 ${statusItem.name} 应为 ok，实际为 ${statusItem.state}`);
        }

        const baselineFrontTools = listToolNamesForKind({ jimuApp: baselineApp, sessionKind: 'front' }).sort();
        const baselineBgTools = listToolNamesForKind({ jimuApp: baselineApp, sessionKind: 'background' }).sort();
        assert.equal(new Set(baselineFrontTools).size, baselineFrontTools.length);
        assert.equal(new Set(baselineBgTools).size, baselineBgTools.length);

        const expectedServiceKeys = [
          'decision',
          'approval',
          'workspaces',
          'fileTools',
          'exec',
          'mediaGen',
          'vision',
          'checklist',
          'tasks',
          'bots',
          'modelPi',
          'contextFit',
          'subsessions',
          'relay',
          'swarm',
          'personas',
          'fastDecision',
          'webApi',
        ] as const;
        const serviceIdentitySymbol = Symbol('phase5.serviceIdentity');
        for (const serviceKey of expectedServiceKeys) {
          const serviceInstance = baselineApp.ctx.get(serviceKey) as Record<symbol, unknown> | undefined;
          assert.notEqual(serviceInstance, undefined, `服务 ctx.${serviceKey} 必须就绪`);
          serviceInstance![serviceIdentitySymbol] = serviceKey;
        }

        //M 复调 5 组合并主插件 apply：不得覆写底层服务实例、不得重复注册工具或触发路由冲突。
        for (const groupPluginName of consolidatedPlugins) {
          const groupModule = pluginsIndex.getPlugin(groupPluginName);
          assert.notEqual(groupModule, undefined);
          await Promise.resolve(groupModule!.apply(baselineApp.ctx));
        }
        for (const serviceKey of expectedServiceKeys) {
          const afterInstance = baselineApp.ctx.get(serviceKey) as Record<symbol, unknown> | undefined;
          assert.equal(
            afterInstance?.[serviceIdentitySymbol],
            serviceKey,
            `幂等重调主插件后 ctx.${serviceKey} 底层服务实例必须保持一致`,
          );
        }
        assert.deepEqual(
          listToolNamesForKind({ jimuApp: baselineApp, sessionKind: 'front' }).sort(),
          baselineFrontTools,
        );
        assert.deepEqual(
          listToolNamesForKind({ jimuApp: baselineApp, sessionKind: 'background' }).sort(),
          baselineBgTools,
        );

        const baselineFastify = baselineApp.server!.getFastify();
        for (const routePath of [
          '/api/health',
          '/api/approvals',
          '/api/workspaces',
          '/api/bots',
          '/api/ctlist/meta',
          '/api/checklist/meta',
          '/api/tasks',
          '/api/relay/workers',
          '/api/swarm/batches',
        ]) {
          const injectRes = await baselineFastify.inject({ method: 'GET', url: routePath });
          assert.equal(injectRes.statusCode, 200, `路由 ${routePath} 应返回 200`);
        }

        //M 3c. 12 正式插件 + 2 扩展插件（jev-decision + peer-node）全量倒序冷启零冲突且全部就绪。
        fullExtApp = await mainMod.createApp({
          dataDir: fullExtDir,
          configYaml: buildConsolidationTestYaml({ plugins: fullWithExtensionsPlugins }),
          startHttp: true,
          port: 0,
        });
        assert.equal(fullExtApp.ctx.resources.pluginStatus.length, 14);
        for (const statusItem of fullExtApp.ctx.resources.pluginStatus) {
          assert.equal(
            statusItem.state,
            'ok',
            `12+2 全量插件 ${statusItem.name} 应为 ok，实际为 ${statusItem.state}：${statusItem.error}`,
          );
        }
        assert.notEqual(fullExtApp.ctx.get('jevDecision'), undefined);
        assert.notEqual(fullExtApp.ctx.get('peerNode'), undefined);
        const fullExtFrontTools = listToolNamesForKind({ jimuApp: fullExtApp, sessionKind: 'front' });
        assert.equal(new Set(fullExtFrontTools).size, fullExtFrontTools.length);
      } finally {
        if (fullExtApp !== undefined) {
          await fullExtApp.close();
        }
        if (baselineApp !== undefined) {
          await baselineApp.close();
        }
        if (removedCheckApp !== undefined) {
          await removedCheckApp.close();
        }
        testTmp.removeTestTempDir(fullExtDir);
        testTmp.removeTestTempDir(baselineDir);
        testTmp.removeTestTempDir(removedDir);
      }
    },
  );

  void test.it(
    '用例 4：ctlist 独立零库模式 vs 带 db 双模 vs enableTasks=false vs 已移除旧名 checklist 不再挂载',
    async () => {
      const noDbDir = testTmp.createTestTempDir('jimu-s6-p5-ctlist-nodb-');
      const withDbDir = testTmp.createTestTempDir('jimu-s6-p5-ctlist-db-');
      const disabledTasksDir = testTmp.createTestTempDir('jimu-s6-p5-ctlist-notasks-');
      const removedChecklistDir = testTmp.createTestTempDir('jimu-s6-p5-removed-chk-');

      let noDbApp: mainMod.JimuApp | undefined;
      let withDbApp: mainMod.JimuApp | undefined;
      let disabledTasksApp: mainMod.JimuApp | undefined;
      let removedChecklistApp: mainMod.JimuApp | undefined;
      try {
        //M 4a. ['ctlist'] 无 db 独立启动：checklist 就绪、tasks 为 undefined、不落盘 SQLite 库文件。
        noDbApp = await mainMod.createApp({
          dataDir: noDbDir,
          configYaml: buildConsolidationTestYaml({ plugins: ['ctlist'] }),
          startHttp: true,
          port: 0,
        });
        assert.notEqual(noDbApp.ctx.get('checklist'), undefined);
        assert.equal(noDbApp.ctx.get('tasks'), undefined);
        assert.equal(fs.existsSync(path.join(noDbDir, 'data', 'jimubots.db')), false);
        const noDbMetaRes = await noDbApp.server!.getFastify().inject({
          method: 'GET',
          url: '/api/ctlist/meta',
        });
        assert.equal(noDbMetaRes.statusCode, 200);

        //M 4b. ['db', 'ctlist'] 双模启动：checklist 与 tasks 同时就绪，建 tasks 表并落盘 tasks=1。
        withDbApp = await mainMod.createApp({
          dataDir: withDbDir,
          configYaml: buildConsolidationTestYaml({ plugins: ['db', 'ctlist'] }),
          startHttp: true,
          port: 0,
        });
        assert.notEqual(withDbApp.ctx.get('checklist'), undefined);
        assert.notEqual(withDbApp.ctx.get('tasks'), undefined);
        const hasTasksTableWithDb = await withDbApp.ctx.db.tableExists('tasks');
        assert.equal(hasTasksTableWithDb, true);
        const tasksVersion = await withDbApp.ctx.db.getSchemaVersion('tasks');
        assert.equal(tasksVersion?.version, 1);

        const dualMetaRes = await withDbApp.server!.getFastify().inject({
          method: 'GET',
          url: '/api/ctlist/meta',
        });
        assert.equal(dualMetaRes.statusCode, 200);
        const dualTasksRes = await withDbApp.server!.getFastify().inject({
          method: 'GET',
          url: '/api/tasks',
        });
        assert.equal(dualTasksRes.statusCode, 200);

        //M 4c. ['db', 'ctlist'] + { enableTasks: false }：仅 checklist 就绪，tasks 为 undefined 且零建 tasks 表。
        disabledTasksApp = await mainMod.createApp({
          dataDir: disabledTasksDir,
          configYaml: buildConsolidationTestYaml({
            plugins: ['db', { name: 'ctlist', config: { enableTasks: false } }],
          }),
          startHttp: false,
        });
        assert.notEqual(disabledTasksApp.ctx.get('checklist'), undefined);
        assert.equal(disabledTasksApp.ctx.get('tasks'), undefined);
        const hasTasksWhenDisabled = await disabledTasksApp.ctx.db.tableExists('tasks');
        assert.equal(hasTasksWhenDisabled, false);

        //M 4d. ['db', 'checklist'] 已移除旧名启动：checklist 记为 failed，checklist 与 tasks 均未挂载且零建表。
        removedChecklistApp = await mainMod.createApp({
          dataDir: removedChecklistDir,
          configYaml: buildConsolidationTestYaml({ plugins: ['db', 'checklist'] }),
          startHttp: false,
        });
        const removedChecklistStatus = removedChecklistApp.ctx.resources.pluginStatus.find(
          (statusItem) => statusItem.name === 'checklist',
        );
        assert.equal(removedChecklistStatus?.state, 'failed');
        assert.equal(removedChecklistApp.ctx.get('checklist'), undefined);
        assert.equal(removedChecklistApp.ctx.get('tasks'), undefined);
        const hasTasksInRemovedChecklist = await removedChecklistApp.ctx.db.tableExists('tasks');
        assert.equal(hasTasksInRemovedChecklist, false);
        const checklistTables = await removedChecklistApp.ctx.db.query<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND lower(name) LIKE '%checklist%'",
        );
        assert.equal(checklistTables.length, 0);
      } finally {
        if (removedChecklistApp !== undefined) {
          await removedChecklistApp.close();
        }
        if (disabledTasksApp !== undefined) {
          await disabledTasksApp.close();
        }
        if (withDbApp !== undefined) {
          await withDbApp.close();
        }
        if (noDbApp !== undefined) {
          await noDbApp.close();
        }
        testTmp.removeTestTempDir(removedChecklistDir);
        testTmp.removeTestTempDir(disabledTasksDir);
        testTmp.removeTestTempDir(withDbDir);
        testTmp.removeTestTempDir(noDbDir);
      }
    },
  );

  void test.it(
    '用例 5：关口一（session/before-model）在 agent-core 内执行顺序锁定为 bots → contextFit → modelPi',
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-s6-p5-gate1-');
      const expectedSystemPrompt = 'PHASE5_BOTS_SYSTEM_PROMPT_ORDER_LOCK';
      const expectedSystemMd5 = agentCorePlugin.computeMd5Fingerprint(expectedSystemPrompt);

      let jimuApp: mainMod.JimuApp | undefined;
      try {
        jimuApp = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: buildConsolidationTestYaml({
            plugins: ['agent-core', 'runtime-tools', 'db'],
            includeDemoProvider: true,
            demoBotSystemPrompt: expectedSystemPrompt,
          }),
          startHttp: false,
        });

        //M 5a. 故意逆序注册 z_order_tool 再注册 a_order_tool，验证 contextFit 会在 modelPi 之前按字母序重排。
        jimuApp.ctx.tools.register({
          name: 'z_order_tool',
          description: '验证工具排序用 Z 工具',
          sessionKinds: ['front'],
          run: () => 'z-ok',
        });
        jimuApp.ctx.tools.register({
          name: 'a_order_tool',
          description: '验证工具排序用 A 工具',
          sessionKinds: ['front'],
          run: () => 'a-ok',
        });

        const executionOrder: string[] = [];
        let contextFitSortedTools: string[] = [];
        let modelPiToolNames: string[] = [];
        let modelPiSystemPrompt = '';
        let modelPiSawContextFitFingerprint = false;
        let activeSessionId = '';

        //M 5b. 监听 contextFit 发射的 trace/record，捕获其执行时序与它看到的工具清单（应已被 bots 剔除 read_session_history）。
        jimuApp.ctx.on('trace/record', (payload: TraceRecordPayload) => {
          if (payload.eventName !== 'context-fit/before-model') return;

          executionOrder.push('contextFit');
          activeSessionId = payload.sessionId ?? '';
          const snapshotObj = payload.snapshot as { sortedToolNames?: unknown } | undefined;
          if (Array.isArray(snapshotObj?.sortedToolNames)) {
            contextFitSortedTools = snapshotObj.sortedToolNames.map((toolName) => String(toolName));
          }
        });

        //M 5c. 注入 modelPi 离线 transport，捕获其执行时序及最终收到的系统词、排序工具与指纹状态。
        const currentApp = jimuApp;
        jimuApp.ctx.modelPi.setTransport((transportInput) => {
          executionOrder.push('modelPi');
          modelPiSystemPrompt = piAi.getCurrentSystemPrompt(transportInput.context.messages) ?? '';
          modelPiToolNames = piAi
            .getDeclaredTools(transportInput.context.messages)
            .map((toolItem) => toolItem.name);

          const liveSession = currentApp.ctx.sessions.get(activeSessionId);
          const beforeModelSystemMd5 = liveSession?.row.meta.promptFingerprints?.beforeModelSystem;
          const actualCombinedMd5 = agentCorePlugin.computeMd5Fingerprint(modelPiSystemPrompt);
          modelPiSawContextFitFingerprint = beforeModelSystemMd5 === actualCombinedMd5;

          return piAi.fauxAssistantMessage('gate1-order-locked');
        });

        //M 5d. 以 front 会话 + high 思考档触发完整关口一链路，一次性验证 bots → contextFit → modelPi 因果序。
        const replyResult = await jimuApp.ctx.bots.receiveMessage({
          bot: 'order-bot',
          text: 'verify gate1 execution order',
          kind: 'front',
          thinkingEffort: 'high',
        });

        assert.equal(replyResult.ok, true);
        assert.equal(replyResult.reply, 'gate1-order-locked');

        //M 证明 1（bots → contextFit）：
        //M   a) contextFit 看到的 sortedToolNames 已不含 bots 隐藏的 read_session_history；
        //M   b) contextFit 计算的 beforeModelSystem MD5 精确等于 bots 注入（含运行时环境自知）后的完整系统词 MD5；
        //M   c) front 会话 thinkingEffort=high 已被 bots 封顶为 medium。
        assert.equal(contextFitSortedTools.length > 0, true);
        assert.equal(contextFitSortedTools.includes('read_session_history'), false);
        assert.equal(modelPiSawContextFitFingerprint, true);

        const finishedSession = jimuApp.ctx.sessions.get(replyResult.sessionId);
        assert.equal(finishedSession?.row.meta.maxThinkingEffort, 'medium');
        assert.equal(
          finishedSession?.row.meta.promptFingerprints?.beforeModelSystem,
          agentCorePlugin.computeMd5Fingerprint(modelPiSystemPrompt),
        );
        assert.equal(modelPiSystemPrompt.includes(expectedSystemPrompt), true);
        assert.equal(modelPiSystemPrompt.includes('[运行时环境自知]'), true);
        assert.equal(expectedSystemMd5.length > 0, true);

        //M 证明 2（contextFit → modelPi）：
        //M   a) 运行时事件顺序严格为 ['contextFit', 'modelPi']；
        //M   b) modelPi 收到的工具清单已由 contextFit 严格按字典序排好（a_order_tool 排在 z_order_tool 前）；
        //M   c) modelPi 收到的系统词完整包含 bots 注入内容。
        assert.deepEqual(executionOrder, ['contextFit', 'modelPi']);
        assert.deepEqual(modelPiToolNames, contextFitSortedTools);
        assert.equal(modelPiToolNames.includes('read_session_history'), false);
        assert.equal(modelPiToolNames.indexOf('a_order_tool') < modelPiToolNames.indexOf('z_order_tool'), true);
        const expectedAlphabetical = [...modelPiToolNames].sort((left, right) => left.localeCompare(right));
        assert.deepEqual(modelPiToolNames, expectedAlphabetical);
        assert.equal(modelPiSystemPrompt.includes(expectedSystemPrompt), true);
      } finally {
        if (jimuApp !== undefined) {
          await jimuApp.close();
        }
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );
});
