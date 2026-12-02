/**
 * Bot 磁盘基因体系、双层记忆、技能索引目录与 MD5 变更溯源服务（Cordis Service: genes，归属 agent-core 插件）：
 * 1. 从 `<dataDir>/genes/` 优雅加载全局基因（`USER.md` / 公共 `MEMORY.md` / `SKILLS.md`）
 *    与每 Bot 专属基因（`bots/<botId>/SOUL.md` / `bots/<botId>/MEMORY.md`），缺失时静默降级绝不阻断；
 * 2. 自动扫描 `<dataDir>/skills/<skillName>/SKILL.md` 生成精简技能索引目录，并在单块基因超过安全字符预算（默认 4000）时
 *    自动提炼 Markdown 标题索引摘要，防止静态前置膨胀；
 * 3. 计算基因文档 12 位 MD5 指纹，文档变更时按 `SEC-03` 单段文件名与只写 `<dataDir>` 沙箱规则留存历史快照
 *    至 `<dataDir>/genes/.revisions/<key>_<md5前8位>.md` 并输出变更摘要，未变更时保持输出完全稳定以吃满 KV Cache；
 * 4. 向 `ctx.tools` 幂等注册 `load_skill` 工具（单对象参数 `{ name }`，严格防 `..` 穿越与符号链接逃逸）。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cordis from 'cordis';
import type { Tools } from '../../Tools.ts';
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';

declare module 'cordis' {
  interface Context {
    genes: GenesService;    /** Bot 磁盘基因、双层记忆与技能目录服务 */
  }
}

/** 单个基因文档在系统注入前的安全字符预算上限（超过时自动生成 Markdown 标题索引摘要）。 */
export const DEFAULT_GENE_BLOCK_MAX_CHARS = 4000;

/** 统一前台陪伴式交互与后台执行的风格与人格一致性引导准则（静态恒定以保持 KV Cache 命中）。 */
export const COMPANION_CONSISTENCY_GUIDE =
  '前后台保持一致的真人陪伴感、温度与可靠协作风格：前台回复自然真诚不生硬，后台执行专注严谨重实证，记忆与约定一以贯之。';

/** 合法单段安全目录/文件名段校验正则（严禁路径分隔符、控制字符或隐藏点号）。 */
const SAFE_SINGLE_SEGMENT_RE = /^[A-Za-z0-9._\-\u4e00-\u9fa5]+$/u;

/** 校验修订历史键名的安全正则（仅允许字母、数字、下划线与短横线）。 */
const SAFE_REVISION_KEY_RE = /^[A-Za-z0-9_\-\u4e00-\u9fa5]+$/u;

