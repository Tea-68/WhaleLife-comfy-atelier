/* Comfy 工坊 console UI — no external dependencies, all user data is escaped before rendering. */
(() => {
  'use strict';
  const BASE = '/plugins/comfy-atelier/';
  const API = BASE + 'api/';
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const state = {
    version: '', config: null, status: null, statusBusy: false,
    workflows: [], assets: [], assetTotal: 0, assetKind: 'all', assetWorkflow: '', assetLimit: 60,
    pendingSkillTarget: null, activeTab: 'overview', preflight: null, stats: null, statsBusy: false, maintenance: null, settingsDirty: false,
  };

  function toast(message, type = '', ms = 4200) {
    const el = document.createElement('div');
    el.className = 'toast ' + type;
    el.textContent = message;
    $('#toast-stack').appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .2s'; setTimeout(() => el.remove(), 220); }, ms);
  }

  async function api(path, { method = 'GET', body } = {}) {
    let res;
    try {
      res = await fetch(API + path, { method, cache: 'no-store', headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined, body: body !== undefined ? JSON.stringify(body) : undefined });
    } catch (error) { throw new Error('连接 WhaleLife 插件接口失败：' + error.message); }
    let data;
    try { data = await res.json(); } catch { throw new Error(`接口返回异常（HTTP ${res.status}）。`); }
    if (!res.ok || data.ok === false) { const err = new Error(data.error || `请求失败（HTTP ${res.status}）`); err.code = data.code; throw err; }
    return data;
  }

  async function withBusy(button, fn, busyText) {
    if (!button) return fn();
    const original = button.textContent;
    button.disabled = true; if (busyText) button.textContent = busyText;
    try { return await fn(); } finally { button.disabled = false; button.textContent = original; }
  }

  function formatBytes(n) {
    if (!Number.isFinite(n)) return '—';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KiB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MiB';
    return (n / 1073741824).toFixed(2) + ' GiB';
  }
  function formatDuration(total) {
    const s = Math.max(0, Math.floor(total));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    return (h ? h + '小时' : '') + (h || m ? m + '分' : '') + r + '秒';
  }
  function formatTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso); return Number.isNaN(d.getTime()) ? esc(iso) : d.toLocaleString('zh-CN', { hour12: false });
  }

  // ------------------------------------------------------------------ tabs
  function switchTab(name) {
    if (!$('#tab-' + name)) return;
    state.activeTab = name;
    $$('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + name));
    if (name === 'overview') renderOverview();
    if (name === 'assets') loadAssets();
    if (name === 'stats') loadStats();
  }
  $$('.tab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));

  // ------------------------------------------------------------------ status & overview
  function managerLabel(st) {
    if (!st) return '未知';
    return ({ 'plugin-managed': '插件启动并管理', 'external-local': '本机已有实例（非插件启动）', remote: '外部远程实例', 'remote-offline': '远程不可达', offline: '离线' })[st.manager] || st.manager;
  }
  function renderGlobalStatus() {
    const pill = $('#global-status'), st = state.status;
    pill.classList.remove('online', 'offline', 'remote');
    if (!st) { pill.querySelector('span').textContent = '状态未知'; return; }
    if (st.online) {
      pill.classList.add(st.remote ? 'remote' : 'online');
      pill.querySelector('span').textContent = (st.remote ? '远程在线' : 'ComfyUI 在线') + (st.activeTasks ? ` · ${st.activeTasks} 个任务` : '');
    } else {
      pill.classList.add('offline'); pill.querySelector('span').textContent = st.remote ? '远程离线' : 'ComfyUI 离线';
    }
  }
  async function refreshStatus() {
    if (state.statusBusy) return;
    state.statusBusy = true;
    try { state.status = await api('status'); }
    catch (error) { state.status = null; toast(error.message, 'error'); }
    finally { state.statusBusy = false; renderGlobalStatus(); if (state.activeTab === 'overview') renderOverview(); }
  }
  const STATUS_LABEL = { succeeded: '已完成', failed: '失败', cancelled: '已取消', submitted: '排队中', running: '生成中', cancelling: '正在取消' };
  function formatMs(ms) { return Number.isFinite(ms) && ms >= 0 ? formatDuration(ms / 1000) : '—'; }
  function rateText(rate) { return Number.isFinite(rate) ? rate.toFixed(1) + '%' : '—'; }
  function renderInsightStrip() {
    const s = state.stats;
    if (!s) return '<div class="insight-strip"><div class="insight-item"><span>任务账本</span><b>读取中…</b><small>本地活动索引</small></div></div>';
    const m = state.maintenance;
    return `<div class="insight-strip" aria-label="工坊摘要">
      <div class="insight-item"><span>任务总数</span><b>${esc(s.totalTasks)}</b><small>${esc(s.counts.active)} 个正在进行</small></div>
      <div class="insight-item good"><span>成功率</span><b>${rateText(s.successRate)}</b><small>${esc(s.counts.succeeded)} 完成 · ${esc(s.counts.failed)} 失败</small></div>
      <div class="insight-item"><span>平均耗时</span><b>${s.averageDurationMs == null ? '—' : esc(formatMs(s.averageDurationMs))}</b><small>提交到结束，含排队下载</small></div>
      <div class="insight-item ${m?.eligibleTasks ? 'warm' : ''}"><span>可归档旧任务</span><b>${m ? esc(m.eligibleTasks) : '—'}</b><small>${m ? esc(formatBytes(m.eligibleBytes)) + ' 本地媒体可释放' : '读取中'}</small></div>
    </div>`;
  }
  function renderOverview() {
    const st = state.status;
    if (!st) { $('#overview-content').innerHTML = '<div class="empty-card">读不到运行状态，请点右上角「刷新状态」。</div>'; return; }
    const online = st.online;
    const health = st.health || {};
    const devices = Array.isArray(health.devices) ? health.devices.map((d) =>
      `<div class="stat"><b>${d.vramFreeMiB != null ? esc(d.vramFreeMiB) + ' MiB' : '—'}</b><span>${esc(d.name)}${d.vramTotalMiB != null ? ' · 共 ' + esc(d.vramTotalMiB) + ' MiB' : ''}</span></div>`).join('') : '';
    const owned = st.owned ? `PID ${esc(st.owned.pid)} · ${esc(st.owned.kind)} · ${formatTime(st.owned.startedAt)} 启动` : '无（当前在线实例不是本插件启动的）';
    const idle = st.owned && st.automation.autoStop ? (st.idleStopInSeconds == null ? '尚未记录使用时间' : st.idleStopInSeconds === 0 ? (st.activeTasks ? '已到闲置阈值，但任务进行中，暂不关闭' : '即将关闭') : formatDuration(st.idleStopInSeconds)) : st.remote ? '远程实例不适用' : st.automation.autoStop ? '仅管理本插件启动的实例（或已允许接管）' : '未开启自动关闭';
    const title = online ? (st.remote ? '外部 ComfyUI 已连接' : '本地 ComfyUI 在线') : (st.remote ? '外部 ComfyUI 当前不可达' : '本地 ComfyUI 当前离线');
    const sub = online
      ? `${managerLabel(st)}${health.version ? ' · v' + esc(health.version) : ''}${health.python ? ' · Python ' + esc(health.python) : ''}`
      : (health.error ? esc(health.error) : '等待启动或检查连接配置');
    const controls = st.remote ? '' : `<div class="hero-actions">
      <button class="btn primary" data-runtime="start" type="button">启动本地 ComfyUI</button>
      <button class="btn ghost" data-runtime="stop" type="button">立即停止本地实例</button>
    </div>`;
    const warn = st.remote ? '<div class="callout">当前地址是外部 ComfyUI。插件只通过 HTTPS/HTTP 调用它，不会尝试启动或关闭远端进程。请确保远端已开机并在线。</div>'
      : !st.autoStartConfigured ? '<div class="callout warn">自动启动目前关闭：本地实例离线时需要你先手动启动，或在设置里开启自动启动。</div>' : '';
    $('#overview-content').innerHTML = `<div class="overview-grid">
      <div class="card status-hero span-8">
        <div class="eyebrow">LIVE RUNTIME</div>
        <div class="status-headline"><div class="status-orb ${online ? 'online' : 'offline'}">${online ? '●' : '○'}</div><div><div class="status-title">${title}</div><div class="status-sub">${sub}</div></div></div>
        ${controls}
        <div class="stat-row">${devices}${st.activeTasks ? `<div class="stat"><b>${esc(st.activeTasks)}</b><span>正在排队/执行的任务</span></div>` : ''}</div>
      </div>
      <div class="card span-4"><div class="eyebrow">OWNERSHIP</div><h3>实例与进程</h3>
        <dl class="kv"><dt>当前地址</dt><dd class="mono">${esc(st.baseUrl)}</dd><dt>实例归属</dt><dd>${managerLabel(st)}</dd><dt>插件启动的进程</dt><dd>${owned}</dd><dt>最后使用</dt><dd>${st.lastUsedAt ? formatTime(st.lastUsedAt) : '还没有通过插件生成'}</dd><dt>闲置关闭倒计时</dt><dd>${idle}</dd></dl>
      </div>
      <div class="card span-6"><div class="eyebrow">AUTOMATION</div><h3>自动化策略</h3><dl class="kv">
        <dt>自动启动</dt><dd>${st.automation.autoStart ? '开启（仅本地离线时）' : '关闭'}</dd>
        <dt>闲置自动关闭</dt><dd>${st.automation.autoStop ? `开启 · ${esc(st.automation.idleMinutes)} 分钟` : '关闭'}</dd>
        <dt>完成后唤醒原会话</dt><dd>${st.automation.wakeOnComplete ? '开启（后台完成后主动通知 Agent 交付）' : '关闭'}</dd>
        <dt>提交前显存守卫</dt><dd>${st.automation?.vramGuard ? `${st.automation.vramGuardMode === 'block' ? '阻止提交' : '仅警告'} · 门槛 ${esc(st.automation.vramRequiredMiB)} MiB` : '关闭（默认）'}</dd>
        <dt>历史归档清理</dt><dd>${st.storage ? (st.storage.cleanupMode === 'auto' ? '自动检查（约每24小时）' : '仅手动按钮') + ` · 保留 ${esc(st.storage.retentionDays)} 天且至少最近 ${esc(st.storage.keepLatest)} 条` : '读取中'}</dd>
        <dt>手动启动的实例</dt><dd>闲置自动关闭永不处理；${st.automation.shutdownAdopted ? '只有你点“立即停止”时才会核验并关闭' : '手动停止也不会处理（安全默认）'}</dd>
        <dt>未完成任务保护</dt><dd>进行中的生成任务会阻止闲置关闭</dd>
      </dl><p class="hint">插件提交、刷新任务或下载资产会刷新使用时间；插件启动的后端到期时还会检查 ComfyUI 自己的队列，有人手动排队/执行就重新计时，查询失败则不自动关闭。手动启动或外部已有实例永不参与闲置关闭。</p></div>
      <div class="card span-6"><div class="eyebrow">WORKFLOW</div><h3>从一句话到资产</h3><div class="flow-steps">
        <div class="flow-step"><span class="flow-num">1</span><span>在 <b>工作流与技能</b> 导入 API JSON，填写用途、触发词和参数开关。</span></div>
        <div class="flow-step"><span class="flow-num">2</span><span>导入可选的 <code>SKILL.md</code> 技能包；它会教 Agent 怎么为这个工作流写提示词。</span></div>
        <div class="flow-step"><span class="flow-num">3</span><span>回到 WhaleLife 对话，说出用途或触发词，让 Agent 按需画图/出视频。</span></div>
        <div class="flow-step"><span class="flow-num">4</span><span>生成的最终文件只归档在 <b>资产概览</b>，可在这里查看、播放、下载或删除。</span></div>
      </div></div>
      <div class="span-12">${warn}</div>
    </div>${renderInsightStrip()}`;
  }
  $('#overview-content').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-runtime]'); if (!button) return;
    const action = button.dataset.runtime;
    if (action === 'stop' && !confirm('确定立刻停止本地 ComfyUI 吗？\n如果存在本插件提交且仍未完成的任务会被拒绝；手动启动的实例还需要开启对应授权。')) return;
    await withBusy(button, async () => {
      try {
        const res = await api(action === 'start' ? 'runtime/start' : 'runtime/stop', { method: 'POST', body: {} });
        state.status = res.status || await api('status'); renderGlobalStatus(); renderOverview();
        if (action === 'start') toast('ComfyUI 已就绪。', 'ok');
        else if (res.result?.frontendStopped) toast('ComfyUI 服务、Comfy Desktop 窗口及子进程已关闭。', 'ok');
        else if (res.result?.mode === 'adopted-backend') toast('ComfyUI 后端已停止，但没有找到可核验的 Comfy Desktop 主程序；如果桌面窗口仍开着，请手动关闭。', '', 7500);
        else toast('本地 ComfyUI 已停止。', 'ok');
      } catch (error) { toast(error.message, 'error', 6500); await refreshStatus(); }
    }, action === 'start' ? '正在启动，可能需要几十秒…' : '正在停止…');
  });
  $('#refresh-status').addEventListener('click', refreshStatus);
  $('#clear-model-cache').addEventListener('click', async function () {
    await withBusy(this, async () => {
      try {
        const res = await api('runtime/clear-cache', { method: 'POST', body: {} });
        toast(`节点选项缓存已清除（${res.clearedEntries} 项）；下次读取会重新询问 ComfyUI，任务与配置未改动。`, 'ok', 6000);
      } catch (error) { toast(error.message, 'error', 6500); }
    }, '正在清除…');
  });

  // ------------------------------------------------------------------ workflows
  async function loadWorkflows() {
    try {
      const res = await api('workflows'); state.workflows = res.workflows || []; renderWorkflows(); renderWorkflowOptions();
    } catch (error) { toast(error.message, 'error'); $('#workflow-list').innerHTML = '<div class="empty-card">工作流列表读取失败。</div>'; }
  }
  function renderWorkflows() {
    $('#workflow-count').textContent = state.workflows.length + ' 个';
    if (!state.workflows.length) { $('#workflow-list').innerHTML = '<div class="empty-card">还没有工作流。先在上方导入一份 ComfyUI 导出的 API 格式 JSON。</div>'; return; }
    $('#workflow-list').innerHTML = state.workflows.map((w) => {
      const a = w.analysis || {};
      const params = (a.available || []).map((p) => `<label class="param-toggle" title="控制 Agent 是否可通过 overrides 修改${esc(p.label)}"><input type="checkbox" data-param-key="${esc(p.key)}" data-id="${esc(w.id)}" ${p.enabled ? 'checked' : ''}><span>${esc(p.label)}</span></label>`).join('');
      const triggers = (w.triggers || []).length ? w.triggers.map((t) => `<span class="chip">${esc(t)}</span>`).join('') : '<span class="param-muted">未设置触发词，只能在明确指定工作流时使用</span>';
      const warnings = (a.warnings || []).length ? `<div class="warnings">${a.warnings.map((x) => `<div>${esc(x)}</div>`).join('')}</div>` : '';
      const skillFiles = (w.skillFiles || []).map((f) => `<span class="skill-file">${esc(f)}</span>`).join('');
      return `<article class="card workflow-card" data-workflow-id="${esc(w.id)}">
        <div class="workflow-head">
          <div class="workflow-title-wrap">
            <div class="workflow-title-row"><span class="workflow-title">${esc(w.name)}</span>
              <span class="badge ${w.enabled ? 'green' : ''}">${w.enabled ? '启用' : '已停用'}</span>
              <span class="badge ${w.kind === 'video' ? 'violet' : 'cyan'}">${w.kind === 'video' ? '视频' : '图片'}</span>
              ${w.hasSkill ? '<span class="badge gold">专用技能包</span>' : '<span class="badge">无技能包也可用</span>'}
              ${w.promptTemplate ? '<span class="badge green">可选提示词模板</span>' : ''}
              ${w.duplicateNameCount > 1 ? `<span class="badge gold" title="历史同名记录不会被自动改写；请优先按 id 调用或手动重命名">历史同名 ×${esc(w.duplicateNameCount)}</span>` : ''}
            </div>
            <div class="workflow-id mono">${esc(w.id)} · ${esc(a.nodeCount || 0)} 个节点 · 原文件 ${esc(w.originalFilename || '')}</div>
            <div class="workflow-desc">${w.description ? esc(w.description) : '<span class="faint">还没有填写用途说明。填写后 Agent 才能知道什么时候该选它。</span>'}</div>
          </div>
          <div class="workflow-actions">
            <button class="btn small" data-wf-action="edit" type="button">编辑说明</button>
            <button class="btn small" data-wf-action="toggle-enabled" type="button">${w.enabled ? '停用' : '启用'}</button>
            <button class="btn small danger" data-wf-action="delete-workflow" type="button">删除</button>
          </div>
        </div>
        <div class="workflow-body">
          <div>
            <div class="subhead">对话触发词</div><div class="chips">${triggers}</div>
            <div class="subhead" style="margin-top:15px">允许 Agent 自动修改的常用参数</div>
            <div class="chips" style="margin-bottom:6px"><span class="badge ${a.promptAvailable ? 'cyan' : 'red'}">正向提示词 ${a.promptAvailable ? '可自动写入' : '未识别'}</span><span class="badge ${a.negativeAvailable ? 'cyan' : ''}">负面提示词 ${a.negativeAvailable ? '可改' : '固定/未识别'}</span></div>
            ${params ? `<div class="params-grid">${params}</div>` : '<div class="param-muted">没有识别到可安全自动修改的常用数值参数；仍可尝试直接出图，工作流内部设置保持原样。</div>'}
            ${w.promptTemplate ? `<div class="template-note"><b>可选模板</b><span>变量：${esc([...new Set(Array.from(w.promptTemplate.matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_.-]{0,39})\s*\}\}/g), (m) => m[1]))].join(', ') || '无需变量')}</span><small>只有需要套用模板时才传 template_vars；平时仍由 Agent 自由写完整 prompt，不影响原有生成方式。</small></div>` : ''}
            <p class="hint">只有勾选的参数才允许 Agent 改写；未勾选时即使技能或模型想改也会被插件拒绝。种子开启且未指定时自动随机。</p>
            ${warnings}
            <details class="analysis-details"><summary>查看内置参数分析</summary><pre>${esc(w.analysisSummary || '')}</pre></details>
          </div>
          <div class="skill-box">
            <div class="subhead">工作流专属技能包</div>
            ${w.hasSkill ? `<div><span class="badge gold">已导入</span> <span class="muted small-text">Agent 出图前必须先读取当前技能，并带回 skillToken。</span></div><div class="skill-files">${skillFiles}</div>` : '<div class="param-muted">未导入技能包。不影响使用：Agent 会按内置参数说明和通用提示词原则来写。</div>'}
            <div class="skill-actions">
              <button class="btn small" data-wf-action="edit-skill" type="button">${w.hasSkill ? '编辑 SKILL.md' : '新建 SKILL.md'}</button>
              <button class="btn small ghost" data-wf-action="import-skill-files" type="button">上传技能文件…</button>
              <button class="btn small ghost" data-wf-action="import-skill-folder" type="button">导入技能文件夹…</button>
              ${w.hasSkill ? '<button class="btn small danger" data-wf-action="delete-skill" type="button">删除技能包</button>' : ''}
            </div>
            ${w.skillUpdatedAt ? `<p class="hint">最近更新：${formatTime(w.skillUpdatedAt)}</p>` : ''}
          </div>
        </div>
      </article>`;
    }).join('');
  }
  function replaceWorkflow(updated) {
    const i = state.workflows.findIndex((w) => w.id === updated.id);
    if (i >= 0) state.workflows[i] = updated; else state.workflows.unshift(updated);
    renderWorkflows(); renderWorkflowOptions();
  }
  async function patchWorkflow(id, patch, button) {
    await withBusy(button, async () => {
      try { const res = await api('workflows/update', { method: 'POST', body: { id, ...patch } }); replaceWorkflow(res.workflow); toast('已保存。', 'ok'); }
      catch (error) { toast(error.message, 'error', 6500); renderWorkflows(); }
    });
  }
  $('#workflow-list').addEventListener('change', async (event) => {
    const input = event.target.closest('input[data-param-key]'); if (!input) return;
    await patchWorkflow(input.dataset.id, { adjustments: { [input.dataset.paramKey]: input.checked } }, null);
  });
  $('#workflow-list').addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-wf-action]'); if (!button) return;
    const card = button.closest('[data-workflow-id]'); const w = state.workflows.find((x) => x.id === card?.dataset.workflowId); if (!w) return;
    const action = button.dataset.wfAction;
    if (action === 'toggle-enabled') return patchWorkflow(w.id, { enabled: !w.enabled }, button);
    if (action === 'edit') return openMetadataModal(w);
    if (action === 'delete-workflow') {
      if (!confirm(`删除工作流「${w.name}」及其技能包？\n已经生成的资产不会删除。`)) return;
      await withBusy(button, async () => {
        try { await api('workflows/delete', { method: 'POST', body: { id: w.id } }); state.workflows = state.workflows.filter((x) => x.id !== w.id); renderWorkflows(); renderWorkflowOptions(); toast('工作流已删除。', 'ok'); } catch (error) { toast(error.message, 'error'); }
      });
      return;
    }
    if (action === 'edit-skill') return openSkillModal(w);
    if (action === 'import-skill-files' || action === 'import-skill-folder') {
      state.pendingSkillTarget = w.id;
      const input = action === 'import-skill-files' ? $('#skill-files-input') : $('#skill-folder-input');
      input.value = ''; input.click(); return;
    }
    if (action === 'delete-skill') {
      if (!confirm(`删除工作流「${w.name}」的技能包？\n工作流仍可出图，只是不再携带专属 SKILL。`)) return;
      await withBusy(button, async () => {
        try { const res = await api('workflows/skill_delete', { method: 'POST', body: { id: w.id } }); replaceWorkflow(res.workflow); toast('技能包已删除。', 'ok'); } catch (error) { toast(error.message, 'error'); }
      });
    }
  });
  $('#import-workflow-btn').addEventListener('click', async function () {
    const files = Array.from($('#workflow-files').files || []);
    if (!files.length) return toast('先选择至少一份 API 工作流 JSON。', 'error');
    const name = $('#import-name').value.trim(), description = $('#import-description').value.trim(), triggers = $('#import-triggers').value.trim(), kind = $('#import-kind').value;
    await withBusy(this, async () => {
      let ok = 0; const errors = [];
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        try {
          if (file.size > 5 * 1024 * 1024) throw new Error('超过 5 MiB 上限');
          let wf; try { wf = JSON.parse(await file.text()); } catch { throw new Error('不是合法 JSON'); }
          const single = files.length === 1;
          const res = await api('workflows/import', { method: 'POST', body: { filename: file.name, workflow: wf, ...(single && i === 0 ? { ...(name ? { name } : {}), description, ...(triggers ? { triggers } : {}), ...(kind ? { kind } : {}) } : {}) } });
          state.workflows.push(res.workflow); ok++;
        } catch (error) { errors.push(`${file.name}：${error.message}`); }
      }
      renderWorkflows(); renderWorkflowOptions();
      if (ok) {
        toast(`成功导入 ${ok} 个工作流。${files.length > 1 ? '批量导入时未应用自定义说明/触发词，请逐个编辑。' : '请继续填写或检查用途、触发词、参数开关和技能包。'}`, 'ok', 6500);
        $('#workflow-files').value = ''; $('#import-name').value = ''; $('#import-description').value = ''; $('#import-triggers').value = ''; $('#import-kind').value = '';
      }
      if (errors.length) toast('部分导入失败：' + errors.join('；'), 'error', 9000);
    }, '正在导入…');
  });

  // ------------------------------------------------------------------ modal
  function openModal(title, bodyHtml, footHtml) {
    $('#modal-title').textContent = title; $('#modal-body').innerHTML = bodyHtml; $('#modal-foot').innerHTML = footHtml; $('#modal-root').hidden = false;
  }
  function closeModal() { $('#modal-root').hidden = true; $('#modal-body').innerHTML = ''; $('#modal-foot').innerHTML = ''; }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#modal-root').hidden) closeModal(); });
  document.addEventListener('click', (e) => { if (e.target.closest('[data-modal-close]')) closeModal(); });

  function openMetadataModal(w) {
    openModal('编辑工作流说明', `
      <label class="field"><span class="field-label">名称 <em class="req">必填</em></span><input id="modal-wf-name" type="text" maxlength="100" value="${esc(w.name)}"><small class="field-help">显示在列表并供 Agent 识别的工作流名称，1–100 个字符；建议简短、唯一、能看出风格。</small></label>
      <div class="form-grid two">
        <label class="field"><span class="field-label">产出类型 <em class="range">图片 / 视频</em></span><select id="modal-wf-kind"><option value="image" ${w.kind === 'image' ? 'selected' : ''}>图片</option><option value="video" ${w.kind === 'video' ? 'selected' : ''}>视频</option></select><small class="field-help">选择这个工作流最终产出的是图片还是视频，影响列表分类和交付规则；必须与工作流实际输出一致。</small></label>
        <div class="check-card"><label class="check-field"><input id="modal-wf-enabled" type="checkbox" ${w.enabled ? 'checked' : ''}><span>启用这个工作流</span></label><small class="field-help">勾选后 Agent 才能在对话中选择并调用它；取消勾选会保留文件和技能，但暂时禁止生成，默认启用。</small></div>
      </div>
      <label class="field"><span class="field-label">用途说明 <em class="opt">推荐填写</em></span><textarea id="modal-wf-desc" rows="4" maxlength="4000">${esc(w.description || '')}</textarea><small class="field-help">写给 Agent 看的用途范围，最多 4000 字；说清擅长什么、不适合什么，例如“写实电影感奇幻人物与环境，不适合扁平卡通”。</small></label>
      <label class="field"><span class="field-label">对话触发词 <em class="opt">可选</em></span><textarea id="modal-wf-triggers" rows="3" maxlength="1200">${esc((w.triggers || []).join(', '))}</textarea><small class="field-help">用户提到这些词时，插件会提醒 Agent 优先查阅此工作流；多个词用逗号、顿号或换行分隔，最多 1200 字，尽量用“最终幻想、FF风”这类专属词，太通用容易误触。</small></label>
      <details class="advanced template-editor"><summary>可选提示词模板 <span>不填也能正常使用</span></summary>
        <label class="field"><span class="field-label">正向模板 <em class="opt">可选</em></span><textarea id="modal-wf-promptTemplate" rows="5" maxlength="16000" placeholder="${esc('例如：{{subject}}，电影感构图，{{lighting}}，细腻材质与氛围光影')}">${esc(w.promptTemplate || '')}</textarea><small class="field-help">最多 16000 字符。用双大括号写变量，例如 <code>{{subject}}</code>、<code>{{lighting}}</code>；变量名以英文字母或下划线开头，只含字母数字、下划线、点和连字符。Agent 仅在适合时省略 prompt、改传 template_vars 套用，缺变量会拒绝；留空表示不用模板，不影响自由写提示词。</small></label>
        <label class="field"><span class="field-label">负向模板 <em class="opt">可选</em></span><textarea id="modal-wf-negativeTemplate" rows="3" maxlength="16000" placeholder="可留空；仅在工作流支持可编辑负向提示词时使用" ${w.analysis?.negativeAvailable ? '' : 'disabled'}>${esc(w.negativeTemplate || '')}</textarea><small class="field-help">最多 16000 字符，使用与正向模板相同的变量名和 template_vars。只有未显式传 negative_prompt（包括自动套用模板时）才会渲染这条负向模板；负向节点固定或不存在时不会写入，模板不会改动工作流 JSON。${w.analysis?.negativeAvailable ? '' : ' 当前工作流未识别到可编辑的独立负向入口，因此此框禁用并保持留空；旧版遗留无效负向模板会在下次保存时清除。'}</small></label>
      </details>
      <p class="hint">说明写清楚“擅长什么/不适合什么”比堆很多近义词更有用。工作流原始 JSON 不会被这里修改；参数由卡片里的开关和 Agent 的 overrides 控制。</p>`,
      '<button class="btn ghost" type="button" data-modal-close>取消</button><button class="btn primary" id="modal-wf-save" type="button">保存说明</button>');
    $('#modal-wf-save').addEventListener('click', async function () {
      const name = $('#modal-wf-name').value.trim(); if (!name) return toast('名称不能为空。', 'error');
      const patch = { name, kind: $('#modal-wf-kind').value, enabled: $('#modal-wf-enabled').checked, description: $('#modal-wf-desc').value, triggers: $('#modal-wf-triggers').value, promptTemplate: $('#modal-wf-promptTemplate').value, negativeTemplate: w.analysis?.negativeAvailable ? $('#modal-wf-negativeTemplate').value : '' };
      await withBusy(this, async () => {
        try { const res = await api('workflows/update', { method: 'POST', body: { id: w.id, ...patch } }); replaceWorkflow(res.workflow); closeModal(); toast('工作流说明已保存。', 'ok'); } catch (error) { toast(error.message, 'error', 6500); }
      }, '保存中…');
    });
  }
  async function openSkillModal(w) {
    let content = '';
    if (w.hasSkill) {
      try { const res = await api('workflows/skill_read', { method: 'POST', body: { id: w.id } }); content = res.content || ''; if (res.truncated) toast('技能文件较长，读取可能被截断。', 'error'); }
      catch (error) { return toast(error.message, 'error'); }
    } else {
      content = `# ${w.name}\n\n## 何时使用\n${w.description || '（说明这个工作流适合生成的画面/视频，以及用户说什么时该选它。）'}\n\n## 提示词写法\n- 描述主体的外观、动作、表情与环境。\n- 写清构图、镜头、光线、色彩和材质。\n- 避免堆砌与该工作流风格无关的写法。\n\n## 负面提示词\n（如果这个工作流有可编辑的负面文本，说明应避免什么。）\n\n## 这个工作流的注意点\n（根据你使用它的成功经验持续修改这里。）\n`;
    }
    openModal(`技能编辑 · ${w.name}`, `<label class="field"><span class="field-label">SKILL.md 正文 <em class="req">必填</em></span><textarea id="skill-editor" class="skill-editor" spellcheck="false" maxlength="262144">${esc(content)}</textarea><small class="field-help">教 Agent 为这个工作流写提示词和避开错误的纯文本说明，不能为空，最多 262144 个字符；它不会改变 ComfyUI 工作流本身，只影响 Agent 的写法。</small></label>
      <p class="hint">保存为技能包根目录的 <code>SKILL.md</code>。已有参考文件保留；若想整套替换请用「导入技能文件夹」，支持 .md/.txt/.json/.yaml/.toml/.csv 文本，单个文件 ≤ 256 KiB、最多 64 个、合计 ≤ 1.5 MiB。Agent 读取技能后才能用当前令牌生成。</p>`,
      '<button class="btn ghost" type="button" data-modal-close>取消</button><button class="btn primary" id="modal-skill-save" type="button">保存 SKILL.md</button>');
    $('#modal-skill-save').addEventListener('click', async function () {
      const value = $('#skill-editor').value; if (!value.trim()) return toast('SKILL.md 内容不能为空；要移除请用「删除技能包」。', 'error');
      await withBusy(this, async () => {
        try { const res = await api('workflows/skill_save', { method: 'POST', body: { id: w.id, content: value } }); replaceWorkflow(res.workflow); closeModal(); toast('技能已保存；下一次 Agent 使用会读取新版本。', 'ok'); } catch (error) { toast(error.message, 'error', 6500); }
      }, '保存中…');
    });
  }
  async function uploadSkillFiles(fileList, folder) {
    const id = state.pendingSkillTarget; state.pendingSkillTarget = null;
    if (!id || !fileList?.length) return;
    const allowed = new Set(['md', 'markdown', 'txt', 'json', 'yaml', 'yml', 'toml', 'csv']);
    const files = Array.from(fileList);
    if (files.length > 64) return toast('技能包最多 64 个文本文件。', 'error');
    let paths = files.map((f) => (folder && f.webkitRelativePath ? f.webkitRelativePath : f.name).replace(/\\/g, '/'));
    if (folder) {
      const roots = paths.map((p) => p.includes('/') ? p.split('/')[0] : '');
      if (roots[0] && roots.every((r) => r === roots[0])) paths = paths.map((p) => p.split('/').slice(1).join('/'));
    }
    let total = 0; const payload = [];
    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i], rel = paths[i];
        const ext = (rel.split('.').pop() || '').toLowerCase();
        if (!rel || !allowed.has(ext)) throw new Error(`${rel || file.name}：只接收文本技能文件（${[...allowed].join('/')}）`);
        if (file.size > 256 * 1024) throw new Error(`${rel} 超过单文件 256 KiB 上限`);
        total += file.size; if (total > 1536 * 1024) throw new Error('技能包总大小超过 1.5 MiB 上限');
        const content = await file.text(); if (content.includes('\u0000')) throw new Error(`${rel} 看起来是二进制文件`);
        payload.push({ path: rel, content });
      }
      const res = await api('workflows/skill_import', { method: 'POST', body: { id, files: payload } });
      replaceWorkflow(res.workflow); closeModal(); toast(`已导入技能包（${payload.length} 个文件），替换了旧技能包。`, 'ok', 5500);
    } catch (error) { toast(error.message, 'error', 8000); }
  }
  $('#skill-files-input').addEventListener('change', (e) => uploadSkillFiles(e.target.files, false));
  $('#skill-folder-input').addEventListener('change', (e) => uploadSkillFiles(e.target.files, true));

  // ------------------------------------------------------------------ assets
  function renderWorkflowOptions() {
    const select = $('#asset-workflow-filter'); const current = state.assetWorkflow || '';
    select.innerHTML = '<option value="">全部工作流</option>' + state.workflows.map((w) => `<option value="${esc(w.id)}">${esc(w.name)}${w.enabled ? '' : '（已停用）'}</option>`).join('');
    select.value = state.workflows.some((w) => w.id === current) ? current : ''; state.assetWorkflow = select.value;
  }
  async function loadAssets(append = false) {
    try {
      const q = new URLSearchParams({ limit: String(state.assetLimit), offset: String(append ? state.assets.length : 0), kind: state.assetKind });
      if (state.assetWorkflow) q.set('workflow_id', state.assetWorkflow);
      const res = await api('assets?' + q.toString());
      state.assets = append ? state.assets.concat(res.items || []) : (res.items || []); state.assetTotal = res.total || 0; renderAssets();
    } catch (error) { toast(error.message, 'error'); }
  }
  function renderAssets() {
    $('#asset-count').textContent = `${state.assetTotal} 个资产`;
    const grid = $('#asset-grid');
    if (!state.assets.length) {
      grid.innerHTML = '<div class="empty-card" style="grid-column:1/-1">这里还没有资产。让 Agent 用 Comfy 工坊生成图片或视频后，成品会自动出现在这里。只统计本插件生成的文件。</div>';
      $('#asset-load-more').hidden = true; return;
    }
    grid.innerHTML = state.assets.map((a) => {
      const url = esc(a.url), dl = esc(a.downloadUrl), name = esc(a.fileName), kindLabel = ({ image: '图片', video: '视频', audio: '音频', other: '文件' })[a.kind] || a.kind;
      const media = a.kind === 'image' ? `<a href="${url}" target="_blank" rel="noopener noreferrer" title="打开原图"><img loading="lazy" src="${url}" alt="${name}"></a>`
        : a.kind === 'video' ? `<video controls preload="metadata" src="${url}" title="${name}"></video>`
        : a.kind === 'audio' ? `<audio controls preload="metadata" src="${url}" title="${name}"></audio>` : '<span class="file-glyph">▧</span>';
      const applied = Object.entries(a.applied || {}).filter(([k, v]) => !['prompt', 'negative_prompt'].includes(k) && (typeof v === 'number' || typeof v === 'string')).map(([k, v]) => `<span>${esc(k)}: ${esc(v)}</span>`).join('');
      return `<article class="asset-card" data-asset-id="${esc(a.id)}">
        <div class="asset-media"><span class="badge asset-kind-tag ${a.kind === 'video' ? 'violet' : a.kind === 'image' ? 'cyan' : ''}">${esc(kindLabel)}</span>${media}</div>
        <div class="asset-info">
          <div class="asset-title">${esc(a.workflowName || '未知工作流')}</div>
          <div class="asset-meta"><span>${esc(a.fileName || '')}</span><span>${formatBytes(a.size)}</span><span>${formatTime(a.createdAt)}</span></div>
          ${a.prompt ? `<div class="asset-prompt" title="${esc(a.prompt)}">${esc(a.prompt)}</div>` : ''}
          ${applied ? `<div class="asset-applied">${applied}</div>` : ''}
          <div class="asset-actions"><a class="btn small primary" href="${dl}">下载文件</a><a class="btn small ghost" href="${url}" target="_blank" rel="noopener noreferrer">新窗口打开</a><button class="btn small danger" data-asset-delete type="button">删除</button></div>
        </div>
      </article>`;
    }).join('');
    $('#asset-load-more').hidden = state.assets.length >= state.assetTotal;
  }
  $('#asset-kind-filter').addEventListener('change', (e) => { state.assetKind = e.target.value; loadAssets(); });
  $('#asset-workflow-filter').addEventListener('change', (e) => { state.assetWorkflow = e.target.value; loadAssets(); });
  $('#refresh-assets').addEventListener('click', () => loadAssets());
  $('#asset-load-more').addEventListener('click', () => loadAssets(true));
  $('#asset-grid').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-asset-delete]'); if (!button) return;
    const card = button.closest('[data-asset-id]'); const id = card?.dataset.assetId; if (!id) return;
    if (!confirm('删除这个资产？\n会同时删除 Comfy 工坊本地保存的文件副本；ComfyUI 自己 output 目录里的原文件不受影响。')) return;
    await withBusy(button, async () => {
      try { await api('assets/delete', { method: 'POST', body: { id } }); state.assets = state.assets.filter((a) => a.id !== id); state.assetTotal = Math.max(0, state.assetTotal - 1); renderAssets(); toast('已从工坊资产库删除。', 'ok'); } catch (error) { toast(error.message, 'error'); }
    }, '删除中…');
  });

  // ------------------------------------------------------------------ stats & ledger
  async function loadStats(queryOverride) {
    if (state.statsBusy) return;
    state.statsBusy = true;
    try {
      const query = (queryOverride === undefined ? $('#stats-query')?.value || '' : queryOverride).trim();
      const q = new URLSearchParams({ limit: '30' });
      if (query) q.set('query', query);
      state.stats = await api('stats?' + q.toString());
      renderStats();
      if (state.activeTab === 'overview' && state.status) renderOverview();
    } catch (error) {
      $('#stats-content').innerHTML = `<div class="empty-card">任务账本读取失败：${esc(error.message)}</div>`;
      toast(error.message, 'error', 6500);
    } finally { state.statsBusy = false; }
  }
  function renderStats() {
    const s = state.stats; const box = $('#stats-content'); if (!s || !box) return;
    const cards = `<div class="stat-grid">
      <div class="metric-card"><span class="metric-icon cyan">Σ</span><div><small>任务总数</small><strong>${esc(s.totalTasks)}</strong><p>${esc(s.counts.active)} 个活动 · ${esc(s.counts.succeeded)} 成功 · ${esc(s.counts.failed)} 失败 · ${esc(s.counts.cancelled)} 取消</p></div></div>
      <div class="metric-card"><span class="metric-icon green">✓</span><div><small>成功率</small><strong>${rateText(s.successRate)}</strong><p>成功 /（成功 + 失败），不含取消和进行中</p></div></div>
      <div class="metric-card"><span class="metric-icon violet">◷</span><div><small>平均墙钟耗时</small><strong>${s.averageDurationMs == null ? '—' : esc(formatMs(s.averageDurationMs))}</strong><p>从提交到结束，包含排队与下载</p></div></div>
      <div class="metric-card"><span class="metric-icon gold">✦</span><div><small>常用成功种子</small><strong>${s.topSeeds?.length ? esc(s.topSeeds[0].seed) : '—'}</strong><p>${s.topSeeds?.length ? '成功任务中出现 ' + esc(s.topSeeds[0].count) + ' 次' : '暂无成功的固定种子'}</p></div></div>
    </div>`;
    const workflowRows = (s.byWorkflow || []).map((w) => `<tr><td><b>${esc(w.workflowName)}</b><small class="mono">${esc(w.workflowId)}</small></td><td>${esc(w.total)}</td><td class="good-text">${esc(w.succeeded)}</td><td class="bad-text">${esc(w.failed)}</td><td>${esc(w.cancelled)}</td><td>${rateText(w.successRate)}</td><td>${w.averageDurationMs == null ? '—' : esc(formatMs(w.averageDurationMs))}</td></tr>`).join('');
    const seeds = (s.topSeeds || []).length ? s.topSeeds.map((x) => `<span class="seed-chip"><b>${esc(x.seed)}</b><small>${esc(x.count)} 次</small></span>`).join('') : '<span class="faint">还没有成功任务的种子统计。</span>';
    const ledger = s.ledger || { items: [] };
    const rows = ledger.items.map((t) => {
      const cls = t.status === 'succeeded' ? 'green' : t.status === 'failed' || t.status === 'cancelled' ? 'red' : 'gold';
      const params = Object.entries(t.applied || {}).filter(([k, v]) => !['prompt', 'negative_prompt'].includes(k) && ['number', 'string'].includes(typeof v)).map(([k, v]) => `<span>${esc(k)}: ${esc(v)}</span>`).join('');
      return `<article class="ledger-item">
        <div class="ledger-item-head"><div><span class="badge ${cls}">${esc(STATUS_LABEL[t.status] || t.status)}</span><b>${esc(t.workflowName || '未知工作流')}</b><small>${formatTime(t.createdAt)}</small></div><div class="ledger-meta"><span>${formatMs(t.durationMs)}</span><span>${esc(t.assetCount)} 个资产</span><span class="mono">${esc(t.taskId)}</span></div></div>
        ${t.prompt ? `<div class="ledger-prompt"><span>正向提示词</span><p>${esc(t.prompt)}</p></div>` : ''}
        ${t.negativePrompt ? `<div class="ledger-prompt negative"><span>负向提示词</span><p>${esc(t.negativePrompt)}</p></div>` : ''}
        ${params ? `<div class="ledger-params">${params}</div>` : ''}
      </article>`;
    }).join('');
    box.innerHTML = `${cards}
      <div class="stats-columns">
        <div class="card stats-table-card"><div class="card-subhead"><div><div class="eyebrow">BY WORKFLOW</div><h3>工作流表现</h3></div><span class="count-badge">${esc((s.byWorkflow || []).length)} 个</span></div>
          ${workflowRows ? `<div class="table-scroll"><table class="data-table"><thead><tr><th>工作流</th><th>任务</th><th>成功</th><th>失败</th><th>取消</th><th>成功率</th><th>平均耗时</th></tr></thead><tbody>${workflowRows}</tbody></table></div>` : '<div class="empty-inline">还没有任务统计。用 Comfy 工坊生成后，这里会自动汇总。</div>'}
        </div>
        <div class="card seeds-card"><div class="eyebrow">REUSABLE SEEDS</div><h3>常用成功种子</h3><p class="muted small-text">成功任务实际写入的种子；想复现某次风格时可从这里查询。</p><div class="seed-list">${seeds}</div>
          <p class="hint">统计口径：${esc(s.durationDefinition || '')} 清理/归档后的旧任务不参与统计。</p></div>
      </div>
      <div class="card ledger-card"><div class="card-subhead"><div><div class="eyebrow">LOCAL PROMPT LEDGER</div><h3>${ledger.query ? `账本搜索结果 · “${esc(ledger.query)}”` : '最近任务与提示词账本'}</h3></div><span class="count-badge">${esc(ledger.items.length)} 条</span></div>
        <p class="muted small-text">${esc(ledger.note || '')} 这里展示的是本机完整记录，只在你当前打开的控制台页面中可见；模型工具不会收到这些提示词正文。</p>
        <div class="ledger-list">${rows || `<div class="empty-inline">${ledger.query ? '没有匹配的提示词、负向词、任务号或工作流记录。' : '还没有任务记录。'}</div>`}</div>
      </div>`;
  }
  $('#refresh-stats').addEventListener('click', () => loadStats());
  $('#stats-search').addEventListener('click', () => loadStats());
  $('#stats-reset').addEventListener('click', () => { $('#stats-query').value = ''; loadStats(''); });
  $('#stats-query').addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); loadStats(); } });

  // ------------------------------------------------------------------ settings
  function syncVramFields() {
    const enabled = Boolean($('#cfg-vramGuard')?.checked);
    for (const id of ['cfg-vramGuardMode', 'cfg-vramRequiredMiB', 'cfg-vramDeviceIndex']) {
      const input = $('#' + id); if (!input) continue;
      input.disabled = !enabled;
      input.closest('.field')?.classList.toggle('is-disabled', !enabled);
    }
  }
  const SETTING_FIELDS = {
    text: { 'cfg-baseUrl': ['connection', 'baseUrl'], 'cfg-rootDir': ['local', 'rootDir'], 'cfg-launcherPath': ['local', 'launcherPath'], 'cfg-extraArgs': ['local', 'extraArgs'] },
    bool: { 'cfg-autoStart': ['automation', 'autoStart'], 'cfg-autoStop': ['automation', 'autoStop'], 'cfg-shutdownAdopted': ['automation', 'shutdownAdopted'], 'cfg-wakeOnComplete': ['automation', 'wakeOnComplete'], 'cfg-vramGuard': ['automation', 'vramGuard'] },
    number: { 'cfg-idleMinutes': ['automation', 'idleMinutes'], 'cfg-vramRequiredMiB': ['automation', 'vramRequiredMiB'], 'cfg-vramDeviceIndex': ['automation', 'vramDeviceIndex'], 'cfg-startSeconds': ['timeouts', 'startSeconds'], 'cfg-defaultWaitSeconds': ['timeouts', 'defaultWaitSeconds'], 'cfg-maxWaitSeconds': ['timeouts', 'maxWaitSeconds'], 'cfg-requestMs': ['timeouts', 'requestMs'], 'cfg-pollMs': ['timeouts', 'pollMs'], 'cfg-maxBatch': ['generation', 'maxBatch'], 'cfg-maxAssetMiB': ['generation', 'maxAssetMiB'], 'cfg-maxPromptChars': ['generation', 'maxPromptChars'], 'cfg-maxReadChars': ['skills', 'maxReadChars'], 'cfg-retentionDays': ['storage', 'retentionDays'], 'cfg-keepLatest': ['storage', 'keepLatest'] },
  };
  function fillSettings() {
    const c = state.config; if (!c) return;
    for (const [id, [section, key]] of Object.entries(SETTING_FIELDS.text)) $('#' + id).value = c[section][key] ?? '';
    for (const [id, [section, key]] of Object.entries(SETTING_FIELDS.bool)) $('#' + id).checked = Boolean(c[section][key]);
    for (const [id, [section, key]] of Object.entries(SETTING_FIELDS.number)) $('#' + id).value = c[section][key];
    $('#cfg-launchMode').value = c.local.launchMode || 'auto';
    $('#cfg-vramGuardMode').value = c.automation.vramGuardMode || 'warn';
    syncVramFields();
    $('#cfg-cleanupMode').value = c.storage?.cleanupMode || 'manual';
    $('#cfg-cleanupAction').value = c.storage?.cleanupAction || 'archive';
    state.settingsDirty = false;
    if (state.maintenance) renderMaintenance();
    $('#cfg-apiKey').value = ''; $('#cfg-apiKey').placeholder = c.connection.apiKeyConfigured ? '已保存（留空保持不变，输入新值可替换）' : '未设置';
    $('#cfg-clearApiKey').checked = false; $('#cfg-clearApiKey').disabled = !c.connection.apiKeyConfigured;
    $('#version').textContent = state.version ? 'v' + state.version : '';
  }
  function renderPreflight() {
    const box = $('#preflight-result'); const p = state.preflight;
    if (!box) return;
    if (!p) { box.hidden = true; box.innerHTML = ''; return; }
    let actions = '';
    if (p.supported && !p.currentlySilent) {
      actions = '<button type="button" class="btn primary small" data-preflight-mode="auto">启用静默启动（自动）</button>';
    } else if (!p.supported && p.fallback) {
      actions = p.currentMode === p.fallback.mode
        ? `<span class="preflight-current">当前已选择${esc(p.currentModeLabel)}，下次启动生效。</span>`
        : `<button type="button" class="btn small" data-preflight-mode="${esc(p.fallback.mode)}">改用${esc(p.fallback.label)}</button><span class="preflight-current">点按钮保存；也可以在上方“启动方式”里手动选择。</span>`;
    } else if (p.currentlySilent) {
      actions = `<span class="preflight-current">当前启动方式：${esc(p.currentModeLabel)}。</span>`;
    }
    const checks = (p.checks || []).map((c) => {
      const cls = c.ok === true ? 'pass' : c.ok === false ? 'fail' : 'optional';
      return `<span class="preflight-check ${cls}">${c.ok === true ? '✓' : c.ok === false ? '!' : '·'} ${esc(c.label)}</span>`;
    }).join('');
    box.className = 'preflight-result ' + (p.supported ? 'supported' : 'unsupported');
    box.hidden = false;
    box.innerHTML = `<div class="preflight-title"><span class="badge ${p.supported ? 'green' : 'gold'}">${p.supported ? '支持静默启动' : '不支持静默启动'}</span><b>${esc(p.summary)}</b></div>`
      + `<p class="preflight-hint-line">${esc(p.hint)}</p><div class="preflight-checks">${checks}</div>`
      + (actions ? `<div class="preflight-actions">${actions}</div>` : '');
  }
  async function runPreflight(announce = true) {
    const button = $('#run-preflight');
    await withBusy(button, async () => {
      try {
        const res = await api('runtime/preflight', { method: 'POST', body: {} });
        state.preflight = res.preflight; renderPreflight();
        if (announce) toast(res.preflight.supported ? '检测完成：本机支持静默启动。' : '检测完成：本机不支持静默启动，请看下方提示。', res.preflight.supported ? 'ok' : '', 6500);
      } catch (error) {
        state.preflight = null; renderPreflight(); toast(error.message, 'error', 7500);
      }
    }, '检测中…');
  }
  async function applyLaunchMode(mode, button) {
    if (!['auto', 'python-console', 'executable'].includes(mode)) return;
    await withBusy(button, async () => {
      try {
        const res = await api('config', { method: 'POST', body: { action: 'save', patch: { local: { launchMode: mode } } } });
        state.config = res.config; fillSettings();
        toast('启动方式已更新，下次启动生效。', 'ok');
        await runPreflight(false);
      } catch (error) { toast(error.message, 'error', 7500); }
    }, '应用中…');
  }
  async function loadConfig() {
    try { const res = await api('config'); state.version = res.version || ''; state.config = res.config; state.preflight = null; fillSettings(); renderPreflight(); await refreshMaintenance(); }
    catch (error) { toast(error.message, 'error'); }
  }
  function renderMaintenance() {
    const m = state.maintenance, box = $('#cleanup-preview'), button = $('#run-cleanup');
    if (!m || !box) return;
    const archive = m.action === 'archive';
    const dirty = Boolean(state.settingsDirty);
    button.disabled = dirty;
    button.textContent = dirty ? '请先保存上方策略' : archive ? '移入归档（不释放磁盘）' : '永久彻底删除（释放磁盘）';
    button.classList.toggle('danger', !archive);
    const audit = m.audit || {};
    const auditIssues = Number(audit.orphanAssetRecords || 0) + Number(audit.missingAssetFiles || 0) + Number(audit.orphanDiskFiles || 0);
    box.innerHTML = `<div><span class="badge ${m.eligibleTasks ? 'gold' : 'green'}">${m.eligibleTasks ? '有待整理记录' : '当前没有可清理项'}</span><b>符合策略的已结束任务 ${esc(m.eligibleTasks)} 条</b><span>${esc(m.eligibleAssets)} 个本地资产 · ${esc(formatBytes(m.eligibleBytes))}</span></div>
      <small>${dirty ? '<b>设置表单有未保存修改：清理按钮已锁定，请先保存或放弃改动，防止误按旧策略执行。</b> ' : ''}已保存动作：${archive ? '移入 data/archive，可恢复，但本地总占用不减少（不释放磁盘）' : '仅留 JSON 审计清单，永久删除媒体并释放其本地占用，不可恢复'}。上次清理：${m.lastCleanupAt ? formatTime(m.lastCleanupAt) : '尚未执行'}${m.mode === 'auto' ? `；自动上次检查：${m.lastAutoCleanupAt ? formatTime(m.lastAutoCleanupAt) : '尚未建立基线'}` : ''}。</small>
      <small>存储体检（只读不修复）：${auditIssues ? `<b>孤立资产记录 ${esc(audit.orphanAssetRecords)}、索引指向但文件缺失 ${esc(audit.missingAssetFiles)}、磁盘未入索引文件 ${esc(audit.orphanDiskFiles)}</b>` : '未发现孤立记录或缺失文件'}（核对 ${esc(audit.auditedAssets || 0)} 条资产记录 / ${esc(audit.auditedDiskFiles || 0)} 个文件${audit.truncated ? '，已达审计上限' : ''}）。</small>`;
    box.dataset.action = m.action;
  }
  async function refreshMaintenance() {
    try { state.maintenance = await api('maintenance'); renderMaintenance(); }
    catch (error) { const box = $('#cleanup-preview'); if (box) box.textContent = '清理预览读取失败：' + error.message; }
  }
  $('#run-cleanup').addEventListener('click', async function () {
    const m = state.maintenance;
    if (!m) return toast('尚未读取到清理策略，请稍后再试。', 'error');
    if (!m.eligibleTasks && !m.eligibleAssets) return toast('目前没有同时超出保留天数和最近保留数量的已结束任务。', '', 5000);
    const archive = m.action === 'archive';
    const warning = archive
      ? `按已保存策略：把 ${m.eligibleTasks} 条任务、${m.eligibleAssets} 个资产（${formatBytes(m.eligibleBytes)}）移入本机归档？\n\n会先复制清单和媒体到 data/archive，再移除活动索引和原路径；归档仍占磁盘，所以不释放本地总空间，但可人工恢复。图库、已发到 QQ 的内容和 ComfyUI output 原文件不受影响。`
      : `按已保存策略：永久彻底删除 ${m.eligibleTasks} 条任务、${m.eligibleAssets} 个资产（${formatBytes(m.eligibleBytes)}）的本地媒体？\n\n此动作不可恢复：只保留小型 JSON 清单，媒体永久删除并释放其本地占用。图库已收藏副本和 ComfyUI output 原文件不受影响。`;
    if (!confirm(warning)) return;
    await withBusy(this, async () => {
      const output = $('#cleanup-result'); output.hidden = true;
      try {
        const res = await api('maintenance/cleanup', { method: 'POST', body: {} });
        output.hidden = false; output.className = 'maintenance-result ' + (res.archiveId ? 'ok' : 'neutral');
        output.textContent = res.archiveId ? `清理完成：移除 ${res.removedTasks} 条任务、${res.removedAssets} 个资产；${res.action === 'archive' ? `已移入归档 ${formatBytes(res.archivedBytes)}，本地总占用不减少，清单位于 data/${res.manifestPath}` : `已永久删除约 ${formatBytes(res.removedActiveBytes)} 媒体，仅保留 JSON 审计清单`}。` : res.message || '没有需要清理的记录。';
        toast(res.archiveId ? '归档清理完成。' : '没有可清理的记录。', 'ok', 6500);
        await Promise.all([refreshMaintenance(), loadAssets(), loadStats()]);
        state.maintenance = await api('maintenance'); renderMaintenance();
        if (state.activeTab === 'overview') renderOverview();
      } catch (error) { output.hidden = false; output.className = 'maintenance-result error'; output.textContent = '清理失败，活动索引可能尚未改动：' + error.message; toast(error.message, 'error', 8000); }
    }, '正在归档清理…');
  });
  function markSettingsDirty() {
    if (state.settingsDirty) return;
    state.settingsDirty = true;
    renderMaintenance();
  }
  $('#settings-form').addEventListener('input', markSettingsDirty);
  $('#settings-form').addEventListener('change', markSettingsDirty);
  $('#settings-form').addEventListener('submit', async (e) => {
    e.preventDefault(); const form = e.currentTarget;
    if (!form.reportValidity()) return;
    const patch = { connection: {}, automation: {}, local: {}, timeouts: {}, generation: {}, skills: {}, storage: {} };
    for (const [id, [section, key]] of Object.entries(SETTING_FIELDS.text)) patch[section][key] = $('#' + id).value;
    for (const [id, [section, key]] of Object.entries(SETTING_FIELDS.bool)) patch[section][key] = $('#' + id).checked;
    for (const [id, [section, key]] of Object.entries(SETTING_FIELDS.number)) patch[section][key] = Number($('#' + id).value);
    patch.local.launchMode = $('#cfg-launchMode').value;
    patch.automation.vramGuardMode = $('#cfg-vramGuardMode').value;
    patch.storage.cleanupMode = $('#cfg-cleanupMode').value;
    patch.storage.cleanupAction = $('#cfg-cleanupAction').value;
    const newKey = $('#cfg-apiKey').value; if (newKey) patch.connection.apiKey = newKey;
    if ($('#cfg-clearApiKey').checked) patch.clearApiKey = true;
    if (state.status?.owned && state.config?.connection?.baseUrl !== patch.connection.baseUrl) {
      if (!confirm('当前有由插件启动的 ComfyUI。修改连接地址前会先尝试停止它。\n继续保存吗？')) return;
    }
    const button = $('#save-settings'); const output = $('#settings-result');
    await withBusy(button, async () => {
      try {
        const res = await api('config', { method: 'POST', body: { action: 'save', patch } });
        state.config = res.config; state.preflight = null; fillSettings(); renderPreflight(); await refreshMaintenance(); output.textContent = '已保存 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false }); toast('设置已保存。', 'ok');
        await refreshStatus();
      } catch (error) { output.textContent = '保存失败'; toast(error.message, 'error', 7500); }
    }, '保存中…');
  });
  $('#reload-settings').addEventListener('click', async () => { await loadConfig(); toast('已重新读取已保存的设置。'); });
  $('#run-preflight').addEventListener('click', () => runPreflight(true));
  $('#cfg-vramGuard').addEventListener('change', syncVramFields);
  $('#preflight-result').addEventListener('click', (e) => { const button = e.target.closest('[data-preflight-mode]'); if (button) applyLaunchMode(button.dataset.preflightMode, button); });

  // ------------------------------------------------------------------ boot
  async function boot() {
    await loadConfig();
    renderGlobalStatus();
    await Promise.all([refreshStatus(), loadWorkflows(), loadStats('')]);
    renderOverview();
    loadAssets(); // warm up count; cheap local read
  }
  boot();
  setInterval(() => { if (!document.hidden && !state.statusBusy) refreshStatus(); }, 8000);
})();
