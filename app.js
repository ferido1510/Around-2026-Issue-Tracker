import { firebaseConfig } from "./firebase-config.js";
import { createDemoStore, createFirebaseStore } from "./store.js";
import { burst, celebrate } from "./celebrate.js";

const DEMO = !firebaseConfig.apiKey || firebaseConfig.apiKey.startsWith("PASTE");

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// The sprint on screen. Every edge in a sprint file blocks: hard / file /
// decision(start) block the start, soft / decision(finish) block the finish,
// and the board treats both as red.
let SPRINTS = [];           // from sprints/index.json
let REPO = "";              // "owner/name" of the app's repository, for links to its pull requests
let sprintId = null;
let PLAN = { rows: [], tasks: {}, edges: [] };
let incoming = new Map();
let outgoing = new Map();
let storyOf = new Map();
let ALL_IDS = [];
let MUST_IDS = [];
let PEOPLE = new Set();     // normalised names of every assignee and reviewer in the sprint
let HAS_ASSIGNED = false;   // the sprint uses the assignee / reviewer flow
let CHAIN = [];             // [{ sprint, plan }] oldest first, ending with this sprint: the earlier ones can carry deferred tasks over
let carryStates = new Map(); // earlier sprint id -> Set of the task ids deferred there (live)
let carryUnsubs = [];
let planSig = "";           // which tasks the board was last built from
const planCache = new Map();
let showCount = 0;
let GRID = null;            // when every task has an assignee: the names on both axes, sorted; else null
let GRID_NO_REVIEW = false; // some tasks have no reviewer (Figma only): the grid gets a "No review" column

function setPlan(plan) {
  PLAN = plan;
  incoming = new Map();
  outgoing = new Map();
  storyOf = new Map();
  for (const id of Object.keys(PLAN.tasks)) { incoming.set(id, []); outgoing.set(id, []); }
  for (const e of PLAN.edges) { incoming.get(e.to).push(e); outgoing.get(e.from).push(e); }
  for (const row of PLAN.rows) for (const id of row.children) storyOf.set(id, row);
  ALL_IDS = Object.keys(PLAN.tasks);
  // Victory needs the must-haves only; should-haves and stretch count for ultra.
  MUST_IDS = ALL_IDS.filter((id) => (PLAN.tasks[id].prio || "must") === "must");
  HAS_ASSIGNED = ALL_IDS.some((id) => PLAN.tasks[id].assignee);
  PEOPLE = new Set(ALL_IDS.flatMap((id) => [PLAN.tasks[id].assignee, PLAN.tasks[id].reviewer]).filter(Boolean).map(norm));
  // With an assignee on every task, the board is a grid: assignees down the side,
  // reviewers along the top, each task in the cell of its pair. The same people are
  // on both axes, so the diagonal is "reviewing yourself". A task with no reviewer
  // goes in an extra "No review" column.
  GRID = ALL_IDS.length && ALL_IDS.every((id) => PLAN.tasks[id].assignee)
    ? [...new Map(ALL_IDS.flatMap((id) => [PLAN.tasks[id].assignee, PLAN.tasks[id].reviewer]).filter(Boolean).map((n) => [norm(n), n])).values()]
        .sort((a, b) => a.localeCompare(b))
    : null;
  GRID_NO_REVIEW = !!GRID && ALL_IDS.some((id) => !PLAN.tasks[id].reviewer);
}

// The tasks a person has (role "assignee") or reviews (role "reviewer"); `person` is a normalised name.
const tasksOf = (role, person) => ALL_IDS.filter((id) => norm(PLAN.tasks[id][role]) === person);
const isPerson = (person) => !isDemo() && !!user && norm(user.name) === person;

// Small localStorage helpers, scoped to the current sprint where it matters.
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private window */ } };
const sprintKey = (name) => `tracker-${name}:${sprintId}`;

let store = null;
let user = null;
let state = new Map();
let live = false;          // true once we receive data we are allowed to see
let unsubscribe = null;
let tipFor = null;          // task ID the tooltip shows
let tipPinned = false;
let lastPointer = "mouse";
let sweeping = false;        // the debug "fill the progress bar" demo is running
let prevStatus = new Map();  // for the pop animation when a box changes colour
let prevLevel = null;       // celebration level at the last render (null = no live data yet)

const LEVELS = ["none", "victory", "ultra"];

// A task's record: what Firestore holds, or, for a task the plan says was closed
// elsewhere (`closedBy`) and that nobody touched on the board, a done record.
const recOf = (id) => state.get(id) ||
  (PLAN.tasks[id]?.closedBy ? { status: "done", name: PLAN.tasks[id].closedBy, closed: true } : undefined);
const isDone = (id) => recOf(id)?.status === "done";
const isDeferred = (id) => recOf(id)?.status === "deferred";

// Deferring: an assignee can put a task off, and bring it back later, as long as
// nothing still open waits on it. A deferred task doesn't count towards the
// sprint's progress or its goals, so a sprint whose other tasks are all done is at 100%.
// The tasks that still wait on `id`: not done and not deferred themselves.
const openDependents = (id) => [...new Set(outgoing.get(id).map((e) => e.to))]
  .filter((to) => !["done", "deferred"].includes(recOf(to)?.status));

// ---------- who is who ----------
//
// A task with an `assignee` and a `reviewer` in its sprint file goes through
// three steps: the assignee starts it and marks it complete (blue), then the
// reviewer approves it (grey). Only approved tasks are done, so only they
// unblock other tasks. A task without an assignee works the old way: anyone
// takes it, anyone marks it done.
//
// The board knows people by the first name on their Google account ("Yiğit
// Kaya" is "Yiğit"), compared without case or accents ("Yigit" matches).

