/**
 * 友机端（Spoke）主动出站反向 WebSocket 客户端与一键安全配置导入器：
 * 1. 仅主动出站连接 Hub `/jb-peer/ws`（携带 `Authorization: Bearer <peer_token>`），支持指数退避重连与心跳；
 * 2. 接收 Hub 下发的 `tool_req` 并交由受控 `SpokeToolRunner` 本地沙箱执行后回传 `tool_res`；
 * 3. 在 Spoke 本地维护对话历史（`<dataDir>/peers/spoke/<nodeId>/chat-YYYY-MM-DD.md` + `messages.jsonl`）
 *    与 3 目录连续性骨架（`soul/`、`memory/`、`skills/`），不混入 Hub 数据；
 * 4. `importConfigFromUrlOrYaml`：经 SEC-05 严格校验邀请链接后拉取 YAML，仅合并 `peer_node` 节，
 *    100% 保留友机自己已配置的 `providers`/`bots`/`workspaces`/`server`，备份原 `config.yaml` 并热重连。
 */
import * as crypto from 'node:crypto';
import * as dns from 'node:dns/promises';
import * as fs from 'node:fs';
import * as https from 'node:https';
import * as net from 'node:net';
import * as path from 'node:path';
import type * as cordis from 'cordis';
import * as yaml from 'yaml';
import * as checks from '../../utils/Checks.ts';
import * as security from '../../utils/Security.ts';
import * as scaffoldMod from './ContextScaffold.ts';
import * as runnerMod from './SpokeToolRunner.ts';
import * as typesMod from './Types.ts';
import type {
  DispatchRemoteBotChatInput,
  DispatchRemoteBotChatResult,
  RemotePeerBotProfile,
} from '../../types/PeerNode.ts';
import type {
  PeerContextIndexSnapshot,
  PeerNodeSpokeYamlConfig,
  PeerToolName,
  PeerWsChatInFrame,
  PeerWsChatSendFrame,
  PeerWsToolReqFrame,
  PeerWsToolResFrame,
  SpokeMessageEntry,
  SpokeStatusSnapshot,
} from './Types.ts';

/** 邀请配置拉取最大响应体上限（256 KiB）。 */
const MAX_INVITE_CONFIG_BYTES = 256 * 1024;

/** Spoke 本地保留的消息条数上限。 */
const MAX_SPOKE_MESSAGES_MEMORY = 500;

/** 启动加载 `messages.jsonl` 时从文件尾部最多读取的字节上限（512 KiB）。 */
const MAX_LOCAL_MESSAGES_TAIL_BYTES = 512 * 1024;

/** 断线待发队列上限。 */
const MAX_SPOKE_OUTBOUND_QUEUE = 100;

/** 最小重连退避时间（毫秒）。 */
const DEFAULT_RECONNECT_MIN_MS = 300;

/** 最大重连退避时间（毫秒）。 */
const DEFAULT_RECONNECT_MAX_MS = 15_000;

/** 默认心跳探测间隔（25 秒）。 */
const DEFAULT_HEARTBEAT_MS = 25_000;

/** 收到 4003（暂停/吊销）后的低频探测重连间隔（5 分钟）。 */
const DEFAULT_SLOW_PROBE_4003_MS = 5 * 60_000;

/** 保留的 `config.yaml.bak.*` 备份文件最大数量上限。 */
const MAX_CONFIG_BACKUP_FILES = 3;

/** 邀请 URL 允许的精确路径匹配正则（阻断运维端口子路径绕过）。 */
const SAFE_INVITE_URL_PATH_RE = /^\/jb-cfg\/[A-Za-z0-9_-]{16,128}$/u;

/** 规范化后的 Spoke 运行时配置。 */
export interface NormalizedSpokeConfig {
  readonly hubUrl: string;                           /** Hub 基础地址或 WS 地址 */
  readonly nodeId: string;                           /** 分配的友机节点 ID */
  readonly peerToken: string;                        /** 反向连接认证令牌 */
  readonly allowedTools: readonly PeerToolName[];    /** 本地与 Hub 交集后的有效工具白名单 */
  readonly targetBotId?: string;                     /** 可选 Hub 绑定的目标机器人 ID */
  readonly targetBotName?: string;                   /** 可选 Hub 绑定的目标机器人显示名称 */
  readonly workspaceRoot?: string;                   /** 可选覆盖工作区根目录 */
  readonly kbDirs?: readonly string[];               /** 可选本地策略限定知识库子目录 */
  readonly reconnectMinMs: number;                   /** 重连最小退避间隔毫秒数 */
  readonly reconnectMaxMs: number;                   /** 重连最大退避间隔毫秒数 */
  readonly heartbeatMs: number;                      /** 心跳检测间隔毫秒数 */
  readonly slowProbeMs: number;                      /** 收到 4003 后的慢速探活间隔毫秒数 */
}

/**
 * 计算 Spoke 侧栏展示的合成远程机器人 ID（`remote_<targetBotId>`，缺失时回退 `remote_<nodeId>`）。
 * @param targetBotId 可选 Hub 目标机器人 ID。
 * @param nodeId Spoke 节点 ID。
 * @returns 合成远程机器人唯一 ID。
 */
export function buildRemotePeerBotId(targetBotId: string | undefined, nodeId: string): string {
  const cleanTarget = (targetBotId ?? '').trim();
  if (cleanTarget.length > 0) return `remote_${cleanTarget}`;

  return `remote_${nodeId}`;
}

/**
 * 解析 Spoke 侧栏展示的远程机器人显示名称（优先 Hub 下发的 `targetBotName`，缺省回退「远程好友助手」）。
 * @param targetBotName 可选目标机器人展示名。
 * @param targetBotId 可选目标机器人 ID。
 * @returns 显示名称字符串。
 */
export function resolveRemotePeerBotName(targetBotName?: string, targetBotId?: string): string {
  if (typeof targetBotName === 'string' && targetBotName.trim().length > 0) {
    return targetBotName.trim();
  }
  if (typeof targetBotId === 'string' && targetBotId.trim().length > 0) return targetBotId.trim();

  return '远程好友助手';
}

/** 可注入的 Fetch 函数类型。 */
export type PeerFetchImpl = (input: string, init?: RequestInit) => Promise<Response>;

/** 一键导入邀请链接或 YAML 配置入参（遵循 `#783`）。 */
export interface ImportSpokeConfigInput {
  readonly inviteUrl?: string;                 /** Hub 下发的 `/jb-cfg/<code>` 邀请链接 */
  readonly yamlText?: string;                  /** 直接粘贴或上传的 YAML 文本 */
  readonly configPath: string;                 /** 本机 JimuBots `config.yaml` 目标写入路径 */
  readonly fetchImpl?: PeerFetchImpl;          /** 可选测试 fetch 桩 */
  readonly lookupFn?: security.DnsLookupFn;    /** 可选测试 DNS 解析桩 */
}

/** 导入配置文件结果快照。 */
export interface ImportSpokeConfigResult {
  readonly ok: boolean;                                 /** 导入成功标志 */
  readonly nodeId: string;                              /** 导入的友机节点 ID */
  readonly hubUrl: string;                              /** 导入的目标 Hub 地址 */
  readonly botId: string;                               /** 合成的本地远程机器人 ID（如 remote_friend_assistant） */
  readonly botName: string;                             /** 合成的本地远程机器人显示名称（如 积木好友助手） */
  readonly targetBotId?: string;                        /** 可选 Hub 目标机器人 ID */
  readonly targetBotName?: string;                      /** 可选 Hub 目标机器人显示名称 */
  readonly allowedTools: readonly PeerToolName[];       /** 导入后实际生效的允许工具清单 */
  readonly requestedTools?: readonly PeerToolName[];    /** Hub 邀请中请求开放的工具清单 */
  readonly grantedTools?: readonly PeerToolName[];      /** 与本地策略求交集后实际放行的工具清单 */
  readonly configPath: string;                          /** 实际更新的配置文件路径 */
  readonly backupPath?: string;                         /** 若原配置存在，生成的 `.bak` 备份路径 */
}

/**
 * 剥离 IPv6 方括号、区域后缀与末尾点号并小写化主机名。
 * @param rawHost 原始主机名或 IP 字面量。
 * @returns 规范化后的主机文本。
 */
function normalizeHostLiteral(rawHost: string): string {
  let host = rawHost.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  const zoneIdx = host.indexOf('%');
  if (zoneIdx >= 0) {
    host = host.slice(0, zoneIdx);
  }
  while (host.endsWith('.')) {
    host = host.slice(0, -1);
  }
  return host;
}

/**
 * 解析点分十进制 IPv4 地址为四段字节元组。
 * @param ip IPv4 字符串。
 * @returns 四段数字数组或 undefined。
 */
function parseIpv4Quad(ip: string): [number, number, number, number] | undefined {
  const parts = ip.split('.');
  if (parts.length !== 4) return undefined;

  const out: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/u.test(part)) return undefined;

    const val = Number(part);
    if (val < 0 || val > 255) return undefined;

    out.push(val);
  }
  return [out[0], out[1], out[2], out[3]];
}

/**
 * 判断 IPv4 四字节是否命中未指定、RFC1918 私网、回环、链路本地或保留网段。
 * @param octets IPv4 四字节元组。
 * @returns 非公网地址返回 true。
 */
function isPrivateOrReservedIpv4Quad(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;

  return a === 192 && b === 168;
}

/**
 * 展开 IPv6（含 `::` 与末端内嵌 IPv4）为 8 个 16 位组。
 * @param rawIp IPv6 字符串。
 * @returns 8 元组或 undefined。
 */
function parseIpv6Hextets(rawIp: string): number[] | undefined {
  if (!rawIp.includes(':')) return undefined;

  let text = rawIp.toLowerCase();
  let trailing: number[] = [];
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = parseIpv4Quad(tail);
    if (octets === undefined) return undefined;

    trailing = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
    text = text.slice(0, lastColon);
    if (text.endsWith(':')) {
      text = `${text}:`;
    }
  }

  const parseSide = (side: string): number[] | undefined => {
    if (side.length === 0) return [];

    const out: number[] = [];
    for (const part of side.split(':')) {
      if (!/^[0-9a-f]{1,4}$/iu.test(part)) return undefined;

      out.push(Number.parseInt(part, 16));
    }
    return out;
  };

  const dbl = text.indexOf('::');
  if (dbl >= 0) {
    if (text.indexOf('::', dbl + 2) >= 0) return undefined;

    const left = parseSide(text.slice(0, dbl));
    const right = parseSide(text.slice(dbl + 2));
    if (left === undefined || right === undefined) return undefined;

    const missing = 8 - (left.length + right.length + trailing.length);
    if (missing < 1) return undefined;

    return [...left, ...new Array<number>(missing).fill(0), ...right, ...trailing];
  }

  const full = parseSide(text);
  if (full === undefined) return undefined;

  const combined = [...full, ...trailing];
  if (combined.length !== 8) return undefined;

  return combined;
}

