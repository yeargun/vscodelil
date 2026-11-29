import {
  CONTROLLED_MYERS,
  CONTROLLED_AST,
  SUBLIBRARIES,
  FORENSIC_SUBSYSTEMS,
  FULL_IDE_METRICS,
  REPOS,
  BLOG_MARKDOWN,
} from "./data.js";

// ---- 1. Two-State Dark Mode Toggle (modern-web-guidance: dark-mode-toggle) -----------

const themeMeta = document.querySelector('meta[name="color-scheme"]');
const themeBtn = document.getElementById("theme-toggle");
const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");

function systemScheme() {
  return darkQuery.matches ? "dark" : "light";
}

function getStoredScheme() {
  try {
    const v = localStorage.getItem("color-scheme");
    return v === "light" || v === "dark" ? v : null;
  } catch {
    return null;
  }
}

function applyScheme(stored) {
  themeMeta.content = stored ?? "light dark";
}

if (themeBtn) {
  themeBtn.addEventListener("click", () => {
    const rendered = getStoredScheme() ?? systemScheme();
    const target = rendered === "dark" ? "light" : "dark";
    // Divergence checked only at storage time; returning to OS scheme removes stored key.
    if (target === systemScheme()) {
      try { localStorage.removeItem("color-scheme"); } catch {}
      applyScheme(null);
    } else {
      try { localStorage.setItem("color-scheme", target); } catch {}
      applyScheme(target);
    }
  });
}

window.addEventListener("storage", (e) => {
  if (e.key === "color-scheme") {
    applyScheme(getStoredScheme());
  }
});

// ---- 2. Expand / Collapse All Accordion (modern-web-guidance: accordion) -------------

function toggleAllDetails(accordion, button) {
  const expand = button.getAttribute("aria-expanded") !== "true";
  for (const details of accordion.querySelectorAll(":scope > details")) {
    details.open = expand;
  }
  button.setAttribute("aria-expanded", String(expand));
}

function syncToggleAllButton(accordion) {
  const button = accordion.querySelector('[command="--toggle-all"]');
  if (!button) return;
  const items = accordion.querySelectorAll(":scope > details");
  const allOpen = items.length > 0 && Array.prototype.every.call(items, (d) => d.open);
  button.setAttribute("aria-expanded", String(allOpen));
}

document.addEventListener(
  "command",
  (event) => {
    if (event.command !== "--toggle-all") return;
    toggleAllDetails(event.target, event.source);
  },
  { capture: true }
);

// Feature-detected fallback for browsers without Invoker Commands (`commandfor`).
if (!Object.hasOwn(HTMLButtonElement.prototype, "commandForElement")) {
  document.addEventListener("click", (event) => {
    const btn = event.target.closest('button[command="--toggle-all"]');
    if (!btn) return;
    const targetId = btn.getAttribute("commandfor");
    const target = targetId ? document.getElementById(targetId) : null;
    if (target) toggleAllDetails(target, btn);
  });
}

document.addEventListener(
  "toggle",
  (event) => {
    if (!event.target.matches(".accordion > details")) return;
    syncToggleAllButton(event.target.parentElement);
  },
  { capture: true }
);

// Auto-open a <details> when navigated via hash link (#deep-compiler, etc.)
function openFromHash() {
  const id = location.hash.slice(1);
  if (!id) return;
  const target = document.getElementById(id);
  if (!target) return;
  const details = target.tagName === "DETAILS" ? target : target.closest("details");
  if (details) details.open = true;
}
window.addEventListener("hashchange", openFromHash);
openFromHash();

// ---- 3. Render Verified Tables -------------------------------------------------------

function pill(text, tone = "neutral") {
  const span = document.createElement("span");
  span.className = `pill pill-${tone}`;
  span.textContent = text;
  return span;
}

function td(content, cls = "") {
  const el = document.createElement("td");
  if (cls) el.className = cls;
  if (content instanceof Node) el.appendChild(content);
  else el.textContent = content;
  return el;
}

function thRow(text, sub = "") {
  const el = document.createElement("th");
  el.scope = "row";
  el.textContent = text;
  if (sub) {
    const br = document.createElement("br");
    const small = document.createElement("span");
    small.style.cssText = "font-weight:400;font-size:0.78rem;color:var(--muted)";
    small.textContent = sub;
    el.append(br, small);
  }
  return el;
}

