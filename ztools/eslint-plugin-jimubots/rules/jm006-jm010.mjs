/**
 * JimuBots ESLint 规则集（JM006~JM010）：导入规范、零绝对路径、命名、行宽可读性与骨架边界。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';

/** 源码字符串字面量禁止命中的绝对路径特征。 */
const ABS_PATH_PATTERNS = [
  /(?<![A-Za-z0-9])[A-Za-z]:[\\/]/u,                      /** Windows 盘符绝对路径（如 C:\ 或 F:/） */
  /(?<![\w.])\/(?:home|Users|root)\//u,                   /** Linux/macOS 用户家目录或 root 绝对路径 */
  /\\\\(?:192\.168|\d{1,3}\.\d{1,3}\.\d{1,3})\./u,        /** 局域网 UNC 共享路径前缀 */
];

/** 禁止使用的 xxxOf 风格取值函数命名正则（统一规范为 getXxx）。 */
const OF_SUFFIX_NAME = /^[a-z][A-Za-z0-9]*Of$/u;

/** 允许的本地相对导入显式文件扩展名。 */
const ALLOWED_REL_EXT = /\.(?:ts|mjs)$/u;

/** src/ 混合 TS+JS 架构允许的本地相对导入显式文件扩展名。 */
const ALLOWED_SRC_REL_EXT = /\.(?:ts|js|mjs)$/u;

/** 单行最大允许字符宽度上限。 */
const LINE_MAX_WIDTH = 120;

/** 主线四件套骨架模块基路径清单（去注释纯代码合计受 600 行预算约束，优先匹配 .ts 或 .js）。 */
const SKELETON_CORE_BASES = [
  'src/Main',         /** 主进程与 Cordis 应用总装入口 */
  'src/Resources',    /** 全局配置与授权工作区资源服务 */
  'src/Sessions',     /** 会话状态机与模型推理主循环 */
  'src/Tools',        /** 统一工具注册中心与执行关口 */
];

/** 主线四件套去注释纯代码总行数硬上限。 */
const SKELETON_LINE_BUDGET = 600;

/** 阻断直接 await 扫描的内层函数或类边界 AST 节点类型集合。 */
const FN_BOUNDARY_TYPES = new Set([
  'ArrowFunctionExpression',    /** 箭头函数表达式边界 */
  'FunctionExpression',         /** 匿名或具名函数表达式边界 */
  'FunctionDeclaration',        /** 嵌套函数声明边界 */
  'ClassExpression',            /** 类表达式边界 */
  'ClassDeclaration',           /** 嵌套类声明边界 */
]);

/**
 * 将磁盘路径转换为相对仓库根目录的正斜杠路径。
 * @param cwd 仓库根目录。
 * @param filename ESLint 传入的文件路径。
 * @returns 归一化相对路径。
 */
function getRelPath(cwd, filename) {
  if (!path.isAbsolute(filename)) return filename.split(path.sep).join('/');

  return path.relative(cwd, filename).split(path.sep).join('/');
}

/**
 * 统计源码文本的有效行数（去掉末尾换行留下的空尾行）。
 * @param text 源码全文。
 * @returns 总行数。
 */
export function countSourceLines(text) {
  const lines = text.split(/\r?\n/u);
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines.length;
}

/**
 * 收集 TypeScript AST 中所有真实注释区间（天然免疫字符串、模板字符串与正则字面量中的斜杠/星号）。
 * @param node 当前 TS AST 节点。
 * @param sourceFile TS SourceFile 根节点。
 * @param text 源码全文。
 * @param seen 已收录区间去重集合。
 * @param ranges 收集结果数组。
 */
