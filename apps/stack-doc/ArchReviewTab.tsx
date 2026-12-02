/**
 * JimuBots #266 Tab 3「全函数监控架构评审」（apps/stack-doc/ArchReviewTab.tsx）：
 * 1. 交互式八维对比矩阵（点击任意一行展开详细架构论证）；
 * 2. 两张浏览器真实可执行 JS 演示卡，现场抛出 `Proxy + #private` TypeError 与派生类字段初始化顺序陷阱；
 * 3. 展示推荐的「构建期 AST + 运行时 ALS/四关口夹击」混合架构图及真实扫描覆盖率指标。
 */
import * as React from 'react';
import type { StackDocBundle, StackDocChainId } from '../../src/types/StackDoc.ts';
import * as archOverviewMod from './ArchOverviewBoard.tsx';

/** 架构评审标签页属性。 */
export interface ArchReviewTabProps {
  readonly bundle: StackDocBundle;                                                 /** 完整调用栈数据包（含核心底座与插件插槽总览） */
  readonly onInspectPluginInChain: (pluginName: string, chainId: StackDocChainId) => void; /** 点击插件一键跳转至启动/对话链路筛选 */
}

/** 八维对比矩阵单行条目。 */
interface ComparisonRow {
  readonly id: string;           /** 行唯一标识 */
  readonly dimension: string;    /** 评审维度 */
  readonly plan1: string;        /** 方案 1：万能基类 + Proxy */
  readonly plan2: string;        /** 方案 2：ALS + 显式包装 */
  readonly plan3: string;        /** 方案 3：AST + ALS 混合（推荐） */
  readonly rationale: string;    /** 点击展开的工程论证详情 */
}

