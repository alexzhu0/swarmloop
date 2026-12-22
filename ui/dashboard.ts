export function renderDashboardHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Swarmloop — Cross-Architecture Swarm Board</title>
  <style>
    :root {
      --bg: #0b101b;
      --panel: #131b2c;
      --panel-2: #19243b;
      --border: #263451;
      --text: #e6edf7;
      --muted: #8ea0bf;
      --accent: #4f9cff;
      --green: #2dd4a4;
      --amber: #f5b942;
      --red: #f86b6b;
      --purple: #b58cff;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      height: 100vh;
      display: flex;
      flex-direction: column;
    }
    header {
      height: 56px;
      flex-shrink: 0;
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 18px;
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      gap: 12px;
    }
    header .brand { font-weight: 700; letter-spacing: 0.3px; display: flex; align-items: center; gap: 8px; }
    header .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--green); display: inline-block; }
    .controls { display: flex; align-items: center; gap: 8px; }
    select, input, textarea, button {
      background: var(--panel-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 6px 10px;
      font: inherit;
      font-size: 13px;
    }
    button { cursor: pointer; font-weight: 600; }
    button:hover { border-color: var(--accent); }
    button.primary { background: var(--accent); color: #071120; border-color: var(--accent); }
    button.danger { background: rgba(248, 107, 107, 0.15); border-color: var(--red); color: var(--red); }
    button.success { background: rgba(45, 212, 164, 0.15); border-color: var(--green); color: var(--green); }
    main {
      display: grid;
      grid-template-columns: 310px 1fr 340px;
      min-height: 0;
      flex: 1;
    }
    section {
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      min-height: 0;
    }
    section:last-child { border-right: none; }
    .section-title {
      padding: 12px 14px;
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.8px;
      color: var(--muted);
      border-bottom: 1px solid var(--border);
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .scroll { overflow-y: auto; padding: 12px; flex: 1; display: flex; flex-direction: column; gap: 10px; }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
    }
    .card.open-approval { border-color: var(--amber); background: rgba(245, 185, 66, 0.08); }
    .row { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
    .pill {
      font-size: 11px;
      padding: 2px 7px;
      border-radius: 999px;
      font-weight: 600;
      border: 1px solid var(--border);
      white-space: nowrap;
    }
    .pill.working { color: var(--accent); border-color: var(--accent); }
    .pill.waiting { color: var(--green); border-color: var(--green); }
    .pill.blocked_on_human { color: var(--amber); border-color: var(--amber); }
    .pill.stopped { color: var(--muted); }
    .pill.killed { color: var(--red); border-color: var(--red); opacity: 0.7; }
    .pill.profile { color: var(--purple); border-color: rgba(181, 140, 255, 0.45); }
    .pill.channel { color: #38bdf8; border-color: rgba(56, 189, 248, 0.45); background: rgba(56, 189, 248, 0.08); }
    .pill.channel.main { color: var(--muted); border-color: var(--border); background: transparent; }
    .pill.channel.archived { opacity: 0.6; text-decoration: line-through; }
    .channel-bar {
      padding: 8px 12px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      background: rgba(19, 27, 44, 0.65);
    }
    .channel-chip {
      padding: 3px 9px;
      font-size: 11px;
      border-radius: 999px;
      background: var(--panel-2);
      color: var(--muted);
      border: 1px solid var(--border);
    }
    .channel-chip.active {
      color: #071120;
      background: #38bdf8;
      border-color: #38bdf8;
    }
    .meta { font-size: 12px; color: var(--muted); margin-top: 4px; word-break: break-all; }
    .post-body { margin-top: 6px; white-space: pre-wrap; font-size: 13px; line-height: 1.5; }
    .mention { color: var(--accent); font-weight: 700; }
    .composer {
      padding: 10px 12px;
      border-top: 1px solid var(--border);
      display: flex;
      gap: 8px;
      background: var(--panel);
    }
    .composer input { flex: 1; }
    .option-list { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
    .modal-backdrop {
      position: fixed; inset: 0; background: rgba(0, 0, 0, 0.65);
      display: none; align-items: center; justify-content: center; z-index: 50;
    }
    .modal-backdrop.open { display: flex; }
    .modal {
      width: min(680px, 92vw);
      max-height: 85vh;
      overflow-y: auto;
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    pre {
      background: #070b13;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px;
      overflow-x: auto;
      font-size: 12px;
      margin: 0;
    }
    .mini-actions { display: flex; gap: 6px; margin-top: 8px; flex-wrap: wrap; }
    .mini-actions button { padding: 3px 8px; font-size: 11px; }
    .live-stream-panel {
      border-bottom: 1px solid var(--border);
      background: rgba(79, 156, 255, 0.06);
      padding: 8px 12px;
      display: none;
      flex-direction: column;
      gap: 6px;
      max-height: 180px;
      overflow-y: auto;
    }
    .live-stream-panel.active { display: flex; }
    .live-stream-header {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.7px;
      color: var(--accent);
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .live-stream-card {
      background: rgba(7, 11, 19, 0.85);
      border: 1px solid rgba(79, 156, 255, 0.35);
      border-radius: 8px;
      padding: 6px 8px;
    }
    .live-stream-output {
      margin-top: 4px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      line-height: 1.4;
      color: #cbd5e1;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 76px;
      overflow-y: auto;
    }
    .roster-live {
      margin-top: 6px;
      padding: 5px 7px;
      border-radius: 6px;
      background: rgba(79, 156, 255, 0.09);
      border: 1px solid rgba(79, 156, 255, 0.3);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      color: #bfdbfe;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 54px;
      overflow: hidden;
    }
    .auth-banner {
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 8px 18px;
      background: rgba(245, 185, 66, 0.14);
      border-bottom: 1px solid var(--amber);
      font-size: 13px;
    }
    .auth-banner.open { display: flex; flex-wrap: wrap; }
    .auth-banner .auth-form { display: flex; align-items: center; gap: 8px; }
    .auth-banner input { width: 260px; }
    @media (max-width: 980px) {
      main { grid-template-columns: 1fr; overflow-y: auto; }
    }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <span class="dot" id="sseDot"></span>
      <span>SWARMLOOP</span>
      <span id="swarmStatusPill" class="pill">—</span>
    </div>
    <div class="controls">
      <select id="swarmSelect"></select>
      <button id="tokenBtn" title="Set or update operator token">Auth</button>
      <button id="whyBtn">Why Trace</button>
      <button class="primary" id="newSwarmBtn">+ New Swarm</button>
    </div>
  </header>

  <div class="auth-banner" id="authBanner">
    <span id="authBannerMsg">Operator token required to access this kernel API.</span>
    <div class="auth-form">
      <input id="operatorTokenInput" type="password" placeholder="Paste operator token..." autocomplete="off" />
      <button class="primary" id="saveTokenBtn">Connect</button>
      <button id="clearTokenBtn">Clear</button>
    </div>
  </div>

  <main>
    <section>
      <div class="section-title">
        <span>Roster & Worktrees</span>
        <span id="rosterCount">0</span>
      </div>
      <div class="scroll" id="rosterList"></div>
    </section>

    <section>
      <div class="section-title">
        <span id="boardHeader">Shared Blackboard</span>
        <span id="boardCount">0 posts</span>
      </div>
      <div class="channel-bar" id="channelFilterBar"></div>
      <div class="live-stream-panel" id="liveStreamPanel"></div>
      <div class="scroll" id="boardList"></div>
      <div class="composer">
        <select id="postChannel"></select>
        <input id="postInput" placeholder="Post as human (e.g. @coordinator or @#channel check status)..." />
        <button class="primary" id="sendPostBtn">Send</button>
      </div>
    </section>

    <section>
      <div class="section-title">
        <span>批奏折 · Human Approval Cards</span>
        <span id="openCardsCount">0 open</span>
      </div>
      <div class="scroll" id="cardsList"></div>
    </section>
  </main>

  <div class="modal-backdrop" id="modalBackdrop">
    <div class="modal" id="modalContent"></div>
  </div>

  <script>
    const TOKEN_STORAGE_KEY = "swarmloop_operator_token";
    let state = { swarms: {} };
    let profiles = [];
    let selectedSwarmId = null;
    let selectedChannel = "all";
    let streamsByTurn = {};
    let eventSource = null;

    const $ = (id) => document.getElementById(id);

    function initOperatorToken() {
      try {
        const params = new URLSearchParams(window.location.search);
        const fromUrl = (params.get("token") || "").trim();
        if (fromUrl) {
          sessionStorage.setItem(TOKEN_STORAGE_KEY, fromUrl);
          params.delete("token");
          const qs = params.toString();
          const cleanUrl = window.location.pathname + (qs ? "?" + qs : "") + window.location.hash;
          window.history.replaceState({}, "", cleanUrl);
          return fromUrl;
        }
        return (sessionStorage.getItem(TOKEN_STORAGE_KEY) || "").trim();
      } catch {
        return "";
      }
    }

    let operatorToken = initOperatorToken();

    function showAuthBanner(msg) {
      $("authBannerMsg").textContent = msg || "Operator token required to access this kernel API.";
      $("authBanner").classList.add("open");
      $("sseDot").style.background = "var(--amber)";
    }

    function hideAuthBanner() {
      $("authBanner").classList.remove("open");
    }

    function setOperatorToken(nextToken) {
      operatorToken = (nextToken || "").trim();
      try {
        if (operatorToken) {
          sessionStorage.setItem(TOKEN_STORAGE_KEY, operatorToken);
        } else {
          sessionStorage.removeItem(TOKEN_STORAGE_KEY);
        }
      } catch {
        // ignore storage restrictions
      }
    }

    function esc(str) {
      return String(str ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    function highlightMentions(text) {
      return esc(text).replace(/@(#?[a-z0-9][a-z0-9_-]{0,23})/g, '<span class="mention">@$1</span>');
    }

    async function api(method, path, body) {
      const headers = {};
      if (body) headers["content-type"] = "application/json";
      if (operatorToken) headers["authorization"] = "Bearer " + operatorToken;
      const res = await fetch(path, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
      });
      let json = {};
      try {
        json = await res.json();
      } catch {
        // non-JSON error body
      }
      if (res.status === 401) {
        showAuthBanner(json.error?.message || "Unauthorized (401) — enter operator token to connect.");
        const err = new Error(json.error?.message || "Unauthorized");
        err.status = 401;
        throw err;
      }
      if (!res.ok) throw new Error(json.error?.message || res.statusText);
      hideAuthBanner();
      return json;
    }

    function ingestStreamEvent(ev) {
      if (!ev || !ev.turnId) return;
      let list = streamsByTurn[ev.turnId];
      if (!list) {
        list = [];
        streamsByTurn[ev.turnId] = list;
      }
      if (list.some((item) => item.seq === ev.seq)) {
        return;
      }
      if (list.length === 0 || list[list.length - 1].seq < ev.seq) {
        list.push(ev);
      } else {
        list.push(ev);
        list.sort((a, b) => a.seq - b.seq);
      }
      if (list.length > 60) {
        list.splice(0, list.length - 60);
      }
    }

    function summarizeTurnStream(turnId) {
      const events = streamsByTurn[turnId] || [];
      if (events.length === 0) return null;
      const latest = events[events.length - 1];
      let textBuf = "";
      for (const item of events) {
        if (item.kind === "delta" || item.kind === "stdout") {
          textBuf += item.text;
        } else {
          const tag = "[" + (item.phase || item.kind) + "] " + item.text;
          textBuf += (textBuf && !textBuf.endsWith("\\n") ? "\\n" : "") + tag + "\\n";
        }
      }
      const trimmed = textBuf.trim();
      const tail = trimmed.length > 360 ? "…" + trimmed.slice(trimmed.length - 360) : trimmed;
      return {
        latestKind: latest.kind,
        latestPhase: latest.phase || latest.kind,
        count: events.length,
        tail,
        memberName: latest.memberName,
        timestampMs: latest.timestampMs,
      };
    }

    function renderLiveStreams() {
      const panel = $("liveStreamPanel");
      const swarm = selectedSwarmId ? state.swarms[selectedSwarmId] : null;
      if (!swarm) {
        panel.classList.remove("active");
        panel.innerHTML = "";
        return;
      }

      const workingTurns = Object.values(swarm.members)
        .filter((m) => m.state === "working" && m.activeTurnId)
        .map((m) => ({ memberName: m.name, turnId: m.activeTurnId, profile: m.profile }));

      const activeTurnIds = new Set(workingTurns.map((wt) => wt.turnId));
      const allTurnKeys = Object.keys(streamsByTurn);
      if (allTurnKeys.length > 24) {
        for (const key of allTurnKeys) {
          if (!activeTurnIds.has(key)) {
            delete streamsByTurn[key];
          }
        }
      }

      const rosterBoxes = Array.from(document.querySelectorAll("[data-live-turn]"));
      const activeEntries = [];
      for (const wt of workingTurns) {
        const summary = summarizeTurnStream(wt.turnId);
        activeEntries.push({
          memberName: wt.memberName,
          turnId: wt.turnId,
          profile: wt.profile,
          summary,
        });
        const rosterBox = rosterBoxes.find((el) => el.getAttribute("data-live-turn") === wt.turnId);
        if (rosterBox) {
          rosterBox.textContent = summary
            ? "[" + summary.latestPhase + "] " + (summary.tail || "streaming...")
            : "running turn (awaiting output)...";
        }
      }

      if (activeEntries.length === 0) {
        panel.classList.remove("active");
        panel.innerHTML = "";
        return;
      }

      panel.classList.add("active");
      panel.innerHTML =
        '<div class="live-stream-header"><span>Live Turn Stream</span><span>' + activeEntries.length + " active</span></div>" +
        activeEntries.map((entry) => {
          const badge = entry.summary
            ? '<span class="pill working">' + esc(entry.summary.latestPhase) + " · " + entry.summary.count + " chunks</span>"
            : '<span class="pill working">running</span>';
          const output = entry.summary && entry.summary.tail
            ? esc(entry.summary.tail)
            : "Waiting for live stream chunks...";
          return '<div class="live-stream-card">' +
            '<div class="row"><strong>@' + esc(entry.memberName) + '</strong>' + badge + '</div>' +
            '<div class="live-stream-output">' + output + '</div>' +
            '</div>';
        }).join("");
      for (const outEl of panel.querySelectorAll(".live-stream-output")) {
        outEl.scrollTop = outEl.scrollHeight;
      }
    }

    async function loadSwarmStreams(swarmId, resetFirst) {
      if (!swarmId) return;
      if (resetFirst) {
        streamsByTurn = {};
      }
      try {
        const res = await api("GET", "/v1/swarms/" + encodeURIComponent(swarmId) + "/streams?limit=80");
        if (selectedSwarmId !== swarmId) return;
        for (const ev of (res.events || [])) {
          ingestStreamEvent(ev);
        }
      } catch {
        // ignore transient stream fetch errors
      }
    }

    async function refresh() {
      const prevSwarmId = selectedSwarmId;
      state = await api("GET", "/v1/state");
      const profRes = await api("GET", "/v1/profiles");
      profiles = profRes.profiles || [];
      const ids = Object.keys(state.swarms || {});
      if (!selectedSwarmId || !state.swarms[selectedSwarmId]) {
        selectedSwarmId = ids[ids.length - 1] || null;
      }
      if (selectedSwarmId && (selectedSwarmId !== prevSwarmId || Object.keys(streamsByTurn).length === 0)) {
        await loadSwarmStreams(selectedSwarmId, selectedSwarmId !== prevSwarmId);
      }
      render();
    }

    function render() {
      const ids = Object.keys(state.swarms || {});
      const select = $("swarmSelect");
      select.innerHTML = ids.length
        ? ids.map((id) => '<option value="' + esc(id) + '"' + (id === selectedSwarmId ? " selected" : "") + ">" + esc(state.swarms[id].title) + " (" + esc(id) + ")</option>").join("")
        : '<option value="">No active swarms</option>';

      const swarm = selectedSwarmId ? state.swarms[selectedSwarmId] : null;
      if (!swarm) {
        $("swarmStatusPill").textContent = "idle";
        $("rosterList").innerHTML = '<div class="meta">Click "+ New Swarm" or run <code>swarmloop init</code>.</div>';
        $("channelFilterBar").innerHTML = "";
        $("postChannel").innerHTML = '<option value="main">#main</option>';
        $("boardList").innerHTML = "";
        $("cardsList").innerHTML = "";
        renderLiveStreams();
        return;
      }

      const channels = Object.values(swarm.channels || { main: { name: "main", topic: "", archived: false } });
      if (selectedChannel !== "all" && !channels.some((c) => c.name === selectedChannel)) {
        selectedChannel = "all";
      }
      $("channelFilterBar").innerHTML =
        '<button class="channel-chip ' + (selectedChannel === "all" ? "active" : "") + '" onclick="setChannelFilter(\\'all\\')">all</button>' +
        channels.map((ch) =>
          '<button class="channel-chip ' + (selectedChannel === ch.name ? "active" : "") + '" title="' + esc(ch.topic || ch.name) + '" onclick="setChannelFilter(\\'' + esc(ch.name) + '\\')">#' + esc(ch.name) + (ch.archived ? " (archived)" : "") + "</button>"
        ).join("");

      const activeChannels = channels.filter((ch) => !ch.archived);
      const prevPostCh = $("postChannel").value || "main";
      $("postChannel").innerHTML = activeChannels.map((ch) =>
        '<option value="' + esc(ch.name) + '"' + (ch.name === prevPostCh ? " selected" : "") + ">#" + esc(ch.name) + "</option>"
      ).join("");

      $("swarmStatusPill").textContent = swarm.status;
      $("boardHeader").textContent = swarm.title + " — " + swarm.goal;
      $("boardCount").textContent = swarm.board.length + " posts · " + Object.keys(swarm.turns).length + "/" + swarm.limits.maxTotalTurns + " turns";

      const members = Object.values(swarm.members);
      $("rosterCount").textContent = members.length + " members";
      $("rosterList").innerHTML = members.map((m) => {
        const branchLine = m.branchName ? " · branch: " + esc(m.branchName) : "";
        const diffBtn = m.workspaceMode !== "inherit" && m.state !== "killed"
          ? '<button onclick="showDiff(\\'' + esc(m.name) + '\\')">Diff</button>'
          : "";
        const killBtns = m.role !== "coordinator" && m.state !== "killed"
          ? '<button class="success" onclick="killMember(\\'' + esc(m.name) + '\\', true)">Merge &amp; Kill</button>' +
            '<button class="danger" onclick="killMember(\\'' + esc(m.name) + '\\', false)">Kill</button>'
          : "";
        const switchBtn = m.state === "waiting" || m.state === "stopped"
          ? '<button onclick="openSwitchModal(\\'' + esc(m.name) + '\\')">Switch Profile</button>'
          : "";
        const chBadges = (m.channels || []).filter((c) => c !== "main").map((c) => '<span class="pill channel">#' + esc(c) + "</span>").join(" ");
        const liveBox = m.state === "working" && m.activeTurnId
          ? (() => {
              const s = summarizeTurnStream(m.activeTurnId);
              const txt = s ? "[" + s.latestPhase + "] " + (s.tail || "streaming...") : "running turn (awaiting output)...";
              return '<div class="roster-live" data-live-turn="' + esc(m.activeTurnId) + '">' + esc(txt) + "</div>";
            })()
          : "";
        return '<div class="card">' +
          '<div class="row"><strong>@' + esc(m.name) + '</strong><span class="pill ' + esc(m.state) + '">' + esc(m.state) + '</span></div>' +
          '<div class="meta"><span class="pill profile">' + esc(m.profile) + (m.model ? "/" + esc(m.model) : "") + '</span> ' +
          esc(m.workspaceMode) + branchLine + (chBadges ? " " + chBadges : "") + '</div>' +
          '<div class="meta">turns: ' + m.turnCount + ' · cursor: #' + m.boardCursor + '</div>' +
          liveBox +
          '<div class="mini-actions">' + switchBtn + diffBtn + killBtns + '</div>' +
          '</div>';
      }).join("");

      const filteredBoard = selectedChannel === "all"
        ? swarm.board
        : swarm.board.filter((p) => (p.channel || "main") === selectedChannel);

      $("boardList").innerHTML = filteredBoard.map((p) => {
        const ch = p.channel || "main";
        const chBadge = ' <span class="pill channel ' + (ch === "main" ? "main" : "") + '">#' + esc(ch) + "</span>";
        const badge = p.trustTier === "external_data" ? ' <span class="pill blocked_on_human">UNTRUSTED DATA</span>' : "";
        const attach = (p.attachments || []).map((a) => '<div class="meta">📎 ' + esc(a.label) + ": " + esc(a.filePath) + "</div>").join("");
        return '<div class="card">' +
          '<div class="row"><span><strong>#' + p.seq + " " + esc(p.author) + "</strong>" + chBadge + badge + '</span>' +
          '<span class="meta">' + esc(p.kind) + ' · hop=' + p.causalHop + '</span></div>' +
          '<div class="post-body">' + highlightMentions(p.body) + '</div>' + attach +
          '</div>';
      }).join("");
      $("boardList").scrollTop = $("boardList").scrollHeight;

      const cards = Object.values(swarm.cards).sort((a, b) => b.createdAtMs - a.createdAtMs);
      const openCount = cards.filter((c) => c.status === "open").length;
      $("openCardsCount").textContent = openCount + " open";
      $("cardsList").innerHTML = cards.length
        ? cards.map((c) => {
            const buttons = c.status === "open"
              ? '<div class="option-list">' + c.options.map((opt) =>
                  '<button class="primary" onclick="answerCard(\\'' + esc(c.cardId) + '\\', \\'' + esc(opt).replace(/\'/g, "\\\\'") + '\\')">' + esc(opt) + "</button>"
                ).join("") + "</div>"
              : '<div class="meta">Decision: <strong>' + esc(c.selectedOption) + "</strong> by " + esc(c.answeredBy) + "</div>";
            return '<div class="card ' + (c.status === "open" ? "open-approval" : "") + '">' +
              '<div class="row"><strong>' + esc(c.title) + '</strong><span class="pill ' + (c.status === "open" ? "blocked_on_human" : "waiting") + '">' + esc(c.status) + '</span></div>' +
              '<div class="meta">from @' + esc(c.memberName) + ' · key: ' + esc(c.key) + '</div>' +
              '<div class="post-body">' + esc(c.text) + '</div>' + buttons +
              '</div>';
          }).join("")
        : '<div class="meta">No pending approval cards. Agents work silently until human judgment is required.</div>';

      renderLiveStreams();
    }

    function openModal(html) {
      $("modalContent").innerHTML = html;
      $("modalBackdrop").classList.add("open");
    }
    function closeModal() { $("modalBackdrop").classList.remove("open"); }
    $("modalBackdrop").addEventListener("click", (e) => { if (e.target === $("modalBackdrop")) closeModal(); });

    window.answerCard = async (cardId, selectedOption) => {
      try {
        await api("POST", "/v1/swarms/" + encodeURIComponent(selectedSwarmId) + "/actions", {
          action: "answer", cardId, selectedOption, answeredBy: "human"
        });
      } catch (err) { alert(err.message); }
    };

    window.killMember = async (name, merge) => {
      try {
        await api("POST", "/v1/swarms/" + encodeURIComponent(selectedSwarmId) + "/actions", {
          action: "kill", name, merge, discard: !merge
        });
      } catch (err) { alert(err.message); }
    };

    window.showDiff = async (name) => {
      try {
        const diff = await api("GET", "/v1/swarms/" + encodeURIComponent(selectedSwarmId) + "/workspaces/" + encodeURIComponent(name) + "/diff");
        openModal(
          '<div class="row"><strong>Workspace Diff · @' + esc(name) + '</strong><button onclick="closeModal()">Close</button></div>' +
          '<div class="meta">Unmerged commits: ' + diff.unmergedCommits.length + ' · Dirty files: ' + diff.modifiedFiles.length + '</div>' +
          '<pre>' + esc(diff.diffStat || "(no diff)") + "\\n\\n" + esc(diff.diffPreview || "") + '</pre>'
        );
      } catch (err) { alert(err.message); }
    };

    window.openSwitchModal = (name) => {
      const opts = profiles.map((p) => '<option value="' + esc(p.id) + '">' + esc(p.id) + " — " + esc(p.description) + "</option>").join("");
      openModal(
        '<div class="row"><strong>Hot-Swap Profile · @' + esc(name) + '</strong><button onclick="closeModal()">Close</button></div>' +
        '<select id="swProfile">' + opts + '</select>' +
        '<input id="swModel" placeholder="Optional model override..." />' +
        '<input id="swReason" placeholder="Reason (e.g. quota fallback)" />' +
        '<button class="primary" onclick="submitSwitch(\\'' + esc(name) + '\\')">Apply Switch</button>'
      );
    };

    window.submitSwitch = async (name) => {
      try {
        await api("POST", "/v1/swarms/" + encodeURIComponent(selectedSwarmId) + "/actions", {
          action: "model",
          name,
          profile: $("swProfile").value,
          model: $("swModel").value || undefined,
          reason: $("swReason").value || undefined,
        });
        closeModal();
      } catch (err) { alert(err.message); }
    };

    window.setChannelFilter = (ch) => {
      selectedChannel = ch;
      render();
    };

    $("swarmSelect").addEventListener("change", async (e) => {
      selectedSwarmId = e.target.value;
      selectedChannel = "all";
      streamsByTurn = {};
      if (selectedSwarmId) {
        await loadSwarmStreams(selectedSwarmId, true);
      }
      render();
    });

    $("sendPostBtn").addEventListener("click", async () => {
      const body = $("postInput").value.trim();
      const channel = $("postChannel").value || "main";
      if (!body || !selectedSwarmId) return;
      try {
        await api("POST", "/v1/swarms/" + encodeURIComponent(selectedSwarmId) + "/actions", {
          action: "post", actor: "human", body, channel
        });
        $("postInput").value = "";
      } catch (err) { alert(err.message); }
    });

    $("whyBtn").addEventListener("click", async () => {
      if (!selectedSwarmId) return;
      const res = await api("GET", "/v1/swarms/" + encodeURIComponent(selectedSwarmId) + "/why");
      openModal('<div class="row"><strong>Event-Sourced Causal Audit (why)</strong><button onclick="closeModal()">Close</button></div><pre>' + esc(res.text) + '</pre>');
    });

    $("newSwarmBtn").addEventListener("click", () => {
      const opts = profiles.map((p) => '<option value="' + esc(p.id) + '">' + esc(p.id) + " (" + esc(p.driver) + ")</option>").join("");
      openModal(
        '<div class="row"><strong>Start New Cross-Architecture Swarm</strong><button onclick="closeModal()">Close</button></div>' +
        '<input id="nsTitle" placeholder="Title (e.g. Auth Refactor)" />' +
        '<textarea id="nsGoal" rows="3" placeholder="Swarm goal..."></textarea>' +
        '<input id="nsWorkspace" placeholder="Root workspace absolute path" />' +
        '<select id="nsProfile">' + opts + '</select>' +
        '<button class="primary" onclick="submitNewSwarm()">Create Swarm</button>'
      );
    });

    window.submitNewSwarm = async () => {
      try {
        const res = await api("POST", "/v1/swarms", {
          title: $("nsTitle").value.trim() || "Untitled Swarm",
          goal: $("nsGoal").value.trim(),
          rootWorkspace: $("nsWorkspace").value.trim(),
          coordinatorProfile: $("nsProfile").value,
        });
        selectedSwarmId = res.swarmId;
        closeModal();
        await refresh();
      } catch (err) { alert(err.message); }
    };

    function connectSse() {
      if (eventSource) {
        try { eventSource.close(); } catch {}
        eventSource = null;
      }
      const streamUrl = operatorToken
        ? "/v1/events/stream?token=" + encodeURIComponent(operatorToken)
        : "/v1/events/stream";
      const es = new EventSource(streamUrl);
      eventSource = es;
      es.addEventListener("snapshot", () => {
        $("sseDot").style.background = "var(--green)";
        hideAuthBanner();
        refresh().catch(() => {});
      });
      es.addEventListener("ledger", () => { refresh().catch(() => {}); });
      es.addEventListener("turn_stream", (event) => {
        try {
          const chunk = JSON.parse(event.data);
          if (chunk && chunk.swarmId === selectedSwarmId) {
            ingestStreamEvent(chunk);
            renderLiveStreams();
          }
        } catch {
          // ignore malformed stream frame
        }
      });
      es.onerror = () => { $("sseDot").style.background = "var(--red)"; };
    }

    $("tokenBtn").addEventListener("click", () => {
      $("operatorTokenInput").value = operatorToken;
      if ($("authBanner").classList.contains("open")) {
        hideAuthBanner();
      } else {
        showAuthBanner(operatorToken ? "Update or clear operator token:" : "Enter operator token to authenticate:");
        $("operatorTokenInput").focus();
      }
    });

    $("saveTokenBtn").addEventListener("click", () => {
      setOperatorToken($("operatorTokenInput").value);
      connectSse();
      refresh().catch(() => {});
    });

    $("operatorTokenInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        $("saveTokenBtn").click();
      }
    });

    $("clearTokenBtn").addEventListener("click", () => {
      $("operatorTokenInput").value = "";
      setOperatorToken("");
      connectSse();
      refresh().catch(() => {});
    });

    connectSse();
    refresh().catch(() => {});
  </script>
</body>
</html>`;
}
