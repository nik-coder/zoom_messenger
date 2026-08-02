// ===========================================================================
// Pulse Messenger — client app
// ===========================================================================
const socket = io();
const callManager = new CallManager();
const ME = window.CURRENT_USER;

const state = {
  view: "dms",              // dms | channels | meetings
  conversations: [],
  allUsers: [],
  activeConv: null,
  activeThreadParent: null,
  typingTimeout: null,
  recording: null,          // { recorder, chunks, kind }
  inCall: false,
  callConvId: null,
  dismissedCalls: new Set(),
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function escapeHtml(str) {
  const d = document.createElement("div");
  d.textContent = str || "";
  return d.innerHTML;
}

function timeAgo(iso) {
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function initialsOf(name) {
  const parts = (name || "").trim().split(" ");
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return (name || "??").slice(0, 2).toUpperCase();
}

function toast(msg) {
  const t = document.createElement("div");
  t.className = "toast";
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2600);
}

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------
async function loadUsers() {
  const res = await fetch("/api/users");
  state.allUsers = await res.json();
}

async function loadConversations() {
  const res = await fetch("/api/conversations");
  state.conversations = await res.json();
  renderList();
}

async function loadMeetings() {
  const res = await fetch("/api/meetings");
  const meetings = await res.json();
  renderMeetings(meetings);
}

// ---------------------------------------------------------------------------
// Sidebar rendering
// ---------------------------------------------------------------------------
function setView(view) {
  state.view = view;
  $$(".rail-btn[data-view]").forEach((b) => b.classList.toggle("active", b.dataset.view === view));

  const isMeetings = view === "meetings";
  $("#sidebarList").style.display = isMeetings ? "none" : "flex";
  $("#meetingsView").style.display = isMeetings ? "block" : "none";
  $("#conversationView").style.display = "none";
  stopMessagePolling();
  closeThread();
  $("#emptyState").style.display = isMeetings ? "none" : "flex";
  $("#listTitle").textContent = view === "dms" ? "Messages" : view === "channels" ? "Channels" : "Meetings";

  if (isMeetings) {
    loadMeetings();
  } else {
    renderList();
  }
}

function renderList() {
  const scroll = $("#listScroll");
  scroll.innerHTML = "";
  const q = ($("#searchInput").value || "").toLowerCase();

  if (state.view === "dms") {
    const dms = state.conversations.filter((c) => c.type === "dm" || c.type === "group");
    const filtered = dms.filter((c) => (c.name || "").toLowerCase().includes(q));
    scroll.appendChild(sectionLabel("Direct & groups", () => openNewConvModal("dm")));
    filtered
      .sort((a, b) => (b.last_message?.created_at || "").localeCompare(a.last_message?.created_at || ""))
      .forEach((c) => scroll.appendChild(convItem(c)));
    if (filtered.length === 0) scroll.appendChild(emptyHint("No conversations yet. Hit + to start one."));
  } else if (state.view === "channels") {
    const channels = state.conversations.filter((c) => c.type === "channel");
    const filtered = channels.filter((c) => (c.name || "").toLowerCase().includes(q));
    const label = sectionLabel("Your channels", () => openNewConvModal("channel"));
    scroll.appendChild(label);
    filtered.forEach((c) => scroll.appendChild(convItem(c)));
    const browseBtn = document.createElement("div");
    browseBtn.className = "conv-item";
    browseBtn.innerHTML = `<div class="avatar" style="background:var(--bg-3); color:var(--text-1);">＋</div>
      <div class="conv-meta"><div class="name">Browse public channels</div></div>`;
    browseBtn.onclick = openBrowseModal;
    scroll.appendChild(browseBtn);
  }
}

function sectionLabel(text, onAdd) {
  const el = document.createElement("div");
  el.className = "section-label";
  el.innerHTML = `<span>${text}</span><button class="add-btn">+</button>`;
  el.querySelector(".add-btn").onclick = onAdd;
  return el;
}

function emptyHint(text) {
  const el = document.createElement("div");
  el.style.cssText = "padding:20px 14px; color:var(--text-2); font-size:13px;";
  el.textContent = text;
  return el;
}

function convItem(c) {
  const el = document.createElement("div");
  el.className = "conv-item" + (state.activeConv?.id === c.id ? " active" : "");
  const isOnline = c.type === "dm" && c.dm_user?.is_online;
  const color = c.type === "dm" ? (c.dm_user?.avatar_color || "#5B7CFA") : "#5B7CFA";
  const label = c.type === "channel" ? `<span class="conv-hash">#</span>${escapeHtml(c.name)}` : escapeHtml(c.name || "Conversation");
  const preview = c.last_message
    ? c.last_message.deleted
      ? "🚫 Message deleted"
      : `${c.last_message.sender ? escapeHtml(c.last_message.sender.display_name.split(" ")[0]) + ": " : ""}${
          c.last_message.attachment_type ? "📎 " + (c.last_message.attachment_type) : escapeHtml(c.last_message.content || "")
        }`
    : c.description ? escapeHtml(c.description) : "No messages yet";

  el.innerHTML = `
    <div class="avatar" style="background:${color}">
      ${c.type === "channel" ? "#" : initialsOf(c.name)}
      ${c.type === "dm" ? `<span class="dot ${isOnline ? "on" : "off"}"></span>` : ""}
    </div>
    <div class="conv-meta">
      <div class="name">${label}</div>
      <div class="preview">${preview}</div>
    </div>`;
  el.onclick = () => openConversation(c);
  return el;
}

// ---------------------------------------------------------------------------
// Conversation view
// ---------------------------------------------------------------------------
async function openConversation(c) {
  state.activeConv = c;
  closeThread();
  closeMobileDrawer();
  $("#emptyState").style.display = "none";
  $("#meetingsView").style.display = "none";
  $("#conversationView").style.display = "flex";

  const color = c.type === "dm" ? (c.dm_user?.avatar_color || "#5B7CFA") : "#5B7CFA";
  $("#convAvatar").style.background = color;
  $("#convAvatar").textContent = c.type === "channel" ? "#" : initialsOf(c.name);
  $("#convName").textContent = c.type === "channel" ? "#" + c.name : (c.name || "Conversation");
  $("#convSub").textContent =
    c.type === "dm" ? (c.dm_user?.is_online ? "Online" : "Offline") :
    c.type === "channel" ? (c.description || `${c.member_ids.length} members`) :
    `${c.member_ids.length} members`;

  socket.emit("join_conversation", { conversation_id: c.id });
  renderList();
  await loadMessages(c.id);
}

async function loadMessages(convId) {
  const res = await fetch(`/api/conversations/${convId}/messages`);
  const msgs = await res.json();
  const scroll = $("#messagesScroll");
  scroll.innerHTML = "";
  msgs.forEach((m) => scroll.appendChild(renderMessage(m)));
  scroll.scrollTop = scroll.scrollHeight;
  startMessagePolling(convId);
}

function attachmentHtml(m) {
  if (!m.attachment_path) return "";
  if (m.attachment_type === "image") {
    return `<div><img src="${m.attachment_path}" style="max-width:280px; border-radius:12px; margin-top:6px; display:block;"></div>`;
  }
  if (m.attachment_type === "audio") {
    return `<audio controls src="${m.attachment_path}"></audio>`;
  }
  if (m.attachment_type === "video") {
    return `<video class="msg-media" controls src="${m.attachment_path}"></video>`;
  }
  return `<a href="${m.attachment_path}" target="_blank" class="attachment-card" style="text-decoration:none;">
    <div class="icon">📄</div>
    <div class="info">
      <div class="fname">${escapeHtml(m.attachment_name || "File")}</div>
      <div class="flabel">Download</div>
    </div>
  </a>`;
}

function renderMessage(m, opts = {}) {
  const row = document.createElement("div");
  row.className = "msg-row";
  row.dataset.id = m.id;
  const color = m.sender?.avatar_color || "#5B7CFA";
  const showThreadPill = !opts.inThread && m.reply_count > 0;
  const isMine = m.sender && m.sender.id === ME.id;

  let actionButtons = "";
  if (!m.deleted) {
    actionButtons += `<button class="copy-btn" title="Copy">📋</button>`;
    if (isMine) {
      actionButtons += `<button class="edit-btn" title="Edit">✏️</button>`;
      actionButtons += `<button class="delete-btn" title="Delete">🗑</button>`;
    }
    if (!opts.inThread) {
      actionButtons += `<button class="reply-btn" title="Reply in thread">↩ Thread</button>`;
    }
  }
  const actionsHtml = actionButtons ? `<div class="msg-actions">${actionButtons}</div>` : "";

  const bodyHtml = m.deleted
    ? `<div class="msg-text deleted-text">🚫 This message was deleted</div>`
    : `${m.content ? `<div class="msg-text">${escapeHtml(m.content)}</div>` : ""}${attachmentHtml(m)}`;

  row.innerHTML = `
    <div class="avatar sm" style="background:${color}; margin-top:2px;">${m.sender ? initialsOf(m.sender.display_name) : "?"}</div>
    <div class="msg-body">
      <div class="msg-head">
        <span class="who">${m.sender ? escapeHtml(m.sender.display_name) : "Unknown"}</span>
        <span class="time">${timeAgo(m.created_at)}${m.edited && !m.deleted ? " · edited" : ""}</span>
      </div>
      ${bodyHtml}
      ${showThreadPill ? `<div class="thread-reply-pill">💬 ${m.reply_count} repl${m.reply_count === 1 ? "y" : "ies"}</div>` : ""}
    </div>
    ${actionsHtml}
  `;

  row.querySelector(".copy-btn")?.addEventListener("click", () => copyMessage(m));
  row.querySelector(".edit-btn")?.addEventListener("click", () => startEditMessage(row, m));
  row.querySelector(".delete-btn")?.addEventListener("click", () => deleteMessage(m));
  if (!opts.inThread) {
    const openThread = () => openThreadPanel(m);
    row.querySelector(".reply-btn")?.addEventListener("click", openThread);
    row.querySelector(".thread-reply-pill")?.addEventListener("click", openThread);
  }
  return row;
}

function copyMessage(m) {
  const text = m.content || (m.attachment_path ? `${location.origin}${m.attachment_path}` : "");
  if (!text) { toast("Nothing to copy"); return; }
  navigator.clipboard.writeText(text)
    .then(() => toast("Copied to clipboard"))
    .catch(() => toast("Could not copy — check clipboard permissions"));
}

async function deleteMessage(m) {
  if (!confirm("Delete this message? This can't be undone.")) return;
  try {
    const res = await fetch(`/api/messages/${m.id}`, { method: "DELETE" });
    const updated = await res.json();
    if (!res.ok) { toast(updated.error || "Could not delete message"); return; }
    refreshMessageRow(updated);
    updateConvPreview(updated);
  } catch (e) {
    toast("Could not delete message — check your connection");
  }
}

function startEditMessage(row, m) {
  if (row.querySelector(".edit-wrap")) return; // already editing
  const body = row.querySelector(".msg-body");
  const textDiv = body.querySelector(".msg-text");
  const editWrap = document.createElement("div");
  editWrap.className = "edit-wrap";
  editWrap.innerHTML = `
    <textarea class="edit-textarea">${escapeHtml(m.content || "")}</textarea>
    <div class="edit-actions">
      <button class="btn btn-ghost edit-cancel" style="width:auto; padding:6px 12px; font-size:12px;">Cancel</button>
      <button class="btn btn-primary edit-save" style="width:auto; padding:6px 12px; font-size:12px;">Save</button>
    </div>
  `;
  if (textDiv) textDiv.replaceWith(editWrap);
  else body.querySelector(".msg-head").insertAdjacentElement("afterend", editWrap);

  const ta = editWrap.querySelector(".edit-textarea");
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
  ta.style.height = "auto";
  ta.style.height = Math.min(ta.scrollHeight, 200) + "px";

  const revert = () => refreshMessageRow(m);
  editWrap.querySelector(".edit-cancel").addEventListener("click", revert);
  editWrap.querySelector(".edit-save").addEventListener("click", async () => {
    const newContent = ta.value.trim();
    if (!newContent) { toast("Message can't be empty"); return; }
    try {
      const res = await fetch(`/api/messages/${m.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: newContent }),
      });
      const updated = await res.json();
      if (!res.ok) { toast(updated.error || "Could not edit message"); return; }
      refreshMessageRow(updated);
      updateConvPreview(updated);
    } catch (e) {
      toast("Could not edit message — check your connection");
    }
  });
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      editWrap.querySelector(".edit-save").click();
    } else if (e.key === "Escape") {
      revert();
    }
  });
}

function refreshMessageRow(m) {
  document.querySelectorAll(`.msg-row[data-id="${m.id}"]`).forEach((oldRow) => {
    const inThread = !!oldRow.closest("#threadMessagesScroll");
    const newRow = renderMessage(m, { inThread });
    oldRow.replaceWith(newRow);
  });
}

// ---------------------------------------------------------------------------
// Sending messages / typing
// ---------------------------------------------------------------------------
async function sendMessage(content, attachment = {}, parentId = null) {
  if (!state.activeConv) return;
  const convId = state.activeConv.id;
  try {
    const res = await fetch(`/api/conversations/${convId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content,
        parent_id: parentId,
        attachment_path: attachment.attachment_path,
        attachment_type: attachment.attachment_type,
        attachment_name: attachment.attachment_name,
      }),
    });
    if (!res.ok) { toast("Message failed to send"); return; }
    const m = await res.json();

    // Render immediately for the sender — don't wait on Socket.IO or the poll.
    if (!m.parent_id) {
      if (state.activeConv && state.activeConv.id === convId) {
        const scroll = $("#messagesScroll");
        if (!scroll.querySelector(`.msg-row[data-id="${m.id}"]`)) {
          scroll.appendChild(renderMessage(m));
          scroll.scrollTop = scroll.scrollHeight;
        }
      }
    } else if (state.activeThreadParent && state.activeThreadParent.id === m.parent_id) {
      const tScroll = $("#threadMessagesScroll");
      if (!tScroll.querySelector(`.msg-row[data-id="${m.id}"]`)) {
        tScroll.appendChild(renderMessage(m, { inThread: true }));
        tScroll.scrollTop = tScroll.scrollHeight;
      }
      bumpThreadPill(m.parent_id);
    }
    const conv = state.conversations.find((c) => c.id === m.conversation_id);
    if (conv && !m.parent_id) {
      conv.last_message = m;
      if (state.view !== "meetings") renderList();
    }
  } catch (e) {
    toast("Message failed to send — check your connection");
  }
}

function bumpThreadPill(parentId, replyCount) {
  document.querySelectorAll(`.msg-row[data-id="${parentId}"] .msg-body`).forEach((body) => {
    let pill = body.querySelector(".thread-reply-pill");
    const count = typeof replyCount === "number" ? replyCount : (parseInt(pill?.dataset.count || "0") + 1);
    const label = `💬 ${count} repl${count === 1 ? "y" : "ies"}`;
    if (pill) {
      pill.textContent = label;
      pill.dataset.count = count;
    } else {
      pill = document.createElement("div");
      pill.className = "thread-reply-pill";
      pill.dataset.count = count;
      pill.textContent = label;
      body.appendChild(pill);
    }
  });
}

$("#sendBtn").addEventListener("click", () => {
  const input = $("#messageInput");
  const text = input.value.trim();
  if (!text) return;
  sendMessage(text);
  input.value = "";
  input.style.height = "auto";
});

$("#messageInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    $("#sendBtn").click();
  } else if (state.activeConv) {
    socket.emit("typing", { conversation_id: state.activeConv.id });
  }
});
$("#messageInput").addEventListener("input", function () {
  this.style.height = "auto";
  this.style.height = Math.min(this.scrollHeight, 140) + "px";
});

