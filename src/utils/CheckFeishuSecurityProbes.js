// @ts-check
/**
 * 积木 AI 飞书渠道安全边界与数据迁移离线探针（严禁联网）：
 * 1. 验证 fail-closed 白名单（空名单仅放行主人、全空拒绝、allow_all_users 显式全放行）；
 * 2. 验证群聊按群隔离 scopeKey、群聊 @ 机器人过滤与跨群引用父消息拒绝；
 * 3. 验证流式落盘防 2x OOM、超 20MB 立刻中止并清理临时文件；
 * 4. 验证复合主键去重 (app_id, message_id)、releaseClaim 及旧单列主键在线与 Db_Upgrade 迁移。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Database } from 'bun:sqlite';
import * as dbUpgradeMod from '../../scripts/Db_Upgrade.js';
import * as mainMod from '../Main.js';
import * as feishuConfig from '../plugins/ch_feishu/Config.js';
import * as feishuDedupe from '../plugins/ch_feishu/DedupeStore.js';
import * as feishuMedia from '../plugins/ch_feishu/Media.js';
import * as feishuParser from '../plugins/ch_feishu/MessageParser.js';
import * as botsProbes from './CheckBotsProbes.js';
import * as configParser from './ConfigParser.js';
import * as recordUtils from './RecordUtils.js';

const OWNER_OID = 'ou_boss_sec';
const GUEST_OID = 'ou_guest_sec';
const STRANGER_OID = 'ou_stranger_sec';
const SECRET_VAL = 'sec_feishu_security_probe_999';
const VALID_FORMAT_APP_ID = 'cli_a1234567890abcdef';
const STREAM_CHUNK_BYTES = 1024 * 1024;
const OVERSIZE_STREAM_CHUNKS = 21;

/**
 * 构造测试飞书入站消息事件。
 * @param {{
 *   readonly messageId: string, readonly chatId: string, readonly chatType: string,
 *   readonly senderOpenId: string, readonly messageType: string, readonly content: string,
 *   readonly mentions?: unknown[], readonly parentId?: string,
 * }} input 参数。
 */
export function makeSecurityInboundEvent(input) {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: input.senderOpenId } },
    message: {
      message_id: input.messageId, chat_id: input.chatId, chat_type: input.chatType,
      message_type: input.messageType, parent_id: input.parentId || '',
      content: input.content, mentions: input.mentions || [],
    },
  };
}

