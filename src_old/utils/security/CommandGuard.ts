/**
 * SEC-04 项目自检命令白名单防注入与 CWD 锁死仓根模块。
 */
import * as fs from 'node:fs';
import * as errors from './Errors.ts';

/** 项目自检免审白名单（SEC-04：只允许固定只读/自检命令，严禁拼参或链路执行）。 */
export const ALLOWED_PROJECT_COMMANDS = new Set([
  'npm run lint',              /** ESLint 10 编码规则检查 */
  'npm run check:rules',       /** 全量编码规则与骨架行数校验 */
  'npm run check:skeleton',    /** 四件套纯代码体量红线校验 */
  'npm run typecheck',         /** TypeScript 严格类型检查 */
  'npm test',                  /** 全量单元测试入口 */
  'bun test',                  /** Bun 测试运行器直调 */
]);

/** 禁止的 Shell 元字符（SEC-04）。 */
const FORBIDDEN_CMD_CHARS = /[\r\n$`%;|&]/u;

/** 禁止的 cd 前缀切换（SEC-04）。 */
const FORBIDDEN_CD_PREFIX = /(?:^|\s)cd(?:\s|$)/iu;

/**
 * 校验项目自检免审命令：锁死 realpath(cwd) === realpath(repoRoot)，禁元字符与 cd 剥离。
 * @param repoRoot 源码仓根目录。
 * @param cwd 请求执行的工作目录。
 * @param rawCommand 原始命令字符串。
 * @returns 校验通过的白名单命令。
 */
export function validateProjectCheckCommand(repoRoot: string, cwd: string, rawCommand: string): string {
  //G 1. 整条原始命令含换行、$、反引号、%、分号、管道或与号一律入口硬拒。
  if (FORBIDDEN_CMD_CHARS.test(rawCommand)) {
    throw new errors.SecurityError('SEC-04', 400, '命令包含禁止的换行或 Shell 元字符（\\r/\\n/$/`/%/;/|/&）');
  }
  if (FORBIDDEN_CD_PREFIX.test(rawCommand)) {
    throw new errors.SecurityError('SEC-04', 400, '禁止包含 cd 切换目录前缀或链式剥离');
  }

  //G 2. 物理路径锁死：免审自检命令只允许在源码仓根目录本人内执行，防软链接置换 cwd。
  const realRepo = fs.realpathSync(repoRoot);
  const realCwd = fs.realpathSync(cwd);
  if (realCwd !== realRepo) {
    throw new errors.SecurityError('SEC-04', 403, '免审自检命令的 realpath(cwd) 必须严格等于源码仓根目录');
  }

  //G 3. 严格全字符串命中白名单集合，禁止拼装任何追加参数。
  const trimmed = rawCommand.trim();
  if (!ALLOWED_PROJECT_COMMANDS.has(trimmed)) {
    throw new errors.SecurityError('SEC-04', 403, `命令不在项目自检免审白名单内：${trimmed}`);
  }
  return trimmed;
}
