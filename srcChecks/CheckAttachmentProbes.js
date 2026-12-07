// @ts-check
/**
 * 积木 AI 后端全站图片与文件附件托管底座离线自检探针（供 Check_App.ts 调用）：
 * 1. 核心职责：闭环验证 POST /api/attachments、GET /api/attachments/:id（及 /:fileName）、
 *    DELETE /api/attachments/:id、100 MiB 上限与空数据拦截、SVG 强制下载防脚本、远端 ?token= 放行与
 *    HttpTrace URL 脱敏日志，以及磁盘实体/.meta.json 落盘与零宿主机路径泄漏；
 * 2. 核心导出：检查附件托管闭环（由 src/Check_App.ts 的 checkRuntimeContracts 调用）。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as mainEntry from '../src/Main.js';
import * as httpTrace from '../src/plugins/ch_web_api/HttpTrace.js';
import * as recordUtils from '../src/utils/RecordUtils.js';

/** 探针远端鉴权共享令牌。 */
const ATT_PROBE_TOKEN = 'att-probe-secret-token-2026';

/** 探针最小 config.yaml（仅配置远端鉴权令牌）。 */
const ATT_PROBE_YAML = ['server:', `  token: ${ATT_PROBE_TOKEN}`].join('\n');

/** 校验宿主机绝对路径泄漏正则（Windows 盘符、UNC 与常见 POSIX 根目录绝对路径）。 */
const HOST_ABS_PATH_RE = /(?:[A-Za-z]:[\\/]|\\\\[A-Za-z0-9_.-]+\\|\/(?:Users|home|var|tmp|root|mnt|private)\/)/u;

/** 校验合法附件 ID 格式正则。 */
const ATTACHMENT_ID_RE = /^att_\d{8}_[a-f0-9]{12}$/u;

/** 100 MiB 单附件二进制字节上限常量（与 AttachmentRoutes 契约对齐）。 */
const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;

/**
 * 断言文本响应或元数据绝不泄露宿主机绝对路径。
 * @param {{
 *   readonly label: string,
 *   readonly text: string,
 *   readonly tempDir: string,
 *   readonly errors: string[],
 * }} input 标签、待检文本、临时根目录与错误数组。
 */
function assertNoHostPathLeak(input) {
  if (input.text.includes(input.tempDir) || HOST_ABS_PATH_RE.test(input.text)) {
    input.errors.push(`[宿主机路径泄漏] ${input.label} 包含绝对路径：${input.text.slice(0, 180)}`);
  }
}

/**
 * 断言 HTTP 响应头包含必需的安全防线字段并校验预期 Content-Disposition 前缀。
 * @param {{
 *   readonly label: string,
 *   readonly headers: Record<string, unknown>,
 *   readonly expectedMimePrefix: string,
 *   readonly expectedDisposition: 'inline' | 'attachment',
 *   readonly errors: string[],
 * }} input 标签、响应头对象、期望 MIME 前缀、期望处置方式与错误数组。
 */
function assertDownloadHeaders(input) {
  const ct = String(input.headers['content-type']);
  const cd = String(input.headers['content-disposition']);
  const xcto = String(input.headers['x-content-type-options']);
  const cc = String(input.headers['cache-control']);
  if (!ct.toLowerCase().startsWith(input.expectedMimePrefix)) {
    input.errors.push(`[附件响应头错误] ${input.label} content-type=${ct}`);
  }
  if (!cd.startsWith(`${input.expectedDisposition};`)) {
    input.errors.push(`[附件处置头错误] ${input.label} 预期 ${input.expectedDisposition}，实际=${cd}`);
  }
  if (input.expectedDisposition === 'attachment' && !cd.includes("filename*=UTF-8''")) {
    input.errors.push(`[附件下载头缺失编码] ${input.label} 缺少 filename*=UTF-8''：${cd}`);
  }
  if (xcto.toLowerCase() !== 'nosniff') {
    input.errors.push(`[防嗅探头缺失] ${input.label} x-content-type-options=${xcto}`);
  }
  if (cc !== 'private, max-age=86400') {
    input.errors.push(`[缓存头错误] ${input.label} cache-control=${cc}`);
  }
}

