/**
 * 积木 AI 思考强度选择、按模型隔离的作用域 Hook 与语义状态徽章共享组件（归位 web/shared/）：
 * 1. 透传导出 web/utils/ThinkingEffortUtils.ts 的纯函数工具；
 * 2. ThinkingEffortSelect 严格按当前模型支持的 reasoningLevels 渲染纯文字下拉框（无图标、无悬停提示框，不支持时返回 null 隐藏）；
 * 3. ThinkingEffortBadge 仅在真实使用具体档位时清爽展示，default 或空串直接返回 null 不渲染；
 * 4. 调用方：ChatPane.tsx、ChatTurnCards.tsx、MapInspector.tsx、MapInspectorParts.tsx、
 *           WorkspaceSessionComposer.tsx、WorkspaceForkBox.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as types from '../types/Types.ts';
import * as effortUtils from '../utils/ThinkingEffortUtils.ts';

/** 格式化思考强度完整可读标签函数透传导出。 */
export const formatThinkingEffortLabel = effortUtils.formatThinkingEffortLabel;

/** 格式化气泡头栏思考强度徽章短文案函数透传导出。 */
export const formatThinkingEffortBadgeLabel = effortUtils.formatThinkingEffortBadgeLabel;

/** 格式化对话树极简思考强度标签函数透传导出。 */
export const formatThinkingEffortTreeLabel = effortUtils.formatThinkingEffortTreeLabel;

/** 思考强度枚举值规整函数透传导出。 */
export const normalizeThinkingEffort = effortUtils.normalizeThinkingEffort;

/** 思考强度默认次高档解析函数透传导出。 */
export const resolveDefaultThinkingEffort = effortUtils.resolveDefaultThinkingEffort;

/** 按模型目录查询思考强度规格函数透传导出。 */
export const resolveModelReasoningSpec = effortUtils.resolveModelReasoningSpec;

/** 读取持久化思考强度函数透传导出。 */
export const readSavedThinkingEffort = effortUtils.readSavedThinkingEffort;

/** 保存思考强度函数透传导出。 */
export const saveThinkingEffort = effortUtils.saveThinkingEffort;

/**
 * 按「作用域:模型」管理并持久化思考强度的 React Hook：
 * 切换至尚未记忆或已失效的档位时自动回落至次高档，模型不支持思考调节时返回 undefined。
 * 调用方：ChatPane.tsx、MapInspector.tsx、WorkspaceSessionComposer.tsx、WorkspaceForkBox.tsx。
 * @param input 基础作用域键、当前模型标识、支持档位列表与推荐默认档位。
 * @returns 当前模型下生效的思考强度与更新持久化回调。
 */
