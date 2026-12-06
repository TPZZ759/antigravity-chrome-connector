const els = {
  statusDot: document.getElementById("statusDot"),
  versionBadge: document.getElementById("versionBadge"),
  statusSubtitle: document.getElementById("statusSubtitle"),
  connText: document.getElementById("connText"),
  latencyText: document.getElementById("latencyText"),
  clientsText: document.getElementById("clientsText"),
  shieldBadge: document.getElementById("shieldBadge"),
  shieldText: document.getElementById("shieldText"),
  pauseBtn: document.getElementById("pauseBtn"),
  recordBtn: document.getElementById("recordBtn"),
  recordBtnText: document.getElementById("recordBtnText"),
  detachCdpBtn: document.getElementById("detachCdpBtn"),
  cdpCount: document.getElementById("cdpCount"),
  confirmCard: document.getElementById("confirmCard"),
  confirmCount: document.getElementById("confirmCount"),
  confirmList: document.getElementById("confirmList"),
  pairCard: document.getElementById("pairCard"),
  pairForm: document.getElementById("pairForm"),
  pairCodeInput: document.getElementById("pairCodeInput"),
  pairSubmitBtn: document.getElementById("pairSubmitBtn"),
  pairStatus: document.getElementById("pairStatus"),
  openSidePanelBtn: document.getElementById("openSidePanelBtn"),
  reconnectBtn: document.getElementById("reconnectBtn"),
  scopeControl: document.getElementById("scopeControl"),
  highlightToggle: document.getElementById("highlightToggle"),
  evalToggle: document.getElementById("evalToggle"),
  firewallToggle: document.getElementById("firewallToggle"),
  confirmToggle: document.getElementById("confirmToggle"),
  noFocusStealToggle: document.getElementById("noFocusStealToggle"),
  microDiffToggle: document.getElementById("microDiffToggle"),
  domainForm: document.getElementById("domainForm"),
  domainInput: document.getElementById("domainInput"),
  domainList: document.getElementById("domainList"),
  actionLog: document.getElementById("actionLog"),
  clearLogBtn: document.getElementById("clearLogBtn"),
  wsUrlInput: document.getElementById("wsUrlInput"),
  tokenInput: document.getElementById("tokenInput"),
  saveConnBtn: document.getElementById("saveConnBtn"),
  toggleTokenBtn: document.getElementById("toggleTokenBtn"),
};

let currentState = null;

function sendRuntimeMessage(payload, callback) {
  chrome.runtime.sendMessage(payload, (res) => {
    if (chrome.runtime.lastError) return;
    if (callback) callback(res);
  });
}

function formatTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function formatShortVersion(version) {
  const raw = String(version || "3.0.0").replace(/^v/i, "");
  const parts = raw.split(".");
  return parts.length >= 2 ? `v${parts[0]}.${parts[1]}` : `v${raw}`;
}

function renderPendingConfirmations(pending) {
  if (!els.confirmCard || !els.confirmList) return;
  const items = Array.isArray(pending) ? pending : [];

  if (items.length === 0) {
    els.confirmCard.classList.add("hidden");
    els.confirmList.innerHTML = "";
    if (els.confirmCount) els.confirmCount.textContent = "0";
    return;
  }

  els.confirmCard.classList.remove("hidden");
  if (els.confirmCount) els.confirmCount.textContent = String(items.length);
  els.confirmList.innerHTML = "";

  for (const item of items) {
    if (!item) continue;
    const card = document.createElement("div");
    card.className = "confirm-item";

    const top = document.createElement("div");
    top.className = "confirm-item-top";

    const actionBadge = document.createElement("span");
    actionBadge.className = "confirm-action";
    actionBadge.textContent = item.action || "action";

    const riskEl = document.createElement("span");
    riskEl.className = "confirm-risk";
    riskEl.textContent = item.riskReason || "High-risk action";

    top.append(actionBadge, riskEl);
    card.appendChild(top);

    if (item.summary) {
      const summaryEl = document.createElement("div");
      summaryEl.className = "confirm-summary";
      summaryEl.textContent = item.summary;
      card.appendChild(summaryEl);
    }

    if (item.url) {
      const urlEl = document.createElement("div");
      urlEl.className = "confirm-url";
      urlEl.textContent = item.url;
      urlEl.title = item.url;
      card.appendChild(urlEl);
    }

    const actions = document.createElement("div");
    actions.className = "confirm-actions";

    const approveBtn = document.createElement("button");
    approveBtn.type = "button";
    approveBtn.className = "btn btn-approve";
    approveBtn.textContent = "Approve";

    const denyBtn = document.createElement("button");
    denyBtn.type = "button";
    denyBtn.className = "btn btn-deny";
    denyBtn.textContent = "Deny";

    const decide = (approved) => {
      approveBtn.disabled = true;
      denyBtn.disabled = true;
      sendRuntimeMessage(
        { type: "ag_confirm_decision", id: item.id, approved },
        (res) => {
          if (res?.state) render(res.state);
        },
      );
    };

    approveBtn.addEventListener("click", () => decide(true));
    denyBtn.addEventListener("click", () => decide(false));

    actions.append(approveBtn, denyBtn);
    card.appendChild(actions);
    els.confirmList.appendChild(card);
  }
}