socket.on("new_message", (m) => {
  const belongsToOpenConv = state.activeConv && m.conversation_id === state.activeConv.id;
  if (belongsToOpenConv && !m.parent_id) {
    const scroll = $("#messagesScroll");
    scroll.appendChild(renderMessage(m));
    scroll.scrollTop = scroll.scrollHeight;
  }
  if (state.activeThreadParent && m.parent_id === state.activeThreadParent.id) {
    const scroll = $("#threadMessagesScroll");
    scroll.appendChild(renderMessage(m, { inThread: true }));
    scroll.scrollTop = scroll.scrollHeight;
  }
  // refresh preview text in sidebar
  const conv = state.conversations.find((c) => c.id === m.conversation_id);
  if (conv) {
    conv.last_message = m;
    if (state.view !== "meetings") renderList();
  }
});

socket.on("message_edited", (m) => {
  refreshMessageRow(m);
  updateConvPreview(m);
});
socket.on("message_deleted", (m) => {
  refreshMessageRow(m);
  updateConvPreview(m);
});

function updateConvPreview(m) {
  const conv = state.conversations.find((c) => c.id === m.conversation_id);
  if (conv && conv.last_message && conv.last_message.id === m.id) {
    conv.last_message = m;
    if (state.view !== "meetings") renderList();
  }
}

