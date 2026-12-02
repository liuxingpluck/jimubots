/**
 * JimuBots 标准 ESLint 10 配置（Flat Config）。
 * 集成 @eslint/js + typescript-eslint 8 类型感知检查 + eslint-config-prettier + 自定义 JM001~JM012 硬规则。
 */
import * as eslintJs from '@eslint/js';
import * as eslintConfig from 'eslint/config';
import * as prettier from 'eslint-config-prettier';
import * as globals from 'globals';
import * as tseslint from 'typescript-eslint';
import * as jimubotsPlugin from './ztools/eslint-plugin-jimubots/index.mjs';

export default eslintConfig.defineConfig([
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      'coverage/**',
      'cache/**',
      'bun.lock',
      'ztools/dsh-control/Dsh_Control.mjs',
    ],
  },
  {
    files: ['src/**/*.ts', 'scripts/**/*.ts', 'tests/**/*.ts', 'ztools/**/*.ts'],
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
      //G 配合 Node/Cordis 测试场景：要求所有浮空 Promise 显式处理。
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/require-await': 'off',
    },
  },
  {
    files: ['src8/**/*.ts', 'src8/**/*.js'],
    extends: [
      eslintJs.default.configs.recommended,
      ...tseslint.configs.recommendedTypeChecked,
      prettier.default,
    ],
    languageOptions: {
      globals: globals.default.node,
      parserOptions: {
        project: ['./src8/tsconfig.json'],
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
    files: ['ztools/**/*.mjs', 'eslint.config.mjs'],
    extends: [
      eslintJs.default.configs.recommended,
      prettier.default,
    ],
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