/**
 * 判断非回环远端主机名或 IP 字面量是否命中私网、回环、本地域或保留地址（SEC-05 严格外联）。
 * @param rawHost 主机名或 IP。
 * @returns 命中私网/保留地址返回 true。
 */
function isPrivateOrReservedRemoteAddress(rawHost: string): boolean {
  const host = normalizeHostLiteral(rawHost);
  if (host.length === 0 || security.isBlockedOutboundHost(host) || security.isLoopbackHostLiteral(host)) {
    return true;
  }
  if (
    host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host.endsWith('.lan')
    || host.endsWith('.home')
    || host.endsWith('.arpa')
  ) {
    return true;
  }

  const ipv4 = parseIpv4Quad(host);
  if (ipv4 !== undefined) return isPrivateOrReservedIpv4Quad(ipv4);

  const ipv6 = parseIpv6Hextets(host);
  if (ipv6 !== undefined) {
    const prefixZero5 = ipv6[0] === 0 && ipv6[1] === 0 && ipv6[2] === 0 && ipv6[3] === 0 && ipv6[4] === 0;
    const isAllZero = prefixZero5 && ipv6[5] === 0 && ipv6[6] === 0 && ipv6[7] === 0;
    const isLoopback6 = prefixZero5 && ipv6[5] === 0 && ipv6[6] === 0 && ipv6[7] === 1;
    if (isAllZero || isLoopback6) return true;

    const isMapped = prefixZero5 && ipv6[5] === 0xffff;
    const isCompat = prefixZero5 && ipv6[5] === 0 && (ipv6[6] !== 0 || ipv6[7] > 1);
    const isNat64 = ipv6[0] === 0x0064 && ipv6[1] === 0xff9b && ipv6[2] === 0 && ipv6[3] === 0 && ipv6[4] === 0;
    if (isMapped || isCompat || (isNat64 && ipv6[5] === 0)) {
      const embedded: [number, number, number, number] = [
        (ipv6[6] >> 8) & 0xff,
        ipv6[6] & 0xff,
        (ipv6[7] >> 8) & 0xff,
        ipv6[7] & 0xff,
      ];
      return isPrivateOrReservedIpv4Quad(embedded);
    }
    if ((ipv6[0] & 0xffc0) === 0xfe80 || (ipv6[0] & 0xfe00) === 0xfc00 || (ipv6[0] & 0xff00) === 0xff00) {
      return true;
    }
    return false;
  }

  return !host.includes('.');
}

/** 校验通过的邀请链接及可选固定解析 IP。 */
interface CheckedInviteTarget {
  readonly url: URL;               /** 已校验的标准 URL 对象 */
  readonly isLoopback: boolean;    /** 是否为本机回环地址 */
  readonly pinnedIp?: string;      /** 非回环地址固定解析出的首个公网 IP（防 DNS Rebinding） */
}

/**
 * 校验用于抓取邀请配置的远端 URL（SEC-05：精确 `/jb-cfg/<code>` 路径、严封私网/保留地址与 DNS 重绑定）。
 * @param rawUrl 待抓取的邀请链接原文。
 * @param lookupFn 可选 DNS 解析桩。
 * @returns 校验通过的 URL 与固定解析 IP。
 */
async function validateAndCheckInviteUrl(
  rawUrl: string,
  lookupFn?: security.DnsLookupFn,
): Promise<CheckedInviteTarget> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new security.SecurityError('SEC-05', 400, `非法的邀请链接 URL：${rawUrl}`);
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new security.SecurityError('SEC-05', 400, '邀请链接禁止内嵌账号密码');
  }
  if (rawUrl.includes('#') || parsed.hash.length > 0 || rawUrl.includes('?') || parsed.search.length > 0) {
    throw new security.SecurityError('SEC-05', 400, '邀请链接禁止携带查询参数 `?` 或片段 `#`');
  }
  if (!SAFE_INVITE_URL_PATH_RE.test(parsed.pathname)) {
    throw new security.SecurityError('SEC-05', 403, '邀请链接路径必须严格匹配 /jb-cfg/<code>');
  }

  const cleanHost = normalizeHostLiteral(parsed.hostname);
  const isLoopback = security.isLoopbackHostLiteral(cleanHost);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new security.SecurityError('SEC-05', 403, '邀请链接仅允许 https://（本地测试允许回环 http://）');
  }
  if (security.isBlockedOutboundHost(cleanHost)) {
    throw new security.SecurityError('SEC-05', 403, `邀请链接地址命中禁止内网/云元数据黑名单：${parsed.hostname}`);
  }

  let portNum = 80;
  if (parsed.protocol === 'https:') {
    portNum = 443;
  }
  if (parsed.port.length > 0) {
    portNum = Number(parsed.port);
  }
  const inBlockedOpsRange =
    (portNum >= 30085 && portNum <= 30089) || (portNum >= 30185 && portNum <= 30189);
  if (inBlockedOpsRange && !isLoopback) {
    throw new security.SecurityError('SEC-05', 403, `外联端口命中本机运维保护段：${String(portNum)}`);
  }

  if (isLoopback) return { url: parsed, isLoopback: true };

  if (isPrivateOrReservedRemoteAddress(cleanHost)) {
    throw new security.SecurityError('SEC-05', 403, `邀请链接禁止访问内网、回环或保留地址：${parsed.hostname}`);
  }

  let records: ReadonlyArray<{ readonly address: string }> = [];
  if (lookupFn !== undefined) {
    records = await lookupFn(cleanHost);
  }
  if (lookupFn === undefined) {
    records = await dns.lookup(cleanHost, { all: true });
  }
  if (records.length === 0) {
    throw new security.SecurityError('SEC-05', 403, `邀请域名未能解析到有效 IP：${parsed.hostname}`);
  }

  for (const record of records) {
    if (security.isBlockedOutboundHost(record.address) || isPrivateOrReservedRemoteAddress(record.address)) {
      throw new security.SecurityError(
        'SEC-05',
        403,
        `邀请域名解析结果命中内网或保留地址黑名单：${parsed.hostname} -> ${record.address}`,
      );
    }
  }
  return { url: parsed, isLoopback: false, pinnedIp: records[0].address };
}

/**
 * 流式有界读取 `Response` 响应体文本（严格在缓冲前拦截超出 `maxBytes` 的响应体）。
 * @param resp Fetch Response 对象。
 * @param maxBytes 允许读取的最大字节上限。
 * @returns 解码后的 UTF-8 文本。
 */
async function readResponseBodyCapped(resp: Response, maxBytes: number): Promise<string> {
  const declaredLen = Number(resp.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    await resp.body?.cancel().catch(() => undefined);
    throw new typesMod.PeerNodeError(413, 'INVITE_TOO_LARGE', '远端配置响应超出 256 KiB 安全上限');
  }

  const reader = resp.body?.getReader();
  if (reader === undefined) {
    const ab = await resp.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new typesMod.PeerNodeError(413, 'INVITE_TOO_LARGE', '远端配置响应超出 256 KiB 安全上限');
    }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(ab);
    } catch {
      throw new typesMod.PeerNodeError(400, 'INVALID_YAML', '远端配置响应不是有效的 UTF-8 文本');
    }
  }

  const parts: Uint8Array[] = [];
  let totalBytes = 0;
  for (;;) {
    const chunkRes = await reader.read();
    if (chunkRes.done) {
      break;
    }
    totalBytes += chunkRes.value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new typesMod.PeerNodeError(413, 'INVITE_TOO_LARGE', '远端配置响应超出 256 KiB 安全上限');
    }
    parts.push(chunkRes.value);
  }

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts));
  } catch {
    throw new typesMod.PeerNodeError(400, 'INVALID_YAML', '远端配置响应不是有效的 UTF-8 文本');
  }
}

/**
 * 通过已固定解析的公网 IP 发起 HTTPS `POST /jb-cfg/<code>` 拉取配置（消除 DNS Rebinding 窗口并流式限流）。
 * @param input 目标 URL、固定公网 IP、最大字节上限与超时设置。
 * @returns 拉取到的 YAML 原文字符串。
 */
