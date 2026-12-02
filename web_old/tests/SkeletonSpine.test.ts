/**
 * JimuBots 独立「骨架竖图」（SkeletonSpine）自动化单元测试：
 * - 验证 SkeletonSpineGenerated.ts 与真实源码零漂移（4 个核心文件、全部函数区间、9 个事件发射行号、真实插件监听行号）；
 * - 验证每个文件大框内部函数严格按源码 startLine 自上而下升序排列（y 随 startLine 严格递增）；
 * - 验证 Main.ts 编号执行顺序箭头与所有视角（all / boot / session）下 ReactFlow 节点零重叠、边目标全有效；
 * - 验证事件聚焦高亮行为、零禁用词文案及扫描器严禁被 src/ 运行时导入的边界约束。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as scanner from '../../scripts/Gen_Skeleton_Spine.ts';
import * as generated from '../SkeletonSpineGenerated.ts';
import * as graphMod from '../SkeletonSpineGraph.ts';

/** 前端源码目录。 */
const WEB_DIR = path.resolve(import.meta.dirname, '..');

/** 仓库根目录。 */
const REPO_ROOT = path.resolve(WEB_DIR, '..');

/**
 * 判断两个矩形区域是否发生实质重叠。
 * @param leftBox 矩形 A。
 * @param rightBox 矩形 B。
 * @returns 存在重叠区域返回 true。
 */
function boxesOverlap(leftBox: graphMod.NodeBoundingBox, rightBox: graphMod.NodeBoundingBox): boolean {
  const noHorizontalOverlap =
    leftBox.x + leftBox.width <= rightBox.x || rightBox.x + rightBox.width <= leftBox.x;
  const noVerticalOverlap =
    leftBox.y + leftBox.height <= rightBox.y || rightBox.y + rightBox.height <= leftBox.y;
  return !(noHorizontalOverlap || noVerticalOverlap);
}

/**
 * 组装开源前端禁用词正则集合（避免测试文件自身硬编码敏感字面量）。
 * @returns 禁用词正则数组。
 */
function getBannedUiWordPatterns(): readonly RegExp[] {
  const words = [
    '\u670b\u53cb',
    '\u8001\u677f',
    '\u8427\u4f55',
    '\u97e9\u4fe1',
    '\u5468\u5c0f\u7075',
    '\u54c8\u57fa\u7c73',
    '\u7ea2\u519b',
  ];
  const patterns = words.map((word) => new RegExp(word, 'u'));
  patterns.push(/SEC-0[1-9]/u);
  return patterns;
}

void test.describe('SkeletonSpineGenerated 实时行号与源码零漂移校验', () => {
  void test.it('生成的快照与实时扫描结果完全一致（无行号或订阅漂移）', () => {
    const liveSnapshot = scanner.scanSkeletonSpineData(REPO_ROOT);
    assert.deepEqual(generated.SKELETON_SPINE_SNAPSHOT, liveSnapshot);
  });

  void test.it('4 个核心骨架文件与 9 个核心事件全部在册，且行号精确命中真实源码', () => {
    const snap = generated.SKELETON_SPINE_SNAPSHOT;
    assert.equal(snap.files.length, 4);
    assert.equal(snap.events.length, 9);

    const fileIds = new Set(snap.files.map((item) => item.id));
    assert.equal(fileIds.has('main'), true);
    assert.equal(fileIds.has('resources'), true);
    assert.equal(fileIds.has('tools'), true);
    assert.equal(fileIds.has('sessions'), true);

    const expectedEvents: readonly generated.SkeletonEventName[] = [
      'http/register',
      'ready',
      'config/reloaded',
      'session/before-model',
      'session/after-model',
      'session/before-tool',
      'session/after-tool',
      'session/new-message',
      'session/change',
    ];
    const eventMap = new Map(snap.events.map((item) => [item.name, item]));
    for (const evName of expectedEvents) {
      const ev = eventMap.get(evName);
      assert.notEqual(ev, undefined, `缺失核心事件：${evName}`);
      if (ev === undefined) {
        continue;
      }
      const absEmitter = path.resolve(REPO_ROOT, ev.emitterFileRelPath);
      const emitterLines = fs.readFileSync(absEmitter, 'utf8').split(/\r?\n/u);
      const emitSourceLine = emitterLines[ev.emitLine - 1] ?? '';
      assert.equal(
        emitSourceLine.includes(ev.name),
        true,
        `${ev.emitterFileRelPath}:${String(ev.emitLine)} 未包含事件名 ${ev.name}`,
      );
    }

    for (const fileItem of snap.files) {
      const absFile = path.resolve(REPO_ROOT, fileItem.relPath);
      assert.equal(fs.existsSync(absFile), true, `核心文件不存在：${fileItem.relPath}`);
      const fileLines = fs.readFileSync(absFile, 'utf8').split(/\r?\n/u);
      for (const fn of fileItem.functions) {
        assert.equal(fn.startLine >= 1 && fn.startLine <= fileLines.length, true);
        assert.equal(fn.endLine >= fn.startLine && fn.endLine <= fileLines.length, true);
        assert.equal(fn.summary.trim().length > 0, true, `函数 ${fn.id} 缺少大白话中文说明`);
      }
    }
  });

  void test.it('全部扫描到的插件监听均指向真实 src/plugins 文件且精确命中事件字面量', () => {
    const snap = generated.SKELETON_SPINE_SNAPSHOT;
    let totalListeners = 0;
    for (const ev of snap.events) {
      for (const listener of ev.listeners) {
        totalListeners += 1;
        assert.equal(listener.fileRelPath.startsWith('src/plugins/'), true);
        const absFile = path.resolve(REPO_ROOT, listener.fileRelPath);
        assert.equal(fs.existsSync(absFile), true, `插件文件不存在：${listener.fileRelPath}`);
        const lines = fs.readFileSync(absFile, 'utf8').split(/\r?\n/u);
        const targetLine = lines[listener.line - 1] ?? '';
        assert.equal(
          targetLine.includes(listener.eventName),
          true,
          `${listener.fileRelPath}:${String(listener.line)} 未包含 ${listener.eventName}`,
        );
      }
    }
    assert.equal(totalListeners >= 40, true);
  });
});

