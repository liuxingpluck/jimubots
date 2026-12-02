/**
 * 插件静态契约 AST 守卫与「10 秒插件全景图」生成器（scripts/Guard_Plugin_Contracts.ts）：
 * 1. 纯 TypeScript Compiler API 静态 AST 解析，绝不动态 import 插件模块（零模块副作用）；
 * 2. 对所有声明了 `export const contract` 的插件核验 identity/name/version、entry/inject/apply 一致性；
 * 3. 扫描插件目录全量 import 声明，拦截未豁免的跨插件运行时值导入，同时透出 `knownExceptions` 债务；
 * 4. 默认输出人类 10 秒可读全景表，支持 `--json` 输出结构化契约与发现结果供 ArchCanvas 消费。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';
import type { PluginContract, PluginContractException } from '../src/plugins/Contract.ts';

/** 静态守卫告警/错误级别。 */
export type ContractFindingSeverity = 'error' | 'waived' | 'info';

/** 允许插件相对导入的仓内核心骨架文件与公共契约文件路径集合（相对于仓库根目录；G6 严禁插件导入 src/Main.ts）。 */
const ALLOWED_PLUGIN_EXTERNAL_FILES = new Set<string>([
  'src/Resources.ts',
  'src/Sessions.ts',
  'src/Tools.ts',
  'src/Server.ts',
  'src/plugins/Contract.ts',
]);

/** 禁止任何插件访问的契约注册表写接口符号集合（G17 防运行期篡改注册表）。 */
const FORBIDDEN_REGISTRY_MUTATION_SYMBOLS = new Set<string>([
  'registerPluginContractEntry',
  'sealPluginContractRegistry',
]);

/** 允许插件相对导入的仓内公共目录前缀集合（仅限纯类型层与共享无状态工具层）。 */
const ALLOWED_PLUGIN_EXTERNAL_PREFIXES: readonly string[] = ['src/types/', 'src/utils/'];

/** 单条跨插件或非法外部导入静态扫描记录。 */
export interface CrossPluginImportInfo {
  readonly file: string;            /** 相对仓库根的源文件路径 */
  readonly line: number;            /** 导入语句所在行号（1 基） */
  readonly specifier: string;       /** 原始模块导入路径字面量 */
  readonly targetPlugin: string;    /** 目标插件目录名称（非插件越界时为相对目标路径） */
  readonly isTypeOnly: boolean;     /** 是否为纯类型导入（import type） */
  readonly isExternalDisallowed?: boolean; /** 是否越出允许的外部导入白名单（非 src/types、src/utils、核心骨架） */
}

/** 单条静态守卫发现记录（错误、已豁免债务或信息提示）。 */
export interface ContractFinding {
  readonly pluginDir: string;                   /** 所属插件目录名 */
  readonly rule: string;                        /** 触发的守卫规则标识 */
  readonly severity: ContractFindingSeverity;   /** 严重级别（error 阻塞 / waived 可见债务 / info） */
  readonly message: string;                     /** 可读中文说明 */
  readonly file?: string;                       /** 关联相对文件路径 */
  readonly line?: number;                       /** 关联源码行号（1 基） */
  readonly target?: string;                     /** 关联目标路径或符号 */
  readonly todo?: string;                       /** 豁免项的后续整改计划 */
}

/** 单个插件的静态解析报告。 */
export interface PluginAnalysisRecord {
  readonly pluginDir: string;                                       /** 插件目录名（src/plugins/<pluginDir>） */
  readonly indexPath: string;                                       /** 入口文件相对路径 */
  readonly hasContract: boolean;                                    /** 是否已声明 export const contract */
  readonly hasApply: boolean;                                       /** 是否导出 apply 入口函数 */
  readonly exportedName?: string;                                   /** 导出的 name 常量字面量 */
  readonly exportedVersion?: string;                                /** 导出的 version 常量字面量 */
  readonly exportedInject?: readonly string[];                      /** 导出的 inject 字符串数组 */
  readonly exportedOptionalInject?: readonly string[];              /** 导出的 optionalInject 字符串数组 */
  readonly contract?: PluginContract;                               /** 静态求值后的契约对象 */
  readonly crossPluginImports: readonly CrossPluginImportInfo[];    /** 目录下全部跨插件导入清单 */
}

/** 全仓插件契约静态守卫汇总报告。 */
export interface PluginContractsReport {
  readonly ok: boolean;                                       /** 是否全部无阻塞错误 */
  readonly repoRoot: string;                                  /** 被检查的仓库根目录 */
  readonly generatedAt: string;                               /** 报告生成 ISO 时间戳 */
  readonly coverage: {
    readonly withContract: number;                            /** 已声明契约的插件数量 */
    readonly totalPlugins: number;                            /** 带 index.ts 的插件目录总数 */
  };                                                          /** 契约覆盖率统计 */
  readonly plugins: readonly PluginAnalysisRecord[];          /** 逐插件静态解析结果 */
  readonly errors: readonly ContractFinding[];                /** 阻塞级错误列表 */
  readonly waivedFindings: readonly ContractFinding[];        /** 已声明 knownExceptions 的债务透出列表 */
  readonly infoFindings: readonly ContractFinding[];          /** 非阻塞信息提示（如跨插件 import type） */
}

/** 内部静态求值结果类型。 */
type StaticEvalResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false };

/**
 * 将路径统一归一化为正斜杠相对路径。
 * @param baseDir 基准根目录。
 * @param targetPath 目标路径。
 * @returns 正斜杠相对路径字符串。
 */
function getRelPosixPath(baseDir: string, targetPath: string): string {
  return path.relative(baseDir, targetPath).split(path.sep).join('/');
}

/**
 * 剥离表达式外层的括号、`as const` / 类型断言与 `satisfies` 包装节点。
 * @param expr TypeScript AST 表达式节点。
 * @returns 解包后的核心表达式节点。
 */
