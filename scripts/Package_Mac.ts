/**
 * JimuBots macOS 便携版与 `.app` 产物干净组装脚本（供 macOS CI Runner 或本地 macOS 打包调用）：
 * 1. 组装完全干净的便携目录（`runtime/jimubots-server` + `web/checklist/knowledge/playground` + `docs/architecture-map.html`）；
 * 2. 创建零本地密钥的 `jimubotsData/`，预置 `config.example.yaml` 模板与同源干净 `config.yaml`（零命令行开箱即用）；
 * 3. 复制 `web/public/SKILL.md` 至发行包根目录，可选将构建出的 `*.app` 同步入包并向 `*.app/Contents/Resources/runtime/` 注入后端、静态资源与配置模板；
 * 4. 在 macOS 上自动执行 `chmod +x` 可执行权限校验与无头 `./jimubots-server version` 冒烟验证。
 *
 * 用法：
 *   bun scripts/Package_Mac.ts --out <stageDir> [--arch arm64|x64] [--app-bundle <path/to/app>] [--skip-smoke]
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** 仓库根目录（当前脚本位于 scripts/ 下）。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** macOS 后端单文件可执行程序名（严格无 `.exe` 后缀）。 */
export const MAC_SERVER_BINARY_NAME = 'jimubots-server';

/** 需要同步到 `runtime/` 的静态前端产物目录清单。 */
export const MAC_STATIC_SUBDIRS = ['web', 'checklist', 'knowledge', 'playground'] as const;

/** 支持的 macOS CPU 架构类型。 */
export type MacTargetArch = 'arm64' | 'x64';

/** 解析后的 macOS 打包命令行参数。 */
export interface PackageMacCliOptions {
  readonly outDir: string;                 /** 干净输出暂存目录绝对路径 */
  readonly sourceDistDir: string;          /** 源 dist 构建产物目录 */
  readonly repoRoot: string;               /** 仓库根目录绝对路径 */
  readonly arch: MacTargetArch;            /** 目标 macOS 架构（arm64 或 x64） */
  readonly appBundlePath?: string;         /** 可选 Tauri `.app` 产物路径 */
  readonly skipSmoke: boolean;             /** 是否跳过无头二进制冒烟验证 */
  readonly skipMissingStatic: boolean;     /** 是否允许跳过缺失的静态前端目录 */
  readonly showHelp: boolean;              /** 是否仅打印帮助信息 */
}

/** 单个 macOS 静态目录组装摘要。 */
export interface StagedStaticSummary {
  readonly subdir: string;        /** 前端子目录名称 */
  readonly destPath: string;      /** 输出目标目录路径 */
  readonly fileCount: number;     /** 复制文件总数 */
  readonly totalBytes: number;    /** 复制总字节数 */
}

/** macOS 打包输出结果汇总。 */
export interface PackageMacResult {
  readonly outDir: string;                                  /** 打包暂存根目录 */
  readonly arch: MacTargetArch;                             /** 目标架构标识 */
  readonly serverBinaryPath: string;                        /** 落盘的 jimubots-server 绝对路径 */
  readonly serverSizeBytes: number;                         /** 后端二进制字节大小 */
  readonly serverSha256: string;                            /** 后端二进制 SHA-256 摘要 */
  readonly stagedStaticDirs: readonly StagedStaticSummary[];/** 已组装的静态前端目录清单 */
  readonly skippedStaticDirs: readonly string[];            /** 跳过的缺失静态目录名 */
  readonly docsCopied: boolean;                             /** 是否同步 docs/architecture-map.html */
  readonly skillMdCopied: boolean;                          /** 是否同步根级 SKILL.md */
  readonly appBundleCopiedPath?: string;                    /** 若传入 .app，记录落盘路径 */
  readonly dataDirEntries: readonly string[];               /** 校验后的 jimubotsData/ 条目清单 */
  readonly readmePath: string;                              /** 首次运行说明 README-macOS.txt 路径 */
  readonly smokeVersionOutput: string;                      /** 无头冒烟 version 输出或跳过标记 */
}

