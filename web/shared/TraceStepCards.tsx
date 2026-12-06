/**
 * 积木 AI N 层线条分块树形执行轨迹组件（纯 DOM + Sass，归位 web/shared/）：
 * 1. 放弃平铺 Timeline，采用纯 DOM 嵌套容器 + Sass 垂直/圆角折角引导线精准展现「谁调用了谁」；
 * 2. 有子节点的分支支持一键折叠/展开（默认展开关键主干，枝叶按需展开）；
 * 3. 委托 TraceTemplateBlock 直出 4 类老板最关心的精简预设信息块，并保留源码 VSCode 跳转与完整 JSON 查看；
 * 4. 调用方：web/shared/SessionLogDrawer.tsx、web/shared/TraceMatrixView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as botStoreMod from '../stores/BotStore.ts';
import type * as types from '../types/Types.ts';
import * as traceTemplateBlock from './TraceTemplateBlock.tsx';
import type * as traceTreeBuilder from './TraceTreeBuilder.ts';

/** 允许在轨迹卡片展示并跳转 VSCode 的最大源码行号上限（拦截打包产物虚高行号）。 */
const MAX_SOURCE_LINE_NUMBER = 5000;

/**
 * 校验轨迹源码定位串是否允许在界面展示并触发跳转：
 * 仅放行合法 `prompts/...` 提示词相对路径，或当 `sourceAvailable === true` 时干净的相对 `src/` `.js`/`.ts` 路径
 * （不含 `.exe` / `~BUN` / `$bunfs` 且行号 `<= 5000`）。
 * 调用方：web/shared/TraceStepCards.tsx、web/shared/SessionLogDrawer.tsx。
 * @param input 包含定位文本与服务端源码可用标记的参数对象。
 * @returns 允许展示与点击跳转返回 true，否则返回 false。
 */
export function canShowSourceLocation(input: {
  readonly location: string;        /** 轨迹步骤来源定位字符串 */
  readonly sourceAvailable: boolean; /** 后端 health.sourceAvailable 源码可用状态 */
}): boolean {
  const clean = input.location.trim();
  if (clean.length === 0 || clean.includes('..') || clean.includes('\0')) return false;

  const lower = clean.toLowerCase();
  if (lower.includes('.exe') || lower.includes('~bun') || lower.includes('$bunfs')) return false;

  if (clean.startsWith('prompts/')) {
    const subPath = clean.slice('prompts/'.length);
    return subPath.length > 0 && !subPath.startsWith('/') && !subPath.includes(':');
  }

  if (input.sourceAvailable !== true) return false;
  if (clean.startsWith('/') || clean.startsWith('\\') || /^[A-Za-z]:/u.test(clean)) return false;

  const match = /^([A-Za-z0-9_./-]+\.(?:js|ts)):(\d+)$/u.exec(clean);
  if (match === null) return false;

  const relFile = match[1];
  const linePart = match[2];
  if (relFile === undefined || linePart === undefined || relFile.startsWith('/')) return false;

  const lineNo = Number(linePart);
  if (!Number.isInteger(lineNo) || lineNo < 1 || lineNo > MAX_SOURCE_LINE_NUMBER) return false;

  return true;
}

/**
 * 依据步骤标签返回 Ant Design 徽章颜色名称。
 * 调用方：web/shared/TraceStepCards.tsx、web/shared/TraceMatrixView.tsx。
 * @param input 步骤标签与错误标志。
 * @returns 色彩标识文本。
 */
export function resolveTagColor(input: {
  /** 日志类别标签文本。 */
  readonly tag: string;
  /** 是否存在执行错误。 */
  readonly isError: boolean;
}): string {
  if (input.isError) return 'red';
  if (input.tag === 'ENTRY' || input.tag === 'HTTP') return 'blue';
  if (input.tag === 'EMIT') return 'green';
  if (input.tag === 'HANDLE') return 'geekblue';
  if (input.tag === 'CALL' || input.tag === 'READ') return 'cyan';

  return 'default';
}

/**
 * 统计指定节点的全部子孙数量（用于折叠提示条展示）。
 * @param node 树节点。
 * @returns 子孙总数。
 */
function countDescendants(node: traceTreeBuilder.TraceTreeNode): number {
  let total = node.children.length;
  for (const child of node.children) {
    total += countDescendants(child);
  }
  return total;
}

