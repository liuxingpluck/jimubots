/**
 * JimuBots ESLint 规则（JM011）：
 * 1. 要求 src/ 下接口与类型成员在同行末尾附带 JSDoc 行尾注释；
 * 2. 要求 src/ 下连续 2 行及以上行尾注释保持纵向列对齐并留足呼吸空格（支持 --fix 自动对齐）。
 */
import * as path from 'node:path';

/** 签名行尾列宽超过该阈值时，允许将 JSDoc 注释放到紧邻上一行以避免突破 120 字符红线。 */
const LONG_SIGNATURE_COL_THRESHOLD = 95;

/** 单行代码允许的最大字符宽度上限。 */
const LINE_MAX_WIDTH = 120;

/** 连续行尾注释优先使用的呼吸空格间隔数（最长代码末尾 +4）。 */
const PREFERRED_COMMENT_GAP = 4;

/** 优先 +4 导致整行超 120 字符时的最小回退呼吸空格间隔数。 */
const MIN_COMMENT_GAP = 2;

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
 * 判断 AST 容器是否属于需要强制行尾注释的接口体或对象类型字面量。
 * @param container 父级 AST 容器节点。
 * @returns 命中 TSInterfaceBody、多行 TSTypeLiteral 或 type 别名直属对象类型时返回 true。
 */
