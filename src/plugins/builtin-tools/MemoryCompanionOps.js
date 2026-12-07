// @ts-check
/**
 * 积木 AI 按人头记忆层与主动陪伴极简工具集（归属 plugins/builtin-tools 插件目录）：
 * 1. 核心职责：
 *    - 严格按人头隔离 `<dataDir>/memory/<person>/`（master / friend_<人名>），绝不触碰固定系统 prompts/ 目录；
 *    - 提供 memory_list / memory_read / memory_write 让 AI 自主维护个人观察、风格与记忆笔记本；
 *    - 提供 read_channel_history 让 AI 直接回看对应人头在 channels/ 下的近期对话历史，自行提炼关注点；
 *    - 提供 push_message 仅在 AI 认为确有必要时，直走现成 Web 对话流 + 飞书推送 + 任务栏轻闪主动发消息。
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as channelPathUtils from '../../utils/ChannelPathUtils.js';
import * as pathGuard from '../../utils/PathGuard.js';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as shellAttention from './ShellAttentionHelper.js';

/** 记忆索引自动注入字符上限（防止撑爆模型上下文）。 */
const MAX_INDEX_INJECT_CHARS = 4_000;

/** 单次读聊天历史或记忆文件的最大返回字符数。 */
const MAX_READ_CHARS = 16_000;

/** 允许所有前台与后台工作会话使用的工具可见范围。 */
const COMPANION_SESSION_KINDS = ['front', 'work'];

/**
 * 解析当前会话归属的人头标签（master 或 friend_<人名>）。
 * @param {{ readonly bus: import('../../Bus.ts').Bus, readonly session: import('../../types/Types.ts').SessionInstance }} input
 * @returns {string} 人头标识。
 */
function 解析会话人头(input) {
  const cfg = input.bus.ReadVal({
    from: 'builtin-tools',
    plugin: 'resources',
    key: 'config',
    reason: '按配置解析当前会话人头标识（master / friend）',
  });
  const meta = input.session.row.meta;
  return channelPathUtils.resolvePersonTag({
    config: cfg,
    sender: typeof meta.sender === 'string' ? meta.sender : '',
    chatId: typeof meta.chatId === 'string' ? meta.chatId : '',
    isOwner: meta.isOwner === true,
    personTag: typeof meta.personTag === 'string' ? meta.personTag : '',
  });
}

/**
 * 安全解析 `<dataDir>/memory/<person>/` 目录及可选子文件路径（物理防越界，绝碰不到 prompts/）。
 * @param {{ readonly bus: import('../../Bus.ts').Bus, readonly personTag: string, readonly relPath?: string, readonly createDir?: boolean }} input
 * @returns {{ readonly personDir: string, readonly targetPath: string }}
 */
function 解析记忆安全路径(input) {
  const safePerson = channelPathUtils.sanitizeChannelSegment(input.personTag) || 'master';
  const memRoot = input.bus.CallFn({
    from: 'builtin-tools',
    plugin: 'resources',
    fn: 'getRuntimeDir',
    args: ['memory'],
    reason: '定位按人头隔离的 memory 记忆总目录',
  });
  const personDir = path.resolve(memRoot, safePerson);
  if (!pathGuard.严格位于目录内({ rootPath: memRoot, targetPath: personDir, allowRoot: false })) {
    throw new Error(`记忆人头目录非法：${safePerson}`);
  }
  if (input.createDir === true) {
    fs.mkdirSync(personDir, { recursive: true });
  }
  const rawRel = typeof input.relPath === 'string' ? input.relPath.trim() : '';
  if (rawRel.length === 0) {
    return { personDir, targetPath: personDir };
  }
  const segments = pathGuard.校验相对路径段({ rawPath: rawRel, allowRoot: false });
  const targetPath = path.resolve(personDir, ...segments);
  if (!pathGuard.严格位于目录内({ rootPath: personDir, targetPath, allowRoot: false })) {
    throw new Error(`记忆文件路径越界：${rawRel}`);
  }
  return { personDir, targetPath };
}

/**
 * 供 bots/Index.js 在模型调用前读取 `<dataDir>/memory/<person>/INDEX.md` 只读快照（缺失返回空串）。
 * @param {{ readonly bus: import('../../Bus.ts').Bus, readonly session: import('../../types/Types.ts').SessionInstance }} input
 * @returns {{ readonly personTag: string, readonly text: string, readonly relPath: string }}
 */
