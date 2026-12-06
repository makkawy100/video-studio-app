(() => {
  const tg = window.Telegram ? window.Telegram.WebApp : null;
  if (tg) {
    tg.ready();
    tg.expand();
  }

  const ENDPOINT_REPO = "makkawy100/video-studio-app";
  const isSameOriginBackend =
    window.location.hostname.endsWith(".trycloudflare.com") ||
    window.location.hostname === "localhost" ||
    window.location.hostname === "127.0.0.1";
  const urlParams = new URLSearchParams(window.location.search);
  const explicitApi = urlParams.get("api");
  const hintApi = urlParams.get("hint");

  const state = {
    bootstrap: null,
    pending: [],
    queue: null,
    admin: null,
    activeTab: "studio",
    focusMsgId: urlParams.get("msg_id"),
    pollTimer: null,
    reconnectTimer: null,
    pendingDrafts: {}, // msg_id -> { mode, profile, trimStart, trimEnd, gifStart, gifDur, thumbTs }
    apiBase: explicitApi ? explicitApi.replace(/\/+$/, "") : (isSameOriginBackend ? "" : null),
  };

  function esc(str) {
    return String(str === null || str === undefined ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function showToast(msg) {
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add("hidden"), 3200);
    if (tg && tg.HapticFeedback) {
      try { tg.HapticFeedback.notificationOccurred("success"); } catch (_) {}
    }
  }

  async function _probeHealthz(baseUrl, timeoutMs = 4000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(`${baseUrl}/healthz`, { cache: "no-store", signal: ctrl.signal });
      if (!r.ok) return false;
      const j = await r.json().catch(() => null);
      return Boolean(j && j.status === "ok");
    } catch (_) {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async function _fetchEndpointJson(url, headers = {}) {
    const resp = await fetch(url, { cache: "no-store", headers });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (!data || !data.url || !String(data.url).startsWith("https://")) {
      throw new Error("Missing tunnel url in endpoint.json");
    }
    return {
      url: String(data.url).trim().replace(/\/+$/, ""),
      updated_at: Number(data.updated_at || 0),
    };
  }

  async function resolveApiBase(forceRefresh = false) {
    if (explicitApi) return explicitApi.replace(/\/+$/, "");
    if (isSameOriginBackend) return "";
    if (state.apiBase && !forceRefresh) return state.apiBase;

    // 1. Fast path: test ?hint= from fresh Telegram button/menu first
    if (!forceRefresh && hintApi && hintApi.startsWith("https://")) {
      const cleanHint = hintApi.trim().replace(/\/+$/, "");
      if (await _probeHealthz(cleanHint, 3500)) {
        state.apiBase = cleanHint;
        return cleanHint;
      }
    }

    // 2. Discover candidate endpoints (CDN endpoints first to preserve GitHub API quota)
    const ts = Date.now();
    const settled = await Promise.allSettled([
      _fetchEndpointJson(`./endpoint.json?t=${ts}`),
      _fetchEndpointJson(`https://raw.githubusercontent.com/${ENDPOINT_REPO}/main/endpoint.json?t=${ts}`),
    ]);
    let valid = settled
      .filter((r) => r.status === "fulfilled" && r.value && r.value.url)
      .map((r) => r.value)
      .sort((a, b) => b.updated_at - a.updated_at);

    // 3. Fallback to uncached GitHub Contents API if CDN copies didn't verify alive
    const seen = new Set();
    for (const item of valid) {
      if (seen.has(item.url)) continue;
      seen.add(item.url);
      if (await _probeHealthz(item.url, 4000)) {
        state.apiBase = item.url;
        return item.url;
      }
    }

    try {
      const apiEp = await _fetchEndpointJson(
        `https://api.github.com/repos/${ENDPOINT_REPO}/contents/endpoint.json?t=${ts}`,
        { Accept: "application/vnd.github.raw+json" }
      );
      if (!seen.has(apiEp.url) && await _probeHealthz(apiEp.url, 4500)) {
        state.apiBase = apiEp.url;
        return apiEp.url;
      }
      valid.push(apiEp);
    } catch (_) {}

    if (valid.length && forceRefresh) {
      throw new Error("Video worker is still starting up. Auto-reconnecting in a few seconds...");
    }
    if (valid.length) {
      throw new Error("Active video worker is offline or restarting. Auto-reconnecting...");
    }
    throw new Error("Active worker tunnel URL unavailable. Auto-reconnecting...");
  }

  async function api(path, opts = {}, _retried = false) {
    const base = await resolveApiBase();
    const headers = Object.assign(
      { "Content-Type": "application/json" },
      opts.headers || {}
    );
    if (tg && tg.initData) {
      headers["X-Telegram-Init-Data"] = tg.initData;
    }

    let resp;
    try {
      resp = await fetch(`${base}${path}`, Object.assign({}, opts, { headers }));
    } catch (netErr) {
      if (!_retried && !isSameOriginBackend) {
        state.apiBase = null;
        await new Promise((r) => setTimeout(r, 1200));
        await resolveApiBase(true);
        return api(path, opts, true);
      }
      throw new Error("Cannot reach active video worker right now. It may be restarting — tap Refresh in a moment.");
    }

    if ((resp.status === 502 || resp.status === 503 || resp.status === 504 || resp.status === 530) && !_retried && !isSameOriginBackend) {
      state.apiBase = null;
      await new Promise((r) => setTimeout(r, 1200));
      await resolveApiBase(true);
      return api(path, opts, true);
    }

    const data = await resp.json().catch(() => ({ ok: false, error: `HTTP ${resp.status}` }));
    if (!resp.ok || !data.ok) {
      throw new Error(data.error || `Request failed (${resp.status})`);
    }
    return data;
  }

  function switchTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll(".tab-view").forEach((el) => el.classList.remove("active"));
    document.querySelectorAll(".tab-btn").forEach((el) => el.classList.remove("active"));
    const view = document.getElementById(`tab-${tabName}`);
    const btn = document.querySelector(`.tab-btn[data-tab="${tabName}"]`);
    if (view) view.classList.add("active");
    if (btn) btn.classList.add("active");

    if (tabName === "queue") refreshQueue();
    if (tabName === "admin" && state.bootstrap && state.bootstrap.user && state.bootstrap.user.is_admin) refreshAdmin();
  }

  function renderBootstrap() {
    const b = state.bootstrap;
    if (!b) return;
    const u = b.user;
    const handle = u.username ? `@${u.username}` : `ID ${u.id}`;
    document.getElementById("user-subtitle").textContent = `${u.first_name || "User"} (${handle})`;

    const hwEl = document.getElementById("hw-pill");
    if (b.hardware && (b.hardware.is_gpu_active || b.hardware.mode === "gpu")) {
      hwEl.textContent = "⚡ GPU NVENC";
      hwEl.className = "pill pill-accent";
    } else {
      hwEl.textContent = "💻 CPU 24/7";
      hwEl.className = "pill pill-muted";
    }

    const rBanner = document.getElementById("restriction-banner");
    if (b.restriction) {
      rBanner.textContent = b.restriction.message || "Your access to this bot is currently restricted.";
      rBanner.classList.remove("hidden");
    } else {
      rBanner.classList.add("hidden");
    }

    // Role & admin nav
    const roleMap = { owner: "👑 Owner", admin: "🛡️ Admin", vip: "⭐ VIP", standard: "👤 Standard" };
    document.getElementById("role-badge").textContent = roleMap[u.role] || "Standard";
    document.getElementById("nav-admin-btn").classList.toggle("hidden", !u.is_admin);

    // Populate profile dropdowns
    const urlProfSel = document.getElementById("url-profile");
    const defProfSel = document.getElementById("default-quality-select");
    urlProfSel.innerHTML = "";
    defProfSel.innerHTML = "";
    for (const p of b.profiles || []) {
      const opt1 = document.createElement("option");
      opt1.value = p.key;
      opt1.textContent = p.label;
      if (p.key === u.default_quality) opt1.selected = true;
      urlProfSel.appendChild(opt1);

      if (p.category === "quality" || p.category === "target") {
        const opt2 = document.createElement("option");
        opt2.value = p.key;
        opt2.textContent = p.label;
        if (p.key === u.default_quality) opt2.selected = true;
        defProfSel.appendChild(opt2);
      }
    }

    // Quota & stats summary
    const q = b.quota;
    const usedTotal = q.completed_today + q.in_flight;
    const pct = q.unlimited || !q.daily_limit ? 100 : Math.min(100, Math.round((usedTotal / q.daily_limit) * 100));
    const quotaText = q.unlimited ? `${usedTotal} used today (Unlimited)` : `${usedTotal} / ${q.daily_limit} used (${q.in_flight} in-flight)`;

    document.getElementById("quota-summary").innerHTML = `
      <div class="item-meta"><strong>Today's Quota:</strong> ${esc(quotaText)}</div>
      <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
      <div class="stats-grid">
        <div class="stat-tile"><div class="stat-label">Max File Size</div><div class="stat-val">${q.unlimited ? "Unlimited" : esc(q.max_file_size_mb + " MB")}</div></div>
        <div class="stat-tile"><div class="stat-label">Total Videos</div><div class="stat-val">${esc(b.stats.total_videos)}</div></div>
        <div class="stat-tile"><div class="stat-label">Total Input</div><div class="stat-val">${esc(b.stats.orig_label)}</div></div>
        <div class="stat-tile"><div class="stat-label">Output Total</div><div class="stat-val">${esc(b.stats.comp_label)}</div></div>
      </div>
    `;
  }

  function getDraft(item) {
    if (!state.pendingDrafts[item.msg_id]) {
      const defQual = (state.bootstrap && state.bootstrap.user && state.bootstrap.user.default_quality) || "medium";
      const dur = Math.max(10, Math.round(item.duration_sec || 60));
      state.pendingDrafts[item.msg_id] = {
        mode: "compress",
        profile: defQual,
        trimStart: "0",
        trimEnd: String(Math.min(30, dur)),
        gifStart: "0",
        gifDur: "5",
        thumbTs: "1",
      };
    }
    return state.pendingDrafts[item.msg_id];
  }

  function renderPending() {
    const container = document.getElementById("pending-list");
    if (!state.pending.length) {
      container.innerHTML = `<div class="item-box"><div class="item-meta">No videos waiting for configuration. Send a video in Telegram chat and tap Refresh 🔄.</div></div>`;
      return;
    }

    const profiles = (state.bootstrap && state.bootstrap.profiles) || [];
    container.innerHTML = state.pending.map((item) => {
      const d = getDraft(item);
      const isFocused = state.focusMsgId && String(item.msg_id) === String(state.focusMsgId);
      const est = item.estimates_mb || {};

      let bodyHtml = "";
      if (d.mode === "compress") {
        const opts = profiles.map((p) => {
          const mb = est[p.key];
          const suffix = mb ? ` (~${mb} MB)` : "";
          return `<option value="${esc(p.key)}" ${d.profile === p.key ? "selected" : ""}>${esc(p.label + suffix)}</option>`;
        }).join("");
        bodyHtml = `
          <div class="form-group">
            <label>Preset / Target Size / Resize / MP3</label>
            <select data-mid="${item.msg_id}" data-field="profile">${opts}</select>
          </div>
        `;
      } else if (d.mode === "trim") {
        bodyHtml = `
          <div class="form-row">
            <div class="form-group"><label>Start (sec or mm:ss)</label><input data-mid="${item.msg_id}" data-field="trimStart" value="${esc(d.trimStart)}" /></div>
            <div class="form-group"><label>End (sec or mm:ss)</label><input data-mid="${item.msg_id}" data-field="trimEnd" value="${esc(d.trimEnd)}" /></div>
          </div>
        `;
      } else if (d.mode === "gif") {
        bodyHtml = `
          <div class="form-row">
            <div class="form-group"><label>Start (sec or mm:ss)</label><input data-mid="${item.msg_id}" data-field="gifStart" value="${esc(d.gifStart)}" /></div>
            <div class="form-group"><label>Duration (1-15s)</label><input data-mid="${item.msg_id}" data-field="gifDur" value="${esc(d.gifDur)}" /></div>
          </div>
        `;
      } else if (d.mode === "thumb") {
        bodyHtml = `
          <div class="form-group"><label>Frame Timestamp (sec or mm:ss)</label><input data-mid="${item.msg_id}" data-field="thumbTs" value="${esc(d.thumbTs)}" /></div>
        `;
      }

      const modeButtons = [
        ["compress", "🗜️ Compress"],
        ["trim", "✂️ Trim"],
        ["gif", "🎞️ GIF"],
        ["thumb", "🖼️ Thumb"],
      ].map(([mKey, mLbl]) => `<button type="button" class="chip ${d.mode === mKey ? "active" : ""}" data-mid="${item.msg_id}" data-mode="${mKey}">${mLbl}</button>`).join("");

      return `
        <div class="item-box ${isFocused ? "highlight" : ""}">
          <div class="item-title">🎬 ${esc(item.title)}</div>
          <div class="item-meta">📥 ${esc(item.source_type)} • 📦 ${esc(item.size_label)} • ⏱️ ${esc(item.duration_label)}</div>
          <div class="chip-row">${modeButtons}</div>
          ${bodyHtml}
          <div class="btn-group">
            <button type="button" class="btn btn-primary btn-submit-pending" data-mid="${item.msg_id}">🚀 Start Processing</button>
            <button type="button" class="btn btn-danger btn-sm btn-skip-pending" data-mid="${item.msg_id}">⏭️ Skip</button>
          </div>
        </div>
      `;
    }).join("");

    container.querySelectorAll("[data-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const mid = Number(btn.dataset.mid);
        const item = state.pending.find((x) => x.msg_id === mid);
        if (!item) return;
        getDraft(item).mode = btn.dataset.mode;
        renderPending();
      });
    });

    container.querySelectorAll("[data-field]").forEach((inp) => {
      const syncField = () => {
        const mid = Number(inp.dataset.mid);
        const item = state.pending.find((x) => x.msg_id === mid);
        if (!item) return;
        getDraft(item)[inp.dataset.field] = inp.value;
      };
      inp.addEventListener("input", syncField);
      inp.addEventListener("change", syncField);
    });

    container.querySelectorAll(".btn-submit-pending").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const mid = Number(btn.dataset.mid);
        const item = state.pending.find((x) => x.msg_id === mid);
        if (!item) return;
        const d = getDraft(item);
        const payload = { action: d.mode };
        if (d.mode === "compress") payload.profile = d.profile;
        if (d.mode === "trim") { payload.start = d.trimStart; payload.end = d.trimEnd; }
        if (d.mode === "gif") { payload.start = d.gifStart; payload.duration = d.gifDur; }
        if (d.mode === "thumb") { payload.timestamp = d.thumbTs; }

        btn.disabled = true;
        try {
          const res = await api(`/api/pending/${mid}/submit`, {
            method: "POST",
            body: JSON.stringify(payload),
          });
          delete state.pendingDrafts[mid];
          showToast(`Queued at #${res.queue_position}!`);
          await Promise.all([refreshBootstrap(), refreshPending()]);
        } catch (err) {
          showToast(err.message);
          btn.disabled = false;
        }
      });
    });

    container.querySelectorAll(".btn-skip-pending").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const mid = Number(btn.dataset.mid);
        btn.disabled = true;
        try {
          await api(`/api/pending/${mid}/submit`, {
            method: "POST",
            body: JSON.stringify({ action: "skip" }),
          });
          delete state.pendingDrafts[mid];
          showToast("Video skipped.");
          await Promise.all([refreshBootstrap(), refreshPending()]);
        } catch (err) {
          showToast(err.message);
          btn.disabled = false;
        }
      });
    });
  }

  function renderQueue() {
    const q = state.queue;
    if (!q) return;

    const actEl = document.getElementById("queue-active");
    let actHtml = "";

    if (q.active_encode) {
      const e = q.active_encode;
      actHtml += `
        <div class="item-box highlight" style="margin-bottom:8px;">
          <div class="item-title">🔥 Encoding Now: ${esc(e.action_desc)}</div>
          <div class="item-meta">👤 ${esc(e.user_name)} • 📦 ${esc(e.size_label)} • ⚡ Speed: ${esc(e.speed)} • ⏳ ETA: ${esc(e.remaining_label)}</div>
          <div class="progress-track"><div class="progress-fill" style="width:${Number(e.percent || 0)}%"></div></div>
          <div class="item-meta">${Number(e.percent || 0)}% complete (elapsed ${esc(e.elapsed_label)})</div>
        </div>
      `;
    } else {
      actHtml += `<div class="item-box" style="margin-bottom:8px;"><div class="item-meta">😴 Encoder is idle.</div></div>`;
    }

    if (q.active_download) {
      const dl = q.active_download;
      actHtml += `
        <div class="item-box">
          <div class="item-title">📥 Downloading: ${esc(dl.action_desc)}</div>
          <div class="item-meta">👤 ${esc(dl.user_name)} • 📦 ${esc(dl.size_label)} • ⏱️ ${esc(dl.elapsed_label)}</div>
        </div>
      `;
    }
    actEl.innerHTML = actHtml;

    document.getElementById("queue-eta-badge").textContent = `Total ETA: ${q.total_eta_label || "0s"}`;
    const waitEl = document.getElementById("queue-waiting");
    const items = [...(q.prefetched || []), ...(q.waiting || [])];
    if (!items.length) {
      waitEl.innerHTML = `<div class="item-box"><div class="item-meta">Queue is empty.</div></div>`;
      return;
    }

    waitEl.innerHTML = items.map((t) => {
      const posTxt = t.position ? `#${t.position}` : "Prefetched";
      const cancelBtn = (t.position && (t.is_mine || q.is_admin))
        ? `<button class="btn btn-danger btn-sm btn-cancel-job" data-jid="${esc(t.job_id)}">Cancel</button>`
        : "";
      return `
        <div class="item-box">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
            <div class="item-title">${esc(posTxt)} • ${esc(t.action_desc)}</div>
            ${cancelBtn}
          </div>
          <div class="item-meta">👤 ${esc(t.user_name)} • 📦 ${esc(t.size_label)} • ⏱️ ${esc(t.duration_label)} • ⏳ Est: ${esc(t.est_label)}</div>
        </div>
      `;
    }).join("");

    waitEl.querySelectorAll(".btn-cancel-job").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          const res = await api(`/api/queue/${encodeURIComponent(btn.dataset.jid)}/cancel`, { method: "POST" });
          showToast(res.message);
          await Promise.all([refreshQueue(), refreshBootstrap()]);
        } catch (err) {
          showToast(err.message);
        }
      });
    });
  }

  function renderAdmin() {
    const a = state.admin;
    if (!a) return;
    const s = a.stats;

    document.getElementById("adm-daily-limit").value = s.daily_video_limit;
    document.getElementById("adm-max-size").value = s.max_file_size_mb;

    document.getElementById("admin-stats-grid").innerHTML = `
      <div class="stat-tile"><div class="stat-label">Total Users</div><div class="stat-val">${esc(s.total_users)}</div></div>
      <div class="stat-tile"><div class="stat-label">Jobs Today / All</div><div class="stat-val">${esc(s.total_jobs_today)} / ${esc(s.total_videos_all_time)}</div></div>
      <div class="stat-tile"><div class="stat-label">Space Saved</div><div class="stat-val">${esc(s.total_saved_label)} (${esc(s.saved_pct)}%)</div></div>
      <div class="stat-tile"><div class="stat-label">Restricted / VIPs</div><div class="stat-val">${esc(s.restricted_count)} / ${esc(s.exempt_count)}</div></div>
    `;

    // Admin queue list with reorder/kill controls
    const q = state.queue || { waiting: [] };
    const aqEl = document.getElementById("admin-queue-list");
    if (!q.waiting.length) {
      aqEl.innerHTML = `<div class="item-box"><div class="item-meta">No waiting jobs to reorder.</div></div>`;
    } else {
      aqEl.innerHTML = q.waiting.map((t) => `
        <div class="item-box">
          <div class="item-title">#${t.position} (${esc(t.job_id)}) • ${esc(t.user_name)} • ${esc(t.action_desc)}</div>
          <div class="item-meta">📦 ${esc(t.size_label)} • ⏳ Est: ${esc(t.est_label)}</div>
          <div class="btn-group">
            <button class="btn btn-secondary btn-sm adm-q-btn" data-op="up" data-jid="${esc(t.job_id)}">⬆️</button>
            <button class="btn btn-secondary btn-sm adm-q-btn" data-op="down" data-jid="${esc(t.job_id)}">⬇️</button>
            <button class="btn btn-secondary btn-sm adm-q-btn" data-op="top" data-jid="${esc(t.job_id)}">⏫ Top</button>
            <button class="btn btn-danger btn-sm adm-q-btn" data-op="kill" data-jid="${esc(t.job_id)}">🛑 Kill</button>
          </div>
        </div>
      `).join("");

      aqEl.querySelectorAll(".adm-q-btn").forEach((btn) => {
        btn.addEventListener("click", async () => {
          try {
            const res = await api("/api/admin/queue/action", {
              method: "POST",
              body: JSON.stringify({ op: btn.dataset.op, job_id: btn.dataset.jid }),
            });
            showToast(res.message);
            await refreshQueue();
            renderAdmin();
          } catch (err) {
            showToast(err.message);
          }
        });
      });
    }

    // Active restrictions & VIPs
    const listEl = document.getElementById("admin-lists");
    let listHtml = "";
    for (const tr of a.timed_restrictions || []) {
      listHtml += `
        <div class="item-box">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
            <div>
              <div class="item-title">⏳ ${esc(tr.name)} (${esc(tr.user_id)})</div>
              <div class="item-meta">${esc(tr.remaining_label)} left • Until ${esc(tr.expires_utc)}</div>
            </div>
            <button class="btn btn-secondary btn-sm adm-unban-btn" data-uid="${esc(tr.user_id)}">Unban</button>
          </div>
        </div>
      `;
    }
    for (const pr of a.permanent_restrictions || []) {
      listHtml += `
        <div class="item-box">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
            <div>
              <div class="item-title">🔇 ${esc(pr.name)} (${esc(pr.user_id)})</div>
              <div class="item-meta">Permanent silent restriction</div>
            </div>
            <button class="btn btn-secondary btn-sm adm-unban-btn" data-uid="${esc(pr.user_id)}">Unban</button>
          </div>
        </div>
      `;
    }
    if (!listHtml) {
      listHtml = `<div class="item-box"><div class="item-meta">No active user restrictions.</div></div>`;
    }
    listEl.innerHTML = listHtml;

    // Single-user custom limit overrides list
    const ulimEl = document.getElementById("admin-user-limits-list");
    if (ulimEl) {
      const ulims = a.user_limits || [];
      if (!ulims.length) {
        ulimEl.innerHTML = `<div class="item-box"><div class="item-meta">No custom single-user limit overrides active.</div></div>`;
      } else {
        ulimEl.innerHTML = ulims.map((ul) => {
          const dTxt = (ul.daily_video_limit !== null && ul.daily_video_limit !== undefined)
            ? (ul.daily_video_limit === 0 ? "Unlimited/day" : `${ul.daily_video_limit}/day`)
            : "Global daily";
          const sTxt = (ul.max_file_size_mb !== null && ul.max_file_size_mb !== undefined)
            ? `${ul.max_file_size_mb} MB`
            : "Global size";
          return `
            <div class="item-box">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                <div>
                  <div class="item-title">👤 ${esc(ul.name)} (${esc(ul.user_id)})</div>
                  <div class="item-meta">${esc(dTxt)} • ${esc(sTxt)}</div>
                </div>
                <button class="btn btn-secondary btn-sm adm-clear-ulim-btn" data-uid="${esc(ul.user_id)}">Reset</button>
              </div>
            </div>
          `;
        }).join("");
        ulimEl.querySelectorAll(".adm-clear-ulim-btn").forEach((btn) => {
          btn.addEventListener("click", async () => {
            try {
              const res = await api("/api/admin/users/action", {
                method: "POST",
                body: JSON.stringify({ op: "clear_limit", target: btn.dataset.uid }),
              });
              showToast(res.message);
              await Promise.all([refreshBootstrap(), refreshAdmin()]);
            } catch (err) {
              showToast(err.message);
            }
          });
        });
      }
    }
    listEl.querySelectorAll(".adm-unban-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          const res = await api("/api/admin/users/action", {
            method: "POST",
            body: JSON.stringify({ op: "unrestrict", target: btn.dataset.uid }),
          });
          showToast(res.message);
          await refreshAdmin();
        } catch (err) {
          showToast(err.message);
        }
      });
    });

    // Top users
    document.getElementById("admin-top-users").innerHTML = (a.top_users || []).slice(0, 12).map((u) => {
      const badge = u.is_admin ? "👑" : (u.is_exempt ? "⭐" : (u.restriction ? "🚫" : "👤"));
      const un = u.username ? `@${u.username.replace(/^@/, "")}` : `ID ${u.user_id}`;
      return `
        <div class="item-box">
          <div class="item-title">${badge} ${esc(u.name)} (${esc(un)})</div>
          <div class="item-meta">Today: ${esc(u.today_videos)} • All-Time: ${esc(u.total_videos)} • Input: ${esc(u.orig_label)}</div>
        </div>
      `;
    }).join("") || `<div class="item-box"><div class="item-meta">No users tracked yet.</div></div>`;
  }

  async function refreshBootstrap() {
    state.bootstrap = await api("/api/bootstrap");
    renderBootstrap();
  }

  async function refreshPending() {
    const res = await api("/api/pending");
    state.pending = res.items || [];
    renderPending();
  }

  async function refreshQueue() {
    state.queue = await api("/api/queue");
    renderQueue();
  }

  async function refreshAdmin() {
    if (!state.bootstrap || !state.bootstrap.user || !state.bootstrap.user.is_admin) return;
    const [ov, q] = await Promise.all([api("/api/admin/overview"), api("/api/queue")]);
    state.admin = ov;
    state.queue = q;
    renderAdmin();
  }

  function updateUrlExtraFields() {
    const act = document.getElementById("url-action").value;
    const wrap = document.getElementById("url-extra-fields");
    const profWrap = document.getElementById("url-profile-wrap");
    profWrap.classList.toggle("hidden", act !== "compress");
    if (act === "compress") {
      wrap.classList.add("hidden");
      wrap.innerHTML = "";
    } else if (act === "trim") {
      wrap.classList.remove("hidden");
      wrap.innerHTML = `
        <div class="form-group"><label>Start (sec)</label><input id="url-start" value="0" /></div>
        <div class="form-group"><label>Duration (sec)</label><input id="url-duration" value="30" /></div>
      `;
    } else if (act === "gif") {
      wrap.classList.remove("hidden");
      wrap.innerHTML = `
        <div class="form-group"><label>Start (sec)</label><input id="url-start" value="0" /></div>
        <div class="form-group"><label>Duration (1-15s)</label><input id="url-duration" value="5" /></div>
      `;
    } else if (act === "thumb") {
      wrap.classList.remove("hidden");
      wrap.innerHTML = `<div class="form-group"><label>Timestamp (sec)</label><input id="url-ts" value="1" /></div>`;
    }
  }

  function bindEvents() {
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });

    document.getElementById("btn-refresh-pending").addEventListener("click", () => refreshPending().catch((e) => showToast(e.message)));
    document.getElementById("btn-refresh-queue").addEventListener("click", () => refreshQueue().catch((e) => showToast(e.message)));
    document.getElementById("btn-refresh-admin").addEventListener("click", () => refreshAdmin().catch((e) => showToast(e.message)));

    document.getElementById("url-action").addEventListener("change", updateUrlExtraFields);
    document.getElementById("btn-submit-url").addEventListener("click", async () => {
      const url = document.getElementById("url-input").value.trim();
      const action = document.getElementById("url-action").value;
      const payload = { url, action };
      if (action === "compress") payload.profile = document.getElementById("url-profile").value;
      if (action === "trim" || action === "gif") {
        const stEl = document.getElementById("url-start");
        const durEl = document.getElementById("url-duration");
        payload.start = (stEl && stEl.value) || "0";
        payload.duration = (durEl && durEl.value) || "30";
      }
      if (action === "thumb") {
        const tsEl = document.getElementById("url-ts");
        payload.timestamp = (tsEl && tsEl.value) || "1";
      }

      const btn = document.getElementById("btn-submit-url");
      btn.disabled = true;
      try {
        const res = await api("/api/jobs/url", { method: "POST", body: JSON.stringify(payload) });
        document.getElementById("url-input").value = "";
        showToast(res.message || "Download started!");
        switchTab("queue");
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById("btn-save-settings").addEventListener("click", async () => {
      const qual = document.getElementById("default-quality-select").value;
      try {
        await api("/api/user/settings", { method: "POST", body: JSON.stringify({ default_quality: qual }) });
        showToast("Default quality saved!");
        await refreshBootstrap();
      } catch (err) {
        showToast(err.message);
      }
    });

    document.getElementById("btn-hw-cpu").addEventListener("click", async () => {
      try {
        const res = await api("/api/admin/config", { method: "POST", body: JSON.stringify({ enable_gpu: false }) });
        showToast(res.message);
        await refreshBootstrap();
      } catch (err) {
        showToast(err.message);
      }
    });

    document.getElementById("btn-hw-gpu").addEventListener("click", async () => {
      try {
        const res = await api("/api/admin/config", { method: "POST", body: JSON.stringify({ enable_gpu: true, duration_hours: 2.0 }) });
        showToast(res.message);
        await refreshBootstrap();
      } catch (err) {
        showToast(err.message);
      }
    });

    document.getElementById("btn-save-limits").addEventListener("click", async () => {
      try {
        const res = await api("/api/admin/config", {
          method: "POST",
          body: JSON.stringify({
            daily_video_limit: Number(document.getElementById("adm-daily-limit").value),
            max_file_size_mb: Number(document.getElementById("adm-max-size").value),
          }),
        });
        showToast(res.message);
        await Promise.all([refreshBootstrap(), refreshAdmin()]);
      } catch (err) {
        showToast(err.message);
      }
    });

    document.getElementById("btn-reset-quotas").addEventListener("click", async () => {
      try {
        const res = await api("/api/admin/users/action", { method: "POST", body: JSON.stringify({ op: "reset_quotas" }) });
        showToast(res.message);
        await Promise.all([refreshBootstrap(), refreshAdmin()]);
      } catch (err) {
        showToast(err.message);
      }
    });

    [
      ["btn-adm-kill-active", "kill_active"],
      ["btn-adm-kill-dl", "kill_download"],
      ["btn-adm-clear-q", "clear_waiting"],
    ].forEach(([id, op]) => {
      document.getElementById(id).addEventListener("click", async () => {
        try {
          const res = await api("/api/admin/queue/action", { method: "POST", body: JSON.stringify({ op }) });
          showToast(res.message);
          await refreshQueue();
          renderAdmin();
        } catch (err) {
          showToast(err.message);
        }
      });
    });

    document.querySelectorAll(".dur-preset").forEach((chip) => {
      chip.addEventListener("click", () => {
        document.getElementById("adm-restrict-dur").value = chip.dataset.dur;
      });
    });

    const userAct = async (op) => {
      const target = document.getElementById("adm-user-target").value.trim();
      const duration = document.getElementById("adm-restrict-dur").value.trim();
      try {
        const res = await api("/api/admin/users/action", {
          method: "POST",
          body: JSON.stringify({ op, target, duration }),
        });
        showToast(res.message);
        await refreshAdmin();
      } catch (err) {
        showToast(err.message);
      }
    };

    document.getElementById("btn-adm-restrict").addEventListener("click", () => userAct("restrict"));
    document.getElementById("btn-adm-unrestrict").addEventListener("click", () => userAct("unrestrict"));
    document.getElementById("btn-adm-exempt").addEventListener("click", () => userAct("exempt"));
    document.getElementById("btn-adm-unexempt").addEventListener("click", () => userAct("unexempt"));

    const setUlimBtn = document.getElementById("btn-adm-set-ulim");
    if (setUlimBtn) {
      setUlimBtn.addEventListener("click", async () => {
        const target = document.getElementById("adm-user-target").value.trim();
        const dailyRaw = document.getElementById("adm-ulim-daily").value.trim();
        const sizeRaw = document.getElementById("adm-ulim-size").value.trim();
        try {
          const res = await api("/api/admin/users/action", {
            method: "POST",
            body: JSON.stringify({
              op: "set_limit",
              target,
              daily_video_limit: dailyRaw === "" ? null : Number(dailyRaw),
              max_file_size_mb: sizeRaw === "" ? null : Number(sizeRaw),
            }),
          });
          showToast(res.message);
          await Promise.all([refreshBootstrap(), refreshAdmin()]);
        } catch (err) {
          showToast(err.message);
        }
      });
    }

    const clrUlimBtn = document.getElementById("btn-adm-clear-ulim");
    if (clrUlimBtn) {
      clrUlimBtn.addEventListener("click", async () => {
        const target = document.getElementById("adm-user-target").value.trim();
        try {
          const res = await api("/api/admin/users/action", {
            method: "POST",
            body: JSON.stringify({ op: "clear_limit", target }),
          });
          showToast(res.message);
          await Promise.all([refreshBootstrap(), refreshAdmin()]);
        } catch (err) {
          showToast(err.message);
        }
      });
    }
  }

  async function _connectAndLoad() {
    await refreshBootstrap();
    await refreshPending();
    await refreshQueue();
    if (state.reconnectTimer) {
      clearInterval(state.reconnectTimer);
      state.reconnectTimer = null;
    }
  }

  async function init() {
    bindEvents();
    try {
      await _connectAndLoad();
    } catch (err) {
      const hasInitData = Boolean(tg && tg.initData);
      document.getElementById("user-subtitle").textContent = hasInitData
        ? "Worker starting — auto-reconnecting..."
        : "Open inside Telegram to authenticate";
      showToast(err.message);
      if (hasInitData && !state.reconnectTimer) {
        state.reconnectTimer = setInterval(() => {
          if (document.hidden || state.bootstrap) return;
          state.apiBase = null;
          _connectAndLoad().catch(() => {});
        }, 5000);
      }
    }

    state.pollTimer = setInterval(() => {
      if (document.hidden || !state.bootstrap) return;
      if (state.activeTab === "queue") refreshQueue().catch(() => {});
    }, 3000);
  }

  init();
})();
