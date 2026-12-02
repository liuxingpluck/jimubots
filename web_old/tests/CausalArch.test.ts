/**
 * JimuBots 因果运转链互动架构图谱自动化单元测试（v0.8.042 即梦全屏画布 + 8 插件深层蓝图 + 防碰撞路由）：
 * - 验证 4 条端到端因果主线（含主线 3 红色闭环环形线）与真实 src/ 源码路径映射；
 * - 验证主线筛选高亮与其余未涉及节点/连线淡出（opacity: 0.16）及 animated: true 激活；
 * - 验证 v0.8.042 全量 8 大插件分区源码蓝图（重点验证 feishu 与 core 超深覆盖与磁盘文件真实存在）；
 * - 验证需求备忘 CRUD、精准改造指令编译、跨区连线汇总、运行时状态变量聚合与边标签零遮挡碰撞几何校验；
 * - 验证前端四文件（CausalArchZones.ts / CausalArchData.ts / CausalArchView.tsx / CausalArch.css）零内部黑话。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as causalData from '../CausalArchData.ts';
import * as walkthrough from '../CausalArchWalkthrough.ts';
import type * as types from '../Types.ts';

/** 前端源码目录（相对当前测试文件定位，严禁硬编码绝对路径）。 */
const WEB_DIR = path.resolve(import.meta.dirname, '..');

/** 仓库根目录（用于核验引用的 src/ 源码路径真实存在）。 */
const REPO_ROOT = path.resolve(WEB_DIR, '..');

/**
 * 组装开源文案防黑话检查禁用词正则列表（避免源码自身硬编码敏感字面量）。
 * @returns 待检测的禁用词正则集合。
 */
function getForbiddenJargonPatterns(): readonly RegExp[] {
  const words = [
    '\u8001\u677f',
    '\u670b\u53cb\u8d26\u53f7',
    '\u8427\u4f55',
    '\u97e9\u4fe1',
    '\u5468\u5c0f\u7075',
    '\u54c8\u57fa\u7c73',
    '\u56db\u4ef6\u5957',
    '\u7ea2\u519b',
  ];
  const patterns = words.map((word) => new RegExp(word, 'u'));
  patterns.push(/SEC-0[1-9]/u);
  return patterns;
}