/** CLI 帮助文本。 */
const PACKAGE_MAC_USAGE = [
  '用法：',
  '  bun scripts/Package_Mac.ts --out <stageDir> [--arch arm64|x64] [--app-bundle <path>] [--skip-smoke]',
  '',
  '参数：',
  '  --out <dir>            指定 macOS 干净打包输出目录（默认 dist/mac-release）',
  '  --dist <dir>           可选覆盖源 dist 构建目录（默认 <repo>/dist）',
  '  --arch arm64|x64       指定 macOS 架构标签（默认 arm64）',
  '  --app-bundle <path>    可选传入 Tauri 生成的 *.app 目录并内置 runtime/',
  '  --skip-smoke           跳过无头 `./jimubots-server version` 冒烟校验',
  '  --skip-missing         允许跳过尚未构建的静态前端子目录',
  '  -h, --help             显示本帮助信息',
].join('\n');

/**
 * 校验并返回规范化 macOS 架构标识。
 * @param rawArch 原始架构文本。
 * @returns `'arm64'` 或 `'x64'`。
 */
function parseMacArch(rawArch: string): MacTargetArch {
  const normalized = rawArch.trim().toLowerCase();
  if (normalized === 'arm64' || normalized === 'aarch64') return 'arm64';
  if (normalized === 'x64' || normalized === 'x86_64') return 'x64';

  throw new Error(`不支持的 macOS 架构 --arch：${rawArch}（仅支持 arm64 或 x64）`);
}

/** 解析 `scripts/Package_Mac.ts` 命令行参数入参对象。 */
export interface ParsePackageMacArgsInput {
  readonly args: readonly string[];    /** 命令行参数切片 */
  readonly repoRoot?: string;          /** 可选仓库根目录覆盖 */
}

/**
 * 解析并校验 macOS 打包命令行参数（遵循 `#783` 单对象入参）。
 * @param input 参数数组与可选仓库根目录。
 * @returns 归一化打包参数对象。
 */
export function parsePackageMacArgs(input: ParsePackageMacArgsInput): PackageMacCliOptions {
  const repoRoot = path.resolve(input.repoRoot ?? REPO_ROOT);
  let rawOut = path.join(repoRoot, 'dist', 'mac-release');
  let rawDist = path.join(repoRoot, 'dist');
  let arch: MacTargetArch = 'arm64';
  let appBundlePath: string | undefined;
  let skipSmoke = false;
  let skipMissingStatic = false;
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

    if (arg === '--skip-smoke') {
      skipSmoke = true;
      continue;
    }

    if (arg === '--skip-missing') {
      skipMissingStatic = true;
      continue;
    }

    if (arg === '--out') {
      const nextVal = input.args[idx + 1];
      if (nextVal === undefined || nextVal.startsWith('--')) {
        throw new Error('--out 后面必须指定输出目录');
      }
      rawOut = nextVal;
      idx += 1;
      continue;
    }

    if (arg.startsWith('--out=')) {
      rawOut = arg.slice('--out='.length);
      continue;
    }

    if (arg === '--dist') {
      const nextVal = input.args[idx + 1];
      if (nextVal === undefined || nextVal.startsWith('--')) {
        throw new Error('--dist 后面必须指定源构建目录');
      }
      rawDist = nextVal;
      idx += 1;
      continue;
    }

    if (arg.startsWith('--dist=')) {
      rawDist = arg.slice('--dist='.length);
      continue;
    }

    if (arg === '--arch') {
      const nextVal = input.args[idx + 1];
      if (nextVal === undefined || nextVal.startsWith('--')) {
        throw new Error('--arch 后面必须指定 arm64 或 x64');
      }
      arch = parseMacArch(nextVal);
      idx += 1;
      continue;
    }

    if (arg.startsWith('--arch=')) {
      arch = parseMacArch(arg.slice('--arch='.length));
      continue;
    }

    if (arg === '--app-bundle') {
      const nextVal = input.args[idx + 1];
      if (nextVal === undefined || nextVal.startsWith('--')) {
        throw new Error('--app-bundle 后面必须指定 *.app 路径');
      }
      appBundlePath = path.resolve(repoRoot, nextVal.trim());
      idx += 1;
      continue;
    }

    if (arg.startsWith('--app-bundle=')) {
      appBundlePath = path.resolve(repoRoot, arg.slice('--app-bundle='.length).trim());
      continue;
    }

    throw new Error(`不支持的打包参数：${arg}`);
  }

  const trimmedOut = rawOut.trim();
  if (trimmedOut.length === 0) {
    throw new Error('--out 输出目录不能为空');
  }

  return {
    outDir: path.resolve(repoRoot, trimmedOut),
    sourceDistDir: path.resolve(repoRoot, rawDist.trim()),
    repoRoot,
    arch,
    appBundlePath,
    skipSmoke,
    skipMissingStatic,
    showHelp,
  };
}

