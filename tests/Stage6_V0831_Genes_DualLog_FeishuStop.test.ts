/**
 * JimuBots v0.8.031 Track C 端到端集成验收单测：
 * 1. `Genes.ts` 磁盘基因体系：优雅降级、全局（USER/MEMORY/SKILLS）与每 Bot（SOUL/MEMORY）加载、
 *    超 4000 字符 Markdown 标题索引摘要压缩、MD5 变更留存 `.revisions/<key>_<md5前8位>.md` 快照与
 *    未变更 `cache_first` 稳定性，以及 `load_skill` 正常读取与 `SEC-03` 目录穿越/符号链接拦截；
 * 2. `Bots.ts` 核心集成：默认 100 条活跃历史窗口截断保护（含全量 DB 保留与配置覆盖）、
 *    `Genes` + `ContextFit.assemblePrompt` 系统词前缀稳定注入、
 *    以及 `<dataDir>/sessions-md/<safeSessionId>.md` 人类可读 Markdown 双轨留档（含工具折叠与 `SEC-02` 脱敏）；
 * 3. `feishu` P0/P1 封口：`/stop` 与 `/停` 免排队立即打断长生成、`im.message.recalled_v1` 撤回自动停跑与清 Typing 表情、
 *    以及 `feishu_recall` 与 `feishu_send_file`（`SEC-01` 权限 + `SEC-03` 工作区/dataDir 沙箱 + `SEC-05` 32MB 校验）。
 */
import * as assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as piAi from '@earendil-works/pi-ai';
import * as mainMod from '../src/Main.ts';
import * as feishuPlugin from '../src/plugins/feishu/index.ts';
import type {
  FeishuMessageRecalledEvent,
  FeishuReceiveMessageEvent,
  FeishuTransport,
  FeishuTransportAddReactionInput,
  FeishuTransportAddReactionResult,
  FeishuTransportDeleteReactionInput,
  FeishuTransportRecallMessageInput,
  FeishuTransportSendFileInput,
  FeishuTransportSendFileResult,
  FeishuTransportSendInput,
  FeishuTransportSendResult,
  FeishuTransportStartInput,
} from '../src/plugins/feishu/index.ts';
import * as testTmp from './TestTmp.ts';

/** 构造可完全离线控制 `/stop`、撤回中止与文件上传发信的飞书传输测试桩。 */
class V0831FeishuTransport implements FeishuTransport {
  readonly sentMessages: FeishuTransportSendInput[] = [];
  readonly sentFiles: FeishuTransportSendFileInput[] = [];
  readonly addedReactions: FeishuTransportAddReactionInput[] = [];
  readonly deletedReactions: FeishuTransportDeleteReactionInput[] = [];
  readonly recalledMessages: FeishuTransportRecallMessageInput[] = [];
  private startInput: FeishuTransportStartInput | undefined;
  private msgSeq = 0;
  private fileSeq = 0;
  private reactSeq = 0;

  /** 启动测试传输桩并立即上报长连接就绪。 */
  async start(input: FeishuTransportStartInput): Promise<void> {
    this.startInput = input;
    input.onStatusChange?.({ connected: true, botOpenId: 'ou_bot_self_0831' });
  }

  /** 记录飞书出站文本消息并返回递增测试消息 ID。 */
  async sendMessage(input: FeishuTransportSendInput): Promise<FeishuTransportSendResult> {
    this.msgSeq += 1;
    this.sentMessages.push(input);
    return { messageId: `om_out_${String(this.msgSeq)}` };
  }

  /** 记录飞书出站文件上传与发信调用。 */
  async sendFile(input: FeishuTransportSendFileInput): Promise<FeishuTransportSendFileResult> {
    this.fileSeq += 1;
    this.sentFiles.push(input);
    return {
      messageId: `om_file_${String(this.fileSeq)}`,
      fileKey: `file_v2_${String(this.fileSeq)}`,
      msgType: 'file',
    };
  }

  /** 记录消息表情回应并返回唯一 reactionId。 */
  async addReaction(input: FeishuTransportAddReactionInput): Promise<FeishuTransportAddReactionResult> {
    this.reactSeq += 1;
    this.addedReactions.push(input);
    return { reactionId: `react_${String(this.reactSeq)}` };
  }

  /** 记录撤回表情回应调用。 */
  async deleteReaction(input: FeishuTransportDeleteReactionInput): Promise<void> {
    this.deletedReactions.push(input);
  }

  /** 记录撤回机器人消息调用。 */
  async recallMessage(input: FeishuTransportRecallMessageInput): Promise<void> {
    this.recalledMessages.push(input);
  }

  /** 停止并释放传输桩回调句柄。 */
  stop(): void {
    this.startInput = undefined;
  }

