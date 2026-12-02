/**
 * 标准 ESLint 10 插件（ztools/eslint-plugin-jimubots）正反单测：
 * 使用官方 eslint.Linter + typescript-eslint.parser 逐一验证 JM001~JM012 必拦反例与必放行正例。
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as test from 'node:test';
import * as eslintMod from 'eslint';
import * as tseslint from 'typescript-eslint';
import * as jimubotsPlugin from './index.mjs';

/**
 * 使用真实 ESLint 10 Linter 跑指定源码并返回命中消息列表。
 * @param code 源码文本。
 * @param filename 虚拟相对路径（用于 JM010 骨架边界判定）。
 * @param jm010Opts 可选 JM010 配置覆盖。
 * @returns ESLint 报告消息数组。
 */
function lintCode(
  code: string,
  filename: string = 'src/Sample.ts',
  jm010Opts: { checkBudget?: boolean; budget?: number } = { checkBudget: false },
): eslintMod.Linter.LintMessage[] {
  const linter = new eslintMod.Linter({ configType: 'flat' });
  const config: eslintMod.Linter.Config[] = [
    {
      files: ['**/*.ts', '**/*.mjs'],
      languageOptions: {
        parser: tseslint.parser,
        ecmaVersion: 'latest',
        sourceType: 'module',
      },
      plugins: {
        jimubots: jimubotsPlugin,
      },
      rules: {
        ...jimubotsPlugin.recommendedRules,
        'jimubots/jm010-skeleton-boundary': ['error', jm010Opts],
      },
    },
  ];
  return linter.verify(code, config, { filename });
}

/**
 * 断言 ESLint 报告命中指定规则 ID。
 * @param messages ESLint 报告消息列表。
 * @param ruleId 完整 ESLint 规则名。
 */
function assertRuleHit(messages: readonly eslintMod.Linter.LintMessage[], ruleId: string): void {
  const matched = messages.some((item) => item.ruleId === ruleId);
  assert.equal(matched, true, `期望命中 ${ruleId}，实际：${JSON.stringify(messages)}`);
}

void test.describe('JM001 no-ternary', () => {
  void test.it('反例：拦截三元运算符；正例：放行 TS 条件类型与早返回', () => {
    const bad = 'export function getFlag(ok: boolean): number {\n  return ok ? 1 : 0;\n}\n';
    assertRuleHit(lintCode(bad), 'jimubots/jm001-no-ternary');

    const good = [
      'export type Unwrap<T> = T extends Promise<infer U> ? U : T;',
      '',
      '/** 返回布尔对应的数字标识。 */',
      'export function getFlag(ok: boolean): number {',
      '  if (ok) return 1;',
      '',
      '  return 0;',
      '}',
    ].join('\n');
    assert.deepEqual(lintCode(good), []);
  });
});

void test.describe('JM002 no-else', () => {
  void test.it('反例：拦截 else / else if；正例：放行卫语句早返回', () => {
    const bad = [
      'export function getGrade(score: number): string {',
      '  if (score >= 90) {',
      '    return "A";',
      '  } else if (score >= 60) {',
      '    return "B";',
      '  } else {',
      '    return "C";',
      '  }',
      '}',
    ].join('\n');
    const hits = lintCode(bad).filter((item) => item.ruleId === 'jimubots/jm002-no-else');
    assert.equal(hits.length, 2);

    const good = [
      '/** 按分数计算等级。 */',
      'export function getGrade(score: number): string {',
      '  if (score >= 90) return "A";',
      '  if (score >= 60) return "B";',
      '',
      '  return "C";',
      '}',
    ].join('\n');
    assert.deepEqual(lintCode(good), []);
  });
});