socket.on("thread_update", (data) => {
  const pill = document.querySelector(`.msg-row[data-id="${data.parent_id}"] .thread-reply-pill`);
  if (pill) {
    pill.textContent = `💬 ${data.reply_count} repl${data.reply_count === 1 ? "y" : "ies"}`;
  } else {
    const row = document.querySelector(`.msg-row[data-id="${data.parent_id}"] .msg-body`);
    if (row && !row.querySelector(".thread-reply-pill")) {
      const pillEl = document.createElement("div");
      pillEl.className = "thread-reply-pill";
      pillEl.textContent = `💬 ${data.reply_count} repl${data.reply_count === 1 ? "y" : "ies"}`;
      row.appendChild(pillEl);
    }
  }
});

let typingHideTimer = null;
socket.on("typing", (data) => {
  if (!state.activeConv || data.conversation_id !== state.activeConv.id) return;
  $("#typingIndicator").textContent = `${data.user.display_name} is typing...`;
  clearTimeout(typingHideTimer);
  typingHideTimer = setTimeout(() => ($("#typingIndicator").textContent = ""), 2000);
});

socket.on("presence", (data) => {
  const dm = state.conversations.find((c) => c.type === "dm" && c.dm_user?.id === data.user_id);
  if (dm) dm.dm_user.is_online = data.is_online;
  if (state.activeConv?.type === "dm" && state.activeConv.dm_user?.id === data.user_id) {
    state.activeConv.dm_user.is_online = data.is_online;
    $("#convSub").textContent = data.is_online ? "Online" : "Offline";
  }
  if (state.view === "dms") renderList();
});

