/**
 * v0.8.054 积木清单「主题块总览 ⇄ 树形清单」兼容入口视图专项单测：
 * 1. 纯逻辑模型 `ChecklistTopicModel.ts`：
 *    - 顶层根任务子树聚合（总任务 / 待办 / AI 正在弄 / 待拍板 / 已完成 / 进度百分比 / 最多 5 条优先级预览）；
 *    - 零散顶级项防爆卡兜底桶（`未归类 / 零散事项`），杜绝 50 条单任务炸出 50 张碎卡；
 *    - 自定义标签主题块（兼容 `SavedVirtualView`）多标签匹配、配色保留与覆盖去重；
 *    - `by_tag` 按标签聚合模式与未打标签兜底桶；
 *    - `getTopicScopeItemIds` 对根任务子树、标签主题祖先链与零散桶的严格作用域计算；
 * 2. 前端集成源码与禁词护栏审计（`TopicBlocksView.tsx` 与 `App.tsx`）。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'bun:test';
import * as topicModel from '../apps/checklist/ChecklistTopicModel.ts';
import type { TopicChecklistItem } from '../apps/checklist/ChecklistTopicModel.ts';
import * as viewState from '../apps/checklist/ChecklistViewState.ts';
import type { SavedVirtualView } from '../apps/checklist/ChecklistViewState.ts';

/** 仓库根目录路径。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** 基准测试时间戳。 */
const NOW_MS = 1_760_000_000_000;

/**
 * 构造测试用清单项记录。
 * @param overrides 覆盖字段（必填 id 与 title）。
 * @returns 完整 `TopicChecklistItem` 对象。
 */
function makeItem(
  overrides: Partial<TopicChecklistItem> & { readonly id: string; readonly title: string },
): TopicChecklistItem {
  return {
    id: overrides.id,
    parentId: overrides.parentId ?? null,
    title: overrides.title,
    content: overrides.content ?? '',
    tags: overrides.tags ?? [],
    done: overrides.done ?? false,
    blocks: overrides.blocks ?? [],
    sortOrder: overrides.sortOrder,
    claim: overrides.claim,
    decision: overrides.decision,
    createdAt: overrides.createdAt ?? NOW_MS - 60_000,
    updatedAt: overrides.updatedAt ?? NOW_MS - 10_000,
  };
}