/**
 * 渲染可点击打开本地 VSCode 的相对源码位置按钮（绝不显示宿主机绝对路径）。
 * @param input 相对位置文本与点击跳转回调。
 * @returns 位置跳转按钮 JSX 元素。
 */
function TraceLocationBtn(input: {
  /** 相对 src/ 的文件与行号。 */
  readonly location: string;
  /** 打开 VSCode 回调。 */
  readonly onOpenLocation: (location: string) => void;
}): react.JSX.Element {
  return (
    <antd.Tooltip title="在本地 VSCode 中打开该代码位置">
      <button
        type="button"
        className="jb-trace-loc-btn"
        onClick={(evt) => {
          evt.stopPropagation();
          input.onOpenLocation(input.location);
        }}
      >
        <antdIcons.CodeOutlined />
        <span>{input.location}</span>
      </button>
    </antd.Tooltip>
  );
}

/**
 * 渲染打开完整脱敏载荷 JSON 弹窗的操作按钮。
 * @param input 载荷文件引用与查看 JSON 回调。
 * @returns 完整 JSON 按钮 JSX 元素。
 */
function TracePayloadBtn(input: {
  /** 载荷快照文件引用。 */
  readonly payloadRef: types.TracePayloadRef;
  /** 点击查看完整脱敏 JSON 回调。 */
  readonly onInspectPayload: (ref: types.TracePayloadRef) => void;
}): react.JSX.Element {
  return (
    <button
      type="button"
      className="jb-trace-json-chip-btn"
      onClick={(evt) => {
        evt.stopPropagation();
        input.onInspectPayload(input.payloadRef);
      }}
    >
      <antdIcons.FileTextOutlined />
      <span>完整 JSON（{input.payloadRef.file}）</span>
    </button>
  );
}

/** N 层树形单节点组件属性。 */
interface TraceTreeItemProps {
  /** 结构化或回退解析树节点。 */
  readonly node: traceTreeBuilder.TraceTreeNode;
  /** 是否为同层兄弟中的最后一项（控制垂直/折角连接线形态）。 */
  readonly isLast: boolean;
  /** 已展开子树分支的节点 ID 集合。 */
  readonly branchExpandedIds: Readonly<Record<string, true>>;
  /** 已展开详情原文的节点 ID 集合。 */
  readonly detailExpandedIds: Readonly<Record<string, true>>;
  /** 切换子树分支折叠/展开回调。 */
  readonly onToggleBranch: (id: string) => void;
  /** 切换单卡片原文详情展开回调。 */
  readonly onToggleDetail: (id: string) => void;
  /** 查看完整脱敏 JSON 回调。 */
  readonly onInspectPayload: (ref: types.TracePayloadRef) => void;
  /** 跳转 VSCode 源码位置回调。 */
  readonly onOpenLocation: (location: string) => void;
  /** 本地源码是否可用（控制源码位置标签与跳转按钮显隐）。 */
  readonly sourceAvailable: boolean;
}

/**
 * 递归渲染单个树形轨迹节点、精简模板卡片及其 N 层带垂直/折角连线的子节点容器。
 * @param props 当前树节点、折叠/展开集合及交互回调。
 * @returns 树形节点块 JSX 元素。
 */