/** 提取 Markdown 标题行的正则（H1~H4）。 */
const MARKDOWN_HEADING_RE = /^(#{1,4})\s+(.+?)\s*$/u;

/** `<dataDir>/genes/` 根子目录名。 */
const GENES_DIR_NAME = 'genes';

/** 基因修订快照存储子目录名（位于 `<dataDir>/genes/.revisions/`）。 */
const REVISIONS_SUBDIR_NAME = '.revisions';

/** 基因修订基线状态清单文件名。 */
const REVISIONS_MANIFEST_FILE = '.manifest.json';

/** 技能根目录名（位于 `<dataDir>/skills/`）。 */
const SKILLS_DIR_NAME = 'skills';

/** 修订清单最多保留条目数上限（防无界增长）。 */
const MAX_MANIFEST_ENTRIES = 200;

/** 基因内容索引化处理后的结果摘要。 */
export interface CompactedGeneText {
  readonly text: string;          /** 原文（未超限）或按 Markdown 标题提炼的精简索引摘要 */
  readonly indexed: boolean;      /** 是否因超出预算而触发索引压缩 */
  readonly totalChars: number;    /** 原始基因文档字符数 */
}

/** 单条基因文档发生变更时的 MD5 变更溯源与快照记录。 */
export interface GeneRevisionChange {
  readonly key: string;             /** 修订记录键名（如 USER / MEMORY / bot_xxx_SOUL） */
  readonly docLabel: string;        /** 文档展示名（如 SOUL.md / MEMORY.md） */
  readonly oldMd5: string;          /** 上次注入时的 12 位 MD5 指纹 */
  readonly newMd5: string;          /** 本次读取的 12 位 MD5 指纹 */
  readonly snapshotPath: string;    /** 留存在 `<dataDir>/genes/.revisions/` 下的历史快照路径 */
  readonly notice: string;          /** 系统提示词中附加的极简变更通知文本 */
}

/** 已扫描并校验通过的技能目录条目摘要。 */
export interface SkillDirectoryEntry {
  readonly name: string;        /** 技能目录单段安全名称 */
  readonly title: string;       /** 技能标题或名称 */
  readonly summary: string;     /** 技能一句话简介 */
  readonly filePath: string;    /** `SKILL.md` 真实物理路径 */
}

/** 单次按 Bot 加载磁盘基因与记忆后的组装包。 */
export interface BotGenePromptBundle {
  readonly botId: string;                                /** 规范化后的目标机器人 ID */
  readonly soulText: string;                             /** 每 Bot 专属 `SOUL.md` 原文或索引摘要 */
  readonly soulFilePath?: string;                        /** 本轮加载的 `SOUL.md` 真实物理路径（用于防重复注入） */
  readonly userText: string;                             /** 全局共享 `USER.md` 原文或索引摘要 */
  readonly sharedMemoryText: string;                     /** 全局公共 `MEMORY.md` 原文或索引摘要 */
  readonly botMemoryText: string;                        /** 每 Bot 专属 `MEMORY.md` 原文或索引摘要 */
  readonly combinedUserAndMemoryText: string;            /** 合并后的 USER + 双层记忆文本（供稳定前缀注入） */
  readonly skillCatalog: string;                         /** 精简技能索引目录文本 */
  readonly companionGuide: string;                       /** 前后台一致陪伴式人格一致性引导词 */
  readonly stablePrefix: string;                         /** 无变化时严格字节恒定的系统前缀片段（含主人私有基因） */
  readonly publicStablePrefix: string;                   /** 仅含公开人格与技能索引的系统前缀（剔除 USER.md / MEMORY.md） */
  readonly changeNotices: readonly string[];             /** 本轮发生文档变更时的极简提示条目 */
  readonly changes: readonly GeneRevisionChange[];       /** 结构化基因变更溯源记录列表 */
  readonly hasSkills: boolean;                           /** 是否存在至少一项可按需加载的技能或 SKILLS.md */
  readonly hasGeneDocs: boolean;                         /** 磁盘上是否存在任意基因文档 */
}

/** `loadBotGenes` 单对象入参（遵循 `#783` 规范）。 */
export interface LoadBotGenesInput {
  readonly botId?: string;       /** 目标机器人 ID（缺省回退 `'default'`） */
  readonly maxChars?: number;    /** 可选单块基因最大字符预算（默认 4000） */
}

/** `loadSkill` 单对象入参（遵循 `#783` 规范）。 */
export interface LoadSkillInput {
  readonly name: string;    /** 技能名称（单段安全目录名） */
}

/** `mountGenes` 幂等挂载单对象入参（遵循 `#783` 规范）。 */
export interface MountGenesInput {
  readonly ctx: cordis.Context;       /** Cordis 插件上下文句柄 */
  readonly maxBlockChars?: number;    /** 可选默认单块基因最大字符预算 */
}

/** 持久化在 `.revisions/.manifest.json` 中的单个基线快照状态。 */
interface GeneManifestRecord {
  readonly md5: string;                /** 12 位小写十六进制 MD5 指纹 */
  readonly docLabel: string;           /** 展示用文档文件名 */
  readonly snapshotContent: string;    /** 该版本完整原始文档文本 */
  readonly updatedAt: number;          /** 记录毫秒时间戳 */
}

/** 单个待追踪磁盘基因文档读取结果。 */
interface LoadedDiskGeneDoc {
  readonly key: string;         /** 唯一修订键名 */
  readonly docLabel: string;    /** 展示名（如 SOUL.md / USER.md） */
  readonly content: string;     /** 原始 UTF-8 文档文本 */
  readonly md5: string;         /** 12 位 MD5 指纹 */
  readonly filePath: string;    /** 通过沙箱校验后的文档真实物理路径 */
}

/**
 * 计算文本的 12 位小写十六进制 MD5 指纹（与 ContextFit 保持完全一致）。
 * @param text 原始 UTF-8 文本。
 * @returns 12 位十六进制 MD5 指纹字符串。
 */
function computeGeneMd5(text: string): string {
  return crypto.createHash('md5').update(text, 'utf8').digest('hex').slice(0, 12);
}

/**
 * 校验并归一化单段安全文件名或目录段（SEC-03：严禁 `/`, `\`, `..`, `\0`, `:` 与前导点号）。
 * @param input 待校验字符串与错误提示标签（单对象入参 `#783`）。
 * @returns 合法的单段名称。
 */
function assertSafeSingleSegment(input: {
  readonly value: unknown;        /** 待校验的原始输入值 */
  readonly fieldLabel: string;    /** 用于报错提示的字段描述 */
}): string {
  if (typeof input.value !== 'string') {
    throw new security.SecurityError('SEC-03', 400, `${input.fieldLabel} 必须为字符串`);
  }

  const trimmed = input.value.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) {
    throw new security.SecurityError('SEC-03', 400, `${input.fieldLabel} 不能为空或包含非法空字节`);
  }
  if (trimmed === '.' || trimmed === '..' || trimmed.includes('..') || trimmed.startsWith('.')) {
    throw new security.SecurityError('SEC-03', 403, `禁止在 ${input.fieldLabel} 中使用相对穿越段：${trimmed}`);
  }
  if (
    trimmed.includes('/')
    || trimmed.includes('\\')
    || trimmed.includes(':')
    || checks.isAbsoluteOrDrivePath(trimmed)
  ) {
    throw new security.SecurityError('SEC-03', 403, `禁止在 ${input.fieldLabel} 中包含路径分隔符或盘符：${trimmed}`);
  }
  if (!SAFE_SINGLE_SEGMENT_RE.test(trimmed)) {
    throw new security.SecurityError('SEC-03', 403, `${input.fieldLabel} 包含非法字符：${trimmed}`);
  }
  return trimmed;
}

/**
 * 校验物理目标路径是否严格位于真实基目录（`realpathSync`）之内，拦截符号链接逃逸（SEC-03）。
 * @param input 包含基准目录路径与目标候选路径的单对象入参。
 * @returns 校验通过的规范化真实目标路径。
 */
function assertInsideRealBaseDir(input: {
  readonly baseDir: string;       /** 允许访问的沙箱基目录 */
  readonly targetPath: string;    /** 待核验的目标路径 */
  readonly label: string;         /** 安全报错说明标签 */
}): string {
  const realBase = fs.realpathSync(input.baseDir);
  const realTarget = fs.realpathSync(input.targetPath);
  let prefix = realBase + path.sep;
  if (realBase.endsWith(path.sep)) {
    prefix = realBase;
  }
  const inside = realTarget === realBase || realTarget.startsWith(prefix);
  if (!inside) {
    throw new security.SecurityError('SEC-03', 403, `${input.label} 真实路径越出受控目录边界`);
  }
  return realTarget;
}

