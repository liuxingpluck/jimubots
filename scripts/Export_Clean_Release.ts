/**
 * JimuBots 零泄露干净仓库导出与安全扫描门禁脚本：
 * 1. 从内部开发仓库干净导出可安全推送至私有/外部 GitHub 仓库与交付朋友测试的源码树；
 * 2. 严格排除一切内部协作记录、DSH 证书、自动化运维脚本、运行数据与本地密钥；
 * 3. 显式保留 CI Lint 与骨架门禁必需工具（`ztools/eslint-plugin-jimubots/` 与 `ztools/check-rules/`）；
 * 4. 对导出目录（或 `--check-only` 指定目录）逐文件名、逐行执行零泄露硬门禁扫描，命中即非零退出。
 *
 * 用法：
 *   bun scripts/Export_Clean_Release.ts --out <cleanDir> [--source <repoRoot>]
 *   bun scripts/Export_Clean_Release.ts --check-only [--dir <targetDir>]
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** 仓库根目录（当前脚本位于 scripts/ 下）。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** 强制排除的顶层目录名集合（任意层级命中均排除）。 */
export const EXCLUDED_DIR_NAMES = new Set<string>([
  '.git',            /** Git 版本库内部元数据 */
  'node_modules',    /** 第三方依赖目录（CI 通过 bun install 还原） */
  'dist',            /** 编译与打包输出目录 */
  'cache',           /** 本地临时缓存与构建中间产物 */
  'jimubotsData',    /** 本地运行时数据目录（含配置、日志与数据库） */
  'zohters',         /** 本地杂项与大安装包暂存目录 */
  'coverage',        /** 覆盖率报告输出目录 */
  'logs',            /** 本地运行日志目录 */
]);

/** 强制排除的相对仓库路径目录前缀清单（统一正斜杠）。 */
export const EXCLUDED_RELATIVE_DIRS: readonly string[] = [
  'docs/协作',                      /** 内部交接提示词、主机笔记与协作记录 */
  'docs/开发进度',                  /** 内部实机验收记录（含本机路径） */
  'ztools/dsh-control',             /** 内部 DSH CA 证书与控制脚本 */
  'ztools/wait-relay',              /** 内部中继守护脚本 */
  'ztools/checklist-worker',        /** 内部清单巡检脚本 */
  'ztools/sys-watch',               /** 内部主机监控脚本 */
  'apps/shell/src-tauri/target',    /** Rust 本地编译中间产物 */
  'apps/workbench/dist',            /** 工作台本地静态构建产物 */
];

/** 强制排除的内部特定相对文件路径清单（含内部路径或协同说明，不影响构建/CI）。 */
export const EXCLUDED_RELATIVE_FILES: readonly string[] = [
  'docs/WINDOWS_BIGBROTHER_COLLAB_GUIDE.md',    /** 内部多机协作说明（含本机路径与内网地址） */
  'apps/shell/README.md',                       /** 含本机共享 Rust 缓存绝对路径的开发说明 */
  '.test_runner.sh',                            /** 本地开发机单次测试封装脚本 */
];

/** 显式明确保留的 CI 规则与构建必需工具目录清单。 */
export const PRESERVED_ZTOOLS_DIRS: readonly string[] = [
  'ztools/eslint-plugin-jimubots',    /** ESLint 10 JM001~JM012 规则插件 */
  'ztools/check-rules',               /** 四件套骨架纯代码行数审计器 */
];

/** 强制排除的敏感或运行时文件扩展名正则。 */
const EXCLUDED_FILE_EXT_RE = new RegExp(
  '\\.(?:pem|key|p12|log|sqlite|sqlite3|sqlite-wal|sqlite-shm|db|db-wal|db-shm|exe|msi|deb|tsbuildinfo)$',
  'iu',
);

/** 强制排除的敏感文件名集合（小写归一化）。 */
const EXCLUDED_EXACT_FILENAMES = new Set<string>([
  'config.yaml',         /** 本地真实运行配置（config.example.yaml 正常保留） */
  'config.yml',          /** YAML 短后缀真实运行配置 */
  '.npmrc',              /** npm 私有源认证配置 */
  '.netrc',              /** 网络工具明文凭据配置 */
  'credentials.json',    /** 本地 JSON 凭据文件 */
  '.ds_store',           /** macOS Finder 元数据文件 */
  'thumbs.db',           /** Windows 缩略图缓存文件 */
]);

