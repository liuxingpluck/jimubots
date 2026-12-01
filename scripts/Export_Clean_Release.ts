/**
 * JimuBots 零泄露干净仓库导出与安全扫描门禁脚本（v2 — #188 零硬编码）：
 * 1. 基于 `git ls-files -z --cached` 精确导出受版本控制的干净源码树，杜绝未跟踪本地文件泄露；
 * 2. 脚本自身严格零硬编码任何个人姓名、私有局域网段、个人域名或本机开发路径；
 * 3. 支持外部 `.gitignore` 本地私有规则文件（`--rules <path>` 或自动加载 `.release-audit.local.json`，若已 git 跟踪则硬拒绝）；
 * 4. 内置通用脱敏泄露检测器（RFC1918、Tailscale 100.64.0.0/10、主流 Key 前缀、PEM 私钥、通用盘符/用户路径）；
 * 5. 全链路脱敏输出（永不在 stdout/stderr 回显命中原文），输出 `LEAK_HITS=<N>` 与 `PARANOIA_HITS=<M>` 门禁摘要。
 *
 * 用法：
 *   bun scripts/Export_Clean_Release.ts --out <cleanDir> [--source <repoRoot>] [--rules <path>] [--strict]
 *   bun scripts/Export_Clean_Release.ts --check-only [--dir <targetDir>] [--rules <path>] [--strict]
 */
import * as childProcess from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** 仓库根目录（当前脚本位于 scripts/ 下）。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** 默认自动加载的本地私有规则文件名（必须被 `.gitignore` 忽略且未被 git 跟踪）。 */
export const DEFAULT_LOCAL_RULES_FILENAME = '.release-audit.local.json';

/** 强制排除的目录名集合（按小写归一化匹配，任意层级命中均排除）。 */
export const EXCLUDED_DIR_NAMES = new Set<string>([
  '.git',            /** Git 版本库内部元数据 */
  'node_modules',    /** 第三方依赖目录（CI 通过 bun install 还原） */
  'dist',            /** 编译与打包输出目录 */
  'build',           /** 通用构建输出目录 */
  'out',             /** 通用导出输出目录 */
  '.turbo',          /** Turborepo 本地缓存目录 */
  'cache',           /** 本地临时缓存与构建中间产物 */
  'jimubotsdata',    /** 本地运行时数据目录（含配置、日志与数据库） */
  'zohters',         /** 本地杂项与大安装包暂存目录 */
  'coverage',        /** 覆盖率报告输出目录 */
  'logs',            /** 本地运行日志目录 */
]);

/** 强制排除的相对仓库路径目录前缀清单（统一正斜杠）。 */
export const EXCLUDED_RELATIVE_DIRS: readonly string[] = [
  'docs/协作',                      /** 内部协作与交接记录 */
  'docs/开发进度',                  /** 内部实机验收记录 */
  'ztools/dsh-control',             /** 内部控制脚本与证书目录 */
  'ztools/wait-relay',              /** 内部中继守护脚本 */
  'ztools/checklist-worker',        /** 内部清单巡检脚本 */
  'ztools/sys-watch',               /** 内部主机监控脚本 */
  'apps/shell/src-tauri/target',    /** Rust 本地编译中间产物 */
  'apps/workbench/dist',            /** 工作台本地静态构建产物 */
];

/** 强制排除的内部特定相对文件路径清单（不影响公开构建与 CI）。 */
export const EXCLUDED_RELATIVE_FILES: readonly string[] = [
  'docs/WINDOWS_BIGBROTHER_COLLAB_GUIDE.md',    /** 内部多机协作说明 */
  'apps/shell/README.md',                       /** 含本机共享缓存说明的内部文档 */
  '.test_runner.sh',                            /** 本地开发机单次测试封装脚本 */
];

/** 显式明确保留的 CI 规则与构建必需工具目录清单。 */
export const PRESERVED_ZTOOLS_DIRS: readonly string[] = [
  'ztools/eslint-plugin-jimubots',    /** ESLint 10 JM001~JM012 规则插件 */
  'ztools/check-rules',               /** 四件套骨架纯代码行数审计器 */
];

/** 强制排除的敏感、抓包或构建产物扩展名正则。 */
const EXCLUDED_FILE_EXT_RE = new RegExp(
  '\\.(?:pem|key|p12|pfx|jks|keystore|ppk|kdbx|ovpn|har|log|sqlite|sqlite3|sqlite-wal|sqlite-shm|sqlite-journal'
    + '|db|db-wal|db-shm|bak|orig|swp|exe|msi|deb|rpm|pkg|dmg|appimage|7z|tsbuildinfo|map)$',
  'iu',
);

/** 强制排除的敏感文件名集合（小写归一化）。 */
const EXCLUDED_EXACT_FILENAMES = new Set<string>([
  'config.yaml',                  /** 本地真实运行配置（config.example.yaml 正常保留） */
  'config.yml',                   /** YAML 短后缀真实运行配置 */
  '.npmrc',                       /** npm 私有源认证配置 */
  '.netrc',                       /** 网络工具明文凭据配置 */
  'credentials.json',             /** 本地 JSON 凭据文件 */
  '.release-audit.local.json',    /** 本地私有零泄露审计规则文件 */
  'id_rsa',                       /** SSH RSA 私钥 */
  'id_dsa',                       /** SSH DSA 私钥 */
  'id_ecdsa',                     /** SSH ECDSA 私钥 */
  'id_ed25519',                   /** SSH Ed25519 私钥 */
  '.ds_store',                    /** macOS Finder 元数据文件 */
  'thumbs.db',                    /** Windows 缩略图缓存文件 */
]);

/** 跳过文本内容逐行正则扫描的纯二进制资源扩展名集合。 */
const BINARY_SKIP_EXTS = new Set<string>([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.icns', '.bmp',
  '.woff', '.woff2', '.ttf', '.otf', '.zip', '.tar', '.gz', '.dmg',
  '.pdf', '.mp3', '.mp4', '.wav', '.ogg', '.dll', '.so', '.dylib',
]);

/** 命中严重级别：`error` 计入 `LEAK_HITS`（始终阻断），`paranoia` 计入 `PARANOIA_HITS`（`--strict` 下阻断）。 */
export type LeakSeverity = 'error' | 'paranoia';

/** 外部本地私有规则文件中的自定义正则条目。 */
export interface LocalRegexPatternRule {
  readonly name: string;       /** 规则名称 */
  readonly pattern: string;    /** 正则表达式源串 */
  readonly flags?: string;     /** 可选正则修饰符（仅允许 g/i/m/s/u） */
}

/** 外部 `.release-audit.local.json` 规则文件 Schema。 */
export interface LocalAuditRulesConfig {
  readonly extraLiteralTerms?: readonly string[];                 /** 额外字面量黑名单（不区分大小写） */
  readonly extraRegexPatterns?: readonly LocalRegexPatternRule[]; /** 额外自定义正则黑名单 */
  readonly allowlistSha256?: readonly string[];                   /** 允许豁免的命中 SHA-256 指纹清单 */
}

/** 编译后的本地规则运行时对象。 */
export interface CompiledLocalRules {
  readonly rulesDigest8: string;                   /** 规则文件内容的 8 位 SHA-256 指纹（不回显路径） */
  readonly extraRules: readonly LeakPatternRule[]; /** 编译后的字面量与正则规则列表 */
  readonly allowlistSha256: ReadonlySet<string>;   /** 归一化后的允许指纹集合 */
  readonly literalCount: number;                   /** 字面量规则条目数 */
  readonly regexCount: number;                     /** 自定义正则条目数 */
}

/** IPv4 CIDR 数值元组（不在源码中书写任何点分私网地址字面量）。 */
type Ipv4CidrTuple = readonly [a: number, b: number, c: number, d: number, prefix: number];

/** RFC1918 私网 IPv4 网段数值元组。 */
const RFC1918_CIDRS: readonly Ipv4CidrTuple[] = [
  [10, 0, 0, 0, 8],
  [172, 16, 0, 0, 12],
  [192, 168, 0, 0, 16],
];

/** Tailscale / CGNAT（100.64.0.0/10）数值元组。 */
const CGNAT_CIDRS: readonly Ipv4CidrTuple[] = [
  [100, 64, 0, 0, 10],
];