void test.describe('JM003 no-switch', () => {
  void test.it('反例：拦截 switch；正例：放行查表对象分派', () => {
    const bad = [
      'export function getLabel(code: number): string {',
      '  switch (code) {',
      '    case 200:',
      '      return "OK";',
      '    default:',
      '      return "ERR";',
      '  }',
      '}',
    ].join('\n');
    assertRuleHit(lintCode(bad), 'jimubots/jm003-no-switch');

    const good = [
      'const TABLE: Record<number, string> = { 200: "OK" };',
      '',
      '/** 按状态码查表返回文本标签。 */',
      'export function getLabel(code: number): string {',
      '  const value = TABLE[code];',
      '  if (value !== undefined) return value;',
      '',
      '  return "ERR";',
      '}',
    ].join('\n');
    assert.deepEqual(lintCode(good), []);
  });
});

void test.describe('JM004 single-line-guard-if', () => {
  void test.it('反例：拦截简单 return 多余大括号、非 return 缺大括号与循环体缺大括号', () => {
    const badGuard = [
      'export function getSafe(v: string | undefined): string {',
      '  if (v === undefined) {',
      '    return "";',
      '  }',
      '  return v;',
      '}',
    ].join('\n');
    assertRuleHit(lintCode(badGuard), 'jimubots/jm004-single-line-guard-if');

    const badLoop = [
      'export function sum(items: number[]): number {',
      '  let total = 0;',
      '  for (const x of items) total += x;',
      '  if (total < 0) total = 0;',
      '  return total;',
      '}',
    ].join('\n');
    const hits = lintCode(badLoop).filter((item) => item.ruleId === 'jimubots/jm004-single-line-guard-if');
    assert.equal(hits.length, 2);
  });

  void test.it('正例：放行单行守卫、带大括号循环与超长条件 return 代码块', () => {
    const good = [
      '/** 累加正数元素并受上限截断。 */',
      'export function sumPositive(items: number[], veryLongMaxThresholdValueForBoundaryCheck: number): number {',
      '  if (items.length === 0) return 0;',
      '',
      '  let total = 0;',
      '  for (const x of items) {',
      '    if (x > 0) {',
      '      total += x;',
      '    }',
      '  }',
      '  if (total > veryLongMaxThresholdValueForBoundaryCheck && veryLongMaxThresholdValueForBoundaryCheck > 0) {',
      '    return veryLongMaxThresholdValueForBoundaryCheck;',
      '  }',
      '  return total;',
      '}',
    ].join('\n');
    assert.deepEqual(lintCode(good), []);
  });
});

void test.describe('JM005 blank-line-rhythm', () => {
  void test.it('反例：拦截守卫后未空行、顶层函数紧贴与连续 3 空行；正例全绿', () => {
    const bad = [
      'export function first(ok: boolean): number {',
      '  if (!ok) return 0;',
      '  const value = 1;',
      '  return value;',
      '}',
      'export function second(): number {',
      '',
      '',
      '',
      '  return 2;',
      '}',
    ].join('\n');
    const hits = lintCode(bad).filter((item) => item.ruleId === 'jimubots/jm005-blank-line-rhythm');
    assert.equal(hits.length, 3);

    const good = [
      '/** 示例一。 */',
      'export function first(a: number, b: number): number {',
      '  if (a < 0) return 0;',
      '  if (b < 0) return 0;',
      '',
      '  return a + b;',
      '}',
      '',
      '/** 示例二。 */',
      'export function second(): number {',
      '  return 2;',
      '}',
    ].join('\n');
    assert.deepEqual(lintCode(good), []);
  });
});

void test.describe('JM006 namespace-import-and-ext', () => {
  void test.it('反例：拦截默认导入、运行时具名导入与相对路径缺后缀；正例全绿', () => {
    const bad = [
      'import fs from "node:fs";',
      'import { join } from "node:path";',
      'import * as helper from "./Helper";',
      '',
      'export const ref = { fs, join, helper };',
    ].join('\n');
    const hits = lintCode(bad).filter((item) => item.ruleId === 'jimubots/jm006-namespace-import-and-ext');
    assert.equal(hits.length, 3);

    const good = [
      'import * as path from "node:path";',
      'import * as helper from "./Helper.ts";',
      'import type { HelperConfig } from "./Helper.ts";',
      '',
      '/** 拼接示例文件路径。 */',
      'export function getFile(cfg: HelperConfig): string {',
      '  return path.join(helper.getRoot(cfg), "a.txt");',
      '}',
    ].join('\n');
    assert.deepEqual(lintCode(good), []);
  });
});