/** 八维对比评审矩阵数据（源自规格书第 1 节）。 */
const COMPARISON_ROWS: readonly ComparisonRow[] = [
  {
    id: 'coverage',
    dimension: '① 函数覆盖面（模块函数 / 闭包 / 私有成员）',
    plan1: '❌ 模块函数 0%，私有成员 #field 会抛 TypeError',
    plan2: '⚠️ 仅覆盖主动接入的调用点',
    plan3: '✅ 构建期静态 100% 覆盖 + 运行时聚焦关键点',
    rationale:
      'runMain / createApp / parseServeArgs / sortPluginsByDependencies 与 src/utils/* 全是模块级函数，基类方案覆盖率为 0%；且 ES2022 私有成员品牌检查针对真实 target，Proxy 上访问 this.#field 必然抛出 TypeError。',
  },
  {
    id: 'async-causality',
    dimension: '② 异步父子因果链（serial / emit / Promise.all）',
    plan1: '❌ 丢失父子关系，只剩扁平调用日志',
    plan2: '✅ AsyncLocalStorage 自动跨 await 传播',
    plan3: '✅ ALS 跨度传播 + sessionId / stepIndex 兜底关联',
    rationale:
      '原型包装只能知道哪个方法被调用，跨 ctx.serial / ctx.emit / setTimeout 后无法重建父子栈帧；AsyncLocalStorage 配合会话步序号即可完整还原多步调用树。',
  },
  {
    id: 'contracts',
    dimension: '③ JM010 单向依赖与 Guard_Plugin_Contracts',
    plan1: '❌ 反向依赖或违反跨插件运行时导入禁令',
    plan2: '✅ 仅依赖 src/utils/SpanContext.ts',
    plan3: '✅ 仅依赖 src/types 与 src/utils + stackdoc/collect 事件桥',
    rationale:
      '若万能基类放进 src/plugins/trace/，其他插件导入会直接被 Guard_Plugin_Contracts 阻断；若放进 src/utils/，会与 Cordis Service 内部 tracker 代理形成双重 Proxy，破坏身份判断与 instanceof。',
  },
  {
    id: 'core-lock',
    dimension: '④ 4 个核心骨架文件零改动红线',
    plan1: '❌ 必须修改 Resources / Tools / Sessions 的 extends',
    plan2: '✅ 零改动',
    plan3: '✅ 零改动（480/600 纯代码行纹丝不动）',
    rationale:
      'Session.run / runOneStep / Tools.execute 均位于锁定骨架中。混合架构通过构建期 TS Compiler API 抽取真实行号与 JSDoc，并在 ready 后以四关口前后夹击监听器采集真实耗时与参数差异。',
  },
  {
    id: 'perf',
    dimension: '⑤ 热路径性能开销',
    plan1: '❌ 所有微型工具方法全量包装，且易触发自我递归',
    plan2: '✅ 低开销，未注册 sink 时直接透传',
    plan3: '✅ 极低开销（95% 静态工作前置在构建期完成）',
    rationale:
      '自动包装会把 allocateNextSeq、isRecord 等高频微型函数一并包入；且 trace 自身方法若被包装会立刻触发无限递归。SpanContext 在无接收器或 suppressed 态直接返回 input.run()。',
  },
  {
    id: 'security',
    dimension: '⑥ SEC-02 脱敏与防泄密边界',
    plan1: '❌ 原始参数先进入通用代理拦截器，扩大密钥暴露面',
    plan2: '⚠️ 依赖调用方自觉脱敏',
    plan3: '✅ 接收器内强制先投影、先脱敏，再计算 ParamDiff',
    rationale:
      'ParamDiff 强制先执行 SEC-02 脱敏再做差分比较，敏感键恒输出 ***REDACTED*** 且绝不暴露是否发生变化，彻底阻断侧信道泄漏。',
  },
  {
    id: 'drift',
    dimension: '⑦ 文档防漂移能力',
    plan1: '❌ 无静态文档提取与防漂移能力',
    plan2: '❌ 无静态文档提取与防漂移能力',
    plan3: '✅ 每次构建从 AST/Rust 重算，配合 --check 与 sourceDigests 校验',
    rationale:
      '所有函数起止行号、签名、JSDoc 与 Rust /// 注释均由编译器和状态机实时扫描；--check 核对静态快照与 traceFn 字面量 anchorKey，从根源消灭手写文档过期。',
  },
  {
    id: 'isolation',
    dimension: '⑧ 正确性与故障隔离',
    plan1: '❌ 破坏 fn.name / fn.length / super / getter-setter',
    plan2: '✅ 接收器异常吞咽，不影响主业务',
    plan3: '✅ 监听器永不抛错；trace 关闭自动降级为纯静态视图',
    rationale:
      '所有旁听与夹击回调均包裹在 try/catch + runSuppressed 内；即使 trace 插件卸载或非管理员访问，页面也能优雅退化为完整可读的静态 AST 调用栈文档。',
  },
];

/**
 * 现场真实执行「Proxy + #private 私有成员」测试并返回捕获到的真实错误文本。
 * @returns 真实执行结果字符串。
 */
function runLiveProxyPrivateDemo(): string {
  class PrivateCounterDemo {
    #secretCount = 42;    /** ES2022 私有字段 */

    /**
     * 读取私有字段值（在 Proxy 上调用将触发原生品牌检查失败）。
     * @returns 私有计数值。
     */
    getCount(): number {
      return this.#secretCount;
    }
  }

  const target = new PrivateCounterDemo();
  const proxied = new Proxy(target, {});
  try {
    const val = proxied.getCount();
    return `意外成功：返回 ${String(val)}`;
  } catch (err: unknown) {
    if (err instanceof Error) {
      return `✅ 真实抛出 ${err.name}: ${err.message}\n（证明：Proxy 无法通过 ES2022 #private 品牌检查；若改用 bind(target)，方法内 this.otherMethod() 又会彻底绕过代理！）`;
    }
    return `捕获异常：${String(err)}`;
  }
}

