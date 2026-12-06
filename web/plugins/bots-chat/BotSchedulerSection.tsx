/**
 * 积木 AI 机器人专属自动/定时任务管理区块组件（BotSchedulerSection）：
 * 1. 自动拉取并按 botId 过滤归属当前机器人的定时任务列表，支持启停切换、立即运行、编辑与删除；
 * 2. 点击「查看上次会话」一键直跳对应工作区该会话，也可直接展开其执行轨迹；
 * 3. 提供紧凑的「+ 新建定时任务」表单（默认绑定当前 botId 与默认工作区）；
 * 4. 挂载方：web/plugins/bots-chat/BotConfigDrawer.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as apiClient from '../../core/ApiClient.ts';
import * as workspaceJumpHelper from '../../stores/WorkspaceJumpHelper.ts';
import type * as types from '../../types/Types.ts';
import type * as wsTypes from '../../types/WorkspaceTypes.ts';
import * as errorUtils from '../../utils/ErrorUtils.ts';
import * as formatUtils from '../../utils/FormatUtils.ts';

/** 机器人定时任务管理区块属性契约。 */
export interface BotSchedulerSectionProps {
  /** 当前管理的机器人唯一 ID。 */
  readonly botId: string;
  /** 当前机器人默认工作区编号（缺省回退 default）。 */
  readonly defaultWorkspace: string;
  /** 全站可用工作区列表（用于任务绑定工作区下拉）。 */
  readonly workspaces: readonly wsTypes.WorkspaceSummary[];
}

/**
 * 组装定时任务目标工作区下拉选项（确保当前机器人默认工作区或已有值始终可选）。
 * @param input 工作区列表、默认工作区及可选当前任务工作区。
 * @returns AntD Select 选项列表。
 */
function buildJobWorkspaceOptions(input: {
  /** 全部可用工作区列表。 */
  readonly workspaces: readonly wsTypes.WorkspaceSummary[];
  /** 当前机器人默认工作区 ID。 */
  readonly defaultWorkspace: string;
  /** 可选已有定时任务上的工作区 ID。 */
  readonly extraWorkspaceId?: string;
}): Array<{
  /** 工作区唯一 ID。 */
  readonly value: string;
  /** 下拉选项显示文本。 */
  readonly label: string;
}> {
  let defaultWsText = 'default';
  if (input.defaultWorkspace.trim().length > 0) {
    defaultWsText = input.defaultWorkspace.trim();
  }
  const options: Array<{ readonly value: string; readonly label: string }> = [
    { value: '', label: `跟随机器人默认（${defaultWsText}）` },
  ];
  const seen = new Set<string>(['']);
  for (const ws of input.workspaces) {
    if (!seen.has(ws.id)) {
      seen.add(ws.id);
      options.push({ value: ws.id, label: `${ws.name} (${ws.id})` });
    }
  }
  if (input.extraWorkspaceId !== undefined && input.extraWorkspaceId.trim().length > 0) {
    const cleanExtra = input.extraWorkspaceId.trim();
    if (!seen.has(cleanExtra)) {
      seen.add(cleanExtra);
      options.push({ value: cleanExtra, label: cleanExtra });
    }
  }
  return options;
}

/**
 * 渲染当前机器人的定时任务列表（增删改停/立即试跑/跳工作区查看）及新建紧凑表单。
 * 挂载方：web/plugins/bots-chat/BotConfigDrawer.tsx。
 * @param props 机器人 ID、默认工作区与工作区列表。
 * @returns 定时任务管理区块 JSX 元素。
 */
