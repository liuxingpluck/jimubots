/**
 * JimuBots v0.8 平台架构 4~6 组块互动教程视图：
 * 离线内置打包进 dist/web/，零外部 CDN，深浅双主题自适应；
 * 按「全景 5 组块」「4 步主链路 & MD5 缓存实演」「4 层同心圆依赖 + 7 图下钻」三视角渐进披露。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as api from './Api.ts';
import * as guideData from './GuideData.ts';
import * as nativeLinks from './NativeLinks.ts';
import type * as types from './Types.ts';

/** 互动教程顶栏 3 个认知视角枚举。 */
export type TutorialTabKey = 'overview' | 'pipeline' | 'layers';

/** MD5 前缀缓存模拟器 3 种演示场景枚举。 */
type CacheSimScenarioKey = 'cold' | 'hit' | 'delta';

/** 同心圆架构 4 层层级标识。 */
type ConcentricLayerId = 'core' | 'base' | 'orchestration' | 'edge';

/** 外部交互引导驱动切换认知视角指令。 */
export interface TutorialTabRequest {
  readonly tab: TutorialTabKey;    /** 目标认知视角键 */
  readonly seq: number;            /** 自增指令序号 */
}

/** TutorialView 组件属性契约。 */
export interface TutorialViewProps {
  readonly active: boolean;                                            /** 当前主模式是否激活 */
  readonly isCompactViewport?: boolean;                                /** 是否为手机端窄屏（< 768px） */
  readonly kernelVersion: string;                                      /** 当前内核版本号 */
  readonly healthOnline: boolean;                                      /** 服务端健康探针状态 */
  readonly botCount: number;                                           /** 已接入可用机器人数量 */
  readonly standaloneWorkbench?: boolean;                              /** 是否处于独立工作台路径 */
  readonly requestedTab?: TutorialTabRequest;                          /** 交互引导触发切换视角指令 */
  readonly completedGuideIds?: readonly string[];                      /** 已掌握的交互引导专题 ID 集合 */
  readonly onNavigateMode: (mode: types.PrimaryConsoleMode) => void;   /** 快捷切换主工作模式回调 */
  readonly onOpenGuideHub?: () => void;                                /** 打开交互引导目录中心回调 */
  readonly onStartGuideTopic?: (topicId: string) => void;              /** 直接启动指定专题实地引导回调 */
}

/** 不可拆分的 5 个原子概念签子定义。 */
interface AtomicConceptItem {
  readonly key: string;        /** 概念英文主键 */
  readonly title: string;      /** 中文简称 */
  readonly summary: string;    /** 一句大白话定义 */
  readonly anchor: string;     /** 核心落盘位置 */
}

/** 全景 5 组块单张大卡数据定义。 */
interface ArchitectureChunkCard {
  readonly id: string;                     /** 组块唯一键 */
  readonly orderTag: string;               /** 序号标签（①..⑤） */
  readonly title: string;                  /** 组块标题 */
  readonly plainText: string;              /** 默认折叠态的一句大白话 */
  readonly statusLabel: string;            /** 真实落盘状态标牌 */
  readonly statusColor: string;            /** AntD Tag 颜色 */
  readonly coreFiles: readonly string[];   /** 核心代码文件清单 */
  readonly contractText: string;           /** 单对象契约与关键接口 */
  readonly redlines: readonly string[];    /** 不可妥协的工程红线 */
}

/** 4 步主链路卡片定义。 */
interface PipelineStepItem {
  readonly stepNo: string;          /** 步骤编号 */
  readonly title: string;           /** 步骤标题 */
  readonly badge: string;           /** 关键机制标签 */
  readonly summary: string;         /** 一句大白话动作 */
  readonly detailPoints: readonly string[];  /** 展开要点 */
}

/** MD5 前缀缓存模拟器场景数据结构。 */
interface CacheSimScenario {
  readonly key: CacheSimScenarioKey;   /** 场景主键 */
  readonly label: string;              /** 切换按钮短名 */
  readonly badge: string;              /** 缓存状态标牌 */
  readonly badgeColor: string;         /** AntD Tag 颜色 */
  readonly md5Head: string;            /** 头部 MD5 指纹示例 */
  readonly hitPercent: number;         /** 命中率百分比 */
  readonly frozenTokens: number;       /** 冻结前缀估算 Token */
  readonly tailTokens: number;         /** 尾部增量估算 Token */
  readonly frozenDesc: string;         /** 头部冻结区说明 */
  readonly tailDesc: string;           /** 尾部增量区说明 */
  readonly takeaway: string;           /** 大白话结论 */
}

/** 4 层同心圆依赖层定义。 */
interface ConcentricLayerMeta {
  readonly id: ConcentricLayerId;          /** 层级唯一键 */
  readonly ringLabel: string;              /** SVG 内展示短名 */
  readonly title: string;                  /** 完整中文标题 */
  readonly depRule: string;                /** 依赖方向铁律 */
  readonly plugins: readonly string[];     /** 本层核心模块/插件 */
  readonly summary: string;                /** 大白话职责说明 */
  readonly accentColor: string;            /** 同心圆高亮色 */
  readonly svgRadius: number;              /** SVG 同心圆半径 */
}

