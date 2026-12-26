/* global chrome, importScripts, GEMINI_BRIDGE_DEFAULTS */
importScripts("config.js");

const EXT_VERSION = "1.0.0";
const KEEPALIVE_ALARM = "gemini-bridge-keepalive";

let pollLoopActive = false;
let lastPollOk = false;
let lastError = null;
let activeDownloadCapture = null;
const connectedPorts = new Set();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getActiveTaskState() {
  const data = await chrome.storage.session.get(["activeTask"]);
  const active = data.activeTask || null;
  if (!active) return null;
  // Auto-expire stale lock if task exceeded timeout + 60s
  const maxAgeMs = ((active.timeoutSec || 300) + 60) * 1000;
  if (Date.now() - (active.startedAt || 0) > maxAgeMs) {
    await chrome.storage.session.remove(["activeTask"]);
    return null;
  }
  return active;
}

async function setActiveTaskState(taskObj) {
  if (!taskObj) {
    await chrome.storage.session.remove(["activeTask"]);
  } else {
    await chrome.storage.session.set({ activeTask: taskObj });
  }
}

async function getSettings() {
  const defaults = globalThis.GEMINI_BRIDGE_DEFAULTS || {
    baseUrl: "http://127.0.0.1:18923",
    token: "",
  };
  const stored = await chrome.storage.local.get([
    "customBaseUrl",
    "customToken",
    "paused",
    "autoOpenTab",
    "autoActivateTab",
    "boundTabId",
  ]);
  return {
    baseUrl: (stored.customBaseUrl || defaults.baseUrl || "http://127.0.0.1:18923").replace(/\/+$/, ""),
    token: (stored.customToken || defaults.token || "").trim(),
    paused: Boolean(stored.paused),
    autoOpenTab: stored.autoOpenTab !== false,
    autoActivateTab: stored.autoActivateTab !== false,
    boundTabId: typeof stored.boundTabId === "number" ? stored.boundTabId : null,
  };
}

async function bridgeFetch(path, options = {}) {
  const settings = await getSettings();
  if (!settings.token) {
    throw new Error("Bridge token is empty. Run start_bridge.ps1 and reload the extension.");
  }
  const url = `${settings.baseUrl}${path}`;
  const headers = Object.assign({}, options.headers || {}, {
    "X-Bridge-Token": settings.token,
  });
  return fetch(url, Object.assign({}, options, { headers }));
}

async function getAccountPrefixFromUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    const m = u.pathname.match(/^\/u\/\d+/);
    return m ? m[0] : "";
  } catch (_err) {
    return "";
  }
}

async function rememberAccountPrefix(urlStr) {
  const prefix = await getAccountPrefixFromUrl(urlStr);
  if (prefix) {
    await chrome.storage.local.set({ lastAccountPrefix: prefix });
  }
}

async function getPreferredAppUrl(currentTabUrl = null) {
  if (currentTabUrl) {
    const curPrefix = await getAccountPrefixFromUrl(currentTabUrl);
    if (curPrefix) return `https://gemini.google.com${curPrefix}/app`;
  }
  const stored = await chrome.storage.local.get(["lastAccountPrefix"]);
  const prefix = stored.lastAccountPrefix || "";
  return `https://gemini.google.com${prefix}/app`;
}

async function findGeminiTab(createIfMissing = false) {
  const settings = await getSettings();
  const tabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });

  if (settings.boundTabId != null) {
    const bound = tabs.find((t) => t.id === settings.boundTabId);
    if (bound) {
      if (bound.url) await rememberAccountPrefix(bound.url);
      return bound;
    }
  }

  if (tabs.length > 0) {
    const preferred =
      tabs.find((t) => t.active) ||
      tabs.slice().sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
    if (preferred && preferred.url) await rememberAccountPrefix(preferred.url);
    return preferred;
  }

  if (!createIfMissing || !settings.autoOpenTab) {
    return null;
  }

  const appUrl = await getPreferredAppUrl();
  const created = await chrome.tabs.create({
    url: appUrl,
    active: false,
  });
  await waitForTabComplete(created.id, 30000);
  const loaded = await chrome.tabs.get(created.id);
  if (loaded && loaded.url) await rememberAccountPrefix(loaded.url);
  return loaded;
}

