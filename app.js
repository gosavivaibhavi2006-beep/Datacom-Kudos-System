const feedList = document.querySelector("#feed-list");
const feedFilter = document.querySelector("#feed-filter");
const form = document.querySelector("#kudos-form");
const recipientSelect = document.querySelector("#recipient");
const messageInput = document.querySelector("#message");
const formStatus = document.querySelector("#form-status");
const submitButton = form.querySelector('button[type="submit"]');
const moderationToggle = document.querySelector("#moderation-toggle");
let currentUser = null;
let isModerationMode = false;

async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body) headers.set("Content-Type", "application/json");
  const response = await fetch(path, {
    ...options,
    headers,
    credentials: "same-origin"
  });

  if (response.status === 401) {
    window.location.assign("/auth/login");
    throw new Error("Sign-in required.");
  }
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || `Request failed (${response.status}).`);
  }
  return response.status === 204 ? null : response.json();
}

function initialsFor(name) {
  return name.split(/\s+/).map((part) => part[0]).join("").slice(0, 2).toUpperCase();
}

function colorFor(name) {
  const colors = [
    "linear-gradient(145deg, #9ec7b3, #59897e)",
    "linear-gradient(145deg, #e0ad7c, #bd735e)",
    "linear-gradient(145deg, #c2a8e1, #8065b2)",
    "linear-gradient(145deg, #83b9d1, #507b9b)",
    "linear-gradient(145deg, #e3a9b3, #b7687c)",
    "linear-gradient(145deg, #d1bd81, #98804b)",
    "linear-gradient(145deg, #9aabd8, #6573a5)",
    "linear-gradient(145deg, #c7a38f, #8e7068)"
  ];
  const index = [...name].reduce((sum, character) => sum + character.charCodeAt(0), 0) % colors.length;
  return colors[index];
}

function formattedDate(value) {
  const date = new Date(value);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return "Today";
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(date);
}

function createAvatar(name) {
  const avatar = document.createElement("span");
  avatar.className = "avatar";
  avatar.textContent = initialsFor(name);
  avatar.style.background = colorFor(name);
  avatar.setAttribute("aria-label", name);
  return avatar;
}

function showStatus(message, isError = false) {
  formStatus.textContent = message;
  formStatus.classList.toggle("error", isError);
}

function updateStats(stats) {
  document.querySelector("#kudos-count").textContent = stats.kudosCount;
  document.querySelector("#people-count").textContent = stats.peopleCount;
}

function createKudosCard(entry, moderationMode) {
  const card = document.createElement("article");
  card.className = "kudos-card";

  const header = document.createElement("div");
  header.className = "kudos-header";
  const avatars = document.createElement("div");
  avatars.className = "kudos-avatars";
  avatars.append(createAvatar(entry.from), createAvatar(entry.to));

  const byline = document.createElement("div");
  byline.className = "kudos-byline";
  const attribution = document.createElement("div");
  const from = document.createElement("strong");
  from.textContent = entry.from;
  const to = document.createElement("strong");
  to.textContent = entry.to;
  attribution.append(from, document.createTextNode(" gave kudos to "), to);
  if (moderationMode && !entry.isVisible) {
    const hidden = document.createElement("span");
    hidden.className = "kudos-hidden-label";
    hidden.textContent = "Hidden";
    attribution.append(hidden);
  }
  const date = document.createElement("span");
  date.textContent = formattedDate(entry.createdAt);
  byline.append(attribution, date);

  const heart = document.createElement("span");
  heart.className = "kudos-heart";
  heart.setAttribute("aria-hidden", "true");
  heart.textContent = "♡";
  header.append(avatars, byline, heart);

  const message = document.createElement("p");
  message.className = "kudos-message";
  message.textContent = entry.message;

  const tags = document.createElement("div");
  tags.className = "kudos-tags";
  const badge = document.createElement("span");
  badge.className = "kudos-tag";
  badge.textContent = "Appreciation";
  tags.append(badge);

  card.append(header, message, tags);

  if (moderationMode && currentUser?.isAdmin) {
    const actions = document.createElement("div");
    actions.className = "moderation-actions";
    actions.dataset.kudosId = entry.id;
    if (entry.isVisible) {
      const hideButton = document.createElement("button");
      hideButton.type = "button";
      hideButton.dataset.action = "hide";
      hideButton.textContent = "Hide from feed";
      actions.append(hideButton);
    }
    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    deleteButton.className = "delete-kudos";
    deleteButton.dataset.action = "delete";
    deleteButton.textContent = "Delete permanently";
    actions.append(deleteButton);
    card.append(actions);
  }

  return card;
}