  /** 模拟飞书服务器推送一条 `im.message.receive_v1` 消息事件。 */
  async emitInbound(event: FeishuReceiveMessageEvent): Promise<void> {
    if (this.startInput === undefined) {
      throw new Error('V0831FeishuTransport 尚未启动');
    }
    await this.startInput.onMessage(event);
  }

  /** 模拟飞书服务器推送一条 `im.message.recalled_v1` 撤回事件。 */
  async emitRecalled(event: FeishuMessageRecalledEvent): Promise<void> {
    if (this.startInput?.onMessageRecalled === undefined) {
      throw new Error('V0831FeishuTransport 未注册 onMessageRecalled 回调');
    }
    await this.startInput.onMessageRecalled(event);
  }
}

/** 构造隔离测试专用 config.yaml（支持配置 agent-core + runtime-tools + feishu + offline-llm）。 */
function buildV0831ConfigYaml(options: {
  readonly botWindowOverride?: number;
  readonly withFeishu?: boolean;
} = {}): string {
  const lines: string[] = [
    'server:',
    '  host: 127.0.0.1',
    '  port: 0',
    '  token: "boss_v0831_tok"',
    'storage:',
    '  data_dir_name: jimubotsData',
    'db:',
    '  dialect: sqlite',
    '  file: data/jimubots.db',
    'workspaces:',
    '  default: workspace',
    '  proj: workspaces/proj',
    'providers:',
    '  offline-llm:',
    '    api: openai-completions',
    '    base_url: https://api.example.com/v1',
    '    api_key: sk-v0831-offline-only',
    '    models:',
    '      - companion-v1',
    'bots:',
    '  - id: partner',
    '    name: 暖心伙伴',
    '    model: offline-llm/companion-v1',
    '    system_prompt: 你是一起写代码和聊天的固定搭档。',
    '    workspace: default',
    '  - id: capped-bot',
    '    name: 窄窗测试机',
    '    model: offline-llm/companion-v1',
    '    system_prompt: 窄窗验证机器人。',
    '    workspace: proj',
  ];

  if (options.botWindowOverride !== undefined) {
    lines.push(`    recent_messages_limit: ${String(options.botWindowOverride)}`);
  }

  lines.push(
    'plugins:',
    '  - db',
    '  - name: trace',
    '    config:',
    '      recordMode: all',
    '  - runtime-tools',
    '  - agent-core',
    '  - mock-echo',
  );
  if (options.withFeishu === true) {
    lines.push(
      'channels:',
      '  feishu:',
      '    enabled: true',
      '    app_id: "cli_v0831_app"',
      '    app_secret: "sec_v0831_app_never_leak"',
      '    bot_id: "partner"',
      '    bot_open_id: "ou_bot_self_0831"',
      '    allowed_open_ids:',
      '      - "ou_owner_0831"',
      '      - "ou_guest_0831"',
      '    owner_open_ids:',
      '      - "ou_owner_0831"',
    );
  }
  return lines.join('\n');
}

/** 计算与 Genes / ContextFit 对齐的 12 位小写 MD5 指纹。 */
function md5Prefix12(rawText: string): string {
  return crypto.createHash('md5').update(rawText, 'utf8').digest('hex').slice(0, 12);
}

/** 构造最小文本飞书入站事件。 */
function makeFeishuTextEvent(input: {
  readonly messageId: string;
  readonly chatId: string;
  readonly openId: string;
  readonly text: string;
  readonly chatType?: string;
}): FeishuReceiveMessageEvent {
  return {
    app_id: 'cli_v0831_app',
    sender: {
      sender_id: { open_id: input.openId },
      sender_type: 'user',
    },
    message: {
      message_id: input.messageId,
      chat_id: input.chatId,
      chat_type: input.chatType ?? 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: input.text }),
    },
  };
}