function waitForTabComplete(tabId, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      }
    }, timeoutMs);

    function onUpdated(id, info) {
      if (id === tabId && info.status === "complete" && !settled) {
        settled = true;
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      }
    }

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs
      .get(tabId)
      .then((tab) => {
        if (tab && tab.status === "complete" && !settled) {
          settled = true;
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(onUpdated);
          resolve();
        }
      })
      .catch((err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(onUpdated);
          reject(err);
        }
      });
  });
}

async function ensureContentScriptReady(tabId) {
  for (let attempt = 0; attempt < 15; attempt++) {
    try {
      const resp = await chrome.tabs.sendMessage(tabId, { type: "PING" });
      if (resp && resp.ok) return true;
    } catch (_err) {
      if (attempt === 0 || attempt === 4) {
        try {
          await chrome.scripting.executeScript({
            target: { tabId },
            files: ["content.js"],
          });
        } catch (_injectErr) {
          // Tab might still be loading
        }
      }
    }
    await sleep(600);
  }
  throw new Error("Could not connect to content script on Gemini tab. Please refresh the Gemini tab once.");
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function fetchTaskAttachments(task) {
  const inputs = Array.isArray(task.inputs) ? task.inputs : [];
  const loaded = [];
  for (const item of inputs) {
    const resp = await bridgeFetch(`/api/tasks/${encodeURIComponent(task.id)}/input/${item.index}`);
    if (!resp.ok) {
      throw new Error(`Failed to fetch input attachment #${item.index} (HTTP ${resp.status})`);
    }
    const buf = await resp.arrayBuffer();
    loaded.push({
      filename: item.filename,
      mimeType: item.mime_type || resp.headers.get("Content-Type") || "application/octet-stream",
      base64: arrayBufferToBase64(buf),
    });
  }
  return loaded;
}

async function reportHeartbeat(taskId, progress, log) {
  try {
    await bridgeFetch(`/api/tasks/${encodeURIComponent(taskId)}/heartbeat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ progress, log }),
    });
  } catch (_err) {
    // Ignore transient heartbeat errors
  }
}

async function reportComplete(taskId, payload) {
  try {
    await bridgeFetch(`/api/tasks/${encodeURIComponent(taskId)}/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } finally {
    const active = await getActiveTaskState();
    if (active && active.id === taskId) {
      await setActiveTaskState(null);
    }
  }
}

async function uploadUrlArtifact(msg) {
  const { taskId, url, fallbackUrl, filename, kind } = msg;
  const candidates = [url, fallbackUrl].filter((u, idx, arr) => u && arr.indexOf(u) === idx);
  let lastFetchErr = "No URL candidates";

  for (const candidate of candidates) {
    try {
      const resp = await fetch(candidate, { credentials: "include" });
      if (!resp.ok) {
        lastFetchErr = `HTTP ${resp.status} for ${candidate}`;
        continue;
      }
      const mimeType = (resp.headers.get("Content-Type") || "").toLowerCase();
      if (mimeType.includes("text/html") || mimeType.includes("application/json")) {
        lastFetchErr = `Non-media Content-Type (${mimeType}) for ${candidate}`;
        continue;
      }
      const buf = await resp.arrayBuffer();
      if (!buf || buf.byteLength < 64) {
        lastFetchErr = `Empty/tiny payload (${buf ? buf.byteLength : 0}B) for ${candidate}`;
        continue;
      }
      const up = await bridgeFetch(`/api/tasks/${encodeURIComponent(taskId)}/artifact`, {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Filename": encodeURIComponent(filename || ""),
          "X-Mime-Type": mimeType || "application/octet-stream",
          "X-Kind": kind || "file",
          "X-Source-Url": encodeURIComponent(candidate),
        },
        body: buf,
      });
      const data = await up.json();
      if (!up.ok || !data.ok) {
        throw new Error(data.error || `Bridge upload failed (HTTP ${up.status})`);
      }
      return { ok: true, artifact: data.artifact, fetchedUrl: candidate };
    } catch (err) {
      lastFetchErr = String(err && err.message ? err.message : err);
    }
  }
  return { ok: false, error: lastFetchErr };
}

async function uploadBase64Chunk(msg) {
  try {
    const { taskId, uploadId, chunkIndex, totalChunks, base64, filename, mimeType, kind, sourceUrl } = msg;
    const bytes = base64ToUint8Array(base64);
    const up = await bridgeFetch(`/api/tasks/${encodeURIComponent(taskId)}/artifact-chunk`, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Upload-Id": uploadId,
        "X-Chunk-Index": String(chunkIndex),
        "X-Total-Chunks": String(totalChunks),
        "X-Filename": encodeURIComponent(filename || ""),
        "X-Mime-Type": mimeType || "application/octet-stream",
        "X-Kind": kind || "file",
        "X-Source-Url": encodeURIComponent(sourceUrl || ""),
      },
      body: bytes,
    });
    const data = await up.json();
    if (!up.ok || !data.ok) {
      return { ok: false, error: data.error || `Chunk upload failed (HTTP ${up.status})` };
    }
    return data;
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

// Native chrome.downloads capture fallback (handles MSE Veo videos & signed full-res downloads)
function armDownloadCapture(taskId, kind, timeoutMs = 60000) {
  if (activeDownloadCapture) {
    clearTimeout(activeDownloadCapture.timer);
    activeDownloadCapture.finish({ ok: false, error: "Superseded by newer download capture" });
  }
  let resolvePromise;
  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
  });
  const capture = {
    taskId,
    kind: kind || "file",
    armedAt: Date.now(),
    downloadId: null,
    done: false,
    promise,
    finish(result) {
      if (this.done) return;
      this.done = true;
      clearTimeout(this.timer);
      if (activeDownloadCapture === this) {
        activeDownloadCapture = null;
      }
      resolvePromise(result);
    },
  };
  capture.timer = setTimeout(() => {
    capture.finish({ ok: false, error: `Timed out waiting for Edge download (${timeoutMs}ms)` });
  }, timeoutMs);
  activeDownloadCapture = capture;
  return capture;
}