async function fetchPinnedHttpsInvitePost(input: {
  readonly url: URL;             /** 已验证的目标邀请 URL */
  readonly pinnedIp: string;     /** 固定解析后的公网 IP 地址 */
  readonly maxBytes: number;     /** 最大允许读取响应体字节数 */
  readonly timeoutMs: number;    /** 请求超时毫秒数 */
}): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishErr = (err: unknown): void => {
      if (settled) return;

      settled = true;
      let errObj = new Error(String(err));
      if (err instanceof Error) {
        errObj = err;
      }
      reject(errObj);
    };
    const finishOk = (text: string): void => {
      if (settled) return;

      settled = true;
      resolve(text);
    };

    let ipFamily: 4 | 6 = 4;
    if (net.isIP(input.pinnedIp) === 6) {
      ipFamily = 6;
    }
    let port = 443;
    if (input.url.port.length > 0) {
      port = Number(input.url.port);
    }

    const req = https.request(
      {
        hostname: input.url.hostname,
        port,
        path: input.url.pathname,
        method: 'POST',
        servername: input.url.hostname,
        headers: {
          Host: input.url.host,
        },
        lookup: (_host, opts, cb) => {
          //G Node 20+ / Bun 1.4+ 默认启用 autoSelectFamily，会以 `{ all: true }` 调用 lookup，必须兼容数组回调格式。
          if (typeof opts === 'object' && opts !== null && opts.all === true) {
            const allCb = cb as unknown as (
              err: NodeJS.ErrnoException | null,
              addresses: ReadonlyArray<{ readonly address: string; readonly family: number }>,
            ) => void;
            allCb(null, [{ address: input.pinnedIp, family: ipFamily }]);
            return;
          }
          cb(null, input.pinnedIp, ipFamily);
        },
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        if (statusCode >= 300 && statusCode < 400) {
          res.destroy();
          finishErr(new security.SecurityError('SEC-05', 403, `外联请求禁止跟随 3xx 重定向（status=${String(statusCode)}）`));
          return;
        }
        if (statusCode < 200 || statusCode >= 300) {
          res.destroy();
          finishErr(new typesMod.PeerNodeError(502, 'INVITE_FETCH_FAILED', '拉取邀请配置失败'));
          return;
        }
        const declared = Number(res.headers['content-length'] ?? '0');
        if (Number.isFinite(declared) && declared > input.maxBytes) {
          res.destroy();
          finishErr(new typesMod.PeerNodeError(413, 'INVITE_TOO_LARGE', '远端配置响应超出 256 KiB 安全上限'));
          return;
        }

        const parts: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > input.maxBytes) {
            res.destroy();
            finishErr(new typesMod.PeerNodeError(413, 'INVITE_TOO_LARGE', '远端配置响应超出 256 KiB 安全上限'));
            return;
          }
          parts.push(chunk);
        });
        res.on('end', () => {
          try {
            const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts));
            finishOk(text);
          } catch {
            finishErr(new typesMod.PeerNodeError(400, 'INVALID_YAML', '远端配置响应不是有效的 UTF-8 文本'));
          }
        });
        res.on('error', () => {
          finishErr(new typesMod.PeerNodeError(502, 'INVITE_FETCH_FAILED', '拉取邀请配置失败'));
        });
      },
    );

    req.setTimeout(input.timeoutMs, () => {
      req.destroy();
      finishErr(new typesMod.PeerNodeError(502, 'INVITE_FETCH_FAILED', '拉取邀请配置超时'));
    });
    req.on('error', () => {
      finishErr(new typesMod.PeerNodeError(502, 'INVITE_FETCH_FAILED', '拉取邀请配置失败'));
    });
    req.end();
  });
}

/**
 * 清理历史 `config.yaml.bak.*` 备份文件，仅保留最近的 3 份。
 * @param targetConfigPath 目标配置文件路径。
 */
function pruneOldConfigBackups(targetConfigPath: string): void {
  try {
    const dir = path.dirname(targetConfigPath);
    const prefix = `${path.basename(targetConfigPath)}.bak.`;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const backups = entries
      .filter((entry) => entry.isFile() && entry.name.startsWith(prefix))
      .map((entry) => ({
        name: entry.name,
        fullPath: path.join(dir, entry.name),
        tsNum: Number(entry.name.slice(prefix.length)) || 0,
      }))
      .sort((a, b) => b.tsNum - a.tsNum || b.name.localeCompare(a.name));

    for (const stale of backups.slice(MAX_CONFIG_BACKUP_FILES)) {
      fs.rmSync(stale.fullPath, { force: true });
    }
  } catch {
    //G 忽略备份清理失败。
  }
}

/**
 * 校验并提取不可信 YAML 中的 `peer_node:` Spoke 配置块（剥离一切其它高危顶层键）。
 * @param rawPeerNode `peer_node` 原始配置对象。
 * @returns 校验通过的纯净 `PeerNodeSpokeYamlConfig`。
 */
export function parseUntrustedSpokePeerSection(rawPeerNode: unknown): PeerNodeSpokeYamlConfig {
  if (!checks.isRecord(rawPeerNode)) {
    throw new typesMod.PeerNodeError(400, 'INVALID_PEER_CONFIG', '导入配置缺少 peer_node 对象节');
  }
  if (rawPeerNode.mode !== 'spoke') {
    throw new typesMod.PeerNodeError(400, 'INVALID_PEER_CONFIG', 'peer_node.mode 必须严格等于 "spoke"');
  }

  let rawHubUrl = '';
  if (typeof rawPeerNode.hub_url === 'string') {
    rawHubUrl = rawPeerNode.hub_url.trim();
  }
  if (rawHubUrl.length === 0) {
    throw new typesMod.PeerNodeError(400, 'INVALID_PEER_CONFIG', 'peer_node.hub_url 不能为空');
  }

  let parsedHub: URL;
  try {
    parsedHub = new URL(rawHubUrl);
  } catch {
    throw new typesMod.PeerNodeError(400, 'INVALID_PEER_CONFIG', `非法的 peer_node.hub_url：${rawHubUrl}`);
  }
  const hubIsSecure = parsedHub.protocol === 'https:' || parsedHub.protocol === 'wss:';
  const hubIsLoopback =
    (parsedHub.protocol === 'http:' || parsedHub.protocol === 'ws:')
    && security.isLoopbackHostLiteral(parsedHub.hostname);
  if (!hubIsSecure && !hubIsLoopback) {
    throw new security.SecurityError('SEC-05', 403, 'hub_url 仅允许 https/wss（本地允许回环 http/ws）');
  }
  if (parsedHub.username.length > 0 || parsedHub.password.length > 0) {
    throw new typesMod.PeerNodeError(400, 'INVALID_PEER_CONFIG', 'hub_url 禁止内嵌账号密码');
  }
  if (security.isBlockedOutboundHost(parsedHub.hostname)) {
    throw new security.SecurityError('SEC-05', 403, 'hub_url 命中禁止内网/云元数据地址');
  }
  if (!security.isLoopbackHostLiteral(parsedHub.hostname) && isPrivateOrReservedRemoteAddress(parsedHub.hostname)) {
    throw new security.SecurityError('SEC-05', 403, 'hub_url 禁止指向私网或保留地址');
  }

  const nodeId = scaffoldMod.validatePeerNodeId(rawPeerNode.node_id);
  let rawToken = '';
  if (typeof rawPeerNode.peer_token === 'string') {
    rawToken = rawPeerNode.peer_token.trim();
  }
  if (rawToken.length < 8 || rawToken.length > 256 || /[\s\0]/u.test(rawToken)) {
    throw new typesMod.PeerNodeError(400, 'INVALID_PEER_CONFIG', 'peer_node.peer_token 格式非法或长度不足');
  }

  const allowedTools = scaffoldMod.normalizeAllowedPeerTools(rawPeerNode.allowed_tools, false);
  const targetBotId = sanitizeRemoteTargetBotId(rawPeerNode.target_bot_id ?? rawPeerNode.targetBotId);
  const targetBotName = sanitizeRemoteTargetBotName(rawPeerNode.target_bot_name ?? rawPeerNode.targetBotName);
  return {
    mode: 'spoke',
    hub_url: rawHubUrl.replace(/\/+$/u, ''),
    node_id: nodeId,
    peer_token: rawToken,
    allowed_tools: [...allowedTools],
    ...(targetBotId !== undefined && { target_bot_id: targetBotId }),
    ...(targetBotName !== undefined && { target_bot_name: targetBotName }),
  };
}

/**
 * 严格校验远程目标机器人 ID（供 YAML 导入与 `auth_ok` 帧共用，拦截路径分隔符、控制符、`..` 与空白注入）。
 * @param raw 待校验的原始目标机器人 ID。
 * @returns 合法的净化后 ID 或 undefined。
 */
export function sanitizeRemoteTargetBotId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;

  const clean = raw.trim();
  if (clean.length === 0 || clean.length > 128) return undefined;
  if (/[\0\r\n/\\\s]/u.test(clean) || clean.includes('..')) return undefined;

  return clean;
}

/**
 * 严格校验远程目标机器人展示名称（供 YAML 导入与 `auth_ok` 帧共用，阻断控制字符与超长文本）。
 * @param raw 待校验的原始展示名称。
 * @returns 合法的净化后名称或 undefined。
 */
export function sanitizeRemoteTargetBotName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;

  const clean = raw.trim();
  if (clean.length === 0 || clean.length > 120) return undefined;
  if (/[\0\r\n]/u.test(clean)) return undefined;

  return clean;
}

/**
 * 将 `hub_url` 归一化为 WebSocket `/jb-peer/ws` 连接地址。
 * @param hubUrl `https://...` / `http://...` / `wss://...` / `ws://...` 基址。
 * @returns 完整的反向 WebSocket 连接 URL。
 */
