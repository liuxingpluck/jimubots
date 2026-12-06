/**
 * 积木 AI 单会话竖线轨迹日志解析器（归位 web/shared/）：
 * 1. 同时兼容新版定宽对齐竖线日志与历史单行格式；
 * 2. 解析 [EMIT] 派发事件名与 [HANDLE] 中的「响应=<eventName>」归属标签，将每个 [HANDLE] 精准挂载回对应 [EMIT] 父节点；
 * 3. 调用方：web/shared/SessionLogDrawer.tsx、web/shared/TraceMatrixParser.ts。
 */

/** 可点击查看完整 JSON 快照的引用描述符。 */
export interface TracePayloadRef {
  /** 日期子目录（YYYYMMDD）。 */
  readonly date: string;
  /** 快照 JSON 文件名。 */
  readonly file: string;
  /** 日志中的相对路径文本。 */
  readonly relPath: string;
}

/** 结构化单步执行轨迹节点（顶层节点可挂接缩进子步骤）。 */
export interface TraceStepNode {
  /** 唯一渲染键。 */
  readonly id: string;
  /** 原日志 1 基行号。 */
  readonly lineNo: number;
  /** 触发时钟 HH:mm:ss.SSS。 */
  readonly time: string;
  /** 类别标签（ENTRY / CALL / EMIT / HANDLE / HTTP / READ / MOUNT）。 */
  readonly tag: string;
  /** 调用链或路由主体。 */
  readonly target: string;
  /** 中文业务说明。 */
  readonly reason: string;
  /** 相对 src/ 的源码文件与行号。 */
  readonly location: string;
  /** 耗时文本（如 0.2ms）。 */
  readonly durationMs: string;
  /** 入口 API 或事件标识（仅 ENTRY / HTTP 步骤）。 */
  readonly entryEndpoint?: string;
  /** 入站经过的函数调用链（仅 ENTRY 步骤）。 */
  readonly callChain?: readonly string[];
  /** [EMIT] 节点派发的事件标识（如 session/call-model）。 */
  readonly emittedEvent?: string;
  /** [HANDLE] 节点响应的事件标识（解析自 响应=<eventName>）。 */
  readonly handledEvent?: string;
  /** 缩略载荷或非 void 返回值摘要。 */
  detail: string;
  /** 可选完整脱敏 JSON 快照引用。 */
  payloadRef?: TracePayloadRef;
  /** 是否包含失败或异常标记。 */
  readonly isError: boolean;
  /** 原始完整行文本。 */
  readonly raw: string;
  /** 归属该事件的缩进 [HANDLE] 子步骤列表。 */
  readonly children: TraceStepNode[];
}

/** 顶层竖线日志正则：匹配 "│ HH:mm:ss.SSS [TAG] body"。 */
const TOP_LINE_RE = /^[│|]\s*(\d{2}:\d{2}:\d{2}\.\d{3})\s+\[([A-Z]+)\]\s+(.*)$/u;

/** 缩进子监听行正则：匹配 "│   └─ [HANDLE] body"。 */
const CHILD_LINE_RE = /^[│|]\s+└─\s+\[([A-Z]+)\]\s+(.*)$/u;

/** 折行详情行正则：匹配 "│   ├─ 详情：..."。 */
const DETAIL_LINE_RE = /^[│|]\s+├─\s+详情：(.*)$/u;

/** 相对 src/ 的文件:行号前缀正则（位于新版首段开头）。 */
const LEADING_LOC_RE = /^([A-Za-z0-9_./-]+\.(?:js|ts|tsx|mjs):\d+)\s+(.*)$/u;

/** 源码文件位置正则（兼容历史格式中作为独立分段出现的位置）。 */
const STANDALONE_LOC_RE = /^([A-Za-z0-9_./-]+\.(?:js|ts|tsx|mjs):\d+)(?:\s+->\s+(.*))?$/u;

/** 业务说明标签前缀正则（匹配全角冒号前缀，避免误匹配 响应=<event> 等号标记）。 */
const REASON_PREFIX_RE = /^(说明|初始化|响应|监听|请求)：\s*/u;

/** [HANDLE] 行响应事件归属标记正则：匹配 "响应=session/call-model"。 */
const HANDLED_EVENT_RE = /^响应\s*=\s*([A-Za-z0-9_./:-]+)$/u;

