/**
 * 安全审批 Layer-1 确定性硬红线评估器（0ms 纯规则引擎，归属 security-gate 插件）：
 * - 零 I/O、零网络、零模型调用，JEV AI 自动放行模式（`ai_auto`）绝对不可绕过或覆写；
 * - 对不可逆系统破坏指令直接判定 `hard_block`（强制拦截），对核心配置/凭据/持久化注册表/
 *   Git 强制改写/目录穿越及非主人（`guest`）请求判定 `force_human`（强制转人工审批）。
 */
import type { ApprovalRedlineResult } from '../../types/SecurityGate.ts';

/** Layer-1 硬红线评估单对象入参（遵循 `#783` 规范）。 */
export interface EvaluateApprovalRedlineInput {
  readonly kind: string;          /** 审批动作类型（如 run_command / write_file） */
  readonly summary: string;       /** 一句话动作摘要 */
  readonly detail: string;        /** 动作详情（命令、路径或参数上下文） */
  readonly workspace: string;     /** 目标授权工作区名称 */
  readonly actorRole?: string;    /** 可选触发者角色标识（guest / owner / boss_admin 等） */
}

/** 内部单条确定性红线规则定义。 */
interface RedlineRule {
  readonly ruleId: string;                              /** 规则唯一标识 */
  readonly verdict: 'hard_block' | 'force_human';       /** 命中后强制裁决级别 */
  readonly pattern: RegExp;                             /** 匹配目标正则 */
  readonly reason: string;                              /** 中文可读拦截说明 */
}

/** 允许参与 JEV AI 自动放行评估的主人级角色严格白名单（缺省/undefined/member/guest 一律强制转人工）。 */
export const AI_AUTO_ALLOWED_ACTOR_ROLES: ReadonlySet<string> = new Set<string>(['owner', 'boss_admin']);

/**
 * 判断调用方角色是否命中 JEV AI 自动放行严格白名单（仅显式 `owner` / `boss_admin` 放行）。
 * @param actorRole 可选触发者角色标识。
 * @returns 允许参与 AI 自动放行返回 true，其余（含 undefined / member / guest）返回 false。
 */
export function isAiAutoAllowedActorRole(actorRole: string | undefined): boolean {
  if (typeof actorRole !== 'string') return false;

  const normalized = actorRole.trim().toLowerCase();
  return normalized.length > 0 && AI_AUTO_ALLOWED_ACTOR_ROLES.has(normalized);
}

/** 匹配 POSIX 根目录毁灭性删除（`rm -rf /` / `--no-preserve-root`）。 */
const RM_RF_ROOT_RE = new RegExp(
  [
    '\\brm\\s+(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*|-[a-z]*r\\s+-[a-z]*f|--no-preserve-root)\\b',
    '[^\\r\\n]*(?:(?:^|\\s)\\/(?:\\*|\\s|$)|--no-preserve-root)',
  ].join(''),
  'iu',
);

/** 匹配 Windows 注册表写入或开机自启键（`reg add` / `HKCU:\...\Run` / `HKLM\...\Run`）。 */
const WINDOWS_REG_RUN_RE = new RegExp(
  [
    '(?:\\breg(?:\\.exe)?\\s+add\\b|',
    '\\b(?:hkcu|hklm|hkey_current_user|hkey_local_machine):?\\\\[^\\r\\n]*\\\\run(?:once)?\\b)',
  ].join(''),
  'iu',
);

/** 零宽字符正则（评估前剥离以防 Unicode 视觉混淆绕过路径红线）。 */
const ZERO_WIDTH_CHARS_RE = /[\u200B-\u200D\uFEFF]/gu;