function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

/**
 * 判断修饰符列表中是否包含 `export` 关键字。
 * @param node 具备修饰符列表的 AST 节点。
 * @returns 包含 export 返回 true。
 */
function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;

  const modifiers = ts.getModifiers(node);
  if (modifiers === undefined) return false;

  return modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
}

/**
 * 从对象字面量属性名节点提取纯字符串键名。
 * @param propName AST 属性名节点。
 * @returns 字符串键名；计算属性或无法静态识别时返回 undefined。
 */
function getPropertyKeyName(propName: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(propName)) return propName.text;

  if (ts.isStringLiteral(propName) || ts.isNoSubstitutionTemplateLiteral(propName)) {
    return propName.text;
  }
  if (ts.isNumericLiteral(propName)) return propName.text;

  return undefined;
}

/**
 * 在不执行模块代码的前提下，对纯字面量表达式（及同文件顶层 const 标识符）进行静态求值。
 * @param rawExpr 待求值 AST 表达式。
 * @param constBindings 当前文件顶层 const 绑定表。
 * @param visiting 防循环引用的标识符访问集合。
 * @returns 静态求值结果。
 */
function evalStaticExpression(
  rawExpr: ts.Expression,
  constBindings: ReadonlyMap<string, ts.Expression>,
  visiting: Set<string>,
): StaticEvalResult {
  const expr = unwrapExpression(rawExpr);

  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return { ok: true, value: expr.text };
  }
  if (ts.isNumericLiteral(expr)) return { ok: true, value: Number(expr.text) };
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return { ok: true, value: true };
  if (expr.kind === ts.SyntaxKind.FalseKeyword) return { ok: true, value: false };
  if (expr.kind === ts.SyntaxKind.NullKeyword) return { ok: true, value: null };

  if (ts.isIdentifier(expr)) {
    const binding = constBindings.get(expr.text);
    if (binding === undefined || visiting.has(expr.text)) return { ok: false };

    visiting.add(expr.text);
    const resolved = evalStaticExpression(binding, constBindings, visiting);
    visiting.delete(expr.text);
    return resolved;
  }

  if (ts.isArrayLiteralExpression(expr)) {
    const items: unknown[] = [];
    for (const element of expr.elements) {
      if (ts.isSpreadElement(element)) {
        const spreadRes = evalStaticExpression(element.expression, constBindings, visiting);
        if (!spreadRes.ok || !Array.isArray(spreadRes.value)) return { ok: false };

        for (const spreadItem of spreadRes.value as readonly unknown[]) {
          items.push(spreadItem);
        }
        continue;
      }
      const itemRes = evalStaticExpression(element, constBindings, visiting);
      if (!itemRes.ok) return { ok: false };

      items.push(itemRes.value);
    }
    return { ok: true, value: items };
  }

  if (ts.isObjectLiteralExpression(expr)) {
    const obj: Record<string, unknown> = {};
    for (const prop of expr.properties) {
      if (ts.isShorthandPropertyAssignment(prop)) {
        const keyName = prop.name.text;
        const valRes = evalStaticExpression(prop.name, constBindings, visiting);
        if (!valRes.ok) return { ok: false };

        obj[keyName] = valRes.value;
        continue;
      }
      if (ts.isPropertyAssignment(prop)) {
        const keyName = getPropertyKeyName(prop.name);
        if (keyName === undefined) return { ok: false };

        const valRes = evalStaticExpression(prop.initializer, constBindings, visiting);
        if (!valRes.ok) return { ok: false };

        obj[keyName] = valRes.value;
        continue;
      }
      return { ok: false };
    }
    return { ok: true, value: obj };
  }

  return { ok: false };
}

/**
 * 判断任意静态值是否为普通对象字典。
 * @param val 待检测值。
 * @returns 为非数组非空对象返回 true。
 */
function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

/**
 * 提取纯字符串数组，若任意元素非字符串则返回 undefined。
 * @param val 待提取值。
 * @returns 字符串数组或 undefined。
 */
function getStringArray(val: unknown): string[] | undefined {
  if (!Array.isArray(val)) return undefined;

  const out: string[] = [];
  for (const item of val) {
    if (typeof item !== 'string') return undefined;

    out.push(item);
  }
  return out;
}

/**
 * 校验静态求值出的 `contract` 对象是否完整满足 `PluginContract` 结构。
 * @param rawVal 静态求值原始值。
 * @param pluginDir 当前插件目录名。
 * @param indexPath 入口文件相对路径。
 * @param errors 错误收集数组。
 * @returns 通过基本结构校验时返回 PluginContract，否则返回 undefined。
 */