/** 耗时片段与可选返回值箭头正则。 */
const DURATION_RE = /^耗时\s+([\d.]+ms)(?:\s+->\s+(.*))?$/u;

/** JSON 快照相对路径提取正则。 */
const JSON_REF_RE = /JSON:\s*(?:\.\.\/)?payloads\/(\d{8})\/([A-Za-z0-9_-]+\.json)/u;

/**
 * 安全返回非空字符串或兜底文本（内部辅助）。
 * @param input 原始候选文本与兜底串。
 * @returns 归一化后的字符串。
 */
function readTextOrFallback(input: {
  /** 可选原始字符串。 */
  readonly value: string | undefined;
  /** 缺失时的兜底文本。 */
  readonly fallback: string;
}): string {
  if (input.value !== undefined) return input.value;

  return input.fallback;
}

/**
 * 去除「说明： / 初始化： / 响应： / 监听： / 请求：」前缀空白，提炼干净中文说明。
 * @param input 原始理由分段。
 * @returns 清理后的中文业务说明。
 */
function cleanReasonSegment(input: {
  /** 原始中文业务说明分段文本。 */
  readonly text: string;
}): string {
  return input.text.replace(REASON_PREFIX_RE, '').trim();
}

/**
 * 从 [EMIT] 节点的调用目标中提取标准事件标识。
 * @param input 包含目标文本的参数对象。
 * @returns 规范化事件标识，无法提取返回 undefined。
 */
function extractEmittedEvent(input: {
  /** 节点目标调用链文本。 */
  readonly target: string;
}): string | undefined {
  let rawEvent = input.target.trim();
  const arrowIdx = rawEvent.indexOf(' -> ');
  if (arrowIdx >= 0) {
    rawEvent = rawEvent.slice(arrowIdx + 4).trim();
  }
  const cleanEvent = rawEvent.replace(/\s+\[[^\]]+\]$/u, '').trim();
  if (cleanEvent.length === 0) return undefined;

  return cleanEvent;
}

/**
 * 在已有顶层节点中从后往前查找最近一条派发指定事件的 [EMIT] 父节点。
 * @param input 已有顶层节点列表与目标响应事件名。
 * @returns 匹配到的最近 [EMIT] 节点，未找到返回 undefined。
 */
