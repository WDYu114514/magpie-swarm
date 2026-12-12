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
    totalSwarms: 0,
    scopeAll: false,
    avatars: [],
    knownSwarmIds: new Set(),
    lastSwarmOptionsKey: '',
    lastBoardRenderKey: '',
    lastMembersRenderKey: '',
    pollBusy: false,
    selectedSwarmId: '',
    snapshotGen: 0,
    snapshot: null,
    rawFiles: { members: '', board: '', view: '' },
    activeRawKey: 'members',
    activeTab: 'feed',
    activeChannel: '',
    hiddenSenders: new Set(),
    showKilled: false,
    replayLive: true,
    replayIndex: 0,
    replayPlaying: false,
    replayTimer: null,
    workspaceUris: [],
    pollTimer: null,
    highlightSeq: 0,
  };

  const els = {
    swarmHeading: document.getElementById('swarm-heading'),
    gwBadge: document.getElementById('gw-badge'),
    gwBadgeText: document.getElementById('gw-badge-text'),
    gwAlert: document.getElementById('gw-alert'),
    swarmSelect: document.getElementById('swarm-select'),
    btnScopeToggle: document.getElementById('btn-scope-toggle'),
    btnToggleNewSwarm: document.getElementById('btn-toggle-new-swarm'),
    newSwarmForm: document.getElementById('new-swarm-form'),
    newSwarmTitle: document.getElementById('new-swarm-title'),
    newSwarmCwd: document.getElementById('new-swarm-cwd'),
    btnCreateSwarm: document.getElementById('btn-create-swarm'),
    btnCancelSwarm: document.getElementById('btn-cancel-swarm'),
    btnRefresh: document.getElementById('btn-refresh'),
    toast: document.getElementById('toast'),
    tabs: Array.from(document.querySelectorAll('.tab')),
    panels: {
      overview: document.getElementById('panel-overview'),
      feed: document.getElementById('panel-feed'),
      members: document.getElementById('panel-members'),
      graph: document.getElementById('panel-graph'),
      models: document.getElementById('panel-models'),
      raw: document.getElementById('panel-raw'),
    },
    tabBadgeOverview: document.getElementById('tab-badge-overview'),
    tabCountFeed: document.getElementById('tab-count-feed'),
    tabCountMembers: document.getElementById('tab-count-members'),

    // Overview
    ovStatusRow: document.getElementById('ov-status-row'),
    ovSystem: document.getElementById('ov-system'),
    ovTeam: document.getElementById('ov-team'),
    ovGoal: document.getElementById('ov-goal'),
    ovThreads: document.getElementById('ov-threads'),
    ovAttention: document.getElementById('ov-attention'),
    ovWorkstreams: document.getElementById('ov-workstreams'),
    ovNotes: document.getElementById('ov-notes'),
    ovFeedbackCard: document.getElementById('ov-feedback-card'),
    ovFeedbackInput: document.getElementById('ov-feedback-input'),
    ovFeedbackDefault: document.getElementById('ov-feedback-default'),
    btnSendFeedback: document.getElementById('btn-send-feedback'),

    // Board
    fSearch: document.getElementById('f-search'),
    fToggle: document.getElementById('f-toggle'),
    filters: document.getElementById('filters'),
    fAgent: document.getElementById('f-agent'),
    fMention: document.getElementById('f-mention'),
    fAutoscroll: document.getElementById('f-autoscroll'),
    fMemberChips: document.getElementById('f-member-chips'),
    channelTabs: document.getElementById('channel-tabs'),
    newChannelForm: document.getElementById('new-channel-form'),
    newChannelName: document.getElementById('new-channel-name'),
    newChannelTopic: document.getElementById('new-channel-topic'),
    btnConfirmChannel: document.getElementById('btn-confirm-channel'),
    btnCancelChannel: document.getElementById('btn-cancel-channel'),
    boardFeed: document.getElementById('board-feed'),
    btnJumpLatest: document.getElementById('btn-jump-latest'),
    boardChannelSelect: document.getElementById('board-channel-select'),
    boardInput: document.getElementById('board-input'),
    btnPostBoard: document.getElementById('btn-post-board'),

    // Members
    btnToggleAddMember: document.getElementById('btn-toggle-add-member'),
    showKilledWrap: document.getElementById('show-killed-wrap'),
    mShowKilled: document.getElementById('m-show-killed'),
    showKilledLabel: document.getElementById('show-killed-label'),
    membersSummary: document.getElementById('members-summary'),
    addMemberDrawer: document.getElementById('add-member-drawer'),
    roleChips: document.getElementById('role-chips'),
    addWorkerName: document.getElementById('add-worker-name'),
    addWorkerRole: document.getElementById('add-worker-role'),
    addWorkerChannels: document.getElementById('add-worker-channels'),
    addWorkerModel: document.getElementById('add-worker-model'),
    addWorkerEffort: document.getElementById('add-worker-effort'),
    addWorkerMode: document.getElementById('add-worker-mode'),
    addWorkerWorkspace: document.getElementById('add-worker-workspace'),
    addWorkerBrief: document.getElementById('add-worker-brief'),
    addWorkerAvatar: document.getElementById('add-worker-avatar'),
    avatarLegend: document.getElementById('avatar-legend'),
    btnAddWorker: document.getElementById('btn-add-worker'),
    btnCancelAddMember: document.getElementById('btn-cancel-add-member'),
    workersList: document.getElementById('workers-list'),

    // Graph
    replayStart: document.getElementById('replay-start'),
    replayBack: document.getElementById('replay-back'),
    replayPlay: document.getElementById('replay-play'),
    replayFwd: document.getElementById('replay-fwd'),
    replaySlider: document.getElementById('replay-slider'),
    replayLive: document.getElementById('replay-live'),
    replayLabel: document.getElementById('replay-label'),
    gHideInactive: document.getElementById('g-hide-inactive'),
    gExpandAll: document.getElementById('g-expand-all'),
    replaySpeed: document.getElementById('replay-speed'),
    graphSvg: document.getElementById('graph-svg'),
    replayCaption: document.getElementById('replay-caption'),

    // Models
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

    // Raw
    rawBtns: Array.from(document.querySelectorAll('.seg-btn')),
    btnRawCopy: document.getElementById('btn-raw-copy'),
    rawContent: document.getElementById('raw-content'),

    // Dot Companion
    btnToggleDot: document.getElementById('btn-toggle-dot'),
    dotDock: document.getElementById('dot-dock'),
    dotOrb: document.getElementById('dot-orb'),
    dotOrbImg: document.getElementById('dot-orb-img'),
    dotOrbBadge: document.getElementById('dot-orb-badge'),
    dotCard: document.getElementById('dot-card'),
    dotDragHandle: document.getElementById('dot-drag-handle'),
    dotMascot: document.getElementById('dot-mascot'),
    dotTitle: document.getElementById('dot-title'),
    dotSub: document.getElementById('dot-sub'),
    dotPip: document.getElementById('dot-pip'),
    dotPop: document.getElementById('dot-pop'),
    dotCollapse: document.getElementById('dot-collapse'),
    dotProgressLabel: document.getElementById('dot-progress-label'),
    dotProgressPct: document.getElementById('dot-progress-pct'),
    dotProgressFill: document.getElementById('dot-progress-fill'),
    dotCrew: document.getElementById('dot-crew'),
    dotTicker: document.getElementById('dot-ticker'),
    pipCanvas: document.getElementById('pip-canvas'),
    pipVideo: document.getElementById('pip-video'),
  };

  let toastTimer = null;

  function currentConv() {
    if (window.sidecar && typeof window.sidecar.conversationId === 'string' && window.sidecar.conversationId.trim()) {
      return window.sidecar.conversationId.trim();
    }
    const q = new URLSearchParams(window.location.search).get('conversationId');
    return q ? q.trim() : '';
  }

  function convQuery() {
    if (state.scopeAll) return '';
    const conv = currentConv();
    return conv ? `?conversation_id=${encodeURIComponent(conv)}` : '';
  }

  function memberByName(name) {
    return (state.snapshot?.status?.members || []).find((m) => m.name === name) || null;
  }

  function avatarKeyFor(name) {
    const m = memberByName(name);
    if (m?.avatar) return m.avatar;
    return name === 'coordinator' ? 'noted' : 'same';
  }

  function avatarImg(key, { size = 22, cls = '', title = '' } = {}) {
    const img = document.createElement('img');
    img.className = `avatar ${cls}`.trim();
    img.src = `/avatars/${key}-avatar.png`;
    img.width = size;
    img.height = size;
    img.alt = key;
    img.loading = 'lazy';
    img.decoding = 'async';
    if (title) img.title = title;
    return img;
  }

  function memberAvatar(m, size) {
    const wrap = document.createElement('span');
    wrap.className = `avatar-wrap state-${m?.killed ? 'killed' : m?.state || 'waiting'}`;
    wrap.style.width = `${size}px`;
    wrap.style.height = `${size}px`;
    const key = m?.avatar || 'same';
    const meta = state.avatars.find((a) => a.key === key);
    wrap.appendChild(avatarImg(key, { size, title: meta ? `${meta.label} · ${meta.zh}` : key }));
    if (m?.state_avatar) {
      const badge = avatarImg(m.state_avatar, { size: Math.max(14, Math.round(size * 0.45)), cls: 'avatar-badge' });
      badge.title = m.state_avatar === 'dizzy' ? '出错' : '已终止';
      wrap.appendChild(badge);
    } else {
      const dot = document.createElement('span');
      dot.className = 'avatar-dot';
      wrap.appendChild(dot);
    }
    return wrap;
  }

  function renderAvatarControls() {
    if (els.addWorkerAvatar) {
      const prev = els.addWorkerAvatar.value;
      els.addWorkerAvatar.innerHTML = '<option value="">自动（按功能分配）</option>';
      for (const a of state.avatars) {
        const opt = document.createElement('option');
        opt.value = a.key;
        opt.textContent = `${a.label} · ${a.zh}`;
        els.addWorkerAvatar.appendChild(opt);
      }
      els.addWorkerAvatar.value = prev;
    }
    if (els.avatarLegend) {
      els.avatarLegend.innerHTML = '';
      for (const a of state.avatars) {
        const cell = document.createElement('div');
        cell.className = 'legend-cell';
        const img = document.createElement('img');
        img.className = 'legend-sticker';
        img.src = `/avatars/${a.key}.png`;
        img.alt = a.label;
        img.loading = 'lazy';
        const cap = document.createElement('div');
        cap.className = 'legend-cap';
        cap.textContent = a.zh;
        const use = document.createElement('div');
        use.className = 'legend-use';
        use.textContent = a.use;
        cell.append(img, cap, use);
        els.avatarLegend.appendChild(cell);
      }
    }
  }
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
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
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
      if (typeof active.remaining === 'number') return `余 ${Math.round(active.remaining)}%`;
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

  function populateModelSelect(selectEl, selectedValue, { allowEmpty = true, emptyLabel = '— 跟随默认模型 —' } = {}) {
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
      if (els.gwBadgeText) els.gwBadgeText.textContent = `网关离线 · ${nativeCount} 原生`;
      els.gwBadge.className = 'live warn';
      els.gwAlert.textContent = `无法连接本机 Magpie 网关 (${state.gateway}): ${state.gatewayError}（仍可使用 antigravity/* 原生 Gemini）`;
      els.gwAlert.classList.remove('hidden');
    } else {
      const ver = state.hello?.version ? `v${state.hello.version}` : '在线';
      if (els.gwBadgeText) els.gwBadgeText.textContent = `Magpie ${ver} · ${magpieCount}+${nativeCount}`;
      els.gwBadge.className = 'live';
      els.gwAlert.classList.add('hidden');
    }
    els.swarmHeading.textContent = state.snapshot?.status?.title || 'Magpie Swarm';
    if (els.btnScopeToggle) {
      const hasConv = Boolean(currentConv());
      els.btnScopeToggle.classList.toggle('hidden', !hasConv);
      if (hasConv) {
        els.btnScopeToggle.textContent = state.scopeAll
          ? `全部 (${state.totalSwarms})`
          : '本对话';
      }
    }
  }

  function renderSwarmSelector() {
    if (!state.selectedSwarmId && state.swarms.length > 0) {
      state.selectedSwarmId = state.swarms[0].swarm_id;
    } else if (state.selectedSwarmId && state.swarms.length > 0 && !state.swarms.some((s) => s.swarm_id === state.selectedSwarmId)) {
      state.selectedSwarmId = state.swarms[0].swarm_id;
    } else if (state.swarms.length === 0) {
      state.selectedSwarmId = '';
    }

    const optionsKey = `${state.selectedSwarmId}|${state.swarms.map((s) => `${s.swarm_id}:${s.title}:${s.member_count}:${s.working_count}`).join(',')}`;
    if (document.activeElement === els.swarmSelect && state.lastSwarmOptionsKey !== '') {
      return;
    }
    if (optionsKey === state.lastSwarmOptionsKey && els.swarmSelect.options.length > 0) {
      return;
    }
    state.lastSwarmOptionsKey = optionsKey;

    els.swarmSelect.innerHTML = '';
    if (state.swarms.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = currentConv() ? '— 当前对话暂无蜂群 —' : '— 暂无蜂群 —';
      els.swarmSelect.appendChild(opt);
      els.swarmSelect.value = '';
      return;
    }
    for (const s of state.swarms) {
      const opt = document.createElement('option');
      opt.value = s.swarm_id;
      const w = s.working_count > 0 ? ` · ${s.working_count} 运行中` : '';
      opt.textContent = `${s.title} (${s.member_count}${w})`;
      els.swarmSelect.appendChild(opt);
    }
    els.swarmSelect.value = state.selectedSwarmId;
  }

  function appendSeqPill(container, seq) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'seq-pill';
    btn.textContent = `#${seq}`;
    btn.title = `跳转到 #${seq}`;
    btn.onclick = () => jumpToSeq(seq);
    container.appendChild(btn);
  }

  function jumpToSeq(seq) {
    state.highlightSeq = seq;
    state.activeChannel = '';
    switchTab('feed');
    renderBoard({ force: true });
    const target = els.boardFeed.querySelector(`[data-seq="${seq}"]`);
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  function renderOverview() {
    const snap = state.snapshot;
    els.ovStatusRow.innerHTML = '';
    els.ovSystem.innerHTML = '';
    if (els.ovTeam) els.ovTeam.innerHTML = '';
    els.ovGoal.innerHTML = '';
    els.ovThreads.innerHTML = '';
    els.ovAttention.innerHTML = '';
    els.ovWorkstreams.innerHTML = '';
    els.ovNotes.innerHTML = '';

    if (!snap) {
      els.ovStatusRow.textContent = currentConv() && !state.scopeAll ? '当前对话暂无蜂群。' : '请先创建或选择一个蜂群会话。';
      els.ovSystem.classList.add('hidden');
      if (els.ovTeam) els.ovTeam.classList.add('hidden');
      if (els.ovFeedbackCard) els.ovFeedbackCard.classList.add('hidden');
      els.ovGoal.classList.remove('hidden');
      const title = document.createElement('div');
      title.className = 'card-title';
      title.textContent = currentConv() && !state.scopeAll ? '当前对话尚未启动蜂群' : '尚未选择蜂群';
      const sub = document.createElement('p');
      sub.className = 'card-sub';
      sub.textContent = '在左侧对话中使用 /magpie-swarm 启动蜂群（自动绑定当前对话），或点击顶部「+ 新建」手动创建。';
      els.ovGoal.append(title, sub);
      if (!state.scopeAll && state.totalSwarms > 0) {
        const bar = document.createElement('div');
        bar.className = 'action-bar';
        const viewAllBtn = document.createElement('button');
        viewAllBtn.type = 'button';
        viewAllBtn.className = 'btn btn-secondary btn-sm';
        viewAllBtn.textContent = `查看其他/历史蜂群 (${state.totalSwarms})`;
        viewAllBtn.onclick = async () => {
          state.scopeAll = true;
          await loadBootstrap();
        };
        bar.appendChild(viewAllBtn);
        els.ovGoal.appendChild(bar);
      }
      els.tabBadgeOverview.classList.add('hidden');
      return;
    }
    if (els.ovFeedbackCard) els.ovFeedbackCard.classList.remove('hidden');

    // Native Hive-style Team Strip (Coordinator Lead + Clickable Bee Crew Tiles)
    const members = snap.status?.members || [];
    const viewJson = snap.overview?.json;
    if (els.ovTeam && members.length > 0) {
      els.ovTeam.classList.remove('hidden');
      const leadMember = members.find((m) => m.role === 'coordinator') || members[0];
      const lead = document.createElement('div');
      lead.className = 'o2-lead';
      lead.appendChild(memberAvatar(leadMember, 48));
      const lb = document.createElement('div');
      lb.className = 'o2-lb';
      const lbTitle = document.createElement('b');
      lbTitle.textContent = viewJson?.goal?.title || snap.status.title || 'Magpie Swarm';
      const lbSub = document.createElement('p');
      lbSub.textContent = viewJson?.goal?.line || viewJson?.headline || `共 ${members.filter((m) => !m.killed).length} 名在线成员 · #${snap.status.head} 条消息`;
      lb.append(lbTitle, lbSub);
      lead.appendChild(lb);
      if (viewJson?.phase?.label) {
        const pBadge = document.createElement('span');
        pBadge.className = 'badge badge-muted';
        pBadge.textContent = viewJson.phase.total
          ? `${viewJson.phase.label} (${viewJson.phase.index}/${viewJson.phase.total})`
          : viewJson.phase.label;
        lead.appendChild(pBadge);
      }
      els.ovTeam.appendChild(lead);

      const crew = document.createElement('div');
      crew.className = 'o2-crew';
      for (const m of members) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'o2-m';
        btn.title = `${m.name} (${m.role} · ${m.killed ? 'killed' : m.state}) — 点击查看发言`;
        btn.appendChild(memberAvatar(m, 40));
        const nm = document.createElement('span');
        nm.className = 'o2-m-name';
        nm.textContent = m.name;
        btn.appendChild(nm);
        btn.onclick = () => {
          els.fAgent.value = m.name;
          switchTab('feed');
          renderBoard({ force: true });
        };
        crew.appendChild(btn);
      }
      els.ovTeam.appendChild(crew);
    }

    const narrState = snap.narratorState || 'absent';
    const left = document.createElement('span');
    left.textContent = snap.narrator ? `Narrator (${snap.narrator.name})` : 'Narrator 未启动';
    const badge = document.createElement('span');
    badge.className =
      narrState === 'updating' ? 'badge badge-warn' : narrState === 'watching' ? 'badge badge-ok' : 'badge badge-muted';
    badge.textContent = narrState;
    const right = document.createElement('span');
    right.textContent = viewJson?.as_of_seq ? `已读 #${viewJson.as_of_seq}` : `Board #${snap.status.head}`;
    els.ovStatusRow.append(left, badge, right);

    // System attention (error / quota / stuck)
    const sysItems = snap.system_attention || [];
    if (sysItems.length > 0) {
      els.ovSystem.classList.remove('hidden');
      for (const item of sysItems) {
        const box = document.createElement('div');
        box.className = 'alert alert-error';
        box.textContent = `[${item.kind}] ${item.member}: ${item.text}`;
        els.ovSystem.appendChild(box);
      }
    } else {
      els.ovSystem.classList.add('hidden');
    }

    const attItems = Array.isArray(viewJson?.attention) ? viewJson.attention : [];
    const badgeTotal = sysItems.length + attItems.length;
    if (badgeTotal > 0) {
      els.tabBadgeOverview.textContent = String(badgeTotal);
      els.tabBadgeOverview.classList.remove('hidden');
    } else {
      els.tabBadgeOverview.classList.add('hidden');
    }

    if (!viewJson) {
      els.ovGoal.classList.remove('hidden');
      const title = document.createElement('div');
      title.className = 'card-title';
      title.textContent = snap.status.title || '尚无 Narrator Overview (view.json)';
      const sub = document.createElement('p');
      sub.className = 'card-sub';
      sub.textContent = snap.narrator
        ? 'Narrator 正在读取消息板并生成 view.json…'
        : '在「成员」页签添加一个 role=narrator 的成员，即可自动生成结构化总览。';
      els.ovGoal.append(title, sub);
      return;
    }

    els.ovGoal.classList.remove('hidden');
    const goalHead = document.createElement('div');
    goalHead.className = 'card-head';
    const goalLeft = document.createElement('div');
    const gTitle = document.createElement('h2');
    gTitle.className = 'card-title';
    gTitle.textContent = viewJson.goal?.title || viewJson.headline || snap.status.title;
    const gLine = document.createElement('p');
    gLine.className = 'card-sub';
    gLine.textContent = viewJson.goal?.line || viewJson.running_summary || '';
    goalLeft.append(gTitle, gLine);
    goalHead.appendChild(goalLeft);
    if (viewJson.phase?.label) {
      const pBadge = document.createElement('span');
      pBadge.className = 'badge badge-muted';
      pBadge.textContent = viewJson.phase.total
        ? `${viewJson.phase.label} (${viewJson.phase.index}/${viewJson.phase.total})`
        : viewJson.phase.label;
      goalHead.appendChild(pBadge);
    }
    els.ovGoal.appendChild(goalHead);

    if (viewJson.running_summary && viewJson.goal?.line) {
      const runSum = document.createElement('div');
      runSum.className = 'hint';
      runSum.textContent = viewJson.running_summary;
      els.ovGoal.appendChild(runSum);
    }
    if (viewJson.feedback_ack?.text) {
      const ack = document.createElement('div');
      ack.className = 'hint';
      ack.textContent = `Feedback ack (#${viewJson.feedback_ack.through_seq || '?'}): ${viewJson.feedback_ack.text}`;
      els.ovGoal.appendChild(ack);
    }
    if (viewJson.now && typeof viewJson.now === 'object' && Object.keys(viewJson.now).length > 0) {
      const nowChips = document.createElement('div');
      nowChips.className = 'chips';
      for (const [mName, mStatus] of Object.entries(viewJson.now)) {
        const chip = document.createElement('span');
        chip.className = 'chip chip-avatar';
        chip.appendChild(avatarImg(avatarKeyFor(mName), { size: 16 }));
        chip.appendChild(document.createTextNode(`${mName}: ${String(mStatus || '')}`));
        nowChips.appendChild(chip);
      }
      els.ovGoal.appendChild(nowChips);
    }

    // Threads
    for (const th of Array.isArray(viewJson.threads) ? viewJson.threads : []) {
      const card = document.createElement('div');
      card.className = 'card';
      const thTitle = document.createElement('div');
      thTitle.className = 'card-title';
      thTitle.textContent = th.title || th.id;
      const thNow = document.createElement('div');
      thNow.className = 'card-sub';
      thNow.textContent = th.now || th.goal || '';
      card.append(thTitle, thNow);
      els.ovThreads.appendChild(card);
    }

    const appendRefsBar = (card, refsList) => {
      if (!Array.isArray(refsList) || refsList.length === 0) return;
      const refs = document.createElement('div');
      refs.className = 'action-bar';
      for (const r of refsList) {
        if (typeof r === 'number' || (typeof r === 'string' && /^\d+$/.test(r))) {
          appendSeqPill(refs, Number(r));
        } else if (r && typeof r === 'object') {
          if (r.seq) appendSeqPill(refs, r.seq);
          else if (r.member) {
            const s = document.createElement('span');
            s.className = 'badge badge-muted';
            s.textContent = `@${r.member}`;
            refs.appendChild(s);
          }
        }
      }
      if (refs.childElementCount > 0) card.appendChild(refs);
    };

    // Attention
    for (const att of attItems) {
      const card = document.createElement('div');
      card.className = 'card';
      const head = document.createElement('div');
      head.className = 'card-head';
      const t = document.createElement('span');
      t.className = 'card-title';
      t.textContent = att.short?.title || att.title || att.id;
      const b = document.createElement('span');
      b.className = att.severity === 'high' ? 'badge badge-err' : 'badge badge-warn';
      b.textContent = `${att.kind || 'fyi'} · ${att.severity || 'med'}`;
      head.append(t, b);
      const why = document.createElement('div');
      why.className = 'card-sub';
      why.textContent = att.short?.line || att.why || '';
      card.append(head, why);
      if (Array.isArray(att.actions) && att.actions.length > 0) {
        for (const act of att.actions) {
          const actRow = document.createElement('div');
          actRow.className = 'hint';
          actRow.textContent = `建议: ${typeof act === 'string' ? act : act?.text || act?.label || JSON.stringify(act)}`;
          card.appendChild(actRow);
        }
      }
      appendRefsBar(card, att.refs);
      els.ovAttention.appendChild(card);
    }

    // Workstreams
    for (const ws of Array.isArray(viewJson.workstreams) ? viewJson.workstreams : []) {
      const card = document.createElement('div');
      card.className = 'card';
      const head = document.createElement('div');
      head.className = 'card-head';
      const t = document.createElement('span');
      t.className = 'card-title';
      t.textContent = ws.short?.title || ws.title || ws.id;
      const b = document.createElement('span');
      b.className =
        ws.state === 'done'
          ? 'badge badge-ok'
          : ws.state === 'failed'
            ? 'badge badge-err'
            : ws.state === 'blocked'
              ? 'badge badge-warn'
              : 'badge badge-muted';
      b.textContent = ws.state || 'active';
      head.append(t, b);
      card.appendChild(head);

      if (ws.progress && typeof ws.progress.total === 'number' && ws.progress.total > 0) {
        const bar = document.createElement('div');
        bar.className = 'progress-bar';
        const fill = document.createElement('div');
        fill.className = 'progress-fill';
        fill.style.width = `${Math.min(100, Math.round((ws.progress.done / ws.progress.total) * 100))}%`;
        bar.appendChild(fill);
        card.appendChild(bar);
      }

      const note = document.createElement('div');
      note.className = 'card-sub';
      const ownerList = Array.isArray(ws.owners) ? ws.owners : ws.owners ? [String(ws.owners)] : [];
      const owners = ownerList.length ? `[${ownerList.join(', ')}] ` : '';
      note.textContent = `${owners}${ws.short?.line || ws.note || ''}`;
      card.appendChild(note);
      appendRefsBar(card, ws.refs);
      els.ovWorkstreams.appendChild(card);
    }

    // Milestones & Risks
    for (const [label, list] of [['Milestones', viewJson.milestones], ['Risks', viewJson.risks]]) {
      if (!Array.isArray(list) || list.length === 0) continue;
      const card = document.createElement('div');
      card.className = 'card';
      const h = document.createElement('div');
      h.className = 'card-title';
      h.textContent = label;
      card.appendChild(h);
      for (const item of list) {
        const row = document.createElement('div');
        row.className = 'card-sub';
        row.textContent = `• ${item.text || ''}`;
        card.appendChild(row);
      }
      els.ovNotes.appendChild(card);
    }
  }

  function renderRichPostText(container, text, { collapse = true } = {}) {
    const str = String(text || '');
    const truncated = collapse && str.length > 420;
    const visible = truncated ? str.slice(0, 420) + '…' : str;
    const tokenRe = /(@#[a-z0-9_-]+|@[a-z0-9_-]+|#\d+)/gi;
    let last = 0;
    let m;
    while ((m = tokenRe.exec(visible)) !== null) {
      if (m.index > last) {
        container.appendChild(document.createTextNode(visible.slice(last, m.index)));
      }
      const tok = m[1];
      if (/^#\d+$/.test(tok)) {
        appendSeqPill(container, Number.parseInt(tok.slice(1), 10));
      } else {
        const span = document.createElement('span');
        span.className = 'mention';
        span.textContent = tok;
        container.appendChild(span);
      }
      last = m.index + tok.length;
    }
    if (last < visible.length) {
      container.appendChild(document.createTextNode(visible.slice(last)));
    }
    if (truncated) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'seq-pill';
      more.textContent = '展开全文';
      more.onclick = () => {
        container.innerHTML = '';
        renderRichPostText(container, str, { collapse: false });
      };
      container.appendChild(document.createTextNode(' '));
      container.appendChild(more);
    }
  }

  function renderChannelControls() {
    const channels = state.snapshot?.channels || [];
    els.channelTabs.innerHTML = '';

    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = `ch-tab${state.activeChannel === '' ? ' active' : ''}`;
    allBtn.textContent = '全部';
    allBtn.onclick = () => {
      state.activeChannel = '';
      renderChannelControls();
      renderBoard({ force: true });
    };
    els.channelTabs.appendChild(allBtn);

    const chNames = ['main', ...channels.filter((c) => !c.archived).map((c) => c.name)];
    for (const ch of chNames) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `ch-tab${state.activeChannel === ch ? ' active' : ''}`;
      btn.textContent = `#${ch}`;
      btn.onclick = () => {
        state.activeChannel = ch;
        renderChannelControls();
        renderBoard({ force: true });
      };
      els.channelTabs.appendChild(btn);
    }

    if (state.selectedSwarmId) {
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'ch-tab';
      addBtn.textContent = '+ 频道';
      addBtn.onclick = () => els.newChannelForm.classList.toggle('hidden');
      els.channelTabs.appendChild(addBtn);
    }

    const prevTarget = els.boardChannelSelect.value;
    els.boardChannelSelect.innerHTML = '';
    for (const ch of chNames) {
      const opt = document.createElement('option');
      opt.value = ch;
      opt.textContent = `#${ch}`;
      els.boardChannelSelect.appendChild(opt);
    }
    if (prevTarget && chNames.includes(prevTarget)) {
      els.boardChannelSelect.value = prevTarget;
    } else if (state.activeChannel && chNames.includes(state.activeChannel)) {
      els.boardChannelSelect.value = state.activeChannel;
    } else {
      els.boardChannelSelect.value = 'main';
    }
  }

  function renderFilterControls() {
    const members = state.snapshot?.status?.members || [];
    const prevA = els.fAgent.value;
    const prevM = els.fMention.value;
    els.fAgent.innerHTML = '<option value="">发送者：全部</option>';
    els.fMention.innerHTML = '<option value="">接收者：全部</option>';
    els.fMemberChips.innerHTML = '';

    for (const m of members) {
      const oa = document.createElement('option');
      oa.value = m.name;
      oa.textContent = `来自 ${m.name}`;
      els.fAgent.appendChild(oa);

      const om = document.createElement('option');
      om.value = m.name;
      om.textContent = `提及 @${m.name}`;
      els.fMention.appendChild(om);

      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `chip${state.hiddenSenders.has(m.name) ? ' off' : ''}`;
      chip.textContent = m.name;
      chip.onclick = () => {
        if (state.hiddenSenders.has(m.name)) state.hiddenSenders.delete(m.name);
        else state.hiddenSenders.add(m.name);
        renderFilterControls();
        renderBoard({ force: true });
      };
      els.fMemberChips.appendChild(chip);
    }
    els.fAgent.value = prevA;
    els.fMention.value = prevM;
  }

  function renderBoard({ force = false } = {}) {
    const posts = state.snapshot?.board?.posts || [];
    if (posts.length > 0) {
      els.tabCountFeed.textContent = String(posts.length);
      els.tabCountFeed.classList.remove('hidden');
    } else {
      els.tabCountFeed.classList.add('hidden');
    }

    const q = els.fSearch.value.trim().toLowerCase();
    const agentFilter = els.fAgent.value;
    const mentionFilter = els.fMention.value;
    els.fToggle.classList.toggle('active', Boolean(q || agentFilter || mentionFilter || state.hiddenSenders.size > 0));
    const lastSeq = posts.length > 0 ? posts[posts.length - 1].seq : 0;
    const hiddenKey = Array.from(state.hiddenSenders).sort().join(',');
    const boardKey = `${state.selectedSwarmId}|${posts.length}|${lastSeq}|${state.activeChannel}|${q}|${agentFilter}|${mentionFilter}|${state.highlightSeq}|${hiddenKey}`;
    if (!force && boardKey === state.lastBoardRenderKey) {
      return;
    }
    state.lastBoardRenderKey = boardKey;

    const filtered = posts.filter((p) => {
      if (state.hiddenSenders.has(p.agent)) return false;
      const ch = p.channel || 'main';
      if (state.activeChannel && ch !== state.activeChannel) return false;
      if (agentFilter && p.agent !== agentFilter) return false;
      if (mentionFilter && !String(p.text || '').toLowerCase().includes(`@${mentionFilter.toLowerCase()}`)) return false;
      if (q) {
        const hay = `#${p.seq} ${p.agent} ${ch} ${p.text}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    els.boardFeed.innerHTML = '';
    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = state.selectedSwarmId ? '暂无匹配的消息。' : '请先创建或选择一个蜂群。';
      els.boardFeed.appendChild(empty);
      return;
    }

    let lastSender = null;
    let lastTimeMs = 0;
    let currentGroup = null;

    for (const post of filtered) {
      if (post.control) {
        lastSender = null;
        const ctrl = document.createElement('div');
        ctrl.className = 'msg-control';
        ctrl.dataset.seq = String(post.seq);
        ctrl.textContent = `#${post.seq} ${post.agent}: ${post.text}`;
        els.boardFeed.appendChild(ctrl);
        continue;
      }

      const timeMs = post.time ? new Date(post.time).getTime() : 0;
      const grouped = lastSender === post.agent && timeMs - lastTimeMs < 10 * 60 * 1000 && currentGroup;
      if (!grouped) {
        currentGroup = document.createElement('div');
        currentGroup.className = 'msg-group';
        if (state.highlightSeq && state.highlightSeq === post.seq) {
          currentGroup.classList.add('highlight');
        }
        const avCol = document.createElement('div');
        avCol.className = 'msg-av-col';
        avCol.appendChild(avatarImg(avatarKeyFor(post.agent), { size: 28, cls: 'msg-avatar' }));
        currentGroup.appendChild(avCol);

        const head = document.createElement('div');
        head.className = 'msg-head';
        const left = document.createElement('div');
        left.className = 'msg-left';
        const author = document.createElement('span');
        author.className = 'msg-author';
        author.textContent = post.agent;
        left.appendChild(author);

        if (post.channel && post.channel !== 'main') {
          const chTag = document.createElement('span');
          chTag.className = 'badge badge-muted';
          chTag.textContent = `#${post.channel}`;
          left.appendChild(chTag);
        }

        const timeEl = document.createElement('span');
        timeEl.className = 'msg-time';
        timeEl.title = `#${post.seq} · ${post.time || ''}`;
        timeEl.textContent = `#${post.seq} · ${post.time ? new Date(post.time).toLocaleTimeString() : ''}`;
        head.append(left, timeEl);
        currentGroup.appendChild(head);
        els.boardFeed.appendChild(currentGroup);
      }

      currentGroup.dataset.seq = String(post.seq);
      const body = document.createElement('pre');
      body.className = 'msg-body';
      body.dataset.seq = String(post.seq);
      renderRichPostText(body, post.text);
      currentGroup.appendChild(body);

      lastSender = post.agent;
      lastTimeMs = timeMs;
    }

    if (els.fAutoscroll.checked) {
      els.boardFeed.scrollTop = els.boardFeed.scrollHeight;
      els.btnJumpLatest.classList.add('hidden');
    }
  }

  function renderRoleChips() {
    els.roleChips.innerHTML = '';
    for (const [roleName, entry] of Object.entries(state.presets.roles || {})) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip';
      const m = entry.model || state.presets.default_model || '继承默认';
      chip.textContent = `${roleName} (${m})`;
      chip.onclick = () => {
        els.addWorkerName.value = roleName;
        els.addWorkerRole.value = ['worker', 'verifier', 'narrator', 'monitor'].includes(roleName)
          ? roleName
          : 'worker';
        const chosenModel = entry.model || state.presets.default_model || '';
        els.addWorkerModel.value = chosenModel;
        populateEffortSelect(els.addWorkerEffort, chosenModel, entry.reasoning_effort || state.presets.default_reasoning_effort);
        els.addWorkerMode.value = entry.mode || 'readwrite';
        els.addWorkerWorkspace.value = entry.workspace === 'worktree' ? 'share' : (entry.workspace || 'inherit');
      };
      els.roleChips.appendChild(chip);
    }
  }

  function renderMembers({ force = false } = {}) {
    const members = state.snapshot?.status?.members || [];
    const liveMembers = members.filter((m) => !m.killed);

    if (liveMembers.length > 0) {
      els.tabCountMembers.textContent = String(liveMembers.length);
      els.tabCountMembers.classList.remove('hidden');
    } else {
      els.tabCountMembers.classList.add('hidden');
    }

    if (!force && els.workersList.contains(document.activeElement)) {
      return;
    }

    els.workersList.innerHTML = '';
    const killedMembers = members.filter((m) => m.killed);

    if (killedMembers.length > 0) {
      els.showKilledWrap.classList.remove('hidden');
      els.showKilledLabel.textContent = `显示已终止 (${killedMembers.length})`;
    } else {
      els.showKilledWrap.classList.add('hidden');
    }

    const visible = state.showKilled ? members : liveMembers;
    els.membersSummary.textContent = state.snapshot
      ? `活跃 ${state.snapshot.status.working_count} · 在线 ${liveMembers.length}`
      : '';

    if (!state.selectedSwarmId) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = '请先创建或选择一个蜂群会话。';
      els.workersList.appendChild(empty);
      return;
    }
    if (visible.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = '暂无成员，点击「+ 添加成员」启动 Worker、Narrator 或 Monitor。';
      els.workersList.appendChild(empty);
      return;
    }

    const cardSwarmId = state.snapshot?.status?.swarm_id || state.selectedSwarmId;
    for (const m of visible) {
      const card = document.createElement('div');
      card.className = `worker-card${m.killed ? ' killed' : ''}`;

      const head = document.createElement('div');
      head.className = 'worker-head';
      const left = document.createElement('div');
      left.className = 'title-wrap';
      const avatarEl = memberAvatar(m, 36);
      const name = document.createElement('span');
      name.className = 'worker-name';
      name.textContent = m.name;
      const roleBadge = document.createElement('span');
      roleBadge.className = 'badge badge-muted';
      roleBadge.textContent = m.role;
      const stateBadge = document.createElement('span');
      stateBadge.className =
        m.state === 'error'
          ? 'badge badge-err'
          : m.state === 'working'
            ? 'badge badge-ok animate-shimmer-text'
            : 'badge badge-muted';
      stateBadge.textContent = m.activity ? `${m.state}: ${m.activity}` : m.state;
      left.append(avatarEl, name, roleBadge, stateBadge);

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
      if (!m.killed && m.role !== 'coordinator') {
        const killBtn = document.createElement('button');
        killBtn.type = 'button';
        killBtn.className = 'btn btn-danger btn-sm';
        killBtn.textContent = m.workspace_mode !== 'inherit' ? 'Kill + 清理' : 'Kill';
        killBtn.onclick = async () => {
          if (!cardSwarmId || cardSwarmId !== state.selectedSwarmId) return;
          try {
            await apiJson('/api/swarms/kill', {
              method: 'POST',
              body: JSON.stringify({
                swarm_id: cardSwarmId,
                name: m.name,
                cleanup_worktree: m.workspace_mode !== 'inherit',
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
      const chs = Array.isArray(m.channels) && m.channels.length ? m.channels.join(',') : 'main';
      const parts = [
        `模型: ${m.model}`,
        `工作区: ${m.workspace_mode}`,
        `频道: ${chs}`,
        `步数: ${m.steps}`,
        `发言: ${m.posts_count}`,
        `未读: ${m.unread}`,
        `Tokens: ${m.usage?.total_tokens || 0}`,
      ];
      if (m.route?.served || m.route?.model) parts.push(`路由: ${m.route.served || m.route.model}`);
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

      if (!isNativeWorker && m.backend !== 'coordinator' && m.backend !== 'monitor' && !m.killed && m.state !== 'working') {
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
          if (!cardSwarmId || cardSwarmId !== state.selectedSwarmId) return;
          try {
            swapBtn.disabled = true;
            await apiJson('/api/swarms/model', {
              method: 'POST',
              body: JSON.stringify({
                swarm_id: cardSwarmId,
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

  function renderGraph() {
    const svg = els.graphSvg;
    svg.innerHTML = '';
    const snap = state.snapshot;
    if (!snap) return;

    const allPosts = (snap.board?.posts || []).filter((p) => !p.control);
    const maxIdx = allPosts.length;
    els.replaySlider.max = String(maxIdx);
    if (state.replayLive) {
      state.replayIndex = maxIdx;
    } else if (state.replayIndex > maxIdx) {
      state.replayIndex = maxIdx;
    }
    els.replaySlider.value = String(state.replayIndex);
    const pct = maxIdx > 0 ? Math.round((state.replayIndex / maxIdx) * 100) : 100;
    els.replaySlider.style.setProperty('--pct', `${pct}%`);
    els.replayLive.className = `pill-btn${state.replayLive ? ' on' : ''}`;

    const slicedPosts = allPosts.slice(0, state.replayIndex);
    if (state.replayLive || state.replayIndex === 0) {
      els.replayLabel.textContent = `Live · ${maxIdx} 条消息`;
      els.replayCaption.classList.add('hidden');
    } else {
      const cur = slicedPosts[slicedPosts.length - 1];
      els.replayLabel.textContent = `回放 ${state.replayIndex}/${maxIdx}`;
      els.replayCaption.textContent = cur ? `#${cur.seq} ${cur.agent}: ${String(cur.text || '').slice(0, 140)}` : '';
      els.replayCaption.classList.remove('hidden');
    }

    const activeAgents = new Set(slicedPosts.map((p) => p.agent));
    let members = snap.status.members || [];
    if (els.gHideInactive.checked) {
      members = members.filter((m) => !m.killed && activeAgents.has(m.name));
    }
    if (members.length === 0) return;

    const W = 680;
    const H = 340;
    const cx = W / 2;
    const cy = H / 2;
    const rx = Math.min(240, 120 + members.length * 16);
    const ry = Math.min(125, 70 + members.length * 10);

    const defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
    const marker = document.createElementNS('http://www.w3.org/2000/svg', 'marker');
    marker.setAttribute('id', 'arrow');
    marker.setAttribute('viewBox', '0 0 10 10');
    marker.setAttribute('refX', '9');
    marker.setAttribute('refY', '5');
    marker.setAttribute('markerWidth', '6');
    marker.setAttribute('markerHeight', '6');
    marker.setAttribute('orient', 'auto-start-reverse');
    const arrowPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    arrowPath.setAttribute('d', 'M 0 1 L 10 5 L 0 9 z');
    arrowPath.setAttribute('fill', 'currentColor');
    marker.appendChild(arrowPath);
    defs.appendChild(marker);
    svg.appendChild(defs);

    const coords = new Map();
    members.forEach((m, idx) => {
      const angle = (Math.PI * 2 * idx) / members.length - Math.PI / 2;
      coords.set(m.name, {
        x: members.length === 1 ? cx : cx + Math.cos(angle) * rx,
        y: members.length === 1 ? cy : cy + Math.sin(angle) * ry,
        member: m,
      });
    });

    // Compute edges up to slicedPosts
    const rosterSet = new Set(members.map((m) => m.name));
    const edgeCounts = new Map();
    for (const p of slicedPosts) {
      if (!rosterSet.has(p.agent)) continue;
      const lower = String(p.text || '').toLowerCase();
      const hasAll = /(?:^|[\s(])@all(?![a-z0-9_-])/i.test(lower);
      for (const target of rosterSet) {
        if (target === p.agent) continue;
        const directRe = new RegExp(`(?:^|[\\s(])@${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9_-])`, 'i');
        if (directRe.test(lower)) {
          const k = `${p.agent}->${target}:0`;
          edgeCounts.set(k, { from: p.agent, to: target, viaAll: false, count: (edgeCounts.get(k)?.count || 0) + 1 });
        } else if (hasAll && els.gExpandAll.checked) {
          const k = `${p.agent}->${target}:1`;
          edgeCounts.set(k, { from: p.agent, to: target, viaAll: true, count: (edgeCounts.get(k)?.count || 0) + 1 });
        }
      }
    }

    for (const e of edgeCounts.values()) {
      const a = coords.get(e.from);
      const b = coords.get(e.to);
      if (!a || !b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.hypot(dx, dy) || 1;
      const pad = 30;
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      line.setAttribute('x1', String(a.x + (dx / dist) * pad));
      line.setAttribute('y1', String(a.y + (dy / dist) * pad));
      line.setAttribute('x2', String(b.x - (dx / dist) * pad));
      line.setAttribute('y2', String(b.y - (dy / dist) * pad));
      line.setAttribute('stroke', 'currentColor');
      line.setAttribute('stroke-opacity', e.viaAll ? '0.3' : '0.65');
      line.setAttribute('stroke-width', String(Math.min(4, 1 + e.count * 0.6)));
      if (e.viaAll) line.setAttribute('stroke-dasharray', '4 3');
      line.setAttribute('marker-end', 'url(#arrow)');
      svg.appendChild(line);
    }

    for (const [name, pos] of coords.entries()) {
      const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      const R = 22;
      const ring = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      ring.setAttribute('cx', String(pos.x));
      ring.setAttribute('cy', String(pos.y));
      ring.setAttribute('r', String(R + 2));
      ring.setAttribute('fill', 'var(--ms-card)');
      const st = pos.member.killed ? 'killed' : pos.member.state;
      ring.setAttribute(
        'stroke',
        st === 'working' ? 'var(--ms-success)' : st === 'error' ? 'var(--ms-error)' : 'var(--ms-border)',
      );
      ring.setAttribute('stroke-width', st === 'working' || st === 'error' ? '2.5' : '1');
      if (st === 'working') ring.setAttribute('class', 'graph-ring-working');

      const img = document.createElementNS('http://www.w3.org/2000/svg', 'image');
      img.setAttribute('href', `/avatars/${pos.member.avatar || avatarKeyFor(name)}-avatar.png`);
      img.setAttribute('x', String(pos.x - R));
      img.setAttribute('y', String(pos.y - R));
      img.setAttribute('width', String(R * 2));
      img.setAttribute('height', String(R * 2));
      if (st === 'killed') img.setAttribute('opacity', '0.4');

      const txt = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      txt.setAttribute('x', String(pos.x));
      txt.setAttribute('y', String(pos.y + R + 14));
      txt.setAttribute('text-anchor', 'middle');
      txt.setAttribute('font-size', '11');
      txt.setAttribute('font-family', 'var(--ms-mono)');
      txt.setAttribute('fill', 'var(--ms-fg)');
      txt.setAttribute('stroke', 'var(--ms-card)');
      txt.setAttribute('stroke-width', '3.5');
      txt.setAttribute('paint-order', 'stroke');
      txt.setAttribute('stroke-linejoin', 'round');
      txt.textContent = name;
      const tip = document.createElementNS('http://www.w3.org/2000/svg', 'title');
      tip.textContent = `${name} · ${pos.member.role} · ${st}`;
      g.append(tip, ring, img, txt);
      svg.appendChild(g);
    }
  }

  function renderModelsTab() {
    populateModelSelect(els.defaultModel, state.presets.default_model, {
      allowEmpty: true,
      emptyLabel: '— 请选择默认模型 —',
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
    for (const [roleName, entry] of Object.entries(state.presets.roles || {})) {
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
        renderModelsTab();
        renderRoleChips();
      };
      head.append(title, delBtn);

      const row1 = document.createElement('div');
      row1.className = 'grid-2';
      const mf = document.createElement('label');
      mf.className = 'field';
      mf.innerHTML = '<span class="field-label">模型</span>';
      const ms = document.createElement('select');
      ms.className = 'select';
      populateModelSelect(ms, entry.model, { allowEmpty: true });
      mf.appendChild(ms);

      const ef = document.createElement('label');
      ef.className = 'field';
      ef.innerHTML = '<span class="field-label">推理强度</span>';
      const es = document.createElement('select');
      es.className = 'select';
      populateEffortSelect(es, entry.model || state.presets.default_model, entry.reasoning_effort);
      ef.appendChild(es);

      ms.onchange = () => {
        entry.model = ms.value;
        populateEffortSelect(es, entry.model || state.presets.default_model, entry.reasoning_effort);
        entry.reasoning_effort = es.value;
      };
      es.onchange = () => {
        entry.reasoning_effort = es.value;
      };
      row1.append(mf, ef);

      const row2 = document.createElement('div');
      row2.className = 'grid-2';
      const modF = document.createElement('label');
      modF.className = 'field';
      modF.innerHTML = '<span class="field-label">权限模式</span>';
      const modS = document.createElement('select');
      modS.className = 'select';
      [['readwrite', 'readwrite（可读写）'], ['readonly', 'readonly（只读）']].forEach(([v, t]) => {
        const o = document.createElement('option');
        o.value = v;
        o.textContent = t;
        modS.appendChild(o);
      });
      modS.value = entry.mode || 'readwrite';
      modS.onchange = () => { entry.mode = modS.value; };
      modF.appendChild(modS);

      const wsF = document.createElement('label');
      wsF.className = 'field';
      wsF.innerHTML = '<span class="field-label">工作区模式</span>';
      const wsS = document.createElement('select');
      wsS.className = 'select';
      [['inherit', 'inherit（共享）'], ['share', 'share（Worktree）'], ['branch', 'branch（独立 Clone）']].forEach(([v, t]) => {
        const o = document.createElement('option');
        o.value = v;
        o.textContent = t;
        wsS.appendChild(o);
      });
      wsS.value = entry.workspace === 'worktree' ? 'share' : (entry.workspace || 'inherit');
      wsS.onchange = () => { entry.workspace = wsS.value; };
      wsF.appendChild(wsS);

      row2.append(modF, wsF);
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
      detail.textContent = q.error
        ? q.error
        : Array.isArray(q.windows) && q.windows.length
          ? q.windows.slice(0, 2).map((w) => `${w.name}: ${w.display || (typeof w.remaining === 'number' ? `余 ${Math.round(w.remaining)}%` : '')}`).join(' · ')
          : (q.plan || q.kind || q.provider);
      item.append(top, detail);
      els.quotasList.appendChild(item);
    }
  }

  function renderRaw() {
    const content = state.rawFiles?.[state.activeRawKey] || '';
    els.rawContent.textContent = content || '(空)';
  }

  async function syncSwarmsList({ autoSwitchNew = true } = {}) {
    const listRes = await apiJson(`/api/swarms${convQuery()}`);
    const nextSwarms = Array.isArray(listRes.swarms) ? listRes.swarms : [];
    state.totalSwarms = Number.isFinite(listRes.total_swarms) ? listRes.total_swarms : nextSwarms.length;
    const brandNew = nextSwarms.filter((s) => !state.knownSwarmIds.has(s.swarm_id));

    state.swarms = nextSwarms;
    for (const s of nextSwarms) {
      state.knownSwarmIds.add(s.swarm_id);
    }

    let changed = false;
    if (nextSwarms.length === 0) {
      if (state.selectedSwarmId || state.snapshot) {
        state.selectedSwarmId = '';
        state.activeChannel = '';
        changed = true;
      }
    } else if (!state.selectedSwarmId) {
      state.selectedSwarmId = nextSwarms[0].swarm_id;
      state.activeChannel = '';
      changed = true;
    } else if (autoSwitchNew && brandNew.length > 0) {
      state.selectedSwarmId = brandNew[0].swarm_id;
      state.activeChannel = '';
      changed = true;
      showToast(`已发现新蜂群: ${brandNew[0].title}`);
    } else if (!nextSwarms.some((s) => s.swarm_id === state.selectedSwarmId)) {
      state.selectedSwarmId = nextSwarms[0].swarm_id;
      state.activeChannel = '';
      changed = true;
    }

    renderSwarmSelector();
    return { changed, selectedSwarmId: state.selectedSwarmId };
  }

  async function refreshCurrentSwarm({ fromPoll = false, force = false } = {}) {
    const forceRender = force || !fromPoll;
    const targetSwarmId = state.selectedSwarmId;
    const gen = ++state.snapshotGen;
    if (!targetSwarmId) {
      state.snapshot = null;
      renderHeader();
      renderOverview();
      renderChannelControls();
      renderFilterControls();
      renderBoard({ force: forceRender });
      renderMembers({ force: forceRender });
      renderGraph();
      renderDotCompanion();
      return;
    }
    try {
      const nextSnapshot = await apiJson(`/api/swarm?swarm_id=${encodeURIComponent(targetSwarmId)}&since=0`);
      if (gen !== state.snapshotGen || targetSwarmId !== state.selectedSwarmId) {
        return;
      }
      state.snapshot = nextSnapshot;
      renderHeader();
      renderOverview();
      renderChannelControls();
      renderFilterControls();
      renderBoard({ force: forceRender });
      renderMembers({ force: forceRender });
      renderGraph();
      renderDotCompanion();
      if (state.activeTab === 'raw') {
        const rawRes = await apiJson(`/api/swarm/raw?swarm_id=${encodeURIComponent(targetSwarmId)}`);
        if (gen !== state.snapshotGen || targetSwarmId !== state.selectedSwarmId) {
          return;
        }
        state.rawFiles = rawRes.raw || { members: '', board: '', view: '' };
        renderRaw();
      }
    } catch (err) {
      if (gen !== state.snapshotGen || targetSwarmId !== state.selectedSwarmId) {
        return;
      }
      if (!fromPoll) showToast(`刷新蜂群失败: ${err.message}`);
    }
  }

  async function loadBootstrap() {
    try {
      const data = await apiJson(`/api/bootstrap${convQuery()}`);
      state.gateway = data.gateway || '';
      state.hello = data.hello || null;
      state.gatewayError = data.gateway_error || null;
      state.models = Array.isArray(data.models) ? data.models : [];
      state.quotas = Array.isArray(data.quotas) ? data.quotas : [];
      state.presets = data.presets || { default_model: '', default_reasoning_effort: '', roles: {} };
      state.swarms = Array.isArray(data.swarms) ? data.swarms : [];
      state.totalSwarms = Number.isFinite(data.total_swarms) ? data.total_swarms : state.swarms.length;
      state.avatars = Array.isArray(data.avatars) ? data.avatars : [];
      state.knownSwarmIds = new Set(state.swarms.map((s) => s.swarm_id));
      if (state.swarms.length === 0) {
        state.selectedSwarmId = '';
        state.snapshot = null;
      }
      state.lastSwarmOptionsKey = '';
      state.lastBoardRenderKey = '';
      state.lastMembersRenderKey = '';

      renderHeader();
      renderSwarmSelector();
      renderModelsTab();
      renderRoleChips();
      renderAvatarControls();
      populateModelSelect(els.addWorkerModel, els.addWorkerModel.value || state.presets.default_model, { allowEmpty: true });
      populateEffortSelect(els.addWorkerEffort, els.addWorkerModel.value || state.presets.default_model, els.addWorkerEffort.value);
      await refreshCurrentSwarm({ force: true });
    } catch (err) {
      if (els.gwBadgeText) els.gwBadgeText.textContent = '加载失败';
      els.gwBadge.className = 'live warn';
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
    if (tabName === 'raw' && state.selectedSwarmId) {
      refreshCurrentSwarm();
    }
  }

  for (const tab of els.tabs) {
    tab.addEventListener('click', () => switchTab(tab.dataset.tab));
  }

  els.btnRefresh.addEventListener('click', () => loadBootstrap());
  if (els.btnScopeToggle) {
    els.btnScopeToggle.addEventListener('click', async () => {
      state.scopeAll = !state.scopeAll;
      await loadBootstrap();
    });
  }

  els.swarmSelect.addEventListener('change', async () => {
    state.selectedSwarmId = els.swarmSelect.value;
    state.activeChannel = '';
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
          conversation_id: currentConv() || undefined,
        }),
      });
      els.newSwarmForm.classList.add('hidden');
      els.newSwarmTitle.value = '';
      const listRes = await apiJson(`/api/swarms${convQuery()}`);
      state.swarms = listRes.swarms || [];
      for (const s of state.swarms) state.knownSwarmIds.add(s.swarm_id);
      state.selectedSwarmId = created.swarm_id;
      renderSwarmSelector();
      await refreshCurrentSwarm({ force: true });
      showToast(`已创建蜂群 ${created.title}`);
    } catch (err) {
      showToast(`创建失败: ${err.message}`);
    } finally {
      els.btnCreateSwarm.disabled = false;
    }
  });

  // Overview feedback
  els.btnSendFeedback.addEventListener('click', async () => {
    if (!state.selectedSwarmId) {
      showToast('请先选择一个蜂群');
      return;
    }
    const text = els.ovFeedbackInput.value.trim();
    if (!text) return;
    try {
      els.btnSendFeedback.disabled = true;
      await apiJson('/api/swarms/feedback', {
        method: 'POST',
        body: JSON.stringify({
          swarm_id: state.selectedSwarmId,
          text,
          is_default: els.ovFeedbackDefault.checked,
        }),
      });
      els.ovFeedbackInput.value = '';
      showToast('已发送视图反馈给 Narrator');
      await refreshCurrentSwarm();
    } catch (err) {
      showToast(`发送失败: ${err.message}`);
    } finally {
      els.btnSendFeedback.disabled = false;
    }
  });

  // Board filters & channel creation
  els.fToggle.addEventListener('click', () => {
    const open = els.filters.classList.toggle('hidden');
    els.fToggle.setAttribute('aria-expanded', open ? 'false' : 'true');
  });
  els.fSearch.addEventListener('input', () => renderBoard({ force: true }));
  els.fAgent.addEventListener('change', () => renderBoard({ force: true }));
  els.fMention.addEventListener('change', () => renderBoard({ force: true }));
  els.fAutoscroll.addEventListener('change', () => renderBoard({ force: true }));
  els.boardFeed.addEventListener('scroll', () => {
    const nearBottom = els.boardFeed.scrollHeight - els.boardFeed.scrollTop - els.boardFeed.clientHeight < 40;
    els.btnJumpLatest.classList.toggle('hidden', nearBottom);
  });
  els.btnJumpLatest.addEventListener('click', () => {
    els.fAutoscroll.checked = true;
    els.boardFeed.scrollTop = els.boardFeed.scrollHeight;
    els.btnJumpLatest.classList.add('hidden');
  });

  els.btnCancelChannel.addEventListener('click', () => els.newChannelForm.classList.add('hidden'));
  els.btnConfirmChannel.addEventListener('click', async () => {
    const name = els.newChannelName.value.trim().toLowerCase();
    if (!name || !state.selectedSwarmId) return;
    try {
      await apiJson('/api/swarms/channel', {
        method: 'POST',
        body: JSON.stringify({
          swarm_id: state.selectedSwarmId,
          op: 'create',
          channel: name,
          topic: els.newChannelTopic.value.trim(),
        }),
      });
      els.newChannelName.value = '';
      els.newChannelTopic.value = '';
      els.newChannelForm.classList.add('hidden');
      state.activeChannel = name;
      await refreshCurrentSwarm();
      showToast(`已创建频道 #${name}`);
    } catch (err) {
      showToast(`创建频道失败: ${err.message}`);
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
        body: JSON.stringify({
          swarm_id: state.selectedSwarmId,
          text,
          channel: els.boardChannelSelect.value || 'main',
        }),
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

  // Members drawer
  els.btnToggleAddMember.addEventListener('click', () => els.addMemberDrawer.classList.toggle('hidden'));
  els.btnCancelAddMember.addEventListener('click', () => els.addMemberDrawer.classList.add('hidden'));
  els.mShowKilled.addEventListener('change', () => {
    state.showKilled = els.mShowKilled.checked;
    renderMembers({ force: true });
  });
  els.addWorkerModel.addEventListener('change', () => {
    populateEffortSelect(els.addWorkerEffort, els.addWorkerModel.value || state.presets.default_model, els.addWorkerEffort.value);
  });
  els.addWorkerRole.addEventListener('change', () => {
    const r = els.addWorkerRole.value;
    if (r === 'narrator' || r === 'monitor' || r === 'verifier') {
      els.addWorkerMode.value = 'readonly';
    } else {
      els.addWorkerMode.value = 'readwrite';
    }
    if ((r === 'narrator' || r === 'monitor') && !els.addWorkerName.value.trim()) {
      els.addWorkerName.value = r;
    }
  });

  els.btnAddWorker.addEventListener('click', async () => {
    if (!state.selectedSwarmId) {
      showToast('请先创建或选择一个蜂群');
      return;
    }
    const name = els.addWorkerName.value.trim();
    const role = els.addWorkerRole.value;
    const brief = els.addWorkerBrief.value.trim() || (role === 'narrator' ? 'Maintain Overview view.json' : role === 'monitor' ? 'Watch for stalls' : '');
    if (!name || !brief) {
      showToast('请填写成员名称与任务说明');
      return;
    }
    const channels = els.addWorkerChannels.value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      els.btnAddWorker.disabled = true;
      await apiJson('/api/swarms/add', {
        method: 'POST',
        body: JSON.stringify({
          swarm_id: state.selectedSwarmId,
          name,
          role,
          model: els.addWorkerModel.value || undefined,
          reasoning_effort: els.addWorkerEffort.value || undefined,
          mode: els.addWorkerMode.value,
          workspace: els.addWorkerWorkspace.value,
          channels,
          brief,
          avatar: els.addWorkerAvatar?.value || undefined,
        }),
      });
      els.addWorkerBrief.value = '';
      els.addMemberDrawer.classList.add('hidden');
      showToast(`已添加 ${name}`);
      await refreshCurrentSwarm();
    } catch (err) {
      showToast(`添加失败: ${err.message}`);
    } finally {
      els.btnAddWorker.disabled = false;
    }
  });

  const ICON_PLAY = '<svg class="icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path class="fill" d="M4.5 3.2v9.6a.4.4 0 0 0 .62.33l7.2-4.8a.4.4 0 0 0 0-.66l-7.2-4.8a.4.4 0 0 0-.62.33z"/></svg>';
  const ICON_PAUSE = '<svg class="icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><rect class="fill" x="4" y="3.5" width="3" height="9" rx="0.8"/><rect class="fill" x="9" y="3.5" width="3" height="9" rx="0.8"/></svg>';

  // Graph replay controls
  function stopReplay() {
    state.replayPlaying = false;
    els.replayPlay.innerHTML = ICON_PLAY;
    clearInterval(state.replayTimer);
    state.replayTimer = null;
  }
  els.replayStart.addEventListener('click', () => {
    stopReplay();
    state.replayLive = false;
    state.replayIndex = 0;
    renderGraph();
  });
  els.replayBack.addEventListener('click', () => {
    stopReplay();
    state.replayLive = false;
    state.replayIndex = Math.max(0, state.replayIndex - 1);
    renderGraph();
  });
  els.replayFwd.addEventListener('click', () => {
    stopReplay();
    const max = Number(els.replaySlider.max) || 0;
    state.replayLive = false;
    state.replayIndex = Math.min(max, state.replayIndex + 1);
    renderGraph();
  });
  els.replayLive.addEventListener('click', () => {
    stopReplay();
    state.replayLive = true;
    renderGraph();
  });
  els.replaySlider.addEventListener('input', () => {
    stopReplay();
    state.replayLive = false;
    state.replayIndex = Number(els.replaySlider.value) || 0;
    renderGraph();
  });
  els.replayPlay.addEventListener('click', () => {
    if (state.replayPlaying) {
      stopReplay();
      return;
    }
    const max = Number(els.replaySlider.max) || 0;
    if (max === 0) return;
    if (state.replayLive || state.replayIndex >= max) {
      state.replayLive = false;
      state.replayIndex = 0;
    }
    state.replayPlaying = true;
    els.replayPlay.innerHTML = ICON_PAUSE;
    const speed = Number(els.replaySpeed.value) || 1;
    state.replayTimer = setInterval(() => {
      const m = Number(els.replaySlider.max) || 0;
      if (state.replayIndex >= m) {
        stopReplay();
        state.replayLive = true;
        renderGraph();
        return;
      }
      state.replayIndex += 1;
      renderGraph();
    }, Math.max(120, Math.round(900 / speed)));
  });
  els.gHideInactive.addEventListener('change', () => renderGraph());
  els.gExpandAll.addEventListener('change', () => renderGraph());

  // Models & Presets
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
      state.presets.roles[clean] = { model: '', reasoning_effort: '', mode: 'readwrite', workspace: 'inherit' };
    }
    els.newRoleRow.classList.add('hidden');
    els.newRoleName.value = '';
    renderModelsTab();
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
        '除模型按上述预设自由混搭（antigravity/* 走内置 Gemini，其余走 Magpie 网关）外，其余蜂群编排请按原生蜂群工作流（title / channels / narrator / monitor / [done]）执行。',
      ].join('\n');
      await window.sidecar.agent.sendMessage(msg);
      showToast('已保存并发送到当前对话');
    } catch (err) {
      showToast(`发送失败: ${err.message}`);
    }
  });

  // Raw tab
  for (const btn of els.rawBtns) {
    btn.addEventListener('click', () => {
      state.activeRawKey = btn.dataset.raw;
      for (const b of els.rawBtns) b.classList.toggle('active', b === btn);
      renderRaw();
    });
  }
  els.btnRawCopy.addEventListener('click', async () => {
    const text = state.rawFiles?.[state.activeRawKey] || '';
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      showToast(`已复制 ${state.activeRawKey}`);
    } catch {
      showToast('复制失败');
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

  async function runPollTick() {
    if (document.hidden || state.pollBusy) return;
    state.pollBusy = true;
    try {
      const { changed } = await syncSwarmsList({ autoSwitchNew: true });
      if (
        changed ||
        (state.selectedSwarmId && ['overview', 'feed', 'members', 'graph', 'raw'].includes(state.activeTab))
      ) {
        await refreshCurrentSwarm({ fromPoll: true, force: changed });
      }
    } catch {
      // Transient polling errors are ignored and retried next tick
    } finally {
      state.pollBusy = false;
    }
  }

  function startPolling() {
    clearInterval(state.pollTimer);
    state.pollTimer = setInterval(runPollTick, 2500);
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) runPollTick();
  });
  window.addEventListener('focus', () => {
    runPollTick();
  });

  const pipImgCache = new Map();
  let dotCollapsed = true;
  let dotUserToggled = false;
  let lastDotSummary = null;

  function loadPipImg(src) {
    if (pipImgCache.has(src)) return pipImgCache.get(src);
    const img = new Image();
    img.src = src;
    pipImgCache.set(src, img);
    return img;
  }

  function wrapCanvasText(ctx, text, maxWidth, maxLines) {
    const lines = [];
    let current = '';
    for (const ch of String(text || '')) {
      const next = current + ch;
      if (ctx.measureText(next).width > maxWidth && current) {
        lines.push(current);
        current = ch;
        if (lines.length >= maxLines) break;
      } else {
        current = next;
      }
    }
    if (current && lines.length < maxLines) lines.push(current);
    return lines;
  }

  function summarizeDot(snap) {
    if (!snap) {
      return {
        hasSwarm: false,
        title: 'Dot 协作伙伴',
        sub: currentConv() ? '当前对话待命中' : '暂无蜂群',
        pct: 0,
        label: '等待蜂群任务',
        mascotKey: 'mascot-idle',
        workingCount: 0,
        members: [],
        tickerAgent: '',
        tickerSeq: 0,
        tickerText: '启动蜂群后，这里会实时播报成员进度与动态。',
      };
    }
    const members = (snap.status?.members || []).filter((m) => !m.killed);
    const nonCoord = members.filter((m) => m.role !== 'coordinator');
    const working = nonCoord.filter((m) => m.state === 'working');
    const errored = nonCoord.filter((m) => m.state === 'error');
    const posts = (snap.board?.posts || []).filter((p) => !p.control);
    const viewJson = snap.overview?.json;
    const isDone = posts.some((p) => p.agent === 'coordinator' && /^\s*\[done\]/i.test(p.text || ''));

    let pct = 0;
    if (isDone) {
      pct = 100;
    } else if (Array.isArray(viewJson?.workstreams) && viewJson.workstreams.length > 0) {
      let sum = 0;
      for (const ws of viewJson.workstreams) {
        if (ws.state === 'done') sum += 1;
        else if (ws.progress?.total > 0) sum += Math.min(1, ws.progress.done / ws.progress.total);
        else if (ws.state === 'active') sum += 0.45;
      }
      pct = Math.round((sum / viewJson.workstreams.length) * 100);
    } else if (nonCoord.length > 0) {
      const doneWorkers = nonCoord.filter((m) => m.state === 'waiting' && m.posts_count > 0).length;
      pct = Math.min(95, Math.max(working.length > 0 ? 15 : 0, Math.round((doneWorkers / nonCoord.length) * 100)));
    }

    const mascotKey = errored.length > 0 ? 'mascot-error' : isDone ? 'mascot-done' : working.length > 0 ? 'mascot-working' : 'mascot-idle';
    const lastPost = posts[posts.length - 1];
    const label = isDone
      ? '协作已完成'
      : errored.length > 0
        ? `${errored.length} 个成员异常`
        : working.length > 0
          ? `${working.map((m) => m.name).slice(0, 2).join(', ')} 正在执行…`
          : `在线 ${nonCoord.length} · #${snap.status?.head || 0}`;

    return {
      hasSwarm: true,
      title: snap.status?.title || 'Magpie Swarm',
      sub: viewJson?.phase?.label || (working.length > 0 ? `运行中 (${working.length})` : isDone ? '已完成' : '待命'),
      pct,
      label,
      mascotKey,
      workingCount: working.length,
      members,
      tickerAgent: lastPost?.agent || '',
      tickerSeq: lastPost?.seq || 0,
      tickerText: lastPost ? String(lastPost.text || '').replace(/\s+/g, ' ').slice(0, 120) : '暂无消息板动态',
    };
  }

  function drawPipFrame(s) {
    if (!els.pipCanvas || !s) return;
    const ctx = els.pipCanvas.getContext('2d');
    const W = els.pipCanvas.width;
    const H = els.pipCanvas.height;
    ctx.fillStyle = '#111216';
    ctx.fillRect(0, 0, W, H);
    const bgImg = loadPipImg('/avatars/honeycomb-bg.jpg');
    if (bgImg.complete && bgImg.naturalWidth > 0) {
      ctx.drawImage(bgImg, 0, 0, W, H);
    }

    const av = loadPipImg(`/avatars/${s.mascotKey}.png`);
    if (av.complete && av.naturalWidth > 0) {
      ctx.drawImage(av, 32, 26, 96, 96);
    }
    ctx.fillStyle = '#f5f1ea';
    ctx.font = '600 30px system-ui, sans-serif';
    ctx.fillText(String(s.title).slice(0, 22), 146, 64);
    ctx.fillStyle = '#fbbf24';
    ctx.font = '500 22px system-ui, sans-serif';
    ctx.fillText(`${s.sub} · ${s.pct}%`, 146, 102);

    ctx.fillStyle = 'rgba(255,255,255,0.12)';
    ctx.beginPath();
    ctx.roundRect(36, 144, W - 72, 14, 7);
    ctx.fill();
    ctx.fillStyle = '#f59e0b';
    ctx.beginPath();
    ctx.roundRect(36, 144, Math.max(14, Math.round(((W - 72) * s.pct) / 100)), 14, 7);
    ctx.fill();

    s.members.slice(0, 8).forEach((m, i) => {
      const x = 36 + i * 72;
      const img = loadPipImg(`/avatars/${m.avatar || 'same'}-avatar.png`);
      if (img.complete && img.naturalWidth > 0) {
        ctx.drawImage(img, x, 182, 56, 56);
      }
      ctx.beginPath();
      ctx.arc(x + 48, 230, 8, 0, Math.PI * 2);
      ctx.fillStyle = m.state === 'working' ? '#4ade80' : m.state === 'error' ? '#f87171' : '#9a9183';
      ctx.fill();
    });

    ctx.fillStyle = 'rgba(17, 18, 22, 0.78)';
    ctx.beginPath();
    ctx.roundRect(36, 262, W - 72, 136, 16);
    ctx.fill();
    ctx.fillStyle = '#fbbf24';
    ctx.font = '600 22px system-ui, sans-serif';
    ctx.fillText(s.tickerAgent ? `@${s.tickerAgent}` : 'Live', 56, 300);
    ctx.fillStyle = '#dfd8cc';
    ctx.font = '400 22px system-ui, sans-serif';
    const lines = wrapCanvasText(ctx, s.tickerText, W - 112, 2);
    lines.forEach((ln, idx) => ctx.fillText(ln, 56, 338 + idx * 34));
  }

  let docPipWindow = null;

  function syncDocPip(s) {
    if (!docPipWindow || docPipWindow.closed || !s) return;
    const d = docPipWindow.document;
    const mascotEl = d.getElementById('docpip-mascot');
    const titleEl = d.getElementById('docpip-title');
    const subEl = d.getElementById('docpip-sub');
    const labelEl = d.getElementById('docpip-label');
    const pctEl = d.getElementById('docpip-pct');
    const fillEl = d.getElementById('docpip-fill');
    const crewEl = d.getElementById('docpip-crew');
    const tickerEl = d.getElementById('docpip-ticker');
    if (mascotEl) mascotEl.src = new URL(`/avatars/${s.mascotKey}.png`, location.origin).href;
    if (titleEl) titleEl.textContent = s.title;
    if (subEl) subEl.textContent = s.sub;
    if (labelEl) labelEl.textContent = s.label;
    if (pctEl) pctEl.textContent = `${s.pct}%`;
    if (fillEl) fillEl.style.width = `${s.pct}%`;
    if (crewEl) {
      crewEl.innerHTML = '';
      for (const m of s.members.slice(0, 6)) {
        crewEl.appendChild(memberAvatar(m, 26));
      }
    }
    if (tickerEl) {
      tickerEl.innerHTML = '';
      if (s.tickerAgent) {
        const b = d.createElement('b');
        b.textContent = `@${s.tickerAgent}: `;
        tickerEl.appendChild(b);
      }
      tickerEl.appendChild(d.createTextNode(s.tickerText));
    }
  }

  function applyDotCollapse() {
    if (!els.dotOrb || !els.dotCard) return;
    els.dotOrb.classList.toggle('hidden', !dotCollapsed);
    els.dotCard.classList.toggle('hidden', dotCollapsed);
  }

  function renderDotCompanion() {
    if (!els.dotDock) return;
    const s = summarizeDot(state.snapshot);
    lastDotSummary = s;
    if (!dotUserToggled) {
      dotCollapsed = !s.hasSwarm;
    }
    applyDotCollapse();

    if (els.dotOrbImg) els.dotOrbImg.src = `/avatars/${s.mascotKey}.png`;
    if (els.dotOrbBadge) {
      if (s.workingCount > 0) {
        els.dotOrbBadge.textContent = String(s.workingCount);
        els.dotOrbBadge.classList.remove('hidden');
      } else {
        els.dotOrbBadge.classList.add('hidden');
      }
    }
    if (els.dotMascot) els.dotMascot.src = `/avatars/${s.mascotKey}.png`;
    if (els.dotTitle) els.dotTitle.textContent = s.title;
    if (els.dotSub) els.dotSub.textContent = s.sub;
    if (els.dotProgressLabel) els.dotProgressLabel.textContent = s.label;
    if (els.dotProgressPct) els.dotProgressPct.textContent = `${s.pct}%`;
    if (els.dotProgressFill) els.dotProgressFill.style.width = `${s.pct}%`;

    if (els.dotCrew) {
      els.dotCrew.innerHTML = '';
      for (const m of s.members.slice(0, 6)) {
        els.dotCrew.appendChild(memberAvatar(m, 26));
      }
    }
    if (els.dotTicker) {
      els.dotTicker.innerHTML = '';
      if (s.tickerAgent) {
        const b = document.createElement('b');
        b.textContent = `@${s.tickerAgent}: `;
        els.dotTicker.appendChild(b);
      }
      els.dotTicker.appendChild(document.createTextNode(s.tickerText));
    }
    if (els.pipVideo && document.pictureInPictureElement === els.pipVideo) {
      drawPipFrame(s);
    }
    syncDocPip(s);
  }

  if (els.dotOrb) {
    els.dotOrb.addEventListener('click', () => {
      dotUserToggled = true;
      dotCollapsed = false;
      applyDotCollapse();
    });
  }
  if (els.dotCollapse) {
    els.dotCollapse.addEventListener('click', () => {
      dotUserToggled = true;
      dotCollapsed = true;
      applyDotCollapse();
    });
  }
  if (els.btnToggleDot) {
    els.btnToggleDot.addEventListener('click', () => {
      dotUserToggled = true;
      dotCollapsed = !dotCollapsed;
      if (els.dotDock) {
        els.dotDock.classList.remove('hidden');
        els.dotDock.style.left = '';
        els.dotDock.style.top = '';
        els.dotDock.style.right = '12px';
        els.dotDock.style.bottom = '12px';
      }
      applyDotCollapse();
    });
  }
  if (els.dotTicker) {
    els.dotTicker.addEventListener('click', () => {
      if (lastDotSummary?.tickerSeq) jumpToSeq(lastDotSummary.tickerSeq);
    });
  }
  async function openDesktopPopout() {
    const conv = state.scopeAll ? '' : currentConv();
    try {
      const res = await apiJson('/api/dot/popout', {
        method: 'POST',
        body: JSON.stringify({ conversation_id: conv || undefined }),
      });
      if (res?.launched) {
        showToast('已弹出独立桌面迷你小窗（收起侧边栏仍可见）');
        return;
      }
      if (res?.url) {
        window.open(res.url, 'magpie_dot_mini', 'width=350,height=255,menubar=no,toolbar=no,location=no,status=no');
        showToast('已打开迷你伴侣窗口');
        return;
      }
    } catch {
      // Fall through to window.open
    }
    const url = `/mini${conv ? `?conversationId=${encodeURIComponent(conv)}` : ''}`;
    window.open(url, 'magpie_dot_mini', 'width=350,height=255,menubar=no,toolbar=no,location=no,status=no');
  }

  if (els.dotPop) {
    els.dotPop.addEventListener('click', () => openDesktopPopout());
  }
  if (els.dotPip) {
    els.dotPip.addEventListener('click', async () => {
      try {
        if (docPipWindow && !docPipWindow.closed) {
          docPipWindow.close();
          docPipWindow = null;
          return;
        }
        if (window.documentPictureInPicture?.requestWindow) {
          docPipWindow = await window.documentPictureInPicture.requestWindow({ width: 350, height: 245 });
          const link = docPipWindow.document.createElement('link');
          link.rel = 'stylesheet';
          link.href = new URL('/styles.css', location.origin).href;
          docPipWindow.document.head.appendChild(link);
          docPipWindow.document.body.className = 'mini-mode';
          docPipWindow.document.body.innerHTML = `
            <div class="dot-card">
              <div class="dot-head">
                <img id="docpip-mascot" class="dot-mascot" src="${new URL('/avatars/mascot-idle.png', location.origin).href}" alt="Dot">
                <div class="dot-title-col">
                  <div id="docpip-title" class="dot-title"></div>
                  <div id="docpip-sub" class="dot-sub"></div>
                </div>
              </div>
              <div class="dot-progress-wrap">
                <div class="dot-progress-meta"><span id="docpip-label"></span><span id="docpip-pct"></span></div>
                <div class="progress-bar"><div id="docpip-fill" class="progress-fill" style="width:0%"></div></div>
              </div>
              <div id="docpip-crew" class="dot-crew"></div>
              <div id="docpip-ticker" class="dot-ticker"></div>
            </div>
          `;
          syncDocPip(lastDotSummary || summarizeDot(state.snapshot));
          showToast('已开启无边框置顶伴侣小窗');
          return;
        }
        await openDesktopPopout();
      } catch {
        await openDesktopPopout();
      }
    });
  }
  if (els.dotDragHandle && els.dotDock) {
    let dragState = null;
    els.dotDragHandle.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      const rect = els.dotDock.getBoundingClientRect();
      dragState = { dx: e.clientX - rect.left, dy: e.clientY - rect.top };
      els.dotDragHandle.setPointerCapture(e.pointerId);
    });
    els.dotDragHandle.addEventListener('pointermove', (e) => {
      if (!dragState) return;
      const x = Math.max(8, Math.min(window.innerWidth - 120, e.clientX - dragState.dx));
      const y = Math.max(8, Math.min(window.innerHeight - 60, e.clientY - dragState.dy));
      els.dotDock.style.left = `${x}px`;
      els.dotDock.style.top = `${y}px`;
      els.dotDock.style.right = 'auto';
      els.dotDock.style.bottom = 'auto';
    });
    els.dotDragHandle.addEventListener('pointerup', () => { dragState = null; });
    els.dotDragHandle.addEventListener('pointercancel', () => { dragState = null; });
  }

  const initialTab = String(window.location.hash || '').replace(/^#/, '');
  if (initialTab && els.panels[initialTab]) switchTab(initialTab);

  loadBootstrap().then(startPolling);
})();