function render(state) {
  if (!state) return;
  currentState = state;

  if (els.versionBadge) {
    const rawVersion = String(state.version || "3.0.0").replace(/^v/i, "");
    els.versionBadge.textContent = formatShortVersion(rawVersion);
    els.versionBadge.title = `Antigravity Chrome Connector v${rawVersion}`;
  }

  els.statusDot.className = "logo-dot";
  if (state.connected && state.paused) {
    els.statusDot.classList.add("paused");
    els.connText.textContent = "Paused";
    els.statusSubtitle.textContent = "Automation paused by user";
  } else if (state.connected) {
    els.statusDot.classList.add("online");
    els.connText.textContent = "Online";
    els.statusSubtitle.textContent = "Connected to Antigravity Hub";
  } else {
    els.connText.textContent = "Offline";
    els.statusSubtitle.textContent = "Waiting for Antigravity Hub…";
  }

  els.latencyText.textContent =
    state.connected && state.lastPingLatencyMs != null ? `${state.lastPingLatencyMs} ms` : "—";
  els.clientsText.textContent = String(state.hubClientCount || 0);

  // Prompt-Injection Firewall alerts badge
  const alertsCount = Number(state.injectionAlertsCount || 0);
  if (els.shieldBadge && els.shieldText) {
    if (alertsCount > 0) {
      els.shieldBadge.classList.remove("hidden");
      els.shieldText.textContent = `Shield: ${alertsCount} blocked`;
    } else {
      els.shieldBadge.classList.add("hidden");
    }
  }

  els.pauseBtn.textContent = state.paused ? "Resume Agent" : "Pause Agent";
  els.pauseBtn.className = state.paused ? "btn btn-warn" : "btn btn-primary";

  // Flow recording toggle
  const isRecording = Boolean(state.recording);
  const stepCount = Number(state.recordedStepCount || 0);
  if (els.recordBtn && els.recordBtnText) {
    els.recordBtn.className = isRecording ? "btn btn-recording" : "btn btn-ghost";
    els.recordBtnText.textContent = isRecording ? `Stop Rec (${stepCount})` : "Record Flow";
  }

  const cdpTabs = state.attachedDebuggerTabs || [];
  if (cdpTabs.length > 0) {
    els.detachCdpBtn.classList.remove("hidden");
    els.cdpCount.textContent = String(cdpTabs.length);
  } else {
    els.detachCdpBtn.classList.add("hidden");
  }

  // Show 6-digit pairing card automatically when no auth token is configured yet
  if (els.pairCard) {
    if (!state.tokenSet) {
      els.pairCard.classList.remove("hidden");
    } else {
      els.pairCard.classList.add("hidden");
    }
  }

  // Pending Human-in-the-Loop confirmations
  renderPendingConfirmations(state.pendingConfirmations || []);

  for (const btn of els.scopeControl.querySelectorAll(".seg-btn")) {
    btn.classList.toggle("active", btn.dataset.scope === state.scope);
  }

  els.highlightToggle.checked = Boolean(state.highlight);
  els.evalToggle.checked = Boolean(state.allowEval);
  if (els.firewallToggle) els.firewallToggle.checked = Boolean(state.injectionFirewall);
  if (els.confirmToggle) els.confirmToggle.checked = Boolean(state.confirmHighRisk);
  if (els.noFocusStealToggle) els.noFocusStealToggle.checked = Boolean(state.noFocusSteal);
  if (els.microDiffToggle) els.microDiffToggle.checked = Boolean(state.autoMicroDiff);

  if (document.activeElement !== els.wsUrlInput) {
    els.wsUrlInput.value = state.wsUrl || "";
  }

  // Protected domains
  els.domainList.innerHTML = "";
  const domains = state.blockedDomains || [];
  for (const domain of domains) {
    const chip = document.createElement("span");
    chip.className = "chip";
    const text = document.createElement("span");
    text.textContent = domain;
    const rm = document.createElement("button");
    rm.textContent = "×";
    rm.title = `Remove ${domain}`;
    rm.addEventListener("click", () => {
      const next = domains.filter((d) => d !== domain);
      updateSettings({ blockedDomains: next });
    });
    chip.append(text, rm);
    els.domainList.appendChild(chip);
  }

  // Action log
  const logs = state.actionLog || [];
  els.actionLog.innerHTML = "";
  if (logs.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "No browser actions yet.";
    els.actionLog.appendChild(empty);
  } else {
    for (const item of logs) {
      const row = document.createElement("div");
      row.className = item.ok ? "log-item" : "log-item err";
      const top = document.createElement("div");
      top.className = "log-top";
      const left = document.createElement("span");
      left.textContent = `${item.action}${item.detail ? ` · ${item.detail}` : ""}`;
      const right = document.createElement("span");
      right.className = "muted";
      right.textContent = `${item.latencyMs ?? 0}ms · ${formatTime(item.ts)}`;
      top.append(left, right);
      row.appendChild(top);
      if (!item.ok && item.error) {
        const errEl = document.createElement("div");
        errEl.className = "log-detail";
        errEl.textContent = item.error;
        row.appendChild(errEl);
      }
      els.actionLog.appendChild(row);
    }
  }
}

