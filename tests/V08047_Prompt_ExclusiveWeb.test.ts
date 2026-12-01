/**
 * JimuBots v0.8.047（#147 + #149）端到端验收测试：
 * 1. DeepSeek Harness 基础身份提示词：所有经由 `ModelPi` / `agent-core` 调用模型的 Bot 会话自动前置纯净身份声明
 *    （不含 Harness 工具列表说明），置于稳定前缀 `# SOUL` / `# USER` / `# SKILLS` 之前并吃满 KV Cache MD5 命中，
 *    且支持按 Bot 配置 `harness_base_prompt: false` 显式关闭；
 * 2. `bots[].system_prompt_file` 与路径型 `system_prompt` 安全加载：支持自定义 `.md` 路径、自动拦截 `..` / 绝对路径 /
 *    盘符路径 / 符号链接越界（`SEC-03`）、默认无配置时自动绑定 `bots/<botId>/SOUL.md`，且指向同路径 `SOUL.md` 绝不双重注入；
 * 3. Web / Desktop / HTTP 直通 `relay.exclusive_bots`：向 `xiaohe -> XiaoHe` 发送普通聊天消息无需 `@@` 前缀即直发 Relay，
 *    写入桌面会话并挂 `relayPending`，`/api/relay/reply` 回信直写回该桌面会话并清 `relayPending`；显式 `@@韩信` 仍覆盖路由；
 * 4. `config.example.yaml` 校验：移除冗余 `storage.data_dir_name`、涵盖完整中文注释与精确 12 插件清单、通过配置解析且零敏感信息泄露。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as piAi from '@earendil-works/pi-ai';
import * as yaml from 'yaml';
import * as mainMod from '../src/Main.ts';
import * as agentCoreMod from '../src/plugins/agent-core/index.ts';
import * as configIO from '../src/utils/ConfigIO.ts';
import * as security from '../src/utils/Security.ts';
import * as testTmp from './TestTmp.ts';

/** 仓库根目录绝对路径（用于校验根目录 `config.example.yaml`）。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** 构建覆盖 Harness 身份词、文件提示词与默认 SOUL 绑定的离线测试 YAML 配置。 */
function buildPromptSuiteConfigYaml(): string {
  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    '  token: "boss_v08047_tok"',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'workspaces:',
    '  default: workspace',
    'providers:',
    '  offline-llm:',
    '    api: openai-completions',
    '    base_url: https://api.example.com/v1',
    '    api_key: sk-offline-v08047-test-only',
    '    models:',
    '      - demo-v1',
    'bots:',
    '  - id: bot_default_soul',
    '    name: 默认灵魂助手',
    '    model: offline-llm/demo-v1',
    '    workspace: default',
    '  - id: bot_same_soul_file',
    '    name: 显式灵魂助手',
    '    model: offline-llm/demo-v1',
    '    system_prompt_file: bots/bot_same_soul_file/SOUL.md',
    '    workspace: default',
    '  - id: bot_custom_md',
    '    name: 自定义文件助手',
    '    model: offline-llm/demo-v1',
    '    system_prompt_file: prompts/custom_role.md',
    '    workspace: default',
    '  - id: bot_path_shorthand',
    '    name: 简写路径助手',
    '    model: offline-llm/demo-v1',
    '    system_prompt: ./prompts/shorthand_role.md',
    '    workspace: default',
    '  - id: bot_no_harness',
    '    name: 关闭底座身份助手',
    '    model: offline-llm/demo-v1',
    '    system_prompt: 你是关闭底座身份声明的纯内联助手。',
    '    harness_base_prompt: false',
    '    workspace: default',
    'plugins:',
    '  - db',
    '  - runtime-tools',
    '  - agent-core',
  ].join('\n');
}

