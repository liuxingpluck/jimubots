// @ts-check
/**
 * 积木 AI 极简后台定时扫描插件（Scheduler）核心业务操作工具：
 * 1. 核心职责：实现 scheduled_jobs 表的增删改查、手动立即触发（triggerScheduledJobNow）与到期扫描；
 * 2. 溯源保证：每次触发经 resources.resolveBotAndModel 解析机器人与模型，经 sessions.create 创建
 *    kind='work' 后台会话，并在 meta 完整写入 workspaceId / botId / scheduledJobId / scheduledJobName /
 *    createdFromSessionId，确保点开任意定时会话可一路向上溯源；
 * 3. 核心导出：listScheduledJobs / getScheduledJob / createScheduledJob / updateScheduledJob /
 *    deleteScheduledJob / triggerScheduledJobNow / scanDueScheduledJobs。
 */
import * as drizzle from 'drizzle-orm';
import * as pathGuard from '../../utils/PathGuard.js';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as schedulerSchema from './Schema.js';

/** 定时任务默认归属工作区编号。 */
const DEFAULT_WORKSPACE_ID = 'default';

/** 定时任务允许的最小执行间隔分钟数。 */
const MIN_INTERVAL_MINUTES = 1;

/** 单分钟对应的毫秒换算常量。 */
const MS_PER_MINUTE = 60_000;

/**
 * 校验并规整定时任务执行间隔分钟数（必须为不小于 1 的整数）。
 * @param {number} rawMinutes 原始间隔分钟数入参。
 * @returns {number} 校验通过的正整数分钟数。
 */
function assertValidIntervalMinutes(rawMinutes) {
  if (typeof rawMinutes !== 'number' || !Number.isInteger(rawMinutes) || rawMinutes < MIN_INTERVAL_MINUTES) {
    throw new Error(`执行间隔 intervalMinutes 必须为不小于 ${String(MIN_INTERVAL_MINUTES)} 的整数`);
  }
  return rawMinutes;
}

/**
 * 校验显式传入的非空工作区编号为合法安全单段名（复用 PathGuard 防穿越，非法抛含「非法」错误映 400）。
 * @param {string} rawWorkspaceId 原始非空工作区编号字符串。
 * @returns {string} 校验通过的单段工作区编号。
 */
function assertValidWorkspaceId(rawWorkspaceId) {
  const trimmed = rawWorkspaceId.trim();                                      // 去除首尾空白后的候选工作区编号
  if (!pathGuard.SAFE_WORKSPACE_ID_RE.test(trimmed) || pathGuard.RESERVED_DEVICE_RE.test(trimmed)) {
    throw new Error(`非法工作区编号 workspaceId（仅允许 1-48 位字母/数字/_/-）：${trimmed}`);
  }
  const segments = pathGuard.校验相对路径段({ rawPath: trimmed, allowRoot: false });
  if (segments.length !== 1 || segments[0] !== trimmed || pathGuard.是否敏感文件名({ fileName: trimmed })) {
    throw new Error(`非法工作区编号 workspaceId：${trimmed}`);
  }
  return trimmed;
}

/**
 * 解析待落库的归属工作区编号：显式非空值做单段校验；省略且指定了 botId 时留空待触发期按 Bot 回退。
 * @param {{ readonly rawWorkspaceId: string | undefined, readonly botId: string }} input 原始工作区与机器人编号。
 * @returns {string} 校验通过的工作区编号、空串或默认工作区编号。
 */
function resolveStoredWorkspaceId(input) {
  if (typeof input.rawWorkspaceId === 'string' && input.rawWorkspaceId.trim().length > 0) {
    return assertValidWorkspaceId(input.rawWorkspaceId);
  }
  if (input.botId.length > 0) return '';

  return DEFAULT_WORKSPACE_ID;
}

/**
 * 规整触发期兜底归属工作区编号（优先采用 Bot 配置工作区，未配置或空白时回退 default）。
 * @param {string | undefined} rawWorkspaceId 机器人配置解析出的工作区编号。
 * @returns {string} 规整后的非空工作区编号。
 */
function resolveFallbackWorkspaceId(rawWorkspaceId) {
  if (typeof rawWorkspaceId === 'string' && rawWorkspaceId.trim().length > 0) {
    return rawWorkspaceId.trim();
  }
  return DEFAULT_WORKSPACE_ID;
}