/**
 * 计算磁盘文件 SHA-256 十六进制摘要。
 * @param filePath 目标文件路径。
 * @returns 64 位小写十六进制 SHA-256。
 */
function computeFileSha256(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

/**
 * 递归统计目录内文件数量与总字节大小。
 * @param dirPath 目录绝对路径。
 * @returns 文件个数与总字节数。
 */
function getDirectoryStats(dirPath: string): { readonly fileCount: number; readonly totalBytes: number } {
  let fileCount = 0;
  let totalBytes = 0;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      const nested = getDirectoryStats(fullPath);
      fileCount += nested.fileCount;
      totalBytes += nested.totalBytes;
      continue;
    }
    if (entry.isFile()) {
      fileCount += 1;
      totalBytes += fs.statSync(fullPath).size;
    }
  }
  return { fileCount, totalBytes };
}

/**
 * 校验打包产物中的 `jimubotsData/` 严格仅含 `config.example.yaml` 与同源干净 `config.yaml`，
 * 零本地密钥、数据库或日志泄露，同时保障零命令行首次启动即加载全量内置插件与 `peer-node`。
 * @param dataDir 暂存包内的 `jimubotsData` 目录路径。
 * @returns 目录内的条目列表（严格为 `['config.example.yaml', 'config.yaml']`）。
 */
export function verifyCleanMacDataDir(dataDir: string): readonly string[] {
  if (!fs.existsSync(dataDir) || !fs.statSync(dataDir).isDirectory()) {
    throw new Error(`macOS 打包自检失败：缺少 jimubotsData 目录（${dataDir}）`);
  }
  const entries = fs.readdirSync(dataDir).sort();
  if (entries.length !== 2 || entries[0] !== 'config.example.yaml' || entries[1] !== 'config.yaml') {
    throw new Error(
      `macOS 打包零泄露门禁失败：jimubotsData 必须仅包含 [config.example.yaml, config.yaml]，实际为 [${entries.join(', ')}]`,
    );
  }
  const exampleContent = fs.readFileSync(path.join(dataDir, 'config.example.yaml'), 'utf8');
  const seededContent = fs.readFileSync(path.join(dataDir, 'config.yaml'), 'utf8');
  if (seededContent !== exampleContent) {
    throw new Error('macOS 打包零泄露门禁失败：jimubotsData/config.yaml 必须与零密钥模板 config.example.yaml 完全一致');
  }
  return entries;
}

/**
 * 生成面向 macOS 便携包用户的清晰首次运行说明文档（处理未公证签名 Gatekeeper 提示）。
 * @param arch 目标 macOS 架构标识。
 * @returns README-macOS.txt 全文。
 */
export function buildMacFirstRunReadme(arch: MacTargetArch): string {
  return [
    `JimuBots（积木AI）macOS 便携版使用说明 (${arch})`,
    '================================================',
    '',
    '一、首次打开解除 macOS 安全隔离提示（未公证预览包必读）',
    '1. 方式 A（推荐，鼠标操作）：',
    '   - 在访达中右键点击「积木AI.app」-> 选择「打开」-> 在弹窗中再次点击「打开」。',
    '   - 若提示「已损坏，无法打开」，请使用方式 B 清除下载隔离属性。',
    '2. 方式 B（终端一行命令）：',
    '   xattr -cr "积木AI.app"',
    '   xattr -cr ./runtime/jimubots-server',
    '',
    '二、开箱即用与零命令行接入（已预置零密钥 config.yaml）',
    '1. 本目录 jimubotsData/config.yaml 已由零密钥模板 config.example.yaml 预置完成，全量插件与 peer-node 默认就绪，无需手动复制。',
    '2. 启动桌面端：双击「积木AI.app」；如需接入远端友机（Spoke 零命令行），打开界面进入「节点 / 导入」粘贴管理员邀请链接即可。',
    '3. 或无头命令行启动后端：',
    '   ./runtime/jimubots-server serve --data ./jimubotsData --host 127.0.0.1 --port 30186',
    '   启动后浏览器访问：http://127.0.0.1:30186/',
    '4. 本包根目录附带 SKILL.md（亦可访问 http://127.0.0.1:30186/SKILL.md）供本地外部 Agent 自动控管。',
    '',
    '三、安全说明',
    '- 本发行包不含任何内部配置、API 密钥或本地数据库，所有运行数据均保存在本目录 jimubotsData/ 中。',
    '- 默认仅监听本机回环 127.0.0.1:30186，不对外暴露局域网端口。',
    '',
  ].join('\n');
}

