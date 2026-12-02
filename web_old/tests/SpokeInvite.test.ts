/**
 * web/SpokeInvite.ts 单元测试：
 * 覆盖 parseSpokeInviteInput 12+ 边界用例（空白、零宽字符、微信/飞书聊天转发、全角句号、多链接、
 * http 外网拦截、localhost 放行、userinfo 拦截、# 锚点拦截、YAML 识别、超 256 KiB 拦截）、
 * maskInviteUrlCode、classifySpokeImportError 与 compareSpokeTarget。
 */
import * as assert from 'node:assert/strict';
import * as test from 'node:test';
import * as api from '../Api.ts';
import * as spokeInvite from '../SpokeInvite.ts';
import type * as types from '../Types.ts';

void test.describe('web/SpokeInvite.ts 外部渠道邀请解析与错误分类测试', () => {
  void test.it('parseSpokeInviteInput：覆盖 14 个核心输入边界场景', () => {
    // 1. 纯空白
    assert.deepEqual(spokeInvite.parseSpokeInviteInput('   \n\t  '), { kind: 'invalid', reason: 'empty' });

    // 2. 纯零宽字符 + BOM
    assert.deepEqual(spokeInvite.parseSpokeInviteInput('\ufeff\u200b\u200c\u200d'), {
      kind: 'invalid',
      reason: 'empty',
    });

    // 3. 标准 HTTPS 邀请链接
    const standardRes = spokeInvite.parseSpokeInviteInput('https://hub.example.com/jb-cfg/abcdef123456');
    assert.equal(standardRes.kind, 'invite');
    if (standardRes.kind === 'invite') {
      assert.equal(standardRes.inviteUrl, 'https://hub.example.com/jb-cfg/abcdef123456');
      assert.equal(standardRes.hubHost, 'hub.example.com');
      assert.equal(standardRes.maskedUrl, 'https://hub.example.com/jb-cfg/abcdef***');
    }

    // 4. 整段聊天转发文本 + 全角句号 + 零宽字符
    const forwardedText = '聊天转发：好友A 12:01 \u200bhttps://hub.x.com/jb-cfg/abc123456789。 记得 24h 内用';
    const forwardedRes = spokeInvite.parseSpokeInviteInput(forwardedText);
    assert.equal(forwardedRes.kind, 'invite');
    if (forwardedRes.kind === 'invite') {
      assert.equal(forwardedRes.inviteUrl, 'https://hub.x.com/jb-cfg/abc123456789');
      assert.equal(forwardedRes.maskedUrl, 'https://hub.x.com/jb-cfg/abc123***');
    }

    // 5. 英文结尾标点剥离
    const punctRes = spokeInvite.parseSpokeInviteInput('Link: (https://hub.x.com/jb-cfg/token987654).');
    assert.equal(punctRes.kind, 'invite');
    if (punctRes.kind === 'invite') {
      assert.equal(punctRes.inviteUrl, 'https://hub.x.com/jb-cfg/token987654');
    }

    // 6. 相同链接重复出现自动去重为唯一链接
    const dupText = 'https://hub.x.com/jb-cfg/samecode123 和 https://hub.x.com/jb-cfg/samecode123';
    assert.equal(spokeInvite.parseSpokeInviteInput(dupText).kind, 'invite');

    // 7. 多个不同候选链接返回 ambiguous 且展示脱敏候选
    const multiText = '旧：https://a.x.com/jb-cfg/aaaaaa111 新：https://b.x.com/jb-cfg/bbbbbb222';
    const multiRes = spokeInvite.parseSpokeInviteInput(multiText);
    assert.equal(multiRes.kind, 'ambiguous');
    if (multiRes.kind === 'ambiguous') {
      assert.equal(multiRes.rawCandidates.length, 2);
      assert.deepEqual(multiRes.maskedCandidates, [
        'https://a.x.com/jb-cfg/aaaaaa***',
        'https://b.x.com/jb-cfg/bbbbbb***',
      ]);
    }

    // 8. 非本地明文 http 外网拦截
    assert.deepEqual(spokeInvite.parseSpokeInviteInput('http://hub.example.com/jb-cfg/abcdef123'), {
      kind: 'invalid',
      reason: 'bad_protocol',
    });

    // 9. 本机 localhost / 127.0.0.1 / [::1] 允许明文 http
    assert.equal(spokeInvite.parseSpokeInviteInput('http://127.0.0.1:30186/jb-cfg/local12345').kind, 'invite');
    assert.equal(spokeInvite.parseSpokeInviteInput('http://localhost:30186/jb-cfg/local12345').kind, 'invite');
    assert.equal(spokeInvite.parseSpokeInviteInput('http://[::1]:30186/jb-cfg/local12345').kind, 'invite');

    // 10. 携带 userinfo 凭证的 URL 拒绝
    assert.deepEqual(spokeInvite.parseSpokeInviteInput('https://user:pass@hub.x.com/jb-cfg/abcdef123'), {
      kind: 'invalid',
      reason: 'has_credentials',
    });

    // 11. 携带 # fragment 的 URL 拒绝
    assert.deepEqual(spokeInvite.parseSpokeInviteInput('https://hub.x.com/jb-cfg/abcdef123#frag'), {
      kind: 'invalid',
      reason: 'has_fragment',
    });

    // 12. 识别 peer_node YAML 文本
    const yamlRes = spokeInvite.parseSpokeInviteInput('peer_node:\n  mode: spoke\n  node_id: node-1\n');
    assert.equal(yamlRes.kind, 'yaml');

    // 13. 超过 256 KiB 拒绝
    const oversized = `peer_node:\n  blob: ${'x'.repeat(spokeInvite.MAX_SPOKE_YAML_BYTES + 16)}`;
    assert.deepEqual(spokeInvite.parseSpokeInviteInput(oversized), {
      kind: 'invalid',
      reason: 'too_large',
    });

    // 14. 无关普通文本拒绝
    assert.deepEqual(spokeInvite.parseSpokeInviteInput('你好，这是一段普通文字'), {
      kind: 'invalid',
      reason: 'no_link',
    });
  });

  void test.it('maskInviteUrlCode：正确脱敏短码与长码', () => {
    assert.equal(spokeInvite.maskInviteUrlCode('https://h.com/jb-cfg/1234567890'), 'https://h.com/jb-cfg/123456***');
    assert.equal(spokeInvite.maskInviteUrlCode('https://h.com/jb-cfg/123456'), 'https://h.com/jb-cfg/***');
    assert.equal(spokeInvite.maskInviteUrlCode('https://h.com/other'), 'https://h.com/other');
  });

  void test.it('classifySpokeImportError：准确区分 404/409/400/502/401/403/AbortError 与显式错误码', () => {
    const abortErr = new DOMException('Aborted', 'AbortError');
    assert.equal(spokeInvite.classifySpokeImportError({ error: abortErr }).category, 'timeout');

    assert.equal(
      spokeInvite.classifySpokeImportError({ error: new api.JimuApiError(404, 'HTTP_404', 'not found') }).category,
      'expired_or_missing',
    );
    assert.equal(
      spokeInvite.classifySpokeImportError({ error: new api.JimuApiError(409, 'HTTP_409', 'exhausted') }).category,
      'exhausted',
    );
    assert.equal(
      spokeInvite.classifySpokeImportError({ error: new api.JimuApiError(400, 'HTTP_400', 'bad') }).category,
      'malformed',
    );
    assert.equal(
      spokeInvite.classifySpokeImportError({ error: new api.JimuApiError(502, 'HTTP_502', 'unreachable') }).category,
      'hub_unreachable',
    );
    assert.equal(
      spokeInvite.classifySpokeImportError({ error: new api.JimuApiError(401, 'HUB_AUTH_FAILED', 'auth') }).category,
      'forbidden',
    );
    assert.equal(
      spokeInvite.classifySpokeImportError({ error: new api.JimuApiError(404, 'PLUGIN_DISABLED', 'disabled') })
        .category,
      'plugin_missing',
    );
  });

  void test.it('compareSpokeTarget：区分未配置、同 Hub 与异 Hub', () => {
    assert.equal(spokeInvite.compareSpokeTarget({ status: undefined, hubHost: 'hub.a.com' }), 'none');

    const connectedStatus: types.SpokeStatusSnapshot = {
      configured: true,
      mode: 'spoke',
      nodeId: 'node-1',
      hubUrl: 'https://HUB.A.COM:8443/ws',
      connected: true,
      authenticated: true,
      reconnectAttempts: 0,
      allowedTools: [],
      workspaceRoot: '',
      lastConnectedAt: 100,
      lastError: '',
      queuedOutboundCount: 0,
    };

    assert.equal(spokeInvite.compareSpokeTarget({ status: connectedStatus, hubHost: 'hub.a.com:8443' }), 'same_hub');
    assert.equal(spokeInvite.compareSpokeTarget({ status: connectedStatus, hubHost: 'hub.b.com' }), 'other_hub');
  });
});
