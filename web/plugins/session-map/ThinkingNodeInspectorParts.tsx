/**
 * 积木 AI 思考网节点检查面板子区块模块（ThinkingNodeInspectorParts）：
 * 1. 提供节点类别/检查状态静态元数据查表（统一暖铜橙工具配色，零 AI 紫）；
 * 2. 提供「本轮工具调用详情」区块与「知识演进历史与会话副本」倒序时间轴子组件；
 * 3. 提供未建档虚拟工具检查与一键转存正式节点面板（VirtualToolInspectorPane）；
 * 挂载方：web/plugins/session-map/ThinkingNodeInspector.tsx、ThinkingInspectorFooter.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as mapTypes from '../../types/MapTypes.ts';
import type * as types from '../../types/Types.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';

/** 节点类型中文标签与 Tag 颜色查表（全站工具类统一暖铜橙，零紫色）。 */
export const NODE_TYPE_META: Readonly<
  Record<mapTypes.ThinkingNodeType, {
    /** 中文类别名称。 */
    readonly label: string;
    /** AntD Tag 色彩标记。 */
    readonly color: string;
  }>
> = {
  knowledge: { label: '知识沉淀', color: 'cyan' },
  constraint: { label: '强行约束', color: 'warning' },
  tool: { label: '工具档案', color: 'orange' },
  topic: { label: '核心主题', color: 'geekblue' },
  execution: { label: '执行经验', color: 'green' },
};

/** 节点类别编辑下拉选项列表。 */
export const NODE_TYPE_OPTIONS = Object.entries(NODE_TYPE_META).map(([value, meta]) => ({
  value: value as mapTypes.ThinkingNodeType,
  label: meta.label,
}));

/** 用法与约束检查状态中文标签及 Tag 颜色查表。 */
export const CHECK_STATUS_META: Readonly<
  Record<mapTypes.ThinkingCheckStatus, {
    /** 中文检查状态标签。 */
    readonly label: string;
    /** AntD Tag 色彩标记。 */
    readonly color: string;
  }>
> = {
  used: { label: '已使用 / 调用', color: 'success' },
  traversed: { label: '读过未用', color: 'default' },
  followed: { label: '已遵循约束', color: 'cyan' },
  waived: { label: '说明豁免', color: 'warning' },
  pending: { label: '待确认', color: 'processing' },
};

/**
 * 按步骤序号升序过滤并排序当前会话下的工具调用记录。
 * 调用方：ThinkingNodeInspector.tsx。
 * @param input 全量检查记录、当前会话 ID、节点 ID 与工具名称。
 * @returns 升序排列的工具调用检查记录列表。
 */
export function filterAndSortToolChecks(input: {
  /** 同机器人全量检查与用法台账。 */
  readonly allChecks: readonly mapTypes.ThinkingCheckItem[];
  /** 当前选中的 20 位会话编号。 */
  readonly activeSessionId: string;
  /** 当前思考节点 ID。 */
  readonly nodeId: string;
  /** 绑定的工具目录名称。 */
  readonly toolName: string;
}): readonly mapTypes.ThinkingCheckItem[] {
  const cleanTool = input.toolName.trim();
  const virtualId = `vtool::${cleanTool}`;
  const list = input.allChecks.filter((chk) => {
    if (input.activeSessionId.length > 0 && chk.sessionId !== input.activeSessionId) return false;
    if (chk.nodeId === input.nodeId) return true;
    if (cleanTool.length === 0) return false;

    return chk.nodeId === virtualId || chk.nodeId === cleanTool;
  });
  return [...list].sort((a, b) => {
    let aOrder = Number.MAX_SAFE_INTEGER;
    if (a.orderIndex > 0) { aOrder = a.orderIndex; }
    let bOrder = Number.MAX_SAFE_INTEGER;
    if (b.orderIndex > 0) { bOrder = b.orderIndex; }
    if (aOrder !== bOrder) return aOrder - bOrder;

    return a.createdAt - b.createdAt;
  });
}

/**
 * 渲染「本轮工具调用详情」区块（步骤序号 · 状态 · 调用方式与参数意图说明）。
 * 挂载方：web/plugins/session-map/ThinkingNodeInspector.tsx、本模块 VirtualToolInspectorPane。
 * @param props 排序后的调用记录、当前会话 ID、关联态标志与可选紧凑模式开关。
 * @returns 工具调用详情区块 JSX 元素。
 */
