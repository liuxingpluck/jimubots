/**
 * JimuBots ESLint 规则集（JM001~JM005）：控制流扁平化、守卫单行风格与垂直空行节奏。
 */

/** 单行早返回守卫允许的最大字符宽度上限（超出则要求改写为带大括号的多行块）。 */
const GUARD_IF_MAX_WIDTH = 100;

/**
 * 判断一条语句是否为独立单行早返回守卫（`if (...) return ...;`）。
 * @param stmt ESTree 语句节点。
 * @returns 是独立单行早返回守卫则返回 true。
 */
function isSingleLineGuardReturn(stmt) {
  if (stmt.type !== 'IfStatement') return false;
  if (stmt.alternate !== null) return false;
  if (stmt.consequent.type !== 'ReturnStatement') return false;

  return stmt.loc.start.line === stmt.loc.end.line;
}

/**
 * 解包 export 包装节点，判断顶层语句是否为函数或类声明。
 * @param stmt Program.body 里的语句节点。
 * @returns 属于顶层函数或类声明返回 true。
 */
function isTopFunctionOrClass(stmt) {
  let target = stmt;
  //M 若为命名导出或默认导出包装节点，先解包底层声明节点再判别类型。
  if (stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportDefaultDeclaration') {
    if (stmt.declaration === null) return false;

    target = stmt.declaration;
  }
  if (target.type === 'FunctionDeclaration') return true;

  return target.type === 'ClassDeclaration';
}

/** JM001：禁止一切三元运算符（ConditionalExpression，不影响 TS 条件类型）。 */
export const jm001NoTernary = {
  meta: {
    type: 'problem',    /** 规则类别：潜在可读性与风格问题 */
    schema: [],         /** 无额外规则配置入参 */
    messages: {
      forbidden: '[JM001] 禁止使用三元运算符，请改写为清晰的 `if (...) return ...;` 或显式局部变量。',    /** 错误提示文案 */
    },
  },
  /** 创建 JM001 AST 访问器。 */
  create(context) {
    return {
      /** 拦截所有 JS/TS 运行时三元条件表达式（TS 类型层 TSConditionalType 不受影响）。 */
      ConditionalExpression(node) {
        context.report({
          node,                      /** 命中的三元表达式节点 */
          messageId: 'forbidden',    /** 违规提示模板 ID */
        });
      },
    };
  },
};

/** JM002：禁止一切 else 与 else if 分支。 */
export const jm002NoElse = {
  meta: {
    type: 'problem',    /** 规则类别：控制流结构问题 */
    schema: [],         /** 无额外规则配置入参 */
    messages: {
      forbidden: '[JM002] 禁止使用 `else` 或 `else if`，请改为卫语句早返回拍平控制流。',    /** 错误提示文案 */
    },
  },
  /** 创建 JM002 AST 访问器。 */
  create(context) {
    const sourceCode = context.sourceCode;
    return {
      /** 拦截任何带 alternate 分支的 if 语句，精确定位到 `else` 关键字。 */
      IfStatement(node) {
        if (node.alternate === null) return;

        //M 优先把波浪线标在 `else` 关键字上，便于开发者快速定位整改。
        const elseToken = sourceCode.getTokenBefore(node.alternate, (token) => token.value === 'else');
        if (elseToken !== null) {
          context.report({
            loc: elseToken.loc,        /** `else` 关键字源码位置 */
            messageId: 'forbidden',    /** 违规提示模板 ID */
          });
          return;
        }
        context.report({
          node: node.alternate,      /** 兜底定位到 alternate 分支节点 */
          messageId: 'forbidden',    /** 违规提示模板 ID */
        });
      },
    };
  },
};

