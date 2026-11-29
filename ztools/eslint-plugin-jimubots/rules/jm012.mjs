/**
 * JimuBots ESLint 规则（JM012）：
 * 强制 src/ 下所有函数声明、类方法（含 public/protected/private 与 constructor）及顶层导出函数变量
 * 必须在紧邻上方附带有效 JSDoc 块注释，确保 VSCode 鼠标悬停任意调用点都有中文说明。
 */
import * as path from 'node:path';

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
 * 判断注释节点是否为非空 JSDoc 注释块。
 * @param comment ESTree 注释节点。
 * @returns 符合非空 JSDoc 注释格式返回 true。
 */
function isValidJsDocComment(comment) {
  if (comment.type !== 'Block') return false;
  if (!comment.value.startsWith('*')) return false;

  const body = comment.value.replace(/\*/gu, '').trim();
  return body.length > 0;
}

/**
 * 提取函数、类方法或导出变量的可读名称，用于错误提示定位。
 * @param node 函数/方法/变量声明 AST 节点。
 * @param sourceCode ESLint SourceCode 实例。
 * @returns 可读标识符名称。
 */
function getCallableName(node, sourceCode) {
  if (node.type === 'FunctionDeclaration') {
    if (node.id !== null && node.id !== undefined) return node.id.name;

    return '(anonymous)';
  }
  if (node.type === 'MethodDefinition') {
    if (node.kind === 'constructor') return 'constructor';
    if (node.key.type === 'Identifier') return node.key.name;
    if (node.key.type === 'Literal') return String(node.key.value);

    return sourceCode.getText(node.key);
  }
  if (node.type === 'VariableDeclaration') {
    for (const decl of node.declarations) {
      const isFn = decl.init?.type === 'ArrowFunctionExpression' || decl.init?.type === 'FunctionExpression';
      if (isFn && decl.id.type === 'Identifier') return decl.id.name;
    }
  }
  return '(anonymous)';
}

/**
 * 解析顶层导出函数声明实际挂载 JSDoc 注释的宿主节点（export 关键字外层）。
 * @param node FunctionDeclaration 节点。
 * @returns ExportNamedDeclaration / ExportDefaultDeclaration 或原节点。
 */
function getFunctionCommentHost(node) {
  const parent = node.parent;
  if (parent !== null && parent !== undefined) {
    if (parent.type === 'ExportNamedDeclaration' || parent.type === 'ExportDefaultDeclaration') {
      return parent;
    }
  }
  return node;
}

/** JM012：src/ 下所有函数、类方法（含 private 与 constructor）及顶层导出函数必须带 JSDoc 注释。 */
export const jm012RequireFunctionJsdoc = {
  meta: {
    type: 'suggestion',    /** 规则类别：悬停可读性与 JSDoc 覆盖建议 */
    schema: [],            /** 无额外规则配置入参 */
    messages: {
      missingJsdoc:
        '[JM012] 函数或类方法 `{{name}}` 缺少紧邻上方的 `/** ... */` JSDoc 注释（鼠标悬停需依赖 JSDoc）。',    /** 缺少 JSDoc */
      needJsdocFormat:
        '[JM012] 函数或类方法 `{{name}}` 上方检测到普通注释，请改用 `/** ... */` JSDoc 以生效悬停提示。',       /** 需升级为 JSDoc */
    },
  },
  /** 创建 JM012 AST 访问器。 */
  create(context) {
    const relFile = getRelPath(context.cwd, context.filename);
    //G 仅约束 src/ 下源码 TypeScript 文件。
    if (!relFile.startsWith('src/') || !relFile.endsWith('.ts')) return {};

    const sourceCode = context.sourceCode;

    /**
     * 检查目标可调用声明紧邻上一行是否附带合法 `/** ... *\/` JSDoc 块注释。
     * @param hostNode 实际挂载注释的外层宿主节点（可能为 export 包装节点）。
     * @param reportNode 报错波浪线高亮的目标声明节点。
     * @param callableName 用于错误文案的可读函数或方法名称。
     */
    function verifyJsdocAbove(hostNode, reportNode, callableName) {
      const beforeComments = sourceCode.getCommentsBefore(hostNode);
      if (beforeComments.length === 0) {
        context.report({
          node: reportNode,                /** 缺失 JSDoc 的函数/方法节点 */
          messageId: 'missingJsdoc',       /** 缺失 JSDoc 提示 */
          data: { name: callableName },    /** 缺失注释的标识符名称 */
        });
        return;
      }

      const lastComment = beforeComments[beforeComments.length - 1];
      //G 注释结束行必须紧邻声明首行上方（不允许中间夹杂无关空行脱节）。
      if (lastComment.loc.end.line !== hostNode.loc.start.line - 1) {
        context.report({
          node: reportNode,                /** 上方注释未紧邻的函数/方法节点 */
          messageId: 'missingJsdoc',       /** 缺失 JSDoc 提示 */
          data: { name: callableName },    /** 缺失注释的标识符名称 */
        });
        return;
      }
      if (!isValidJsDocComment(lastComment)) {
        context.report({
          node: reportNode,                /** 误用普通注释的函数/方法节点 */
          messageId: 'needJsdocFormat',    /** 要求改为 JSDoc 格式提示 */
          data: { name: callableName },    /** 对应标识符名称 */
        });
      }
    }

    return {
      /** 校验所有具名或导出的函数声明。 */
      FunctionDeclaration(node) {
        const hostNode = getFunctionCommentHost(node);
        verifyJsdocAbove(hostNode, node, getCallableName(node, sourceCode));
      },
      /** 校验所有类方法（含 constructor、public、protected 与 private）。 */
      MethodDefinition(node) {
        verifyJsdocAbove(node, node, getCallableName(node, sourceCode));
      },
      /** 校验顶层导出的函数表达式或箭头函数变量声明。 */
      VariableDeclaration(node) {
        const parent = node.parent;
        if (parent?.type !== 'ExportNamedDeclaration' || parent.parent?.type !== 'Program') return;

        const hasFnInit = node.declarations.some(
          (decl) => decl.init?.type === 'ArrowFunctionExpression' || decl.init?.type === 'FunctionExpression',
        );
        if (!hasFnInit) return;

        verifyJsdocAbove(parent, node, getCallableName(node, sourceCode));
      },
    };
  },
};
