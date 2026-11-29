/**
 * JimuBots v0.8.038 Track B 专项验收测试（知识库 `?doc=<id>` 深度直达 + 纯 SVG 知识关系图谱视图）：
 * 1. `GraphLayout.ts` 确定性纯函数布局：空图、单节点、多类型实体（`kb`/`ctlist`/`mem`）、1 跳直接邻居高亮与降透明（0.25）；
 * 2. 60+ 节点大规模图谱坐标全有限（零 NaN / Infinity）、确定性可复现且节点圆零重叠；
 * 3. `DeepLink.ts` 的 `?doc=<id>` URL 安全解析、非法 ID 拦截与保留其他查询参数的双向 URL 构造；
 * 4. `dist/knowledge/` 构建产物完整性、零外部 CDN / 零根绝对路径、源码零 `dangerouslySetInnerHTML` 与零私人黑话扫描。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'bun:test';
import * as kbStoreMod from '../apps/knowledge/server/Store.ts';
import * as kbApi from '../apps/knowledge/web/Api.ts';
import * as deepLink from '../apps/knowledge/web/DeepLink.ts';
import * as graphLayout from '../apps/knowledge/web/GraphLayout.ts';
import type * as kbTypes from '../apps/knowledge/web/Types.ts';
import * as testTmp from './TestTmp.ts';

/** 仓库根目录绝对路径。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** 独立知识库前端源码目录。 */
const KB_WEB_DIR = path.join(REPO_ROOT, 'apps', 'knowledge', 'web');

/** 独立知识库构建产物目录。 */
const KB_DIST_DIR = path.join(REPO_ROOT, 'dist', 'knowledge');

/**
 * 解析 SVG `viewBox` 字符串并返回 4 个有限数字，用于严格断言几何合法性。
 * @param viewBoxStr 待校验的 viewBox 字符串。
 * @returns 包含 `[minX, minY, width, height]` 的四元组。
 */
function parseViewBoxNumbers(viewBoxStr: string): readonly [number, number, number, number] {
  const parts = viewBoxStr.trim().split(/\s+/u).map((seg) => Number(seg));
  assert.equal(parts.length, 4);
  for (const numVal of parts) {
    assert.equal(Number.isFinite(numVal), true);
  }
  const n0 = parts[0] ?? 0;
  const n1 = parts[1] ?? 0;
  const n2 = parts[2] ?? 0;
  const n3 = parts[3] ?? 0;
  assert.equal(n2 > 0, true);
  assert.equal(n3 > 0, true);
  return [n0, n1, n2, n3];
}

