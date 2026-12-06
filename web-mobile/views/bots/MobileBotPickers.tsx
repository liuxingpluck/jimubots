/**
 * 积木 AI 独立手机端机器人与模型底部滑出选择器组件：
 * 1. BotPickerSheet：全触摸友好的机器人切换底部抽屉，展示头像、名称、ID、默认模型与工作区；
 * 2. ModelPickerSheet：带关键词过滤的模型切换底部抽屉，清晰标识当前选定模型与机器人默认模型；
 * 3. 挂载方：web-mobile/views/bots/MobileBotsView.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as mobileBottomSheet from '../../shared/MobileBottomSheet.tsx';
import type * as types from '../../types/Types.ts';
import * as botAttrUtils from '../../utils/BotAttributionUtils.ts';
import * as clipboardUtils from '../../utils/ClipboardUtils.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';
import type * as messageBubble from './MobileMessageBubble.tsx';

/** 机器人切换底部抽屉属性契约。 */
export interface BotPickerSheetProps {
  /** 抽屉是否展开。 */
  readonly open: boolean;
  /** 全部可用机器人清单。 */
  readonly bots: readonly types.BotProfile[];
  /** 当前选中的机器人 ID。 */
  readonly selectedBotId: string;
  /** 关闭抽屉回调。 */
  readonly onClose: () => void;
  /** 点击选中目标机器人回调。 */
  readonly onSelectBot: (botId: string) => void;
}

/** 模型切换底部抽屉属性契约。 */
export interface ModelPickerSheetProps {
  /** 抽屉是否展开。 */
  readonly open: boolean;
  /** 可用脱敏模型目录。 */
  readonly models: readonly types.ModelOptionItem[];
  /** 当前生效模型标识。 */
  readonly activeModel: string;
  /** 当前机器人默认模型标识。 */
  readonly defaultModel: string;
  /** 关闭抽屉回调。 */
  readonly onClose: () => void;
  /** 选中新模型回调。 */
  readonly onSelectModel: (modelId: string) => void;
}

/**
 * 渲染手机端底部「切换机器人」抽屉列表。
 * 挂载方：web-mobile/views/bots/MobileBotsView.tsx。
 * @param props 机器人列表、当前选中 ID 与选择回调。
 * @returns 底部抽屉 JSX 元素。
 */
export function BotPickerSheet(props: BotPickerSheetProps): react.JSX.Element {
  return (
    <mobileBottomSheet.MobileBottomSheet
      open={props.open}
      title="切换机器人"
      subtitle={`共 ${String(props.bots.length)} 个`}
      onClose={props.onClose}
    >
      <div className="jb-m-picker-list">
        {props.bots.length === 0 && (
          <div className="jb-empty-hint">暂无可用机器人配置。</div>
        )}
        {props.bots.map((bot) => {
          const active = bot.id === props.selectedBotId;
          let itemClass = 'jb-m-picker-row';
          if (active) {
            itemClass += ' is-active';
          }
          const initial = bot.name.trim().slice(0, 1);
          let avatarChar = '机';
          if (initial.length > 0) {
            avatarChar = initial;
          }
          return (
            <button
              key={bot.id}
              type="button"
              className={itemClass}
              onClick={() => {
                props.onSelectBot(bot.id);
                props.onClose();
              }}
            >
              <span className="jb-m-picker-row__avatar" aria-hidden="true">
                {avatarChar}
              </span>
              <span className="jb-m-picker-row__main">
                <span className="jb-m-picker-row__title-row">
                  <span className="jb-m-picker-row__title">{bot.name}</span>
                  <span className="jb-mono-chip">{bot.id}</span>
                </span>
                <span className="jb-m-picker-row__sub">
                  模型：{formatUtils.formatCompactModelName({ model: bot.model })} · 工作区：{bot.workspace || 'default'}
                </span>
              </span>
              {active && <antdIcons.CheckOutlined className="jb-m-picker-row__check" />}
            </button>
          );
        })}
      </div>
    </mobileBottomSheet.MobileBottomSheet>
  );
}

/**
 * 渲染手机端底部「切换本机器人模型」抽屉列表（带关键词过滤）。
 * 挂载方：web-mobile/views/bots/MobileBotsView.tsx。
 * @param props 模型列表、当前模型与选择回调。
 * @returns 底部抽屉 JSX 元素。
 */