/** 原 7 张架构大图速查索引卡片定义。 */
interface ArchDiagramCard {
  readonly code: string;       /** 图表编号 */
  readonly fileName: string;   /** 对应架构图文件名 */
  readonly title: string;      /** 中文标题 */
  readonly summary: string;    /** 一句话速览 */
}

/** 5 个不可拆分原子概念签子清单。 */
const ATOMIC_CONCEPTS: readonly AtomicConceptItem[] = [
  {
    key: 'Session',
    title: '会话',
    summary: '一次连续对话与工具循环的持久化容器，支持前台秒回与后台节点分叉。',
    anchor: 'src/Sessions.ts',
  },
  {
    key: 'Task',
    title: '任务',
    summary: '管理员与协作 AI 接力推进的一等对象，支持常驻置顶、占坑互斥锁与原子跟帖。',
    anchor: 'src/plugins/ctlist/',
  },
  {
    key: 'Memory',
    title: '记忆',
    summary: '按工作区隔离的长期知识库，FTS5 本地保底 + VGR 向量语义检索无缝降级。',
    anchor: 'src/plugins/memory/',
  },
  {
    key: 'Tool',
    title: '工具',
    summary: '挂在核心骨架总线上的原子能力，写文件与跑命令强制过路径沙箱、命令守卫与审批闸门。',
    anchor: 'src/Tools.ts',
  },
  {
    key: 'Event',
    title: '事件',
    summary: 'Cordis 4 串行拦门关口与广播通知，全量写入单调 seq 轨迹并经 SSE 实时推流。',
    anchor: 'src/plugins/trace/',
  },
];

/** 全景 5 组块卡片数据（排他展开）。 */
const ARCH_CHUNK_CARDS: readonly ArchitectureChunkCard[] = [
  {
    id: 'skeleton',
    orderTag: '①',
    title: '极简核心骨架 ≤600 行',
    plainText: '把底座精简到 Main / Resources / Sessions / Tools 四个骨架文件，去注释纯代码控制在 600 行内。',
    statusLabel: '✅ 已落盘',
    statusColor: 'success',
    coreFiles: ['src/Main.ts', 'src/Resources.ts', 'src/Sessions.ts', 'src/Tools.ts'],
    contractText: '基于 Cordis 4 容器（Service / ctx.provide / ctx.serial / ctx.emit），对外业务一律单对象入参（#783）。',
    redlines: [
      '核心骨架边界：禁止反向依赖 src/plugins/*，仅由 Main.ts 负责装配插件入口',
      '代码风格一致：禁止深层分支嵌套，倡导早返回守卫与清晰纯函数拆分',
      '全仓库通过 lint 规则校验 + typecheck + 单元测试方可交付',
    ],
  },
  {
    id: 'session-swarm',
    orderTag: '②',
    title: '统一会话与后台蜂群',
    plainText: '前台聊天控在 medium 思考上限不卡顿；重活按 turnNodeId 节点分叉进后台蜂群并行干活。',
    statusLabel: '✅ 已落盘',
    statusColor: 'success',
    coreFiles: ['src/Sessions.ts', 'src/plugins/collab/', 'src/plugins/agent-core/'],
    contractText: 'POST ./api/message/async 返回 202 + sessionId，GET ./api/sessions/:id/events 经 fetch SSE 推流并支持停止。',
    redlines: [
      '同工作区写锁互斥（readonly 可并发，write 独占防撞车）',
      '统一 fetch 流式 SSE + Authorization Bearer + ?afterSeq= 断点续传，支持中途停止',
      '会话列表跨端同步（GET ./api/sessions）与主动中止（POST ./api/sessions/:id/stop）',
    ],
  },
  {
    id: 'channels-relay',
    orderTag: '③',
    title: '飞书/Web 渠道与右侧 Relay',
    plainText: '飞书长连接、Web 控制台、独立工作台同源托管在同一 Fastify 5 端口，公网反代自动自适应路径。',
    statusLabel: '🔧 本轮加固中',
    statusColor: 'processing',
    coreFiles: ['src/plugins/feishu/', 'src/plugins/web-api/', 'web/Api.ts', 'web/Main.tsx'],
    contractText: '主服务同源托管 / 与 /workbench/，前端零硬编码根绝对路径，独立工作台自动把 ./api/ 升为 ../api/。',
    redlines: [
      '0 外部 CDN，全静态资源本地打包进 dist/web/ 单二进制离线可用',
      '独立工作台不再反代旧 30184 进程，彻底消除端口漂移',
      '移动端 <768px 自动切换顶部紧凑轨，保证 0 横向溢出',
    ],
  },
  {
    id: 'tasks-vgr',
    orderTag: '④',
    title: '工作清单总控与 VGR 记忆',
    plainText: '主控与协作节点置顶入口一键派活，节点网址直达、单事务原子跟帖、一键本地 JSON 备份留底。',
    statusLabel: '✅ 已落盘',
    statusColor: 'success',
    coreFiles: ['src/plugins/ctlist/', 'src/plugins/memory/', 'web/TasksView.tsx', 'web/WorkspaceView.tsx'],
    contractText: 'POST ./api/tasks/:id/replies 单事务原子追加；GET ./api/tasks/export 导出快照；pinnedEntry/targetAgent/links 一等化。',
    redlines: [
      'humanOnly 硬锁开启后严禁 AI 认领、巡检或代点完成',
      '占坑互斥锁 lockTags 冲突直接返回 409 明细，杜绝多 Bot 撞车',
      '数据库一律 drizzle-orm + schema_version 离线迁移，严禁运行期 ALTER TABLE',
    ],
  },
  {
    id: 'security-shell',
    orderTag: '⑤',
    title: '五道安全防线与热更新壳',
    plainText: '五大安全防线从第 0 天内建在网关与工具层，低思考预审只打分绝不越权，内核热更新一键无感刷新。',
    statusLabel: '✅ 已落盘',
    statusColor: 'success',
    coreFiles: ['src/utils/Security.ts', 'src/plugins/security-gate/', 'src/plugins/trace/', 'src/plugins/programs/'],
    contractText: 'requireVerified 拦截未核验远端请求；配置输出统一脱敏 ***；健康探针每 15s 感知版本号热更新。',
    redlines: [
      '审批防线：杜绝自审批越权；凭证脱敏：改 base_url 禁自动还原复用旧 api_key',
      '路径与命令防线：文件检索逐条 realpath 核验边界；禁止剥离壳元字符绕过白名单',
      '网络出站防线：外链严禁访问内网元数据段 169.254.0.0/16 与本地运维端口段',
    ],
  },
];