function isLikelyGeminiDownloadUrl(urlStr) {
  if (!urlStr) return true;
  const lower = String(urlStr).toLowerCase();
  if (lower.startsWith("blob:") || lower.startsWith("data:")) return true;
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return (
      host.endsWith("google.com") ||
      host.endsWith("googleusercontent.com") ||
      host.endsWith("googleapis.com") ||
      host.endsWith("ggpht.com") ||
      host.endsWith("gvt1.com") ||
      host.endsWith("gstatic.com")
    );
  } catch (_err) {
    return false;
  }
}

chrome.downloads.onCreated.addListener((item) => {
  if (!activeDownloadCapture || activeDownloadCapture.done) return;
  if (activeDownloadCapture.downloadId !== null) return;
  const candidateUrl = item.finalUrl || item.url || "";
  if (!isLikelyGeminiDownloadUrl(candidateUrl)) return;
  if (item.startTime) {
    const startedMs = Date.parse(item.startTime);
    if (Number.isFinite(startedMs) && startedMs < activeDownloadCapture.armedAt - 3000) {
      return;
    }
  }
  activeDownloadCapture.downloadId = item.id;
});

chrome.downloads.onChanged.addListener(async (delta) => {
  const capture = activeDownloadCapture;
  if (!capture || capture.done) return;
  if (capture.downloadId === null || delta.id !== capture.downloadId) return;

  if (delta.state && delta.state.current === "interrupted") {
    capture.finish({ ok: false, error: `Edge download interrupted: ${delta.error?.current || "unknown"}` });
    return;
  }

  if (delta.state && delta.state.current === "complete") {
    try {
      const items = await chrome.downloads.search({ id: delta.id });
      const item = items && items[0];
      if (!item || !item.filename) {
        capture.finish({ ok: false, error: "Completed download has no local filename" });
        return;
      }
      const resp = await bridgeFetch(`/api/tasks/${encodeURIComponent(capture.taskId)}/ingest-local-file`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source_path: item.filename,
          kind: capture.kind,
          source_url: item.finalUrl || item.url || null,
        }),
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) {
        capture.finish({ ok: false, error: data.error || `Ingest failed (HTTP ${resp.status})` });
        return;
      }
      capture.finish({ ok: true, artifact: data.artifact, localPath: item.filename });
    } catch (err) {
      capture.finish({ ok: false, error: String(err && err.message ? err.message : err) });
    }
  }
});

