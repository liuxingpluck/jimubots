/**
 * JimuBots 主聊天与控制台前端独立 ESLint 10 配置：
 * 直接复用仓库内置 JM001~JM012 规则插件与 typescript-eslint 类型感知检查，支持从仓库根或 web/ 目录运行。
 */
import * as eslintJs from '@eslint/js';
import * as eslintConfig from 'eslint/config';
import * as prettier from 'eslint-config-prettier';
import * as globals from 'globals';
import * as tseslint from 'typescript-eslint';
import * as jimubotsPlugin from '../ztools/eslint-plugin-jimubots/index.mjs';

export default eslintConfig.defineConfig([
  {
    ignores: ['dist/**', 'node_modules/**'],
  },
  {
    files: [
      'Main.tsx',
      'ArchNavMenu.tsx',
      'TitleBar.tsx',
      'ResizableColumns.tsx',
      'NativeShell.ts',
      'NativeLinks.ts',
      'ContextPanel.tsx',
      'ConsoleCapabilities.ts',
      'CausalArchZones.ts',
      'CausalArchInternal.ts',
      'CausalArchWalkthrough.ts',
      'CausalArchData.ts',
      'CausalArchView.tsx',
      'SkeletonSpineGenerated.ts',
      'SkeletonSpineGraph.ts',
      'SkeletonSpineView.tsx',
      'SharedUi.tsx',
      'Theme.ts',
      'TiptapComposer.tsx',
      'TiptapMarkdown.ts',
      'TasksView.tsx',
      'WorkspaceView.tsx',
      'TutorialView.tsx',
      'InteractiveGuide.tsx',
      'GuideData.ts',
      'PeerNodeModal.tsx',
      'ReplyAckDrawer.tsx',
      'BotsSidebar.tsx',
      'BotSessionsTab.tsx',
      'BotSelectionHelpers.ts',
      'ChatTurnHelpers.ts',
      'DesktopAttention.ts',
      'ReplyAutoAck.ts',
      'ReplyQuoteBar.tsx',
      'SessionModel.ts',
      'SpokeInvite.ts',
      'Api.ts',
      'Types.ts',
      'web/Main.tsx',
      'web/ArchNavMenu.tsx',
      'web/TitleBar.tsx',
      'web/ResizableColumns.tsx',
      'web/NativeShell.ts',
      'web/NativeLinks.ts',
      'web/ContextPanel.tsx',
      'web/ConsoleCapabilities.ts',
      'web/CausalArchZones.ts',
      'web/CausalArchInternal.ts',
      'web/CausalArchWalkthrough.ts',
      'web/CausalArchData.ts',
      'web/CausalArchView.tsx',
      'web/SkeletonSpineGenerated.ts',
      'web/SkeletonSpineGraph.ts',
      'web/SkeletonSpineView.tsx',
      'web/SharedUi.tsx',
      'web/Theme.ts',
      'web/TiptapComposer.tsx',
      'web/TiptapMarkdown.ts',
      'web/TasksView.tsx',
      'web/WorkspaceView.tsx',
      'web/TutorialView.tsx',
      'web/InteractiveGuide.tsx',
      'web/GuideData.ts',
      'web/PeerNodeModal.tsx',
      'web/ReplyAckDrawer.tsx',
      'web/BotsSidebar.tsx',
      'web/BotSessionsTab.tsx',
      'web/BotSelectionHelpers.ts',
      'web/ChatTurnHelpers.ts',
      'web/DesktopAttention.ts',
      'web/ReplyAutoAck.ts',
      'web/ReplyQuoteBar.tsx',
      'web/SessionModel.ts',
      'web/SpokeInvite.ts',
      'web/Api.ts',
      'web/Types.ts',
    ],
    extends: [
      eslintJs.default.configs.recommended,
      ...tseslint.configs.recommendedTypeChecked,
      prettier.default,
    ],
    languageOptions: {
      globals: globals.default.browser,
      parserOptions: {
        project: ['./tsconfig.web.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      jimubots: jimubotsPlugin,
    },
    rules: {
      ...jimubotsPlugin.recommendedRules,
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/require-await': 'off',
    },
  },
  {
    files: ['Build_Web.ts', 'tests/**/*.ts', 'web/Build_Web.ts', 'web/tests/**/*.ts'],
    extends: [
      eslintJs.default.configs.recommended,
      ...tseslint.configs.recommendedTypeChecked,
      prettier.default,
    ],
    languageOptions: {
      globals: {
        ...globals.default.node,
        Bun: 'readonly',
      },
      parserOptions: {
        project: ['./tsconfig.web.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      jimubots: jimubotsPlugin,
    },
    rules: {
      ...jimubotsPlugin.recommendedRules,
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/require-await': 'off',
    },
  },
  {
    files: ['eslint.config.mjs', 'web/eslint.config.mjs'],
    extends: [eslintJs.default.configs.recommended, prettier.default],
    languageOptions: {
      globals: globals.default.node,
    },
    plugins: {
      jimubots: jimubotsPlugin,
    },
    rules: {
      ...jimubotsPlugin.recommendedRules,
    },
  },
]);