/**
 * 生成面向 macOS DMG 拖拽安装包的首次运行说明文档（路径严格与 `.app` 安装结构一致）。
 * @param arch 目标 macOS 架构标识。
 * @returns DMG 根目录 README-macOS.txt 全文。
 */
export function buildMacDmgReadme(arch: MacTargetArch): string {
  return [
    `JimuBots（积木AI）macOS DMG 安装说明 (${arch})`,
    '================================================',
    '',
    '一、安装与解除首次打开隔离提示（未公证预览包必读）',
    '1. 将「积木AI.app」拖入右侧「Applications（应用程序）」文件夹。',
    '2. 首次启动若提示「无法验证开发者」或「已损坏，无法打开」，任选其一放行：',
    '   - 方式 A（终端一行命令，推荐）：',
    '     xattr -cr "/Applications/积木AI.app"',
    '   - 方式 B（鼠标操作）：在「应用程序」中右键点击「积木AI.app」->「打开」-> 弹窗再次点击「打开」。',
    '',
    '二、数据目录与零命令行首次配置',
    '1. 后端运行时已内置于：/Applications/积木AI.app/Contents/Resources/runtime/',
    '2. 应用数据与配置保存在：~/Library/Application Support/JimuBots/jimubotsData/',
    '   （如需参考模板，可查看 /Applications/积木AI.app/Contents/Resources/runtime/config.example.yaml）',
    '3. 双击启动后，可直接在界面设置中填写模型供应商 API Key，或进入「节点 / 导入」粘贴邀请链接零命令行接入远端 Hub。',
    '4. 本地外部 Agent 控管接口说明见本 DMG 根目录 SKILL.md 或访问 http://127.0.0.1:30186/SKILL.md。',
    '',
    '三、安全说明',
    '- 本安装包零内置密钥、零历史数据，默认仅监听本机回环 127.0.0.1:30186。',
    '',
  ].join('\n');
}

/**
 * 在非 Windows 平台验证后端二进制具备可执行位，并在 macOS 上运行无头 `version` 冒烟测试。
 * @param input 包含二进制路径、跳过标记与运行平台覆盖的单对象入参。
 * @returns `version` 命令输出文本或跳过原因标记。
 */
function runMacBinarySmokeCheck(input: {
  readonly binaryPath: string;
  readonly skipSmoke: boolean;
  readonly platform?: NodeJS.Platform;
}): string {
  const currentPlatform = input.platform ?? process.platform;
  if (currentPlatform !== 'win32') {
    fs.chmodSync(input.binaryPath, 0o755);
    fs.accessSync(input.binaryPath, fs.constants.X_OK);
  }
  if (input.skipSmoke) return '(smoke-skipped)';
  if (currentPlatform !== 'darwin') return `(smoke-skipped-on-${currentPlatform})`;

  const probe = Bun.spawnSync([input.binaryPath, 'version'], {
    cwd: path.dirname(input.binaryPath),    /** 在 runtime 目录执行冒烟探针 */
    stdout: 'pipe',                         /** 捕获标准输出验证版本前缀 */
    stderr: 'pipe',                         /** 捕获标准错误用于排障 */
  });
  if (probe.exitCode !== 0) {
    const stderrText = probe.stderr.toString().slice(-1000);
    throw new Error(`macOS 后端冒烟测试 version 失败（退出码 ${String(probe.exitCode)}）：${stderrText}`);
  }
  const versionOutput = probe.stdout.toString().trim();
  if (!versionOutput.startsWith('jimubots v')) {
    throw new Error(`macOS 后端 version 输出异常：${versionOutput}`);
  }
  return versionOutput;
}