export function ModelPickerSheet(props: ModelPickerSheetProps): react.JSX.Element {
  const [keyword, setKeyword] = react.useState<string>('');

  react.useEffect(() => {
    if (!props.open) {
      setKeyword('');
    }
  }, [props.open]);

  const options = react.useMemo(() => {
    return botAttrUtils.buildModelSelectOptions({
      models: props.models,
      preferredModel: props.activeModel,
      defaultModel: props.defaultModel,
    });
  }, [props.models, props.activeModel, props.defaultModel]);

  const cleanKeyword = keyword.trim().toLowerCase();
  const filtered = options.filter((opt) => {
    if (cleanKeyword.length === 0) return true;

    return opt.label.toLowerCase().includes(cleanKeyword);
  });

  return (
    <mobileBottomSheet.MobileBottomSheet
      open={props.open}
      title="切换对话模型"
      subtitle={`可用 ${String(options.length)} 项`}
      onClose={props.onClose}
    >
      <div className="jb-m-picker-search">
        <antd.Input
          allowClear
          prefix={<antdIcons.SearchOutlined />}
          placeholder="搜索供应商或模型名…"
          value={keyword}
          onChange={(ev) => setKeyword(ev.target.value)}
        />
      </div>

      <div className="jb-m-picker-list">
        {filtered.length === 0 && (
          <div className="jb-empty-hint">未匹配到符合条件的模型。</div>
        )}
        {filtered.map((opt) => {
          const active = opt.value === props.activeModel;
          const isDefault = opt.value === props.defaultModel;
          let itemClass = 'jb-m-picker-row';
          if (active) {
            itemClass += ' is-active';
          }
          return (
            <button
              key={opt.value}
              type="button"
              className={itemClass}
              onClick={() => {
                props.onSelectModel(opt.value);
                props.onClose();
              }}
            >
              <span className="jb-m-picker-row__main">
                <span className="jb-m-picker-row__title-row">
                  <span className="jb-m-picker-row__title">
                    {formatUtils.formatCompactModelName({ model: opt.value })}
                  </span>
                  {isDefault && <antd.Tag color="cyan" className="jb-tag-tight">默认</antd.Tag>}
                </span>
                <span className="jb-m-picker-row__sub">{opt.label}</span>
              </span>
              {active && <antdIcons.CheckOutlined className="jb-m-picker-row__check" />}
            </button>
          );
        })}
      </div>
    </mobileBottomSheet.MobileBottomSheet>
  );
}

/** 消息长按或点击 ⋯ 快捷操作底部抽屉属性契约。 */
export interface MessageActionSheetProps {
  /** 当前选中的消息操作目标（为空时关闭抽屉）。 */
  readonly target: messageBubble.MobileMessageActionTarget | null;
  /** 关闭底部操作抽屉回调。 */
  readonly onClose: () => void;
  /** 选中「引用回复」回调。 */
  readonly onQuote: (target: messageBubble.MobileMessageActionTarget) => void;
  /** 选中「查看轨迹 / 会话」回调。 */
  readonly onInspectTrace: (input: {
    /** 目标 20 位会话编号。 */
    readonly sessionId: string;
    /** 可选会话模型标识。 */
    readonly model?: string;
    /** 关联会话是否仍在运行。 */
    readonly isRunning?: boolean;
  }) => void;
}

/**
 * 渲染消息长按/更多操作底部快捷菜单（引用回复 / 复制全文 / 查看 5 层调用树轨迹）。
 * 挂载方：web-mobile/views/bots/MobileBotsView.tsx。
 * @param props 操作目标及引用/看轨迹/关闭回调。
 * @returns 底部操作抽屉 JSX 元素。
 */
export function MessageActionSheet(props: MessageActionSheetProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const target = props.target;

  let subtitle: string | undefined;
  if (target !== null) {
    subtitle = target.senderLabel;
  }

  return (
    <mobileBottomSheet.MobileBottomSheet
      open={target !== null}
      title="消息快捷操作"
      subtitle={subtitle}
      onClose={props.onClose}
    >
      {target !== null && (
        <div className="jb-m-action-sheet">
          {target.quoteBody.trim().length > 0 && (
            <button
              type="button"
              className="jb-m-action-sheet__btn"
              onClick={() => {
                props.onQuote(target);
                props.onClose();
              }}
            >
              <antdIcons.RollbackOutlined />
              <span>引用回复</span>
            </button>
          )}

          {target.copyText.trim().length > 0 && (
            <button
              type="button"
              className="jb-m-action-sheet__btn"
              onClick={() => {
                void clipboardUtils.copyTextSafe({ text: target.copyText }).then((ok) => {
                  if (ok) {
                    void antdMsg.success('已复制全文');
                  }
                });
                props.onClose();
              }}
            >
              <antdIcons.CopyOutlined />
              <span>复制全文</span>
            </button>
          )}

          {target.sessionId.length > 0 && (
            <button
              type="button"
              className="jb-m-action-sheet__btn is-primary"
              onClick={() => {
                props.onClose();
                props.onInspectTrace({
                  sessionId: target.sessionId,
                  model: target.model,
                  isRunning: target.isRunning,
                });
              }}
            >
              <antdIcons.BranchesOutlined />
              <span>查看轨迹 / 会话（5 层调用树）</span>
            </button>
          )}
        </div>
      )}
    </mobileBottomSheet.MobileBottomSheet>
  );
}
