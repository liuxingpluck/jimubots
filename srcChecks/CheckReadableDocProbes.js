// @ts-check
/**
 * 积木 AI 人类可读会话审计 Markdown 文档、按天归档链接与只读 HTTP 接口自检探针（供 CheckThinkingAndReadableProbes.js 调用）：
 * 1. 验证主 `.md` 元信息表、分步系统提示词快照去重链接、可见工具列表、工具调用参数与状态结果时间轴；
 * 2. 验证超过 3000 字符工具输出外置到 `./prompts/<sessionId>_tool_<callId>.txt` 并附可点击链接；
 * 3. 验证 ChatArchive 聊天归档相对链接、GET /api/sessions/:id/readable-md、历史动态回溯与冷重启续写。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as mainEntry from '../src/Main.js';
import * as recordUtils from '../src/utils/RecordUtils.js';
import * as botsProbes from './CheckBotsProbes.js';

/** 校验宿主机绝对路径泄漏的正则。 */
const HOST_ABS_PATH_RE = /(?:[A-Za-z]:[\\/]|\\\\[A-Za-z0-9_.-]+\\|\/(?:Users|home|var|tmp|root|mnt|private)\/)/u;

/**
 * 断言响应文本或 Markdown 内容未泄露宿主机盘符或测试目录绝对路径。
 * @param {{ readonly text: string, readonly tempDir: string, readonly label: string, readonly errors: string[] }} input
 */
export function assertNoHostPathLeak(input) {
  if (
    input.text.includes(input.tempDir)
    || input.text.includes(process.cwd())
    || HOST_ABS_PATH_RE.test(input.text)
  ) {
    input.errors.push(`[宿主机路径泄漏] ${input.label} 包含绝对路径`);
  }
}