const norm = (s) => String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ı/g, "i").toLowerCase().trim();
const sameName = (a, b) => !!a && !!b && norm(a) === norm(b);
// Demo mode has one fake user, who plays every role so the whole flow can be tried.
const isDemo = () => store?.mode === "demo";
const isAssignee = (t) => !!t.assignee && (isDemo() || (!!user && sameName(user.name, t.assignee)));
const isReviewer = (t) => !!t.reviewer && (isDemo() || (!!user && sameName(user.name, t.reviewer)));
// "Mine": the assignee's task, or for a task with no assignee, whoever took it.
const isMine = (t, rec) => (t.assignee ? isAssignee(t) : !!rec && !!user && rec.uid === user.uid);
// The reviewer approves, but never what they completed themselves.
const canApprove = (t, rec) => isReviewer(t) && (isDemo() || rec?.uid !== user?.uid);
// Admins can close any task, for when its assignee and reviewer can't be reached. This
// decides who sees the button; Firestore only lets these emails do it (isAdmin() in
// firestore.rules, keep the two lists the same). Demo mode has one user, who is an admin.
const ADMIN_EMAILS = ["feritbatuhatip@gmail.com"];
const isAdminUser = () => isDemo() || (!!user?.email && ADMIN_EMAILS.includes(user.email.toLowerCase()));
// Signed in under a name that isn't in this sprint's plan at all.
const isStranger = () => !!user && !isDemo() && PEOPLE.size > 0 && !PEOPLE.has(norm(user.name));

function info(id) {
  const s = recOf(id);
  const unmet = incoming.get(id).filter((e) => !isDone(e.from));
  // An edge that blocks the start (hard, file, decision · start) keeps the box red. One that blocks
  // the finish (soft, decision · finish) doesn't: you can start against the placeholder, but the
  // task can only be completed once its blocker is done.
  const startBlocks = unmet.filter((e) => e.blocks !== "finish");
  const finishBlocks = unmet.filter((e) => e.blocks === "finish");
  const waiting = outgoing.get(id).filter((e) => !isDone(e.to));
  let status;
  if (s?.status === "done") status = "done";
  else if (s?.status === "deferred") status = "deferred";
  else if (s?.status === "review") status = "review";
  else if (s?.status === "in-progress") status = "progress";
  else if (startBlocks.length) status = "blocked";
  else status = "free";
  // The warning sign marks free tasks that other open tasks wait on.
  return { status, rec: s, unmet, startBlocks, finishBlocks, waiting, blocking: status === "free" && waiting.length > 0 };
}

const STATUS_LABEL = { blocked: "Blocked", free: "Free", progress: "In progress", review: "In review", deferred: "Deferred", done: "Done" };

// ---------- board ----------

function buildGrid() {
  const boxCount = { n: 0 };
  // A column per reviewer who has something to review (none of them, until reviewers are picked), and one for "No review".
  const reviewers = GRID.filter((name) => ALL_IDS.some((id) => sameName(PLAN.tasks[id].reviewer, name)));
  const cols = [...reviewers.map((name) => ({ name })), ...(GRID_NO_REVIEW ? [{ name: "No review", none: true }] : [])];
  let html = `<thead><tr><th class="corner" scope="col"><span>Assignee ↓</span><span>Reviewer →</span></th>`;
  for (const c of cols) {
    html += `<th scope="col" class="colhead person${c.none ? " none" : ""}" data-person="${c.none ? "" : esc(norm(c.name))}"><b class="pname">${esc(c.name)}</b><i class="pcount"></i></th>`;
  }
  html += `</tr></thead><tbody>`;
  for (const a of GRID) {
    html += `<tr data-person="${esc(norm(a))}"><th scope="row" class="rowhead person">
      <span class="rtop"><span class="rid">${esc(a)}</span></span>
      <span class="rprog"><span class="rbar"><i></i></span><span class="rcount"></span></span></th>`;
    for (const c of cols) {
      const ids = ALL_IDS.filter((id) => sameName(PLAN.tasks[id].assignee, a) &&
        (c.none ? !PLAN.tasks[id].reviewer : sameName(PLAN.tasks[id].reviewer, c.name)));
      const boxes = ids.map((id) =>
        `<button type="button" class="box" data-id="${esc(id)}" style="--i:${boxCount.n++}" aria-describedby="tip"></button>`).join("");
      const self = !c.none && sameName(a, c.name);
      html += `<td class="${self ? "self" : "cell"}${ids.length ? "" : " empty"}"${self && !ids.length ? ` aria-hidden="true"` : ""}>` +
        (ids.length ? `<div class="cellbox">${boxes}</div>` : "") + `</td>`;
    }
    html += `</tr>`;
  }
  $("board").innerHTML = html + `</tbody>`;
}

function buildBoard() {
  $("board").classList.toggle("grid", !!GRID);
  $("board").setAttribute("aria-label", GRID
    ? "Tasks by assignee (rows) and reviewer (columns)"
    : "Tasks by issue (rows) and sub-issue (columns)");
  if (GRID) return buildGrid();
  const cols = Math.max(...PLAN.rows.map((r) => r.children.length));
  let html = `<thead><tr><th class="corner" scope="col"><span>Issue</span><span>Sub-issue →</span></th>`;
  for (let i = 1; i <= cols; i++) html += `<th scope="col" class="colhead"><span>${i}</span></th>`;
  html += `</tr></thead><tbody>`;
  let n = 0;
  for (const row of PLAN.rows) {
    html += `<tr data-row="${esc(row.id)}"><th scope="row" class="rowhead${row.prio === "stretch" ? " stretch" : ""}">
      <span class="rtop"><span class="rid">${esc(row.id)}</span><span class="rtitle">${esc(row.title)}</span></span>
      <span class="rprog"><span class="rbar"><i></i></span><span class="rcount"></span></span></th>`;
    for (let i = 0; i < cols; i++) {
      const id = row.children[i];
      html += id
        ? `<td><button type="button" class="box" data-id="${esc(id)}" style="--i:${n++}" aria-describedby="tip"></button></td>`
        : `<td class="empty"></td>`;
    }
    html += `</tr>`;
  }
  $("board").innerHTML = html + `</tbody>`;
}