/**
 * 列出全部或按启停/工作区筛选后的定时扫描任务规则（按创建时间倒序）。
 * 调用方：由 src/plugins/scheduler/Index.js 的 Scheduler.listJobs 方法调用。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly query?: import('../../types/Types.ts').SchedulerListQuery,
 * }} params 共享 Drizzle 实例与可选筛选条件。
 * @returns {import('../../types/Types.ts').SchedulerListResult} 命中的定时任务总数与规则数组。
 */
export function listScheduledJobs(params) {

  //==========================================================
  //  1. 按创建时间与编号倒序读取全部定时任务行
  //==========================================================
  const jobTbl = schedulerSchema.scheduledJobsTable;                          // 定时任务表 Drizzle Schema
  const rows = params.db
    .select()
    .from(jobTbl)
    .orderBy(drizzle.desc(jobTbl.createdAt), drizzle.desc(jobTbl.id))
    .all();

  //==========================================================
  //  2. 解析可选启停与工作区过滤条件并转换输出数组
  //==========================================================
  /** 可选启用状态筛选值 @type {boolean | undefined} */
  let enabledFilter;
  let workspaceFilter = '';                                                   // 可选归属工作区编号筛选值
  if (params.query !== undefined) {
    if (typeof params.query.enabled === 'boolean') {
      enabledFilter = params.query.enabled;
    }
    workspaceFilter = recordUtils.readNonEmptyText({ value: params.query.workspaceId });
  }

  /** 命中筛选条件的定时任务数组 @type {import('../../types/Types.ts').ScheduledJob[]} */
  const matchedJobs = [];
  for (const row of rows) {
    const job = schedulerSchema.rowToJob(row);                                // 转换为对外定时任务对象
    if (enabledFilter !== undefined && job.enabled !== enabledFilter) {
      continue;
    }
    if (workspaceFilter.length > 0 && job.workspaceId !== workspaceFilter) {
      continue;
    }
    matchedJobs.push(job);
  }

  return {
    ok: true,
    count: matchedJobs.length,
    jobs: matchedJobs,
  };
}

/**
 * 按 20 位编号查询单条定时任务规则（不存在时返回 undefined）。
 * 调用方：由 src/plugins/scheduler/Index.js 的 Scheduler.getJob 及本文件写操作回读调用。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly id: string,
 * }} params 共享 Drizzle 实例与目标定时任务编号。
 * @returns {import('../../types/Types.ts').ScheduledJob | undefined} 定时任务对象或 undefined。
 */
export function getScheduledJob(params) {
  const cleanId = params.id.trim();                                           // 去除首尾空白的目标任务编号
  if (cleanId.length === 0) return undefined;

  const jobTbl = schedulerSchema.scheduledJobsTable;                          // 定时任务表 Drizzle Schema
  const row = params.db.select().from(jobTbl).where(drizzle.eq(jobTbl.id, cleanId)).get();
  if (row === undefined) return undefined;

  return schedulerSchema.rowToJob(row);
}

/**
 * 新建一条后台定时扫描任务规则（自动生成 20 位毫秒有序编号）。
 * 调用方：由 src/plugins/scheduler/Index.js 的 Scheduler.createJob 方法调用。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly input: import('../../types/Types.ts').SchedulerCreateInput,
 * }} params 共享 Drizzle 实例与新建定时任务单对象入参。
 * @returns {import('../../types/Types.ts').ScheduledJob} 落库后的完整定时任务对象。
 */
export function createScheduledJob(params) {

  //==========================================================
  //  1. 校验必填名称、执行间隔与指令正文，规整可选归属与溯源字段
  //==========================================================
  const payload = params.input;                                               // 新建定时任务入参对象
  const cleanName = payload.name.trim();                                      // 裁剪空白后的任务名称
  if (cleanName.length === 0) {
    throw new Error('定时任务名称不能为空');
  }
  const intervalMinutes = assertValidIntervalMinutes(payload.intervalMinutes);
  const cleanPrompt = payload.prompt.trim();                                  // 裁剪空白后的触发指令正文
  if (cleanPrompt.length === 0) {
    throw new Error('定时任务指令 prompt 不能为空');
  }

  const botId = recordUtils.readNonEmptyText({ value: payload.botId });
  const workspaceId = resolveStoredWorkspaceId({
    rawWorkspaceId: payload.workspaceId,
    botId,
  });                                                                         // 归属工作区编号（按需留空待触发回退）
  const model = recordUtils.readNonEmptyText({ value: payload.model });
  const createdFromSessionId = recordUtils.readNonEmptyText({ value: payload.createdFromSessionId });
  let enabledFlag = 1;                                                        // 整数启停标志位（1 启用 / 0 暂停）
  if (payload.enabled === false) {
    enabledFlag = 0;
  }

  //==========================================================
  //  2. 生成 20 位有序编号写入 scheduled_jobs 表并回读返回
  //==========================================================
  const nowMs = Date.now();                                                   // 创建与更新统一毫秒时间戳
  const jobId = recordUtils.generateId20();                                   // 20 位毫秒有序唯一任务 ID
  const jobTbl = schedulerSchema.scheduledJobsTable;                          // 定时任务表 Drizzle Schema
  params.db
    .insert(jobTbl)
    .values({
      id: jobId,
      name: cleanName,
      intervalMinutes,
      prompt: cleanPrompt,
      workspaceId,
      botId,
      model,
      createdFromSessionId,
      enabled: enabledFlag,
      lastRunAt: null,
      lastSessionId: '',
      createdAt: nowMs,
      updatedAt: nowMs,
    })
    .run();

  const createdJob = getScheduledJob({ db: params.db, id: jobId });           // 回读刚落库的完整定时任务
  if (createdJob === undefined) {
    throw new Error('新建定时任务落库后回读失败');
  }
  return createdJob;
}

