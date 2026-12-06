/**
 * 积木 AI 独立手机端底部三栏安全区主导航栏组件：
 * 1. 固定吸底并自动适配 env(safe-area-inset-bottom)，单个按钮触控热区 >= 44px；
 * 2. 严格收敛「机器人 / 工作区 / 清单」三栏入口，结合后端能力开关动态控制可见性；
 * 3. 挂载方：web-mobile/App.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as react from 'react';
import * as botStoreMod from '../stores/BotStore.ts';
import * as uiStoreMod from '../stores/UiStore.ts';
import type * as types from '../types/Types.ts';

/** 底部三栏单页签元信息定义。 */
interface MobileNavItem {
  /** 主导航枚举值。 */
  readonly id: types.MobileNavId;
  /** 导航短中文标签。 */
  readonly label: string;
  /** 图标元素。 */
  readonly icon: react.JSX.Element;
}

/** 固定三栏主导航配置顺序。 */
const NAV_ITEMS: readonly MobileNavItem[] = [
  { id: 'bots', label: '机器人', icon: <antdIcons.RobotOutlined /> },
  { id: 'workspace', label: '工作区', icon: <antdIcons.AppstoreOutlined /> },
  { id: 'checklist', label: '清单', icon: <antdIcons.CheckSquareOutlined /> },
];

/**
 * 判断指定导航在服务端能力门控下是否启用（内部辅助）。
 * @param input 导航 ID 与服务健康摘要。
 * @returns 启用返回 true。
 */
function isNavEnabledByCapabilities(input: {
  readonly id: types.MobileNavId;
  readonly health: types.HealthInfo | undefined;
}): boolean {
  if (input.health === undefined) return true;

  const caps = input.health.capabilities;
  if (input.id === 'bots') return caps.bots !== false;
  if (input.id === 'workspace') return caps.workspace !== false;

  return caps.checklist !== false;
}

/**
 * 渲染手机端底部三栏安全区导航条。
 * 挂载方：web-mobile/App.tsx。
 * @returns 底部导航 nav JSX 元素。
 */
export function MobileBottomNav(): react.JSX.Element {
  const activeNav = uiStoreMod.useUiStore((state) => state.activeNav);
  const setActiveNav = uiStoreMod.useUiStore((state) => state.setActiveNav);
  const health = botStoreMod.useBotStore((state) => state.health);

  const visibleItems = NAV_ITEMS.filter((item) =>
    isNavEnabledByCapabilities({ id: item.id, health }),
  );

  return (
    <nav className="jb-m-bottom-nav" aria-label="手机端主导航">
      {visibleItems.map((item) => {
        const active = activeNav === item.id;
        let btnClass = 'jb-m-bottom-nav__item';
        let ariaCurrent: 'page' | undefined;
        if (active) {
          btnClass += ' is-active';
          ariaCurrent = 'page';
        }
        return (
          <button
            key={item.id}
            type="button"
            className={btnClass}
            aria-current={ariaCurrent}
            onClick={() => setActiveNav({ nav: item.id })}
          >
            <span className="jb-m-bottom-nav__icon" aria-hidden="true">
              {item.icon}
            </span>
            <span className="jb-m-bottom-nav__label">{item.label}</span>
          </button>
        );
      })}
    </nav>
  );
}