function validateContractShape(
  rawVal: unknown,
  pluginDir: string,
  indexPath: string,
  errors: ContractFinding[],
): PluginContract | undefined {
  if (!isPlainRecord(rawVal)) {
    errors.push({
      pluginDir,
      rule: 'contract-shape',
      severity: 'error',
      file: indexPath,
      message: 'export const contract 必须为可静态求值的对象字面量',
    });
    return undefined;
  }

  const identity = rawVal.identity;
  const entry = rawVal.entry;
  const reads = rawVal.reads;
  const writes = rawVal.writes;
  const exits = rawVal.exits;
  const cleanup = rawVal.cleanup;

  if (
    !isPlainRecord(identity)
    || typeof identity.name !== 'string'
    || typeof identity.version !== 'string'
    || typeof identity.layer !== 'string'
    || typeof identity.summary !== 'string'
  ) {
    errors.push({
      pluginDir,
      rule: 'contract-shape',
      severity: 'error',
      file: indexPath,
      message: 'contract.identity 必须包含字符串字段 name / version / layer / summary',
    });
    return undefined;
  }

  if (!isPlainRecord(entry)) {
    errors.push({
      pluginDir,
      rule: 'contract-shape',
      severity: 'error',
      file: indexPath,
      message: 'contract.entry 缺失或不是对象',
    });
    return undefined;
  }

  const injectArr = getStringArray(entry.inject);
  const optInjectArr = getStringArray(entry.optionalInject);
  const coreArr = getStringArray(entry.coreServices);
  if (entry.function !== 'apply' || injectArr === undefined || optInjectArr === undefined || coreArr === undefined) {
    errors.push({
      pluginDir,
      rule: 'contract-shape',
      severity: 'error',
      file: indexPath,
      message: 'contract.entry 必须包含 function: "apply" 及字符串数组 inject / optionalInject / coreServices',
    });
    return undefined;
  }

  if (
    !isPlainRecord(reads)
    || getStringArray(reads.configKeys) === undefined
    || getStringArray(reads.envVars) === undefined
    || getStringArray(reads.tables) === undefined
    || getStringArray(reads.events) === undefined
  ) {
    errors.push({
      pluginDir,
      rule: 'contract-shape',
      severity: 'error',
      file: indexPath,
      message: 'contract.reads 必须包含字符串数组 configKeys / envVars / tables / events',
    });
    return undefined;
  }

  if (
    !isPlainRecord(writes)
    || getStringArray(writes.tables) === undefined
    || getStringArray(writes.sessionMetaKeys) === undefined
    || getStringArray(writes.spawnsSessions) === undefined
    || getStringArray(writes.events) === undefined
    || getStringArray(writes.services) === undefined
  ) {
    errors.push({
      pluginDir,
      rule: 'contract-shape',
      severity: 'error',
      file: indexPath,
      message: 'contract.writes 必须包含字符串数组 tables / sessionMetaKeys / spawnsSessions / events / services',
    });
    return undefined;
  }

  if (
    !isPlainRecord(exits)
    || getStringArray(exits.routes) === undefined
    || getStringArray(exits.tools) === undefined
    || getStringArray(exits.gates) === undefined
    || (exits.lifecycle !== 'hot-reloadable' && exits.lifecycle !== 'restart-only')
  ) {
    errors.push({
      pluginDir,
      rule: 'contract-shape',
      severity: 'error',
      file: indexPath,
      message: 'contract.exits 必须包含 routes / tools / gates 数组及合法 lifecycle（hot-reloadable | restart-only）',
    });
    return undefined;
  }

  if (typeof cleanup !== 'string' || cleanup.trim().length === 0) {
    errors.push({
      pluginDir,
      rule: 'contract-shape',
      severity: 'error',
      file: indexPath,
      message: 'contract.cleanup 必须为非空卸载说明字符串',
    });
    return undefined;
  }

  if (rawVal.knownExceptions !== undefined) {
    if (!Array.isArray(rawVal.knownExceptions)) {
      errors.push({
        pluginDir,
        rule: 'contract-shape',
        severity: 'error',
        file: indexPath,
        message: 'contract.knownExceptions 必须为数组',
      });
      return undefined;
    }
    for (const item of rawVal.knownExceptions) {
      if (
        !isPlainRecord(item)
        || typeof item.rule !== 'string'
        || typeof item.target !== 'string'
        || typeof item.reason !== 'string'
        || item.reason.trim().length === 0
      ) {
        errors.push({
          pluginDir,
          rule: 'contract-shape',
          severity: 'error',
          file: indexPath,
          message: 'contract.knownExceptions 每项必须包含非空字符串 rule / target / reason',
        });
        return undefined;
      }
    }
  }

  return rawVal as unknown as PluginContract;
}

/**
 * 递归列出指定目录下全部 `.ts` 源码文件路径（按字典序稳定排序）。
 * @param rootDir 起始目录绝对路径。
 * @returns `.ts` 文件绝对路径数组。
 */
function listTsFilesRecursive(rootDir: string): string[] {
  const results: string[] = [];
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listTsFilesRecursive(fullPath));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith('.ts')) {
      results.push(fullPath);
    }
  }
  return results;
}

/**
 * 判断一条 TypeScript `ImportDeclaration` 是否为纯类型导入（无任何运行时值绑定）。
 * @param decl AST 导入声明节点。
 * @returns 纯类型导入返回 true，含运行时值导入或纯副作用导入返回 false。
 */
function isTypeOnlyImportDeclaration(decl: ts.ImportDeclaration): boolean {
  const clause = decl.importClause;
  if (clause === undefined) return false;
  if (clause.isTypeOnly) return true;
  if (clause.name !== undefined) return false;

  const bindings = clause.namedBindings;
  if (bindings === undefined) return false;
  if (ts.isNamespaceImport(bindings)) return false;

  if (bindings.elements.length === 0) return false;

  return bindings.elements.every((spec) => spec.isTypeOnly);
}

/**
 * 判断一条 TypeScript `ExportDeclaration` 是否为纯类型重导出（`export type * from` / `export type { ... } from`）。
 * @param decl AST 重导出声明节点。
 * @returns 纯类型重导出返回 true，含运行时值重导出返回 false。
 */
function isTypeOnlyExportDeclaration(decl: ts.ExportDeclaration): boolean {
  if (decl.isTypeOnly) return true;
  if (decl.exportClause === undefined) return false;
  if (!ts.isNamedExports(decl.exportClause)) return false;
  if (decl.exportClause.elements.length === 0) return false;

  return decl.exportClause.elements.every((spec) => spec.isTypeOnly);
}

/**
 * 提取动态调用表达式（`import('...')` 或 `require('...')`）中的静态字符串路径字面量。
 * @param callExpr AST 调用表达式节点。
 * @returns 若属于静态字面量动态导入或 require，返回路径字面量；否则返回 undefined。
 */
