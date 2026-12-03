/**
 * 积木 AI 会话地图检查面板辅助解析与正文展示子组件：
 * 提取会话详情的提问/回答与工具调用列表，并使用 MarkdownBody 渲染完整正文。
 */
import * as antd from 'antd';
import * as react from 'react';
import type * as types from '../../core/Types.ts';
import * as markdownBody from '../bots-chat/MarkdownBody.tsx';
import type * as mapTypes from './MapTypes.ts';

/** 状态对应的 AntD Tag 颜色与中文标签查表。 */
export const INSPECTOR_STATUS_MAP: Readonly<
  Record<types.SessionState, { readonly color: string; readonly label: string }>
> = {
  idle: { color: 'default', label: '空闲' },
  running: { color: 'processing', label: '运行中' },
  done: { color: 'success', label: '已完成' },
  stopped: { color: 'warning', label: '已停止' },
  failed: { color: 'error', label: '失败' },
  archived: { color: 'default', label: '已归档' },
};

/**
 * 格式化耗时毫秒数为直观中文时长文本。
 * @param input 毫秒数值。
 * @returns 时长文本。
 */
export function formatElapsedLabel(input: { readonly ms: number }): string {
  if (input.ms < 1000) return `${String(Math.max(0, Math.round(input.ms)))} 毫秒`;

  const sec = input.ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)} 秒`;

  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${String(mins)} 分 ${String(rem)} 秒`;
}

/**
 * 从会话详情中提取用户首条提问、最终回答正文与工具调用摘要列表。
 * @param input 完整会话详情或空值。
 * @returns 整理后的提问、回答与工具调用列表。
 */
export function extractInspectorBodies(input: {
  readonly detail: types.SessionDetail | undefined;
  readonly fallbackNode: mapTypes.SessionMapNode;
}): {
  readonly promptText: string;
  readonly replyText: string;
  readonly toolItems: readonly { readonly id: string; readonly name: string; readonly isError: boolean }[];
} {
  const detail = input.detail;
  if (detail === undefined) {
    return {
      promptText: input.fallbackNode.promptPreview,
      replyText: input.fallbackNode.replyPreview,
      toolItems: [],
    };
  }

  let promptText = '';
  let replyText = '';
  const toolItems: Array<{ readonly id: string; readonly name: string; readonly isError: boolean }> = [];
  const errorByCallId = new Map<string, boolean>();
  for (const msg of detail.transcript) {
    if (msg.role === 'toolResult' && msg.toolCallId !== undefined) {
      errorByCallId.set(msg.toolCallId, msg.isError === true);
    }
  }
  for (const msg of detail.transcript) {
    if (msg.role === 'user' && promptText.length === 0 && msg.text.trim().length > 0) {
      promptText = msg.text;
    }
    if (msg.role === 'assistant' && msg.text.trim().length > 0) {
      replyText = msg.text;
    }
    if (msg.toolCalls !== undefined) {
      for (const tc of msg.toolCalls) {
        toolItems.push({
          id: tc.id,
          name: tc.name,
          isError: errorByCallId.get(tc.id) === true,
        });
      }
    }
  }
  if (promptText.length === 0) {
    promptText = input.fallbackNode.promptPreview;
  }
  if (replyText.length === 0) {
    replyText = input.fallbackNode.replyPreview;
    if (detail.reply.trim().length > 0) {
      replyText = detail.reply;
    }
  }
  return { promptText, replyText, toolItems };
}

/** 多 Bot 归属展示组件属性。 */
export interface InspectorBotAttributionProps {
  readonly node: mapTypes.SessionMapNode; /** 当前选中节点 */
}

/**
 * 渲染选中会话的多 Bot 归属与协作轨迹（单 Bot 时简洁，多 Bot 时清晰展示来源、当前与历史链条）。
 * @param props 选中节点摘要。
 * @returns 多 Bot 归属区域 JSX 元素或空。
 */