// ---------------------------------------------------------------------------
// Threads
// ---------------------------------------------------------------------------
async function openThreadPanel(parentMsg) {
  state.activeThreadParent = parentMsg;
  $("#threadPanel").style.display = "flex";
  const scroll = $("#threadMessagesScroll");
  scroll.innerHTML = "";
  scroll.appendChild(renderMessage(parentMsg, { inThread: true }));
  const divider = document.createElement("div");
  divider.style.cssText = "font-size:11px; color:var(--text-2); text-align:center; margin:10px 0;";
  divider.textContent = "Replies";
  scroll.appendChild(divider);

  const res = await fetch(`/api/conversations/${state.activeConv.id}/messages?parent_id=${parentMsg.id}`);
  const replies = await res.json();
  replies.forEach((m) => scroll.appendChild(renderMessage(m, { inThread: true })));
  scroll.scrollTop = scroll.scrollHeight;
  startThreadPolling(state.activeConv.id, parentMsg.id);
}

function closeThread() {
  state.activeThreadParent = null;
  stopThreadPolling();
  $("#threadPanel").style.display = "none";
}
$("#closeThreadBtn").addEventListener("click", closeThread);

$("#threadSendBtn").addEventListener("click", () => {
  const input = $("#threadInput");
  const text = input.value.trim();
  if (!text || !state.activeThreadParent) return;
  sendMessage(text, {}, state.activeThreadParent.id);
  input.value = "";
});
$("#threadInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    $("#threadSendBtn").click();
  }
});

// ---------------------------------------------------------------------------
// File upload + audio/video message recording
// ---------------------------------------------------------------------------
$("#attachBtn").addEventListener("click", () => $("#fileInput").click());
$("#fileInput").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const uploaded = await uploadFile(file);
  if (uploaded) sendMessage("", uploaded);
  e.target.value = "";
});

async function uploadFile(file, kind = null) {
  const form = new FormData();
  form.append("file", file);
  if (kind) form.append("kind", kind);
  const res = await fetch("/api/upload", { method: "POST", body: form });
  if (!res.ok) {
    toast("Upload failed");
    return null;
  }
  return await res.json();
}

function setupRecorder(btnId, mimeType, kind, wantsVideo) {
  const btn = $(btnId);
  btn.addEventListener("click", async () => {
    if (state.recording && state.recording.kind === kind) {
      state.recording.recorder.stop();
      return;
    }
    if (state.recording) return; // another recording in progress
    if (!window.isSecureContext) {
      toast("Recording needs HTTPS — this page must be loaded over https:// for mic/camera access");
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast("This browser doesn't support in-browser recording");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: wantsVideo });
      const recorder = new MediaRecorder(stream);
      const chunks = [];
      recorder.ondataavailable = (e) => chunks.push(e.data);
      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        btn.classList.remove("recording");
        const blob = new Blob(chunks, { type: recorder.mimeType });
        const ext = kind === "audio" ? "webm" : "webm";
        const file = new File([blob], `${kind}-message.${ext}`, { type: recorder.mimeType });
        const uploaded = await uploadFile(file, kind);
        if (uploaded) sendMessage("", uploaded);
        state.recording = null;
      };
      recorder.start();
      state.recording = { recorder, chunks, kind };
      btn.classList.add("recording");
      toast(`Recording ${kind}... click again to stop`);
    } catch (e) {
      toast(`Could not access microphone/camera: ${e.name || e.message || "permission denied"}`);
    }
  });
}
setupRecorder("#audioBtn", "audio/webm", "audio", false);
setupRecorder("#videoMsgBtn", "video/webm", "video", true);

function setupPasteImage(textareaSel, onUpload) {
  $(textareaSel).addEventListener("paste", async (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type && item.type.startsWith("image/")) {
        e.preventDefault();
        const file = item.getAsFile();
        if (!file) continue;
        toast("Uploading pasted image...");
        const uploaded = await uploadFile(file);
        if (uploaded) onUpload(uploaded);
        return;
      }
    }
    // plain text paste is left to the browser's default behavior
  });
}
setupPasteImage("#messageInput", (uploaded) => sendMessage("", uploaded));
setupPasteImage("#threadInput", (uploaded) => {
  if (state.activeThreadParent) sendMessage("", uploaded, state.activeThreadParent.id);
});

// ---------------------------------------------------------------------------
// New conversation modal
// ---------------------------------------------------------------------------
let pendingConvType = "dm";
function openNewConvModal(type) {
  pendingConvType = type;
  $("#newConvModal").style.display = "flex";
  selectConvType(type);
  renderUserPickList();
}
function selectConvType(type) {
  pendingConvType = type;
  $$('#newConvModal [data-type]').forEach((b) => b.classList.toggle("btn-primary", b.dataset.type === type));
  $("#nameField").style.display = type === "dm" ? "none" : "block";
  $("#privateRow").style.display = type === "channel" ? "flex" : "none";
  $("#nameLabel").textContent = type === "channel" ? "Channel name" : "Group name";
  $("#modalTitle").textContent = type === "dm" ? "New message" : type === "group" ? "New group" : "New channel";
}
$$('#newConvModal [data-type]').forEach((b) => b.addEventListener("click", () => selectConvType(b.dataset.type)));
$("#newConvBtn").addEventListener("click", () => openNewConvModal(state.view === "channels" ? "channel" : "dm"));
$("#cancelConvBtn").addEventListener("click", () => ($("#newConvModal").style.display = "none"));