void test.describe('JM007 no-abs-path', () => {
  void test.it('反例：拦截 Windows 盘符、Linux 家目录与局域网 UNC；正例全绿', () => {
    const winSample = ['F', ':', '\\\\', 'aidata\\\\work'].join('');
    const unixSample = ['/', 'home', '/dev/work'].join('');
    const uncSample = ['\\\\\\\\', '192.168', '.1.10\\\\share'].join('');
    const bad = [
      `export const a = "${winSample}";`,
      `export const b = "${unixSample}";`,
      `export const c = "${uncSample}";`,
    ].join('\n');
    const hits = lintCode(bad).filter((item) => item.ruleId === 'jimubots/jm007-no-abs-path');
    assert.equal(hits.length, 3);

    const good = 'export const dataDir = "jimubotsData";\n';
    assert.deepEqual(lintCode(good), []);
  });
});

void test.describe('JM008 naming-get-prefix', () => {
  void test.it('反例：拦截 xxxOf 函数与箭头函数；正例：放行 getXxx 与标准 valueOf', () => {
    const bad = [
      'export function roleOf(id: string): string {',
      '  return id;',
      '}',
      '',
      'export const portOf = (): number => 30186;',
    ].join('\n');
    const hits = lintCode(bad).filter((item) => item.ruleId === 'jimubots/jm008-naming-get-prefix');
    assert.equal(hits.length, 2);

    const good = [
      '/** 读取角色标识。 */',
      'export function getRole(id: string): string {',
      '  return id;',
      '}',
      '',
      '/** 容器示例类。 */',
      'export class Box {',
      '  /** 返回原始数值。 */',
      '  valueOf(): number {',
      '    return 1;',
      '  }',
      '}',
    ].join('\n');
    assert.deepEqual(lintCode(good), []);
  });
});

void test.describe('JM009 line-width-and-readability', () => {
  void test.it('反例：拦截超 120 字符行与调用参数内嵌套 await；正例：放行异步回调体内 await', () => {
    const longLiteral = 'x'.repeat(125);
    const bad = [
      `export const banner = "${longLiteral}";`,
      '',
      'export async function run(fetchFn: () => Promise<string>, useFn: (v: string) => number): Promise<number> {',
      '  return useFn(await fetchFn());',
      '}',
    ].join('\n');
    const hits = lintCode(bad).filter((item) => item.ruleId === 'jimubots/jm009-line-width-and-readability');
    assert.equal(hits.length, 2);

    const good = [
      '/** 异步执行与回调体内 await 示例。 */',
      'export async function run(',
      '  fetchFn: () => Promise<string>,',
      '  useFn: (v: string) => number,',
      '  wrap: (cb: () => Promise<number>) => Promise<number>,',
      '): Promise<number> {',
      '  const data = await fetchFn();',
      '  const nested = await wrap(async () => {',
      '    const inner = await fetchFn();',
      '    return useFn(inner);',
      '  });',
      '  return useFn(data) + nested;',
      '}',
    ].join('\n');
    assert.deepEqual(lintCode(good), []);
  });
});