/**
 * 局部更新指定定时任务的名称、间隔、指令、工作区、机器人、模型或启停开关。
 * 调用方：由 src/plugins/scheduler/Index.js 的 Scheduler.updateJob 方法调用。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly input: import('../../types/Types.ts').SchedulerUpdateInput,
 * }} params 共享 Drizzle 实例与局部更新单对象入参。
 * @returns {import('../../types/Types.ts').ScheduledJob} 更新后的完整定时任务对象。
 */
export function updateScheduledJob(params) {

  //==========================================================
  //  1. 定位已有定时任务并校验待修改字段
  //==========================================================
  const payload = params.input;                                               // 局部更新入参对象
  const cleanId = payload.id.trim();                                          // 目标定时任务编号
  const jobTbl = schedulerSchema.scheduledJobsTable;                          // 定时任务表 Drizzle Schema
  const existingRow = params.db.select().from(jobTbl).where(drizzle.eq(jobTbl.id, cleanId)).get();
  if (existingRow === undefined) {
    throw new Error(`定时任务不存在：${cleanId}`);
  }

  let nextName = existingRow.name;                                            // 更新后的定时任务名称
  if (payload.name !== undefined) {
    const trimmedName = payload.name.trim();
    if (trimmedName.length === 0) {
      throw new Error('定时任务名称不能为空');
    }
    nextName = trimmedName;
  }

  let nextInterval = existingRow.intervalMinutes;                             // 更新后的执行间隔分钟数
  if (payload.intervalMinutes !== undefined) {
    nextInterval = assertValidIntervalMinutes(payload.intervalMinutes);
  }

  let nextPrompt = existingRow.prompt;                                        // 更新后的触发指令正文
  if (payload.prompt !== undefined) {
    const trimmedPrompt = payload.prompt.trim();
    if (trimmedPrompt.length === 0) {
      throw new Error('定时任务指令 prompt 不能为空');
    }
    nextPrompt = trimmedPrompt;
  }

  let nextBotId = existingRow.botId;                                          // 更新后的归属机器人编号
  if (payload.botId !== undefined) {
    nextBotId = payload.botId.trim();
  }

  let nextWorkspaceId = existingRow.workspaceId;                              // 更新后的归属工作区编号
  if (payload.workspaceId !== undefined) {
    nextWorkspaceId = resolveStoredWorkspaceId({
      rawWorkspaceId: payload.workspaceId,
      botId: nextBotId,
    });
  }

  let nextModel = existingRow.model;                                          // 更新后的覆盖模型标识
  if (payload.model !== undefined) {
    nextModel = payload.model.trim();
  }

  let nextEnabled = existingRow.enabled;                                      // 更新后的整数启停标志位
  if (payload.enabled !== undefined) {
    nextEnabled = 0;
    if (payload.enabled === true) {
      nextEnabled = 1;
    }
  }

  //==========================================================
  //  2. 原地写回更新字段与时间戳并回读完整对象
  //==========================================================
  const nowMs = Date.now();                                                   // 本次更新毫秒时间戳
  params.db
    .update(jobTbl)
    .set({
      name: nextName,
      intervalMinutes: nextInterval,
      prompt: nextPrompt,
      workspaceId: nextWorkspaceId,
      botId: nextBotId,
      model: nextModel,
      enabled: nextEnabled,
      updatedAt: nowMs,
    })
    .where(drizzle.eq(jobTbl.id, existingRow.id))
    .run();

  const updatedJob = getScheduledJob({ db: params.db, id: existingRow.id });  // 更新后的完整定时任务
  if (updatedJob === undefined) {
    throw new Error('更新定时任务后回读失败');
  }
  return updatedJob;
}

