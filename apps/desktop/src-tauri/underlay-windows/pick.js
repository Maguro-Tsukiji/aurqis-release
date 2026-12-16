// Evaluated in an isolated world of the page. Resolves with a description of
// the clicked element, or null when the user cancels.
(() => {
  globalThis.__aurqisPickCancel?.();
  const cut = (text, limit) => text.length > limit ? text.slice(0, limit) + "…" : text;

  function deepest(x, y, shield) {
    let found = document.elementsFromPoint(x, y).find(el => el !== shield);
    while (found?.shadowRoot) {
      const inner = found.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === found) break;
      found = inner;
    }
    return found ?? null;
  }

  function step(el) {
    const tag = CSS.escape(el.localName);
    for (const name of ["data-testid", "data-test", "name"]) {
      const value = el.getAttribute(name);
      if (value && value.length <= 80) return `${tag}[${name}=${JSON.stringify(value)}]`;
    }
    const twins = [...(el.parentNode?.children ?? [])].filter(other => other.localName === el.localName);
    return twins.length > 1 ? `${tag}:nth-of-type(${twins.indexOf(el) + 1})` : tag;
  }

  function selectorOf(el) {
    const root = el.getRootNode();
    const unique = selector => { try { return root.querySelectorAll(selector).length === 1; } catch { return false; } };
    const parts = [];
    for (let node = el; node; node = node.parentElement) {
      if (node.id && unique("#" + CSS.escape(node.id))) { parts.unshift("#" + CSS.escape(node.id)); break; }
      parts.unshift(step(node));
      if (unique(parts.join(" > "))) break;
    }
    const own = parts.join(" > ");
    return root.host ? `${selectorOf(root.host)} >>> ${own}` : own;
  }

  function describe(el) {
    const box = el.getBoundingClientRect();
    const computed = getComputedStyle(el);
    const styles = {};
    for (const name of ["display", "position", "color", "background-color", "font-size", "font-weight",
      "line-height", "padding", "margin", "border", "border-radius", "gap"]) {
      const value = computed.getPropertyValue(name);
      if (value && !/^(none|normal|auto|static|0px|0px none .*|rgba\(0, 0, 0, 0\))$/.test(value)) styles[name] = cut(value, 120);
    }
    return {
      tag: el.localName,
      selector: cut(selectorOf(el), 600),
      text: cut((el.innerText ?? el.textContent ?? "").trim().replace(/\s+/g, " "), 300),
      html: cut(el.outerHTML, 1500),
      styles,
      rect: { x: box.x, y: box.y, width: box.width, height: box.height },
      viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
      url: cut(location.href, 2000),
      title: cut(document.title, 200),
    };
  }

  return new Promise((resolve, reject) => {
    const shield = document.createElement("div");
    const shadow = shield.attachShadow({ mode: "closed" });
    const frame = document.createElement("div");
    const label = document.createElement("div");
    Object.assign(shield.style, { all: "initial", position: "fixed", inset: "0", width: "100vw", height: "100vh",
      margin: "0", padding: "0", border: "0", background: "transparent", cursor: "crosshair", zIndex: "2147483647" });
    Object.assign(frame.style, { position: "fixed", boxSizing: "border-box", border: "2px solid #2f7cf6",
      background: "rgba(47,124,246,.16)", borderRadius: "2px", pointerEvents: "none", display: "none" });
    Object.assign(label.style, { position: "fixed", font: "12px/1.5 system-ui,sans-serif", color: "#fff", background: "#1f5fd0",
      padding: "1px 7px", borderRadius: "4px", pointerEvents: "none", display: "none", whiteSpace: "nowrap" });
    shadow.append(frame, label);
    // A modal dialog makes everything outside it inert, so join the topmost one.
    const modal = [...document.querySelectorAll("dialog:modal")].at(-1);
    (modal ?? document.documentElement).append(shield);
    try { shield.popover = "manual"; shield.showPopover(); } catch { /* z-index still applies */ }

    let current = null;
    let done = false;
    function finish(target) {
      if (done) return;
      done = true;
      delete globalThis.__aurqisPickCancel;
      removeEventListener("keydown", onKey, true);
      shield.remove(); // Before describing: it may sit inside the picked element.
      let value = null;
      try { value = target && describe(target); } catch (error) { reject(error); }
      // Capturing forces a new frame without the highlight. Do not wait for one
      // here: an idle page may not produce any animation frame.
      setTimeout(() => resolve(value), 0);
    }
    function show(event) {
      current = deepest(event.clientX, event.clientY, shield);
      if (!current) return;
      const box = current.getBoundingClientRect();
      Object.assign(frame.style, { display: "block", left: box.x + "px", top: box.y + "px", width: box.width + "px", height: box.height + "px" });
      label.textContent = `${current.localName}  ${Math.round(box.width)} × ${Math.round(box.height)}`;
      Object.assign(label.style, { display: "block", left: Math.max(2, Math.min(box.x, innerWidth - 150)) + "px",
        top: (box.y > 26 ? box.y - 24 : Math.min(box.bottom + 4, innerHeight - 24)) + "px" });
    }
    function onKey(event) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      finish(null);
    }
    for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "contextmenu"]) {
      shield.addEventListener(type, event => { event.preventDefault(); event.stopPropagation(); });
    }
    shield.addEventListener("mousemove", show);
    shield.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      show(event);
      finish(current);
    });
    addEventListener("keydown", onKey, true);
    globalThis.__aurqisPickCancel = () => finish(null);
  });
})()