void test.describe('JM010 skeleton-boundary', () => {
  void test.it('反例：拦截骨架反向依赖插件与 Main 绕过 Index.ts 直连子插件', () => {
    const badSession = 'import * as feishu from "./plugins/feishu/index.ts";\n\nexport const ref = feishu;\n';
    const badMain = 'import * as feishu from "./plugins/feishu/index.ts";\n\nexport const ref = feishu;\n';
    assertRuleHit(lintCode(badSession, 'src/Sessions.ts'), 'jimubots/jm010-skeleton-boundary');
    assertRuleHit(lintCode(badMain, 'src/Main.ts'), 'jimubots/jm010-skeleton-boundary');
  });

  void test.it('反例：拦截主线骨架纯代码超出设定行数红线；正例：大量注释与空行不计入纯代码行且仅 Main 装配 plugins/Index.ts', () => {
    const goodMain = 'import * as plugins from "./plugins/Index.ts";\n\nexport const ref = plugins;\n';
    assert.deepEqual(lintCode(goodMain, 'src/Main.ts', { checkBudget: false }), []);
    const overBudgetHits = lintCode(goodMain, 'src/Main.ts', { checkBudget: true, budget: 1 });
    assertRuleHit(overBudgetHits, 'jimubots/jm010-skeleton-boundary');

    //G 统计其余 3 个骨架文件去注释纯代码总行数，验证 2 行纯代码 + 11 行注释/空行仅按 +2 计费。
    const repoRoot = path.resolve(import.meta.dirname, '../..');
    let otherThreePureLines = 0;
    for (const coreBase of ['src/Resources', 'src/Sessions', 'src/Tools']) {
      let targetPath = path.join(repoRoot, `${coreBase}.ts`);
      if (!fs.existsSync(targetPath)) {
        targetPath = path.join(repoRoot, `${coreBase}.js`);
      }
      otherThreePureLines += jimubotsPlugin.countPureCodeLines(fs.readFileSync(targetPath, 'utf8'));
    }

    const commentHeavyMain = [
      '/**',
      ' * 顶部说明块：模拟富含中文 JSDoc 与空行的主线骨架文件。',
      ' * 注释与空行绝对不能被误算入 600 行纯代码骨架红线。',
      ' */',
      'import * as plugins from "./plugins/Index.ts";',
      '',
      '/** 导出插件总装引用，供初始化装配流程调用。 */',
      '// 单行补充说明',
      'export const ref = plugins;',
      '',
      '/* 结尾块注释',
      ' * 第二行',
      ' */',
    ].join('\n');
    assert.deepEqual(
      lintCode(commentHeavyMain, 'src/Main.ts', { checkBudget: true, budget: otherThreePureLines + 2 }),
      [],
    );
    assertRuleHit(
      lintCode(commentHeavyMain, 'src/Main.ts', { checkBudget: true, budget: otherThreePureLines + 1 }),
      'jimubots/jm010-skeleton-boundary',
    );
  });
});

