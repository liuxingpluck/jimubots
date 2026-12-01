/**
 * JimuBots 双形态学习系统：浏览器端零依赖多文件沙箱执行引擎（SandboxRunner.ts）。
 * - 支持多 Tab 虚拟模块（./File.ts / ./File.js）互相 import / export；
 * - 轻量剥离常见 TypeScript 类型标注与 interface/type 声明（保护字符串/模板/注释不被误伤）；
 * - 注入隔离的 params、console、watch(name, val) 与 assert，完整捕获日志、观察变量与错误堆栈。
 */

/** 沙箱单条控制台日志记录。 */
export interface SandboxLogEntry {
  readonly id: number;                                 /** 日志自增序号 */
  readonly level: 'log' | 'info' | 'warn' | 'error';   /** 日志级别 */
  readonly text: string;                               /** 格式化后的日志文本 */
}

/** 沙箱单条实时观察变量记录（watch(name, value)）。 */
export interface SandboxWatchEntry {
  readonly name: string;        /** 观察变量名 */
  readonly valueType: string;   /** 变量值类型标签（object / array / string / number / boolean） */
  readonly formatted: string;   /** 格式化展示字符串（含缩进 JSON） */
  readonly updateCount: number; /** 本次运行内被 watch 更新的次数 */
}

/** 沙箱执行入参对象。 */
export interface SandboxExecuteParams {
  readonly files: Readonly<Record<string, string>>;    /** 虚拟文件名 -> 源码文本映射 */
  readonly entryFile: string;                          /** 入口文件名（如 run.ts） */
  readonly runtimeParams: Readonly<Record<string, unknown>>; /** 从参数表单注入的运行时参数 */
}

/** 沙箱执行结果摘要。 */
export interface SandboxExecuteResult {
  readonly ok: boolean;                             /** 是否零错误运行完成 */
  readonly durationMs: number;                      /** 本次执行耗时（毫秒） */
  readonly logs: readonly SandboxLogEntry[];        /** 捕获到的控制台输出序列 */
  readonly watches: readonly SandboxWatchEntry[];   /** 捕获到的 watch 实时观察变量表 */
  readonly errorMessage: string | null;             /** 若失败则记录错误详情与文件定位 */
}

/**
 * 格式化任意运行时值为可读字符串，供控制台与变量观察表展示。
 * @param targetValue 待格式化的运行时值。
 * @param prettyJson 对象与数组是否按 2 空格缩进美化输出。
 * @returns 可读字符串。
 */
export function formatRuntimeValue(targetValue: unknown, prettyJson: boolean): string {
  if (targetValue === null) return 'null';
  if (targetValue === undefined) return 'undefined';
  if (typeof targetValue === 'string') return targetValue;
  if (typeof targetValue === 'number' || typeof targetValue === 'boolean') return String(targetValue);
  if (typeof targetValue === 'function') return `[Function ${(targetValue.name || 'anonymous')}]`;

  try {
    if (prettyJson) {
      return JSON.stringify(targetValue, null, 2);
    }
    return JSON.stringify(targetValue);
  } catch {
    return String(targetValue);
  }
}

/**
 * 获取值的细粒度类型标签，便于观察面板高亮展示。
 * @param targetValue 待检测的值。
 * @returns 类型标签字符串。
 */
function getRuntimeValueType(targetValue: unknown): string {
  if (targetValue === null) return 'null';
  if (Array.isArray(targetValue)) return `array(${targetValue.length})`;
  return typeof targetValue;
}

/**
 * 规范化虚拟模块相对路径，支持省略 .ts/.js 扩展名或 ./ 前缀。
 * @param rawSpecifier 导入语句中的模块路径字符串。
 * @param fileMap 全部虚拟文件映射。
 * @returns 命中的虚拟文件名，未命中返回 null。
 */
