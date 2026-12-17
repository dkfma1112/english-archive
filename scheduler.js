/**
 * Scheduler v1 (ladder_v1_test) — pure functions, no Sheets access.
 * Shared by Code.gs (Apps Script) and the local dev mock (loaded as a plain script).
 * Intervals are a provisional test ladder (Settings.scheduler_intervals_days), not a personalized optimum.
 */
var SCH_DAY = 86400000;
var SCH_TZ_OFFSET = 9 * 3600000; // Asia/Seoul, no DST

function sch_parseLadder(s) {
  var a = String(s || '1,3,7,14,30,60,120,240').split(',').map(function (x) { return parseInt(x, 10); })
    .filter(function (x) { return x > 0; });
  return a.length ? a : [1, 3, 7, 14, 30, 60, 120, 240];
}

/** Seoul-midnight (as a Date) of the day `days` after `now`'s Seoul date. */
function sch_dueDate(now, days) {
  var t = new Date(now.getTime() + SCH_TZ_OFFSET);
  var mid = Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()) - SCH_TZ_OFFSET;
  return new Date(mid + days * SCH_DAY);
}

function sch_iso(d) {
  if (!d) return '';
  var t = new Date(d.getTime() + SCH_TZ_OFFSET);
  return t.toISOString().replace('Z', '').replace(/\.\d+$/, '') + '+09:00';
}

function sch_toDate(v) {
  if (!v && v !== 0) return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v;
  var d = new Date(String(v));
  return isNaN(d.getTime()) ? null : d;
}

function sch_truthy(v) { return v === true || String(v).toUpperCase() === 'TRUE'; }

/**
 * prev: {interval_days, scheduler_step, review_count, correct_count, unsure_count, wrong_count, hint_count, correct_streak}
 * judgment: 'wrong' | 'unsure' | 'correct'
 * Returns the new state fields (including lifecycle_state).
 */
function sch_next(prev, judgment, hintUsed, ladder, now) {
  var scheduled = Number(prev.interval_days) > 0;
  var cur = scheduled ? Number(prev.scheduler_step) : -1;
  var eff = (judgment === 'correct' && hintUsed) ? 'unsure' : judgment;
  var step;
  if (eff === 'wrong') step = 0;
  else if (eff === 'unsure') step = scheduled ? (ladder[cur] > 3 ? Math.max(cur - 1, 0) : cur) : 0;
  else step = Math.min(cur + 1, ladder.length - 1);
  var interval = ladder[step];
  return {
    interval_days: interval,
    scheduler_step: step,
    due_at: sch_dueDate(now, interval),
    review_count: Number(prev.review_count || 0) + 1,
    correct_count: Number(prev.correct_count || 0) + (judgment === 'correct' ? 1 : 0),
    unsure_count: Number(prev.unsure_count || 0) + (judgment === 'unsure' ? 1 : 0),
    wrong_count: Number(prev.wrong_count || 0) + (judgment === 'wrong' ? 1 : 0),
    hint_count: Number(prev.hint_count || 0) + (hintUsed ? 1 : 0),
    correct_streak: eff === 'correct' ? Number(prev.correct_streak || 0) + 1 : 0,
    last_reviewed_at: now,
    lifecycle_state: step >= 4 ? 'long_term' : 'learning'
  };
}

function sch_initial() {
  return { interval_days: 0, scheduler_step: 0, due_at: null, review_count: 0, correct_count: 0, unsure_count: 0,
    wrong_count: 0, hint_count: 0, correct_streak: 0, last_reviewed_at: null, lifecycle_state: 'unseen' };
}

/**
 * Rebuild state by replaying history (used by undo). events: [{session_id, reviewed_at(Date), judgment, hint_used, undone}]
 * Only the first non-undone event per session counts for scheduling; later ones are same-day retries.
 */
function sch_fold(events, ladder) {
  var st = sch_initial();
  var seen = {};
  events.slice().sort(function (a, b) { return a.reviewed_at - b.reviewed_at; }).forEach(function (e) {
    if (e.undone) return;
    if (seen[e.session_id]) return;
    seen[e.session_id] = true;
    st = sch_next(st, e.judgment, e.hint_used, ladder, e.reviewed_at);
  });
  return st;
}