/** 构建覆盖 Web/Desktop `relay.exclusive_bots` 免前缀直通与 `@@` 显式覆盖的测试 YAML 配置。 */
function buildExclusiveWebConfigYaml(): string {
  return [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    '  token: "boss_excl_tok_047"',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'workspaces:',
    '  default: workspace',
    'bots:',
    '  - id: xiaohe',
    '    name: "萧何独占桌面助手"',
    '    model: "mock/echo"',
    '    workspace: default',
    '  - id: local_helper',
    '    name: "本地默认助手"',
    '    model: "mock/echo"',
    '    workspace: default',
    'plugins:',
    '  - db',
    '  - runtime-tools',
    '  - mock-echo',
    '  - agent-core',
    '  - collab',
    '  - web-api',
    'relay:',
    '  worker_token: "worker_excl_tok_047"',
    '  feishu_placeholder: false',
    '  exclusive_bots:',
    '    - bot: "xiaohe"',
    '      helper: "XiaoHe"',
    '  helpers:',
    '    - name: "XiaoHe"',
    '      title: "萧何"',
    '      kind: "agr"',
    '      description: "萧何桌面直连协同节点"',
    '      prefixes:',
    '        - "agr"',
    '        - "萧何"',
    '    - name: "HanXin-130"',
    '      title: "韩信"',
    '      kind: "claude-code"',
    '      description: "130 架构总控节点"',
    '      prefixes:',
    '        - "hx "',
    '        - "韩信 "',
  ].join('\n');
}

/** 统计目标子串在完整文本中出现的次数（用于验证零双重注入）。 */
function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;

  let count = 0;
  let cursor = 0;
  while (cursor < haystack.length) {
    const foundIdx = haystack.indexOf(needle, cursor);
    if (foundIdx < 0) {
      break;
    }
    count += 1;
    cursor = foundIdx + needle.length;
  }
  return count;
}

