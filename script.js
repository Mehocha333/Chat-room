import {
  SimplePool,
  generateSecretKey,
  getPublicKey,
  finalizeEvent
} from "https://esm.sh/nostr-tools@2.10.4";

// =========================================================================
// NOSTR CONFIGURATION (Zero accounts or API keys needed)
// =========================================================================
const RELAYS = [
  "wss://relay.damus.io",
  "wss://nos.lol",
  "wss://relay.nostr.band",
  "wss://relay.snort.social"
];

// Change this tag if you want your own private/custom room name
const ROOM_TAG = "aqua-lounge-room-001";
const HEARTBEAT_MS = 30000; // Ping every 30s to stay in Online Users
const USER_TIMEOUT_MS = 95000; // Remove user if silent for 95s

const $ = (id) => document.getElementById(id);
const messagesEl = $("messages");
const nicknameInput = $("nickname");
const messageInput = $("messageInput");
const sendBtn = $("sendBtn");
const joinBtn = $("joinBtn");
const userListEl = $("userList");

const pool = new SimplePool();
const secretKey = generateSecretKey();
const myPubkey = getPublicKey(secretKey);

let currentUser = "";
let muted = false;
let initialLoadDone = false;
let audioCtx = null;
let heartbeatTimer = null;

const seenEvents = new Set();
const activeUsers = new Map(); // pubkey -> { name, lastSeen }

const pad = (n) => String(n).padStart(2, "0");

function formatTime(unixSeconds) {
  const d = unixSeconds ? new Date(unixSeconds * 1000) : new Date();
  return pad(d.getHours()) + ":" + pad(d.getMinutes());
}

// Retro 2005 aqua chime using Web Audio API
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
  } catch {
    // Ignore if browser blocks audio before user interaction
  }
}

function setConnectionUI(online, label) {
  $("connectionStatus").textContent = label;
  $("liveDot").classList.toggle("offline", !online);
  $("sidebarNote").innerHTML = `● CONNECTION STATUS: ${online ? "NOSTR RELAYS" : "CONNECTING..."}<br>Decentralized live chat. No server required.`;
  $("footerStatus").innerHTML = online
    ? "<b>●</b> RELAYS CONNECTED"
    : "<b>●</b> CONNECTING...";
  $("settingsInfo").textContent =
    "Connected to public Nostr relays. Messages are signed in your browser and broadcast live with no central database.";
}

// Insert messages in chronological order (relays can deliver history out of order)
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

  // Find correct chronological spot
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
    if (now - info.lastSeen > USER_TIMEOUT_MS) {
      activeUsers.delete(pubkey);
    }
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

// Periodically prune inactive users
setInterval(renderUsers, 15000);

async function publishEvent(kind, content, extraTags = []) {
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
  await Promise.any(pool.publish(RELAYS, event));
  return event;
}

// =========================================================================
// SUBSCRIBE TO NOSTR RELAYS
// =========================================================================
setConnectionUI(false, "CONNECTING TO RELAYS...");

const sinceSeconds = Math.floor(Date.now() / 1000) - 60 * 60 * 24; // Last 24h

pool.subscribeMany(
  RELAYS,
  [
    {
      kinds: [1, 20000],
      "#t": [ROOM_TAG],
      since: sinceSeconds,
      limit: 60
    }
  ],
  {
    onevent(event) {
      if (seenEvents.has(event.id)) return;
      seenEvents.add(event.id);

      const nickTag = event.tags.find((t) => t[0] === "nick");
      const typeTag = event.tags.find((t) => t[0] === "type");
      const senderName = nickTag ? nickTag[1] : event.pubkey.slice(0, 8);
      const eventType = typeTag ? typeTag[1] : "chat";

      // Handle presence / leave events (kind 20000 ephemeral)
      if (event.kind === 20000) {
        if (eventType === "leave") {
          activeUsers.delete(event.pubkey);
          renderUsers();
        } else if (eventType === "presence") {
          activeUsers.set(event.pubkey, {
            name: senderName,
            lastSeen: Date.now()
          });
          renderUsers();
        }
        return;
      }

      // Handle chat & join messages (kind 1)
      if (event.kind === 1) {
        const isSystem = eventType === "join";
        const displayWho = isSystem ? "System" : senderName;

        addMessageToUI(displayWho, event.content, event.created_at, isSystem);

        // If recent (last 90s), mark user as active
        if (Date.now() - event.created_at * 1000 < USER_TIMEOUT_MS) {
          activeUsers.set(event.pubkey, {
            name: senderName,
            lastSeen: event.created_at * 1000
          });
          renderUsers();
        }

        if (initialLoadDone && event.pubkey !== myPubkey) {
          playChime(isSystem ? "join" : "message");
        }
      }
    },
    oneose() {
      initialLoadDone = true;
      setConnectionUI(true, `LIVE // ${RELAYS.length} RELAYS`);
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }
  }
);

// =========================================================================
// JOIN & SEND HANDLERS
// =========================================================================
async function joinRoom() {
  const value = nicknameInput.value.trim().replace(/\s+/g, " ");
  if (!value) {
    nicknameInput.focus();
    return;
  }
  if (value.length > 18 || currentUser) return;

  currentUser = value;
  nicknameInput.disabled = true;
  joinBtn.disabled = true;
  joinBtn.style.opacity = ".55";
  messageInput.disabled = false;
  sendBtn.disabled = false;
  messageInput.focus();

  activeUsers.set(myPubkey, { name: currentUser, lastSeen: Date.now() });
  renderUsers();
  playChime("join");

  // Broadcast join + start presence heartbeat
  try {
    const joinEv = await publishEvent(1, `${currentUser} joined the room.`, [
      ["nick", currentUser],
      ["type", "join"]
    ]);
    addMessageToUI("System", joinEv.content, joinEv.created_at, true);

    await publishEvent(20000, "online", [
      ["nick", currentUser],
      ["type", "presence"]
    ]);

    heartbeatTimer = setInterval(() => {
      publishEvent(20000, "online", [
        ["nick", currentUser],
        ["type", "presence"]
      ]).catch(() => {});
    }, HEARTBEAT_MS);
  } catch {
    addMessageToUI(
      "System",
      "Could not reach Nostr relays. Check your connection.",
      Math.floor(Date.now() / 1000),
      true
    );
  }
}

joinBtn.addEventListener("click", joinRoom);
nicknameInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    joinRoom();
  }
});

$("chatForm").addEventListener("submit", async (e) => {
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
    const ev = await publishEvent(1, text, [
      ["nick", currentUser],
      ["type", "chat"]
    ]);
    addMessageToUI(currentUser, text, ev.created_at, false);
    activeUsers.set(myPubkey, { name: currentUser, lastSeen: Date.now() });
    renderUsers();
  } catch {
    addMessageToUI(
      "System",
      "Failed to send message to relays.",
      Math.floor(Date.now() / 1000),
      true
    );
  }
});

// Best-effort leave notification on tab close
window.addEventListener("beforeunload", () => {
  if (!currentUser) return;
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  publishEvent(20000, "offline", [
    ["nick", currentUser],
    ["type", "leave"]
  ]).catch(() => {});
});

// =========================================================================
// UI CONTROLS (SOUND, SIDEBAR, SETTINGS MODAL)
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