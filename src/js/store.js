// store: everything in db, private under data/users/<uid>/

const store = (() => {
  let db = null;
  let base = null;
  const inflight = new Map(); // path -> { running: Promise, next: data|null }

  function init(dbNs, uid) {
    db = dbNs;
    base = "data/users/" + uid + "/profile";
  }

  // One write at a time per document. A write that arrives while one is running replaces
  // any queued write, so only the latest state is sent.
  function write(path, data) {
    const slot = inflight.get(path);
    if (slot) { slot.next = data; return slot.done; }
    const entry = { next: null, done: null };
    entry.done = (async () => {
      let current = data;
      try {
        while (current) {
          await db.doc(path).set(current);
          current = entry.next;
          entry.next = null;
        }
      } finally {
        inflight.delete(path);
      }
    })();
    inflight.set(path, entry);
    return entry.done;
  }

  // Saved documents can come back read-only (frozen), but the page edits plans and progress in place, so hand out plain copies.
  const thaw = (value) => (value == null ? value : JSON.parse(JSON.stringify(value)));
  const plain = (snap) => (snap && snap.exists ? thaw(snap.data()) : null);

  return {
    init,
    async getProfile() { return plain(await db.doc(base).get()); },
    saveProfile(data) { return write(base, data); },
    async listPlans() {
      const [plans, progress] = await Promise.all([
        db.collection(base + "/plans").get(),
        db.collection(base + "/progress").get(),
      ]);
      const prog = new Map(progress.docs.map((d) => [d.id, thaw(d.data())]));
      return plans.docs
        .map((d) => ({ plan: thaw(d.data()), progress: prog.get(d.id) || null }))
        .filter((x) => x.plan && Array.isArray(x.plan.exercises))
        .sort((a, b) => String((b.progress && b.progress.updated_at) || b.plan.created_at).localeCompare(String((a.progress && a.progress.updated_at) || a.plan.created_at)));
    },
    async getPlan(id) { return plain(await db.doc(base + "/plans/" + id).get()); },
    savePlan(plan) { return write(base + "/plans/" + plan.id, plan); },
    async getProgress(id) { return plain(await db.doc(base + "/progress/" + id).get()); },
    saveProgress(id, progress) { return write(base + "/progress/" + id, progress); },
    /**
     * Archive or restore a plan. Its progress is kept either way.
     * id: the plan id. archived: true to archive, false to restore.
     * Returns the saved plan, or null when the plan no longer exists.
     */
    async setArchived(id, archived) {
      // The flag lives on the plan, not the progress: a plan that was never started has no progress doc.
      const path = base + "/plans/" + id;
      const plan = plain(await db.doc(path).get());
      if (!plan) return null;
      if (archived) plan.archived_at = new Date().toISOString();
      else delete plan.archived_at;
      // A full set through write(), not update(): it keeps the one-write-per-document queue in charge of this path.
      await write(path, plan);
      return plan;
    },
    /**
     * Give a plan the learner's own name, or take it away.
     * id: the plan id. name: the new name; blank, or the same as the topic, removes it.
     * Returns the saved plan, or null when the plan no longer exists.
     */
    async renamePlan(id, name) {
      const path = base + "/plans/" + id;
      const plan = plain(await db.doc(path).get());
      if (!plan) return null;
      // Kept apart from topic: Claude reads topic when writing lessons and when picking unpracticed topics.
      const clean = String(name || "").replace(/\s+/g, " ").trim().slice(0, PLAN_NAME_MAX).trim();
      if (clean && clean !== plan.topic) plan.name = clean;
      else delete plan.name;
      await write(path, plan);
      return plan;
    },
    // Progress goes first: a plan whose progress delete failed would show up again as unstarted.
    async deletePlan(id) {
      await db.doc(base + "/progress/" + id).delete();
      await db.doc(base + "/plans/" + id).delete();
    },
  };
})();

const PLAN_NAME_MAX = 80;

// What the learner sees a plan called.
const planName = (plan) => plan.name || plan.topic;

const isArchived = (plan) => !!(plan && plan.archived_at);

/**
 * Split listPlans() entries into the active list and the archive.
 * Active keeps listPlans' order (latest activity first); the archive is newest archived first.
 */
function splitArchived(entries) {
  const active = entries.filter((x) => !isArchived(x.plan));
  const archived = entries.filter((x) => isArchived(x.plan))
    .sort((a, b) => String(b.plan.archived_at).localeCompare(String(a.plan.archived_at)));
  return { active, archived };
}

function dbErrorMessage(e) {
  const code = e && e.code;
  dbg.log("db_error", { code: code || null, message: (e && e.message) || String(e) });
  if (code === "quota_exceeded") return "Storage is full. Your latest change was not saved.";
  if (code === "not_granted" || code === "revoked") return "This page lost access to your saved data. Reload to allow it again.";
  if (code === "unavailable" || code === "resource_exhausted") return "Saving failed for a moment. Your next change will try again.";
  // Also what a Viewer or Commenter gets for any write, since view-level access never writes.
  if (code === "invalid_argument") return "Saving was refused. If your access to this page is Viewer or Commenter, ask the owner for Contributor access, then reload.";
  return "Saving failed: " + ((e && e.message) || String(e));
}
