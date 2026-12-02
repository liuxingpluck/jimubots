/**
 * JimuBots #371 + #440 Stack-Doc v7「核心底座 + 插件插槽总览板」单元测试：
 * 1. 验证 `Gen_Stack_Doc.buildArchitectureOverview` 零漂移提取 4 文件纯总线行数、4 大关口与 14 个生产插件契约；
 * 2. 验证 `ArchSlotModel.buildArchOverviewModel` 按 3 大插槽组准确归类所有插件、标注 `security-gate` 可剥离前置关口并关联双链节点；
 * 3. 验证旧版无 `architecture` 导入快照的优雅兜底，确保导入/导出兼容不断裂。
 */
import * as testMod from 'bun:test';
import * as path from 'node:path';
import * as archSlotModel from '../apps/stack-doc/ArchSlotModel.ts';
import * as genStackDoc from '../scripts/Gen_Stack_Doc.ts';
import type { StackDocBundle } from '../src/types/StackDoc.ts';

/** 仓库根目录绝对路径。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

testMod.describe('#371 Stack-Doc v7 核心底座与插件插槽总览板', () => {
  testMod.test('buildArchitectureOverview 零漂移提取 4 文件纯总线与 14 个生产插件契约', () => {
    const overview = genStackDoc.buildArchitectureOverview(REPO_ROOT);
    testMod.expect(overview.skeletonBudget).toBe(600);
    testMod.expect(overview.skeletonPureTotal).toBeGreaterThan(0);
    testMod.expect(overview.skeletonPureTotal).toBeLessThanOrEqual(600);
    testMod.expect(overview.skeletonFiles.map((item) => item.file)).toEqual([
      'src/Main.ts',
      'src/Resources.ts',
      'src/Sessions.ts',
      'src/Tools.ts',
    ]);
    testMod.expect(overview.coreGates).toEqual([
      'session/before-model',
      'session/after-model',
      'session/before-tool',
      'session/after-tool',
    ]);
    testMod.expect(overview.coreBroadcasts).toEqual([
      'session/new-message',
      'session/change',
    ]);

    const pluginNames = overview.plugins.map((p) => p.name);
    testMod.expect(pluginNames).not.toContain('mock-echo');
    testMod.expect(pluginNames.length).toBe(14);

    const securityGate = overview.plugins.find((p) => p.name === 'security-gate');
    testMod.expect(securityGate).toBeDefined();
    testMod.expect(securityGate?.gates).toContain('session/before-tool');
    testMod.expect(securityGate?.services).toContain('securityGate');
  });

  testMod.test('buildArchOverviewModel 按 3 大插槽组归类并完整映射关口/服务/事件与链上节点', () => {
    const generated = genStackDoc.generateStackDocSnapshot({
      repoRoot: REPO_ROOT,
      generatedAtIso: '2026-12-02T00:00:00.000Z',
    });
    const model = archSlotModel.buildArchOverviewModel(generated.bundle);

    testMod.expect(model.groups.map((g) => g.key)).toEqual([
      'channels',
      'core_capabilities',
      'observability_dev',
    ]);

    const channels = model.groups[0]?.plugins.map((p) => p.name) ?? [];
    const coreCaps = model.groups[1]?.plugins.map((p) => p.name) ?? [];
    const obsDev = model.groups[2]?.plugins.map((p) => p.name) ?? [];

    testMod.expect(channels).toEqual(['web-api', 'feishu', 'peer-node']);
    testMod.expect(coreCaps).toEqual([
      'db',
      'agent-core',
      'runtime-tools',
      'security-gate',
      'memory',
      'collab',
      'ctlist',
      'programs',
    ]);
    testMod.expect(obsDev).toEqual(['auth', 'trace', 'playground']);

    const secCard = model.groups[1]?.plugins.find((p) => p.name === 'security-gate');
    testMod.expect(secCard).toBeDefined();
    testMod.expect(secCard?.gates).toEqual(['session/before-tool']);
    testMod.expect(secCard?.highlightCallout).toContain('session/before-tool');
    testMod.expect(secCard?.highlightCallout).toContain('可剥离');
    testMod.expect((secCard?.turnMatches.length ?? 0) + (secCard?.bootMatches.length ?? 0)).toBeGreaterThan(0);

    const beforeToolGate = model.coreGates.find((g) => g.eventName === 'session/before-tool');
    testMod.expect(beforeToolGate?.attachedPlugins).toContain('security-gate');
  });

  testMod.test('旧版导入快照不含 architecture 字段时仍能优雅渲染 3 组插槽矩阵', () => {
    const legacyBundle: StackDocBundle = {
      meta: {
        schemaVersion: 1,
        generatorVersion: '1.0.0',
        appVersion: '0.8.046',
        tsVersion: '5.9.3',
        gitCommit: 'legacy00',
        generatedAtIso: '2026-12-01T00:00:00.000Z',
        sourceDigests: {},
        unresolvedCallCount: 0,
        warnings: [],
      },
      chains: [],
      evidenceMode: 'imported',
      downgradeReason: 'imported_local',
    };

    const model = archSlotModel.buildArchOverviewModel(legacyBundle);
    testMod.expect(model.skeletonFiles.length).toBe(4);
    testMod.expect(model.totalPluginCount).toBe(14);
    testMod.expect(model.groups.length).toBe(3);
  });
});
