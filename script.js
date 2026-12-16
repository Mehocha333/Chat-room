import {
  generateSecretKey,
  getPublicKey,
  finalizeEvent
} from "https://cdn.jsdelivr.net/npm/nostr-tools@2.10.4/+esm";

// =========================================================================
// NOSTR CONFIGURATION
// =========================================================================
const RELAYS = [
  "wss://relay.damus.io",
  "wss://nos.lol",
  "wss://relay.primal.net",
  "wss://relay.snort.social"
];

const ROOM_TAG = "aqua-lounge-room-001";
const HEARTBEAT_MS = 30000;
const USER_TIMEOUT_MS = 95000;
const STORAGE_SK_KEY = "aqua_nostr_sk_v1";
const STORAGE_NICK_KEY = "aqua_nostr_nick_v1";

const $ = (id) => document.getElementById(id);
const messagesEl = $("messages");
const nicknameInput = $("nickname");
const messageInput = $("messageInput");
const sendBtn = $("sendBtn");
const joinBtn = $("joinBtn");
const leaveBtn = $("leaveBtn");
const userListEl = $("userList");

function getOrCreateSecretKey() {
  try {
    const saved = localStorage.getItem(STORAGE_SK_KEY);
    if (saved) return new Uint8Array(JSON.parse(saved));
  } catch {}
  const sk = generateSecretKey();
  try {
    localStorage.setItem(STORAGE_SK_KEY, JSON.stringify(Array.from(sk)));
  } catch {}
  return sk;
}

const secretKey = getOrCreateSecretKey();
const myPubkey = getPublicKey(secretKey);
const subId = "aqua_" + Math.random().toString(36).slice(2, 10);

let currentUser = "";
let myJoinedAt = 0;
let muted = false;
let initialLoadDone = false;
let autoJoinAttempted = false;
let audioCtx = null;
let heartbeatTimer = null;

const sockets = new Map();
const seenEvents = new Set();
const activeUsers = new Map(); // pubkey -> { name, lastSeen, joinedAt }

const pad = (n) => String(n).padStart(2, "0");

function formatTime(unixSeconds) {
  const d = unixSeconds ? new Date(unixSeconds * 1000) : new Date();
  return pad(d.getHours()) + ":" + pad(d.getMinutes());
}