function renderUserPickList(containerId = "#userPickList", multi = true) {
  const list = $(containerId);
  list.innerHTML = "";
  state.allUsers.forEach((u) => {
    const el = document.createElement("label");
    el.className = "user-pick-item";
    el.innerHTML = `
      <div class="avatar sm" style="background:${u.avatar_color}">${u.initials}</div>
      <span>${escapeHtml(u.display_name)}</span>
      <input type="${multi ? "checkbox" : "radio"}" name="${containerId}-pick" value="${u.id}">
    `;
    list.appendChild(el);
  });
}

$("#createConvBtn").addEventListener("click", async () => {
  const checked = $$('#userPickList input:checked').map((i) => parseInt(i.value));
  if (pendingConvType === "dm" && checked.length !== 1) {
    toast("Pick exactly one person");
    return;
  }
  const body = { type: pendingConvType, member_ids: checked };
  if (pendingConvType !== "dm") {
    body.name = $("#convNameInput").value.trim() || (pendingConvType === "channel" ? "new-channel" : "New group");
  }
  if (pendingConvType === "channel") {
    body.is_private = $("#privateCheck").checked;
  }
  const res = await fetch("/api/conversations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const conv = await res.json();
  if (res.ok) {
    $("#newConvModal").style.display = "none";
    $("#convNameInput").value = "";
    await loadConversations();
    if (conv.type !== "channel" || true) setView(conv.type === "channel" ? "channels" : "dms");
    openConversation(conv);
  } else {
    toast(conv.error || "Could not create conversation");
  }
});

// ---------------------------------------------------------------------------
// Conversation header menu: add people / delete
// ---------------------------------------------------------------------------
$("#convMenuBtn").addEventListener("click", (e) => {
  e.stopPropagation();
  const dd = $("#convMenuDropdown");
  const isOpen = dd.style.display === "flex";
  if (isOpen) { dd.style.display = "none"; return; }
  const c = state.activeConv;
  if (!c) return;
  const isOwner = c.created_by === ME.id;
  $("#menuDeleteConv").style.display = (c.type !== "dm" && isOwner) ? "block" : "none";
  dd.style.display = "flex";
});
document.addEventListener("click", () => ($("#convMenuDropdown").style.display = "none"));

$("#menuAddPeople").addEventListener("click", () => {
  $("#convMenuDropdown").style.display = "none";
  openAddPeopleModal();
});

function openAddPeopleModal() {
  const c = state.activeConv;
  if (!c) return;
  $("#addPeopleModal").style.display = "flex";
  $("#addPeopleSub").textContent = c.type === "dm"
    ? "This will start a new group with everyone you pick, plus this conversation's members."
    : `Pick who to add to ${c.type === "channel" ? "#" + c.name : c.name}.`;
  const list = $("#addPeopleList");
  list.innerHTML = "";
  const candidates = state.allUsers.filter((u) => !c.member_ids.includes(u.id));
  if (candidates.length === 0) {
    list.appendChild(emptyHint("Everyone is already in this conversation."));
    return;
  }
  candidates.forEach((u) => {
    const el = document.createElement("label");
    el.className = "user-pick-item";
    el.innerHTML = `
      <div class="avatar sm" style="background:${u.avatar_color}">${u.initials}</div>
      <span>${escapeHtml(u.display_name)}</span>
      <input type="checkbox" value="${u.id}">
    `;
    list.appendChild(el);
  });
}
$("#cancelAddPeopleBtn").addEventListener("click", () => ($("#addPeopleModal").style.display = "none"));

$("#confirmAddPeopleBtn").addEventListener("click", async () => {
  const c = state.activeConv;
  const picked = $$('#addPeopleList input:checked').map((i) => parseInt(i.value));
  if (!c || picked.length === 0) { toast("Pick at least one person"); return; }

  if (c.type === "dm") {
    const memberIds = Array.from(new Set([...c.member_ids, ...picked]));
    const res = await fetch("/api/conversations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "group", member_ids: memberIds, name: "New group" }),
    });
    const conv = await res.json();
    if (res.ok) {
      $("#addPeopleModal").style.display = "none";
      await loadConversations();
      setView("dms");
      openConversation(conv);
      toast("Group created");
    } else {
      toast(conv.error || "Could not create group");
    }
  } else {
    const res = await fetch(`/api/conversations/${c.id}/members`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ member_ids: picked }),
    });
    const conv = await res.json();
    if (res.ok) {
      $("#addPeopleModal").style.display = "none";
      state.activeConv = conv;
      await loadConversations();
      $("#convSub").textContent = c.type === "channel"
        ? (conv.description || `${conv.member_ids.length} members`)
        : `${conv.member_ids.length} members`;
      toast("People added");
    } else {
      toast(conv.error || "Could not add people");
    }
  }
});

$("#menuDeleteConv").addEventListener("click", async () => {
  const c = state.activeConv;
  $("#convMenuDropdown").style.display = "none";
  if (!c) return;
  const label = c.type === "channel" ? `#${c.name}` : c.name;
  if (!confirm(`Delete "${label}" for everyone? This can't be undone.`)) return;
  const res = await fetch(`/api/conversations/${c.id}`, { method: "DELETE" });
  const data = await res.json();
  if (res.ok) {
    state.activeConv = null;
    $("#conversationView").style.display = "none";
    $("#emptyState").style.display = "flex";
    await loadConversations();
    renderList();
    toast("Deleted");
  } else {
    toast(data.error || "Could not delete");
  }
});

socket.on("conversation_deleted", (data) => {
  state.conversations = state.conversations.filter((c) => c.id !== data.conversation_id);
  if (state.activeConv?.id === data.conversation_id) {
    state.activeConv = null;
    $("#conversationView").style.display = "none";
    $("#emptyState").style.display = "flex";
    toast("This conversation was deleted");
  }
  renderList();
});