async function dispatchTask(task) {
  await setActiveTaskState({
    id: task.id,
    task,
    startedAt: Date.now(),
    timeoutSec: task.timeout_sec || 300,
    tabId: null,
  });

  try {
    await reportHeartbeat(task.id, "Locating logged-in Edge Gemini tab...");
    const tab = await findGeminiTab(true);
    if (!tab) {
      throw new Error(
        "No https://gemini.google.com tab is open in Edge (and Auto-open tab is disabled). Open Gemini in Edge first."
      );
    }

    await setActiveTaskState({
      id: task.id,
      task,
      startedAt: Date.now(),
      timeoutSec: task.timeout_sec || 300,
      tabId: tab.id,
    });

    // Prevent Edge Sleeping Tabs & hidden-tab throttling during active generation
    // (only switches the active tab inside Edge; does NOT steal OS focus from other apps)
    const settings = await getSettings();
    const shouldActivate =
      task.action === "generate" && settings.autoActivateTab;
    chrome.tabs
      .update(tab.id, {
        autoDiscardable: false,
        ...(shouldActivate ? { active: true } : {}),
      })
      .catch(() => {});

    await ensureContentScriptReady(tab.id);

    let attachmentsPayload = [];
    if (task.inputs && task.inputs.length > 0) {
      await reportHeartbeat(task.id, `Loading ${task.inputs.length} reference attachment(s)...`);
      attachmentsPayload = await fetchTaskAttachments(task);
    }

    await reportHeartbeat(task.id, "Dispatching task to Gemini Web page...");
    // Fire-and-acknowledge: content.js immediately returns { accepted: true } and reports
    // completion asynchronously via TASK_COMPLETE so long Veo renders never hit message timeouts!
    const ack = await chrome.tabs.sendMessage(tab.id, {
      type: "START_TASK",
      task,
      attachments: attachmentsPayload,
    });

    if (!ack || !ack.accepted) {
      throw new Error((ack && ack.error) || "Gemini content script did not accept the task.");
    }
  } catch (err) {
    const message = String(err && err.message ? err.message : err);
    lastError = message;
    try {
      await reportComplete(task.id, {
        ok: false,
        error: message,
        error_code: "DISPATCH_ERROR",
      });
    } catch (_reportErr) {
      await setActiveTaskState(null);
    }
  }
}

async function handleNewChatNavRequest(taskId, tabId) {
  const active = await getActiveTaskState();
  if (!active || active.id !== taskId) return;
  try {
    let curUrl = null;
    try {
      const t = await chrome.tabs.get(tabId);
      curUrl = t && t.url;
    } catch (_err) {
      // Fallback to stored account prefix
    }
    const targetUrl = await getPreferredAppUrl(curUrl);
    await reportHeartbeat(taskId, `Navigating tab to fresh Gemini chat (${targetUrl})...`);
    await chrome.tabs.update(tabId, { url: targetUrl });
    await waitForTabComplete(tabId, 30000);
    await sleep(1200);
    await ensureContentScriptReady(tabId);

    const attachmentsPayload =
      active.task.inputs && active.task.inputs.length > 0
        ? await fetchTaskAttachments(active.task)
        : [];
    const rerunTask = Object.assign({}, active.task, { new_chat: false });
    const ack = await chrome.tabs.sendMessage(tabId, {
      type: "START_TASK",
      task: rerunTask,
      attachments: attachmentsPayload,
    });
    if (!ack || !ack.accepted) {
      throw new Error("Content script rejected task after /app navigation.");
    }
  } catch (err) {
    await reportComplete(taskId, {
      ok: false,
      error: String(err && err.message ? err.message : err),
      error_code: "NEW_CHAT_NAV_ERROR",
    });
  }
}

async function pollLoop() {
  if (pollLoopActive) return;
  pollLoopActive = true;

  try {
    while (pollLoopActive) {
      const settings = await getSettings();
      if (!settings.token) {
        lastPollOk = false;
        lastError = "Missing bridge token (run start_bridge.ps1)";
        await sleep(5000);
        continue;
      }

      const active = await getActiveTaskState();
      if (active) {
        // Still running a task; keep lightweight heartbeat polling paused on claim
        await sleep(2000);
        continue;
      }

      try {
        const tab = await findGeminiTab(false);
        const params = new URLSearchParams({
          timeout: settings.paused ? "5" : "15",
          paused: settings.paused ? "1" : "0",
          version: EXT_VERSION,
        });
        if (tab) {
          if (tab.url) params.set("tab_url", tab.url);
          if (tab.id != null) params.set("tab_id", String(tab.id));
        }

        const resp = await bridgeFetch(`/api/worker/poll?${params.toString()}`);
        if (!resp.ok) {
          lastPollOk = false;
          lastError = `Bridge HTTP ${resp.status}`;
          await sleep(4000);
          continue;
        }
        const data = await resp.json();
        lastPollOk = true;
        lastError = null;

        if (data && data.task && !settings.paused) {
          await dispatchTask(data.task);
        } else if (settings.paused) {
          await sleep(4000);
        }
      } catch (err) {
        lastPollOk = false;
        lastError = String(err && err.message ? err.message : err);
        await sleep(4000);
      }
    }
  } finally {
    pollLoopActive = false;
  }
}

