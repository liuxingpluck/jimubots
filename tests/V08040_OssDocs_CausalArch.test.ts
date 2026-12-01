/**
 * JimuBots v0.8.040 Track B 自动化回归测试：
 * - 验证根目录开源治理文档（SECURITY.md / CONTRIBUTING.md / CHANGELOG.md）存在、非空且 100% 开源净度；
 * - 严格正则扫描拦截私人信息、内网 IP、私有域名、本机盘符、常见密钥前缀与内部工程黑话；
 * - 验证 web/CausalArchData.ts 全部节点声明的 filePath 在磁盘 100% 真实存在，且对应 symbolName 在源码中真实出现；
 * - 验证 v0.8.034–v0.8.040 同步补全的 6 个核心生产模块节点均已纳入架构图谱并保持拓扑连通。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as causalData from '../web/CausalArchData.ts';

/** 仓库根目录路径（相对当前测试文件定位，遵循 JM007 禁硬编码绝对路径）。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** 根目录必须存在的 3 份标准开源治理文档清单。 */
const OSS_GOVERNANCE_DOCS: readonly string[] = [
  'SECURITY.md',
  'CONTRIBUTING.md',
  'CHANGELOG.md',
];

/** v0.8.034–v0.8.040 同步到因果架构图谱的 6 个核心生产节点规格。 */
interface RequiredCausalNodeSpec {
  readonly filePath: string;      /** 真实磁盘源码相对路径 */
  readonly symbolName: string;    /** 目标文件中真实导出的主符号名 */
}

/** 7 个必须已同步入图的核心生产模块清单。 */
const REQUIRED_V08040_NODES: readonly RequiredCausalNodeSpec[] = [
  { filePath: 'src/plugins/web-api/Compression.ts', symbolName: 'registerGzipCompressionHook' },
  { filePath: 'apps/knowledge/server/markdown/BacklinkIndex.ts', symbolName: 'BacklinkIndex' },
  { filePath: 'src/plugins/web-api/SessionExport.ts', symbolName: 'formatSessionAsMarkdown' },
  { filePath: 'src/plugins/runtime-tools/VisionClient.ts', symbolName: 'VisionSidecarClient' },
  { filePath: 'src/plugins/memory/JimuMemClient.ts', symbolName: 'JimuMemClient' },
  { filePath: 'src/plugins/collab/Personas.ts', symbolName: 'PersonasService' },
  { filePath: 'src/plugins/collab/FastDecision.ts', symbolName: 'FastDecisionService' },
];

/** 图谱三类节点的渲染保守包围盒尺寸查表（与 web/CausalArch.css 宽度与高度对齐，遵循 JM003 禁 switch）。 */
const NODE_BOUNDING_SIZE: Readonly<
  Record<causalData.CausalNodeKind, { readonly width: number; readonly height: number }>
> = {
  variable: { width: 232, height: 136 },
  function: { width: 232, height: 136 },
  event: { width: 176, height: 156 },
};

/** 开源净度禁用正则检查条目。 */
interface HygieneRule {
  readonly label: string;       /** 规则可读名称 */
  readonly pattern: RegExp;     /** 禁止命中的匹配正则 */
}

/**
 * 组装开源净度禁用词与敏感模式正则表（以转义/分段形式构造，避免测试源码自身包含敏感字面量）。
 * @returns 待扫描的净度规则数组。
 */
function getOssHygieneRules(): readonly HygieneRule[] {
  const internalNames = [
    '\u8001\u677f',
    '\u8427\u4f55',
    '\u97e9\u4fe1',
    '\u5468\u5c0f\u7075',
    '\u7ea2\u519b',
    '\u670b\u53cb\u8d26\u53f7',
    '\u54c8\u57fa\u7c73',
    '\u56db\u4ef6\u5957',
  ];
  const privateDomain = 'private-corp\\.example';
  const lanIp = `${'192\\.'}${'168\\.'}\\d{1,3}\\.\\d{1,3}`;
  const localDrive = `[A-Za-z]:\\\\(?:${'aidata'}|Users\\\\|Windows\\\\)`;
  const secretPrefixes = [
    `\\b${'sk'}-[A-Za-z0-9_-]{16,}\\b`,
    `\\b${'ghp'}_[A-Za-z0-9]{20,}\\b`,
    `\\b${'xoxb'}-[A-Za-z0-9-]{12,}\\b`,
    `\\b${'AKIA'}[0-9A-Z]{16}\\b`,
  ];

  const rules: HygieneRule[] = [
    { label: '内网 LAN IP (192.168.x.x)', pattern: new RegExp(lanIp, 'u') },
    { label: '私有域名', pattern: new RegExp(privateDomain, 'iu') },
    { label: '本机盘符绝对路径', pattern: new RegExp(localDrive, 'iu') },
    { label: '部署目录内部名', pattern: new RegExp(`${'AIJM'}${'Bots'}`, 'u') },
    { label: '内部安全编号 SEC-0x', pattern: /SEC-0[1-9]/u },
  ];
  for (const word of internalNames) {
    rules.push({ label: `内部称呼或黑话 (${word})`, pattern: new RegExp(word, 'u') });
  }
  for (const secretPattern of secretPrefixes) {
    rules.push({ label: `疑似密钥前缀 (${secretPattern})`, pattern: new RegExp(secretPattern, 'u') });
  }
  return rules;
}