void test.describe('CausalArchData 因果图谱数据模型与高亮算法', () => {
  void test.it('包含至少 4 条端到端因果主线，且主线 3 为红色闭环环形线', () => {
    assert.equal(causalData.CAUSAL_CHAINS.length >= 4, true);

    const chainIds = new Set(causalData.CAUSAL_CHAINS.map((chain) => chain.id));
    assert.equal(chainIds.has('boot'), true);
    assert.equal(chainIds.has('channel'), true);
    assert.equal(chainIds.has('patrol'), true);
    assert.equal(chainIds.has('trace'), true);

    const patrolSpec = causalData.getChainSpec('patrol');
    assert.equal(patrolSpec.isLoop, true);
    assert.equal(patrolSpec.color, '#ef4444');

    const loopEdges = causalData.CAUSAL_ARCH_EDGES.filter((edge) => edge.isLoopEdge === true);
    assert.equal(loopEdges.length, 1);

    const patrolLoop = loopEdges[0];
    assert.equal(patrolLoop?.chainId, 'patrol');
    assert.equal(patrolLoop?.source, 'patrol-event-decision');
    assert.equal(patrolLoop?.target, 'patrol-timer');
  });

  void test.it('所有节点引用的 src/ 与 web/ 源码路径均真实存在', () => {
    for (const node of causalData.CAUSAL_ARCH_NODES) {
      const absTarget = path.resolve(REPO_ROOT, node.filePath);
      assert.equal(fs.existsSync(absTarget), true, `缺失节点引用源码路径: ${node.filePath}`);
    }
  });

  void test.it('三类视觉图形节点（variable / function / event）映射完备且可分辨', () => {
    const varMeta = causalData.getNodeKindMeta('variable');
    const fnMeta = causalData.getNodeKindMeta('function');
    const eventMeta = causalData.getNodeKindMeta('event');

    assert.equal(varMeta.shapeKind, 'double-rounded-rect');
    assert.equal(fnMeta.shapeKind, 'left-accent-card');
    assert.equal(eventMeta.shapeKind, 'diamond-badge');

    const kindCounts: Record<causalData.CausalNodeKind, number> = {
      variable: 0,
      function: 0,
      event: 0,
    };
    for (const node of causalData.CAUSAL_ARCH_NODES) {
      kindCounts[node.kind] += 1;
    }
    assert.equal(kindCounts.variable >= 4, true);
    assert.equal(kindCounts.function >= 8, true);
    assert.equal(kindCounts.event >= 4, true);
  });

  void test.it('选中单条因果主线时，未涉及节点与连线淡出为 opacity: 0.16 且命中边启用 animated: true', () => {
    const highlight = causalData.computeCausalHighlightState({
      activeChainId: 'patrol',
    });
    const elements = causalData.buildReactFlowElements({ highlight });

    const patrolNodeCount = causalData.CAUSAL_ARCH_NODES.filter((item) =>
      item.chainIds.includes('patrol'),
    ).length;
    assert.equal(highlight.highlightedNodeIds.size, patrolNodeCount);
    assert.equal(highlight.dimmedNodeIds.size, causalData.CAUSAL_ARCH_NODES.length - patrolNodeCount);

    for (const flowNode of elements.nodes) {
      const expectedHighlighted = flowNode.data.archNode.chainIds.includes('patrol');
      if (expectedHighlighted) {
        assert.equal(flowNode.data.dimmed, false);
        assert.equal(flowNode.data.opacity, 1);
        continue;
      }
      assert.equal(flowNode.data.dimmed, true);
      assert.equal(flowNode.data.opacity, 0.16);
    }

    for (const flowEdge of elements.edges) {
      const isPatrolInternal = flowEdge.data?.archEdge.chainId === 'patrol' && !flowEdge.data.isCrossChain;
      if (isPatrolInternal) {
        assert.equal(flowEdge.animated, true);
        assert.equal(flowEdge.data?.dimmed, false);
        assert.equal(flowEdge.data?.opacity, 1);
        continue;
      }
      assert.equal(flowEdge.animated, false);
      assert.equal(flowEdge.data?.dimmed, true);
      assert.equal(flowEdge.data?.opacity, 0.16);
    }
  });

  void test.it('A→B 因果计算可精确返回上下游关联并在孤立聚焦态淡出无关节点', () => {
    const relations = causalData.getNodeCausalRelations('msg-event-inbound');
    assert.equal(
      relations.upstream.some((item) => item.node.id === 'msg-ingress'),
      true,
    );
    assert.equal(
      relations.downstream.some((item) => item.node.id === 'msg-route-relay'),
      true,
    );

    const lineageHighlight = causalData.computeCausalHighlightState({
      activeChainId: causalData.ALL_CHAINS_ID,
      focusedNodeId: 'boot-event-ready',
      isolateNodeLineage: true,
    });

    assert.equal(lineageHighlight.upstreamNodeIds.has('boot-cli-argv'), true);
    assert.equal(lineageHighlight.upstreamNodeIds.has('boot-load-plugins'), true);
    assert.equal(lineageHighlight.downstreamNodeIds.has('boot-http-bots'), true);
    assert.equal(lineageHighlight.downstreamNodeIds.has('msg-bots-model'), true);
    assert.equal(lineageHighlight.dimmedNodeIds.has('msg-ingress'), true);
    assert.equal(lineageHighlight.nodeOpacityById.get('msg-ingress'), 0.16);
    assert.equal(lineageHighlight.animatedEdgeIds.has('edge-boot-4'), true);
  });

  void test.it('节点搜索匹配源码路径、函数签名与标题', () => {
    const bySymbol = causalData.searchCausalNodes('findDuePatrolCandidates');
    assert.equal(bySymbol.length, 1);
    assert.equal(bySymbol[0]?.id, 'patrol-scan-pool');

    const byFile = causalData.searchCausalNodes('Checks.ts');
    assert.equal(byFile.length >= 2, true);

    assert.equal(causalData.searchCausalNodes('   ').length, 0);
  });

  void test.it('8 大插件与核心分区互不重叠，全部节点落入所属分区且具备大白话中文主标与 ER 结构', () => {
    assert.equal(causalData.ARCH_ZONES.length, 8);
    const zoneIds = new Set(causalData.ARCH_ZONES.map((z) => z.id));
    for (const expectedId of [
      'core',
      'feishu',
      'agent-core',
      'collab',
      'ctlist',
      'memory-kb',
      'runtime-tools',
      'trace-web',
    ] as const) {
      assert.equal(zoneIds.has(expectedId), true, `缺失插件分区: ${expectedId}`);
    }

    //M 校验 8 个分区大区容器两两互不重叠。
    for (let i = 0; i < causalData.ARCH_ZONES.length; i += 1) {
      const a = causalData.ARCH_ZONES[i]!.bounds;
      for (let j = i + 1; j < causalData.ARCH_ZONES.length; j += 1) {
        const b = causalData.ARCH_ZONES[j]!.bounds;
        const overlapX = a.x < b.x + b.width && a.x + a.width > b.x;
        const overlapY = a.y < b.y + b.height && a.y + a.height > b.y;
        assert.equal(
          overlapX && overlapY,
          false,
          `分区容器发生重叠: ${causalData.ARCH_ZONES[i]!.id} 与 ${causalData.ARCH_ZONES[j]!.id}`,
        );
      }
    }

    //M 校验 4 条主线均已采用大白话中文主标。
    const chainNames = causalData.CAUSAL_CHAINS.map((c) => c.name);
    assert.equal(chainNames.includes('1. 启动与装配'), true);
    assert.equal(chainNames.includes('2. 消息收发流'), true);
    assert.equal(chainNames.includes('3. 定时巡检与任务自动派单'), true);
    assert.equal(chainNames.includes('4. 实时日志追踪与网页直播推送'), true);

    //M 校验每个节点归属有效分区、位于分区边界内、具备中文主标且 ER 变量节点具备结构化字段。
    for (const node of causalData.CAUSAL_ARCH_NODES) {
      assert.equal(zoneIds.has(node.zoneId), true, `节点 ${node.id} 分区无效`);
      const zone = causalData.getZoneSpec(node.zoneId);
      assert.equal(
        node.position.x >= zone.bounds.x && node.position.x <= zone.bounds.x + zone.bounds.width,
        true,
        `节点 ${node.id} X 坐标超出所属分区 ${zone.id}`,
      );
      assert.equal(
        node.position.y >= zone.bounds.y && node.position.y <= zone.bounds.y + zone.bounds.height,
        true,
        `节点 ${node.id} Y 坐标超出所属分区 ${zone.id}`,
      );
      assert.equal(/[\u4e00-\u9fff]/u.test(node.title), true, `节点 ${node.id} 主标应包含大白话中文: ${node.title}`);
      if (node.kind === 'variable') {
        assert.equal(node.structuredFields.length >= 3, true, `ER 表节点 ${node.id} 至少应有 3 行字段`);
      }
    }

    //M 校验真实运行回放高亮与 nodeValues 投影及分区 zoneNodes 投影。
    const sampleSnapshot = {
      id: 'boot_demo_1',
      chainId: 'boot' as const,
      label: '启动 #1',
      summary: '6 节点命中',
      timestamp: Date.now(),
      hitNodeIds: ['boot-cli-argv', 'boot-parse-cli', 'boot-runtime-config'],
      hitEdgeIds: ['edge-boot-1', 'edge-boot-2'],
      nodeValues: {
        'boot-runtime-config': {
          hit: true,
          hitCount: 1,
          status: 'frozen',
          fields: { server: '127.0.0.1:30186', plugins: '8 个插件' },
        },
      },
    };
    const replayHighlight = causalData.computeCausalHighlightState({
      activeChainId: causalData.ALL_CHAINS_ID,
      activeSnapshot: sampleSnapshot,
    });
    const replayElements = causalData.buildReactFlowElements({
      highlight: replayHighlight,
      activeSnapshot: sampleSnapshot,
    });
    assert.equal(replayElements.zoneNodes.length, 8);
    const cfgFlowNode = replayElements.nodes.find((n) => n.id === 'boot-runtime-config');
    assert.equal(cfgFlowNode?.data.isLiveHit, true);
    assert.equal(cfgFlowNode?.data.liveValue?.fields.server, '127.0.0.1:30186');
    const edge1 = replayElements.edges.find((e) => e.id === 'edge-boot-1');
    assert.equal(edge1?.animated, true);
    assert.equal(edge1?.data?.isLiveHit, true);
  });
});