/**
 * 验证 PNG 图片、通用文本/PDF/无扩展名文件上传、字节一致性读取、?download=1 与 SVG 防脚本处置头。
 * @param {{
 *   readonly fastify: import('fastify').FastifyInstance,
 *   readonly tempDir: string,
 *   readonly errors: string[],
 * }} input Fastify 测试实例、临时根目录与错误收集数组。
 * @returns {Promise<{ readonly pngId: string, readonly allIds: string[] }>} 上传成功的 PNG 编号与全部测试附件编号。
 */
async function 检查上传读取与处置头(input) {
  const { fastify, tempDir, errors } = input;
  /** 记录创建的全部附件 ID 供后续清理 @type {string[]} */
  const allIds = [];

  //==========================================================
  //  1. 上传 PNG（含 DataURL 前缀与中文文件名）并校验落盘与零绝对路径
  //==========================================================
  const pngBytes = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  ]);
  const pngRes = await fastify.inject({
    method: 'POST',
    url: '/api/attachments',
    payload: {
      fileName: '../../evil\\dir/demo-图.png',
      dataBase64: `data:image/png;base64,${pngBytes.toString('base64')}`,
    },
  });
  const pngJson = recordUtils.toPlainObject(JSON.parse(pngRes.body));
  const pngAtt = recordUtils.toPlainObject(pngJson.attachment);
  const pngId = recordUtils.readStringField({ record: pngAtt, keys: ['id'] });
  if (
    pngRes.statusCode !== 201
    || pngJson.ok !== true
    || !ATTACHMENT_ID_RE.test(pngId)
    || pngAtt.fileName !== 'demo-图.png'
    || pngAtt.mimeType !== 'image/png'
    || pngAtt.size !== pngBytes.length
    || pngAtt.isImage !== true
    || pngAtt.url !== `./api/attachments/${pngId}`
    || pngAtt.apiPath !== `/api/attachments/${pngId}`
  ) {
    errors.push(`[上传 PNG 失败] status=${String(pngRes.statusCode)} body=${pngRes.body}`);
    return { pngId: '', allIds };
  }
  allIds.push(pngId);
  assertNoHostPathLeak({ label: 'POST /api/attachments (png)', text: pngRes.body, tempDir, errors });

  const datePart = pngId.slice(4, 12);
  const dayFolder = `${datePart.slice(0, 4)}-${datePart.slice(4, 6)}-${datePart.slice(6, 8)}`;
  const diskEntityPath = path.join(tempDir, 'channels', 'ch_bot_default_master', dayFolder, 'attachments', `${pngId}.png`);
  const diskMetaPath = path.join(tempDir, 'channels', 'ch_bot_default_master', dayFolder, 'attachments', `${pngId}.meta.json`);
  if (!fs.existsSync(diskEntityPath) || !fs.existsSync(diskMetaPath)) {
    errors.push(`[附件落盘缺失] 未找到 ${diskEntityPath} 或 .meta.json`);
  }
  if (fs.existsSync(diskMetaPath)) {
    assertNoHostPathLeak({
      label: `${pngId}.meta.json`,
      text: fs.readFileSync(diskMetaPath, 'utf8'),
      tempDir,
      errors,
    });
  }

  //==========================================================
  //  2. 验证 GET /:id、GET /:id/:fileName 二进制一致性与 ?download=1 下载头
  //==========================================================
  const getPngRes = await fastify.inject({ method: 'GET', url: `/api/attachments/${pngId}` });
  if (getPngRes.statusCode !== 200 || Buffer.compare(getPngRes.rawPayload, pngBytes) !== 0) {
    errors.push(`[读取 PNG 字节不一致] status=${String(getPngRes.statusCode)}`);
  }
  assertDownloadHeaders({
    label: 'GET PNG inline',
    headers: getPngRes.headers,
    expectedMimePrefix: 'image/png',
    expectedDisposition: 'inline',
    errors,
  });

  const getNamedRes = await fastify.inject({
    method: 'GET',
    url: `/api/attachments/${pngId}/${encodeURIComponent('demo-图.png')}`,
  });
  if (getNamedRes.statusCode !== 200 || Buffer.compare(getNamedRes.rawPayload, pngBytes) !== 0) {
    errors.push(`[读取带文件名路由失败] status=${String(getNamedRes.statusCode)}`);
  }

  const dlRes = await fastify.inject({ method: 'GET', url: `/api/attachments/${pngId}?download=1` });
  if (dlRes.statusCode !== 200 || Buffer.compare(dlRes.rawPayload, pngBytes) !== 0) {
    errors.push(`[下载模式读取失败] status=${String(dlRes.statusCode)}`);
  }
  assertDownloadHeaders({
    label: 'GET PNG ?download=1',
    headers: dlRes.headers,
    expectedMimePrefix: 'image/png',
    expectedDisposition: 'attachment',
    errors,
  });

  //==========================================================
  //  3. 上传通用文件（.txt / .pdf / 无扩展名 .bin）与 SVG 强制 attachment 防脚本
  //==========================================================
  const txtBytes = Buffer.from('通用文本附件内容 2026', 'utf8');
  const txtRes = await fastify.inject({
    method: 'POST',
    url: '/api/attachments',
    payload: { fileName: 'readme.txt', dataBase64: txtBytes.toString('base64') },
  });
  const txtAtt = recordUtils.toPlainObject(recordUtils.toPlainObject(JSON.parse(txtRes.body)).attachment);
  const txtId = recordUtils.readStringField({ record: txtAtt, keys: ['id'] });
  if (txtRes.statusCode !== 201 || txtAtt.mimeType !== 'text/plain' || txtAtt.isImage !== false) {
    errors.push(`[上传 TXT 失败] status=${String(txtRes.statusCode)} body=${txtRes.body}`);
  }
  if (txtId.length > 0) {
    allIds.push(txtId);
    const getTxt = await fastify.inject({ method: 'GET', url: `/api/attachments/${txtId}` });
    if (getTxt.statusCode !== 200 || Buffer.compare(getTxt.rawPayload, txtBytes) !== 0) {
      errors.push(`[读取 TXT 失败] status=${String(getTxt.statusCode)}`);
    }
    assertDownloadHeaders({
      label: 'GET TXT inline',
      headers: getTxt.headers,
      expectedMimePrefix: 'text/plain',
      expectedDisposition: 'inline',
      errors,
    });
  }

  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF', 'ascii');
  const pdfRes = await fastify.inject({
    method: 'POST',
    url: '/api/attachments',
    payload: { fileName: `${'长文件名'.repeat(40)}.pdf`, dataBase64: pdfBytes.toString('base64') },
  });
  const pdfAtt = recordUtils.toPlainObject(recordUtils.toPlainObject(JSON.parse(pdfRes.body)).attachment);
  const pdfId = recordUtils.readStringField({ record: pdfAtt, keys: ['id'] });
  const pdfName = recordUtils.readStringField({ record: pdfAtt, keys: ['fileName'] });
  if (
    pdfRes.statusCode !== 201
    || pdfAtt.mimeType !== 'application/pdf'
    || pdfAtt.isImage !== false
    || pdfName.length > 120
    || !pdfName.endsWith('.pdf')
  ) {
    errors.push(`[上传 PDF 或文件名截断失败] body=${pdfRes.body}`);
  }
  if (pdfId.length > 0) {
    allIds.push(pdfId);
    const getPdf = await fastify.inject({ method: 'GET', url: `/api/attachments/${pdfId}` });
    assertDownloadHeaders({
      label: 'GET PDF inline',
      headers: getPdf.headers,
      expectedMimePrefix: 'application/pdf',
      expectedDisposition: 'inline',
      errors,
    });
  }

  const rawBinBytes = Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05]);
  const binRes = await fastify.inject({
    method: 'POST',
    url: '/api/attachments',
    payload: { fileName: 'rawblob', dataBase64: rawBinBytes.toString('base64') },
  });
  const binAtt = recordUtils.toPlainObject(recordUtils.toPlainObject(JSON.parse(binRes.body)).attachment);
  const binId = recordUtils.readStringField({ record: binAtt, keys: ['id'] });
  if (binRes.statusCode !== 201 || binId.length === 0) {
    errors.push(`[上传无扩展名文件失败] body=${binRes.body}`);
  }
  if (binId.length > 0) {
    allIds.push(binId);
    const binDp = binId.slice(4, 12);
    const binDay = `${binDp.slice(0, 4)}-${binDp.slice(4, 6)}-${binDp.slice(6, 8)}`;
    const binDiskPath = path.join(tempDir, 'channels', 'ch_bot_default_master', binDay, 'attachments', `${binId}.bin`);
    if (!fs.existsSync(binDiskPath)) {
      errors.push(`[无扩展名 .bin 落盘缺失] ${binDiskPath}`);
    }
  }

  // 验证超过 Fastify 默认 1 MiB 上限的 1.5 MiB 文件可正常经 Base64 上传与读回。
  const mediumBytes = Buffer.alloc(1536 * 1024, 0x5a);
  const medRes = await fastify.inject({
    method: 'POST',
    url: '/api/attachments',
    payload: { fileName: 'medium.bin', dataBase64: mediumBytes.toString('base64') },
  });
  const medAtt = recordUtils.toPlainObject(recordUtils.toPlainObject(JSON.parse(medRes.body)).attachment);
  const medId = recordUtils.readStringField({ record: medAtt, keys: ['id'] });
  if (medRes.statusCode !== 201 || medAtt.size !== mediumBytes.length || medId.length === 0) {
    errors.push(`[上传 1.5 MiB 附件失败] status=${String(medRes.statusCode)} body=${medRes.body}`);
  }
  if (medId.length > 0) {
    allIds.push(medId);
  }

  const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
  const svgRes = await fastify.inject({
    method: 'POST',
    url: '/api/attachments',
    payload: { fileName: 'vector.svg', dataBase64: svgBytes.toString('base64') },
  });
  const svgAtt = recordUtils.toPlainObject(recordUtils.toPlainObject(JSON.parse(svgRes.body)).attachment);
  const svgId = recordUtils.readStringField({ record: svgAtt, keys: ['id'] });
  if (svgRes.statusCode !== 201 || svgAtt.mimeType !== 'image/svg+xml' || svgAtt.isImage !== true) {
    errors.push(`[上传 SVG 失败] body=${svgRes.body}`);
  }
  if (svgId.length > 0) {
    allIds.push(svgId);
    const getSvg = await fastify.inject({ method: 'GET', url: `/api/attachments/${svgId}` });
    assertDownloadHeaders({
      label: 'GET SVG force attachment',
      headers: getSvg.headers,
      expectedMimePrefix: 'image/svg+xml',
      expectedDisposition: 'attachment',
      errors,
    });
  }

  return { pngId, allIds };
}

