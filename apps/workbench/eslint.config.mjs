/**
 * 积木AI工作台（清单版）独立 ESLint 10 配置：
 * 直接复用 JimuBots 仓库内置 JM001~JM012 规则插件与 typescript-eslint 类型感知检查。
 */
import * as eslintJs from '@eslint/js';
import * as eslintConfig from 'eslint/config';
import * as prettier from 'eslint-config-prettier';
import * as globals from 'globals';
import * as tseslint from 'typescript-eslint';
import * as jimubotsPlugin from '../../ztools/eslint-plugin-jimubots/index.mjs';

export default eslintConfig.defineConfig([
  {
    ignores: ['dist/**', 'node_modules/**'],
  },
  {
    files: ['server/**/*.ts', 'tests/**/*.ts', 'Build_Web.ts'],
    extends: [
      eslintJs.default.configs.recommended,
      ...tseslint.configs.recommendedTypeChecked,
      prettier.default,
    ],
    languageOptions: {
      globals: globals.default.node,
      parserOptions: {
        project: ['./tsconfig.json'],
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
    files: ['web/**/*.ts', 'web/**/*.tsx'],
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
    files: ['eslint.config.mjs'],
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