/**
 * 物理删除指定的定时扫描任务规则。
 * 调用方：由 src/plugins/scheduler/Index.js 的 Scheduler.deleteJob 方法调用。
 * @param {{
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly id: string,
 * }} params 共享 Drizzle 实例与待删除定时任务编号。
 * @returns {import('../../types/Types.ts').SchedulerDeleteResult} 删除结果确认对象。
 */
export function deleteScheduledJob(params) {
  const cleanId = params.id.trim();                                           // 目标定时任务编号
  const jobTbl = schedulerSchema.scheduledJobsTable;                          // 定时任务表 Drizzle Schema
  const existingRow = params.db.select().from(jobTbl).where(drizzle.eq(jobTbl.id, cleanId)).get();
  if (existingRow === undefined) {
    throw new Error(`定时任务不存在：${cleanId}`);
  }
  params.db.delete(jobTbl).where(drizzle.eq(jobTbl.id, existingRow.id)).run();
  return {
    deleted: true,
    id: existingRow.id,
  };
}

/**
 * 立即触发指定定时任务：解析 Bot 与模型，拉起后台 work 会话并完整写入溯源 meta，异步运行后回写触发记录。
 * 调用方：由 src/plugins/scheduler/Index.js 的 Scheduler.triggerJobNow 及本文件 scanDueScheduledJobs 调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly jobId: string,
 *   readonly nowMs?: number,
 * }} params 总线门面、Drizzle 实例、目标定时任务编号与可选触发毫秒时间戳。
 * @returns {import('../../types/Types.ts').SchedulerTriggerResult} 本次触发结果与最新任务快照。
 */
export function triggerScheduledJobNow(params) {

  //==========================================================
  //  1. 定位目标定时任务并解析生效机器人、模型与归属工作区
  //==========================================================
  const job = getScheduledJob({ db: params.db, id: params.jobId });           // 待触发的定时任务记录
  if (job === undefined) {
    throw new Error(`定时任务不存在：${params.jobId.trim()}`);
  }

  // 复用 resources.resolveBotAndModel 统一按优先级解析目标 Bot 与生效模型。
  const resolved = params.bus.CallFn({
    from: 'scheduler',
    plugin: 'resources',
    fn: 'resolveBotAndModel',
    args: [
      {
        botId: job.botId,
        model: job.model,
        strictBot: job.botId.length > 0,
      },
    ],
    reason: `触发定时任务 ${job.id} 前统一解析目标机器人与生效模型`,
  });

  let workspaceId = job.workspaceId.trim();                                   // 后台会话最终归属工作区编号
  if (workspaceId.length === 0) {
    workspaceId = resolveFallbackWorkspaceId(resolved.workspace);
  }

  //==========================================================
  //  2. 创建后台 work 会话并写入完整全链路溯源 meta
  //==========================================================
  let triggerAt = Date.now();                                                 // 本次触发毫秒时间戳
  if (typeof params.nowMs === 'number' && Number.isFinite(params.nowMs)) {
    triggerAt = Math.trunc(params.nowMs);
  }

  /** 写入后台 work 会话 meta 的全链路溯源元数据字典（默认后台静默归档到 channels/sc_<bot>/，不刷前端聊天窗） @type {Record<string, unknown>} */
  const sessionMeta = {
    botId: resolved.botId,
    botName: resolved.botName,
    workspace: workspaceId,
    workspaceId,
    channel: 'scheduler',
    silent: true,
    originBotId: resolved.botId,
    currentBotId: resolved.botId,
    handledBotIds: [resolved.botId],
    scheduledJobId: job.id,
    scheduledJobName: job.name,
    createdFromSessionId: job.createdFromSessionId,
  };

  const session = params.bus.CallFn({
    from: 'scheduler',
    plugin: 'sessions',
    fn: 'create',
    args: [
      {
        kind: 'work',
        model: resolved.model,
        originBotId: resolved.botId,
        currentBotId: resolved.botId,
        handledBotIds: [resolved.botId],
        meta: sessionMeta,
      },
    ],
    reason: `定时任务 ${job.id} 触发创建后台 work 执行会话并记录全链路溯源`,
  });

  //==========================================================
  //  3. 先回写最近执行记录，再写入指令正文并异步拉起 session.run()
  //==========================================================
  const jobTbl = schedulerSchema.scheduledJobsTable;                          // 定时任务表 Drizzle Schema
  params.db
    .update(jobTbl)
    .set({
      lastRunAt: triggerAt,
      lastSessionId: session.row.id,
      updatedAt: triggerAt,
    })
    .where(drizzle.eq(jobTbl.id, job.id))
    .run();

  // 立即将定时指令写入用户消息并异步启动主循环，不阻塞定时扫描或 HTTP 返回。
  session.send(job.prompt);
  void session.run().catch((err) => {
    const errText = recordUtils.getErrorMessage(err);                         // 后台会话运行异常摘要文本
    console.error(`[scheduler] 定时任务 ${job.id} 后台会话 ${session.row.id} 执行失败：${errText}`);
    if (session.row.state === 'running') {
      try {
        session.stop(`定时执行异常中止：${errText}`);
      } catch {
        // 忽略异常收敛时的二次停机报错。
      }
    }
  });

  const updatedJob = getScheduledJob({ db: params.db, id: job.id });          // 回写执行状态后的最新任务对象
  if (updatedJob === undefined) {
    throw new Error('更新定时任务执行记录后回读失败');
  }
  return {
    ok: true,
    jobId: job.id,
    sessionId: session.row.id,
    workspaceId,
    botId: resolved.botId,
    model: resolved.model,
    triggeredAt: triggerAt,
    job: updatedJob,
  };
}