function renderBoard() {
  const counts = { blocked: 0, free: 0, progress: 0, review: 0, deferred: 0, done: 0 };
  for (const btn of document.querySelectorAll(".board .box")) {
    const id = btn.dataset.id;
    const t = PLAN.tasks[id];
    const { status, rec, startBlocks, blocking } = info(id);
    counts[status]++;
    const mine = status === "progress" && isMine(t, rec);
    const needsMe = status === "review" && canApprove(t, rec);
    btn.className = `box s-${status}` +
      (blocking ? " blocking" : "") +
      (mine ? " mine" : "") +
      (needsMe ? " needs-me" : "") +
      (t.carriedFrom ? " carried" : "") +
      (status === "progress" && startBlocks.length ? " stale" : "") +
      (t.prio === "stretch" ? " stretch" : "");
    if (live && prevStatus.has(id) && prevStatus.get(id) !== status) {
      btn.classList.add("pop");
      btn.addEventListener("animationend", () => btn.classList.remove("pop"), { once: true });
    }
    if (live) prevStatus.set(id, status);
    const who = boxWho(t, status, rec, mine);
    btn.innerHTML = `<span class="bid">${esc(id)}</span>` +
      (who ? `<span class="who">${esc(who)}</span>` : "") +
      (blocking ? `<span class="warn" aria-hidden="true"></span>` : "");
    btn.setAttribute("aria-label", `${id}: ${t.title}. ${STATUS_LABEL[status]}` +
      (t.assignee ? `, assigned to ${t.assignee}${t.reviewer ? `, reviewed by ${t.reviewer}` : ", no review"}` : status === "progress" ? `, ${rec.name}` : "") +
      (needsMe ? ", waiting for your review" : "") + (blocking ? ", other tasks wait on it" : ""));
  }
  for (const tr of document.querySelectorAll(".board tbody tr")) {
    // A row is an issue, or in the grid an assignee: its progress is done / all of its tasks.
    // (Deferred tasks aren't counted.)
    const ids = (GRID ? tasksOf("assignee", tr.dataset.person) : PLAN.rows.find((r) => r.id === tr.dataset.row).children).filter((id) => !isDeferred(id));
    const done = ids.filter(isDone).length;
    tr.querySelector(".rbar i").style.width = ids.length ? `${(100 * done) / ids.length}%` : "0%";
    tr.querySelector(".rcount").textContent = ids.length ? `${done}/${ids.length}` : "–";
    tr.classList.toggle("complete", live && ids.length > 0 && done === ids.length);
    if (GRID) tr.classList.toggle("me", isPerson(tr.dataset.person));
  }
  // A column is a reviewer: tasks approved / tasks they review, and how many wait for them.
  for (const th of document.querySelectorAll(".board .colhead.person")) {
    const ids = tasksOf("reviewer", th.dataset.person).filter((id) => !isDeferred(id));
    const done = ids.filter(isDone).length;
    const waiting = ids.filter((id) => state.get(id)?.status === "review").length;
    th.querySelector(".pcount").textContent = ids.length ? `${done}/${ids.length}${waiting ? ` · ${waiting} ⧗` : ""}` : "–";
    th.title = th.classList.contains("none")
      ? `${ids.length} task${ids.length === 1 ? "" : "s"} with no reviewer (Figma only): the assignee marks them done, ${done} done`
      : `${th.querySelector(".pname").textContent} reviews ${ids.length} task${ids.length === 1 ? "" : "s"}: ${done} approved` +
        (waiting ? `, ${waiting} waiting for review` : "");
    th.classList.toggle("me", isPerson(th.dataset.person));
  }
  renderProgress(counts);
  renderLeaderboard();
  if (tipFor) renderTip();
}

// The small label under a box's ID: who has it.
function boxWho(t, status, rec, mine) {
  if (GRID) return "";      // the grid already says who: the row is the assignee, the column the reviewer
  if (!t.assignee) return status === "progress" ? (mine ? "you" : rec.name) : "";
  if (status === "done") return "";
  if (status === "review") return `→ ${isReviewer(t) && !isDemo() ? "you" : t.reviewer}`;
  return isAssignee(t) && !isDemo() ? "you" : t.assignee;
}

// ---------- progress and celebrations ----------

function renderProgress(counts) {
  if (sweeping) return;       // the debug demo owns the bar for a few seconds
  const total = ALL_IDS.length - counts.deferred;      // deferred tasks are deducted
  const pct = live && total ? Math.round((100 * counts.done) / total) : 0;
  $("pct").textContent = live ? pct : "–";
  // One rounded bar holding two bands: done, then in progress. The done band's
  // gradient is scaled to the whole track so a short bar shows its start, not
  // the full gradient squeezed in.
  const done = live ? counts.done : 0;
  const filled = done + (live ? counts.progress + counts.review : 0);
  // A bar with anything in it is at least as wide as it is tall, so a single
  // task shows as a round stub rather than an oval.
  $("barValue").style.width = filled && total ? `max(var(--bar-h), ${(100 * filled) / total}%)` : "0%";
  $("barDone").style.width = filled ? `${(100 * done) / filled}%` : "0%";
  $("barProg").style.width = filled ? `${(100 * (filled - done)) / filled}%` : "0%";
  $("barDone").style.setProperty("--track-scale", done ? String(total / done) : "1");
  $("bar").setAttribute("aria-valuenow", String(pct));
  $("bar").classList.toggle("full", live && total > 0 && counts.done === total);
  $("progressMeta").textContent = live
    ? `${counts.done} of ${total} tasks done${counts.progress ? ` · ${counts.progress} in progress` : ""}${counts.review ? ` · ${counts.review} in review` : ""}${counts.deferred ? ` · ${counts.deferred} deferred` : ""}`
    : "Sign in to see progress";

  const mustIds = MUST_IDS.filter((id) => !isDeferred(id));
  const mustDone = mustIds.filter(isDone).length;
  $("goalMustCount").textContent = `${live ? mustDone : 0}/${mustIds.length}`;
  $("goalAllCount").textContent = `${live ? counts.done : 0}/${total}`;
  const level = !live ? 0 : total > 0 && counts.done === total ? 2 : mustIds.length > 0 && mustDone === mustIds.length ? 1 : 0;
  $("goalMust").disabled = level < 1;
  $("goalAll").disabled = level < 2;
  $("goalMust").classList.toggle("won", level >= 1);
  $("goalAll").classList.toggle("won", level >= 2);
  $("goalMust").title = level >= 1 ? "Play the victory again" : "Finish every must-have task";
  $("goalAll").title = level >= 2 ? "Play the ultra victory again" : "Finish every task, should-haves and stretch included";

  for (const [k, n] of Object.entries({ Blocked: counts.blocked, Free: counts.free, Progress: counts.progress, Review: counts.review, Done: counts.done, Deferred: counts.deferred })) {
    $(`n${k}`).textContent = live ? n : "–";
  }

  if (live) checkVictory(level);
}

// Plays when the board reaches a new level while you watch, or on load if this
// browser hasn't seen that level yet. Reopening a task lowers the level, so
// finishing again celebrates again.
function checkVictory(level) {
  const seen = Number(lsGet(sprintKey("celebrated"))) || 0;
  const reached = prevLevel === null ? level > seen : level > prevLevel;
  if (reached && level > 0) celebrate(LEVELS[level]);
  prevLevel = level;
  lsSet(sprintKey("celebrated"), String(level));
  if (level > readUnlocked()) {
    lsSet(sprintKey("unlocked"), String(level));
    renderReplays(true);
  }
}