function ensureRunning() {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  pollLoop();
}

chrome.runtime.onInstalled.addListener(() => ensureRunning());
chrome.runtime.onStartup.addListener(() => ensureRunning());
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) ensureRunning();
});

// Persistent keepalive port from open gemini.google.com tabs prevents MV3 worker hibernation
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "gemini-tab-keepalive") return;
  connectedPorts.add(port);
  ensureRunning();
  port.onMessage.addListener((msg) => {
    if (msg && msg.type === "KEEPALIVE") ensureRunning();
  });
  port.onDisconnect.addListener(() => {
    connectedPorts.delete(port);
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  if (msg.type === "GET_BRIDGE_STATE") {
    (async () => {
      const settings = await getSettings();
      const tab = await findGeminiTab(false);
      const active = await getActiveTaskState();
      sendResponse({
        ok: true,
        online: lastPollOk,
        lastError,
        currentTaskId: active ? active.id : null,
        tab: tab ? { id: tab.id, url: tab.url, title: tab.title } : null,
        settings: {
          baseUrl: settings.baseUrl,
          hasToken: Boolean(settings.token),
          tokenPreview: settings.token ? `${settings.token.slice(0, 6)}...${settings.token.slice(-4)}` : "",
          paused: settings.paused,
          autoOpenTab: settings.autoOpenTab,
          autoActivateTab: settings.autoActivateTab,
          boundTabId: settings.boundTabId,
        },
      });
    })().catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
    return true;
  }

  if (msg.type === "WAKE_POLL") {
    ensureRunning();
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "OPEN_GEMINI_TAB") {
    (async () => {
      const existing = await findGeminiTab(false);
      if (existing) {
        await chrome.tabs.update(existing.id, { active: true });
        if (existing.windowId != null) {
          await chrome.windows.update(existing.windowId, { focused: true });
        }
        sendResponse({ ok: true, tabId: existing.id });
      } else {
        const appUrl = await getPreferredAppUrl();
        const created = await chrome.tabs.create({ url: appUrl, active: true });
        sendResponse({ ok: true, tabId: created.id });
      }
    })().catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
    return true;
  }

  if (msg.type === "TASK_HEARTBEAT") {
    reportHeartbeat(msg.taskId, msg.progress, msg.log).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === "SW_SLEEP") {
    const ms = Math.max(50, Math.min(Number(msg.ms) || 500, 10000));
    setTimeout(() => sendResponse({ ok: true }), ms);
    return true;
  }

  if (msg.type === "TASK_COMPLETE") {
    reportComplete(msg.taskId, msg.payload || {})
      .then(() => {
        ensureRunning();
        sendResponse({ ok: true });
      })
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (msg.type === "REQUEST_NEW_CHAT_NAV") {
    const tabId = sender && sender.tab ? sender.tab.id : null;
    if (tabId != null) {
      handleNewChatNavRequest(msg.taskId, tabId);
      sendResponse({ ok: true });
    } else {
      sendResponse({ ok: false, error: "Missing sender tab" });
    }
    return false;
  }

  if (msg.type === "UPLOAD_URL_ARTIFACT") {
    uploadUrlArtifact(msg)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
    return true;
  }

  if (msg.type === "UPLOAD_BASE64_CHUNK") {
    uploadBase64Chunk(msg)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
    return true;
  }

  if (msg.type === "ARM_DOWNLOAD_CAPTURE") {
    armDownloadCapture(msg.taskId, msg.kind, msg.timeoutMs || 60000);
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "WAIT_DOWNLOAD_CAPTURE") {
    if (!activeDownloadCapture) {
      sendResponse({ ok: false, error: "No download capture armed" });
      return false;
    }
    activeDownloadCapture.promise.then(sendResponse);
    return true;
  }

  return false;
});

ensureRunning();