/**
 * 扫描全部已启用（enabled = 1）的定时任务，触发所有到点规则（未运行过或距上次触发满间隔分钟）。
 * 调用方：由 src/plugins/scheduler/Index.js 的 30 秒定时器与 Scheduler.scanDueJobs 方法调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly db: import('drizzle-orm/bun-sqlite').BunSQLiteDatabase,
 *   readonly nowMs?: number,
 * }} params 总线门面、Drizzle 实例与可选基准当前毫秒时间戳。
 * @returns {import('../../types/Types.ts').SchedulerScanResult} 本轮扫描总数与成功触发结果列表。
 */
export function scanDueScheduledJobs(params) {

  //==========================================================
  //  1. 查询全部已启用定时任务并确定本轮扫描基准时刻
  //==========================================================
  let nowMs = Date.now();                                                     // 本轮扫描判定基准毫秒时间戳
  if (typeof params.nowMs === 'number' && Number.isFinite(params.nowMs)) {
    nowMs = Math.trunc(params.nowMs);
  }

  const jobTbl = schedulerSchema.scheduledJobsTable;                          // 定时任务表 Drizzle Schema
  const enabledRows = params.db
    .select()
    .from(jobTbl)
    .where(drizzle.eq(jobTbl.enabled, 1))
    .orderBy(drizzle.asc(jobTbl.createdAt), drizzle.asc(jobTbl.id))
    .all();

  //==========================================================
  //  2. 逐条判断是否到期并隔离单条异常触发后台会话
  //==========================================================
  /** 本轮成功触发的定时任务结果列表 @type {import('../../types/Types.ts').SchedulerTriggerResult[]} */
  const triggered = [];
  for (const row of enabledRows) {
    const dueMs = row.intervalMinutes * MS_PER_MINUTE;                        // 本条规则到期所需间隔毫秒数
    const isDue = row.lastRunAt === null || nowMs - row.lastRunAt >= dueMs;
    if (!isDue) {
      continue;
    }
    // 防重入保护：若上次同规则触发的后台会话仍在运行，本轮直接跳过，避免高频任务叠罗汉。
    if (typeof row.lastSessionId === 'string' && row.lastSessionId.length > 0) {
      const runningSess = params.bus.CallFn({
        from: 'scheduler',
        plugin: 'sessions',
        fn: 'peek',
        args: [row.lastSessionId],
        reason: `定时任务 ${row.id} 防重入检测上次会话运行状态`,
      });
      if (runningSess !== undefined && runningSess.row.state === 'running') {
        continue;
      }
    }
    try {
      const result = triggerScheduledJobNow({
        bus: params.bus,
        db: params.db,
        jobId: row.id,
        nowMs,
      });
      triggered.push(result);
    } catch (err) {
      // 单条定时规则配置异常时仅记录日志，避免阻断其他到期规则正常触发。
      const errText = recordUtils.getErrorMessage(err);
      console.error(`[scheduler] 扫描触发定时任务 ${row.id}（${row.name}）失败：${errText}`);
    }
  }

  return {
    scanned: enabledRows.length,
    triggered,
  };
}
