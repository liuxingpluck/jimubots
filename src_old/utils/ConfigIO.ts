/**
 * 配置 YAML 解析、安全校验与原子落盘工具（临时文件 + rename 防断电写残，内置 SEC-02 防护）。
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'yaml';
import * as checks from './Checks.ts';
import * as security from './Security.ts';

/**
 * 解析 YAML 文本为 AST 文档与校验后配置快照。
 * @param yamlText YAML 文本内容。
 * @returns YAML Document 与强类型配置快照。
 */
function parseConfigDocAndCheck(yamlText: string): { doc: yaml.Document; config: checks.JimuConfig } {
  //M 使用 parseDocument 保留 AST 结构，供后续回填掩码时尽量保留注释与格式。
  const doc = yaml.parseDocument(yamlText);
  const broken = doc.errors[0];
  //G 语法报错仅输出近似行号，严禁把含密钥的 YAML 原文拼入异常消息。
  if (broken !== undefined) {
    const line = String(broken.linePos?.[0].line ?? '?');
    throw new Error(`config.yaml 不是合法 YAML（第 ${line} 行附近）`);
  }

  return { doc, config: checks.checkYamlConfig(doc.toJSON()) };
}

/**
 * 解析 YAML 文本并执行一次性配置校验，报错不回显敏感配置原文。
 * @param yamlText YAML 文本内容。
 * @returns 强类型配置快照。
 */
export function parseAndCheckConfigYaml(yamlText: string): checks.JimuConfig {
  return parseConfigDocAndCheck(yamlText).config;
}

/**
 * 从磁盘读取并校验 config.yaml；若文件缺失或非法直接抛错，不破坏内存旧配置。
 * @param filePath 配置文件路径。
 * @returns 校验通过的新配置快照。
 */
export function readConfigFromDisk(filePath: string): checks.JimuConfig {
  //G 文件不存在时立即报错退出，外层可据此保留旧配置快照不变。
  if (!fs.existsSync(filePath)) {
    throw new Error('config.yaml 不存在，无法重读配置');
  }

  const text = fs.readFileSync(filePath, 'utf8');
  return parseAndCheckConfigYaml(text);
}

/**
 * 安全读取普通记录对象自身属性（禁止命中 Object.prototype 链）。
 * @param obj 目标对象。
 * @param key 属性名。
 * @returns 自身属性值或 undefined。
 */
function getOwnRecordValue(obj: Readonly<Record<string, unknown>>, key: string): unknown {
  if (!Object.hasOwn(obj, key)) return undefined;

  return obj[key];
}

/**
 * 校验供应商变更是否违反 SEC-02（修改 base_url 时严禁复用原有 api_key 或传掩码 ***）。
 * @param existing 旧配置中的供应商表。
 * @param incoming 新配置中的供应商表。
 * @returns 校验并合并密钥后的供应商配置映射。
 */
export function verifyProviderSecretUpdates(
  existing: Readonly<Record<string, checks.ProviderConfig>>,
  incoming: Readonly<Record<string, checks.ProviderConfig>>,
): Record<string, checks.ProviderConfig> {
  const resolved: Record<string, checks.ProviderConfig> = {};
  for (const [id, nextProvider] of Object.entries(incoming)) {
    //G 拦截原型污染保留键名，防止注入 __proto__ 等属性。
    if (checks.RESERVED_PROTO_KEYS.has(id)) {
      throw new Error(`非法的供应商标识：${id}`);
    }

    let prev: checks.ProviderConfig | undefined;
    if (Object.hasOwn(existing, id)) {
      prev = existing[id];
    }
    //M 新增供应商无需与旧配置比对，直接登记。
    if (prev === undefined) {
      resolved[id] = nextProvider;
      continue;
    }

    //G 贯彻 SEC-02：改 base_url 必须显式提供新密钥，禁止自动 unmask 复用旧 key。
    const merged = security.mergeProviderUpdate(
      {
        base_url: prev.baseUrl,    /** 旧版供应商接口根地址 */
        api_key: prev.apiKey,      /** 旧版供应商真实密钥 */
      },
      {
        base_url: nextProvider.baseUrl,    /** 本次提交的目标接口地址 */
        api_key: nextProvider.apiKey,      /** 本次提交的密钥或掩码 */
      },
    );
    resolved[id] = {
      ...nextProvider,
      baseUrl: merged.base_url,    /** 校验通过后的新接口地址 */
      apiKey: merged.api_key,      /** 校验通过后的最终密钥 */
    };
  }
  return resolved;
}