function renderFeed(entries, moderationMode = false) {
  feedList.replaceChildren(...entries.map((entry) => createKudosCard(entry, moderationMode)));
  document.querySelector("#feed-count").textContent = entries.length;
  const emptyState = document.querySelector("#empty-state");
  emptyState.hidden = entries.length > 0;
  if (moderationMode && entries.length === 0) {
    emptyState.querySelector("strong").textContent = "No kudos to moderate.";
    emptyState.lastChild.textContent = "New kudos will appear here.";
  } else {
    emptyState.querySelector("strong").textContent = "No kudos here just yet.";
    emptyState.lastChild.textContent = "Be the first to share a little appreciation.";
  }
}

async function loadPublicFeed() {
  const query = feedFilter.value === "recent" ? "?since=week" : "";
  const result = await api(`/api/kudos${query}`);
  updateStats(result.stats);
  if (!isModerationMode) renderFeed(result.entries);
}

async function loadModerationFeed() {
  const entries = await api("/api/admin/kudos");
  renderFeed(entries, true);
}

async function refreshFeed() {
  await loadPublicFeed();
  if (isModerationMode) await loadModerationFeed();
}

async function handleModerationAction(event) {
  const button = event.target.closest("button[data-action]");
  const actions = button?.closest(".moderation-actions");
  if (!button || !actions || !currentUser?.isAdmin) return;

  const kudosId = actions.dataset.kudosId;
  if (button.dataset.action === "delete" && !window.confirm("Delete this kudos permanently?")) return;
  button.disabled = true;
  try {
    if (button.dataset.action === "hide") {
      await api(`/api/admin/kudos/${encodeURIComponent(kudosId)}/hide`, { method: "POST" });
      showStatus("Kudos hidden from the public feed.");
    } else {
      await api(`/api/admin/kudos/${encodeURIComponent(kudosId)}`, { method: "DELETE" });
      showStatus("Kudos permanently deleted.");
    }
    await refreshFeed();
  } catch (error) {
    showStatus(error.message, true);
    button.disabled = false;
  }
}

async function initialize() {
  const [user, users] = await Promise.all([api("/api/me"), api("/api/users")]);
  currentUser = user;
  document.querySelector("#profile-name").textContent = user.name;
  document.querySelector(".profile-button").setAttribute("aria-label", `Current user: ${user.name}`);
  const profileAvatar = document.querySelector(".profile-button .avatar");
  profileAvatar.textContent = initialsFor(user.name);
  profileAvatar.style.background = colorFor(user.name);
  profileAvatar.setAttribute("aria-label", user.name);
  document.querySelector("#top-avatar").textContent = initialsFor(user.name);
  document.querySelector("#top-avatar").style.background = colorFor(user.name);
  document.querySelector("#logout-button").hidden = false;
  moderationToggle.hidden = !user.isAdmin;

  users.forEach((colleague) => {
    const option = document.createElement("option");
    option.value = colleague.id;
    option.textContent = colleague.name;
    recipientSelect.append(option);
  });

  document.querySelector("#today-label").textContent = new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric"
  }).format(new Date());
  await loadPublicFeed();
}

messageInput.addEventListener("input", () => {
  document.querySelector("#char-count").textContent = messageInput.value.length;
  showStatus("");
});

recipientSelect.addEventListener("change", () => showStatus(""));
feedFilter.addEventListener("change", () => {
  loadPublicFeed().catch((error) => showStatus(error.message, true));
});
feedList.addEventListener("click", (event) => {
  handleModerationAction(event).catch((error) => showStatus(error.message, true));
});

moderationToggle.addEventListener("click", async () => {
  moderationToggle.disabled = true;
  try {
    isModerationMode = !isModerationMode;
    feedFilter.hidden = isModerationMode;
    moderationToggle.textContent = isModerationMode ? "Back to public feed" : "Moderate kudos";
    if (isModerationMode) {
      await loadModerationFeed();
    } else {
      await loadPublicFeed();
    }
  } catch (error) {
    isModerationMode = !isModerationMode;
    feedFilter.hidden = isModerationMode;
    moderationToggle.textContent = isModerationMode ? "Back to public feed" : "Moderate kudos";
    showStatus(error.message, true);
  } finally {
    moderationToggle.disabled = false;
  }
});

document.querySelector("#logout-button").addEventListener("click", async () => {
  try {
    await api("/auth/logout", { method: "POST" });
    window.location.assign("/auth/login");
  } catch (error) {
    showStatus(error.message, true);
  }
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const recipientId = recipientSelect.value;
  const message = messageInput.value.trim();
  if (!recipientId || !message) {
    showStatus("Choose a colleague and write a message first.", true);
    return;
  }

  submitButton.disabled = true;
  try {
    const created = await api("/api/kudos", {
      method: "POST",
      body: JSON.stringify({ recipientId, message })
    });
    await refreshFeed();
    form.reset();
    document.querySelector("#char-count").textContent = "0";
    showStatus(`Kudos sent to ${created.to}!`);
  } catch (error) {
    showStatus(error.message, true);
  } finally {
    submitButton.disabled = false;
  }
});

initialize().catch((error) => {
  showStatus(`Could not load the shared Kudos app: ${error.message}`, true);
});