// Replay buttons appear once a sprint's celebration has been unlocked in this
// browser, and stay even if a task is reopened later.
function readUnlocked() {
  return Number(lsGet(sprintKey("unlocked"))) || 0;
}

function renderReplays(fresh = false) {
  const unlocked = readUnlocked();
  for (const [el, need] of [[$("replayVictory"), 1], [$("replayUltra"), 2]]) {
    const show = unlocked >= need;
    if (show && el.hidden && fresh) {
      el.classList.add("fresh");
      el.addEventListener("animationend", () => el.classList.remove("fresh"), { once: true });
    }
    el.hidden = !show;
  }
}

// ---------- leaderboard ----------

// Everyone who has taken a task in this sprint, ranked by tasks done, then by
// tasks still in the works (in progress or in review). People with the same
// counts share a rank (1, 1, 3).
function renderLeaderboard() {
  const box = $("leaderboard");
  box.hidden = !live;
  if (!live) return;

  const people = new Map();
  for (const [id, rec] of state) {
    if (!PLAN.tasks[id] || !rec?.uid || rec.status === "deferred") continue;
    // Grouped by name, not account, so a task an admin closed counts for the person it was assigned to.
    const key = norm(rec.name) || rec.uid;
    const p = people.get(key) || { uid: rec.uid, key, name: rec.name || "Someone", done: [], progress: [], review: [] };
    if (rec.status === "done") p.done.push(id);
    else if (rec.status === "review") p.review.push(id);
    else if (rec.status === "in-progress") p.progress.push(id);
    people.set(key, p);
  }
  const ranked = [...people.values()].sort((a, b) =>
    b.done.length - a.done.length || (b.progress.length + b.review.length) - (a.progress.length + a.review.length) || a.name.localeCompare(b.name));

  const list = $("lbList");
  if (!ranked.length) {
    list.innerHTML = `<li class="lb-empty">Nobody has taken a task yet. Grab a green box!</li>`;
    return;
  }
  const medals = ["🥇", "🥈", "🥉"];
  let rank = 0;
  list.innerHTML = ranked.map((p, i) => {
    const prev = ranked[i - 1];
    if (!prev || prev.done.length !== p.done.length || prev.progress.length + prev.review.length !== p.progress.length + p.review.length) rank = i + 1;
    const me = user && (p.uid === user.uid || p.key === norm(user.name));
    const hue = [...p.key].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
    const title = [p.done.length ? `Done: ${p.done.join(", ")}` : "", p.review.length ? `In review: ${p.review.join(", ")}` : "",
      p.progress.length ? `In progress: ${p.progress.join(", ")}` : ""]
      .filter(Boolean).join(" · ");
    return `<li class="lb-item${rank === 1 && p.done.length ? " lb-first" : ""}${me ? " lb-me" : ""}" title="${esc(title)}">
      <span class="lb-rank">${p.done.length && rank <= 3 ? medals[rank - 1] : rank}</span>
      <span class="lb-avatar" style="--hue:${hue}">${esc(p.name[0].toUpperCase())}</span>
      <span class="lb-name">${esc(p.name)}${me ? ` <span class="lb-you">you</span>` : ""}</span>
      <span class="lb-count"><b>${p.done.length}</b> done${p.review.length ? `<span class="lb-prog"> · ${p.review.length} in review</span>` : ""}${p.progress.length ? `<span class="lb-prog"> · ${p.progress.length} in progress</span>` : ""}</span>
    </li>`;
  }).join("");
}

// ---------- theme ----------

const THEMES = ["auto", "light", "dark"];
const THEME_ICON = { auto: "🌗", light: "☀️", dark: "🌙" };

