/**
 * JimuBots 官方 ESLint 10 插件入口：注册 JM001~JM012 全部 12 条可执行架构与风格硬规则。
 */
import * as part1 from './rules/jm001-jm005.mjs';
import * as part2 from './rules/jm006-jm010.mjs';
import * as part3 from './rules/jm011.mjs';
import * as part4 from './rules/jm012.mjs';

/** 统计源码有效行数的辅助函数（透传自 jm006-jm010）。 */
export const countSourceLines = part2.countSourceLines;

/** 剥离注释与空行后统计纯代码行数的辅助函数（供骨架红线校验复用）。 */
export const countPureCodeLines = part2.countPureCodeLines;

/** ESLint 10 插件元信息。 */
export const meta = {
  name: 'eslint-plugin-jimubots',    /** 插件唯一包标识名 */
  version: '0.1.0',                  /** 插件当前语义化版本号 */
};

/** 暴露给 ESLint Flat Config 的 JimuBots 全部 12 条自定义规则映射表。 */
export const rules = {
  'jm001-no-ternary': part1.jm001NoTernary,                                  /** JM001：禁止三元运算符 */
  'jm002-no-else': part1.jm002NoElse,                                        /** JM002：禁止 else / else if 分支 */
  'jm003-no-switch': part1.jm003NoSwitch,                                    /** JM003：禁止 switch 语句 */
  'jm004-single-line-guard-if': part1.jm004SingleLineGuardIf,                /** JM004：单行 return 守卫禁大括号，其余强制带大括号 */
  'jm005-blank-line-rhythm': part1.jm005BlankLineRhythm,                     /** JM005：守卫后空行、顶层声明间距与禁 3+ 空行 */
  'jm006-namespace-import-and-ext': part2.jm006NamespaceImportAndExt,        /** JM006：命名空间导入与相对路径扩展名约束 */
  'jm007-no-abs-path': part2.jm007NoAbsPath,                                 /** JM007：禁止源码硬编码机器绝对路径 */
  'jm008-naming-get-prefix': part2.jm008NamingGetPrefix,                     /** JM008：禁止 xxxOf 取值命名，统一 getXxx */
  'jm009-line-width-and-readability': part2.jm009LineWidthAndReadability,    /** JM009：单行 ≤120 字符与禁参数内嵌 await */
  'jm010-skeleton-boundary': part2.jm010SkeletonBoundary,                    /** JM010：骨架单向依赖与四件套 ≤600 行红线 */
  'member-trailing-comment': part3.jm011MemberTrailingComment,               /** JM011：接口/类型成员行尾注释与纵列对齐 */
  'require-function-jsdoc': part4.jm012RequireFunctionJsdoc,                 /** JM012：全部函数与类方法顶部 JSDoc 强制检查 */
};

/** 推荐默认全量开启的 JimuBots 规则错误级别配置。 */
export const recommendedRules = {
  'jimubots/jm001-no-ternary': 'error',                    /** 强制拦截三元运算符 */
  'jimubots/jm002-no-else': 'error',                       /** 强制拦截 else 与 else if */
  'jimubots/jm003-no-switch': 'error',                     /** 强制拦截 switch 语句 */
  'jimubots/jm004-single-line-guard-if': 'error',          /** 强制统一 if/循环大括号规范 */
  'jimubots/jm005-blank-line-rhythm': 'error',             /** 强制统一代码垂直空行节奏 */
  'jimubots/jm006-namespace-import-and-ext': 'error',      /** 强制统一导入风格与显式后缀 */
  'jimubots/jm007-no-abs-path': 'error',                   /** 强制拦截机器绝对路径字面量 */
  'jimubots/jm008-naming-get-prefix': 'error',             /** 强制统一 getXxx 取值函数命名 */
  'jimubots/jm009-line-width-and-readability': 'error',    /** 强制拦截超宽行与参内 await */
  'jimubots/jm010-skeleton-boundary': 'error',             /** 强制守护架构骨架依赖与行数上限 */
  'jimubots/member-trailing-comment': 'error',             /** 强制成员行尾中文注释与对齐 */
  'jimubots/require-function-jsdoc': 'error',              /** 强制全函数/方法 JSDoc 覆盖 */
};
