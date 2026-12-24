const S = {
  caps: null,
  uid: null,
  blocked: null,       // reason string when the page cannot work
  plans: null,         // [{plan, progress}] or null while loading
  plan: null,
  progress: null,
  index: 0,
  lesson: null,        // index of the lesson on screen, or null while an exercise is
  lastRun: {},         // ex id -> harness result (session only)
  hints: {},           // ex id -> [{level, question, text, streaming, error}]
  confirm: null,       // "reset" | "solution" | null
  showSolution: {},    // ex id -> true
  lessonSeen: {},      // lesson id -> furthest page index opened this session
  tutorOpen: {},       // ex id -> true once "Ask the tutor" opened the question field
  outTab: "tests",     // "tests" | "output": the tab shown in the tray under the editor
  running: false,
  helping: false,
  reviews: {},         // ex id -> {text, streaming, error} for the review being fetched (saved ones live in progress)
  gen: null,           // generation state
  chip: false,         // runtime chip on screen: lesson and exercise views only
  draft: null,         // {topic, level, count, language} to prefill the new-plan form once
  menu: null,          // plan id whose "⋯" menu is open on home
  undo: null,          // {id, name} of the plan just archived, for the Undo notice
  rename: null,        // {id, value} while a plan's name is being edited on home
  composer: false,     // new-plan box opened on home
  showArchived: false, // Archived tab selected on home
};
let editor = null;
let saveTimer = null;
const viewEl = document.getElementById("view");
const crumbEl = document.getElementById("crumb");

function setCrumb(text) { crumbEl.textContent = text || ""; }

// The chip shows the open plan's runtime, on lesson and exercise screens only.
// show: true or false sets whether it is on screen; omitted, it keeps the current choice (status updates).
function renderRuntimeChip(show) {
  if (show !== undefined) S.chip = !!show && !!S.plan;
  const chip = document.getElementById("py-chip");
  chip.hidden = !S.chip;
  const L = langOf(S.plan);
  const st = L.runner.status;
  chip.className = "chip " + (st.state === "ready" ? "ok" : st.state === "failed" ? "bad" : "warn");
  chip.textContent = L.label + (st.state === "ready" ? " ready" : st.state === "failed" ? " unavailable" : " loading");
  const ready = { python: "Pyodide 0.26.4, " + (st.mode === "worker" ? "Web Worker" : "main thread"), c: "xcc compiler (WebAssembly), Web Worker" };
  chip.title = st.state === "failed" ? st.detail : st.state !== "ready" ? "" : ready[L.id] || "Runs in a Web Worker";
}

// Every runtime that can change state redraws what depends on it: Python and C load in the background.
Object.values(LANGS).forEach((L) => L.runner.onStatus(() => {
  renderRuntimeChip();
  if (S.plan && document.getElementById("actions")) renderActions();
  if (document.getElementById("new-plan")) updateLanguageGate();
}));

document.getElementById("brand").addEventListener("click", () => goHome());