function collectCommentRanges(node, sourceFile, text, seen, ranges) {
  //M 提取节点前导注释区间并通过 pos:end 去重，避免相邻节点重复采集。
  const leading = ts.getLeadingCommentRanges(text, node.pos);
  if (leading !== undefined) {
    for (const item of leading) {
      const key = `${String(item.pos)}:${String(item.end)}`;
      if (!seen.has(key)) {
        seen.add(key);
        ranges.push([item.pos, item.end]);
      }
    }
  }

  //M 提取节点尾随注释区间（如成员行尾 JSDoc）。
  const trailing = ts.getTrailingCommentRanges(text, node.end);
  if (trailing !== undefined) {
    for (const item of trailing) {
      const key = `${String(item.pos)}:${String(item.end)}`;
      if (!seen.has(key)) {
        seen.add(key);
        ranges.push([item.pos, item.end]);
      }
    }
  }

  for (const child of node.getChildren(sourceFile)) {
    collectCommentRanges(child, sourceFile, text, seen, ranges);
  }
}

/**
 * 剥离全部注释（//、/* *\/、/** *\/）与空行后，统计纯代码行数。
 * @param text 源码全文。
 * @returns 去除注释与空行后的纯代码行数。
 */
export function countPureCodeLines(text) {
  if (text.trim().length === 0) return 0;

  //M 借助 TypeScript 词法/语法树提取真实注释区间，再将注释字符原地替换为空格保留原行号分布。
  const sourceFile = ts.createSourceFile('skeleton.ts', text, ts.ScriptTarget.Latest, true);
  const ranges = [];
  collectCommentRanges(sourceFile, sourceFile, text, new Set(), ranges);
  ranges.sort((a, b) => a[0] - b[0]);

  let stripped = '';
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start < cursor) {
      continue;
    }
    stripped += text.slice(cursor, start);
    stripped += text.slice(start, end).replace(/[^\r\n]/gu, ' ');
    cursor = end;
  }
  stripped += text.slice(cursor);

  let pureCount = 0;
  for (const line of stripped.split(/\r?\n/u)) {
    if (line.trim().length > 0) {
      pureCount += 1;
    }
  }
  return pureCount;
}

/**
 * 在表达式 AST 子树中递归查找直接求值的 await 节点，遇到内层函数或类边界即停止。
 * @param node ESTree 节点。
 * @param visitorKeys ESLint SourceCode.visitorKeys 映射。
 * @returns 找到的第一个直接 AwaitExpression 节点，否则返回 undefined。
 */
function findDirectAwait(node, visitorKeys) {
  if (node === null || node === undefined || typeof node !== 'object') return undefined;
  if (node.type === 'AwaitExpression') return node;
  //G 遇到内层回调/函数/类边界即停止递归，放行回调体内部的异步等待。
  if (FN_BOUNDARY_TYPES.has(node.type)) return undefined;

  const keys = visitorKeys[node.type] ?? [];
  for (const key of keys) {
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        const hit = findDirectAwait(item, visitorKeys);
        if (hit !== undefined) return hit;
      }
      continue;
    }
    const hit = findDirectAwait(child, visitorKeys);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** JM006：运行时导入必须用 import * as，纯类型用 import type，本地相对导入带 .ts/.mjs 扩展名。 */