export function 读取人头记忆索引(input) {
  const personTag = 解析会话人头(input);
  try {
    const { targetPath } = 解析记忆安全路径({ bus: input.bus, personTag, relPath: 'INDEX.md', createDir: false });
    const stat = pathGuard.安全读取链接状态({ targetPath });
    if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) {
      return { personTag, text: '', relPath: `memory/${personTag}/INDEX.md` };
    }
    const raw = fs.readFileSync(targetPath, 'utf8').trim();
    const clipped = raw.length > MAX_INDEX_INJECT_CHARS ? `${raw.slice(0, MAX_INDEX_INJECT_CHARS)}\n…（索引已截断，完整内容请用 memory_read 查看）` : raw;
    return { personTag, text: clipped, relPath: `memory/${personTag}/INDEX.md` };
  } catch {
    return { personTag, text: '', relPath: `memory/${personTag}/INDEX.md` };
  }
}

/**
 * 构造 5 个极简记忆与主动陪伴内建工具（由 ToolSpecs.js 装配登记）。
 * @param {{ readonly bus: import('../../Bus.ts').Bus }} deps 总线门面。
 * @returns {import('../../types/Types.ts').ToolSpec[]} 工具规格数组。
 */
export function 构造记忆与陪伴工具清单(deps) {
  const bus = deps.bus;
  return [
    {
      name: 'memory_list',
      owner: 'builtin-tools',
      description: '列出当前对话人头在 memory/<person>/ 下的记忆文件清单（绝不触碰系统 prompts/）',
      sessionKinds: COMPANION_SESSION_KINDS,
      parameters: { type: 'object', properties: {} },
      run: async (input) => {
        const personTag = 解析会话人头({ bus, session: input.session });
        const { personDir } = 解析记忆安全路径({ bus, personTag, createDir: true });
        const entries = await fsp.readdir(personDir, { withFileTypes: true });
        const files = entries.filter((e) => e.isFile()).map((e) => e.name).sort();
        return JSON.stringify({ ok: true, person: personTag, files });
      },
    },
    {
      name: 'memory_read',
      owner: 'builtin-tools',
      description: '读取 memory/<person>/ 下的指定 Markdown 记忆文件（如 INDEX.md、focus.md、style.md）',
      sessionKinds: COMPANION_SESSION_KINDS,
      parameters: {
        type: 'object',
        required: ['path'],
        properties: { path: { type: 'string', description: '相对文件名，如 INDEX.md 或 focus.md' } },
      },
      run: async (input) => {
        const personTag = 解析会话人头({ bus, session: input.session });
        const relPath = recordUtils.readStringField({ record: input.args, keys: ['path'] });
        const { targetPath } = 解析记忆安全路径({ bus, personTag, relPath, createDir: false });
        if (!fs.existsSync(targetPath)) return JSON.stringify({ ok: false, error: '记忆文件不存在', path: relPath });
        const text = await fsp.readFile(targetPath, 'utf8');
        return text.slice(0, MAX_READ_CHARS);
      },
    },
    {
      name: 'memory_write',
      owner: 'builtin-tools',
      description: '写入或更新 memory/<person>/ 下的记忆 Markdown 文件（自动建目录，严禁改写系统 prompts/）',
      sessionKinds: COMPANION_SESSION_KINDS,
      parameters: {
        type: 'object',
        required: ['path', 'content'],
        properties: {
          path: { type: 'string', description: '相对文件名，如 INDEX.md、focus.md、notified.md' },
          content: { type: 'string', description: '完整 Markdown 内容' },
        },
      },
      run: async (input) => {
        const personTag = 解析会话人头({ bus, session: input.session });
        const relPath = recordUtils.readStringField({ record: input.args, keys: ['path'] });
        const content = typeof input.args.content === 'string' ? input.args.content : '';
        const { targetPath } = 解析记忆安全路径({ bus, personTag, relPath, createDir: true });
        await fsp.mkdir(path.dirname(targetPath), { recursive: true });
        await fsp.writeFile(targetPath, content, 'utf8');
        return JSON.stringify({ ok: true, person: personTag, path: relPath, chars: content.length });
      },
    },
    {
      name: 'read_channel_history',
      owner: 'builtin-tools',
      description: '读取当前对话人头在 channels/ 下最近几天的真实聊天记录（供自主复盘关注点与沟通风格）',
      sessionKinds: COMPANION_SESSION_KINDS,
      parameters: {
        type: 'object',
        properties: {
          days: { type: 'integer', description: '回看最近天数（1~14，默认 3）' },
          maxChars: { type: 'integer', description: '最大返回字符数（默认 10000，上限 16000）' },
        },
      },
      run: async (input) => {
        const personTag = 解析会话人头({ bus, session: input.session });
        const daysRaw = Number(input.args.days);
        const days = Number.isInteger(daysRaw) && daysRaw >= 1 ? Math.min(daysRaw, 14) : 3;
        const maxRaw = Number(input.args.maxChars);
        const maxChars = Number.isInteger(maxRaw) && maxRaw >= 500 ? Math.min(maxRaw, MAX_READ_CHARS) : 10_000;
        const channelsRoot = bus.CallFn({
          from: 'builtin-tools',
          plugin: 'resources',
          fn: 'getRuntimeDir',
          args: ['channels'],
          reason: '读取对应人头近期聊天历史用于自主复盘',
        });
        const suffix = `_${personTag}`;
        const chDirs = (await fsp.readdir(channelsRoot, { withFileTypes: true }))
          .filter((d) => d.isDirectory() && d.name.startsWith('ch_') && d.name.endsWith(suffix))
          .map((d) => d.name)
          .sort();
        /** @type {string[]} */
        const chunks = [];
        let used = 0;
        for (const chName of chDirs) {
          const chPath = path.join(channelsRoot, chName);
          const dayDirs = (await fsp.readdir(chPath, { withFileTypes: true }))
            .filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/u.test(d.name))
            .map((d) => d.name)
            .sort()
            .slice(-days);
          for (const day of dayDirs) {
            const chatFile = path.join(chPath, day, 'chat.md');
            if (!fs.existsSync(chatFile)) continue;
            const body = await fsp.readFile(chatFile, 'utf8');
            const slice = body.length > 4000 ? body.slice(-4000) : body;
            const block = `## [${chName} / ${day}]\n${slice}\n`;
            if (used + block.length > maxChars) break;
            chunks.push(block);
            used += block.length;
          }
        }
        return chunks.length > 0 ? chunks.join('\n') : `（未找到人头 ${personTag} 近 ${String(days)} 天的聊天记录）`;
      },
    },
    {
      name: 'push_message',
      owner: 'builtin-tools',
      description: '仅在确有必要主动提醒或汇报时调用：通过现成前端 Web 聊天流 + 飞书 + 任务栏轻闪向主人推送一条精简消息',
      sessionKinds: COMPANION_SESSION_KINDS,
      parameters: {
        type: 'object',
        required: ['text'],
        properties: {
          text: { type: 'string', description: '要主动发送给主人的精简人话正文' },
          feishu: { type: 'boolean', description: '是否同步推飞书（默认 true）' },
        },
      },
      run: async (input) => {
        const text = recordUtils.readStringField({ record: input.args, keys: ['text'] });
        if (text.length === 0) throw new Error('参数 text 不能为空');
        const sendFeishu = input.args.feishu !== false;
        const botId = recordUtils.readNonEmptyText({ value: input.session.读取扩展数据('botId'), fallback: 'xiaohe' });
        const sessionId = recordUtils.generateId20();

        const storeOnline = bus.CallFn({
          from: 'builtin-tools', plugin: 'resources', fn: 'isPluginOnline', args: ['session-store'], reason: '检测 session-store 是否在线',
        });
        if (storeOnline) {
          await bus.CallFn({
            from: 'builtin-tools',
            plugin: 'sessionStore',
            fn: 'recordExternalMessage',
            args: [{
              sessionId, botId, workspaceId: 'default', channel: 'web',
              model: input.session.row.model, role: 'assistant', text, state: 'done',
            }],
            reason: '主动陪伴推送消息至前端 Web 连续聊天流',
          });
        }
        let feishuSent = false;
        if (sendFeishu) {
          const feishuOnline = bus.CallFn({
            from: 'builtin-tools', plugin: 'resources', fn: 'isPluginOnline', args: ['ch_feishu'], reason: '检测飞书渠道是否在线',
          });
          if (feishuOnline) {
            const cfg = bus.ReadVal({ from: 'builtin-tools', plugin: 'resources', key: 'config', reason: '读取默认飞书推送目标' });
            const rawFeishu = recordUtils.toPlainObject(recordUtils.toPlainObject(cfg.raw.channels).feishu);
            const apps = Array.isArray(rawFeishu.apps) ? rawFeishu.apps : [];
            const matchedApp = apps.find((a) => recordUtils.toPlainObject(a).bot_id === botId) || apps[0];
            const appId = matchedApp ? String(recordUtils.toPlainObject(matchedApp).app_id || '').trim() : '';
            const chatId = String(rawFeishu.default_chat_id || '').trim();
            if (appId.length > 0 && chatId.length > 0) {
              await bus.CallFn({
                from: 'builtin-tools', plugin: 'feishu', fn: 'sendText',
                args: [{ appId, chatId, text }], reason: '主动陪伴同步推送消息至飞书',
              });
              feishuSent = true;
            }
          }
        }
        const flashed = await shellAttention.触发桌面任务栏闪烁({ bus, fromModule: 'builtin-tools' });
        return JSON.stringify({ ok: true, sessionId, botId, webPushed: storeOnline, feishuSent, flashed });
      },
    },
  ];
}