void test.describe('SkeletonSpineGraph 源码自上而下顺序、防重叠与事件高亮校验', () => {
  void test.it('每个核心文件大框内所有函数均严格按 startLine 升序且 y 坐标严格递增', () => {
    const graph = graphMod.buildSkeletonSpineGraph({ scope: 'all' });
    const requiredGroups = ['group:main', 'group:resources', 'group:tools', 'group:sessions'];
    for (const groupId of requiredGroups) {
      const fnOrder: readonly graphMod.FileFnOrderEntry[] | undefined = graph.fileFnOrderByGroup.get(groupId);
      if (fnOrder === undefined) {
        throw new Error(`缺少文件大框排序索引：${groupId}`);
      }
      assert.equal(fnOrder.length >= 4, true, `文件大框 ${groupId} 函数数量不足`);
      for (let idx = 1; idx < fnOrder.length; idx += 1) {
        const prevEntry: graphMod.FileFnOrderEntry | undefined = fnOrder[idx - 1];
        const currEntry: graphMod.FileFnOrderEntry | undefined = fnOrder[idx];
        if (prevEntry === undefined || currEntry === undefined) {
          throw new Error(`${groupId} 第 ${String(idx)} 项排序条目缺失`);
        }
        assert.equal(
          currEntry.startLine > prevEntry.startLine,
          true,
          `${groupId} 内 ${currEntry.nodeId}(L${String(currEntry.startLine)}) `
            + `应在 ${prevEntry.nodeId}(L${String(prevEntry.startLine)}) 之后`,
        );
        assert.equal(
          currEntry.y > prevEntry.y,
          true,
          `${groupId} 内 ${currEntry.nodeId}(y=${String(currEntry.y)}) `
            + `应在 ${prevEntry.nodeId}(y=${String(prevEntry.y)}) 下方`,
        );
      }
    }

    //M 特别确认 Main.ts 物理顺序为 createApp -> close -> runMain -> isMainEntry，并具备编号执行箭头。
    const mainOrder = graph.fileFnOrderByGroup.get('group:main') ?? [];
    assert.deepEqual(
      mainOrder.map((entry) => entry.nodeId),
      ['main:createApp', 'main:close', 'main:runMain', 'main:isMainEntry'],
    );
    const edgeIds = new Set(graph.edges.map((edge) => edge.id));
    assert.equal(edgeIds.has('edge:main-order-1'), true);
    assert.equal(edgeIds.has('edge:main-order-2'), true);
  });

  void test.it('三档视角（all / boot / session）下零缺失边目标、子卡不越父框且兄弟节点零重叠', () => {
    const scopes: readonly graphMod.SkeletonSpineScope[] = ['all', 'boot', 'session'];
    for (const scope of scopes) {
      const graph = graphMod.buildSkeletonSpineGraph({ scope });
      const nodeIdSet = new Set(graph.nodes.map((node) => node.id));

      for (const edge of graph.edges) {
        assert.equal(nodeIdSet.has(edge.source), true, `scope=${scope} 缺失边起点 ${edge.source}`);
        assert.equal(nodeIdSet.has(edge.target), true, `scope=${scope} 缺失边终点 ${edge.target}`);
      }

      const boxes = [...graph.boundsById.values()];
      const topLevelBoxes = boxes.filter((box) => box.parentId === undefined);
      for (let i = 0; i < topLevelBoxes.length; i += 1) {
        for (let j = i + 1; j < topLevelBoxes.length; j += 1) {
          const leftBox = topLevelBoxes[i];
          const rightBox = topLevelBoxes[j];
          if (leftBox === undefined || rightBox === undefined) {
            continue;
          }
          assert.equal(
            boxesOverlap(leftBox, rightBox),
            false,
            `scope=${scope} 顶层大框发生重叠：${leftBox.id} 与 ${rightBox.id}`,
          );
        }
      }

      const childrenByParent = new Map<string, graphMod.NodeBoundingBox[]>();
      for (const box of boxes) {
        if (box.parentId === undefined) {
          continue;
        }
        const parentBox = graph.boundsById.get(box.parentId);
        assert.notEqual(parentBox, undefined, `缺少父容器边界：${box.parentId}`);
        if (parentBox !== undefined) {
          assert.equal(box.x >= parentBox.x, true, `${box.id} 超出父框左边界`);
          assert.equal(box.y >= parentBox.y, true, `${box.id} 超出父框顶边界`);
          assert.equal(box.x + box.width <= parentBox.x + parentBox.width, true, `${box.id} 超出父框右边界`);
          assert.equal(box.y + box.height <= parentBox.y + parentBox.height, true, `${box.id} 超出父框底边界`);
        }

        const bucket = childrenByParent.get(box.parentId);
        if (bucket !== undefined) {
          bucket.push(box);
          continue;
        }
        childrenByParent.set(box.parentId, [box]);
      }

      for (const [parentId, siblings] of childrenByParent.entries()) {
        for (let i = 0; i < siblings.length; i += 1) {
          for (let j = i + 1; j < siblings.length; j += 1) {
            const leftBox = siblings[i];
            const rightBox = siblings[j];
            if (leftBox === undefined || rightBox === undefined) {
              continue;
            }
            assert.equal(
              boxesOverlap(leftBox, rightBox),
              false,
              `scope=${scope} 父框 ${parentId} 内子卡重叠：${leftBox.id} 与 ${rightBox.id}`,
            );
          }
        }
      }
    }
  });

  void test.it('聚焦单个事件时，精准点亮发射函数、对应事件卡与连线，并淡出其余节点', () => {
    const graph = graphMod.buildSkeletonSpineGraph({
      scope: 'all',
      activeEventName: 'session/before-tool',
    });

    const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
    assert.equal(nodeById.get('tools:execute')?.data.highlighted, true);
    assert.equal(nodeById.get('tools:execute')?.data.dimmed, false);
    assert.equal(nodeById.get('event:session/before-tool')?.data.highlighted, true);
    assert.equal(nodeById.get('main:createApp')?.data.dimmed, true);

    const hitEdge = graph.edges.find((edge) => edge.id === 'edge:event:session/before-tool');
    const missEdge = graph.edges.find((edge) => edge.id === 'edge:event:ready');
    assert.equal(hitEdge?.animated, true);
    assert.equal(hitEdge?.style?.opacity, 1);
    assert.equal(missEdge?.style?.opacity, 0.14);
  });
});