/** 4 步主链路数据清单。 */
const PIPELINE_STEPS: readonly PipelineStepItem[] = [
  {
    stepNo: '01',
    title: '① 发话单点进门',
    badge: 'Fastify 5 + 鉴权',
    summary: '用户或管理员从飞书、Web 主控台或独立工作台发话，统一进入单点网关并做身份核验。',
    detailPoints: [
      '本机 127.0.0.1 免令牌直连，远端请求强制核验 Bearer Token（401 自动弹令牌窗）。',
      '异步受理 POST ./api/message/async 秒级返回 202 与 sessionId，绝不卡死 HTTP 连接。',
    ],
  },
  {
    stepNo: '02',
    title: '② 前台 ≤ medium 秒回 & 节点分叉蜂群',
    badge: 'Session Fork + Swarm',
    summary: '前台保持低延迟快速对话；复杂研发或调研按 turnNodeId 分叉成后台蜂群并行执行。',
    detailPoints: [
      '前台会话（front）默认限制思考上限 ≤ medium，确保秒级回应不发呆。',
      '重任务分叉后台会话（background），带 originSessionId 溯源与工作区读写锁防撞车。',
    ],
  },
  {
    stepNo: '03',
    title: '③ 低思考预审 + 人工审批 & 落任务/记忆',
    badge: 'Judge + Approval + Tasks',
    summary: '高危工具先由低思考模型出风险评分卡，再交人工管理员审批拍板，产出沉淀到任务与记忆。',
    detailPoints: [
      '低思考模型只给 risk / score / reason 建议，永远不能自动绕过人工审批闸门。',
      '协作进展通过 POST ./api/tasks/:id/replies 原子落库，长期经验写入 VGR/FTS5 记忆库。',
    ],
  },
  {
    stepNo: '04',
    title: '④ 全量 seq 轨迹快照 & 原路回信',
    badge: 'Trace + SSE + Blob',
    summary: '每一步模型思考、工具入参与上下文装配都打单调 seq 序号，实时推送并原路回信。',
    detailPoints: [
      '大段 Prompt 与工具输出按 SHA-256 哈希去重存 blob，前端点击按需懒加载且内存缓存。',
      '断线后凭 ?afterSeq= 自动断点续传，不丢事件、不重放已读帧。',
    ],
  },
];

/** MD5 前缀缓存模拟器 3 种对比场景。 */
const CACHE_SIM_SCENARIOS: Readonly<Record<CacheSimScenarioKey, CacheSimScenario>> = {
  cold: {
    key: 'cold',
    label: '第 1 轮冷启动冻结',
    badge: 'COLD · 0% 命中',
    badgeColor: 'default',
    md5Head: 'md5:9f3a81c4',
    hitPercent: 0,
    frozenTokens: 4800,
    tailTokens: 320,
    frozenDesc: '系统基因 + 工具声明 + 工作区静态锚点首次拼装，算 MD5 并原地冻结为稳定前缀。',
    tailDesc: '用户第 1 轮原始提问（首次写入，尚未形成上游 KV Cache）。',
    takeaway: '冷启动只付出一次前缀写入成本，从这一轮起头部结构就锁定不动了。',
  },
  hit: {
    key: 'hit',
    label: '第 2~N 轮 MD5 命中 96% Cache',
    badge: 'CACHE HIT · 96%',
    badgeColor: 'success',
    md5Head: 'md5:9f3a81c4 (一致)',
    hitPercent: 96,
    frozenTokens: 7680,
    tailTokens: 320,
    frozenDesc: '系统前缀 + 历史对话一字不改，MD5 校验完全一致，直接吃满上游 96% Prompt Cache 折扣。',
    tailDesc: '仅增量追加本轮新消息与最新工具回执（只花极小尾部 Token 费用）。',
    takeaway: '严禁把当前时间戳或抖动变量塞进头部，这就是省下 90%+ 模型成本与延迟的秘诀。',
  },
  delta: {
    key: 'delta',
    label: '基因改盘尾部追加 <context-delta>',
    badge: 'DELTA 保缓存 · 88%',
    badgeColor: 'processing',
    md5Head: 'md5:9f3a81c4 (头部未破)',
    hitPercent: 88,
    frozenTokens: 7680,
    tailTokens: 980,
    frozenDesc: '哪怕中途切换了工作区、热改了规则或注入新记忆，也绝不回头改已冻结的头部前缀！',
    tailDesc: '把变化量封装成 <context-delta> 增量块追加在对话尾部，既立刻生效又保住 88% 旧缓存。',
    takeaway: '头部永不回改 + 尾部 <context-delta> 增量声明 = 动态改盘与高缓存命中率兼得。',
  },
};