void test.describe('v0.8.042 全量插件源码蓝图、需求工作区与连线标签零碰撞校验', () => {
  void test.it('全部 8 大分区源码蓝图声明真实存在，且 feishu 与 core 具备超深函数/表/类型覆盖', () => {
    for (const zone of causalData.ARCH_ZONES) {
      const bp = causalData.getZoneBlueprint(zone.id);
      assert.equal(bp.entryFiles.length >= 2, true, `分区 ${zone.id} 入口文件清单过少`);
      assert.equal(bp.functions.length >= 6, true, `分区 ${zone.id} 函数清单过少`);
      assert.equal(bp.tables.length >= 2, true, `分区 ${zone.id} 数据表/存储过少`);
      assert.equal(bp.types.length >= 3, true, `分区 ${zone.id} 核心类型过少`);
      assert.equal(bp.runtimeStateKeys.length >= 2, true, `分区 ${zone.id} 状态变量过少`);

      for (const relFile of bp.entryFiles) {
        assert.equal(
          fs.existsSync(path.resolve(REPO_ROOT, relFile)),
          true,
          `分区 ${zone.id} entryFiles 路径不存在: ${relFile}`,
        );
      }
      for (const fnItem of bp.functions) {
        assert.equal(
          fs.existsSync(path.resolve(REPO_ROOT, fnItem.filePath)),
          true,
          `分区 ${zone.id} 函数 ${fnItem.name} 文件不存在: ${fnItem.filePath}`,
        );
        if (fnItem.linkedNodeId !== undefined) {
          assert.notEqual(
            causalData.getNodeById(fnItem.linkedNodeId),
            undefined,
            `分区 ${zone.id} 函数关联画布节点不存在: ${fnItem.linkedNodeId}`,
          );
        }
      }
      for (const tp of bp.types) {
        assert.equal(
          fs.existsSync(path.resolve(REPO_ROOT, tp.filePath)),
          true,
          `分区 ${zone.id} 类型 ${tp.name} 文件不存在: ${tp.filePath}`,
        );
      }
    }

    const coreBp = causalData.getZoneBlueprint('core');
    assert.equal(coreBp.functions.length >= 24, true, 'core 分区应覆盖 >=24 个核心函数/方法');
    assert.equal(coreBp.tables.length >= 6, true, 'core 分区应覆盖 >=6 个 SQLite/配置存储');
    assert.equal(coreBp.types.length >= 12, true, 'core 分区应覆盖 >=12 个核心 TS 类型');
    assert.equal(coreBp.runtimeStateKeys.length >= 6, true, 'core 分区应覆盖 >=6 个状态变量');

    const feishuBp = causalData.getZoneBlueprint('feishu');
    assert.equal(feishuBp.functions.length >= 24, true, 'feishu 分区应覆盖 >=24 个方法与辅助函数');
    assert.equal(feishuBp.tables.length >= 6, true, 'feishu 分区应覆盖 >=6 个存储/去重缓存/配置');
    assert.equal(feishuBp.types.length >= 12, true, 'feishu 分区应覆盖 >=12 个核心 TS 接口');
    assert.equal(feishuBp.runtimeStateKeys.length >= 6, true, 'feishu 分区应覆盖 >=6 个运行态状态集合');
  });

  void test.it('跨插件连线汇总、运行时变量聚合与需求增删改及指令编译全通', () => {
    const feishuConns = causalData.getZoneConnections('feishu');
    assert.equal(feishuConns.outgoing.some((c) => c.targetNode.zoneId === 'collab'), true);
    assert.equal(feishuConns.incoming.some((c) => c.sourceNode.zoneId === 'agent-core'), true);
    assert.equal(feishuConns.internal.length, 2);

    const runtimeSummary = causalData.getZoneRuntimeSummary({
      zoneId: 'feishu',
      activeSnapshot: {
        id: 'msg_test_1',
        chainId: 'channel',
        label: '消息 #1',
        summary: 'ok',
        timestamp: 1000,
        hitNodeIds: ['msg-ingress'],
        hitEdgeIds: ['edge-channel-1'],
        nodeValues: {
          'msg-ingress': {
            hit: true,
            hitCount: 1,
            fields: { appId: 'cli_demo', chatType: 'group' },
          },
        },
      },
    });
    assert.equal(runtimeSummary.liveNodeEntries.length, 1);
    assert.equal(runtimeSummary.liveNodeEntries[0]?.fields.appId, 'cli_demo');
    assert.equal(runtimeSummary.jsonPayloadText.includes('seenMessageIds'), true);

    const memStoreMap = new Map<string, string>();
    const memStorage: causalData.ArchRequirementStorageLike = {
      getItem: (k) => memStoreMap.get(k) ?? null,
      setItem: (k, v) => {
        memStoreMap.set(k, v);
      },
    };

    let notes = causalData.loadArchRequirements(memStorage);
    assert.equal(notes.length, 0);

    notes = causalData.addArchRequirementNote({
      notes,
      targetType: 'zone',
      targetId: 'feishu',
      zoneId: 'feishu',
      kind: 'new_feature',
      content: '支持飞书交互卡片二次回调签名核验',
      nowMs: 100,
    });
    assert.equal(notes.length, 1);
    const createdId = notes[0]!.id;

    notes = causalData.updateArchRequirementNote({
      notes,
      id: createdId,
      content: '支持飞书卡片回调签名校验并增加开关配置',
      kind: 'schema_field',
      nowMs: 200,
    });
    assert.equal(notes[0]?.kind, 'schema_field');
    assert.equal(causalData.getPendingRequirementCountByZone(notes).get('feishu'), 1);

    causalData.saveArchRequirements({ notes, storage: memStorage });
    const reloaded = causalData.loadArchRequirements(memStorage);
    assert.equal(reloaded.length, 1);
    assert.equal(reloaded[0]?.content.includes('开关配置'), true);

    const feishuZone = causalData.getZoneSpec('feishu');
    const compiled = causalData.compileArchRequirementPrompt({
      targetType: 'zone',
      zoneId: 'feishu',
      zoneTitle: feishuZone.title,
      zoneDirPath: feishuZone.dirPath,
      notes: reloaded,
    });
    assert.equal(compiled.promptText.includes('src/plugins/feishu/index.ts'), true);
    assert.equal(compiled.promptText.includes('chat-sessions.json'), true);
    assert.equal(compiled.promptText.includes('支持飞书卡片回调签名校验并增加开关配置'), true);

    const taskPayload = causalData.buildRequirementDispatchTaskInput({
      compiled,
      targetType: 'zone',
      targetId: 'feishu',
      zoneId: 'feishu',
      zoneTitle: feishuZone.title,
    });
    assert.equal(taskPayload.executor, 'bot');
    assert.equal(taskPayload.tags?.includes('feishu'), true);

    notes = causalData.toggleArchRequirementDone({ notes, id: createdId, nowMs: 300 });
    assert.equal(causalData.getPendingRequirementCountByZone(notes).get('feishu'), undefined);

    notes = causalData.deleteArchRequirementNote({ notes, id: createdId });
    assert.equal(notes.length, 0);
  });

  void test.it('Pillar 4：全量 27 条连线与标签几何均不重叠任何节点卡片、分区标题或其他标签', () => {
    const labelBoxes: Array<{
      readonly edgeId: string;
      readonly left: number;
      readonly right: number;
      readonly top: number;
      readonly bottom: number;
    }> = [];

    for (const edge of causalData.CAUSAL_ARCH_EDGES) {
      const ep = causalData.getApproximateEdgeEndpoints(edge);
      const geom = causalData.computeCausalEdgeGeometry({
        archEdge: edge,
        sourceX: ep.sourceX,
        sourceY: ep.sourceY,
        targetX: ep.targetX,
        targetY: ep.targetY,
      });
      assert.equal(geom.path.startsWith('M '), true, `连线 ${edge.id} SVG 路径生成失败`);

      const estWidth = Math.max(76, edge.label.length * 11 + 18);
      const estHeight = 22;
      const box = {
        edgeId: edge.id,
        left: geom.labelX - estWidth / 2,
        right: geom.labelX + estWidth / 2,
        top: geom.labelY - estHeight / 2,
        bottom: geom.labelY + estHeight / 2,
      };
      labelBoxes.push(box);

      for (const node of causalData.CAUSAL_ARCH_NODES) {
        const nodeSize = causalData.CAUSAL_NODE_RENDER_BOX[node.kind];
        const nLeft = node.position.x;
        const nRight = nLeft + nodeSize.width;
        const nTop = node.position.y;
        const nBottom = nTop + nodeSize.height;

        const hitX = box.left < nRight && box.right > nLeft;
        const hitY = box.top < nBottom && box.bottom > nTop;
        assert.equal(
          hitX && hitY,
          false,
          `连线 ${edge.id} 标签「${edge.label}」与节点 ${node.id} (${node.title}) 发生重叠！`,
        );
      }

      for (const zone of causalData.ARCH_ZONES) {
        const zLeft = zone.bounds.x + 14;
        const zRight = zLeft + 340;
        const zTop = zone.bounds.y + 10;
        const zBottom = zTop + 32;
        const hitX = box.left < zRight && box.right > zLeft;
        const hitY = box.top < zBottom && box.bottom > zTop;
        assert.equal(
          hitX && hitY,
          false,
          `连线 ${edge.id} 标签与分区 ${zone.id} 标题胶囊重叠！`,
        );
      }
    }

    for (let i = 0; i < labelBoxes.length; i += 1) {
      const a = labelBoxes[i]!;
      for (let j = i + 1; j < labelBoxes.length; j += 1) {
        const b = labelBoxes[j]!;
        const hitX = a.left < b.right && a.right > b.left;
        const hitY = a.top < b.bottom && a.bottom > b.top;
        assert.equal(
          hitX && hitY,
          false,
          `连线标签互相重叠：${a.edgeId} 与 ${b.edgeId}`,
        );
      }
    }
  });

  void test.it('v0.8.043 二级飞书全函数内部画布 + 全 8 区下钻零卡片重叠零边标签碰撞', () => {
    const feishuGraph = causalData.buildPluginInternalGraph('feishu');
    const feishuBp = causalData.getZoneBlueprint('feishu');
    assert.equal(feishuGraph.subZones.length, 5);
    assert.equal(feishuGraph.stats.functionCount, 27);
    assert.equal(feishuGraph.stats.tableCount, 6);
    assert.equal(feishuGraph.stats.typeCount, 12);
    assert.equal(feishuGraph.stats.portCount >= 4, true);

    for (const fnSpec of feishuBp.functions) {
      const matched = feishuGraph.nodes.find((n) => n.kind === 'fn' && n.symbolName === fnSpec.name);
      assert.notEqual(matched, undefined, `feishu 内部画布缺失真实函数卡片: ${fnSpec.name}`);
    }

    const flowCheck = causalData.buildInternalReactFlowElements({
      graph: feishuGraph,
      selectedNodeId: 'feishu:fn:FeishuService.handleInboundEvent',
    });
    assert.equal(flowCheck.upstreamIds.has('feishu:fn:LarkSdkTransport'), true);
    assert.equal(flowCheck.downstreamIds.has('feishu:fn:FeishuService.processChatMessageLocked'), true);

    for (const zone of causalData.ARCH_ZONES) {
      const bp = causalData.getZoneBlueprint(zone.id);
      const graph = causalData.buildPluginInternalGraph(zone.id);
      assert.equal(graph.zoneId, zone.id);
      assert.equal(
        graph.nodes.filter((n) => n.kind === 'fn').length,
        bp.functions.length,
        `分区 ${zone.id} 内部画布 FN 数量必须全覆盖蓝图`,
      );
      assert.equal(
        graph.nodes.filter((n) => n.kind === 'table').length,
        bp.tables.length,
        `分区 ${zone.id} 内部画布 TABLE 数量必须全覆盖蓝图`,
      );
      assert.equal(
        graph.nodes.filter((n) => n.kind === 'type').length,
        bp.types.length,
        `分区 ${zone.id} 内部画布 TYPE 数量必须全覆盖蓝图`,
      );

      for (let i = 0; i < graph.nodes.length; i += 1) {
        const a = graph.nodes[i]!;
        const boxA = causalData.INTERNAL_CARD_RENDER_BOX[a.kind];
        for (let j = i + 1; j < graph.nodes.length; j += 1) {
          const b = graph.nodes[j]!;
          const boxB = causalData.INTERNAL_CARD_RENDER_BOX[b.kind];
          const hitX = a.position.x < b.position.x + boxB.width && a.position.x + boxA.width > b.position.x;
          const hitY = a.position.y < b.position.y + boxB.height && a.position.y + boxA.height > b.position.y;
          assert.equal(
            hitX && hitY,
            false,
            `分区 ${zone.id} 内部卡片互相重叠: ${a.id} 与 ${b.id}`,
          );
        }
      }

      const internalLabelBoxes: Array<{
        readonly edgeId: string;
        readonly left: number;
        readonly right: number;
        readonly top: number;
        readonly bottom: number;
      }> = [];
      for (const edge of graph.edges) {
        const ep = causalData.getApproximateInternalEdgeEndpoints(graph, edge);
        const geom = causalData.computeInternalEdgeGeometry({
          edge,
          sourceX: ep.sourceX,
          sourceY: ep.sourceY,
          targetX: ep.targetX,
          targetY: ep.targetY,
        });
        assert.equal(geom.path.startsWith('M '), true, `内部连线 ${edge.id} SVG 路径生成失败`);

        const estWidth = Math.max(64, edge.label.length * 10 + 16);
        const estHeight = 20;
        const lBox = {
          edgeId: edge.id,
          left: geom.labelX - estWidth / 2,
          right: geom.labelX + estWidth / 2,
          top: geom.labelY - estHeight / 2,
          bottom: geom.labelY + estHeight / 2,
        };
        internalLabelBoxes.push(lBox);

        for (const card of graph.nodes) {
          const cardSize = causalData.INTERNAL_CARD_RENDER_BOX[card.kind];
          const hitX = lBox.left < card.position.x + cardSize.width && lBox.right > card.position.x;
          const hitY = lBox.top < card.position.y + cardSize.height && lBox.bottom > card.position.y;
          assert.equal(
            hitX && hitY,
            false,
            `分区 ${zone.id} 内部边 ${edge.id} 标签「${edge.label}」重叠卡片 ${card.id}`,
          );
        }

        for (const sz of graph.subZones) {
          const szLeft = sz.bounds.x + 14;
          const szRight = szLeft + 360;
          const szTop = sz.bounds.y + 10;
          const szBottom = szTop + 32;
          const hitX = lBox.left < szRight && lBox.right > szLeft;
          const hitY = lBox.top < szBottom && lBox.bottom > szTop;
          assert.equal(
            hitX && hitY,
            false,
            `分区 ${zone.id} 内部边 ${edge.id} 标签重叠子区标题 ${sz.id}`,
          );
        }
      }

      for (let i = 0; i < internalLabelBoxes.length; i += 1) {
        const a = internalLabelBoxes[i]!;
        for (let j = i + 1; j < internalLabelBoxes.length; j += 1) {
          const b = internalLabelBoxes[j]!;
          const hitX = a.left < b.right && a.right > b.left;
          const hitY = a.top < b.bottom && a.bottom > b.top;
          assert.equal(
            hitX && hitY,
            false,
            `分区 ${zone.id} 内部边标签互相重叠: ${a.edgeId} 与 ${b.edgeId}`,
          );
        }
      }
    }
  });
});