function extractDynamicModuleSpecifier(callExpr: ts.CallExpression): string | undefined {
  const isDynamicImport = callExpr.expression.kind === ts.SyntaxKind.ImportKeyword;
  const isRequireCall = ts.isIdentifier(callExpr.expression) && callExpr.expression.text === 'require';
  if (!isDynamicImport && !isRequireCall) return undefined;

  const firstArg = callExpr.arguments[0];
  if (firstArg === undefined) return undefined;

  if (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg)) {
    return firstArg.text;
  }
  return undefined;
}

/**
 * 判断相对仓库根路径是否落在插件允许的仓内外部导入白名单内（`src/types/`、`src/utils/`、四件套骨架及 Contract.ts）。
 * @param relRepoPath 相对仓库根的正斜杠路径。
 * @returns 命中允许白名单返回 true。
 */
function isAllowedPluginExternalPath(relRepoPath: string): boolean {
  if (ALLOWED_PLUGIN_EXTERNAL_FILES.has(relRepoPath)) return true;

  for (const prefix of ALLOWED_PLUGIN_EXTERNAL_PREFIXES) {
    if (relRepoPath.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * 扫描插件目录下所有 `.ts` 文件，提取全部跨插件相对导入、重导出（G1）与动态导入/require（G2）记录。
 * @param repoRoot 仓库根目录绝对路径。
 * @param pluginsRoot `src/plugins` 目录绝对路径。
 * @param pluginDir 当前插件目录名。
 * @returns 跨插件及越权外部导入清单。
 */
function scanCrossPluginImports(
  repoRoot: string,
  pluginsRoot: string,
  pluginDir: string,
): CrossPluginImportInfo[] {
  const pluginRoot = path.join(pluginsRoot, pluginDir);
  const tsFiles = listTsFilesRecursive(pluginRoot);
  const found: CrossPluginImportInfo[] = [];

  for (const absFile of tsFiles) {
    const text = fs.readFileSync(absFile, 'utf8');
    const sourceFile = ts.createSourceFile(absFile, text, ts.ScriptTarget.Latest, true);
    const relFile = getRelPosixPath(repoRoot, absFile);
    const fileDir = path.dirname(absFile);

    const recordSpecifier = (node: ts.Node, specifier: string, isTypeOnly: boolean): void => {
      if (!specifier.startsWith('.')) return;

      const resolvedAbs = path.resolve(fileDir, specifier);
      const relFromPlugins = path.relative(pluginsRoot, resolvedAbs).split(path.sep).join('/');
      const lineInfo = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));

      //M 1. 目标落在 src/plugins/<other>/**：记录跨插件导入或重导出。
      if (!relFromPlugins.startsWith('..') && relFromPlugins.includes('/')) {
        const targetPlugin = relFromPlugins.split('/')[0] ?? '';
        if (targetPlugin.length === 0 || targetPlugin === pluginDir) return;

        found.push({
          file: relFile,
          line: lineInfo.line + 1,
          specifier,
          targetPlugin,
          isTypeOnly,
        });
        return;
      }

      //M 2. 目标落在插件目录之外：仅允许 src/types/、src/utils/、核心骨架与 src/plugins/Contract.ts。
      const relFromRepo = getRelPosixPath(repoRoot, resolvedAbs);
      if (isAllowedPluginExternalPath(relFromRepo)) return;

      found.push({
        file: relFile,
        line: lineInfo.line + 1,
        specifier,
        targetPlugin: relFromRepo,
        isTypeOnly,
        isExternalDisallowed: true,
      });
    };

    const visitNode = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const specText = node.moduleSpecifier.text;
        recordSpecifier(node, specText, isTypeOnlyImportDeclaration(node));
        //G G17：拦截插件从 PluginContractRegistry 具名导入写/封口符号（仅 src/plugins/Index.ts 允许调用）。
        if (specText.endsWith('/PluginContractRegistry.ts') || specText.endsWith('PluginContractRegistry.ts')) {
          const namedBindings = node.importClause?.namedBindings;
          if (namedBindings !== undefined && ts.isNamedImports(namedBindings)) {
            for (const element of namedBindings.elements) {
              const importedName = element.propertyName?.text ?? element.name.text;
              if (FORBIDDEN_REGISTRY_MUTATION_SYMBOLS.has(importedName)) {
                const lineInfo = sourceFile.getLineAndCharacterOfPosition(element.getStart(sourceFile));
                found.push({
                  file: relFile,
                  line: lineInfo.line + 1,
                  specifier: `${specText}#${importedName}`,
                  targetPlugin: `src/utils/PluginContractRegistry.ts#${importedName}`,
                  isTypeOnly: false,
                  isExternalDisallowed: true,
                });
              }
            }
          }
        }
      }
      //G G17：同步拦截通过命名空间属性访问 registerPluginContractEntry / sealPluginContractRegistry。
      if (ts.isPropertyAccessExpression(node) && FORBIDDEN_REGISTRY_MUTATION_SYMBOLS.has(node.name.text)) {
        const lineInfo = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        found.push({
          file: relFile,
          line: lineInfo.line + 1,
          specifier: node.name.text,
          targetPlugin: `src/utils/PluginContractRegistry.ts#${node.name.text}`,
          isTypeOnly: false,
          isExternalDisallowed: true,
        });
      }
      if (
        ts.isExportDeclaration(node)
        && node.moduleSpecifier !== undefined
        && ts.isStringLiteral(node.moduleSpecifier)
      ) {
        recordSpecifier(node, node.moduleSpecifier.text, isTypeOnlyExportDeclaration(node));
      }
      if (
        ts.isImportEqualsDeclaration(node)
        && ts.isExternalModuleReference(node.moduleReference)
        && ts.isStringLiteral(node.moduleReference.expression)
      ) {
        recordSpecifier(node, node.moduleReference.expression.text, false);
      }
      if (ts.isCallExpression(node)) {
        const dynamicSpec = extractDynamicModuleSpecifier(node);
        if (dynamicSpec !== undefined) {
          recordSpecifier(node, dynamicSpec, false);
        }
      }
      ts.forEachChild(node, visitNode);
    };

    visitNode(sourceFile);
  }
  return found;
}

