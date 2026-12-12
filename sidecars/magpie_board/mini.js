(function () {
  const apiFetch = (url, opts) =>
    window.sidecar && typeof window.sidecar.fetch === 'function'
      ? window.sidecar.fetch(url, opts)
      : window.fetch(url, opts);

  const mascot = document.getElementById('dot-mascot');
  const titleEl = document.getElementById('dot-title');
  const subEl = document.getElementById('dot-sub');
  const pctLabel = document.getElementById('dot-progress-label');
  const pctEl = document.getElementById('dot-progress-pct');
  const fillEl = document.getElementById('dot-progress-fill');
  const crewEl = document.getElementById('dot-crew');
  const tickerEl = document.getElementById('dot-ticker');
  const pipBtn = document.getElementById('dot-pip');
  const pipCanvas = document.getElementById('pip-canvas');
  const pipVideo = document.getElementById('pip-video');

  const imgCache = new Map();
  let lastSummary = null;

  function loadAvatarImg(key) {
    if (imgCache.has(key)) return imgCache.get(key);
    const img = new Image();
    img.src = `/avatars/${key}-avatar.png`;
    imgCache.set(key, img);
    return img;
  }

  function convQuery() {
    const c =
      (window.sidecar && typeof window.sidecar.conversationId === 'string' && window.sidecar.conversationId.trim()) ||
      new URLSearchParams(window.location.search).get('conversationId') ||
      '';
    return c ? `?conversation_id=${encodeURIComponent(c.trim())}` : '';
  }

  async function apiJson(url) {
    const res = await apiFetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  function summarize(snap) {
    if (!snap) {
      return {
        title: 'Dot 协作伙伴',
        sub: '当前对话暂无蜂群',
        pct: 0,
        label: '等待启动蜂群',
        mascotKey: 'mascot-idle',
        members: [],
        tickerAgent: '',
        tickerText: '在对话中使用 /magpie-swarm 即可实时追踪后台协作进度。',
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
          : `在线 ${nonCoord.length} 成员 · #${snap.status?.head || 0}`;

    return {
      title: snap.status?.title || 'Magpie Swarm',
      sub: viewJson?.phase?.label || (working.length > 0 ? `运行中 (${working.length})` : isDone ? '已完成' : '待命'),
      pct,
      label,
      mascotKey,
      members,
      tickerAgent: lastPost?.agent || '',
      tickerText: lastPost ? String(lastPost.text || '').replace(/\s+/g, ' ').slice(0, 120) : '暂无消息板动态',
    };
  }

  function drawPipFrame(s) {
    if (!pipCanvas || !s) return;
    const ctx = pipCanvas.getContext('2d');
    const W = pipCanvas.width;
    const H = pipCanvas.height;
    ctx.fillStyle = '#111216';
    ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.35)';
    ctx.lineWidth = 2;
    ctx.strokeRect(4, 4, W - 8, H - 8);

    const av = loadAvatarImg(s.mascotKey === 'dizzy' ? 'dizzy' : s.mascotKey);
    if (av.complete && av.naturalWidth > 0) {
      ctx.drawImage(av, 18, 16, 46, 46);
    }
    ctx.fillStyle = '#f5f1ea';
    ctx.font = '600 16px system-ui, sans-serif';
    ctx.fillText(String(s.title).slice(0, 26), 74, 34);
    ctx.fillStyle = '#fbbf24';
    ctx.font = '500 12px system-ui, sans-serif';
    ctx.fillText(`${s.sub} · ${s.pct}%`, 74, 54);

    // Progress bar
    ctx.fillStyle = 'rgba(255,255,255,0.1)';
    ctx.fillRect(18, 76, W - 36, 8);
    ctx.fillStyle = '#f59e0b';
    ctx.fillRect(18, 76, Math.round(((W - 36) * s.pct) / 100), 8);

    // Crew avatars
    s.members.slice(0, 7).forEach((m, i) => {
      const x = 18 + i * 38;
      const img = loadAvatarImg(m.avatar || 'same');
      if (img.complete && img.naturalWidth > 0) {
        ctx.drawImage(img, x, 96, 30, 30);
      }
      ctx.beginPath();
      ctx.arc(x + 26, 122, 4, 0, Math.PI * 2);
      ctx.fillStyle = m.state === 'working' ? '#4ade80' : m.state === 'error' ? '#f87171' : '#9a9183';
      ctx.fill();
    });

    // Ticker
    ctx.fillStyle = 'rgba(251, 191, 36, 0.12)';
    ctx.fillRect(18, 140, W - 36, 62);
    ctx.fillStyle = '#fbbf24';
    ctx.font = '600 12px system-ui, sans-serif';
    ctx.fillText(s.tickerAgent ? `@${s.tickerAgent}` : 'Live', 28, 160);
    ctx.fillStyle = '#d3cbbd';
    ctx.font = '400 12px system-ui, sans-serif';
    ctx.fillText(String(s.tickerText || '').slice(0, 34), 28, 180);
    ctx.fillText(String(s.tickerText || '').slice(34, 68), 28, 196);
  }

  function render(s) {
    lastSummary = s;
    mascot.src = `/avatars/${s.mascotKey}.png`;
    titleEl.textContent = s.title;
    subEl.textContent = s.sub;
    pctLabel.textContent = s.label;
    pctEl.textContent = `${s.pct}%`;
    fillEl.style.width = `${s.pct}%`;
    crewEl.innerHTML = '';
    for (const m of s.members.slice(0, 6)) {
      const wrap = document.createElement('span');
      wrap.className = `avatar-wrap state-${m.state || 'waiting'}`;
      wrap.style.width = '28px';
      wrap.style.height = '28px';
      const img = document.createElement('img');
      img.className = 'avatar';
      img.src = `/avatars/${m.avatar || 'same'}-avatar.png`;
      img.title = `${m.name} (${m.state})`;
      wrap.appendChild(img);
      const dot = document.createElement('span');
      dot.className = 'avatar-dot';
      wrap.appendChild(dot);
      crewEl.appendChild(wrap);
    }
    tickerEl.innerHTML = '';
    if (s.tickerAgent) {
      const b = document.createElement('b');
      b.textContent = `@${s.tickerAgent}: `;
      tickerEl.appendChild(b);
    }
    tickerEl.appendChild(document.createTextNode(s.tickerText));
    if (document.pictureInPictureElement === pipVideo) {
      drawPipFrame(s);
    }
  }

  pipBtn.addEventListener('click', async () => {
    try {
      if (document.pictureInPictureElement === pipVideo) {
        await document.exitPictureInPicture();
        return;
      }
      drawPipFrame(lastSummary || summarize(null));
      if (!pipVideo.srcObject && pipCanvas.captureStream) {
        pipVideo.srcObject = pipCanvas.captureStream(10);
      }
      await pipVideo.play();
      await pipVideo.requestPictureInPicture();
    } catch {
      // ignore unsupported PiP in embedded browser
    }
  });

  async function tick() {
    try {
      const { swarms } = await apiJson(`/api/swarms${convQuery()}`);
      if (!Array.isArray(swarms) || swarms.length === 0) {
        render(summarize(null));
        return;
      }
      const snap = await apiJson(`/api/swarm?swarm_id=${encodeURIComponent(swarms[0].swarm_id)}&since=0`);
      render(summarize(snap));
    } catch {
      // retry next tick
    }
  }

  tick();
  setInterval(tick, 2200);
})();