export function buildHubWebSocketUrl(hubUrl: string): string {
  const parsed = new URL(hubUrl.trim());
  if (parsed.protocol === 'https:') {
    parsed.protocol = 'wss:';
  }
  if (parsed.protocol === 'http:') {
    parsed.protocol = 'ws:';
  }
  const cleanPath = parsed.pathname.replace(/\/+$/u, '');
  if (!cleanPath.endsWith('/jb-peer/ws')) {
    parsed.pathname = `${cleanPath}/jb-peer/ws`;
  }
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

/**
 * 解析并校验运行时配置中的 Spoke 选项（将 Hub 授权清单与本地 `peer_node_local_policy` 严格求交集）。
 * @param rawSection 原始 `peer_node` 配置对象。
 * @param rawLocalPolicy 可选友机本地策略 `peer_node_local_policy` 对象。
 * @returns 规范化配置；未启用或为 Hub 模式时返回 undefined。
 */
export function resolveSpokeConfigFromSection(
  rawSection: unknown,
  rawLocalPolicy?: unknown,
): NormalizedSpokeConfig | undefined {
  if (!checks.isRecord(rawSection) || rawSection.mode !== 'spoke') return undefined;

  const validated = parseUntrustedSpokePeerSection(rawSection);
  const localPolicy = scaffoldMod.resolvePeerNodeLocalPolicy(rawLocalPolicy);
  const effectiveTools = scaffoldMod.intersectPeerAllowedTools(validated.allowed_tools, localPolicy);

  let workspaceRoot: string | undefined;
  const rawWs = rawSection.workspace_root ?? rawSection.workspaceRoot;
  if (typeof rawWs === 'string' && rawWs.trim().length > 0) {
    workspaceRoot = rawWs.trim();
  }

  let reconnectMinMs = DEFAULT_RECONNECT_MIN_MS;
  const rawMin = rawSection.reconnect_min_ms ?? rawSection.reconnectMinMs;
  if (typeof rawMin === 'number' && Number.isFinite(rawMin) && rawMin >= 50) {
    reconnectMinMs = Math.floor(rawMin);
  }

  let reconnectMaxMs = DEFAULT_RECONNECT_MAX_MS;
  const rawMax = rawSection.reconnect_max_ms ?? rawSection.reconnectMaxMs;
  if (typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax >= reconnectMinMs) {
    reconnectMaxMs = Math.floor(rawMax);
  }

  let heartbeatMs = DEFAULT_HEARTBEAT_MS;
  const rawHb = rawSection.heartbeat_ms ?? rawSection.heartbeatMs;
  if (typeof rawHb === 'number' && Number.isFinite(rawHb) && rawHb >= 1000) {
    heartbeatMs = Math.floor(rawHb);
  }

  let slowProbeMs = DEFAULT_SLOW_PROBE_4003_MS;
  const rawSlow = rawSection.slow_probe_ms ?? rawSection.slowProbeMs;
  if (typeof rawSlow === 'number' && Number.isFinite(rawSlow) && rawSlow >= 100) {
    slowProbeMs = Math.floor(rawSlow);
  }

  return {
    hubUrl: validated.hub_url,
    nodeId: validated.node_id,
    peerToken: validated.peer_token,
    allowedTools: effectiveTools,
    ...(validated.target_bot_id !== undefined && { targetBotId: validated.target_bot_id }),
    ...(validated.target_bot_name !== undefined && { targetBotName: validated.target_bot_name }),
    ...(workspaceRoot !== undefined && { workspaceRoot }),
    ...(localPolicy.kbDirs !== undefined && { kbDirs: [...localPolicy.kbDirs] }),
    reconnectMinMs,
    reconnectMaxMs,
    heartbeatMs,
    slowProbeMs,
  };
}

/**
 * 判断两份 Spoke 运行时配置是否完全等价（避免无关配置热重载触发无意义的断链重连）。
 * @param prevCfg 当前配置。
 * @param nextCfg 新配置。
 * @returns 完全一致返回 true。
 */
function isSpokeConfigEqual(
  prevCfg: NormalizedSpokeConfig | undefined,
  nextCfg: NormalizedSpokeConfig | undefined,
): boolean {
  if (prevCfg === undefined || nextCfg === undefined) return prevCfg === nextCfg;
  if (prevCfg.hubUrl !== nextCfg.hubUrl) return false;
  if (prevCfg.nodeId !== nextCfg.nodeId) return false;
  if (prevCfg.peerToken !== nextCfg.peerToken) return false;
  if (prevCfg.targetBotId !== nextCfg.targetBotId) return false;
  if (prevCfg.targetBotName !== nextCfg.targetBotName) return false;
  if (prevCfg.workspaceRoot !== nextCfg.workspaceRoot) return false;
  if (prevCfg.reconnectMinMs !== nextCfg.reconnectMinMs) return false;
  if (prevCfg.reconnectMaxMs !== nextCfg.reconnectMaxMs) return false;
  if (prevCfg.heartbeatMs !== nextCfg.heartbeatMs) return false;
  if (prevCfg.slowProbeMs !== nextCfg.slowProbeMs) return false;
  if (prevCfg.allowedTools.length !== nextCfg.allowedTools.length) return false;
  if (prevCfg.allowedTools.some((t, idx) => nextCfg.allowedTools[idx] !== t)) return false;

  const prevKb = prevCfg.kbDirs ?? [];
  const nextKb = nextCfg.kbDirs ?? [];
  if (prevKb.length !== nextKb.length) return false;

  return !prevKb.some((d, idx) => nextKb[idx] !== d);
}

/** 挂起等待远程 Hub 回复的 Spoke 主聊天框请求句柄。 */
interface PendingRemoteChatEntry {
  readonly requestId: string;         /** 请求唯一追踪 ID */
  readonly sessionId: string;         /** Spoke 本地持久化会话 ID */
  readonly botMessageId?: string;     /** Spoke 本地持久化 bot_messages 主键 ID */
  readonly botId: string;             /** 合成远程机器人 ID */
  readonly botName: string;           /** 远程机器人显示名称 */
  readonly createdAt: number;         /** 发送毫秒时间戳 */
}

/**
 * 友机端（Spoke）核心客户端：管理反向 WebSocket 出站隧道、本地消息持久化、工具沙箱调用与配置合并导入。
 */
export class SpokeClient {
  private readonly ctx: cordis.Context;                                               /** Cordis 上下文句柄 */
  readonly toolRunner: runnerMod.SpokeToolRunner;                                     /** 本地 8 工具沙箱执行器 */
  private config: NormalizedSpokeConfig | undefined;                                  /** 当前生效的 Spoke 连接配置 */
  private ws: WebSocket | undefined;                                                  /** 当前底层出站 WebSocket 实例 */
  private connected = false;                                                          /** WS 是否已处于 OPEN 状态 */
  private authenticated = false;                                                      /** 是否已收到 Hub `auth_ok` 确认 */
  private stopped = true;                                                             /** 客户端是否处于停止状态 */
  private reconnectAttempts = 0;                                                      /** 连续重连计数 */
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;                  /** 退避重连定时器 */
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;                 /** 心跳保活定时器 */
  private authTimeoutTimer: ReturnType<typeof setTimeout> | undefined;                /** auth_ok 握手超时定时器 */
  private lastPongAt = 0;                                                             /** 最近一次收到 Hub 活性响应时间戳 */
  private lastConnectedAt: number | null = null;                                      /** 最近认证成功毫秒时间戳 */
  private lastError = '';                                                             /** 最近一次连接错误摘要 */
  private messages: SpokeMessageEntry[] = [];                                         /** 本地缓存消息流（同步至磁盘 JSONL） */
  private outboundQueue: Array<PeerWsChatInFrame | PeerWsChatSendFrame> = [];         /** 断线待发队列 */
  private readonly pendingRemoteChats = new Map<string, PendingRemoteChatEntry>();    /** requestId → 本地会话关联映射 */
  private readonly seenRemoteReplyIds = new Set<string>();                            /** 已落库的远程回复 ID 去重集 */
  private lastRemoteSessionId: string | undefined;                                    /** 最近活跃的远程机器人本地会话 ID */
  private liveTargetBotId: string | undefined;                                        /** 由 auth_ok 或配置同步的最新目标 Bot ID */
  private liveTargetBotName: string | undefined;                                      /** 由 auth_ok 或配置同步的最新目标 Bot 名称 */

  /**
   * 构造 Spoke 客户端实例并按需加载已有本地历史消息。
   * @param ctx Cordis 上下文句柄。
   * @param initialConfig 可选初始 Spoke 配置。
   */
  constructor(ctx: cordis.Context, initialConfig?: NormalizedSpokeConfig) {
    this.ctx = ctx;
    this.config = initialConfig;
    this.liveTargetBotId = initialConfig?.targetBotId;
    this.liveTargetBotName = initialConfig?.targetBotName;
    this.toolRunner = new runnerMod.SpokeToolRunner({
      ctx,
      nodeId: initialConfig?.nodeId,
      workspaceRoot: initialConfig?.workspaceRoot,
      kbDirs: initialConfig?.kbDirs,
    });
    if (initialConfig !== undefined) {
      this.initializeLocalStore(initialConfig.nodeId);
    }
  }

  /**
   * 获取当前激活 Spoke 节点在友机本地的存储与 3 目录连续性根目录。
   * @param nodeId 节点 ID。
   * @returns 本地节点目录路径（`<dataDir>/peers/spoke/<nodeId>`）。
   */
  getSpokeNodeDir(nodeId: string): string {
    const safeId = scaffoldMod.validatePeerNodeId(nodeId);
    return path.join(this.ctx.resources.root, 'peers', 'spoke', safeId);
  }

  /**
   * 初始化指定节点在 Spoke 侧的 3 目录骨架并从磁盘恢复历史消息列表。
   * @param nodeId 节点 ID。
   */
  private initializeLocalStore(nodeId: string): void {
    const nodeDir = this.getSpokeNodeDir(nodeId);
    scaffoldMod.ensurePeerContextScaffold({ scope: 'spoke', nodeId, nodeDir });
    this.loadLocalMessages(nodeId);
  }

  /**
   * 从 `<dataDir>/peers/spoke/<nodeId>/messages.jsonl` 恢复本地历史对话列表。
   * @param nodeId 节点 ID。
   */
  private loadLocalMessages(nodeId: string): void {
    const jsonlPath = path.join(this.getSpokeNodeDir(nodeId), 'messages.jsonl');
    this.messages = [];
    if (!fs.existsSync(jsonlPath)) return;

    let rawTailText: string;
    let fd: number | undefined;
    try {
      fd = fs.openSync(jsonlPath, fs.constants.O_RDONLY);
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size === 0) return;

      const offset = Math.max(0, st.size - MAX_LOCAL_MESSAGES_TAIL_BYTES);
      const readLen = st.size - offset;
      const buf = Buffer.alloc(readLen);
      let pos = 0;
      while (pos < readLen) {
        const n = fs.readSync(fd, buf, pos, readLen - pos, offset + pos);
        if (n <= 0) {
          break;
        }
        pos += n;
      }
      rawTailText = buf.subarray(0, pos).toString('utf8');
      if (offset > 0) {
        const firstNewline = rawTailText.indexOf('\n');
        if (firstNewline >= 0) {
          rawTailText = rawTailText.slice(firstNewline + 1);
        }
      }
    } catch {
      return;
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          //G 忽略文件描述符关闭异常。
        }
      }
    }

    const lines = rawTailText.split(/\r?\n/u).filter((l) => l.trim().length > 0);
    for (const line of lines.slice(-MAX_SPOKE_MESSAGES_MEMORY)) {
      try {
        const parsed: unknown = JSON.parse(line);
        if (checks.isRecord(parsed) && typeof parsed.id === 'string' && typeof parsed.text === 'string') {
          this.messages.push(parsed as unknown as SpokeMessageEntry);
        }
      } catch {
        //G 忽略损坏单行。
      }
    }
  }

  /**
   * 将单条消息写入 Spoke 内存环与本地 `messages.jsonl` + 每日 `chat-YYYY-MM-DD.md`。
   * @param nodeId 节点 ID。
   * @param entry 消息条目对象。
   */
  private recordLocalMessage(nodeId: string, entry: SpokeMessageEntry): void {
    this.messages.push(entry);
    if (this.messages.length > MAX_SPOKE_MESSAGES_MEMORY) {
      this.messages = this.messages.slice(-MAX_SPOKE_MESSAGES_MEMORY);
    }

    const nodeDir = this.getSpokeNodeDir(nodeId);
    fs.mkdirSync(nodeDir, { recursive: true });
    const jsonlPath = path.join(nodeDir, 'messages.jsonl');
    fs.appendFileSync(jsonlPath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });

    let label = `Local (${nodeId})`;
    if (entry.direction !== 'outbound') {
      const workerTag = entry.fromWorker ?? 'Hub';
      label = `AI (${workerTag})`;
    }
    scaffoldMod.appendDailyChatMarkdown({
      baseDir: nodeDir,
      senderLabel: label,
      text: entry.text,
      timestamp: entry.timestamp,
    });
  }

  /**
   * 启动 Spoke 出站反向 WebSocket 连接循环（若尚未配置有效 Spoke 凭据则静默跳过）。
   */
  start(): void {
    if (this.config === undefined) return;

    this.stopped = false;
    this.connectOnce();
  }

  /**
   * 停止当前 Spoke WebSocket 连接、清理定时器并强杀所有进行中的本地工具执行。
   */
  stop(): void {
    this.stopped = true;
    this.clearTimers();
    this.connected = false;
    this.authenticated = false;
    this.toolRunner.abortAll();
    const active = this.ws;
    this.ws = undefined;
    if (active !== undefined) {
      try {
        active.close(1000, 'Spoke client stopped');
      } catch {
        //G 忽略已断开异常。
      }
    }
  }

  /**
   * 使用新配置热切换并重连 Hub 反向 WebSocket（节点 ID 不变时完整保留离线待发队列）。
   * @param nextConfig 新的 Spoke 配置对象（传 undefined 表示清除配置并停止连接）。
   */
  reconnectWithConfig(nextConfig: NormalizedSpokeConfig | undefined): void {
    if (isSpokeConfigEqual(this.config, nextConfig) && !this.stopped && this.ws !== undefined) {
      return;
    }

    const prevNodeId = this.config?.nodeId;
    const preserveQueue = nextConfig !== undefined && prevNodeId !== undefined && nextConfig.nodeId === prevNodeId;

    this.stop();
    this.config = nextConfig;
    this.liveTargetBotId = nextConfig?.targetBotId;
    this.liveTargetBotName = nextConfig?.targetBotName;
    if (!preserveQueue) {
      this.outboundQueue = [];
      this.pendingRemoteChats.clear();
      this.lastRemoteSessionId = undefined;
    }
    this.reconnectAttempts = 0;
    this.lastError = '';
    if (nextConfig === undefined) {
      this.messages = [];
      return;
    }

    this.toolRunner.updateTarget({
      nodeId: nextConfig.nodeId,
      workspaceRoot: nextConfig.workspaceRoot,
      kbDirs: nextConfig.kbDirs,
    });
    this.initializeLocalStore(nextConfig.nodeId);
    this.start();
  }

  /**
   * 构造供 `GET /api/bots` 自动合成展示的远程机器人公开摘要（未配置 Spoke 时返回 undefined）。
   * @returns 远程机器人摘要对象或 undefined。
   */
  getRemoteBotProfile(): RemotePeerBotProfile | undefined {
    const cfg = this.config;
    if (cfg === undefined) return undefined;

    const effectiveTargetBotId = this.liveTargetBotId ?? cfg.targetBotId;
    const effectiveTargetBotName = resolveRemotePeerBotName(
      this.liveTargetBotName ?? cfg.targetBotName,
      effectiveTargetBotId,
    );
    const remoteBotId = buildRemotePeerBotId(effectiveTargetBotId, cfg.nodeId);
    return {
      id: remoteBotId,
      name: effectiveTargetBotName,
      model: `remote/${cfg.nodeId}`,
      workspace: 'remote',
      isRemotePeer: true,
      remoteStatus: {
        connected: this.connected,
        authenticated: this.authenticated,
        nodeId: cfg.nodeId,
        hubUrl: cfg.hubUrl,
      },
    };
  }

  /**
   * 返回当前 Spoke 连接状态与白名单快照（绝不返回 `peerToken` 明文）。
   * @returns `SpokeStatusSnapshot` 状态对象。
   */
  getStatus(): SpokeStatusSnapshot {
    const cfg = this.config;
    let mode: 'spoke' | 'unconfigured' = 'unconfigured';
    let allowedTools: readonly PeerToolName[] = [];
    if (cfg !== undefined) {
      mode = 'spoke';
      allowedTools = [...cfg.allowedTools];
    }
    let workspaceRootText: string;
    try {
      workspaceRootText = this.toolRunner.getWorkspaceRootReal();
    } catch {
      workspaceRootText = '';
    }
    const effectiveTargetBotId = this.liveTargetBotId ?? cfg?.targetBotId;
    let effectiveTargetBotName: string | undefined;
    let remoteBotId: string | undefined;
    if (cfg !== undefined) {
      effectiveTargetBotName = resolveRemotePeerBotName(
        this.liveTargetBotName ?? cfg.targetBotName,
        effectiveTargetBotId,
      );
      remoteBotId = buildRemotePeerBotId(effectiveTargetBotId, cfg.nodeId);
    }
    return {
      configured: cfg !== undefined,
      mode,
      nodeId: cfg?.nodeId ?? '',
      hubUrl: cfg?.hubUrl ?? '',
      ...(effectiveTargetBotId !== undefined && { targetBotId: effectiveTargetBotId }),
      ...(effectiveTargetBotName !== undefined && { targetBotName: effectiveTargetBotName }),
      ...(remoteBotId !== undefined && { remoteBotId }),
      connected: this.connected,
      authenticated: this.authenticated,
      reconnectAttempts: this.reconnectAttempts,
      allowedTools,
      workspaceRoot: workspaceRootText,
      lastConnectedAt: this.lastConnectedAt,
      lastError: this.lastError,
      queuedOutboundCount: this.outboundQueue.length,
    };
  }

  /**
   * 返回当前节点本地已持久化的近期对话消息列表。
   * @param limit 最大返回条数（默认 100，上限 500）。
   * @returns 本地 `SpokeMessageEntry` 列表。
   */
  getMessages(limit = 100): readonly SpokeMessageEntry[] {
    const bounded = Math.max(1, Math.min(Math.floor(limit), MAX_SPOKE_MESSAGES_MEMORY));
    return this.messages.slice(-bounded);
  }

  /**
   * 读取当前 Spoke 节点在友机本地的 3 目录紧凑连续性索引（`soul/` + `memory/` + `skills/`）。
   * @returns 紧凑索引快照。
   */
  getContextIndex(): PeerContextIndexSnapshot {
    const nodeId = this.config?.nodeId ?? 'local';
    return scaffoldMod.loadPeerContextIndex({
      scope: 'spoke',
      nodeId,
      nodeDir: this.getSpokeNodeDir(nodeId),
    });
  }

  /**
   * 从友机本地发送一条对话消息给 Hub（落盘本地历史并通过反向 WS 投递，断线时自动入队重连补发）。
   * @param text 消息文本内容。
   * @returns 落盘后的本地消息记录与是否即时发送标记。
   */
  sendChat(text: string): { readonly message: SpokeMessageEntry; readonly sentOverWs: boolean } {
    if (this.config === undefined) {
      throw new typesMod.PeerNodeError(400, 'SPOKE_NOT_CONFIGURED', '尚未配置外部渠道节点连接信息，请先导入邀请配置');
    }
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw new typesMod.PeerNodeError(400, 'BAD_INPUT', '发送内容不能为空');
    }

    const cleanText = text.trim().slice(0, 64_000);
    const now = Date.now();
    const id = `pin_${crypto.randomUUID()}`;
    const frame: PeerWsChatInFrame = {
      type: 'chat_in',
      id,
      text: cleanText,
      timestamp: now,
    };

    let sentOverWs = false;
    if (this.ws !== undefined && this.ws.readyState === 1 && this.authenticated) {
      try {
        this.ws.send(JSON.stringify(frame));
        sentOverWs = true;
      } catch {
        sentOverWs = false;
      }
    }

    if (!sentOverWs) {
      if (this.outboundQueue.length >= MAX_SPOKE_OUTBOUND_QUEUE) {
        this.outboundQueue.shift();
      }
      this.outboundQueue.push(frame);
    }

    const entry: SpokeMessageEntry = {
      id,
      direction: 'outbound',
      text: cleanText,
      timestamp: now,
      delivered: sentOverWs,
    };
    this.recordLocalMessage(this.config.nodeId, entry);
    return { message: entry, sentOverWs };
  }

  /**
   * 通过 Spoke 主聊天框发送一条 Mode A 远程机器人对话消息：
   * 1. 在 Spoke 本地 `bot_sessions` / `bot_messages` 持久化用户消息与轻量非流式等待状态；
   * 2. 通过反向 WS 发送 `chat_send` 帧至 Hub（断线时自动入队，重连后补发）；
   * 3. 等待 Hub 回推 `chat_status` 与完整终态 `chat_reply` 后自动落库并刷新主聊天框。
   * @param input 会话 ID、正文、来源标识与可选幂等消息 ID（`#783`）。
   * @returns 持久化回执与状态提示文本。
   */
  async dispatchRemoteBotChat(input: DispatchRemoteBotChatInput): Promise<DispatchRemoteBotChatResult> {
    if (this.config === undefined) {
      throw new typesMod.PeerNodeError(400, 'SPOKE_NOT_CONFIGURED', '尚未配置外部渠道节点连接信息，请先导入邀请配置');
    }
    if (typeof input.text !== 'string' || input.text.trim().length === 0) {
      throw new typesMod.PeerNodeError(400, 'BAD_INPUT', '发送内容不能为空');
    }

    const remoteBot = this.getRemoteBotProfile()!;
    const effectiveTargetId = this.liveTargetBotId ?? this.config.targetBotId ?? this.config.nodeId;
    let targetSessionId = `ses_remote_${effectiveTargetId}`;
    if (typeof input.sessionId === 'string' && input.sessionId.trim().length > 0) {
      targetSessionId = input.sessionId.trim();
    }

    const cleanText = input.text.trim().slice(0, 64_000);
    const now = Date.now();
    const requestId = `preq_${crypto.randomUUID()}`;
    const frame: PeerWsChatSendFrame = {
      type: 'chat_send',
      requestId,
      text: cleanText,
      timestamp: now,
      sessionId: targetSessionId,
    };

    let sentOverWs = false;
    if (this.ws !== undefined && this.ws.readyState === 1 && this.authenticated) {
      try {
        this.ws.send(JSON.stringify(frame));
        sentOverWs = true;
      } catch {
        sentOverWs = false;
      }
    }

    if (!sentOverWs) {
      if (this.outboundQueue.length >= MAX_SPOKE_OUTBOUND_QUEUE) {
        this.outboundQueue.shift();
      }
      this.outboundQueue.push(frame);
    }

    let statusMessage = '正在连接远程主机，连通后自动送达…';
    if (sentOverWs) {
      statusMessage = '已送达远程，处理中…';
    }

    let persistedMessageId = requestId;
    const botsSvc = this.ctx.get('bots');
    if (botsSvc !== undefined) {
      const mirrored = await botsSvc.mirrorInboundMessage({
        sessionId: targetSessionId,
        bot: remoteBot.id,
        botOverride: {
          id: remoteBot.id,
          name: remoteBot.name,
          model: remoteBot.model,
          workspace: 'remote',
        },
        text: cleanText,
        from: input.from?.trim() || 'web-ui',
        channel: 'http',
        workspace: 'remote',
        model: remoteBot.model,
        createdAt: now,
        clientMsgId: input.clientMsgId,
        owner: input.owner,
        relayPending: {
          workerId: `remote:${this.config.nodeId}`,
          displayName: remoteBot.name,
          matchedPrefix: 'remote_peer',
          description: statusMessage,
          forwardedAt: now,
        },
      });
      persistedMessageId = mirrored.messageId;
    }

    this.lastRemoteSessionId = targetSessionId;
    this.pendingRemoteChats.set(requestId, {
      requestId,
      sessionId: targetSessionId,
      botMessageId: persistedMessageId,
      botId: remoteBot.id,
      botName: remoteBot.name,
      createdAt: now,
    });
    if (this.pendingRemoteChats.size > 200) {
      const oldestKey = this.pendingRemoteChats.keys().next().value;
      if (oldestKey !== undefined) {
        this.pendingRemoteChats.delete(oldestKey);
      }
    }

    this.recordLocalMessage(this.config.nodeId, {
      id: requestId,
      direction: 'outbound',
      text: cleanText,
      timestamp: now,
      delivered: sentOverWs,
    });

    return {
      sessionId: targetSessionId,
      botId: remoteBot.id,
      botName: remoteBot.name,
      messageId: persistedMessageId,
      requestId,
      sentOverWs,
      statusMessage,
    };
  }

  /**
   * 通过邀请链接或粘贴的 `.yaml` 文本安全导入外部渠道节点配置，
   * 仅合并写入 `peer_node` 节点（100% 保留友机原有的 `providers`/`bots`/`workspaces` 配置），
   * 先备份原有 `config.yaml` 再原子写盘，并在内存中即时重连 Hub。
   * @param input 邀请 URL / YAML 原文、`config.yaml` 目标路径及可选测试网络桩（`#783`）。
   * @returns 导入摘要与备份文件位置。
   */
  async importConfigFromUrlOrYaml(input: ImportSpokeConfigInput): Promise<ImportSpokeConfigResult> {
    let rawUrl = '';
    if (typeof input.inviteUrl === 'string') {
      rawUrl = input.inviteUrl.trim();
    }
    let rawYamlInput = '';
    if (typeof input.yamlText === 'string') {
      rawYamlInput = input.yamlText.trim();
    }
    if (rawUrl.length === 0 && rawYamlInput.length === 0) {
      throw new typesMod.PeerNodeError(400, 'BAD_INPUT', '请提供有效的邀请链接或 YAML 配置文本');
    }

    let sourceYamlText = rawYamlInput;
    if (rawUrl.length > 0) {
      const checkedTarget = await validateAndCheckInviteUrl(rawUrl, input.lookupFn);
      if (input.fetchImpl === undefined && !checkedTarget.isLoopback && checkedTarget.pinnedIp !== undefined) {
        sourceYamlText = await fetchPinnedHttpsInvitePost({
          url: checkedTarget.url,
          pinnedIp: checkedTarget.pinnedIp,
          maxBytes: MAX_INVITE_CONFIG_BYTES,
          timeoutMs: 10_000,
        });
      }
      if (input.fetchImpl !== undefined || checkedTarget.isLoopback) {
        const doFetch = input.fetchImpl ?? ((urlStr: string, init?: RequestInit) => globalThis.fetch(urlStr, init));
        const resp = await doFetch(checkedTarget.url.toString(), {
          method: 'POST',
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
        });
        if (resp.type === 'opaqueredirect' || resp.status === 0) {
          throw new security.SecurityError('SEC-05', 403, '禁止重定向响应');
        }
        security.assertNoOutboundRedirect(resp);
        if (!resp.ok) {
          await resp.body?.cancel().catch(() => undefined);
          throw new typesMod.PeerNodeError(502, 'INVITE_FETCH_FAILED', '拉取邀请配置失败');
        }
        sourceYamlText = await readResponseBodyCapped(resp, MAX_INVITE_CONFIG_BYTES);
      }
    }

    const incomingDoc = yaml.parseDocument(sourceYamlText, { uniqueKeys: true, merge: false });
    if (incomingDoc.errors.length > 0) {
      throw new typesMod.PeerNodeError(400, 'INVALID_YAML', '导入配置不是合法的 YAML 格式');
    }
    const incomingJson: unknown = incomingDoc.toJS({ maxAliasCount: 20 });
    if (!checks.isRecord(incomingJson)) {
      throw new typesMod.PeerNodeError(400, 'INVALID_YAML', '导入配置顶层必须为 YAML 映射对象');
    }

    //G 严格只取 peer_node 节并逐字段清洗，忽略且绝不合入任何远端夹带的 server/providers/bots/programs/local_policy 字段！
    const sanitizedPeerNode = parseUntrustedSpokePeerSection(incomingJson.peer_node);
    const hubGrant = [...sanitizedPeerNode.allowed_tools];
    const targetConfigPath = path.resolve(input.configPath);
    let backupPath: string | undefined;
    let effectiveTools: readonly PeerToolName[] = [];
    let mergedPeerNode: Record<string, unknown> = {};
    let rawLocalPolicy: unknown;
    let finalDoc: yaml.Document;

    if (fs.existsSync(targetConfigPath)) {
      const currentText = fs.readFileSync(targetConfigPath, 'utf8');
      const existingDoc = yaml.parseDocument(currentText, { uniqueKeys: true, merge: false });
      const existingJson: unknown = existingDoc.toJS({ maxAliasCount: 20 });
      if (existingDoc.errors.length > 0 || !checks.isRecord(existingJson)) {
        throw new typesMod.PeerNodeError(400, 'CORRUPT_EXISTING_CONFIG', '现有 config.yaml 格式异常，拒绝覆盖合并');
      }

      backupPath = `${targetConfigPath}.bak.${String(Date.now())}`;
      scaffoldMod.writeFileAtomicSecure(backupPath, currentText);
      pruneOldConfigBackups(targetConfigPath);

      let prevPeer: Record<string, unknown> = {};
      if (checks.isRecord(existingJson.peer_node)) {
        prevPeer = existingJson.peer_node;
      }
      rawLocalPolicy = existingJson.peer_node_local_policy;
      const localPolicy = scaffoldMod.resolvePeerNodeLocalPolicy(rawLocalPolicy);
      effectiveTools = scaffoldMod.intersectPeerAllowedTools(hubGrant, localPolicy);

      const prevWsRoot = prevPeer.workspace_root ?? prevPeer.workspaceRoot;
      const prevHeartbeat = prevPeer.heartbeat_ms ?? prevPeer.heartbeatMs;
      const prevMin = prevPeer.reconnect_min_ms ?? prevPeer.reconnectMinMs;
      const prevMax = prevPeer.reconnect_max_ms ?? prevPeer.reconnectMaxMs;
      const prevSlow = prevPeer.slow_probe_ms ?? prevPeer.slowProbeMs;

      mergedPeerNode = {
        ...sanitizedPeerNode,
        allowed_tools: [...effectiveTools],
        ...(typeof prevWsRoot === 'string' && prevWsRoot.trim().length > 0 && { workspace_root: prevWsRoot.trim() }),
        ...(typeof prevHeartbeat === 'number' && Number.isFinite(prevHeartbeat) && { heartbeat_ms: prevHeartbeat }),
        ...(typeof prevMin === 'number' && Number.isFinite(prevMin) && { reconnect_min_ms: prevMin }),
        ...(typeof prevMax === 'number' && Number.isFinite(prevMax) && { reconnect_max_ms: prevMax }),
        ...(typeof prevSlow === 'number' && Number.isFinite(prevSlow) && { slow_probe_ms: prevSlow }),
      };

      //M 保留现有全部段（providers / bots / workspaces / server / db / programs / channels / peer_node_local_policy）。
      existingDoc.set('peer_node', mergedPeerNode);
      const rawPlugins = existingDoc.get('plugins');
      if (!yaml.isSeq(rawPlugins)) {
        existingDoc.set('plugins', ['peer-node']);
      }
      if (yaml.isSeq(rawPlugins)) {
        const pluginJson = existingDoc.toJS({ maxAliasCount: 20 }) as { readonly plugins?: unknown[] };
        const hasPeerNode = Array.isArray(pluginJson.plugins)
          && pluginJson.plugins.some(
            (entry) => entry === 'peer-node' || (checks.isRecord(entry) && entry.name === 'peer-node'),
          );
        if (!hasPeerNode) {
          rawPlugins.add('peer-node');
        }
      }
      checks.checkYamlConfig(existingDoc.toJS({ maxAliasCount: 20 }));
      finalDoc = existingDoc;
    }

    if (!fs.existsSync(targetConfigPath)) {
      const localPolicy = scaffoldMod.resolvePeerNodeLocalPolicy(undefined);
      effectiveTools = scaffoldMod.intersectPeerAllowedTools(hubGrant, localPolicy);
      mergedPeerNode = {
        ...sanitizedPeerNode,
        allowed_tools: [...effectiveTools],
      };

      const siblingExamplePath = path.join(path.dirname(targetConfigPath), 'config.example.yaml');
      let seededDoc: yaml.Document | undefined;
      if (fs.existsSync(siblingExamplePath)) {
        try {
          const exampleRaw = fs.readFileSync(siblingExamplePath, 'utf8');
          const parsedExampleDoc = yaml.parseDocument(exampleRaw);
          if (parsedExampleDoc.errors.length === 0 && checks.isRecord(parsedExampleDoc.toJS({ maxAliasCount: 20 }))) {
            parsedExampleDoc.set('peer_node', mergedPeerNode);
            const rawPlugins = parsedExampleDoc.get('plugins');
            if (yaml.isSeq(rawPlugins)) {
              const pluginJson = parsedExampleDoc.toJS({ maxAliasCount: 20 }) as { readonly plugins?: unknown[] };
              const hasPeerNode = Array.isArray(pluginJson.plugins)
                && pluginJson.plugins.some(
                  (entry) => entry === 'peer-node' || (checks.isRecord(entry) && entry.name === 'peer-node'),
                );
              if (!hasPeerNode) {
                rawPlugins.add('peer-node');
              }
            }
            checks.checkYamlConfig(parsedExampleDoc.toJS({ maxAliasCount: 20 }));
            seededDoc = parsedExampleDoc;
          }
        } catch {
          //G 若模板解析失败则降级使用全量内置插件默认配置骨架。
        }
      }

      if (seededDoc !== undefined) {
        finalDoc = seededDoc;
      }
      if (seededDoc === undefined) {
        finalDoc = new yaml.Document({
          peer_node: mergedPeerNode,
          plugins: [
            'db',
            'auth',
            'security-gate',
            'programs',
            'runtime-tools',
            'trace',
            'memory',
            'ctlist',
            'agent-core',
            'collab',
            'feishu',
            'web-api',
            'peer-node',
          ],
        });
      }
    }

    scaffoldMod.writeFileAtomicSecure(targetConfigPath, finalDoc!.toString());

    const nextConfig = resolveSpokeConfigFromSection(mergedPeerNode, rawLocalPolicy);
    if (targetConfigPath === path.resolve(this.ctx.resources.configPath)) {
      try {
        this.ctx.resources.reloadConfig();
      } catch {
        //G 若主配置文件尚缺 providers 等全量字段而由内存配置直连，仍立即应用 Spoke 热重连。
      }
    }
    this.reconnectWithConfig(nextConfig);

    const effectiveBotId = buildRemotePeerBotId(sanitizedPeerNode.target_bot_id, sanitizedPeerNode.node_id);
    const effectiveBotName = resolveRemotePeerBotName(
      sanitizedPeerNode.target_bot_name,
      sanitizedPeerNode.target_bot_id,
    );

    return {
      ok: true,
      nodeId: sanitizedPeerNode.node_id,
      hubUrl: sanitizedPeerNode.hub_url,
      botId: effectiveBotId,
      botName: effectiveBotName,
      ...(sanitizedPeerNode.target_bot_id !== undefined && { targetBotId: sanitizedPeerNode.target_bot_id }),
      ...(sanitizedPeerNode.target_bot_name !== undefined && { targetBotName: sanitizedPeerNode.target_bot_name }),
      allowedTools: [...effectiveTools],
      requestedTools: hubGrant,
      grantedTools: [...effectiveTools],
      configPath: targetConfigPath,
      ...(backupPath !== undefined && { backupPath }),
    };
  }

  /**
   * 清理所有重连、心跳与握手超时定时器。
   */
  private clearTimers(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.authTimeoutTimer !== undefined) {
      clearTimeout(this.authTimeoutTimer);
      this.authTimeoutTimer = undefined;
    }
  }

  /**
   * 发起单次 WebSocket 出站连接并绑定生命周期事件。
   */
  private connectOnce(): void {
    if (this.stopped || this.config === undefined) return;

    this.clearTimers();
    this.lastPongAt = 0;
    const activeCfg = this.config;
    const wsUrl = buildHubWebSocketUrl(activeCfg.hubUrl);

    let sock: WebSocket;
    try {
      const WsCtor = WebSocket as unknown as {
        new (url: string, options?: { readonly headers?: Record<string, string> }): WebSocket;
      };
      sock = new WsCtor(wsUrl, {
        headers: {
          Authorization: `Bearer ${activeCfg.peerToken}`,
        },
      });
    } catch (err: unknown) {
      this.lastError = String(err);
      if (err instanceof Error) {
        this.lastError = err.message;
      }
      this.scheduleReconnect();
      return;
    }

    this.ws = sock;

    sock.addEventListener('open', () => {
      if (this.stopped || this.ws !== sock) {
        sock.close();
        return;
      }
      this.connected = true;
      this.reconnectAttempts = 0;
      this.lastError = '';
      this.lastPongAt = Date.now();
      const authTimeoutMs = Math.min(15_000, activeCfg.heartbeatMs);
      this.authTimeoutTimer = setTimeout(() => {
        if (this.ws === sock && !this.authenticated && sock.readyState === 1) {
          sock.close(4001, 'auth_ok timeout');
        }
      }, authTimeoutMs);
      this.startHeartbeat(sock, activeCfg.heartbeatMs);
    });

    sock.addEventListener('message', (ev: MessageEvent) => {
      if (this.ws !== sock || this.stopped) return;
      if (typeof ev.data !== 'string' || ev.data.trim().length === 0) return;

      void this.handleHubFrame(activeCfg, sock, ev.data).catch(() => undefined);
    });

    sock.addEventListener('error', () => {
      if (this.ws !== sock) return;

      if (this.lastError.length === 0) {
        this.lastError = 'WebSocket 连接失败或被 Hub 拒绝';
      }
    });

    sock.addEventListener('close', (ev: CloseEvent) => {
      if (this.ws !== sock) return;

      this.ws = undefined;
      this.connected = false;
      this.authenticated = false;
      this.clearTimers();
      this.toolRunner.abortAll();

      if (ev.code === 4003) {
        this.lastError = ev.reason || '节点已被 Hub 暂停或吊销';
        if (!this.stopped) {
          this.scheduleSlowProbe(activeCfg.slowProbeMs);
        }
        return;
      }
      if (!this.stopped) {
        this.scheduleReconnect();
      }
    });
  }

  /**
   * 调度带等额抖动的指数退避重连定时器（防止集群同时风暴重连）。
   */
  private scheduleReconnect(): void {
    if (this.stopped || this.config === undefined || this.reconnectTimer !== undefined) return;

    const minMs = this.config.reconnectMinMs;
    const maxMs = this.config.reconnectMaxMs;
    const exp = Math.min(8, this.reconnectAttempts);
    const base = Math.min(maxMs, minMs * Math.pow(2, exp));
    const delayMs = Math.max(50, Math.floor(base / 2 + Math.random() * (base / 2)));
    this.reconnectAttempts += 1;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connectOnce();
    }, delayMs);
  }

  /**
   * 收到 4003（节点被暂停/吊销）后安排低频慢速探活，待管理员恢复节点后可自动重连。
   * @param probeDelayMs 探活延迟毫秒数（默认 5 分钟）。
   */
  private scheduleSlowProbe(probeDelayMs: number): void {
    if (this.stopped || this.config === undefined || this.reconnectTimer !== undefined) return;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connectOnce();
    }, probeDelayMs);
  }

  /**
   * 为活跃连接开启定期心跳探测与 2.5× 心跳超时断链检查定时器。
   * @param sock 当前绑定 WebSocket 实例。
   * @param intervalMs 心跳毫秒周期。
   */
  private startHeartbeat(sock: WebSocket, intervalMs: number): void {
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
    }
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== sock || sock.readyState !== 1) return;

      if (this.lastPongAt > 0 && Date.now() - this.lastPongAt > intervalMs * 2.5) {
        try {
          sock.close(4001, 'heartbeat timeout');
        } catch {
          //G 忽略半开连接关闭异常。
        }
        return;
      }

      try {
        sock.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
      } catch {
        //G 发送失败由 close 事件触发重连。
      }
    }, intervalMs);
  }

  /**
   * 处理来自 Hub 的反向 WebSocket 协议帧（`auth_ok`、`pong`、`ping`、`chat_out`、`tool_req`、`tool_cancel`）。
   * @param cfg 当前 Spoke 配置快照。
   * @param sock 当前连接实例。
   * @param rawJson 原始文本帧内容。
   */
  private async handleHubFrame(
    cfg: NormalizedSpokeConfig,
    sock: WebSocket,
    rawJson: string,
  ): Promise<void> {
    let frame: unknown;
    try {
      frame = JSON.parse(rawJson);
    } catch {
      return;
    }
    if (!checks.isRecord(frame) || typeof frame.type !== 'string') return;

    this.lastPongAt = Date.now();

    if (frame.type === 'auth_ok') {
      if (this.authTimeoutTimer !== undefined) {
        clearTimeout(this.authTimeoutTimer);
        this.authTimeoutTimer = undefined;
      }
      this.authenticated = true;
      this.lastConnectedAt = Date.now();
      const validatedTargetBotId = sanitizeRemoteTargetBotId(frame.targetBotId);
      if (validatedTargetBotId !== undefined) {
        this.liveTargetBotId = validatedTargetBotId;
      }
      const validatedTargetBotName = sanitizeRemoteTargetBotName(frame.targetBotName);
      if (validatedTargetBotName !== undefined) {
        this.liveTargetBotName = validatedTargetBotName;
      }
      this.flushOutboundQueue(sock);
      return;
    }
    if (frame.type === 'pong') return;

    if (frame.type === 'ping') {
      let ts = Date.now();
      if (typeof frame.ts === 'number') {
        ts = frame.ts;
      }
      if (sock.readyState === 1) {
        sock.send(JSON.stringify({ type: 'pong', ts }));
      }
      return;
    }

    //G A8 安全红线：未收到 Hub `auth_ok` 完成认证前，严禁处理 `tool_req` 等任何业务/工具控制帧。
    if (!this.authenticated) return;

    if (frame.type === 'tool_cancel') {
      if (typeof frame.callId === 'string' && frame.callId.length > 0) {
        this.toolRunner.cancel(frame.callId);
      }
      return;
    }

    if (frame.type === 'chat_status') {
      await this.handleChatStatusFrame(cfg, frame);
      return;
    }

    if (frame.type === 'chat_reply') {
      await this.handleChatReplyFrame(cfg, frame);
      return;
    }

    if (frame.type === 'chat_out') {
      let text = '';
      if (typeof frame.text === 'string') {
        text = frame.text;
      }
      if (text.trim().length === 0) return;

      let msgId = `pin_${crypto.randomUUID()}`;
      if (typeof frame.id === 'string' && frame.id.length > 0) {
        msgId = frame.id;
      }
      let ts = Date.now();
      if (typeof frame.timestamp === 'number') {
        ts = frame.timestamp;
      }
      const entry: SpokeMessageEntry = {
        id: msgId,
        direction: 'inbound',
        text,
        timestamp: ts,
        delivered: true,
        ...(typeof frame.fromWorker === 'string' && { fromWorker: frame.fromWorker }),
        ...(typeof frame.replyToMessageId === 'string' && { replyToMessageId: frame.replyToMessageId }),
      };
      this.recordLocalMessage(cfg.nodeId, entry);
      return;
    }

    if (frame.type === 'tool_req') {
      await this.executeToolRequest(cfg, sock, frame as unknown as PeerWsToolReqFrame);
    }
  }

  /**
   * 处理 Hub 推回的非流式处理状态帧（`chat_status`），刷新 Spoke 本地会话轻量状态文案或收敛失败态。
   * @param cfg 当前 Spoke 配置快照。
   * @param rawFrame 已解析的 `chat_status` 报文对象。
   */
  private async handleChatStatusFrame(
    cfg: NormalizedSpokeConfig,
    rawFrame: Record<string, unknown>,
  ): Promise<void> {
    let requestId = '';
    if (typeof rawFrame.requestId === 'string') {
      requestId = rawFrame.requestId.trim();
    }
    let statusVal: 'processing' | 'failed' = 'processing';
    if (rawFrame.status === 'failed') {
      statusVal = 'failed';
    }
    let statusMsg = '已送达远程，处理中…';
    if (typeof rawFrame.message === 'string' && rawFrame.message.trim().length > 0) {
      statusMsg = rawFrame.message.trim().slice(0, 500);
    }
    let ts = Date.now();
    if (typeof rawFrame.timestamp === 'number' && Number.isFinite(rawFrame.timestamp)) {
      ts = rawFrame.timestamp;
    }

    const remoteBot = this.getRemoteBotProfile();
    if (remoteBot === undefined) return;

    let pending: PendingRemoteChatEntry | undefined;
    if (requestId.length > 0) {
      pending = this.pendingRemoteChats.get(requestId);
    }
    const effectiveTargetId = this.liveTargetBotId ?? cfg.targetBotId ?? cfg.nodeId;
    const targetSessionId = pending?.sessionId ?? this.lastRemoteSessionId ?? `ses_remote_${effectiveTargetId}`;
    const botsSvc = this.ctx.get('bots');
    if (botsSvc === undefined) return;

    if (statusVal === 'processing') {
      await botsSvc.updateSessionRelayPending({
        sessionId: targetSessionId,
        relayPending: {
          workerId: `remote:${cfg.nodeId}`,
          displayName: remoteBot.name,
          matchedPrefix: 'remote_peer',
          description: statusMsg,
          forwardedAt: pending?.createdAt ?? ts,
        },
      });
      return;
    }

    if (requestId.length > 0) {
      this.pendingRemoteChats.delete(requestId);
    }
    await botsSvc.mirrorReplyMessage({
      sessionId: targetSessionId,
      botMessageId: pending?.botMessageId,
      replyText: statusMsg,
      workerId: `remote:${cfg.nodeId}`,
      from: `peer-remote:${remoteBot.name}`,
      channel: 'relay',
      status: 'failed',
      repliedAt: ts,
      createIfMissing: {
        id: remoteBot.id,
        name: remoteBot.name,
        model: remoteBot.model,
        workspace: 'remote',
      },
    });
  }

  /**
   * 处理 Hub 推回的完整终态回复帧（`chat_reply`，兼容 AI 助手回复与主机负责人随时插话），
   * 去重落库至 Spoke 本地 `bot_sessions` / `bot_messages` 并触发 `session/change` 刷新主聊天框。
   * @param cfg 当前 Spoke 配置快照。
   * @param rawFrame 已解析的 `chat_reply` 报文对象。
   */
  private async handleChatReplyFrame(
    cfg: NormalizedSpokeConfig,
    rawFrame: Record<string, unknown>,
  ): Promise<void> {
    if (typeof rawFrame.text !== 'string' || rawFrame.text.trim().length === 0) return;

    const replyText = rawFrame.text.trim();
    let msgId = `prpl_${crypto.randomUUID()}`;
    if (typeof rawFrame.id === 'string' && rawFrame.id.trim().length > 0) {
      msgId = rawFrame.id.trim();
    }
    if (this.seenRemoteReplyIds.has(msgId)) return;

    this.seenRemoteReplyIds.add(msgId);
    if (this.seenRemoteReplyIds.size > 500) {
      const oldest = this.seenRemoteReplyIds.values().next().value;
      if (oldest !== undefined) {
        this.seenRemoteReplyIds.delete(oldest);
      }
    }

    let requestId = '';
    if (typeof rawFrame.requestId === 'string') {
      requestId = rawFrame.requestId.trim();
    }
    let senderRole: 'assistant' | 'owner' = 'assistant';
    if (rawFrame.sender === 'owner') {
      senderRole = 'owner';
    }
    let ts = Date.now();
    if (typeof rawFrame.timestamp === 'number' && Number.isFinite(rawFrame.timestamp)) {
      ts = rawFrame.timestamp;
    }

    const remoteBot = this.getRemoteBotProfile();
    if (remoteBot === undefined) return;

    let senderName = remoteBot.name;
    if (senderRole === 'owner') {
      senderName = '主机负责人';
    }
    if (typeof rawFrame.senderName === 'string' && rawFrame.senderName.trim().length > 0) {
      senderName = rawFrame.senderName.trim().slice(0, 120);
    }

    let pending: PendingRemoteChatEntry | undefined;
    if (requestId.length > 0) {
      pending = this.pendingRemoteChats.get(requestId);
      this.pendingRemoteChats.delete(requestId);
    }

    const botsSvc = this.ctx.get('bots');
    const effectiveTargetId = this.liveTargetBotId ?? cfg.targetBotId ?? cfg.nodeId;
    let targetSessionId = pending?.sessionId ?? this.lastRemoteSessionId;
    if (targetSessionId === undefined && botsSvc !== undefined) {
      const existingList = await botsSvc.listSessions({ botId: remoteBot.id, limit: 1 });
      if (existingList[0] !== undefined) {
        targetSessionId = existingList[0].id;
      }
    }
    if (targetSessionId === undefined) {
      targetSessionId = `ses_remote_${effectiveTargetId}`;
    }
    this.lastRemoteSessionId = targetSessionId;

    let replyFrom = `peer-remote:${senderName}`;
    if (senderRole === 'owner') {
      replyFrom = `peer-owner:${senderName}`;
    }
    if (botsSvc !== undefined) {
      await botsSvc.mirrorReplyMessage({
        sessionId: targetSessionId,
        botMessageId: pending?.botMessageId,
        replyText,
        workerId: senderName,
        from: replyFrom,
        channel: 'relay',
        status: 'done',
        repliedAt: ts,
        createIfMissing: {
          id: remoteBot.id,
          name: remoteBot.name,
          model: remoteBot.model,
          workspace: 'remote',
        },
      });
    }

    this.recordLocalMessage(cfg.nodeId, {
      id: msgId,
      direction: 'inbound',
      text: replyText,
      timestamp: ts,
      delivered: true,
      fromWorker: senderName,
      ...(typeof rawFrame.replyToMessageId === 'string' && { replyToMessageId: rawFrame.replyToMessageId }),
    });
  }

  /**
   * 冲刷断线期间积压在本地的 `chat_in` 出站队列。
   * @param sock 已完成 `auth_ok` 握手的 WebSocket 实例。
   */
  private flushOutboundQueue(sock: WebSocket): void {
    if (this.outboundQueue.length === 0 || sock.readyState !== 1) return;

    const pending = [...this.outboundQueue];
    this.outboundQueue = [];
    for (let idx = 0; idx < pending.length; idx += 1) {
      try {
        sock.send(JSON.stringify(pending[idx]));
      } catch {
        this.outboundQueue = pending.slice(idx);
        break;
      }
    }
  }

  /**
   * 本地沙箱执行 Hub 下发的 `tool_req`（双侧核验 `allowedTools` 白名单）并回传 `tool_res`。
   * @param cfg 当前 Spoke 配置快照。
   * @param sock 底层 WebSocket 连接。
   * @param req 收到的 `tool_req` 帧对象。
   */
  private async executeToolRequest(
    cfg: NormalizedSpokeConfig,
    sock: WebSocket,
    req: PeerWsToolReqFrame,
  ): Promise<void> {
    let callId = '';
    if (typeof req.callId === 'string') {
      callId = req.callId;
    }
    const tool = req.tool;
    if (callId.length === 0 || typeof tool !== 'string' || !typesMod.PEER_TOOL_NAME_SET.has(tool)) {
      return;
    }

    let resFrame: PeerWsToolResFrame;
    if (!cfg.allowedTools.includes(tool)) {
      resFrame = {
        type: 'tool_res',
        callId,
        tool,
        ok: false,
        output: '',
        error: `本地 Spoke 白名单未放行工具：${tool}`,
        durationMs: 0,
      };
    }
    if (cfg.allowedTools.includes(tool)) {
      let safeArgs: Record<string, unknown> = {};
      if (checks.isRecord(req.args)) {
        safeArgs = req.args;
      }
      let timeoutMs: number | undefined;
      if (typeof req.timeoutMs === 'number') {
        timeoutMs = req.timeoutMs;
      }
      const execOut = await this.toolRunner.execute({
        tool,
        args: safeArgs,
        timeoutMs,
        callId,
      });
      resFrame = {
        type: 'tool_res',
        callId,
        tool,
        ok: execOut.ok,
        output: execOut.output,
        ...(execOut.error !== undefined && { error: execOut.error }),
        durationMs: execOut.durationMs,
        ...(execOut.truncated === true && { truncated: true }),
      };
    }

    if (sock.readyState === 1) {
      sock.send(JSON.stringify(resFrame!));
    }
  }
}