/**
 * 判断一条顶层 AST 语句是否为纯类型声明（零运行时代码）。
 * @param stmt TypeScript 顶层语句节点。
 * @returns 纯类型语句返回 true，含任何运行时代码返回 false。
 */
function isPureTypeStatement(stmt: ts.Statement): boolean {
  if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) return true;
  if (ts.isImportDeclaration(stmt)) return isTypeOnlyImportDeclaration(stmt);
  if (ts.isExportDeclaration(stmt)) return stmt.isTypeOnly;

  return false;
}

/**
 * 静态扫描 `src/types/` 下全部 `.ts` 文件，强制校验零运行时语句（纯类型契约层铁律）。
 * @param repoRoot 仓库根目录绝对路径。
 * @param errors 阻塞错误收集数组。
 */
function scanPureTypeContractFiles(repoRoot: string, errors: ContractFinding[]): void {
  const typesRoot = path.resolve(repoRoot, 'src', 'types');
  if (!fs.existsSync(typesRoot)) return;

  const tsFiles = listTsFilesRecursive(typesRoot);
  for (const absFile of tsFiles) {
    const text = fs.readFileSync(absFile, 'utf8');
    const sourceFile = ts.createSourceFile(absFile, text, ts.ScriptTarget.Latest, true);
    const relFile = getRelPosixPath(repoRoot, absFile);

    for (const stmt of sourceFile.statements) {
      if (isPureTypeStatement(stmt)) {
        continue;
      }
      const lineInfo = sourceFile.getLineAndCharacterOfPosition(stmt.getStart(sourceFile));
      errors.push({
        pluginDir: 'src/types',
        rule: 'pure-types-only',
        severity: 'error',
        file: relFile,
        line: lineInfo.line + 1,
        target: relFile,
        message:
          `src/types/ 契约文件禁止包含运行时语句：${relFile}:${String(lineInfo.line + 1)}`
          + `（仅允许 import type / export type / export interface）`,
      });
    }
  }
}

/**
 * 比较两个字符串数组作为集合是否完全一致，并返回缺失项与多余项。
 * @param expected 期望集合（来自 export const inject）。
 * @param actual 实际集合（来自 contract.entry.inject）。
 * @returns 比较结果（是否相等、缺失项与多余项）。
 */
function compareStringSets(
  expected: readonly string[],
  actual: readonly string[],
): { readonly equal: boolean; readonly missing: readonly string[]; readonly extra: readonly string[] } {
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);
  const missing: string[] = [];
  const extra: string[] = [];

  for (const item of expectedSet) {
    if (!actualSet.has(item)) {
      missing.push(item);
    }
  }
  for (const item of actualSet) {
    if (!expectedSet.has(item)) {
      extra.push(item);
    }
  }
  return {
    equal: missing.length === 0 && extra.length === 0,
    missing,
    extra,
  };
}

/**
 * 在契约 `knownExceptions` 中查找与当前跨插件运行时值导入匹配的显式豁免项。
 * @param exceptions 契约声明的豁免列表。
 * @param imp 当前跨插件导入记录。
 * @returns 命中的豁免条目或 undefined。
 */
function findMatchingImportException(
  exceptions: readonly PluginContractException[] | undefined,
  imp: CrossPluginImportInfo,
): PluginContractException | undefined {
  if (exceptions === undefined) return undefined;

  for (const exc of exceptions) {
    if (exc.rule !== 'no-cross-plugin-value-import') {
      continue;
    }
    if (exc.target === imp.specifier || exc.target === imp.targetPlugin) return exc;
  }
  return undefined;
}

/**
 * 静态解析单个插件入口 `index.ts` 并执行全部契约一致性与跨插件导入规则检查。
 * @param repoRoot 仓库根目录绝对路径。
 * @param pluginsRoot `src/plugins` 绝对路径。
 * @param pluginDir 插件目录名。
 * @param errors 阻塞错误收集数组。
 * @param waivedFindings 已豁免债务收集数组。
 * @param infoFindings 信息提示收集数组。
 * @returns 单个插件的静态分析记录。
 */
