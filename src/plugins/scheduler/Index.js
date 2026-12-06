// @ts-check
/**
 * 积木 AI 极简后台定时扫描插件（Cordis Service: scheduler）：
 * 1. 核心职责：托管单张 scheduled_jobs SQLite 表，提供轻量 30 秒到期扫描循环、手动触发拉起后台
 *    work 会话（带完整工作区/机器人/来源会话溯源 meta），并向 tools 注册 3 个定时任务 AI 工具；
 * 2. 协作拆分：建表与行映射在 Schema.js，增删改查与扫描触发在 SchedulerOps.js，AI 工具注册在 SchedulerTools.js；
 * 3. 核心导出：Scheduler 服务类（暴露 listJobs / getJob / createJob / updateJob / deleteJob /
 *    triggerJobNow / scanDueJobs 共 7 个白名单方法）。
 */
import * as cordis from 'cordis';
import * as recordUtils from '../../utils/RecordUtils.js';
import * as schedulerOps from './SchedulerOps.js';
import * as schedulerTools from './SchedulerTools.js';
import * as schedulerSchema from './Schema.js';

/** 默认后台定时扫描轮询间隔毫秒数（30 秒）。 */
const DEFAULT_SCAN_INTERVAL_MS = 30_000;

/**
 * Cordis 极简后台定时扫描服务：统一管理 scheduled_jobs 规则、30 秒轻量扫描与 AI 定时工具。
 * 调用方：由 src/plugins/Index.js 在开启 enableStore 时挂载，全仓经 Bus 访问。
 */
export class Scheduler extends cordis.Service {
  /** 前置依赖的存储底座、资源、会话与工具骨架服务清单。 */
  static inject = ['store', 'resources', 'sessions', 'tools'];

  /**
   * 插件自声明能力清单：暴露定时任务增删改查、手动立即触发与到期扫描方法白名单。
   * @type {import('../../types/Types.ts').ModuleManifest}
   */
  static manifest = {
    name: 'scheduler',                                                                    /** 插件唯一名称 */
    serviceKey: 'scheduler',                                                              /** 挂载到 Cordis 的服务键名 */
    summary: '提供极简后台定时扫描任务持久化、30 秒到期触发后台 work 会话与定时任务 AI 工具', /** 插件核心职责 */
    inject: ['store', 'resources', 'sessions', 'tools'],                                  /** 前置依赖服务清单 */
    emits: [],                                                                            /** 第一版不主动发出业务事件 */
    listens: [],                                                                          /** 第一版不监听外部业务事件 */
    exports: [
      { name: 'listJobs', kind: 'method', description: '列出全部或按启停/工作区筛选后的定时任务规则' },
      { name: 'getJob', kind: 'method', description: '按 20 位编号查询单条定时任务规则' },
      { name: 'createJob', kind: 'method', description: '新建后台定时扫描任务规则（自动生成 20 位有序编号）' },
      { name: 'updateJob', kind: 'method', description: '局部更新定时任务名称、间隔、指令、归属或启停开关' },
      { name: 'deleteJob', kind: 'method', description: '物理删除指定的定时任务规则' },
      { name: 'triggerJobNow', kind: 'method', description: '立即触发指定定时任务拉起带全链路溯源的后台 work 会话' },
      { name: 'scanDueJobs', kind: 'method', description: '执行一次到期扫描并触发全部到点定时任务' },
    ],                                                                                    /** 对外服务成员白名单 */
  };