/** JM003：禁止一切 switch 语句。 */
export const jm003NoSwitch = {
  meta: {
    type: 'problem',    /** 规则类别：分支结构问题 */
    schema: [],         /** 无额外规则配置入参 */
    messages: {
      forbidden: '[JM003] 禁止使用 `switch` 语句，请改用查表对象 / `Map` 分派或早返回。',    /** 错误提示文案 */
    },
  },
  /** 创建 JM003 AST 访问器。 */
  create(context) {
    return {
      /** 拦截全部 switch 分支语句，引导改用查表或卫语句。 */
      SwitchStatement(node) {
        context.report({
          node,                      /** 命中的 switch 节点 */
          messageId: 'forbidden',    /** 违规提示模板 ID */
        });
      },
    };
  },
};

/** JM004：简单单行 return 守卫必须无大括号，其余 if 与全部循环体必须带大括号。 */
export const jm004SingleLineGuardIf = {
  meta: {
    type: 'layout',     /** 规则类别：代码版式与大括号规范 */
    schema: [],         /** 无额外规则配置入参 */
    messages: {
      loopBrace: '[JM004] 循环体（for / while / do）必须使用大括号 `{ ... }` 包住。',              /** 循环缺大括号提示 */
      needBrace: '[JM004] 除单句简单 `return` 外，所有 `if` 语句体必须使用大括号 `{ ... }` 包住。',       /** if 缺大括号提示 */
      longGuardBrace: '[JM004] 多行或超过 100 字符的 `if return` 必须使用大括号 `{ ... }` 包住。',    /** 超宽守卫缺大括号提示 */
      omitGuardBrace:
        '[JM004] 单句简单早返回 `if`（≤100 字符）必须省略大括号并写成单行：`{{suggested}}`。',         /** 简单守卫多余大括号提示 */
    },
  },
  /** 创建 JM004 AST 访问器。 */
  create(context) {
    const sourceCode = context.sourceCode;

    /**
     * 校验所有循环语句体必须由 BlockStatement `{ ... }` 包裹。
     * @param node for / for-in / for-of / while / do-while 节点。
     */
    function checkLoop(node) {
      if (node.body.type !== 'BlockStatement') {
        context.report({
          node: node.body,           /** 缺失大括号的循环体语句 */
          messageId: 'loopBrace',    /** 循环缺大括号提示 */
        });
      }
    }

    return {
      ForStatement: checkLoop,        /** 校验经典 for 循环 */
      ForInStatement: checkLoop,      /** 校验 for...in 循环 */
      ForOfStatement: checkLoop,      /** 校验 for...of 循环 */
      WhileStatement: checkLoop,      /** 校验 while 循环 */
      DoWhileStatement: checkLoop,    /** 校验 do...while 循环 */
      /** 校验 if 语句体是否符合单行简单守卫省略大括号、复杂分支必带大括号规范。 */
      IfStatement(node) {
        const body = node.consequent;
        //M 已带大括号时：若仅含单行无注释简单 return 且折叠后 <=100 字符，提示收拢为单行守卫。
        if (body.type === 'BlockStatement') {
          if (node.alternate !== null || body.body.length !== 1) return;

          const only = body.body[0];
          if (only.type !== 'ReturnStatement') return;
          if (node.test.loc.start.line !== node.test.loc.end.line) return;
          if (only.loc.start.line !== only.loc.end.line) return;
          if (sourceCode.getCommentsInside(body).length > 0) return;

          const ifLine = sourceCode.lines[node.loc.start.line - 1] ?? '';
          const indentLen = ifLine.length - ifLine.trimStart().length;
          const condText = sourceCode.getText(node.test).trim();
          const retText = sourceCode.getText(only).trim();
          const suggested = `if (${condText}) ${retText}`;
          if (indentLen + suggested.length <= GUARD_IF_MAX_WIDTH) {
            context.report({
              node,                           /** 可收敛为单行的 if 节点 */
              messageId: 'omitGuardBrace',    /** 建议省略大括号提示 */
              data: { suggested },            /** 建议改写后的单行代码 */
            });
          }
          return;
        }

        //G 非 return 语句禁止省略大括号，防止悬空缩进歧义。
        if (body.type !== 'ReturnStatement') {
          context.report({
            node: body,                /** 缺失大括号的分支体 */
            messageId: 'needBrace',    /** 必带大括号提示 */
          });
          return;
        }

        //G 无大括号的 if return 若跨行或单行超 100 字符，强制补回大括号保障可读性。
        const lineText = sourceCode.lines[node.loc.start.line - 1] ?? '';
        const sameLine = node.loc.start.line === body.loc.start.line && body.loc.start.line === body.loc.end.line;
        if (!sameLine || lineText.length > GUARD_IF_MAX_WIDTH) {
          context.report({
            node,                           /** 超长或跨行的无大括号 if 节点 */
            messageId: 'longGuardBrace',    /** 超宽守卫必带大括号提示 */
          });
        }
      },
    };
  },
};