export const jm006NamespaceImportAndExt = {
  meta: {
    type: 'problem',    /** 规则类别：模块导入规范问题 */
    schema: [],         /** 无额外规则配置入参 */
    messages: {
      missingExt: '[JM006] 本地相对导入 `{{specifier}}` 必须显式写明 `.ts` 或 `.mjs` 扩展名。',  /** 相对路径缺后缀 */
      missingExtSrc:
        '[JM006] src/ 下本地相对导入 `{{specifier}}` 必须显式写明 `.ts`、`.js` 或 `.mjs` 扩展名。',  /** src 缺后缀 */
      noDefault:
        '[JM006] 运行时导入禁止默认导入，请改用命名空间导入（`import * as alias from "..."`）。',     /** 禁止默认导入 */
      needNamespace:
        '[JM006] 运行时跨模块/Node 导入必须用 `import * as alias`，纯类型请改用 `import type`。',    /** 禁止运行时具名导入 */
    },
  },
  /** 创建 JM006 AST 访问器。 */
  create(context) {
    const relFile = getRelPath(context.cwd, context.filename);
    const isSrcDir = relFile.startsWith('src/');

    /**
     * 校验相对模块路径是否显式携带合法扩展名后缀。
     * @param sourceNode 导入或导出声明的 source 节点。
     */
    function checkExt(sourceNode) {
      if (sourceNode === null || sourceNode === undefined) return;
      if (typeof sourceNode.value !== 'string') return;

      const specifier = sourceNode.value;
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) return;

      let pattern = ALLOWED_REL_EXT;
      let messageId = 'missingExt';
      if (isSrcDir) {
        pattern = ALLOWED_SRC_REL_EXT;
        messageId = 'missingExtSrc';
      }
      if (!pattern.test(specifier)) {
        context.report({
          node: sourceNode,      /** 缺少扩展名的导入路径节点 */
          messageId,             /** 缺失后缀提示 */
          data: { specifier },   /** 原始导入路径文本 */
        });
      }
    }

    return {
      /** 校验 import 声明的路径扩展名与命名空间导入格式（放行纯类型 import type）。 */
      ImportDeclaration(node) {
        checkExt(node.source);
        if (node.importKind === 'type') return;

        for (const spec of node.specifiers) {
          if (spec.type === 'ImportDefaultSpecifier') {
            context.report({
              node: spec,                /** 违规的默认导入标识符 */
              messageId: 'noDefault',    /** 禁止默认导入提示 */
            });
          }
          if (spec.type === 'ImportSpecifier') {
            context.report({
              node: spec,                    /** 违规的运行时具名导入 */
              messageId: 'needNamespace',    /** 强制命名空间导入提示 */
            });
          }
        }
      },
      /** 校验具名重导出语句的相对路径后缀。 */
      ExportNamedDeclaration(node) {
        checkExt(node.source);
      },
      /** 校验通配重导出语句的相对路径后缀。 */
      ExportAllDeclaration(node) {
        checkExt(node.source);
      },
    };
  },
};

/** JM007：源码字符串或模板字面量严禁硬编码机器绝对路径。 */
export const jm007NoAbsPath = {
  meta: {
    type: 'problem',    /** 规则类别：可移植性与路径安全问题 */
    schema: [],         /** 无额外规则配置入参 */
    messages: {
      forbidden: '[JM007] 源码字面量检测到硬编码机器绝对路径，请改用配置或相对仓库根的路径推导。',  /** 硬编码绝对路径提示 */
    },
  },
  /** 创建 JM007 AST 访问器。 */
  create(context) {
    /**
     * 检查字符串文本是否匹配盘符、家目录或 UNC 机器绝对路径特征。
     * @param node 字面量或模板文本节点。
     * @param text 待检测字符串内容。
     */
    function inspectText(node, text) {
      if (typeof text !== 'string') return;

      for (const pattern of ABS_PATH_PATTERNS) {
        if (pattern.test(text)) {
          context.report({
            node,                      /** 含硬编码路径的字面量节点 */
            messageId: 'forbidden',    /** 违规提示模板 ID */
          });
          return;
        }
      }
    }

    return {
      /** 校验普通字符串字面量。 */
      Literal(node) {
        if (typeof node.value === 'string') {
          inspectText(node, node.value);
        }
      },
      /** 校验模板字符串静态文本段。 */
      TemplateElement(node) {
        const text = node.value.cooked ?? node.value.raw;
        inspectText(node, text);
      },
    };
  },
};