  /**
   * 构造后台定时扫描服务：登记数据表、读取共享 Drizzle 实例、注册 3 个 AI 工具并按需启动 30 秒扫描定时器。
   * 调用方：由 src/plugins/Index.js 的 mountBuiltinPlugins 在应用装配阶段经 bus.mount 实例化。
   * @param {import('cordis').Context} ctx Cordis 上下文容器。
   * @param {{
   *   readonly bus: import('../../Bus.ts').Bus,
   *   readonly autoStart?: boolean,
   *   readonly scanIntervalMs?: number,
   * }} config 总线门面与可选自动扫描控制配置对象。
   */
  constructor(ctx, config) {
    super(ctx, 'scheduler');

    //==========================================================
    //  1. 绑定总线门面、幂等登记 scheduled_jobs 数据表并读取共享 Drizzle 实例
    //==========================================================
    /**
     * 强类型总线显式门面实例（用于访问 store、resources、sessions 与 tools 服务）。
     * @private
     * @readonly
     * @type {import('../../Bus.ts').Bus}
     */
    this.bus = config.bus;
    schedulerSchema.ensureSchedulerSchema({ bus: this.bus });

    /**
     * 共享 Drizzle SQLite ORM 实例（用于同步读写 scheduled_jobs 数据表）。
     * @private
     * @readonly
     * @type {import('drizzle-orm/bun-sqlite').BunSQLiteDatabase}
     */
    this.db = this.bus.ReadVal({
      from: 'scheduler',
      plugin: 'store',
      key: 'db',
      reason: '初始化：获取共享 Drizzle ORM 实例操作 scheduled_jobs 数据表',
    });

    //==========================================================
    //  2. 向 tools 骨架服务登记 3 个极简后台定时扫描 AI 工具
    //==========================================================
    schedulerTools.registerSchedulerTools({ bus: this.bus, scheduler: this });

    //==========================================================
    //  3. 按配置启动 30 秒轻量扫描循环并绑定停机 ctx.effect 定时器清理
    //==========================================================
    /**
     * 后台定时扫描轮询定时器句柄（autoStart=false 时保持 undefined，停机时清理）。
     * @private
     * @type {ReturnType<typeof setInterval> | undefined}
     */
    this.scanTimer = undefined;

    if (config.autoStart !== false) {
      let intervalMs = DEFAULT_SCAN_INTERVAL_MS;                              // 生效的扫描轮询间隔毫秒数
      if (
        typeof config.scanIntervalMs === 'number'
        && Number.isFinite(config.scanIntervalMs)
        && config.scanIntervalMs > 0
      ) {
        intervalMs = Math.floor(config.scanIntervalMs);
      }
      this.scanTimer = setInterval(() => {
        try {
          this.scanDueJobs();
        } catch (err) {
          const errText = recordUtils.getErrorMessage(err);                   // 扫描轮询捕获的异常摘要
          console.error(`[scheduler] 定时扫描循环执行失败：${errText}`);
        }
      }, intervalMs);
      if (typeof this.scanTimer.unref === 'function') {
        this.scanTimer.unref();
      }
    }

    // 停机或插件卸载时彻底清理扫描定时器，防止句柄泄漏或退出后误触发。
    this.ctx.effect(() => {
      return () => {
        if (this.scanTimer !== undefined) {
          clearInterval(this.scanTimer);
          this.scanTimer = undefined;
        }
      };
    });
  }

  /**
   * 列出全部或按条件筛选后的定时扫描任务规则。
   * 调用方：由 ch_web_api/SchedulerRoutes.js（GET /api/scheduler/jobs）、SchedulerTools.js 与自检探针调用。
   * @param {import('../../types/Types.ts').SchedulerListQuery} [input] 可选启停与工作区过滤条件。
   * @returns {import('../../types/Types.ts').SchedulerListResult} 定时任务列表与计数。
   */
  listJobs(input) {
    return schedulerOps.listScheduledJobs({ db: this.db, query: input });
  }

  /**
   * 按 20 位编号查询单条定时扫描任务规则（不存在返回 undefined）。
   * 调用方：由 SchedulerTools.js 及自检探针经 bus.callFn 调用。
   * @param {string} id 目标定时任务编号。
   * @returns {import('../../types/Types.ts').ScheduledJob | undefined} 定时任务对象或 undefined。
   */
  getJob(id) {
    return schedulerOps.getScheduledJob({ db: this.db, id });
  }

