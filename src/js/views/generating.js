/** topic: the learner's topic, or null to have Claude pick one they have not practiced in this language. */
async function startGeneration(topic, level, count, language) {
  const lang = LANGS[language] || LANGS.python;
  const pick = !topic;
  // Archived plans count too: the learner did practice them.
  const practiced = pick ? (S.plans || []).filter((x) => langOf(x.plan).id === lang.id).map((x) => x.plan.topic).slice(0, 80) : null;
  dbg.log("view", { view: "generating", topic, pick, level, count, language: lang.id });
  renderRuntimeChip(false);
  const controller = new AbortController();
  let phase = "ai";
  S.gen = { topic: topic || "Claude picks a topic", pick, level, count, language: lang.id, controller, steps: [{ label: (pick ? "Claude picks a new topic and writes " : "Claude writes ") + count + " exercises", sub: "Waiting for Claude", state: "active" }], error: null };
  setCrumb(pick ? "New plan" : "New plan: " + topic);
  renderGenerating();
  try {
    // Without a working runtime no exercise can be checked, so do not spend a Claude call on the plan.
    if (langDown(lang)) throw { code: "runtime", message: lang.label + " could not load, so exercises cannot be checked. " + lang.runner.status.detail };
    let chars = 0;
    const raw = await ai.generatePlan(lang, topic, level, count, {
      signal: controller.signal,
      onText: ({ text }) => {
        chars = text.length;
        S.gen.steps[0].sub = "Writing… " + chars.toLocaleString() + " characters so far";
        renderGenerating();
      },
    }, practiced);
    if (S.gen.controller !== controller) return;
    if (pick && raw && raw.topic) {
      S.gen.topic = String(raw.topic).slice(0, 200);
      setCrumb("New plan: " + S.gen.topic);
    }
    if (raw && raw.not_a_topic) throw notATopicError();
    if (raw && raw.unsupported_package) throw unsupportedPackageError(lang, raw);
    const n = raw && Array.isArray(raw.exercises) ? raw.exercises.length : 0;
    const nl = raw && Array.isArray(raw.lessons) ? raw.lessons.length : 0;
    S.gen.steps[0] = { label: "Claude wrote " + (nl ? nl + " lessons and " : "") + n + " exercises", sub: (raw && raw.summary) || "", state: "done" };
    renderGenerating();
    await lang.runner.whenReady().catch(() => { throw { code: "runtime", message: lang.label + " could not load, so exercises cannot be checked. " + lang.runner.status.detail }; });
    const { exercises, lessons } = await validatePlan(lang, raw, level, (i, state, label, sub) => {
      S.gen.steps[i + 1] = { label: label, sub, state };
      renderGenerating();
    }, controller.signal);
    if (S.gen.controller !== controller) return;
    if (exercises.length < MIN_EXERCISES) {
      throw { code: "too_few", message: `Only ${exercises.length} of ${n} exercises passed the checks. That is too few for a plan.` };
    }
    const plan = {
      id: newId("p"),
      topic: String(raw.topic || topic || "Practice").slice(0, 200),
      level,
      language: lang.id,
      summary: String(raw.summary || ""),
      lessons,
      exercises,
      created_at: new Date().toISOString(),
    };
    const progress = newProgress(plan);
    phase = "save";
    await store.savePlan(plan);
    await store.saveProgress(plan.id, progress);
    store.saveProfile({ last_plan_id: plan.id, updated_at: new Date().toISOString() }).catch(() => {});
    S.gen = null;
    openPlan(plan, progress);
  } catch (e) {
    if (!S.gen || S.gen.controller !== controller) return;
    if (e && e.code === "cancelled") { goHome(); return; }
    if (e && (e.code === "unsupported" || e.code === "not_a_topic")) {
      S.gen.steps[0] = { label: "No plan written", sub: "", state: "fail" };
      S.gen.unsupported = e.code;
    }
    if (e && (e.code === "too_few" || e.code === "runtime" || e.code === "unsupported" || e.code === "not_a_topic")) S.gen.error = e.message;
    else S.gen.error = phase === "save" ? dbErrorMessage(e) : aiErrorMessage(e);
    if (e && e.code === "not_granted") ai.init(null);
    renderGenerating();
  }
}

function renderGenerating() {
  const g = S.gen;
  if (!g) return;
  viewEl.textContent = "";
  const steps = h("ol", { class: "steps" }, g.steps.filter(Boolean).map((s) =>
    h("li", { class: s.state },
      h("span", { class: "mark", "aria-hidden": "true", text: s.state === "done" ? "✓" : s.state === "fail" ? "✗" : "…" }),
      h("div", {}, h("div", { text: s.label }), s.sub ? h("div", { class: "sub", text: s.sub }) : null),
    ),
  ));
  viewEl.append(h("div", { class: "gen" },
    h("div", { class: "stack", style: "gap: 6px" },
      h("p", { class: "eyebrow", text: LANGS[g.language].label + " · " + g.level + " · " + g.count + " exercises" }),
      h("h1", { text: g.topic }),
    ),
    h("div", { class: "panel" }, steps),
    g.error
      ? h("div", { class: "stack" },
          h("div", { class: "notice bad", text: g.error }),
          h("div", { class: "row" },
            // Retrying the same topic would only be refused again.
            g.unsupported ? null : h("button", { class: "btn", type: "button", onclick: () => startGeneration(g.pick ? null : g.topic, g.level, g.count, g.language), disabled: !ai.available || langDown(LANGS[g.language]), text: "Try again" }),
            g.unsupported === "not_a_topic" ? h("button", { class: "btn", type: "button", onclick: () => editPrompt(g), text: "Edit prompt" }) : null,
            h("button", { class: "btn secondary", type: "button", onclick: () => goHome(), text: "Back to plans" }),
          ))
      : h("div", { class: "row" }, h("button", { class: "btn secondary", type: "button", onclick: () => { g.controller.abort(); goHome(); }, text: "Cancel" })),
  ));
}

// How each language explains a refused library: the kind of topic to try instead, and why it cannot run.
const UNSUPPORTED_TEXT = {
  python: { scope: "standard library", why: (pkg) => "The " + pkg + " package is not available here. CodingHost runs Python in your browser with only the standard library" },
  javascript: { scope: "core JavaScript", why: (pkg) => pkg + " is not available here. CodingHost runs plain JavaScript in your browser, without libraries, the DOM or Node.js" },
  c: { scope: "standard C", why: (pkg) => pkg + " is not available here. CodingHost compiles C in your browser with only the C standard library, without POSIX calls, threads, files or other libraries" },
};

function unsupportedPackageError(lang, raw) {
  const pkg = String(raw.unsupported_package).slice(0, 60);
  const text = UNSUPPORTED_TEXT[lang.id] || UNSUPPORTED_TEXT.python;
  const suggestion = raw.suggestion ? " Try a " + text.scope + " topic instead, for example: " + String(raw.suggestion).slice(0, 120) + "." : "";
  const why = text.why(pkg);
  return { code: "unsupported", message: why + ", so it cannot build a plan about " + pkg + "." + suggestion };
}

function notATopicError() {
  return { code: "not_a_topic", message: "I didn't understand that. I cannot create a lesson for you using the input you gave me. Please edit the prompt and try again." };
}

// goHome clears S.gen, so the form values travel through S.draft instead.
function editPrompt(g) {
  S.draft = { topic: g.pick ? "" : g.topic, level: g.level, count: g.count, language: g.language };
  goHome();
}
