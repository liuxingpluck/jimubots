/**
 * 受控子进程白名单环境变量构造工具（共享无状态工具层 `src/utils/`，P0-b 安全防线）：
 * - 彻底废弃易漏网的黑名单正则过滤，改用严格操作系统基础环境变量白名单（按大写不敏感匹配）；
 * - 默认剥离全部宿主 API 密钥、云凭据、SSH_AUTH_SOCK、PGPASSWORD、MYSQL_PWD、KUBECONFIG、
 *   DOCKER_HOST、GIT_ASKPASS、JIMUBOTS_* 令牌及未知自定义敏感变量；
 * - 支持叠加程序配置显式声明的 `explicitEnv` 与受控执行强制覆写 `forcedEnv`，并执行 Windows 大小写冲突键去重。
 */
import * as checks from './Checks.ts';

/** 允许从宿主进程安全继承的基础操作系统与工具链环境变量白名单（统一大写键名）。 */
export const BASE_CHILD_ENV_ALLOWLIST: ReadonlySet<string> = new Set<string>([
  'PATH',                      /** 可执行文件搜索路径 */
  'PATHEXT',                   /** Windows 可执行扩展名清单 */
  'SYSTEMROOT',                /** Windows 系统目录（如 Windows 根目录） */
  'WINDIR',                    /** Windows 系统根目录别名 */
  'COMSPEC',                   /** Windows 命令解释器路径（npm/脚本运行时依赖） */
  'OS',                        /** 操作系统标识 */
  'SYSTEMDRIVE',               /** Windows 系统盘符 */
  'HOMEDRIVE',                 /** Windows 主目录盘符 */
  'HOMEPATH',                  /** Windows 主目录路径 */
  'PROCESSOR_ARCHITECTURE',    /** CPU 架构标识 */
  'NUMBER_OF_PROCESSORS',      /** 逻辑核心数 */
  'TEMP',                      /** 临时目录（Windows） */
  'TMP',                       /** 临时目录别名 */
  'TMPDIR',                    /** 临时目录（POSIX） */
  'HOME',                      /** 用户主目录（POSIX / Bun / Node） */
  'USERPROFILE',               /** 用户主目录（Windows） */
  'APPDATA',                   /** Windows Roaming 应用数据目录（工具链缓存所需） */
  'LOCALAPPDATA',              /** Windows Local 应用数据目录（工具链缓存所需） */
  'PROGRAMFILES',              /** Windows 程序目录 */
  'PROGRAMFILES(X86)',         /** Windows 32 位程序目录 */
  'COMMONPROGRAMFILES',        /** Windows 公共程序目录 */
  'BUN_INSTALL',               /** Bun 运行时安装根路径 */
  'LANG',                      /** 区域语言编码 */
  'LC_ALL',                    /** 全量区域设置 */
  'LC_CTYPE',                  /** 字符编码区域设置 */
  'TERM',                      /** 终端类型标识 */
  'TZ',                        /** 时区配置 */
  'NODE_ENV',                  /** 运行模式标识（非密钥） */
]);

/** `run_command` 等受控命令执行器的默认强制环境变量覆写（阻断交互式凭据提示与 GIT_ASKPASS）。 */
export const EXEC_FORCED_CHILD_ENV: Readonly<Record<string, string>> = Object.freeze({
  CI: '1',
  NO_COLOR: '1',
  TERM: 'dumb',
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '',
  GCM_INTERACTIVE: 'never',
});

/** 构造白名单子进程环境变量单对象入参（遵循 `#783` 规范）。 */
export interface BuildChildEnvInput {
  readonly hostEnv?: NodeJS.ProcessEnv;                        /** 宿主原始环境变量（缺省读取 process.env） */
  readonly explicitEnv?: Readonly<Record<string, string>>;     /** 调用方显式授权注入的环境变量映射 */
  readonly forcedEnv?: Readonly<Record<string, string>>;       /** 安全强制覆写的环境变量映射（如禁交互凭据） */
  readonly extraAllowKeys?: readonly string[];                 /** 可选额外放行的宿主白名单键名 */
}

/**
 * 判断单个宿主环境变量键名是否位于严格白名单内（大小写不敏感）。
 * @param envKey 环境变量键名。
 * @param extraAllowSet 可选额外白名单集合（大写键名）。
 * @returns 允许从宿主继承返回 true，其余一律拒绝返回 false。
 */
