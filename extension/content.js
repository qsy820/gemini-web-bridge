/* global chrome */
(() => {
  if (window.__GEMINI_BRIDGE_LOADED__) return;
  window.__GEMINI_BRIDGE_LOADED__ = true;

  const CHUNK_SIZE_BYTES = 2 * 1024 * 1024; // 2 MB binary chunks for blob/canvas uploads

  // Keep MV3 Service Worker awake while this Gemini tab is open; self-destruct cleanly if extension reloads
  let keepalivePort = null;
  let reconnectTimer = null;
  let keepaliveInterval = null;

  function isExtensionContextValid() {
    try {
      return Boolean(typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id);
    } catch (_err) {
      return false;
    }
  }

  function stopOrphanedTimers() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (keepaliveInterval) {
      clearInterval(keepaliveInterval);
      keepaliveInterval = null;
    }
    keepalivePort = null;
  }

  function connectKeepalive() {
    reconnectTimer = null;
    if (!isExtensionContextValid()) {
      stopOrphanedTimers();
      return;
    }
    try {
      keepalivePort = chrome.runtime.connect({ name: "gemini-tab-keepalive" });
      keepalivePort.onDisconnect.addListener(() => {
        keepalivePort = null;
        if (isExtensionContextValid() && !reconnectTimer) {
          reconnectTimer = setTimeout(connectKeepalive, 3000);
        } else if (!isExtensionContextValid()) {
          stopOrphanedTimers();
        }
      });
    } catch (_err) {
      if (isExtensionContextValid() && !reconnectTimer) {
        reconnectTimer = setTimeout(connectKeepalive, 5000);
      } else {
        stopOrphanedTimers();
      }
    }
  }
  connectKeepalive();
  keepaliveInterval = setInterval(() => {
    if (!isExtensionContextValid()) {
      stopOrphanedTimers();
      return;
    }
    try {
      if (keepalivePort) {
        keepalivePort.postMessage({ type: "KEEPALIVE" });
      } else {
        chrome.runtime.sendMessage({ type: "WAKE_POLL" }).catch(() => {});
      }
    } catch (_err) {
      if (!isExtensionContextValid()) {
        stopOrphanedTimers();
      }
    }
  }, 18000);

  // Minimal unobtrusive corner HUD badge (reuses existing DOM node if content script is re-injected)
  let hudEl = null;
  function updateHud(text, state = "idle") {
    if (!document.body) return;
    if (!hudEl || !hudEl.isConnected) {
      const existing = document.getElementById("gemini-bridge-hud");
      if (existing) {
        existing.remove();
      }
      hudEl = document.createElement("div");
      hudEl.id = "gemini-bridge-hud";
      Object.assign(hudEl.style, {
        position: "fixed",
        right: "14px",
        bottom: "14px",
        zIndex: "99999",
        padding: "5px 10px",
        borderRadius: "999px",
        fontSize: "12px",
        fontFamily: "system-ui, -apple-system, 'Segoe UI', sans-serif",
        background: "rgba(18, 22, 31, 0.82)",
        color: "#e8eef9",
        border: "1px solid rgba(255,255,255,0.14)",
        backdropFilter: "blur(8px)",
        boxShadow: "0 4px 14px rgba(0,0,0,0.28)",
        cursor: "pointer",
        userSelect: "none",
        opacity: "0.72",
        transition: "opacity 0.2s",
      });
      hudEl.title = "Gemini Web Local Bridge (点击切换折叠)";
      hudEl.addEventListener("mouseenter", () => (hudEl.style.opacity = "1"));
      hudEl.addEventListener("mouseleave", () => (hudEl.style.opacity = "0.72"));
      hudEl.addEventListener("click", () => {
        const collapsed = hudEl.dataset.collapsed === "1";
        hudEl.dataset.collapsed = collapsed ? "0" : "1";
        hudEl.textContent = collapsed ? hudEl.dataset.fullText || "Bridge Ready" : "G-Bridge";
      });
      document.body.appendChild(hudEl);
    }
    const dot = state === "running" ? "🟢" : state === "error" ? "🔴" : "⚡";
    const full = `${dot} ${text}`;
    hudEl.dataset.fullText = full;
    if (hudEl.dataset.collapsed !== "1") {
      hudEl.textContent = full;
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // Avoid Chromium/Edge 60s Intensive Wake Up Throttling when Gemini tab is in the background
  async function bgSleep(ms) {
    if (document.hidden) {
      try {
        await chrome.runtime.sendMessage({ type: "SW_SLEEP", ms });
        return;
      } catch (_err) {
        // Fallback to local timer
      }
    }
    await sleep(ms);
  }

  // Skip Shadow DOM / nodes injected by third-party browser extensions (e.g. Sider, Monica, Immersive Translate)
  function isForeignExtensionNode(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = (el.tagName || "").toLowerCase();
    const id = (el.id || "").toLowerCase();
    const cls = (typeof el.className === "string" ? el.className : "").toLowerCase();
    if (
      id === "gemini-bridge-hud" ||
      tag.includes("sider") ||
      id.includes("sider") ||
      tag.includes("chatgpt-sidebar") ||
      id.includes("chatgpt-sidebar") ||
      tag.includes("monica") ||
      id.includes("monica-content") ||
      tag.includes("immersive-translate") ||
      id.includes("immersive-translate") ||
      tag.includes("grammarly") ||
      tag.includes("doubao") ||
      tag.includes("wisebase") ||
      cls.includes("chatgpt-sidebar") ||
      cls.includes("sider-") ||
      id.startsWith("gpt-sidebar") ||
      el.hasAttribute("data-sider")
    ) {
      return true;
    }
    return false;
  }

  // Deep DOM selector traversal (Gemini light DOM + safe non-extension open Shadow DOM)
  function queryAllDeep(selector, root = document) {
    const results = [];
    const visited = new Set();
    function walk(node) {
      if (!node || visited.has(node)) return;
      visited.add(node);
      if (node.nodeType === 1 && isForeignExtensionNode(node)) return;
      if (node.querySelectorAll) {
        try {
          for (const el of node.querySelectorAll(selector)) {
            // Skip matched elements that live directly inside foreign extension containers
            let skip = false;
            let cur = el;
            while (cur && cur !== root && cur.nodeType === 1) {
              if (isForeignExtensionNode(cur)) {
                skip = true;
                break;
              }
              cur = cur.parentElement;
            }
            if (!skip) results.push(el);
          }
        } catch (_err) {
          // Invalid selector fallback
        }
      }
      const children = node.children || (node.childNodes ? Array.from(node.childNodes) : []);
      for (const child of children) {
        if (child && child.nodeType === 1 && isForeignExtensionNode(child)) continue;
        if (child && child.shadowRoot) {
          // Only enter Shadow DOM if host is a known Gemini/Angular/Material element (never unknown 3rd-party extensions!)
          const htag = (child.tagName || "").toLowerCase();
          const isGeminiHost =
            htag.startsWith("gem-") ||
            htag.startsWith("bard-") ||
            htag.startsWith("mat-") ||
            htag.startsWith("chat-") ||
            htag.startsWith("rich-") ||
            htag.startsWith("input-") ||
            htag.startsWith("model-") ||
            htag.startsWith("response-") ||
            htag.startsWith("message-") ||
            htag.startsWith("toolbox-") ||
            htag.startsWith("generated-") ||
            htag.startsWith("uploader");
          if (isGeminiHost) {
            walk(child.shadowRoot);
          }
        }
        if (child && child.nodeType === 1) {
          walk(child);
        }
      }
    }
    walk(root);
    return Array.from(new Set(results));
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function getAccessibleLabel(el) {
    if (!el) return "";
    return [
      el.getAttribute("aria-label") || "",
      el.getAttribute("mattooltip") || "",
      el.getAttribute("title") || "",
      el.getAttribute("data-test-id") || "",
      (el.innerText || el.textContent || "").trim(),
    ]
      .join(" ")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  function findEditor() {
    const selectors = [
      'rich-textarea div.ql-editor[contenteditable="true"]',
      'rich-textarea [contenteditable="true"]',
      'div[role="textbox"][contenteditable="true"]',
      'div[contenteditable="true"][aria-label*="Gemini" i]',
      'div[contenteditable="true"][aria-label*="提示"]',
      'textarea[aria-label*="Gemini" i]',
      'div[contenteditable="true"]',
    ];
    for (const sel of selectors) {
      const matches = queryAllDeep(sel).filter(isVisible);
      if (matches.length > 0) {
        return { el: matches[matches.length - 1], selector: sel };
      }
    }
    return null;
  }

  function getGeminiComposerRoot() {
    const editor = findEditor();
    if (editor && editor.el) {
      const container = editor.el.closest(
        "input-area-v2, .input-area-container, .input-area, fieldset, form, bard-input-area, .bottom-container"
      );
      if (container) return container;
      // Climb 4 levels safely as fallback
      let cur = editor.el;
      for (let i = 0; i < 4 && cur.parentElement && cur.parentElement !== document.body; i++) {
        cur = cur.parentElement;
      }
      return cur;
    }
    return document;
  }

  function findSendButton() {
    const composerRoot = getGeminiComposerRoot();
    const selectors = [
      'button[data-test-id="send-button"]',
      'button.send-button',
      'button[aria-label*="Send message" i]',
      'button[aria-label*="Send" i]',
      'button[aria-label*="发送"]',
      'button[mattooltip*="Send" i]',
      'button[mattooltip*="发送"]',
    ];
    // Search strictly inside Gemini's own composer container first!
    const roots = composerRoot !== document ? [composerRoot, document] : [document];
    for (const root of roots) {
      for (const sel of selectors) {
        const matches = queryAllDeep(sel, root).filter(isVisible);
        for (const btn of matches) {
          const label = getAccessibleLabel(btn);
          if (label.includes("stop") || label.includes("停止")) continue;
          return { el: btn, selector: sel, scoped: root !== document };
        }
      }
    }
    return null;
  }

  function findStopButton() {
    const selectors = [
      'button[aria-label*="Stop" i]',
      'button[aria-label*="停止"]',
      'button[mattooltip*="Stop" i]',
      'button[mattooltip*="停止"]',
      'button[data-test-id="stop-button"]',
    ];
    for (const sel of selectors) {
      const matches = queryAllDeep(sel).filter(isVisible);
      if (matches.length > 0) return matches[0];
    }
    // Check material stop icon inside a visible button
    const icons = queryAllDeep('mat-icon[fonticon="stop"], mat-icon[data-mat-icon-name="stop"]');
    for (const icon of icons) {
      const btn = icon.closest("button");
      if (btn && isVisible(btn)) return btn;
    }
    return null;
  }

  function findResponseNodes() {
    const preferred = [
      '[data-test-id="model-response"]',
      "model-response",
      ".model-response-text",
      "response-container",
    ];
    for (const sel of preferred) {
      const nodes = queryAllDeep(sel);
      if (nodes.length > 0) return { nodes, selector: sel };
    }
    return { nodes: [], selector: null };
  }

  function checkAuthOrCaptcha() {
    const href = window.location.href;
    if (href.includes("accounts.google.com")) {
      return "Edge Gemini tab is on Google Sign-In page. Please sign in manually in Edge.";
    }
    const captchaIframes = queryAllDeep(
      'iframe[src*="recaptcha"], iframe[src*="turnstile"], iframe[title*="captcha" i]'
    ).filter(isVisible);
    if (captchaIframes.length > 0) {
      return "A verification / CAPTCHA challenge is visible on the page. Please complete it manually in Edge.";
    }
    // If no prompt editor exists and a prominent Sign in button is visible, user is logged out
    if (!findEditor()) {
      const signInBtn = queryAllDeep("a, button")
        .filter(isVisible)
        .find((el) => {
          const t = (el.innerText || "").trim().toLowerCase();
          return t === "sign in" || t === "登录";
        });
      if (signInBtn) {
        return "Gemini Web appears signed out (Sign-in prompt detected). Please sign in manually in Edge.";
      }
    }
    return null;
  }

  async function tryStartNewChat(logs) {
    const { nodes } = findResponseNodes();
    if (nodes.length === 0 && /^(\/u\/\d+)?\/app\/?$/.test(window.location.pathname)) {
      logs.push(`Already on fresh chat (${window.location.pathname}).`);
      return { ok: true };
    }

    const findNewChatBtn = () => {
      const selectors = [
        '[data-test-id="new-chat-button"]',
        'a[aria-label*="发起新对话"]',
        'a[aria-label*="新对话"]',
        'a[aria-label*="新建对话"]',
        'a[href$="/app"]',
        'button[aria-label*="New chat" i]',
        'button[aria-label*="新对话"]',
        'button[aria-label*="新建对话"]',
        'button[aria-label*="发起新对话"]',
        'button[mattooltip*="New chat" i]',
        'button[mattooltip*="新对话"]',
        'button[mattooltip*="新建对话"]',
      ];
      for (const sel of selectors) {
        const match = queryAllDeep(sel).find(isVisible);
        if (match) return match;
      }
      return queryAllDeep("button, a").find((el) => {
        if (!isVisible(el)) return false;
        const txt = (el.innerText || "").trim().toLowerCase();
        return txt === "new chat" || txt === "发起新对话" || txt === "新建对话" || txt === "新对话";
      });
    };

    let btn = findNewChatBtn();
    if (!btn) {
      // Try expanding collapsed navigation drawer once
      const menuBtn = queryAllDeep(
        'button[aria-label*="Main menu" i], button[aria-label*="主菜单"], button[data-test-id="side-nav-menu-button"]'
      ).find(isVisible);
      if (menuBtn) {
        menuBtn.click();
        await sleep(500);
        btn = findNewChatBtn();
      }
    }

    if (btn) {
      btn.click();
      for (let i = 0; i < 20; i++) {
        await sleep(250);
        if (findResponseNodes().nodes.length === 0 && findEditor()) {
          logs.push("Started new chat via SPA button.");
          return { ok: true };
        }
      }
    }

    logs.push("SPA new-chat button did not reset view; requesting background navigation to /app.");
    return { ok: false, needNav: true };
  }

  function getMenuInteractiveItems() {
    // Only search Gemini's own Angular Material overlay / <gem-menu>, never third-party extensions
    const overlayRoots = queryAllDeep('gem-menu, .cdk-overlay-container, .cdk-overlay-pane, [role="menu"]').filter(
      isVisible
    );
    const items = [];
    for (const root of overlayRoots) {
      for (const el of queryAllDeep(
        'gem-menu-item, [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], .mat-mdc-menu-item, .mdc-list-item, [mat-menu-item], button, a',
        root
      )) {
        items.push(el);
      }
    }
    return Array.from(new Set(items));
  }

  function closeOpenMenus() {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
  }

  async function trySelectTool(mode, toolLabel, logs) {
    if (!toolLabel && (!mode || mode === "auto" || mode === "chat")) {
      return;
    }

    const keywordMap = {
      image: ["制作图片", "创建图片", "生成图片", "create image", "create images", "generate image", "imagen", "图像"],
      video: ["制作视频", "创建视频", "生成视频", "create video", "create videos", "generate video", "veo", "视频"],
      canvas: ["canvas", "画布"],
    };

    const keywords = toolLabel ? [toolLabel.toLowerCase()] : keywordMap[mode] || [];
    if (keywords.length === 0) return;

    const matchEl = (els) =>
      els.find((el) => {
        if (!isVisible(el)) return false;
        const label = getAccessibleLabel(el);
        // Avoid matching the top-level menu trigger itself ("上传和工具") or the container <gem-menu>
        if (el.tagName && el.tagName.toLowerCase() === "gem-menu") return false;
        if (label.includes("上传和工具") || label.includes("更多工具") || label.includes("more tools")) return false;
        return keywords.some((kw) => label.includes(kw));
      });

    // 1. Check visible tool chips strictly inside Gemini's own composer container first
    // (Skip already-selected chips that show a dismiss/close button so we don't toggle them OFF!)
    const composerRoot = getGeminiComposerRoot();
    const composerButtons =
      composerRoot !== document
        ? queryAllDeep('button, [role="button"], mat-chip, mat-chip-option', composerRoot)
        : [];
    const existingChip = matchEl(composerButtons);
    if (existingChip) {
      const chipLabel = getAccessibleLabel(existingChip);
      const looksActiveChip =
        existingChip.getAttribute("aria-pressed") === "true" ||
        existingChip.getAttribute("aria-selected") === "true" ||
        existingChip.getAttribute("aria-checked") === "true" ||
        chipLabel.includes("取消选择") ||
        chipLabel.includes("移除") ||
        chipLabel.includes("remove") ||
        Boolean(existingChip.closest("toolbox-drawer-item, .toolbox-drawer-item-list-button, .selected"));
      if (looksActiveChip || mode === "image" || mode === "video") {
        logs.push(`Tool/mode chip already present in composer: "${chipLabel.slice(0, 60)}"`);
        return;
      }
    }
    let target = existingChip;
    let openedMenu = false;

    // 2. Otherwise open Gemini's unified "+" menu ("上传和工具" / "打开输入菜单，以选择工具和上传内容类型")
    if (!target) {
      const toolsTrigger = findToolsMenuTrigger();
      if (toolsTrigger) {
        toolsTrigger.click();
        openedMenu = true;
        await sleep(550);
        let menuItems = getMenuInteractiveItems();
        target = matchEl(menuItems);

        // 3. If not found in level-1 <gem-menu>, expand "更多工具" / "More tools" submenu
        if (!target) {
          const moreToolsItem = menuItems.find((el) => {
            if (!isVisible(el)) return false;
            const tag = el.tagName ? el.tagName.toLowerCase() : "";
            if (tag === "gem-menu") return false;
            const label = getAccessibleLabel(el);
            return label === "更多工具" || label.includes("更多工具") || label.includes("more tools");
          });
          if (moreToolsItem) {
            for (const ev of ["pointerenter", "pointerover", "mouseenter", "mouseover", "pointermove"]) {
              moreToolsItem.dispatchEvent(new PointerEvent(ev, { bubbles: true, cancelable: true }));
            }
            moreToolsItem.focus?.();
            moreToolsItem.dispatchEvent(
              new KeyboardEvent("keydown", { key: "ArrowRight", code: "ArrowRight", bubbles: true })
            );
            await sleep(450);
            menuItems = getMenuInteractiveItems();
            target = matchEl(menuItems);
            if (!target) {
              moreToolsItem.click();
              await sleep(600);
              menuItems = getMenuInteractiveItems();
              target = matchEl(menuItems);
            }
            logs.push(`Expanded "更多工具" submenu to search for mode="${toolLabel || mode}".`);
          }
        }
      }
    }

    if (target) {
      const alreadyChecked = target.getAttribute("aria-checked") === "true";
      if (alreadyChecked) {
        logs.push(`Tool/mode already active: "${getAccessibleLabel(target).slice(0, 60)}"`);
        if (openedMenu) closeOpenMenus();
      } else {
        target.click();
        await sleep(450);
        logs.push(`Selected Gemini tool/mode: "${getAccessibleLabel(target).slice(0, 60)}"`);
      }
    } else {
      if (openedMenu) closeOpenMenus();
      logs.push(`Tool chip for mode="${toolLabel || mode}" not found; continuing with direct prompt.`);
    }
  }

  function base64ToFile(base64, filename, mimeType) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new File([bytes], filename, { type: mimeType || "application/octet-stream" });
  }

  async function attachFilesToComposer(editorEl, attachments, logs) {
    if (!attachments || attachments.length === 0) return;

    const files = attachments.map((a) => base64ToFile(a.base64, a.filename, a.mimeType));
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(f);

    // Strategy 1: Synthetic paste directly into focused editor (works natively in Gemini Web)
    editorEl.focus();
    await sleep(150);
    let dispatched = false;
    try {
      const pasteEvent = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      editorEl.dispatchEvent(pasteEvent);
      dispatched = true;
      logs.push(`Dispatched paste event with ${files.length} attachment(s).`);
    } catch (_err) {
      // Fallback below
    }

    await sleep(1200);

    // Check if an attachment preview chip/image appeared near composer; otherwise try file input or drop
    const hasUploadPreview = () => {
      const previews = queryAllDeep(
        'uploader-file-preview, [data-test-id*="upload"], .file-preview, .image-preview, button[aria-label*="Remove" i], button[aria-label*="移除"]'
      ).filter(isVisible);
      return previews.length > 0;
    };

    if (!dispatched || !hasUploadPreview()) {
      const allInputs = queryAllDeep('input[type="file"]');
      const hasMedia = files.some((f) => (f.type || "").startsWith("image/") || (f.type || "").startsWith("video/"));
      let fileInput = null;
      if (hasMedia) {
        fileInput =
          allInputs.find((inp) => /image\/|video\//i.test(inp.getAttribute("accept") || "")) ||
          allInputs[0];
      } else {
        fileInput =
          allInputs.find((inp) => /\.pdf|\.txt|\.doc/i.test(inp.getAttribute("accept") || "")) ||
          allInputs[0];
      }
      if (fileInput) {
        try {
          fileInput.files = dt.files;
          fileInput.dispatchEvent(new Event("change", { bubbles: true }));
          logs.push(`Attached file(s) via input[type=file] (accept="${(fileInput.getAttribute("accept") || "").slice(0, 32)}").`);
        } catch (_err) {
          // Try drop below
        }
      } else {
        try {
          const dropEvent = new DragEvent("drop", {
            bubbles: true,
            cancelable: true,
            dataTransfer: dt,
          });
          editorEl.dispatchEvent(dropEvent);
          logs.push("Dispatched drop event onto composer.");
        } catch (_err) {
          logs.push("Warning: could not dispatch file attachment fallback.");
        }
      }
      await sleep(1500);
    }

    // Wait briefly if an upload spinner is active
    for (let i = 0; i < 16; i++) {
      const uploading = queryAllDeep("mat-progress-spinner, mat-progress-bar").some(isVisible);
      if (!uploading) break;
      await sleep(500);
    }
  }

  function isSubmissionAccepted(editorEl, prevResponseCount, prevUrl) {
    if (window.location.href !== prevUrl) return true;
    if (findStopButton()) return true;
    if (findResponseNodes().nodes.length > prevResponseCount) return true;
    const liveEditor = editorEl && editorEl.isConnected ? editorEl : (findEditor() || {}).el;
    if (liveEditor) {
      const remaining = (liveEditor.value !== undefined ? liveEditor.value : liveEditor.innerText || "").trim();
      if (!remaining) return true;
    }
    return false;
  }

  function clickElementReliably(el) {
    el.focus?.();
    for (const ev of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
      el.dispatchEvent(new PointerEvent(ev, { bubbles: true, cancelable: true }));
    }
    el.click();
  }

  function pressEnterInEditor(editorEl) {
    const live = editorEl && editorEl.isConnected ? editorEl : (findEditor() || {}).el;
    if (!live) return;
    live.focus?.();
    for (const type of ["keydown", "keypress", "keyup"]) {
      live.dispatchEvent(
        new KeyboardEvent(type, {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
        })
      );
    }
  }

  async function inputPromptAndSubmit(editorEl, prompt, prevResponseCount, logs) {
    const prevUrl = window.location.href;
    editorEl.focus();
    editorEl.click();
    await sleep(150);

    if (editorEl.tagName === "TEXTAREA" || editorEl.tagName === "INPUT") {
      editorEl.value = prompt;
      editorEl.dispatchEvent(new Event("input", { bubbles: true }));
      editorEl.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      // Select & clear existing content cleanly
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editorEl);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand("delete", false);

      // Native insertText triggers Quill/Angular reactive input pipelines cleanly
      const inserted = document.execCommand("insertText", false, prompt);
      if (!inserted || !(editorEl.innerText || "").trim()) {
        editorEl.textContent = prompt;
        editorEl.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            inputType: "insertText",
            data: prompt,
          })
        );
      }
    }

    // Wait slightly longer on studio routes (/u/1/image, /u/1/video) so send handler finishes binding
    await sleep(700);

    for (let attempt = 1; attempt <= 3; attempt++) {
      const sendBtnInfo = findSendButton();
      if (sendBtnInfo && !sendBtnInfo.el.disabled && sendBtnInfo.el.getAttribute("aria-disabled") !== "true") {
        if (attempt === 1) {
          sendBtnInfo.el.click();
        } else {
          clickElementReliably(sendBtnInfo.el);
        }
        logs.push(`Attempt ${attempt}: clicked send button (${sendBtnInfo.selector}).`);
      } else {
        pressEnterInEditor(editorEl);
        logs.push(`Attempt ${attempt}: pressed Enter fallback.`);
      }

      // Verify Gemini actually accepted the submission before entering long wait loop
      for (let w = 0; w < 6; w++) {
        await sleep(300);
        if (isSubmissionAccepted(editorEl, prevResponseCount, prevUrl)) {
          logs.push(`Submission accepted on attempt ${attempt}.`);
          return true;
        }
      }
      if (attempt === 2) {
        pressEnterInEditor(editorEl);
        logs.push("Attempt 2 extra: pressed Enter after button click.");
        await sleep(1000);
        if (isSubmissionAccepted(editorEl, prevResponseCount, prevUrl)) {
          logs.push("Submission accepted after Enter fallback.");
          return true;
        }
      }
      await sleep(500);
    }

    return false;
  }

  function isCandidateGeneratedImage(img, knownOldUrls) {
    const src = img.currentSrc || img.src || "";
    if (!src) return false;
    if (knownOldUrls && knownOldUrls.has(src)) return false;
    // Filter profile photos, UI icons, brand logos
    const lower = src.toLowerCase();
    const alt = (img.alt || "").toLowerCase();
    if (
      lower.includes("googleusercontent.com/a/") ||
      lower.includes("gstatic.com/lamda/images") ||
      lower.includes("fonts.gstatic.com") ||
      lower.includes("/favicon") ||
      alt.includes("avatar") ||
      alt.includes("profile") ||
      alt.includes("头像")
    ) {
      return false;
    }
    const inGenContainer = Boolean(
      img.closest("generated-image, single-image, image-generation, .generated-image, .attachment-card")
    );
    const w = img.naturalWidth || img.clientWidth || 0;
    const h = img.naturalHeight || img.clientHeight || 0;
    if (!inGenContainer && w < 128 && h < 128) return false;
    return true;
  }

  function collectMediaFromScope(scopeEl, knownOldUrls) {
    const imgs = [];
    const seenImg = new Set();
    const searchRoot = scopeEl || document;

    for (const img of queryAllDeep("img", searchRoot)) {
      if (!isCandidateGeneratedImage(img, knownOldUrls)) continue;
      const src = img.currentSrc || img.src || "";
      if (seenImg.has(src)) continue;
      seenImg.add(src);
      imgs.push({ el: img, src, complete: img.complete, w: img.naturalWidth, h: img.naturalHeight });
    }

    const videos = [];
    const seenVid = new Set();
    for (const vid of queryAllDeep("video", searchRoot)) {
      const sourceEl = vid.querySelector("source");
      const src = vid.currentSrc || vid.src || (sourceEl ? sourceEl.src : "") || "";
      if (src && knownOldUrls && knownOldUrls.has(src)) continue;
      const key = src || `video_idx_${videos.length}`;
      if (seenVid.has(key)) continue;
      seenVid.add(key);
      videos.push({ el: vid, src, readyState: vid.readyState });
    }

    return { imgs, videos };
  }

  function extractMarkdownText(responseEl) {
    if (!responseEl) return "";
    const contentRoot =
      queryAllDeep("message-content, .markdown, .model-response-text", responseEl)[0] || responseEl;

    // Clone and normalize code blocks into fenced markdown so CG/HTML/Python scripts extract cleanly
    const clone = contentRoot.cloneNode(true);
    // Remove visually hidden, UI chrome buttons, and trailing follow-up prompt suggestions
    for (const trash of clone.querySelectorAll(
      'button, mat-icon, .code-block-decoration, .buttons, follow-up-prompts, suggested-prompts, .follow-up, .follow-up-prompts, [data-test-id*="follow-up"], [data-test-id*="suggestion"]'
    )) {
      trash.remove();
    }
    for (const pre of clone.querySelectorAll("pre")) {
      const code = pre.querySelector("code") || pre;
      const cls = `${code.className || ""} ${pre.className || ""}`;
      const langMatch = cls.match(/language-([a-z0-9_+-]+)/i);
      const lang = langMatch ? langMatch[1] : "";
      const codeText = (code.textContent || "").replace(/\r\n/g, "\n").trimEnd();
      const fence = document.createTextNode(`\n\`\`\`${lang}\n${codeText}\n\`\`\`\n`);
      pre.replaceWith(fence);
    }
    return (clone.innerText || clone.textContent || "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function findToolsMenuTrigger() {
    const composerRoot = getGeminiComposerRoot();
    const composerBtns =
      composerRoot !== document ? queryAllDeep('button, [role="button"]', composerRoot).filter(isVisible) : [];
    const allBtns = queryAllDeep('button, [role="button"]').filter(isVisible);

    const priorityPatterns = [
      "上传和工具",
      "打开输入菜单",
      "选择工具和上传内容类型",
      "upload and tools",
      "upload & tools",
      "open input menu",
      "tools and upload",
    ];
    const genericPatterns = ["tools", "工具", "open menu"];

    const match = (els, patterns, allowHeader) =>
      els.find((el) => {
        if (!allowHeader && el.closest("header, nav, bard-sidenav")) return false;
        const label = getAccessibleLabel(el);
        return patterns.some((p) => label === p || label.includes(p));
      });

    return (
      match(composerBtns, priorityPatterns, true) ||
      match(allBtns, priorityPatterns, true) ||
      match(composerBtns, genericPatterns, false) ||
      match(allBtns, genericPatterns, false) ||
      null
    );
  }

  function hasResponseActionBar(responseEl) {
    if (!responseEl) return false;
    const buttons = queryAllDeep("button", responseEl).filter(isVisible);
    return buttons.some((b) => {
      const l = getAccessibleLabel(b);
      return (
        l.includes("copy") ||
        l.includes("复制") ||
        l.includes("good response") ||
        l.includes("bad response") ||
        l.includes("答得好") ||
        l.includes("答得不好") ||
        l.includes("重做") ||
        l.includes("显示更多选项") ||
        l.includes("赞") ||
        l.includes("share") ||
        l.includes("分享") ||
        l.includes("download") ||
        l.includes("下载")
      );
    });
  }

  function isResponseStillBusy(responseEl) {
    if (findStopButton()) return true;
    if (!responseEl) return false;
    if (responseEl.getAttribute("aria-busy") === "true") return true;
    const spinners = queryAllDeep(
      'mat-progress-bar, mat-progress-spinner, [role="progressbar"], .loading, .shimmer, .generating-placeholder',
      responseEl
    ).filter(isVisible);
    if (spinners.length > 0) return true;
    return false;
  }

  function buildHighResUrl(url) {
    if (!url || !url.startsWith("https://")) return url;
    // Upgrade Google usercontent thumbnails like =w512-h512 or =s512-rj to full original resolution (=s0)
    if (url.includes("googleusercontent.com") || url.includes("ggpht.com")) {
      if (/=[a-z]\d+[^/?#]*$/i.test(url)) {
        return url.replace(/=[a-z]\d+[^/?#]*$/i, "=s0");
      }
    }
    return url;
  }

  function uint8ToBase64(bytes) {
    const step = 0x8000;
    let binary = "";
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(binary);
  }

  async function uploadArrayBufferChunked(taskId, arrayBuffer, filename, mimeType, kind, sourceUrl) {
    const bytes = new Uint8Array(arrayBuffer);
    const totalChunks = Math.max(1, Math.ceil(bytes.length / CHUNK_SIZE_BYTES));
    const uploadId = `up_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    let lastRes = null;

    for (let i = 0; i < totalChunks; i++) {
      const slice = bytes.subarray(i * CHUNK_SIZE_BYTES, Math.min(bytes.length, (i + 1) * CHUNK_SIZE_BYTES));
      const base64 = uint8ToBase64(slice);
      lastRes = await chrome.runtime.sendMessage({
        type: "UPLOAD_BASE64_CHUNK",
        taskId,
        uploadId,
        chunkIndex: i,
        totalChunks,
        base64,
        filename,
        mimeType,
        kind,
        sourceUrl,
      });
      if (!lastRes || !lastRes.ok) {
        return { ok: false, error: (lastRes && lastRes.error) || "Chunk upload failed" };
      }
    }
    return lastRes;
  }

  function findDownloadButtonNear(el, responseEl) {
    const scopes = [];
    let cur = el;
    for (let depth = 0; depth < 6 && cur; depth++) {
      scopes.push(cur);
      if (cur === responseEl) break;
      cur = cur.parentElement;
    }
    if (responseEl && !scopes.includes(responseEl)) scopes.push(responseEl);

    for (const scope of scopes) {
      const candidates = queryAllDeep('button, a[download], a[aria-label]', scope).filter(isVisible);
      // Prefer "Download full size" / "下载完整尺寸", then generic Download / 下载
      const fullSize = candidates.find((b) => {
        const l = getAccessibleLabel(b);
        return l.includes("download full") || l.includes("完整尺寸") || l.includes("原图");
      });
      if (fullSize) return fullSize;

      const generic = candidates.find((b) => {
        const l = getAccessibleLabel(b);
        return l.includes("download") || l.includes("下载") || b.hasAttribute("download");
      });
      if (generic) return generic;
    }
    return null;
  }

  async function tryNativeDownloadCapture(taskId, mediaEl, responseEl, kind, logs) {
    // Trigger hover events in case Gemini renders the Download icon only on hover
    if (mediaEl) {
      for (const target of [mediaEl, mediaEl.parentElement].filter(Boolean)) {
        target.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
        target.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      }
      await sleep(300);
    }
    const dlBtn = findDownloadButtonNear(mediaEl, responseEl);
    if (!dlBtn) {
      logs.push(`No native download button found for ${kind}.`);
      return { ok: false, error: "Download button not found" };
    }
    await chrome.runtime.sendMessage({
      type: "ARM_DOWNLOAD_CAPTURE",
      taskId,
      kind,
      timeoutMs: 60000,
    });
    dlBtn.click();
    logs.push(`Clicked native download button for ${kind}; waiting for Edge download...`);
    const res = await chrome.runtime.sendMessage({ type: "WAIT_DOWNLOAD_CAPTURE" });
    if (res && res.ok) {
      logs.push(`Captured native Edge download: ${res.artifact.filename}`);
    } else {
      logs.push(`Native download capture failed: ${(res && res.error) || "unknown"}`);
    }
    return res;
  }

  async function captureImage(taskId, imgObj, index, responseEl, strategy, logs) {
    const { el, src } = imgObj;
    const baseName = `image_${String(index).padStart(2, "0")}.png`;

    if (strategy === "native") {
      const nat = await tryNativeDownloadCapture(taskId, el, responseEl, "image", logs);
      if (nat && nat.ok) return true;
    }

    // 1. Direct HTTPS fetch in background SW (with cookies + =s0 high-res attempt)
    if (src.startsWith("https://") || src.startsWith("http://")) {
      const hiRes = buildHighResUrl(src);
      const res = await chrome.runtime.sendMessage({
        type: "UPLOAD_URL_ARTIFACT",
        taskId,
        url: hiRes,
        fallbackUrl: src,
        filename: baseName,
        kind: "image",
      });
      if (res && res.ok) {
        logs.push(`Saved image #${index} via direct fetch (${res.artifact.filename}, ${res.artifact.size_bytes}B).`);
        return true;
      }
      logs.push(`Direct image fetch failed (${res && res.error}); trying local fallback...`);
    }

    // 2. blob: or data: fetch inside content script
    if (src.startsWith("blob:") || src.startsWith("data:")) {
      try {
        const resp = await fetch(src);
        const blob = await resp.blob();
        const buf = await blob.arrayBuffer();
        const mime = (blob.type || "image/png").toLowerCase();
        const extMap = {
          "image/webp": ".webp",
          "image/jpeg": ".jpg",
          "image/jpg": ".jpg",
          "image/png": ".png",
          "image/gif": ".gif",
          "image/svg+xml": ".svg",
        };
        const blobName = `image_${String(index).padStart(2, "0")}${extMap[mime] || ".png"}`;
        const up = await uploadArrayBufferChunked(
          taskId,
          buf,
          blobName,
          mime,
          "image",
          src.slice(0, 80)
        );
        if (up && up.ok) {
          logs.push(`Saved image #${index} via blob/data read (${blobName}, ${buf.byteLength}B).`);
          return true;
        }
      } catch (err) {
        logs.push(`Blob/data image read failed: ${err.message}`);
      }
    }

    // 3. Canvas snapshot fallback
    try {
      const w = el.naturalWidth || el.clientWidth;
      const h = el.naturalHeight || el.clientHeight;
      if (w > 0 && h > 0) {
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(el, 0, 0, w, h);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
        if (blob) {
          const buf = await blob.arrayBuffer();
          const up = await uploadArrayBufferChunked(taskId, buf, baseName, "image/png", "image", src.slice(0, 120));
          if (up && up.ok) {
            logs.push(`Saved image #${index} via canvas fallback (${w}x${h}).`);
            return true;
          }
        }
      }
    } catch (err) {
      logs.push(`Canvas fallback tainted/failed: ${err.message}`);
    }

    // 4. Final fallback: native download button
    if (strategy !== "direct") {
      const nat = await tryNativeDownloadCapture(taskId, el, responseEl, "image", logs);
      if (nat && nat.ok) return true;
    }
    return false;
  }

  async function captureVideo(taskId, vidObj, index, responseEl, strategy, logs) {
    const { el, src } = vidObj;
    const baseName = `video_${String(index).padStart(2, "0")}.mp4`;

    if (strategy === "native") {
      const nat = await tryNativeDownloadCapture(taskId, el, responseEl, "video", logs);
      if (nat && nat.ok) return true;
    }

    // 1. Direct HTTPS fetch via background SW (with cookies)
    if (src && (src.startsWith("https://") || src.startsWith("http://"))) {
      const res = await chrome.runtime.sendMessage({
        type: "UPLOAD_URL_ARTIFACT",
        taskId,
        url: src,
        filename: baseName,
        kind: "video",
      });
      if (res && res.ok) {
        logs.push(`Saved video #${index} via direct fetch (${res.artifact.filename}, ${res.artifact.size_bytes}B).`);
        return true;
      }
      logs.push(`Direct video fetch failed (${res && res.error}); trying fallback...`);
    }

    // 2. blob: URL fetch in content script (works for non-MSE blob videos)
    if (src && src.startsWith("blob:")) {
      try {
        const resp = await fetch(src);
        const blob = await resp.blob();
        if (blob.size > 1024) {
          const buf = await blob.arrayBuffer();
          const up = await uploadArrayBufferChunked(
            taskId,
            buf,
            baseName,
            blob.type || "video/mp4",
            "video",
            src
          );
          if (up && up.ok) {
            logs.push(`Saved video #${index} via blob read (${blob.size}B).`);
            return true;
          }
        }
      } catch (err) {
        logs.push(`Blob video read failed (likely MediaSource MSE stream): ${err.message}`);
      }
    }

    // 3. Native download button + chrome.downloads ingest (handles MSE Veo streams reliably!)
    if (strategy !== "direct") {
      const nat = await tryNativeDownloadCapture(taskId, el, responseEl, "video", logs);
      if (nat && nat.ok) return true;
    }
    return false;
  }

  function describeEl(el) {
    if (!el) return null;
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0 };
    return {
      tag: el.tagName ? el.tagName.toLowerCase() : "",
      role: el.getAttribute ? el.getAttribute("role") : null,
      test_id: el.getAttribute ? el.getAttribute("data-test-id") : null,
      aria: el.getAttribute ? (el.getAttribute("aria-label") || "").slice(0, 100) : "",
      href: el.getAttribute ? el.getAttribute("href") : null,
      text: (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 90),
      cls: (typeof el.className === "string" ? el.className : "").slice(0, 100),
      rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
    };
  }

  function snapshotResponseStructure(responseEl) {
    if (!responseEl) return null;
    const summary = [];
    const walker = (node, depth) => {
      if (!node || depth > 4 || summary.length >= 60) return;
      if (node.nodeType !== 1) return;
      const tag = node.tagName.toLowerCase();
      const testId = node.getAttribute("data-test-id") || "";
      const cls = (typeof node.className === "string" ? node.className : "").slice(0, 80);
      const txt = (node.innerText || "").replace(/\s+/g, " ").trim().slice(0, 70);
      summary.push({ depth, tag, test_id: testId || undefined, cls: cls || undefined, text: txt || undefined });
      for (const ch of node.children) {
        walker(ch, depth + 1);
      }
    };
    walker(responseEl, 0);
    return summary;
  }

  async function runDiagnose(task) {
    const editor = findEditor();
    const sendBtn = findSendButton();
    const stopBtn = findStopButton();
    const responses = findResponseNodes();
    const lastResp = responses.nodes[responses.nodes.length - 1] || null;
    const media = lastResp ? collectMediaFromScope(lastResp, null) : { imgs: [], videos: [] };
    const authIssue = checkAuthOrCaptcha();
    const toolsTrigger = findToolsMenuTrigger();

    const controls = queryAllDeep('button, a[href], [role="button"], mat-chip')
      .filter(isVisible)
      .slice(0, 80)
      .map(describeEl);

    const fileInputs = queryAllDeep('input[type="file"]').map((el) => ({
      accept: el.getAttribute("accept") || "",
      multiple: el.hasAttribute("multiple"),
      id: el.id || "",
      cls: (typeof el.className === "string" ? el.className : "").slice(0, 80),
      parent_tag: el.parentElement ? el.parentElement.tagName.toLowerCase() : "",
    }));

    const newChatCandidates = queryAllDeep('a[href="/app"], [data-test-id*="new-chat"], button, a')
      .filter(isVisible)
      .filter((el) => {
        const l = getAccessibleLabel(el);
        const href = el.getAttribute("href") || "";
        return (
          href === "/app" ||
          l.includes("new chat") ||
          l.includes("新对话") ||
          l.includes("新建对话") ||
          l.includes("发起新对话")
        );
      })
      .slice(0, 10)
      .map(describeEl);

    let plusMenuItems = null;
    let plusMenuOverlayText = null;
    let moreToolsItems = null;
    let moreToolsOverlayText = null;
    let plusMenuError = null;
    let plusMenuExpanded = false;
    const wantOpenMenu = Boolean(task && task.tool_label === "open_menu");
    if (wantOpenMenu && toolsTrigger) {
      const beforeSet = new Set(
        queryAllDeep(
          'gem-menu, gem-menu-item, [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], .mat-mdc-menu-item, .mdc-list-item, [mat-menu-item], button, a, [role="button"], .cdk-overlay-pane *'
        ).filter(isVisible)
      );
      toolsTrigger.click();
      await sleep(700);
      const afterEls = queryAllDeep(
        'gem-menu, gem-menu-item, [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], .mat-mdc-menu-item, .mdc-list-item, [mat-menu-item], button, a, [role="button"], .cdk-overlay-pane *'
      ).filter(isVisible);
      const newEls = afterEls.filter((el) => !beforeSet.has(el));
      plusMenuItems = newEls
        .filter((el) => {
          const tag = el.tagName.toLowerCase();
          return (
            tag === "gem-menu-item" ||
            ["button", "a", "li"].includes(tag) ||
            (el.getAttribute("role") || "").includes("menu") ||
            el.getAttribute("role") === "option" ||
            el.classList.contains("mat-mdc-menu-item") ||
            el.classList.contains("mdc-list-item")
          );
        })
        .slice(0, 60)
        .map(describeEl);
      const overlay = queryAllDeep('.cdk-overlay-container, .cdk-overlay-pane, [role="menu"], [role="listbox"]')
        .filter(isVisible)
        .map((el) => (el.innerText || "").replace(/\s+/g, " ").trim())
        .filter(Boolean);
      plusMenuOverlayText = Array.from(new Set(overlay)).slice(0, 10);
      plusMenuExpanded = true;

      // Also expand "更多工具" / "More tools" submenu if present to inspect Veo & Canvas exact labels
      const moreItem = newEls.find((el) => {
        const tag = el.tagName.toLowerCase();
        if (tag === "gem-menu") return false;
        const l = getAccessibleLabel(el);
        return l === "更多工具" || l.includes("更多工具") || l.includes("more tools");
      });
      if (moreItem) {
        const beforeMore = new Set(afterEls);
        for (const ev of ["pointerenter", "pointerover", "mouseenter", "mouseover", "pointermove"]) {
          moreItem.dispatchEvent(new PointerEvent(ev, { bubbles: true, cancelable: true }));
        }
        moreItem.focus?.();
        moreItem.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowRight", code: "ArrowRight", bubbles: true })
        );
        await sleep(550);
        let afterMoreEls = queryAllDeep(
          'gem-menu, gem-menu-item, [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], .mat-mdc-menu-item, .mdc-list-item, [mat-menu-item], button, a, [role="button"], .cdk-overlay-pane *'
        ).filter(isVisible);
        if (afterMoreEls.filter((el) => !beforeMore.has(el)).length === 0) {
          moreItem.click();
          await sleep(750);
          afterMoreEls = queryAllDeep(
            'gem-menu, gem-menu-item, [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], .mat-mdc-menu-item, .mdc-list-item, [mat-menu-item], button, a, [role="button"], .cdk-overlay-pane *'
          ).filter(isVisible);
        }
        moreToolsItems = afterMoreEls
          .filter((el) => !beforeMore.has(el))
          .filter((el) => {
            const tag = el.tagName.toLowerCase();
            return (
              tag === "gem-menu-item" ||
              ["button", "a", "li"].includes(tag) ||
              (el.getAttribute("role") || "").includes("menu") ||
              el.getAttribute("role") === "option"
            );
          })
          .slice(0, 60)
          .map(describeEl);
        const ov2 = queryAllDeep('.cdk-overlay-container, .cdk-overlay-pane, [role="menu"], [role="listbox"]')
          .filter(isVisible)
          .map((el) => (el.innerText || "").replace(/\s+/g, " ").trim())
          .filter(Boolean);
        moreToolsOverlayText = Array.from(new Set(ov2)).slice(0, 10);
      }

      // Cleanly close menus
      closeOpenMenus();
      await sleep(250);
    } else if (wantOpenMenu && !toolsTrigger) {
      plusMenuError = "Tools/plus menu trigger button not found.";
    }

    const modePickerEl = queryAllDeep('[data-test-id="bard-mode-menu-button"]').find(isVisible) || null;
    const shadowHosts = Array.from(document.querySelectorAll("*"))
      .filter((el) => el.shadowRoot)
      .map((el) => `${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}`)
      .slice(0, 30);

    return {
      ok: true,
      diagnostics: {
        url: window.location.href,
        title: document.title,
        viewport: { w: window.innerWidth, h: window.innerHeight },
        auth_issue: authIssue,
        shadow_hosts: shadowHosts,
        mode_picker: describeEl(modePickerEl),
        editor_found: Boolean(editor),
        editor_selector: editor ? editor.selector : null,
        editor_info: editor ? describeEl(editor.el) : null,
        editor_parent_tag:
          editor && editor.el.parentElement ? editor.el.parentElement.tagName.toLowerCase() : null,
        send_button_found: Boolean(sendBtn),
        send_button_selector: sendBtn ? sendBtn.selector : null,
        stop_button_visible: Boolean(stopBtn),
        tools_trigger: describeEl(toolsTrigger),
        plus_menu_expanded: plusMenuExpanded,
        plus_menu_error: plusMenuError,
        plus_menu_items: plusMenuItems,
        plus_menu_overlay_text: plusMenuOverlayText,
        more_tools_items: moreToolsItems,
        more_tools_overlay_text: moreToolsOverlayText,
        file_inputs: fileInputs,
        new_chat_candidates: newChatCandidates,
        response_selector: responses.selector,
        response_count: responses.nodes.length,
        last_response_extracted_text: lastResp ? extractMarkdownText(lastResp).slice(0, 300) : "",
        last_response_structure: snapshotResponseStructure(lastResp),
        last_response_images: media.imgs.map((i) => ({ src: i.src.slice(0, 120), w: i.w, h: i.h })),
        last_response_videos: media.videos.map((v) => ({ src: v.src.slice(0, 120), readyState: v.readyState })),
        sample_controls: controls,
      },
      response_text: "",
      logs: [wantOpenMenu ? "Diagnose (open_menu) completed." : "Diagnose completed."],
    };
  }

  async function runGenerateTask(task, attachments) {
    const logs = [];
    const sendHeartbeat = (progress, log) => {
      updateHud(progress.slice(0, 44), "running");
      chrome.runtime
        .sendMessage({ type: "TASK_HEARTBEAT", taskId: task.id, progress, log })
        .catch(() => {});
    };

    const authIssue = checkAuthOrCaptcha();
    if (authIssue) {
      updateHud("需要手动登录/验证", "error");
      return {
        ok: false,
        error: authIssue,
        error_code: "AUTH_OR_VERIFICATION_REQUIRED",
        logs,
      };
    }

    if (task.new_chat) {
      sendHeartbeat("Starting fresh Gemini chat...");
      const nc = await tryStartNewChat(logs);
      if (nc.needNav) {
        return { ok: false, needNewChatNavigation: true, logs };
      }
    }

    const urlBeforeTool = window.location.href;
    // Optional tool / mode selection (Imagen / Veo / Canvas)
    await trySelectTool(task.mode, task.tool_label, logs);

    // If selecting the tool navigated to a studio route (e.g. /u/1/app -> /u/1/image),
    // wait for the new composer to mount and ALWAYS re-query editorInfo!
    if (window.location.href !== urlBeforeTool) {
      logs.push(`Route changed after tool selection: ${urlBeforeTool} -> ${window.location.href}`);
      await bgSleep(1200);
    }

    let editorInfo = null;
    for (let i = 0; i < 12; i++) {
      editorInfo = findEditor();
      if (editorInfo) break;
      await sleep(350);
    }
    if (!editorInfo) {
      updateHud("未找到输入框", "error");
      return {
        ok: false,
        error: "Could not locate Gemini prompt input box after tool selection. Run `bridge_cli.py diagnose` to inspect DOM.",
        error_code: "EDITOR_NOT_FOUND",
        logs,
      };
    }

    // Optional reference image / file attachment
    if (attachments && attachments.length > 0) {
      sendHeartbeat(`Uploading ${attachments.length} reference file(s)...`);
      await attachFilesToComposer(editorInfo.el, attachments, logs);
      editorInfo = findEditor() || editorInfo;
    }

    // Snapshot existing page state BEFORE sending so we only capture NEW outputs
    const beforeResponses = findResponseNodes();
    const prevResponseCount = beforeResponses.nodes.length;
    const prevLastResponse = beforeResponses.nodes[prevResponseCount - 1] || null;
    const oldMediaUrls = new Set();
    for (const img of queryAllDeep("img")) {
      const s = img.currentSrc || img.src;
      if (s) oldMediaUrls.add(s);
    }
    for (const vid of queryAllDeep("video")) {
      const sourceEl = vid.querySelector("source");
      const s = vid.currentSrc || vid.src || (sourceEl ? sourceEl.src : "");
      if (s) oldMediaUrls.add(s);
    }

    sendHeartbeat("Submitting prompt to Gemini Web...");
    const submitted = await inputPromptAndSubmit(editorInfo.el, task.prompt, prevResponseCount, logs);
    if (!submitted) {
      updateHud("发送未生效", "error");
      return {
        ok: false,
        error: "Prompt remained in editor after 3 send attempts (route hydration or UI state blocked submit).",
        error_code: "SUBMIT_NOT_ACCEPTED",
        logs,
      };
    }

    // Phase A: Wait for response generation to start
    const startTs = Date.now();
    const timeoutMs = (task.timeout_sec || 180) * 1000;
    let activeResponseEl = null;

    while (Date.now() - startTs < Math.min(40000, timeoutMs)) {
      const authNow = checkAuthOrCaptcha();
      if (authNow) {
        return { ok: false, error: authNow, error_code: "AUTH_OR_VERIFICATION_REQUIRED", logs };
      }
      const cur = findResponseNodes();
      if (cur.nodes.length > prevResponseCount) {
        activeResponseEl = cur.nodes[cur.nodes.length - 1];
        break;
      }
      if (findStopButton()) {
        if (cur.nodes.length > 0 && cur.nodes[cur.nodes.length - 1] !== prevLastResponse) {
          activeResponseEl = cur.nodes[cur.nodes.length - 1];
        }
        break;
      }
      await bgSleep(400);
    }

    // Phase B: Wait until generation finishes and outputs stabilize
    let lastFingerprint = "";
    let stableSince = 0;
    let lastHbTs = 0;
    const expectMedia = task.mode === "image" || task.mode === "video";

    while (Date.now() - startTs < timeoutMs) {
      const cur = findResponseNodes();
      if (cur.nodes.length > prevResponseCount) {
        activeResponseEl = cur.nodes[cur.nodes.length - 1];
      }

      const busy = isResponseStillBusy(activeResponseEl);
      const scope = activeResponseEl || document;
      const media = collectMediaFromScope(scope, oldMediaUrls);
      const text = activeResponseEl ? extractMarkdownText(activeResponseEl) : "";
      const anyImgLoading = media.imgs.some((i) => !i.complete || (i.w === 0 && i.h === 0));
      const actionBar = hasResponseActionBar(activeResponseEl);

      const fp = `${text.length}|${media.imgs.length}|${media.videos.length}|${media.imgs
        .map((i) => i.src.slice(-24))
        .join(",")}|${media.videos.map((v) => v.src.slice(-24)).join(",")}`;

      const now = Date.now();
      if (now - lastHbTs >= 4000) {
        const sec = Math.round((now - startTs) / 1000);
        sendHeartbeat(
          `Generating (${sec}s): ${media.imgs.length} img, ${media.videos.length} vid, ${text.length} chars${
            busy ? " [busy]" : ""
          }`
        );
        lastHbTs = now;
      }

      if (busy || anyImgLoading || (!activeResponseEl && media.imgs.length === 0 && media.videos.length === 0)) {
        stableSince = 0;
        lastFingerprint = fp;
        await bgSleep(900);
        continue;
      }

      if (fp !== lastFingerprint) {
        lastFingerprint = fp;
        stableSince = now;
      } else if (stableSince === 0) {
        stableSince = now;
      }

      const elapsed = now - startTs;
      const stableFor = now - stableSince;
      const requiredSettle = actionBar ? 3200 : 6000;

      // Extra grace period if user asked for image/video and only short interim text arrived so far
      const maybePendingMedia =
        expectMedia &&
        media.imgs.length === 0 &&
        media.videos.length === 0 &&
        elapsed < 35000 &&
        text.length < 220;

      if (stableFor >= requiredSettle && !maybePendingMedia) {
        break;
      }

      await bgSleep(800);
    }

    if (Date.now() - startTs >= timeoutMs) {
      updateHud("任务超时", "error");
      return {
        ok: false,
        error: `Generation timed out after ${task.timeout_sec}s.`,
        error_code: "TIMEOUT",
        response_text: activeResponseEl ? extractMarkdownText(activeResponseEl) : "",
        logs,
      };
    }

    // Phase C: Extract & upload media artifacts + text/code
    const finalScope = activeResponseEl || document;
    const finalMedia = collectMediaFromScope(finalScope, oldMediaUrls);
    // Also scan full document for any newly created <video> (e.g., modal/player mounted outside model-response)
    const globalMedia = collectMediaFromScope(document, oldMediaUrls);
    const mergedVideos = finalMedia.videos.length > 0 ? finalMedia.videos : globalMedia.videos;
    const mergedImgs = finalMedia.imgs.length > 0 ? finalMedia.imgs : globalMedia.imgs;

    const strategy = task.download_strategy || "auto";
    let savedCount = 0;

    if (mergedImgs.length > 0) {
      sendHeartbeat(`Saving ${mergedImgs.length} generated image(s) to disk...`);
      for (let i = 0; i < mergedImgs.length; i++) {
        const ok = await captureImage(task.id, mergedImgs[i], i + 1, activeResponseEl, strategy, logs);
        if (ok) savedCount++;
      }
    }

    if (mergedVideos.length > 0) {
      sendHeartbeat(`Saving ${mergedVideos.length} generated video(s) to disk...`);
      for (let i = 0; i < mergedVideos.length; i++) {
        const ok = await captureVideo(task.id, mergedVideos[i], i + 1, activeResponseEl, strategy, logs);
        if (ok) savedCount++;
      }
    }

    const responseText = activeResponseEl ? extractMarkdownText(activeResponseEl) : "";
    logs.push(
      `Done: captured ${savedCount} media artifact(s), ${responseText.length} chars text.`
    );
    updateHud(`Bridge 就绪 (上次保存 ${savedCount} 媒体)`, "idle");

    return {
      ok: true,
      response_text: responseText,
      logs,
    };
  }

  async function runCaptureCurrent(task) {
    const logs = [];
    const responses = findResponseNodes();
    const lastResp = responses.nodes[responses.nodes.length - 1] || null;
    const scope = lastResp || document;
    const media = collectMediaFromScope(scope, null);
    const globalMedia = collectMediaFromScope(document, null);
    const mergedImgs = media.imgs.length > 0 ? media.imgs : globalMedia.imgs;
    const mergedVideos = media.videos.length > 0 ? media.videos : globalMedia.videos;

    const strategy = task.download_strategy || "auto";
    let savedCount = 0;

    if (mergedImgs.length > 0) {
      updateHud(`抓取 ${mergedImgs.length} 张图片中...`, "running");
      for (let i = 0; i < mergedImgs.length; i++) {
        const ok = await captureImage(task.id, mergedImgs[i], i + 1, lastResp, strategy, logs);
        if (ok) savedCount++;
      }
    }
    if (mergedVideos.length > 0) {
      updateHud(`抓取 ${mergedVideos.length} 段视频中...`, "running");
      for (let i = 0; i < mergedVideos.length; i++) {
        const ok = await captureVideo(task.id, mergedVideos[i], i + 1, lastResp, strategy, logs);
        if (ok) savedCount++;
      }
    }

    const responseText = lastResp ? extractMarkdownText(lastResp) : "";
    logs.push(`Capture completed: ${savedCount} media artifact(s), ${responseText.length} chars text.`);
    updateHud(`Bridge 就绪 (已抓取 ${savedCount} 媒体)`, "idle");
    return {
      ok: true,
      response_text: responseText,
      logs,
    };
  }

  let isBusyRunningTask = false;

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return false;
    if (msg.type === "PING") {
      sendResponse({ ok: true, url: window.location.href, busy: isBusyRunningTask });
      return false;
    }
    if (msg.type === "START_TASK") {
      if (isBusyRunningTask) {
        sendResponse({ accepted: false, error: "Gemini tab is already executing another task." });
        return false;
      }
      const task = msg.task;
      isBusyRunningTask = true;
      sendResponse({ accepted: true });

      (async () => {
        try {
          let result;
          if (task.action === "diagnose" && task.tool_label === "capture_current") {
            result = await runCaptureCurrent(task);
          } else if (task.action === "diagnose") {
            result = await runDiagnose(task);
          } else {
            result = await runGenerateTask(task, msg.attachments || []);
          }

          if (result && result.needNewChatNavigation) {
            await chrome.runtime.sendMessage({ type: "REQUEST_NEW_CHAT_NAV", taskId: task.id });
            return;
          }

          await chrome.runtime.sendMessage({
            type: "TASK_COMPLETE",
            taskId: task.id,
            payload: {
              ok: Boolean(result && result.ok),
              response_text: (result && result.response_text) || "",
              diagnostics: (result && result.diagnostics) || null,
              logs: (result && result.logs) || [],
              error: (result && result.error) || null,
              error_code: (result && result.error_code) || null,
            },
          });
        } catch (err) {
          updateHud("执行异常", "error");
          await chrome.runtime
            .sendMessage({
              type: "TASK_COMPLETE",
              taskId: task.id,
              payload: {
                ok: false,
                error: String(err && err.message ? err.message : err),
                error_code: "CONTENT_EXCEPTION",
              },
            })
            .catch(() => {});
        } finally {
          isBusyRunningTask = false;
        }
      })();
      return false;
    }
    return false;
  });

  updateHud("Bridge 就绪", "idle");
})();