void test.describe('V08047：DeepSeek Harness 身份词 + 提示词文件绑定 + Web 独占直通 + config.example.yaml', () => {
  void test.it(
    '1. DeepSeek Harness 基础身份词置顶注入（无 Harness 工具说明）、多轮 KV Cache 稳定命中且支持按 Bot 关闭',
    async () => {
      const tmpDir = testTmp.createTestTempDir('v08047-harness-prompt-');
      try {
        fs.mkdirSync(path.join(tmpDir, 'workspace'), { recursive: true });
        fs.mkdirSync(path.join(tmpDir, 'genes', 'bots', 'bot_default_soul'), { recursive: true });
        fs.mkdirSync(path.join(tmpDir, 'prompts'), { recursive: true });
        fs.writeFileSync(
          path.join(tmpDir, 'genes', 'bots', 'bot_default_soul', 'SOUL.md'),
          'SOUL_MARKER_DEFAULT_BOT: 你是严谨可靠的默认灵魂机器人。',
          'utf8',
        );
        fs.writeFileSync(
          path.join(tmpDir, 'genes', 'USER.md'),
          'USER_MARKER_V08047: 偏好先给结论再列细节。',
          'utf8',
        );
        fs.writeFileSync(
          path.join(tmpDir, 'prompts', 'custom_role.md'),
          'CUSTOM_MD_ROLE_MARKER: 你是代码审计专家。',
          'utf8',
        );
        fs.writeFileSync(
          path.join(tmpDir, 'prompts', 'shorthand_role.md'),
          'SHORTHAND_MD_ROLE_MARKER: 你是文档校对助手。',
          'utf8',
        );

        const jimu = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: buildPromptSuiteConfigYaml(),
          startHttp: false,
        });

        try {
          const capturedSystemPrompts: string[] = [];
          jimu.ctx.modelPi.setTransport((transportInput) => {
            const sysPrompt = piAi.getCurrentSystemPrompt(transportInput.context.messages) ?? '';
            capturedSystemPrompts.push(sysPrompt);
            return piAi.fauxAssistantMessage(`ok-${String(capturedSystemPrompts.length)}`);
          });

          //M 1a. 默认 API-backed Bot 连续两轮：DeepSeek Harness 身份声明位于 # SOUL / # USER 最顶部且不带 Harness 工具段。
          const r1 = await jimu.ctx.bots.receiveMessage({
            bot: 'bot_default_soul',
            text: '第一轮你好',
            from: 'web_boss',
          });
          assert.equal(r1.ok, true);
          assert.equal(capturedSystemPrompts.length, 1);

          const sysTurn1 = capturedSystemPrompts[0];
          const harnessIdx = sysTurn1.indexOf('You are an AI agent powered by DeepSeek Harness.');
          const soulIdx = sysTurn1.indexOf('# SOUL');
          const userIdx = sysTurn1.indexOf('# USER');
          assert.equal(harnessIdx >= 0, true, '必须注入 DeepSeek Harness 基础身份声明');
          assert.equal(soulIdx > harnessIdx, true, 'DeepSeek Harness 身份必须位于 # SOUL 之前');
          assert.equal(userIdx > soulIdx, true, '# SOUL 必须位于 # USER 之前');
          assert.equal(sysTurn1.includes('SOUL_MARKER_DEFAULT_BOT'), true);
          assert.equal(sysTurn1.includes('USER_MARKER_V08047'), true);

          //M 验证 DeepSeek Harness 自身的工具描述段已被彻底剥离（由 JimuBots 注入真实工具定义）。
          assert.equal(sysTurn1.includes('exit_plan_mode'), false);
          assert.equal(sysTurn1.includes('todo_write'), false);
          assert.equal(sysTurn1.includes('tool-bash'), false);
          assert.equal(sysTurn1.includes('ask_user_question'), false);

          //M 第 2 轮同会话续聊：冻结前缀字节恒定，KV Cache MD5 指纹一致。
          const r2 = await jimu.ctx.bots.receiveMessage({
            bot: 'bot_default_soul',
            sessionId: r1.sessionId,
            text: '第二轮继续',
            from: 'web_boss',
          });
          assert.equal(r2.ok, true);
          assert.equal(capturedSystemPrompts.length, 2);
          assert.equal(capturedSystemPrompts[1], sysTurn1);

          const storedSess = await jimu.ctx.bots.getSession(r1.sessionId);
          assert.equal(typeof storedSess?.meta.promptFingerprints?.harnessBase, 'string');
          assert.equal(storedSess?.meta.promptFingerprints?.harnessBase?.length, 12);

          //M 1b. 配置 `harness_base_prompt: false` 的 Bot 不会注入 DeepSeek Harness 基础身份提示词。
          const rOff = await jimu.ctx.bots.receiveMessage({
            bot: 'bot_no_harness',
            text: '检查关闭开关',
            from: 'web_boss',
          });
          assert.equal(rOff.ok, true);
          const sysOff = capturedSystemPrompts[2];
          assert.equal(sysOff.includes('You are an AI agent powered by DeepSeek Harness.'), false);
          assert.equal(sysOff.includes('你是关闭底座身份声明的纯内联助手。'), true);
        } finally {
          await jimu.close();
        }
      } finally {
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '2. system_prompt_file 与路径型 system_prompt 安全加载、SEC-03 防穿越/防符号链接逃逸与 SOUL.md 防双重注入',
    async () => {
      const tmpDir = testTmp.createTestTempDir('v08047-prompt-file-');
      const outsideDir = testTmp.createTestTempDir('v08047-outside-secret-');
      try {
        fs.mkdirSync(path.join(tmpDir, 'workspace'), { recursive: true });
        fs.mkdirSync(path.join(tmpDir, 'bots', 'bot_same_soul_file'), { recursive: true });
        fs.mkdirSync(path.join(tmpDir, 'prompts'), { recursive: true });

        const uniqueSoulMarker = 'UNIQUE_SOUL_FILE_ONCE_ONLY_V08047';
        fs.writeFileSync(
          path.join(tmpDir, 'bots', 'bot_same_soul_file', 'SOUL.md'),
          `${uniqueSoulMarker}\n你是防重复注入验证机器人。`,
          'utf8',
        );
        fs.writeFileSync(
          path.join(tmpDir, 'prompts', 'custom_role.md'),
          'CUSTOM_ROLE_CONTENT_V08047: 从独立 Markdown 文件加载的人格。',
          'utf8',
        );
        fs.writeFileSync(
          path.join(tmpDir, 'prompts', 'shorthand_role.md'),
          'SHORTHAND_PATH_CONTENT_V08047: 通过 system_prompt 路径简写加载。',
          'utf8',
        );

        const outsideSecretFile = path.join(outsideDir, 'secret.md');
        fs.writeFileSync(outsideSecretFile, 'TOP_SECRET_OUTSIDE_DATADIR', 'utf8');

        //M 2a. 严格拦截各类路径穿越、绝对路径、盘符路径与符号链接逃逸（SEC-03）。
        const driveAttempt = `${String.fromCharCode(67)}:\\Windows\\win.ini.md`;
        const traversalPaths = [
          '../secret.md',
          'bots/../../secret.md',
          './../outside.md',
          '/etc/passwd.md',
          driveAttempt,
          'prompts/bad\0null.md',
        ];
        for (const badPath of traversalPaths) {
          assert.throws(
            () => {
              agentCoreMod.resolveSafePromptFilePath({
                dataDir: tmpDir,
                relativePath: badPath,
                fieldLabel: 'bots[evil].system_prompt_file',
              });
            },
            (err: unknown) => err instanceof security.SecurityError && err.code === 'SEC-03',
            `非法路径 ${badPath} 必须被 SEC-03 拦截`,
          );
        }

        //M 符号链接指向 dataDir 外部文件：验证 realpath 逃逸被严格阻断（兼容 Windows 权限限制）。
        const symlinkPath = path.join(tmpDir, 'prompts', 'evil_link.md');
        let symlinkCreated = false;
        try {
          fs.symlinkSync(outsideSecretFile, symlinkPath, 'file');
          symlinkCreated = true;
        } catch {
          //G Windows 非管理员环境可能禁用文件符号链接，降级跳过该子断言。
        }
        if (symlinkCreated) {
          assert.throws(
            () => {
              agentCoreMod.resolveSafePromptFilePath({
                dataDir: tmpDir,
                relativePath: 'prompts/evil_link.md',
                fieldLabel: 'bots[evil_link].system_prompt_file',
              });
            },
            (err: unknown) => err instanceof security.SecurityError && err.code === 'SEC-03',
            '指向 dataDir 外部的符号链接必须被 SEC-03 拦截',
          );
        }

        //M 2b. 启动真实 App 验证：`bots/<botId>/SOUL.md` 无双重注入、自定义 `system_prompt_file` 与 `./...md` 简写均生效。
        const jimu = await mainMod.createApp({
          dataDir: tmpDir,
          configYaml: buildPromptSuiteConfigYaml(),
          startHttp: false,
        });

        try {
          const capturedByBot = new Map<string, string>();
          let currentBotTag = '';
          jimu.ctx.modelPi.setTransport((transportInput) => {
            const sysPrompt = piAi.getCurrentSystemPrompt(transportInput.context.messages) ?? '';
            capturedByBot.set(currentBotTag, sysPrompt);
            return piAi.fauxAssistantMessage(`ok-${currentBotTag}`);
          });

          currentBotTag = 'bot_same_soul_file';
          const resSame = await jimu.ctx.bots.receiveMessage({
            bot: 'bot_same_soul_file',
            text: '检查 SOUL.md 去重',
            from: 'web_boss',
          });
          assert.equal(resSame.ok, true);
          const sysSame = capturedByBot.get('bot_same_soul_file') ?? '';
          assert.equal(
            countOccurrences(sysSame, uniqueSoulMarker),
            1,
            'system_prompt_file 与 bots/<botId>/SOUL.md 指向同一文件时必须精确注入 1 次，绝不重复',
          );

          currentBotTag = 'bot_custom_md';
          const resCustom = await jimu.ctx.bots.receiveMessage({
            bot: 'bot_custom_md',
            text: '检查自定义文件提示词',
            from: 'web_boss',
          });
          assert.equal(resCustom.ok, true);
          const sysCustom = capturedByBot.get('bot_custom_md') ?? '';
          assert.equal(sysCustom.includes('CUSTOM_ROLE_CONTENT_V08047'), true);
          assert.equal(sysCustom.includes('You are an AI agent powered by DeepSeek Harness.'), true);

          currentBotTag = 'bot_path_shorthand';
          const resShorthand = await jimu.ctx.bots.receiveMessage({
            bot: 'bot_path_shorthand',
            text: '检查 system_prompt 简写路径',
            from: 'web_boss',
          });
          assert.equal(resShorthand.ok, true);
          const sysShorthand = capturedByBot.get('bot_path_shorthand') ?? '';
          assert.equal(sysShorthand.includes('SHORTHAND_PATH_CONTENT_V08047'), true);
        } finally {
          await jimu.close();
        }
      } finally {
        testTmp.removeTestTempDir(tmpDir);
        testTmp.removeTestTempDir(outsideDir);
      }
    },
  );

  void test.it(
    '3. Web / Desktop 发往 relay.exclusive_bots（xiaohe -> XiaoHe）免 @@ 直通并原路回写，显式 @@韩信 覆盖路由有效',
    async () => {
      const tmpDir = testTmp.createTestTempDir('v08047-exclusive-web-');
      try {
        fs.mkdirSync(path.join(tmpDir, 'workspace'), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, 'config.yaml'), buildExclusiveWebConfigYaml(), 'utf8');

        const jimu = await mainMod.createApp({
          dataDir: tmpDir,
          startHttp: true,
        });

        try {
          const srv = jimu.server;
          if (srv === undefined) {
            throw new Error('HTTP server 未启动');
          }
          const baseUrl = `http://${srv.getHost()}:${String(srv.getPort())}`;
          const bossHeaders = {
            authorization: 'Bearer boss_excl_tok_047',
            'content-type': 'application/json',
          };
          const workerHeaders = {
            authorization: 'Bearer worker_excl_tok_047',
            'content-type': 'application/json',
          };

          //M 注册 XiaoHe 与 HanXin-130 两个外部协同节点。
          const regXh = await fetch(`${baseUrl}/api/relay/register`, {
            method: 'POST',
            headers: workerHeaders,
            body: JSON.stringify({ workerId: 'XiaoHe', displayName: '萧何', capabilities: ['agr'] }),
          });
          assert.equal(regXh.status, 200);
          const regHx = await fetch(`${baseUrl}/api/relay/register`, {
            method: 'POST',
            headers: workerHeaders,
            body: JSON.stringify({ workerId: 'HanXin-130', displayName: '韩信', capabilities: ['arch'] }),
          });
          assert.equal(regHx.status, 200);

          //M 3a. 桌面/Web 直接给独占机器人 `xiaohe` 发普通消息（无 @@ 前缀）-> 自动直通入队 `XiaoHe`！
          const desktopSessionId = 'ses_desktop_xiaohe_047';
          const directRes = await jimu.ctx.bots.receiveMessage({
            bot: 'xiaohe',
            sessionId: desktopSessionId,
            text: '请帮我核查今日部署任务清单',
            from: 'web_boss',
          });
          assert.equal(directRes.ok, true);
          assert.equal(directRes.status, 'running');
          assert.equal(directRes.routedTo, 'XiaoHe');
          assert.equal(directRes.sessionId, desktopSessionId);
          assert.equal(typeof directRes.relayMessageId, 'number');

          //M 校验 `relay_messages` 收件箱确实收到该条携带精确桌面 `sessionId` 的消息。
          const xhInbox = await jimu.ctx.relay.pollInbox({ workerId: 'XiaoHe', state: 'pending' });
          assert.equal(xhInbox.count, 1);
          assert.equal(xhInbox.items[0].sessionId, desktopSessionId);
          assert.equal(xhInbox.items[0].text, '请帮我核查今日部署任务清单');

          //M 校验桌面会话已记录用户消息与 `meta.relayPending` 状态。
          const pendingSession = await jimu.ctx.bots.getSession(desktopSessionId);
          assert.equal(pendingSession?.meta.relayPending?.workerId, 'XiaoHe');
          assert.equal(pendingSession?.meta.relayPending?.matchedPrefix, 'exclusive_bots');
          assert.equal(
            pendingSession?.transcript.some((msg) => msg.role === 'user' && msg.text === '请帮我核查今日部署任务清单'),
            true,
          );

          //M 3b. XiaoHe 经 `POST /api/relay/reply` 回信 -> 直接回写该桌面会话并清除 `relayPending`！
          const replyRes = await fetch(`${baseUrl}/api/relay/reply`, {
            method: 'POST',
            headers: workerHeaders,
            body: JSON.stringify({
              id: directRes.relayMessageId,
              workerId: 'XiaoHe',
              text: '萧何已核查完毕：全部 3 项部署任务均已就绪。',
            }),
          });
          assert.equal(replyRes.status, 200);

          const sessionRes = await fetch(`${baseUrl}/api/sessions/${desktopSessionId}`, {
            headers: bossHeaders,
          });
          assert.equal(sessionRes.status, 200);
          const sessionJson = (await sessionRes.json()) as {
            readonly session?: {
              readonly state?: string;
              readonly reply?: string;
              readonly meta?: { readonly relayPending?: unknown };
              readonly transcript?: ReadonlyArray<{ readonly role?: string; readonly text?: string }>;
            };
          };
          assert.equal(sessionJson.session?.state, 'done');
          assert.equal(sessionJson.session?.reply, '萧何已核查完毕：全部 3 项部署任务均已就绪。');
          assert.equal(sessionJson.session?.meta?.relayPending, undefined);
          assert.equal(
            sessionJson.session?.transcript?.some(
              (msg) => msg.role === 'assistant' && msg.text === '萧何已核查完毕：全部 3 项部署任务均已就绪。',
            ),
            true,
          );

          //M 3c. 在同一个 `xiaohe` 独占桌面会话中显式使用 `@@韩信 ...` -> 必须优先改派给 `HanXin-130`！
          const overrideRes = await jimu.ctx.bots.receiveMessage({
            bot: 'xiaohe',
            sessionId: desktopSessionId,
            text: '@@韩信 请帮我复核架构边界',
            from: 'web_boss',
          });
          assert.equal(overrideRes.ok, true);
          assert.equal(overrideRes.routedTo, 'HanXin-130');
          assert.equal(overrideRes.status, 'running');

          const hxInbox = await jimu.ctx.relay.pollInbox({ workerId: 'HanXin-130', state: 'pending' });
          assert.equal(hxInbox.count, 1);
          assert.equal(hxInbox.items[0].sessionId, desktopSessionId);
          assert.equal(hxInbox.items[0].text, '请帮我复核架构边界');

          //M 3d. 发往非独占普通机器人 `local_helper` 且无 `@@` -> 正常走本地模型回复（不误转发 Relay）。
          const localRes = await jimu.ctx.bots.receiveMessage({
            bot: 'local_helper',
            text: '本地直答测试',
            from: 'web_boss',
          });
          assert.equal(localRes.ok, true);
          assert.equal(localRes.routedTo, undefined);
          assert.equal(localRes.status, 'done');
        } finally {
          await jimu.close();
        }
      } finally {
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it('4. config.example.yaml 合法解析、已移除冗余 storage.data_dir_name、注释完整且零个人敏感泄露', () => {
    const examplePath = path.join(REPO_ROOT, 'config.example.yaml');
    const rawText = fs.readFileSync(examplePath, 'utf8');

    //M 4a. 通过 YAML 与 JimuBots 配置一次性校验器完整解析，且不再含冗余 `storage` 段。
    const parsedRaw = yaml.parse(rawText) as Record<string, unknown>;
    assert.equal(parsedRaw.storage, undefined, 'config.example.yaml 不应再包含冗余 storage 段（#149）');

    const checkedConfig = configIO.parseAndCheckConfigYaml(rawText);
    assert.equal(checkedConfig.plugins.length, 13);
    assert.equal(checkedConfig.plugins.some((p) => p.name === 'peer-node'), true);
    assert.equal(checkedConfig.server.host, '127.0.0.1');
    assert.equal(checkedConfig.server.port, 30186);
    assert.equal(checkedConfig.bots.length >= 1, true);

    //M 4b. 验证关键顶层节与 #149 说明注释均存在。
    for (const requiredMarker of [
      'config.yaml` 所在目录本身即为当前实例的数据根目录',
      'server:',
      'ports:',
      'db:',
      'auth:',
      'workspaces:',
      'providers:',
      'bots:',
      'system_prompt_file:',
      'plugins:',
      'programs:',
      'channels:',
      'security:',
      'relay:',
      'exclusive_bots:',
      'peer_node:',
      'ui:',
    ]) {
      assert.equal(rawText.includes(requiredMarker), true, `config.example.yaml 应包含 ${requiredMarker}`);
    }

    //M 4c. 严格零个人敏感信息泄露扫描（禁真实密钥、私有 IP、真实飞书 AppID/OpenID、本机盘符绝对路径）。
    const forbiddenLeakPatterns: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
      { label: 'live sk-* key', re: /\bsk-[A-Za-z0-9._-]{12,}\b/u },
      { label: 'private LAN IP', re: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b/u },
      { label: 'real Feishu app_id', re: /\bcli_[a-z0-9]{12,}\b/iu },
      { label: 'real Feishu open_id', re: /\bou_[a-z0-9]{12,}\b/iu },
      { label: 'Windows drive path', re: /\b[A-Za-z]:\\/u },
    ];
    for (const pattern of forbiddenLeakPatterns) {
      assert.equal(pattern.re.test(rawText), false, `config.example.yaml 禁止包含 ${pattern.label}`);
    }
  });
});
