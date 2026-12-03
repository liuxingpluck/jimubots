/**
 * 积木 AI 界面全局状态切片（Zustand 5）：
 * 管理暗黑科技风/浅色双主题切换、插件页签、设置抽屉、交互式引导进度、鉴权态与偏好持久化。
 */
import * as zustand from 'zustand';
import * as apiClient from '../core/ApiClient.ts';
import * as storeMiddleware from '../core/StoreMiddleware.ts';
import type * as types from '../core/Types.ts';
import * as webBusMod from '../core/WebBus.ts';
import * as prefsHelper from './UiPrefsHelper.ts';

/** 全局界面状态字段与动作契约。 */
export interface UiStoreState {
  readonly theme: types.ThemeMode;                                       /** 当前激活主题（默认 dark-tech） */
  readonly activeNav: types.WebNavId;                                    /** 当前主导航页签（机器人 / 工作区） */
  readonly activePluginId: types.PluginId;                               /** 当前主展示插件 ID */
  readonly settingsOpen: boolean;                                        /** 设置抽屉是否展开 */
  readonly guideOpen: boolean;                                           /** 交互式引导弹窗是否打开 */
  readonly guideStepIndex: number;                                       /** 当前交互式引导停留步骤下标 */
  readonly guideCompleted: readonly string[];                            /** 已掌握的引导步骤 ID 集合 */
  readonly guideDismissed: boolean;                                      /** 是否已完成或关闭过完整引导 */
  readonly refreshTick: number;                                          /** 全局刷新触发递增计数器 */
  readonly authState: 'checking' | 'authenticated' | 'unauthorized';       /** 当前登录鉴权状态 */
  readonly authMe: types.AuthMeResponse | undefined;                     /** 当前登录用户信息快照 */
  readonly settingsSnapshot: Record<string, unknown> | undefined;        /** 脱敏配置快照缓存 */
  readonly loadingSettings: boolean;                                     /** 是否正在拉取设置快照 */
  readonly reloadingSettings: boolean;                                   /** 是否正在重载磁盘配置 */
  readonly initThemeFromCache: () => void;                               /** 从本地缓存恢复主题防止闪烁 */
  readonly setActiveNav: (input: { readonly nav: types.WebNavId }) => void; /** 切换主导航页签 */
  readonly setTheme: (input: { readonly theme: types.ThemeMode }) => void; /** 切换并持久化主题 */
  readonly toggleTheme: () => void;                                      /** 一键切换暗黑科技风与浅色 */
  readonly setSettingsOpen: (input: { readonly open: boolean }) => void; /** 开关设置抽屉 */
  readonly setGuideOpen: (input: { readonly open: boolean }) => void;    /** 开关交互引导弹窗 */
  readonly setGuideStep: (input: { readonly stepIndex: number }) => void; /** 切换引导步骤下标 */
  readonly completeGuideStep: (input: { readonly stepId: string }) => void; /** 标记引导步骤完成 */
  readonly finishGuide: (input: { readonly allStepIds: readonly string[] }) => void; /** 完成全部引导 */
  readonly resetGuide: () => void;                                       /** 重置全部引导学习进度 */
  readonly triggerGlobalRefresh: () => void;                             /** 触发全局数据刷新广播 */
  readonly checkAuthAndLoadPrefs: () => Promise<boolean>;                /** 校验鉴权身份并加载偏好 */
  readonly setUnauthorized: () => void;                                  /** 标记为未登录态唤醒令牌弹窗 */
  readonly loadSettingsSnapshot: (input?: { readonly silent?: boolean }) => Promise<void>; /** 加载脱敏设置 */
  readonly reloadServerConfig: () => Promise<void>;                      /** 触发服务端热重读 config.yaml */
}