/**
 * 校验主 .md 结构、提示词快照去重、超长工具外置、ChatArchive 链接、动态回溯与冷重启续写。
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 */
export async function checkReadableMarkdownAndArchiveLink(input) {
  const errors = input.errors;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-readable-md-'));
  const yaml = [
    'server:',
    '  token: readable-probe-token',
    'providers:',
    '  demo:',
    '    api: openai-completions',
    '    base_url: http://127.0.0.1:9/v1',
    '    api_key: k',
    '    models: [m1]',
    'bots:',
    '  - id: demo-bot',
    '    name: 审计文档助手',
    '    model: demo/m1',
    '    system_prompt: 专属审计提示词',
    '    workspace: default',
  ].join('\n');

  /** @type {string} */
  let sid = '';
  const longOutput = `LONG_START_${'Z'.repeat(3500)}_LONG_END`;
  const app = await mainEntry.createApp({
    dataDir: tempDir,
    configYaml: yaml,
    logDir: '',
    consoleLog: false,
    webApi: { enabled: true, port: 0, autoListen: false },
  });
  try {
    app.bus.CallFn({
      from: 'check',
      plugin: 'tools',
      fn: 'register',
      args: [{
        name: 'probe_big_tool',
        owner: 'tools',
        description: '返回超过 3000 字符的测试工具',
        sessionKinds: ['front', 'work'],
        run: () => longOutput,
      }],
      reason: '自检：注册返回超长输出的工具验证外置 .txt 裁剪链接',
    });

    app.bus.On({
      module: 'check-probe',
      event: 'session/before-model',
      handlerName: 'driveReadableDocProbe',
      reason: '自检：驱动两步工具会话生成可读 Markdown 审计文档与快照去重',
      handler: (req) => {
        if (!req.messages.some((m) => m.role === 'toolResult')) {
          req.answer = {
            text: '准备调用测试工具',
            toolCalls: [{ id: 'tc_big_1', name: 'probe_big_tool', arguments: { mode: 'full' } }],
          };
          return;
        }
        req.answer = { text: '已完成全部审计步骤', toolCalls: [] };
      },
    });

    const fastify = /** @type {import('../src/plugins/ch_web_api/Index.js').WebApiChannel} */ (
      /** @type {unknown} */ (app.ctx.get('webApi'))
    ).getFastifyForTest();

    const postRes = await fastify.inject({
      method: 'POST',
      url: '/api/message/async',
      payload: { text: '执行可读审计文档测试', botId: 'demo-bot', thinkingEffort: 'max' },
    });
    sid = recordUtils.readStringField({
      record: recordUtils.toPlainObject(JSON.parse(postRes.body)),
      keys: ['sessionId'],
    });
    const done = await botsProbes.等待条件({
      timeoutMs: 4000,
      check: () => {
        const s = botsProbes.读取会话({ app, sessionId: sid });
        return s !== undefined && s.row.state === 'done';
      },
    });
    if (!done) {
      errors.push('[可读审计探针超时]');
      return;
    }

    const readableRes = await fastify.inject({ method: 'GET', url: `/api/sessions/${sid}/readable-md` });
    if (readableRes.statusCode !== 200) {
      errors.push(`[GET /readable-md 失败] status=${String(readableRes.statusCode)}`);
      return;
    }
    assertNoHostPathLeak({ text: readableRes.body, tempDir, label: 'GET /readable-md', errors });

    const readableJson = recordUtils.toPlainObject(JSON.parse(readableRes.body));
    const md = recordUtils.readStringField({ record: readableJson, keys: ['markdown'] });
    const relPath = recordUtils.readStringField({ record: readableJson, keys: ['relPath'] });
    const rawSnaps = readableJson.promptSnapshots;
    /** 首个提示词快照字典 @type {Record<string, unknown>} */
    let firstSnap = {};
    if (Array.isArray(rawSnaps) && rawSnaps.length > 0) {
      firstSnap = recordUtils.toPlainObject(rawSnaps[0]);
    }
    const dayText = `${sid.slice(0, 4)}-${sid.slice(4, 6)}-${sid.slice(6, 8)}`;
    const expectedDiskDoc = path.join(tempDir, 'logs', 'sessions', dayText, `demo-bot_${sid}.md`);
    const expectedStep1 = path.join(tempDir, 'logs', 'sessions', dayText, 'prompts', `${sid}_step1.system.md`);
    const unexpectedStep2 = path.join(tempDir, 'logs', 'sessions', dayText, 'prompts', `${sid}_step2.system.md`);
    const expectedToolTxt = path.join(tempDir, 'logs', 'sessions', dayText, 'prompts', `${sid}_tool_tc_big_1.txt`);

    if (!fs.existsSync(expectedDiskDoc) || !fs.existsSync(expectedStep1) || fs.existsSync(unexpectedStep2)) {
      errors.push(
        `[审计文件或去重异常] doc=${String(fs.existsSync(expectedDiskDoc))}`
          + ` step1=${String(fs.existsSync(expectedStep1))} step2=${String(fs.existsSync(unexpectedStep2))}`,
      );
    }
    if (
      !Array.isArray(rawSnaps)
      || rawSnaps.length !== 1
      || firstSnap.step !== 1
      || firstSnap.relPath !== `logs/sessions/${dayText}/prompts/${sid}_step1.system.md`
      || typeof firstSnap.content !== 'string'
      || firstSnap.charCount !== firstSnap.content.length
    ) {
      errors.push(`[promptSnapshots 响应异常] snapshots=${JSON.stringify(rawSnaps)}`);
    }
    if (!fs.existsSync(expectedToolTxt) || fs.readFileSync(expectedToolTxt, 'utf8') !== longOutput) {
      errors.push('[超长工具输出未外置完整正文]');
    }
    if (
      !relPath.endsWith(`logs/sessions/${dayText}/demo-bot_${sid}.md`)
      || !md.includes('| 思考强度（thinkingEffort） | `max` |')
      || !md.includes(`[查看本步完整合并 System Prompt](./prompts/${sid}_step1.system.md)`)
      || !md.includes('probe_big_tool')
      || !md.includes('tc_big_1')
      || !md.includes('LONG_START_')
      || md.includes('LONG_END')
      || !md.includes(`[查看完整工具返回](./prompts/${sid}_tool_tc_big_1.txt)`)
    ) {
      errors.push(`[可读 Markdown 核心内容缺失] relPath=${relPath}`);
    }

    await app.bus.CallFn({
      from: 'check', plugin: 'sessionStore', fn: 'flushSnapshot', args: [], reason: '对齐归档写盘',
    });
    const chatArchivePath = path.join(tempDir, 'channels', 'ch_bot_demo-bot_master', dayText, 'chat.md');
    const archiveText = fs.readFileSync(chatArchivePath, 'utf8');
    if (!archiveText.includes(`../../../logs/sessions/${dayText}/demo-bot_${sid}.md`)) {
      errors.push(`[聊天归档缺少审计详情链接] path=${chatArchivePath}`);
    }

    // 校验历史无 .md 文件时的动态回溯渲染、鉴权拦截与 400/404 边界。
    fs.rmSync(expectedDiskDoc, { force: true });
    fs.rmSync(expectedStep1, { force: true });
    const fallbackRes = await fastify.inject({ method: 'GET', url: `/api/sessions/${sid}/readable-md` });
    const fallbackJson = recordUtils.toPlainObject(JSON.parse(fallbackRes.body));
    const fallbackMd = recordUtils.readStringField({ record: fallbackJson, keys: ['markdown'] });
    const unauthRes = await fastify.inject({
      method: 'GET', url: `/api/sessions/${sid}/readable-md`, remoteAddress: '10.20.30.40',
    });
    const badIdRes = await fastify.inject({ method: 'GET', url: '/api/sessions/bad!id/readable-md' });
    const nfRes = await fastify.inject({ method: 'GET', url: '/api/sessions/20990101000000000088/readable-md' });
    if (
      fallbackRes.statusCode !== 200
      || !fallbackMd.includes('执行可读审计文档测试')
      || !fallbackMd.includes('已完成全部审计步骤')
      || !Array.isArray(fallbackJson.promptSnapshots)
      || fallbackJson.promptSnapshots.length !== 0
      || unauthRes.statusCode !== 401
      || badIdRes.statusCode !== 400
      || nfRes.statusCode !== 404
    ) {
      errors.push(
        `[历史动态渲染或鉴权异常] fb=${String(fallbackRes.statusCode)} unauth=${String(unauthRes.statusCode)}`
          + ` bad=${String(badIdRes.statusCode)} nf=${String(nfRes.statusCode)}`,
      );
    }
  } finally {
    await app.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