function applyTheme(t) {
  if (t === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
  const btn = $("themeBtn");
  btn.textContent = THEME_ICON[t];
  btn.setAttribute("aria-label", `Theme: ${t}. Click to change`);
  btn.title = `Theme: ${t}`;
}

function currentTheme() {
  const t = document.documentElement.dataset.theme;
  return t === "light" || t === "dark" ? t : "auto";
}

function cycleTheme() {
  const next = THEMES[(THEMES.indexOf(currentTheme()) + 1) % THEMES.length];
  applyTheme(next);
  try { localStorage.setItem("tracker-theme", next); } catch { /* ignore */ }
}

// ---------- ID legend ----------

// Fill the "letters after an ID" legend with this sprint's own examples.
function renderIdLegend() {
  const ids = Object.keys(PLAN.tasks);
  const withP = ids.filter((id) => /\dp$/.test(id));
  const parts = ids.filter((id) => /\d[a-oq-z]$/.test(id));
  const show = (el, list) => {
    el.textContent = list.length ? ` In this sprint: ${list.join(", ")}.` : " None in this sprint.";
  };
  show($("suffixP"), withP);
  show($("suffixParts"), parts);
}

// ---------- tooltip ----------

function fmtTime(v) {
  if (!v) return "";
  const d = typeof v.toDate === "function" ? v.toDate() : new Date(v);
  return d.toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" });
}

function kindChip(e) {
  const label = e.kind === "decision" ? `decision · ${e.blocks}` : e.kind;
  return `<span class="chip k-${esc(e.kind)}">${esc(label)}</span>`;
}

function edgeLine(e, otherId, met) {
  const other = PLAN.tasks[otherId];
  // Completed but not approved yet: not met, but on its way.
  const waiting = !met && state.get(otherId)?.status === "review";
  const deferred = !met && state.get(otherId)?.status === "deferred";
  return `<li class="${met ? "met" : waiting ? "review" : deferred ? "deferred" : ""}"${waiting ? ` title="Completed, waiting for its review"` : deferred ? ` title="Deferred"` : ""}>
    <span class="mark">${met ? "✓" : waiting ? "⧗" : deferred ? "‖" : "✗"}</span>
    <span class="eid">${esc(otherId)}</span>${kindChip(e)}
    <span class="etitle">${esc(other.title)}</span>
    <span class="reason">${esc(e.reason)}</span></li>`;
}

function renderTip() {
  const id = tipFor;
  const t = PLAN.tasks[id];
  const row = storyOf.get(id);
  const { status, rec, startBlocks, finishBlocks } = info(id);
  const ins = incoming.get(id);
  const outs = outgoing.get(id);
  const meta = [
    `Issue ${row.id}: ${row.title}`,
    t.alias ? `= ${t.alias}` : "",
    t.size ? `size ${t.size}` : "",
    t.window[0] ? `planned Day ${t.window[0]}${t.window[1] !== t.window[0] ? "–" + t.window[1] : ""}` : "",
    t.prio === "stretch" ? "stretch" : t.prio === "should" ? "should-have" : "",
    t.github ? `GitHub ${t.github}` : "",
    t.carriedFrom ? `carried over from ${t.carriedFrom}` : "",
  ].filter(Boolean).map(esc).join(" · ");

  let html = `<div class="tip-head"><span class="tip-id">${esc(id)}</span>
    <span class="tip-status s-${status}">${STATUS_LABEL[status]}</span></div>
    <div class="tip-title">${esc(t.title)}</div>
    <div class="tip-meta">${meta}</div>`;
  if (t.existing) html += `<div class="tip-meta">Existing work: ${esc(t.existing)}</div>`;
  if (t.scrum) {
    // What the Scrum board says about it (the plan carries this): status, priority, kind of work, pull requests.
    const prs = (t.scrum.pullRequests || []).map((n) => REPO
      ? `<a href="https://github.com/${esc(REPO)}/pull/${n}" target="_blank" rel="noopener">PR #${n}</a>` : `PR #${n}`);
    html += `<div class="tip-meta">Scrum board: ${[t.scrum.status, t.scrum.priority, t.scrum.taskType].filter(Boolean).map(esc).concat(prs).join(" · ")}</div>`;
  }
  if (t.assignee) {
    const who = (name, mine) => `<b${mine ? ` class="me"` : ""}>${esc(name)}${mine && !isDemo() ? " (you)" : ""}</b>`;
    html += `<div class="tip-people"><span>Assignee ${who(t.assignee, isAssignee(t))}</span>
      <span>Reviewer ${t.reviewer ? who(t.reviewer, isReviewer(t)) : `<b>none</b> (the assignee marks it done)`}</span></div>`;
  }
  if (t.notes) html += `<div class="tip-note">${esc(t.notes)}</div>`;

  html += `<div class="tip-sec">Blocked by</div>` + (ins.length
    ? `<ul class="edges">${ins.map((e) => edgeLine(e, e.from, isDone(e.from))).join("")}</ul>`
    : `<p class="none">Nothing</p>`);
  html += `<div class="tip-sec">Blocks</div>` + (outs.length
    ? `<ul class="edges">${outs.map((e) => edgeLine(e, e.to, isDone(e.to))).join("")}</ul>`
    : `<p class="none">Nothing</p>`);

  if (t.external?.length) {
    html += `<div class="tip-sec">Outside this sprint (doesn't block the box)</div><ul class="edges">${t.external.map((x) =>
      `<li><span class="mark">↗</span><span class="eid">${esc(x.ref)}</span>${kindChip(x)}<span class="reason">${esc(x.reason)}</span></li>`).join("")}</ul>`;
  }

  if (t.files.length) {
    html += `<div class="tip-sec">Touched files</div>
      <ul class="files">${t.files.map((f) => `<li>${esc(f).replaceAll("/", "/<wbr>")}</li>`).join("")}</ul>`;
  }

  if (status === "progress") {
    html += `<div class="tip-who">${esc(rec.name)} ${t.assignee ? "started" : "took"} it ${esc(fmtTime(rec.startedAt))}</div>`;
    if (startBlocks.length) html += `<div class="tip-who stale">A blocker was reopened after this was taken.</div>`;
  } else if (status === "deferred") {
    const next = SPRINTS[SPRINTS.findIndex((x) => x.id === sprintId) + 1];
    html += `<div class="tip-who">Deferred by ${esc(rec.name)} ${esc(fmtTime(rec.deferredAt))}. It doesn't count towards this sprint's progress, ` +
      `and ${next ? `is carried over to ${esc(next.name)}` : "will be carried over to the next sprint"} until it is brought back.</div>`;
  } else if (status === "review") {
    html += `<div class="tip-who">${esc(rec.name)} completed it ${esc(fmtTime(rec.reviewAt))}. Waiting for ${esc(t.reviewer)} to review it.</div>`;
  } else if (status === "done") {
    html += rec.closed
      ? `<div class="tip-who">Closed by ${esc(rec.name)} outside the board: the plan marks it done.</div>`
      : rec.adminClosed
      ? `<div class="tip-who">Closed by ${esc(rec.reviewerName)} as admin${t.assignee ? `, on behalf of ${esc(t.assignee)}` : ""} ${esc(fmtTime(rec.doneAt))}.</div>`
      : `<div class="tip-who">${t.assignee
        ? `Completed by ${esc(rec.name)}${rec.reviewerName ? `, approved by ${esc(rec.reviewerName)}` : ""}`
        : `Done by ${esc(rec.name)}`} ${esc(fmtTime(rec.doneAt))}</div>`;
  }

  if (finishBlocks.length && ["free", "progress"].includes(status)) {
    html += `<div class="tip-who">You can start it now, but it can only be completed once ${[...new Set(finishBlocks.map((e) => esc(e.from)))].join(", ")} ${finishBlocks.length === 1 ? "is" : "are"} done.</div>`;
  }

  if (tipPinned) html += actionsHtml(id, status, rec);
  const tip = $("tip");
  tip.innerHTML = html;
  tip.classList.toggle("pinned", tipPinned);
  tip.dataset.status = status;
}

// The tasks a box has to wait for before it can be completed (its soft blockers that aren't done).
const finishWaits = (id) => [...new Set(info(id).finishBlocks.map((e) => e.from))];

function actionsHtml(id, status, rec) {
  const t = PLAN.tasks[id];
  const waits = finishWaits(id);
  const b = (act, label, cls = "") => `<button type="button" class="btn ${cls}" data-act="${act}" data-id="${esc(id)}">${label}</button>`;
  let out = "", hint = "";
  if (!live) out = b("signin", "Sign in with Google", "primary");
  else if (!t.assignee) {
    // No assignee: anyone takes it, anyone marks it done. Only the one who took it releases it.
    if (status === "free") out = b("claim", "Start working on it", "primary");
    else if (status === "progress") out = (waits.length ? "" : b("finish", "Mark done", "primary")) + (rec.uid === user?.uid ? b("release", "Release") : "");
    else if (status === "done") out = b("reopen", "Reopen");
  } else {
    // Assignee completes, reviewer approves.
    const assignee = isAssignee(t);
    // The assignee can defer a task until something else is done, but only if nothing open waits on it.
    let defer = "";
    if (assignee && ["free", "blocked", "progress"].includes(status)) {
      const open = openDependents(id);
      if (open.length) hint = `Can't be deferred: ${open.join(", ")} still ${open.length === 1 ? "waits" : "wait"} on it.`;
      else defer = b("defer", "Defer");
    }
    if (status === "free") { if (assignee) out = b("claim", "Start working on it", "primary") + defer; }
    else if (status === "blocked") out = defer;
    else if (status === "deferred") { if (assignee) out = b("undefer", "Bring it back", "primary"); }
    else if (status === "progress") {
      // With no reviewer there is nobody to approve it: the assignee's word is final.
      if (assignee) out = (waits.length ? "" : t.reviewer ? b("submit", "Mark complete", "primary") : b("finish", "Mark done", "primary")) + b("release", "Release") + defer;
      if (assignee && waits.length) hint = `Can't be completed yet: waiting for ${waits.join(", ")}.`;
    }
    else if (status === "review") {
      if (canApprove(t, rec)) out = b("approve", "Approve", "primary") + b("changes", "Request changes");
      else if (isReviewer(t)) hint = "You completed this one yourself, so someone else has to approve it.";
      if (assignee) out += b("changes", "Take back");
    } else if (status === "done") {
      if (rec.closed) hint = "Closed outside the board. To reopen it, remove its closedBy from the sprint plan.";
      else if (assignee || isReviewer(t) || isAdminUser()) out = b("reopen", "Reopen");
    }
    // An admin can close anything that isn't done yet: it is marked complete and approved by them.
    if (isAdminUser() && status !== "done") out += b("adminClose", "Close as admin");
    if (!out && !hint && isStranger()) {
      hint = `You're signed in as “${user.name}”, who isn't an assignee or reviewer in this sprint. Names are matched on the first name of your Google account.`;
    }
  }
  return `${hint ? `<p class="tip-hint">${esc(hint)}</p>` : ""}<div class="tip-actions">${out}${b("close", "Close", "ghost")}</div>`;
}

function placeTip(anchor) {
  const tip = $("tip");
  tip.hidden = false;
  const r = anchor.getBoundingClientRect();
  const w = tip.offsetWidth, h = tip.offsetHeight;
  const vw = document.documentElement.clientWidth, vh = window.innerHeight;
  let left, top;
  if (r.right + 10 + w <= vw - 8) left = r.right + 10;          // right of the box
  else if (r.left - 10 - w >= 8) left = r.left - w - 10;        // left of the box
  if (left !== undefined) {
    top = r.top + r.height / 2 - h / 2;
  } else {                                                      // narrow screen: below or above
    left = Math.max(8, Math.min(vw - w - 8, r.left + r.width / 2 - w / 2));
    top = r.bottom + 10 + h <= vh ? r.bottom + 10 : r.top - h - 10;
  }
  tip.style.left = `${left}px`;
  tip.style.top = `${Math.max(8, Math.min(vh - h - 8, top))}px`;
}

function showTip(btn, pinned) {
  tipFor = btn.dataset.id;
  tipPinned = pinned;
  renderTip();
  placeTip(btn);
}

function hideTip() {
  tipFor = null;
  tipPinned = false;
  $("tip").hidden = true;
}

// ---------- actions ----------

let toastTimer;
function toast(msg, bad = false) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.toggle("bad", bad);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3500);
}