function playChime(type = "message") {
  if (muted) return;
  try {
    if (!audioCtx) {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (audioCtx.state === "suspended") audioCtx.resume();

    const now = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = "sine";

    if (type === "join") {
      osc.frequency.setValueAtTime(523.25, now);
      osc.frequency.exponentialRampToValueAtTime(783.99, now + 0.12);
    } else {
      osc.frequency.setValueAtTime(659.25, now);
      osc.frequency.exponentialRampToValueAtTime(880, now + 0.09);
    }

    gain.gain.setValueAtTime(0.08, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.22);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start(now);
    osc.stop(now + 0.24);
  } catch {}
}

function updateConnectionStatus() {
  let openCount = 0;
  for (const ws of sockets.values()) {
    if (ws.readyState === WebSocket.OPEN) openCount++;
  }

  const online = openCount > 0;
  $("connectionStatus").textContent = online
    ? `LIVE // ${openCount}/${RELAYS.length} RELAYS`
    : "CONNECTING TO RELAYS...";
  $("liveDot").classList.toggle("offline", !online);
  $("sidebarNote").innerHTML = `● CONNECTION STATUS: ${online ? `LIVE (${openCount} RELAYS)` : "OFFLINE"}<br>Decentralized live chat. No server required.`;
  $("footerStatus").innerHTML = online
    ? "<b>●</b> RELAYS CONNECTED"
    : "<b>●</b> CONNECTING...";
}

function addMessageToUI(name, text, createdAt, system = false) {
  const row = document.createElement("div");
  row.className = "message";
  row.dataset.ts = String(createdAt || 0);

  const who = document.createElement("div");
  who.className = "name";
  who.textContent = name;

  const time = document.createElement("span");
  time.className = "time";
  time.textContent = formatTime(createdAt);
  who.appendChild(time);

  const body = document.createElement("div");
  body.className = "body" + (system ? " system" : "");
  body.textContent = text;

  row.append(who, body);

  const existing = Array.from(messagesEl.children);
  const nextNode = existing.find((el) => Number(el.dataset.ts || 0) > createdAt);
  if (nextNode) {
    messagesEl.insertBefore(row, nextNode);
  } else {
    messagesEl.appendChild(row);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  const total = messagesEl.querySelectorAll(".message").length;
  $("messageCount").textContent = pad(total) + " MESSAGES";
}

function renderUsers() {
  const now = Date.now();
  for (const [pubkey, info] of activeUsers.entries()) {
    if (now - info.lastSeen > USER_TIMEOUT_MS) activeUsers.delete(pubkey);
  }

  userListEl.innerHTML = "";
  for (const [pubkey, info] of activeUsers.entries()) {
    const isMe = pubkey === myPubkey;
    const item = document.createElement("div");
    item.className = "user" + (isMe ? " me" : "");
    const dot = document.createElement("i");
    dot.className = "user-dot";
    item.append(dot, document.createTextNode(info.name + (isMe ? " (you)" : "")));
    userListEl.appendChild(item);
  }

  const count = activeUsers.size;
  $("userCount").textContent = pad(count);
  $("onlineMeta").textContent = count;
}

setInterval(renderUsers, 15000);

function isNicknameTaken(name) {
  const target = name.trim().toLowerCase();
  const now = Date.now();
  for (const [pubkey, info] of activeUsers.entries()) {
    if (
      pubkey !== myPubkey &&
      now - info.lastSeen <= USER_TIMEOUT_MS &&
      info.name.trim().toLowerCase() === target
    ) {
      return true;
    }
  }
  return false;
}

function checkNicknameCollision(otherPubkey, otherName, otherJoinedAt) {
  if (!currentUser || otherPubkey === myPubkey) return;
  if (otherName.trim().toLowerCase() !== currentUser.trim().toLowerCase()) return;

  // Earlier joinedAt wins; if tied, lower pubkey wins
  const otherWasFirst =
    otherJoinedAt < myJoinedAt ||
    (otherJoinedAt === myJoinedAt && otherPubkey < myPubkey);

  if (otherWasFirst) {
    const msg = `Nickname "${currentUser}" is already in use by someone else. Please choose another.`;
    leaveRoom(msg);
  }
}

function handleNostrEvent(event) {
  if (!event || !event.id || seenEvents.has(event.id)) return;
  seenEvents.add(event.id);

  const tags = Array.isArray(event.tags) ? event.tags : [];
  const nickTag = tags.find((t) => t[0] === "nick");
  const typeTag = tags.find((t) => t[0] === "type");
  const joinedTag = tags.find((t) => t[0] === "joined");

  const senderName = nickTag ? nickTag[1] : event.pubkey.slice(0, 8);
  const eventType = typeTag ? typeTag[1] : "chat";
  const senderJoinedAt = joinedTag ? Number(joinedTag[1]) : event.created_at;

  if (event.kind === 20000) {
    // Someone just opened the page and asked who is online -> reply immediately
    if (eventType === "ping") {
      if (currentUser && event.pubkey !== myPubkey) {
        try {
          publishEvent(20000, "online", [
            ["nick", currentUser],
            ["type", "presence"],
            ["joined", String(myJoinedAt)]
          ]);
        } catch {}
      }
      return;
    }

    if (eventType === "leave") {
      activeUsers.delete(event.pubkey);
      renderUsers();
    } else if (eventType === "presence") {
      activeUsers.set(event.pubkey, {
        name: senderName,
        lastSeen: Date.now(),
        joinedAt: senderJoinedAt
      });
      renderUsers();
      checkNicknameCollision(event.pubkey, senderName, senderJoinedAt);
    }
    return;
  }

  if (event.kind === 1) {
    const isSystem = eventType === "join";
    const displayWho = isSystem ? "System" : senderName;
    addMessageToUI(displayWho, event.content, event.created_at, isSystem);

    if (Date.now() - event.created_at * 1000 < USER_TIMEOUT_MS) {
      activeUsers.set(event.pubkey, {
        name: senderName,
        lastSeen: event.created_at * 1000,
        joinedAt: senderJoinedAt
      });
      renderUsers();
      checkNicknameCollision(event.pubkey, senderName, senderJoinedAt);
    }
    if (initialLoadDone && event.pubkey !== myPubkey) {
      playChime(isSystem ? "join" : "message");
    }
  }
}

function tryAutoJoin() {
  if (autoJoinAttempted) return;
  autoJoinAttempted = true;
  const savedNick = localStorage.getItem(STORAGE_NICK_KEY);
  if (savedNick && !currentUser) {
    nicknameInput.value = savedNick;
    joinRoom(true);
  }
}

function connectRelay(url) {
  const sinceSeconds = Math.floor(Date.now() / 1000) - 60 * 60 * 24;
  const ws = new WebSocket(url);
  sockets.set(url, ws);

  ws.onopen = () => {
    updateConnectionStatus();
    ws.send(
      JSON.stringify([
        "REQ",
        subId,
        { kinds: [1, 20000], "#t": [ROOM_TAG], since: sinceSeconds, limit: 60 }
      ])
    );

    // Ask who is currently online right away
    try {
      const pingEvent = finalizeEvent(
        {
          kind: 20000,
          created_at: Math.floor(Date.now() / 1000),
          tags: [["t", ROOM_TAG], ["type", "ping"]],
          content: "ping"
        },
        secretKey
      );
      seenEvents.add(pingEvent.id);
      ws.send(JSON.stringify(["EVENT", pingEvent]));
    } catch {}

    if (currentUser) {
      try {
        publishEvent(20000, "online", [
          ["nick", currentUser],
          ["type", "presence"],
          ["joined", String(myJoinedAt)]
        ]);
      } catch {}
    }
  };

  ws.onmessage = (msgEvent) => {
    try {
      const data = JSON.parse(msgEvent.data);
      if (data[0] === "EVENT" && data[2]) {
        handleNostrEvent(data[2]);
      } else if (data[0] === "EOSE") {
        initialLoadDone = true;
        messagesEl.scrollTop = messagesEl.scrollHeight;
        setTimeout(tryAutoJoin, 350);
      }
    } catch {}
  };

  ws.onclose = () => {
    updateConnectionStatus();
    setTimeout(() => connectRelay(url), 5000);
  };

  ws.onerror = () => ws.close();
}

updateConnectionStatus();
RELAYS.forEach(connectRelay);
setTimeout(tryAutoJoin, 1800);

function publishEvent(kind, content, extraTags = []) {
  const event = finalizeEvent(
    {
      kind,
      created_at: Math.floor(Date.now() / 1000),
      tags: [["t", ROOM_TAG], ...extraTags],
      content
    },
    secretKey
  );
  seenEvents.add(event.id);
  const payload = JSON.stringify(["EVENT", event]);

  let sentCount = 0;
  for (const ws of sockets.values()) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(payload);
      sentCount++;
    }
  }
  if (sentCount === 0) throw new Error("No open relays");
  return event;
}

