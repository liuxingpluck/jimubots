/**
 * 积木 AI 交互式新手引导弹窗组件：
 * 提供 4 步可操作的新手引导（选机器人 -> 发首句对话 -> 看三轨竖线日志 -> 换主题/开设置），
 * 学习进度经 /api/auth/preferences 持久化，可随时从顶栏重新打开或重置。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import type * as types from '../../types/Types.ts';
import * as uiStoreMod from '../../stores/UiStore.ts';

/** 交互式新手引导 4 个固定步骤定义。 */
export const GUIDE_STEPS: readonly types.GuideStepItem[] = [
  {
    id: 'select-bot',
    title: '1. 选定对话机器人',
    summary: '左侧「机器人」列表展示 config.yaml 中配置的全部助手、绑定模型与默认工作区。',
    actionHint: '点击左侧任意机器人即可切换上下文，并直接加载该机器人的完整连续聊天记录。',
    targetLabel: '我已了解选机器人',
  },
  {
    id: 'send-first-chat',
    title: '2. 在连续聊天流中发消息',
    summary: '每条消息直接在连续聊天区底部追加，后端自动生成独立 20 位并发会话并在完成后自动整块刷新回复。',
    actionHint: '在底部输入框按 Enter 立即连发（Shift+Enter 换行），点击消息下方「会话 #后8位 · 轨迹」可查看执行堆栈。',
    targetLabel: '标记此步已完成',
  },
  {
    id: 'inspect-logs',
    title: '3. 查看三轨竖线日志',
    summary: '全链路日志分三轨自动落盘：总日志 jimu-YYYYMMDD.log、单会话 sessions/<id>.log 与前端 web-YYYYMMDD.log。',
    actionHint: '前端关键交互动作、非轮询 HTTP 请求与异常错误都会防抖落盘到 logs/web-YYYYMMDD.log。',
    targetLabel: '点亮日志步骤',
  },
  {
    id: 'theme-and-settings',
    title: '4. 换主题与打开设置',
    summary: '顶栏支持暗黑科技风与极简浅色一键切换，设置抽屉可查看在线插件、数据库路径与脱敏配置。',
    actionHint: '可以点击下方按钮立即打开设置抽屉或预览切换主题，偏好会自动存入 SQLite。',
    targetLabel: '打开设置抽屉体验',
  },
];

/**
 * 渲染 4 步交互式新手引导 Modal 弹窗。
 * 挂载方：web/App.tsx。
 * @returns AntD Modal JSX 元素。
 */
export function InteractiveGuideModal(): react.JSX.Element {

  //==========================================================
  //  1. 订阅新手引导状态并计算当前步骤与完成进度百分比
  //==========================================================
  const open = uiStoreMod.useUiStore((state) => state.guideOpen);
  const stepIndex = uiStoreMod.useUiStore((state) => state.guideStepIndex);
  const completedIds = uiStoreMod.useUiStore((state) => state.guideCompleted);
  const setGuideOpen = uiStoreMod.useUiStore((state) => state.setGuideOpen);
  const setSettingsOpen = uiStoreMod.useUiStore((state) => state.setSettingsOpen);
  const setGuideStep = uiStoreMod.useUiStore((state) => state.setGuideStep);
  const completeGuideStep = uiStoreMod.useUiStore((state) => state.completeGuideStep);
  const finishGuide = uiStoreMod.useUiStore((state) => state.finishGuide);
  const resetGuide = uiStoreMod.useUiStore((state) => state.resetGuide);
  const toggleTheme = uiStoreMod.useUiStore((state) => state.toggleTheme);

  const safeIndex = Math.max(0, Math.min(stepIndex, GUIDE_STEPS.length - 1));
  const activeStep = GUIDE_STEPS[safeIndex] as types.GuideStepItem;
  const isStepDone = completedIds.includes(activeStep.id);
  const allStepIds = GUIDE_STEPS.map((item) => item.id);
  const progressPercent = Math.round((completedIds.length / GUIDE_STEPS.length) * 100);
  const stepItems = GUIDE_STEPS.map((step) => {
    let stepStatus: 'finish' | undefined;
    if (completedIds.includes(step.id)) {
      stepStatus = 'finish';
    }
    return {
      title: step.title.replace(/^\d+\.\s*/u, ''),
      status: stepStatus,
    };
  });

  //==========================================================
  //  2. 绑定引导动作处理并渲染分步导航与交互体验卡片
  //==========================================================
  /** 处理当前引导步骤的交互式体验动作并点亮进度。 */
  const handleStepAction = (): void => {
    completeGuideStep({ stepId: activeStep.id });
    if (activeStep.id === 'theme-and-settings') {
      setGuideOpen({ open: false });
      setSettingsOpen({ open: true });
    }
  };

  return (
    <antd.Modal
      open={open}
      title={
        <span>
          <antdIcons.CompassOutlined className="jb-guide-modal__title-icon" />
          交互式新手引导（已掌握 {String(completedIds.length)} / {String(GUIDE_STEPS.length)} 步）
        </span>
      }
      width={680}
      footer={null}
      onCancel={() => setGuideOpen({ open: false })}
    >
      <div className="jb-guide-modal">
        <antd.Progress percent={progressPercent} size="small" strokeColor="var(--jb-accent)" />

        <antd.Steps
          current={safeIndex}
          size="small"
          onChange={(nextIdx) => setGuideStep({ stepIndex: nextIdx })}
          items={stepItems}
        />

        <div className="jb-guide-modal__card">
          <h3 className="jb-guide-modal__title">{activeStep.title}</h3>
          <p className="jb-guide-modal__summary">{activeStep.summary}</p>
          <div className="jb-guide-modal__hint">
            <antdIcons.BulbOutlined className="jb-guide-modal__hint-icon" />
            {activeStep.actionHint}
          </div>
          <antd.Space wrap>
            <antd.Button
              type="primary"
              size="small"
              icon={<antdIcons.CheckCircleOutlined />}
              onClick={handleStepAction}
            >
              {activeStep.targetLabel}
            </antd.Button>
            {activeStep.id === 'theme-and-settings' && (
              <antd.Button
                size="small"
                icon={<antdIcons.BgColorsOutlined />}
                onClick={toggleTheme}
              >
                预览切换主题
              </antd.Button>
            )}
            {isStepDone && <antd.Tag color="success">本步已掌握</antd.Tag>}
          </antd.Space>
        </div>

        <div className="jb-guide-modal__footer">
          <antd.Button size="small" type="text" onClick={resetGuide}>
            重置引导进度
          </antd.Button>

          <antd.Space>
            <antd.Button
              disabled={safeIndex === 0}
              onClick={() => setGuideStep({ stepIndex: safeIndex - 1 })}
            >
              上一步
            </antd.Button>
            {safeIndex < GUIDE_STEPS.length - 1 && (
              <antd.Button
                type="primary"
                onClick={() => {
                  completeGuideStep({ stepId: activeStep.id });
                  setGuideStep({ stepIndex: safeIndex + 1 });
                }}
              >
                下一步
              </antd.Button>
            )}
            {safeIndex === GUIDE_STEPS.length - 1 && (
              <antd.Button
                type="primary"
                onClick={() => finishGuide({ allStepIds })}
              >
                完成全部引导
              </antd.Button>
            )}
          </antd.Space>
        </div>
      </div>
    </antd.Modal>
  );
}