function burstAt(id) {
  const box = document.querySelector(`.box[data-id="${CSS.escape(id)}"]`);
  if (!box) return;
  const r = box.getBoundingClientRect();
  burst(r.left + r.width / 2, r.top + r.height / 2);
}

async function run(act, id) {
  try {
    if (act === "signin") return await signIn();
    if (act === "close") return hideTip();
    if (!live || !user) return toast("Sign in first", true);
    if (act === "claim") { await store.claim(sprintId, id, user); toast(`${id} is yours`); }
    if ((act === "finish" || act === "submit") && finishWaits(id).length) {
      return toast(`${id} can't be completed yet: waiting for ${finishWaits(id).join(", ")}`, true);
    }
    if (act === "finish") {
      await store.finish(sprintId, id, user);
      burstAt(id);
      toast(`${id} done 🎉`);
    }
    if (act === "submit") {
      await store.submit(sprintId, id);
      toast(`${id} sent to ${PLAN.tasks[id].reviewer} for review`);
    }
    if (act === "approve") {
      await store.approve(sprintId, id, user);
      burstAt(id);
      toast(`${id} approved 🎉`);
    }
    if (act === "changes") {
      await store.requestChanges(sprintId, id);
      toast(`${id} is back in progress`);
    }
    if (act === "adminClose") {
      const t = PLAN.tasks[id];
      if (!confirm(`Close ${id} as admin?\n\nIt is marked complete and approved by you${t.assignee ? `, on behalf of ${t.assignee}` : ""}, skipping the normal review.`)) return;
      await store.adminClose(sprintId, id, user, t.assignee);
      burstAt(id);
      toast(`${id} closed as admin`);
    }
    if (act === "defer") {
      // Re-check: someone may have reopened a task that depends on it since the tooltip was drawn.
      const open = openDependents(id);
      if (open.length) return toast(`${id} can't be deferred: ${open.join(", ")} still wait on it`, true);
      await store.defer(sprintId, id, user);
      toast(`${id} deferred`);
    }
    if (act === "undefer") { await store.undefer(sprintId, id); toast(`${id} is back on the board`); }
    if (act === "release") { await store.release(sprintId, id, user); toast(`${id} released`); }
    if (act === "reopen") {
      if (!confirm(`Reopen ${id}? Tasks that depend on it turn red again.`)) return;
      await (PLAN.tasks[id].assignee ? store.reopenAssigned(sprintId, id) : store.reopen(sprintId, id));
      toast(`${id} reopened`);
    }
    hideTip();
  } catch (err) {
    toast(err.code === "permission-denied" ? "Not allowed: check the allowlist and that the published Firestore rules are current" : err.message, true);
  }
}