/**
 * 验证非法 ID 400、缺失 404、空数据 400、超限 413、远端 401/?token= 放行、HttpTrace 脱敏及 DELETE 清理。
 * @param {{
 *   readonly fastify: import('fastify').FastifyInstance,
 *   readonly app: import('../src/Bus.ts').JimuApp,
 *   readonly tempDir: string,
 *   readonly pngId: string,
 *   readonly allIds: readonly string[],
 *   readonly capturedLogs: readonly string[],
 *   readonly errors: string[],
 * }} input Fastify 实例、应用句柄、临时目录、PNG 编号、待清理列表、日志缓冲与错误数组。
 * @returns {Promise<void>} 校验完成承诺。
 */
async function 检查边界鉴权脱敏与删除(input) {
  const { fastify, app, tempDir, pngId, allIds, capturedLogs, errors } = input;

  //==========================================================
  //  1. 验证非法 ID 400、缺失 404、空数据 400 与超过 100 MiB 返回 413
  //==========================================================
  const badGet = await fastify.inject({ method: 'GET', url: '/api/attachments/bad-id' });
  const traversalGet = await fastify.inject({ method: 'GET', url: '/api/attachments/..%2F..%2Fconfig.yaml' });
  const badDelete = await fastify.inject({ method: 'DELETE', url: '/api/attachments/bad-id' });
  if (badGet.statusCode !== 400 || traversalGet.statusCode !== 400 || badDelete.statusCode !== 400) {
    errors.push(
      `[非法 ID 未拦截 400] get=${String(badGet.statusCode)}`
        + ` traversal=${String(traversalGet.statusCode)} del=${String(badDelete.statusCode)}`,
    );
  }

  const missingGet = await fastify.inject({ method: 'GET', url: '/api/attachments/att_20261204_000000000000' });
  const missingDel = await fastify.inject({ method: 'DELETE', url: '/api/attachments/att_20261204_000000000000' });
  if (missingGet.statusCode !== 404 || missingDel.statusCode !== 404) {
    errors.push(`[缺失附件未返回 404] get=${String(missingGet.statusCode)} del=${String(missingDel.statusCode)}`);
  }

  const emptyUpload = await fastify.inject({
    method: 'POST',
    url: '/api/attachments',
    payload: { fileName: 'empty.png', dataBase64: 'data:image/png;base64,' },
  });
  const badB64Upload = await fastify.inject({
    method: 'POST',
    url: '/api/attachments',
    payload: { fileName: 'bad.bin', dataBase64: 'not!valid!base64!' },
  });
  if (emptyUpload.statusCode !== 400 || badB64Upload.statusCode !== 400) {
    errors.push(
      `[空/非法数据未返回 400] empty=${String(emptyUpload.statusCode)} badB64=${String(badB64Upload.statusCode)}`,
    );
  }

  const overBytesB64 = 'A'.repeat(Math.ceil((MAX_ATTACHMENT_BYTES + 3) / 3) * 4);
  const overRes = await fastify.inject({
    method: 'POST',
    url: '/api/attachments',
    payload: { fileName: 'oversize.bin', dataBase64: overBytesB64 },
  });
  if (overRes.statusCode !== 413) {
    errors.push(`[超 100 MiB 未拦截 413] 实际 status=${String(overRes.statusCode)} body=${overRes.body}`);
  }

  //==========================================================
  //  2. 验证远端无令牌 401、错令牌 401 与 GET ?token= 严格放行 200
  //==========================================================
  const remotePostNoAuth = await fastify.inject({
    method: 'POST',
    url: `/api/attachments?token=${ATT_PROBE_TOKEN}`,
    remoteAddress: '10.20.30.40',
    payload: { fileName: 'x.txt', dataBase64: Buffer.from('x').toString('base64') },
  });
  const remoteGetNoAuth = await fastify.inject({
    method: 'GET',
    url: `/api/attachments/${pngId}`,
    remoteAddress: '10.20.30.40',
  });
  const remoteGetBadQuery = await fastify.inject({
    method: 'GET',
    url: `/api/attachments/${pngId}?token=wrong-token`,
    remoteAddress: '10.20.30.40',
  });
  const remoteGetBadHeader = await fastify.inject({
    method: 'GET',
    url: `/api/attachments/${pngId}?token=${ATT_PROBE_TOKEN}`,
    remoteAddress: '10.20.30.40',
    headers: { authorization: 'Bearer wrong-header-token' },
  });
  const remoteDelNoAuth = await fastify.inject({
    method: 'DELETE',
    url: `/api/attachments/${pngId}?token=${ATT_PROBE_TOKEN}`,
    remoteAddress: '10.20.30.40',
  });
  if (
    remotePostNoAuth.statusCode !== 401
    || remoteGetNoAuth.statusCode !== 401
    || remoteGetBadQuery.statusCode !== 401
    || remoteGetBadHeader.statusCode !== 401
    || remoteDelNoAuth.statusCode !== 401
  ) {
    errors.push(
      `[远端鉴权漏洞] post=${String(remotePostNoAuth.statusCode)} get=${String(remoteGetNoAuth.statusCode)}`
        + ` badQuery=${String(remoteGetBadQuery.statusCode)} badHdr=${String(remoteGetBadHeader.statusCode)}`
        + ` del=${String(remoteDelNoAuth.statusCode)}`,
    );
  }

  const remoteQueryPass = await fastify.inject({
    method: 'GET',
    url: `/api/attachments/${pngId}?token=${ATT_PROBE_TOKEN}&download=1`,
    remoteAddress: '10.20.30.40',
  });
  if (remoteQueryPass.statusCode !== 200) {
    errors.push(`[远端 ?token= 放行失败] 预期 200，实际=${String(remoteQueryPass.statusCode)}`);
  }

  //==========================================================
  //  3. 验证 HttpTrace URL 脱敏（?token= 与 &token= 替换且总日志零明文泄露）
  //==========================================================
  const maskedUrlA = httpTrace.脱敏请求网址('/api/attachments/att_1?token=secret123');
  const maskedUrlB = httpTrace.脱敏请求网址('/api/attachments/att_1?download=1&token=secret123');
  const maskedUrlC = httpTrace.脱敏请求网址('/api/attachments/att_1?token=secret123&download=1');
  if (
    maskedUrlA !== '/api/attachments/att_1?token=***'
    || maskedUrlB !== '/api/attachments/att_1?download=1&token=***'
    || maskedUrlC !== '/api/attachments/att_1?token=***&download=1'
  ) {
    errors.push(`[HttpTrace 脱敏函数异常] a=${maskedUrlA} b=${maskedUrlB} c=${maskedUrlC}`);
  }
  const hasMaskedLog = capturedLogs.some(
    (line) => line.includes(`/api/attachments/${pngId}?token=***&download=1`),
  );
  if (!hasMaskedLog) {
    errors.push('[HttpTrace 请求日志未包含脱敏后的 token=*** URL]');
  }
  if (capturedLogs.some((line) => line.includes(ATT_PROBE_TOKEN))) {
    errors.push('[HttpTrace 控制台回调日志泄露明文 token]');
  }
  if (fs.existsSync(app.bus.logFilePath)) {
    const diskMasterLog = fs.readFileSync(app.bus.logFilePath, 'utf8');
    if (diskMasterLog.includes(ATT_PROBE_TOKEN)) {
      errors.push('[总日志落盘泄露明文 token]');
    }
    if (!diskMasterLog.includes(`/api/attachments/${pngId}?token=***`)) {
      errors.push('[总日志落盘缺少脱敏后的附件访问记录]');
    }
  }
  const falseSessionSlice = path.join(tempDir, 'logs', 'sessions', `${pngId}.log`);
  if (fs.existsSync(falseSessionSlice)) {
    errors.push(`[误把附件 ID 当会话切片写盘] 不应生成 ${falseSessionSlice}`);
  }

  //==========================================================
  //  4. 验证 DELETE 物理清理实体与 .meta.json，随后 GET 返回 404
  //==========================================================
  for (const id of allIds) {
    const delRes = await fastify.inject({
      method: 'DELETE',
      url: `/api/attachments/${id}`,
      remoteAddress: '10.20.30.40',
      headers: { authorization: `Bearer ${ATT_PROBE_TOKEN}` },
    });
    const delJson = recordUtils.toPlainObject(JSON.parse(delRes.body));
    if (delRes.statusCode !== 200 || delJson.ok !== true || delJson.id !== id) {
      errors.push(`[DELETE 附件失败] id=${id} status=${String(delRes.statusCode)} body=${delRes.body}`);
    }
  }

  const afterDelGet = await fastify.inject({ method: 'GET', url: `/api/attachments/${pngId}` });
  if (afterDelGet.statusCode !== 404) {
    errors.push(`[删除后仍可读] GET ${pngId} 预期 404，实际=${String(afterDelGet.statusCode)}`);
  }
  const delDp = pngId.slice(4, 12);
  const delDay = `${delDp.slice(0, 4)}-${delDp.slice(4, 6)}-${delDp.slice(6, 8)}`;
  const dayDir = path.join(tempDir, 'channels', 'ch_bot_default_master', delDay, 'attachments');
  if (fs.existsSync(path.join(dayDir, `${pngId}.png`)) || fs.existsSync(path.join(dayDir, `${pngId}.meta.json`))) {
    errors.push(`[DELETE 后磁盘文件未删净] ${pngId}`);
  }
}