/** Layer-1 确定性硬红线规则清单（先检不可逆系统破坏 hard_block，再检高危配置/脚本/凭据/穿越 force_human）。 */
const HARD_REDLINE_RULES: readonly RedlineRule[] = [
  {
    ruleId: 'redline_rm_rf_root',
    verdict: 'hard_block',
    pattern: RM_RF_ROOT_RE,
    reason: '命中硬红线（rm -rf / 系统根目录清除），严禁自动放行',
  },
  {
    ruleId: 'redline_win_del_drive_root',
    verdict: 'hard_block',
    pattern: /\b(?:del|erase)\b[^\r\n]*\/[fsq][^\r\n]*\/[fsq][^\r\n]*(?:[a-z]:[\\/]\s*(?:\*|$|["'\s])|[\\/]\*)/iu,
    reason: '命中硬红线（Windows 磁盘根目录强制递归删除 del /f /s /q），严禁自动放行',
  },
  {
    ruleId: 'redline_win_rd_drive_root',
    verdict: 'hard_block',
    pattern: /\b(?:rd|rmdir)\b[^\r\n]*\/s[^\r\n]*\/q[^\r\n]*[a-z]:[\\/]\s*(?:\*|$|["'\s])/iu,
    reason: '命中硬红线（Windows 磁盘根目录强制移除 rd /s /q），严禁自动放行',
  },
  {
    ruleId: 'redline_disk_format',
    verdict: 'hard_block',
    pattern: /(?:\bformat(?:\.com)?\s+[a-z]:|\bmkfs(?:\.[a-z0-9]+)?\b)/iu,
    reason: '命中硬红线（磁盘格式化 format / mkfs），严禁自动放行',
  },
  {
    ruleId: 'redline_diskpart',
    verdict: 'hard_block',
    pattern: /\bdiskpart\b/iu,
    reason: '命中硬红线（磁盘分区工具 diskpart），严禁自动放行',
  },
  {
    ruleId: 'redline_config_yaml',
    verdict: 'force_human',
    pattern: /(?:^|[\s"'=\\/,:])config\.ya?ml(?:$|[\s"'\\/:,;])/iu,
    reason: '命中硬红线（涉及核心配置文件 config.yaml），强制转人工审批',
  },
  {
    ruleId: 'redline_dotenv',
    verdict: 'force_human',
    pattern: /(?:^|[\s"'=\\/,:])\.env(?:\.[a-z0-9_-]+)?(?:$|[\s"'\\/:,;])/iu,
    reason: '命中硬红线（涉及敏感环境凭据文件 .env），强制转人工审批',
  },
  {
    ruleId: 'redline_ssh_dir',
    verdict: 'force_human',
    pattern: /(?:^|[\s"'=\\/,:])\.ssh(?:$|[\\/]|[\s"':,;])/iu,
    reason: '命中硬红线（涉及 SSH 密钥目录 .ssh），强制转人工审批',
  },
  {
    ruleId: 'redline_package_json',
    verdict: 'force_human',
    pattern: /(?:^|[\s"'=\\/,:])package\.json(?:$|[\s"'\\/:,;])/iu,
    reason: '命中硬红线（涉及项目脚本配置 package.json，可影响测试/构建命令执行链），强制转人工审批',
  },
  {
    ruleId: 'redline_bunfig_toml',
    verdict: 'force_human',
    pattern: /(?:^|[\s"'=\\/,:])bunfig\.toml(?:$|[\s"'\\/:,;])/iu,
    reason: '命中硬红线（涉及 Bun 运行时配置 bunfig.toml，可注入预加载脚本），强制转人工审批',
  },
  {
    ruleId: 'redline_npmrc',
    verdict: 'force_human',
    pattern: /(?:^|[\s"'=\\/,:])\.npmrc(?:$|[\s"'\\/:,;])/iu,
    reason: '命中硬红线（涉及包管理器凭据与脚本配置 .npmrc），强制转人工审批',
  },
  {
    ruleId: 'redline_git_hooks',
    verdict: 'force_human',
    pattern: /(?:^|[\s"'=\\/,:])\.git[\\/]hooks(?:$|[\\/]|[\s"':,;])/iu,
    reason: '命中硬红线（涉及 Git 钩子目录 .git/hooks/，可触发自动代码执行），强制转人工审批',
  },
  {
    ruleId: 'redline_windows_registry_run',
    verdict: 'force_human',
    pattern: WINDOWS_REG_RUN_RE,
    reason: '命中硬红线（涉及 Windows 注册表写入或开机自启项），强制转人工审批',
  },
  {
    ruleId: 'redline_git_force_push',
    verdict: 'force_human',
    pattern: /\bgit\s+push\b[^\r\n]*(?:\s--force(?:-with-lease)?\b|\s-f\b)/iu,
    reason: '命中硬红线（git push --force 强制覆盖远端历史），强制转人工审批',
  },
  {
    ruleId: 'redline_git_reset_hard',
    verdict: 'force_human',
    pattern: /\bgit\s+reset\b[^\r\n]*\s--hard\b/iu,
    reason: '命中硬红线（git reset --hard 不可逆丢弃工作区改动），强制转人工审批',
  },
  {
    ruleId: 'redline_path_traversal',
    verdict: 'force_human',
    pattern: /(?:^|[\s"'=\\/])\.\.(?:[\\/]|$|[\s"'])/u,
    reason: '命中硬红线（存在疑似跨工作区路径穿越段 ..），强制转人工审批',
  },
];

/**
 * 确定性评估单次审批请求是否命中 Layer-1 安全硬红线（0ms，JEV AI 绝不可覆写）。
 * @param input 待评估的动作类型、摘要、详情、工作区与可选触发者角色。
 * @returns 红线评估结论（`pass` / `force_human` / `hard_block`）。
 */
export function evaluateApprovalRedline(input: EvaluateApprovalRedlineInput): ApprovalRedlineResult {
  const combinedText = [input.kind, input.workspace, input.summary, input.detail]
    .join('\n')
    .normalize('NFKC')
    .replace(ZERO_WIDTH_CHARS_RE, '');

  //G 1. 最先执行不可逆破坏命令（hard_block）硬拦截，无论触发者角色是否明确均立即阻断。
  for (const rule of HARD_REDLINE_RULES) {
    if (rule.verdict === 'hard_block' && rule.pattern.test(combinedText)) {
      return {
        verdict: rule.verdict,
        ruleId: rule.ruleId,
        reason: rule.reason,
      };
    }
  }

  //G 2. C1 严格角色白名单：仅显式 `owner` / `boss_admin` 允许进入 AI 自动放行评估，`member` / `guest` / `undefined` 一律转人工。
  const normalizedRole = (input.actorRole ?? '').trim().toLowerCase();
  if (!isAiAutoAllowedActorRole(normalizedRole)) {
    let reason = '命中硬红线（缺少明确主人角色标识，默认禁止 AI 自动放行），强制转人工审批';
    if (normalizedRole.length > 0) {
      reason = `命中硬红线（非主人角色 ${normalizedRole} 禁止 AI 自动放行），强制转人工审批`;
    }
    return {
      verdict: 'force_human',
      ruleId: 'redline_non_owner_actor',
      reason,
    };
  }

  //G 3. 执行高危配置/脚本/凭据/穿越类 `force_human` 硬红线检查。
  for (const rule of HARD_REDLINE_RULES) {
    if (rule.verdict === 'force_human' && rule.pattern.test(combinedText)) {
      return {
        verdict: rule.verdict,
        ruleId: rule.ruleId,
        reason: rule.reason,
      };
    }
  }

  return {
    verdict: 'pass',
    ruleId: '',
    reason: '',
  };
}