socket.on("conversation_updated", () => {
  loadConversations();
});

// ---------------------------------------------------------------------------
// Profile modal
// ---------------------------------------------------------------------------
const PROFILE_COLORS = ["#6C5CE7", "#00B4D8", "#FF6B6B", "#2EC4B6", "#F4A261", "#9B5DE5", "#00C49A", "#FF9F1C", "#5B7CFA", "#8B6CFB"];
let selectedProfileColor = ME.avatar_color;

function openProfileModal() {
  $("#profileModal").style.display = "flex";
  $("#profileError").style.display = "none";
  $("#profileDisplayName").value = ME.display_name;
  $("#profileUsername").value = "@" + ME.username;
  $("#currentPassword").value = "";
  $("#newPassword").value = "";
  selectedProfileColor = ME.avatar_color;
  const wrap = $("#colorSwatches");
  wrap.innerHTML = "";
  PROFILE_COLORS.forEach((color) => {
    const sw = document.createElement("div");
    sw.className = "color-swatch" + (color === selectedProfileColor ? " selected" : "");
    sw.style.background = color;
    sw.addEventListener("click", () => {
      selectedProfileColor = color;
      $$(".color-swatch").forEach((s) => s.classList.remove("selected"));
      sw.classList.add("selected");
    });
    wrap.appendChild(sw);
  });
}
$("#myAvatar").addEventListener("click", openProfileModal);
$("#closeProfileBtn").addEventListener("click", () => ($("#profileModal").style.display = "none"));
$("#signOutBtn").addEventListener("click", () => (window.location.href = "/logout"));

$("#saveProfileBtn").addEventListener("click", async () => {
  const displayName = $("#profileDisplayName").value.trim();
  const errEl = $("#profileError");
  errEl.style.display = "none";

  const res = await fetch("/api/profile", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ display_name: displayName, avatar_color: selectedProfileColor }),
  });
  const updated = await res.json();
  if (!res.ok) {
    errEl.textContent = updated.error || "Could not update profile";
    errEl.style.display = "block";
    return;
  }
  Object.assign(ME, updated);
  $("#myAvatar").style.background = ME.avatar_color;
  $("#myAvatarInitials").textContent = ME.initials;
  $("#myAvatar").title = ME.display_name;

  const newPassword = $("#newPassword").value;
  const currentPassword = $("#currentPassword").value;
  if (newPassword || currentPassword) {
    const pRes = await fetch("/api/profile/password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ current_password: currentPassword, new_password: newPassword }),
    });
    const pData = await pRes.json();
    if (!pRes.ok) {
      errEl.textContent = pData.error || "Could not change password";
      errEl.style.display = "block";
      return;
    }
  }
  $("#profileModal").style.display = "none";
  toast("Profile updated");
  loadConversations();
});

// ---------------------------------------------------------------------------
// Browse public channels modal
// ---------------------------------------------------------------------------
async function openBrowseModal() {
  $("#browseModal").style.display = "flex";
  const res = await fetch("/api/conversations/channels/public");
  const channels = await res.json();
  const list = $("#browseList");
  list.innerHTML = "";
  channels.forEach((c) => {
    const el = document.createElement("div");
    el.className = "user-pick-item";
    el.innerHTML = `
      <div class="avatar sm" style="background:var(--accent)">#</div>
      <span>${escapeHtml(c.name)}</span>
      <button class="btn ${c.joined ? "btn-ghost" : "btn-primary"}" style="margin-left:auto; width:auto; padding:6px 12px; font-size:12px;" ${c.joined ? "disabled" : ""}>
        ${c.joined ? "Joined" : "Join"}
      </button>
    `;
    if (!c.joined) {
      el.querySelector("button").addEventListener("click", async () => {
        await fetch(`/api/conversations/${c.id}/join`, { method: "POST" });
        await loadConversations();
        openBrowseModal();
      });
    }
    list.appendChild(el);
  });
}
$("#closeBrowseBtn").addEventListener("click", () => ($("#browseModal").style.display = "none"));

// ---------------------------------------------------------------------------
// Meetings
// ---------------------------------------------------------------------------
function renderMeetings(meetings) {
  const list = $("#meetingsList");
  list.innerHTML = "";
  if (meetings.length === 0) {
    list.appendChild(emptyHint("No meetings scheduled yet."));
    return;
  }
  meetings.forEach((m) => {
    const d = new Date(m.scheduled_time);
    const el = document.createElement("div");
    el.className = "meeting-card";
    el.innerHTML = `
      <div class="meeting-date-badge">
        <div class="d">${d.getDate()}</div>
        <div class="m">${d.toLocaleString([], { month: "short" })}</div>
      </div>
      <div class="meeting-info">
        <div class="t">${escapeHtml(m.title)}</div>
        <div class="m">${d.toLocaleString([], { hour: "2-digit", minute: "2-digit", weekday: "short" })} · ${m.duration_minutes} min · hosted by ${escapeHtml(m.host?.display_name || "—")}</div>
      </div>
      <div class="avatar-stack">
        ${m.participants.slice(0, 4).map((p) => `<div class="avatar sm" style="background:${p.avatar_color}">${p.initials}</div>`).join("")}
      </div>
      <button class="btn btn-primary" style="width:auto; padding:9px 16px;">Join</button>
    `;
    el.querySelector("button").addEventListener("click", () => startCall(m.room_id, `Meeting: ${m.title}`, true));
    list.appendChild(el);
  });
}