/**
 * 串联执行后端全站附件托管底座全量离线自检探针（覆盖上传、读取、下载头、SVG、400/404/413/401、?token=、脱敏与删除）。
 * 调用方：由 src/Check_App.ts 的 checkRuntimeContracts 调用。
 * 建议英文：runAttachmentProbes
 * @param {{
 *   readonly errors: string[],
 *   readonly getFastify: (ctx: unknown) => import('fastify').FastifyInstance,
 * }} input 错误收集数组与提取 Fastify 实例的回调。
 * @returns {Promise<void>} 探针全部完成承诺。
 */
export async function 检查附件托管闭环(input) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jimu-check-attachments-'));
  /** 采集总线日志文本行用于验证 URL 脱敏输出 @type {string[]} */
  const capturedLogs = [];
  const app = await mainEntry.createApp({
    dataDir: tempDir,
    configYaml: ATT_PROBE_YAML,
    logDir: path.join(tempDir, 'logs'),
    consoleLog: false,
    enableLog: true,
    onLog: (line) => capturedLogs.push(line),
    webApi: { enabled: true, port: 0, autoListen: false },
  });
  try {
    const fastify = input.getFastify(app.ctx);
    const uploaded = await 检查上传读取与处置头({ fastify, tempDir, errors: input.errors });
    if (uploaded.pngId.length > 0) {
      await 检查边界鉴权脱敏与删除({
        fastify,
        app,
        tempDir,
        pngId: uploaded.pngId,
        allIds: uploaded.allIds,
        capturedLogs,
        errors: input.errors,
      });
    }
  } finally {
    await app.close();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