// A click opens the box's actions, the same on a desktop as on a phone: nothing is
// taken or changed until you press a button in the tooltip.
function onBoxClick(btn) {
  showTip(btn, true);
}

async function signIn() {
  try { await store.signIn(); }
  catch (err) { if (err.code !== "auth/popup-closed-by-user") toast(err.message, true); }
}

// ---------- auth / data ----------

function renderAccount() {
  renderDebug();
  const el = $("account");
  if (store.mode === "demo") {
    el.innerHTML = `<span class="pill">Demo mode: Firebase not configured, changes stay in this browser</span>`;
  } else if (user) {
    el.innerHTML = `<span class="me" data-initial="${esc((user.name || "?")[0].toUpperCase())}">${esc(user.name)}</span><span class="email">${esc(user.email)}</span>${isAdminUser() ? `<span class="pill" title="You can close any task from its box">admin</span>` : ""}
      <button type="button" class="btn ghost" id="signOut">Sign out</button>`;
    $("signOut").onclick = () => store.signOut();
  } else {
    el.innerHTML = `<button type="button" class="btn primary" id="signIn">Sign in with Google</button>`;
    $("signIn").onclick = signIn;
  }
}

// ---------- debug tools (demo the animations) ----------
// Only shown to these accounts. This is a convenience, not security: the
// buttons only play animations locally and never write to Firestore.
const DEBUG_EMAILS = ["feritbatuhatip@gmail.com"];

const isDebugUser = () => !!user?.email && DEBUG_EMAILS.includes(user.email.toLowerCase());

function renderDebug() {
  const allowed = isDebugUser();
  const open = allowed && lsGet("tracker-debug") === "1";
  $("debugBtn").hidden = !allowed;
  $("debugBtn").setAttribute("aria-pressed", String(open));
  $("debugPanel").hidden = !open;
}

function toggleDebug() {
  lsSet("tracker-debug", $("debugPanel").hidden ? "1" : "0");
  renderDebug();
}

function sweepProgressBar() {
  if (sweeping) return;
  sweeping = true;
  const value = $("barValue");
  value.style.transition = "none";
  value.style.width = "0%";
  $("barDone").style.width = "100%";
  $("barProg").style.width = "0%";
  $("barDone").style.setProperty("--track-scale", "1");
  void value.offsetWidth;               // apply the 0% before animating
  value.style.transition = "width 2.4s cubic-bezier(0.45, 0, 0.2, 1)";
  value.style.width = "100%";
  const started = performance.now();
  const tick = (now) => {
    const t = Math.min(1, (now - started) / 2400);
    $("pct").textContent = Math.round(100 * (1 - Math.pow(1 - t, 2)));
    if (t < 1) requestAnimationFrame(tick);
    else $("bar").classList.add("full");
  };
  requestAnimationFrame(tick);
  setTimeout(() => {
    sweeping = false;
    value.style.transition = "";
    $("bar").classList.remove("full");
    renderBoard();
  }, 5000);
}

function popEveryBox() {
  document.querySelectorAll(".board .box").forEach((box, i) => {
    box.style.animationDelay = `${i * 12}ms`;
    box.classList.remove("pop");
    void box.offsetWidth;
    box.classList.add("pop");
    box.addEventListener("animationend", () => { box.classList.remove("pop"); box.style.animationDelay = ""; }, { once: true });
  });
}

function runDebug(action) {
  if (!isDebugUser()) return;
  if (action === "victory" || action === "ultra") celebrate(action);
  if (action === "confetti") burst(innerWidth / 2, innerHeight / 3);
  if (action === "pop") popEveryBox();
  if (action === "sweep") sweepProgressBar();
}

function setBanner(html) {
  const b = $("banner");
  b.hidden = !html;
  b.innerHTML = html || "";
}

// ---------- carrying deferred tasks over ----------
//
// A task deferred in a sprint is carried over to the sprint after it (the next one
// in sprints/index.json): it shows there, as a normal task with its plan from the
// earlier sprint, and it counts towards that sprint's progress. Bringing it back
// in the earlier sprint takes it out of the next one again, live. Deferring a carried
// task carries it on to the sprint after that. Only the tasks (and the blocking edges
// among them) are carried; what was done on them stays in the earlier sprint.

// This sprint's plan: its own tasks, plus the tasks deferred in the sprint before it.
function effectivePlan() {
  let eff = CHAIN[0].plan;
  for (let k = 1; k < CHAIN.length; k++) {
    const prev = CHAIN[k - 1].sprint;
    const own = CHAIN[k].plan;
    const deferred = carryStates.get(prev.id) || new Set();
    const ids = Object.keys(eff.tasks).filter((id) => deferred.has(id) && !own.tasks[id]);
    if (!ids.length) { eff = own; continue; }
    const carried = new Set(ids);
    const tasks = { ...own.tasks };
    for (const id of ids) {
      const { closedBy, ...task } = eff.tasks[id];
      tasks[id] = { ...task, carriedFrom: task.carriedFrom || prev.name };
    }
    eff = {
      rows: [...own.rows, { id: "CARRY", title: `Carried over from ${prev.name}`, prio: "must", children: ids }],
      tasks,
      edges: [...own.edges, ...eff.edges.filter((e) => carried.has(e.from) && carried.has(e.to))],
    };
  }
  return eff;
}

function applyPlan(plan) {
  planSig = Object.keys(plan.tasks).join("|");
  setPlan(plan);
  buildBoard();
  $("stats").classList.toggle("has-review", HAS_ASSIGNED);
  $("statReview").hidden = !HAS_ASSIGNED;
  $("statDeferred").hidden = !HAS_ASSIGNED;
  renderIdLegend();
}

// An earlier sprint's deferrals changed: rebuild the board if that changes what is on it.
function refreshCarry() {
  const plan = effectivePlan();
  if (Object.keys(plan.tasks).join("|") === planSig) return;
  hideTip();
  applyPlan(plan);
  renderBoard();
}

function subscribeCarry(sprint) {
  for (const { sprint: earlier } of CHAIN.slice(0, -1)) {
    carryUnsubs.push(store.subscribe(
      earlier.id,
      (s) => {
        if (sprint !== sprintId) return;
        carryStates.set(earlier.id, new Set([...s].filter(([, rec]) => rec?.status === "deferred").map(([id]) => id)));
        refreshCarry();
      },
      () => { /* can't read it: carry nothing from there */ }));
  }
}

