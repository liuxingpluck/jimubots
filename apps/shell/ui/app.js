(() => {
  'use strict';

  const hasTauri = Boolean(
    typeof window !== 'undefined' &&
      window.__TAURI__ &&
      window.__TAURI__.core &&
      typeof window.__TAURI__.core.invoke === 'function'
  );

  const el = {
    statusBadge: document.getElementById('status-badge'),
    zeroCBadge: document.getElementById('zero-c-badge'),
    endpoint: document.getElementById('val-endpoint'),
    launchMode: document.getElementById('val-launch-mode'),
    pid: document.getElementById('val-pid'),
    health: document.getElementById('val-health'),
    dataDir: document.getElementById('val-data-dir'),
    webview2Dir: document.getElementById('val-webview2-dir'),
    logFile: document.getElementById('val-log-file'),
    programsCount: document.getElementById('programs-count'),
    programsSource: document.getElementById('programs-source'),
    programsList: document.getElementById('programs-list'),
    banner: document.getElementById('feedback-banner'),
    btnRefresh: document.getElementById('btn-refresh'),
    btnRestartBackend: document.getElementById('btn-restart-backend'),
  };

  let focusedProgramName = null;

  function showBanner(message, isError = false) {
    if (!message) {
      el.banner.classList.add('hidden');
      el.banner.textContent = '';
      el.banner.classList.remove('banner-error');
      return;
    }
    el.banner.textContent = message;
    el.banner.classList.toggle('banner-error', isError);
    el.banner.classList.remove('hidden');
  }

  function applyStatusBadge(state, healthOk) {
    el.statusBadge.className = 'status-pill';
    if (healthOk || state === 'ready') {
      el.statusBadge.textContent = '主服务就绪';
      el.statusBadge.classList.add('pill-ready');
      return;
    }
    if (state === 'starting') {
      el.statusBadge.textContent = '启动中';
      el.statusBadge.classList.add('pill-starting');
      return;
    }
    el.statusBadge.textContent = state === 'missing' ? '未找到后端' : '未就绪';
    el.statusBadge.classList.add('pill-error');
  }

  function formatModeLabel(mode) {
    if (mode === 'detachable') return '可拆独立窗口';
    if (mode === 'embedded') return '主窗内嵌';
    if (mode === 'external') return '外部浏览器';
    return String(mode || 'detachable');
  }

  function renderPrograms(programs, programsAvailable) {
    const list = Array.isArray(programs) ? programs : [];
    el.programsCount.textContent = String(list.length);
    el.programsSource.textContent = programsAvailable
      ? 'GET /api/programs · 已连接'
      : 'GET /api/programs · 主服务暂未挂载';

    el.programsList.replaceChildren();
    if (list.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = programsAvailable
        ? '当前暂无已配置的托管外部服务。'
        : '主服务未暴露 /api/programs（仅运行时托管扩展服务后自动显示在此）。';
      el.programsList.appendChild(empty);
      return;
    }

    for (const prog of list) {
      const card = document.createElement('div');
      card.className = 'program-item';
      if (focusedProgramName && focusedProgramName === prog.name) {
        card.classList.add('highlighted');
      }

      const meta = document.createElement('div');
      meta.className = 'program-meta';

      const titleRow = document.createElement('div');
      titleRow.className = 'program-title-row';

      const titleSpan = document.createElement('span');
      titleSpan.className = 'program-title';
      titleSpan.textContent = prog.title || prog.name;

      const statePill = document.createElement('span');
      const isOk = prog.state === 'ready' || prog.state === 'running';
      statePill.className = `pill-tag ${isOk ? 'pill-ok' : 'pill-starting'}`;
      statePill.textContent = prog.state || 'unknown';

      const modePill = document.createElement('span');
      modePill.className = 'count-pill';
      modePill.textContent = formatModeLabel(prog.window_mode);

      titleRow.appendChild(titleSpan);
      titleRow.appendChild(statePill);
      titleRow.appendChild(modePill);

      const urlLine = document.createElement('div');
      urlLine.className = 'program-url mono';
      urlLine.textContent = prog.url
        ? `${prog.name} · ${prog.url}`
        : `${prog.name}${prog.note ? ` · ${prog.note}` : ' · 暂无可用回环地址'}`;

      meta.appendChild(titleRow);
      meta.appendChild(urlLine);

      const actions = document.createElement('div');
      actions.className = 'program-actions';

      const btnWindow = document.createElement('button');
      btnWindow.type = 'button';
      btnWindow.className = 'btn btn-primary btn-sm';
      btnWindow.textContent = '独立窗口打开';
      btnWindow.disabled = !prog.url;
      btnWindow.addEventListener('click', () => openDetachedWindow(prog));

      const btnBrowser = document.createElement('button');
      btnBrowser.type = 'button';
      btnBrowser.className = 'btn btn-sm';
      btnBrowser.textContent = '浏览器打开';
      btnBrowser.disabled = !prog.url;
      btnBrowser.addEventListener('click', () => openInBrowser(prog));

      const btnRestart = document.createElement('button');
      btnRestart.type = 'button';
      btnRestart.className = 'btn btn-sm';
      btnRestart.textContent = '重启';
      btnRestart.addEventListener('click', () => restartProgram(prog));

      actions.appendChild(btnWindow);
      actions.appendChild(btnBrowser);
      actions.appendChild(btnRestart);

      card.appendChild(meta);
      card.appendChild(actions);
      el.programsList.appendChild(card);
    }
  }

  function renderStatus(status) {
    if (!status) return;
    applyStatusBadge(status.state, status.health_ok);

    el.endpoint.textContent = status.base_url || '-';
    el.launchMode.textContent = status.launch_mode
      ? `${status.launch_mode} (${status.backend_path || '-'})`
      : '-';
    el.pid.textContent = status.backend_pid
      ? `${status.backend_pid}${status.managed_by_shell ? ' (Job Object 受控)' : ''}`
      : status.health_ok
        ? '外部已有实例运行'
        : '未启动';

    if (status.health_ok) {
      const ver = status.backend_version ? `v${status.backend_version}` : 'ok';
      const eng = status.backend_engine ? ` · ${status.backend_engine}` : '';
      el.health.textContent = `${ver}${eng} (/api/health 正常)`;
    } else {
      el.health.textContent = status.last_error || '等待 /api/health 响应…';
    }

    if (status.paths) {
      el.dataDir.textContent = status.paths.data_dir || '-';
      el.webview2Dir.textContent = status.paths.webview2_dir || '-';
      el.logFile.textContent = status.paths.log_file || '-';
      const zeroOk = Boolean(status.paths.zero_c_drive_verified);
      el.zeroCBadge.className = `pill-tag ${zeroOk ? 'pill-ok' : 'pill-error'}`;
      el.zeroCBadge.textContent = zeroOk ? '零 C 盘已锁定' : '检测到 C 盘路径告警';
    }

    renderPrograms(status.programs, status.programs_available);
    if (status.last_error && !status.health_ok && status.state !== 'starting') {
      showBanner(status.last_error, true);
    } else if (status.health_ok && el.banner.classList.contains('banner-error')) {
      showBanner('');
    }
  }

  async function invokeShell(cmd, args = {}) {
    if (!hasTauri) {
      throw new Error('当前在普通浏览器中预览（请启动 jimubots.exe 使用真实桌面壳能力）');
    }
    return window.__TAURI__.core.invoke(cmd, args);
  }

  async function refreshStatus() {
    try {
      const status = await invokeShell('get_shell_status');
      renderStatus(status);
    } catch (err) {
      showBanner(String(err && err.message ? err.message : err), true);
    }
  }

  async function restartMainBackend() {
    el.btnRestartBackend.disabled = true;
    showBanner('正在经 Job Object 清理并重启主服务…');
    try {
      const status = await invokeShell('restart_backend');
      renderStatus(status);
      showBanner(status.health_ok ? '主服务已重启并就绪。' : '主服务重启指令已执行，正在等待就绪。');
    } catch (err) {
      showBanner(`重启主服务失败：${String(err && err.message ? err.message : err)}`, true);
    } finally {
      el.btnRestartBackend.disabled = false;
    }
  }

  async function openDetachedWindow(prog) {
    if (!prog || !prog.url) return;
    try {
      const res = await invokeShell('open_program_window', {
        name: prog.name,
        title: prog.title || prog.name,
        url: prog.url,
      });
      showBanner(
        res && res.reused
          ? `已聚焦前置独立窗口：${res.title}`
          : `已弹出独立窗口：${res.title}`
      );
    } catch (err) {
      showBanner(`打开独立窗口失败：${String(err && err.message ? err.message : err)}`, true);
    }
  }

  async function openInBrowser(prog) {
    if (!prog || !prog.url) return;
    try {
      await invokeShell('open_program_browser', { url: prog.url });
    } catch (err) {
      showBanner(`浏览器打开失败：${String(err && err.message ? err.message : err)}`, true);
    }
  }

  async function restartProgram(prog) {
    if (!prog) return;
    showBanner(`正在请求重启 ${prog.title || prog.name}…`);
    try {
      await invokeShell('restart_program', { name: prog.name });
      showBanner(`已提交重启指令：${prog.title || prog.name}`);
      await refreshStatus();
    } catch (err) {
      showBanner(String(err && err.message ? err.message : err), true);
    }
  }

  el.btnRefresh.addEventListener('click', refreshStatus);
  el.btnRestartBackend.addEventListener('click', restartMainBackend);

  if (hasTauri) {
    if (window.__TAURI__.event && typeof window.__TAURI__.event.listen === 'function') {
      window.__TAURI__.event.listen('shell://status-updated', (ev) => {
        if (ev && ev.payload) {
          renderStatus(ev.payload);
        }
      });
      window.__TAURI__.event.listen('shell://focus-program', (ev) => {
        focusedProgramName = ev && ev.payload ? String(ev.payload) : null;
        refreshStatus();
      });
    }
    refreshStatus();
    setInterval(() => {
      if (!document.hidden) {
        refreshStatus();
      }
    }, 3000);
  } else {
    applyStatusBadge('preview', false);
    el.zeroCBadge.textContent = '浏览器预览模式';
    el.zeroCBadge.className = 'pill-tag pill-starting';
    showBanner('当前以静态网页预览模式打开；运行 jimubots.exe 后将自动拉起主服务与托盘控制。');
  }
})();