/** JM008：禁止声明 xxxOf 风格取值函数，统一引导使用 getXxx。 */
export const jm008NamingGetPrefix = {
  meta: {
    type: 'suggestion',    /** 规则类别：命名一致性建议 */
    schema: [],            /** 无额外规则配置入参 */
    messages: {
      useGetPrefix: '[JM008] 禁止声明 `{{actual}}` 风格的 xxxOf 函数，请统一改为 `{{suggested}}`。',  /** 改用 getXxx 提示 */
    },
  },
  /** 创建 JM008 AST 访问器。 */
  create(context) {
    /**
     * 检查函数或方法标识符是否违规使用 `xxxOf` 后缀并推算 `getXxx` 替换名。
     * @param idNode 标识符 AST 节点。
     */
    function checkId(idNode) {
      if (idNode === null || idNode === undefined || idNode.type !== 'Identifier') return;

      const name = idNode.name;
      //G 放行 JS 原型标准方法 `valueOf`，其余 xxxOf 一律拦截。
      if (name === 'valueOf' || !OF_SUFFIX_NAME.test(name)) return;

      const stem = name.slice(0, -2);
      const suggested = 'get' + stem[0].toUpperCase() + stem.slice(1);
      context.report({
        node: idNode,                         /** 违规的函数/方法名节点 */
        messageId: 'useGetPrefix',            /** 命名规范提示模板 */
        data: { actual: name, suggested },    /** 实际名称与建议 getXxx 名称 */
      });
    }

    return {
      /** 校验具名函数声明。 */
      FunctionDeclaration(node) {
        checkId(node.id);
      },
      /** 校验非计算属性名类方法。 */
      MethodDefinition(node) {
        if (!node.computed) {
          checkId(node.key);
        }
      },
      /** 校验赋值给变量的函数表达式或箭头函数。 */
      VariableDeclarator(node) {
        if (node.init === null) return;

        const isFn = node.init.type === 'ArrowFunctionExpression' || node.init.type === 'FunctionExpression';
        if (isFn) {
          checkId(node.id);
        }
      },
    };
  },
};

/** JM009：单行不超过 120 字符，函数调用参数内禁止直接嵌套 await 表达式。 */
export const jm009LineWidthAndReadability = {
  meta: {
    type: 'problem',    /** 规则类别：代码行宽与可读性问题 */
    schema: [],         /** 无额外规则配置入参 */
    messages: {
      tooLong: '[JM009] 单行长度达到 {{length}} 字符，超过 120 字符上限，请拆行或提炼具名变量。',    /** 超出 120 字符提示 */
      nestedAwait: '[JM009] 函数调用参数内禁止直接嵌套 `await`，请先提炼为具名局部变量。',          /** 参内嵌套 await 提示 */
    },
  },
  /** 创建 JM009 AST 访问器。 */
  create(context) {
    const sourceCode = context.sourceCode;

    /**
     * 检查函数或构造函数调用实参中是否直接嵌套 await 表达式。
     * @param node CallExpression 或 NewExpression 节点。
     */
    function checkArgs(node) {
      for (const arg of node.arguments) {
        const hit = findDirectAwait(arg, sourceCode.visitorKeys);
        if (hit !== undefined) {
          context.report({
            node: hit,                   /** 调用参数内嵌套的 await 节点 */
            messageId: 'nestedAwait',    /** 参内 await 违规提示 */
          });
        }
      }
    }

    return {
      /** 逐行检查源码行宽不得超过 120 个字符。 */
      Program() {
        for (let idx = 0; idx < sourceCode.lines.length; idx += 1) {
          const line = sourceCode.lines[idx];
          if (line.length > LINE_MAX_WIDTH) {
            context.report({
              loc: {
                start: { line: idx + 1, column: LINE_MAX_WIDTH },    /** 超过 120 字符起点 */
                end: { line: idx + 1, column: line.length },         /** 行尾终点 */
              },
              messageId: 'tooLong',                                /** 超宽行提示 */
              data: { length: String(line.length) },               /** 实际字符长度 */
            });
          }
        }
      },
      CallExpression: checkArgs,    /** 校验普通函数/方法调用实参 */
      NewExpression: checkArgs,     /** 校验构造函数调用实参 */
    };
  },
};

