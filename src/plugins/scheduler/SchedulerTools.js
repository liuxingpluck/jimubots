// @ts-check
/**
 * 积木 AI 极简后台定时扫描插件（Scheduler）AI 工具注册器：
 * 1. 核心职责：向 tools 骨架服务登记 scheduler_list / scheduler_create / scheduler_toggle 三个极简 AI 工具，
 *    同时对 front 与 work 会话开放；
 * 2. 溯源联动：scheduler_create 自动记录当前 session.row.id 为 createdFromSessionId，
 *    并自动继承当前会话所属工作区作为默认 workspaceId；
 * 3. 核心导出：registerSchedulerTools（由 src/plugins/scheduler/Index.js 的 Scheduler.constructor 调用）。
 */

import * as recordUtils from '../../utils/RecordUtils.js';

/** 允许调用定时扫描 AI 工具的会话类型列表（同时对 front 与 work 开放）。 */
const SCHEDULER_TOOL_SESSION_KINDS = ['front', 'work'];

/**
 * 推导 scheduler_create 的生效归属工作区编号：优先显式入参，缺省继承当前会话工作区，最终回退 default。
 * @param {{
 *   readonly args: Record<string, unknown>,
 *   readonly session: import('../../types/Types.ts').SessionInstance,
 * }} input 工具入参对象与当前调用会话实例。
 * @returns {string} 归一化后的目标归属工作区编号。
 */
function resolveCreateWorkspaceId(input) {
  const explicitWs = recordUtils.readOptionalText({ record: input.args, key: 'workspaceId' });
  if (explicitWs !== undefined) return explicitWs;

  const sessionWs = input.session.getWorkspaceId();                           // 当前会话绑定的工作区编号
  if (sessionWs.length > 0) return sessionWs;

  return 'default';
}

/**
 * 向 tools 骨架服务登记 3 个极简后台定时扫描 AI 工具（scheduler_list / scheduler_create / scheduler_toggle）。
 * 调用方：由 src/plugins/scheduler/Index.js 的 Scheduler.constructor 在初始化数据库后调用。
 * @param {{
 *   readonly bus: import('../../Bus.ts').Bus,
 *   readonly scheduler: import('../../types/Types.ts').SchedulerApi,
 * }} deps 强类型总线门面与当前定时扫描服务实例。
 * @returns {void} 无返回值。
 */