$("#scheduleBtn").addEventListener("click", () => {
  $("#scheduleModal").style.display = "flex";
  renderUserPickList("#meetingUserPickList");
  const now = new Date();
  now.setMinutes(now.getMinutes() - now.getTimezoneOffset() + 30);
  $("#meetingTime").value = now.toISOString().slice(0, 16);
});
$("#cancelMeetingBtn").addEventListener("click", () => ($("#scheduleModal").style.display = "none"));
$("#createMeetingBtn").addEventListener("click", async () => {
  const title = $("#meetingTitle").value.trim() || "Meeting";
  const time = $("#meetingTime").value;
  const duration = parseInt($("#meetingDuration").value) || 30;
  const participantIds = $$('#meetingUserPickList input:checked').map((i) => parseInt(i.value));
  if (!time) { toast("Pick a date & time"); return; }
  const res = await fetch("/api/meetings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title, scheduled_time: new Date(time).toISOString(),
      duration_minutes: duration, participant_ids: participantIds,
    }),
  });
  if (res.ok) {
    $("#scheduleModal").style.display = "none";
    $("#meetingTitle").value = "";
    loadMeetings();
    toast("Meeting scheduled");
  } else {
    toast("Could not schedule meeting");
  }
});

// ---------------------------------------------------------------------------
// Calls
// ---------------------------------------------------------------------------
$("#voiceCallBtn").addEventListener("click", () => {
  if (!state.activeConv) return;
  startCall(`conv_${state.activeConv.id}`, state.activeConv.name || "Call", false, state.activeConv.id);
});
$("#videoCallBtn").addEventListener("click", () => {
  if (!state.activeConv) return;
  startCall(`conv_${state.activeConv.id}`, state.activeConv.name || "Call", true, state.activeConv.id);
});

let callTimerInterval = null;
async function startCall(room, title, video, conversationId = null) {
  state.inCall = true;
  state.callConvId = room;
  document.getElementById("incomingToast")?.remove();
  $("#callOverlay").style.display = "flex";
  $("#callTitle").textContent = title;
  $("#callVideos").innerHTML = "";
  let seconds = 0;
  clearInterval(callTimerInterval);
  callTimerInterval = setInterval(() => {
    seconds++;
    const m = String(Math.floor(seconds / 60)).padStart(2, "0");
    const s = String(seconds % 60).padStart(2, "0");
    $("#callTimer").textContent = `${m}:${s}`;
  }, 1000);

  callManager.onLocalStream = (stream) => {
    addTile("local", stream, "You", true);
  };
  callManager.onRemoteStream = (userId, stream, user) => {
    addTile(userId, stream, user?.display_name || "Guest");
  };
  callManager.onPeerLeft = (userId) => {
    document.getElementById(`tile-${userId}`)?.remove();
  };
  callManager.onConnectionStateChange = (userId, connState) => {
    if (connState === "failed") {
      toast("Call connection failed — your network or the other person's may be blocking it");
    }
  };

  try {
    await callManager.start(room, { video, audio: true, conversationId, myUserId: ME.id });
  } catch (e) {
    toast(e.message || "Could not start the call");
    clearInterval(callTimerInterval);
    $("#callOverlay").style.display = "none";
    state.inCall = false;
    state.callConvId = null;
  }
}

function addTile(id, stream, label, muted = false) {
  let tile = document.getElementById(`tile-${id}`);
  if (!tile) {
    tile = document.createElement("div");
    tile.className = "call-tile";
    tile.id = `tile-${id}`;
    tile.innerHTML = `<video autoplay playsinline ${muted ? "muted" : ""}></video><div class="tag"></div>`;
    $("#callVideos").appendChild(tile);
  }
  const videoEl = tile.querySelector("video");
  videoEl.srcObject = stream;
  videoEl.play().catch(() => {
    // Autoplay-with-sound was blocked by the browser — show a tap-to-play
    // hint rather than leaving it silently stuck.
    if (!muted) toast(`Tap the ${label} tile to enable sound`);
    videoEl.onclick = () => videoEl.play().catch(() => {});
  });
  tile.querySelector(".tag").textContent = label;
}

function leaveCall() {
  callManager.leave();
  clearInterval(callTimerInterval);
  $("#callOverlay").style.display = "none";
  $("#callVideos").innerHTML = "";
  state.inCall = false;
  state.callConvId = null;
}
$("#endCallBtn").addEventListener("click", leaveCall);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && state.inCall) leaveCall();
});
$("#toggleMicBtn").addEventListener("click", () => {
  const on = callManager.toggleMic();
  $("#toggleMicBtn").classList.toggle("off", !on);
});
$("#toggleCamBtn").addEventListener("click", () => {
  const on = callManager.toggleCam();
  $("#toggleCamBtn").classList.toggle("off", !on);
});

// Ringing is detected by polling for active calls in conversations we belong
// to (see startIncomingCallPolling below) rather than a Socket.IO push,
// for the same cross-process reliability reason as everything else here.
function showIncomingCallToast(call) {
  document.getElementById("incomingToast")?.remove();
  const el = document.createElement("div");
  el.className = "incoming-call-toast";
  el.id = "incomingToast";
  const callType = call.is_video === false ? "voice" : "video";
  el.innerHTML = `
    <div class="avatar" style="background:${call.from.avatar_color}">${call.from.initials}</div>
    <div>
      <div style="font-weight:700; font-size:13.5px;">${escapeHtml(call.from.display_name)}</div>
      <div style="font-size:12px; color:var(--text-2);">Incoming ${callType} call...</div>
    </div>
    <div class="actions">
      <button class="btn btn-primary" style="width:auto; padding:8px 12px;">Accept</button>
      <button class="btn btn-danger" style="width:auto; padding:8px 12px;">Decline</button>
    </div>
  `;
  const [acceptBtn, declineBtn] = el.querySelectorAll("button");
  acceptBtn.onclick = () => {
    el.remove();
    startCall(call.room, call.from.display_name, call.is_video !== false, call.conversation_id);
  };
  declineBtn.onclick = () => {
    state.dismissedCalls.add(call.room);
    el.remove();
  };
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 20000);
}

let incomingCallPollTimer = null;
function startIncomingCallPolling() {
  incomingCallPollTimer = setInterval(async () => {
    try {
      const res = await fetch("/api/calls/incoming");
      if (!res.ok) return;
      const calls = await res.json();
      const activeRooms = new Set(calls.map((c) => c.room));
      state.dismissedCalls.forEach((r) => { if (!activeRooms.has(r)) state.dismissedCalls.delete(r); });
      if (state.inCall) return;
      const call = calls.find((c) => !state.dismissedCalls.has(c.room));
      if (call) showIncomingCallToast(call);
    } catch (e) { /* ignore transient errors */ }
  }, 4000);
}