void test.describe('SkeletonSpine 文案红线与运行期边界守卫', () => {
  void test.it('全部前端骨架竖图文件零禁用文案', () => {
    const patterns = getBannedUiWordPatterns();
    const targetFiles = [
      'SkeletonSpineGenerated.ts',
      'SkeletonSpineGraph.ts',
      'SkeletonSpineView.tsx',
      'SkeletonSpine.css',
    ];
    for (const fileName of targetFiles) {
      const content = fs.readFileSync(path.join(WEB_DIR, fileName), 'utf8');
      for (const pattern of patterns) {
        assert.equal(pattern.test(content), false, `${fileName} 命中禁用词正则 ${pattern.source}`);
      }
    }
  });

  void test.it('源码扫描器 Gen_Skeleton_Spine.ts 严禁被 src/ 运行时任何文件导入', () => {
    const srcDir = path.join(REPO_ROOT, 'src');
    const stack: string[] = [srcDir];
    while (stack.length > 0) {
      const currDir = stack.pop();
      if (currDir === undefined) {
        continue;
      }
      for (const entry of fs.readdirSync(currDir, { withFileTypes: true })) {
        const fullPath = path.join(currDir, entry.name);
        if (entry.isDirectory()) {
          stack.push(fullPath);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith('.ts')) {
          continue;
        }
        const text = fs.readFileSync(fullPath, 'utf8');
        assert.equal(
          text.includes('Gen_Skeleton_Spine'),
          false,
          `运行时文件 ${path.relative(REPO_ROOT, fullPath)} 不允许导入开发期扫描器 Gen_Skeleton_Spine`,
        );
      }
    }
  });
});