/** 全局 UI 状态 Store 实例。 */
export const useUiStore = zustand.create<UiStoreState>(
  storeMiddleware.withStateLogging<UiStoreState>({
    storeName: 'UiStore',
    creator: (set, get) => {
      const commit = (input: {
        readonly action: string;
        readonly reason: string;
        readonly patch: Partial<UiStoreState>;
      }): void => {
        prefsHelper.commitUiState({
          setFn: (rawPatch) => set(rawPatch as Partial<UiStoreState>),
          action: input.action,
          reason: input.reason,
          patch: input.patch,
        });
      };

      return {
        theme: 'dark-tech',
        activeNav: 'bots',
        activePluginId: 'bots-chat',
        settingsOpen: false,
        guideOpen: false,
        guideStepIndex: 0,
        guideCompleted: [],
        guideDismissed: false,
        refreshTick: 0,
        authState: 'checking',
        authMe: undefined,
        settingsSnapshot: undefined,
        loadingSettings: false,
        reloadingSettings: false,

        /** 从浏览器 localStorage 快速恢复首帧主题，避免白闪。 */
        initThemeFromCache(): void {
          const resolved = prefsHelper.readCachedThemeMode();
          prefsHelper.applyThemeToDom({ theme: resolved });
          commit({ action: 'initThemeFromCache', reason: '初始化：应用本地缓存主题', patch: { theme: resolved } });
        },

        /** 在「机器人」与「工作区」主导航页签之间切换。 */
        setActiveNav(input): void {
          if (get().activeNav === input.nav) return;

          let nextPlugin: types.PluginId = 'bots-chat';
          if (input.nav === 'workspace') {
            nextPlugin = 'workspaces';
          }
          commit({
            action: 'setActiveNav',
            reason: `切换主导航页签为 ${input.nav}`,
            patch: { activeNav: input.nav, activePluginId: nextPlugin },
          });
        },

        /** 切换当前界面主题，同步 DOM 属性、WebBus 通知与后端偏好库。 */
        setTheme(input): void {
          const nextTheme = prefsHelper.normalizeThemeMode(input.theme);
          prefsHelper.applyThemeToDom({ theme: nextTheme });
          commit({ action: 'setTheme', reason: '用户切换界面外观主题', patch: { theme: nextTheme } });
          webBusMod.webBus.emit({
            from: 'UiStore',
            event: 'ui/theme-changed',
            payload: { theme: nextTheme },
            reason: '通知全部前端组件同步更新主题',
          });
          void prefsHelper.syncPrefsPatch({ patch: { theme: nextTheme } });
        },

        /** 在暗黑科技风与极简浅色模式间一键切换。 */
        toggleTheme(): void {
          let nextTheme: types.ThemeMode = 'light';
          if (get().theme === 'light') {
            nextTheme = 'dark-tech';
          }
          get().setTheme({ theme: nextTheme });
        },

        /** 打开或关闭系统设置抽屉。 */
        setSettingsOpen(input): void {
          let reasonText = '收起系统设置抽屉';
          if (input.open) {
            reasonText = '打开系统设置抽屉查看服务状态与脱敏配置';
          }
          commit({ action: 'setSettingsOpen', reason: reasonText, patch: { settingsOpen: input.open } });
        },

        /** 打开或关闭交互式新手引导弹窗。 */
        setGuideOpen(input): void {
          let reasonText = '收起交互式新手引导弹窗';
          if (input.open) {
            reasonText = '打开交互式新手引导弹窗';
          }
          commit({ action: 'setGuideOpen', reason: reasonText, patch: { guideOpen: input.open } });
        },

        /** 切换当前引导步骤下标并同步持久化。 */
        setGuideStep(input): void {
          const bounded = Math.max(0, input.stepIndex);
          commit({
            action: 'setGuideStep',
            reason: `切换引导步骤至第 ${String(bounded + 1)} 步`,
            patch: { guideStepIndex: bounded },
          });
          void prefsHelper.syncPrefsPatch({ patch: { guideStepIndex: bounded } });
        },

        /** 将指定引导步骤标记为已完成并同步落盘。 */
        completeGuideStep(input): void {
          const current = get().guideCompleted;
          if (current.includes(input.stepId)) return;

          const nextList = [...current, input.stepId];
          commit({
            action: 'completeGuideStep',
            reason: `标记新手引导步骤「${input.stepId}」已完成`,
            patch: { guideCompleted: nextList },
          });
          webBusMod.webBus.emit({
            from: 'UiStore',
            event: 'guide/completed',
            payload: { stepId: input.stepId },
            reason: '广播引导步骤掌握进度变更',
          });
          void prefsHelper.syncPrefsPatch({ patch: { guideCompleted: nextList } });
        },

        /** 标记全部引导步骤完成并关闭弹窗。 */
        finishGuide(input): void {
          const mergedSet = new Set<string>(get().guideCompleted);
          for (const stepId of input.allStepIds) {
            mergedSet.add(stepId);
          }
          const nextCompleted = [...mergedSet];
          commit({
            action: 'finishGuide',
            reason: '完成全部新手引导并持久化进度',
            patch: { guideCompleted: nextCompleted, guideDismissed: true, guideOpen: false },
          });
          void prefsHelper.syncPrefsPatch({
            patch: { guideCompleted: nextCompleted, guideDismissed: true, guideStepIndex: 0 },
          });
        },

        /** 重置全部新手引导进度并从第一步重新打开。 */
        resetGuide(): void {
          commit({
            action: 'resetGuide',
            reason: '重置交互式新手引导学习进度',
            patch: { guideCompleted: [], guideDismissed: false, guideStepIndex: 0, guideOpen: true },
          });
          void prefsHelper.syncPrefsPatch({
            patch: { guideCompleted: [], guideDismissed: false, guideStepIndex: 0 },
          });
        },

        /** 触发全局刷新计数递增并经 WebBus 广播刷新指令。 */
        triggerGlobalRefresh(): void {
          const nextTick = get().refreshTick + 1;
          commit({
            action: 'triggerGlobalRefresh',
            reason: '点击顶栏全局刷新服务与会话状态',
            patch: { refreshTick: nextTick },
          });
          webBusMod.webBus.emit({
            from: 'UiStore',
            event: 'ui/refresh-requested',
            payload: { tick: nextTick },
            reason: '广播全局刷新事件给已挂载业务插件',
          });
        },

        /** 探测鉴权状态并在通过后同步拉取持久化界面偏好。 */
        async checkAuthAndLoadPrefs(): Promise<boolean> {
          try {
            const authMe = await apiClient.fetchAuthMe({ silent: true });
            commit({
              action: 'checkAuthAndLoadPrefs',
              reason: '身份鉴权探测通过',
              patch: { authState: 'authenticated', authMe },
            });
          } catch {
            commit({
              action: 'checkAuthAndLoadPrefs',
              reason: '远端访问需要 Bearer 令牌鉴权',
              patch: { authState: 'unauthorized', authMe: undefined },
            });
            return false;
          }

          const loaded = await prefsHelper.loadNormalizedPreferences({ fallbackTheme: get().theme });
          if (loaded !== undefined) {
            commit({
              action: 'checkAuthAndLoadPrefs',
              reason: '从 SQLite 恢复持久化主题与引导进度',
              patch: loaded,
            });
          }
          return true;
        },

        /** 标记当前会话需要重新鉴权。 */
        setUnauthorized(): void {
          commit({
            action: 'setUnauthorized',
            reason: '收到 401 响应切换为待输入令牌状态',
            patch: { authState: 'unauthorized' },
          });
        },

        /** 拉取脱敏配置快照供设置抽屉展示。 */
        async loadSettingsSnapshot(input): Promise<void> {
          commit({
            action: 'loadSettingsSnapshot',
            reason: '开始拉取脱敏服务端配置快照',
            patch: { loadingSettings: true },
          });
          try {
            const silent = input !== undefined && input.silent === true;
            const settings = await apiClient.fetchSettings({ silent });
            commit({
              action: 'loadSettingsSnapshot',
              reason: '成功加载脱敏配置快照',
              patch: { settingsSnapshot: settings, loadingSettings: false },
            });
          } catch {
            commit({
              action: 'loadSettingsSnapshot',
              reason: '加载配置快照失败',
              patch: { loadingSettings: false },
            });
          }
        },

        /** 触发服务端重新读取 config.yaml 并更新设置快照。 */
        async reloadServerConfig(): Promise<void> {
          commit({
            action: 'reloadServerConfig',
            reason: '请求服务端热重载 config.yaml',
            patch: { reloadingSettings: true },
          });
          try {
            const settings = await apiClient.reloadSettings();
            commit({
              action: 'reloadServerConfig',
              reason: '服务端配置重载完成并刷新快照',
              patch: { settingsSnapshot: settings, reloadingSettings: false },
            });
          } catch {
            commit({
              action: 'reloadServerConfig',
              reason: '服务端配置重载失败',
              patch: { reloadingSettings: false },
            });
          }
        },
      };
    },
  }),
);
