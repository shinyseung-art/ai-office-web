/**
 * AI 비서실 대시보드 (GitHub Pages · 정적 웹)
 *
 * - Google 로그인 게이트(GIS) → 릴레이가 준 세션 토큰을 sessionStorage 에만 보관
 * - 탭 1 비서실 지시 : 대상 선택 → 1회 질문 → 25초 폴링, 화면에 띄우면 즉시 /ack
 * - 탭 2 에이전트 채팅방 : 28초마다 /feed 동기화, 말풍선 대화, 정리·되돌리기는 화면 상태에서만
 * - 비밀값 없음. 설정은 config.js 의 GOOGLE_CLIENT_ID / RELAY_BASE_URL 두 개뿐.
 */
(function () {
  "use strict";

  var cfg = window.AI_OFFICE_CONFIG || {};
  var RELAY = String(cfg.RELAY_BASE_URL || "").replace(/\/+$/, "");
  var CLIENT_ID = String(cfg.GOOGLE_CLIENT_ID || "").trim();

  var KEY_SESSION = "ai-office.session";
  var KEY_MEETING = "ai-office.meeting";
  var KEY_SENT = "ai-office.sent";

  var NAMES = { me: "나", pickle: "피클AI", muse: "메타 뮤즈", claude: "클로드", chatgpt: "챗지피티" };
  var AVATARS = { me: "🙂", pickle: "🥒", muse: "🎼", claude: "✳️", chatgpt: "🌀" };
  var AGENT_ORDER = ["pickle", "agent-room", "claude", "chatgpt"];
  var AGENT_KEY = { pickle: "pickle", "agent-room": "muse", claude: "claude", chatgpt: "chatgpt" };
  var TARGET_SOURCE = { muse: "web", pickle: "pickle", claude: "claude", chatgpt: "chatgpt" };
  var SOURCE_LABEL = { web: "메타 뮤즈", pickle: "피클AI", claude: "클로드", chatgpt: "챗지피티" };
  var CONNECTION_LABEL = { api: "API", manual: "수동", polling: "폴링" };
  var POLL_DESK_MS = 25000;
  var POLL_ROOM_MS = 28000;
  var FETCH_LIMIT = 500;

  var state = {
    token: "",
    email: "",
    tab: "desk",
    target: "muse",
    meeting: readMeeting(),
    deskSent: [],
    deskReplies: {},
    roomItems: [],
    roomLimit: 120,
    usage: null,
    search: "",
    filter: "all",
    drafts: {},
    sentIds: new Set(readSent()),
    hidden: new Set(),
    ackedIds: new Set(),
    timer: null,
    busy: false
  };

  function el(id) {
    return document.getElementById(id);
  }

  // ---------------------------------------------------------------- 저장/포맷
  function readMeeting() {
    try {
      var raw = sessionStorage.getItem(KEY_MEETING);
      if (!raw) return { enabled: false, turns: 4 };
      var parsed = JSON.parse(raw);
      var turns = [4, 6, 8].indexOf(Number(parsed.turns)) >= 0 ? Number(parsed.turns) : 4;
      return { enabled: Boolean(parsed.enabled), turns: turns };
    } catch (err) {
      return { enabled: false, turns: 4 };
    }
  }

  function saveMeeting() {
    try {
      sessionStorage.setItem(KEY_MEETING, JSON.stringify(state.meeting));
    } catch (err) {
      /* 저장 실패는 화면 동작에 영향 없음 */
    }
  }

  function readSent() {
    try {
      var raw = sessionStorage.getItem(KEY_SENT);
      var parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter(function (v) { return typeof v === "string"; }) : [];
    } catch (err) {
      return [];
    }
  }

  function markSent(id) {
    if (!id) return;
    state.sentIds.add(id);
    var arr = Array.from(state.sentIds).slice(-200);
    try {
      sessionStorage.setItem(KEY_SENT, JSON.stringify(arr));
    } catch (err) {
      /* noop */
    }
  }

  function fmt(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    try {
      return d.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false });
    } catch (err) {
      return "";
    }
  }

  /** 항목을 답변하는 쪽: web 큐는 메타 뮤즈, 나머지는 자기 슬롯 */
  function answererOf(item) {
    if (!item) return "muse";
    if (item.source === "web" || item.source === "agent-room") return "muse";
    if (item.source === "pickle") return "pickle";
    if (item.source === "claude") return "claude";
    if (item.source === "chatgpt") return "chatgpt";
    return "muse";
  }

  /** 사용량 API 의 source 키를 말풍선 author 키로 */
  function agentAuthorKey(source) {
    return AGENT_KEY[source] || source;
  }

  function stripTurnHeader(text) {
    return String(text || "").replace(/^\[자동 회의\s*\d+\s*\/\s*\d+\]\s*/, "").split("\n")[0];
  }

  // ---------------------------------------------------------------- API
  function api(path, options) {
    options = options || {};
    if (!RELAY) {
      return Promise.reject(new Error("config.js 의 RELAY_BASE_URL 이 비어 있습니다."));
    }
    var headers = { Accept: "application/json" };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    if (options.auth !== false && state.token) headers.Authorization = "Bearer " + state.token;
    return fetch(RELAY + path, {
      method: options.method || "GET",
      headers: headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      cache: "no-store"
    }).then(function (res) {
      if (res.status === 401) {
        logout("세션이 만료되었습니다. 다시 로그인해 주세요.");
        var authErr = new Error("로그인이 필요합니다.");
        authErr.code = 401;
        throw authErr;
      }
      if (!res.ok) {
        return res
          .json()
          .catch(function () { return {}; })
          .then(function (data) {
            var detail = data && data.detail;
            var message =
              typeof detail === "string"
                ? detail
                : detail
                ? JSON.stringify(detail)
                : "요청에 실패했습니다 (" + res.status + ")";
            var err = new Error(res.status === 429 ? "잠시 뒤 다시 시도해 주세요 (요청 제한)" : message);
            err.code = res.status;
            throw err;
          });
      }
      if (res.status === 204) return null;
      return res.json();
    });
  }

  // ---------------------------------------------------------------- 화면 전환
  function notice(message) {
    var box = el("login-notice");
    if (!message) {
      box.hidden = true;
      box.textContent = "";
      return;
    }
    box.hidden = false;
    box.textContent = message;
  }

  function showLogin(message) {
    stopTimers();
    el("main-screen").hidden = true;
    el("login-screen").hidden = false;
    el("user-email").textContent = "";
    notice(message || "");
    mountGoogle();
  }

  function showMain() {
    el("login-screen").hidden = true;
    el("main-screen").hidden = false;
    el("user-email").textContent = state.email || "";
    syncMeetingUi();
    switchTab(state.tab || "desk");
  }

  function logout(message) {
    stopTimers();
    state.token = "";
    state.email = "";
    state.deskSent = [];
    state.deskReplies = {};
    state.roomItems = [];
    state.ackedIds.clear();
    state.hidden.clear();
    try {
      sessionStorage.removeItem(KEY_SESSION);
    } catch (err) {
      /* noop */
    }
    if (window.google && google.accounts && google.accounts.id) {
      try {
        google.accounts.id.disableAutoSelect();
      } catch (err) {
        /* noop */
      }
    }
    showLogin(message || "");
  }

  // ---------------------------------------------------------------- Google 로그인
  function loadGis() {
    return new Promise(function (resolve, reject) {
      if (window.google && google.accounts && google.accounts.id) return resolve();
      var script = document.createElement("script");
      script.src = "https://accounts.google.com/gsi/client";
      script.async = true;
      script.defer = true;
      script.onload = function () { resolve(); };
      script.onerror = function () { reject(new Error("gis load failed")); };
      document.head.appendChild(script);
    });
  }

  function mountGoogle() {
    var slot = el("gis-button");
    slot.textContent = "";
    if (!CLIENT_ID) {
      notice("config.js 의 GOOGLE_CLIENT_ID 가 비어 있습니다. Google OAuth 웹 클라이언트 ID 를 넣어 주세요.");
      return;
    }
    if (!RELAY) {
      notice("config.js 의 RELAY_BASE_URL 이 비어 있습니다. Render 릴레이 주소를 넣어 주세요.");
      return;
    }
    loadGis()
      .then(function () {
        if (!(window.google && google.accounts && google.accounts.id)) {
          notice("Google 로그인 스크립트를 불러오지 못했습니다.");
          return;
        }
        google.accounts.id.initialize({
          client_id: CLIENT_ID,
          callback: handleCredential,
          auto_select: false,
          ux_mode: "popup"
        });
        google.accounts.id.renderButton(slot, {
          type: "standard",
          theme: "filled_black",
          size: "large",
          shape: "pill",
          text: "signin_with",
          locale: "ko",
          width: 260
        });
      })
      .catch(function () {
        notice("Google 로그인 스크립트를 불러오지 못했습니다. 네트워크를 확인해 주세요.");
      });
  }

  function handleCredential(response) {
    var credential = (response && response.credential) || "";
    if (!credential) {
      notice("Google 로그인 응답이 비어 있습니다.");
      return;
    }
    api("/api/auth/google", {
      method: "POST",
      body: { id_token: credential, credential: credential },
      auth: false
    })
      .then(function (data) {
        if (!data || !data.token) throw new Error("로그인 응답에 토큰이 없습니다.");
        state.token = data.token;
        state.email = data.email || "";
        try {
          sessionStorage.setItem(KEY_SESSION, JSON.stringify({ token: data.token, email: state.email }));
        } catch (err) {
          /* noop */
        }
        notice("");
        showMain();
      })
      .catch(function (err) {
        notice(err.message || "로그인에 실패했습니다.");
      });
  }

  // ---------------------------------------------------------------- 탭
  function switchTab(tab) {
    state.tab = tab;
    var isDesk = tab === "desk";
    ["desk", "room"].forEach(function (name) {
      var btn = el("tab-" + name);
      var panel = el("panel-" + name);
      var active = name === tab;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
      panel.hidden = !active;
    });
    stopTimers();
    syncUsage();
    if (isDesk) {
      renderDesk();
      state.timer = setInterval(function () {
        syncDesk().catch(deskError);
      }, POLL_DESK_MS);
      syncDesk().catch(deskError);
    } else {
      renderRoom();
      state.timer = setInterval(function () {
        syncRoom().catch(roomError);
        syncUsage();
      }, POLL_ROOM_MS);
      syncRoom().catch(roomError);
    }
  }

  function stopTimers() {
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
  }

  function deskError(err) {
    if (err && err.code === 401) return;
    setHint("desk-hint", err.message || "동기화에 실패했습니다.");
  }

  function roomError(err) {
    if (err && err.code === 401) return;
    setStatus(err.message || "동기화에 실패했습니다.", true);
  }

  function setHint(id, text) {
    el(id).textContent = text;
  }

  // ---------------------------------------------------------------- 사용량 바
  function fmtTokens(value) {
    var n = Number(value) || 0;
    if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\.0$/, "") + "M";
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "k";
    return String(n);
  }

  function syncUsage() {
    return api("/api/agent-chat/usage")
      .then(function (data) {
        state.usage = data;
        renderUsage();
      })
      .catch(function (err) {
        if (err && err.code === 401) return;
        var box = el("usage-bar");
        if (!state.usage && box) {
          box.textContent = "";
          var note = document.createElement("p");
          note.className = "usage-empty";
          note.textContent = "사용량을 불러오지 못했어요 · " + (err.message || "");
          box.appendChild(note);
        }
      });
  }

  function renderUsage() {
    var box = el("usage-bar");
    if (!box) return;
    var data = state.usage;
    box.textContent = "";
    if (!data || !data.agents) {
      var loading = document.createElement("p");
      loading.className = "usage-empty";
      loading.textContent = "사용량 불러오는 중…";
      box.appendChild(loading);
      return;
    }
    var frag = document.createDocumentFragment();
    AGENT_ORDER.forEach(function (source) {
      var agent = data.agents[source];
      if (!agent) return;
      var card = document.createElement("div");
      card.className = "usage-card usage-card--" + agentAuthorKey(source);
      card.dataset.source = source;

      var head = document.createElement("div");
      head.className = "usage-head";
      var name = document.createElement("span");
      name.className = "usage-name";
      name.textContent = agent.label;
      var conn = document.createElement("span");
      conn.className = "usage-conn usage-conn--" + (agent.connection || "manual");
      conn.textContent = CONNECTION_LABEL[agent.connection] || "수동";
      head.append(name, conn);

      var tokens = document.createElement("p");
      tokens.className = "usage-tokens";
      var measured = Number(agent.total_tokens) || 0;
      var estimated = Number(agent.total_tokens_est) || 0;
      tokens.textContent = fmtTokens(measured || estimated) + "토큰";
      if (!measured && estimated) tokens.classList.add("is-est");

      var sub = document.createElement("p");
      sub.className = "usage-sub";
      var parts = [String(agent.calls || 0) + "회"];
      if (agent.pending) parts.push("대기 " + agent.pending);
      sub.textContent = parts.join(" · ");

      card.append(head, tokens, sub);

      var noteText = agent.remaining_label || agent.quota_note || "";
      if (noteText) {
        var note = document.createElement("p");
        note.className = "usage-note";
        note.textContent = noteText;
        note.title = agent.quota_note || noteText;
        card.appendChild(note);
      }
      if (agent.status === "error") card.classList.add("is-error");
      frag.appendChild(card);
    });
    box.appendChild(frag);
  }

  // ---------------------------------------------------------------- 탭 1 · 비서실 지시
  function syncDesk() {
    if (!state.deskSent.length) return Promise.resolve();
    var ids = state.deskSent.map(function (d) { return d.id; });
    return api("/api/muse-chat/replies", { method: "POST", body: { ids: ids, limit: FETCH_LIMIT } }).then(
      function (items) {
        (items || []).forEach(function (item) {
          state.deskReplies[item.id] = item;
        });
        renderDesk();
        ackItems(items || []);
      }
    );
  }

  function renderDesk() {
    var list = el("desk-list");
    list.textContent = "";
    if (!state.deskSent.length) {
      var empty = document.createElement("p");
      empty.className = "empty-note";
      empty.textContent = "아직 보낸 지시가 없습니다. 아래에서 한 번만 물어보세요.";
      list.appendChild(empty);
      return;
    }
    var frag = document.createDocumentFragment();
    state.deskSent
      .slice()
      .reverse()
      .forEach(function (entry) {
        var answer = state.deskReplies[entry.id];
        var card = document.createElement("article");
        card.className = "desk-card";
        card.dataset.id = entry.id;

        var head = document.createElement("div");
        head.className = "desk-card-head";
        var target = document.createElement("span");
        var targetKey = entry.source === "pickle" ? "pickle" : entry.source === "claude" ? "claude" : entry.source === "chatgpt" ? "chatgpt" : "muse";
        target.className = "desk-target desk-target--" + targetKey;
        target.textContent = SOURCE_LABEL[entry.source] || "메타 뮤즈";
        var status = document.createElement("span");
        status.className = "desk-status" + (answer ? " is-done" : "");
        status.textContent = answer ? "답변 도착" : "답변 대기 중";
        head.append(target, status);

        var question = document.createElement("p");
        question.className = "desk-question";
        question.textContent = entry.text;

        var reply = document.createElement("p");
        reply.className = "desk-reply" + (answer ? "" : " is-waiting");
        reply.textContent = answer ? answer.reply : "답변을 기다리고 있어요 · 25초마다 확인합니다.";

        card.append(head, question, reply);
        frag.appendChild(card);
      });
    list.appendChild(frag);
  }

  function sendDesk(event) {
    event.preventDefault();
    if (!RELAY) {
      setHint("desk-hint", "config.js 의 RELAY_BASE_URL 을 먼저 채워 주세요.");
      return;
    }
    var input = el("desk-input");
    var text = input.value.trim();
    if (!text || state.busy) return;
    state.busy = true;
    var source = TARGET_SOURCE[state.target] || "web";
    api("/api/muse-chat/send", {
      method: "POST",
      body: { message: text, source: source, meeting_turns: 1 }
    })
      .then(function (data) {
        var item = (data && data.item) || {};
        markSent(item.id);
        state.deskSent.push({ id: item.id, source: source, text: text, createdAt: item.created_at });
        input.value = "";
        renderDesk();
        syncUsage();
        setHint("desk-hint", "전달했습니다 · 25초마다 답변을 확인합니다.");
        listScrollToTop();
      })
      .catch(deskError)
      .then(function () {
        state.busy = false;
      });
  }

  function listScrollToTop() {
    var list = el("desk-list");
    list.scrollTop = 0;
  }

  // ---------------------------------------------------------------- 탭 2 · 채팅방
  function syncRoom() {
    return api("/api/muse-chat/feed?limit=" + FETCH_LIMIT).then(function (data) {
      state.roomItems = (data && data.items) || [];
      renderRoom();
      ackItems(state.roomItems);
      setStatus(
        state.roomItems.some(function (i) { return i.status === "pending"; })
          ? "다음 답변을 기다려요"
          : "최신 상태 · 28초마다 새로 고칩니다"
      );
    });
  }

  function setStatus(text, isError) {
    var node = el("room-status-text");
    node.textContent = text;
    el("room-status").classList.toggle("is-error", Boolean(isError));
  }

  function ackItems(items) {
    var pendingIds = (items || [])
      .filter(function (item) {
        return item && item.status === "done" && !item.acked && !state.ackedIds.has(item.id);
      })
      .map(function (item) {
        return item.id;
      });
    if (!pendingIds.length) return;
    pendingIds.forEach(function (id) {
      state.ackedIds.add(id);
    });
    api("/api/muse-chat/ack", { method: "POST", body: { ids: pendingIds } }).catch(function () {
      pendingIds.forEach(function (id) {
        state.ackedIds.delete(id);
      });
    });
  }

  function isNearBottom(node) {
    return node.scrollHeight - node.scrollTop - node.clientHeight < 80;
  }

  function makeMessageRow(opts) {
    var row = document.createElement("div");
    row.className = "msg msg--" + opts.author;
    row.dataset.key = opts.key || "";
    row.dataset.id = opts.item ? opts.item.id : "";

    var avatar = document.createElement("div");
    avatar.className = "avatar";
    avatar.textContent = AVATARS[opts.author] || "•";
    avatar.setAttribute("aria-hidden", "true");

    var body = document.createElement("div");
    body.className = "msg-body";

    var head = document.createElement("div");
    head.className = "msg-head";
    var name = document.createElement("span");
    name.className = "msg-name";
    name.textContent = NAMES[opts.author] || "";
    head.appendChild(name);
    if (opts.meta) {
      var badge = document.createElement("span");
      badge.className = "msg-badge";
      badge.textContent = opts.meta;
      head.appendChild(badge);
    }
    if (opts.time) {
      var time = document.createElement("span");
      time.className = "msg-time";
      time.textContent = opts.time;
      head.appendChild(time);
    }

    var bubble = document.createElement("div");
    bubble.className = "bubble";
    bubble.textContent = opts.text || "";

    body.append(head, bubble);

    if (opts.item) {
      var actions = document.createElement("div");
      actions.className = "msg-actions";
      var tidy = document.createElement("button");
      tidy.type = "button";
      tidy.className = "tidy-btn";
      tidy.textContent = "정리";
      tidy.addEventListener("click", function () {
        if (opts.key) state.hidden.add(opts.key);
        renderRoom();
      });
      actions.appendChild(tidy);
      if (opts.waiting) {
        var waiting = document.createElement("span");
        waiting.className = "waiting";
        waiting.textContent = "다음 답변을 기다려요…";
        actions.appendChild(waiting);
      }
      body.appendChild(actions);
    }

    if (opts.author === "me") {
      row.append(body, avatar);
    } else {
      row.append(avatar, body);
    }
    return row;
  }

  function makeRelayBadge(turnIndex, maxTurns, targetName) {
    var badge = document.createElement("div");
    badge.className = "relay-badge";
    badge.textContent = "🤝 회의 " + turnIndex + "/" + maxTurns + " · " + targetName + "에게 전달 중";
    return badge;
  }

  /** 클로드·챗지피티 대기 항목에 붙여넣기 답변 입력창 */
  function makeManualReply(item) {
    var author = answererOf(item);
    var form = document.createElement("form");
    form.className = "manual-reply manual-reply--" + author;
    form.dataset.id = item.id;

    var note = document.createElement("p");
    note.className = "manual-note";
    note.textContent =
      "🖐 " + NAMES[author] + " 답변 대기 · 받은 답변을 붙여넣으면 대화에 바로 붙습니다.";

    var row = document.createElement("div");
    row.className = "input-row";
    var input = document.createElement("textarea");
    input.rows = 2;
    input.placeholder = NAMES[author] + " 답변을 붙여넣으세요";
    input.value = state.drafts[item.id] || "";
    input.addEventListener("input", function () {
      state.drafts[item.id] = input.value;
    });
    input.addEventListener("keydown", function (event) {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        if (typeof form.requestSubmit === "function") form.requestSubmit();
      }
    });
    var button = document.createElement("button");
    button.type = "submit";
    button.className = "send-btn is-mini";
    button.textContent = "전송";
    row.append(input, button);
    form.append(note, row);
    return form;
  }

  function itemMatches(item) {
    var filter = state.filter || "all";
    if (filter === "meeting" && !item.meeting_id) return false;
    if (filter === "single" && item.meeting_id) return false;
    if (filter !== "all" && filter !== "meeting" && filter !== "single") {
      if (answererOf(item) !== agentAuthorKey(filter)) return false;
    }
    var query = (state.search || "").trim().toLowerCase();
    if (!query) return true;
    var haystack = [item.topic, item.message, item.reply]
      .filter(Boolean)
      .join("\n")
      .toLowerCase();
    return haystack.indexOf(query) >= 0;
  }

  function renderRoom() {
    var list = el("room-list");
    var stick = isNearBottom(list);
    list.textContent = "";

    if (!state.roomItems.length) {
      var empty = document.createElement("p");
      empty.className = "empty-note";
      empty.textContent = "아직 대화가 없습니다. 아래에서 첫 질문을 보내 보세요.";
      list.appendChild(empty);
      syncRestoreButton();
      return;
    }

    var items = state.roomItems.filter(itemMatches);
    if (!items.length) {
      var noMatch = document.createElement("p");
      noMatch.className = "empty-note";
      noMatch.textContent = "검색어·필터에 맞는 대화가 없습니다.";
      list.appendChild(noMatch);
      syncRestoreButton();
      return;
    }

    var hiddenCount = Math.max(0, items.length - state.roomLimit);
    if (hiddenCount > 0) {
      items = items.slice(-state.roomLimit);
      var moreBtn = document.createElement("button");
      moreBtn.type = "button";
      moreBtn.className = "more-btn";
      moreBtn.textContent = "이전 대화 " + hiddenCount + "건 더 보기";
      moreBtn.addEventListener("click", function () {
        state.roomLimit += 120;
        renderRoom();
      });
      list.appendChild(moreBtn);
    }

    var frag = document.createDocumentFragment();
    items.forEach(function (item) {
      var author = answererOf(item);
      var isMeeting = Boolean(item.meeting_id);

      if (isMeeting) {
        if (Number(item.turn_index) === 1) {
          var qKey = item.id + ":q";
          if (!state.hidden.has(qKey)) {
            frag.appendChild(
              makeMessageRow({
                author: "me",
                text: item.topic || stripTurnHeader(item.message),
                meta: "회의 1/" + item.max_turns,
                time: fmt(item.created_at),
                item: item,
                key: qKey
              })
            );
          }
        } else {
          // 2턴 이후 중계문은 말풍선 대신 가운데 한 줄 배지로 접는다.
          frag.appendChild(makeRelayBadge(item.turn_index, item.max_turns, NAMES[author]));
        }
      } else {
        var mine = state.sentIds.has(item.id);
        var mKey = item.id + ":q";
        if (!state.hidden.has(mKey)) {
          frag.appendChild(
            makeMessageRow({
              author: mine ? "me" : author,
              text: item.message,
              time: fmt(item.created_at),
              item: item,
              key: mKey,
              waiting: !item.reply && item.status === "pending"
            })
          );
        }
      }

      if (item.reply) {
        var rKey = item.id + ":r";
        if (!state.hidden.has(rKey)) {
          frag.appendChild(
            makeMessageRow({
              author: author,
              text: item.reply,
              meta: isMeeting ? "회의 " + item.turn_index + "/" + item.max_turns : "",
              time: fmt(item.replied_at),
              item: item,
              key: rKey
            })
          );
        }
      }

      if (item.status === "pending" && (item.source === "claude" || item.source === "chatgpt")) {
        frag.appendChild(makeManualReply(item));
      }
    });
    list.appendChild(frag);
    if (stick) list.scrollTop = list.scrollHeight;
    syncRestoreButton();
  }

  function syncRestoreButton() {
    var btn = el("restore-btn");
    if (!btn) return;
    var count = state.hidden.size;
    btn.hidden = count === 0;
    btn.textContent = count ? "되돌리기 (" + count + ")" : "되돌리기";
  }

  function sendRoom(event) {
    event.preventDefault();
    if (!RELAY) {
      setStatus("config.js 의 RELAY_BASE_URL 을 먼저 채워 주세요.", true);
      return;
    }
    var input = el("room-input");
    var text = input.value.trim();
    if (!text || state.busy) return;
    state.busy = true;
    var meetingTurns = state.meeting.enabled ? state.meeting.turns : 1;
    api("/api/muse-chat/send", {
      method: "POST",
      body: { message: text, source: "web", meeting_turns: meetingTurns }
    })
      .then(function (data) {
        var item = (data && data.item) || {};
        markSent(item.id);
        input.value = "";
        return syncRoom();
      })
      .catch(roomError)
      .then(function () {
        state.busy = false;
      });
  }

  // ---------------------------------------------------------------- 회의 토글
  function syncMeetingUi() {
    var meeting = state.meeting;
    var singleBtn = document.querySelector('[data-mode="single"]');
    var meetingBtn = document.querySelector('[data-mode="meeting"]');
    if (singleBtn) singleBtn.classList.toggle("is-active", !meeting.enabled);
    if (meetingBtn) meetingBtn.classList.toggle("is-active", meeting.enabled);
    el("turn-pills").hidden = !meeting.enabled;
    Array.prototype.forEach.call(document.querySelectorAll("[data-turns]"), function (btn) {
      btn.classList.toggle("is-active", Number(btn.dataset.turns) === meeting.turns);
    });
    var input = el("room-input");
    var hint = el("room-hint");
    if (meeting.enabled) {
      input.placeholder = "회의 주제를 적어 주세요 — " + meeting.turns + "턴 동안 두 AI가 이어서 답합니다";
      hint.textContent =
        "🤝 자동 회의 " + meeting.turns + "턴 · 첫 답변은 메타 뮤즈, 다음은 피클AI 순서로 이어집니다.";
    } else {
      input.placeholder = "한 번만 물어볼 내용을 적어 주세요";
      hint.textContent = "💬 1회 질문 · 한 번 묻고 한 번 답합니다.";
    }
  }

  // ---------------------------------------------------------------- 이벤트 연결
  function bindUi() {
    el("tab-desk").addEventListener("click", function () {
      switchTab("desk");
    });
    el("tab-room").addEventListener("click", function () {
      switchTab("room");
    });
    el("logout-btn").addEventListener("click", function () {
      logout("");
    });
    el("desk-form").addEventListener("submit", sendDesk);
    el("room-form").addEventListener("submit", sendRoom);

    el("desk-target").addEventListener("click", function (event) {
      var btn = event.target.closest("[data-target]");
      if (!btn) return;
      state.target = btn.dataset.target;
      Array.prototype.forEach.call(el("desk-target").querySelectorAll(".pill"), function (node) {
        node.classList.toggle("is-active", node === btn);
      });
    });

    el("mode-toggle").addEventListener("click", function (event) {
      var btn = event.target.closest("[data-mode]");
      if (!btn) return;
      state.meeting.enabled = btn.dataset.mode === "meeting";
      saveMeeting();
      syncMeetingUi();
    });

    el("turn-pills").addEventListener("click", function (event) {
      var btn = event.target.closest("[data-turns]");
      if (!btn) return;
      state.meeting.turns = Number(btn.dataset.turns);
      saveMeeting();
      syncMeetingUi();
    });

    el("restore-btn").addEventListener("click", function () {
      state.hidden.clear();
      renderRoom();
    });

    el("room-search").addEventListener("input", function (event) {
      state.search = event.target.value || "";
      state.roomLimit = 120;
      el("search-clear").hidden = !state.search;
      renderRoom();
    });

    el("search-clear").addEventListener("click", function () {
      state.search = "";
      el("room-search").value = "";
      el("search-clear").hidden = true;
      renderRoom();
    });

    el("room-filters").addEventListener("click", function (event) {
      var btn = event.target.closest("[data-filter]");
      if (!btn) return;
      state.filter = btn.dataset.filter;
      state.roomLimit = 120;
      Array.prototype.forEach.call(
        el("room-filters").querySelectorAll(".chip"),
        function (node) {
          node.classList.toggle("is-active", node === btn);
        }
      );
      renderRoom();
    });

    el("room-list").addEventListener("submit", function (event) {
      var form = event.target.closest(".manual-reply");
      if (!form) return;
      event.preventDefault();
      var id = form.dataset.id;
      var input = form.querySelector("textarea");
      var text = input ? input.value.trim() : "";
      if (!id || !text || state.busy) return;
      state.busy = true;
      api("/api/agent-chat/reply", { method: "POST", body: { id: id, reply: text } })
        .then(function () {
          delete state.drafts[id];
          setStatus("수동 답변을 보냈습니다");
          return syncRoom();
        })
        .then(syncUsage)
        .catch(roomError)
        .then(function () {
          state.busy = false;
        });
    });

    ["desk-input", "room-input"].forEach(function (id) {
      el(id).addEventListener("keydown", function (event) {
        if (event.key === "Enter" && !event.shiftKey) {
          event.preventDefault();
          var form = event.target.closest("form");
          if (form && typeof form.requestSubmit === "function") form.requestSubmit();
        }
      });
    });
  }

  // ---------------------------------------------------------------- 시작
  function resumeSession() {
    api("/api/auth/me")
      .then(function (me) {
        state.email = (me && me.email) || state.email;
        showMain();
      })
      .catch(function (err) {
        if (err && err.code === 401) return; // logout() 이 이미 처리
        showLogin(err.message || "세션 확인에 실패했습니다.");
      });
  }

  function boot() {
    bindUi();
    var raw = "";
    try {
      raw = sessionStorage.getItem(KEY_SESSION) || "";
    } catch (err) {
      raw = "";
    }
    if (raw) {
      try {
        var saved = JSON.parse(raw);
        state.token = saved.token || "";
        state.email = saved.email || "";
      } catch (err) {
        state.token = "";
      }
    }
    if (state.token) {
      el("main-screen").hidden = false;
      el("login-screen").hidden = true;
      resumeSession();
    } else {
      showLogin("");
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