/**
 * 校验 fail-closed 白名单、allow_all_users、群聊 scopeKey 隔离与群聊 @ 过滤。
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 */
function 检查白名单群隔离与艾特过滤(input) {
  const errors = input.errors;
  const emptyAllowedApp = {
    enabled: true, appId: 'cli_a1', appSecret: SECRET_VAL, botId: 'demo-bot', allowedOpenIds: [],
  };
  const ownerDm = feishuParser.parseInboundEvent({
    appConfig: emptyAllowedApp, ownerOpenIds: [OWNER_OID], botOpenId: 'ou_bot',
    event: makeSecurityInboundEvent({
      messageId: 'm_dm_o', chatId: 'oc_dm1', chatType: 'p2p',
      senderOpenId: OWNER_OID, messageType: 'text', content: '{"text":"私聊主人"}',
    }),
  });
  const guestBlocked = feishuParser.parseInboundEvent({
    appConfig: emptyAllowedApp, ownerOpenIds: [OWNER_OID], botOpenId: 'ou_bot',
    event: makeSecurityInboundEvent({
      messageId: 'm_dm_g', chatId: 'oc_dm2', chatType: 'p2p',
      senderOpenId: GUEST_OID, messageType: 'text', content: '{"text":"非白名单私聊"}',
    }),
  });
  const allEmptyBlocked = feishuParser.parseInboundEvent({
    appConfig: emptyAllowedApp, ownerOpenIds: [], botOpenId: 'ou_bot',
    event: makeSecurityInboundEvent({
      messageId: 'm_dm_n', chatId: 'oc_dm3', chatType: 'p2p',
      senderOpenId: OWNER_OID, messageType: 'text', content: '{"text":"无白名单"}',
    }),
  });
  if (!ownerDm.accepted || ownerDm.scopeKey !== '' || guestBlocked.accepted || allEmptyBlocked.accepted) {
    errors.push('[fail-closed 白名单校验失败：空 allowed_open_ids 未收敛为仅放行主人]');
  }

  const allowAllYaml = [
    'channels:',
    '  feishu:',
    '    enabled: true',
    '    allow_all_users: true',
    '    apps:',
    `      - app_id: ${VALID_FORMAT_APP_ID}`,
    `        app_secret: ${SECRET_VAL}`,
    '        bot_id: demo-bot',
  ].join('\n');
  const parsedAllowAll = feishuConfig.parseFeishuConfig({ config: configParser.parseConfigYaml(allowAllYaml) });
  const appAllowAll = parsedAllowAll.apps[0];
  if (appAllowAll === undefined || appAllowAll.allowAllUsers !== true) {
    errors.push('[allow_all_users 配置解析失败]');
  }
  if (appAllowAll !== undefined) {
    const allowedStranger = feishuParser.parseInboundEvent({
      appConfig: appAllowAll, ownerOpenIds: [], botOpenId: 'ou_bot',
      event: makeSecurityInboundEvent({
        messageId: 'm_all', chatId: 'oc_dm4', chatType: 'p2p',
        senderOpenId: STRANGER_OID, messageType: 'text', content: '{"text":"全员放行"}',
      }),
    });
    if (!allowedStranger.accepted) errors.push('[allow_all_users=true 时未放行访客]');
  }

  const ownerInGroup = feishuParser.parseInboundEvent({
    appConfig: emptyAllowedApp, ownerOpenIds: [OWNER_OID], botOpenId: 'ou_bot',
    event: makeSecurityInboundEvent({
      messageId: 'm_grp_o', chatId: 'oc_room_9', chatType: 'group',
      senderOpenId: OWNER_OID, messageType: 'text', content: '{"text":"@_user_1 汇报"}',
      mentions: [{ key: '@_user_1', name: '助手', id: { open_id: 'ou_bot' } }],
    }),
  });
  if (!ownerInGroup.accepted || ownerInGroup.scopeKey !== 'feishu:group:oc_room_9') {
    errors.push(`[主人在群聊未隔离 scopeKey] got=${ownerInGroup.scopeKey}`);
  }

  const unmentionedGroup = feishuParser.parseInboundEvent({
    appConfig: emptyAllowedApp, ownerOpenIds: [OWNER_OID], botOpenId: 'ou_bot',
    event: makeSecurityInboundEvent({
      messageId: 'm_grp_idle', chatId: 'oc_room_9', chatType: 'group',
      senderOpenId: OWNER_OID, messageType: 'text', content: '{"text":"群内普通闲聊"}',
    }),
  });
  const otherMentionGroup = feishuParser.parseInboundEvent({
    appConfig: emptyAllowedApp, ownerOpenIds: [OWNER_OID], botOpenId: 'ou_bot',
    event: makeSecurityInboundEvent({
      messageId: 'm_grp_other', chatId: 'oc_room_9', chatType: 'group',
      senderOpenId: OWNER_OID, messageType: 'text', content: '{"text":"@_user_1 你好"}',
      mentions: [{ key: '@_user_1', name: '路人', id: { open_id: 'ou_other' } }],
    }),
  });
  if (
    unmentionedGroup.accepted
    || unmentionedGroup.reason !== 'not_mentioned'
    || otherMentionGroup.accepted
    || otherMentionGroup.reason !== 'not_mentioned'
  ) {
    errors.push('[群聊未 @ 机器人消息未被拦截]');
  }
}

