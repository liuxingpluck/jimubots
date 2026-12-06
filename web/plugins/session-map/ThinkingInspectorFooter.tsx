/**
 * 积木 AI 思考网右侧检查面板底部默认折叠次级栏组件（ThinkingInspectorFooter）：
 * 1. 默认 activeTab = '' 全部收起，仅占 ~36px 精致切换条，将 ~80% 以上可视空间留给 Markdown 正文；
 * 2. 点击「双链关联 (N) / 本轮命中备注 (N) / 历史版本 (vN)」滑出 max-height: 240px 可滚动抽屉，再点收起；
 * 3. 挂载方：web/plugins/session-map/ThinkingNodeInspector.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as mapTypes from '../../types/MapTypes.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import * as parts from './ThinkingNodeInspectorParts.tsx';

/** 思考网检查面板底部次级抽屉页签枚举（空串代表全部收起）。 */
export type InspectorFooterTab = '' | 'links' | 'checks' | 'revisions';

/** 底部次级切换栏与可折叠抽屉组件属性契约。 */
export interface ThinkingInspectorFooterProps {
  /** 当前展开的次级抽屉页签（默认空串收起）。 */
  readonly activeTab: InspectorFooterTab;
  /** 切换次级抽屉页签回调。 */
  readonly onChangeTab: (nextTab: InspectorFooterTab) => void;
  /** 当前选中的 20 位会话编号。 */
  readonly activeSessionId: string;
  /** 当前选中会话的可读摘要标签。 */
  readonly activeSessionText: string;
  /** 跳回对话流按钮文案（如「回对话流」或「看对话」）。 */
  readonly locateBtnText: string;
  /** 是否在底部切换条右侧显示回对话流按钮（工作区视图开启）。 */
  readonly showFooterBackBtn: boolean;
  /** 与当前节点存在双向或父子关联的邻居节点列表。 */
  readonly linkedNodes: readonly mapTypes.ThinkingNodeItem[];
  /** 可新增建立双链的候选知识节点选项列表。 */
  readonly linkableOptions: readonly {
    /** 候选知识节点 ID。 */
    readonly value: string;
    /** 候选知识节点展示文案。 */
    readonly label: string;
  }[];
  /** 当前会话下该节点的命中用法与约束登记记录。 */
  readonly nodeChecks: readonly mapTypes.ThinkingCheckItem[];
  /** 按版本倒序排列的知识演进快照列表。 */
  readonly sortedRevisions: readonly mapTypes.ThinkingNodeRevision[];
  /** 当前是否处于异步提交保存中。 */
  readonly submitting: boolean;
  /** 点击双链邻居跳转到另一节点回调。 */
  readonly onSelectDot: (input: {
    /** 目标知识节点 ID。 */
    readonly nodeId: string;
  }) => void;
  /** 点击版本历史中的会话编号跳转回调。 */
  readonly onSelectSession: (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
  }) => void;
  /** 点击回对话流定位当前会话回调。 */
  readonly onLocateChat: (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
  }) => void;
  /** 新增双向链接回调。 */
  readonly onAddLink: (input: {
    /** 待关联的目标节点 ID。 */
    readonly targetId: string;
  }) => Promise<void>;
  /** 解除双向链接回调。 */
  readonly onRemoveLink: (input: {
    /** 待解绑的邻居知识节点。 */
    readonly other: mapTypes.ThinkingNodeItem;
  }) => Promise<void>;
  /** 提交登记本轮会话命中用法备注回调（成功返回 true 以便清空并收起表单）。 */
  readonly onRegisterCheck: (input: {
    /** 用法或约束遵守状态。 */
    readonly status: 'used' | 'traversed' | 'followed' | 'waived';
    /** 命中顺序号。 */
    readonly orderIndex: number;
    /** 备注说明正文。 */
    readonly note: string;
  }) => Promise<boolean>;
}

/**
 * 渲染底部默认折叠的「双链关联 / 本轮命中备注 / 历史版本」切换条与按需滑出抽屉区。
 * 挂载方：web/plugins/session-map/ThinkingNodeInspector.tsx。
 * @param props 次级页签状态、双链/命中/版本数据及交互回调。
 * @returns 底部次级栏 JSX 元素。
 */