// =========================================================================
// JOIN / CHANGE NICKNAME / SEND
// =========================================================================
function joinRoom(silent = false) {
  nicknameInput.setCustomValidity("");
  const value = nicknameInput.value.trim().replace(/\s+/g, " ");
  if (!value) {
    nicknameInput.focus();
    return;
  }
  if (value.length > 18 || currentUser) return;

  if (isNicknameTaken(value)) {
    const msg = `Nickname "${value}" is already in use. Please choose another.`;
    nicknameInput.setCustomValidity(msg);
    nicknameInput.reportValidity();
    addMessageToUI("System", msg, Math.floor(Date.now() / 1000), true);
    if (silent) localStorage.removeItem(STORAGE_NICK_KEY);
    nicknameInput.focus();
    return;
  }

  currentUser = value;
  myJoinedAt = Math.floor(Date.now() / 1000);
  localStorage.setItem(STORAGE_NICK_KEY, currentUser);

  nicknameInput.disabled = true;
  joinBtn.classList.add("hidden");
  leaveBtn.classList.remove("hidden");
  messageInput.disabled = false;
  sendBtn.disabled = false;
  if (!silent) messageInput.focus();

  activeUsers.set(myPubkey, {
    name: currentUser,
    lastSeen: Date.now(),
    joinedAt: myJoinedAt
  });
  renderUsers();

  if (!silent) playChime("join");

  try {
    if (!silent) {
      const joinEv = publishEvent(1, `${currentUser} joined the room.`, [
        ["nick", currentUser],
        ["type", "join"],
        ["joined", String(myJoinedAt)]
      ]);
      addMessageToUI("System", joinEv.content, joinEv.created_at, true);
    }
    publishEvent(20000, "online", [
      ["nick", currentUser],
      ["type", "presence"],
      ["joined", String(myJoinedAt)]
    ]);
  } catch {}

  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = setInterval(() => {
    try {
      publishEvent(20000, "online", [
        ["nick", currentUser],
        ["type", "presence"],
        ["joined", String(myJoinedAt)]
      ]);
    } catch {}
  }, HEARTBEAT_MS);
}

