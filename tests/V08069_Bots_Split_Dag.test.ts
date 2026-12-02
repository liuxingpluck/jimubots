/**
 * Step 3A `Bots.ts` 拆分回归守护测试：
 * 1. 锁定 `src/plugins/agent-core/Bots.ts` 公开运行时导出面 100% 兼容且无私有 helper 泄漏；
 * 2. 强制校验 `src/plugins/agent-core/bots/` 全目录严格分层无环（严禁反向导入 `../Bots.ts`）；
 * 3. 校验门面 `Bots.ts` 及全部子模块单文件行数均严格 ≤ 600 行。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as botsMod from '../src/plugins/agent-core/Bots.ts';
import * as jimubotsPlugin from '../ztools/eslint-plugin-jimubots/index.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const BOTS_DIR = path.resolve(REPO_ROOT, 'src/plugins/agent-core/bots');
const BOTS_FACADE = path.resolve(REPO_ROOT, 'src/plugins/agent-core/Bots.ts');

const EXPECTED_BOTS_EXPORTS = [
  'BotsService',
  'DEFAULT_HISTORY_PAGE_LIMIT',
  'DEFAULT_RECENT_MESSAGES_LIMIT',
  'FRONT_MAX_THINKING_EFFORT',
  'MAX_CHAT_ATTACHMENTS',
  'MAX_HISTORY_PAGE_LIMIT',
  'buildGuestPeerSessionId',
  'isFeishuSessionId',
  'isTraceDebugAuthorized',
  'mountBots',
  'normalizeChatAttachments',
  'normalizeModelOverride',
  'parseInlineTraceDebugTag',
  'resolveChannelFromSender',
  'resolveSessionChannel',
  'sanitizeGuestPeerText',
];

const BOTS_LAYER_MAP: Readonly<Record<string, number>> = {
  'Types.ts': 0,
  'ChannelInput.ts': 1,
  'TraceDebug.ts': 1,
  'SessionCodec.ts': 2,
  'MarkdownLog.ts': 2,
  'ForkAlign.ts': 3,
  'Runtime.ts': 3,
  'Store.ts': 4,
  'Persist.ts': 5,
  'PromptAssembly.ts': 6,
  'Access.ts': 6,
  'HistoryTool.ts': 6,
  'Gates.ts': 7,
  'TurnFinalize.ts': 7,
  'TurnLoop.ts': 8,
  'GuestPeer.ts': 9,
  'Fork.ts': 9,
  'Mirror.ts': 9,
  'MirrorReply.ts': 9,
  'Dispatch.ts': 10,
  'ReceiveInput.ts': 11,
};

void test.describe('Step 3A agent-core/Bots.ts 拆分架构守护', () => {
  void test.it('Bots.ts 公开运行时导出面保持 100% 精确一致且无私有符号泄漏', () => {
    const actualExports = Object.keys(botsMod).sort();
    assert.deepEqual(actualExports, EXPECTED_BOTS_EXPORTS);
  });

  void test.it('agent-core/bots/ 全部模块严格遵循单向分层 DAG 且禁止反向导入 ../Bots.ts', () => {
    const files = fs.readdirSync(BOTS_DIR).filter((name) => name.endsWith('.ts')).sort();
    assert.ok(files.length >= 15, `预期至少存在 15 个拆分模块，实际 ${String(files.length)}`);

    for (const fileName of files) {
      const myLayer = BOTS_LAYER_MAP[fileName];
      assert.notEqual(myLayer, undefined, `未在分层表中登记的模块：${fileName}`);

      const content = fs.readFileSync(path.join(BOTS_DIR, fileName), 'utf8');
      const importMatches = content.matchAll(/\bfrom\s+['"]([^'"]+)['"]/gu);
      for (const hit of importMatches) {
        const spec = hit[1] ?? '';
        assert.notEqual(spec, '../Bots.ts', `${fileName} 严禁反向导入 ../Bots.ts`);
        if (!spec.startsWith('./')) {
          continue;
        }
        const target = spec.slice(2);
        const targetLayer = BOTS_LAYER_MAP[target];
        assert.notEqual(targetLayer, undefined, `${fileName} 引用了未登记的同目录模块：${target}`);
        assert.ok(
          targetLayer < myLayer,
          `DAG 层级违规：${fileName} (L${String(myLayer)}) 不允许依赖 ${target} (L${String(targetLayer)})`,
        );
      }
    }
  });

  void test.it('Bots.ts 门面与 bots/* 全部子模块源码行数均严格 ≤ 600 行', () => {
    const facadeLines = jimubotsPlugin.countSourceLines(fs.readFileSync(BOTS_FACADE, 'utf8'));
    assert.ok(facadeLines <= 600, `Bots.ts 行数超限：${String(facadeLines)} > 600`);

    const files = fs.readdirSync(BOTS_DIR).filter((name) => name.endsWith('.ts')).sort();
    for (const fileName of files) {
      const lines = jimubotsPlugin.countSourceLines(fs.readFileSync(path.join(BOTS_DIR, fileName), 'utf8'));
      assert.ok(lines <= 600, `bots/${fileName} 行数超限：${String(lines)} > 600`);
    }
  });
});