export function ToolInvocationSection(props: {
  /** 排序后的本轮工具调用记录列表。 */
  readonly checks: readonly mapTypes.ThinkingCheckItem[];
  /** 当前选中的 20 位会话编号。 */
  readonly activeSessionId: string;
  /** 当前节点是否已关联至选中会话。 */
  readonly linkedInSession: boolean;
  /** 是否在正文编辑区上方采用紧凑限高布局。 */
  readonly compact?: boolean;
}): react.JSX.Element {
  let sectionCls = 'jb-smap-inspector__block';
  if (props.compact === true) {
    sectionCls = 'jb-tg-tool-banner';
  }

  return (
    <section className={sectionCls} aria-label="本轮工具调用详情">
      <div className="jb-smap-inspector__label">
        <span>本轮工具调用明细（{String(props.checks.length)}）</span>
      </div>
      {props.checks.length === 0 && (
        <div className="jb-smap-inspector__muted">
          {props.activeSessionId.length === 0 && '请先在左侧选定会话以查看该工具的具体调用步骤'}
          {props.activeSessionId.length > 0 && props.linkedInSession && (
            '该工具已关联当前会话，暂无显式调用步骤备注，可在底部命中备注中补充说明'
          )}
          {props.activeSessionId.length > 0 && !props.linkedInSession && '当前会话暂无该工具调用登记'}
        </div>
      )}
      {props.checks.length > 0 && (
        <div className="jb-tg-inspector__checks">
          {props.checks.map((chk, idx) => {
            const stMeta = CHECK_STATUS_META[chk.status];
            let stepNumText = `第 ${String(idx + 1)} 次`;
            if (chk.orderIndex > 0) { stepNumText = `第 ${String(chk.orderIndex)} 步`; }
            let noteText = '（未附带参数或调用意图说明）';
            if (chk.note.trim().length > 0) { noteText = chk.note.trim(); }
            return (
              <div key={chk.id} className="jb-tg-tool-invocation" data-status={chk.status}>
                <div className="jb-tg-tool-invocation__head">
                  <span className="jb-kb-order-tag">{stepNumText}</span>
                  <antd.Tag color={stMeta.color} className="jb-tag-tight">{stMeta.label}</antd.Tag>
                  {chk.usageKind.length > 0 && <antd.Tag className="jb-tag-tight">{chk.usageKind}</antd.Tag>}
                  <span className="jb-tg-tool-invocation__meta">
                    {chk.actor} · {formatUtils.formatClockTime({ timestampMs: chk.createdAt })}
                  </span>
                </div>
                <div className="jb-tg-tool-invocation__note">{noteText}</div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

/**
 * 渲染知识演进历史与会话副本倒序时间轴区块。
 * 挂载方：web/plugins/session-map/ThinkingInspectorFooter.tsx。
 * @param props 倒序版本列表与点击会话跳转回调。
 * @returns 演进历史区块 JSX 元素。
 */
export function ThinkingRevisionTimeline(props: {
  /** 按版本号倒序排列的历史快照列表。 */
  readonly revisions: readonly mapTypes.ThinkingNodeRevision[];
  /** 点击关联会话编号跳转到对应会话回调。 */
  readonly onSelectSession: (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
  }) => void;
}): react.JSX.Element {
  return (
    <div className="jb-tg-footer__section">
      {props.revisions.length === 0 && (
        <div className="jb-smap-inspector__muted">暂无历史演进快照，编辑正文保存后将自动记录版本</div>
      )}
      {props.revisions.length > 0 && (
        <div className="jb-kb-timeline">
          {props.revisions.map((rev) => (
            <div key={`${String(rev.version)}::${String(rev.atMs)}`} className="jb-kb-timeline__item">
              <div className="jb-kb-timeline__head">
                <antd.Tag color="blue" className="jb-tag-tight">v{String(rev.version)}</antd.Tag>
                {rev.sessionId.length > 0 && (
                  <button
                    type="button"
                    className="jb-kb-timeline__sid"
                    onClick={() => props.onSelectSession({ sessionId: rev.sessionId })}
                  >
                    #{rev.sessionId.slice(-6)}
                  </button>
                )}
                <span className="jb-kb-timeline__meta">
                  {rev.actor} · {formatUtils.formatDateTimeLabel({ timestampMs: rev.atMs })}
                </span>
              </div>
              <div className="jb-kb-timeline__title">{rev.title}</div>
              {rev.summary.length > 0 && <div className="jb-kb-timeline__summary">{rev.summary}</div>}
              {rev.tags.length > 0 && (
                <div className="jb-tg-inspector__tags-row">
                  {rev.tags.map((rt) => <antd.Tag key={rt} className="jb-tag-tight">#{rt}</antd.Tag>)}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * 渲染未建档虚拟工具检查与「一键转存正式节点」面板。
 * 挂载方：web/plugins/session-map/ThinkingNodeInspector.tsx。
 * @param props 虚拟工具元数据、本轮调用明细与交互回调。
 * @returns 虚拟工具检查面板 JSX 元素。
 */
export function VirtualToolInspectorPane(props: {
  /** 外层 aside 元素引用。 */
  readonly asideRef: react.RefObject<HTMLElement | null>;
  /** 当前拖拽或默认面板像素宽度。 */
  readonly width: number;
  /** 左侧拖拽改宽握把 JSX 元素。 */
  readonly resizeHandle: react.JSX.Element;
  /** 当前选中的未建档虚拟工具目录项。 */
  readonly virtualTool: types.ToolCatalogEntry;
  /** 当前选中的 20 位会话编号。 */
  readonly activeSessionId: string;
  /** 当前会话下该工具调用检查记录列表。 */
  readonly checks: readonly mapTypes.ThinkingCheckItem[];
  /** 回跳对话流按钮文案。 */
  readonly locateBtnText: string;
  /** 是否在顶部显示回对话流按钮。 */
  readonly showBackButton: boolean;
  /** 转存提交中状态标记。 */
  readonly submitting: boolean;
  /** 关闭检查面板回调。 */
  readonly onClose: () => void;
  /** 跳回对应对话流回调。 */
  readonly onLocateChat: (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
  }) => void;
  /** 一键将虚拟工具转存为正式知识节点回调。 */
  readonly onPromote: () => Promise<void>;
}): react.JSX.Element {
  return (
    <aside
      ref={props.asideRef}
      className="jb-smap-inspector jb-tg-inspector"
      style={{ width: `${String(props.width)}px` }}
      aria-label="未建档工具检查面板"
      onPointerDown={(ev) => ev.stopPropagation()}
    >
      {props.resizeHandle}
      <header className="jb-smap-inspector__head jb-tg-inspector__head">
        <div className="jb-tg-inspector__head-row">
          <antd.Tag color="orange" className="jb-tag-tight">工具目录（未建档）</antd.Tag>
          <span className="jb-tg-inspector__title">{props.virtualTool.name}</span>
          <span className="jb-tg-inspector__head-actions">
            {props.showBackButton && props.activeSessionId.length > 0 && (
              <antd.Button
                size="small"
                type="link"
                icon={<antdIcons.MessageOutlined />}
                onClick={() => props.onLocateChat({ sessionId: props.activeSessionId })}
              >
                {props.locateBtnText}
              </antd.Button>
            )}
            <antd.Button type="text" size="small" icon={<antdIcons.CloseOutlined />} onClick={props.onClose} />
          </span>
        </div>
      </header>
      <div className="jb-smap-inspector__body">
        <ToolInvocationSection
          checks={props.checks}
          activeSessionId={props.activeSessionId}
          linkedInSession={props.checks.length > 0}
        />
        <section className="jb-smap-inspector__block">
          <div className="jb-smap-inspector__label">工具元信息</div>
          <div className="jb-tg-inspector__tags-row">
            <antd.Tag>归属：{props.virtualTool.owner}</antd.Tag>
            {props.virtualTool.sessionKinds.map((k) => <antd.Tag key={k}>{k}</antd.Tag>)}
          </div>
          <div className="jb-tg-inspector__summary">{props.virtualTool.description}</div>
        </section>
        <section className="jb-smap-inspector__block">
          <antd.Alert
            type="info"
            showIcon
            message="该工具尚未转存为正式知识节点"
            description="转存后可直接在全尺寸 Markdown 编辑器中撰写手册、建立双链并在当前会话登记用法。"
          />
          <antd.Button
            type="primary"
            icon={<antdIcons.PlusOutlined />}
            loading={props.submitting}
            onClick={() => void props.onPromote()}
          >
            一键转存正式节点
          </antd.Button>
        </section>
      </div>
    </aside>
  );
}