/**
 * 在超过安全字符预算时按 Markdown 标题提炼精简索引摘要；未超限时原样保留全文。
 * @param input 包含原始正文、预算上限与来源标签的单对象入参。
 * @returns 精简后的正文、是否触发索引压缩与原文总字数。
 */
export function compactGeneContentWithIndex(input: {
  readonly content: string;        /** 原始 Markdown 文档文本 */
  readonly sourceLabel: string;    /** 来源文档标签（如 MEMORY.md / bots/default/MEMORY.md） */
  readonly maxChars?: number;      /** 最大字符预算（默认 4000） */
  readonly hintText?: string;      /** 可选附带的按需查阅指引语 */
}): CompactedGeneText {
  const trimmed = input.content.trim();
  const totalChars = trimmed.length;
  const maxChars = Math.max(200, Math.floor(input.maxChars ?? DEFAULT_GENE_BLOCK_MAX_CHARS));
  if (totalChars === 0) return { text: '', indexed: false, totalChars: 0 };
  if (totalChars <= maxChars) return { text: trimmed, indexed: false, totalChars };

  const lines = trimmed.split(/\r?\n/u);
  const entries: string[] = [];
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const headingMatch = MARKDOWN_HEADING_RE.exec(line);
    if (headingMatch === null) {
      continue;
    }

    const level = headingMatch[1];
    const headingTitle = headingMatch[2].trim();
    let snippet = '';
    for (let nextIdx = idx + 1; nextIdx < Math.min(lines.length, idx + 8); nextIdx += 1) {
      const candidate = lines[nextIdx].trim();
      if (candidate.length === 0 || MARKDOWN_HEADING_RE.test(candidate) || candidate.startsWith('---')) {
        continue;
      }
      snippet = candidate.slice(0, 96);
      break;
    }

    if (snippet.length > 0) {
      entries.push(`- ${level} ${headingTitle}：${snippet}`);
      continue;
    }
    entries.push(`- ${level} ${headingTitle}`);
  }

  const hintSuffix = input.hintText ?? '如需查看具体条目完整正文，请按需使用工具查阅原文件或检索记忆。';
  const header = `[${input.sourceLabel} 索引摘要（原文 ${String(totalChars)} 字 > ${String(maxChars)} 预算，已自动精简）]`;
  const resultLines: string[] = [header];

  if (entries.length > 0) {
    let usedChars = header.length + hintSuffix.length + 32;
    let omittedCount = 0;
    for (const entryLine of entries) {
      if (usedChars + entryLine.length + 1 > maxChars) {
        omittedCount += 1;
        continue;
      }
      resultLines.push(entryLine);
      usedChars += entryLine.length + 1;
    }
    if (omittedCount > 0) {
      resultLines.push(`- ……其余 ${String(omittedCount)} 个小节已省略`);
    }
    resultLines.push(`提示：${hintSuffix}`);
    return {
      text: resultLines.join('\n').slice(0, maxChars),
      indexed: true,
      totalChars,
    };
  }

  //M 无 Markdown 标题的大段纯文本：按头尾摘录压缩至安全字符预算内，避免截爆上下文。
  const reserve = header.length + hintSuffix.length + 48;
  const bodyBudget = Math.max(80, maxChars - reserve);
  const headLen = Math.floor(bodyBudget * 0.65);
  const tailLen = Math.max(20, bodyBudget - headLen);
  const headPart = trimmed.slice(0, headLen).trimEnd();
  const tailPart = trimmed.slice(trimmed.length - tailLen).trimStart();
  const compacted = [
    header,
    headPart,
    `……（中间略去 ${String(Math.max(0, totalChars - headLen - tailLen))} 字）……`,
    tailPart,
    `提示：${hintSuffix}`,
  ].join('\n');
  return {
    text: compacted.slice(0, maxChars),
    indexed: true,
    totalChars,
  };
}

/**
 * 解析单个 `SKILL.md` 的标题与一句话简介（兼容 YAML frontmatter 与普通 Markdown 首行标题）。
 * @param rawText `SKILL.md` 原文。
 * @param fallbackName 默认目录名称。
 * @returns 展示标题与简介文本。
 */