/**
 * 组装干净的 macOS 便携发布目录（含 `runtime/`、空模板 `jimubotsData/`、`README-macOS.txt` 与可选 `.app` 内置）。
 * @param options 已校验的 macOS 打包配置对象。
 * @returns 打包结果与实证摘要。
 */
export function stageMacBundle(options: PackageMacCliOptions): PackageMacResult {
  const sourceServerPath = path.join(options.sourceDistDir, MAC_SERVER_BINARY_NAME);
  if (!fs.existsSync(sourceServerPath) || !fs.statSync(sourceServerPath).isFile()) {
    throw new Error(`缺少 macOS 后端单文件产物：${sourceServerPath}（请先运行 bun scripts/Build.ts）`);
  }

  const sourceConfigExample = path.join(options.repoRoot, 'config.example.yaml');
  if (!fs.existsSync(sourceConfigExample) || !fs.statSync(sourceConfigExample).isFile()) {
    throw new Error(`缺少配置模板文件：${sourceConfigExample}`);
  }

  //M 清空并重建目标暂存目录，保证每次组装零残留、零历史密钥污染。
  fs.rmSync(options.outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  const runtimeDir = path.join(options.outDir, 'runtime');
  const dataDir = path.join(options.outDir, 'jimubotsData');
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  //M 复制后端单文件二进制并在 POSIX 平台设置 0755 可执行权限。
  const destServerPath = path.join(runtimeDir, MAC_SERVER_BINARY_NAME);
  fs.copyFileSync(sourceServerPath, destServerPath);
  if (process.platform !== 'win32') {
    fs.chmodSync(destServerPath, 0o755);
  }

  //M 同步全部静态前端产物目录（web / checklist / knowledge / playground）。
  const stagedStaticDirs: StagedStaticSummary[] = [];
  const skippedStaticDirs: string[] = [];
  for (const subdir of MAC_STATIC_SUBDIRS) {
    const srcSubdir = path.join(options.sourceDistDir, subdir);
    if (!fs.existsSync(srcSubdir) || !fs.statSync(srcSubdir).isDirectory()) {
      if (options.skipMissingStatic) {
        skippedStaticDirs.push(subdir);
        continue;
      }
      throw new Error(`缺少静态前端产物目录：${srcSubdir}（如需先跳过请传 --skip-missing）`);
    }

    const destSubdir = path.join(runtimeDir, subdir);
    fs.cpSync(srcSubdir, destSubdir, { recursive: true, force: true });
    const dirStats = getDirectoryStats(destSubdir);
    stagedStaticDirs.push({
      subdir,
      destPath: destSubdir,
      fileCount: dirStats.fileCount,
      totalBytes: dirStats.totalBytes,
    });
  }

  //M 同步互动架构图谱文档 docs/architecture-map.html。
  const sourceArchMap = path.join(options.repoRoot, 'docs', 'architecture-map.html');
  let docsCopied = false;
  if (fs.existsSync(sourceArchMap) && fs.statSync(sourceArchMap).isFile()) {
    const destDocsDir = path.join(runtimeDir, 'docs');
    fs.mkdirSync(destDocsDir, { recursive: true });
    fs.copyFileSync(sourceArchMap, path.join(destDocsDir, 'architecture-map.html'));
    docsCopied = true;
  }

  //M 同步根级 SKILL.md（与 Windows 发行包对齐，供本地外部 Agent 离线即读）。
  const sourceSkillMd = path.join(options.repoRoot, 'web', 'public', 'SKILL.md');
  let skillMdCopied = false;
  if (fs.existsSync(sourceSkillMd) && fs.statSync(sourceSkillMd).isFile()) {
    fs.copyFileSync(sourceSkillMd, path.join(options.outDir, 'SKILL.md'));
    skillMdCopied = true;
  }

  //G 拷贝零密钥模板 config.example.yaml 并预置同源 config.yaml 至 jimubotsData/，通过门禁确认零泄露且零命令行可用。
  fs.copyFileSync(sourceConfigExample, path.join(dataDir, 'config.example.yaml'));
  fs.copyFileSync(sourceConfigExample, path.join(dataDir, 'config.yaml'));
  const dataDirEntries = verifyCleanMacDataDir(dataDir);

  //M 若提供了 Tauri 构建出的 *.app 包，则一并复制并将 runtime/ 与零密钥配置模板嵌入 Contents/Resources/runtime/。
  let appBundleCopiedPath: string | undefined;
  if (options.appBundlePath !== undefined) {
    if (!fs.existsSync(options.appBundlePath) || !fs.statSync(options.appBundlePath).isDirectory()) {
      throw new Error(`指定的 --app-bundle 不存在或不是目录：${options.appBundlePath}`);
    }
    const appDirName = path.basename(options.appBundlePath);
    const destAppDir = path.join(options.outDir, appDirName);
    fs.cpSync(options.appBundlePath, destAppDir, { recursive: true, force: true });
    const appResourcesRuntime = path.join(destAppDir, 'Contents', 'Resources', 'runtime');
    fs.mkdirSync(path.dirname(appResourcesRuntime), { recursive: true });
    fs.cpSync(runtimeDir, appResourcesRuntime, { recursive: true, force: true });
    fs.copyFileSync(sourceConfigExample, path.join(appResourcesRuntime, 'config.example.yaml'));
    if (process.platform !== 'win32') {
      fs.chmodSync(path.join(appResourcesRuntime, MAC_SERVER_BINARY_NAME), 0o755);
    }
    appBundleCopiedPath = destAppDir;
  }

  //M 写入首次运行与 Gatekeeper 解锁说明。
  const readmePath = path.join(options.outDir, 'README-macOS.txt');
  fs.writeFileSync(readmePath, buildMacFirstRunReadme(options.arch), 'utf8');

  //M 校验二进制可执行性并在 macOS 宿主上执行无头 version 冒烟探针。
  const smokeVersionOutput = runMacBinarySmokeCheck({
    binaryPath: destServerPath,
    skipSmoke: options.skipSmoke,
  });

  const serverStat = fs.statSync(destServerPath);
  const serverSha256 = computeFileSha256(destServerPath);

  return {
    outDir: options.outDir,
    arch: options.arch,
    serverBinaryPath: destServerPath,
    serverSizeBytes: serverStat.size,
    serverSha256,
    stagedStaticDirs,
    skippedStaticDirs,
    docsCopied,
    skillMdCopied,
    appBundleCopiedPath,
    dataDirEntries,
    readmePath,
    smokeVersionOutput,
  };
}

/**
 * CLI 主入口：解析参数、执行 macOS 干净组装并打印实证摘要。
 */
function main(): void {
  const options = parsePackageMacArgs({ args: process.argv.slice(2) });
  if (options.showHelp) {
    console.log(PACKAGE_MAC_USAGE);
    return;
  }

  const result = stageMacBundle(options);
  const mbText = (result.serverSizeBytes / (1024 * 1024)).toFixed(2);
  console.log(`[package-mac] 组装完成 | arch=${result.arch} | out=${result.outDir}`);
  console.log(`[package-mac] 后端二进制：${result.serverBinaryPath} (${mbText} MiB, sha256=${result.serverSha256})`);
  console.log(`[package-mac] 静态目录：${result.stagedStaticDirs.map((d) => d.subdir).join(', ') || '(none)'}`);
  console.log(`[package-mac] 架构图谱：${String(result.docsCopied)} | jimubotsData=[${result.dataDirEntries.join(', ')}]`);
  if (result.appBundleCopiedPath !== undefined) {
    console.log(`[package-mac] 应用包：${result.appBundleCopiedPath}`);
  }
  console.log(`[package-mac] 冒烟自检：${result.smokeVersionOutput}`);
}

if (import.meta.main) {
  try {
    main();
  } catch (err: unknown) {
    let detail = String(err);
    if (err instanceof Error) {
      detail = err.message;
    }
    console.error(`[package-mac] 失败：${detail}`);
    process.exit(1);
  }
}
