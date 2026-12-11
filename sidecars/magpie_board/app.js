(function () {
  const apiFetch = (url, opts) =>
    window.sidecar && typeof window.sidecar.fetch === 'function'
      ? window.sidecar.fetch(url, opts)
      : window.fetch(url, opts);

  const state = {
    gateway: '',
    hello: null,
    gatewayError: null,
    models: [],
    quotas: [],
    presets: { default_model: '', default_reasoning_effort: '', roles: {} },
    swarms: [],
    selectedSwarmId: '',
    swarmStatus: null,
    boardPosts: [],
    activeTab: 'presets',
    workspaceUris: [],
    pollTimer: null,
  };

  const els = {
    gwBadge: document.getElementById('gw-badge'),
    gwAlert: document.getElementById('gw-alert'),
    btnRefresh: document.getElementById('btn-refresh'),
    toast: document.getElementById('toast'),
    tabs: Array.from(document.querySelectorAll('.tab')),
    panels: {
      presets: document.getElementById('panel-presets'),
      swarm: document.getElementById('panel-swarm'),
      board: document.getElementById('panel-board'),
    },
    tabCountWorkers: document.getElementById('tab-count-workers'),
    tabCountBoard: document.getElementById('tab-count-board'),
    defaultModel: document.getElementById('default-model'),
    defaultEffort: document.getElementById('default-effort'),
    rolesList: document.getElementById('roles-list'),
    btnAddRole: document.getElementById('btn-add-role'),
    newRoleRow: document.getElementById('new-role-row'),
    newRoleName: document.getElementById('new-role-name'),
    btnConfirmRole: document.getElementById('btn-confirm-role'),
    btnCancelRole: document.getElementById('btn-cancel-role'),
    btnSavePresets: document.getElementById('btn-save-presets'),
    btnSendToChat: document.getElementById('btn-send-to-chat'),
    quotasList: document.getElementById('quotas-list'),
    quotaSubtitle: document.getElementById('quota-subtitle'),
    swarmSelect: document.getElementById('swarm-select'),
    btnToggleNewSwarm: document.getElementById('btn-toggle-new-swarm'),
    newSwarmForm: document.getElementById('new-swarm-form'),
    newSwarmTitle: document.getElementById('new-swarm-title'),
    newSwarmCwd: document.getElementById('new-swarm-cwd'),
    btnCreateSwarm: document.getElementById('btn-create-swarm'),
    btnCancelSwarm: document.getElementById('btn-cancel-swarm'),
    roleChips: document.getElementById('role-chips'),
    addWorkerName: document.getElementById('add-worker-name'),
    addWorkerRole: document.getElementById('add-worker-role'),
    addWorkerModel: document.getElementById('add-worker-model'),
    addWorkerEffort: document.getElementById('add-worker-effort'),
    addWorkerMode: document.getElementById('add-worker-mode'),
    addWorkerWorkspace: document.getElementById('add-worker-workspace'),
    addWorkerBrief: document.getElementById('add-worker-brief'),
    btnAddWorker: document.getElementById('btn-add-worker'),
    workersList: document.getElementById('workers-list'),
    boardTitle: document.getElementById('board-title'),
    boardSub: document.getElementById('board-sub'),
    boardFeed: document.getElementById('board-feed'),
    boardInput: document.getElementById('board-input'),
    btnPostBoard: document.getElementById('btn-post-board'),
  };

  let toastTimer = null;
  function showToast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 2600);
  }

  async function apiJson(url, opts = {}) {
    const res = await apiFetch(url, {
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      ...opts,
    });
    const text = await res.text();
    let data = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { error: text };
      }
    }
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  function findQuotaSummary(providerId) {
    if (!providerId) return '';
    const q = state.quotas.find((item) => String(item.provider || '').toLowerCase() === String(providerId).toLowerCase());
    if (!q) return '';
    if (q.error) return '不可用';
    if (q.balance) return q.balance;
    if (Array.isArray(q.windows) && q.windows.length > 0) {
      const active = q.windows.find((w) => typeof w.remaining === 'number' && !w.aside) || q.windows[0];
      if (typeof active.remaining === 'number') {
        return `余 ${Math.round(active.remaining)}%`;
      }
      if (active.display) return active.display;
    }
    return '';
  }

  function modelProviderKey(model) {
    const id = String(model.id || '');
    if (model.native || id.startsWith('antigravity/')) return 'antigravity';
    if (id.startsWith('auto/') || id.startsWith('group/')) return 'routing';
    const slash = id.indexOf('/');
    return slash > 0 ? id.slice(0, slash) : (model.owned_by || 'other');
  }

  function populateModelSelect(selectEl, selectedValue, { allowEmpty = true, emptyLabel = '— 未选择（使用默认）—' } = {}) {
    selectEl.innerHTML = '';
    if (allowEmpty) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = emptyLabel;
      selectEl.appendChild(opt);
    }

    const groups = new Map();
    for (const m of state.models) {
      const key = modelProviderKey(m);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(m);
    }

    const sortedKeys = Array.from(groups.keys()).sort((a, b) => {
      if (a === 'antigravity') return -1;
      if (b === 'antigravity') return 1;
      if (a === 'routing') return -1;
      if (b === 'routing') return 1;
      return a.localeCompare(b);
    });

    for (const key of sortedKeys) {
      const og = document.createElement('optgroup');
      if (key === 'antigravity') {
        og.label = 'Antigravity 原生 Gemini（内置额度）';
      } else {
        const quotaHint = key === 'routing' ? '自动路由与回退' : findQuotaSummary(key);
        og.label = quotaHint ? `${key} (${quotaHint})` : key;
      }
      for (const m of groups.get(key)) {
        const opt = document.createElement('option');
        opt.value = m.id;
        if (key === 'antigravity') {
          opt.textContent = `${m.id} — ${m.display_name}`;
        } else {
          const ownedQuota = m.owned_by ? findQuotaSummary(m.owned_by) : '';
          const suffix = ownedQuota ? ` · ${ownedQuota}` : '';
          opt.textContent = `${m.id} — ${m.display_name}${suffix}`;
        }
        og.appendChild(opt);
      }
      selectEl.appendChild(og);
    }

    if (selectedValue && !state.models.some((m) => m.id === selectedValue)) {
      const custom = document.createElement('option');
      custom.value = selectedValue;
      custom.textContent = `${selectedValue} (不在当前列表)`;
      selectEl.appendChild(custom);
    }
    selectEl.value = selectedValue || '';
  }

  function populateEffortSelect(selectEl, modelId, selectedEffort) {
    const model = state.models.find((m) => m.id === modelId);
    const levels = Array.isArray(model?.reasoning_levels) && model.reasoning_levels.length > 0
      ? model.reasoning_levels
      : ['low', 'medium', 'high', 'xhigh', 'max'];

    selectEl.innerHTML = '';
    const emptyOpt = document.createElement('option');
    emptyOpt.value = '';
    emptyOpt.textContent = '默认';
    selectEl.appendChild(emptyOpt);

    for (const lvl of levels) {
      const opt = document.createElement('option');
      opt.value = lvl;
      opt.textContent = lvl;
      selectEl.appendChild(opt);
    }
    if (selectedEffort && !levels.includes(selectedEffort)) {
      const extra = document.createElement('option');
      extra.value = selectedEffort;
      extra.textContent = selectedEffort;
      selectEl.appendChild(extra);
    }
    selectEl.value = selectedEffort || '';
  }

  function renderHeader() {
    const nativeCount = state.models.filter((m) => m.native || String(m.id || '').startsWith('antigravity/')).length;
    const magpieCount = state.models.length - nativeCount;
    if (state.gatewayError) {
      els.gwBadge.textContent = `网关离线 · ${nativeCount} 原生模型可用`;
      els.gwBadge.className = 'badge badge-warn';
      els.gwAlert.textContent = `无法连接本机 Magpie 网关 (${state.gateway}): ${state.gatewayError}（仍可使用 antigravity/* 原生 Gemini）`;
      els.gwAlert.classList.remove('hidden');
    } else {
      const ver = state.hello?.version ? `v${state.hello.version}` : '在线';
      els.gwBadge.textContent = `Magpie ${ver} · ${magpieCount}+${nativeCount} 模型`;
      els.gwBadge.className = 'badge badge-ok';
      els.gwAlert.classList.add('hidden');
    }
  }

  function renderPresetsTab() {
    populateModelSelect(els.defaultModel, state.presets.default_model, {
      allowEmpty: true,
      emptyLabel: '— 请选择默认 Magpie 模型 —',
    });
    populateEffortSelect(els.defaultEffort, state.presets.default_model, state.presets.default_reasoning_effort);

    els.defaultModel.onchange = () => {
      state.presets.default_model = els.defaultModel.value;
      populateEffortSelect(els.defaultEffort, state.presets.default_model, state.presets.default_reasoning_effort);
      state.presets.default_reasoning_effort = els.defaultEffort.value;
    };
    els.defaultEffort.onchange = () => {
      state.presets.default_reasoning_effort = els.defaultEffort.value;
    };

    els.rolesList.innerHTML = '';
    const roleNames = Object.keys(state.presets.roles || {});
    if (roleNames.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = '暂无角色预设，点击右上角「+ 新增角色」创建。';
      els.rolesList.appendChild(empty);
    }

    for (const roleName of roleNames) {
      const entry = state.presets.roles[roleName];
      const card = document.createElement('div');
      card.className = 'role-card';

      const head = document.createElement('div');
      head.className = 'role-card-head';
      const title = document.createElement('span');
      title.className = 'role-name';
      title.textContent = `@${roleName}`;
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-danger btn-sm';
      delBtn.textContent = '删除';
      delBtn.onclick = () => {
        delete state.presets.roles[roleName];
        renderPresetsTab();
        renderRoleChips();
      };
      head.append(title, delBtn);

      const row1 = document.createElement('div');
      row1.className = 'grid-2';

      const modelField = document.createElement('label');
      modelField.className = 'field';
      const modelLabel = document.createElement('span');
      modelLabel.className = 'field-label';
      modelLabel.textContent = '指定模型';
      const modelSelect = document.createElement('select');
      modelSelect.className = 'select';
      populateModelSelect(modelSelect, entry.model, { allowEmpty: true, emptyLabel: '— 跟随默认模型 —' });
      modelField.append(modelLabel, modelSelect);

      const effortField = document.createElement('label');
      effortField.className = 'field';
      const effortLabel = document.createElement('span');
      effortLabel.className = 'field-label';
      effortLabel.textContent = '推理强度';
      const effortSelect = document.createElement('select');
      effortSelect.className = 'select';
      populateEffortSelect(effortSelect, entry.model || state.presets.default_model, entry.reasoning_effort);
      effortField.append(effortLabel, effortSelect);

      modelSelect.onchange = () => {
        entry.model = modelSelect.value;
        populateEffortSelect(effortSelect, entry.model || state.presets.default_model, entry.reasoning_effort);
        entry.reasoning_effort = effortSelect.value;
      };
      effortSelect.onchange = () => {
        entry.reasoning_effort = effortSelect.value;
      };
      row1.append(modelField, effortField);

      const row2 = document.createElement('div');
      row2.className = 'grid-2';

      const modeField = document.createElement('label');
      modeField.className = 'field';
      const modeLabel = document.createElement('span');
      modeLabel.className = 'field-label';
      modeLabel.textContent = '权限模式';
      const modeSelect = document.createElement('select');
      modeSelect.className = 'select';
      [
        ['readonly', 'readonly（只读）'],
        ['readwrite', 'readwrite（可读写）'],
      ].forEach(([val, label]) => {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = label;
        modeSelect.appendChild(opt);
      });
      modeSelect.value = entry.mode || 'readonly';
      modeSelect.onchange = () => {
        entry.mode = modeSelect.value;
      };
      modeField.append(modeLabel, modeSelect);

      const wsField = document.createElement('label');
      wsField.className = 'field';
      const wsLabel = document.createElement('span');
      wsLabel.className = 'field-label';
      wsLabel.textContent = '工作区隔离';
      const wsSelect = document.createElement('select');
      wsSelect.className = 'select';
      [
        ['inherit', 'inherit（共享）'],
        ['worktree', 'worktree（独立分支）'],
      ].forEach(([val, label]) => {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = label;
        wsSelect.appendChild(opt);
      });
      wsSelect.value = entry.workspace || 'inherit';
      wsSelect.onchange = () => {
        entry.workspace = wsSelect.value;
      };
      wsField.append(wsLabel, wsSelect);

      row2.append(modeField, wsField);
      card.append(head, row1, row2);
      els.rolesList.appendChild(card);
    }

    renderQuotas();
  }

  function renderQuotas() {
    els.quotasList.innerHTML = '';
    if (state.quotas.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = '暂无渠道配额数据';
      els.quotasList.appendChild(empty);
      return;
    }

    for (const q of state.quotas) {
      const item = document.createElement('div');
      item.className = 'quota-item';

      const top = document.createElement('div');
      top.className = 'quota-top';
      const name = document.createElement('span');
      name.textContent = q.name || q.provider;
      const badge = document.createElement('span');
      if (q.error) {
        badge.className = 'badge badge-err';
        badge.textContent = '异常';
      } else if (q.balance) {
        badge.className = 'badge badge-ok';
        badge.textContent = q.balance;
      } else if (Array.isArray(q.windows) && q.windows.length > 0) {
        const mainWin = q.windows.find((w) => typeof w.remaining === 'number' && !w.aside) || q.windows[0];
        const rem = typeof mainWin.remaining === 'number' ? Math.round(mainWin.remaining) : null;
        badge.className = rem === 0 ? 'badge badge-err' : rem !== null && rem < 25 ? 'badge badge-warn' : 'badge badge-ok';
        badge.textContent = rem !== null ? `余 ${rem}%` : (mainWin.display || '正常');
      } else {
        badge.className = 'badge badge-muted';
        badge.textContent = '未知';
      }
      top.append(name, badge);

      const detail = document.createElement('div');
      detail.className = 'quota-detail';
      if (q.error) {
        detail.textContent = q.error;
      } else if (Array.isArray(q.windows) && q.windows.length > 0) {
        detail.textContent = q.windows
          .slice(0, 2)
          .map((w) => `${w.name}: ${w.display || (typeof w.remaining === 'number' ? `余 ${Math.round(w.remaining)}%` : '')}`)
          .join(' · ');
      } else {
        detail.textContent = q.plan || q.kind || q.provider;
      }

      item.append(top, detail);
      els.quotasList.appendChild(item);
    }
  }

  function renderRoleChips() {
    els.roleChips.innerHTML = '';
    const roles = Object.entries(state.presets.roles || {});
    for (const [roleName, entry] of roles) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip';
      const m = entry.model || state.presets.default_model || '未配模型';
      chip.textContent = `${roleName} (${m})`;
      chip.onclick = () => {
        els.addWorkerName.value = roleName;
        els.addWorkerRole.value = roleName;
        const chosenModel = entry.model || state.presets.default_model || '';
        els.addWorkerModel.value = chosenModel;
        populateEffortSelect(els.addWorkerEffort, chosenModel, entry.reasoning_effort || state.presets.default_reasoning_effort);
        els.addWorkerMode.value = entry.mode || 'readonly';
        els.addWorkerWorkspace.value = entry.workspace || 'inherit';
      };
      els.roleChips.appendChild(chip);
    }
  }

  function renderSwarmSelector() {
    els.swarmSelect.innerHTML = '';
    if (state.swarms.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '— 暂无蜂群会话，点击右侧「+ 新建蜂群」—';
      els.swarmSelect.appendChild(opt);
      els.swarmSelect.value = '';
      return;
    }
    for (const s of state.swarms) {
      const opt = document.createElement('option');
      opt.value = s.swarm_id;
      const workingText = s.working_count > 0 ? ` · ${s.working_count} 运行中` : '';
      opt.textContent = `${s.title} (${s.member_count} 人${workingText})`;
      els.swarmSelect.appendChild(opt);
    }
    if (!state.selectedSwarmId || !state.swarms.some((s) => s.swarm_id === state.selectedSwarmId)) {
      state.selectedSwarmId = state.swarms[0].swarm_id;
    }
    els.swarmSelect.value = state.selectedSwarmId;
  }

  function renderWorkers() {
    els.workersList.innerHTML = '';
    const members = state.swarmStatus?.members || [];
    if (members.length > 0) {
      els.tabCountWorkers.textContent = String(members.length);
      els.tabCountWorkers.classList.remove('hidden');
    } else {
      els.tabCountWorkers.classList.add('hidden');
    }

    if (!state.selectedSwarmId) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = '请先创建或选择一个蜂群会话。';
      els.workersList.appendChild(empty);
      return;
    }
    if (members.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = '该蜂群还没有 Worker，请在上方添加并启动。';
      els.workersList.appendChild(empty);
      return;
    }

    for (const m of members) {
      const card = document.createElement('div');
      card.className = 'worker-card';

      const head = document.createElement('div');
      head.className = 'worker-head';

      const left = document.createElement('div');
      left.className = 'title-wrap';
      const dot = document.createElement('span');
      dot.className = `dot dot-${m.state || 'waiting'}`;
      const name = document.createElement('span');
      name.className = 'worker-name';
      name.textContent = m.name;
      const stateBadge = document.createElement('span');
      stateBadge.className =
        m.state === 'error' ? 'badge badge-err' : m.state === 'working' ? 'badge badge-warn' : 'badge badge-muted';
      stateBadge.textContent = m.state;
      left.append(dot, name, stateBadge);

      const right = document.createElement('div');
      right.className = 'action-bar';
      const isNativeWorker = m.backend === 'antigravity' || String(m.model || '').startsWith('antigravity/');
      if (isNativeWorker && m.conversation_id && window.sidecar?.ui?.toggleConversation) {
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'btn btn-secondary btn-sm';
        openBtn.textContent = '打开原生对话';
        openBtn.onclick = () => window.sidecar.ui.toggleConversation(m.conversation_id);
        right.appendChild(openBtn);
      }
      if (m.state !== 'killed') {
        const killBtn = document.createElement('button');
        killBtn.type = 'button';
        killBtn.className = 'btn btn-danger btn-sm';
        killBtn.textContent = m.workspace_mode === 'worktree' ? 'Kill + 清理 Worktree' : 'Kill';
        killBtn.onclick = async () => {
          try {
            await apiJson('/api/swarms/kill', {
              method: 'POST',
              body: JSON.stringify({
                swarm_id: state.selectedSwarmId,
                name: m.name,
                cleanup_worktree: m.workspace_mode === 'worktree',
              }),
            });
            showToast(`已终止 ${m.name}`);
            await refreshCurrentSwarm();
          } catch (err) {
            showToast(`终止失败: ${err.message}`);
          }
        };
        right.appendChild(killBtn);
      }
      head.append(left, right);

      const meta = document.createElement('div');
      meta.className = 'worker-meta';
      const routeText = m.route?.served || m.route?.model || '—';
      const tokens = m.usage?.total_tokens || 0;
      const parts = [
        `模型: ${m.model}`,
        `角色: ${m.role}`,
        `权限: ${m.mode}`,
        `工作区: ${m.workspace_mode}`,
        `步数: ${m.steps} / 工具: ${m.tool_calls}`,
        `Tokens: ${tokens}`,
        `实际路由: ${routeText}`,
      ];
      for (const p of parts) {
        const span = document.createElement('span');
        span.textContent = p;
        meta.appendChild(span);
      }

      card.append(head, meta);

      if (m.last_error) {
        const errBox = document.createElement('div');
        errBox.className = 'alert alert-error';
        errBox.textContent = `${m.is_quota_error ? '[配额耗尽] ' : ''}${m.last_error}`;
        card.appendChild(errBox);
      }

      if (!isNativeWorker && m.state !== 'killed' && m.state !== 'working') {
        const swap = document.createElement('div');
        swap.className = 'worker-swap';
        const swapSelect = document.createElement('select');
        swapSelect.className = 'select';
        populateModelSelect(swapSelect, m.model, { allowEmpty: false });
        const swapBtn = document.createElement('button');
        swapBtn.type = 'button';
        swapBtn.className = 'btn btn-secondary btn-sm';
        swapBtn.textContent = m.state === 'error' ? '切换模型并恢复' : '切换模型';
        swapBtn.onclick = async () => {
          try {
            swapBtn.disabled = true;
            await apiJson('/api/swarms/model', {
              method: 'POST',
              body: JSON.stringify({
                swarm_id: state.selectedSwarmId,
                name: m.name,
                model: swapSelect.value,
                resume: true,
              }),
            });
            showToast(`${m.name} 已切换为 ${swapSelect.value}`);
            await refreshCurrentSwarm();
          } catch (err) {
            showToast(`切换失败: ${err.message}`);
          } finally {
            swapBtn.disabled = false;
          }
        };
        swap.append(swapSelect, swapBtn);
        card.appendChild(swap);
      }

      els.workersList.appendChild(card);
    }
  }

  function appendHighlightedText(container, text) {
    const str = String(text || '');
    const re = /(@[a-z0-9_-]+)/gi;
    let lastIdx = 0;
    let match;
    while ((match = re.exec(str)) !== null) {
      if (match.index > lastIdx) {
        container.appendChild(document.createTextNode(str.slice(lastIdx, match.index)));
      }
      const span = document.createElement('span');
      span.className = 'mention';
      span.textContent = match[1];
      container.appendChild(span);
      lastIdx = match.index + match[1].length;
    }
    if (lastIdx < str.length) {
      container.appendChild(document.createTextNode(str.slice(lastIdx)));
    }
  }

  function renderBoard() {
    const posts = state.boardPosts || [];
    if (posts.length > 0) {
      els.tabCountBoard.textContent = String(posts.length);
      els.tabCountBoard.classList.remove('hidden');
    } else {
      els.tabCountBoard.classList.add('hidden');
    }

    if (state.swarmStatus) {
      els.boardTitle.textContent = `${state.swarmStatus.title} · 消息板`;
      els.boardSub.textContent = `工作区: ${state.swarmStatus.cwd} · 共 ${posts.length} 条消息`;
    } else {
      els.boardTitle.textContent = '共享消息板';
      els.boardSub.textContent = '选择一个蜂群查看实时协作动态';
    }

    els.boardFeed.innerHTML = '';
    if (posts.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = state.selectedSwarmId ? '消息板暂无内容' : '请先在「蜂群成员」页签创建或选择一个蜂群';
      els.boardFeed.appendChild(empty);
      return;
    }

    for (const post of posts) {
      const card = document.createElement('div');
      card.className = 'post';
      const head = document.createElement('div');
      head.className = 'post-head';
      const author = document.createElement('span');
      author.className = 'post-author';
      author.textContent = `#${post.seq} @${post.agent}`;
      const time = document.createElement('span');
      time.textContent = post.time ? new Date(post.time).toLocaleTimeString() : '';
      head.append(author, time);

      const body = document.createElement('pre');
      body.className = 'post-body';
      appendHighlightedText(body, post.text);
      card.append(head, body);
      els.boardFeed.appendChild(card);
    }
    els.boardFeed.scrollTop = els.boardFeed.scrollHeight;
  }

  async function refreshCurrentSwarm() {
    if (!state.selectedSwarmId) {
      state.swarmStatus = null;
      state.boardPosts = [];
      renderWorkers();
      renderBoard();
      return;
    }
    try {
      const data = await apiJson(`/api/swarm?swarm_id=${encodeURIComponent(state.selectedSwarmId)}&since=0`);
      state.swarmStatus = data.status;
      state.boardPosts = data.board?.posts || [];
      renderWorkers();
      renderBoard();
    } catch (err) {
      showToast(`读取蜂群失败: ${err.message}`);
    }
  }

  async function loadBootstrap() {
    try {
      const data = await apiJson('/api/bootstrap');
      state.gateway = data.gateway || '';
      state.hello = data.hello || null;
      state.gatewayError = data.gateway_error || null;
      state.models = Array.isArray(data.models) ? data.models : [];
      state.quotas = Array.isArray(data.quotas) ? data.quotas : [];
      state.presets = data.presets || { default_model: '', default_reasoning_effort: '', roles: {} };
      state.swarms = Array.isArray(data.swarms) ? data.swarms : [];

      renderHeader();
      renderPresetsTab();
      renderRoleChips();
      populateModelSelect(els.addWorkerModel, els.addWorkerModel.value || state.presets.default_model, {
        allowEmpty: true,
        emptyLabel: '— 选择模型（或留空用角色预设）—',
      });
      populateEffortSelect(els.addWorkerEffort, els.addWorkerModel.value || state.presets.default_model, els.addWorkerEffort.value);
      renderSwarmSelector();
      await refreshCurrentSwarm();
    } catch (err) {
      els.gwBadge.textContent = '加载失败';
      els.gwBadge.className = 'badge badge-err';
      els.gwAlert.textContent = err.message;
      els.gwAlert.classList.remove('hidden');
    }
  }

  function switchTab(tabName) {
    state.activeTab = tabName;
    for (const tab of els.tabs) {
      const active = tab.dataset.tab === tabName;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    for (const [key, panel] of Object.entries(els.panels)) {
      panel.classList.toggle('active', key === tabName);
    }
  }

  for (const tab of els.tabs) {
    tab.addEventListener('click', () => switchTab(tab.dataset.tab));
  }

  els.btnRefresh.addEventListener('click', () => loadBootstrap());

  els.btnAddRole.addEventListener('click', () => {
    els.newRoleRow.classList.remove('hidden');
    els.newRoleName.focus();
  });
  els.btnCancelRole.addEventListener('click', () => {
    els.newRoleRow.classList.add('hidden');
    els.newRoleName.value = '';
  });
  els.btnConfirmRole.addEventListener('click', () => {
    const clean = els.newRoleName.value.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(clean)) {
      showToast('角色名需为小写字母/数字/连字符/下划线（1-24位）');
      return;
    }
    if (!state.presets.roles[clean]) {
      state.presets.roles[clean] = { model: '', reasoning_effort: '', mode: 'readonly', workspace: 'inherit' };
    }
    els.newRoleRow.classList.add('hidden');
    els.newRoleName.value = '';
    renderPresetsTab();
    renderRoleChips();
  });

  els.btnSavePresets.addEventListener('click', async () => {
    try {
      els.btnSavePresets.disabled = true;
      const saved = await apiJson('/api/presets', {
        method: 'POST',
        body: JSON.stringify(state.presets),
      });
      state.presets = saved.presets;
      renderRoleChips();
      showToast('已保存选模与角色预设');
    } catch (err) {
      showToast(`保存失败: ${err.message}`);
    } finally {
      els.btnSavePresets.disabled = false;
    }
  });

  els.btnSendToChat.addEventListener('click', async () => {
    try {
      const saved = await apiJson('/api/presets', {
        method: 'POST',
        body: JSON.stringify(state.presets),
      });
      state.presets = saved.presets;
      if (!window.sidecar?.agent?.sendMessage) {
        showToast('已保存预设（仅在 Antigravity 侧边栏内支持直接发往对话）');
        return;
      }
      const roleLines = Object.entries(state.presets.roles || {})
        .map(([k, v]) => `- ${k}: ${v.model || state.presets.default_model || '(未指定)'} (${v.mode}, ${v.workspace}${v.reasoning_effort ? `, effort=${v.reasoning_effort}` : ''})`)
        .join('\n');
      const msg = [
        '我已在 Magpie Swarm 侧边栏更新了模型配置：',
        `- 默认模型: ${state.presets.default_model || '(未指定)'}${state.presets.default_reasoning_effort ? ` (effort=${state.presets.default_reasoning_effort})` : ''}`,
        roleLines,
        '后续请按这套混合配模预设运行：antigravity/* 角色走 Antigravity 内置 Gemini（invoke_subagent / 原生 /swarm），其余模型走 magpie-swarm MCP 工具。',
      ].join('\n');
      await window.sidecar.agent.sendMessage(msg);
      showToast('已保存并发送到当前对话');
    } catch (err) {
      showToast(`发送失败: ${err.message}`);
    }
  });

  els.swarmSelect.addEventListener('change', async () => {
    state.selectedSwarmId = els.swarmSelect.value;
    await refreshCurrentSwarm();
  });

  els.btnToggleNewSwarm.addEventListener('click', () => {
    els.newSwarmForm.classList.toggle('hidden');
    if (!els.newSwarmCwd.value && state.workspaceUris.length > 0) {
      els.newSwarmCwd.value = state.workspaceUris[0];
    }
  });
  els.btnCancelSwarm.addEventListener('click', () => els.newSwarmForm.classList.add('hidden'));

  els.btnCreateSwarm.addEventListener('click', async () => {
    try {
      els.btnCreateSwarm.disabled = true;
      const created = await apiJson('/api/swarms/create', {
        method: 'POST',
        body: JSON.stringify({
          title: els.newSwarmTitle.value.trim() || undefined,
          cwd: els.newSwarmCwd.value.trim() || state.workspaceUris[0] || undefined,
        }),
      });
      els.newSwarmForm.classList.add('hidden');
      els.newSwarmTitle.value = '';
      const listRes = await apiJson('/api/swarms');
      state.swarms = listRes.swarms || [];
      state.selectedSwarmId = created.swarm_id;
      renderSwarmSelector();
      await refreshCurrentSwarm();
      showToast(`已创建蜂群 ${created.title}`);
    } catch (err) {
      showToast(`创建失败: ${err.message}`);
    } finally {
      els.btnCreateSwarm.disabled = false;
    }
  });

  els.addWorkerModel.addEventListener('change', () => {
    populateEffortSelect(els.addWorkerEffort, els.addWorkerModel.value || state.presets.default_model, els.addWorkerEffort.value);
  });

  els.btnAddWorker.addEventListener('click', async () => {
    if (!state.selectedSwarmId) {
      showToast('请先创建或选择一个蜂群');
      return;
    }
    const name = els.addWorkerName.value.trim();
    const brief = els.addWorkerBrief.value.trim();
    if (!name || !brief) {
      showToast('请填写 Worker 名称与任务说明');
      return;
    }
    try {
      els.btnAddWorker.disabled = true;
      await apiJson('/api/swarms/add', {
        method: 'POST',
        body: JSON.stringify({
          swarm_id: state.selectedSwarmId,
          name,
          role: els.addWorkerRole.value.trim() || 'worker',
          model: els.addWorkerModel.value || undefined,
          reasoning_effort: els.addWorkerEffort.value || undefined,
          mode: els.addWorkerMode.value,
          workspace: els.addWorkerWorkspace.value,
          brief,
        }),
      });
      els.addWorkerBrief.value = '';
      showToast(`已启动 ${name}`);
      await refreshCurrentSwarm();
    } catch (err) {
      showToast(`启动失败: ${err.message}`);
    } finally {
      els.btnAddWorker.disabled = false;
    }
  });

  async function submitBoardPost() {
    if (!state.selectedSwarmId) {
      showToast('请先选择一个蜂群');
      return;
    }
    const text = els.boardInput.value.trim();
    if (!text) return;
    try {
      els.btnPostBoard.disabled = true;
      await apiJson('/api/swarms/post', {
        method: 'POST',
        body: JSON.stringify({ swarm_id: state.selectedSwarmId, text }),
      });
      els.boardInput.value = '';
      await refreshCurrentSwarm();
    } catch (err) {
      showToast(`发送失败: ${err.message}`);
    } finally {
      els.btnPostBoard.disabled = false;
    }
  }

  els.btnPostBoard.addEventListener('click', submitBoardPost);
  els.boardInput.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      submitBoardPost();
    }
  });

  if (window.sidecar && typeof window.sidecar.onWorkspaceChange === 'function') {
    window.sidecar.onWorkspaceChange((uris) => {
      state.workspaceUris = Array.isArray(uris) ? uris : [];
      if (!els.newSwarmCwd.value && state.workspaceUris.length > 0) {
        els.newSwarmCwd.value = state.workspaceUris[0];
      }
    });
  }

  function startPolling() {
    clearInterval(state.pollTimer);
    state.pollTimer = setInterval(async () => {
      if (document.hidden) return;
      if ((state.activeTab === 'swarm' || state.activeTab === 'board') && state.selectedSwarmId) {
        await refreshCurrentSwarm();
      }
    }, 2500);
  }

  loadBootstrap().then(startPolling);
})();