function sch_shuffle(a, rng) {
  rng = rng || Math.random;
  for (var i = a.length - 1; i > 0; i--) {
    var j = Math.floor(rng() * (i + 1));
    var t = a[i]; a[i] = a[j]; a[j] = t;
  }
  return a;
}

/**
 * items: [{id, lifecycle, difficulty, due_at(Date|null), review_count, correct_streak}]
 * opts: {target, ratioPct, now, rng}
 * Priority: due items previously missed -> other overdue (most overdue first, higher difficulty first)
 * -> new items up to the ratio; unused review slots are filled with new items and vice versa.
 */
function sch_select(items, opts) {
  var now = opts.now, rng = opts.rng || Math.random;
  var target = opts.target, ratio = opts.ratioPct;
  var active = items.filter(function (x) { return x.lifecycle !== 'on_hold' && x.lifecycle !== 'archived'; });
  var due = active.filter(function (x) { return x.lifecycle !== 'unseen' && x.due_at && x.due_at <= now; });
  var fresh = active.filter(function (x) { return x.lifecycle === 'unseen'; });
  var missed = due.filter(function (x) { return x.review_count > 0 && x.correct_streak === 0; });
  var rest = due.filter(function (x) { return missed.indexOf(x) < 0; });
  rest.sort(function (a, b) { return (a.due_at - b.due_at) || (b.difficulty - a.difficulty); });
  var newWanted = Math.round(target * ratio / 100);
  var dueTake = Math.min(due.length, target - newWanted);
  var newTake = Math.min(fresh.length, target - dueTake);
  var dueOrdered = missed.concat(rest).slice(0, dueTake);
  sch_shuffle(fresh, rng);
  fresh.sort(function (a, b) { return b.difficulty - a.difficulty; });
  var picked = fresh.slice(0, newTake);
  var firstTier = dueOrdered.filter(function (x) { return missed.indexOf(x) >= 0; });
  var others = dueOrdered.filter(function (x) { return missed.indexOf(x) < 0; }).concat(picked);
  sch_shuffle(firstTier, rng); sch_shuffle(others, rng);
  return firstTier.concat(others);
}

/** Recency order: dated first (newest date), then undated by season/episode/source row, all descending. */
function sch_recentCompare(a, b) {
  var da = a.created ? 1 : 0, db = b.created ? 1 : 0;
  if (da !== db) return db - da;
  if (da && a.created - b.created) return b.created - a.created;
  return ((b.season || 0) - (a.season || 0)) || ((b.episode || 0) - (a.episode || 0)) || ((b.srcRow || 0) - (a.srcRow || 0));
}

/**
 * items: [{id, lifecycle, difficulty, created(Date|null), season, episode, srcRow, source, correct_streak}]
 * opts: {count, days?, sort:'recent'|'difficulty'|'random', excludeKnown, source?('all' or name), now, rng}
 * Picks the `count` most recent items, then orders them by `sort`.
 */
function sch_recent(items, opts) {
  var now = opts.now || new Date();
  var list = items.filter(function (x) { return x.lifecycle !== 'on_hold' && x.lifecycle !== 'archived'; });
  if (opts.source && opts.source !== 'all') list = list.filter(function (x) { return (x.source || '') === (opts.source === '__none' ? '' : opts.source); });
  if (opts.excludeKnown) list = list.filter(function (x) { return !(x.correct_streak >= 3); });
  if (opts.days) {
    var from = now.getTime() - opts.days * SCH_DAY;
    list = list.filter(function (x) { return x.created && x.created.getTime() >= from; });
  }
  list.sort(sch_recentCompare);
  var pick = list.slice(0, opts.count || 20);
  if (opts.sort === 'difficulty') {
    pick = pick.map(function (x, i) { return { x: x, i: i }; })
      .sort(function (a, b) { return (b.x.difficulty - a.x.difficulty) || (a.i - b.i); })
      .map(function (o) { return o.x; });
  } else if (opts.sort === 'random') sch_shuffle(pick, opts.rng);
  return pick;
}

/** First letter of every word kept, the rest masked — used as the hint. */
function sch_hint(text) {
  return String(text || '').split(/(\s+)/).map(function (w) {
    return /^\s*$/.test(w) ? w : w.charAt(0) + w.slice(1).replace(/[A-Za-z0-9가-힣]/g, '_');
  }).join('');
}