export function registerSchedulerTools(deps) {
  const bus = deps.bus;                                                       // 强类型总线显式门面实例
  const scheduler = deps.scheduler;                                           // 当前定时扫描服务实例

  //==========================================================
  //  1. 登记 scheduler_list：列出当前全部定时任务规则与最近执行状态
  //==========================================================
  bus.CallFn({
    from: 'scheduler',
    plugin: 'tools',
    fn: 'register',
    args: [
      {
        name: 'scheduler_list',
        owner: 'scheduler',
        description: '列出当前全部后台定时扫描任务规则与最近一次执行状态，支持按启停状态或工作区筛选。',
        parameters: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean', description: '可选：true 仅看已启用规则 / false 仅看已暂停规则' },
            workspaceId: { type: 'string', description: '可选：按归属工作区编号筛选定时任务' },
          },
          required: [],
        },
        sessionKinds: SCHEDULER_TOOL_SESSION_KINDS,
        run: (toolInput) => {
          /** 可选启停过滤布尔值 @type {boolean | undefined} */
          let enabled;
          if (typeof toolInput.args.enabled === 'boolean') {
            enabled = toolInput.args.enabled;
          }
          const result = scheduler.listJobs({
            enabled,
            workspaceId: recordUtils.readOptionalText({ record: toolInput.args, key: 'workspaceId' }),
          });
          return JSON.stringify(result);
        },
      },
    ],
    reason: '初始化：登记 scheduler_list 工具供 AI 查看后台定时扫描任务',
  });

  //==========================================================
  //  2. 登记 scheduler_create：新建定时扫描任务并自动写入来源会话与工作区
  //==========================================================
  bus.CallFn({
    from: 'scheduler',
    plugin: 'tools',
    fn: 'register',
    args: [
      {
        name: 'scheduler_create',
        owner: 'scheduler',
        description: '创建一条后台定时扫描任务（自动记入当前会话 ID 为来源溯源，缺省继承当前会话工作区）。',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '必填：定时任务名称' },
            intervalMinutes: { type: 'integer', description: '必填：执行间隔分钟数（整数，最小 1）' },
            prompt: { type: 'string', description: '必填：每次到点发给后台 work 会话执行的指令与约束' },
            workspaceId: { type: 'string', description: '可选：归属工作区编号（省略则继承当前会话工作区）' },
            botId: { type: 'string', description: '可选：归属机器人 ID（省略则走默认机器人）' },
            model: { type: 'string', description: '可选：覆盖模型标识（省略则走机器人或全局默认模型）' },
            enabled: { type: 'boolean', description: '可选：初始启用状态（默认 true）' },
          },
          required: ['name', 'intervalMinutes', 'prompt'],
        },
        requiredParams: ['name', 'intervalMinutes', 'prompt'],
        sessionKinds: SCHEDULER_TOOL_SESSION_KINDS,
        run: (toolInput) => {
          const name = recordUtils.readOptionalText({ record: toolInput.args, key: 'name', allowEmpty: true });
          const prompt = recordUtils.readOptionalText({ record: toolInput.args, key: 'prompt', allowEmpty: true });
          if (name === undefined || prompt === undefined) {
            throw new Error('参数 name 与 prompt 必须为字符串');
          }
          const rawInterval = toolInput.args.intervalMinutes;                 // 原始执行间隔分钟入参
          if (typeof rawInterval !== 'number' || !Number.isInteger(rawInterval)) {
            throw new Error('参数 intervalMinutes 必须为整数');
          }
          /** 可选初始启用布尔值 @type {boolean | undefined} */
          let enabled;
          if (typeof toolInput.args.enabled === 'boolean') {
            enabled = toolInput.args.enabled;
          }
          const job = scheduler.createJob({
            name,
            intervalMinutes: rawInterval,
            prompt,
            workspaceId: resolveCreateWorkspaceId({ args: toolInput.args, session: toolInput.session }),
            botId: recordUtils.readOptionalText({ record: toolInput.args, key: 'botId' }),
            model: recordUtils.readOptionalText({ record: toolInput.args, key: 'model' }),
            createdFromSessionId: toolInput.session.row.id,
            enabled,
          });
          return JSON.stringify({ ok: true, job });
        },
      },
    ],
    reason: '初始化：登记 scheduler_create 工具供 AI 新建后台定时扫描任务',
  });

  //==========================================================
  //  3. 登记 scheduler_toggle：启停切换或删除指定定时扫描任务
  //==========================================================
  bus.CallFn({
    from: 'scheduler',
    plugin: 'tools',
    fn: 'register',
    args: [
      {
        name: 'scheduler_toggle',
        owner: 'scheduler',
        description: '启停切换或删除指定后台定时扫描任务（delete=true 执行删除，否则按 enabled 启停或自动翻转）。',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '必填：目标定时任务 20 位编号' },
            enabled: { type: 'boolean', description: '可选：true 启用 / false 暂停（省略时翻转当前状态）' },
            delete: { type: 'boolean', description: '可选：设为 true 时删除该定时任务' },
          },
          required: ['id'],
        },
        requiredParams: ['id'],
        sessionKinds: SCHEDULER_TOOL_SESSION_KINDS,
        run: (toolInput) => {
          const id = recordUtils.readOptionalText({ record: toolInput.args, key: 'id', allowEmpty: true });
          if (id === undefined || id.trim().length === 0) {
            throw new Error('参数 id 必须为非空字符串');
          }
          if (toolInput.args.delete === true) {
            const deleted = scheduler.deleteJob(id);
            return JSON.stringify({ ok: true, deleted: deleted.deleted, id: deleted.id });
          }

          /** 目标启用状态布尔值 @type {boolean | undefined} */
          let nextEnabled;
          if (typeof toolInput.args.enabled === 'boolean') {
            nextEnabled = toolInput.args.enabled;
          }
          if (nextEnabled === undefined) {
            const existing = scheduler.getJob(id);
            if (existing === undefined) {
              throw new Error(`定时任务不存在：${id.trim()}`);
            }
            nextEnabled = !existing.enabled;
          }
          const updatedJob = scheduler.updateJob({ id, enabled: nextEnabled });
          return JSON.stringify({ ok: true, job: updatedJob });
        },
      },
    ],
    reason: '初始化：登记 scheduler_toggle 工具供 AI 启停或删除后台定时扫描任务',
  });
}