void test.describe('JM011 member-trailing-comment', () => {
  void test.it('反例：拦截缺失注释、仅占上一行短注释、普通斜杠或空块注释以及 type 别名成员', () => {
    const bad = [
      'export interface BadOptions {',
      '  readonly host?: string;',
      '  /** 短签名不得占上一行 */',
      '  readonly port?: number;',
      '  readonly token?: string; // 禁止普通行注释',
      '  readonly empty?: boolean; /** */',
      '  close(): Promise<void>;',
      '}',
      '',
      'export type BadAlias = {',
      '  readonly id: string;',
      '};',
    ].join('\n');
    const hits = lintCode(bad, 'src/Sample.ts').filter(
      (item) => item.ruleId === 'jimubots/member-trailing-comment' && item.messageId === 'missingTrailingComment',
    );
    assert.equal(hits.length, 6);
  });

  void test.it('正例：放行老板同款行尾 /** 说明 */、declare module 与 type 成员，且不约束 tests/', () => {
    const good = [
      'declare module "cordis" {',
      '  interface Events {',
      '    ready(argv: string[]): void;    /** 启动就绪通知 */',
      '  }',
      '}',
      '',
      'export interface CreateAppOptions {',
      '  readonly dataDir?: string;    /** 数据目录路径 */',
      '  close(): Promise<void>;       /** 优雅关闭服务 */',
      '}',
      '',
      'export type ServerConfig = {',
      '  readonly host: string;    /** HTTP 监听地址 */',
      '  readonly nested: {',
      '    readonly port: number;    /** 监听端口号 */',
      '  };    /** 嵌套配置块 */',
      '};',
    ].join('\n');
    assert.deepEqual(lintCode(good, 'src/Sample.ts'), []);

    //G 测试文件里的临时类型不触发 JM011，也不受行尾注释纵列对齐限制。
    const testAnon = [
      'interface TempFixture {',
      '  x: number;  // 未对齐测试注释',
      '  longerName: string;  // 不触发 JM011',
      '}',
      'export const v: TempFixture = { x: 1, longerName: "ok" };',
    ].join('\n');
    assert.deepEqual(lintCode(testAnon, 'tests/Sample.test.ts'), []);
  });

  void test.it('边界：签名本身 ≥95 字符允许紧邻上一行 /** ... */ 豁免防 JM009 死锁；94 字符以下不豁免', () => {
    const sig94 = '  readonly veryLongPropertyNameForBoundaryCheckOnlySampleValueItemAB: Record<string, unknown>;';
    const sig95 = '  readonly veryLongPropertyNameForBoundaryCheckOnlySampleValueItemABC: Record<string, unknown>;';
    assert.equal(sig94.length, 94);
    assert.equal(sig95.length, 95);

    const allowed = [
      'export interface BoundaryOk {',
      '  /** 超长签名允许保留在紧邻上一行，避免触发 JM009 120 字符红线 */',
      sig95,
      '}',
    ].join('\n');
    assert.deepEqual(lintCode(allowed, 'src/Sample.ts'), []);

    const rejectedUnder95 = [
      'export interface BoundaryFail {',
      '  /** 不足 95 字符必须挪到行尾 */',
      sig94,
      '}',
    ].join('\n');
    assertRuleHit(lintCode(rejectedUnder95, 'src/Sample.ts'), 'jimubots/member-trailing-comment');

    const rejectedMissingAbove = ['export interface BoundaryMissing {', sig95, '}'].join('\n');
    assertRuleHit(lintCode(rejectedMissingAbove, 'src/Sample.ts'), 'jimubots/member-trailing-comment');
  });

  void test.it('纵列对齐：拦截未对齐或间距不足的连续行尾注释，verifyAndFix 自动对齐到 +4（超 120 回退 +2）', () => {
    const linter = new eslintMod.Linter({ configType: 'flat' });
    const config: eslintMod.Linter.Config[] = [
      {
        files: ['**/*.ts'],
        languageOptions: {
          parser: tseslint.parser,
          ecmaVersion: 'latest',
          sourceType: 'module',
        },
        plugins: {
          jimubots: jimubotsPlugin,
        },
        rules: {
          ...jimubotsPlugin.recommendedRules,
          'jimubots/jm010-skeleton-boundary': ['error', { checkBudget: false }],
        },
      },
    ];

    const unaligned = [
      'export interface CreateAppOptions {',
      '  readonly dataDir?: string;  /** 数据目录路径 */',
      '  readonly plugins?: readonly string[];  /** 覆盖启用的内置插件名称列表 */',
      '}',
      '',
      '/** 演示局部连续行尾注释对齐。 */',
      'export function setup(): number {',
      '  const a = 1;  //M 短变量',
      '  const longVariableName = 2;  //M 长变量',
      '  return a + longVariableName;',
      '}',
    ].join('\n');

    const beforeHits = linter.verify(unaligned, config, { filename: 'src/Sample.ts' });
    assertRuleHit(beforeHits, 'jimubots/member-trailing-comment');

    const fixResult = linter.verifyAndFix(unaligned, config, { filename: 'src/Sample.ts' });
    assert.equal(fixResult.fixed, true);
    assert.deepEqual(fixResult.messages, []);
    assert.equal(
      fixResult.output,
      [
        'export interface CreateAppOptions {',
        '  readonly dataDir?: string;               /** 数据目录路径 */',
        '  readonly plugins?: readonly string[];    /** 覆盖启用的内置插件名称列表 */',
        '}',
        '',
        '/** 演示局部连续行尾注释对齐。 */',
        'export function setup(): number {',
        '  const a = 1;                   //M 短变量',
        '  const longVariableName = 2;    //M 长变量',
        '  return a + longVariableName;',
        '}',
      ].join('\n'),
    );

    //G 若 +4 会超过 120 字符，允许自动回退到 +2 空格对齐且不触发 JM009。
    const tightSigA = '  readonly a: string;';
    const tightSigB = '  readonly veryLongPropertyNameForAlignmentCheckOnlySampleItem: string;';
    const longComment = `/** ${'说'.repeat(40)} */`;
    const tightCodeLen = tightSigB.length;
    assert.equal(tightCodeLen + 4 + longComment.length > 120, true);
    assert.equal(tightCodeLen + 2 + longComment.length <= 120, true);

    const tightNeedFix = [
      'export interface TightAlign {',
      `${tightSigA}  /** 短 */`,
      `${tightSigB}  ${longComment}`,
      '}',
    ].join('\n');
    const tightFix = linter.verifyAndFix(tightNeedFix, config, {
      filename: 'src/Sample.ts',
    });
    assert.equal(tightFix.fixed, true);
    assert.deepEqual(tightFix.messages, []);
  });
});