function leaveRoom(reason = "") {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (currentUser) {
    try {
      publishEvent(20000, "offline", [
        ["nick", currentUser],
        ["type", "leave"]
      ]);
    } catch {}
  }
  currentUser = "";
  myJoinedAt = 0;
  localStorage.removeItem(STORAGE_NICK_KEY);
  activeUsers.delete(myPubkey);
  renderUsers();

  nicknameInput.disabled = false;
  joinBtn.classList.remove("hidden");
  leaveBtn.classList.add("hidden");
  messageInput.disabled = true;
  sendBtn.disabled = true;

  if (typeof reason === "string" && reason) {
    nicknameInput.setCustomValidity(reason);
    nicknameInput.reportValidity();
    addMessageToUI("System", reason, Math.floor(Date.now() / 1000), true);
  } else {
    nicknameInput.setCustomValidity("");
  }
  nicknameInput.focus();
}

nicknameInput.addEventListener("input", () => nicknameInput.setCustomValidity(""));
joinBtn.addEventListener("click", () => joinRoom(false));
leaveBtn.addEventListener("click", () => leaveRoom(""));
nicknameInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    joinRoom(false);
  }
});

$("chatForm").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!currentUser) {
    nicknameInput.focus();
    return;
  }
  const text = messageInput.value.trim();
  if (!text) return;

  messageInput.value = "";
  messageInput.focus();

  try {
    const ev = publishEvent(1, text, [
      ["nick", currentUser],
      ["type", "chat"],
      ["joined", String(myJoinedAt)]
    ]);
    addMessageToUI(currentUser, text, ev.created_at, false);
    activeUsers.set(myPubkey, {
      name: currentUser,
      lastSeen: Date.now(),
      joinedAt: myJoinedAt
    });
    renderUsers();
  } catch {
    addMessageToUI(
      "System",
      "Not connected to any relays yet. Check your connection.",
      Math.floor(Date.now() / 1000),
      true
    );
  }
});

window.addEventListener("beforeunload", () => {
  if (!currentUser) return;
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  try {
    publishEvent(20000, "offline", [
      ["nick", currentUser],
      ["type", "leave"]
    ]);
  } catch {}
});

// =========================================================================
// UI CONTROLS
// =========================================================================
$("usersBtn").addEventListener("click", () => {
  const hidden = $("sidebar").classList.toggle("hidden");
  $("contentGrid").classList.toggle("sidebar-hidden", hidden);
  $("usersBtn").setAttribute("aria-pressed", String(hidden));
});

$("muteBtn").addEventListener("click", () => {
  muted = !muted;
  $("muteBtn").setAttribute("aria-pressed", String(muted));
  $("muteBtn").textContent = muted ? "♪̸" : "♫";
  $("muteBtn").title = muted ? "Sound muted" : "Toggle sound";
});

$("settingsBtn").addEventListener("click", () => $("settingsModal").classList.remove("hidden"));
$("closeSettings").addEventListener("click", () => $("settingsModal").classList.add("hidden"));
$("settingsModal").addEventListener("click", (e) => {
  if (e.target === $("settingsModal")) $("settingsModal").classList.add("hidden");
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") $("settingsModal").classList.add("hidden");
});