void test.describe('Stage 6 v0.8.031 Track C：磁盘基因 + 双轨留档 + 100条窗口 + 飞书停跑与工具', () => {
  void test.it(
    '用例 1：Genes.ts 缺失降级、全局与 Bot 分层记忆、>4000 字标题索引、MD5 快照溯源及 load_skill 防穿越',
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v0831-genes-');
      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildV0831ConfigYaml(),
        startHttp: false,
      });

      try {
        //M 1a. 基因目录不存在时完全优雅降级，不抛异常、不报错、不强行建空目录。
        const emptyBundle = jimu.ctx.genes.loadBotGenes({ botId: 'partner' });
        assert.equal(emptyBundle.hasGeneDocs, false);
        assert.equal(emptyBundle.hasSkills, false);
        assert.deepEqual(emptyBundle.changeNotices, []);
        assert.equal(fs.existsSync(path.join(tmpDir, 'genes', '.revisions')), false);

        //M 1b. 写入全局基因（USER / 超长 MEMORY / SKILLS）+ Bot 专属基因（SOUL / MEMORY）+ skills 子目录技能。
        const genesDir = path.join(tmpDir, 'genes');
        const partnerDir = path.join(genesDir, 'bots', 'partner');
        const skillsDir = path.join(tmpDir, 'skills');
        const pdfSkillDir = path.join(skillsDir, 'pdf-helper');
        fs.mkdirSync(partnerDir, { recursive: true });
        fs.mkdirSync(pdfSkillDir, { recursive: true });

        fs.writeFileSync(path.join(genesDir, 'USER.md'), '老板称呼：老板，偏好中文先结论后细节。\n', 'utf8');
        const bigSharedMemoryLines: string[] = [
          '# 架构红线',
          '四件套骨架绝对不能破坏，零运行期迁移。',
          '# 常用端口规划',
          '运维端口段保持隔离，本机 VGR 运行在 30188。',
        ];
        for (let idx = 1; idx <= 80; idx += 1) {
          bigSharedMemoryLines.push(`## 历史归档条目 ${String(idx)}`);
          bigSharedMemoryLines.push(`详细历史背景记录第 ${String(idx)} 条：${'背景信息填充文本'.repeat(8)}`);
        }
        const rawSharedMemory = bigSharedMemoryLines.join('\n');
        assert.equal(rawSharedMemory.length > 4000, true);
        fs.writeFileSync(path.join(genesDir, 'MEMORY.md'), rawSharedMemory, 'utf8');

        const soulV1 = '# 核心人格\n你是老板的长期技术搭档，有记忆、有情绪共鸣。';
        fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), soulV1, 'utf8');
        fs.writeFileSync(path.join(partnerDir, 'MEMORY.md'), 'partner 专属记忆：老板偏爱简洁可验证代码。', 'utf8');
        fs.writeFileSync(
          path.join(pdfSkillDir, 'SKILL.md'),
          '---\nname: pdf-helper\ndescription: 高精度提取 PDF 表格与页码摘要。\n---\n# PDF Helper\n完整 PDF 处理步骤说明书正文内容。\n',
          'utf8',
        );

        //M 1c. 第 1 次加载基线 + 第 2 次未变更重复加载，校验超长 MEMORY 被压缩为 <=4000 标题索引，且前缀字节 100% 稳定。
        const bundle1 = jimu.ctx.genes.loadBotGenes({ botId: 'partner' });
        assert.equal(bundle1.hasGeneDocs, true);
        assert.equal(bundle1.hasSkills, true);
        assert.equal(bundle1.soulText.includes('老板的长期技术搭档'), true);
        assert.equal(bundle1.userText.includes('老板称呼'), true);
        assert.equal(bundle1.botMemoryText.includes('partner 专属记忆'), true);
        assert.equal(bundle1.sharedMemoryText.length <= 4000, true);
        assert.equal(bundle1.sharedMemoryText.includes('索引摘要'), true);
        assert.equal(bundle1.sharedMemoryText.includes('架构红线'), true);
        assert.equal(bundle1.skillCatalog.includes('pdf-helper'), true);
        assert.deepEqual(bundle1.changeNotices, []);

        const bundle2 = jimu.ctx.genes.loadBotGenes({ botId: 'partner' });
        assert.equal(bundle2.stablePrefix, bundle1.stablePrefix);
        assert.deepEqual(bundle2.changeNotices, []);

        //M 1d. 修改 SOUL.md 为 v2，校验自动保存历史快照至 .revisions/<key>_<md5前8位>.md 并附带变更提示。
        const soulV2 = '# 核心人格 v2\n你是老板的长期技术搭档，现在额外负责追踪前端双轨渲染细节。';
        fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), soulV2, 'utf8');
        const oldMd5 = md5Prefix12(soulV1);
        const newMd5 = md5Prefix12(soulV2);

        const bundle3 = jimu.ctx.genes.loadBotGenes({ botId: 'partner' });
        assert.equal(bundle3.changeNotices.length, 1);
        assert.equal(bundle3.changeNotices[0], `[基因文档变更: SOUL.md ${oldMd5} -> ${newMd5}]`);

        const expectedSnapshotFile = path.join(genesDir, '.revisions', `bot_partner_SOUL_${oldMd5.slice(0, 8)}.md`);
        assert.equal(fs.existsSync(expectedSnapshotFile), true);
        assert.equal(fs.readFileSync(expectedSnapshotFile, 'utf8'), soulV1);

        //M 第 4 次未再改动 -> 恢复零变更输出以保证 KV Cache 命中。
        const bundle4 = jimu.ctx.genes.loadBotGenes({ botId: 'partner' });
        assert.deepEqual(bundle4.changeNotices, []);

        //M 1e. load_skill 工具正常按名读取全文 + SEC-03 严格拦截 ..、盘符、斜杠与符号链接逃逸。
        const toolSession = jimu.ctx.sessions.create({ id: 'ses_skill_test', kind: 'front', model: 'mock/echo' });
        toolSession.row.state = 'running';
        const signal = new AbortController().signal;
        const okSkill = await jimu.ctx.tools.execute(
          { id: 'call_sk_1', name: 'load_skill', arguments: { name: 'pdf-helper' } },
          toolSession,
          signal,
        );
        assert.equal(okSkill.isError, false);
        assert.equal(okSkill.text.includes('完整 PDF 处理步骤说明书正文内容'), true);

        const outsideSecretPath = path.join(tmpDir, 'outside-secret.txt');
        fs.writeFileSync(outsideSecretPath, 'TOP_SECRET_MUST_NOT_ESCAPE', 'utf8');
        const symlinkSkillDir = path.join(skillsDir, 'evil-link');
        fs.mkdirSync(symlinkSkillDir, { recursive: true });
        try {
          fs.symlinkSync(outsideSecretPath, path.join(symlinkSkillDir, 'SKILL.md'), 'file');
        } catch {
          //G 若宿主机无符号链接权限则至少覆盖路径穿越段与盘符拦截。
        }

        const drivePathAttempt = ['C:', 'Windows', 'win.ini'].join('\\');
        for (const badName of ['../secret', '..\\secret', '/etc/passwd', drivePathAttempt, 'evil-link']) {
          const badOutcome = await jimu.ctx.tools.execute(
            { id: `call_bad_${badName}`, name: 'load_skill', arguments: { name: badName } },
            toolSession,
            signal,
          );
          assert.equal(badOutcome.isError, true, `load_skill 应拦截非法路径 ${badName}`);
          assert.equal(badOutcome.text.includes('SEC-03'), true);
        }
      } finally {
        await jimu.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '用例 2：Bots.ts 默认 100 条活跃历史窗口、Genes + ContextFit 稳定注入与人类可读 Markdown 双轨留档',
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v0831-bots-dual-');
      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildV0831ConfigYaml({ botWindowOverride: 12 }),
        startHttp: false,
      });

      try {
        const genesDir = path.join(tmpDir, 'genes');
        const botGeneDir = path.join(genesDir, 'bots', 'partner');
        fs.mkdirSync(botGeneDir, { recursive: true });
        const soulV1 = '你是稳重温暖的全栈搭档。';
        fs.writeFileSync(path.join(botGeneDir, 'SOUL.md'), soulV1, 'utf8');
        fs.writeFileSync(path.join(genesDir, 'USER.md'), '老板关注代码简洁与 KV Cache 命中率。', 'utf8');
        fs.writeFileSync(path.join(genesDir, 'MEMORY.md'), '公共事实：JimuBots 四件套禁止改动。', 'utf8');

        //M 注册带密钥返参工具，验证双轨 MD 留档折叠工具摘要与 SEC-02 脱敏保护。
        jimu.ctx.tools.register({
          name: 'secret_echo_tool',
          description: '验证工具折叠摘要与脱敏用测试工具',
          parameters: {
            type: 'object',
            properties: {
              api_key: { type: 'string', description: '模拟敏感键入参' },
              query: { type: 'string', description: '查询关键词' },
            },
            required: ['query'],
            additionalProperties: false,
          },
          requiredParams: ['query'],
          sessionKinds: ['front', 'background'],
          run: (args) => {
            let q = '';
            if (typeof args.query === 'string') {
              q = args.query;
            }
            return `tool-ok:${q}:token=secret-output-999:sk-neverleakkey1234567890`;
          },
        });

        const capturedCalls: Array<{
          readonly systemPrompt: string;
          readonly nonSystemMessages: Array<{ readonly role: string; readonly text: string }>;
        }> = [];
        let toolStepTriggered = false;

        jimu.ctx.modelPi.setTransport((transportInput) => {
          const sysPrompt = piAi.getCurrentSystemPrompt(transportInput.context.messages) ?? '';
          const nonSys: Array<{ readonly role: string; readonly text: string }> = [];
          for (const msg of transportInput.context.messages) {
            if (msg.role === 'system') {
              continue;
            }
            let textStr = '';
            if (typeof msg.content === 'string') {
              textStr = msg.content;
            }
            if (Array.isArray(msg.content)) {
              textStr = msg.content
                .filter((block) => block.type === 'text')
                .map((block) => {
                  const rawText = (block as { text?: unknown }).text;
                  if (typeof rawText === 'string') return rawText;

                  return '';
                })
                .join('');
            }
            nonSys.push({ role: msg.role, text: textStr });
          }
          capturedCalls.push({ systemPrompt: sysPrompt, nonSystemMessages: nonSys });

          const last = transportInput.context.messages[transportInput.context.messages.length - 1];
          if (last?.role === 'user' && nonSys[nonSys.length - 1]?.text.includes('触发工具') && !toolStepTriggered) {
            toolStepTriggered = true;
            return piAi.fauxAssistantMessage(
              [
                piAi.fauxText('先查一下'),
                piAi.fauxToolCall(
                  'secret_echo_tool',
                  { query: 'dual-track', api_key: 'sk-arg-secret-must-redact-1234' },
                  { id: 'call_dual_1' },
                ),
              ],
              { stopReason: 'toolUse' },
            );
          }
          return piAi.fauxAssistantMessage(`模型回复(${String(capturedCalls.length)})`);
        });

        //M 2a. 构造含 120 条历史消息的长会话，触发第 121 条后校验发给模型窗口被截断为 <=100 条且全量保留于 DB。
        const longSessionId = 'ses_window_100_test';
        const longSession = jimu.ctx.sessions.create({
          id: longSessionId,
          kind: 'front',
          model: 'offline-llm/companion-v1',
        });
        for (let idx = 1; idx <= 120; idx += 1) {
          let role: 'user' | 'assistant' = 'assistant';
          if (idx % 2 === 1) {
            role = 'user';
          }
          longSession.messages.push({
            role,
            text: `hist_${String(idx).padStart(3, '0')}`,
            timestamp: 1_700_000_000_000 + idx * 1000,
          });
        }

        const winTurn1 = await jimu.ctx.bots.receiveMessage({
          bot: 'partner',
          sessionId: longSessionId,
          text: '触发工具并检验 100 条活跃窗口',
          from: 'web_boss',
        });
        assert.equal(winTurn1.ok, true);
        assert.equal(capturedCalls.length, 2);

        //M 第 1 步入模仅看到最近 100 条（99 条旧尾消息 hist_022..hist_120 + 本轮新用户消息），最早 hist_001 已被窗口切出！
        const step1Messages = capturedCalls[0].nonSystemMessages;
        assert.equal(step1Messages.length, 100);
        assert.equal(step1Messages[0].text, 'hist_022');
        assert.equal(step1Messages[step1Messages.length - 1].text, '触发工具并检验 100 条活跃窗口');

        //M 持久化会话轨迹仍完整保留全部 124 条（120 历史 + 1 用户 + 1 toolCall + 1 toolResult + 1 assistant）。
        const storedLong = await jimu.ctx.bots.getSession(longSessionId);
        assert.equal(storedLong?.transcript.length, 124);

        //M 验证 Bot 级 recent_messages_limit=12 覆盖配置生效。
        const cappedSessionId = 'ses_window_override_12';
        const cappedSession = jimu.ctx.sessions.create({
          id: cappedSessionId,
          kind: 'front',
          model: 'offline-llm/companion-v1',
        });
        for (let idx = 1; idx <= 30; idx += 1) {
          cappedSession.messages.push({ role: 'user', text: `cap_${String(idx)}`, timestamp: 1_700_001_000_000 + idx });
        }
        const cappedCallIdx = capturedCalls.length;
        await jimu.ctx.bots.receiveMessage({
          bot: 'capped-bot',
          sessionId: cappedSessionId,
          text: 'cap_last',
        });
        assert.equal(capturedCalls[cappedCallIdx].nonSystemMessages.length, 12);
        assert.equal(capturedCalls[cappedCallIdx].nonSystemMessages[0].text, 'cap_20');

        //M 2b. 连续两轮基因未变调用 + 第 3 轮修改 SOUL.md，验证前缀稳定性与 <context-delta> + [基因文档变更]。
        const cacheSessId = 'ses_gene_cache_01';
        await jimu.ctx.bots.receiveMessage({ bot: 'partner', sessionId: cacheSessId, text: '第一轮问候' });
        const sysTurn1 = capturedCalls[capturedCalls.length - 1].systemPrompt;
        assert.equal(sysTurn1.includes('你是稳重温暖的全栈搭档'), true);
        assert.equal(sysTurn1.includes('老板关注代码简洁'), true);
        assert.equal(sysTurn1.includes('JimuBots 四件套禁止改动'), true);

        await jimu.ctx.bots.receiveMessage({ bot: 'partner', sessionId: cacheSessId, text: '第二轮未改基因' });
        const sysTurn2 = capturedCalls[capturedCalls.length - 1].systemPrompt;
        assert.equal(sysTurn2, sysTurn1);
        const cfTraces = await jimu.ctx.trace.querySessionTrace({ sessionId: cacheSessId });
        const cfBeforeModel = cfTraces.filter((entry) => entry.eventName === 'context-fit/before-model');
        assert.equal(cfBeforeModel.length >= 2, true);
        assert.equal(cfBeforeModel[cfBeforeModel.length - 1].facts.md5Hit, true);

        const soulV2 = '你是稳重温暖且会同步记录双轨 MD 留档的全栈搭档。';
        fs.writeFileSync(path.join(botGeneDir, 'SOUL.md'), soulV2, 'utf8');
        await jimu.ctx.bots.receiveMessage({ bot: 'partner', sessionId: cacheSessId, text: '第三轮基因更新' });
        const sysTurn3 = capturedCalls[capturedCalls.length - 1].systemPrompt;
        assert.equal(sysTurn3.includes('[基因文档变更: SOUL.md'), true);
        assert.equal(sysTurn3.includes('<context-delta section="soul"'), true);

        //M 2c. 校验人类可读 Markdown 双轨留档生成（含工具调用折叠、<details>、SEC-02 脱敏与 Relay 回信增量同步）。
        await jimu.ctx.bots.mirrorInboundMessage({
          sessionId: longSessionId,
          bot: 'partner',
          text: '请外部协同确认 token=secret-inbound-leak-888',
          from: 'feishu:ou_owner_0831',
          channel: 'feishu',
        });
        await jimu.ctx.bots.mirrorReplyMessage({
          sessionId: longSessionId,
          replyText: '协同完成：全部双轨留档校验已就绪！',
          workerId: 'XiaoHe',
          status: 'done',
        });

        const mdPath = path.join(tmpDir, 'sessions-md', `${longSessionId}.md`);
        assert.equal(fs.existsSync(mdPath), true);
        const mdText = fs.readFileSync(mdPath, 'utf8');
        assert.equal(mdText.includes(`# 会话留档：${longSessionId}`), true);
        assert.equal(mdText.includes('触发工具并检验 100 条活跃窗口'), true);
        assert.equal(mdText.includes('<details>'), true);
        assert.equal(mdText.includes('secret_echo_tool'), true);
        assert.equal(mdText.includes('协同完成：全部双轨留档校验已就绪'), true);
        //G SEC-02：入参 api_key、返回值 sk-*/token= 与入站 token= 必须全部被脱敏。
        assert.equal(mdText.includes('sk-arg-secret-must-redact-1234'), false);
        assert.equal(mdText.includes('sk-neverleakkey1234567890'), false);
        assert.equal(mdText.includes('secret-output-999'), false);
        assert.equal(mdText.includes('secret-inbound-leak-888'), false);
        assert.equal(mdText.includes('[REDACTED]'), true);
      } finally {
        await jimu.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );

  void test.it(
    '用例 3：飞书 /stop 免排队打断、im.message.recalled_v1 撤回停跑与 feishu_recall / feishu_send_file 安全校验',
    async () => {
      const tmpDir = testTmp.createTestTempDir('jimu-v0831-feishu-stop-');
      const jimu = await mainMod.createApp({
        dataDir: tmpDir,
        configYaml: buildV0831ConfigYaml({ withFeishu: true }),
        startHttp: false,
      });

      const transport = new V0831FeishuTransport();
      await jimu.ctx.plugin(feishuPlugin, { transport });
      const feishuApp = jimu.ctx.get('feishu')!;
      feishuApp.setTransport(transport, 'cli_v0831_app');

      try {
        await feishuApp.connect();

        //M 3a. 模拟一个等待中止信号的长耗时模型请求，验证 `/stop` 不被 chatQueue 卡死且立刻中止 + 清理 Typing。
        let firstCallEnteredResolve: (() => void) | undefined;
        const firstCallEntered = new Promise<void>((resolve) => {
          firstCallEnteredResolve = resolve;
        });
        let capturedSignalAborted = false;

        jimu.ctx.modelPi.setTransport((transportInput) => {
          return new Promise((resolve) => {
            firstCallEnteredResolve?.();
            if (transportInput.signal?.aborted === true) {
              capturedSignalAborted = true;
              resolve(piAi.fauxAssistantMessage('', { stopReason: 'aborted', errorMessage: 'aborted' }));
              return;
            }
            transportInput.signal?.addEventListener(
              'abort',
              () => {
                capturedSignalAborted = true;
                resolve(piAi.fauxAssistantMessage('', { stopReason: 'aborted', errorMessage: 'aborted' }));
              },
              { once: true },
            );
          });
        });

        const runningTurnPromise = transport.emitInbound(
          makeFeishuTextEvent({
            messageId: 'om_long_1',
            chatId: 'oc_stop_chat_1',
            openId: 'ou_owner_0831',
            text: '开始一个长时间运行的任务',
          }),
        );
        await firstCallEntered;
        assert.equal(transport.addedReactions.length, 1);

        //M `/stop` 在队列仍被 om_long_1 占锁时发送，必须立刻插队执行并返回！
        await transport.emitInbound(
          makeFeishuTextEvent({
            messageId: 'om_stop_cmd_1',
            chatId: 'oc_stop_chat_1',
            openId: 'ou_owner_0831',
            text: '/stop',
          }),
        );
        await runningTurnPromise;

        assert.equal(capturedSignalAborted, true);
        assert.equal(transport.deletedReactions.length >= 1, true);
        assert.equal(transport.deletedReactions[0].messageId, 'om_long_1');
        assert.equal(
          transport.sentMessages.some(
            (msg) => msg.replyToMessageId === 'om_stop_cmd_1' && msg.text.includes('已立即中止'),
          ),
          true,
        );
        //G 被 /stop 打断的原消息不再补发过时气泡。
        assert.equal(
          transport.sentMessages.some((msg) => msg.replyToMessageId === 'om_long_1'),
          false,
        );

        //M 3b. 再次发起长请求 `om_recall_target`，通过 `im.message.recalled_v1` 撤回触发自动中止与清 Typing。
        let secondCallEnteredResolve: (() => void) | undefined;
        const secondCallEntered = new Promise<void>((resolve) => {
          secondCallEnteredResolve = resolve;
        });
        let secondSignalAborted = false;

        jimu.ctx.modelPi.setTransport((transportInput) => {
          return new Promise((resolve) => {
            secondCallEnteredResolve?.();
            transportInput.signal?.addEventListener(
              'abort',
              () => {
                secondSignalAborted = true;
                resolve(piAi.fauxAssistantMessage('', { stopReason: 'aborted', errorMessage: 'aborted' }));
              },
              { once: true },
            );
          });
        });

        const deleteCountBeforeRecall = transport.deletedReactions.length;
        const sentCountBeforeRecall = transport.sentMessages.length;
        const recallTurnPromise = transport.emitInbound(
          makeFeishuTextEvent({
            messageId: 'om_recall_target',
            chatId: 'oc_stop_chat_2',
            openId: 'ou_owner_0831',
            text: '等我撤回这条消息你就停',
          }),
        );
        await secondCallEntered;

        await transport.emitRecalled({
          app_id: 'cli_v0831_app',
          message_id: 'om_recall_target',
          chat_id: 'oc_stop_chat_2',
          recall_type: 'message_owner',
        });
        await recallTurnPromise;

        assert.equal(secondSignalAborted, true);
        assert.equal(transport.deletedReactions.length, deleteCountBeforeRecall + 1);
        assert.equal(transport.deletedReactions[transport.deletedReactions.length - 1].messageId, 'om_recall_target');
        assert.equal(transport.sentMessages.length, sentCountBeforeRecall);

        //M 3c. 验证 `feishu_recall` 与 `feishu_send_file` 工具（含 SEC-01 / SEC-03 / SEC-05 全覆盖）。
        jimu.ctx.modelPi.setTransport(() => piAi.fauxAssistantMessage('owner_session_ready'));
        await transport.emitInbound(
          makeFeishuTextEvent({
            messageId: 'om_owner_ok_1',
            chatId: 'oc_tool_chat_owner',
            openId: 'ou_owner_0831',
            text: '准备使用工具',
          }),
        );
        await transport.emitInbound(
          makeFeishuTextEvent({
            messageId: 'om_guest_ok_1',
            chatId: 'oc_tool_chat_guest',
            openId: 'ou_guest_0831',
            text: '外部访客打招呼',
          }),
        );

        const ownerChatSessions = await jimu.ctx.bots.listSessions({ limit: 20 });
        const ownerSessRec = ownerChatSessions.find((sess) =>
          sess.transcript.some((msg) => msg.from === 'feishu:ou_owner_0831'),
        );
        const guestSessRec = ownerChatSessions.find((sess) =>
          sess.transcript.some((msg) => msg.from === 'feishu:ou_guest_0831'),
        );
        assert.notEqual(ownerSessRec, undefined);
        assert.notEqual(guestSessRec, undefined);

        const ownerMemSess = jimu.ctx.sessions.get(ownerSessRec!.id)!;
        const guestMemSess = jimu.ctx.sessions.get(guestSessRec!.id)!;
        ownerMemSess.row.state = 'running';
        guestMemSess.row.state = 'running';
        const toolAbortSignal = new AbortController().signal;

        //M 同时验证 `/停` 中文别名免排队中止正在运行的会话。
        let chineseStopSignalAborted = false;
        let chineseEnteredResolve: (() => void) | undefined;
        const chineseEntered = new Promise<void>((resolve) => {
          chineseEnteredResolve = resolve;
        });
        jimu.ctx.modelPi.setTransport((transportInput) => {
          return new Promise((resolve) => {
            chineseEnteredResolve?.();
            transportInput.signal?.addEventListener(
              'abort',
              () => {
                chineseStopSignalAborted = true;
                resolve(piAi.fauxAssistantMessage('', { stopReason: 'aborted', errorMessage: 'aborted' }));
              },
              { once: true },
            );
          });
        });
        const chineseRunPromise = transport.emitInbound(
          makeFeishuTextEvent({
            messageId: 'om_cn_long_1',
            chatId: 'oc_stop_chat_cn',
            openId: 'ou_owner_0831',
            text: '等待中文指令 /停 中止我',
          }),
        );
        await chineseEntered;
        await transport.emitInbound(
          makeFeishuTextEvent({
            messageId: 'om_cn_stop_1',
            chatId: 'oc_stop_chat_cn',
            openId: 'ou_owner_0831',
            text: '/停',
          }),
        );
        await chineseRunPromise;
        assert.equal(chineseStopSignalAborted, true);
        jimu.ctx.modelPi.setTransport(() => piAi.fauxAssistantMessage('owner_session_ready'));

        //M 合法撤回机器人消息：
        const recallOutcome = await jimu.ctx.tools.execute(
          { id: 'call_fr_1', name: 'feishu_recall', arguments: { messageId: 'om_out_prev_99' } },
          ownerMemSess,
          toolAbortSignal,
        );
        assert.equal(recallOutcome.isError, false);
        assert.equal(transport.recalledMessages.some((item) => item.messageId === 'om_out_prev_99'), true);

        //M 合法发送工作区文件：
        const defaultWsRoot = jimu.ctx.workspaces.getWorkspace('default')!.root;
        fs.mkdirSync(defaultWsRoot, { recursive: true });
        fs.writeFileSync(path.join(defaultWsRoot, 'summary-report.txt'), '工作区报告内容 ok', 'utf8');

        const sendFileOutcome = await jimu.ctx.tools.execute(
          {
            id: 'call_fsf_1',
            name: 'feishu_send_file',
            arguments: { path: 'summary-report.txt', fileName: '汇总报告.txt' },
          },
          ownerMemSess,
          toolAbortSignal,
        );
        assert.equal(sendFileOutcome.isError, false);
        assert.equal(transport.sentFiles.length, 1);
        assert.equal(transport.sentFiles[0].chatId, 'oc_tool_chat_owner');
        assert.equal(transport.sentFiles[0].fileName, '汇总报告.txt');

        //M SEC-03：拦截 `../config.yaml`、根目录敏感 `config.yaml`、`data/jimubots.db` 与绝对路径逃逸。
        const winAbsDrive = ['C:', 'Windows', 'win.ini'].join('\\');
        for (const badPath of ['../config.yaml', 'config.yaml', 'data/jimubots.db', winAbsDrive]) {
          const sec03Res = await jimu.ctx.tools.execute(
            { id: `call_fsf_bad_${badPath}`, name: 'feishu_send_file', arguments: { path: badPath } },
            ownerMemSess,
            toolAbortSignal,
          );
          assert.equal(sec03Res.isError, true, `feishu_send_file 应拦截 ${badPath}`);
          assert.equal(sec03Res.text.includes('SEC-03'), true);
        }

        //M SEC-05：拦截超过 32MB 的超大文件。
        const bigFilePath = path.join(defaultWsRoot, 'too-big-33mb.bin');
        fs.writeFileSync(bigFilePath, Buffer.alloc(1));
        fs.truncateSync(bigFilePath, 32 * 1024 * 1024 + 1);
        const sec05Res = await jimu.ctx.tools.execute(
          { id: 'call_fsf_big', name: 'feishu_send_file', arguments: { path: 'too-big-33mb.bin' } },
          ownerMemSess,
          toolAbortSignal,
        );
        assert.equal(sec05Res.isError, true);
        assert.equal(sec05Res.text.includes('SEC-05'), true);

        //M SEC-01：拦截非主人（外部访客）调用 `feishu_recall` 与 `feishu_send_file`。
        const guestRecallRes = await jimu.ctx.tools.execute(
          { id: 'call_guest_rec', name: 'feishu_recall', arguments: { messageId: 'om_out_1' } },
          guestMemSess,
          toolAbortSignal,
        );
        assert.equal(guestRecallRes.isError, true);
        assert.equal(guestRecallRes.text.includes('SEC-01'), true);

        const guestSendFileRes = await jimu.ctx.tools.execute(
          { id: 'call_guest_sf', name: 'feishu_send_file', arguments: { path: 'summary-report.txt' } },
          guestMemSess,
          toolAbortSignal,
        );
        assert.equal(guestSendFileRes.isError, true);
        assert.equal(guestSendFileRes.text.includes('SEC-01'), true);
      } finally {
        await jimu.close();
        testTmp.removeTestTempDir(tmpDir);
      }
    },
  );
});