function analyzeSinglePlugin(
  repoRoot: string,
  pluginsRoot: string,
  pluginDir: string,
  errors: ContractFinding[],
  waivedFindings: ContractFinding[],
  infoFindings: ContractFinding[],
): PluginAnalysisRecord {
  const absIndex = path.join(pluginsRoot, pluginDir, 'index.ts');
  const indexPath = getRelPosixPath(repoRoot, absIndex);
  const sourceText = fs.readFileSync(absIndex, 'utf8');
  const sourceFile = ts.createSourceFile(absIndex, sourceText, ts.ScriptTarget.Latest, true);

  const constBindings = new Map<string, ts.Expression>();
  let exportedNameExpr: ts.Expression | undefined;
  let exportedVersionExpr: ts.Expression | undefined;
  let exportedInjectExpr: ts.Expression | undefined;
  let exportedOptionalInjectExpr: ts.Expression | undefined;
  let exportedContractExpr: ts.Expression | undefined;
  let hasApply = false;

  for (const stmt of sourceFile.statements) {
    if (ts.isFunctionDeclaration(stmt) && hasExportModifier(stmt) && stmt.name?.text === 'apply') {
      hasApply = true;
      continue;
    }
    if (!ts.isVariableStatement(stmt)) {
      continue;
    }

    const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0;
    const isExported = hasExportModifier(stmt);
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || decl.initializer === undefined) {
        continue;
      }

      const varName = decl.name.text;
      if (isConst) {
        constBindings.set(varName, decl.initializer);
      }
      if (!isExported) {
        continue;
      }
      if (varName === 'name') {
        exportedNameExpr = decl.initializer;
      }
      if (varName === 'version') {
        exportedVersionExpr = decl.initializer;
      }
      if (varName === 'inject') {
        exportedInjectExpr = decl.initializer;
      }
      if (varName === 'optionalInject') {
        exportedOptionalInjectExpr = decl.initializer;
      }
      if (varName === 'contract') {
        exportedContractExpr = decl.initializer;
      }
      if (varName === 'apply') {
        hasApply = true;
      }
    }
  }

  let exportedName: string | undefined;
  if (exportedNameExpr !== undefined) {
    const res = evalStaticExpression(exportedNameExpr, constBindings, new Set());
    if (res.ok && typeof res.value === 'string') {
      exportedName = res.value;
    }
  }

  let exportedVersion: string | undefined;
  if (exportedVersionExpr !== undefined) {
    const res = evalStaticExpression(exportedVersionExpr, constBindings, new Set());
    if (res.ok && typeof res.value === 'string') {
      exportedVersion = res.value;
    }
  }

  let exportedInject: string[] | undefined;
  if (exportedInjectExpr !== undefined) {
    const res = evalStaticExpression(exportedInjectExpr, constBindings, new Set());
    if (res.ok) {
      exportedInject = getStringArray(res.value);
    }
  }

  let exportedOptionalInject: string[] | undefined;
  if (exportedOptionalInjectExpr !== undefined) {
    const res = evalStaticExpression(exportedOptionalInjectExpr, constBindings, new Set());
    if (res.ok) {
      exportedOptionalInject = getStringArray(res.value);
    }
  }

  const crossPluginImports = scanCrossPluginImports(repoRoot, pluginsRoot, pluginDir);

  /**
   * 校验单个插件目录下的跨插件导入与越权外部导入（无论是否已声明 contract 均执行强拦截）。
   * @param exceptions 可选契约豁免清单。
   */
  const checkPluginImports = (exceptions: readonly PluginContractException[] | undefined): void => {
    for (const imp of crossPluginImports) {
      if (imp.isExternalDisallowed === true) {
        errors.push({
          pluginDir,
          rule: 'disallowed-external-import',
          severity: 'error',
          file: imp.file,
          line: imp.line,
          target: imp.specifier,
          message:
            `禁止插件导入允许白名单之外的仓内模块：${imp.file}:${String(imp.line)} 导入 ${imp.specifier}`
            + `（仅允许 src/types/、src/utils/、核心四件套骨架与 src/plugins/Contract.ts）`,
        });
        continue;
      }

      if (imp.isTypeOnly) {
        infoFindings.push({
          pluginDir,
          rule: 'cross-plugin-type-import',
          severity: 'info',
          file: imp.file,
          line: imp.line,
          target: imp.specifier,
          message: `跨插件纯类型导入 ${imp.specifier}（目标插件：${imp.targetPlugin}）`,
        });
        continue;
      }

      const waiver = findMatchingImportException(exceptions, imp);
      if (waiver !== undefined) {
        waivedFindings.push({
          pluginDir,
          rule: 'no-cross-plugin-value-import',
          severity: 'waived',
          file: imp.file,
          line: imp.line,
          target: imp.specifier,
          todo: waiver.todo,
          message: `已登记债务豁免：${imp.file}:${String(imp.line)} 值导入 ${imp.specifier} — ${waiver.reason}`,
        });
        continue;
      }

      errors.push({
        pluginDir,
        rule: 'no-cross-plugin-value-import',
        severity: 'error',
        file: imp.file,
        line: imp.line,
        target: imp.specifier,
        message:
          `禁止跨插件运行时值导入：${imp.file}:${String(imp.line)} 导入 ${imp.specifier}`
          + `（请改用 Cordis 服务、src/utils/ 纯函数或 src/types/ 纯类型，若属已知历史债务请在 contract.knownExceptions 显式登记）`,
      });
    }
  };

  if (exportedContractExpr === undefined) {
    //G G14：所有导出 apply 的插件必须强制声明 export const contract，缺省直接作为阻塞级错误拦截。
    if (hasApply) {
      errors.push({
        pluginDir,
        rule: 'missing-plugin-contract',
        severity: 'error',
        file: indexPath,
        target: pluginDir,
        message: `插件 ${pluginDir} 导出了 apply 入口但未声明 export const contract（G14 强制 100% 契约覆盖）`,
      });
    }
    checkPluginImports(undefined);
    return {
      pluginDir,
      indexPath,
      hasContract: false,
      hasApply,
      exportedName,
      exportedVersion,
      exportedInject,
      exportedOptionalInject,
      crossPluginImports,
    };
  }

  const contractEval = evalStaticExpression(exportedContractExpr, constBindings, new Set());
  if (!contractEval.ok) {
    errors.push({
      pluginDir,
      rule: 'contract-static-eval',
      severity: 'error',
      file: indexPath,
      message: 'export const contract 包含无法静态求值的动态表达式，请使用纯字面量或顶层 const 引用',
    });
    return {
      pluginDir,
      indexPath,
      hasContract: true,
      hasApply,
      exportedName,
      exportedVersion,
      exportedInject,
      exportedOptionalInject,
      crossPluginImports,
    };
  }

  const contract = validateContractShape(contractEval.value, pluginDir, indexPath, errors);
  if (contract === undefined) {
    return {
      pluginDir,
      indexPath,
      hasContract: true,
      hasApply,
      exportedName,
      exportedVersion,
      exportedInject,
      exportedOptionalInject,
      crossPluginImports,
    };
  }

  //M 校验 1：contract.identity.name === export const name
  if (exportedName === undefined || contract.identity.name !== exportedName) {
    errors.push({
      pluginDir,
      rule: 'identity-name-match',
      severity: 'error',
      file: indexPath,
      message:
        `contract.identity.name（"${contract.identity.name}"）`
        + `与 export const name（"${String(exportedName)}"）不一致`,
    });
  }

  //M 校验 2：contract.identity.version === export const version
  if (exportedVersion === undefined || contract.identity.version !== exportedVersion) {
    errors.push({
      pluginDir,
      rule: 'identity-version-match',
      severity: 'error',
      file: indexPath,
      message:
        `contract.identity.version（"${contract.identity.version}"）`
        + `与 export const version（"${String(exportedVersion)}"）不一致`,
    });
  }

  //M 校验 3：export function apply 必须存在
  if (!hasApply) {
    errors.push({
      pluginDir,
      rule: 'entry-apply-exists',
      severity: 'error',
      file: indexPath,
      message: '声明了 contract 但缺少 export function apply 入口函数',
    });
  }

  //M 校验 4：contract.entry.inject 与 export const inject 一致
  const expectedInject = exportedInject ?? [];
  const injectDiff = compareStringSets(expectedInject, contract.entry.inject);
  if (!injectDiff.equal) {
    const parts: string[] = [];
    if (injectDiff.missing.length > 0) {
      parts.push(`缺少 [${injectDiff.missing.join(', ')}]`);
    }
    if (injectDiff.extra.length > 0) {
      parts.push(`多出 [${injectDiff.extra.join(', ')}]`);
    }
    errors.push({
      pluginDir,
      rule: 'entry-inject-match',
      severity: 'error',
      file: indexPath,
      message: `contract.entry.inject 与 export const inject 不一致：${parts.join('，')}`,
    });
  }

  //M 校验 5（G15）：若源码导出了 optionalInject，则 contract.entry.optionalInject 必须与其集合完全相等（防漏报或多报漂移）。
  if (exportedOptionalInject !== undefined) {
    const optDiff = compareStringSets(exportedOptionalInject, contract.entry.optionalInject);
    if (!optDiff.equal) {
      const parts: string[] = [];
      if (optDiff.missing.length > 0) {
        parts.push(`缺少 [${optDiff.missing.join(', ')}]`);
      }
      if (optDiff.extra.length > 0) {
        parts.push(`多出 [${optDiff.extra.join(', ')}]`);
      }
      errors.push({
        pluginDir,
        rule: 'entry-optional-inject-match',
        severity: 'error',
        file: indexPath,
        message: `contract.entry.optionalInject 与 export const optionalInject 不一致：${parts.join('，')}`,
      });
    }
  }

  //M 校验 6：扫描跨插件运行时值导入与越权外部导入（允许 knownExceptions 显式登记历史债务并可见透出）
  checkPluginImports(contract.knownExceptions);

  return {
    pluginDir,
    indexPath,
    hasContract: true,
    hasApply,
    exportedName,
    exportedVersion,
    exportedInject,
    exportedOptionalInject,
    contract,
    crossPluginImports,
  };
}