void test.describe('v0.8.045 分步导览、Before → After 变量追踪与 4 步界面引导', () => {
  void test.it('全部 4 条链路分步导览均匹配真实画布节点、所属分区与关键变量变化清单', () => {
    const bootSteps = walkthrough.getWalkthroughSteps('boot');
    assert.equal(bootSteps.length, 6);
    assert.deepEqual(
      bootSteps.map((s) => s.nodeId),
      [
        'boot-cli-argv',
        'boot-parse-cli',
        'boot-runtime-config',
        'boot-load-plugins',
        'boot-event-ready',
        'boot-http-bots',
      ],
    );

    const channelSteps = walkthrough.getWalkthroughSteps('channel');
    const patrolSteps = walkthrough.getWalkthroughSteps('patrol');
    const traceSteps = walkthrough.getWalkthroughSteps('trace');
    assert.equal(channelSteps.length >= 6, true);
    assert.equal(patrolSteps.length, 6);
    assert.equal(traceSteps.length, 6);

    for (const chain of causalData.CAUSAL_CHAINS) {
      const steps = walkthrough.getWalkthroughSteps(chain.id);
      assert.equal(steps.length >= 6, true, `链路 ${chain.id} 导览步数过少`);

      for (let i = 0; i < steps.length; i += 1) {
        const step = steps[i]!;
        assert.equal(step.chainId, chain.id);
        assert.equal(step.stepNumber, i + 1);
        assert.equal(step.totalSteps, steps.length);

        const node = causalData.getNodeById(step.nodeId);
        assert.notEqual(node, undefined, `导览步骤缺失节点: ${step.nodeId}`);
        assert.equal(node?.zoneId, step.zoneId, `导览步骤 ${step.nodeId} 分区标注与节点不一致`);
        assert.equal(/[\u4e00-\u9fff]/u.test(step.headline), true);
        assert.equal(step.plainExplain.length >= 12, true);
        assert.equal(step.variableChanges.length >= 1, true, `导览步骤 ${step.nodeId} 必须包含变量变化清单`);

        for (const diff of step.variableChanges) {
          assert.equal(diff.key.length > 0, true);
          assert.equal(diff.before.length > 0, true);
          assert.equal(diff.after.length > 0, true);
          assert.equal(diff.impact.length > 0, true);
        }
      }
    }

    const clampedLow = walkthrough.getWalkthroughStep({ chainId: 'boot', stepIndex: -3 });
    assert.equal(clampedLow.stepNumber, 1);
    const clampedHigh = walkthrough.getWalkthroughStep({ chainId: 'boot', stepIndex: 999 });
    assert.equal(clampedHigh.stepNumber, 6);
  });

  void test.it('实时快照水合自动叠加实测值并汇总节点全部相关变量', () => {
    const bootStep2 = walkthrough.getWalkthroughStep({ chainId: 'boot', stepIndex: 1 });
    const staticChanges = walkthrough.hydrateStepVariableChanges({ step: bootStep2 });
    assert.equal(staticChanges.every((item) => !item.isLiveMeasured), true);
    assert.equal(staticChanges[0]?.resolvedAfter, staticChanges[0]?.after);

    const mockSnapshotsResult: types.ArchSnapshotsResult = {
      available: true,
      ok: true,
      generatedAt: 3000,
      version: '0.8.045',
      recordMode: 'on_demand',
      currentBootId: 'boot_latest',
      boots: [
        {
          id: 'boot_old',
          chainId: 'boot' as const,
          label: '旧启动 #1',
          summary: 'old',
          timestamp: 1000,
          hitNodeIds: ['boot-parse-cli'],
          hitEdgeIds: [],
          nodeValues: {},
        },
        {
          id: 'boot_latest',
          chainId: 'boot' as const,
          label: '最新启动 #2',
          summary: 'latest',
          timestamp: 2500,
          hitNodeIds: ['boot-parse-cli'],
          hitEdgeIds: ['edge-boot-1'],
          nodeValues: {
            'boot-parse-cli': {
              hit: true,
              hitCount: 1,
              fields: {
                port: 30299,
                dataDirName: 'jimubotsData-live',
                configLoaded: true,
                extraBootDiagnostic: 'custom-runtime-probe',
              },
            },
          },
        },
      ],
      messages: [],
      patrols: [],
      streams: [],
    };

    const picked = walkthrough.findLatestSnapshotForChain({
      chainId: 'boot',
      snapshotsData: mockSnapshotsResult,
    });
    assert.equal(picked?.id, 'boot_latest');

    const hydrated = walkthrough.hydrateStepVariableChanges({
      step: bootStep2,
      activeSnapshot: picked,
    });
    const portDiff = hydrated.find((item) => item.liveFieldKey === 'port');
    assert.equal(portDiff?.isLiveMeasured, true);
    assert.equal(portDiff?.resolvedAfter, '30299');

    const parseNode = causalData.getNodeById('boot-parse-cli')!;
    const relatedVars = walkthrough.collectAllRelatedNodeVariables({
      node: parseNode,
      activeSnapshot: picked,
    });
    assert.equal(relatedVars.length > parseNode.structuredFields.length, true);
    const extendedVar = relatedVars.find((v) => v.name === 'extraBootDiagnostic');
    assert.equal(extendedVar?.fromLiveOnly, true);
    assert.equal(extendedVar?.liveValueText, 'custom-runtime-probe');
  });

  void test.it('4 步界面引导结构完整且持久化标记读写正常', () => {
    assert.equal(walkthrough.ARCH_ONBOARDING_STEPS.length, 4);
    assert.equal(walkthrough.ARCH_ONBOARDING_STORAGE_KEY, 'jb_arch_onboarding_seen_v1');

    const store = new Map<string, string>();
    const stubStorage: causalData.ArchRequirementStorageLike = {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, val) => {
        store.set(key, val);
      },
    };
    assert.equal(walkthrough.hasSeenArchOnboarding(stubStorage), false);
    walkthrough.markArchOnboardingSeen({ seen: true, storage: stubStorage });
    assert.equal(walkthrough.hasSeenArchOnboarding(stubStorage), true);
    walkthrough.markArchOnboardingSeen({ seen: false, storage: stubStorage });
    assert.equal(walkthrough.hasSeenArchOnboarding(stubStorage), false);
  });
});