function resetLiveState() {
  unsubscribe?.();
  unsubscribe = null;
  carryUnsubs.forEach((off) => off());
  carryUnsubs = [];
  carryStates = new Map();
  state = new Map();
  live = false;
  prevStatus = new Map();
  prevLevel = null;
  hideTip();
}

function subscribe() {
  if (!user || !sprintId) return;
  const sprint = sprintId;
  $("boardWrap").classList.remove("locked");
  subscribeCarry(sprint);
  unsubscribe = store.subscribe(
    sprint,
    (s) => { if (sprint !== sprintId) return; state = s; live = true; renderBoard(); },
    (err) => {
      if (sprint !== sprintId) return;
      live = false;
      $("boardWrap").classList.add("locked");
      setBanner(err.code === "permission-denied"
        ? `Firestore refused access to <code>sprints/${esc(sprint)}/tasks</code> for <b>${esc(user.email)}</b>. ` +
          `Either that email isn't in the allowlist, or the rules published in the Firebase console are older than this page. ` +
          `Whoever runs the board: publish the current <code>firestore.rules</code> with the team's emails, then reload.`
        : `Could not load the board: ${esc(err.message)}`);
      renderBoard();
    });
}

function onUser(u) {
  user = u;
  resetLiveState();
  renderAccount();
  setBanner("");
  $("gate").hidden = !!u;
  $("boardWrap").classList.toggle("locked", !u);
  subscribe();
  renderBoard();
}

// ---------- sprints ----------

async function fetchJson(path) {
  const res = await fetch(path, { cache: "no-cache" });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

function renderSprintPicker(title) {
  $("appTitle").textContent = title;
  const sel = $("sprintSelect");
  sel.innerHTML = SPRINTS.map((sp) => `<option value="${esc(sp.id)}">${esc(sp.name)}</option>`).join("");
  sel.value = sprintId;
}

async function loadPlan(sprint) {
  if (!planCache.has(sprint.id)) planCache.set(sprint.id, await fetchJson(`sprints/${encodeURIComponent(sprint.id)}.json`));
  return planCache.get(sprint.id);
}

async function showSprint(id) {
  const sp = SPRINTS.find((x) => x.id === id) || SPRINTS[SPRINTS.length - 1];
  const mine = ++showCount;
  const plan = await loadPlan(sp);
  // The unbroken run of earlier sprints that use assignees: only they can have deferred tasks.
  const chain = [{ sprint: sp, plan }];
  for (let j = SPRINTS.indexOf(sp) - 1; j >= 0; j--) {
    let earlier;
    try { earlier = await loadPlan(SPRINTS[j]); } catch { break; }
    // (A sprint with no tasks of its own can still carry some on, so only one that has tasks without assignees ends the run.)
    const tasks = Object.values(earlier.tasks);
    if (tasks.length && !tasks.some((t) => t.assignee)) break;
    chain.unshift({ sprint: SPRINTS[j], plan: earlier });
  }
  if (mine !== showCount) return;       // another sprint was picked meanwhile
  resetLiveState();
  sprintId = sp.id;
  CHAIN = chain;
  $("sprintSelect").value = sp.id;
  document.title = `${$("appTitle").textContent} ${sp.name} · Tracker`;
  lsSet("tracker-sprint", sp.id);
  const url = new URL(location.href);
  url.searchParams.set("sprint", sp.id);
  history.replaceState(null, "", url);
  applyPlan(effectivePlan());
  renderReplays();
  if (store) subscribe();
  renderBoard();
}

// ---------- wiring ----------

function wire() {
  const board = $("board");
  document.addEventListener("pointerdown", (e) => { lastPointer = e.pointerType || "mouse"; }, true);
  board.addEventListener("click", (e) => {
    const btn = e.target.closest(".box");
    if (btn) onBoxClick(btn);
  });
  board.addEventListener("mouseover", (e) => {
    const btn = e.target.closest(".box");
    if (btn && !tipPinned && lastPointer !== "touch") showTip(btn, false);
  });
  board.addEventListener("mouseout", (e) => {
    const btn = e.target.closest(".box");
    if (btn && !tipPinned && !btn.contains(e.relatedTarget)) hideTip();
  });
  board.addEventListener("focusin", (e) => {
    const btn = e.target.closest(".box");
    if (btn && !tipPinned) showTip(btn, false);
  });
  board.addEventListener("focusout", () => { if (!tipPinned) hideTip(); });
  $("tip").addEventListener("click", (e) => {
    const b = e.target.closest("[data-act]");
    if (b) run(b.dataset.act, b.dataset.id);
  });
  document.addEventListener("click", (e) => {
    if (tipPinned && !e.target.closest("#tip") && !e.target.closest(".box")) hideTip();
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") hideTip(); });
  window.addEventListener("scroll", () => { if (!tipPinned) hideTip(); }, true);
  $("gateSignIn").onclick = signIn;
  $("themeBtn").onclick = cycleTheme;
  $("debugBtn").onclick = toggleDebug;
  $("debugPanel").addEventListener("click", (e) => {
    const b = e.target.closest("[data-debug]");
    if (b) runDebug(b.dataset.debug);
  });
  $("sprintSelect").onchange = (e) => {
    showSprint(e.target.value).catch((err) => toast(`Could not load that sprint: ${err.message}`, true));
  };
  applyTheme(currentTheme());
  for (const g of [$("goalMust"), $("goalAll"), $("replayVictory"), $("replayUltra")]) {
    g.onclick = () => celebrate(g.dataset.level);
  }
}

async function main() {
  wire();
  try {
    const index = await fetchJson("sprints/index.json");
    SPRINTS = index.sprints || [];
    REPO = index.repo || "";
    if (!SPRINTS.length) throw new Error("sprints/index.json lists no sprints");
    const wanted = new URL(location.href).searchParams.get("sprint") || lsGet("tracker-sprint");
    sprintId = (SPRINTS.find((x) => x.id === wanted) || SPRINTS[SPRINTS.length - 1]).id;
    renderSprintPicker(index.title || "Tracker");
    await showSprint(sprintId);
  } catch (err) {
    setBanner(`Could not load the sprint list: ${esc(err.message)}`);
    return;
  }
  try {
    store = DEMO ? createDemoStore() : await createFirebaseStore(firebaseConfig);
  } catch (err) {
    setBanner(`Could not start Firebase: ${esc(err.message)}. Check <code>firebase-config.js</code>.`);
    return;
  }
  store.onAuth(onUser);
}

main();