/** 分层展示排序权重映射（L0 -> L1 -> L2 -> L3 -> L4 -> ext -> test -> lib）。 */
const LAYER_SORT_WEIGHT: Readonly<Record<string, number>> = {
  L0: 0,
  L1: 1,
  L2: 2,
  L3: 3,
  L4: 4,
  ext: 5,
  test: 6,
  lib: 7,
};

/**
 * 对指定仓库根目录下的 `src/plugins/*\/index.ts` 与 `src/types/*.ts` 执行全量静态契约分析。
 * @param repoRoot 仓库根目录绝对路径。
 * @returns 完整静态守卫分析报告。
 */
export function analyzePluginContracts(repoRoot: string): PluginContractsReport {
  const pluginsRoot = path.resolve(repoRoot, 'src', 'plugins');
  const plugins: PluginAnalysisRecord[] = [];
  const errors: ContractFinding[] = [];
  const waivedFindings: ContractFinding[] = [];
  const infoFindings: ContractFinding[] = [];

  //M 1. 强校验 src/types/ 纯类型契约目录绝不含任何运行时语句。
  scanPureTypeContractFiles(repoRoot, errors);

  //M 2. 扫描 src/plugins/*/index.ts 静态契约、依赖一致性与跨插件/越权外部导入。
  if (fs.existsSync(pluginsRoot)) {
    const dirEntries = fs.readdirSync(pluginsRoot, { withFileTypes: true });
    dirEntries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of dirEntries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const indexFile = path.join(pluginsRoot, entry.name, 'index.ts');
      if (!fs.existsSync(indexFile)) {
        continue;
      }

      const record = analyzeSinglePlugin(
        repoRoot,
        pluginsRoot,
        entry.name,
        errors,
        waivedFindings,
        infoFindings,
      );
      plugins.push(record);
    }
  }

  let withContract = 0;
  let totalPlugins = 0;
  for (const item of plugins) {
    if (!item.hasApply && !item.hasContract) {
      continue;
    }
    totalPlugins += 1;
    if (item.hasContract) {
      withContract += 1;
    }
  }

  return {
    ok: errors.length === 0,
    repoRoot,
    generatedAt: new Date().toISOString(),
    coverage: {
      withContract,
      totalPlugins,
    },
    plugins,
    errors,
    waivedFindings,
    infoFindings,
  };
}

/**
 * 将字符串数组格式化为紧凑的表格单元格文本。
 * @param items 字符串数组。
 * @param maxItems 最多直接展开条数（超出用 `+N` 省略）。
 * @returns 单元格文本。
 */
function formatCellList(items: readonly string[], maxItems: number): string {
  if (items.length === 0) return '-';
  if (items.length <= maxItems) return items.join(',');

  return `${items.slice(0, maxItems).join(',')}+${String(items.length - maxItems)}`;
}