function TraceTreeItem(props: TraceTreeItemProps): react.JSX.Element {

  //==========================================================
  //  1. 计算当前节点的层级形态、分支展开态与头部方向展示
  //==========================================================
  const node = props.node;
  const hasChildren = node.children.length > 0;
  const isBranchExpanded = props.branchExpandedIds[node.id] === true;
  const isDetailExpanded = props.detailExpandedIds[node.id] === true;
  const isEntryStep = (node.tag === 'ENTRY' || node.tag === 'HTTP') && node.depth === 0;
  const hasTemplate = node.template !== undefined;
  const hasHandledEvent = node.handledEvent !== undefined && node.handledEvent.length > 0;
  const showFromPrefix =
    node.from.length > 0
    && node.from !== node.target
    && !node.target.includes(' -> ')
    && !node.target.includes(' → ');

  let cardClass = 'jb-trace-card';
  if (node.depth === 0) {
    cardClass += ' jb-trace-card--root';
  }
  if (node.depth > 0) {
    cardClass += ' jb-trace-card--nested';
  }
  if (node.isError) {
    cardClass += ' jb-trace-card--error';
  }

  let entryEndpoint = '';
  if (node.entryEndpoint !== undefined) {
    entryEndpoint = node.entryEndpoint;
  }
  const hasLegacyEntryBox = !hasTemplate && isEntryStep && (
    entryEndpoint.length > 0 || (node.callChain !== undefined && node.callChain.length > 0)
  );
  const showSourceLocation = canShowSourceLocation({
    location: node.source,
    sourceAvailable: props.sourceAvailable,
  });
  const hasFootActions =
    showSourceLocation || node.payloadRef !== undefined || (hasTemplate && node.summary.length > 0);
  const descendantCount = countDescendants(node);
  let branchBtnAriaLabel = '展开子调用分支';
  if (isBranchExpanded) {
    branchBtnAriaLabel = '折叠子调用分支';
  }
  let detailToggleText = '原文摘要';
  if (isDetailExpanded) {
    detailToggleText = '收起摘要';
  }

  //==========================================================
  //  2. 渲染卡片主体（头栏 + 预设模板块 + 源码/JSON 底栏）与 N 层子节点树
  //==========================================================
  return (
    <div
      className="jb-trace-tree__item"
      data-last={props.isLast}
      data-depth={node.depth}
      data-root={node.depth === 0}
    >
      <div className={cardClass} onClick={() => props.onToggleDetail(node.id)}>
        <div className="jb-trace-card__head">
          {hasChildren && (
            <button
              type="button"
              className="jb-trace-tree__toggle"
              aria-expanded={isBranchExpanded}
              aria-label={branchBtnAriaLabel}
              onClick={(evt) => {
                evt.stopPropagation();
                props.onToggleBranch(node.id);
              }}
            >
              {isBranchExpanded && <antdIcons.DownOutlined />}
              {!isBranchExpanded && <antdIcons.RightOutlined />}
              <span className="jb-trace-tree__branch-cnt">{String(node.children.length)}</span>
            </button>
          )}

          <antd.Tag color={resolveTagColor({ tag: node.tag, isError: node.isError })} className="jb-trace-tag">
            {node.tag}
          </antd.Tag>

          {isEntryStep && <span className="jb-trace-step0-badge">步骤 0 · 入口</span>}

          {showFromPrefix && (
            <>
              <span className="jb-trace-from-chip">{node.from}</span>
              <span className="jb-trace-entry-arrow">→</span>
            </>
          )}

          <span className="jb-trace-card__target">{node.target}</span>

          {hasHandledEvent && node.handledEvent !== undefined && (
            <span className="jb-trace-event-pill">响应 {node.handledEvent}</span>
          )}

          {node.durationText.length > 0 && <span className="jb-trace-card__dur">{node.durationText}</span>}
          {node.time.length > 0 && <span className="jb-trace-card__time">{node.time}</span>}
        </div>

        {node.reason.length > 0 && <div className="jb-trace-card__reason">{node.reason}</div>}

        {node.template !== undefined && <traceTemplateBlock.TraceTemplateBlock template={node.template} />}

        {hasLegacyEntryBox && (
          <div className="jb-trace-entry-box">
            {entryEndpoint.length > 0 && (
              <div className="jb-trace-entry-row">
                <span className="jb-trace-entry-key">入口 API：</span>
                <code className="jb-trace-entry-api">{entryEndpoint}</code>
              </div>
            )}
            {node.callChain !== undefined && node.callChain.length > 0 && (
              <div className="jb-trace-entry-row">
                <span className="jb-trace-entry-key">经过的函数链：</span>
                <span className="jb-trace-entry-chain">
                  {node.callChain.map((fnName, idx) => (
                    <react.Fragment key={`${fnName}-${String(idx)}`}>
                      {idx > 0 && <span className="jb-trace-entry-arrow">→</span>}
                      <code className="jb-trace-entry-hop">{fnName}</code>
                    </react.Fragment>
                  ))}
                </span>
              </div>
            )}
          </div>
        )}

        {!hasTemplate && node.summary.length > 0 && (
          <div className="jb-trace-card__summary">{node.summary}</div>
        )}

        {isDetailExpanded && hasTemplate && node.summary.length > 0 && (
          <div className="jb-trace-card__detail">
            <div>摘要：{node.summary}</div>
          </div>
        )}

        {hasFootActions && (
          <div className="jb-trace-card__foot">
            {showSourceLocation && (
              <TraceLocationBtn location={node.source} onOpenLocation={props.onOpenLocation} />
            )}
            {node.payloadRef !== undefined && (
              <TracePayloadBtn payloadRef={node.payloadRef} onInspectPayload={props.onInspectPayload} />
            )}
            {hasTemplate && node.summary.length > 0 && (
              <button
                type="button"
                className="jb-trace-detail-toggle"
                onClick={(evt) => {
                  evt.stopPropagation();
                  props.onToggleDetail(node.id);
                }}
              >
                {detailToggleText}
              </button>
            )}
          </div>
        )}
      </div>

      {hasChildren && !isBranchExpanded && (
        <div className="jb-trace-tree__children jb-trace-tree__children--collapsed">
          <div className="jb-trace-tree__item" data-last="true">
            <button
              type="button"
              className="jb-trace-tree__collapsed-hint"
              onClick={() => props.onToggleBranch(node.id)}
            >
              <antdIcons.PlusSquareOutlined />
              <span>已折叠 {String(descendantCount)} 个子调用步骤（点击展开）</span>
            </button>
          </div>
        </div>
      )}

      {hasChildren && isBranchExpanded && (
        <div className="jb-trace-tree__children">
          {node.children.map((child, idx) => (
            <TraceTreeItem
              key={child.id}
              node={child}
              isLast={idx === node.children.length - 1}
              branchExpandedIds={props.branchExpandedIds}
              detailExpandedIds={props.detailExpandedIds}
              onToggleBranch={props.onToggleBranch}
              onToggleDetail={props.onToggleDetail}
              onInspectPayload={props.onInspectPayload}
              onOpenLocation={props.onOpenLocation}
              sourceAvailable={props.sourceAvailable}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** N 层树形轨迹视图组件属性契约。 */
export interface TraceTreeViewProps {
  /** 顶层 N 层树根节点数组。 */
  readonly roots: readonly traceTreeBuilder.TraceTreeNode[];
  /** 已展开子分支的节点 ID 映射表。 */
  readonly branchExpandedIds: Readonly<Record<string, true>>;
  /** 已展开细节摘要的节点 ID 映射表。 */
  readonly detailExpandedIds: Readonly<Record<string, true>>;
  /** 切换指定节点分支折叠/展开状态回调。 */
  readonly onToggleBranch: (id: string) => void;
  /** 切换指定节点细节摘要折叠/展开状态回调。 */
  readonly onToggleDetail: (id: string) => void;
  /** 点击查看完整脱敏 JSON 回调。 */
  readonly onInspectPayload: (ref: types.TracePayloadRef) => void;
  /** 点击打开本地 VSCode 代码位置回调。 */
  readonly onOpenLocation: (location: string) => void;
  /** 可选由父层传入源码可用标记（缺省时自动读取 BotStore health.sourceAvailable）。 */
  readonly sourceAvailable?: boolean;
}

/**
 * 渲染纯 DOM + Sass 清晰线条分块 N 层调用树视图（替代平铺 AntD Timeline）。
 * 挂载方：web/shared/SessionLogDrawer.tsx。
 * @param props 树根节点、折叠状态集合与源码/JSON 交互回调。
 * @returns N 层调用树容器 JSX 元素。
 */
export function TraceTreeView(props: TraceTreeViewProps): react.JSX.Element {
  const storeSourceAvailable = botStoreMod.useBotStore((s) => s.health?.sourceAvailable === true);
  let effectiveSourceAvailable = storeSourceAvailable;
  if (props.sourceAvailable !== undefined) {
    effectiveSourceAvailable = props.sourceAvailable;
  }

  return (
    <div className="jb-trace-tree" role="tree" aria-label="N 层树形执行轨迹">
      {props.roots.map((root, idx) => (
        <TraceTreeItem
          key={root.id}
          node={root}
          isLast={idx === props.roots.length - 1}
          branchExpandedIds={props.branchExpandedIds}
          detailExpandedIds={props.detailExpandedIds}
          onToggleBranch={props.onToggleBranch}
          onToggleDetail={props.onToggleDetail}
          onInspectPayload={props.onInspectPayload}
          onOpenLocation={props.onOpenLocation}
          sourceAvailable={effectiveSourceAvailable}
        />
      ))}
    </div>
  );
}