/**
 * 递归将非 providers 段中保留为 `"***"` 的敏感字段回填为旧配置真实值，防止落盘毁掉密钥。
 * @param doc 待写 YAML 文档 AST。
 * @param incomingNode 当前递归节点。
 * @param prevNode 旧配置对应节点。
 * @param keyPath 当前路径段。
 */
function restoreMaskedSecretsInDoc(
  doc: yaml.Document,
  incomingNode: unknown,
  prevNode: unknown,
  keyPath: readonly string[],
): void {
  if (!checks.isRecord(incomingNode) || !checks.isRecord(prevNode)) return;

  for (const [key, nextVal] of Object.entries(incomingNode)) {
    //G 跳过原型污染保留键；providers 段已由 verifyProviderSecretUpdates 专门处理，此处跳过。
    if (checks.RESERVED_PROTO_KEYS.has(key)) {
      continue;
    }
    if (keyPath.length === 0 && key === 'providers') {
      continue;
    }

    const prevVal = getOwnRecordValue(prevNode, key);
    if (prevVal === undefined) {
      continue;
    }

    const nextPath = [...keyPath, key];
    //M 若敏感字段被前端原样提交为 "***" 掩码且旧配置存在真实非空值，则写回旧真实值。
    if (security.isSensitiveKeyName(key) && nextVal === '***') {
      if ((typeof prevVal === 'string' && prevVal.length > 0) || typeof prevVal === 'number') {
        doc.setIn(nextPath, prevVal);
      }
      continue;
    }

    restoreMaskedSecretsInDoc(doc, nextVal, prevVal, nextPath);
  }
}

/**
 * 原子写入 config.yaml：先校验 YAML 与 SEC-02 规则，回填合法 `"***"` 掩码后写临时文件并 rename 覆盖目标文件。
 * @param filePath 目标 config.yaml 路径。
 * @param yamlText 待写入的 YAML 文本。
 * @param existingProviders 旧配置中的供应商映射（用于 SEC-02 密钥防劫持核验）。
 * @param existingRaw 可选旧配置原始对象（用于回填非 providers 段保留 `"***"` 的敏感字段）。
 * @returns 校验通过并已落盘的配置快照。
 */
export function writeConfigAtomic(
  filePath: string,
  yamlText: string,
  existingProviders?: Readonly<Record<string, checks.ProviderConfig>>,
  existingRaw?: Readonly<Record<string, unknown>>,
): checks.JimuConfig {
  //M 1. 先做完整 YAML 与结构校验，非法输入绝不落盘。
  const { doc, config: parsed } = parseConfigDocAndCheck(yamlText);
  let finalConfig = parsed;
  let textToWrite = yamlText;

  //M 2. 若提供旧配置，核验 SEC-02 供应商密钥并将未修改的 "***" 掩码字段回填为真实密钥。
  if (existingProviders !== undefined) {
    const safeProviders = verifyProviderSecretUpdates(existingProviders, parsed.providers);
    for (const [id, safeProvider] of Object.entries(safeProviders)) {
      const currentKey = doc.getIn(['providers', id, 'api_key']);
      if ((currentKey === '***' || currentKey === undefined) && safeProvider.apiKey.length > 0) {
        doc.setIn(['providers', id, 'api_key'], safeProvider.apiKey);
      }
    }
    if (existingRaw !== undefined) {
      restoreMaskedSecretsInDoc(doc, parsed.raw, existingRaw, []);
    }
    textToWrite = doc.toString();
    const unmaskedConfig = checks.checkYamlConfig(doc.toJSON());
    finalConfig = { ...unmaskedConfig, providers: safeProviders };
  }

  //M 3. 写同目录 0600 权限临时文件后原子 rename，断电或并发读不出现半截残缺文件。
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const suffix = `${process.pid}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = `${filePath}.tmp.${suffix}`;

  try {
    fs.writeFileSync(tmpPath, textToWrite, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (error: unknown) {
    //G rename 失败时清理残留临时文件，避免垃圾文件堆积。
    if (fs.existsSync(tmpPath)) {
      fs.rmSync(tmpPath, { force: true });
    }
    throw error;
  }

  return finalConfig;
}