export function ThinkingInspectorFooter(props: ThinkingInspectorFooterProps): react.JSX.Element {

  // ==================== 1. 维护按需展开的命中登记表单状态 ====================
  const [checkFormOpen, setCheckFormOpen] = react.useState<boolean>(false);
  const [checkStatus, setCheckStatus] = react.useState<'used' | 'traversed' | 'followed' | 'waived'>('used');
  const [checkOrder, setCheckOrder] = react.useState<number>(1);
  const [checkNote, setCheckNote] = react.useState<string>('');

  react.useEffect(() => {
    setCheckFormOpen(false);
    setCheckNote('');
  }, [props.activeSessionId]);

  const toggleTab = (tab: Exclude<InspectorFooterTab, ''>): void => {
    if (props.activeTab === tab) {
      props.onChangeTab('');
      return;
    }
    props.onChangeTab(tab);
  };

  const handleSubmitCheck = async (): Promise<void> => {
    const ok = await props.onRegisterCheck({
      status: checkStatus,
      orderIndex: checkOrder,
      note: checkNote,
    });
    if (ok) {
      setCheckNote('');
      setCheckFormOpen(false);
    }
  };

  let latestVersion = 0;
  const latestRev = props.sortedRevisions[0];
  if (latestRev !== undefined) {
    latestVersion = latestRev.version;
  }

  let checkFormToggleText = '+ 登记命中备注';
  if (checkFormOpen) {
    checkFormToggleText = '收起表单';
  }

  // ==================== 2. 渲染底部紧凑页签切换条与高度受控滑出抽屉 ====================
  return (
    <footer className="jb-tg-footer" aria-label="双链、命中备注与历史版本次级栏">
      <div className="jb-tg-footer__bar">
        <div className="jb-tg-footer__tabs" role="tablist" aria-label="节点次级信息">
          <button
            type="button"
            role="tab"
            aria-selected={props.activeTab === 'links'}
            className="jb-tg-footer__tab"
            data-active={props.activeTab === 'links'}
            onClick={() => toggleTab('links')}
          >
            <antdIcons.LinkOutlined />
            <span>双链关联 ({String(props.linkedNodes.length)})</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={props.activeTab === 'checks'}
            className="jb-tg-footer__tab"
            data-active={props.activeTab === 'checks'}
            onClick={() => toggleTab('checks')}
          >
            <antdIcons.CheckCircleOutlined />
            <span>本轮命中备注 ({String(props.nodeChecks.length)})</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={props.activeTab === 'revisions'}
            className="jb-tg-footer__tab"
            data-active={props.activeTab === 'revisions'}
            onClick={() => toggleTab('revisions')}
          >
            <antdIcons.HistoryOutlined />
            <span>历史版本 (v{String(latestVersion)})</span>
          </button>
        </div>

        {props.showFooterBackBtn && props.activeSessionId.length > 0 && (
          <antd.Button
            size="small"
            type="link"
            className="jb-tg-footer__back-btn"
            icon={<antdIcons.MessageOutlined />}
            onClick={() => props.onLocateChat({ sessionId: props.activeSessionId })}
          >
            {props.locateBtnText}
          </antd.Button>
        )}
      </div>

      {props.activeTab !== '' && (
        <div className="jb-tg-footer__drawer" role="tabpanel">
          {props.activeTab === 'links' && (
            <div className="jb-tg-footer__section">
              {props.linkedNodes.length === 0 && (
                <div className="jb-smap-inspector__muted">暂无双向关联知识，可通过下方下拉框添加关联</div>
              )}
              {props.linkedNodes.length > 0 && (
                <div className="jb-tg-inspector__list">
                  {props.linkedNodes.map((other) => (
                    <div key={other.id} className="jb-tg-inspector__session-row">
                      <button
                        type="button"
                        className="jb-tg-inspector__chip-btn"
                        onClick={() => props.onSelectDot({ nodeId: other.id })}
                      >
                        <antdIcons.LinkOutlined />
                        <span>{other.title}</span>
                      </button>
                      <antd.Button
                        size="small"
                        type="text"
                        danger
                        icon={<antdIcons.DisconnectOutlined />}
                        aria-label={`解除与 ${other.title} 的双链`}
                        disabled={props.submitting}
                        onClick={() => void props.onRemoveLink({ other })}
                      />
                    </div>
                  ))}
                </div>
              )}
              {props.linkableOptions.length > 0 && (
                <antd.Select<string>
                  size="small"
                  showSearch={{ optionFilterProp: 'label' }}
                  placeholder="添加双向链接到其他知识节点…"
                  options={[...props.linkableOptions]}
                  value={undefined}
                  disabled={props.submitting}
                  onChange={(targetId: string) => {
                    if (targetId.length > 0) {
                      void props.onAddLink({ targetId });
                    }
                  }}
                />
              )}
            </div>
          )}

          {props.activeTab === 'checks' && (
            <div className="jb-tg-footer__section">
              <div className="jb-tg-footer__checks-head">
                <span className="jb-tg-inspector__session-pill">{props.activeSessionText}</span>
                {!props.showFooterBackBtn && props.activeSessionId.length > 0 && (
                  <antd.Button
                    size="small"
                    type="link"
                    onClick={() => props.onLocateChat({ sessionId: props.activeSessionId })}
                  >
                    {props.locateBtnText}
                  </antd.Button>
                )}
                <antd.Button
                  size="small"
                  type="default"
                  className="jb-tg-footer__register-toggle"
                  onClick={() => setCheckFormOpen((prev) => !prev)}
                >
                  {checkFormToggleText}
                </antd.Button>
              </div>

              {checkFormOpen && (
                <div className="jb-tg-inspector__subform">
                  <div className="jb-tg-inspector__row">
                    <antd.Select
                      size="small"
                      value={checkStatus}
                      onChange={setCheckStatus}
                      options={[
                        { value: 'used', label: '已使用 / 启发 (used)' },
                        { value: 'traversed', label: '读过未用 (traversed)' },
                        { value: 'followed', label: '已遵循 (followed)' },
                        { value: 'waived', label: '说明豁免 (waived)' },
                      ]}
                    />
                    <antd.InputNumber
                      size="small"
                      min={0}
                      max={99}
                      value={checkOrder}
                      placeholder="顺序"
                      onChange={(v) => {
                        if (typeof v === 'number' && Number.isFinite(v)) {
                          setCheckOrder(v);
                        }
                      }}
                    />
                    <antd.Button
                      size="small"
                      type="primary"
                      loading={props.submitting}
                      disabled={props.activeSessionId.length === 0 || checkNote.trim().length === 0}
                      onClick={() => void handleSubmitCheck()}
                    >
                      登记
                    </antd.Button>
                  </div>
                  <antd.Input.TextArea
                    value={checkNote}
                    autoSize={{ minRows: 2, maxRows: 3 }}
                    placeholder="必填：说明本会话如何使用、得到何种启发或为何读过弃用…"
                    onChange={(ev) => setCheckNote(ev.target.value)}
                  />
                </div>
              )}

              {props.nodeChecks.length === 0 && (
                <div className="jb-smap-inspector__muted">本会话暂无该节点的命中备注记录</div>
              )}

              {props.nodeChecks.length > 0 && (
                <div className="jb-tg-inspector__checks">
                  {props.nodeChecks.map((chk) => {
                    const stMeta = parts.CHECK_STATUS_META[chk.status];
                    return (
                      <div key={chk.id} className="jb-tg-check-item" data-status={chk.status}>
                        <div className="jb-tg-check-item__meta">
                          <antd.Tag color={stMeta.color} className="jb-tag-tight">{stMeta.label}</antd.Tag>
                          {chk.orderIndex > 0 && (
                            <span className="jb-kb-order-tag">#{String(chk.orderIndex)}</span>
                          )}
                          <span>{chk.actor}</span>
                          <span>{formatUtils.formatClockTime({ timestampMs: chk.createdAt })}</span>
                        </div>
                        <div className="jb-tg-check-item__note">{chk.note}</div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {props.activeTab === 'revisions' && (
            <parts.ThinkingRevisionTimeline
              revisions={props.sortedRevisions}
              onSelectSession={props.onSelectSession}
            />
          )}
        </div>
      )}
    </footer>
  );
}