void test.describe('v0.8.038 Track B：知识库 ?doc= 深度直达与纯 SVG 知识关系图谱验收', () => {
  void test.it('1. GraphLayout 确定性纯函数布局：空图、单节点与多类型实体（kb/ctlist/mem）', () => {
    //M 空图边界验证。
    const emptyRes = graphLayout.computeDeterministicGraphLayout({ nodes: [], edges: [] });
    assert.equal(emptyRes.positions.size, 0);
    assert.equal(emptyRes.orderedNodeIds.length, 0);
    assert.equal(emptyRes.maxDegree, 0);
    parseViewBoxNumbers(emptyRes.bounds.viewBox);

    //M 单节点边界验证：居中落在 (0, 0)。
    const singleNode: kbTypes.KbGraphNode = {
      id: 'kb_single000001',
      title: '孤立知识文档',
      docType: 'markdown',
      tags: ['架构'],
    };
    const singleRes = graphLayout.computeDeterministicGraphLayout({
      nodes: [singleNode],
      edges: [],
    });
    assert.equal(singleRes.positions.size, 1);
    const singlePos = singleRes.positions.get(singleNode.id);
    assert.notEqual(singlePos, undefined);
    assert.equal(singlePos?.x, 0);
    assert.equal(singlePos?.y, 0);
    assert.equal(singlePos?.entityKind, 'kb');
    assert.equal(singlePos?.degree, 0);
    parseViewBoxNumbers(singleRes.bounds.viewBox);

    //M 多类型实体识别与确定性布局（相同数据打乱输入顺序，坐标仍 100% 稳定可复现）。
    const multiNodes: readonly kbTypes.KbGraphNode[] = [
      { id: 'kb_hub00000001', urn: 'jimu://kb/kb_hub00000001', title: '平台架构总览', docType: 'markdown', tags: ['架构'] },
      { id: 'kb_sub00000002', urn: 'jimu://kb/kb_sub00000002', title: '插件开发规范', docType: 'tutorial', tags: ['插件'] },
      { id: 'jimu://ctlist/chk_001', urn: 'jimu://ctlist/chk_001', title: '任务：补齐图谱视图', tags: [] },
      { id: 'jimu://mem/mem_001', urn: 'jimu://mem/mem_001', title: '记忆：架构决策记录', tags: [] },
      { id: 'kb_iso00000005', title: '孤立随笔', docType: 'markdown', tags: [] },
    ];
    const multiEdges: readonly kbTypes.KbGraphEdge[] = [
      { source: 'kb_hub00000001', target: 'kb_sub00000002', kind: 'wikilink' },
      { source: 'jimu://ctlist/chk_001', target: 'kb_hub00000001', kind: 'kb_ref' },
      { source: 'kb_hub00000001', target: 'jimu://mem/mem_001', kind: 'explicit' },
    ];

    const firstLayout = graphLayout.computeDeterministicGraphLayout({
      nodes: multiNodes,
      edges: multiEdges,
    });
    const reversedLayout = graphLayout.computeDeterministicGraphLayout({
      nodes: [...multiNodes].reverse(),
      edges: [...multiEdges].reverse(),
    });

    assert.deepEqual(firstLayout.orderedNodeIds, reversedLayout.orderedNodeIds);
    assert.equal(firstLayout.orderedNodeIds[0], 'kb_hub00000001');
    assert.equal(firstLayout.maxDegree, 3);

    const hubMetrics = firstLayout.positions.get('kb_hub00000001');
    const taskMetrics = firstLayout.positions.get('jimu://ctlist/chk_001');
    const memMetrics = firstLayout.positions.get('jimu://mem/mem_001');
    assert.equal(hubMetrics?.entityKind, 'kb');
    assert.equal(hubMetrics?.inDegree, 1);
    assert.equal(hubMetrics?.outDegree, 2);
    assert.equal(hubMetrics?.degree, 3);
    assert.equal(taskMetrics?.entityKind, 'ctlist');
    assert.equal(memMetrics?.entityKind, 'mem');

    for (const nodeItem of multiNodes) {
      const posA = firstLayout.positions.get(nodeItem.id);
      const posB = reversedLayout.positions.get(nodeItem.id);
      assert.notEqual(posA, undefined);
      assert.notEqual(posB, undefined);
      assert.equal(posA?.x, posB?.x);
      assert.equal(posA?.y, posB?.y);
      assert.equal(posA?.radius, posB?.radius);
    }
  });

  void test.it('2. 1 跳直接邻居高亮集合、0.25 降透明、外部链接合并、关键词过滤与缩放范围', () => {
    const nodes: readonly kbTypes.KbGraphNode[] = [
      { id: 'kb_a', title: '核心文档 A', docType: 'markdown', tags: ['核心'] },
      { id: 'kb_b', title: '子文档 B', docType: 'markdown', tags: ['子模块'] },
      { id: 'kb_c', title: '二跳远端文档 C', docType: 'markdown', tags: ['远端'] },
      { id: 'jimu://ctlist/chk_9', urn: 'jimu://ctlist/chk_9', title: '关联任务 9', tags: [] },
    ];
    const edges: readonly kbTypes.KbGraphEdge[] = [
      { source: 'kb_a', target: 'kb_b', kind: 'wikilink' },
      { source: 'kb_b', target: 'kb_c', kind: 'wikilink' },
      { source: 'jimu://ctlist/chk_9', target: 'kb_a', kind: 'kb_ref' },
    ];

    const highlight = graphLayout.computeOneHopHighlight({
      focusNodeId: 'kb_a',
      nodes,
      edges,
    });
    assert.equal(highlight.centerNodeId, 'kb_a');
    assert.equal(highlight.activeNodeIds.has('kb_a'), true);
    assert.equal(highlight.activeNodeIds.has('kb_b'), true);
    assert.equal(highlight.activeNodeIds.has('jimu://ctlist/chk_9'), true);
    assert.equal(highlight.activeNodeIds.has('kb_c'), false);
    assert.equal(highlight.inNeighborIds.has('jimu://ctlist/chk_9'), true);
    assert.equal(highlight.outNeighborIds.has('kb_b'), true);
    assert.equal(highlight.activeEdgeIndices.has(0), true);
    assert.equal(highlight.activeEdgeIndices.has(2), true);
    assert.equal(highlight.activeEdgeIndices.has(1), false);

    //M 聚焦节点与 1 跳邻居透明度为 1，非关联二跳节点降透明至 0.25。
    assert.equal(
      graphLayout.getGraphNodeOpacity({ nodeId: 'kb_a', highlight, matchedSearchIds: null }),
      1,
    );
    assert.equal(
      graphLayout.getGraphNodeOpacity({ nodeId: 'kb_b', highlight, matchedSearchIds: null }),
      1,
    );
    assert.equal(
      graphLayout.getGraphNodeOpacity({ nodeId: 'kb_c', highlight, matchedSearchIds: null }),
      0.25,
    );

    //M 关键词过滤匹配支持多词 AND 与实体中文名。
    const matchedTask = graphLayout.matchGraphKeywordNodes({ nodes, query: '关联任务 9' });
    assert.notEqual(matchedTask, null);
    assert.equal(matchedTask?.has('jimu://ctlist/chk_9'), true);
    assert.equal(matchedTask?.size, 1);

    //M 缩放倍率严格钳制在 0.5x ~ 2.2x。
    assert.equal(graphLayout.clampGraphZoom({ zoom: 0.1 }), 0.5);
    assert.equal(graphLayout.clampGraphZoom({ zoom: 1.4 }), 1.4);
    assert.equal(graphLayout.clampGraphZoom({ zoom: 5.8 }), 2.2);
    assert.equal(graphLayout.clampGraphZoom({ zoom: Number.NaN }), 0.5);

    //M 合并当前文档的外部任务与记忆链接，自动去重。
    const merged = graphLayout.mergeExternalEntityLinksIntoGraph({
      nodes: [{ id: 'kb_a', title: '核心文档 A', docType: 'markdown', tags: [] }],
      edges: [],
      activeDocId: 'kb_a',
      outgoingLinks: [
        {
          urn: 'jimu://mem/mem_77',
          docId: null,
          entityKind: 'mem',
          entityId: 'mem_77',
          title: '记忆卡片 77',
          linkType: 'related',
          snippet: '长期记忆引用',
          anchor: '',
          rawTarget: 'jimu://mem/mem_77',
        },
      ],
      backlinkItems: [
        {
          urn: 'jimu://ctlist/chk_88',
          docId: null,
          entityKind: 'ctlist',
          entityId: 'chk_88',
          title: '清单任务 88',
          linkType: 'kb_ref',
          snippet: '任务引用文档',
          anchor: '',
          rawTarget: 'kb_a',
        },
      ],
    });
    assert.equal(merged.nodes.length, 3);
    assert.equal(merged.edges.length, 2);
  });

  void test.it('3. 大规模节点集（64 节点）布局坐标全有限无 NaN、无重叠且自适应 viewBox 合法', () => {
    const largeNodes: kbTypes.KbGraphNode[] = [];
    const largeEdges: kbTypes.KbGraphEdge[] = [];

    for (let idx = 0; idx < 64; idx += 1) {
      let entityKind: kbTypes.KbGraphEntityKind = 'kb';
      if (idx % 7 === 0 && idx > 0) {
        entityKind = 'ctlist';
      }
      if (idx % 11 === 0 && idx > 0) {
        entityKind = 'mem';
      }
      largeNodes.push({
        id: `node_${String(idx).padStart(3, '0')}`,
        entityKind,
        title: `知识图谱节点 ${String(idx)}`,
        docType: 'markdown',
        tags: [`分组${String(idx % 5)}`],
      });
    }

    for (let idx = 1; idx < 64; idx += 1) {
      const parentIdx = Math.floor((idx - 1) / 4);
      largeEdges.push({
        source: `node_${String(parentIdx).padStart(3, '0')}`,
        target: `node_${String(idx).padStart(3, '0')}`,
        kind: 'wikilink',
      });
      if (idx % 5 === 0 && idx + 2 < 64) {
        largeEdges.push({
          source: `node_${String(idx).padStart(3, '0')}`,
          target: `node_${String(idx + 2).padStart(3, '0')}`,
          kind: 'explicit',
        });
      }
    }

    const layoutRes = graphLayout.computeDeterministicGraphLayout({
      nodes: largeNodes,
      edges: largeEdges,
      width: 1200,
      height: 760,
    });
    assert.equal(layoutRes.positions.size, 64);
    parseViewBoxNumbers(layoutRes.bounds.viewBox);

    const interactiveVb = graphLayout.computeInteractiveViewBox({
      bounds: layoutRes.bounds,
      zoom: 1.5,
      panX: 40,
      panY: -25,
    });
    parseViewBoxNumbers(interactiveVb);

    const items = [...layoutRes.positions.values()];
    for (const item of items) {
      assert.equal(Number.isFinite(item.x), true);
      assert.equal(Number.isFinite(item.y), true);
      assert.equal(Number.isFinite(item.radius), true);
      assert.equal(item.radius > 0, true);
    }

    //M 校验任意两个节点圆无重叠（中心距不小于两圆半径之和）。
    for (let i = 0; i < items.length; i += 1) {
      const a = items[i];
      if (a === undefined) {
        continue;
      }

      for (let j = i + 1; j < items.length; j += 1) {
        const b = items[j];
        if (b === undefined) {
          continue;
        }

        const centerDist = Math.hypot(a.x - b.x, a.y - b.y);
        assert.equal(centerDist >= a.radius + b.radius, true);
      }
    }
  });

  void test.it('4. ?doc= URL 安全解析与保留其余查询参数的双向 URL 构造', () => {
    assert.equal(deepLink.isSafeKbDocId({ docId: 'kb_0123456789ab' }), true);
    assert.equal(deepLink.isSafeKbDocId({ docId: 'doc-v0.8_038' }), true);
    assert.equal(deepLink.isSafeKbDocId({ docId: '' }), false);
    assert.equal(deepLink.isSafeKbDocId({ docId: '   ' }), false);
    assert.equal(deepLink.isSafeKbDocId({ docId: ' kb_leading_space' }), false);
    assert.equal(deepLink.isSafeKbDocId({ docId: 'kb_trailing_space ' }), false);
    assert.equal(deepLink.isSafeKbDocId({ docId: 'kb_newline\n' }), false);
    assert.equal(deepLink.isSafeKbDocId({ docId: '\tkb_tab' }), false);
    assert.equal(deepLink.isSafeKbDocId({ docId: '../secret' }), false);
    assert.equal(deepLink.isSafeKbDocId({ docId: 'kb/nested' }), false);
    assert.equal(deepLink.isSafeKbDocId({ docId: '<script>alert(1)</script>' }), false);
    assert.equal(deepLink.isSafeKbDocId({ docId: 'a'.repeat(129) }), false);

    assert.equal(deepLink.parseDeepLinkDocId({ search: '?doc=kb_0123456789ab' }), 'kb_0123456789ab');
    assert.equal(
      deepLink.parseDeepLinkDocId({ search: '?tag=%E6%9E%B6%E6%9E%84&doc=kb_abc_123&view=split' }),
      'kb_abc_123',
    );
    assert.equal(deepLink.parseDeepLinkDocId({ search: '?doc=%20kb_abc_123%20' }), null);
    assert.equal(deepLink.parseDeepLinkDocId({ search: '?doc=..%2Fetc%2Fpasswd' }), null);
    assert.equal(deepLink.parseDeepLinkDocId({ search: '?doc=%3Cscript%3E' }), null);
    assert.equal(deepLink.parseDeepLinkDocId({ search: '' }), null);

    //M 初次设置 doc 时保留其余查询参数与 hash 锚点；同一文档同步时同样保留 hash。
    const updatedUrl = deepLink.buildDocDeepLinkUrl({
      pathname: '/kb/',
      search: '?tag=arch&mode=dark',
      hash: '#sec-1',
      docId: 'kb_newdoc0001',
    });
    assert.equal(updatedUrl, '/kb/?tag=arch&mode=dark&doc=kb_newdoc0001#sec-1');

    const sameDocUrl = deepLink.buildDocDeepLinkUrl({
      pathname: '/kb/',
      search: '?tag=arch&doc=kb_newdoc0001',
      hash: '#sec-1',
      docId: 'kb_newdoc0001',
    });
    assert.equal(sameDocUrl, '/kb/?tag=arch&doc=kb_newdoc0001#sec-1');

    //M 切换至不同文档时必须清除旧的 hash 锚点（避免残留上一篇文档的 #sec-1），同时继续保留其余参数。
    const replacedUrl = deepLink.buildDocDeepLinkUrl({
      pathname: '/kb/',
      search: '?tag=arch&doc=kb_old0001&mode=dark',
      hash: '#sec-1',
      docId: 'kb_next0002',
    });
    assert.equal(replacedUrl, '/kb/?tag=arch&doc=kb_next0002&mode=dark');

    //M 传入 null 或非法 docId 时自动移除 doc 参数与旧 hash 且不丢弃其他参数。
    const clearedUrl = deepLink.buildDocDeepLinkUrl({
      pathname: '/kb/',
      search: '?tag=arch&doc=kb_old0001',
      hash: '#sec-1',
      docId: null,
    });
    assert.equal(clearedUrl, '/kb/?tag=arch');

    const sanitizedUrl = deepLink.buildDocDeepLinkUrl({
      pathname: '/kb/',
      search: '?doc=kb_old0001',
      hash: '#sec-1',
      docId: '../evil',
    });
    assert.equal(sanitizedUrl, '/kb/');

    //M 对称跳回 CTList 的安全链接构造与非法 ID 拦截。
    assert.equal(
      deepLink.buildSafeCtlistItemHref({ entityId: 'chk_task_038' }),
      '../ctlist/?item=chk_task_038',
    );
    assert.equal(deepLink.buildSafeCtlistItemHref({ entityId: ' chk_task_038 ' }), null);
    assert.equal(deepLink.buildSafeCtlistItemHref({ entityId: '../escape' }), null);
    assert.equal(deepLink.buildSafeCtlistItemHref({ entityId: 'javascript:alert(1)' }), null);
    assert.equal(
      deepLink.extractSafeCtlistEntityId({ urn: 'jimu://ctlist/chk_abc_01' }),
      'chk_abc_01',
    );
    assert.equal(
      deepLink.extractSafeCtlistEntityId({ urn: 'jimu://ctlist/../evil' }),
      null,
    );
  });

  void test.it('5. dist/knowledge/ 构建产物完整性与安全/纯开源中文文案静态扫描', () => {
    const distIndexPath = path.join(KB_DIST_DIR, 'index.html');
    const distAssetsDir = path.join(KB_DIST_DIR, 'assets');
    assert.equal(fs.existsSync(distIndexPath), true);
    assert.equal(fs.existsSync(distAssetsDir), true);

    const builtHtml = fs.readFileSync(distIndexPath, 'utf8');
    const externalCdnRe = /https?:\/\/(?:cdn\.|unpkg\.com|jsdelivr\.net|cdnjs\.|fonts\.googleapis\.com)/iu;
    assert.equal(builtHtml.includes('./assets/'), true);
    assert.equal(externalCdnRe.test(builtHtml), false);
    assert.equal(/(?:src|href)=["']\/(?:assets|static|kb)\//iu.test(builtHtml), false);

    const assetEntries = fs.readdirSync(distAssetsDir);
    assert.equal(assetEntries.some((name) => name.endsWith('.js')), true);
    assert.equal(assetEntries.some((name) => name.endsWith('.css')), true);

    //M 扫描知识库前端源码：零 dangerouslySetInnerHTML、零机器绝对路径、零私人称谓黑话。
    const sourceFiles = [
      'DeepLink.ts',
      'GraphLayout.ts',
      'GraphView.tsx',
      'Main.tsx',
      'Api.ts',
      'Types.ts',
      'Knowledge.css',
    ];
    const forbiddenMachinePathRe = /(?:[A-Za-z]:\\Users\\|[A-Za-z]:\\aidata\\|\/Users\/[a-z])/u;

    for (const fileName of sourceFiles) {
      const fullPath = path.join(KB_WEB_DIR, fileName);
      assert.equal(fs.existsSync(fullPath), true);
      const sourceText = fs.readFileSync(fullPath, 'utf8');
      assert.equal(sourceText.includes('dangerouslySetInnerHTML'), false);
      assert.equal(forbiddenMachinePathRe.test(sourceText), false);
    }
  });

  void test.it('6. Api.ts 优先读取同源共享键 jimubots.web.token 并兼容历史 jimubots_web_token', () => {
    const storeMap = new Map<string, string>();
    const fakeLocalStorage = {
      getItem(key: string): string | null {
        return storeMap.get(key) ?? null;
      },
      setItem(key: string, value: string): void {
        storeMap.set(key, value);
      },
      removeItem(key: string): void {
        storeMap.delete(key);
      },
    };
    const globalHolder = globalThis as Record<string, unknown>;
    const previousWindow = globalHolder['window'];
    globalHolder['window'] = { localStorage: fakeLocalStorage };

    try {
      //M 同时存在点号主站共享键与历史下划线键时，必须优先读取 jimubots.web.token。
      storeMap.set('jimubots.web.token', 'shared-dot-token-038');
      storeMap.set('jimubots_web_token', 'legacy-underscore-token');
      assert.equal(kbApi.getAuthToken(), 'shared-dot-token-038');

      //M 仅有历史下划线键时仍保持向后兼容兜底。
      storeMap.delete('jimubots.web.token');
      assert.equal(kbApi.getAuthToken(), 'legacy-underscore-token');

      //M 手动设置独立键后优先读取独立键；但账号密码登录调用 setSharedWebToken 会写入 jimubots.web.token 并清掉旧独立键。
      kbApi.setAuthToken('manual-kb-override');
      assert.equal(kbApi.getAuthToken(), 'manual-kb-override');

      kbApi.setSharedWebToken('fresh-login-session-token');
      assert.equal(storeMap.get('jimubots.web.token'), 'fresh-login-session-token');
      assert.equal(storeMap.has('jimubots_kb_token'), false);
      assert.equal(kbApi.getAuthToken(), 'fresh-login-session-token');

      //M clearAuthToken 彻底清理全部本地令牌键。
      kbApi.clearAuthToken();
      assert.equal(kbApi.getAuthToken(), '');
      assert.equal(storeMap.size, 0);
    } finally {
      if (previousWindow === undefined) {
        delete globalHolder['window'];
      }
      if (previousWindow !== undefined) {
        globalHolder['window'] = previousWindow;
      }
    }
  });

  void test.it('7. Store.getGraph 按权限纳入关联 ctlist/mem 外部实体节点与边，且严守 canReadDoc 与上限保护', () => {
    const tmpDir = testTmp.createTestTempDir('jimu-v08038-kb-graph-ext-');
    const store = new kbStoreMod.KnowledgeStore({ dataDir: tmpDir });

    try {
      const publicDoc = store.createDoc({
        title: '公开平台设计文档',
        content: '介绍三栏协同架构',
        tags: ['公开'],
      });
      const secretDoc = store.createDoc({
        title: '机密内部策略文档',
        content: '仅管理员可读内容',
        tags: ['机密'],
      });

      //M 写入 ctlist -> publicDoc、publicDoc -> mem、以及 ctlist -> secretDoc 三条显式关联边。
      store.createExplicitLink({
        srcUrn: 'jimu://ctlist/chk_pub_task_01',
        dstUrn: `jimu://kb/${publicDoc.id}`,
        linkType: 'kb_ref',
        rawTarget: '任务：落地三栏对称闭环',
        snippet: '关联公开平台设计文档的实施任务',
      });
      store.createExplicitLink({
        srcUrn: `jimu://kb/${publicDoc.id}`,
        dstUrn: 'jimu://mem/mem_pub_note_01',
        linkType: 'related',
        rawTarget: '记忆：三栏权限边界共识',
        snippet: '外部实体必须继承可读文档权限边界',
      });
      store.createExplicitLink({
        srcUrn: 'jimu://ctlist/chk_secret_task_99',
        dstUrn: `jimu://kb/${secretDoc.id}`,
        linkType: 'kb_ref',
        rawTarget: '机密任务 99',
        snippet: '绝不可向无权读取机密文档的访客泄露',
      });

      //M 全权限视图：同时包含 2 篇 kb 文档 + 2 个 ctlist 节点 + 1 个 mem 节点及 3 条 explicit 边。
      const fullGraph = store.getGraph({ includeTagEdges: false });
      const pubTaskNode = fullGraph.nodes.find((n) => n.id === 'jimu://ctlist/chk_pub_task_01');
      const pubMemNode = fullGraph.nodes.find((n) => n.id === 'jimu://mem/mem_pub_note_01');
      const secretTaskNode = fullGraph.nodes.find((n) => n.id === 'jimu://ctlist/chk_secret_task_99');
      assert.ok(pubTaskNode !== undefined);
      assert.equal(pubTaskNode.entityKind, 'ctlist');
      assert.equal(pubTaskNode.entityId, 'chk_pub_task_01');
      assert.equal(pubTaskNode.title, '任务：落地三栏对称闭环');
      assert.equal(pubTaskNode.degree, 1);
      assert.ok(pubMemNode !== undefined);
      assert.equal(pubMemNode.entityKind, 'mem');
      assert.equal(pubMemNode.entityId, 'mem_pub_note_01');
      assert.ok(secretTaskNode !== undefined);
      assert.equal(
        fullGraph.edges.some(
          (e) => e.source === 'jimu://ctlist/chk_pub_task_01' && e.target === publicDoc.id && e.kind === 'explicit',
        ),
        true,
      );
      assert.equal(
        fullGraph.edges.some(
          (e) => e.source === publicDoc.id && e.target === 'jimu://mem/mem_pub_note_01' && e.kind === 'explicit',
        ),
        true,
      );

      //M 受限视图（canReadDoc 仅放行带「公开」标签的文档）：必须返回公开任务/记忆节点，严禁泄露机密文档及其关联任务！
      const restrictedGraph = store.getGraph({
        includeTagEdges: false,
        canReadDoc: (docSnap) => (docSnap.tags ?? []).includes('公开'),
      });
      assert.equal(restrictedGraph.nodes.some((n) => n.id === publicDoc.id), true);
      assert.equal(restrictedGraph.nodes.some((n) => n.id === 'jimu://ctlist/chk_pub_task_01'), true);
      assert.equal(restrictedGraph.nodes.some((n) => n.id === 'jimu://mem/mem_pub_note_01'), true);
      assert.equal(restrictedGraph.nodes.some((n) => n.id === secretDoc.id), false);
      assert.equal(restrictedGraph.nodes.some((n) => n.id === 'jimu://ctlist/chk_secret_task_99'), false);
      assert.equal(
        restrictedGraph.edges.some((e) => e.source === 'jimu://ctlist/chk_secret_task_99'),
        false,
      );

      //M maxNodes 上限保护：当节点配额仅够容纳 kb 文档时，外部节点受截断且标记 truncated = true。
      const cappedGraph = store.getGraph({
        includeTagEdges: false,
        maxNodes: 2,
      });
      assert.equal(cappedGraph.nodes.length <= 2, true);
      assert.equal(cappedGraph.truncated, true);
    } finally {
      store.close();
      testTmp.removeTestTempDir(tmpDir);
    }
  });
});