void test.describe('JM012 require-function-jsdoc', () => {
  void test.it('反例：拦截缺失 JSDoc 的函数、导出箭头函数、构造函数与私有方法，以及仅写普通 // 注释', () => {
    const bad = [
      'export function missingExportFn(): number {',
      '  return 1;',
      '}',
      '',
      '// 普通单行注释对悬停不生效，必须拦截',
      'function helperWithLineComment(): number {',
      '  return 2;',
      '}',
      '',
      'export const exportedArrow = (): number => helperWithLineComment();',
      '',
      'export class SampleService {',
      '  constructor() {}',
      '  public ping(): number {',
      '    return this.internalStep();',
      '  }',
      '  /* 普通块注释同样不能替代 JSDoc */',
      '  private internalStep(): number {',
      '    return 3;',
      '  }',
      '}',
    ].join('\n');
    const hits = lintCode(bad, 'src/Sample.ts').filter((item) => item.ruleId === 'jimubots/require-function-jsdoc');
    assert.equal(hits.length, 6);
    const formatHits = hits.filter((item) => item.messageId === 'needJsdocFormat');
    assert.equal(formatHits.length, 2);
  });

  void test.it('正例：放行带紧邻 /** ... */ JSDoc 的函数、导出箭头函数、构造与 private 方法，且不约束 tests/', () => {
    const good = [
      '/** 计算示例数值。 */',
      'export function goodExportFn(): number {',
      '  return 1;',
      '}',
      '',
      '/** 内部辅助计算函数。 */',
      'function goodHelper(): number {',
      '  return 2;',
      '}',
      '',
      '/** 导出箭头函数示例。 */',
      'export const goodArrow = (): number => goodHelper();',
      '',
      '/** 示例服务类。 */',
      'export class SampleService {',
      '  /** 初始化示例服务实例。 */',
      '  constructor() {}',
      '  /** 公开探测接口。 */',
      '  public ping(): number {',
      '    return this.internalStep();',
      '  }',
      '  /** 内部私有步进逻辑。 */',
      '  private internalStep(): number {',
      '    return 3;',
      '  }',
      '}',
    ].join('\n');
    assert.deepEqual(lintCode(good, 'src/Sample.ts'), []);

    const testCode = 'function testHelper(): number {\n  return 1;\n}\n\nexport const v = testHelper();\n';
    assert.deepEqual(lintCode(testCode, 'tests/Sample.test.ts'), []);
  });
});
