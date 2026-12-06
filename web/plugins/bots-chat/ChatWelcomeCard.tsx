/**
 * 积木 AI 对话空态欢迎卡组件：
 * 展示当前选中机器人摘要与预置快速示例提示词，点击立即异步发送。
 * 挂载方：web/plugins/bots-chat/ChatPane.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as react from 'react';

/** 欢迎空态预置示例提示词列表。 */
const STARTER_PROMPTS: readonly string[] = [
  '请做个简短自我介绍，并说明当前使用的模型与工作区。',
  '用 Markdown 表格对比“同步阻塞调用”与“异步并发轮询”的差异。',
  '给出一段 TypeScript 规范示例，展示全单对象传参写法。',
];

/** 欢迎引导卡组件属性。 */
export interface ChatWelcomeCardProps {
  /** 当前机器人名称。 */
  readonly botName: string;
  /** 是否禁用发送（如无可用机器人）。 */
  readonly disabled: boolean;
  /** 点击示例提示词立即发送回调。 */
  readonly onSendPrompt: (promptText: string) => void;
}

/**
 * 渲染新会话空白引导卡片与快捷提问列表。
 * 挂载方：web/plugins/bots-chat/ChatPane.tsx。
 * @param props 机器人名与点击回调属性。
 * @returns 欢迎引导卡 JSX 元素。
 */
export function ChatWelcomeCard(props: ChatWelcomeCardProps): react.JSX.Element {
  return (
    <div className="jb-messages-scroll">
      <section className="jb-welcome" aria-label="机器人对话引导卡">
        <div className="jb-welcome__head">
          <div className="jb-welcome__badge">
            <antdIcons.ThunderboltOutlined />
          </div>
          <div>
            <h2 className="jb-welcome__title">开始与 {props.botName} 对话</h2>
            <p className="jb-welcome__sub">
              支持无限连发并发推进、右键引用回复，点「会话 · 轨迹」直跳工作区查看完整工具过程与树形堆栈
            </p>
          </div>
        </div>
        <div className="jb-welcome__prompts">
          {STARTER_PROMPTS.map((promptText) => (
            <button
              key={promptText}
              type="button"
              className="jb-starter-btn"
              disabled={props.disabled}
              onClick={() => props.onSendPrompt(promptText)}
            >
              {promptText}
            </button>
          ))}
        </div>
      </section>
    </div>
  );
}