/** JM005：单行守卫组后必须空一行、顶层函数/类间留空行、禁连续 3+ 空行。 */
export const jm005BlankLineRhythm = {
  meta: {
    type: 'layout',     /** 规则类别：垂直空行节奏 */
    schema: [],         /** 无额外规则配置入参 */
    messages: {
      afterGuard: '[JM005] 独立单行守卫 `if (...) return ...;` 组后接续同级语句时必须空一行。',    /** 守卫组后缺空行 */
      topSpacing: '[JM005] 顶层函数或类声明前后必须保留清晰空行分隔。',                            /** 顶层声明缺空行 */
      tooManyBlanks: '[JM005] 检测到连续 3 个及以上空行，请收敛为 1~2 行。',                    /** 连续空行过多 */
    },
  },
  /** 创建 JM005 AST 访问器。 */
  create(context) {
    const sourceCode = context.sourceCode;

    /**
     * 检查语句序列中单行守卫组末尾与后续同级语句间是否留有空行。
     * @param statements 同级语句节点数组。
     */
    function checkStatements(statements) {
      for (let i = 0; i + 1 < statements.length; i += 1) {
        const cur = statements[i];
        const next = statements[i + 1];
        if (!isSingleLineGuardReturn(cur) || isSingleLineGuardReturn(next)) {
          continue;
        }

        const afterLine = sourceCode.lines[cur.loc.end.line];
        if (afterLine !== undefined && afterLine.trim() !== '') {
          context.report({
            node: cur,                  /** 缺少后置空行的单行守卫节点 */
            messageId: 'afterGuard',    /** 守卫后空行提示 */
          });
        }
      }
    }

    return {
      /** 检查模块顶层语句守卫间距、顶层函数/类间空行与全文件连续空行上限。 */
      Program(node) {
        checkStatements(node.body);

        //M 检查顶层函数与类声明之间的空行分隔。
        for (let i = 0; i + 1 < node.body.length; i += 1) {
          const prev = node.body[i];
          const next = node.body[i + 1];
          if (!isTopFunctionOrClass(prev) && !isTopFunctionOrClass(next)) {
            continue;
          }

          const afterLine = sourceCode.lines[prev.loc.end.line];
          if (afterLine !== undefined && afterLine.trim() !== '') {
            context.report({
              node: next,                 /** 紧贴前一条声明的顶层节点 */
              messageId: 'topSpacing',    /** 顶层间距提示 */
            });
          }
        }

        //M 检查全文件连续 3 个及以上空行。
        let blankRun = 0;
        for (let idx = 0; idx < sourceCode.lines.length; idx += 1) {
          if (sourceCode.lines[idx].trim() === '') {
            blankRun += 1;
            if (blankRun === 3) {
              context.report({
                loc: { start: { line: idx + 1, column: 0 }, end: { line: idx + 1, column: 0 } },    /** 第 3 个连续空行位置 */
                messageId: 'tooManyBlanks',                                                         /** 连续空行过多提示 */
              });
            }
            continue;
          }
          blankRun = 0;
        }
      },
      /** 检查任意代码块内部的单行守卫组后置空行。 */
      BlockStatement(node) {
        checkStatements(node.body);
      },
    };
  },
};