function parseSkillTitleAndSummary(
  rawText: string,
  fallbackName: string,
): { readonly title: string; readonly summary: string } {
  let title = fallbackName;
  let summary = '';
  const lines = rawText.split(/\r?\n/u);
  let cursor = 0;

  if (lines[0]?.trim() === '---') {
    cursor = 1;
    while (cursor < lines.length && lines[cursor].trim() !== '---') {
      const fmLine = lines[cursor].trim();
      const colonPos = fmLine.indexOf(':');
      if (colonPos > 0) {
        const key = fmLine.slice(0, colonPos).trim().toLowerCase();
        const rawVal = fmLine.slice(colonPos + 1).trim().replace(/^["']|["']$/gu, '');
        if (key === 'name' && rawVal.length > 0) {
          title = rawVal;
        }
        if (key === 'description' && rawVal.length > 0) {
          summary = rawVal;
        }
      }
      cursor += 1;
    }
    cursor += 1;
  }

  for (let idx = cursor; idx < lines.length; idx += 1) {
    const trimmedLine = lines[idx].trim();
    if (trimmedLine.length === 0) {
      continue;
    }
    const headingMatch = MARKDOWN_HEADING_RE.exec(trimmedLine);
    if (headingMatch !== null) {
      if (title === fallbackName) {
        title = headingMatch[2].trim();
      }
      continue;
    }
    if (summary.length === 0) {
      summary = trimmedLine.slice(0, 120);
      break;
    }
  }

  if (summary.length === 0) {
    summary = '调用 load_skill 按需加载完整技能说明书。';
  }
  return { title, summary };
}

/**
 * 将任意不规则 Bot ID 转为可作 `.revisions` 单段文件名组成部分的安全键（严格防路径符与 `..`）。
 * @param botId 原始 Bot ID。
 * @returns 安全的键片段。
 */
function toSafeRevisionBotPart(botId: string): string {
  const clean = botId.trim().replaceAll('..', '_').replace(/[^A-Za-z0-9_\-\u4e00-\u9fa5]/gu, '_');
  if (clean.length === 0) return 'default';

  return clean.slice(0, 64);
}

/**
 * 将修订历史清单反序列化为可安全读写的 `Map`（忽略非法或原型保留键条目）。
 * @param manifestPath `.revisions/.manifest.json` 绝对路径。
 * @returns `revisionKey -> GeneManifestRecord` 映射表。
 */
function loadManifestFromDisk(manifestPath: string): Map<string, GeneManifestRecord> {
  const result = new Map<string, GeneManifestRecord>();
  if (!fs.existsSync(manifestPath)) return result;

  try {
    const rawJson = fs.readFileSync(manifestPath, 'utf8');
    const parsed: unknown = JSON.parse(rawJson);
    if (!checks.isRecord(parsed)) return result;

    for (const [key, entry] of Object.entries(parsed)) {
      if (checks.RESERVED_PROTO_KEYS.has(key) || !SAFE_REVISION_KEY_RE.test(key) || !checks.isRecord(entry)) {
        continue;
      }
      if (
        typeof entry.md5 !== 'string'
        || typeof entry.docLabel !== 'string'
        || typeof entry.snapshotContent !== 'string'
        || typeof entry.updatedAt !== 'number'
      ) {
        continue;
      }
      result.set(key, {
        md5: entry.md5,
        docLabel: entry.docLabel,
        snapshotContent: entry.snapshotContent,
        updatedAt: entry.updatedAt,
      });
    }
  } catch {
    //G 历史修订清单损坏时优雅降级为空基线，绝不阻断服务启动与消息处理。
  }
  return result;
}

/**
 * 幂等向 `Tools` 骨架服务注册 `load_skill` 等技能工具（已存在则静默跳过）。
 * @param input 工具服务与待注册工具定义。
 */
function registerToolIfMissing(input: {
  readonly toolsSvc: Tools;                               /** 工具注册表骨架服务 */
  readonly toolSpec: Parameters<Tools['register']>[0];    /** 待注册工具定义 */
}): void {
  const existingTools = input.toolsSvc.listForKind('front');
  if (existingTools.some((entry) => entry.name === input.toolSpec.name)) return;

  input.toolsSvc.register(input.toolSpec);
}

/**
 * Bot 磁盘基因与双层记忆管理服务（Cordis Service: `genes`）：
 * 统一读取 `<dataDir>/genes/`、`<dataDir>/skills/<skillName>/SKILL.md`，完成超长文档索引压缩、
 * MD5 变更溯源留档（`.revisions/`）以及按需安全加载技能工具 `load_skill`。
 */
export class GenesService extends cordis.Service {
  private readonly defaultMaxBlockChars: number;                                   /** 单块基因安全字符预算默认值 */
  private readonly memoryBaselineCache = new Map<string, GeneManifestRecord>();    /** 内存镜像基线（加速比对并防磁盘抖动） */
  private loadSkillToolRegistered = false;                                         /** 是否已向 ctx.tools 注册 load_skill */

  /**
   * 构造基因与技能管理服务：初始化字符预算、向 `ctx.tools` 幂等注册 `load_skill`。
   * @param ctx Cordis 上下文句柄。
   * @param maxBlockChars 可选单块基因最大字符预算（默认 4000）。
   */
  constructor(ctx: cordis.Context, maxBlockChars: number = DEFAULT_GENE_BLOCK_MAX_CHARS) {
    super(ctx, 'genes');
    this.defaultMaxBlockChars = Math.max(200, Math.floor(maxBlockChars));
    this.registerLoadSkillTool();
    ctx.on('ready', () => {
      this.registerLoadSkillTool();
    });
  }

  /**
   * 检测 `<dataDir>/genes/SKILLS.md` 或 `<dataDir>/skills/<skillName>/SKILL.md` 是否至少存在一项技能定义。
   * @returns 存在可用技能或技能目录文档返回 true。
   */
  hasSkillCatalog(): boolean {
    const genesSkillsPath = path.join(this.getGenesRootDir(), 'SKILLS.md');
    if (fs.existsSync(genesSkillsPath)) return true;

    return this.listSkills().length > 0;
  }

  /**
   * 安全扫描 `<dataDir>/skills/<skillName>/SKILL.md`，返回按技能名升序排列的精简技能清单（严格遵守 SEC-03）。
   * @returns 可安全加载的技能目录条目列表。
   */
  listSkills(): SkillDirectoryEntry[] {
    const skillsRoot = this.getSkillsRootDir();
    if (!fs.existsSync(skillsRoot)) return [];

    let realSkillsRoot: string;
    try {
      realSkillsRoot = fs.realpathSync(skillsRoot);
    } catch {
      return [];
    }

    let dirEntries: fs.Dirent[];
    try {
      dirEntries = fs.readdirSync(realSkillsRoot, { withFileTypes: true });
    } catch {
      return [];
    }

    const collected: SkillDirectoryEntry[] = [];
    for (const entry of dirEntries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) {
        continue;
      }
      let safeName: string;
      try {
        safeName = assertSafeSingleSegment({ value: entry.name, fieldLabel: 'skill 目录名' });
      } catch {
        continue;
      }

      const skillDirPath = path.join(realSkillsRoot, safeName);
      const skillFilePath = path.join(skillDirPath, 'SKILL.md');
      if (!fs.existsSync(skillFilePath)) {
        continue;
      }

      try {
        assertInsideRealBaseDir({
          baseDir: realSkillsRoot,
          targetPath: skillDirPath,
          label: `技能目录 ${safeName}`,
        });
        const realSkillFile = assertInsideRealBaseDir({
          baseDir: realSkillsRoot,
          targetPath: skillFilePath,
          label: `技能文档 ${safeName}/SKILL.md`,
        });
        const stat = fs.statSync(realSkillFile);
        if (!stat.isFile()) {
          continue;
        }
        const rawText = fs.readFileSync(realSkillFile, 'utf8');
        const { title, summary } = parseSkillTitleAndSummary(rawText, safeName);
        collected.push({
          name: safeName,
          title,
          summary,
          filePath: realSkillFile,
        });
      } catch {
        //G 越界符号链接或不可读技能条目静默跳过，绝不泄露目录外内容或拖垮对话。
      }
    }

    collected.sort((left, right) => {
      if (left.name < right.name) return -1;
      if (left.name > right.name) return 1;

      return 0;
    });
    return collected;
  }

  /**
   * 按名称从受控技能目录 `<dataDir>/skills/<name>/SKILL.md` 安全读取完整技能指南正文（SEC-03 严格防穿越）。
   * @param input 包含技能单段目录名称的参数对象（`#783`）。
   * @returns 完整 `SKILL.md` UTF-8 正文文本。
   */
  loadSkill(input: LoadSkillInput): string {
    const safeSkillName = assertSafeSingleSegment({
      value: input.name,
      fieldLabel: '技能名称 name',
    });

    const skillsRoot = this.getSkillsRootDir();
    if (!fs.existsSync(skillsRoot)) {
      throw new security.SecurityError('SEC-03', 404, `技能目录不存在，未安装技能：${safeSkillName}`);
    }

    const realSkillsRoot = fs.realpathSync(skillsRoot);
    const candidateDir = path.join(realSkillsRoot, safeSkillName);
    const candidateFile = path.join(candidateDir, 'SKILL.md');
    if (!fs.existsSync(candidateDir) || !fs.existsSync(candidateFile)) {
      throw new security.SecurityError('SEC-03', 404, `未找到技能说明书：${safeSkillName}/SKILL.md`);
    }

    assertInsideRealBaseDir({
      baseDir: realSkillsRoot,
      targetPath: candidateDir,
      label: `技能目录 ${safeSkillName}`,
    });
    const realFile = assertInsideRealBaseDir({
      baseDir: realSkillsRoot,
      targetPath: candidateFile,
      label: `技能说明书 ${safeSkillName}/SKILL.md`,
    });

    const stat = fs.statSync(realFile);
    if (!stat.isFile()) {
      throw new security.SecurityError('SEC-03', 403, `目标技能文档不是普通文件：${safeSkillName}/SKILL.md`);
    }
    return fs.readFileSync(realFile, 'utf8');
  }

  /**
   * 为指定 Bot 读取磁盘基因（`USER.md` / 公共 `MEMORY.md` / Bot `SOUL.md` & `MEMORY.md` / `SKILLS`），
   * 执行超限 Markdown 索引优化与 MD5 变更溯源留档，输出稳定前缀与极简变更摘要。
   * @param input 目标机器人 ID 与可选单块字符预算（`#783` 单对象入参）。
   * @returns 组装就绪的 `BotGenePromptBundle`。
   */
  loadBotGenes(input: LoadBotGenesInput = {}): BotGenePromptBundle {
    let cleanBotId = 'default';
    if (input.botId !== undefined && input.botId.trim().length > 0) {
      cleanBotId = assertSafeSingleSegment({
        value: input.botId,
        fieldLabel: '机器人 ID (botId)',
      });
    }

    const maxChars = Math.max(200, Math.floor(input.maxChars ?? this.defaultMaxBlockChars));
    const genesRoot = this.getGenesRootDir();
    const safeRevisionBot = toSafeRevisionBotPart(cleanBotId);

    const userRaw = this.readGeneDocSafe({
      baseDir: genesRoot,
      relativeParts: ['USER.md'],
      revisionKey: 'USER',
      docLabel: 'USER.md',
    });
    const sharedMemoryRaw = this.readGeneDocSafe({
      baseDir: genesRoot,
      relativeParts: ['MEMORY.md'],
      revisionKey: 'MEMORY',
      docLabel: 'MEMORY.md',
    });
    const explicitSkillsRaw = this.readGeneDocSafe({
      baseDir: genesRoot,
      relativeParts: ['SKILLS.md'],
      revisionKey: 'SKILLS',
      docLabel: 'SKILLS.md',
    });
    let botSoulRaw = this.readGeneDocSafe({
      baseDir: genesRoot,
      relativeParts: ['bots', cleanBotId, 'SOUL.md'],
      revisionKey: `bot_${safeRevisionBot}_SOUL`,
      docLabel: 'SOUL.md',
    });
    if (botSoulRaw === undefined) {
      botSoulRaw = this.readGeneDocSafe({
        baseDir: this.ctx.resources.root,
        relativeParts: ['bots', cleanBotId, 'SOUL.md'],
        revisionKey: `bot_${safeRevisionBot}_SOUL`,
        docLabel: 'SOUL.md',
      });
    }
    const botMemoryRaw = this.readGeneDocSafe({
      baseDir: genesRoot,
      relativeParts: ['bots', cleanBotId, 'MEMORY.md'],
      revisionKey: `bot_${safeRevisionBot}_MEMORY`,
      docLabel: `bots/${cleanBotId}/MEMORY.md`,
    });

    const loadedDocs: LoadedDiskGeneDoc[] = [];
    for (const candidateDoc of [userRaw, sharedMemoryRaw, explicitSkillsRaw, botSoulRaw, botMemoryRaw]) {
      if (candidateDoc !== undefined) {
        loadedDocs.push(candidateDoc);
      }
    }

    //M 若存在任意磁盘基因文档，比对并落盘修订基线与 `.revisions` 历史快照（缺失时零写入降级）。
    const changes = this.reconcileGeneRevisions(loadedDocs);
    const changeNotices = changes.map((entry) => entry.notice);

    const soulText = compactGeneContentWithIndex({
      content: botSoulRaw?.content ?? '',
      sourceLabel: `bots/${cleanBotId}/SOUL.md`,
      maxChars,
      hintText: '人格基线过长已折叠，如需核对细则可用工作区或文件工具查阅。',
    }).text;
    const userText = compactGeneContentWithIndex({
      content: userRaw?.content ?? '',
      sourceLabel: 'USER.md',
      maxChars,
    }).text;
    const sharedMemoryText = compactGeneContentWithIndex({
      content: sharedMemoryRaw?.content ?? '',
      sourceLabel: 'MEMORY.md (公共记忆)',
      maxChars,
      hintText: '公共记忆已转为标题索引，请优先调用 memory_search 按关键词精准召回。',
    }).text;
    const botMemoryText = compactGeneContentWithIndex({
      content: botMemoryRaw?.content ?? '',
      sourceLabel: `bots/${cleanBotId}/MEMORY.md (个性记忆)`,
      maxChars,
      hintText: '个性记忆已转为标题索引，请优先按需召回细节。',
    }).text;

    const mergedUserSegments: string[] = [];
    if (userText.length > 0) {
      mergedUserSegments.push(userText);
    }
    if (sharedMemoryText.length > 0) {
      mergedUserSegments.push(`## 公共记忆 (MEMORY.md)\n${sharedMemoryText}`);
    }
    if (botMemoryText.length > 0) {
      mergedUserSegments.push(`## 个性化记忆 (bots/${cleanBotId}/MEMORY.md)\n${botMemoryText}`);
    }
    const combinedUserAndMemoryText = mergedUserSegments.join('\n\n');

    const skillCatalog = this.buildCompactedSkillCatalog({
      explicitSkillsText: explicitSkillsRaw?.content ?? '',
      maxChars,
    });
    const scannedSkills = this.listSkills();
    const hasSkills = (explicitSkillsRaw !== undefined && explicitSkillsRaw.content.trim().length > 0)
      || scannedSkills.length > 0;
    const hasGeneDocs = loadedDocs.length > 0 || scannedSkills.length > 0;

    const prefixBlocks: string[] = [];
    const publicPrefixBlocks: string[] = [];
    if (soulText.length > 0) {
      const soulBlock = `[人格基因 SOUL.md]\n${soulText}`;
      prefixBlocks.push(soulBlock);
      publicPrefixBlocks.push(soulBlock);
    }
    if (userText.length > 0) {
      prefixBlocks.push(`[用户画像 USER.md]\n${userText}`);
    }
    if (sharedMemoryText.length > 0) {
      prefixBlocks.push(`[公共记忆 MEMORY.md]\n${sharedMemoryText}`);
    }
    if (botMemoryText.length > 0) {
      prefixBlocks.push(`[个性化记忆 bots/${cleanBotId}/MEMORY.md]\n${botMemoryText}`);
    }
    if (skillCatalog.length > 0) {
      const skillBlock = `[技能索引目录 SKILLS]\n${skillCatalog}`;
      prefixBlocks.push(skillBlock);
      publicPrefixBlocks.push(skillBlock);
    }

    return {
      botId: cleanBotId,
      soulText,
      soulFilePath: botSoulRaw?.filePath,
      userText,
      sharedMemoryText,
      botMemoryText,
      combinedUserAndMemoryText,
      skillCatalog,
      companionGuide: COMPANION_CONSISTENCY_GUIDE,
      stablePrefix: prefixBlocks.join('\n\n'),
      publicStablePrefix: publicPrefixBlocks.join('\n\n'),
      changeNotices,
      changes,
      hasSkills,
      hasGeneDocs,
    };
  }

  /**
   * 幂等向 `ctx.tools` 注册 `load_skill` 工具，供大模型按需加载 `<dataDir>/skills/<name>/SKILL.md` 完整内容。
   */
  private registerLoadSkillTool(): void {
    if (this.loadSkillToolRegistered) return;

    const toolsSvc: Tools | undefined = this.ctx.get('tools');
    if (toolsSvc === undefined) return;

    this.loadSkillToolRegistered = true;
    registerToolIfMissing({
      toolsSvc,
      toolSpec: {
        name: 'load_skill',
        description: '按名称从受控技能目录 (<dataDir>/skills/<name>/SKILL.md) 按需读取完整技能指导文档全文。',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '目标技能目录名称（单段安全目录名，严禁含 .. 或路径分隔符）' },
          },
          required: ['name'],
          additionalProperties: false,
        },
        requiredParams: ['name'],
        sessionKinds: ['front', 'work', 'background'],
        /** 执行安全技能按需加载并强制进行 SEC-03 穿越与符号链接检查。 */
        run: (args) => {
          const skillName = assertSafeSingleSegment({
            value: args.name,
            fieldLabel: '技能名称 name',
          });
          return this.loadSkill({ name: skillName });
        },
      },
    });
  }

  /**
   * 解析并合并显式 `SKILLS.md` 与 `<dataDir>/skills/<skillName>/SKILL.md` 扫描结果，并在超长时转为标题索引目录。
   * @param input 显式技能文本与最大字符预算。
   * @returns 精简稳定的技能目录文本；无技能返回空串。
   */
  private buildCompactedSkillCatalog(input: {
    readonly explicitSkillsText: string;    /** `<dataDir>/genes/SKILLS.md` 原文 */
    readonly maxChars: number;              /** 单块字符预算上限 */
  }): string {
    const blocks: string[] = [];
    const trimmedExplicit = input.explicitSkillsText.trim();
    if (trimmedExplicit.length > 0) {
      blocks.push(trimmedExplicit);
    }

    const scanned = this.listSkills();
    if (scanned.length > 0) {
      const skillLines = ['已安装可按需调用 `load_skill({ name })` 读取的技能：'];
      for (const item of scanned) {
        skillLines.push(`- ${item.name}（${item.title}）：${item.summary}`);
      }
      blocks.push(skillLines.join('\n'));
    }

    const combined = blocks.join('\n\n').trim();
    if (combined.length === 0) return '';

    return compactGeneContentWithIndex({
      content: combined,
      sourceLabel: 'SKILLS 技能目录',
      maxChars: input.maxChars,
      hintText: '请使用 `load_skill({ "name": "<技能名>" })` 按需读取目标技能全文，避免静态塞爆上下文。',
    }).text;
  }

  /**
   * 安全读取 `<dataDir>/genes/` 下单个基因文档并校验真实物理路径未越出 `genes` 根目录（SEC-03）。
   * @param input 基目录、相对路径段、修订键名与展示文档名。
   * @returns 读取并计算 MD5 后的文档记录；目录或文件缺失时优雅返回 undefined。
   */
  private readGeneDocSafe(input: {
    readonly baseDir: string;                     /** `<dataDir>/genes` 根目录路径 */
    readonly relativeParts: readonly string[];    /** 相对路径段数组 */
    readonly revisionKey: string;                 /** 修订历史键名 */
    readonly docLabel: string;                    /** 展示文件名 */
  }): LoadedDiskGeneDoc | undefined {
    if (!fs.existsSync(input.baseDir)) return undefined;

    const candidatePath = path.join(input.baseDir, ...input.relativeParts);
    if (!fs.existsSync(candidatePath)) return undefined;

    try {
      const realPath = assertInsideRealBaseDir({
        baseDir: input.baseDir,
        targetPath: candidatePath,
        label: `基因文档 ${input.docLabel}`,
      });
      const stat = fs.statSync(realPath);
      if (!stat.isFile()) return undefined;

      const content = fs.readFileSync(realPath, 'utf8');
      return {
        key: input.revisionKey,
        docLabel: input.docLabel,
        content,
        md5: computeGeneMd5(content),
        filePath: realPath,
      };
    } catch {
      //G 越界符号链接或读盘失败时静默降级忽略，保障系统主循环健壮性。
      return undefined;
    }
  }

  /**
   * 将本轮读取到的全部基因文档 MD5 与上次基线对比：
   * 若发生内容变更，将历史快照写入 `<dataDir>/genes/.revisions/<key>_<md5前8位>.md`（SEC-03 单段文件与沙箱保护），
   * 并返回 `[基因文档变更: ... <oldMd5> -> <newMd5>]` 列表；若全部未变，零写盘、零变更输出以保证 KV Cache 稳定。
   * @param loadedDocs 本轮存在并读取到的基因文档列表。
   * @returns 本次检测到的基因文档变更记录列表。
   */
  private reconcileGeneRevisions(loadedDocs: readonly LoadedDiskGeneDoc[]): GeneRevisionChange[] {
    if (loadedDocs.length === 0) return [];

    const revisionsDir = this.getRevisionsRootDir();
    const manifestPath = path.join(revisionsDir, REVISIONS_MANIFEST_FILE);
    const persistedManifest = loadManifestFromDisk(manifestPath);

    //M 先同步合并磁盘清单与进程内最新缓存，兼容跨重启与同进程连续调用。
    const mergedBaseline = new Map<string, GeneManifestRecord>(persistedManifest);
    for (const [key, memRec] of this.memoryBaselineCache.entries()) {
      const diskRec = mergedBaseline.get(key);
      if (diskRec === undefined || memRec.updatedAt >= diskRec.updatedAt) {
        mergedBaseline.set(key, memRec);
      }
    }

    let manifestDirty = false;
    const changes: GeneRevisionChange[] = [];
    const now = Date.now();

    for (const doc of loadedDocs) {
      const previous = mergedBaseline.get(doc.key);
      if (previous === undefined) {
        const freshRecord: GeneManifestRecord = {
          md5: doc.md5,
          docLabel: doc.docLabel,
          snapshotContent: doc.content,
          updatedAt: now,
        };
        mergedBaseline.set(doc.key, freshRecord);
        this.memoryBaselineCache.set(doc.key, freshRecord);
        manifestDirty = true;
        continue;
      }

      if (previous.md5 === doc.md5) {
        continue;
      }

      const snapshotPath = this.writeRevisionSnapshotSafe({
        revisionsDir,
        revisionKey: doc.key,
        oldMd5: previous.md5,
        snapshotContent: previous.snapshotContent,
      });

      const notice = `[基因文档变更: ${doc.docLabel} ${previous.md5} -> ${doc.md5}]`;
      changes.push({
        key: doc.key,
        docLabel: doc.docLabel,
        oldMd5: previous.md5,
        newMd5: doc.md5,
        snapshotPath,
        notice,
      });

      const nextRecord: GeneManifestRecord = {
        md5: doc.md5,
        docLabel: doc.docLabel,
        snapshotContent: doc.content,
        updatedAt: now,
      };
      mergedBaseline.set(doc.key, nextRecord);
      this.memoryBaselineCache.set(doc.key, nextRecord);
      manifestDirty = true;
    }

    if (manifestDirty) {
      this.persistManifestSafe(revisionsDir, manifestPath, mergedBaseline);
    }
    return changes;
  }

  /**
   * 按 `SEC-03` 单段文件名与只写 `<dataDir>` 沙箱规则，将变更前历史基因快照原子写入 `.revisions/`。
   * @param input 修订目录、安全键名、旧 MD5 与历史文档原文。
   * @returns 落盘后的历史快照绝对路径（异常降级为空串）。
   */
  private writeRevisionSnapshotSafe(input: {
    readonly revisionsDir: string;       /** `<dataDir>/genes/.revisions` 目录路径 */
    readonly revisionKey: string;        /** 安全修订键名 */
    readonly oldMd5: string;             /** 旧版 12 位 MD5 指纹 */
    readonly snapshotContent: string;    /** 旧版文档全文 */
  }): string {
    if (!SAFE_REVISION_KEY_RE.test(input.revisionKey)) {
      throw new security.SecurityError('SEC-03', 403, `非法的基因修订键名：${input.revisionKey}`);
    }

    const md5Prefix8 = input.oldMd5.slice(0, 8);
    const snapshotFileName = assertSafeSingleSegment({
      value: `${input.revisionKey}_${md5Prefix8}.md`,
      fieldLabel: '基因快照文件名',
    });

    try {
      fs.mkdirSync(input.revisionsDir, { recursive: true });
      const realRevisionsDir = fs.realpathSync(input.revisionsDir);
      const dataRootReal = fs.realpathSync(this.ctx.resources.root);
      assertInsideRealBaseDir({
        baseDir: dataRootReal,
        targetPath: realRevisionsDir,
        label: '基因修订快照目录',
      });

      const targetPath = path.resolve(realRevisionsDir, snapshotFileName);
      if (path.dirname(targetPath) !== realRevisionsDir) {
        throw new security.SecurityError('SEC-03', 403, `基因快照路径越出 .revisions 目录：${snapshotFileName}`);
      }

      fs.writeFileSync(targetPath, input.snapshotContent, { encoding: 'utf8', mode: 0o600 });
      return targetPath;
    } catch (error: unknown) {
      if (error instanceof security.SecurityError) {
        throw error;
      }
      return '';
    }
  }

  /**
   * 原子持久化基因修订基线状态至 `.revisions/.manifest.json`（失败静默容错，绝不阻断回复）。
   * @param revisionsDir 修订存储目录。
   * @param manifestPath 清单文件路径。
   * @param baselineMap 待写入基线映射。
   */
  private persistManifestSafe(
    revisionsDir: string,
    manifestPath: string,
    baselineMap: Map<string, GeneManifestRecord>,
  ): void {
    try {
      fs.mkdirSync(revisionsDir, { recursive: true });
      const realRevisionsDir = fs.realpathSync(revisionsDir);
      const dataRootReal = fs.realpathSync(this.ctx.resources.root);
      assertInsideRealBaseDir({
        baseDir: dataRootReal,
        targetPath: realRevisionsDir,
        label: '基因清单目录',
      });

      const sortedEntries = [...baselineMap.entries()]
        .sort((left, right) => right[1].updatedAt - left[1].updatedAt)
        .slice(0, MAX_MANIFEST_ENTRIES);
      const obj: Record<string, GeneManifestRecord> = {};
      for (const [key, rec] of sortedEntries) {
        obj[key] = rec;
      }

      const suffix = `${String(process.pid)}_${String(Date.now())}_${crypto.randomBytes(4).toString('hex')}`;
      const tmpPath = path.join(realRevisionsDir, `.manifest.tmp.${suffix}.json`);
      fs.writeFileSync(tmpPath, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, manifestPath);
    } catch {
      //G 基因修订清单写盘失败仅作静默容错，绝不阻断对话主循环。
    }
  }

  /**
   * 返回 `<dataDir>/genes` 根目录绝对路径。
   * @returns 基因根目录路径。
   */
  private getGenesRootDir(): string {
    return path.join(this.ctx.resources.root, GENES_DIR_NAME);
  }

  /**
   * 返回 `<dataDir>/genes/.revisions` 目录绝对路径。
   * @returns 修订快照目录路径。
   */
  private getRevisionsRootDir(): string {
    return path.join(this.getGenesRootDir(), REVISIONS_SUBDIR_NAME);
  }

  /**
   * 返回 `<dataDir>/skills` 根目录绝对路径。
   * @returns 技能根目录路径。
   */
  private getSkillsRootDir(): string {
    return path.join(this.ctx.resources.root, SKILLS_DIR_NAME);
  }
}

/**
 * 幂等挂载 Bot 磁盘基因与技能服务（`ctx.genes`）。
 * @param input 包含 Cordis 上下文句柄与可选单块基因字符预算的单对象入参（遵循 `#783` 规范）。
 * @returns 已就绪的 `GenesService` 实例。
 */
export function mountGenes(input: MountGenesInput): GenesService {
  const existing = input.ctx.get('genes', false);
  if (existing !== undefined) return existing;

  return new GenesService(input.ctx, input.maxBlockChars);
}