function resolveVirtualFileName(
  rawSpecifier: string,
  fileMap: Readonly<Record<string, string>>,
): string | null {
  const cleaned = rawSpecifier.replace(/^\.\//u, '').trim();
  if (Object.prototype.hasOwnProperty.call(fileMap, cleaned)) return cleaned;

  const candidates = [`${cleaned}.ts`, `${cleaned}.js`, cleaned.replace(/\.js$/u, '.ts')];
  for (const candidateName of candidates) {
    if (Object.prototype.hasOwnProperty.call(fileMap, candidateName)) return candidateName;
  }
  return null;
}

/**
 * 从代码字符串中移除顶层 `interface` 与 `type` 声明块，同时完整保留字符串与注释外的大括号配对。
 * @param sourceCode 原始源码文本。
 * @returns 清理掉纯类型声明后的源码文本。
 */
function stripTypeDeclarations(sourceCode: string): string {
  const lines = sourceCode.split('\n');
  const outputLines: string[] = [];
  let skipBraceDepth = 0;
  let isSkippingBlock = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    if (isSkippingBlock) {
      for (const ch of rawLine) {
        if (ch === '{') {
          skipBraceDepth += 1;
        }
        if (ch === '}') {
          skipBraceDepth -= 1;
        }
      }
      outputLines.push('');
      if (skipBraceDepth <= 0) {
        isSkippingBlock = false;
        skipBraceDepth = 0;
      }
      continue;
    }

    if (/^(?:export\s+)?import\s+type\s+/u.test(trimmed)) {
      outputLines.push('');
      continue;
    }

    if (/^(?:export\s+)?interface\s+[A-Za-z_$][\w$]*/u.test(trimmed)) {
      let depth = 0;
      for (const ch of rawLine) {
        if (ch === '{') {
          depth += 1;
        }
        if (ch === '}') {
          depth -= 1;
        }
      }
      outputLines.push('');
      if (depth > 0) {
        isSkippingBlock = true;
        skipBraceDepth = depth;
      }
      continue;
    }

    if (/^(?:export\s+)?type\s+[A-Za-z_$][\w$]*\s*=/u.test(trimmed)) {
      let depth = 0;
      for (const ch of rawLine) {
        if (ch === '{') {
          depth += 1;
        }
        if (ch === '}') {
          depth -= 1;
        }
      }
      outputLines.push('');
      if (depth > 0) {
        isSkippingBlock = true;
        skipBraceDepth = depth;
      }
      continue;
    }

    outputLines.push(rawLine);
  }

  return outputLines.join('\n');
}

/**
 * 将单个虚拟模块中的 ESM import/export 语法与轻量 TS 注解转换为可执行 CommonJS 风格代码。
 * @param sourceCode 单个模块源码。
 * @returns 可交给 `new Function` 运行的纯 JavaScript 代码。
 */