export function useScopedThinkingEffort(input: {
  /** 基础持久化作用域键（如 `bot:dev` 或 `workspace:proj`，空串时不写盘）。 */
  readonly scopeKey: string;
  /** 当前生效模型标识（拼入持久化键 `${scopeKey}:${modelId}` 实现分模型记忆）。 */
  readonly modelId?: string;
  /** 当前模型真实支持的思考强度档位列表。 */
  readonly reasoningLevels?: readonly string[];
  /** 后端计算好的默认思考强度档位（通常为最高档之下的次高档）。 */
  readonly defaultLevel?: string;
}): {
  /** 当前模型下实际生效的思考强度（模型不支持时为 undefined）。 */
  readonly thinkingEffort: types.ThinkingEffort | undefined;
  /** 切换并持久化当前作用域与模型对应的思考强度。 */
  readonly setThinkingEffort: (nextEffort: types.ThinkingEffort) => void;
} {
  // ==================== 1. 拼装模型隔离存储键并同步读取持久化档位 ====================
  const storageScopeKey = effortUtils.buildScopedThinkingEffortKey({
    scopeKey: input.scopeKey,
    modelId: input.modelId,
  });

  const [scopedState, setScopedState] = react.useState<{
    readonly storageScopeKey: string;
    readonly effort: types.ThinkingEffort | undefined;
  }>(() => ({
    storageScopeKey,
    effort: effortUtils.readSavedConcreteThinkingEffort({ scopeKey: storageScopeKey }),
  }));

  react.useEffect(() => {
    const persisted = effortUtils.readSavedConcreteThinkingEffort({ scopeKey: storageScopeKey });
    setScopedState({ storageScopeKey, effort: persisted });
  }, [storageScopeKey]);

  // ==================== 2. 校验当前模型支持列表并计算最终生效档位（默认次高档） ====================
  const validLevels = react.useMemo(
    () => effortUtils.normalizeReasoningLevels({ levels: input.reasoningLevels }),
    [input.reasoningLevels],
  );
  const resolvedDefault = react.useMemo(
    () =>
      effortUtils.resolveDefaultThinkingEffort({
        levels: validLevels,
        defaultLevel: input.defaultLevel,
      }),
    [validLevels, input.defaultLevel],
  );

  let savedCandidate = scopedState.effort;
  if (scopedState.storageScopeKey !== storageScopeKey) {
    savedCandidate = effortUtils.readSavedConcreteThinkingEffort({ scopeKey: storageScopeKey });
  }

  let currentEffort: types.ThinkingEffort | undefined;
  if (validLevels.length > 0) {
    currentEffort = resolvedDefault;
    if (savedCandidate !== undefined && validLevels.includes(savedCandidate)) {
      currentEffort = savedCandidate;
    }
  }

  const setThinkingEffort = react.useCallback(
    (nextEffort: types.ThinkingEffort): void => {
      const normalized = effortUtils.normalizeThinkingEffort({ value: nextEffort });
      if (normalized === 'default') return;

      effortUtils.saveThinkingEffort({ scopeKey: storageScopeKey, effort: normalized });
      setScopedState({ storageScopeKey, effort: normalized });
    },
    [storageScopeKey],
  );

  return { thinkingEffort: currentEffort, setThinkingEffort };
}

/** 紧凑思考强度下拉选择器组件属性契约。 */
export interface ThinkingEffortSelectProps {
  /** 当前选中的思考强度枚举值（未指定时自动回落次高档）。 */
  readonly value?: types.ThinkingEffort;
  /** 当前模型真实支持的思考强度档位列表（为空时直接隐藏选择器）。 */
  readonly reasoningLevels?: readonly string[];
  /** 后端计算好的默认思考强度档位（用于未命中时回落次高档）。 */
  readonly defaultLevel?: string;
  /** 是否禁用选择器。 */
  readonly disabled?: boolean;
  /** 可选额外 CSS 类名。 */
  readonly className?: string;
  /** 切换思考强度回调。 */
  readonly onChange: (nextEffort: types.ThinkingEffort) => void;
}

/**
 * 渲染紧贴模型选择器的纯文字紧凑 `<antd.Select size="small" />` 思考强度选择器：
 * 模型不支持思考调节（reasoningLevels 为空）时直接返回 null 隐藏；无图标、无 Tooltip、无原生 title 浮框。
 * 调用方：ChatPane.tsx、WorkspaceSessionComposer.tsx、WorkspaceForkBox.tsx、MapInspector.tsx。
 * @param props 当前选中值、模型支持档位列表、默认档位与切换回调。
 * @returns 紧凑纯文字选择器或 null。
 */
