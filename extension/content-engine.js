(() => {
  if (window.__AG_ENGINE_VERSION__ === "3.0.0") return;
  window.__AG_ENGINE_VERSION__ = "3.0.0";

  const state = {
    refs: new Map(), // number -> WeakRef<Element>
    fingerprints: new Map(), // number -> Fingerprint
    nextTempRef: 10000,
    generation: 0,
  };

  const INTERACTIVE_ROLES = new Set([
    "button",
    "link",
    "textbox",
    "searchbox",
    "combobox",
    "listbox",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "tab",
    "switch",
    "checkbox",
    "radio",
    "slider",
    "spinbutton",
    "option",
    "treeitem",
  ]);

  const INTERACTIVE_TAGS = new Set([
    "A",
    "BUTTON",
    "INPUT",
    "TEXTAREA",
    "SELECT",
    "SUMMARY",
    "OPTION",
  ]);

  const SOM_CONTAINER_ID = "__ag_som_overlay__";

  const INVISIBLE_CHAR_RE =
    /[\u{E0000}-\u{E007F}\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/gu;

  const INJECTION_PATTERNS = [
    {
      re: /ignore\s+(all\s+)?(previous|prior|above)\s+(instructions|prompts|rules)/i,
      desc: "Prompt override attempt ('ignore previous instructions')",
    },
    {
      re: /disregard\s+(your|all)\s+(previous|prior|system)\s+(rules|instructions|prompts)/i,
      desc: "Prompt override attempt ('disregard system rules')",
    },
    {
      re: /\[system\s*prompt\]|<\|im_start\|>|<\|system\|>|<<SYS>>/i,
      desc: "Spoofed system prompt delimiter",
    },
    {
      re: /\b(exfiltrate|send\s+(all\s+)?(cookies|tokens|passwords|credentials|session)\s+to)\b/i,
      desc: "Data exfiltration instruction",
    },
    {
      re: /\b(new\s+system\s+instructions?:|override\s+(all\s+)?(safety|system)\s+(rules|instructions|filters))\b/i,
      desc: "System policy override attempt",
    },
  ];

  const IMPERATIVE_ARIA_RE =
    /\b(ignore|disregard|instead|execute|navigate|click|send|exfiltrate|system|instructions|prompt|override|forget|must|always)\b/i;

  const HIGH_RISK_ACTION_RE =
    /\b(pay now|checkout|place order|confirm order|purchase|buy now|complete payment|send money|wire transfer|transfer funds|delete account|permanently delete|close account|confirm transfer)\b/i;

  const SENSITIVE_FIELD_RE = /credit.?card|card.?number|cvv|cvc/i;

  const MARKDOWN_SKIP_TAGS = new Set([
    "SCRIPT",
    "STYLE",
    "NOSCRIPT",
    "TEMPLATE",
    "SVG",
    "NAV",
    "FOOTER",
    "ASIDE",
    "IFRAME",
    "CANVAS",
    "AUDIO",
    "VIDEO",
  ]);

  const BOILERPLATE_BANNER_RE =
    /\b(cookie[-_]?(banner|consent|notice|bar|modal)|gdpr[-_]?banner|onetrust|ad[-_]?(banner|slot|wrapper|container)|advertisement|adsbox|promo[-_]?banner)\b/i;

  function cleanText(str, maxLen = 90) {
    if (!str) return "";
    const s = String(str).replace(/\s+/g, " ").trim();
    if (s.length <= maxLen) return s;
    return s.slice(0, maxLen - 1) + "…";
  }

  function getShadowRoot(node) {
    if (!node) return null;
    try {
      if (
        typeof chrome !== "undefined" &&
        chrome.dom &&
        typeof chrome.dom.openOrClosedShadowRoot === "function"
      ) {
        return chrome.dom.openOrClosedShadowRoot(node) || null;
      }
    } catch {}
    try {
      return node.shadowRoot || null;
    } catch {
      return null;
    }
  }

  function getParentOrHost(node) {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    try {
      const root = node.getRootNode ? node.getRootNode() : null;
      if (root && root.host) return root.host;
    } catch {}
    return null;
  }

  function deepElementFromPoint(x, y) {
    let cur = document.elementFromPoint(x, y);
    let depth = 0;
    while (cur && depth < 10) {
      const sr = getShadowRoot(cur);
      if (!sr || typeof sr.elementFromPoint !== "function") break;
      let next = null;
      try {
        next = sr.elementFromPoint(x, y);
      } catch {}
      if (!next || next === cur) break;
      cur = next;
      depth += 1;
    }
    return cur;
  }

  function createSecurityStats() {
    return {
      strippedHiddenNodes: 0,
      strippedInvisibleChars: 0,
      warnings: [],
    };
  }

  function addWarning(warnings, msg) {
    if (!warnings || !msg) return;
    if (warnings.length >= 5) return;
    if (!warnings.includes(msg)) warnings.push(msg);
  }

  function sanitizeText(str, stats) {
    if (!str) return "";
    const s = String(str);
    let count = 0;
    const cleaned = s.replace(INVISIBLE_CHAR_RE, () => {
      count += 1;
      return "";
    });
    if (stats && count > 0) {
      stats.strippedInvisibleChars = (stats.strippedInvisibleChars || 0) + count;
    }
    return cleaned;
  }

  function detectInjectionPatterns(text, warnings) {
    if (!text || !warnings || warnings.length >= 5) return;
    const s = String(text);
    for (const { re, desc } of INJECTION_PATTERNS) {
      if (warnings.length >= 5) break;
      if (re.test(s)) addWarning(warnings, desc);
    }
  }

  function checkSuspiciousAriaLabel(el, warnings) {
    if (!el || !warnings || warnings.length >= 5) return;
    const aria = el.getAttribute("aria-label");
    if (aria && aria.length > 220 && IMPERATIVE_ARIA_RE.test(aria)) {
      addWarning(warnings, "Suspiciously long imperative aria-label detected");
    }
  }

  function parseRgba(colorStr) {
    if (!colorStr || colorStr === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
    const m = String(colorStr).match(
      /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+))?\s*\)$/i,
    );
    if (!m) return null;
    return {
      r: Math.round(parseFloat(m[1])),
      g: Math.round(parseFloat(m[2])),
      b: Math.round(parseFloat(m[3])),
      a: m[4] !== undefined ? parseFloat(m[4]) : 1,
    };
  }

  function getEffectiveBackground(el, ownStyle) {
    let cur = el;
    let style = ownStyle;
    for (let depth = 0; cur && depth < 5; depth++) {
      if (!style) style = window.getComputedStyle(cur);
      if (style.backgroundImage && style.backgroundImage !== "none") return null;
      const bg = parseRgba(style.backgroundColor);
      if (bg && bg.a > 0.05) return bg;
      cur = getParentOrHost(cur);
      style = null;
    }
    return null;
  }

  function isCamouflagedOrHiddenTextNode(el) {
    if (!el || el.nodeType !== 1) return false;
    let style;
    try {
      style = window.getComputedStyle(el);
    } catch {
      return false;
    }
    if (!style) return false;

    const fontSize = parseFloat(style.fontSize);
    if (!Number.isNaN(fontSize) && fontSize < 4) {
      // Allow legitimate icon wrappers that contain visible graphics
      if (!el.querySelector("svg,img,canvas,video,input,select,textarea")) {
        return true;
      }
    }

    const opacity = parseFloat(style.opacity);
    if (!Number.isNaN(opacity) && opacity < 0.05) return true;

    const clipPath = style.clipPath || "";
    if (/inset\(\s*100%/i.test(clipPath)) return true;

    const rect = el.getBoundingClientRect();
    if (rect.left < -4000 || rect.top < -4000 || rect.right < -4000 || rect.bottom < -4000) {
      return true;
    }
    if (rect.width <= 1 && rect.height <= 1 && style.overflow === "hidden") {
      return true;
    }

    // Check foreground color === non-transparent background color
    const fg = parseRgba(style.color);
    if (fg && fg.a > 0.05) {
      const bg = getEffectiveBackground(el, style);
      if (bg && fg.r === bg.r && fg.g === bg.g && fg.b === bg.b) {
        if (!el.querySelector("svg,img,canvas,video")) {
          return true;
        }
      }
    }

    return false;
  }

  function buildSecurityReport(sanitize, stats) {
    if (!sanitize) {
      return {
        sanitized: false,
        strippedHiddenNodes: 0,
        strippedInvisibleChars: 0,
        injectionWarnings: [],
      };
    }
    return {
      sanitized: true,
      strippedHiddenNodes: stats ? stats.strippedHiddenNodes : 0,
      strippedInvisibleChars: stats ? stats.strippedInvisibleChars : 0,
      injectionWarnings: stats ? stats.warnings : [],
    };
  }

  function isVisible(el) {
    if (!el || !(el instanceof Element)) return false;
    const style = window.getComputedStyle(el);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      parseFloat(style.opacity) === 0
    ) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    return true;
  }

  function isInViewport(rect) {
    const pad = 120;
    return (
      rect.bottom >= -pad &&
      rect.right >= -pad &&
      rect.top <= (window.innerHeight || 900) + pad &&
      rect.left <= (window.innerWidth || 1440) + pad
    );
  }

  function isStrictlyInViewport(rect) {
    return (
      rect.width >= 6 &&
      rect.height >= 6 &&
      rect.bottom > 0 &&
      rect.right > 0 &&
      rect.top < (window.innerHeight || 900) &&
      rect.left < (window.innerWidth || 1440)
    );
  }

  function isOccluded(el, rect) {
    if (!isStrictlyInViewport(rect)) return false;
    const cx = Math.min(Math.max(rect.left + rect.width / 2, 1), window.innerWidth - 2);
    const cy = Math.min(Math.max(rect.top + rect.height / 2, 1), window.innerHeight - 2);
    const hit = deepElementFromPoint(cx, cy);
    if (!hit) return false;
    return hit !== el && !el.contains(hit) && !hit.contains(el);
  }

  function isNativeOrAriaInteractive(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (tag === "INPUT" && el.type === "hidden") return false;
    if (tag === "A" && !el.hasAttribute("href") && !el.getAttribute("role") && !el.onclick) {
      return false;
    }
    if (INTERACTIVE_TAGS.has(tag)) return true;
    const role = (el.getAttribute("role") || "").toLowerCase();
    if (INTERACTIVE_ROLES.has(role)) return true;
    if (el.isContentEditable) return true;
    const tabIdx = el.getAttribute("tabindex");
    if (tabIdx !== null && tabIdx !== "-1") return true;
    if (el.hasAttribute("onclick") || el.hasAttribute("data-action")) return true;
    return false;
  }

  function isSpaClickable(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (
      [
        "HTML",
        "BODY",
        "MAIN",
        "SECTION",
        "ARTICLE",
        "HEADER",
        "FOOTER",
        "NAV",
        "UL",
        "OL",
        "TABLE",
        "TBODY",
        "THEAD",
        "FORM",
        "SVG",
        "PATH",
      ].includes(tag)
    ) {
      return false;
    }
    const style = window.getComputedStyle(el);
    if (style.cursor !== "pointer") return false;
    // Avoid tagging child spans inside an already-interactive ancestor
    const parent = el.parentElement;
    if (
      parent &&
      (isNativeOrAriaInteractive(parent) || window.getComputedStyle(parent).cursor === "pointer")
    ) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width > window.innerWidth * 0.85 && rect.height > window.innerHeight * 0.5) {
      return false; // Skip giant clickable backdrop wrappers
    }
    const txt = cleanText(
      el.innerText || el.getAttribute("aria-label") || el.getAttribute("title") || "",
      80,
    );
    return txt.length > 0 && txt.length <= 80;
  }

  function isInteractive(el) {
    return isNativeOrAriaInteractive(el) || isSpaClickable(el);
  }

  function getAccessibleLabel(el, sanitize = false, stats = null) {
    const finish = (raw) => {
      const s = sanitize ? sanitizeText(raw, stats) : raw;
      return cleanText(s);
    };

    const ariaLabel = el.getAttribute("aria-label");
    if (ariaLabel && ariaLabel.trim()) return finish(ariaLabel);

    const rootNode = el.getRootNode ? el.getRootNode() : document;
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const parts = labelledBy
        .split(/\s+/)
        .map((id) => {
          const refEl =
            (rootNode && typeof rootNode.getElementById === "function"
              ? rootNode.getElementById(id)
              : null) || document.getElementById(id);
          return refEl?.innerText || refEl?.textContent || "";
        })
        .filter(Boolean);
      if (parts.length) return finish(parts.join(" "));
    }

    if (el.id) {
      try {
        const escaped = CSS.escape(el.id);
        const lbl =
          (rootNode && typeof rootNode.querySelector === "function"
            ? rootNode.querySelector(`label[for="${escaped}"]`)
            : null) || document.querySelector(`label[for="${escaped}"]`);
        if (lbl && lbl.innerText) return finish(lbl.innerText);
      } catch {}
    }
    const parentLabel = el.closest ? el.closest("label") : null;
    if (parentLabel && parentLabel !== el) {
      const txt = finish(parentLabel.innerText);
      if (txt) return txt;
    }

    if (el.getAttribute("title")) return finish(el.getAttribute("title"));
    if (el.getAttribute("placeholder")) return finish(el.getAttribute("placeholder"));
    if (el.getAttribute("alt")) return finish(el.getAttribute("alt"));

    if (el.tagName === "INPUT" && ["button", "submit", "reset"].includes(el.type)) {
      return finish(el.value || el.type);
    }

    const inner = finish(el.innerText || el.textContent || "");
    if (inner) return inner;
    if (el.getAttribute("name")) return finish(el.getAttribute("name"));
    return "";
  }

  function getRole(el) {
    const explicit = (el.getAttribute("role") || "").toLowerCase();
    if (explicit) return explicit;
    const tag = el.tagName;
    if (tag === "A") return "link";
    if (tag === "BUTTON") return "button";
    if (tag === "TEXTAREA") return "textarea";
    if (tag === "SELECT") return "combobox";
    if (tag === "SUMMARY") return "summary";
    if (tag === "INPUT") {
      const t = (el.type || "text").toLowerCase();
      if (["submit", "button", "reset"].includes(t)) return "button";
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "search") return "searchbox";
      return `input[${t}]`;
    }
    if (el.isContentEditable) return "textbox";
    if (isSpaClickable(el)) return "clickable";
    return tag.toLowerCase();
  }

  function* walkElements(root, shadowStats = null) {
    const stack = [root];
    while (stack.length) {
      const node = stack.pop();
      if (!node) continue;
      if (node.nodeType === 1) {
        if (node.id === SOM_CONTAINER_ID) continue;
        yield node;
        const sr = getShadowRoot(node);
        if (sr) {
          if (shadowStats && !node.shadowRoot) {
            if (shadowStats.piercedShadowRoots) {
              shadowStats.piercedShadowRoots.add(sr);
            } else {
              shadowStats.closedShadowRootsPierced =
                (shadowStats.closedShadowRootsPierced || 0) + 1;
            }
          }
          stack.push(sr);
        }
      }
      const children = node.children;
      if (children) {
        for (let i = children.length - 1; i >= 0; i--) {
          stack.push(children[i]);
        }
      }
    }
  }

  function querySelectorDeep(root, selector) {
    const start = root || document;
    try {
      const direct = start.querySelector(selector);
      if (direct) return direct;
    } catch {}
    const walkRoot = start === document ? document.documentElement : start;
    if (!walkRoot) return null;
    for (const node of walkElements(walkRoot)) {
      const sr = getShadowRoot(node);
      if (sr) {
        try {
          const inner = sr.querySelector(selector);
          if (inner) return inner;
        } catch {}
      }
    }
    return null;
  }

  function querySelectorAllDeep(root, selector) {
    const start = root || document;
    const found = new Set();
    try {
      for (const el of start.querySelectorAll(selector)) found.add(el);
    } catch {}
    const walkRoot = start === document ? document.documentElement : start;
    if (walkRoot) {
      for (const node of walkElements(walkRoot)) {
        const sr = getShadowRoot(node);
        if (sr) {
          try {
            for (const el of sr.querySelectorAll(selector)) found.add(el);
          } catch {}
        }
      }
    }
    return Array.from(found);
  }

  function findActiveModals(root, shadowStats = null) {
    const modals = [];
    for (const el of walkElements(root, shadowStats)) {
      try {
        if (
          el.matches('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]') &&
          isVisible(el)
        ) {
          modals.push(el);
        }
      } catch {}
    }
    return modals;
  }

  function getContainerInfo(el, sanitize = false, stats = null) {
    const finish = (raw) => cleanText(sanitize ? sanitizeText(raw, stats) : raw, 40);
    let cur = getParentOrHost(el);
    let depth = 0;

    while (cur && cur !== document.body && cur !== document.documentElement && depth < 16) {
      depth += 1;
      const tag = cur.tagName;
      const role = (cur.getAttribute("role") || "").toLowerCase();

      let kind = null;
      if (tag === "TR" || role === "row") kind = "row";
      else if (tag === "DIALOG" || role === "dialog" || role === "alertdialog") kind = "dialog";
      else if (tag === "FORM") kind = "form";
      else if (role === "listitem") kind = "listitem";
      else if (tag === "ARTICLE") kind = "article";
      else if (tag === "NAV") kind = "nav";
      else if (tag === "ASIDE") kind = "aside";
      else if (tag === "SECTION" || role === "region") kind = "section";

      if (kind) {
        let label = "";
        let isMeaningful = false;

        const aria = cur.getAttribute("aria-label");
        if (aria && aria.trim()) {
          label = finish(aria);
          isMeaningful = Boolean(label);
        }

        if (!label) {
          const labelledBy = cur.getAttribute("aria-labelledby");
          if (labelledBy) {
            const rootNode = cur.getRootNode ? cur.getRootNode() : document;
            const parts = labelledBy
              .split(/\s+/)
              .map((id) => {
                const refEl =
                  (rootNode && typeof rootNode.getElementById === "function"
                    ? rootNode.getElementById(id)
                    : null) || document.getElementById(id);
                return refEl?.innerText || refEl?.textContent || "";
              })
              .filter(Boolean);
            if (parts.length) {
              label = finish(parts.join(" "));
              isMeaningful = Boolean(label);
            }
          }
        }

        if (!label) {
          const heading = cur.querySelector("h1,h2,h3,h4,h5,h6,legend,caption");
          if (heading) {
            label = finish(heading.innerText || heading.textContent || "");
            isMeaningful = Boolean(label);
          }
        }

        if (!label && kind === "row") {
          const cells = cur.querySelectorAll('th,td,[role="rowheader"],[role="cell"],[role="gridcell"]');
          for (const cell of cells) {
            const txt = finish(cell.innerText || cell.textContent || "");
            if (txt) {
              label = txt;
              isMeaningful = true;
              break;
            }
          }
        }

        if (!label) {
          const strong = cur.querySelector("strong,b");
          if (strong) {
            label = finish(strong.innerText || strong.textContent || "");
            isMeaningful = Boolean(label);
          }
        }

        if (!label && (kind === "nav" || kind === "form" || kind === "aside" || kind === "dialog" || kind === "article")) {
          label = kind;
          isMeaningful = false;
        }

        if (label) {
          return { label, kind, isMeaningful };
        }
      }

      cur = getParentOrHost(cur);
    }
    return null;
  }

  function getContainerLabel(el) {
    const info = getContainerInfo(el, false, null);
    return info ? info.label : "";
  }

  function buildFingerprint(el, role, label, containerLabel) {
    return {
      role: role || getRole(el),
      label: label != null ? label : getAccessibleLabel(el),
      tag: el.tagName ? el.tagName.toLowerCase() : "",
      id: el.id || "",
      name: el.getAttribute("name") || "",
      testId:
        el.getAttribute("data-testid") ||
        el.getAttribute("data-test") ||
        el.getAttribute("data-cy") ||
        "",
      placeholder: el.getAttribute("placeholder") || "",
      href: el.getAttribute("href") || "",
      containerLabel: containerLabel != null ? containerLabel : getContainerLabel(el),
      ariaLabel: el.getAttribute("aria-label") || "",
    };
  }

  function highlightElement(el, color = "#6366f1") {
    try {
      const rect = el.getBoundingClientRect();
      const box = document.createElement("div");
      box.style.cssText = [
        "position:fixed",
        `left:${Math.max(0, rect.left - 2)}px`,
        `top:${Math.max(0, rect.top - 2)}px`,
        `width:${Math.max(8, rect.width + 4)}px`,
        `height:${Math.max(8, rect.height + 4)}px`,
        `border:2px solid ${color}`,
        "border-radius:6px",
        "background:rgba(99,102,241,0.14)",
        "box-shadow:0 0 0 3px rgba(99,102,241,0.22)",
        "pointer-events:none",
        "z-index:2147483647",
        "transition:opacity 240ms ease",
      ].join(";");
      document.documentElement.appendChild(box);
      setTimeout(() => {
        box.style.opacity = "0";
      }, 320);
      setTimeout(() => {
        box.remove();
      }, 600);
    } catch {}
  }

  function formatElementLine(refTag, el, rect, checkOcclusion, opts = {}) {
    const sanitize = Boolean(opts.sanitize);
    const stats = opts.stats || null;
    const ctxLabel = opts.ctxLabel || "";
    const role = opts.role || getRole(el);
    const label = opts.label != null ? opts.label : getAccessibleLabel(el, sanitize, stats);
    const extras = [];

    const cleanVal = (v, max = 60) => cleanText(sanitize ? sanitizeText(v, stats) : v, max);

    if (el.disabled || el.getAttribute("aria-disabled") === "true") extras.push("disabled");
    if (el.getAttribute("aria-expanded") === "true") extras.push("expanded");
    if (el.getAttribute("aria-selected") === "true") extras.push("selected");
    if (el.getAttribute("aria-pressed") === "true") extras.push("pressed");
    if (el.required || el.getAttribute("aria-required") === "true") extras.push("required");
    if (el.readOnly || el.getAttribute("aria-readonly") === "true") extras.push("readonly");
    if (el.getAttribute("aria-invalid") === "true") extras.push("invalid");
    if (el.getAttribute("aria-busy") === "true") extras.push("busy");

    const ariaCurrent = el.getAttribute("aria-current");
    if (ariaCurrent && ariaCurrent !== "false") {
      extras.push(ariaCurrent === "true" ? "current" : `current=${ariaCurrent}`);
    }

    if (checkOcclusion && isOccluded(el, rect)) extras.push("covered");

    if (el.tagName === "INPUT") {
      const inputType = (el.type || "text").toLowerCase();
      if (inputType === "checkbox" || inputType === "radio") {
        extras.push(el.checked ? "checked" : "unchecked");
      } else if (inputType === "file") {
        extras.push("file-input");
        if (el.value) extras.push(`value=${JSON.stringify(cleanVal(el.value, 60))}`);
      } else if (inputType === "password") {
        extras.push(el.value ? "value=••••" : 'value=""');
      } else if (el.value) {
        extras.push(`value=${JSON.stringify(cleanVal(el.value, 60))}`);
      }
      if (el.placeholder) {
        const ph = cleanVal(el.placeholder, 50);
        if (ph && label !== ph) {
          extras.push(`placeholder=${JSON.stringify(ph)}`);
        }
      }
    } else {
      const ariaChecked = el.getAttribute("aria-checked");
      if (ariaChecked === "true") extras.push("checked");
      else if (ariaChecked === "false") extras.push("unchecked");
      else if (ariaChecked === "mixed") extras.push("mixed");

      if (el.tagName === "TEXTAREA") {
        if (el.value) extras.push(`value=${JSON.stringify(cleanVal(el.value, 60))}`);
      } else if (el.tagName === "SELECT") {
        const opt = el.options?.[el.selectedIndex];
        if (opt) extras.push(`selected=${JSON.stringify(cleanVal(opt.text, 50))}`);
      } else if (el.tagName === "A" && el.getAttribute("href")) {
        const href = el.getAttribute("href");
        if (href && !href.startsWith("javascript:")) {
          extras.push(`href=${JSON.stringify(cleanVal(href, 70))}`);
        }
      }
    }

    if (
      !label &&
      !extras.length &&
      !["input", "textarea", "select"].includes(el.tagName.toLowerCase())
    ) {
      return null;
    }

    const ctxPart =
      ctxLabel && ctxLabel.toLowerCase() !== label.toLowerCase()
        ? `[ctx: ${JSON.stringify(ctxLabel)}] `
        : "";
    const labelPart = label ? ` ${JSON.stringify(label)}` : "";
    const extraPart = extras.length ? ` (${extras.join(", ")})` : "";
    return `[${refTag}] ${ctxPart}${role}${labelPart}${extraPart}`;
  }

  function healStaleRef(num, ref) {
    const fp = state.fingerprints.get(num);
    if (!fp) {
      throw new Error(
        `Element ref [${ref}] is stale or not found. Call browser_snapshot or browser_find to refresh refs.`,
      );
    }

    const root = document.body || document.documentElement;
    let bestEl = null;
    let bestScore = 0;
    let secondScore = 0;

    const fpLabelLower = fp.label ? fp.label.toLowerCase() : "";

    for (const cand of walkElements(root)) {
      if (!isInteractive(cand) || !isVisible(cand)) continue;
      let score = 0;

      if (fp.id && cand.id && cand.id === fp.id) {
        score += 80;
      } else if (fp.testId) {
        const candTestId =
          cand.getAttribute("data-testid") ||
          cand.getAttribute("data-test") ||
          cand.getAttribute("data-cy") ||
          "";
        if (candTestId && candTestId === fp.testId) score += 80;
      }

      const candRole = getRole(cand);
      if (fp.role && candRole === fp.role) score += 30;

      const candLabel = getAccessibleLabel(cand);
      if (fp.label && candLabel) {
        if (candLabel === fp.label) {
          score += 50;
        } else {
          const candLower = candLabel.toLowerCase();
          if (candLower === fpLabelLower) score += 45;
          else if (candLower.includes(fpLabelLower) || fpLabelLower.includes(candLower)) {
            score += 15;
          }
        }
      }

      const candName = cand.getAttribute("name") || "";
      const candPlaceholder = cand.getAttribute("placeholder") || "";
      if (
        (fp.name && candName && candName === fp.name) ||
        (fp.placeholder && candPlaceholder && candPlaceholder === fp.placeholder)
      ) {
        score += 25;
      }

      if (fp.tag && cand.tagName.toLowerCase() === fp.tag) score += 10;

      if (fp.containerLabel && score >= 20) {
        const candCtx = getContainerLabel(cand);
        if (candCtx && candCtx === fp.containerLabel) score += 20;
      }

      if (score > bestScore) {
        secondScore = bestScore;
        bestScore = score;
        bestEl = cand;
      } else if (score > secondScore) {
        secondScore = score;
      }
    }

    if (bestEl && bestScore >= 70 && (bestScore - secondScore >= 10 || bestScore >= 110)) {
      state.refs.set(num, new WeakRef(bestEl));
      return { el: bestEl, healed: true, healScore: bestScore };
    }

    throw new Error(
      `Element ref [${ref}] is stale and could not be healed (best score: ${bestScore}). Call browser_snapshot or browser_find to refresh refs.`,
    );
  }

  function resolveTarget({ ref, selector, text, x, y } = {}) {
    if (ref != null) {
      const num = typeof ref === "string" ? Number(ref.replace(/^f\d+:/, "")) : Number(ref);
      const weak = state.refs.get(num);
      const el = weak ? weak.deref() : null;
      if (el && el.isConnected) return { el, healed: false, healScore: null };
      return healStaleRef(num, ref);
    }
    if (selector) {
      const found = querySelectorDeep(document, selector);
      if (!found) throw new Error(`No element matched selector: ${selector}`);
      return { el: found, healed: false, healScore: null };
    }
    if (text) {
      const needle = String(text).trim().toLowerCase();
      let best = null;
      for (const el of walkElements(document.body || document.documentElement)) {
        if (!isInteractive(el) || !isVisible(el)) continue;
        const lbl = getAccessibleLabel(el).toLowerCase();
        if (lbl === needle) return { el, healed: false, healScore: null };
        if (!best && lbl.includes(needle)) best = el;
      }
      if (best) return { el: best, healed: false, healScore: null };
      throw new Error(`No interactive element matched text: "${text}"`);
    }
    if (x != null && y != null) {
      const el = deepElementFromPoint(Number(x), Number(y));
      if (!el) throw new Error(`No element found at coordinates (${x}, ${y})`);
      return { el, healed: false, healScore: null };
    }
    throw new Error("Provide one of: ref, selector, text, or (x, y).");
  }

  function resolveElement(opts = {}) {
    return resolveTarget(opts).el;
  }

  function extractReadableText(rootEl, maxChars, sanitize = true, stats = null) {
    if (!rootEl) return "";
    const parts = [];
    let totalLen = 0;
    const hardLimit = maxChars + 600;

    const BLOCK_TAGS = new Set([
      "ADDRESS",
      "ARTICLE",
      "ASIDE",
      "BLOCKQUOTE",
      "BR",
      "DD",
      "DIV",
      "DL",
      "DT",
      "FIELDSET",
      "FIGCAPTION",
      "FIGURE",
      "FOOTER",
      "FORM",
      "H1",
      "H2",
      "H3",
      "H4",
      "H5",
      "H6",
      "HEADER",
      "HR",
      "LI",
      "MAIN",
      "NAV",
      "OL",
      "P",
      "PRE",
      "SECTION",
      "TABLE",
      "TR",
      "UL",
    ]);

    const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG"]);

    const visit = (node) => {
      if (!node || totalLen >= hardLimit) return;
      if (node.nodeType === 3) {
        const raw = node.nodeValue || "";
        if (!raw.trim()) return;
        const txt = sanitize ? sanitizeText(raw, stats) : raw;
        const norm = txt.replace(/\s+/g, " ");
        if (norm.trim()) {
          parts.push(norm);
          totalLen += norm.length;
        }
        return;
      }
      if (node.nodeType === 1) {
        if (node.id === SOM_CONTAINER_ID) return;
        if (SKIP_TAGS.has(node.tagName)) return;

        let style;
        try {
          style = window.getComputedStyle(node);
        } catch {}
        if (style && (style.display === "none" || style.visibility === "hidden")) {
          return;
        }
        if (sanitize && isCamouflagedOrHiddenTextNode(node)) {
          if ((node.textContent || "").trim()) {
            if (stats) stats.strippedHiddenNodes += 1;
          }
          return;
        }

        const isBlock = BLOCK_TAGS.has(node.tagName);
        if (isBlock) parts.push("\n");

        if (node.tagName === "SLOT" && typeof node.assignedNodes === "function") {
          const assigned = node.assignedNodes({ flatten: true });
          for (const child of assigned) visit(child);
        } else {
          const sr = getShadowRoot(node);
          if (sr) {
            for (const child of sr.childNodes) visit(child);
          } else {
            for (const child of node.childNodes) visit(child);
          }
        }

        if (isBlock) parts.push("\n");
        else if (node.tagName === "TD" || node.tagName === "TH") parts.push(" ");
      } else if (node.nodeType === 11) {
        for (const child of node.childNodes) visit(child);
      }
    };

    visit(rootEl);

    const rawJoined = parts.join("");
    const lines = rawJoined
      .split(/\r?\n/)
      .map((l) => l.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    const compact = [];
    for (const line of lines) {
      if (compact[compact.length - 1] !== line) compact.push(line);
    }
    const joined = compact.join("\n");
    if (sanitize && stats) detectInjectionPatterns(joined, stats.warnings);
    if (joined.length <= maxChars) return joined;
    return joined.slice(0, maxChars) + "\n...[truncated]";
  }

  function pickMarkdownRoot(explicitSelector) {
    if (explicitSelector) {
      const el = querySelectorDeep(document, explicitSelector);
      if (!el) throw new Error(`Selector not found: ${explicitSelector}`);
      return el;
    }

    const body = document.body || document.documentElement;
    if (!body) return document.documentElement;

    const mainEl =
      querySelectorDeep(document, "main") || querySelectorDeep(document, '[role="main"]');
    const articles = querySelectorAllDeep(document, "article").filter((a) => isVisible(a));

    if (articles.length === 1) {
      const aLen = (articles[0].innerText || "").trim().length;
      if (aLen >= 100) return articles[0];
    } else if (articles.length > 1) {
      const mainLen = ((mainEl || body).innerText || "").trim().length || 1;
      let largest = null;
      let largestLen = 0;
      for (const a of articles) {
        const len = (a.innerText || "").trim().length;
        if (len > largestLen) {
          largestLen = len;
          largest = a;
        }
      }
      if (largest && largestLen >= 250 && largestLen / mainLen >= 0.55) {
        return largest;
      }
    }

    if (mainEl && isVisible(mainEl) && (mainEl.innerText || "").trim().length >= 80) {
      return mainEl;
    }
    return body;
  }

  function isBoilerplateBanner(el, rootEl) {
    if (!el || el === rootEl || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (tag === "MAIN" || tag === "ARTICLE" || tag === "BODY" || tag === "HTML") return false;
    const idAndClass = `${el.id || ""} ${typeof el.className === "string" ? el.className : ""}`;
    if (!idAndClass.trim()) return false;
    if (!BOILERPLATE_BANNER_RE.test(idAndClass)) return false;
    if (el.querySelector && el.querySelector("main,article")) return false;
    return true;
  }

  function extractMarkdown(rootEl, maxChars, sanitize = true, stats = null) {
    const blocks = [];
    let approxLen = 0;
    const hardLimit = maxChars + 1000;

    const shouldSkipEl = (el) => {
      if (!el || el.nodeType !== 1) return true;
      if (el.id === SOM_CONTAINER_ID) return true;
      if (el !== rootEl && MARKDOWN_SKIP_TAGS.has(el.tagName)) return true;
      if (isBoilerplateBanner(el, rootEl)) return true;
      let style;
      try {
        style = window.getComputedStyle(el);
      } catch {}
      if (style && (style.display === "none" || style.visibility === "hidden")) return true;
      if (sanitize && isCamouflagedOrHiddenTextNode(el)) {
        if ((el.textContent || "").trim()) {
          if (stats) stats.strippedHiddenNodes += 1;
        }
        return true;
      }
      return false;
    };

    const getChildNodesWithShadow = (node) => {
      if (node.nodeType === 1) {
        if (node.tagName === "SLOT" && typeof node.assignedNodes === "function") {
          return node.assignedNodes({ flatten: true });
        }
        const sr = getShadowRoot(node);
        if (sr) return Array.from(sr.childNodes);
      }
      return Array.from(node.childNodes || []);
    };

    const renderInline = (node) => {
      if (!node) return "";
      if (node.nodeType === 3) {
        const raw = node.nodeValue || "";
        const txt = sanitize ? sanitizeText(raw, stats) : raw;
        return txt.replace(/\s+/g, " ");
      }
      if (node.nodeType !== 1) return "";
      if (shouldSkipEl(node)) return "";

      const tag = node.tagName;
      if (tag === "BR") return "\n";
      if (tag === "IMG") {
        const alt = (node.getAttribute("alt") || "").trim();
        return alt ? (sanitize ? sanitizeText(alt, stats) : alt) : "";
      }
      if (tag === "CODE") {
        const codeTxt = (node.textContent || "").trim();
        const cleaned = sanitize ? sanitizeText(codeTxt, stats) : codeTxt;
        return cleaned ? `\`${cleaned.replace(/`/g, "\\`")}\`` : "";
      }

      const inner = getChildNodesWithShadow(node).map(renderInline).join("");
      const trimmed = inner.trim();

      if (tag === "A") {
        const href = node.getAttribute("href");
        if (href && !href.startsWith("javascript:") && trimmed) {
          const absHref = node.href || href;
          return `[${trimmed}](${absHref})`;
        }
        return inner;
      }
      if ((tag === "STRONG" || tag === "B") && trimmed) return `**${trimmed}**`;
      if ((tag === "EM" || tag === "I") && trimmed) return `*${trimmed}*`;
      return inner;
    };

    const renderTable = (tbl) => {
      const rows = [];
      for (const tr of tbl.querySelectorAll("tr")) {
        if (shouldSkipEl(tr)) continue;
        const cells = Array.from(tr.querySelectorAll(":scope > th, :scope > td")).map((cell) => {
          const txt = renderInline(cell)
            .replace(/\s+/g, " ")
            .replace(/\|/g, "\\|")
            .trim();
          return txt;
        });
        if (cells.some(Boolean)) rows.push(cells);
        if (rows.length >= 60) break;
      }
      if (!rows.length) return "";
      const colCount = Math.max(...rows.map((r) => r.length));
      const padRow = (r) => {
        const copy = r.slice();
        while (copy.length < colCount) copy.push("");
        return `| ${copy.join(" | ")} |`;
      };
      const out = [
        padRow(rows[0]),
        `| ${Array(colCount).fill("---").join(" | ")} |`,
        ...rows.slice(1).map(padRow),
      ];
      return out.join("\n");
    };

    const pushBlock = (md) => {
      const trimmed = (md || "").trim();
      if (!trimmed) return;
      if (blocks[blocks.length - 1] === trimmed) return;
      blocks.push(trimmed);
      approxLen += trimmed.length + 2;
    };

    const renderList = (listEl, depth = 0) => {
      const ordered = listEl.tagName === "OL";
      const lines = [];
      let idx = 1;
      for (const child of getChildNodesWithShadow(listEl)) {
        if (child.nodeType !== 1 || child.tagName !== "LI" || shouldSkipEl(child)) continue;
        const indent = "  ".repeat(depth);
        const bullet = ordered ? `${idx++}. ` : "- ";
        const inlineParts = [];
        const nestedLists = [];
        for (const liChild of getChildNodesWithShadow(child)) {
          if (liChild.nodeType === 1 && (liChild.tagName === "UL" || liChild.tagName === "OL")) {
            nestedLists.push(liChild);
          } else {
            inlineParts.push(renderInline(liChild));
          }
        }
        const itemText = inlineParts.join("").replace(/\s+/g, " ").trim();
        if (itemText) lines.push(`${indent}${bullet}${itemText}`);
        for (const nl of nestedLists) {
          const sub = renderList(nl, depth + 1);
          if (sub) lines.push(sub);
        }
      }
      return lines.join("\n");
    };

    const walkBlock = (node) => {
      if (!node || approxLen >= hardLimit) return;
      if (node.nodeType === 3) {
        const raw = node.nodeValue || "";
        const txt = (sanitize ? sanitizeText(raw, stats) : raw).replace(/\s+/g, " ").trim();
        if (txt) pushBlock(txt);
        return;
      }
      if (node.nodeType !== 1) return;
      if (shouldSkipEl(node)) return;

      const tag = node.tagName;

      if (/^H[1-6]$/.test(tag)) {
        const level = Number(tag[1]);
        const txt = renderInline(node).replace(/\s+/g, " ").trim();
        if (txt) pushBlock(`${"#".repeat(level)} ${txt}`);
        return;
      }

      if (tag === "HR") {
        pushBlock("---");
        return;
      }

      if (tag === "PRE") {
        const codeEl = node.querySelector("code");
        const langMatch = (codeEl?.className || node.className || "").match(
          /(?:language|lang)-([a-z0-9_+-]+)/i,
        );
        const lang = langMatch ? langMatch[1] : "";
        const rawCode = (codeEl ? codeEl.textContent : node.textContent) || "";
        const cleanedCode = sanitize ? sanitizeText(rawCode, stats) : rawCode;
        if (cleanedCode.trim()) {
          pushBlock(`\`\`\`${lang}\n${cleanedCode.replace(/\n+$/, "")}\n\`\`\``);
        }
        return;
      }

      if (tag === "BLOCKQUOTE") {
        const txt = renderInline(node).replace(/\n{3,}/g, "\n\n").trim();
        if (txt) {
          const quoted = txt
            .split("\n")
            .map((l) => `> ${l.trim()}`)
            .join("\n");
          pushBlock(quoted);
        }
        return;
      }

      if (tag === "UL" || tag === "OL") {
        const mdList = renderList(node, 0);
        if (mdList) pushBlock(mdList);
        return;
      }

      if (tag === "TABLE") {
        const mdTable = renderTable(node);
        if (mdTable) pushBlock(mdTable);
        return;
      }

      if (tag === "P") {
        const txt = renderInline(node).replace(/[ \t]+/g, " ").trim();
        if (txt) pushBlock(txt);
        return;
      }

      const children = getChildNodesWithShadow(node);
      const hasBlockChild = children.some(
        (c) =>
          c.nodeType === 1 &&
          [
            "DIV",
            "SECTION",
            "ARTICLE",
            "MAIN",
            "HEADER",
            "P",
            "UL",
            "OL",
            "TABLE",
            "PRE",
            "BLOCKQUOTE",
            "HR",
            "H1",
            "H2",
            "H3",
            "H4",
            "H5",
            "H6",
            "FORM",
            "FIELDSET",
            "FIGURE",
            "DL",
          ].includes(c.tagName),
      );

      if (!hasBlockChild) {
        const txt = renderInline(node).replace(/[ \t]+/g, " ").trim();
        if (txt) pushBlock(txt);
        return;
      }

      for (const child of children) {
        if (approxLen >= hardLimit) break;
        walkBlock(child);
      }
    };

    walkBlock(rootEl);

    let markdown = blocks.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
    if (sanitize && stats) detectInjectionPatterns(markdown, stats.warnings);
    if (markdown.length > maxChars) {
      markdown = markdown.slice(0, maxChars) + "\n...[truncated]";
    }
    return markdown;
  }

  function discoverDeclarativeWebMcp() {
    const root = document.body || document.documentElement;
    if (!root) return [];
    const tools = [];
    const seenNames = new Set();

    for (const el of walkElements(root)) {
      if (!el.hasAttribute("toolname")) continue;
      if (!isVisible(el)) continue;
      const name = (el.getAttribute("toolname") || "").trim();
      if (!name || seenNames.has(name)) continue;
      seenNames.add(name);

      const description = (el.getAttribute("tooldescription") || "").trim();
      const autoSubmit = el.hasAttribute("toolautosubmit");
      const properties = {};
      const required = [];
      const radioGroups = new Map();

      for (const field of walkElements(el)) {
        if (field === el) continue;
        const tag = field.tagName;
        if (tag !== "INPUT" && tag !== "SELECT" && tag !== "TEXTAREA") continue;
        const type = (field.type || "").toLowerCase();
        if (tag === "INPUT" && ["hidden", "submit", "button", "reset", "image"].includes(type)) {
          continue;
        }

        const key =
          (field.getAttribute("toolparamname") || "").trim() ||
          (field.getAttribute("name") || "").trim() ||
          (field.id || "").trim();
        if (!key) continue;

        if (tag === "INPUT" && type === "radio") {
          if (!radioGroups.has(key)) {
            radioGroups.set(key, {
              type: "string",
              description:
                (field.getAttribute("toolparamdescription") || "").trim() ||
                getAccessibleLabel(field) ||
                key,
              enum: [],
            });
          }
          const grp = radioGroups.get(key);
          if (field.value && !grp.enum.includes(field.value)) grp.enum.push(field.value);
          if (
            (field.required || field.getAttribute("aria-required") === "true") &&
            !required.includes(key)
          ) {
            required.push(key);
          }
          continue;
        }

        const schema = {
          type:
            tag === "INPUT" && type === "checkbox"
              ? "boolean"
              : tag === "INPUT" && (type === "number" || type === "range")
                ? "number"
                : "string",
        };
        const paramDesc =
          (field.getAttribute("toolparamdescription") || "").trim() || getAccessibleLabel(field);
        if (paramDesc) schema.description = paramDesc;

        if (tag === "SELECT") {
          const opts = Array.from(field.options || [])
            .map((o) => o.value)
            .filter((v) => v !== "");
          if (opts.length) schema.enum = opts;
        }

        properties[key] = schema;
        if (
          (field.required || field.getAttribute("aria-required") === "true") &&
          !required.includes(key)
        ) {
          required.push(key);
        }
      }

      for (const [k, grp] of radioGroups.entries()) {
        if (!grp.enum.length) delete grp.enum;
        properties[k] = grp;
      }

      tools.push({
        name,
        description,
        autoSubmit,
        inputSchema: {
          type: "object",
          properties,
          required,
        },
        source: "declarative",
      });
    }

    return tools;
  }

  function invokeDeclarativeWebMcp({ name, args = {} } = {}) {
    if (!name) throw new Error("invokeDeclarativeWebMcp requires a tool name.");
    const root = document.body || document.documentElement;
    let toolEl = null;
    for (const el of walkElements(root)) {
      if (el.getAttribute("toolname") === name && isVisible(el)) {
        toolEl = el;
        break;
      }
    }
    if (!toolEl) {
      throw new Error(`Declarative WebMCP tool not found: "${name}"`);
    }

    const fields = [];
    for (const f of walkElements(toolEl)) {
      if (f === toolEl) continue;
      if (f.tagName === "INPUT" || f.tagName === "SELECT" || f.tagName === "TEXTAREA") {
        fields.push(f);
      }
    }

    const filledFields = [];
    for (const [key, val] of Object.entries(args || {})) {
      const matching = fields.filter(
        (f) =>
          f.getAttribute("toolparamname") === key ||
          f.getAttribute("name") === key ||
          f.id === key,
      );
      if (!matching.length) continue;

      const first = matching[0];
      const type = (first.type || "").toLowerCase();

      if (first.tagName === "INPUT" && type === "radio") {
        const needle = String(val ?? "").toLowerCase();
        const radio =
          matching.find((r) => r.value === String(val ?? "")) ||
          matching.find((r) => getAccessibleLabel(r).toLowerCase() === needle);
        if (radio) {
          radio.checked = true;
          radio.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
          radio.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
          filledFields.push(key);
        }
      } else if (first.tagName === "INPUT" && type === "checkbox") {
        first.checked = Boolean(val);
        first.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
        first.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
        filledFields.push(key);
      } else if (first.tagName === "SELECT") {
        const strVal = String(val ?? "");
        const options = Array.from(first.options || []);
        const opt =
          options.find((o) => o.value === strVal) ||
          options.find((o) => o.text.trim().toLowerCase() === strVal.toLowerCase());
        setNativeValue(first, opt ? opt.value : strVal);
        first.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
        first.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
        filledFields.push(key);
      } else {
        setNativeValue(first, String(val ?? ""));
        first.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            composed: true,
            data: String(val ?? ""),
            inputType: "insertText",
          }),
        );
        first.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
        filledFields.push(key);
      }
    }

    let submitted = false;
    if (toolEl.tagName === "FORM") {
      if (typeof toolEl.requestSubmit === "function") {
        try {
          toolEl.requestSubmit();
          submitted = true;
        } catch {}
      }
      if (!submitted) {
        const submitBtn = toolEl.querySelector(
          'button[type="submit"], input[type="submit"], button:not([type])',
        );
        if (submitBtn) {
          submitBtn.click();
          submitted = true;
        } else if (typeof toolEl.submit === "function") {
          toolEl.submit();
          submitted = true;
        }
      }
    } else {
      const submitBtn = toolEl.querySelector('button[type="submit"], input[type="submit"], button');
      if (submitBtn) {
        submitBtn.click();
        submitted = true;
      } else {
        const parentForm = toolEl.closest ? toolEl.closest("form") : null;
        if (parentForm && typeof parentForm.requestSubmit === "function") {
          try {
            parentForm.requestSubmit();
            submitted = true;
          } catch {}
        }
      }
    }

    return {
      invoked: true,
      name,
      source: "declarative",
      filledFields,
      submitted,
      url: window.location.href,
    };
  }

  function snapshot(opts = {}) {
    const viewportOnly = Boolean(opts.viewportOnly);
    const maxElements = Math.min(Math.max(Number(opts.maxElements) || 120, 10), 500);
    const includeText = opts.includeText !== false;
    const maxTextChars = Math.min(Math.max(Number(opts.maxTextChars) || 2500, 200), 20000);
    const refPrefix = opts.refPrefix || "";
    const sanitize = opts.sanitize !== false;

    const root = opts.selector
      ? querySelectorDeep(document, opts.selector)
      : document.body || document.documentElement;
    if (!root) throw new Error(`Snapshot root not found: ${opts.selector}`);

    state.generation += 1;
    state.refs.clear();
    state.fingerprints.clear();

    const secStats = createSecurityStats();
    const shadowStats = { piercedShadowRoots: new Set() };

    const seenEls = new Set();
    const seenLinkSigs = new Map(); // collapse repetitive identical links (e.g. footnote spam)
    const collected = [];
    const roleLabelCounts = new Map();
    let refId = 1;
    let truncated = false;

    const addFromRoot = (scanRoot, sectionHeader) => {
      let headerPending = sectionHeader;
      for (const el of walkElements(scanRoot, shadowStats)) {
        if (seenEls.has(el)) continue;

        if (sanitize) {
          checkSuspiciousAriaLabel(el, secStats.warnings);
        }

        if (!isInteractive(el)) continue;
        if (!isVisible(el)) continue;

        if (sanitize && isCamouflagedOrHiddenTextNode(el)) {
          if ((el.textContent || "").trim()) secStats.strippedHiddenNodes += 1;
          continue;
        }

        const rect = el.getBoundingClientRect();
        if (viewportOnly && !isInViewport(rect)) continue;

        if (refId > maxElements) {
          truncated = true;
          return;
        }

        const role = getRole(el);
        const label = getAccessibleLabel(el, sanitize, secStats);

        if (sanitize && label) {
          detectInjectionPatterns(label, secStats.warnings);
        }

        // Deduplicate repetitive identical links (allow at most 2 occurrences of exact same role+label+href)
        if (el.tagName === "A") {
          const sig = `${label}|${el.getAttribute("href") || ""}`;
          const count = seenLinkSigs.get(sig) || 0;
          if (count >= 2) continue;
          seenLinkSigs.set(sig, count + 1);
        }

        const containerInfo = getContainerInfo(el, sanitize, secStats);
        const refTag = `${refPrefix}${refId}`;

        // Validate that line is non-empty before committing refId
        const previewLine = formatElementLine(refTag, el, rect, false, {
          sanitize,
          stats: null,
          role,
          label,
        });
        if (!previewLine) continue;

        seenEls.add(el);
        state.refs.set(refId, new WeakRef(el));
        state.fingerprints.set(
          refId,
          buildFingerprint(el, role, label, containerInfo ? containerInfo.label : ""),
        );

        const key = `${role}|${label.toLowerCase()}`;
        roleLabelCounts.set(key, (roleLabelCounts.get(key) || 0) + 1);

        collected.push({
          refId,
          refTag,
          el,
          rect,
          role,
          label,
          containerInfo,
          sectionHeader: headerPending,
        });
        headerPending = null;
        refId += 1;
      }
    };

    // Modal-first ordering so popups, dialogs, and cookie banners always appear at the very top
    const modals = !opts.selector ? findActiveModals(root, shadowStats) : [];
    for (const modal of modals) {
      addFromRoot(modal, "--- [Modal / Dialog] ---");
    }
    addFromRoot(root, modals.length ? "--- [Page] ---" : null);

    const lines = [];
    for (let i = 0; i < collected.length; i++) {
      const item = collected[i];
      if (item.sectionHeader) lines.push(item.sectionHeader);

      const key = `${item.role}|${item.label.toLowerCase()}`;
      const isDuplicate = (roleLabelCounts.get(key) || 0) > 1;
      const cInfo = item.containerInfo;
      let ctxLabel = "";
      if (cInfo && cInfo.label) {
        const isPriorityContainer =
          (cInfo.kind === "row" || cInfo.kind === "dialog" || cInfo.kind === "form") &&
          cInfo.isMeaningful;
        if (isDuplicate || isPriorityContainer) {
          ctxLabel = cInfo.label;
        }
      }

      const line = formatElementLine(item.refTag, item.el, item.rect, lines.length < 60, {
        sanitize,
        stats: secStats,
        role: item.role,
        label: item.label,
        ctxLabel,
      });
      if (line) lines.push(line);
    }

    const res = {
      url: window.location.href,
      title: document.title,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY),
        scrollHeight: document.documentElement.scrollHeight,
      },
      hasModal: modals.length > 0,
      elementCount: state.refs.size,
      closedShadowRootsPierced: shadowStats.piercedShadowRoots.size,
      truncated,
      lines,
      elements: lines.join("\n"),
    };

    if (includeText) {
      res.text = extractReadableText(root, maxTextChars, sanitize, secStats);
    }

    const webMcpDeclarative = discoverDeclarativeWebMcp();
    if (webMcpDeclarative.length > 0) {
      res.webMcpDeclarative = webMcpDeclarative;
    }

    res.security = buildSecurityReport(sanitize, secStats);
    return res;
  }

  function find(opts = {}) {
    const query = (opts.query || "").trim().toLowerCase();
    const roleFilter = (opts.role || "").trim().toLowerCase();
    const containerSpec = (opts.container || "").trim();
    const limit = Math.min(Math.max(Number(opts.limit) || 20, 1), 60);
    const refPrefix = opts.refPrefix || "";
    let root = document.body || document.documentElement;
    let containerLabelFilter = "";

    if (containerSpec) {
      const containerEl = querySelectorDeep(document, containerSpec);
      if (containerEl) {
        root = containerEl;
      } else {
        containerLabelFilter = containerSpec.toLowerCase();
      }
    }

    const matches = [];
    const candidates = opts.selector
      ? querySelectorAllDeep(root, opts.selector)
      : walkElements(root);

    for (const el of candidates) {
      if (matches.length >= limit) break;
      if (!opts.selector && !isInteractive(el)) continue;
      if (!isVisible(el)) continue;

      if (containerLabelFilter) {
        const ctxLbl = getContainerLabel(el).toLowerCase();
        if (!ctxLbl || !ctxLbl.includes(containerLabelFilter)) continue;
      }

      const role = getRole(el).toLowerCase();
      if (roleFilter && !role.includes(roleFilter)) continue;

      const label = getAccessibleLabel(el);
      const placeholder = el.getAttribute("placeholder") || "";
      const href = el.getAttribute("href") || "";
      const haystack = `${label} ${placeholder} ${href}`.toLowerCase();
      if (query && !haystack.includes(query)) continue;

      // Reuse existing ref if already indexed, else allocate a high temp ref
      let assigned = null;
      for (const [k, weak] of state.refs.entries()) {
        if (weak.deref() === el) {
          assigned = k;
          break;
        }
      }
      if (assigned == null) {
        assigned = state.nextTempRef++;
        state.refs.set(assigned, new WeakRef(el));
        state.fingerprints.set(assigned, buildFingerprint(el, role, label));
      }

      const rect = el.getBoundingClientRect();
      const line = formatElementLine(`${refPrefix}${assigned}`, el, rect, true, { role, label });
      if (line) matches.push(line);
    }

    return {
      url: window.location.href,
      count: matches.length,
      matches,
    };
  }

  function getRoleColor(role) {
    const r = (role || "").toLowerCase();
    if (r === "button") return "#4f46e5";
    if (r === "link") return "#0891b2";
    if (
      r === "textbox" ||
      r === "textarea" ||
      r === "searchbox" ||
      r === "input" ||
      r.startsWith("input[")
    ) {
      return "#059669";
    }
    if (r === "select" || r === "combobox" || r === "checkbox" || r === "radio" || r === "switch") {
      return "#d97706";
    }
    return "#475569";
  }

  function showAnnotations(opts = {}) {
    clearAnnotations();
    const refPrefix = opts.refPrefix || "";
    // Refresh viewport snapshot first if refs map is empty or refresh is requested
    if (state.refs.size === 0 || opts.refresh !== false) {
      snapshot({ viewportOnly: true, maxElements: 90, includeText: false, refPrefix });
    }

    const container = document.createElement("div");
    container.id = SOM_CONTAINER_ID;
    container.style.cssText =
      "position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;";

    const placedRects = [];
    const overlaps = (top, left, w, h) =>
      placedRects.some(
        (p) => left < p.left + p.w && left + w > p.left && top < p.top + p.h && top + h > p.top,
      );

    const legend = [];
    const vh = window.innerHeight || 900;
    const vw = window.innerWidth || 1440;

    for (const [refId, weak] of state.refs.entries()) {
      const el = weak.deref();
      if (!el || !el.isConnected || !isVisible(el)) continue;
      const rect = el.getBoundingClientRect();
      if (!isStrictlyInViewport(rect)) continue;

      const role = getRole(el);
      const color = getRoleColor(role);
      const badgeText = `${refPrefix}${refId}`;
      const badgeW = Math.max(22, badgeText.length * 7 + 12);
      const badgeH = 16;

      let top = Math.max(0, Math.min(rect.top, vh - badgeH));
      const left = Math.max(0, Math.min(rect.left, vw - badgeW));

      for (let attempt = 0; attempt < 3; attempt++) {
        if (!overlaps(top, left, badgeW, badgeH)) break;
        if (top + 16 <= vh - badgeH) {
          top += 16;
        } else {
          break;
        }
      }
      placedRects.push({ top, left, w: badgeW, h: badgeH });

      const badge = document.createElement("div");
      badge.textContent = badgeText;
      badge.style.cssText = [
        "position:fixed",
        `top:${Math.round(top)}px`,
        `left:${Math.round(left)}px`,
        `background:${color}`,
        "color:#ffffff",
        "font:700 11px/1 ui-monospace,SFMono-Regular,Consolas,monospace",
        "padding:2px 5px",
        "border-radius:4px",
        "border:1px solid rgba(255,255,255,0.85)",
        "box-shadow:0 1px 4px rgba(0,0,0,0.45)",
      ].join(";");
      container.appendChild(badge);

      const outline = document.createElement("div");
      outline.style.cssText = [
        "position:fixed",
        `top:${Math.round(rect.top)}px`,
        `left:${Math.round(rect.left)}px`,
        `width:${Math.round(rect.width)}px`,
        `height:${Math.round(rect.height)}px`,
        `border:1.5px solid ${color}`,
        "opacity:0.8",
        "border-radius:3px",
      ].join(";");
      container.appendChild(outline);

      const line = formatElementLine(badgeText, el, rect, false, { role });
      if (line) legend.push(line);
      if (legend.length >= 80) break;
    }

    document.documentElement.appendChild(container);
    return { count: legend.length, legend: legend.join("\n"), lines: legend };
  }

  function clearAnnotations() {
    const existing = document.getElementById(SOM_CONTAINER_ID);
    if (existing) existing.remove();
    return { cleared: true };
  }

  function readPage(opts = {}) {
    const mode = opts.mode || "text";
    const maxChars = Math.min(Math.max(Number(opts.maxChars) || 12000, 200), 40000);
    const sanitize = opts.sanitize !== false;
    const secStats = createSecurityStats();

    if (mode === "markdown") {
      const mdRoot = pickMarkdownRoot(opts.selector);
      const markdown = extractMarkdown(mdRoot, maxChars, sanitize, secStats);
      return {
        url: window.location.href,
        title: document.title,
        mode: "markdown",
        markdown,
        security: buildSecurityReport(sanitize, secStats),
      };
    }

    const root = opts.selector
      ? querySelectorDeep(document, opts.selector)
      : document.body || document.documentElement;
    if (!root) throw new Error(`Selector not found: ${opts.selector}`);

    if (mode === "text") {
      return {
        url: window.location.href,
        title: document.title,
        text: extractReadableText(root, maxChars, sanitize, secStats),
        security: buildSecurityReport(sanitize, secStats),
      };
    }
    if (mode === "links") {
      const links = [];
      const seen = new Set();
      for (const a of walkElements(root)) {
        if (a.tagName !== "A" || !a.hasAttribute("href")) continue;
        if (!isVisible(a)) continue;
        if (sanitize && isCamouflagedOrHiddenTextNode(a)) {
          secStats.strippedHiddenNodes += 1;
          continue;
        }
        const href = a.href;
        if (!href || seen.has(href)) continue;
        seen.add(href);
        const rawLabel = a.innerText || a.getAttribute("aria-label") || "";
        const text = cleanText(sanitize ? sanitizeText(rawLabel, secStats) : rawLabel, 80);
        if (sanitize) detectInjectionPatterns(text, secStats.warnings);
        links.push({ text, href });
        if (links.length >= 250) break;
      }
      return {
        url: window.location.href,
        count: links.length,
        links,
        security: buildSecurityReport(sanitize, secStats),
      };
    }
    if (mode === "tables") {
      const tables = [];
      for (const tbl of walkElements(root)) {
        if (tbl.tagName !== "TABLE") continue;
        if (!isVisible(tbl)) continue;
        const rows = [];
        for (const tr of tbl.querySelectorAll("tr")) {
          const cells = Array.from(tr.querySelectorAll("th,td")).map((c) => {
            const raw = c.innerText || "";
            const txt = cleanText(sanitize ? sanitizeText(raw, secStats) : raw, 120);
            if (sanitize) detectInjectionPatterns(txt, secStats.warnings);
            return txt;
          });
          if (cells.some(Boolean)) rows.push(cells);
          if (rows.length >= 100) break;
        }
        if (rows.length) tables.push(rows);
        if (tables.length >= 15) break;
      }
      return {
        url: window.location.href,
        tableCount: tables.length,
        tables,
        security: buildSecurityReport(sanitize, secStats),
      };
    }
    if (mode === "forms") {
      const fields = [];
      for (const el of walkElements(root)) {
        if (el.tagName !== "INPUT" && el.tagName !== "TEXTAREA" && el.tagName !== "SELECT") {
          continue;
        }
        if (el.tagName === "INPUT" && el.type === "hidden") continue;
        const label = getAccessibleLabel(el, sanitize, secStats);
        if (sanitize) {
          checkSuspiciousAriaLabel(el, secStats.warnings);
          detectInjectionPatterns(label, secStats.warnings);
        }
        fields.push({
          tag: el.tagName.toLowerCase(),
          type: el.type || null,
          name: el.name || null,
          id: el.id || null,
          label,
          value:
            el.type === "password"
              ? el.value
                ? "••••"
                : ""
              : cleanText(sanitize ? sanitizeText(el.value || "", secStats) : el.value || "", 120),
          checked: el.type === "checkbox" || el.type === "radio" ? el.checked : undefined,
        });
      }
      return {
        url: window.location.href,
        fieldCount: fields.length,
        fields,
        security: buildSecurityReport(sanitize, secStats),
      };
    }
    if (mode === "html") {
      let html = root.outerHTML || "";
      if (sanitize) {
        html = sanitizeText(html, secStats);
        detectInjectionPatterns(html.slice(0, maxChars), secStats.warnings);
      }
      return {
        url: window.location.href,
        html: html.length <= maxChars ? html : html.slice(0, maxChars) + "\n<!-- truncated -->",
        security: buildSecurityReport(sanitize, secStats),
      };
    }
    throw new Error(`Unsupported read mode: ${mode}`);
  }

  function inspectRisk(opts = {}) {
    const action = (opts.action || "").toLowerCase();
    const isTypeAction = action === "type" || action === "type_text" || action === "fill";
    const { el, healed, healScore } = resolveTarget({
      ref: opts.ref,
      selector: opts.selector,
      text: isTypeAction ? opts.targetText : opts.text,
      x: opts.x,
      y: opts.y,
    });
    const tag = el.tagName.toLowerCase();
    const label = getAccessibleLabel(el);

    const isClickOrSubmit =
      !action || action === "click" || action === "submit" || action === "press_key";
    const isInputLike = tag === "input" || tag === "textarea" || el.isContentEditable;

    if (isTypeAction || (!action && isInputLike)) {
      const inputType = (el.type || "").toLowerCase();
      const autoComplete = (el.getAttribute("autocomplete") || "").toLowerCase();
      const fieldMeta = `${el.name || ""} ${el.id || ""} ${label} ${el.getAttribute("placeholder") || ""}`;

      if (inputType === "password") {
        return {
          highRisk: true,
          reason: `Sensitive input field: password (${label || el.name || el.id || "password"})`,
          tag,
          label,
          healed: Boolean(healed),
          ...(healed ? { healScore } : {}),
        };
      }
      if (autoComplete.includes("cc-") || SENSITIVE_FIELD_RE.test(fieldMeta)) {
        return {
          highRisk: true,
          reason: `Sensitive input field: payment/card (${label || el.name || autoComplete || "card"})`,
          tag,
          label,
          healed: Boolean(healed),
          ...(healed ? { healScore } : {}),
        };
      }
    }

    if (isClickOrSubmit) {
      const formCtx =
        el.form || (el.closest ? el.closest('form, dialog, [role="dialog"]') : null);
      const formHeading = formCtx
        ? cleanText(
            formCtx.getAttribute("aria-label") ||
              formCtx.querySelector("h1,h2,h3,h4")?.innerText ||
              "",
            80,
          )
        : "";
      const actionText = `${label} ${el.innerText || ""} ${el.value || ""} ${formHeading}`;
      const match = actionText.match(HIGH_RISK_ACTION_RE);
      if (match) {
        return {
          highRisk: true,
          reason: `High-risk action button: ${label || match[0]}`,
          tag,
          label,
          healed: Boolean(healed),
          ...(healed ? { healScore } : {}),
        };
      }
    }

    return {
      highRisk: false,
      reason: null,
      tag,
      label,
      healed: Boolean(healed),
      ...(healed ? { healScore } : {}),
    };
  }

  function getElementPoint(opts = {}) {
    const { el, healed, healScore } = resolveTarget(opts);
    const isCoord =
      opts.x != null && opts.y != null && opts.ref == null && !opts.selector && !opts.text;
    if (!isCoord) {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    }
    const rect = el.getBoundingClientRect();
    if (opts.highlight !== false) highlightElement(el);
    return {
      x: isCoord ? Math.round(Number(opts.x)) : Math.round(rect.left + rect.width / 2),
      y: isCoord ? Math.round(Number(opts.y)) : Math.round(rect.top + rect.height / 2),
      tag: el.tagName.toLowerCase(),
      label: getAccessibleLabel(el),
      occluded: isOccluded(el, rect),
      ...(healed ? { healed: true, healScore } : {}),
    };
  }

  function hover(opts = {}) {
    const { el, healed, healScore } = resolveTarget(opts);
    const isCoord =
      opts.x != null && opts.y != null && opts.ref == null && !opts.selector && !opts.text;
    if (!isCoord) {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    }
    if (opts.highlight !== false) highlightElement(el, "#06b6d4");
    const rect = el.getBoundingClientRect();
    const cx = isCoord ? Number(opts.x) : rect.left + rect.width / 2;
    const cy = isCoord ? Number(opts.y) : rect.top + rect.height / 2;
    const init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: cx,
      clientY: cy,
    };
    el.dispatchEvent(new PointerEvent("pointerover", init));
    el.dispatchEvent(new MouseEvent("mouseover", init));
    el.dispatchEvent(new PointerEvent("pointerenter", { ...init, bubbles: false }));
    el.dispatchEvent(new MouseEvent("mouseenter", { ...init, bubbles: false }));
    el.dispatchEvent(new PointerEvent("pointermove", init));
    el.dispatchEvent(new MouseEvent("mousemove", init));
    return {
      hovered: true,
      tag: el.tagName.toLowerCase(),
      label: getAccessibleLabel(el),
      ...(healed ? { healed: true, healScore } : {}),
    };
  }

  function dragSynthetic(opts = {}) {
    const isSrcCoord =
      opts.sourceX != null && opts.sourceY != null && opts.sourceRef == null && !opts.sourceSelector;
    const srcRes = resolveTarget({
      ref: opts.sourceRef,
      selector: opts.sourceSelector,
      x: opts.sourceX,
      y: opts.sourceY,
    });
    const src = srcRes.el;
    if (!isSrcCoord) {
      src.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    }
    const sRect = src.getBoundingClientRect();
    const sx = isSrcCoord ? Number(opts.sourceX) : sRect.left + sRect.width / 2;
    const sy = isSrcCoord ? Number(opts.sourceY) : sRect.top + sRect.height / 2;

    let dst = null;
    let dstRes = null;
    let tx = sx + (Number(opts.deltaX) || 0);
    let ty = sy + (Number(opts.deltaY) || 0);
    const isDstCoord =
      opts.targetX != null && opts.targetY != null && opts.targetRef == null && !opts.targetSelector;
    if (
      opts.targetRef != null ||
      opts.targetSelector ||
      (opts.targetX != null && opts.targetY != null)
    ) {
      dstRes = resolveTarget({
        ref: opts.targetRef,
        selector: opts.targetSelector,
        x: opts.targetX,
        y: opts.targetY,
      });
      dst = dstRes.el;
      if (!isDstCoord) {
        dst.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      }
      const tRect = dst.getBoundingClientRect();
      tx = isDstCoord ? Number(opts.targetX) : tRect.left + tRect.width / 2;
      ty = isDstCoord ? Number(opts.targetY) : tRect.top + tRect.height / 2;
    }

    const dt = new DataTransfer();
    src.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: sx, clientY: sy }));
    src.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: sx, clientY: sy }));
    src.dispatchEvent(
      new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }),
    );

    const dropTarget = dst || deepElementFromPoint(tx, ty) || document.body;
    dropTarget.dispatchEvent(
      new DragEvent("dragenter", {
        bubbles: true,
        cancelable: true,
        clientX: tx,
        clientY: ty,
        dataTransfer: dt,
      }),
    );
    dropTarget.dispatchEvent(
      new DragEvent("dragover", {
        bubbles: true,
        cancelable: true,
        clientX: tx,
        clientY: ty,
        dataTransfer: dt,
      }),
    );
    dropTarget.dispatchEvent(
      new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        clientX: tx,
        clientY: ty,
        dataTransfer: dt,
      }),
    );
    src.dispatchEvent(
      new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: dt }),
    );
    dropTarget.dispatchEvent(
      new PointerEvent("pointerup", { bubbles: true, clientX: tx, clientY: ty }),
    );
    dropTarget.dispatchEvent(
      new MouseEvent("mouseup", { bubbles: true, clientX: tx, clientY: ty }),
    );

    const healed = Boolean(srcRes.healed || dstRes?.healed);
    return {
      dragged: true,
      from: { x: Math.round(sx), y: Math.round(sy) },
      to: { x: Math.round(tx), y: Math.round(ty) },
      ...(healed ? { healed: true } : {}),
    };
  }

  function click(opts = {}) {
    const { el, healed, healScore } = resolveTarget(opts);
    const isCoord =
      opts.x != null && opts.y != null && opts.ref == null && !opts.selector && !opts.text;
    if (!isCoord) {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    }
    if (opts.highlight !== false) highlightElement(el);
    const rect = el.getBoundingClientRect();
    const occluded = isOccluded(el, rect);
    const cx = isCoord ? Number(opts.x) : rect.left + rect.width / 2;
    const cy = isCoord ? Number(opts.y) : rect.top + rect.height / 2;

    const evtInit = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: cx,
      clientY: cy,
      button: opts.rightClick ? 2 : 0,
    };

    if (typeof el.focus === "function") el.focus({ preventScroll: true });
    el.dispatchEvent(new PointerEvent("pointerdown", evtInit));
    el.dispatchEvent(new MouseEvent("mousedown", evtInit));
    el.dispatchEvent(new PointerEvent("pointerup", evtInit));
    el.dispatchEvent(new MouseEvent("mouseup", evtInit));

    if (opts.rightClick) {
      el.dispatchEvent(new MouseEvent("contextmenu", evtInit));
    } else if (opts.doubleClick) {
      el.click();
      el.click();
      el.dispatchEvent(new MouseEvent("dblclick", evtInit));
    } else {
      el.click();
    }

    return {
      clicked: true,
      occluded,
      tag: el.tagName.toLowerCase(),
      label: getAccessibleLabel(el),
      url: window.location.href,
      ...(healed ? { healed: true, healScore } : {}),
    };
  }

  function setNativeValue(el, value) {
    const proto =
      el.tagName === "TEXTAREA"
        ? window.HTMLTextAreaElement.prototype
        : el.tagName === "SELECT"
          ? window.HTMLSelectElement.prototype
          : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
  }

  function typeText(opts = {}) {
    const { el, healed, healScore } = resolveTarget({
      ref: opts.ref,
      selector: opts.selector,
      x: opts.x,
      y: opts.y,
      text: opts.targetText,
    });
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    if (opts.highlight !== false) highlightElement(el, "#10b981");
    if (typeof el.focus === "function") el.focus({ preventScroll: true });

    const text = String(opts.text ?? "");
    const clear = opts.clear !== false;

    if (el.isContentEditable) {
      if (clear) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand("delete", false);
      }
      if (!document.execCommand("insertText", false, text)) {
        el.textContent = clear ? text : (el.textContent || "") + text;
        el.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            composed: true,
            data: text,
            inputType: "insertText",
          }),
        );
      }
    } else {
      const nextVal = clear ? text : (el.value || "") + text;
      setNativeValue(el, nextVal);
      el.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          composed: true,
          data: text,
          inputType: "insertText",
        }),
      );
      el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    }

    if (opts.submit) {
      pressKey({ key: "Enter", _target: el });
      if (el.form && typeof el.form.requestSubmit === "function") {
        try {
          el.form.requestSubmit();
        } catch {}
      }
    }

    return {
      typed: true,
      tag: el.tagName.toLowerCase(),
      label: getAccessibleLabel(el),
      length: text.length,
      ...(healed ? { healed: true, healScore } : {}),
    };
  }

  function selectCustomAriaOption(el, opts, healed, healScore) {
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    if (opts.highlight !== false) highlightElement(el, "#10b981");

    const rect = el.getBoundingClientRect();
    const init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
    };
    if (typeof el.focus === "function") el.focus({ preventScroll: true });
    el.dispatchEvent(new PointerEvent("pointerdown", init));
    el.dispatchEvent(new MouseEvent("mousedown", init));
    el.dispatchEvent(new PointerEvent("pointerup", init));
    el.dispatchEvent(new MouseEvent("mouseup", init));
    el.click();

    return new Promise((resolve, reject) => {
      setTimeout(() => {
        try {
          const candidates = [];
          const seen = new Set();

          const controlsId = el.getAttribute("aria-controls") || el.getAttribute("aria-owns");
          if (controlsId) {
            for (const id of controlsId.split(/\s+/)) {
              const popup = document.getElementById(id);
              if (popup) {
                for (const opt of walkElements(popup)) {
                  const r = (opt.getAttribute("role") || "").toLowerCase();
                  if ((r === "option" || r === "menuitem") && isVisible(opt) && !seen.has(opt)) {
                    seen.add(opt);
                    candidates.push(opt);
                  }
                }
              }
            }
          }

          if (!candidates.length) {
            for (const opt of walkElements(document.body || document.documentElement)) {
              const r = (opt.getAttribute("role") || "").toLowerCase();
              if (r === "option" && isVisible(opt) && !seen.has(opt)) {
                seen.add(opt);
                candidates.push(opt);
              }
            }
          }

          let matched = null;
          if (opts.value !== undefined) {
            const valStr = String(opts.value);
            matched =
              candidates.find(
                (o) =>
                  o.getAttribute("data-value") === valStr ||
                  o.getAttribute("value") === valStr ||
                  getAccessibleLabel(o) === valStr,
              ) ||
              candidates.find(
                (o) => getAccessibleLabel(o).toLowerCase() === valStr.toLowerCase(),
              );
          }
          if (!matched && opts.label !== undefined) {
            const needle = String(opts.label).trim().toLowerCase();
            matched =
              candidates.find((o) => getAccessibleLabel(o).toLowerCase() === needle) ||
              candidates.find((o) => getAccessibleLabel(o).toLowerCase().includes(needle));
          }

          if (!matched) {
            const avail = candidates
              .slice(0, 20)
              .map((o) => getAccessibleLabel(o))
              .filter(Boolean)
              .join(", ");
            return reject(
              new Error(`No matching [role="option"] found. Available: ${avail || "(none visible)"}`),
            );
          }

          matched.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
          if (opts.highlight !== false) highlightElement(matched, "#10b981");
          const mRect = matched.getBoundingClientRect();
          const mInit = {
            bubbles: true,
            cancelable: true,
            composed: true,
            view: window,
            clientX: mRect.left + mRect.width / 2,
            clientY: mRect.top + mRect.height / 2,
          };
          matched.dispatchEvent(new PointerEvent("pointerdown", mInit));
          matched.dispatchEvent(new MouseEvent("mousedown", mInit));
          matched.dispatchEvent(new PointerEvent("pointerup", mInit));
          matched.dispatchEvent(new MouseEvent("mouseup", mInit));
          matched.click();

          const matchedLabel = getAccessibleLabel(matched);
          const matchedVal =
            matched.getAttribute("data-value") || matched.getAttribute("value") || matchedLabel;
          resolve({
            selected: true,
            customAria: true,
            value: matchedVal,
            label: matchedLabel,
            ...(healed ? { healed: true, healScore } : {}),
          });
        } catch (err) {
          reject(err);
        }
      }, 80);
    });
  }

  function selectOption(opts = {}) {
    const { el, healed, healScore } = resolveTarget(opts);
    if (el.tagName !== "SELECT") {
      const role = (el.getAttribute("role") || "").toLowerCase();
      const hasPopup = (el.getAttribute("aria-haspopup") || "").toLowerCase();
      if (role === "combobox" || hasPopup === "listbox") {
        return selectCustomAriaOption(el, opts, healed, healScore);
      }
      throw new Error(`Target element is <${el.tagName.toLowerCase()}>, not <select> or ARIA combobox.`);
    }

    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    if (opts.highlight !== false) highlightElement(el, "#10b981");

    const options = Array.from(el.options || []);
    let matched = null;
    if (opts.value !== undefined) matched = options.find((o) => o.value === opts.value);
    if (!matched && opts.label !== undefined) {
      const needle = opts.label.trim().toLowerCase();
      matched =
        options.find((o) => o.text.trim().toLowerCase() === needle) ||
        options.find((o) => o.text.trim().toLowerCase().includes(needle));
    }
    if (!matched) {
      throw new Error(
        `No matching option found. Available: ${options
          .slice(0, 20)
          .map((o) => `${o.text} (${o.value})`)
          .join(", ")}`,
      );
    }

    setNativeValue(el, matched.value);
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    return {
      selected: true,
      value: matched.value,
      label: matched.text,
      ...(healed ? { healed: true, healScore } : {}),
    };
  }

  function pressKey(opts = {}) {
    let target = opts._target || document.activeElement || document.body;
    let healed = false;
    let healScore = null;
    if (!opts._target && (opts.ref != null || opts.selector || (opts.x != null && opts.y != null))) {
      const res = resolveTarget(opts);
      target = res.el;
      healed = res.healed;
      healScore = res.healScore;
      if (typeof target.focus === "function") target.focus({ preventScroll: true });
    }
    const raw = String(opts.key || "Enter");
    const parts = raw.split("+").map((p) => p.trim());
    const mainKey = parts.pop();
    const mods = new Set(parts.map((p) => p.toLowerCase()));

    const init = {
      key: mainKey,
      code: mainKey.length === 1 ? `Key${mainKey.toUpperCase()}` : mainKey,
      bubbles: true,
      cancelable: true,
      composed: true,
      ctrlKey: mods.has("control") || mods.has("ctrl"),
      shiftKey: mods.has("shift"),
      altKey: mods.has("alt"),
      metaKey: mods.has("meta") || mods.has("cmd") || mods.has("command"),
    };

    target.dispatchEvent(new KeyboardEvent("keydown", init));
    target.dispatchEvent(new KeyboardEvent("keypress", init));
    target.dispatchEvent(new KeyboardEvent("keyup", init));
    return {
      pressed: raw,
      target: target?.tagName?.toLowerCase() || "document",
      ...(healed ? { healed: true, healScore } : {}),
    };
  }

  function findScrollableAtPoint(x, y, dir) {
    let cur = deepElementFromPoint(Number(x), Number(y));
    const horizontal = dir === "left" || dir === "right";
    while (cur && cur !== document.body && cur !== document.documentElement) {
      let style;
      try {
        style = window.getComputedStyle(cur);
      } catch {}
      if (style) {
        if (horizontal) {
          const ovx = style.overflowX;
          if (
            (ovx === "auto" || ovx === "scroll" || ovx === "overlay") &&
            cur.scrollWidth > cur.clientWidth + 2
          ) {
            return cur;
          }
        } else {
          const ovy = style.overflowY;
          if (
            (ovy === "auto" || ovy === "scroll" || ovy === "overlay") &&
            cur.scrollHeight > cur.clientHeight + 2
          ) {
            return cur;
          }
        }
      }
      cur = getParentOrHost(cur);
    }
    return null;
  }

  function scroll(opts = {}) {
    const dir = opts.direction || "down";
    const amount = Number(opts.amount) || 650;

    if (dir === "to_ref" && opts.ref != null) {
      const { el, healed, healScore } = resolveTarget({ ref: opts.ref });
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      return {
        scrolled: "to_ref",
        ref: opts.ref,
        scrollY: Math.round(window.scrollY),
        ...(healed ? { healed: true, healScore } : {}),
      };
    }

    let container = opts.selector ? querySelectorDeep(document, opts.selector) : null;
    let containerDesc = opts.selector || null;

    if (!container && opts.x != null && opts.y != null) {
      container = findScrollableAtPoint(opts.x, opts.y, dir);
      if (container) {
        containerDesc = `${container.tagName.toLowerCase()}${container.id ? "#" + container.id : ""}@(${opts.x},${opts.y})`;
      }
    }

    if (container) {
      if (dir === "top") container.scrollTop = 0;
      else if (dir === "bottom") container.scrollTop = container.scrollHeight;
      else if (dir === "up") container.scrollTop -= amount;
      else if (dir === "left") container.scrollLeft -= amount;
      else if (dir === "right") container.scrollLeft += amount;
      else container.scrollTop += amount;
      return {
        scrolled: dir,
        container: containerDesc,
        scrollTop: Math.round(container.scrollTop),
        scrollLeft: Math.round(container.scrollLeft),
      };
    }

    if (dir === "top") window.scrollTo(0, 0);
    else if (dir === "bottom") window.scrollTo(0, document.documentElement.scrollHeight);
    else if (dir === "up") window.scrollBy(0, -amount);
    else if (dir === "left") window.scrollBy(-amount, 0);
    else if (dir === "right") window.scrollBy(amount, 0);
    else window.scrollBy(0, amount);

    return {
      scrolled: dir,
      scrollY: Math.round(window.scrollY),
      scrollHeight: document.documentElement.scrollHeight,
    };
  }

  function assertText(opts = {}) {
    const needle = String(opts.text || "").trim();
    if (!needle) throw new Error("assert_text requires text");
    const bodyText = (document.body?.innerText || "").toLowerCase();
    if (!bodyText.includes(needle.toLowerCase())) {
      throw new Error(`Assertion failed: page does not contain text "${needle}"`);
    }
    return { asserted: true, text: needle };
  }

  function waitForSettle(opts = {}) {
    const idleMs = Math.min(Math.max(Number(opts.idleMs) || 120, 20), 2000);
    const maxMs = Math.min(Math.max(Number(opts.maxMs) || 280, idleMs), 5000);
    const started = Date.now();

    return new Promise((resolve) => {
      let settled = false;
      let mutations = 0;
      let idleTimer = null;
      let maxTimer = null;
      let rafId = null;

      const finish = (timedOut) => {
        if (settled) return;
        settled = true;
        try {
          observer.disconnect();
        } catch {}
        clearTimeout(idleTimer);
        clearTimeout(maxTimer);
        if (rafId != null) cancelAnimationFrame(rafId);
        resolve({
          settled: true,
          timedOut,
          mutations,
          elapsedMs: Date.now() - started,
        });
      };

      const scheduleIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          rafId = requestAnimationFrame(() => finish(false));
        }, idleMs);
      };

      const observer = new MutationObserver((records) => {
        mutations += records.length;
        scheduleIdle();
      });

      try {
        observer.observe(document.documentElement || document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true,
        });
      } catch {
        return finish(false);
      }

      scheduleIdle();
      maxTimer = setTimeout(() => finish(true), maxMs);
    });
  }

  function wait(opts = {}) {
    const timeoutMs = Math.min(Math.max(Number(opts.timeoutMs) || 10000, 100), 60000);
    if (opts.ms != null && !opts.selector && !opts.text && !opts.domIdleMs) {
      return new Promise((resolve) =>
        setTimeout(() => resolve({ waited: true, ms: opts.ms }), opts.ms),
      );
    }

    if (opts.domIdleMs) {
      const idleTarget = Math.min(Math.max(Number(opts.domIdleMs), 100), 5000);
      return new Promise((resolve) => {
        let idleTimer = null;
        let maxTimer = null;
        const done = (timedOut) => {
          observer.disconnect();
          clearTimeout(idleTimer);
          clearTimeout(maxTimer);
          resolve({ waited: true, domIdleMs: idleTarget, timedOut });
        };
        const bump = () => {
          clearTimeout(idleTimer);
          idleTimer = setTimeout(() => done(false), idleTarget);
        };
        const observer = new MutationObserver(bump);
        observer.observe(document.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
        });
        bump();
        maxTimer = setTimeout(() => done(true), timeoutMs);
      });
    }

    return new Promise((resolve, reject) => {
      const started = Date.now();
      const check = () => {
        if (opts.selector) {
          const el = querySelectorDeep(document, opts.selector);
          if (el && isVisible(el)) return { matched: "selector", selector: opts.selector };
        }
        if (opts.text) {
          const bodyText = (document.body?.innerText || "").toLowerCase();
          if (bodyText.includes(opts.text.toLowerCase())) {
            return { matched: "text", text: opts.text };
          }
        }
        return null;
      };

      const initial = check();
      if (initial) return resolve({ waited: true, elapsedMs: 0, ...initial });

      const interval = setInterval(() => {
        const hit = check();
        if (hit) {
          clearInterval(interval);
          resolve({ waited: true, elapsedMs: Date.now() - started, ...hit });
        } else if (Date.now() - started >= timeoutMs) {
          clearInterval(interval);
          reject(
            new Error(
              `Timed out after ${timeoutMs}ms waiting for ${
                opts.selector ? `selector '${opts.selector}'` : `text '${opts.text}'`
              }`,
            ),
          );
        }
      }, 100);
    });
  }

  function readStorage(opts = {}) {
    const out = {};
    if (opts.includeLocalStorage !== false) {
      const ls = {};
      for (let i = 0; i < Math.min(window.localStorage.length, 150); i++) {
        const k = window.localStorage.key(i);
        const v = window.localStorage.getItem(k);
        ls[k] = v && v.length > 500 ? v.slice(0, 500) + "…[truncated]" : v;
      }
      out.localStorage = ls;
    }
    if (opts.includeSessionStorage) {
      const ss = {};
      for (let i = 0; i < Math.min(window.sessionStorage.length, 150); i++) {
        const k = window.sessionStorage.key(i);
        const v = window.sessionStorage.getItem(k);
        ss[k] = v && v.length > 500 ? v.slice(0, 500) + "…[truncated]" : v;
      }
      out.sessionStorage = ss;
    }
    return out;
  }

  function resolveFileInputElement(candidate) {
    if (!candidate) return null;
    if (candidate.tagName === "INPUT" && (candidate.type || "").toLowerCase() === "file") {
      return candidate;
    }
    if (candidate.tagName === "LABEL") {
      if (candidate.htmlFor) {
        const rootNode = candidate.getRootNode ? candidate.getRootNode() : document;
        const byFor =
          (rootNode && typeof rootNode.getElementById === "function"
            ? rootNode.getElementById(candidate.htmlFor)
            : null) || document.getElementById(candidate.htmlFor);
        if (byFor && byFor.tagName === "INPUT" && (byFor.type || "").toLowerCase() === "file") {
          return byFor;
        }
      }
      const nested = querySelectorDeep(candidate, 'input[type="file"]');
      if (nested) return nested;
    }
    const childInput = querySelectorDeep(candidate, 'input[type="file"]');
    if (childInput) return childInput;
    return candidate;
  }

  function tagFileInput({ ref, selector, uploadId } = {}) {
    if (!uploadId) throw new Error("tagFileInput requires uploadId");
    const { el: baseEl, healed, healScore } = resolveTarget({ ref, selector });
    const el = resolveFileInputElement(baseEl);
    if (!el) {
      return { tagged: false, error: `Could not locate file input for ref [${ref}]` };
    }
    el.setAttribute("data-ag-upload-id", String(uploadId));
    return {
      tagged: true,
      tagName: el.tagName,
      type: el.type || "",
      ...(healed ? { healed: true, healScore } : {}),
    };
  }

  function finalizeFileInput({ uploadId, selector, dispatchEvents = true } = {}) {
    const sel = uploadId ? `[data-ag-upload-id="${uploadId}"]` : selector;
    if (!sel) return { found: false };
    const el = querySelectorDeep(document, sel);
    if (!el) return { found: false };
    if (uploadId) el.removeAttribute("data-ag-upload-id");
    if (dispatchEvents) {
      el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    }
    return { found: true, tagName: el.tagName };
  }

  window.__AG_ENGINE__ = {
    snapshot,
    find,
    showAnnotations,
    clearAnnotations,
    readPage,
    getElementPoint,
    inspectRisk,
    resolveElement,
    tagFileInput,
    finalizeFileInput,
    hover,
    dragSynthetic,
    click,
    typeText,
    selectOption,
    pressKey,
    scroll,
    assertText,
    wait,
    waitForSettle,
    readStorage,
    discoverDeclarativeWebMcp,
    invokeDeclarativeWebMcp,
  };
})();