/**
 * 核验单个 `CausalArchNode` 中声明的主文件与次级 `#` 引用文件及其 `symbolName` 是否在真实源码中出现。
 * @param node 架构图谱节点定义。
 */
function assertNodeFileAndSymbolExist(node: causalData.CausalArchNode): void {
  const primaryAbs = path.resolve(REPO_ROOT, node.filePath);
  assert.equal(fs.existsSync(primaryAbs), true, `节点 ${node.id} 声明的文件不存在: ${node.filePath}`);
  const primaryContent = fs.readFileSync(primaryAbs, 'utf8');

  //M 1. 若 symbolName 精确出现在主文件中，直接通过。
  if (primaryContent.includes(node.symbolName)) return;

  //M 2. 拆解并核验形如 `src/foo/Bar.ts#baz()` 的跨文件引用片段，同时从主片段中剥离。
  const crossRefPattern = /((?:src|web|apps)\/[A-Za-z0-9_./-]+\.tsx?)#([A-Za-z_$][A-Za-z0-9_$]*)/gu;
  let primaryFragment = node.symbolName;
  for (const hit of node.symbolName.matchAll(crossRefPattern)) {
    const refFile = hit[1] ?? '';
    const refSymbol = hit[2] ?? '';
    const refAbs = path.resolve(REPO_ROOT, refFile);
    assert.equal(fs.existsSync(refAbs), true, `节点 ${node.id} 次级引用文件不存在: ${refFile}`);
    const refContent = fs.readFileSync(refAbs, 'utf8');
    assert.equal(
      refContent.includes(refSymbol),
      true,
      `节点 ${node.id} 次级引用符号 ${refSymbol} 未出现在 ${refFile}`,
    );
    primaryFragment = primaryFragment.replace(hit[0], ' ');
  }

  //M 3. 核验引号内事件名（如 'ready' / 'channel/after-receive' / 'internal/dispatch'）。
  const quotedEvents = [...primaryFragment.matchAll(/['"]([a-z][a-z0-9/-]+)['"]/gu)].map((m) => m[1] ?? '');
  for (const eventToken of quotedEvents) {
    assert.equal(
      primaryContent.includes(eventToken),
      true,
      `节点 ${node.id} 引用的事件名 "${eventToken}" 未出现在 ${node.filePath}`,
    );
  }

  //M 4. 核验主片段中声明的核心符号标识符（函数名、类名、类型名或方法名）。
  const strippedRoutes = primaryFragment
    .replace(/\b(?:GET|POST|PUT|DELETE|PATCH)\s+\.?\/[A-Za-z0-9_/:.-]+/gu, ' ')
    .replace(/['"][^'"]+['"]/gu, ' ')
    .replace(/\b(?:ctx|payload|argv|webApi|HTTP|Response|View)\b/gu, ' ');

  const candidateSymbols = [...strippedRoutes.matchAll(/\b([A-Za-z_][A-Za-z0-9_-]{2,})\b/gu)]
    .map((m) => m[1] ?? '')
    .filter((token) => token !== 'emit' && token !== 'serial' && token !== 'on' && token !== 'tool');

  if (quotedEvents.length > 0 && candidateSymbols.length === 0) return;

  assert.equal(
    candidateSymbols.length > 0,
    true,
    `节点 ${node.id} 未能提取出可核验的符号名: ${node.symbolName}`,
  );
  const matchedAny = candidateSymbols.some((sym) => primaryContent.includes(sym));
  assert.equal(
    matchedAny,
    true,
    `节点 ${node.id} 声明的符号 [${candidateSymbols.join(', ')}] 均未出现在 ${node.filePath}`,
  );
}

void test.describe('v0.8.040 根目录开源治理文档完整性与净度检查', () => {
  void test.it('SECURITY.md / CONTRIBUTING.md / CHANGELOG.md 均存在、非空且包含核心章节', () => {
    for (const docName of OSS_GOVERNANCE_DOCS) {
      const docPath = path.resolve(REPO_ROOT, docName);
      assert.equal(fs.existsSync(docPath), true, `缺失开源治理文档: ${docName}`);
      const content = fs.readFileSync(docPath, 'utf8').trim();
      assert.equal(content.length > 500, true, `${docName} 内容过短，不符合开源治理文档要求`);
    }

    const securityDoc = fs.readFileSync(path.resolve(REPO_ROOT, 'SECURITY.md'), 'utf8');
    assert.equal(securityDoc.includes('SSRF'), true);
    assert.equal(securityDoc.includes('HMAC-SHA256'), true);
    assert.equal(securityDoc.includes('scrypt'), true);
    assert.equal(securityDoc.includes('boss_admin'), true);
    assert.equal(securityDoc.includes('worker_relay'), true);

    const contributingDoc = fs.readFileSync(path.resolve(REPO_ROOT, 'CONTRIBUTING.md'), 'utf8');
    assert.equal(contributingDoc.includes('JM001'), true);
    assert.equal(contributingDoc.includes('JM012'), true);
    assert.equal(contributingDoc.includes('600'), true);
    assert.equal(contributingDoc.includes('ALTER TABLE'), true);
    assert.equal(contributingDoc.includes('jimubotsData/config.yaml'), true);
    assert.equal(contributingDoc.includes('npm.cmd'), true);

    const changelogDoc = fs.readFileSync(path.resolve(REPO_ROOT, 'CHANGELOG.md'), 'utf8');
    assert.equal(changelogDoc.includes('0.8.028'), true);
    assert.equal(changelogDoc.includes('0.8.034'), true);
    assert.equal(changelogDoc.includes('0.8.039'), true);
    assert.equal(changelogDoc.includes('0.8.040'), true);
    assert.equal(changelogDoc.includes('FastDecision.ts'), true);
    assert.equal(changelogDoc.includes('POST /api/collab/fast-decide'), true);
    assert.equal(changelogDoc.includes('ztools/dsh-control'), true);
    assert.equal(changelogDoc.includes('ztools/sys-watch'), true);
  });

  void test.it('三份治理文档与 CausalArchData.ts 零私人信息、内网 IP、私有域名、盘符与内部黑话', () => {
    const hygieneRules = getOssHygieneRules();
    const scanTargets = [...OSS_GOVERNANCE_DOCS, 'web/CausalArchData.ts'];

    for (const relTarget of scanTargets) {
      const absTarget = path.resolve(REPO_ROOT, relTarget);
      const content = fs.readFileSync(absTarget, 'utf8');
      for (const rule of hygieneRules) {
        assert.equal(
          rule.pattern.test(content),
          false,
          `${relTarget} 触发开源净度拦截 [${rule.label}]: ${String(rule.pattern)}`,
        );
      }
    }
  });
});

void test.describe('v0.8.040 因果架构图谱真实路径与符号回归校验', () => {
  void test.it('CausalArchData.ts 全部节点声明的 filePath 与 symbolName 100% 真实存在于磁盘源码', () => {
    assert.equal(causalData.CAUSAL_ARCH_NODES.length >= 30, true);

    const seenIds = new Set<string>();
    for (const node of causalData.CAUSAL_ARCH_NODES) {
      assert.equal(seenIds.has(node.id), false, `检测到重复节点 ID: ${node.id}`);
      seenIds.add(node.id);
      assertNodeFileAndSymbolExist(node);
    }

    for (const edge of causalData.CAUSAL_ARCH_EDGES) {
      assert.equal(seenIds.has(edge.source), true, `连线 ${edge.id} 的源节点不存在: ${edge.source}`);
      assert.equal(seenIds.has(edge.target), true, `连线 ${edge.id} 的目标节点不存在: ${edge.target}`);
    }
  });

  void test.it('v0.8.034–v0.8.040 新增的 7 个核心生产模块均已入图且主符号精确匹配', () => {
    for (const spec of REQUIRED_V08040_NODES) {
      const matched = causalData.CAUSAL_ARCH_NODES.find((node) => node.filePath === spec.filePath);
      assert.notEqual(matched, undefined, `架构图谱缺失核心模块节点: ${spec.filePath}`);
      if (matched === undefined) {
        continue;
      }
      assert.equal(
        matched.symbolName,
        spec.symbolName,
        `节点 ${spec.filePath} 主符号名应为 ${spec.symbolName}`,
      );

      const absPath = path.resolve(REPO_ROOT, spec.filePath);
      const fileContent = fs.readFileSync(absPath, 'utf8');
      assert.equal(
        fileContent.includes(spec.symbolName),
        true,
        `磁盘源码 ${spec.filePath} 未包含导出符号 ${spec.symbolName}`,
      );

      const relations = causalData.getNodeCausalRelations(matched.id);
      assert.equal(
        relations.upstream.length + relations.downstream.length > 0,
        true,
        `新增节点 ${matched.id} 不可孤立，必须接入因果执行线`,
      );
    }
  });

  void test.it('CausalArchData.ts 全部节点二维包围盒互不重叠，垂直跨链边不穿卡且前端文案已清洗', () => {
    const nodes = causalData.CAUSAL_ARCH_NODES;
    for (let i = 0; i < nodes.length; i += 1) {
      const nodeA = nodes[i];
      const sizeA = NODE_BOUNDING_SIZE[nodeA.kind];
      const leftA = nodeA.position.x;
      const rightA = leftA + sizeA.width;
      const topA = nodeA.position.y;
      const bottomA = topA + sizeA.height;

      for (let j = i + 1; j < nodes.length; j += 1) {
        const nodeB = nodes[j];
        const sizeB = NODE_BOUNDING_SIZE[nodeB.kind];
        const leftB = nodeB.position.x;
        const rightB = leftB + sizeB.width;
        const topB = nodeB.position.y;
        const bottomB = topB + sizeB.height;

        const overlapX = leftA < rightB && rightA > leftB;
        const overlapY = topA < bottomB && bottomA > topB;
        assert.equal(
          overlapX && overlapY,
          false,
          `节点包围盒发生重叠: ${nodeA.id} (${String(leftA)},${String(topA)}) 与 ${nodeB.id} (${String(leftB)},${String(topB)})`,
        );
      }
    }

    //M 验证 edge-cross-channel-patrol 垂直走廊不穿过任意中间卡片（含 msg-jimumem-client）。
    const botsNode = causalData.getNodeById('msg-bots-model');
    const patrolNode = causalData.getNodeById('patrol-claim-decide');
    assert.notEqual(botsNode, undefined);
    assert.notEqual(patrolNode, undefined);
    if (botsNode !== undefined && patrolNode !== undefined) {
      const botsSize = NODE_BOUNDING_SIZE[botsNode.kind];
      const corridorLeft = botsNode.position.x + botsSize.width * 0.45;
      const corridorRight = botsNode.position.x + botsSize.width * 0.6;
      const corridorTop = botsNode.position.y + botsSize.height;
      const corridorBottom = patrolNode.position.y;

      for (const node of nodes) {
        if (node.id === botsNode.id || node.id === patrolNode.id) {
          continue;
        }
        const size = NODE_BOUNDING_SIZE[node.kind];
        const hitsX = node.position.x < corridorRight && node.position.x + size.width > corridorLeft;
        const hitsY = node.position.y < corridorBottom && node.position.y + size.height > corridorTop;
        assert.equal(
          hitsX && hitsY,
          false,
          `跨主线垂直连线 edge-cross-channel-patrol 穿过中间节点卡片: ${node.id}`,
        );
      }
    }

    //M 验证 edge-channel-9 不再伪串联 JimuMemClient -> BacklinkIndex，且路由与前端文案已清洗。
    const edge9 = causalData.getEdgeById('edge-channel-9');
    assert.notEqual(edge9, undefined);
    assert.notEqual(edge9?.source, 'msg-jimumem-client');

    const causalSource = fs.readFileSync(path.resolve(REPO_ROOT, 'web/CausalArchData.ts'), 'utf8');
    assert.equal(causalSource.includes('worker_relay'), false);
    assert.equal(causalSource.includes('./api/sessions/:id/export'), false);
    assert.equal(causalSource.includes('/api/sessions/:id/export'), true);
    assert.equal(causalSource.includes('FastDecision.ts'), true);
  });
});