export function InspectorBotAttribution(props: InspectorBotAttributionProps): react.JSX.Element | null {
  const node = props.node;
  const chain: string[] = [];
  const seen = new Set<string>();
  for (const cand of [node.originBotId, ...node.handledBotIds, node.currentBotId, node.botId]) {
    const clean = cand.trim();
    if (clean.length > 0 && !seen.has(clean)) {
      seen.add(clean);
      chain.push(clean);
    }
  }
  const firstBot = chain[0];
  if (firstBot === undefined) return null;

  if (chain.length === 1) {
    return (
      <div className="jb-smap-inspector__bot-single">
        <span className="jb-smap-inspector__bot-key">归属 Bot</span>
        <antd.Tag style={{ marginInlineEnd: 0 }}>{firstBot}</antd.Tag>
      </div>
    );
  }

  let origin = firstBot;
  if (node.originBotId.trim().length > 0) {
    origin = node.originBotId.trim();
  }
  const tailBot = chain[chain.length - 1];
  let current = origin;
  if (tailBot !== undefined) {
    current = tailBot;
  }
  if (node.currentBotId.trim().length > 0) {
    current = node.currentBotId.trim();
  }

  return (
    <div className="jb-smap-inspector__bot-trail">
      <div className="jb-smap-inspector__bot-row">
        <span className="jb-smap-inspector__bot-key">来源</span>
        <antd.Tag color="geekblue" style={{ marginInlineEnd: 0 }}>{origin}</antd.Tag>
        <span className="jb-smap-inspector__bot-arrow">→</span>
        <span className="jb-smap-inspector__bot-key">当前</span>
        <antd.Tag color="cyan" style={{ marginInlineEnd: 0 }}>{current}</antd.Tag>
      </div>
      <div className="jb-smap-inspector__bot-row">
        <span className="jb-smap-inspector__bot-key">协作轨迹</span>
        <span className="jb-smap-inspector__bot-chain">{chain.join(' → ')}</span>
      </div>
    </div>
  );
}

/** 检查面板正文滚动区域组件属性。 */
export interface InspectorReadViewProps {
  readonly node: mapTypes.SessionMapNode;           /** 当前选中节点摘要 */
  readonly detail: types.SessionDetail | undefined; /** 懒加载完整详情 */
  readonly loadingDetail: boolean;                  /** 是否正在懒加载正文 */
}

/**
 * 渲染检查面板中的用户指令、助手 Markdown 回复与工具调用标签区。
 * @param props 正文展示所需属性。
 * @returns 正文区域 JSX 元素。
 */
export function InspectorReadView(props: InspectorReadViewProps): react.JSX.Element {
  const bodies = extractInspectorBodies({ detail: props.detail, fallbackNode: props.node });
  return (
    <div className="jb-smap-inspector__body">
      <section className="jb-smap-inspector__block">
        <div className="jb-smap-inspector__label">用户指令</div>
        <div className="jb-smap-inspector__prompt">
          {bodies.promptText.length > 0 && <markdownBody.MarkdownBody markdownText={bodies.promptText} />}
          {bodies.promptText.length === 0 && <span className="jb-smap-inspector__muted">（无用户提问文本）</span>}
        </div>
      </section>

      <section className="jb-smap-inspector__block">
        <div className="jb-smap-inspector__label">
          <span>助手回复</span>
          {props.loadingDetail && <antd.Spin size="small" />}
        </div>
        <div className="jb-smap-inspector__reply">
          {bodies.replyText.length > 0 && <markdownBody.MarkdownBody markdownText={bodies.replyText} />}
          {bodies.replyText.length === 0 && (
            <span className="jb-smap-inspector__muted">
              {props.node.state === 'running' && '模型正在并发推理中…'}
              {props.node.state !== 'running' && '暂无文本回复'}
            </span>
          )}
        </div>
      </section>

      {bodies.toolItems.length > 0 && (
        <section className="jb-smap-inspector__block">
          <div className="jb-smap-inspector__label">工具调用（{String(bodies.toolItems.length)}）</div>
          <div className="jb-smap-inspector__tools">
            {bodies.toolItems.map((tc) => {
              let tagColor = 'cyan';
              if (tc.isError) {
                tagColor = 'red';
              }
              return (
                <antd.Tag key={tc.id} color={tagColor} style={{ marginInlineEnd: 0 }}>
                  {tc.name}
                </antd.Tag>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