/** 4 层同心圆依赖层级清单（外圈→内圈严格单向）。 */
const CONCENTRIC_LAYERS: readonly ConcentricLayerMeta[] = [
  {
    id: 'edge',
    ringLabel: '4 渠道与壳',
    title: '第 4 圈 · 渠道与外壳（接入层）',
    depRule: '依赖：第 3 / 2 / 1 圈（最外层入口，不被任何内圈反向导入）',
    plugins: ['feishu', 'web-api', 'relay', 'Tauri Shell'],
    summary: '承接飞书长连接、Fastify Web REST/SSE、独立工作台静态托管、右侧 Relay 透传与桌面热更新壳。',
    accentColor: '#38bdf8',
    svgRadius: 146,
  },
  {
    id: 'orchestration',
    ringLabel: '3 编排安全',
    title: '第 3 圈 · 编排与安全（业务大脑）',
    depRule: '依赖：仅向内依赖第 2 圈底座与第 1 圈核心骨架',
    plugins: ['bots', 'tasks', 'memory', 'swarm', 'approval', 'context-fit', 'trace'],
    summary: '负责机器人路由、工作清单总控、VGR/FTS5 记忆、蜂群分叉与锁、低思考预审与人工审批、MD5 缓存装配、全量轨迹。',
    accentColor: '#818cf8',
    svgRadius: 110,
  },
  {
    id: 'base',
    ringLabel: '2 底座',
    title: '第 2 圈 · 基础设施底座（资源服务）',
    depRule: '依赖：仅向内依赖第 1 圈核心骨架与安全工具',
    plugins: ['db (drizzle-orm)', 'workspaces (沙箱校验)', 'programs'],
    summary: '提供 SQLite/多库边界隔离与 schema_version 守卫、授权工作区边界校验、托管外部程序进程管理。',
    accentColor: '#34d399',
    svgRadius: 74,
  },
  {
    id: 'core',
    ringLabel: '1 核心骨架',
    title: '圆心 · 核心骨架边界（0 插件依赖）',
    depRule: '零向外依赖：严禁反向 import 任何 src/plugins/* 插件代码',
    plugins: ['src/Main.ts', 'src/Resources.ts', 'src/Sessions.ts', 'src/Tools.ts'],
    summary: '基于 Cordis 4 容器的极简骨架（纯代码 ≤ 600 行），只定义资源、会话、工具与事件契约。',
    accentColor: '#fbbf24',
    svgRadius: 38,
  },
];

/** 原 7 张架构图速查索引（点击直达 ./arch/）。 */
const ARCH_DIAGRAM_CARDS: readonly ArchDiagramCard[] = [
  {
    code: '图 01',
    fileName: 'arch-01-four-domains.png',
    title: '四大核心域总览',
    summary: '骨架、会话、任务/记忆、安全四块地盘一眼分清。',
  },
  {
    code: '图 02',
    fileName: 'arch-02-channels-and-sessions.png',
    title: '渠道、会话与蜂群分叉',
    summary: '飞书/Web 同源进门、前台秒回与后台分叉并行。',
  },
  {
    code: '图 03',
    fileName: 'arch-03-context-trace-md5.png',
    title: '上下文装配与 MD5 缓存',
    summary: '头部冻结 + 尾部 <context-delta> 与去重快照。',
  },
  {
    code: '图 04',
    fileName: 'arch-04-minimal-events-matrix.png',
    title: '极简事件矩阵',
    summary: 'Cordis 4 串行拦门关口（serial）与通知（emit）全表。',
  },
  {
    code: '图 05',
    fileName: 'arch-05-redteam-v2-simplified.png',
    title: '架构精简演进',
    summary: '如何从臃肿老骨架瘦身到 ≤600 行极简内核。',
  },
  {
    code: '图 06',
    fileName: 'arch-06-plugins-catalog.png',
    title: '插件目录与同心圆依赖',
    summary: '13+ 插件按四层同心圆严格单向装配清单。',
  },
  {
    code: '图 07',
    fileName: 'arch-07-security-sec01-sec05.png',
    title: '五道安全防线全景',
    summary: '审批、脱敏、路径越界、命令白名单、外链防 SSRF。',
  },
];

/**
 * 解析 `./arch/` 相对链接，适配主控台路径与独立工作台子路径。
 * @param standaloneWorkbench 是否处于独立工作台模式。
 * @returns 适配当前路径深度的架构图谱入口链接。
 */