export function ThinkingEffortSelect(props: ThinkingEffortSelectProps): react.JSX.Element | null {
  const validLevels = react.useMemo(
    () => effortUtils.normalizeReasoningLevels({ levels: props.reasoningLevels }),
    [props.reasoningLevels],
  );
  const options = react.useMemo(() => {
    return validLevels.map((effortKey) => {
      const labelText = effortUtils.formatThinkingEffortLabel({ effort: effortKey });
      return {
        value: effortKey,
        label: <span>{labelText}</span>,
      };
    });
  }, [validLevels]);

  if (validLevels.length === 0) {
    return (
      <span className="jb-thinking-none-icon" aria-label="无思考档位">
        <antdIcons.BulbOutlined />
      </span>
    );
  }

  let currentEffort = effortUtils.resolveDefaultThinkingEffort({
    levels: validLevels,
    defaultLevel: props.defaultLevel,
  });
  if (props.value !== undefined) {
    const normalizedVal = effortUtils.normalizeThinkingEffort({ value: props.value });
    if (normalizedVal !== 'default' && validLevels.includes(normalizedVal)) {
      currentEffort = normalizedVal;
    }
  }
  if (currentEffort === undefined) {
    currentEffort = validLevels[0];
  }

  let selectCls = 'jb-thinking-select';
  if (props.className !== undefined && props.className.trim().length > 0) {
    selectCls = `jb-thinking-select ${props.className.trim()}`;
  }

  const isMutedEffort = currentEffort === 'none' || currentEffort === 'off';

  return (
    <span className="jb-thinking-select-wrap" data-effort={currentEffort} data-muted={isMutedEffort}>
      <antd.Select<types.ThinkingEffort>
        size="small"
        className={selectCls}
        popupMatchSelectWidth={false}
        aria-label="选择思考强度"
        disabled={props.disabled === true}
        value={currentEffort}
        options={options}
        onChange={(val) => {
          const next = effortUtils.normalizeThinkingEffort({ value: val });
          if (next !== 'default') {
            props.onChange(next);
          }
        }}
      />
    </span>
  );
}

/** 助手气泡与会话元信息栏思考强度状态徽章属性契约。 */
export interface ThinkingEffortBadgeProps {
  /** 本轮实际使用的思考强度档位（为 default 或空值时可按需显示灰色无思考图标）。 */
  readonly effort?: types.ThinkingEffort;
  /** 是否使用极简紧凑尺寸（用于运行中迷你胶囊或元信息行）。 */
  readonly compact?: boolean;
  /** 无思考档位（undefined / default / none / off）时是否渲染极简灰色图标。 */
  readonly showMutedIconWhenNone?: boolean;
}

/**
 * 渲染清爽思考强度状态徽章：
 * 1. 当无思考档位（none / off，或开启 showMutedIconWhenNone 且为 undefined / default）时渲染低调灰色图标；
 * 2. 当为具体有效思考档位（low ~ ultra）时展示彩色档位短徽章，零悬停浮框。
 * 调用方：ChatTurnCards.tsx、MapInspectorParts.tsx。
 * @param props 思考强度枚举、紧凑模式开关与无思考灰色图标开关。
 * @returns 思考强度状态徽章或灰色无思考图标 JSX 元素，否则返回 null。
 */
export function ThinkingEffortBadge(props: ThinkingEffortBadgeProps): react.JSX.Element | null {
  let normalized: types.ThinkingEffort = 'default';
  if (props.effort !== undefined) {
    normalized = effortUtils.normalizeThinkingEffort({ value: props.effort });
  }
  const isNoneOrOff = normalized === 'none' || normalized === 'off';
  const isDefaultOrMissing = normalized === 'default';

  if (isNoneOrOff || (isDefaultOrMissing && props.showMutedIconWhenNone === true)) {
    return (
      <span
        className="jb-thinking-badge jb-thinking-badge--muted-icon"
        data-effort="none"
        aria-label="无思考档位"
      >
        <antdIcons.BulbOutlined />
      </span>
    );
  }
  if (isDefaultOrMissing) return null;

  const shortLabel = effortUtils.formatThinkingEffortBadgeLabel({ effort: normalized });
  if (shortLabel.length === 0) return null;

  let badgeClass = `jb-thinking-badge jb-thinking-badge--${normalized}`;
  if (props.compact === true) {
    badgeClass += ' jb-thinking-badge--compact';
  }

  return (
    <span className={badgeClass} data-effort={normalized}>
      <span>{shortLabel}</span>
    </span>
  );
}