export function BotSchedulerSection(props: BotSchedulerSectionProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();

  //==========================================================
  //  1. 维护定时任务清单加载态、单条忙碌态、行内编辑与新建草稿
  //==========================================================
  const [jobs, setJobs] = react.useState<readonly types.ScheduledJob[]>([]);
  const [loading, setLoading] = react.useState<boolean>(false);
  const [loadError, setLoadError] = react.useState<string>('');
  const [busyJobId, setBusyJobId] = react.useState<string>('');

  const [createOpen, setCreateOpen] = react.useState<boolean>(false);
  const [createSubmitting, setCreateSubmitting] = react.useState<boolean>(false);
  const [newName, setNewName] = react.useState<string>('');
  const [newMinutes, setNewMinutes] = react.useState<number>(30);
  const [newWorkspaceId, setNewWorkspaceId] = react.useState<string>(props.defaultWorkspace);
  const [newPrompt, setNewPrompt] = react.useState<string>('');

  const [editingJobId, setEditingJobId] = react.useState<string>('');
  const [editName, setEditName] = react.useState<string>('');
  const [editMinutes, setEditMinutes] = react.useState<number>(30);
  const [editWorkspaceId, setEditWorkspaceId] = react.useState<string>('');
  const [editPrompt, setEditPrompt] = react.useState<string>('');

  const fetchJobsForBot = react.useCallback(async (silent?: boolean): Promise<void> => {
    if (props.botId.length === 0) return;

    if (silent !== true) {
      setLoading(true);
    }
    try {
      const allJobs = await apiClient.listSchedulerJobs({ silent: true });
      const filtered = allJobs.filter((item) => item.botId === props.botId);
      setJobs(filtered);
      setLoadError('');
    } catch (err: unknown) {
      const msg = errorUtils.extractErrorMessage({ err, fallback: '加载定时任务失败' });
      if (msg.includes('scheduler_unavailable')) {
        setLoadError('后台定时任务插件当前未启用');
      }
      if (!msg.includes('scheduler_unavailable')) {
        setLoadError(msg);
      }
    } finally {
      setLoading(false);
    }
  }, [props.botId]);

  react.useEffect(() => {
    setCreateOpen(false);
    setEditingJobId('');
    setNewWorkspaceId(props.defaultWorkspace);
    void fetchJobsForBot(false);
  }, [props.botId, props.defaultWorkspace, fetchJobsForBot]);

  //==========================================================
  //  2. 处理启停开关、立即运行、删除、行内编辑保存与新建提交
  //==========================================================
  const handleToggleEnabled = async (job: types.ScheduledJob, nextEnabled: boolean): Promise<void> => {
    setBusyJobId(job.id);
    try {
      const updated = await apiClient.patchSchedulerJob({ id: job.id, enabled: nextEnabled });
      setJobs((prev) => prev.map((item) => {
        if (item.id === updated.id) return updated;

        return item;
      }));
      let tip = '已暂停定时任务';
      if (nextEnabled) {
        tip = '已启用定时任务';
      }
      void antdMsg.success(tip);
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '切换定时任务状态失败' }));
    } finally {
      setBusyJobId('');
    }
  };

  const handleRunNow = async (job: types.ScheduledJob): Promise<void> => {
    setBusyJobId(job.id);
    try {
      const triggered = await apiClient.runSchedulerJob({ id: job.id });
      setJobs((prev) => prev.map((item) => {
        if (item.id === triggered.job.id) return triggered.job;

        return item;
      }));
      void antdMsg.success(`已触发执行（会话 #${triggered.sessionId.slice(-6)}）`);
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '立即执行失败' }));
    } finally {
      setBusyJobId('');
    }
  };

  const handleDeleteJob = async (jobId: string): Promise<void> => {
    setBusyJobId(jobId);
    try {
      await apiClient.deleteSchedulerJob({ id: jobId });
      setJobs((prev) => prev.filter((item) => item.id !== jobId));
      void antdMsg.success('已删除定时任务');
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '删除定时任务失败' }));
    } finally {
      setBusyJobId('');
    }
  };

  const startEditJob = (job: types.ScheduledJob): void => {
    setEditingJobId(job.id);
    setEditName(job.name);
    setEditMinutes(job.intervalMinutes);
    setEditWorkspaceId(job.workspaceId);
    setEditPrompt(job.prompt);
  };

  const handleSaveEdit = async (jobId: string): Promise<void> => {
    if (editName.trim().length === 0 || editPrompt.trim().length === 0) {
      void antdMsg.warning('任务名称与指令正文不能为空');
      return;
    }

    setBusyJobId(jobId);
    try {
      const updated = await apiClient.patchSchedulerJob({
        id: jobId,
        name: editName.trim(),
        intervalMinutes: Math.max(1, Math.trunc(editMinutes)),
        workspaceId: editWorkspaceId,
        prompt: editPrompt.trim(),
      });
      setJobs((prev) => prev.map((item) => {
        if (item.id === updated.id) return updated;

        return item;
      }));
      setEditingJobId('');
      void antdMsg.success('已更新定时任务');
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '更新定时任务失败' }));
    } finally {
      setBusyJobId('');
    }
  };

  const handleCreateSubmit = async (): Promise<void> => {
    if (newName.trim().length === 0 || newPrompt.trim().length === 0) {
      void antdMsg.warning('请填写定时任务名称与触发指令');
      return;
    }

    setCreateSubmitting(true);
    try {
      const created = await apiClient.createSchedulerJob({
        name: newName.trim(),
        intervalMinutes: Math.max(1, Math.trunc(newMinutes)),
        prompt: newPrompt.trim(),
        workspaceId: newWorkspaceId,
        botId: props.botId,
        enabled: true,
      });
      setJobs((prev) => [created, ...prev]);
      setNewName('');
      setNewMinutes(30);
      setNewPrompt('');
      setNewWorkspaceId(props.defaultWorkspace);
      setCreateOpen(false);
      void antdMsg.success('已创建定时任务');
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '创建定时任务失败' }));
    } finally {
      setCreateSubmitting(false);
    }
  };

  //==========================================================
  //  3. 渲染定时任务列表、紧凑新建表单与行级快捷操作
  //==========================================================
  const createWsOptions = buildJobWorkspaceOptions({
    workspaces: props.workspaces,
    defaultWorkspace: props.defaultWorkspace,
    extraWorkspaceId: newWorkspaceId,
  });

  return (
    <section className="jb-bot-cfg-section" aria-label="机器人定时任务管理">
      <div className="jb-bot-cfg-section__head">
        <span className="jb-bot-cfg-section__title">
          <antdIcons.ClockCircleOutlined className="jb-icon-cyan" />
          <span>自动与定时任务 ({String(jobs.length)})</span>
        </span>
        <span className="jb-bot-cfg-section__actions">
          <antd.Tooltip title="刷新定时任务">
            <antd.Button
              size="small"
              type="text"
              icon={<antdIcons.ReloadOutlined />}
              loading={loading}
              aria-label="刷新定时任务"
              onClick={() => void fetchJobsForBot(false)}
            />
          </antd.Tooltip>
          <antd.Button
            size="small"
            type="primary"
            ghost
            icon={<antdIcons.PlusOutlined />}
            onClick={() => setCreateOpen((prev) => !prev)}
          >
            新建任务
          </antd.Button>
        </span>
      </div>

      {createOpen && (
        <div className="jb-bot-sched-form">
          <div className="jb-bot-cfg-field">
            <label className="jb-bot-cfg-label">任务名称</label>
            <antd.Input
              size="small"
              placeholder="例如：每日仓库健康巡检"
              value={newName}
              onChange={(ev) => setNewName(ev.target.value)}
            />
          </div>
          <div className="jb-bot-sched-form__row">
            <div className="jb-bot-cfg-field jb-bot-sched-form__min">
              <label className="jb-bot-cfg-label">间隔（分钟）</label>
              <antd.InputNumber
                size="small"
                min={1}
                max={43200}
                className="jb-full-width"
                value={newMinutes}
                onChange={(val) => {
                  if (typeof val === 'number' && Number.isFinite(val)) {
                    setNewMinutes(val);
                  }
                }}
              />
            </div>
            <div className="jb-bot-cfg-field jb-bot-sched-form__ws">
              <label className="jb-bot-cfg-label">执行工作区</label>
              <antd.Select
                size="small"
                value={newWorkspaceId}
                options={createWsOptions}
                onChange={(val) => {
                  if (typeof val === 'string') {
                    setNewWorkspaceId(val);
                  }
                }}
              />
            </div>
          </div>
          <div className="jb-bot-cfg-field">
            <label className="jb-bot-cfg-label">定时指令（Prompt）</label>
            <antd.Input.TextArea
              size="small"
              autoSize={{ minRows: 2, maxRows: 4 }}
              placeholder="到点触发时自动发送给该机器人后台会话的指令…"
              value={newPrompt}
              onChange={(ev) => setNewPrompt(ev.target.value)}
            />
          </div>
          <div className="jb-bot-sched-form__foot">
            <antd.Button size="small" onClick={() => setCreateOpen(false)}>
              取消
            </antd.Button>
            <antd.Button
              size="small"
              type="primary"
              loading={createSubmitting}
              onClick={() => void handleCreateSubmit()}
            >
              创建定时任务
            </antd.Button>
          </div>
        </div>
      )}

      {loadError.length > 0 && <antd.Alert type="warning" showIcon message={loadError} />}

      {!loading && loadError.length === 0 && jobs.length === 0 && !createOpen && (
        <div className="jb-bot-cfg-empty">当前机器人暂无定时任务，可点击右上角「新建任务」添加。</div>
      )}

      <div className="jb-bot-sched-list">
        {jobs.map((job) => {
          const isBusy = busyJobId === job.id;
          const isEditing = editingJobId === job.id;
          let fallbackWs = 'default';
          if (props.defaultWorkspace.trim().length > 0) {
            fallbackWs = props.defaultWorkspace.trim();
          }
          let wsLabel = `${fallbackWs}（默认）`;
          let jumpWs = fallbackWs;
          if (job.workspaceId.trim().length > 0) {
            wsLabel = job.workspaceId.trim();
            jumpWs = job.workspaceId.trim();
          }
          let lastRunText = '尚未执行';
          if (job.lastRunAt !== null && job.lastRunAt > 0) {
            lastRunText = `上次 ${formatUtils.formatRelativeTimeLabel({ timestamp: job.lastRunAt })}`;
          }
          const editWsOptions = buildJobWorkspaceOptions({
            workspaces: props.workspaces,
            defaultWorkspace: props.defaultWorkspace,
            extraWorkspaceId: editWorkspaceId,
          });

          return (
            <div key={job.id} className="jb-bot-sched-card" data-disabled={!job.enabled}>
              {isEditing && (
                <div className="jb-bot-sched-form jb-bot-sched-form--inline">
                  <div className="jb-bot-cfg-field">
                    <label className="jb-bot-cfg-label">任务名称</label>
                    <antd.Input
                      size="small"
                      value={editName}
                      onChange={(ev) => setEditName(ev.target.value)}
                    />
                  </div>
                  <div className="jb-bot-sched-form__row">
                    <div className="jb-bot-cfg-field jb-bot-sched-form__min">
                      <label className="jb-bot-cfg-label">间隔（分钟）</label>
                      <antd.InputNumber
                        size="small"
                        min={1}
                        max={43200}
                        className="jb-full-width"
                        value={editMinutes}
                        onChange={(val) => {
                          if (typeof val === 'number' && Number.isFinite(val)) {
                            setEditMinutes(val);
                          }
                        }}
                      />
                    </div>
                    <div className="jb-bot-cfg-field jb-bot-sched-form__ws">
                      <label className="jb-bot-cfg-label">工作区</label>
                      <antd.Select
                        size="small"
                        value={editWorkspaceId}
                        options={editWsOptions}
                        onChange={(val) => {
                          if (typeof val === 'string') {
                            setEditWorkspaceId(val);
                          }
                        }}
                      />
                    </div>
                  </div>
                  <div className="jb-bot-cfg-field">
                    <label className="jb-bot-cfg-label">触发指令</label>
                    <antd.Input.TextArea
                      size="small"
                      autoSize={{ minRows: 2, maxRows: 4 }}
                      value={editPrompt}
                      onChange={(ev) => setEditPrompt(ev.target.value)}
                    />
                  </div>
                  <div className="jb-bot-sched-form__foot">
                    <antd.Button size="small" onClick={() => setEditingJobId('')}>
                      取消
                    </antd.Button>
                    <antd.Button
                      size="small"
                      type="primary"
                      loading={isBusy}
                      onClick={() => void handleSaveEdit(job.id)}
                    >
                      保存
                    </antd.Button>
                  </div>
                </div>
              )}

              {!isEditing && (
                <>
                  <div className="jb-bot-sched-card__top">
                    <span className="jb-bot-sched-card__name" title={job.name}>
                      {job.name}
                    </span>
                    <antd.Switch
                      size="small"
                      checked={job.enabled}
                      loading={isBusy}
                      aria-label={`切换任务 ${job.name} 启停状态`}
                      onChange={(checked) => void handleToggleEnabled(job, checked)}
                    />
                  </div>

                  <div className="jb-bot-sched-card__meta">
                    <span className="jb-mono-chip">每 {String(job.intervalMinutes)} 分钟</span>
                    <span className="jb-mono-chip">{wsLabel}</span>
                    <span className="jb-bot-sched-card__last-time">{lastRunText}</span>
                  </div>

                  <div className="jb-bot-sched-card__prompt" title={job.prompt}>
                    {job.prompt}
                  </div>

                  <div className="jb-bot-sched-card__foot">
                    <div className="jb-bot-sched-card__btns">
                      <antd.Button
                        size="small"
                        type="primary"
                        ghost
                        icon={<antdIcons.PlayCircleOutlined />}
                        loading={isBusy}
                        onClick={() => void handleRunNow(job)}
                      >
                        立即运行
                      </antd.Button>
                      <antd.Button
                        size="small"
                        icon={<antdIcons.EditOutlined />}
                        disabled={isBusy}
                        onClick={() => startEditJob(job)}
                      >
                        编辑
                      </antd.Button>
                      <antd.Popconfirm
                        title="确认删除该定时任务？"
                        okText="删除"
                        cancelText="取消"
                        onConfirm={() => void handleDeleteJob(job.id)}
                      >
                        <antd.Button
                          size="small"
                          danger
                          icon={<antdIcons.DeleteOutlined />}
                          disabled={isBusy}
                          aria-label="删除定时任务"
                        />
                      </antd.Popconfirm>
                    </div>

                    {job.lastSessionId.length > 0 && (
                      <antd.Tooltip title={`直跳工作区查看上次执行会话 ${job.lastSessionId}`}>
                        <button
                          type="button"
                          className="jb-bot-sched-card__jump"
                          onClick={() => {
                            void workspaceJumpHelper.jumpToWorkspaceSessionTrace({
                              sessionId: job.lastSessionId,
                              workspaceId: jumpWs,
                              botId: props.botId,
                              openTrace: false,
                            });
                          }}
                        >
                          <antdIcons.ExportOutlined />
                          <span>会话 #{job.lastSessionId.slice(-6)}</span>
                        </button>
                      </antd.Tooltip>
                    )}
                  </div>
                </>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