/**
 * 渲染对齐的 ASCII 表格供终端 10 秒速览。
 * @param headers 表头列名数组。
 * @param rows 数据行二维数组。
 * @returns 格式化后的多行表格字符串。
 */
function renderTable(headers: readonly string[], rows: ReadonlyArray<readonly string[]>): string {
  const widths = headers.map((header) => header.length);
  for (const row of rows) {
    for (let idx = 0; idx < row.length; idx += 1) {
      const cellLen = (row[idx] ?? '').length;
      if (cellLen > (widths[idx] ?? 0)) {
        widths[idx] = cellLen;
      }
    }
  }

  const formatRow = (cols: readonly string[]): string => {
    const padded = cols.map((col, idx) => col.padEnd(widths[idx] ?? 0, ' '));
    return `| ${padded.join(' | ')} |`;
  };
  const sep = `|-${widths.map((w) => '-'.repeat(w)).join('-|-')}-|`;
  return [formatRow(headers), sep, ...rows.map(formatRow)].join('\n');
}

/**
 * 将插件契约报告格式化为人类 10 秒可读全景表与债务/错误明细。
 * @param report 静态守卫分析报告。
 * @returns 终端输出文本。
 */
export function formatPluginMapReport(report: PluginContractsReport): string {
  const lines: string[] = [];
  const contracted = report.plugins
    .filter((item) => item.hasContract && item.contract !== undefined)
    .sort((a, b) => {
      const wa = LAYER_SORT_WEIGHT[a.contract!.identity.layer] ?? 99;
      const wb = LAYER_SORT_WEIGHT[b.contract!.identity.layer] ?? 99;
      return wa - wb || a.pluginDir.localeCompare(b.pluginDir);
    });
  const pendingDirs = report.plugins
    .filter((item) => !item.hasContract && item.hasApply)
    .map((item) => item.pluginDir);

  lines.push(
    `[check:contracts] 10-Second Plugin Map (contracted: ${String(report.coverage.withContract)}/`
    + `${String(report.coverage.totalPlugins)}, errors: ${String(report.errors.length)}, `
    + `waived debt: ${String(report.waivedFindings.length)})`,
  );

  if (contracted.length > 0) {
    const headers = ['Layer', 'Plugin', 'Version', 'Inject', 'Services', 'Routes/Tools', 'Gates', 'Lifecycle', 'Debt'];
    const rows: string[][] = [];
    for (const item of contracted) {
      const c = item.contract!;
      const pluginWaived = report.waivedFindings.filter((f) => f.pluginDir === item.pluginDir).length;
      const pluginErrors = report.errors.filter((f) => f.pluginDir === item.pluginDir).length;
      let statusLabel = 'clean';
      if (pluginErrors > 0) {
        statusLabel = `ERR(${String(pluginErrors)})`;
      }
      if (pluginErrors === 0 && pluginWaived > 0) {
        statusLabel = `waived(${String(pluginWaived)})`;
      }
      const exitsSummary = `R:${String(c.exits.routes.length)} T:${String(c.exits.tools.length)}`;
      rows.push([
        c.identity.layer,
        c.identity.name,
        c.identity.version,
        formatCellList(c.entry.inject, 4),
        formatCellList(c.writes.services, 3),
        exitsSummary,
        formatCellList(c.exits.gates, 2),
        c.exits.lifecycle,
        statusLabel,
      ]);
    }
    lines.push(renderTable(headers, rows));
  }

  if (pendingDirs.length > 0) {
    lines.push(`Pending rollout (no contract yet, ${String(pendingDirs.length)}): ${pendingDirs.join(', ')}`);
  }

  if (report.waivedFindings.length > 0) {
    lines.push('Known debt surfaced (knownExceptions):');
    for (const finding of report.waivedFindings) {
      lines.push(`  [WAIVED:${finding.rule}] ${finding.pluginDir}: ${finding.message}`);
      if (finding.todo !== undefined && finding.todo.length > 0) {
        lines.push(`    TODO: ${finding.todo}`);
      }
    }
  }

  if (report.errors.length > 0) {
    lines.push('Blocking contract errors:');
    for (const finding of report.errors) {
      lines.push(`  [ERROR:${finding.rule}] ${finding.pluginDir}: ${finding.message}`);
    }
  }

  return lines.join('\n');
}

/**
 * 解析 CLI 命令行参数（支持 `--json` 与 `--root <path>`）。
 * @param argv 命令行参数数组（不含 node 与脚本路径）。
 * @param defaultRoot 默认仓库根目录。
 * @returns 解析后的运行参数。
 */
function parseCliArgs(
  argv: readonly string[],
  defaultRoot: string,
): { readonly jsonMode: boolean; readonly repoRoot: string } {
  let jsonMode = false;
  let repoRoot = defaultRoot;

  for (let idx = 0; idx < argv.length; idx += 1) {
    const arg = argv[idx];
    if (arg === '--json') {
      jsonMode = true;
      continue;
    }
    if (arg === '--root' && idx + 1 < argv.length) {
      const nextArg = argv[idx + 1];
      if (nextArg !== undefined) {
        repoRoot = path.resolve(nextArg);
      }
      idx += 1;
    }
  }
  return { jsonMode, repoRoot };
}

const isMain =
  process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isMain) {
  const defaultRoot = path.resolve(import.meta.dirname, '..');
  const cliArgs = parseCliArgs(process.argv.slice(2), defaultRoot);
  const report = analyzePluginContracts(cliArgs.repoRoot);
  if (cliArgs.jsonMode) {
    console.log(JSON.stringify(report, null, 2));
  }
  if (!cliArgs.jsonMode) {
    console.log(formatPluginMapReport(report));
  }
  if (!report.ok) {
    process.exit(1);
  }
}