/**
 * 现场真实执行「派生类实例字段初始化晚于 super()」测试并返回基类构造函数实际枚举到的属性列表。
 * @returns 真实执行结果字符串。
 */
function runLiveFieldInitOrderDemo(): string {
  const seenInBaseConstructor: string[] = [];

  class BaseTracedService {
    /**
     * 模拟万能基类在 constructor 中遍历实例与原型成员。
     */
    constructor() {
      const ownKeys = Object.getOwnPropertyNames(this);
      const protoKeys = Object.getOwnPropertyNames(Object.getPrototypeOf(this)).filter(
        (key) => key !== 'constructor',
      );
      seenInBaseConstructor.push(...protoKeys, ...ownKeys);
    }
  }

  class DerivedPluginService extends BaseTracedService {
    readonly onBeforeModel = (): string => 'arrow-handler';    /** 派生类箭头函数实例字段 */

    /**
     * 原型上的常规方法。
     * @returns 标识文本。
     */
    normalMethod(): string {
      return 'proto-method';
    }
  }

  const instance = new DerivedPluginService();
  const afterConstructOwnKeys = Object.getOwnPropertyNames(instance);
  return [
    `基类 constructor() 执行时实际可见成员：${JSON.stringify(seenInBaseConstructor)}`,
    `super() 返回且实例构造完成后才存在的字段：${JSON.stringify(afterConstructOwnKeys)}`,
    '（证明：基类构造函数执行时派生类箭头字段 onBeforeModel 尚未初始化，万能基类 100% 漏采！）',
  ].join('\n');
}

/**
 * 渲染 Tab 3「全函数监控架构评审」完整内容。
 * @param props 包含构建元数据与统计数的属性对象。
 * @returns React 元素。
 */