function findMatchingEmitParent(input: {
  /** 已有顶层轨迹节点列表。 */
  readonly roots: readonly TraceStepNode[];
  /** 目标响应事件标识。 */
  readonly eventName: string;
}): TraceStepNode | undefined {
  for (let idx = input.roots.length - 1; idx >= 0; idx -= 1) {
    const candidate = input.roots[idx];
    if (candidate !== undefined && candidate.tag === 'EMIT' && candidate.emittedEvent === input.eventName) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * 解析单行正文分段，同时兼容新版（路径前置与 响应=<event>）与旧版（路径后置）格式。
 * @param input 行号、时钟、标签、标签后正文与完整原始行。
 * @returns 结构化轨迹节点。
 */
function parseStructuredSegments(input: {
  /** 1 基日志行号。 */
  readonly lineNo: number;
  /** 触发时钟字符串。 */
  readonly time: string;
  /** 日志标签字符串。 */
  readonly tag: string;
  /** 标签之后的正文文本。 */
  readonly body: string;
  /** 原始日志行全文。 */
  readonly raw: string;
}): TraceStepNode {

  //==========================================================
  //  1. 切分竖线分段并解析首段前置源码位置与目标主体
  //==========================================================
  /** 按标准竖线分隔符拆解后的日志字段列表。 */
  const rawSegments = input.body.split(' | ');
  const firstSegment = readTextOrFallback({ value: rawSegments[0], fallback: '' }).trim();
  /** 相对 src/ 的源码文件与行号定位。 */
  let location = '';
  /** 当前轨迹节点的核心调用链或事件处理器名称。 */
  let target = firstSegment;

  const leadingLoc = LEADING_LOC_RE.exec(firstSegment);
  if (leadingLoc !== null) {
    location = readTextOrFallback({ value: leadingLoc[1], fallback: '' });
    target = readTextOrFallback({ value: leadingLoc[2], fallback: '' }).trim();
  }

  /** 入口路由或入站事件名（仅 ENTRY / HTTP 步骤填充）。 */
  let entryEndpoint: string | undefined;
  if (input.tag === 'ENTRY' || input.tag === 'HTTP') {
    const arrowIdx = target.indexOf(' -> ');
    if (arrowIdx > 0) {
      entryEndpoint = target.slice(0, arrowIdx).trim();
    }
    if (entryEndpoint === undefined && target.length > 0) {
      entryEndpoint = target;
    }
  }

  /** [EMIT] 节点派发出的标准事件标识（供后续 [HANDLE] 按事件名精准回挂）。 */
  let emittedEvent: string | undefined;
  if (input.tag === 'EMIT') {
    emittedEvent = extractEmittedEvent({ target });
  }

  //==========================================================
  //  2. 遍历后续分段，提取响应事件、中文理由、调用链、耗时与非 void 返回值
  //==========================================================
  /** 节点中文业务说明文本。 */
  let reason = '';
  /** 节点执行耗时文本。 */
  let durationMs = '';
  /** [HANDLE] 节点声明响应的事件标识。 */
  let handledEvent: string | undefined;
  /** 返回值摘要与附加详情片段列表。 */
  const detailParts: string[] = [];
  /** 入口受理经过的函数调用链列表。 */
  const callChain: string[] = [];

  for (let index = 1; index < rawSegments.length; index += 1) {
    const seg = readTextOrFallback({ value: rawSegments[index], fallback: '' }).trim();
    if (seg.length === 0) {
      continue;
    }

    const handledMatch = HANDLED_EVENT_RE.exec(seg);
    if (handledMatch !== null) {
      const eventToken = readTextOrFallback({ value: handledMatch[1], fallback: '' }).trim();
      if (eventToken.length > 0) {
        handledEvent = eventToken;
      }
      continue;
    }

    if (reason.length === 0 && REASON_PREFIX_RE.test(seg)) {
      reason = cleanReasonSegment({ text: seg });
      continue;
    }

    if (seg.startsWith('链路：')) {
      const rawChain = seg.slice('链路：'.length).trim();
      for (const hop of rawChain.split(/\s*(?:->|→)\s*/u)) {
        const cleanHop = hop.trim();
        if (cleanHop.length > 0) {
          callChain.push(cleanHop);
        }
      }
      continue;
    }

    const durMatch = DURATION_RE.exec(seg);
    if (durMatch !== null) {
      durationMs = readTextOrFallback({ value: durMatch[1], fallback: '' });
      const arrowOut = readTextOrFallback({ value: durMatch[2], fallback: '' }).trim();
      if (arrowOut.length > 0 && arrowOut !== 'void' && arrowOut !== 'undefined') {
        detailParts.push(`返回 -> ${arrowOut}`);
      }
      continue;
    }

    const locMatch = STANDALONE_LOC_RE.exec(seg);
    if (locMatch !== null && location.length === 0) {
      location = readTextOrFallback({ value: locMatch[1], fallback: '' });
      const readVal = readTextOrFallback({ value: locMatch[2], fallback: '' }).trim();
      if (readVal.length > 0) {
        detailParts.push(`值 -> ${readVal}`);
      }
      continue;
    }

    if (reason.length === 0 && index === 1) {
      reason = seg;
      continue;
    }

    detailParts.push(seg);
  }

  //==========================================================
  //  3. 汇总异常标记并返回结构化轨迹节点
  //==========================================================
  let resolvedChain: readonly string[] | undefined;
  if (callChain.length > 0) {
    resolvedChain = callChain;
  }
  const lowerRaw = input.raw.toLowerCase();
  const isError = input.tag === 'ERROR' || lowerRaw.includes('fail ') || input.raw.includes('失败');

  return {
    id: `step-${String(input.lineNo)}`,
    lineNo: input.lineNo,
    time: input.time,
    tag: input.tag,
    target,
    reason,
    location,
    durationMs,
    entryEndpoint,
    callChain: resolvedChain,
    emittedEvent,
    handledEvent,
    detail: detailParts.join('  |  '),
    isError,
    raw: input.raw,
    children: [],
  };
}

/**
 * 将紧随主行下方的「├─ 详情：...」折行挂载回最近一个父节点（并提取 JSON 快照链接）。
 * @param input 目标父节点与折行正文。
 * @returns 无返回值。
 */
function attachDetailLine(input: {
  /** 目标挂接父轨迹节点。 */
  readonly parent: TraceStepNode;
  /** 折行详情正文内容。 */
  readonly detailBody: string;
}): void {
  const jsonMatch = JSON_REF_RE.exec(input.detailBody);
  let cleanDetail = input.detailBody.trim();
  if (jsonMatch !== null) {
    const datePart = readTextOrFallback({ value: jsonMatch[1], fallback: '' });
    const filePart = readTextOrFallback({ value: jsonMatch[2], fallback: '' });
    if (datePart.length === 8 && filePart.length > 0) {
      input.parent.payloadRef = {
        date: datePart,
        file: filePart,
        relPath: `../payloads/${datePart}/${filePart}`,
      };
    }
    cleanDetail = cleanDetail.replace(/\s*\|\s*JSON:\s*\S+/u, '').replace(/^JSON:\s*\S+/u, '').trim();
  }
  if (cleanDetail.length === 0) return;

  if (input.parent.detail.length === 0) {
    input.parent.detail = cleanDetail;
    return;
  }
  input.parent.detail = `${input.parent.detail}  |  ${cleanDetail}`;
}

/**
 * 将单会话原始日志行数组解析为带父子缩进关系的「时间轨迹堆栈」节点列表。
 * 调用方：web/shared/SessionLogDrawer.tsx。
 * @param input 包含原始日志行数组的参数对象。
 * @returns 顶层轨迹节点数组（自动合并折行详情并按事件名精准挂接 [HANDLE] 子节点）。
 */
export function parseTraceTimeline(input: {
  /** 单会话切片原始日志行只读数组。 */
  readonly lines: readonly string[];
}): TraceStepNode[] {

  //==========================================================
  //  1. 初始化顶层节点结果集与最近顶层父节点指针
  //==========================================================
  /** 顶层时间轨迹节点列表。 */
  const roots: TraceStepNode[] = [];
  /** 最近解析出的顶层父节点（用于挂载折行详情及兼容无响应标签的旧日志）。 */
  let lastParent: TraceStepNode | undefined;

  //==========================================================
  //  2. 逐行识别折行详情、[HANDLE] 子监听与顶层事件节点
  //==========================================================
  for (let idx = 0; idx < input.lines.length; idx += 1) {
    const raw = readTextOrFallback({ value: input.lines[idx], fallback: '' });
    if (raw.trim().length === 0) {
      continue;
    }

    const detailMatch = DETAIL_LINE_RE.exec(raw);
    if (detailMatch !== null && lastParent !== undefined) {
      attachDetailLine({
        parent: lastParent,
        detailBody: readTextOrFallback({ value: detailMatch[1], fallback: '' }),
      });
      continue;
    }

    const lineNo = idx + 1;
    const childMatch = CHILD_LINE_RE.exec(raw);
    if (childMatch !== null) {
      const childNode = parseStructuredSegments({
        lineNo,
        time: '',
        tag: readTextOrFallback({ value: childMatch[1], fallback: 'HANDLE' }),
        body: readTextOrFallback({ value: childMatch[2], fallback: '' }),
        raw,
      });
      if (childNode.handledEvent !== undefined && childNode.handledEvent.length > 0) {
        const matchedEmitParent = findMatchingEmitParent({ roots, eventName: childNode.handledEvent });
        if (matchedEmitParent !== undefined) {
          matchedEmitParent.children.push(childNode);
          continue;
        }
      }
      if (lastParent !== undefined) {
        lastParent.children.push(childNode);
        continue;
      }
      roots.push(childNode);
      continue;
    }

    const topMatch = TOP_LINE_RE.exec(raw);
    if (topMatch !== null) {
      const topNode = parseStructuredSegments({
        lineNo,
        time: readTextOrFallback({ value: topMatch[1], fallback: '' }),
        tag: readTextOrFallback({ value: topMatch[2], fallback: 'LOG' }),
        body: readTextOrFallback({ value: topMatch[3], fallback: '' }),
        raw,
      });
      roots.push(topNode);
      lastParent = topNode;
      continue;
    }

    const fallbackNode: TraceStepNode = {
      id: `step-${String(lineNo)}`,
      lineNo,
      time: '',
      tag: 'LOG',
      target: raw.replace(/^[│|]\s*/u, ''),
      reason: '',
      location: '',
      durationMs: '',
      detail: '',
      isError: false,
      raw,
      children: [],
    };
    roots.push(fallbackNode);
    lastParent = fallbackNode;
  }

  return roots;
}