function renderControlledTables() {
  const astBody = document.getElementById("tbl-ast-body");
  if (astBody) {
    for (const r of CONTROLLED_AST) {
      const tr = document.createElement("tr");
      tr.append(
        thRow(r.compiler),
        td(`${r.raw} (${r.dRaw})`, "num"),
        td(`${r.br11} (${r.dBr})`, "num"),
        td(r.ms, "num"),
        td(pill(r.speedup, r.tone), "num")
      );
      astBody.appendChild(tr);
    }
  }
  const myersBody = document.getElementById("tbl-myers-body");
  if (myersBody) {
    for (const r of CONTROLLED_MYERS) {
      const tr = document.createElement("tr");
      tr.append(
        thRow(r.compiler),
        td(`${r.raw} (${r.dRaw})`, "num"),
        td(`${r.br11} (${r.dBr})`, "num"),
        td(r.ms, "num"),
        td(r.note)
      );
      myersBody.appendChild(tr);
    }
  }
}

function renderSublibs(query = "") {
  const tbody = document.getElementById("tbl-sublibs-body");
  const countEl = document.getElementById("sublib-count");
  if (!tbody) return;
  tbody.textContent = "";
  const q = query.trim().toLowerCase();
  const rows = q
    ? SUBLIBRARIES.filter(
        (r) =>
          r.name.toLowerCase().includes(q) ||
          r.upstream.toLowerCase().includes(q) ||
          r.note.toLowerCase().includes(q)
      )
    : SUBLIBRARIES;

  for (const r of rows) {
    const tr = document.createElement("tr");
    tr.append(
      thRow(r.name, r.upstream),
      td(r.lilJs, "num"),
      td(r.upJs, "num"),
      td(pill(`${r.dRaw} / ${r.dBr}`, r.tone), "num"),
      td(r.runtime, "num"),
      td(pill(r.speedup, r.tone), "num"),
      td(r.note)
    );
    tbody.appendChild(tr);
  }

  if (!q) {
    const sum = document.createElement("tr");
    sum.className = "summary-row";
    sum.append(
      thRow("Σ 14 High-Parity Libraries", "Excludes partial-scope monacolil"),
      td("1,518.2 / 447.2 KB", "num"),
      td("2,029.0 / 598.4 KB", "num"),
      td(pill("-25.2% / -25.3%", "good"), "num"),
      td("14/14 eq=true", "num"),
      td(pill("1.0× – 2.1×", "good"), "num"),
      td("JS-only minified bytes (WASM & native binaries strictly separated)")
    );
    tbody.appendChild(sum);
  }

  if (countEl) {
    countEl.textContent = q ? `Showing ${rows.length} of ${SUBLIBRARIES.length} entries` : "14 high-parity packages + 1 partial-scope caveat";
  }
}

function renderForensicTable() {
  const tbody = document.getElementById("tbl-forensic-body");
  if (!tbody) return;
  for (const r of FORENSIC_SUBSYSTEMS) {
    const tr = document.createElement("tr");
    tr.append(
      thRow(r.name, r.files),
      td(r.naive, "num"),
      td(r.ownBytes, "num"),
      td(pill(r.equalWork, r.tone), "num"),
      td(r.why)
    );
    tbody.appendChild(tr);
  }
}

function renderFullIdeTable() {
  const tbody = document.getElementById("tbl-ide-body");
  if (!tbody) return;
  for (const r of FULL_IDE_METRICS) {
    const tr = document.createElement("tr");
    tr.append(
      thRow(r.metric),
      td(r.lil, "num"),
      td(r.up, "num"),
      td(pill(r.delta, r.tone), "num")
    );
    tbody.appendChild(tr);
  }
}

function renderRepos() {
  const grid = document.getElementById("repo-grid");
  if (!grid) return;
  for (const r of REPOS) {
    const a = document.createElement("a");
    a.className = "repo-pill";
    a.href = `https://github.com/${r.name}`;
    a.target = "_blank";
    a.rel = "noopener";
    const strong = document.createElement("strong");
    strong.textContent = r.name;
    const span = document.createElement("span");
    span.textContent = r.desc;
    a.append(strong, span);
    grid.appendChild(a);
  }
}

// ---- 4. Copy Blog Markdown Button ----------------------------------------------------

const copyBtn = document.getElementById("copy-blog-btn");
if (copyBtn) {
  copyBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(BLOG_MARKDOWN);
      const prev = copyBtn.textContent;
      copyBtn.textContent = "Copied Markdown!";
      setTimeout(() => {
        copyBtn.textContent = prev;
      }, 2000);
    } catch {
      copyBtn.textContent = "Copy failed (see docs/BLOG-POST.md)";
    }
  });
}

const filterInput = document.getElementById("sublib-filter");
if (filterInput) {
  filterInput.addEventListener("input", () => renderSublibs(filterInput.value));
}

renderControlledTables();
renderSublibs();
renderForensicTable();
renderFullIdeTable();
renderRepos();