/**
 * 校验跨群引用父消息拒绝、流式落盘防 OOM 与超 20MB 立即中止清理临时文件。
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 */
async function 检查流式落盘与跨群引用(input) {
  const errors = input.errors;
  const probe = await botsProbes.创建探针应用({ prefix: 'jimu-feishu-media-', withWeb: false });
  const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
  let destroyCount = 0;
  let streamMode = /** @type {'ok' | 'oversize'} */ ('ok');
  try {
    const fakeClient = /** @type {import('@larksuiteoapi/node-sdk').Client} */ (/** @type {unknown} */ ({
      im: {
        v1: {
          message: {
            get: async (/** @type {Record<string, unknown>} */ req) => {
              const p = recordUtils.toPlainObject(req.path);
              if (p.message_id === 'om_cross_group') {
                return {
                  data: { items: [{ chat_id: 'oc_secret', msg_type: 'text', body: { content: '{"text":"机密"}' } }] },
                };
              }
              if (p.message_id === 'om_missing_chat') {
                return { data: { items: [{ msg_type: 'text', body: { content: '{"text":"无群号"}' } }] } };
              }
              return {
                data: { items: [{ chat_id: 'oc_curr', msg_type: 'text', body: { content: '{"text":"同群原话"}' } }] },
              };
            },
          },
          messageResource: {
            get: async () => ({
              headers: { 'content-type': 'image/png' },
              getReadableStream() {
                let idx = 0;
                const mode = streamMode;
                return {
                  destroy() { destroyCount += 1; },
                  async *[Symbol.asyncIterator]() {
                    if (mode === 'ok') {
                      yield pngBytes.subarray(0, 6);
                      yield pngBytes.subarray(6);
                      return;
                    }
                    while (idx < OVERSIZE_STREAM_CHUNKS) {
                      idx += 1;
                      yield Buffer.alloc(STREAM_CHUNK_BYTES, 1);
                    }
                  },
                };
              },
            }),
          },
        },
      },
    }));

    const crossRes = await feishuMedia.fetchQuotedParentSummary({
      client: fakeClient, parentId: 'om_cross_group', currentChatId: 'oc_curr',
    });
    const missingChatRes = await feishuMedia.fetchQuotedParentSummary({
      client: fakeClient, parentId: 'om_missing_chat', currentChatId: 'oc_curr',
    });
    const sameChatRes = await feishuMedia.fetchQuotedParentSummary({
      client: fakeClient, parentId: 'om_same_chat', currentChatId: 'oc_curr',
    });
    if (crossRes !== '' || missingChatRes !== '' || sameChatRes !== '【回复的消息：同群原话】') {
      errors.push(`[跨群引用校验失败] cross=${crossRes} missing=${missingChatRes} same=${sameChatRes}`);
    }

    const parsedMedia = {
      accepted: true, reason: 'ok', messageId: 'om_stream_1', chatId: 'oc_curr', chatType: 'p2p',
      senderOpenId: OWNER_OID, messageType: 'image', parentId: '', isOwner: true,
      scopeKey: '', mergeKey: 'mk', text: '[图片]',
      mediaRefs: [{
        kind: /** @type {const} */ ('image'), fileKey: 'fk_stream',
        resourceType: /** @type {const} */ ('image'), fileName: 'stream.png', token: '[图片]',
      }],
    };
    streamMode = 'ok';
    const okRes = await feishuMedia.resolveInboundContent({
      client: fakeClient, bus: probe.app.bus, botId: 'demo-bot', parsed: parsedMedia, secrets: [SECRET_VAL],
    });
    const mediaRel = String(recordUtils.toPlainObject(okRes.attachments[0]).relPath);
    const botsDir = probe.app.bus.callFn({
      from: 'check', plugin: 'resources', fn: 'getRuntimeDir', args: ['bots'], reason: '定位媒体目录',
    });
    const savedFile = path.join(botsDir, 'demo-bot', mediaRel);
    if (!fs.existsSync(savedFile) || !fs.readFileSync(savedFile).equals(pngBytes)) {
      errors.push('[流式落盘文件内容不匹配]');
    }

    streamMode = 'oversize';
    const overRes = await feishuMedia.resolveInboundContent({
      client: fakeClient, bus: probe.app.bus, botId: 'demo-bot',
      parsed: { ...parsedMedia, messageId: 'om_stream_over' }, secrets: [SECRET_VAL],
    });
    const mediaDir = path.dirname(savedFile);
    const leftovers = fs.readdirSync(mediaDir).filter((name) => name.startsWith('.tmp_'));
    if (destroyCount === 0 || !overRes.text.includes('超出 20MB 上限') || leftovers.length > 0) {
      errors.push(`[流式超限中止或临时文件清理失败] destroy=${String(destroyCount)} tmp=${String(leftovers.length)}`);
    }
  } finally {
    await botsProbes.释放探针应用(probe);
  }
}