void test.describe('CausalArch 前端产物规范与开源文案检查', () => {
  void test.it('CausalArch 全模块（含分步导览）与 CSS 零黑话', () => {
    const targetFiles = [
      'CausalArchZones.ts',
      'CausalArchInternal.ts',
      'CausalArchWalkthrough.ts',
      'CausalArchData.ts',
      'CausalArchView.tsx',
      'CausalArch.css',
    ];
    const patterns = getForbiddenJargonPatterns();

    for (const relName of targetFiles) {
      const absPath = path.join(WEB_DIR, relName);
      assert.equal(fs.existsSync(absPath), true, `缺失文件: ${relName}`);
      const content = fs.readFileSync(absPath, 'utf8');
      for (const pattern of patterns) {
        assert.equal(pattern.test(content), false, `${relName} 检测到禁用词匹配: ${String(pattern)}`);
      }
    }
  });

  void test.it('CausalArchView.tsx 与 CausalArch.css 包含 v0.8.043 双层画布、v0.8.045 分步导览与原有契约', () => {
    const viewSource = fs.readFileSync(path.join(WEB_DIR, 'CausalArchView.tsx'), 'utf8');
    const cssSource = fs.readFileSync(path.join(WEB_DIR, 'CausalArch.css'), 'utf8');
    const walkthroughSource = fs.readFileSync(path.join(WEB_DIR, 'CausalArchWalkthrough.ts'), 'utf8');

    assert.equal(
      viewSource.includes('export function CausalArchView(props: CausalArchViewProps = {}): react.ReactElement'),
      true,
    );
    assert.equal(viewSource.includes('@xyflow/react'), true);
    assert.equal(viewSource.includes('/arch'), true);
    assert.equal(viewSource.includes('focusNodeIdsRef'), true);
    assert.equal(viewSource.includes('minHeight: 460'), false);
    assert.equal(viewSource.includes('真实运行回放'), true);
    assert.equal(viewSource.includes('本次运行真实值'), true);

    assert.equal(viewSource.includes('zoomOnScroll={true}'), true);
    assert.equal(viewSource.includes('收起浮层'), true);
    assert.equal(viewSource.includes('点开详单'), true);
    assert.equal(viewSource.includes('进入内部画布'), true);
    assert.equal(viewSource.includes('返回全景总览'), true);
    assert.equal(viewSource.includes('钻入飞书插件全函数图'), true);
    assert.equal(viewSource.includes('clearStrayCanvasSelection'), true);
    assert.equal(viewSource.includes('jb-causal-inspector-selectable'), true);
    assert.equal(viewSource.includes('buildPluginInternalGraph'), true);
    assert.equal(viewSource.includes('总览与需求'), true);
    assert.equal(viewSource.includes('全部函数'), true);
    assert.equal(viewSource.includes('数据表与存储'), true);
    assert.equal(viewSource.includes('核心类型'), true);
    assert.equal(viewSource.includes('跨插件连线'), true);
    assert.equal(viewSource.includes('当前状态变量'), true);
    assert.equal(viewSource.includes('api.createTask'), true);

    assert.equal(viewSource.includes('启动路径分步导览'), true);
    assert.equal(viewSource.includes('本步关键变量变化'), true);
    assert.equal(viewSource.includes('全部相关变量'), true);
    assert.equal(viewSource.includes('界面引导'), true);
    assert.equal(walkthroughSource.includes('jb_arch_onboarding_seen_v1'), true);

    assert.equal(cssSource.includes('var(--jb-bg-surface'), true);
    assert.equal(cssSource.includes('var(--jb-accent'), true);
    assert.equal(cssSource.includes('rotate(45deg)'), true);
    assert.equal(cssSource.includes('min-height: 320px'), true);
    assert.equal(cssSource.includes('.jb-causal-zone'), true);
    assert.equal(cssSource.includes('.jb-causal-er__row'), true);
    assert.equal(cssSource.includes('.jb-causal-right-drawer'), true);
    assert.equal(cssSource.includes('.jb-causal-zoom-bar'), true);
    assert.equal(cssSource.includes('.jb-causal-float-rail'), true);
    assert.equal(cssSource.includes('user-select: none'), true);
    assert.equal(cssSource.includes('user-select: text'), true);
    assert.equal(cssSource.includes('.jb-causal-inspector-selectable'), true);
    assert.equal(cssSource.includes('.jb-causal-internal-subzone'), true);
    assert.equal(cssSource.includes('.jb-causal-internal-card'), true);
    assert.equal(cssSource.includes('.jb-causal-walkthrough-card'), true);
    assert.equal(cssSource.includes('.jb-causal-onboarding-card'), true);
    assert.equal(cssSource.includes('.jb-causal-diff-card'), true);
    assert.equal(cssSource.includes('.jb-causal-node-step-tag'), true);

    const mainSource = fs.readFileSync(path.join(WEB_DIR, 'Main.tsx'), 'utf8');
    const archMenuSource = fs.readFileSync(path.join(WEB_DIR, 'ArchNavMenu.tsx'), 'utf8');
    const combinedNavSource = `${mainSource}\n${archMenuSource}`;
    assert.equal(combinedNavSource.includes('jb-arch-flyout'), true);
    assert.equal(combinedNavSource.includes('架构画布'), true);
    assert.equal(combinedNavSource.includes('架构原理'), true);
    assert.equal(combinedNavSource.includes('积木栈'), true);
    assert.equal(mainSource.includes('jb-arch-subbar'), false);
  });
});