function updateSettings(patch) {
  sendRuntimeMessage({ type: "ag_update_settings", patch }, (res) => {
    if (res?.state) render(res.state);
  });
}

// Event bindings
els.pauseBtn.addEventListener("click", () => {
  if (!currentState) return;
  updateSettings({ paused: !currentState.paused });
});

els.recordBtn.addEventListener("click", () => {
  sendRuntimeMessage({ type: "ag_toggle_recording" }, (res) => {
    if (res?.state) render(res.state);
  });
});

els.detachCdpBtn.addEventListener("click", () => {
  sendRuntimeMessage({ type: "ag_detach_all_cdp" }, (res) => {
    if (res?.state) render(res.state);
  });
});

els.reconnectBtn.addEventListener("click", () => {
  sendRuntimeMessage({ type: "ag_reconnect" }, (res) => {
    if (res?.state) render(res.state);
  });
});

els.openSidePanelBtn.addEventListener("click", async () => {
  try {
    const win = await chrome.windows.getCurrent();
    if (chrome.sidePanel?.open && win?.id != null) {
      await chrome.sidePanel.open({ windowId: win.id });
      window.close();
    }
  } catch {}
});

els.scopeControl.addEventListener("click", (e) => {
  const btn = e.target.closest(".seg-btn");
  if (!btn) return;
  updateSettings({ scope: btn.dataset.scope });
});

els.highlightToggle.addEventListener("change", () => {
  updateSettings({ highlight: els.highlightToggle.checked });
});

els.evalToggle.addEventListener("change", () => {
  updateSettings({ allowEval: els.evalToggle.checked });
});

els.firewallToggle.addEventListener("change", () => {
  updateSettings({ injectionFirewall: els.firewallToggle.checked });
});

els.confirmToggle.addEventListener("change", () => {
  updateSettings({ confirmHighRisk: els.confirmToggle.checked });
});

els.noFocusStealToggle.addEventListener("change", () => {
  updateSettings({ noFocusSteal: els.noFocusStealToggle.checked });
});

els.microDiffToggle.addEventListener("change", () => {
  updateSettings({ autoMicroDiff: els.microDiffToggle.checked });
});

if (els.pairForm) {
  els.pairForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const code = (els.pairCodeInput?.value || "").trim();
    const wsUrl = (els.wsUrlInput?.value || "").trim();
    if (!code) return;
    if (els.pairSubmitBtn) els.pairSubmitBtn.disabled = true;
    if (els.pairStatus) {
      els.pairStatus.textContent = "Pairing…";
      els.pairStatus.className = "pair-status";
    }
    sendRuntimeMessage({ type: "ag_pair", code, wsUrl }, (res) => {
      if (els.pairSubmitBtn) els.pairSubmitBtn.disabled = false;
      if (res?.ok) {
        if (els.pairCodeInput) els.pairCodeInput.value = "";
        if (res.token && els.tokenInput) els.tokenInput.value = res.token;
        if (els.pairStatus) {
          els.pairStatus.textContent = "Paired! Connecting…";
          els.pairStatus.className = "pair-status ok";
        }
        if (res.state) render(res.state);
      } else if (els.pairStatus) {
        els.pairStatus.textContent = res?.error || "Pairing failed.";
        els.pairStatus.className = "pair-status err";
      }
    });
  });
}

els.domainForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const raw = els.domainInput.value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "");
  if (!raw || !currentState) return;
  const list = Array.from(new Set([...(currentState.blockedDomains || []), raw]));
  els.domainInput.value = "";
  updateSettings({ blockedDomains: list });
});

els.clearLogBtn.addEventListener("click", () => {
  sendRuntimeMessage({ type: "ag_clear_log" }, (res) => {
    if (res?.state) render(res.state);
  });
});

els.saveConnBtn.addEventListener("click", () => {
  const wsUrl = els.wsUrlInput.value.trim();
  const token = els.tokenInput.value.trim();
  if (!wsUrl || !token) return;
  updateSettings({ wsUrl, token });
});

els.toggleTokenBtn.addEventListener("click", () => {
  const isPass = els.tokenInput.type === "password";
  els.tokenInput.type = isPass ? "text" : "password";
  els.toggleTokenBtn.textContent = isPass ? "Hide Token" : "Show Token";
});

// Hide "Side Panel" button when already running in a tall side panel
if (window.innerHeight > 650) {
  els.openSidePanelBtn.classList.add("hidden");
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === "ag_state" && msg.state) {
    render(msg.state);
  }
});

sendRuntimeMessage({ type: "ag_get_state" }, (res) => {
  if (res?.ok) {
    if (res.token) els.tokenInput.value = res.token;
    render(res.state);
  }
});