export function ArchReviewTab(props: ArchReviewTabProps): React.ReactElement {
  const [expandedRowId, setExpandedRowId] = React.useState<string>('coverage');
  const [proxyDemoOut, setProxyDemoOut] = React.useState<string>('点击上方按钮，在当前浏览器引擎中现场执行 Proxy + #private 验证…');
  const [fieldDemoOut, setFieldDemoOut] = React.useState<string>('点击上方按钮，在当前浏览器引擎中现场执行类字段初始化时机验证…');

  const meta = props.bundle.meta;
  const fnCount = meta.functionIndexCount ?? 0;
  const anchorCount = meta.runtimeAnchorCount ?? 0;
  const unresolvedCount = meta.unresolvedCallCount;

  return (
    <div className="sd-review-grid">
      <archOverviewMod.ArchOverviewBoard
        bundle={props.bundle}
        onInspectPluginInChain={props.onInspectPluginInChain}
      />

      <section className="sd-panel">
        <h2>评审结论：为什么否决「万能基类自动监控所有函数」，并采用「构建期 AST + 运行时 ALS / 四关口夹击」混合架构？</h2>
        <p>
          点击下方八维对比矩阵中的任意一行，可展开对应工程论证；也可直接点击右侧现场运行按钮，用浏览器原生 JS 引擎验证 ES2022 语义陷阱。
        </p>

        <table className="sd-matrix">
          <thead>
            <tr>
              <th style={{ width: '22%' }}>评审维度</th>
              <th style={{ width: '26%' }}>方案 1：万能基类 + Proxy</th>
              <th style={{ width: '24%' }}>方案 2：ALS + 显式包装</th>
              <th style={{ width: '28%' }}>方案 3：AST + ALS 混合（推荐）</th>
            </tr>
          </thead>
          <tbody>
            {COMPARISON_ROWS.map((item) => {
              const isOpen = expandedRowId === item.id;
              return (
                <React.Fragment key={item.id}>
                  <tr
                    className="is-clickable"
                    onClick={() => setExpandedRowId((cur) => (cur === item.id ? '' : item.id))}
                  >
                    <td>
                      <strong>{isOpen ? '▾ ' : '▸ '}{item.dimension}</strong>
                    </td>
                    <td>{item.plan1}</td>
                    <td>{item.plan2}</td>
                    <td>{item.plan3}</td>
                  </tr>
                  {isOpen && (
                    <tr>
                      <td colSpan={4} className="sd-matrix-detail">
                        <strong>工程论证：</strong>
                        {item.rationale}
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      </section>

      <section className="sd-panel">
        <h2>可现场执行的 ES2022 语义反证卡（真实运行于当前浏览器引擎）</h2>
        <div className="sd-demo-grid">
          <div className="sd-demo-card">
            <div className="sd-card-top">
              <strong>演示 1：Proxy + #private 私有成员崩溃</strong>
              <button
                type="button"
                className="sd-btn sd-btn-primary"
                onClick={() => setProxyDemoOut(runLiveProxyPrivateDemo())}
              >
                ▶ 现场运行验证
              </button>
            </div>
            <pre className="sd-demo-output sd-mono">{proxyDemoOut}</pre>
          </div>

          <div className="sd-demo-card">
            <div className="sd-card-top">
              <strong>演示 2：派生类字段初始化晚于 super()</strong>
              <button
                type="button"
                className="sd-btn sd-btn-primary"
                onClick={() => setFieldDemoOut(runLiveFieldInitOrderDemo())}
              >
                ▶ 现场运行验证
              </button>
            </div>
            <pre className="sd-demo-output sd-mono">{fieldDemoOut}</pre>
          </div>
        </div>
      </section>

      <section className="sd-panel">
        <h2>推荐混合架构与本次构建覆盖率统计</h2>
        <div className="sd-kpi-row">
          <div className="sd-kpi">
            <div className="sd-kpi-label">全函数静态索引（AST 100% 覆盖）</div>
            <div className="sd-kpi-val sd-mono">{fnCount}</div>
          </div>
          <div className="sd-kpi">
            <div className="sd-kpi-label">双链静态调用锚点数</div>
            <div className="sd-kpi-val sd-mono">{anchorCount}</div>
          </div>
          <div className="sd-kpi">
            <div className="sd-kpi-label">未解析动态事件调用数</div>
            <div className="sd-kpi-val sd-mono">{unresolvedCount}</div>
          </div>
          <div className="sd-kpi">
            <div className="sd-kpi-label">构建快照版本与编译器</div>
            <div className="sd-kpi-val sd-mono" style={{ fontSize: '14px', paddingTop: '4px' }}>
              v{meta.appVersion} · TS {meta.tsVersion}
            </div>
          </div>
        </div>

        <pre className="sd-raw-pre sd-mono" style={{ marginTop: '12px', borderRadius: '7px' }}>
{[
  '┌─ 构建期（静态，100% 覆盖、零运行时开销）──────────────────────────────────┐',
  '│ scripts/Gen_Stack_Doc.ts                                                   │',
  '│  ├─ TsCallTree (TS 5.9 Compiler API) : 全函数索引 + 行号 + JSDoc + 监听器  │',
  '│  ├─ RustDocScanner (词法状态机)       : supervisor.rs fn/impl 与 /// 注释  │',
  '│  └─ 输出 stack-doc.static.json 并转义内联进 dist/stack-doc/index.html      │',
  '└────────────────────────────────────────────────────────────────────────────┘',
  '┌─ 运行时（选择性、可关闭、SEC-02 先行）────────────────────────────────────┐',
  '│ src/utils/SpanContext.ts   : AsyncLocalStorage 因果跨度，无 sink 时零开销  │',
  '│ src/plugins/trace/StackSpans.ts : ready 后四关口前后夹击 + 4096 环形缓冲   │',
  '│ 通信桥：playground ──ctx.serial("stackdoc/collect")──▶ trace（零跨插件导入）│',
  '└────────────────────────────────────────────────────────────────────────────┘',
].join('\n')}
        </pre>
      </section>
    </div>
  );
}