test.describe('v0.8.054 Checklist Topic-Blocks Model & View Integration', () => {
  test.it(
    'aggregates root subtrees with active AI claims, pending decisions, progressPct, and top-5 previews',
    () => {
    const items: TopicChecklistItem[] = [
      makeItem({
        id: 'root_proj',
        title: '核心架构重构',
        tags: ['架构', '#核心'],
        done: false,
        updatedAt: NOW_MS - 50_000,
      }),
      makeItem({
        id: 'child_done',
        parentId: 'root_proj',
        title: '已完成基线',
        done: true,
        updatedAt: NOW_MS - 40_000,
      }),
      makeItem({
        id: 'child_claim_active',
        parentId: 'root_proj',
        title: 'AI 正在开发模块',
        done: false,
        claim: {
          agent: 'codex-1',
          claimedAt: NOW_MS - 10_000,
          leaseUntil: NOW_MS + 60_000,
        },
        updatedAt: NOW_MS - 5_000,
      }),
      makeItem({
        id: 'child_claim_expired',
        parentId: 'root_proj',
        title: '租约已过期任务',
        done: false,
        claim: {
          agent: 'old-bot',
          claimedAt: NOW_MS - 120_000,
          leaseUntil: NOW_MS - 1_000,
        },
        updatedAt: NOW_MS - 30_000,
      }),
      makeItem({
        id: 'grandchild_decision',
        parentId: 'child_claim_active',
        title: '方案选型待拍板',
        done: false,
        decision: { status: 'pending' },
        updatedAt: NOW_MS - 2_000,
      }),
      makeItem({
        id: 'child_todo_1',
        parentId: 'root_proj',
        title: '普通待办 1',
        done: false,
        updatedAt: NOW_MS - 6_000,
      }),
      makeItem({
        id: 'child_todo_2',
        parentId: 'root_proj',
        title: '普通待办 2',
        done: false,
        updatedAt: NOW_MS - 7_000,
      }),
      makeItem({
        id: 'child_todo_3',
        parentId: 'root_proj',
        title: '普通待办 3',
        done: false,
        updatedAt: NOW_MS - 8_000,
      }),
    ];

    const blocks = topicModel.buildTopicBlocks({
      items,
      nowMs: NOW_MS,
    });

    assert.equal(blocks.length, 1);
    const projBlock = blocks[0];
    assert.ok(projBlock !== undefined);
    assert.equal(projBlock.id, 'root:root_proj');
    assert.equal(projBlock.kind, 'root_tree');
    assert.equal(projBlock.title, '核心架构重构');
    assert.deepEqual(projBlock.tags, ['架构', '核心']);
    assert.equal(projBlock.totalCount, 8);
    assert.equal(projBlock.doneCount, 1);
    assert.equal(projBlock.todoCount, 7);
    assert.equal(projBlock.activeClaimCount, 1);
    assert.equal(projBlock.pendingDecisionCount, 1);
    assert.equal(projBlock.progressPct, Math.round((1 / 8) * 100));
    assert.equal(projBlock.canEditTags, true);

    //M 下拉预览上限 5 条，且优先级严格满足：待拍板 -> AI 正在弄 -> 其余活跃待办。
    assert.equal(projBlock.previewTasks.length, 5);
    assert.equal(projBlock.previewTasks[0]?.id, 'grandchild_decision');
    assert.equal(projBlock.previewTasks[0]?.hasPendingDecision, true);
    assert.equal(projBlock.previewTasks[1]?.id, 'child_claim_active');
    assert.equal(projBlock.previewTasks[1]?.isClaimed, true);
    assert.equal(projBlock.previewTasks[1]?.claimAgent, 'codex-1');

    //M getTopicScopeItemIds 对根任务主题返回整棵子树全部 8 个节点。
    const scopeIds = topicModel.getTopicScopeItemIds(projBlock, items);
    assert.equal(scopeIds.size, 8);
    assert.equal(scopeIds.has('root_proj'), true);
    assert.equal(scopeIds.has('grandchild_decision'), true);
  });

  test.it('groups standalone 0-child untagged roots into a single anti-clutter fallback bucket', () => {
    const items: TopicChecklistItem[] = [];
    for (let idx = 1; idx <= 25; idx += 1) {
      items.push(
        makeItem({
          id: `lone_${String(idx)}`,
          title: `零散事项 ${String(idx)}`,
          done: idx <= 5,
          updatedAt: NOW_MS - idx * 1_000,
        }),
      );
    }

    const blocks = topicModel.buildTopicBlocks({
      items,
      nowMs: NOW_MS,
    });

    assert.equal(blocks.length, 1);
    const bucket = blocks[0];
    assert.ok(bucket !== undefined);
    assert.equal(bucket.id, topicModel.STANDALONE_TOPIC_BUCKET_ID);
    assert.equal(bucket.kind, 'standalone_bucket');
    assert.equal(bucket.title, topicModel.STANDALONE_TOPIC_BUCKET_TITLE);
    assert.equal(bucket.totalCount, 25);
    assert.equal(bucket.doneCount, 5);
    assert.equal(bucket.todoCount, 20);
    assert.equal(bucket.progressPct, 20);
    assert.equal(bucket.previewTasks.length, 5);
    assert.equal(bucket.canEditTags, false);

    const bucketScope = topicModel.getTopicScopeItemIds(bucket, items);
    assert.equal(bucketScope.size, 25);
  });

  test.it(
    'supports custom tag topics compatible with SavedVirtualView and preserves ancestors in scope IDs',
    () => {
    const items: TopicChecklistItem[] = [
      makeItem({
        id: 'parent_a',
        title: '大项目 A',
        tags: ['总控'],
      }),
      makeItem({
        id: 'child_sec',
        parentId: 'parent_a',
        title: '安全合规审计',
        tags: ['安全合规', 'p0'],
        decision: { status: 'pending' },
      }),
      makeItem({
        id: 'lone_sec',
        title: '独立安全检查',
        tags: ['安全合规'],
      }),
      makeItem({
        id: 'unrelated_lone',
        title: '无标签杂项',
      }),
    ];

    const customTopics: SavedVirtualView[] = [
      {
        id: 'preset-sec',
        name: '安全合规专项',
        tags: ['安全合规'],
        color: 'emerald',
      },
    ];

    const blocks = topicModel.buildTopicBlocks({
      items,
      customTopics,
      nowMs: NOW_MS,
    });

    const secBlock = blocks.find((entry) => entry.id === 'custom:preset-sec');
    assert.ok(secBlock !== undefined);
    assert.equal(secBlock.kind, 'custom_tag');
    assert.equal(secBlock.color, 'emerald');
    assert.equal(secBlock.totalCount, 2);
    assert.equal(secBlock.pendingDecisionCount, 1);
    assert.equal(secBlock.canEditTags, true);

    //M 已被自定义主题收纳的 0 子任务 `lone_sec` 不会重复炸成单独卡片，也不会混入零散桶。
    assert.equal(blocks.some((entry) => entry.id === 'root:lone_sec'), false);
    const standaloneBucket = blocks.find((entry) => entry.kind === 'standalone_bucket');
    assert.ok(standaloneBucket !== undefined);
    assert.deepEqual(standaloneBucket.itemIds, ['unrelated_lone']);

    //M 进入自定义标签主题时，getTopicScopeItemIds 包含命中任务 + 其父级祖先上下文 `parent_a`（不含无关任务）。
    const secScope = topicModel.getTopicScopeItemIds(secBlock, items);
    assert.equal(secScope.has('child_sec'), true);
    assert.equal(secScope.has('lone_sec'), true);
    assert.equal(secScope.has('parent_a'), true);
    assert.equal(secScope.has('unrelated_lone'), false);
  });

  test.it('supports by_tag grouping mode and computes overview stats accurately', () => {
    const items: TopicChecklistItem[] = [
      makeItem({ id: 't1', title: '前端按钮', tags: ['前端', 'UI'] }),
      makeItem({ id: 't2', title: '前端列表', tags: ['前端'], done: true }),
      makeItem({ id: 't3', title: '无标签任务', tags: [] }),
    ];

    const tagBlocks = topicModel.buildTopicBlocks({
      items,
      groupingMode: 'by_tag',
      nowMs: NOW_MS,
    });

    assert.equal(tagBlocks.some((block) => block.id === 'tag:前端' && block.totalCount === 2), true);
    assert.equal(tagBlocks.some((block) => block.id === 'tag:UI' && block.totalCount === 1), true);
    assert.equal(
      tagBlocks.some(
        (block) => block.kind === 'standalone_bucket' && block.title === topicModel.UNTAGGED_TOPIC_BUCKET_TITLE,
      ),
      true,
    );

    const overview = topicModel.computeTopicOverviewStats(items, tagBlocks, NOW_MS);
    assert.equal(overview.topicCount, 3);
    assert.equal(overview.totalItems, 3);
    assert.equal(overview.todoCount, 2);
    assert.equal(overview.doneCount, 1);
  });

  test.it('verifies TopicBlocksView.tsx and App.tsx integration markers and zero banned UI words', () => {
    const topicModelSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'checklist', 'ChecklistTopicModel.ts'),
      'utf8',
    );
    const topicViewSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'checklist', 'TopicBlocksView.tsx'),
      'utf8',
    );
    const appSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'checklist', 'App.tsx'),
      'utf8',
    );

    assert.equal(topicViewSrc.includes('主题块总览'), true);
    assert.equal(topicViewSrc.includes('树形清单'), true);
    assert.equal(topicViewSrc.includes('展开任务预览'), true);
    assert.equal(topicViewSrc.includes('编辑标签'), true);
    assert.equal(topicViewSrc.includes('进入主题'), true);

    assert.equal(appSrc.includes('ChecklistTopicModel.ts'), true);
    assert.equal(appSrc.includes('TopicBlocksView.tsx'), true);
    assert.equal(appSrc.includes('返回全部主题块'), true);
    assert.equal(appSrc.includes('getTopicScopeItemIds'), true);

    //G 严格审计新增主题视图代码，绝不含禁词「朋友」「老板」。
    const bannedWords = ['\u670b\u53cb', '\u8001\u677f'];
    for (const banned of bannedWords) {
      assert.equal(topicModelSrc.includes(banned), false);
      assert.equal(topicViewSrc.includes(banned), false);
      assert.equal(appSrc.includes(banned), false);
    }
  });

  test.it(
    'C2: honors explicit ?item= deep link to a completed item instead of falling back to storedItemId',
    () => {
      const items: TopicChecklistItem[] = [
        makeItem({ id: 'done_target', title: '已完成的目标任务', done: true }),
        makeItem({ id: 'stored_todo', title: '本地缓存的旧待办', done: false }),
      ];

      //M 1. URL `?item=` 显式指向已完成条目：必须保留目标并提示切换 smartView='all'，绝不掉换为 storedItemId。
      const deepLinkRes = viewState.resolveInitialChecklistSelection({
        items,
        smartView: viewState.DEFAULT_CHECKLIST_SMART_VIEW,
        nowMs: NOW_MS,
        urlItemId: 'done_target',
        storedItemId: 'stored_todo',
      });
      assert.equal(deepLinkRes.selectedItem?.id, 'done_target');
      assert.equal(deepLinkRes.requiredSmartView, 'all');
      assert.equal(deepLinkRes.shouldClearStaleSelection, false);
      assert.equal(deepLinkRes.urlTargetMissing, false);

      //M 2. URL `?item=` 指向不存在的条目：必须标记 urlTargetMissing=true，绝不静默回落至 storedItemId。
      const missingUrlRes = viewState.resolveInitialChecklistSelection({
        items,
        smartView: viewState.DEFAULT_CHECKLIST_SMART_VIEW,
        nowMs: NOW_MS,
        urlItemId: 'nonexistent_id',
        storedItemId: 'stored_todo',
      });
      assert.equal(missingUrlRes.selectedItem, undefined);
      assert.equal(missingUrlRes.shouldClearStaleSelection, true);
      assert.equal(missingUrlRes.urlTargetMissing, true);
    },
  );

  test.it('C8 & C9: merges case-variant tags in by_tag mode and filters prebuilt blocks without rebuilding', () => {
    const items: TopicChecklistItem[] = [
      makeItem({ id: 'a1', title: '大写标签任务', tags: ['AI'] }),
      makeItem({ id: 'a2', title: '小写标签任务', tags: ['ai'] }),
      makeItem({ id: 'a3', title: '混合大小写带井号', tags: ['#Ai', 'AI'] }),
    ];

    const facets = viewState.computeTagFacets(items);
    assert.equal(facets.length, 1);
    assert.equal(facets[0]?.tag, 'AI');
    assert.equal(facets[0]?.count, 3);

    const blocks = topicModel.buildTopicBlocks({
      items,
      groupingMode: 'by_tag',
      nowMs: NOW_MS,
    });
    const tagBlocks = blocks.filter((entry) => entry.kind === 'tag_facet');
    assert.equal(tagBlocks.length, 1);
    assert.equal(tagBlocks[0]?.totalCount, 3);
    assert.deepEqual(tagBlocks[0]?.itemIds, ['a1', 'a2', 'a3']);

    //M C9：filterTopicBlocks 在空搜索词时原样复用数组引用，非空时精准过滤。
    const itemMap = new Map<string, TopicChecklistItem>();
    for (const item of items) {
      itemMap.set(item.id, item);
    }
    assert.equal(topicModel.filterTopicBlocks(blocks, '', itemMap), blocks);
    assert.equal(topicModel.filterTopicBlocks(blocks, '小写标签', itemMap).length, 1);
    assert.equal(topicModel.filterTopicBlocks(blocks, '不存在关键词', itemMap).length, 0);
  });

  test.it(
    'C1/C5/C6/C7/C10/C11: verifies tag-save failure handling, URL cleanup, keyboard isolation, and modal scroll CSS',
    () => {
    const appSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'checklist', 'App.tsx'),
      'utf8',
    );
    const topicViewSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'checklist', 'TopicBlocksView.tsx'),
      'utf8',
    );
    const cssSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'checklist', 'Checklist.css'),
      'utf8',
    );

    //M C1：persistTagsNow 返回 Promise<boolean>，失败时抛错并保留弹窗不假成功。
    assert.equal(appSrc.includes('Promise<boolean>'), true);
    assert.equal(appSrc.includes('const savedOk = await persistTagsNow(rootItemId, nextTags);'), true);
    assert.equal(topicViewSrc.includes('catch (saveError: unknown)'), true);

    //M C5 / C9：返回主题块总览清理 ?item= 且非总览态门控 buildTopicBlocks。
    assert.equal(appSrc.includes('syncUrlSelectedItemId(null)'), true);
    assert.equal(appSrc.includes('const needTopicBlocks = layoutMode === \'topics\' || activeTopicId !== null;'), true);

    //M C10：主题卡片 onKeyDown 防嵌套按钮冒泡误入主题，嵌套按钮显式阻断 Enter/Space 冒泡。
    assert.equal(topicViewSrc.includes('if (event.target !== event.currentTarget) return;'), true);
    assert.equal(topicViewSrc.includes('event.stopPropagation();'), true);

    //M C11：弹窗限高 85vh + flex-direction: column + 表单主体可滚，移动端不裁切底部操作栏。
    assert.equal(cssSrc.includes('max-height: 85vh;'), true);
    assert.equal(cssSrc.includes('overflow-y: auto;'), true);
  });
});