/**
 * 校验复合主键去重、旧单列主键表在线迁移与离线 Db_Upgrade 迁移。
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 */
async function 检查复合去重与旧表迁移(input) {
  const errors = input.errors;
  const legacyOnlineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-dedupe-online-'));
  const legacyUpgradeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-dedupe-up-'));
  const legacyDdl = [
    'CREATE TABLE feishu_dedupe (',
    '  message_id TEXT PRIMARY KEY,',
    '  app_id TEXT NOT NULL,',
    '  chat_id TEXT NOT NULL,',
    '  created_at INTEGER NOT NULL',
    ');',
  ].join('\n');
  /** @param {string} dbFile */
  const seedLegacyDb = (dbFile) => {
    const db = new Database(dbFile);
    try {
      db.exec(legacyDdl);
      const insertSql = 'INSERT INTO feishu_dedupe (message_id, app_id, chat_id, created_at) '
        + "VALUES ('om_old_dup', 'cli_a', 'oc_1', 100);";
      db.exec(insertSql);
    } finally {
      db.close(true);
    }
  };
  try {
    seedLegacyDb(path.join(legacyOnlineDir, 'jimu.db'));
    seedLegacyDb(path.join(legacyUpgradeDir, 'jimu.db'));

    const app = await mainMod.createApp({
      dataDir: legacyOnlineDir, configYaml: '', logDir: '', consoleLog: false, enableLog: false,
    });
    try {
      const dedupe = new feishuDedupe.FeishuDedupeStore({ bus: app.bus });
      const infoRows = app.bus.callFn({
        from: 'check', plugin: 'store', fn: 'queryAll',
        args: [{ sql: 'PRAGMA table_info("feishu_dedupe");' }], reason: '校验在线迁移后复合主键',
      });
      if (!feishuDedupe.hasCompositeDedupePrimaryKey({ columns: infoRows })) {
        errors.push('[旧 feishu_dedupe 在线迁移未生成复合主键]');
      }
      const sameAppDup = dedupe.tryClaim({ appId: 'cli_a', messageId: 'om_old_dup', chatId: 'oc_1' });
      const otherAppOk = dedupe.tryClaim({ appId: 'cli_b', messageId: 'om_old_dup', chatId: 'oc_1' });
      const released = dedupe.releaseClaim({ appId: 'cli_a', messageId: 'om_old_dup' });
      const reclaimed = dedupe.tryClaim({ appId: 'cli_a', messageId: 'om_old_dup', chatId: 'oc_1' });
      const appBStillHeld = dedupe.tryClaim({ appId: 'cli_b', messageId: 'om_old_dup', chatId: 'oc_1' });
      if (sameAppDup || !otherAppOk || !released || !reclaimed || appBStillHeld) {
        errors.push('[多应用复合主键去重或 releaseClaim 异常]');
      }
      dedupe.stop();
    } finally {
      await app.close();
    }

    const upDbPath = path.join(legacyUpgradeDir, 'jimu.db');
    const dryRep = dbUpgradeMod.runDbUpgrade({ dbPath: upDbPath, dryRun: true });
    const applyRep = dbUpgradeMod.runDbUpgrade({ dbPath: upDbPath, dryRun: false });
    const rerunRep = dbUpgradeMod.runDbUpgrade({ dbPath: upDbPath, dryRun: false });
    if (dryRep.status !== 'planned' || applyRep.status !== 'upgraded' || rerunRep.status !== 'up-to-date') {
      errors.push(`[Db_Upgrade 升级 feishu_dedupe 异常] ${dryRep.status}/${applyRep.status}/${rerunRep.status}`);
    }
  } finally {
    fs.rmSync(legacyOnlineDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    fs.rmSync(legacyUpgradeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * 执行飞书白名单、隔离、流式媒体与复合主键去重安全探针。
 * @param {{ readonly errors: string[] }} input 错误收集数组。
 */
export async function 检查飞书安全加固探针(input) {
  检查白名单群隔离与艾特过滤({ errors: input.errors });
  await 检查流式落盘与跨群引用({ errors: input.errors });
  await 检查复合去重与旧表迁移({ errors: input.errors });
}
