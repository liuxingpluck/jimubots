/**
 * JimuBots ESLint 10 插件（ztools/eslint-plugin-jimubots）TypeScript 类型声明文件。
 */
import type * as eslintMod from 'eslint';

/** 插件元数据声明。 */
export declare const meta: {
  readonly name: string;       /** 插件唯一名称标识 */
  readonly version: string;    /** 插件语义化版本号 */
};

/** 导出的 JM001~JM012 ESLint 规则模块映射表。 */
export declare const rules: Record<string, eslintMod.Rule.RuleModule>;

/** 推荐全量开启的 ESLint 规则级别配置映射。 */
export declare const recommendedRules: eslintMod.Linter.RulesRecord;

/**
 * 统计源码文本总行数（去除末尾空尾行）。
 * @param text 源码全文。
 * @returns 总行数。
 */
export declare function countSourceLines(text: string): number;

/**
 * 剥离注释与空行后统计纯代码行数（供 JM010 骨架预算使用）。
 * @param text 源码全文。
 * @returns 纯代码行数。
 */
export declare function countPureCodeLines(text: string): number;