export function transpileVirtualModule(sourceCode: string): string {
  let transformed = stripTypeDeclarations(sourceCode);

  //M 1) 改写 `import * as foo from './Bar.ts';`
  transformed = transformed.replace(
    /^\s*import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+['"]([^'"]+)['"]\s*;?/gmu,
    'const $1 = __require("$2");',
  );

  //M 2) 改写 `import { a, b as c } from './Bar.ts';`
  transformed = transformed.replace(
    /^\s*import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]\s*;?/gmu,
    (_fullMatch: string, rawSpecifiers: string, modulePath: string): string => {
      const normalizedList = rawSpecifiers
        .split(',')
        .map((segment) => segment.trim())
        .filter((segment) => segment.length > 0 && !segment.startsWith('type '))
        .map((segment) => segment.replace(/\s+as\s+/u, ': '))
        .join(', ');
      return `const { ${normalizedList} } = __require("${modulePath}");`;
    },
  );

  //M 3) 收集并剥离 `export` 前缀（function / const / let / class），在模块末尾统一挂到 __exports。
  const exportedSymbols: string[] = [];

  transformed = transformed.replace(
    /^\s*export\s+(async\s+)?function\s+([A-Za-z_$][\w$]*)/gmu,
    (_fullMatch: string, asyncPrefix: string | undefined, fnName: string): string => {
      exportedSymbols.push(fnName);
      if (asyncPrefix !== undefined) return `async function ${fnName}`;
      return `function ${fnName}`;
    },
  );

  transformed = transformed.replace(
    /^\s*export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)/gmu,
    (_fullMatch: string, keyword: string, varName: string): string => {
      exportedSymbols.push(varName);
      return `${keyword} ${varName}`;
    },
  );

  transformed = transformed.replace(
    /^\s*export\s+class\s+([A-Za-z_$][\w$]*)/gmu,
    (_fullMatch: string, className: string): string => {
      exportedSymbols.push(className);
      return `class ${className}`;
    },
  );

  //M 4) 剥离 `export { a, b };`
  transformed = transformed.replace(
    /^\s*export\s+\{([^}]+)\}\s*;?/gmu,
    (_fullMatch: string, rawList: string): string => {
      const parts = rawList
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
      for (const part of parts) {
        const aliasParts = part.split(/\s+as\s+/u);
        const localName = aliasParts[0]?.trim() ?? '';
        if (localName.length > 0) {
          exportedSymbols.push(localName);
        }
      }
      return '';
    },
  );

  //M 5) 轻量剥离函数参数、变量声明与返回值上的常见 TS 类型注解（只匹配显式语法位，不碰字符串和表达式）。
  transformed = transformed.replace(
    /(\b(?:const|let|var)\s+[A-Za-z_$][\w$]*)\s*:\s*[A-Za-z_$][\w$<>\[\].,|\s'"]*(?=\s*=)/gu,
    '$1',
  );

  //M 函数参数列表与返回值类型剥离（处理 `function foo(a: string, b?: number): Result {`）
  transformed = transformed.replace(
    /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)\s*(?::\s*[^{]+)?\{/gu,
    (_fullMatch: string, fnName: string, rawParams: string): string => {
      const cleanParams = stripParamListTypes(rawParams);
      return `function ${fnName}(${cleanParams}) {`;
    },
  );

  //M 箭头函数参数括号与返回值类型剥离（处理 `(a: string, b: number): boolean =>`）
  transformed = transformed.replace(
    /\(([^()\n]*:[^()\n]*)\)\s*(?::\s*[^=>{}\n]+)?\s*=>/gu,
    (_fullMatch: string, rawParams: string): string => {
      const cleanParams = stripParamListTypes(rawParams);
      return `(${cleanParams}) =>`;
    },
  );

  //M 剥离 `as const` 与 `as SomeType`
  transformed = transformed.replace(/\s+as\s+(?:const|[A-Z][A-Za-z0-9_$<>\[\]| ]*)/gu, '');

  //M 统一把导出的符号挂载到 __exports
  if (exportedSymbols.length > 0) {
    const uniqueNames = Array.from(new Set(exportedSymbols));
    const exportLines = uniqueNames.map((symbolName) => `__exports.${symbolName} = ${symbolName};`);
    transformed = `${transformed}\n${exportLines.join('\n')}`;
  }

  return transformed;
}

/**
 * 剥离逗号分隔参数列表中的类型标注，保留默认值与解构语法。
 * @param rawParams 括号内的原始参数列表。
 * @returns 去掉类型标注后的参数列表。
 */
function stripParamListTypes(rawParams: string): string {
  if (rawParams.trim().length === 0) return '';

  const segments: string[] = [];
  let current = '';
  let angleDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;

  for (const ch of rawParams) {
    if (ch === '<') {
      angleDepth += 1;
    }
    if (ch === '>') {
      angleDepth = Math.max(0, angleDepth - 1);
    }
    if (ch === '{') {
      braceDepth += 1;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
    }
    if (ch === '[') {
      bracketDepth += 1;
    }
    if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
    }
    if (ch === ',' && angleDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      segments.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0) {
    segments.push(current);
  }

  const cleanedSegments = segments.map((segment) => {
    const trimmed = segment.trim();
    const equalIdx = trimmed.indexOf('=');
    let headPart = trimmed;
    let defaultPart = '';
    if (equalIdx >= 0) {
      headPart = trimmed.slice(0, equalIdx).trim();
      defaultPart = ` ${trimmed.slice(equalIdx).trim()}`;
    }
    const colonIdx = headPart.indexOf(':');
    if (colonIdx >= 0) {
      headPart = headPart.slice(0, colonIdx).replace(/\?$/u, '').trim();
    }
    return `${headPart}${defaultPart}`;
  });

  return cleanedSegments.join(', ');
}

/**
 * 从未知异常中提取可读错误文案。
 * @param caughtError 捕获到的异常对象。
 * @returns 错误消息文本。
 */
function getErrorMessage(caughtError: unknown): string {
  if (caughtError instanceof Error) return caughtError.message;

  return String(caughtError);
}

/**
 * 在隔离函数作用域内执行多文件 Playground 代码，捕获 console、watch 与 assert 结果。
 * @param execParams 执行参数（文件表、入口文件名、运行时参数对象）。
 * @returns 结构化执行结果（耗时、日志、观察变量、错误信息）。
 */
export function executePlaygroundSandbox(execParams: SandboxExecuteParams): SandboxExecuteResult {
  const startTimeMs = Date.now();
  const capturedLogs: SandboxLogEntry[] = [];
  const watchMap = new Map<string, SandboxWatchEntry>();
  const moduleCache = new Map<string, Record<string, unknown>>();
  let nextLogId = 1;

  /**
   * 写入一条沙箱控制台日志。
   * @param level 日志级别。
   * @param args 日志参数列表。
   */
  const pushLog = (level: SandboxLogEntry['level'], args: readonly unknown[]): void => {
    const text = args.map((arg) => formatRuntimeValue(arg, false)).join(' ');
    capturedLogs.push({ id: nextLogId, level, text });
    nextLogId += 1;
  };

  const sandboxConsole = {
    log: (...args: unknown[]): void => pushLog('log', args),
    info: (...args: unknown[]): void => pushLog('info', args),
    warn: (...args: unknown[]): void => pushLog('warn', args),
    error: (...args: unknown[]): void => pushLog('error', args),
  };

  /**
   * 捕获代码主动上报的观察变量，实时展示在右侧变量透视表。
   * @param varName 变量展示名。
   * @param varValue 变量当前值。
   */
  const sandboxWatch = (varName: string, varValue: unknown): void => {
    const existing = watchMap.get(varName);
    let nextCount = 1;
    if (existing !== undefined) {
      nextCount = existing.updateCount + 1;
    }
    watchMap.set(varName, {
      name: varName,
      valueType: getRuntimeValueType(varValue),
      formatted: formatRuntimeValue(varValue, true),
      updateCount: nextCount,
    });
  };

  /**
   * 沙箱内置断言函数，供课程代码校验业务不变量与安全红线。
   * @param condition 期望为真的断言条件。
   * @param message 断言失败时的提示说明。
   */
  const sandboxAssert = (condition: unknown, message?: string): void => {
    if (Boolean(condition)) return;

    const reason = message ?? '断言未通过（condition 为 falsy）';
    throw new Error(`AssertionError: ${reason}`);
  };

  /**
   * 解析并加载单个虚拟模块（带循环依赖缓存保护）。
   * @param rawSpecifier 模块名或相对路径。
   * @returns 模块导出对象。
   */
  const requireVirtualModule = (rawSpecifier: string): Record<string, unknown> => {
    const resolvedName = resolveVirtualFileName(rawSpecifier, execParams.files);
    if (resolvedName === null) {
      throw new Error(`找不到虚拟模块 "${rawSpecifier}"，请检查 Tab 文件名是否一致`);
    }

    const cachedModule = moduleCache.get(resolvedName);
    if (cachedModule !== undefined) return cachedModule;

    const moduleExports: Record<string, unknown> = {};
    moduleCache.set(resolvedName, moduleExports);

    const rawSource = execParams.files[resolvedName] ?? '';
    const compiledJs = transpileVirtualModule(rawSource);

    try {
      const moduleFn = new Function(
        '__require',
        '__exports',
        'params',
        'console',
        'watch',
        'assert',
        `"use strict";\n${compiledJs}`,
      ) as (
        req: (spec: string) => Record<string, unknown>,
        exp: Record<string, unknown>,
        p: Readonly<Record<string, unknown>>,
        con: typeof sandboxConsole,
        w: typeof sandboxWatch,
        a: typeof sandboxAssert,
      ) => void;

      moduleFn(
        requireVirtualModule,
        moduleExports,
        execParams.runtimeParams,
        sandboxConsole,
        sandboxWatch,
        sandboxAssert,
      );
    } catch (caughtError: unknown) {
      const baseMsg = getErrorMessage(caughtError);
      throw new Error(`[${resolvedName}] ${baseMsg}`);
    }

    return moduleExports;
  };

  try {
    requireVirtualModule(execParams.entryFile);
    return {
      ok: true,
      durationMs: Math.max(1, Date.now() - startTimeMs),
      logs: capturedLogs,
      watches: Array.from(watchMap.values()),
      errorMessage: null,
    };
  } catch (caughtError: unknown) {
    const errText = getErrorMessage(caughtError);
    pushLog('error', [errText]);
    return {
      ok: false,
      durationMs: Math.max(1, Date.now() - startTimeMs),
      logs: capturedLogs,
      watches: Array.from(watchMap.values()),
      errorMessage: errText,
    };
  }
}