/** 通用点分 IPv4（含可选 CIDR 后缀）匹配正则。 */
const IPV4_TOKEN_RE = /(?<![\w.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?!\w|\.\d)(\/\d{1,2})?/gu;

/** 路径分隔符正则片段（同时覆盖单反斜杠、JSON 双反斜杠与正斜杠）。 */
const PATH_SEP_RE = String.raw`(?:\\\\|\\|/)`;

/** 允许在路径规则中豁免的通用占位用户名列表。 */
const SAFE_WIN_USERS = 'runner|runneradmin|Public|Default|All Users|example|example-user|user|username|%USERNAME%';

/** 允许在 POSIX 路径规则中豁免的通用占位用户名列表。 */
const SAFE_POSIX_USERS = 'runner|Shared|ubuntu|example|example-user|user|username';

/** 单条泄露检测规则定义。 */
interface LeakPatternRule {
  readonly id: string;                            /** 规则稳定标识 */
  readonly category: 'hard' | 'secret' | 'local'; /** 规则分类：hard=通用硬规则，secret=密钥类，local=本地私有规则 */
  readonly severity: LeakSeverity;                /** 严重级别（error 或 paranoia） */
  readonly description: string;                   /** 规则说明 */
  readonly pattern: RegExp;                       /** 检测正则表达式（带 g 标志用于提取） */
}

/** 通用零泄露内置规则全集（零个人姓名、零特定局域网段、零个人域名、零本机开发路径硬编码）。 */
const BUILTIN_LEAK_RULES: readonly LeakPatternRule[] = [
  {
    id: 'host-win-user-path',
    category: 'hard',
    severity: 'error',
    description: 'Windows 用户目录绝对路径',
    pattern: new RegExp(
      `(?<![A-Za-z0-9])[A-Za-z]:${PATH_SEP_RE}+Users${PATH_SEP_RE}+`
        + `(?!(?:${SAFE_WIN_USERS})(?:${PATH_SEP_RE}|$))`
        + `[^\\\\/\\s"'\`<>()|]+${PATH_SEP_RE}`,
      'giu',
    ),
  },
  {
    id: 'host-mac-user-path',
    category: 'hard',
    severity: 'error',
    description: 'macOS 用户目录绝对路径',
    pattern: new RegExp(
      `(?<![\\w.-])${['', 'Users', ''].join('/')}(?!(?:${SAFE_POSIX_USERS})(?:/|$))[^/\\s"'\`<>()|]+/`,
      'gu',
    ),
  },
  {
    id: 'host-linux-user-path',
    category: 'hard',
    severity: 'error',
    description: 'Linux 用户目录绝对路径',
    pattern: new RegExp(
      `(?<![\\w.-])${['', 'home', ''].join('/')}(?!(?:${SAFE_POSIX_USERS})(?:/|$))[a-z][a-z0-9._-]*/`,
      'gu',
    ),
  },
  {
    id: 'net-tailnet-hostname',
    category: 'hard',
    severity: 'error',
    description: 'Tailscale 内网主机域名',
    pattern: /(?<![\w.-])(?:[a-z0-9-]+\.)+ts\.net(?![\w.-])/giu,
  },
  {
    id: 'secret-sk-key',
    category: 'secret',
    severity: 'error',
    description: '疑似真实 sk- 模型供应商密钥',
    pattern: /\bsk-(?!your[-_]|example[-_]|placeholder)[A-Za-z0-9_-]{16,}/gu,
  },
  {
    id: 'secret-ghp-token',
    category: 'hard',
    severity: 'error',
    description: 'GitHub 个人访问令牌（ghp_）',
    pattern: /\bghp_[A-Za-z0-9]{20,}/gu,
  },
  {
    id: 'secret-gho-token',
    category: 'secret',
    severity: 'error',
    description: 'GitHub OAuth/应用访问令牌（gho_/ghu_/ghs_/ghr_）',
    pattern: /\b(?:gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/gu,
  },
  {
    id: 'secret-github-pat',
    category: 'secret',
    severity: 'error',
    description: 'GitHub 细粒度访问令牌（github_pat_）',
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/gu,
  },
  {
    id: 'secret-gitlab-pat',
    category: 'secret',
    severity: 'error',
    description: 'GitLab 个人访问令牌（glpat-）',
    pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/gu,
  },
  {
    id: 'secret-slack-token',
    category: 'secret',
    severity: 'error',
    description: 'Slack 机器人或用户访问令牌（xox*-）',
    pattern: /\bxox[abprsoe]-[A-Za-z0-9-]{10,}/gu,
  },
  {
    id: 'secret-google-key',
    category: 'hard',
    severity: 'error',
    description: 'Google API 密钥（AIza）',
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/gu,
  },
  {
    id: 'secret-aws-access-key',
    category: 'hard',
    severity: 'error',
    description: 'AWS 访问密钥 ID（AKIA/ASIA）',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu,
  },
  {
    id: 'secret-cb-token',
    category: 'secret',
    severity: 'error',
    description: '疑似真实 cb_ 令牌',
    pattern: /\bcb_[A-Za-z0-9_-]{20,}\b/gu,
  },
  {
    id: 'secret-private-key',
    category: 'secret',
    severity: 'error',
    description: 'PEM 私钥头标记',
    pattern: /[-]{5}BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?[-]{5}/gu,
  },
  {
    id: 'secret-api-key-assignment',
    category: 'secret',
    severity: 'error',
    description: '疑似明文 api_key 配置值',
    pattern: new RegExp(
      '["\']?api_key["\']?\\s*:\\s*["\']?'
        + '(?!\\$\\{|\\*{3}|(?:[a-z]+[_-])?your[_-]|example|test)[A-Za-z0-9_+/=-]{16,}',
      'giu',
    ),
  },
  {
    id: 'path-win-nonsystem-drive',
    category: 'hard',
    severity: 'paranoia',
    description: '非 C 盘 Windows 绝对路径（偏执审计项）',
    pattern: new RegExp(`(?<![A-Za-z0-9])[D-Zd-z]:${PATH_SEP_RE}[^\\s"'\`<>|]{2,}`, 'gu'),
  },
  {
    id: 'net-private-hostname',
    category: 'hard',
    severity: 'paranoia',
    description: '内网本地域名后缀（.local/.lan/.home.arpa）',
    pattern: new RegExp(
      '(?<![\\w.-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+'
        + '(?:local|lan|home\\.arpa|localdomain)(?![\\w.-])',
      'giu',
    ),
  },
];

/** 允许包含显式脱敏测试桩或教学演示假密钥的路径正则。 */
const SYNTHETIC_FIXTURE_FILE_RE =
  /^(?:tests\/[^/]+\.test\.ts|apps\/playground\/(?:PayloadDiffAlgo|PlaygroundData)\.ts)$/u;

/** 允许在显式网络/SSRF 负向单元测试中出现合成私网测试地址的路径正则。 */
const SYNTHETIC_NET_TEST_FILE_RE =
  /^(?:tests\/[^/]+\.test\.ts|apps\/shell\/src-tauri\/src\/(?:control_api|native_window|supervisor)\.rs)$/u;

/** Rust 单元测试行关键词（仅放行显式 SSRF/回环测试样例，绝不放行生产逻辑）。 */
const RUST_NET_TEST_LINE_RE =
  /(?:assert|ssrf|private|lan|blocked|deny|reject|is_private|loopback|http:\/\/|https:\/\/)/iu;

/** 通用合成测试假密钥占位词（零内部版本或个人标识）。 */
const SYNTHETIC_MOCK_MARKERS: readonly string[] = [
  'sample', 'mock', 'stub', 'test', 'fake', 'dummy', 'canary', 'redact', 'mask', 'leak',
  'placeholder', 'example', 'changeme', 'should-be', 'offline', 'old-key', 'new-key',
  '1234567890', '9876543210', 'abcdef', 'abcd1234efgh5678', 'remote-hidden',
  '999999', '11111111', '22222222', 'secret', 'dual-token', 'primary', 'backup',
  'stage2', 'fork', 'azure', 'anthro', 'proxied', 'guard', 'chat-only', 'mediagen',
  'explicit', 'original', 'engine-token',
];

/** 通用合成测试假密钥占位词正则。 */
const SYNTHETIC_MOCK_MARKER_RE = new RegExp(`(?:${SYNTHETIC_MOCK_MARKERS.join('|')})`, 'iu');

/** 允许在合成测试文件中基于占位词放行的密钥规则集合。 */
const SYNTHETIC_EXEMPTABLE_SECRET_RULES = new Set<string>([
  'secret-sk-key',
  'secret-api-key-assignment',
  'secret-github-pat',
  'secret-gho-token',
  'secret-gitlab-pat',
  'secret-slack-token',
  'secret-cb-token',
]);

/** 仅匹配纯 TypeScript 大写常量引用（如 `api_key: ARCH_REDACTED_VALUE,`）。 */
const TS_CONST_API_KEY_RE = /api_key\s*:\s*[A-Z][A-Z0-9_]{8,}\s*[,}\n;]/u;

/** 仅匹配单行 PEM 脱敏测试夹具（不含真实多行私钥体）。 */
const SINGLE_LINE_PEM_TEST_RE = /^\s*['"][-]{5}BEGIN RSA PRIVATE KEY[-]{5}['"],?\s*$/u;

/** 单条脱敏泄露命中记录（永不包含原始明文或敏感行片段）。 */
export interface LeakHit {
  readonly file: string;            /** 脱敏后的相对扫描根目录正斜杠路径 */
  readonly line: number;            /** 命中行号（0 表示命中文件名或禁止目录/文件本身） */
  readonly ruleId: string;          /** 触发的规则 ID */
  readonly severity: LeakSeverity;  /** 严重级别（error 或 paranoia） */
  readonly sha256: string;          /** 命中指纹 64 位 SHA-256（可用于 allowlistSha256） */
  readonly detail: string;          /** 严格脱敏摘要：`[REDACTED len=N sha256=8hex]` */
}

/** 扫描结果汇总。 */
export interface LeakScanResult {
  readonly rootDir: string;                    /** 被扫描目录绝对路径 */
  readonly scannedFileCount: number;           /** 扫描文件总数 */
  readonly hits: readonly LeakHit[];           /** 全部 error 级别命中（LEAK_HITS） */
  readonly paranoiaHits: readonly LeakHit[];   /** 全部 paranoia 级别命中（PARANOIA_HITS） */
  readonly localRulesDigest8?: string;         /** 加载的本地规则 8 位摘要（若有） */
}

/** 干净导出与检查 CLI 参数对象。 */
export interface ExportCleanCliOptions {
  readonly sourceDir: string;        /** 源仓库根目录 */
  readonly outDir?: string;          /** 目标干净导出目录（checkOnly 时可省略） */
  readonly rulesPath?: string;       /** 可选显式本地规则文件路径 */
  readonly noLocalRules: boolean;    /** 是否禁用自动加载本地规则文件 */
  readonly includeTests: boolean;    /** 是否包含测试目录与测试文件（默认 false，公开版排除测试） */
  readonly strict: boolean;          /** 是否将 paranoia 命中也视为门禁失败 */
  readonly checkOnly: boolean;       /** 是否仅执行零泄露门禁扫描而不复制文件 */
  readonly showHelp: boolean;        /** 是否仅打印帮助信息 */
}

/** 导出文件 SHA-256 清单条目。 */
export interface ExportManifestEntry {
  readonly relativePath: string;    /** 相对导出根目录的正斜杠路径 */
  readonly sizeBytes: number;       /** 文件字节大小 */
  readonly sha256: string;          /** 文件 SHA-256 十六进制摘要 */
}

/** `exportCleanRelease` 执行汇总结果。 */
export interface ExportCleanResult {
  readonly sourceDir: string;                                  /** 源仓库目录 */
  readonly outDir: string;                                     /** 导出目标目录 */
  readonly exportedFileCount: number;                          /** 导出文件总数 */
  readonly excludedEntryCount: number;                         /** 拦截排除的文件/目录条目数 */
  readonly usedGitLsFiles: boolean;                            /** 是否通过 `git ls-files -z` 精确枚举跟踪文件 */
  readonly leakHits: readonly LeakHit[];                       /** error 级别零泄露门禁命中清单 */
  readonly paranoiaHits: readonly LeakHit[];                   /** paranoia 级别命中清单 */
  readonly manifestDigest: string;                             /** 全量文件 SHA-256 清单总摘要 */
  readonly manifestEntries: readonly ExportManifestEntry[];    /** 逐文件 SHA-256 清单 */
}

/** CLI 帮助文本。 */
const EXPORT_CLEAN_USAGE = [
  '用法：',
  '  bun scripts/Export_Clean_Release.ts --out <cleanDir> [--source <repoRoot>] [--rules <path>] [--strict]',
  '  bun scripts/Export_Clean_Release.ts --check-only [--dir <targetDir>] [--rules <path>] [--strict]',
  '',
  '参数：',
  '  --out <dir>        基于 git ls-files -z 导出干净源码树到指定目录并执行零泄露门禁扫描',
  '  --source <dir>     可选覆盖源仓库路径（默认当前仓库根目录）',
  '  --check-only       仅执行零泄露门禁扫描，不复制文件（CI 门禁使用）',
  '  --dir <dir>        配合 --check-only 指定待扫描目录（默认当前仓库根目录）',
  '  --rules <path>     指定本地私有审计规则 JSON（自动拒绝对已 git 跟踪规则文件的加载）',
  '  --no-local-rules   禁用自动发现仓根 .release-audit.local.json',
  '  --include-tests    包含 tests/ 与 *.test.*（默认排除，公开版不发布测试文件 #290）',
  '  --strict           将 PARANOIA_HITS 一并视作门禁失败（非零退出）',
  '  -h, --help         显示本帮助信息',
].join('\n');

/**
 * 将路径归一化为相对仓库根目录的正斜杠字符串。
 * @param rawRelPath 原始相对路径。
 * @returns 不带前导 `./` 的正斜杠相对路径。
 */
function normalizeRelativePath(rawRelPath: string): string {
  const unixPath = rawRelPath.replaceAll('\\', '/').replace(/^\.\//u, '');
  return unixPath.replace(/\/+$/u, '');
}

/**
 * 计算字符串的 SHA-256 十六进制摘要。
 * @param text 输入文本。
 * @returns 64 位小写十六进制 SHA-256。
 */
function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * 生成严格脱敏的命中摘要字符串，永不回显任何原始敏感字符。
 * @param matchedText 命中的原始片段。
 * @returns `[REDACTED len=N sha256=8hex]` 格式字符串。
 */
export function formatRedactedHitDetail(matchedText: string): string {
  const hash8 = sha256Hex(matchedText).slice(0, 8);
  return `[REDACTED len=${String(matchedText.length)} sha256=${hash8}]`;
}

/**
 * 计算命中记录的确定性 SHA-256 指纹（用于 `allowlistSha256` 精确豁免）。
 * @param input 规则 ID、相对路径与命中原始文本。
 * @returns 64 位小写十六进制 SHA-256。
 */
export function computeHitFingerprint(input: {
  readonly ruleId: string;
  readonly relativePath: string;
  readonly matchedText: string;
}): string {
  return sha256Hex(`v1\0${input.ruleId}\0${input.relativePath}\0${input.matchedText}`);
}

/**
 * 转义正则表达式特殊字符，确保字面量黑名单按纯文本精确匹配。
 * @param literal 原始字面量文本。
 * @returns 可安全拼入 `new RegExp` 的转义字符串。
 */
function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * 将 4 段 IPv4 八位组转换为 32 位无符号整数。
 * @param a 第 1 段。
 * @param b 第 2 段。
 * @param c 第 3 段。
 * @param d 第 4 段。
 * @returns 32 位无符号整型 IPv4 地址。
 */
function ipv4ToUint32(a: number, b: number, c: number, d: number): number {
  return (((a << 24) | (b << 16) | (c << 8) | d) >>> 0);
}

/**
 * 判断 32 位 IPv4 地址是否落入给定 CIDR 数值元组列表。
 * @param ipUint32 32 位无符号 IPv4 地址。
 * @param cidrs CIDR 数值元组列表。
 * @returns 命中任一网段返回 true。
 */
function matchesAnyCidr(ipUint32: number, cidrs: readonly Ipv4CidrTuple[]): boolean {
  for (const [a, b, c, d, prefix] of cidrs) {
    const net = ipv4ToUint32(a, b, c, d);
    let mask = 0;
    if (prefix > 0) {
      mask = (0xffffffff << (32 - prefix)) >>> 0;
    }
    if ((ipUint32 & mask) === (net & mask)) return true;
  }
  return false;
}

/**
 * 判断带 `/prefix` 后缀的 IPv4 地址是否为纯网段定义字面量（主机位全为 0，如 SSRF 防护常量）。
 * @param ipUint32 32 位无符号 IPv4 地址。
 * @param rawPrefix 可选 `/prefix` 字符串。
 * @returns 属于合法纯网段字面量返回 true。
 */
function isNetworkRangeCidrLiteral(ipUint32: number, rawPrefix: string | undefined): boolean {
  if (rawPrefix === undefined) return false;

  const prefix = Number.parseInt(rawPrefix.slice(1), 10);
  if (!Number.isInteger(prefix) || prefix < 8 || prefix > 30) return false;

  const hostMask = (0xffffffff >>> prefix) >>> 0;
  return (ipUint32 & hostMask) === 0;
}

/**
 * 判断相对路径是否命中允许出现合成网络/SSRF 负向测试用例的文件集合。
 * @param relativePath 归一化相对路径。
 * @param lineText 当前行文本。
 * @returns 属于合成 SSRF 测试样例返回 true。
 */
function isSyntheticNetTestLine(relativePath: string, lineText: string): boolean {
  if (!SYNTHETIC_NET_TEST_FILE_RE.test(relativePath)) return false;

  if (relativePath.endsWith('.test.ts')) return true;

  //M Rust 源码中仅放行显式测试断言/SSRF 样例行，绝不放行真实生产配置。
  return RUST_NET_TEST_LINE_RE.test(lineText);
}

/**
 * 检测文本缓冲区编码（支持 UTF-8、UTF-16LE 与 UTF-16BE，避免 NUL 字节导致 UTF-16 文本逃逸扫描）。
 * @param buf 原始文件字节缓冲区。
 * @returns 解码后的文本字符串，或 `undefined` 表示纯二进制文件。
 */
function decodeTextBuffer(buf: Buffer): string | undefined {
  if (buf.length === 0) return '';

  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8');
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    if (buf.length >= 4 && buf[2] === 0 && buf[3] === 0) return undefined;

    return buf.subarray(2).toString('utf16le');
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.subarray(2));
    swapped.swap16();
    return swapped.toString('utf16le');
  }

  const sampleLen = Math.min(buf.length, 4096) & ~1;
  let zeroEven = 0;
  let zeroOdd = 0;
  for (let idx = 0; idx < sampleLen; idx += 2) {
    if (buf[idx] === 0) {
      zeroEven += 1;
    }
    if (buf[idx + 1] === 0) {
      zeroOdd += 1;
    }
  }
  const pairs = Math.max(1, sampleLen / 2);
  if (zeroOdd / pairs > 0.3 && zeroEven / pairs < 0.05) return buf.toString('utf16le');

  if (zeroEven / pairs > 0.3 && zeroOdd / pairs < 0.05) {
    const swapped = Buffer.from(buf);
    if (swapped.length % 2 === 1) return undefined;

    swapped.swap16();
    return swapped.toString('utf16le');
  }
  if (buf.subarray(0, Math.min(buf.length, 8192)).includes(0)) return undefined;

  return buf.toString('utf8');
}

/** 公开开源发行默认排除的自动化测试文件后缀正则（`#290`）。 */
const TEST_FILE_EXT_RE = /\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/iu;

/** 判定路径是否应当被排除的入参对象。 */
export interface ExclusionCheckInput {
  readonly relativePath: string;     /** 相对仓库根目录路径 */
  readonly isDirectory: boolean;     /** 当前条目是否为目录 */
  readonly includeTests?: boolean;   /** 是否包含测试目录与测试文件（默认 false，公开版排除测试） */
}

/**
 * 判断相对仓库路径是否属于自动化测试目录或测试文件（`tests/`、`<subDir>/tests/`、`*.test.*`、`*.spec.*`）。
 * @param rawRelPath 原始相对路径。
 * @returns 属于自动化测试路径返回 true。
 */
export function isTestRelativePath(rawRelPath: string): boolean {
  const normalized = normalizeRelativePath(rawRelPath);
  if (normalized.length === 0 || normalized === '.') return false;

  const segments = normalized.split('/');
  for (const segment of segments) {
    if (segment.toLowerCase() === 'tests') return true;
  }
  const baseName = segments[segments.length - 1] ?? '';
  return TEST_FILE_EXT_RE.test(baseName);
}

/**
 * 判断相对仓库路径是否命中敏感或内部禁止路径规则（不含测试文件默认过滤）。
 * @param input 相对路径与目录标志单对象入参。
 * @returns 命中敏感/内部禁止路径返回 true。
 */
function isForbiddenRelativePath(input: {
  readonly relativePath: string;
  readonly isDirectory: boolean;
}): boolean {
  const normalized = normalizeRelativePath(input.relativePath);
  if (normalized.length === 0 || normalized === '.') return false;

  const segments = normalized.split('/');
  for (const segment of segments) {
    if (EXCLUDED_DIR_NAMES.has(segment.toLowerCase())) return true;
  }

  //M 校验完整路径是否落入被禁止的内部子目录清单。
  for (const excludedDir of EXCLUDED_RELATIVE_DIRS) {
    if (normalized === excludedDir || normalized.startsWith(`${excludedDir}/`)) return true;
  }

  if (input.isDirectory) return false;

  //M 校验特定内部文档或本地脚本文件。
  for (const excludedFile of EXCLUDED_RELATIVE_FILES) {
    if (normalized === excludedFile) return true;
  }

  const baseName = segments[segments.length - 1] ?? '';
  const lowerBase = baseName.toLowerCase();
  if (EXCLUDED_EXACT_FILENAMES.has(lowerBase)) return true;
  if (lowerBase.endsWith('.release-audit.local.json')) return true;
  if (lowerBase === '.env' || lowerBase.startsWith('.env.')) return true;
  if (EXCLUDED_FILE_EXT_RE.test(lowerBase)) return true;

  return false;
}

/**
 * 判断相对仓库路径是否命中干净导出排除规则（默认排除 `tests/` 与 `*.test.*`，同时保留 `ztools/eslint-plugin-jimubots/` 与 `ztools/check-rules/`）。
 * @param input 相对路径、目录标志与可选 `includeTests` 单对象入参。
 * @returns 应排除返回 true，应保留导出返回 false。
 */
export function isExcludedRelativePath(input: ExclusionCheckInput): boolean {
  if (isForbiddenRelativePath(input)) return true;
  if (input.includeTests !== true && isTestRelativePath(input.relativePath)) return true;

  return false;
}

/** 解析 CLI 参数入参对象。 */
export interface ParseExportArgsInput {
  readonly args: readonly string[];    /** CLI 参数切片 */
  readonly repoRoot?: string;          /** 可选仓库根目录覆盖 */
}

/**
 * 解析 `scripts/Export_Clean_Release.ts` 命令行参数（遵循 `#783` 单对象入参）。
 * @param input 参数数组与可选仓库根目录。
 * @returns 归一化导出/检查参数对象。
 */
export function parseExportArgs(input: ParseExportArgsInput): ExportCleanCliOptions {
  const defaultRoot = path.resolve(input.repoRoot ?? REPO_ROOT);
  let sourceDir = defaultRoot;
  let outDir: string | undefined;
  let rulesPath: string | undefined;
  let noLocalRules = false;
  let includeTests = false;
  let strict = false;
  let checkOnly = false;
  let showHelp = false;

  for (let idx = 0; idx < input.args.length; idx += 1) {
    const arg = input.args[idx];
    if (arg === undefined) {
      continue;
    }

    if (arg === '-h' || arg === '--help') {
      showHelp = true;
      continue;
    }

    if (arg === '--check-only') {
      checkOnly = true;
      continue;
    }

    if (arg === '--no-local-rules') {
      noLocalRules = true;
      continue;
    }

    if (arg === '--include-tests') {
      includeTests = true;
      continue;
    }

    if (arg === '--strict') {
      strict = true;
      continue;
    }

    if (arg === '--out') {
      const nextVal = input.args[idx + 1];
      if (nextVal === undefined || nextVal.startsWith('--')) {
        throw new Error('--out 后面必须指定干净导出目录');
      }
      outDir = path.resolve(defaultRoot, nextVal.trim());
      idx += 1;
      continue;
    }

    if (arg.startsWith('--out=')) {
      outDir = path.resolve(defaultRoot, arg.slice('--out='.length).trim());
      continue;
    }

    if (arg === '--rules') {
      const nextVal = input.args[idx + 1];
      if (nextVal === undefined || nextVal.startsWith('--')) {
        throw new Error('--rules 后面必须指定本地规则文件路径');
      }
      rulesPath = path.resolve(defaultRoot, nextVal.trim());
      idx += 1;
      continue;
    }

    if (arg.startsWith('--rules=')) {
      rulesPath = path.resolve(defaultRoot, arg.slice('--rules='.length).trim());
      continue;
    }

    if (arg === '--source' || arg === '--dir') {
      const nextVal = input.args[idx + 1];
      if (nextVal === undefined || nextVal.startsWith('--')) {
        throw new Error(`${arg} 后面必须指定目录路径`);
      }
      sourceDir = path.resolve(defaultRoot, nextVal.trim());
      idx += 1;
      continue;
    }

    if (arg.startsWith('--source=')) {
      sourceDir = path.resolve(defaultRoot, arg.slice('--source='.length).trim());
      continue;
    }

    if (arg.startsWith('--dir=')) {
      sourceDir = path.resolve(defaultRoot, arg.slice('--dir='.length).trim());
      continue;
    }

    throw new Error(`不支持的导出参数：${arg}`);
  }

  if (!showHelp && !checkOnly && outDir === undefined) {
    throw new Error('缺少必需参数：请指定 --out <cleanDir> 或使用 --check-only');
  }

  return {
    sourceDir,
    outDir,
    rulesPath,
    noLocalRules,
    includeTests,
    strict,
    checkOnly,
    showHelp,
  };
}

/**
 * 尽量解析真实物理路径以拦截符号链接绕过，失败时回退原始路径。
 * @param dirPath 待解析目录路径。
 * @returns 解析后的物理路径或原路径。
 */
function tryRealpath(dirPath: string): string {
  try {
    return fs.realpathSync(dirPath);
  } catch {
    return path.resolve(dirPath);
  }
}

/**
 * 归一化路径以便跨平台判断父子目录关系（Windows 下忽略大小写）。
 * @param rawDir 原始绝对目录路径。
 * @returns 归一化目录字符串。
 */
function normalizeComparableDir(rawDir: string): string {
  const resolved = path.resolve(rawDir);
  if (process.platform === 'win32') return resolved.toLowerCase();

  return resolved;
}

/**
 * 判断 `candidateDir` 是否等于 `baseDir` 或位于其子路径下。
 * @param baseDir 基准目录。
 * @param candidateDir 待检查目录。
 * @returns 相等或位于内部返回 true。
 */
function isSameOrInsideDir(baseDir: string, candidateDir: string): boolean {
  const rel = path.relative(normalizeComparableDir(baseDir), normalizeComparableDir(candidateDir));
  if (rel === '') return true;

  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 若给定目录为 Git 仓库根目录，返回 `git ls-files -z --cached` 的受控相对文件路径列表；
 * 若非 Git 仓库根目录（如隔离单测沙箱或已导出目录）则返回 `undefined`。
 * @param rootDir 待探测目录绝对路径。
 * @returns 排序后的正斜杠相对路径数组，或 `undefined`。
 */
export function listGitTrackedFiles(rootDir: string): readonly string[] | undefined {
  const resolvedRoot = path.resolve(rootDir);
  const topRes = childProcess.spawnSync('git', ['-C', resolvedRoot, 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (topRes.status !== 0 || typeof topRes.stdout !== 'string') return undefined;

  const topLevel = topRes.stdout.trim();
  if (topLevel.length === 0) return undefined;

  if (normalizeComparableDir(tryRealpath(topLevel)) !== normalizeComparableDir(tryRealpath(resolvedRoot))) {
    return undefined;
  }

  const lsRes = childProcess.spawnSync('git', ['-C', resolvedRoot, 'ls-files', '-z', '--cached'], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  if (lsRes.status !== 0 || typeof lsRes.stdout !== 'string') {
    throw new Error(`git ls-files 执行失败：${String(lsRes.stderr ?? '').trim()}`);
  }

  return lsRes.stdout
    .split('\0')
    .map((item) => normalizeRelativePath(item))
    .filter((item) => item.length > 0)
    .sort((a, b) => a.localeCompare(b));
}

/**
 * 强校验本地规则文件未被任何所在 Git 仓库跟踪（`git ls-files --error-unmatch` 返回 0 时立即抛出致命错误）。
 * @param rulesFilePath 规则文件绝对路径。
 */
export function assertRulesFileNotGitTracked(rulesFilePath: string): void {
  const absPath = path.resolve(rulesFilePath);
  const parentDir = path.dirname(absPath);
  if (!fs.existsSync(parentDir)) return;

  const topRes = childProcess.spawnSync('git', ['-C', parentDir, 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (topRes.status !== 0 || typeof topRes.stdout !== 'string') return;

  const gitRoot = topRes.stdout.trim();
  if (gitRoot.length === 0) return;

  const relPath = normalizeRelativePath(path.relative(tryRealpath(gitRoot), tryRealpath(absPath)));
  if (relPath.startsWith('..') || path.isAbsolute(relPath)) return;

  const trackedRes = childProcess.spawnSync(
    'git',
    ['-C', gitRoot, 'ls-files', '--error-unmatch', '--', relPath],
    { encoding: 'utf8', windowsHide: true },
  );
  if (trackedRes.status === 0) {
    throw new Error('安全拦截：本地私有审计规则文件已被 git 跟踪（git ls-files 命中），请先 untrack 并加入 .gitignore！');
  }
}

/**
 * 校验并编译本地私有审计规则 JSON 对象。
 * @param rawJson 解析后的 JSON 值。
 * @param rawText 规则文件原始文本（用于计算不可逆摘要）。
 * @returns 编译后的规则集合与允许指纹表。
 */
export function compileLocalRulesConfig(rawJson: unknown, rawText: string): CompiledLocalRules {
  if (typeof rawJson !== 'object' || rawJson === null || Array.isArray(rawJson)) {
    throw new Error('本地审计规则文件必须为 JSON 对象');
  }
  const obj = rawJson as Record<string, unknown>;
  const extraRules: LeakPatternRule[] = [];
  let literalCount = 0;
  let regexCount = 0;

  if (obj.extraLiteralTerms !== undefined) {
    if (!Array.isArray(obj.extraLiteralTerms)) {
      throw new Error('本地审计规则 extraLiteralTerms 必须为字符串数组');
    }
    const rawTerms: readonly unknown[] = obj.extraLiteralTerms;
    for (let idx = 0; idx < rawTerms.length; idx += 1) {
      const term = rawTerms[idx];
      if (typeof term !== 'string' || term.trim().length < 3) {
        throw new Error(`本地审计规则 extraLiteralTerms[${String(idx)}] 必须为至少 3 字符的非空字符串`);
      }
      const trimmed = term.trim();
      const escaped = escapeRegExp(trimmed);
      let patternText = escaped;
      if (trimmed.includes('\\') || trimmed.includes('/')) {
        patternText = escaped.replace(/(?:\\\\|\/)+/gu, PATH_SEP_RE);
      }
      extraRules.push({
        id: `local-literal-${String(idx + 1)}`,
        category: 'local',
        severity: 'error',
        description: '本地私有字面量黑名单',
        pattern: new RegExp(patternText, 'giu'),
      });
      literalCount += 1;
    }
  }

  if (obj.extraRegexPatterns !== undefined) {
    if (!Array.isArray(obj.extraRegexPatterns)) {
      throw new Error('本地审计规则 extraRegexPatterns 必须为对象数组');
    }
    const rawPatterns: readonly unknown[] = obj.extraRegexPatterns;
    for (let idx = 0; idx < rawPatterns.length; idx += 1) {
      const entry = rawPatterns[idx];
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        throw new Error(`本地审计规则 extraRegexPatterns[${String(idx)}] 必须为对象`);
      }
      const rec = entry as Record<string, unknown>;
      let name = `local-regex-${String(idx + 1)}`;
      if (typeof rec.name === 'string' && rec.name.trim().length > 0) {
        name = rec.name.trim();
      }
      if (typeof rec.pattern !== 'string' || rec.pattern.length < 2) {
        throw new Error(`本地审计规则 extraRegexPatterns[${String(idx)}].pattern 非法`);
      }
      let rawFlags = 'u';
      if (typeof rec.flags === 'string') {
        rawFlags = rec.flags;
      }
      if (!/^[gimsu]*$/u.test(rawFlags)) {
        throw new Error(`本地审计规则 extraRegexPatterns[${String(idx)}].flags 非法`);
      }
      const dedupFlags = Array.from(new Set(`${rawFlags}g`.split(''))).join('');
      const compiled = new RegExp(rec.pattern, dedupFlags);
      extraRules.push({
        id: name,
        category: 'local',
        severity: 'error',
        description: '本地私有正则黑名单',
        pattern: compiled,
      });
      regexCount += 1;
    }
  }

  const allowlistSha256 = new Set<string>();
  if (obj.allowlistSha256 !== undefined) {
    if (!Array.isArray(obj.allowlistSha256)) {
      throw new Error('本地审计规则 allowlistSha256 必须为字符串数组');
    }
    const rawAllowlist: readonly unknown[] = obj.allowlistSha256;
    for (let idx = 0; idx < rawAllowlist.length; idx += 1) {
      const rawFp = rawAllowlist[idx];
      if (typeof rawFp !== 'string') {
        throw new Error(`本地审计规则 allowlistSha256[${String(idx)}] 必须为字符串`);
      }
      const normalized = rawFp.trim().toLowerCase().replace(/^v1:/u, '');
      if (!/^[0-9a-f]{8,64}$/u.test(normalized)) {
        throw new Error(`本地审计规则 allowlistSha256[${String(idx)}] 必须为 8~64 位十六进制指纹`);
      }
      allowlistSha256.add(normalized);
    }
  }

  return {
    rulesDigest8: sha256Hex(rawText).slice(0, 8),
    extraRules,
    allowlistSha256,
    literalCount,
    regexCount,
  };
}

/** 加载本地私有规则入参对象。 */
export interface LoadLocalRulesInput {
  readonly searchDir: string;      /** 优先探测的源/目标目录 */
  readonly rulesPath?: string;     /** 显式指定的规则路径（最高优先） */
  readonly noLocalRules?: boolean; /** 是否禁用自动加载 */
}

/**
 * 解析待加载的本地规则文件候选路径（显式 `--rules` > `JIMUBOTS_RELEASE_RULES` > 目录/仓根默认文件）。
 * @param input 规则查找目录与显式路径覆盖单对象入参。
 * @returns 解析出的绝对路径，或 `undefined` 表示未配置。
 */
function resolveLocalRulesCandidatePath(input: LoadLocalRulesInput): string | undefined {
  if (input.rulesPath !== undefined) {
    const resolved = path.resolve(input.rulesPath);
    if (!fs.existsSync(resolved)) {
      throw new Error('指定的 --rules 本地审计规则文件不存在');
    }
    return resolved;
  }

  const envPath = process.env.JIMUBOTS_RELEASE_RULES?.trim();
  if (envPath !== undefined && envPath.length > 0) {
    const resolved = path.resolve(envPath);
    if (!fs.existsSync(resolved)) {
      throw new Error('环境变量 JIMUBOTS_RELEASE_RULES 指向的规则文件不存在');
    }
    return resolved;
  }

  const dirDefault = path.join(path.resolve(input.searchDir), DEFAULT_LOCAL_RULES_FILENAME);
  if (fs.existsSync(dirDefault)) return dirDefault;

  const repoDefault = path.join(REPO_ROOT, DEFAULT_LOCAL_RULES_FILENAME);
  if (fs.existsSync(repoDefault)) return repoDefault;

  return undefined;
}

/**
 * 解析并加载可选的本地私有审计规则文件（严格拒绝加载已被 git 跟踪的文件）。
 * @param input 规则查找目录与显式路径覆盖单对象入参。
 * @returns 编译后的规则集合，若未配置且默认文件不存在则返回 `undefined`。
 */
export function loadLocalAuditRules(input: LoadLocalRulesInput): CompiledLocalRules | undefined {
  if (input.noLocalRules && input.rulesPath === undefined) return undefined;

  const candidatePath = resolveLocalRulesCandidatePath(input);
  if (candidatePath === undefined) return undefined;

  assertRulesFileNotGitTracked(candidatePath);
  const rawText = fs.readFileSync(candidatePath, 'utf8');
  const parsed: unknown = JSON.parse(rawText);
  return compileLocalRulesConfig(parsed, rawText);
}

/**
 * 判断某命中指纹或原始值指纹是否被本地 `allowlistSha256` 豁免。
 * @param input 完整命中指纹、匹配值哈希与允许集合。
 * @returns 允许豁免返回 true。
 */
function isAllowlistedFingerprint(input: {
  readonly hitSha256: string;
  readonly matchedText: string;
  readonly allowlist: ReadonlySet<string> | undefined;
}): boolean {
  if (input.allowlist === undefined || input.allowlist.size === 0) return false;

  const matchHash = sha256Hex(input.matchedText);
  for (const allowed of input.allowlist) {
    if (input.hitSha256 === allowed || input.hitSha256.startsWith(allowed)) return true;
    if (matchHash === allowed || matchHash.startsWith(allowed)) return true;
  }
  return false;
}

/**
 * 判断某行文本在当前文件上是否属于可安全放行的合成测试桩/常量引用。
 * @param input 相对路径、规则 ID、整行文本与是否允许合成测试桩豁免。
 * @returns 允许豁免返回 true，需作为泄露上报返回 false。
 */
function isAllowedSyntheticMatch(input: {
  readonly relativePath: string;
  readonly ruleId: string;
  readonly lineText: string;
  readonly allowSyntheticFixtures: boolean;
}): boolean {
  //M 放行 TypeScript 源码中纯大写常量名赋值（如 `api_key: ARCH_REDACTED_VALUE,`）。
  if (input.ruleId === 'secret-api-key-assignment' && TS_CONST_API_KEY_RE.test(input.lineText)) {
    return true;
  }

  if (!input.allowSyntheticFixtures) return false;
  if (!SYNTHETIC_FIXTURE_FILE_RE.test(input.relativePath)) return false;

  if (input.ruleId === 'secret-private-key' && SINGLE_LINE_PEM_TEST_RE.test(input.lineText)) {
    return true;
  }

  if (SYNTHETIC_EXEMPTABLE_SECRET_RULES.has(input.ruleId)) {
    return SYNTHETIC_MOCK_MARKER_RE.test(input.lineText);
  }

  return false;
}

/**
 * 若相对路径中的某段文件名本身命中规则，对该段进行哈希脱敏，避免日志回显敏感文件名。
 * @param input 原始正斜杠相对路径、生效规则全集与允许指纹表。
 * @returns 脱敏后的相对路径与文件名规则命中列表。
 */
function inspectAndRedactFilePath(input: {
  readonly relativePath: string;
  readonly rules: readonly LeakPatternRule[];
  readonly allowlist: ReadonlySet<string> | undefined;
}): { readonly safePath: string; readonly pathHits: readonly LeakHit[] } {
  const segments = input.relativePath.split('/');
  const sensitiveSegIndices = new Set<number>();
  const rawHits: Array<{
    readonly ruleId: string;
    readonly severity: LeakSeverity;
    readonly matchedText: string;
  }> = [];

  for (const rule of input.rules) {
    rule.pattern.lastIndex = 0;
    const match = rule.pattern.exec(input.relativePath);
    if (match === null) {
      continue;
    }
    const matchedText = match[0];
    rawHits.push({
      ruleId: `${rule.id}:filename`,
      severity: rule.severity,
      matchedText,
    });
    for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
      const seg = segments[segIdx] ?? '';
      rule.pattern.lastIndex = 0;
      if (rule.pattern.test(seg)) {
        sensitiveSegIndices.add(segIdx);
      }
    }
  }

  const safeSegments: string[] = [];
  for (let idx = 0; idx < segments.length; idx += 1) {
    const seg = segments[idx] ?? '';
    if (sensitiveSegIndices.has(idx)) {
      safeSegments.push(`[REDACTED#${sha256Hex(seg).slice(0, 8)}]`);
    }
    if (!sensitiveSegIndices.has(idx)) {
      safeSegments.push(seg);
    }
  }
  const safePath = safeSegments.join('/');

  const pathHits: LeakHit[] = [];
  for (const raw of rawHits) {
    const fp = computeHitFingerprint({
      ruleId: raw.ruleId,
      relativePath: safePath,
      matchedText: raw.matchedText,
    });
    if (isAllowlistedFingerprint({ hitSha256: fp, matchedText: raw.matchedText, allowlist: input.allowlist })) {
      continue;
    }
    pathHits.push({
      file: safePath,
      line: 0,
      ruleId: raw.ruleId,
      severity: raw.severity,
      sha256: fp,
      detail: formatRedactedHitDetail(raw.matchedText),
    });
  }

  return { safePath, pathHits };
}

/** 扫描目录防泄露入参对象。 */
export interface ScanDirectoryForLeaksInput {
  readonly rootDir: string;                      /** 待扫描目录绝对路径 */
  readonly allowSyntheticFixtures?: boolean;     /** 是否放行已审计的单测/教学合成桩（默认 true） */
  readonly enforceForbiddenPaths?: boolean;      /** 是否同时拦截残留的禁止内部目录与敏感文件（默认 true） */
  readonly includeTests?: boolean;               /** 是否将测试目录与测试文件纳入扫描（默认 false，按公开导出集扫描） */
  readonly rulesPath?: string;                   /** 可选显式本地私有规则文件路径 */
  readonly noLocalRules?: boolean;               /** 是否禁用自动加载本地私有规则 */
  readonly localRules?: CompiledLocalRules;      /** 可选已预编译的本地规则对象 */
}

/** 在 `--check-only` 非 git 盘面扫描时跳过的构建/缓存目录（不视作内部泄露）。 */
const CHECK_ONLY_TRANSIENT_DIRS = new Set<string>([
  '.git',
  'node_modules',
  'dist',
  'cache',
  'coverage',
  'apps/shell/src-tauri/target',
  'apps/workbench/dist',
]);

/**
 * 扫描单个文本行中的全部内置规则、本地规则与通用 IPv4（RFC1918 / Tailscale CGNAT）命中。
 * @param input 单行扫描上下文单对象入参。
 */
function scanTextLine(input: {
  readonly relativePath: string;
  readonly safePath: string;
  readonly lineNumber: number;
  readonly lineText: string;
  readonly rules: readonly LeakPatternRule[];
  readonly allowSyntheticFixtures: boolean;
  readonly allowlist: ReadonlySet<string> | undefined;
  readonly errorHits: LeakHit[];
  readonly paranoiaHits: LeakHit[];
}): void {
  const pushHit = (ruleId: string, severity: LeakSeverity, matchedText: string): void => {
    const fp = computeHitFingerprint({
      ruleId,
      relativePath: input.relativePath,
      matchedText,
    });
    if (isAllowlistedFingerprint({ hitSha256: fp, matchedText, allowlist: input.allowlist })) {
      return;
    }
    const hit: LeakHit = {
      file: input.safePath,
      line: input.lineNumber,
      ruleId,
      severity,
      sha256: fp,
      detail: formatRedactedHitDetail(matchedText),
    };
    if (severity === 'paranoia') {
      input.paranoiaHits.push(hit);
      return;
    }
    input.errorHits.push(hit);
  };

  //G 1. 数值化通用 IPv4 私网（RFC1918）与 Tailscale（100.64.0.0/10）检测（零私网字面量硬编码）。
  IPV4_TOKEN_RE.lastIndex = 0;
  let ipMatch: RegExpExecArray | null = IPV4_TOKEN_RE.exec(input.lineText);
  while (ipMatch !== null) {
    const a = Number.parseInt(ipMatch[1] ?? '', 10);
    const b = Number.parseInt(ipMatch[2] ?? '', 10);
    const c = Number.parseInt(ipMatch[3] ?? '', 10);
    const d = Number.parseInt(ipMatch[4] ?? '', 10);
    const cidrSuffix = ipMatch[5];
    if (a <= 255 && b <= 255 && c <= 255 && d <= 255) {
      const ipU32 = ipv4ToUint32(a, b, c, d);
      if (!isNetworkRangeCidrLiteral(ipU32, cidrSuffix)) {
        const isRfc1918 = matchesAnyCidr(ipU32, RFC1918_CIDRS);
        const isCgnat = matchesAnyCidr(ipU32, CGNAT_CIDRS);
        if (isRfc1918 || isCgnat) {
          const exemptNet = input.allowSyntheticFixtures
            && isSyntheticNetTestLine(input.relativePath, input.lineText);
          if (!exemptNet) {
            let ipRuleId = 'net-cgnat-ipv4';
            if (isRfc1918) {
              ipRuleId = 'internal-lan-subnet';
            }
            pushHit(ipRuleId, 'error', ipMatch[0]);
          }
        }
      }
    }
    ipMatch = IPV4_TOKEN_RE.exec(input.lineText);
  }

  //G 2. 逐条执行内置通用规则与本地私有规则。
  for (const rule of input.rules) {
    rule.pattern.lastIndex = 0;
    const match = rule.pattern.exec(input.lineText);
    if (match === null) {
      continue;
    }

    if (
      rule.category !== 'local'
      && isAllowedSyntheticMatch({
        relativePath: input.relativePath,
        ruleId: rule.id,
        lineText: input.lineText,
        allowSyntheticFixtures: input.allowSyntheticFixtures,
      })
    ) {
      continue;
    }

    //M 放行非系统盘单测合成路径与显式 SSRF 内网域名负向测试样例的 paranoia 降噪。
    if (
      rule.id === 'path-win-nonsystem-drive'
      && input.allowSyntheticFixtures
      && SYNTHETIC_FIXTURE_FILE_RE.test(input.relativePath)
    ) {
      continue;
    }
    if (
      rule.id === 'net-private-hostname'
      && input.allowSyntheticFixtures
      && isSyntheticNetTestLine(input.relativePath, input.lineText)
    ) {
      continue;
    }

    pushHit(rule.id, rule.severity, match[0]);
  }
}

/**
 * 扫描单个磁盘文件的路径、敏感文件类型与文本内容。
 * @param input 单文件扫描上下文单对象入参。
 */
function scanSingleFile(input: {
  readonly fullPath: string;
  readonly relativePath: string;
  readonly enforceForbiddenPaths: boolean;
  readonly allowSyntheticFixtures: boolean;
  readonly rules: readonly LeakPatternRule[];
  readonly allowlist: ReadonlySet<string> | undefined;
  readonly errorHits: LeakHit[];
  readonly paranoiaHits: LeakHit[];
}): void {
  if (
    input.enforceForbiddenPaths
    && isForbiddenRelativePath({ relativePath: input.relativePath, isDirectory: false })
  ) {
    const fp = computeHitFingerprint({
      ruleId: 'forbidden-secret-file',
      relativePath: input.relativePath,
      matchedText: input.relativePath,
    });
    input.errorHits.push({
      file: input.relativePath,
      line: 0,
      ruleId: 'forbidden-secret-file',
      severity: 'error',
      sha256: fp,
      detail: formatRedactedHitDetail(input.relativePath),
    });
    return;
  }

  const { safePath, pathHits } = inspectAndRedactFilePath({
    relativePath: input.relativePath,
    rules: input.rules,
    allowlist: input.allowlist,
  });
  for (const hit of pathHits) {
    if (hit.severity === 'paranoia') {
      input.paranoiaHits.push(hit);
      continue;
    }
    input.errorHits.push(hit);
  }

  const extLower = path.extname(input.relativePath).toLowerCase();
  if (BINARY_SKIP_EXTS.has(extLower)) return;

  const rawBuffer = fs.readFileSync(input.fullPath);
  const decodedText = decodeTextBuffer(rawBuffer);
  if (decodedText === undefined) return;

  const lines = decodedText.split(/\r?\n/u);
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const lineText = lines[lineIdx] ?? '';
    if (lineText.length === 0) {
      continue;
    }
    scanTextLine({
      relativePath: input.relativePath,
      safePath,
      lineNumber: lineIdx + 1,
      lineText,
      rules: input.rules,
      allowSyntheticFixtures: input.allowSyntheticFixtures,
      allowlist: input.allowlist,
      errorHits: input.errorHits,
      paranoiaHits: input.paranoiaHits,
    });
  }
}

/**
 * 扫描目录内全部文件的文件名与文本行（在 Git 仓库根目录优先使用 `git ls-files -z --cached`，避免未跟踪本地目录误报），
 * 检出所有私网 IP、Tailscale、API Key、PEM 私钥、用户绝对路径及外部本地私有黑名单命中。
 * @param input 扫描目录与规则配置单对象入参。
 * @returns 扫描统计、`error` 命中（`hits`）与 `paranoia` 命中（`paranoiaHits`）。
 */
export function scanDirectoryForLeaks(input: ScanDirectoryForLeaksInput): LeakScanResult {
  const rootDir = path.resolve(input.rootDir);
  if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
    throw new Error(`待扫描目录不存在：${path.basename(rootDir)}`);
  }

  const localRules = input.localRules ?? loadLocalAuditRules({
    searchDir: rootDir,
    rulesPath: input.rulesPath,
    noLocalRules: input.noLocalRules,
  });
  let rules: readonly LeakPatternRule[] = BUILTIN_LEAK_RULES;
  if (localRules !== undefined) {
    rules = [...BUILTIN_LEAK_RULES, ...localRules.extraRules];
  }
  const allowlist = localRules?.allowlistSha256;
  const allowSyntheticFixtures = input.allowSyntheticFixtures !== false;
  const enforceForbiddenPaths = input.enforceForbiddenPaths !== false;
  const includeTests = input.includeTests === true;
  const errorHits: LeakHit[] = [];
  const paranoiaHits: LeakHit[] = [];
  let scannedFileCount = 0;

  const trackedFiles = listGitTrackedFiles(rootDir);
  if (trackedFiles !== undefined) {
    for (const relativePath of trackedFiles) {
      if (!includeTests && isTestRelativePath(relativePath)) {
        continue;
      }
      const fullPath = path.join(rootDir, relativePath);
      if (!fs.existsSync(fullPath)) {
        continue;
      }
      const lstat = fs.lstatSync(fullPath);
      if (!lstat.isFile()) {
        continue;
      }
      scannedFileCount += 1;
      scanSingleFile({
        fullPath,
        relativePath,
        enforceForbiddenPaths,
        allowSyntheticFixtures,
        rules,
        allowlist,
        errorHits,
        paranoiaHits,
      });
    }
    return {
      rootDir,
      scannedFileCount,
      hits: errorHits,
      paranoiaHits,
      localRulesDigest8: localRules?.rulesDigest8,
    };
  }

  /**
   * 针对非 Git 仓库目录（例如导出产物目录或单测临时目录）执行确定性深度优先遍历。
   * @param currentDir 当前递归目录绝对路径。
   */
  function walkAndScan(currentDir: string): void {
    const dirEntries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of dirEntries) {
      const fullPath = path.join(currentDir, entry.name);
      const relativePath = normalizeRelativePath(path.relative(rootDir, fullPath));

      if (entry.isDirectory()) {
        if (
          CHECK_ONLY_TRANSIENT_DIRS.has(entry.name.toLowerCase())
          || CHECK_ONLY_TRANSIENT_DIRS.has(relativePath)
        ) {
          continue;
        }
        if (!includeTests && isTestRelativePath(relativePath)) {
          continue;
        }
        if (enforceForbiddenPaths && isForbiddenRelativePath({ relativePath, isDirectory: true })) {
          const fp = computeHitFingerprint({
            ruleId: 'forbidden-internal-dir',
            relativePath,
            matchedText: relativePath,
          });
          errorHits.push({
            file: relativePath,
            line: 0,
            ruleId: 'forbidden-internal-dir',
            severity: 'error',
            sha256: fp,
            detail: formatRedactedHitDetail(relativePath),
          });
          continue;
        }
        walkAndScan(fullPath);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }
      if (!includeTests && isTestRelativePath(relativePath)) {
        continue;
      }

      scannedFileCount += 1;
      scanSingleFile({
        fullPath,
        relativePath,
        enforceForbiddenPaths,
        allowSyntheticFixtures,
        rules,
        allowlist,
        errorHits,
        paranoiaHits,
      });
    }
  }

  walkAndScan(rootDir);
  return {
    rootDir,
    scannedFileCount,
    hits: errorHits,
    paranoiaHits,
    localRulesDigest8: localRules?.rulesDigest8,
  };
}

/**
 * 计算单文件 SHA-256 十六进制摘要。
 * @param filePath 磁盘文件绝对路径。
 * @returns 64 位小写十六进制 SHA-256。
 */
function computeFileSha256(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

/** 干净导出函数入参对象。 */
export interface ExportCleanReleaseInput {
  readonly sourceDir: string;                   /** 源仓库根目录 */
  readonly outDir: string;                      /** 干净导出目标根目录 */
  readonly allowSyntheticFixtures?: boolean;    /** 传给零泄露扫描器的合成桩开关（默认 true） */
  readonly includeTests?: boolean;              /** 是否包含测试目录与测试文件（默认 false，公开版排除测试） */
  readonly rulesPath?: string;                  /** 可选显式本地私有规则文件路径 */
  readonly noLocalRules?: boolean;              /** 是否禁用自动加载本地私有规则 */
}

/**
 * 沿最近现存祖先解析目标路径的物理真实位置（同时跟踪悬空符号链接），
 * 确保尚不存在的 `--out` 若位于指向源仓库或根目录的软链下时同样被精确拦截。
 * @param targetPath 待解析的目标路径。
 * @param depth 当前符号链接解引用递归深度。
 * @returns 物理规范化绝对路径。
 */
function resolveRealPathThroughExistingAncestor(targetPath: string, depth = 0): string {
  let candidate = path.resolve(targetPath);
  if (depth >= 16) return candidate;

  for (let hop = 0; hop < 16; hop += 1) {
    if (fs.existsSync(candidate)) return tryRealpath(candidate);

    let resolvedDangling = false;
    try {
      const lstat = fs.lstatSync(candidate);
      if (lstat.isSymbolicLink()) {
        candidate = path.resolve(path.dirname(candidate), fs.readlinkSync(candidate));
        resolvedDangling = true;
      }
    } catch {
      //G 目标尚不存在，继续向上查找最近现存祖先目录。
    }
    if (!resolvedDangling) {
      break;
    }
  }

  const tailSegments: string[] = [];
  let probe = candidate;
  while (!fs.existsSync(probe)) {
    let danglingTarget: string | undefined;
    try {
      const lstat = fs.lstatSync(probe);
      if (lstat.isSymbolicLink()) {
        danglingTarget = path.resolve(path.dirname(probe), fs.readlinkSync(probe));
      }
    } catch {
      //G 该级祖先目录尚不存在，继续回溯父目录。
    }
    if (danglingTarget !== undefined) {
      return resolveRealPathThroughExistingAncestor(path.join(danglingTarget, ...tailSegments), depth + 1);
    }

    const parent = path.dirname(probe);
    if (parent === probe) return candidate;

    tailSegments.unshift(path.basename(probe));
    probe = parent;
  }
  const realBase = tryRealpath(probe);
  return path.join(realBase, ...tailSegments);
}

/**
 * 守卫 `exportCleanRelease` 对 `--out` 的删除操作，拒绝文件系统根、源仓库本身、其祖先目录及内部子目录。
 * @param input 源仓库目录与目标导出目录。
 */
function assertSafeExportOutDir(input: { readonly sourceDir: string; readonly outDir: string }): void {
  const realSourceDir = resolveRealPathThroughExistingAncestor(input.sourceDir);
  const realOutDir = resolveRealPathThroughExistingAncestor(input.outDir);
  const parsedOutRoot = path.parse(input.outDir).root;
  const parsedRealOutRoot = path.parse(realOutDir).root;
  if (
    normalizeComparableDir(input.outDir) === normalizeComparableDir(parsedOutRoot)
    || normalizeComparableDir(realOutDir) === normalizeComparableDir(parsedRealOutRoot)
  ) {
    throw new Error('安全拦截：导出目录 --out 不能为文件系统根目录');
  }

  if (isSameOrInsideDir(input.outDir, input.sourceDir) || isSameOrInsideDir(realOutDir, realSourceDir)) {
    throw new Error('安全拦截：导出目录 --out 不能与源仓库目录相同或为其祖先目录');
  }
  if (isSameOrInsideDir(input.sourceDir, input.outDir) || isSameOrInsideDir(realSourceDir, realOutDir)) {
    throw new Error('安全拦截：导出目录 --out 不能位于源仓库目录内部');
  }
}

/**
 * 将源仓库按 `git ls-files -z --cached` 与严格排除规则干净导出到 `outDir`，
 * 生成 SHA-256 清单，并立刻运行零泄露门禁扫描。
 * @param input 源目录、目标目录与扫描配置单对象入参。
 * @returns 导出统计、SHA-256 清单与零泄露扫描命中结果。
 */
export function exportCleanRelease(input: ExportCleanReleaseInput): ExportCleanResult {
  const sourceDir = path.resolve(input.sourceDir);
  const outDir = path.resolve(input.outDir);

  if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
    throw new Error(`源仓库目录不存在：${path.basename(sourceDir)}`);
  }
  assertSafeExportOutDir({ sourceDir, outDir });

  //G 提前校验并加载本地私有规则（若规则文件被 git 跟踪，在触碰输出目录前立即阻断）。
  const localRules = loadLocalAuditRules({
    searchDir: sourceDir,
    rulesPath: input.rulesPath,
    noLocalRules: input.noLocalRules,
  });

  fs.rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  fs.mkdirSync(outDir, { recursive: true });

  const manifestEntries: ExportManifestEntry[] = [];
  let excludedEntryCount = 0;

  const copySingleFile = (srcPath: string, relativePath: string): void => {
    const destPath = path.join(outDir, relativePath);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(srcPath, destPath);
    const stat = fs.statSync(destPath);
    manifestEntries.push({
      relativePath,
      sizeBytes: stat.size,
      sha256: computeFileSha256(destPath),
    });
  };

  /**
   * 兼容非 Git 沙箱目录的确定性递归过滤复制。
   * @param currentSrcDir 当前遍历的源目录绝对路径。
   */
  const copyFilteredTree = (currentSrcDir: string): void => {
    const entries = fs.readdirSync(currentSrcDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const srcPath = path.join(currentSrcDir, entry.name);
      if (path.resolve(srcPath) === outDir) {
        excludedEntryCount += 1;
        continue;
      }

      const relativePath = normalizeRelativePath(path.relative(sourceDir, srcPath));
      if (entry.isDirectory()) {
        if (isExcludedRelativePath({ relativePath, isDirectory: true, includeTests: input.includeTests })) {
          excludedEntryCount += 1;
          continue;
        }
        copyFilteredTree(srcPath);
        continue;
      }

      if (!entry.isFile()) {
        excludedEntryCount += 1;
        continue;
      }

      if (isExcludedRelativePath({ relativePath, isDirectory: false, includeTests: input.includeTests })) {
        excludedEntryCount += 1;
        continue;
      }

      copySingleFile(srcPath, relativePath);
    }
  };

  const trackedFiles = listGitTrackedFiles(sourceDir);
  const usedGitLsFiles = trackedFiles !== undefined;

  if (trackedFiles !== undefined) {
    //G 严格基于 `git ls-files -z --cached` 复制，未跟踪的本地配置、抓包与编辑器目录绝不进入导出树。
    for (const relativePath of trackedFiles) {
      if (isExcludedRelativePath({ relativePath, isDirectory: false, includeTests: input.includeTests })) {
        excludedEntryCount += 1;
        continue;
      }
      const srcPath = path.join(sourceDir, relativePath);
      if (!fs.existsSync(srcPath)) {
        excludedEntryCount += 1;
        continue;
      }
      const lstat = fs.lstatSync(srcPath);
      if (!lstat.isFile()) {
        excludedEntryCount += 1;
        continue;
      }
      copySingleFile(srcPath, relativePath);
    }
  }
  if (trackedFiles === undefined) {
    copyFilteredTree(sourceDir);
  }

  //M 计算全量导出清单的确定性 SHA-256 总指纹，方便核对每次导出一致性。
  const manifestHash = crypto.createHash('sha256');
  for (const item of manifestEntries) {
    manifestHash.update(`${item.sha256}  ${item.relativePath}\n`);
  }
  const manifestDigest = manifestHash.digest('hex');

  //G 导出完成后立刻对导出目录执行全量零泄露门禁扫描。
  const scanResult = scanDirectoryForLeaks({
    rootDir: outDir,
    allowSyntheticFixtures: input.allowSyntheticFixtures,
    enforceForbiddenPaths: true,
    includeTests: input.includeTests,
    localRules,
    noLocalRules: true,
  });

  return {
    sourceDir,
    outDir,
    exportedFileCount: manifestEntries.length,
    excludedEntryCount,
    usedGitLsFiles,
    leakHits: scanResult.hits,
    paranoiaHits: scanResult.paranoiaHits,
    manifestDigest,
    manifestEntries,
  };
}

/**
 * 以严格脱敏格式打印命中明细（绝不回显原始匹配值或敏感源码行）。
 * @param hits 命中列表。
 * @param label 输出标签。
 */
function printRedactedHits(hits: readonly LeakHit[], label: string): void {
  if (hits.length === 0) return;

  console.error(`[export-clean] ${label} (${String(hits.length)}):`);
  for (const hit of hits.slice(0, 50)) {
    console.error(`  - ${hit.file}:${String(hit.line)} [${hit.ruleId}] ${hit.detail}`);
  }
  if (hits.length > 50) {
    console.error(`  ... 其余 ${String(hits.length - 50)} 条脱敏命中已折叠`);
  }
}

/**
 * CLI 主入口：支持 `--check-only` 门禁模式与 `--out <cleanDir>` 导出+门禁模式。
 */
function main(): void {
  const options = parseExportArgs({ args: process.argv.slice(2) });
  if (options.showHelp) {
    console.log(EXPORT_CLEAN_USAGE);
    return;
  }

  if (options.checkOnly) {
    const scanResult = scanDirectoryForLeaks({
      rootDir: options.sourceDir,
      allowSyntheticFixtures: true,
      enforceForbiddenPaths: true,
      includeTests: options.includeTests,
      rulesPath: options.rulesPath,
      noLocalRules: options.noLocalRules,
    });
    const leakCount = scanResult.hits.length;
    const paranoiaCount = scanResult.paranoiaHits.length;
    let rulesTag = '';
    if (scanResult.localRulesDigest8 !== undefined) {
      rulesTag = ` | local_rules=sha256:${scanResult.localRulesDigest8}`;
    }
    const summaryMetrics = `scanned_files=${String(scanResult.scannedFileCount)}${rulesTag}`
      + ` | LEAK_HITS=${String(leakCount)} | PARANOIA_HITS=${String(paranoiaCount)}`;
    const failed = leakCount > 0 || (options.strict && paranoiaCount > 0);

    if (paranoiaCount > 0) {
      printRedactedHits(scanResult.paranoiaHits, 'PARANOIA_HITS');
    }
    if (failed) {
      printRedactedHits(scanResult.hits, 'LEAK_HITS');
      console.error(`[export-clean] FAIL | ${summaryMetrics}`);
      process.exit(1);
    }

    console.log(`[export-clean] CHECK-ONLY PASS | ${summaryMetrics}`);
    return;
  }

  const targetOutDir = options.outDir;
  if (targetOutDir === undefined) {
    throw new Error('缺少 --out 输出目录参数');
  }

  const result = exportCleanRelease({
    sourceDir: options.sourceDir,
    outDir: targetOutDir,
    includeTests: options.includeTests,
    rulesPath: options.rulesPath,
    noLocalRules: options.noLocalRules,
  });
  const leakCount = result.leakHits.length;
  const paranoiaCount = result.paranoiaHits.length;
  let exportMode = 'fs-walk';
  if (result.usedGitLsFiles) {
    exportMode = 'git-ls-files';
  }
  console.log(`[export-clean] 导出模式=${exportMode} | 目标=${path.basename(result.outDir)}`);
  console.log(
    `[export-clean] 导出文件=${String(result.exportedFileCount)} | 排除条目=${String(result.excludedEntryCount)}`,
  );
  console.log(`[export-clean] MANIFEST_SHA256=${result.manifestDigest}`);
  console.log(`[export-clean] LEAK_HITS=${String(leakCount)}`);
  console.log(`[export-clean] PARANOIA_HITS=${String(paranoiaCount)}`);

  if (paranoiaCount > 0) {
    printRedactedHits(result.paranoiaHits, 'PARANOIA_HITS');
  }
  if (leakCount > 0 || (options.strict && paranoiaCount > 0)) {
    printRedactedHits(result.leakHits, 'LEAK_HITS');
    process.exit(1);
  }
}

if (import.meta.main) {
  try {
    main();
  } catch (err: unknown) {
    let detail = String(err);
    if (err instanceof Error) {
      detail = err.message;
    }
    console.error(`[export-clean] 失败：${detail}`);
    process.exit(1);
  }
}