export function isAllowedHostEnvKey(envKey: string, extraAllowSet?: ReadonlySet<string>): boolean {
  const upperKey = envKey.trim().toUpperCase();
  if (upperKey.length === 0) return false;
  if (BASE_CHILD_ENV_ALLOWLIST.has(upperKey)) return true;
  if (extraAllowSet !== undefined && extraAllowSet.has(upperKey)) return true;

  return false;
}

/**
 * 写入单个环境变量键并执行跨平台大小写冲突去重（Windows 下删旧键再写新键，杜绝 `Path` 与 `PATH` 双键并存）。
 * @param input 目标环境对象、小写规范键索引、待写入键名与键值。
 */
function setEnvKeyDedup(input: {
  readonly targetEnv: NodeJS.ProcessEnv;                /** 待写入的目标子进程环境对象 */
  readonly lowerToCanonicalKey: Map<string, string>;    /** 小写键名到规范键名的去重索引表 */
  readonly key: string;                                 /** 待写入的环境变量键名 */
  readonly value: string;                               /** 待写入的环境变量值 */
}): void {
  if (checks.RESERVED_PROTO_KEYS.has(input.key)) return;

  const lowerKey = input.key.toLowerCase();
  const existingKey = input.lowerToCanonicalKey.get(lowerKey);
  if (existingKey !== undefined && existingKey !== input.key) {
    delete input.targetEnv[existingKey];
  }
  input.targetEnv[input.key] = input.value;
  input.lowerToCanonicalKey.set(lowerKey, input.key);
}

/**
 * 基于严格白名单构造受控子进程环境变量表：
 * 1. 仅从 `hostEnv` 拷贝命中 `BASE_CHILD_ENV_ALLOWLIST`（及可选 `extraAllowKeys`）的键，其余宿主密钥/凭据一律丢弃；
 * 2. 按需叠加 `forcedEnv`（安全强制覆写）与 `explicitEnv`（配置显式声明）；
 * 3. 全程执行大小写冲突去重与原型保留键防护。
 * @param input 单对象环境构造参数。
 * @returns 可安全传递给 `child_process.spawn` 的环境变量对象。
 */
export function buildChildEnv(input: BuildChildEnvInput = {}): NodeJS.ProcessEnv {
  const sourceHostEnv = input.hostEnv ?? process.env;
  const resultEnv: NodeJS.ProcessEnv = {};
  const lowerToCanonicalKey = new Map<string, string>();

  let extraAllowSet: Set<string> | undefined;
  if (input.extraAllowKeys !== undefined && input.extraAllowKeys.length > 0) {
    extraAllowSet = new Set<string>();
    for (const rawKey of input.extraAllowKeys) {
      const upperKey = rawKey.trim().toUpperCase();
      if (upperKey.length > 0) {
        extraAllowSet.add(upperKey);
      }
    }
  }

  for (const [envKey, envValue] of Object.entries(sourceHostEnv)) {
    if (envValue === undefined) {
      continue;
    }
    if (checks.RESERVED_PROTO_KEYS.has(envKey)) {
      continue;
    }
    if (!isAllowedHostEnvKey(envKey, extraAllowSet)) {
      continue;
    }
    setEnvKeyDedup({
      targetEnv: resultEnv,
      lowerToCanonicalKey,
      key: envKey,
      value: envValue,
    });
  }

  if (input.forcedEnv !== undefined) {
    for (const [forcedKey, forcedValue] of Object.entries(input.forcedEnv)) {
      if (typeof forcedValue !== 'string') {
        continue;
      }
      setEnvKeyDedup({
        targetEnv: resultEnv,
        lowerToCanonicalKey,
        key: forcedKey,
        value: forcedValue,
      });
    }
  }

  if (input.explicitEnv !== undefined) {
    for (const [explicitKey, explicitValue] of Object.entries(input.explicitEnv)) {
      if (typeof explicitValue !== 'string') {
        continue;
      }
      setEnvKeyDedup({
        targetEnv: resultEnv,
        lowerToCanonicalKey,
        key: explicitKey,
        value: explicitValue,
      });
    }
  }

  return resultEnv;
}