function isNearBottom(el) {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 150;
}

// Merge a freshly-fetched message list into an existing message container:
// append anything new, replace anything whose content changed (edit/delete),
// and never disturb a row that's currently being edited in place.
function mergeMessages(msgs, containerSel, inThread) {
  const scroll = $(containerSel);
  if (!scroll) return;
  let appended = false;
  msgs.forEach((m) => {
    const existing = scroll.querySelector(`.msg-row[data-id="${m.id}"]`);
    if (existing) {
      if (existing.querySelector(".edit-wrap")) return; // don't clobber an in-progress edit
      existing.replaceWith(renderMessage(m, { inThread }));
    } else {
      scroll.appendChild(renderMessage(m, { inThread }));
      appended = true;
    }
  });
  return appended;
}

// ---------------------------------------------------------------------------
// Reliability polling layer.
// Socket.IO broadcasts can fail to reach every connected client on hosts that
// run more than one application process without a shared message queue
// (common on shared/Passenger hosting). These intervals re-sync straight from
// the database so messages, edits, deletes, and presence stay correct
// regardless of which process handled which connection — Socket.IO still
// delivers instantly whenever it can, this is just the guaranteed fallback.
// ---------------------------------------------------------------------------
let msgPollTimer = null;
let threadPollTimer = null;
let presencePollTimer = null;

function startMessagePolling(convId) {
  stopMessagePolling();
  msgPollTimer = setInterval(async () => {
    if (!state.activeConv || state.activeConv.id !== convId) return;
    try {
      const res = await fetch(`/api/conversations/${convId}/messages`);
      if (!res.ok) return;
      const msgs = await res.json();
      const scroll = $("#messagesScroll");
      const wasNearBottom = isNearBottom(scroll);
      const appended = mergeMessages(msgs, "#messagesScroll", false);
      if (appended && wasNearBottom) scroll.scrollTop = scroll.scrollHeight;
    } catch (e) { /* transient network hiccup, ignore and retry next tick */ }
  }, 4000);
}
function stopMessagePolling() {
  clearInterval(msgPollTimer);
  msgPollTimer = null;
}

function startThreadPolling(convId, parentId) {
  stopThreadPolling();
  threadPollTimer = setInterval(async () => {
    if (!state.activeThreadParent || state.activeThreadParent.id !== parentId) return;
    try {
      const res = await fetch(`/api/conversations/${convId}/messages?parent_id=${parentId}`);
      if (!res.ok) return;
      const replies = await res.json();
      const scroll = $("#threadMessagesScroll");
      const wasNearBottom = isNearBottom(scroll);
      const appended = mergeMessages(replies, "#threadMessagesScroll", true);
      if (appended && wasNearBottom) scroll.scrollTop = scroll.scrollHeight;
    } catch (e) { /* ignore */ }
  }, 4000);
}
function stopThreadPolling() {
  clearInterval(threadPollTimer);
  threadPollTimer = null;
}

function startPresencePolling() {
  stopPresencePolling();
  presencePollTimer = setInterval(async () => {
    await loadConversations();
    if (state.activeConv) {
      const fresh = state.conversations.find((c) => c.id === state.activeConv.id);
      if (fresh) {
        state.activeConv = fresh;
        if (fresh.type === "dm") {
          $("#convSub").textContent = fresh.dm_user?.is_online ? "Online" : "Offline";
        }
      }
    }
  }, 10000);
}
function stopPresencePolling() {
  clearInterval(presencePollTimer);
  presencePollTimer = null;
}

// ---------------------------------------------------------------------------
// Push notifications (background alerts for messages + incoming calls)
// ---------------------------------------------------------------------------
function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) outputArray[i] = rawData.charCodeAt(i);
  return outputArray;
}

async function ensurePushSubscribed(withPrompt) {
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !window.isSecureContext) {
    if (withPrompt) toast("Push notifications aren't supported in this browser");
    return false;
  }
  try {
    const reg = await navigator.serviceWorker.register("/sw.js");
    const keyRes = await fetch("/api/push/vapid-public-key");
    const keyData = await keyRes.json();
    if (!keyData.publicKey) {
      if (withPrompt) toast("Push notifications aren't set up on this server yet");
      return false;
    }

    let permission = Notification.permission;
    if (permission === "default") {
      if (!withPrompt) return false; // don't prompt silently on page load
      permission = await Notification.requestPermission();
    }
    if (permission !== "granted") {
      if (withPrompt) toast("Notifications permission was not granted");
      return false;
    }

    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(keyData.publicKey),
      });
    }
    await fetch("/api/push/subscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(sub.toJSON()),
    });
    if (withPrompt) toast("Notifications enabled");
    return true;
  } catch (e) {
    if (withPrompt) toast("Could not enable notifications");
    return false;
  }
}
$("#enablePushBtn").addEventListener("click", () => ensurePushSubscribed(true));

// ---------------------------------------------------------------------------
// Mobile drawer (conversation list slide-out)
// ---------------------------------------------------------------------------
function openMobileDrawer() {
  document.getElementById("app").classList.add("list-open");
}
function closeMobileDrawer() {
  document.getElementById("app").classList.remove("list-open");
}
$("#mobileMenuBtn").addEventListener("click", openMobileDrawer);
$("#mobileBackdrop").addEventListener("click", closeMobileDrawer);

// ---------------------------------------------------------------------------
// Rail + search wiring
// ---------------------------------------------------------------------------
$$(".rail-btn[data-view]").forEach((b) => b.addEventListener("click", () => {
  setView(b.dataset.view);
  if (window.innerWidth <= 860 && b.dataset.view !== "meetings") openMobileDrawer();
}));
$("#searchInput").addEventListener("input", renderList);

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
(async function init() {
  await loadUsers();
  await loadConversations();
  setView("dms");
  startPresencePolling();
  startIncomingCallPolling();
  ensurePushSubscribed(false);
})();