function getArchGalleryHref(standaloneWorkbench?: boolean): string {
  if (standaloneWorkbench === true || api.isStandaloneWorkbenchPath()) return '../arch/';

  return './arch/';
}

/**
 * 渲染 JimuBots v0.8 架构 4~6 组块互动教程视图。
 * @param props 实时运行指标与模式切换回调。
 * @returns 互动架构教程完整视图 DOM。
 */
export function TutorialView(props: TutorialViewProps): react.JSX.Element {
  const [activeTab, setActiveTab] = react.useState<TutorialTabKey>('overview');
  const [selectedConceptKey, setSelectedConceptKey] = react.useState<string>('Session');
  const [expandedChunkId, setExpandedChunkId] = react.useState<string | undefined>('skeleton');
  const [cacheScenarioKey, setCacheScenarioKey] = react.useState<CacheSimScenarioKey>('hit');
  const [selectedLayerId, setSelectedLayerId] = react.useState<ConcentricLayerId>('core');

  //M 响应交互引导驱动的认知视角自动切换，确保目标同心圆或组块锚点已挂载到 DOM。
  react.useEffect(() => {
    if (props.requestedTab === undefined) return;

    setActiveTab(props.requestedTab.tab);
  }, [props.requestedTab]);

  const completedGuideSet = react.useMemo(
    () => new Set(props.completedGuideIds ?? []),
    [props.completedGuideIds],
  );

  const archHref = getArchGalleryHref(props.standaloneWorkbench);
  const selectedConcept =
    ATOMIC_CONCEPTS.find((conceptEntry) => conceptEntry.key === selectedConceptKey) ?? ATOMIC_CONCEPTS[0];
  const activeCacheScenario = CACHE_SIM_SCENARIOS[cacheScenarioKey];
  const activeLayer =
    CONCENTRIC_LAYERS.find((layerEntry) => layerEntry.id === selectedLayerId) ?? CONCENTRIC_LAYERS[3];

  const totalSimTokens = activeCacheScenario.frozenTokens + activeCacheScenario.tailTokens;
  const frozenRatioPercent = Math.round((activeCacheScenario.frozenTokens / Math.max(1, totalSimTokens)) * 100);
  const tailRatioPercent = Math.max(8, 100 - frozenRatioPercent);

  let healthTagColor = 'error';
  let healthTagLabel = '离线';
  if (props.healthOnline) {
    healthTagColor = 'success';
    healthTagLabel = '在线运行中';
  }

  let tutorialTabOptions: Array<{ readonly label: string; readonly value: TutorialTabKey }> = [
    { label: '🗺️ 全景 5 组块', value: 'overview' },
    { label: '🧭 4 步主链路 & 缓存实演', value: 'pipeline' },
    { label: '🧅 4 层同心圆依赖 + 7 图下钻', value: 'layers' },
  ];
  if (props.isCompactViewport === true) {
    tutorialTabOptions = [
      { label: '🗺️ 5 组块', value: 'overview' },
      { label: '🧭 主链路', value: 'pipeline' },
      { label: '🧅 同心圆', value: 'layers' },
    ];
  }

  return (
    <div className="jb-tutorial-shell" data-active={props.active}>
      {/* 顶部实况横幅 */}
      <header className="jb-tutorial-banner" data-tour="tut-status-banner">
        <div className="jb-tutorial-banner__info">
          <div className="jb-tutorial-banner__title-row">
            <span className="jb-mode-header__title">🧭 JimuBots v0.8 架构速通教程</span>
            <antd.Tag color="blue" style={{ marginInlineEnd: 0 }}>
              内核 v{props.kernelVersion}
            </antd.Tag>
            <antd.Tag color={healthTagColor} style={{ marginInlineEnd: 0 }}>
              {healthTagLabel}
            </antd.Tag>
          </div>
          <div className="jb-tutorial-banner__metrics">
            <span className="jb-mono-chip">核心骨架：≤ 600 行（安全绿区）</span>
            <span className="jb-mono-chip">已接入机器人：{String(props.botCount)} 个</span>
            <span className="jb-mono-chip">离线内置 · 永不 404</span>
          </div>
        </div>

        <div className="jb-tutorial-banner__actions">
          {props.onOpenGuideHub !== undefined && (
            <antd.Button
              size="small"
              type="primary"
              icon={<antdIcons.AimOutlined />}
              onClick={props.onOpenGuideHub}
            >
              🔦 交互式实地引导
            </antd.Button>
          )}
          <antd.Button
            size="small"
            icon={<antdIcons.CompassOutlined />}
            onClick={() => {
              void nativeLinks.openExternalUrl(archHref, {
                title: 'v0.8 架构图谱总览',
                kindHint: 'same_origin',
              });
            }}
          >
            🗺️ 打开原 7 张大图
          </antd.Button>
          <antd.Button
            size="small"
            icon={<antdIcons.CheckSquareOutlined />}
            onClick={() => props.onNavigateMode('tasks')}
          >
            📋 回到工作清单
          </antd.Button>
        </div>
      </header>

      {/* 3 个顶栏认知视角切换（手机端单行均分不爆宽） */}
      <div className="jb-tutorial-nav" data-tour="tut-view-tabs">
        <antd.Segmented
          block={props.isCompactViewport === true}
          value={activeTab}
          options={tutorialTabOptions}
          onChange={(nextVal) => {
            if (nextVal === 'pipeline' || nextVal === 'layers') {
              setActiveTab(nextVal);
              return;
            }
            setActiveTab('overview');
          }}
        />
      </div>

      {/* 主滚动画布 */}
      <div className="jb-tutorial-body">
        <div className="jb-tutorial-inner">
          {/* 轻量交互式引导专题直达条：点击任意专题立刻开启聚光灯实地演练 */}
          {props.onStartGuideTopic !== undefined && (
            <section className="jb-tut-guide-strip" aria-label="交互式实地引导专题快捷入口">
              <div className="jb-tut-guide-strip__head">
                <span className="jb-tut-guide-strip__label">
                  <antdIcons.AimOutlined /> 交互式实地引导（点任一专题直接聚光灯带你操作）：
                </span>
                {props.onOpenGuideHub !== undefined && (
                  <button
                    type="button"
                    className="jb-tut-guide-strip__all"
                    onClick={props.onOpenGuideHub}
                  >
                    全部目录 / 搜关键词 →
                  </button>
                )}
              </div>
              <div className="jb-tut-guide-strip__pills">
                {guideData.GUIDE_TOPICS.map((topicItem) => {
                  const isDoneTopic = completedGuideSet.has(topicItem.id);
                  return (
                    <button
                      key={topicItem.id}
                      type="button"
                      className="jb-tut-guide-pill"
                      data-completed={isDoneTopic}
                      onClick={() => props.onStartGuideTopic?.(topicItem.id)}
                    >
                      <span>{topicItem.title}</span>
                      {isDoneTopic && <antdIcons.CheckCircleFilled className="jb-tut-guide-pill__check" />}
                    </button>
                  );
                })}
              </div>
            </section>
          )}
          {/* 视角 1：全景 5 组块 */}
          {activeTab === 'overview' && (
            <div className="jb-tutorial-section">
              <section className="jb-tut-atoms-card" aria-label="5 个原子概念">
                <div className="jb-tut-section-head">
                  <span className="jb-tut-section-title">先记 5 个最小原子概念（点一下看大白话）</span>
                  <span className="jb-mono-chip">5 组块工作记忆模型</span>
                </div>
                <div className="jb-tut-atoms-chips">
                  {ATOMIC_CONCEPTS.map((conceptEntry) => {
                    const isSelected = conceptEntry.key === selectedConceptKey;
                    let chipClass = 'jb-tut-atom-chip';
                    if (isSelected) {
                      chipClass = 'jb-tut-atom-chip jb-tut-atom-chip--active';
                    }
                    return (
                      <button
                        key={conceptEntry.key}
                        type="button"
                        className={chipClass}
                        onClick={() => setSelectedConceptKey(conceptEntry.key)}
                      >
                        <strong>{conceptEntry.key}</strong>
                        <span>{conceptEntry.title}</span>
                      </button>
                    );
                  })}
                </div>
                {selectedConcept !== undefined && (
                  <div className="jb-tut-atom-detail">
                    <span className="jb-tut-atom-detail__text">
                      <strong>
                        {selectedConcept.key}（{selectedConcept.title}）：
                      </strong>
                      {selectedConcept.summary}
                    </span>
                    <span className="jb-mono-chip">{selectedConcept.anchor}</span>
                  </div>
                )}
              </section>

              <section
                className="jb-tut-chunks-grid"
                data-tour="tut-five-chunks"
                aria-label="全景 5 组块架构卡片"
              >
                {ARCH_CHUNK_CARDS.map((chunkCard) => {
                  const isExpanded = expandedChunkId === chunkCard.id;
                  let cardClass = 'jb-tut-chunk-card';
                  if (isExpanded) {
                    cardClass = 'jb-tut-chunk-card jb-tut-chunk-card--expanded';
                  }
                  let toggleIcon = <antdIcons.RightOutlined />;
                  if (isExpanded) {
                    toggleIcon = <antdIcons.DownOutlined />;
                  }
                  return (
                    <article key={chunkCard.id} className={cardClass}>
                      <button
                        type="button"
                        className="jb-tut-chunk-card__head"
                        aria-expanded={isExpanded}
                        onClick={() => {
                          if (isExpanded) {
                            setExpandedChunkId(undefined);
                            return;
                          }
                          setExpandedChunkId(chunkCard.id);
                        }}
                      >
                        <div className="jb-tut-chunk-card__left">
                          <span className="jb-tut-chunk-order">{chunkCard.orderTag}</span>
                          <div className="jb-tut-chunk-titles">
                            <div className="jb-tut-chunk-title-row">
                              <strong>{chunkCard.title}</strong>
                              <antd.Tag color={chunkCard.statusColor} style={{ marginInlineEnd: 0 }}>
                                {chunkCard.statusLabel}
                              </antd.Tag>
                            </div>
                            <p className="jb-tut-chunk-plain">{chunkCard.plainText}</p>
                          </div>
                        </div>
                        <span className="jb-tut-chunk-arrow">{toggleIcon}</span>
                      </button>

                      {isExpanded && (
                        <div className="jb-tut-chunk-card__body">
                          <div className="jb-tut-chunk-row">
                            <span className="jb-tut-chunk-label">核心文件</span>
                            <div className="jb-tut-file-chips">
                              {chunkCard.coreFiles.map((filePath) => (
                                <span key={filePath} className="jb-mono-chip">
                                  {filePath}
                                </span>
                              ))}
                            </div>
                          </div>
                          <div className="jb-tut-chunk-row">
                            <span className="jb-tut-chunk-label">单对象契约</span>
                            <span className="jb-tut-chunk-val">{chunkCard.contractText}</span>
                          </div>
                          <div className="jb-tut-chunk-row">
                            <span className="jb-tut-chunk-label">工程红线</span>
                            <ul className="jb-tut-redline-list">
                              {chunkCard.redlines.map((lineText) => (
                                <li key={lineText}>{lineText}</li>
                              ))}
                            </ul>
                          </div>
                        </div>
                      )}
                    </article>
                  );
                })}
              </section>
            </div>
          )}

          {/* 视角 2：4 步主链路 & MD5 缓存实演 */}
          {activeTab === 'pipeline' && (
            <div className="jb-tutorial-section">
              <div className="jb-tut-pipeline-grid">
                {PIPELINE_STEPS.map((stepCard) => (
                  <article key={stepCard.stepNo} className="jb-tut-step-card">
                    <div className="jb-tut-step-card__head">
                      <span className="jb-tut-step-no">STEP {stepCard.stepNo}</span>
                      <antd.Tag color="blue" style={{ marginInlineEnd: 0 }}>
                        {stepCard.badge}
                      </antd.Tag>
                    </div>
                    <h3 className="jb-tut-step-title">{stepCard.title}</h3>
                    <p className="jb-tut-step-summary">{stepCard.summary}</p>
                    <ul className="jb-tut-redline-list">
                      {stepCard.detailPoints.map((pointText) => (
                        <li key={pointText}>{pointText}</li>
                      ))}
                    </ul>
                  </article>
                ))}
              </div>

              {/* 交互式 MD5 前缀缓存模拟器 */}
              <section className="jb-tut-cache-sim" aria-label="交互式 MD5 前缀缓存模拟器">
                <div className="jb-tut-section-head">
                  <span className="jb-tut-section-title">
                    <antdIcons.ThunderboltOutlined /> 交互式 MD5 前缀缓存模拟器（点切换对比）
                  </span>
                  <antd.Tag color={activeCacheScenario.badgeColor} style={{ marginInlineEnd: 0 }}>
                    {activeCacheScenario.badge}
                  </antd.Tag>
                </div>

                <div className="jb-tut-sim-tabs">
                  {(['cold', 'hit', 'delta'] as const).map((scKey) => {
                    const scItem = CACHE_SIM_SCENARIOS[scKey];
                    const isCurrent = cacheScenarioKey === scKey;
                    let tabClass = 'jb-tut-sim-btn';
                    if (isCurrent) {
                      tabClass = 'jb-tut-sim-btn jb-tut-sim-btn--active';
                    }
                    return (
                      <button
                        key={scKey}
                        type="button"
                        className={tabClass}
                        onClick={() => setCacheScenarioKey(scKey)}
                      >
                        {scItem.label}
                      </button>
                    );
                  })}
                </div>

                <div className="jb-tut-sim-visual">
                  <div className="jb-tut-sim-bar" role="img" aria-label="头部冻结区与尾部增量区占比图">
                    <div
                      className="jb-tut-sim-bar__frozen"
                      style={{ width: `${String(frozenRatioPercent)}%` }}
                    >
                      <span>头部冻结区 ({activeCacheScenario.md5Head})</span>
                      <span>{String(activeCacheScenario.frozenTokens)} tok</span>
                    </div>
                    <div
                      className="jb-tut-sim-bar__tail"
                      style={{ width: `${String(tailRatioPercent)}%` }}
                    >
                      <span>尾部增量</span>
                      <span>{String(activeCacheScenario.tailTokens)} tok</span>
                    </div>
                  </div>

                  <div className="jb-tut-sim-compare">
                    <div className="jb-tut-sim-box jb-tut-sim-box--frozen">
                      <strong>🧊 头部冻结区（Frozen Prefix）</strong>
                      <p>{activeCacheScenario.frozenDesc}</p>
                    </div>
                    <div className="jb-tut-sim-box jb-tut-sim-box--tail">
                      <strong>⚡ 尾部增量区（Tail / &lt;context-delta&gt;）</strong>
                      <p>{activeCacheScenario.tailDesc}</p>
                    </div>
                  </div>

                  <div className="jb-tut-sim-meter">
                    <div className="jb-tut-sim-meter__head">
                      <span>上游 Prompt Cache 命中率</span>
                      <strong>{String(activeCacheScenario.hitPercent)}%</strong>
                    </div>
                    <antd.Progress
                      percent={activeCacheScenario.hitPercent}
                      size="small"
                      showInfo={false}
                      strokeColor="#34d399"
                    />
                    <div className="jb-tut-sim-takeaway">
                      <antdIcons.BulbOutlined /> {activeCacheScenario.takeaway}
                    </div>
                  </div>
                </div>
              </section>
            </div>
          )}

          {/* 视角 3：4 层同心圆依赖 + 7 图下钻 */}
          {activeTab === 'layers' && (
            <div className="jb-tutorial-section">
              <section
                className="jb-tut-layers-panel"
                data-tour="tut-onion-layers"
                aria-label="4 层同心圆依赖交互图"
              >
                <div className="jb-tut-svg-box">
                  <svg
                    viewBox="0 0 340 340"
                    className="jb-tut-concentric-svg"
                    role="img"
                    aria-label="JimuBots 4 层同心圆单向依赖图"
                  >
                    {CONCENTRIC_LAYERS.map((layerItem) => {
                      const isActiveLayer = layerItem.id === selectedLayerId;
                      let fillOpacity = 0.12;
                      let strokeWidth = 1.6;
                      if (isActiveLayer) {
                        fillOpacity = 0.28;
                        strokeWidth = 3;
                      }
                      const labelY = 170 - layerItem.svgRadius + 18;
                      return (
                        <g
                          key={layerItem.id}
                          className="jb-tut-ring-group"
                          onClick={() => setSelectedLayerId(layerItem.id)}
                        >
                          <circle
                            cx={170}
                            cy={170}
                            r={layerItem.svgRadius}
                            fill={layerItem.accentColor}
                            fillOpacity={fillOpacity}
                            stroke={layerItem.accentColor}
                            strokeWidth={strokeWidth}
                          />
                          <text
                            x={170}
                            y={labelY}
                            textAnchor="middle"
                            className="jb-tut-ring-label"
                          >
                            {layerItem.ringLabel}
                          </text>
                        </g>
                      );
                    })}
                    <text x={170} y={175} textAnchor="middle" className="jb-tut-ring-core-sub">
                      ≤600行
                    </text>
                  </svg>

                  <div className="jb-tut-layer-pills">
                    {CONCENTRIC_LAYERS.map((layerItem) => {
                      const isCurrent = layerItem.id === selectedLayerId;
                      let btnClass = 'jb-tut-sim-btn';
                      if (isCurrent) {
                        btnClass = 'jb-tut-sim-btn jb-tut-sim-btn--active';
                      }
                      return (
                        <button
                          key={layerItem.id}
                          type="button"
                          className={btnClass}
                          onClick={() => setSelectedLayerId(layerItem.id)}
                        >
                          {layerItem.ringLabel}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {activeLayer !== undefined && (
                  <div className="jb-tut-layer-detail">
                    <div className="jb-tut-layer-detail__head">
                      <span
                        className="jb-tut-layer-dot"
                        style={{ backgroundColor: activeLayer.accentColor }}
                      />
                      <h3>{activeLayer.title}</h3>
                    </div>
                    <antd.Alert
                      type="info"
                      showIcon
                      icon={<antdIcons.ApartmentOutlined />}
                      message={activeLayer.depRule}
                    />
                    <p className="jb-tut-layer-summary">{activeLayer.summary}</p>
                    <div className="jb-tut-chunk-row">
                      <span className="jb-tut-chunk-label">本层插件 / 模块</span>
                      <div className="jb-tut-file-chips">
                        {activeLayer.plugins.map((pluginName) => (
                          <antd.Tag key={pluginName} color="geekblue" style={{ marginInlineEnd: 0 }}>
                            {pluginName}
                          </antd.Tag>
                        ))}
                      </div>
                    </div>
                  </div>
                )}
              </section>

              {/* 原 7 张架构图速查索引 */}
              <section className="jb-tut-diagrams-section" aria-label="原 7 张架构大图速查索引">
                <div className="jb-tut-section-head">
                  <span className="jb-tut-section-title">
                    <antdIcons.ReadOutlined /> 原 7 张架构大图速查索引（点击直达 {archHref}）
                  </span>
                  <antd.Button
                    size="small"
                    type="link"
                    icon={<antdIcons.ExportOutlined />}
                    onClick={() => {
                      void nativeLinks.openExternalUrl(archHref, {
                        title: 'v0.8 架构图谱总览',
                        kindHint: 'same_origin',
                      });
                    }}
                  >
                    新窗口打开图谱总览
                  </antd.Button>
                </div>

                <div className="jb-tut-diagrams-grid">
                  {ARCH_DIAGRAM_CARDS.map((diagramItem) => (
                    <a
                      key={diagramItem.fileName}
                      href={archHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="jb-tut-diagram-card"
                      onClick={(ev) => {
                        ev.preventDefault();
                        void nativeLinks.openExternalUrl(archHref, {
                          title: diagramItem.title,
                          kindHint: 'same_origin',
                        });
                      }}
                    >
                      <div className="jb-tut-diagram-card__top">
                        <span className="jb-mono-chip">{diagramItem.code}</span>
                        <antdIcons.ExportOutlined className="jb-tut-diagram-card__ext" />
                      </div>
                      <strong className="jb-tut-diagram-card__title">{diagramItem.title}</strong>
                      <span className="jb-tut-diagram-card__desc">{diagramItem.summary}</span>
                      <span className="jb-tut-diagram-card__file">{diagramItem.fileName}</span>
                    </a>
                  ))}
                </div>
              </section>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
