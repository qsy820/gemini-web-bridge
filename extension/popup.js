/* global chrome */
async function refresh() {
  const state = await chrome.runtime.sendMessage({ type: "GET_BRIDGE_STATE" });
  if (!state || !state.ok) return;

  const badge = document.getElementById("statusBadge");
  if (state.online) {
    badge.textContent = state.settings.paused ? "已暂停" : "已连接";
    badge.className = "badge ok";
  } else {
    badge.textContent = "未连接";
    badge.className = "badge off";
  }

  const tabState = document.getElementById("tabState");
  tabState.textContent = state.tab ? `已就绪 (#${state.tab.id})` : "未打开";

  const taskState = document.getElementById("taskState");
  taskState.textContent = state.currentTaskId || "空闲";

  const tokenState = document.getElementById("tokenState");
  tokenState.textContent = state.settings.hasToken ? state.settings.tokenPreview : "未配置";

  const errEl = document.getElementById("errorText");
  if (state.lastError) {
    errEl.textContent = state.lastError;
    errEl.style.display = "block";
  } else {
    errEl.style.display = "none";
  }

  const pauseBtn = document.getElementById("pauseBtn");
  pauseBtn.textContent = state.settings.paused ? "恢复派发" : "暂停派发";
  pauseBtn.className = state.settings.paused ? "warn" : "secondary";
  pauseBtn.dataset.paused = state.settings.paused ? "1" : "0";

  const stored = await chrome.storage.local.get(["customBaseUrl", "customToken", "autoOpenTab", "autoActivateTab"]);
  document.getElementById("baseUrlInput").value = stored.customBaseUrl || state.settings.baseUrl || "";
  document.getElementById("tokenInput").value = stored.customToken || "";
  document.getElementById("autoOpenChk").checked = stored.autoOpenTab !== false;
  document.getElementById("autoActivateChk").checked = stored.autoActivateTab !== false;
}

document.getElementById("openGeminiBtn").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "OPEN_GEMINI_TAB" });
  setTimeout(refresh, 600);
});

document.getElementById("pauseBtn").addEventListener("click", async (e) => {
  const currentlyPaused = e.target.dataset.paused === "1";
  await chrome.storage.local.set({ paused: !currentlyPaused });
  await chrome.runtime.sendMessage({ type: "WAKE_POLL" });
  await refresh();
});

document.getElementById("saveBtn").addEventListener("click", async () => {
  const customBaseUrl = document.getElementById("baseUrlInput").value.trim();
  const customToken = document.getElementById("tokenInput").value.trim();
  const autoOpenTab = document.getElementById("autoOpenChk").checked;
  const autoActivateTab = document.getElementById("autoActivateChk").checked;
  await chrome.storage.local.set({
    customBaseUrl: customBaseUrl || "",
    customToken: customToken || "",
    autoOpenTab,
    autoActivateTab,
  });
  await chrome.runtime.sendMessage({ type: "WAKE_POLL" });
  await refresh();
});

refresh();