  /**
   * 新建一条后台定时扫描任务规则。
   * 调用方：由 ch_web_api/SchedulerRoutes.js（POST /api/scheduler/jobs）、SchedulerTools.js 与自检探针调用。
   * @param {import('../../types/Types.ts').SchedulerCreateInput} input 任务名称、间隔分钟、指令及归属溯源字段。
   * @returns {import('../../types/Types.ts').ScheduledJob} 新建完成的定时任务对象。
   */
  createJob(input) {
    return schedulerOps.createScheduledJob({ db: this.db, input });
  }

  /**
   * 局部更新指定定时任务的配置字段或启停状态。
   * 调用方：由 ch_web_api/SchedulerRoutes.js（PATCH /api/scheduler/jobs/:id）、SchedulerTools.js 与自检探针调用。
   * @param {import('../../types/Types.ts').SchedulerUpdateInput} input 目标任务编号与待修改局部字段。
   * @returns {import('../../types/Types.ts').ScheduledJob} 更新后的完整定时任务对象。
   */
  updateJob(input) {
    return schedulerOps.updateScheduledJob({ db: this.db, input });
  }

  /**
   * 物理删除指定的定时扫描任务规则。
   * 调用方：由 ch_web_api/SchedulerRoutes.js（DELETE /api/scheduler/jobs/:id）、SchedulerTools.js 与自检探针调用。
   * @param {string} id 待删除的目标定时任务编号。
   * @returns {import('../../types/Types.ts').SchedulerDeleteResult} 删除结果对象。
   */
  deleteJob(id) {
    return schedulerOps.deleteScheduledJob({ db: this.db, id });
  }

  /**
   * 手动或定时立即触发指定任务，拉起带完整溯源 meta 的后台 work 会话并回写最近运行状态。
   * 调用方：由 ch_web_api/SchedulerRoutes.js（POST /api/scheduler/jobs/:id/run）与自检探针经 bus.callFn 调用。
   * @param {string} jobId 目标定时任务 20 位编号。
   * @returns {import('../../types/Types.ts').SchedulerTriggerResult} 触发回执（含生成的 sessionId 与最新任务快照）。
   */
  triggerJobNow(jobId) {
    return schedulerOps.triggerScheduledJobNow({ bus: this.bus, db: this.db, jobId });
  }

  /**
   * 执行一次全量到期扫描，触发所有 enabled=1 且未运行过或已满执行间隔分钟数的定时任务。
   * 调用方：由本类 30 秒定时器回调及离线自检探针经 bus.callFn 调用。
   * @param {number} [nowMs] 可选扫描基准毫秒时间戳（省略时取当前系统时间）。
   * @returns {import('../../types/Types.ts').SchedulerScanResult} 本轮扫描总数与触发结果列表。
   */
  scanDueJobs(nowMs) {
    return schedulerOps.scanDueScheduledJobs({ bus: this.bus, db: this.db, nowMs });
  }
}

//==========================================================
//  后续待完善风险提醒（第一版保持极简，暂未实现以下 4 项，与待优化清单同步，后续按需提醒老板开启）
//==========================================================
// 1. 多机分布式抢锁：当前仅面向单机本地运行，未引入数据库行级租约或分布式抢锁，
//    若多进程同时挂载同一份 jimu.db 且开启自动扫描，同一条到期定时任务可能被重复触发。
// 2. 停机错过补跑策略：进程停机期间错过的历史触发窗口在重启后仅会按当前时间触发一次，
//    未实现按错失周期逐次补跑（catch-up）或区分「跳过/补跑」策略配置。
// 3. 并发重入熔断：若前一次定时触发的后台 work 会话耗时超过 interval_minutes 仍在 running，
//    当前到期扫描会直接再拉起一条新后台会话，未做同任务并发重入跳过或上限熔断保护。
// 4. 失败退避重试队列：单次定时会话执行异常（如上游模型超时或限流）当前仅记错误日志并等待
//    下一个常规间隔周期，未建立指数退避重试队列与连续失败自动熔断暂停机制。