/** 跳过文本内容逐行正则扫描的纯二进制资源扩展名集合。 */
const BINARY_SKIP_EXTS = new Set<string>([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.icns', '.bmp',
  '.woff', '.woff2', '.ttf', '.otf', '.zip', '.tar', '.gz', '.dmg',
  '.pdf', '.mp3', '.mp4', '.wav', '.ogg', '.dll', '.so', '.dylib',
]);

/** 单条泄露检测规则定义。 */
interface LeakPatternRule {
  readonly id: string;                 /** 规则稳定标识 */
  readonly category: 'hard' | 'secret';/** hard=全仓绝不豁免，secret=真实密钥检测 */
  readonly description: string;        /** 中文规则说明 */
  readonly pattern: RegExp;            /** 检测正则表达式 */
}

/** 零泄露扫描规则全集（使用正则分组避免脚本自身字面量触发误报与 JM007）。 */
const LEAK_RULES: readonly LeakPatternRule[] = [
  {
    id: 'host-aidata-path',
    category: 'hard',
    description: '开发主机本地工程根目录路径',
    pattern: /[Ff]:[\\/]+ai(?:data)/iu,
  },
  {
    id: 'host-win-user-path',
    category: 'hard',
    description: 'Windows 个人用户目录路径',
    pattern: /[A-Za-z]:[\\/]+Users[\\/]+(?!runner\b|Public\b|Default\b|example\b|user\b)[^\\/\s"'`<>()|]+[\\/]/iu,
  },
  {
    id: 'host-mac-user-path',
    category: 'hard',
    description: 'macOS 个人用户目录路径',
    pattern: /\/Users\/(?!runner\b|Shared\b|example\b|user\b)[^/\s"'`<>()|]+\//u,
  },
  {
    id: 'host-linux-user-path',
    category: 'hard',
    description: 'Linux 个人用户目录路径',
    pattern: /\/home\/(?!runner\b|ubuntu\b|example\b|user\b)[a-z0-9._-]+\//iu,
  },
  {
    id: 'internal-lan-subnet',
    category: 'hard',
    description: '内部局域网私网 IP 地址',
    pattern: /\b192\.168\.200\.\d{1,3}\b/u,
  },
  {
    id: 'internal-dsh-ca',
    category: 'hard',
    description: '内部 DSH 桌面 CA 标识',
    pattern: /dsh-desktop(?:-)ca/iu,
  },
  {
    id: 'internal-dsh-token',
    category: 'secret',
    description: '疑似真实 apikey_ 令牌',
    pattern: /\bapikey_[0-9a-f_]{24,}\b/u,
  },
  {
    id: 'internal-feishu-app-id',
    category: 'secret',
    description: '疑似真实飞书应用 AppID',
    pattern: /\bcli_(?!0123456789abcdef\b)[0-9a-f]{16}\b/iu,
  },
  {
    id: 'internal-feishu-chat-id',
    category: 'secret',
    description: '疑似真实飞书群会话 ID',
    pattern: /\boc_[0-9a-f]{32}\b/iu,
  },
  {
    id: 'secret-sk-key',
    category: 'secret',
    description: '疑似真实 sk- 模型供应商密钥',
    pattern: /\bsk-(?!your[-_]|example[-_]|placeholder)[A-Za-z0-9_-]{16,}/u,
  },
  {
    id: 'secret-ghp-token',
    category: 'hard',
    description: 'GitHub 个人访问令牌（ghp_）',
    pattern: /\bghp_[A-Za-z0-9]{20,}/u,
  },
  {
    id: 'secret-github-pat',
    category: 'secret',
    description: 'GitHub 细粒度访问令牌（github_pat_）',
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/u,
  },
  {
    id: 'secret-aws-access-key',
    category: 'hard',
    description: 'AWS 访问密钥 ID（AKIA）',
    pattern: /\bAKIA[0-9A-Z]{16}\b/u,
  },
  {
    id: 'secret-private-key',
    category: 'secret',
    description: 'PEM 私钥头标记',
    pattern: /[-]{5}BEGIN [A-Z0-9 ]*PRIVATE KEY[-]{5}/u,
  },
  {
    id: 'secret-api-key-assignment',
    category: 'secret',
    description: '疑似明文 api_key 配置值',
    pattern: new RegExp(
      '["\']?api_key["\']?\\s*:\\s*["\']?'
        + '(?!\\$\\{|\\*{3}|(?:[a-z]+[_-])?your[_-]|example|test)[A-Za-z0-9_+/=-]{16,}',
      'iu',
    ),
  },
];

/** 允许包含显式脱敏测试桩或教学演示假密钥的路径正则。 */
const SYNTHETIC_FIXTURE_FILE_RE =
  /^(?:tests\/[^/]+\.test\.ts|apps\/playground\/(?:PayloadDiffAlgo|PlaygroundData)\.ts)$/u;

/** 显式标识单测/教学假密钥的占位词清单（高熵真实密钥如 sk-proj-... 仍会被拦截）。 */
const SYNTHETIC_MOCK_MARKERS: readonly string[] = [
  'sample', 'mock', 'stub', 'test', 'fake', 'dummy', 'redact', 'mask', 'leak', 'secret',
  'should-be', 'offline', 'old-key', 'new-key', '1234567890', '9876543210', 'abcdef',
  'abcd1234efgh5678', 'remote-hidden', '999999', '11111111', '22222222', 'v0831', 'v0834',
  'v0835', 'v0836', 'v08041', 'stage2', 'fork', 'dual-token', 'primary', 'backup', 'azure',
  'anthro', 'proxied', 'guard', 'chat-only', 'mediagen', 'cs-secret', 'jimumem',
  'host-secret', 'child-explicit', 'explicit-allowed', 'prod-original',
];

/** 显式标识单测/教学假密钥的占位词正则。 */
const SYNTHETIC_MOCK_MARKER_RE = new RegExp(`(?:${SYNTHETIC_MOCK_MARKERS.join('|')})`, 'iu');

/** 仅匹配纯 TypeScript 大写常量引用（如 `api_key: ARCH_REDACTED_VALUE,`），排除非密钥字面量误报。 */
const TS_CONST_API_KEY_RE = /api_key\s*:\s*[A-Z][A-Z0-9_]{8,}\s*[,}\n;]/u;

/** 仅匹配单行 PEM 脱敏测试夹具（不含真实多行私钥体）。 */
const SINGLE_LINE_PEM_TEST_RE = /^\s*['"][-]{5}BEGIN RSA PRIVATE KEY[-]{5}['"],?\s*$/u;

/** 单条泄露命中记录。 */
export interface LeakHit {
  readonly file: string;       /** 相对扫描根目录的正斜杠路径 */
  readonly line: number;       /** 命中行号（0 表示命中文件名或禁止目录/文件本身） */
  readonly ruleId: string;     /** 触发的规则 ID */
  readonly detail: string;     /** 脱敏摘要或命中文案 */
}

/** 扫描结果汇总。 */
export interface LeakScanResult {
  readonly rootDir: string;                /** 被扫描目录绝对路径 */
  readonly scannedFileCount: number;       /** 扫描文件总数 */
  readonly hits: readonly LeakHit[];       /** 命中的泄露记录清单 */
}

/** 干净导出与检查 CLI 参数对象。 */
export interface ExportCleanCliOptions {
  readonly sourceDir: string;      /** 源仓库根目录 */
  readonly outDir?: string;        /** 目标干净导出目录（checkOnly 时可省略） */
  readonly checkOnly: boolean;     /** 是否仅执行零泄露门禁扫描而不复制文件 */
  readonly showHelp: boolean;      /** 是否仅打印帮助信息 */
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
  readonly leakHits: readonly LeakHit[];                       /** 零泄露门禁命中清单 */
  readonly manifestDigest: string;                             /** 全量文件 SHA-256 清单总摘要 */
  readonly manifestEntries: readonly ExportManifestEntry[];    /** 逐文件 SHA-256 清单 */
}

/** CLI 帮助文本。 */
const EXPORT_CLEAN_USAGE = [
  '用法：',
  '  bun scripts/Export_Clean_Release.ts --out <cleanDir> [--source <repoRoot>]',
  '  bun scripts/Export_Clean_Release.ts --check-only [--dir <targetDir>]',
  '',
  '参数：',
  '  --out <dir>        导出干净源码树到指定目录并执行零泄露门禁扫描',
  '  --source <dir>     可选覆盖源仓库路径（默认当前仓库根目录）',
  '  --check-only       仅执行零泄露门禁扫描，不复制文件（CI 门禁使用）',
  '  --dir <dir>        配合 --check-only 指定待扫描目录（默认当前仓库根目录）',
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

/** 判定路径是否应当被排除的入参对象。 */
export interface ExclusionCheckInput {
  readonly relativePath: string;    /** 相对仓库根目录路径 */
  readonly isDirectory: boolean;    /** 当前条目是否为目录 */
}

/**
 * 判断相对仓库路径是否命中干净导出排除规则（确保显式保留 `ztools/eslint-plugin-jimubots/` 与 `ztools/check-rules/`）。
 * @param input 相对路径与目录标志单对象入参。
 * @returns 应排除返回 true，应保留导出返回 false。
 */
export function isExcludedRelativePath(input: ExclusionCheckInput): boolean {
  const normalized = normalizeRelativePath(input.relativePath);
  if (normalized.length === 0 || normalized === '.') return false;

  const segments = normalized.split('/');
  for (const segment of segments) {
    if (EXCLUDED_DIR_NAMES.has(segment)) return true;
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
  if (lowerBase === '.env' || lowerBase.startsWith('.env.')) return true;
  if (EXCLUDED_FILE_EXT_RE.test(lowerBase)) return true;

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
    checkOnly,
    showHelp,
  };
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

  //M 仅允许 SSRF 红队单测使用 RFC1918 网关测试占位地址（绝不放行真实内网主机地址）。
  if (
    input.ruleId === 'internal-lan-subnet'
    && input.relativePath === 'tests/Security_RedTeam.test.ts'
    && /192\.168\.200\.1:/u.test(input.lineText)
  ) {
    return true;
  }

  if (!SYNTHETIC_FIXTURE_FILE_RE.test(input.relativePath)) return false;

  if (input.ruleId === 'secret-private-key' && SINGLE_LINE_PEM_TEST_RE.test(input.lineText)) {
    return true;
  }

  if (
    input.ruleId === 'secret-sk-key'
    || input.ruleId === 'secret-api-key-assignment'
    || input.ruleId === 'secret-github-pat'
  ) {
    return SYNTHETIC_MOCK_MARKER_RE.test(input.lineText);
  }

  return false;
}

/** 扫描目录防泄露入参对象。 */
export interface ScanDirectoryForLeaksInput {
  readonly rootDir: string;                      /** 待扫描目录绝对路径 */
  readonly allowSyntheticFixtures?: boolean;     /** 是否放行已审计的单测/教学合成桩（默认 true） */
  readonly enforceForbiddenPaths?: boolean;      /** 是否同时拦截残留的禁止内部目录与敏感文件（默认 true） */
}

/** 在 `--check-only` 扫描时天然跳过的非版本库构建/缓存目录（不视作内部泄露）。 */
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
 * 递归扫描目录内每个文件名与文本行，检出所有个人路径、内网 IP、内部标识与真实密钥泄露。
 * @param input 扫描目录与严格度选项单对象入参。
 * @returns 扫描统计与全部命中记录。
 */
export function scanDirectoryForLeaks(input: ScanDirectoryForLeaksInput): LeakScanResult {
  const rootDir = path.resolve(input.rootDir);
  if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
    throw new Error(`待扫描目录不存在：${rootDir}`);
  }

  const allowSyntheticFixtures = input.allowSyntheticFixtures !== false;
  const enforceForbiddenPaths = input.enforceForbiddenPaths !== false;
  const hits: LeakHit[] = [];
  let scannedFileCount = 0;

  /**
   * 深度优先遍历目录树并逐项执行路径/文件名/文本内容审计。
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
        if (CHECK_ONLY_TRANSIENT_DIRS.has(entry.name) || CHECK_ONLY_TRANSIENT_DIRS.has(relativePath)) {
          continue;
        }
        if (enforceForbiddenPaths && isExcludedRelativePath({ relativePath, isDirectory: true })) {
          hits.push({
            file: relativePath,
            line: 0,
            ruleId: 'forbidden-internal-dir',
            detail: `检测到禁止出现在干净发布包中的内部目录：${relativePath}`,
          });
          continue;
        }
        walkAndScan(fullPath);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      scannedFileCount += 1;

      //G 拦截本不该存在于干净仓内的敏感文件（如 config.yaml、.pem、.env、.sqlite）。
      if (enforceForbiddenPaths && isExcludedRelativePath({ relativePath, isDirectory: false })) {
        hits.push({
          file: relativePath,
          line: 0,
          ruleId: 'forbidden-secret-file',
          detail: `检测到禁止导出的敏感或内部文件：${relativePath}`,
        });
        continue;
      }

      //G 校验相对路径及文件名本身是否泄露个人路径或内部标识。
      for (const rule of LEAK_RULES) {
        if (rule.pattern.test(relativePath)) {
          hits.push({
            file: relativePath,
            line: 0,
            ruleId: `${rule.id}:filename`,
            detail: `文件名命中 ${rule.description}`,
          });
        }
      }

      const extLower = path.extname(entry.name).toLowerCase();
      if (BINARY_SKIP_EXTS.has(extLower)) {
        continue;
      }

      const rawBuffer = fs.readFileSync(fullPath);
      //M 跳过包含 NUL 字节的未知二进制文件，避免乱码误报。
      if (rawBuffer.includes(0)) {
        continue;
      }

      const lines = rawBuffer.toString('utf8').split(/\r?\n/u);
      for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
        const lineText = lines[lineIdx] ?? '';
        for (const rule of LEAK_RULES) {
          if (!rule.pattern.test(lineText)) {
            continue;
          }
          const exempted = isAllowedSyntheticMatch({
            relativePath,
            ruleId: rule.id,
            lineText,
            allowSyntheticFixtures,
          });
          if (exempted) {
            continue;
          }
          hits.push({
            file: relativePath,
            line: lineIdx + 1,
            ruleId: rule.id,
            detail: `${rule.description} | ${lineText.trim().slice(0, 96)}`,
          });
        }
      }
    }
  }

  walkAndScan(rootDir);
  return {
    rootDir,
    scannedFileCount,
    hits,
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
 * 尽量解析真实物理路径以拦截符号链接绕过，失败时回退原始路径。
 * @param dirPath 待解析目录路径。
 * @returns 解析后的物理路径或原路径。
 */
function tryRealpath(dirPath: string): string {
  try {
    return fs.realpathSync(dirPath);
  } catch {
    return dirPath;
  }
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
    throw new Error(`安全拦截：导出目录 --out 不能为文件系统根目录：${input.outDir}`);
  }

  if (isSameOrInsideDir(input.outDir, input.sourceDir) || isSameOrInsideDir(realOutDir, realSourceDir)) {
    throw new Error('安全拦截：导出目录 --out 不能与源仓库目录相同或为其祖先目录');
  }
  if (isSameOrInsideDir(input.sourceDir, input.outDir) || isSameOrInsideDir(realSourceDir, realOutDir)) {
    throw new Error('安全拦截：导出目录 --out 不能位于源仓库目录内部');
  }
}

/**
 * 将源仓库按严格排除规则干净导出到 `outDir`，生成 SHA-256 清单，并立刻运行零泄露门禁扫描。
 * @param input 源目录、目标目录与扫描配置单对象入参。
 * @returns 导出统计、SHA-256 清单与零泄露扫描命中结果。
 */
export function exportCleanRelease(input: ExportCleanReleaseInput): ExportCleanResult {
  const sourceDir = path.resolve(input.sourceDir);
  const outDir = path.resolve(input.outDir);

  if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
    throw new Error(`源仓库目录不存在：${sourceDir}`);
  }
  assertSafeExportOutDir({ sourceDir, outDir });

  fs.rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  fs.mkdirSync(outDir, { recursive: true });

  const manifestEntries: ExportManifestEntry[] = [];
  let excludedEntryCount = 0;

  /**
   * 递归复制非排除文件并累加 SHA-256 清单。
   * @param currentSrcDir 当前遍历的源目录绝对路径。
   */
  function copyFilteredTree(currentSrcDir: string): void {
    const entries = fs.readdirSync(currentSrcDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const srcPath = path.join(currentSrcDir, entry.name);
      //G 避免导出目录恰好位于源目录子路径（如 cache/clean-export-test）时产生自递归复制。
      if (path.resolve(srcPath) === outDir) {
        excludedEntryCount += 1;
        continue;
      }

      const relativePath = normalizeRelativePath(path.relative(sourceDir, srcPath));
      if (entry.isDirectory()) {
        if (isExcludedRelativePath({ relativePath, isDirectory: true })) {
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

      if (isExcludedRelativePath({ relativePath, isDirectory: false })) {
        excludedEntryCount += 1;
        continue;
      }

      const destPath = path.join(outDir, relativePath);
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.copyFileSync(srcPath, destPath);
      const stat = fs.statSync(destPath);
      manifestEntries.push({
        relativePath,
        sizeBytes: stat.size,
        sha256: computeFileSha256(destPath),
      });
    }
  }

  copyFilteredTree(sourceDir);

  //M 计算全量导出清单的确定性 SHA-256 总指纹，方便核对每次导出一致性。
  const manifestHash = crypto.createHash('sha256');
  for (const item of manifestEntries) {
    manifestHash.update(`${item.sha256}  ${item.relativePath}\n`);
  }
  const manifestDigest = manifestHash.digest('hex');

  //G 导出完成后立刻执行全量零泄露门禁扫描。
  const scanResult = scanDirectoryForLeaks({
    rootDir: outDir,
    allowSyntheticFixtures: input.allowSyntheticFixtures,
    enforceForbiddenPaths: true,
  });

  return {
    sourceDir,
    outDir,
    exportedFileCount: manifestEntries.length,
    excludedEntryCount,
    leakHits: scanResult.hits,
    manifestDigest,
    manifestEntries,
  };
}

/**
 * 打印泄露命中明细并使 CLI 以非零状态码退出。
 * @param hits 泄露命中列表。
 */
function reportLeakHitsAndExit(hits: readonly LeakHit[]): void {
  console.error(`[export-clean] FAIL: LEAK_HITS=${String(hits.length)} — 检测到疑似内部/敏感信息泄露！`);
  for (const hit of hits.slice(0, 50)) {
    console.error(`  - ${hit.file}:${String(hit.line)} [${hit.ruleId}] ${hit.detail}`);
  }
  if (hits.length > 50) {
    console.error(`  ... 其余 ${String(hits.length - 50)} 条命中已折叠`);
  }
  process.exit(1);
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
    });
    if (scanResult.hits.length > 0) {
      reportLeakHitsAndExit(scanResult.hits);
      return;
    }
    console.log(
      `[export-clean] CHECK-ONLY PASS | scanned_files=${String(scanResult.scannedFileCount)} | LEAK_HITS=0`,
    );
    return;
  }

  const targetOutDir = options.outDir;
  if (targetOutDir === undefined) {
    throw new Error('缺少 --out 输出目录参数');
  }

  const result = exportCleanRelease({
    sourceDir: options.sourceDir,
    outDir: targetOutDir,
  });
  console.log(`[export-clean] 源仓库：${result.sourceDir}`);
  console.log(`[export-clean] 输出目录：${result.outDir}`);
  console.log(
    `[export-clean] 导出文件=${String(result.exportedFileCount)} | 排除条目=${String(result.excludedEntryCount)}`,
  );
  console.log(`[export-clean] MANIFEST_SHA256=${result.manifestDigest}`);
  console.log(`[export-clean] LEAK_HITS=${String(result.leakHits.length)}`);

  if (result.leakHits.length > 0) {
    reportLeakHitsAndExit(result.leakHits);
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