/** JM010：骨架非 plugins 模块严禁反向导入 plugins，且主线 4 文件合计 ≤ 600 行。 */
export const jm010SkeletonBoundary = {
  meta: {
    type: 'problem',    /** 规则类别：架构依赖边界与体量红线 */
    schema: [
      {
        type: 'object',                         /** 规则配置对象格式 */
        properties: {
          checkBudget: { type: 'boolean' },           /** 是否校验四件套纯代码行数预算 */
          budget: { type: 'integer', minimum: 1 },    /** 允许的四件套最大纯代码行数 */
        },
        additionalProperties: false,            /** 禁止传入未声明配置项 */
      },
    ],
    messages: {
      reverseImport:
        '[JM010] 骨架模块 `{{file}}` 严禁反向导入插件 `{{target}}`（仅允许 Main.ts 装配 plugins/Index.ts）。',         /** 反向依赖报错 */
      overBudget:
        '[JM010] 主线骨架 4 文件去注释纯代码合计 {{total}} 行，超过 {{budget}} 行体量红线，请将细节下沉至插件或 utils。',  /** 超预算报错 */
    },
  },
  /** 创建 JM010 AST 访问器。 */
  create(context) {
    const relFile = getRelPath(context.cwd, context.filename);
    const opts = context.options[0] ?? {};
    const shouldCheckBudget = opts.checkBudget !== false;
    const budget = opts.budget ?? SKELETON_LINE_BUDGET;

    /**
     * 校验 src/ 下非 plugins 模块是否反向导入 `src/plugins/*`（仅允许 `src/Main.ts` 装配 `src/plugins/Index.ts`）。
     * @param sourceNode 模块路径字面量节点。
     */
    function checkSpecifier(sourceNode) {
      if (sourceNode === null || sourceNode === undefined) return;
      if (typeof sourceNode.value !== 'string') return;
      if (!relFile.startsWith('src/') || relFile.startsWith('src/plugins/')) return;
      if (relFile === 'src/Check_App.ts') return;

      const specifier = sourceNode.value;
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) return;

      const targetRel = path.posix.normalize(path.posix.join(path.posix.dirname(relFile), specifier));
      if (!targetRel.startsWith('src/plugins/')) return;
      //M 仅放行主装配入口 Main.ts / Main.js 引用插件总表 plugins/Index.ts / Index.js，其余一律阻断。
      if (relFile === 'src/Main.ts' && targetRel === 'src/plugins/Index.ts') return;
      if (relFile === 'src/Main.js' && targetRel === 'src/plugins/Index.js') return;

      context.report({
        node: sourceNode,                              /** 越界的插件导入路径节点 */
        messageId: 'reverseImport',                    /** 反向依赖违规提示 */
        data: { file: relFile, target: targetRel },    /** 当前骨架文件与违规目标路径 */
      });
    }

    return {
      /** 校验静态 import 依赖方向。 */
      ImportDeclaration(node) {
        checkSpecifier(node.source);
      },
      /** 校验具名重导出依赖方向。 */
      ExportNamedDeclaration(node) {
        checkSpecifier(node.source);
      },
      /** 校验通配重导出依赖方向。 */
      ExportAllDeclaration(node) {
        checkSpecifier(node.source);
      },
      /** 校验动态 `import(...)` 依赖方向。 */
      ImportExpression(node) {
        if (node.source.type === 'Literal') {
          checkSpecifier(node.source);
        }
      },
      /** 在检查 src/Main.ts 或 src/Main.js 时顺带汇总四件套去注释纯代码总行数预算。 */
      Program(node) {
        if (!shouldCheckBudget || (relFile !== 'src/Main.ts' && relFile !== 'src/Main.js')) return;

        let total = countPureCodeLines(context.sourceCode.text);
        for (const coreBase of SKELETON_CORE_BASES) {
          if (coreBase === 'src/Main') {
            continue;
          }

          const absTs = path.resolve(context.cwd, `${coreBase}.ts`);
          const absJs = path.resolve(context.cwd, `${coreBase}.js`);
          let targetAbs = absJs;
          if (fs.existsSync(absTs)) {
            targetAbs = absTs;
          }
          if (fs.existsSync(targetAbs)) {
            total += countPureCodeLines(fs.readFileSync(targetAbs, 'utf8'));
          }
        }
        if (total > budget) {
          context.report({
            node,                                                      /** Main Program 根节点 */
            messageId: 'overBudget',                                   /** 超出体量红线提示 */
            data: { total: String(total), budget: String(budget) },    /** 实际纯代码行数与预算上限 */
          });
        }
      },
    };
  },
};