function isApplicableContainer(container) {
  if (container === null || container === undefined) return false;
  if (container.type === 'TSInterfaceBody') return true;
  if (container.type !== 'TSTypeLiteral') return false;
  if (container.loc.start.line !== container.loc.end.line) return true;

  return container.parent?.type === 'TSTypeAliasDeclaration';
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
 * 检查签名结束行同行末尾是否紧邻合法的 JSDoc 行尾注释。
 * @param node TSPropertySignature 或 TSMethodSignature 节点。
 * @param sourceCode ESLint SourceCode 实例。
 * @returns 存在同行末尾 JSDoc 注释返回 true。
 */
function hasTrailingJsDoc(node, sourceCode) {
  const endLine = node.loc.end.line;
  const afterComments = sourceCode.getCommentsAfter(node);
  for (const comment of afterComments) {
    if (comment.loc.start.line !== endLine || comment.loc.end.line !== endLine) {
      break;
    }

    const between = sourceCode.text.slice(node.range[1], comment.range[0]);
    if (!/^[;,\s]*$/u.test(between)) {
      break;
    }
    if (isValidJsDocComment(comment)) return true;
  }
  return false;
}

/**
 * 检查签名紧邻上一行是否带有合法的 JSDoc 注释（仅用于超长签名防 JM009 冲突豁免）。
 * @param node TSPropertySignature 或 TSMethodSignature 节点。
 * @param sourceCode ESLint SourceCode 实例。
 * @returns 紧邻上一行存在合法 JSDoc 注释返回 true。
 */
function hasPrecedingJsDoc(node, sourceCode) {
  const beforeComments = sourceCode.getCommentsBefore(node);
  if (beforeComments.length === 0) return false;

  const lastComment = beforeComments[beforeComments.length - 1];
  if (lastComment.loc.end.line !== node.loc.start.line - 1) return false;

  return isValidJsDocComment(lastComment);
}

/**
 * 收集全文件中「代码 + 同行行尾注释」的连续同缩进分组（每组至少 2 行）。
 * @param sourceCode ESLint SourceCode 实例。
 * @returns 连续行尾注释条目分组列表。
 */
function collectTrailingCommentGroups(sourceCode) {
  const lineEntries = [];
  const seenLines = new Set();

  //M 遍历全文件单行注释，仅提取「左侧有代码、右侧无残留代码」的行尾注释条目。
  for (const comment of sourceCode.getAllComments()) {
    if (comment.loc.start.line !== comment.loc.end.line) {
      continue;
    }
    const lineNum = comment.loc.start.line;
    if (seenLines.has(lineNum)) {
      continue;
    }
    const lineText = sourceCode.lines[lineNum - 1] ?? '';
    const codeBefore = lineText.slice(0, comment.loc.start.column);
    const afterComment = lineText.slice(comment.loc.end.column);
    if (codeBefore.trim().length === 0 || afterComment.trim().length > 0) {
      continue;
    }

    seenLines.add(lineNum);
    lineEntries.push({
      lineNum,                                                          /** 所在源码行号（1 基） */
      indent: lineText.length - lineText.trimStart().length,            /** 该行前导缩进空格数 */
      codeEndCol: codeBefore.trimEnd().length,                          /** 注释前有效代码末尾列位置 */
      commentStartCol: comment.loc.start.column,                        /** 注释起始列位置（0 基） */
      commentEndCol: comment.loc.end.column,                            /** 注释结束列位置（0 基） */
      commentLen: comment.loc.end.column - comment.loc.start.column,    /** 注释自身字符长度 */
    });
  }

  lineEntries.sort((a, b) => a.lineNum - b.lineNum);

  //M 将行号连续且缩进相同的条目归并成一组（单行孤立注释不要求对齐）。
  const groups = [];
  let currentGroup = [];
  for (const entry of lineEntries) {
    const prev = currentGroup[currentGroup.length - 1];
    if (prev !== undefined && entry.lineNum === prev.lineNum + 1 && entry.indent === prev.indent) {
      currentGroup.push(entry);
      continue;
    }
    if (currentGroup.length >= 2) {
      groups.push(currentGroup);
    }
    currentGroup = [entry];
  }
  if (currentGroup.length >= 2) {
    groups.push(currentGroup);
  }
  return groups;
}

/**
 * 校验单组连续行尾注释的纵向列对齐与间隔呼吸空格，未对齐时报告并附带自动修复。
 * @param group 同缩进的连续行尾注释条目数组。
 * @param context ESLint 规则上下文。
 * @param sourceCode ESLint SourceCode 实例。
 */
function checkTrailingCommentGroup(group, context, sourceCode) {
  let maxCodeEndCol = 0;
  let maxCommentLen = 0;
  for (const entry of group) {
    if (entry.codeEndCol > maxCodeEndCol) {
      maxCodeEndCol = entry.codeEndCol;
    }
    if (entry.commentLen > maxCommentLen) {
      maxCommentLen = entry.commentLen;
    }
  }

  //M 优先采用最长代码末尾 +4 呼吸空格；若叠加该组最长注释超过 120 字符则自动降为 +2（防 JM009 冲突）。
  let targetCol = maxCodeEndCol + PREFERRED_COMMENT_GAP;
  if (targetCol + maxCommentLen > LINE_MAX_WIDTH) {
    targetCol = maxCodeEndCol + MIN_COMMENT_GAP;
  }

  //M 若整组已纵列对齐且满足最小呼吸间隔与 120 字符线宽上限，则直接放行。
  const firstCol = group[0].commentStartCol;
  const allSameCol = group.every((entry) => entry.commentStartCol === firstCol);
  const fitsLineLimit = firstCol + maxCommentLen <= LINE_MAX_WIDTH || firstCol === targetCol;
  if (allSameCol && firstCol >= targetCol && fitsLineLimit) return;

  for (const entry of group) {
    if (entry.commentStartCol === targetCol) {
      continue;
    }

    const gapStart = sourceCode.getIndexFromLoc({ line: entry.lineNum, column: entry.codeEndCol });
    const gapEnd = sourceCode.getIndexFromLoc({ line: entry.lineNum, column: entry.commentStartCol });
    const spaces = ' '.repeat(targetCol - entry.codeEndCol);
    context.report({
      loc: {
        start: { line: entry.lineNum, column: entry.commentStartCol },    /** 未对齐注释起点 */
        end: { line: entry.lineNum, column: entry.commentEndCol },        /** 未对齐注释终点 */
      },
      messageId: 'misalignedTrailingComment',                           /** 纵列未对齐提示 */
      data: {
        actualCol: String(entry.commentStartCol + 1),                   /** 实际起始列号（1 基） */
        targetCol: String(targetCol + 1),                               /** 期望对齐列号（1 基） */
      },
      /** 自动替换代码末尾与注释间的空白为对齐所需空格。 */
      fix(fixer) {
        return fixer.replaceTextRange([gapStart, gapEnd], spaces);
      },
    });
  }
}

/** JM011：src/ 下接口与类型对象成员必须附带行尾 JSDoc 注释，且连续行尾注释须纵列对齐。 */
export const jm011MemberTrailingComment = {
  meta: {
    type: 'layout',           /** 规则类别：注释版式与列对齐 */
    fixable: 'whitespace',    /** 支持 --fix 自动修复空白间距 */
    schema: [],               /** 无额外规则配置入参 */
    messages: {
      missingTrailingComment:
        '[JM011] 接口/类型成员请在同行末尾加 /** 中文说明 */ 注释（如 prop: string;  /** 说明 */）。',         /** 缺少成员注释 */
      misalignedTrailingComment:
        '[JM011] 连续行尾注释未纵向对齐（第 {{actualCol}} 列 -> 第 {{targetCol}} 列，可运行 npm run lint:fix）。',  /** 未纵列对齐 */
    },
  },
  /** 创建 JM011 AST 访问器。 */
  create(context) {
    const relFile = getRelPath(context.cwd, context.filename);
    //G 仅约束 src/ 下源码 TypeScript 文件，避免干扰构建脚本、网页前端与单测夹具。
    if (!relFile.startsWith('src/') || !relFile.endsWith('.ts')) return {};

    const sourceCode = context.sourceCode;

    /**
     * 校验接口/类型对象成员是否附带同行末尾 JSDoc 注释（超长签名放行紧邻上一行 JSDoc）。
     * @param node TSPropertySignature 或 TSMethodSignature 节点。
     */
    function checkMember(node) {
      if (!isApplicableContainer(node.parent)) return;
      if (hasTrailingJsDoc(node, sourceCode)) return;

      //G 签名结束行本身已占 >=95 字符时，允许紧邻上一行 JSDoc 注释，避免与 JM009（120 字符）死锁。
      if (node.loc.end.column >= LONG_SIGNATURE_COL_THRESHOLD && hasPrecedingJsDoc(node, sourceCode)) {
        return;
      }

      context.report({
        node,                                   /** 缺失行尾 JSDoc 注释的成员节点 */
        messageId: 'missingTrailingComment',    /** 缺少成员注释提示 */
      });
    }

    return {
      TSPropertySignature: checkMember,    /** 校验接口/类型属性成员 */
      TSMethodSignature: checkMember,      /** 校验接口/类型方法签名成员 */
      /** 文件扫描结束时集中检查并修复全部连续行尾注释纵列对齐。 */
      'Program:exit'() {
        const groups = collectTrailingCommentGroups(sourceCode);
        for (const group of groups) {
          checkTrailingCommentGroup(group, context, sourceCode);
        }
      },
    };
  },
};
