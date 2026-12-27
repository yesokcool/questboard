// Questboard: a shared co-op game backlog for a group of friends. The board is
// edited on the site itself; saves need the EDIT_PASSWORD secret, or only a
// name when the OPEN_EDITING var is "true". It lives in a Durable Object with
// the votes and the Activity log (see Votes below), and KV ("board") gets a
// copy a moment after each save. Steam prices and cover art are cached in KV
// ("steam") by a daily cron. Every save keeps the previous version for 30 days
// ("history:*"), and a weekly cron writes a permanent snapshot ("backup:*")
// that nothing ever deletes.
import { DurableObject } from "cloudflare:workers";
import PAGE from "./index.html";
import FAVICON from "./favicon.svg";

const MAX_BODY = 512 * 1024;
const ACTIVITY_MAX = 400;
const HISTORY_TTL = 60 * 60 * 24 * 30;
const KV_COPY_MS = 1500;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method;

    if (pathname === "/" && (method === "GET" || method === "HEAD")) {
      return new Response(page(env, url), {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache",
          "X-Robots-Tag": "noindex, nofollow",
        },
      });
    }
    if (pathname === "/favicon.svg") {
      return new Response(FAVICON, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" } });
    }
    if (pathname === "/favicon.ico") return image("icon-64.png", env);
    if (pathname === "/api/board" && method === "GET") return getBoard(env);
    if (pathname === "/api/board" && method === "PUT") return saveBoard(request, env, ctx);
    if (pathname === "/api/login" && method === "POST") {
      return (await authorized(request, env)) ? json({ ok: true }) : json({ error: "Wrong password" }, 401);
    }
    if (pathname === "/api/suggestions" && method === "POST") return addSuggestions(request, env, ctx);
    if (pathname === "/api/tidy" && method === "POST") return tidyBoard(request, env, ctx);
    if (pathname === "/api/votes" && method === "GET") {
      const { votes, round, activity, board } = await readLive(env);
      return json({ votes, round, activity, version: board?.version });
    }
    if (pathname === "/api/vote" && method === "POST") return castVote(request, env);
    if (pathname === "/api/vote/reset" && method === "POST") return resetVotes(request, env);
    if (pathname === "/api/steam-search" && method === "GET") return steamSearch(url.searchParams.get("q") || "");
    if (pathname.startsWith("/img/") && method === "GET") return image(pathname.slice(5), env);
    if (pathname.startsWith("/thumb/") && method === "GET") return thumb(pathname.slice(7), env);
    return new Response("Not found", { status: 404 });
  },

  async scheduled(event, env, ctx) {
    if (event.cron === "0 17 * * 4") {
      // Weekly permanent snapshot (Wednesday 17:00 UTC: Cloudflare counts Sunday as 1).
      const board = await currentBoard(env);
      if (board.lanes.length) {
        const stamp = new Date(event.scheduledTime).toISOString().slice(0, 10);
        await env.GAMES_KV.put(`backup:${stamp}`, JSON.stringify(board));
      }
    } else {
      ctx.waitUntil(refreshSteam(env, null));
    }
  },
};

// The page's title and link-preview text come from the BOARD_TITLE and
// BOARD_DESCRIPTION vars, so each group can name its own board.
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
function page(env, url) {
  const vars = {
    TITLE: env.BOARD_TITLE || "Questboard",
    DESCRIPTION: env.BOARD_DESCRIPTION || "Our co-op backlog: what we're playing, what's on sale, and what didn't survive contact.",
    ORIGIN: url.origin,
  };
  return PAGE.replace(/\{\{(TITLE|DESCRIPTION|ORIGIN)\}\}/g, (_, k) => esc(vars[k]));
}

// OPEN_EDITING = "true": anyone with the link edits and votes with only a name,
// and the history and backups are the safety net. It has to be switched on;
// a board with neither this nor EDIT_PASSWORD can't be edited at all.
const openEditing = (env) => env.OPEN_EDITING === "true" || env.OPEN_EDITING === true;

async function authorized(request, env) {
  if (openEditing(env)) return true;
  const given = request.headers.get("X-Password") || "";
  const want = env.EDIT_PASSWORD || "";
  if (!want || given.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= given.charCodeAt(i) ^ want.charCodeAt(i);
  return diff === 0;
}

// The board as it is now. The Durable Object has it; KV's copy counts only when
// something else wrote it since: the first time after a board moves here from KV,
// after an older worker.js ran for a while, or when someone put a backup back by
// hand. If the object can't be reached, KV's copy is what there is to show.
async function currentBoard(env, reading = readLive(env)) {
  const [{ board }, text] = await Promise.all([reading, env.GAMES_KV.get("board")]);
  const copy = parseBoard(text);
  if (text && !copy && !board) throw new Error("what KV has as the board isn't one"); // never pass that off as an empty board
  if (!newer(copy, board)) return board || { version: 0, lanes: [] };
  return votesDO(env).adopt(copy).catch(() => copy);
}

// null for something that isn't a board, like a file cut short while a backup is
// put back by hand. The object's own board goes on, and the next save replaces it.
function parseBoard(text) {
  let b = null;
  try {
    b = JSON.parse(text);
  } catch {}
  const ok = Array.isArray(b?.lanes) && b.lanes.every((l) => Array.isArray(l?.items));
  return ok ? { ...b, version: Number(b.version) || 0 } : null;
}

// A backup put back has the higher version. An older worker.js can count from a
// lower one, when the last saves here never reached KV; its saves are the later ones.
const newer = (copy, board) =>
  !!copy && (!board || copy.version > board.version || (copy.savedAt || "") > (board.savedAt || ""));

async function getBoard(env) {
  const reading = readLive(env);
  const [board, steam, thumbs, live] = await Promise.all([
    currentBoard(env, reading),
    env.GAMES_KV.get("steam", "json"),
    env.GAMES_KV.get("thumbs", "json"),
    reading,
  ]);
  return json({
    board,
    steam: steam || { apps: {} },
    activity: live.activity,
    thumbs: thumbs || {},
    votes: live.votes,
    voteRound: live.round,
  });
}

async function saveBoard(request, env, ctx) {
  if (!(await authorized(request, env))) return json({ error: "Wrong password" }, 401);
  const text = await request.text();
  if (text.length > MAX_BODY) return json({ error: "Board too large" }, 413);

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ error: "Bad JSON" }, 400);
  }
  const lanes = cleanLanes(body.lanes);
  if (!lanes) return json({ error: "Invalid board" }, 400);

  const who = { name: editorName(request) || "Someone", tag: await ipTag(request, env) };
  const edit = { version: body.version, lanes, dismissed: body.dismissed && cleanDismissed(body.dismissed), saveId: str(body.saveId, 40) };
  await currentBoard(env); // so the object has the newest board to compare with
  const { conflict, board, activity } = await votesDO(env).save(edit, who);
  if (conflict) return json({ error: "Someone else saved first", board: conflict }, 409);

  // The save has happened by now, and its answer doesn't wait for Steam: a newly
  // linked game is looked up afterwards, and the page comes back for its price.
  ctx.waitUntil(lookUpNew(env, lanes));
  const steam = await env.GAMES_KV.get("steam", "json").catch(() => null);
  return json({ version: board.version, savedAt: board.savedAt, steam, activity });
}

const lookUpNew = (env, lanes) => refreshSteam(env, lanes).catch((e) => console.log("couldn't look up the new games", e));

// A change made by a script, not by a person looking at the board: edit(board)
// changes the lanes and returns the Activity lines, or null if there's nothing
// to save. When someone saves in between, it runs again on their version.
async function editBoard(env, ctx, name, edit) {
  for (let tries = 0; tries < 5; tries++) {
    const board = await currentBoard(env);
    const lanes = cleanLanes(board.lanes || []);
    const texts = edit({ lanes, dismissed: cleanDismissed(board.dismissed) });
    if (!texts) return true;
    const { conflict } = await votesDO(env).save({ version: board.version || 0, lanes, texts }, { name, tag: "auto" });
    if (conflict) continue;
    ctx.waitUntil(lookUpNew(env, lanes));
    return true;
  }
  return false;
}

// The page percent-encodes the name, since a header can't carry emoji or
// non-Latin letters. A name sent as it is (an older page, curl) still works.
function editorName(request) {
  const raw = request.headers.get("X-Editor") || "";
  try {
    return str(decodeURIComponent(raw), 30);
  } catch {
    return str(raw, 30);
  }
}

// ---- validation: only known fields, bounded sizes, safe URLs --------------

const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const safeUrl = (v) => {
  const s = str(v, 500);
  return /^https?:\/\//i.test(s) ? s : "";
};
const safeCover = (v) => {
  const s = str(v, 500);
  return /^https:\/\//i.test(s) || /^\/img\/[\w.-]+$/.test(s) ? s : "";
};

function cleanLanes(lanes) {
  if (!Array.isArray(lanes) || lanes.length > 60) return null;
  let total = 0;
  const out = [];
  for (const l of lanes) {
    if (!l || typeof l !== "object" || !Array.isArray(l.items)) return null;
    const color = /^#[0-9a-f]{6}$/i.test(l.color) ? l.color : "#8b8b8b";
    const lane = {
      id: str(l.id, 40) || crypto.randomUUID(),
      name: str(l.name, 80) || "Untitled",
      color,
      sortByDiscount: !!l.sortByDiscount,
      showPrices: l.showPrices !== false,
      items: [],
    };
    for (const it of l.items) {
      if (!it || typeof it !== "object") return null;
      if (++total > 3000) return null;
      const item = {
        id: str(it.id, 40) || crypto.randomUUID(),
        title: str(it.title, 200) || "Untitled",
        steam: (Array.isArray(it.steam) ? it.steam : [])
          .map(String)
          .filter((s) => /^\d{1,9}$/.test(s))
          .slice(0, 5),
        tags: (Array.isArray(it.tags) ? it.tags : [])
          .map((t) => str(t, 30))
          .filter(Boolean)
          .slice(0, 10),
      };
      const url = safeUrl(it.url);
      if (url) item.url = url;
      const cover = safeCover(it.cover);
      if (cover) item.cover = cover;
      if (it.suggested) {
        item.suggested = true;
        const why = str(it.why, 400);
        if (why) item.why = why;
        const at = str(it.suggestedAt, 40);
        if (at) item.suggestedAt = at;
      }
      if (it.pending) item.pending = true; // added without a Steam match; the weekly run looks it up
      if (l.trash) {
        const from = str(it.fromLane, 40), fromName = str(it.fromLaneName, 80);
        if (from) item.fromLane = from;
        if (fromName) item.fromLaneName = fromName;
      }
      lane.items.push(item);
    }
    if (l.trash) Object.assign(lane, { id: "trash", name: "Trashed", trash: true, showPrices: false, sortByDiscount: false });
    out.push(lane);
  }
  // exactly one trash column, always last
  const trash = out.filter((l) => l.trash);
  const rest = out.filter((l) => !l.trash);
  const t = trash[0] || { id: "trash", name: "Trashed", color: "#8e8e93", trash: true, showPrices: false, sortByDiscount: false, items: [] };
  for (const extra of trash.slice(1)) t.items.push(...extra.items);
  return [...rest, t];
}

function cleanDismissed(list) {
  return (Array.isArray(list) ? list : [])
    .filter((d) => d && typeof d === "object")
    .map((d) => ({
      title: str(d.title, 200),
      steam: (Array.isArray(d.steam) ? d.steam : []).map(String).filter((x) => /^\d{1,9}$/.test(x)).slice(0, 5),
    }))
    .filter((d) => d.title || d.steam.length)
    .slice(-1000);
}

// ---- weekly suggestions (posted by the scheduled research agent) ------------

// Two titles are one game when they have the same a-z and 0-9. Letters and digits
// of other scripts decide when both titles have them, or when there's no a-z or
// 0-9 to go by. index.html has a copy of norm and sameTitle.
const norm = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
const NOT_OTHER_SCRIPT = /[^\p{L}\p{M}\p{Nd}]|[\p{Script=Latin}\p{Script=Inherited}0-9]/gu;
function sameTitle(a, b) {
  const latin = norm(a);
  if (latin !== norm(b)) return false;
  const [x, y] = [a, b].map((t) => String(t || "").trim().toLowerCase())
    .map((s) => s.replace(NOT_OTHER_SCRIPT, "") || (latin ? "" : s));
  return x === y || (!!latin && (!x || !y));
}

async function addSuggestions(request, env, ctx) {
  const auth = request.headers.get("Authorization") || "";
  if (!env.SUGGEST_TOKEN || auth !== `Bearer ${env.SUGGEST_TOKEN}`) return json({ error: "Unauthorized" }, 401);
  let body;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return json({ error: "Bad JSON" }, 400);
  }
  const wanted = [];
  for (const w of (Array.isArray(body.items) ? body.items : []).slice(0, 15)) {
    const title = str(w && w.title, 200);
    if (!title) continue;
    let id = /^\d{1,9}$/.test(String(w.steam || "")) ? String(w.steam) : "";
    if (!id) {
      // Look it up on Steam if the agent didn't give an app id. About a game it doesn't
      // have, Steam's search answers with others, so only the same title counts.
      const r = await fetch(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(title)}&cc=us&l=en`)
        .then((r) => r.json()).catch(() => ({}));
      const hit = (r.items || []).find((i) => sameTitle(i.name, title));
      if (hit) id = String(hit.id);
    }
    wanted.push({ title, id, why: str(w.why, 400) });
  }

  let added, skipped, inbox;
  const saved = await editBoard(env, ctx, "Weekly picks", ({ lanes, dismissed }) => {
    added = []; skipped = [];
    const knownIds = new Set([...lanes.flatMap((l) => l.items.flatMap((i) => i.steam)), ...dismissed.flatMap((d) => d.steam)]);
    const knownTitles = [...lanes.flatMap((l) => l.items), ...dismissed].map((i) => i.title);
    inbox = lanes.find((l) => !l.trash && norm(l.name) === "inbox") || lanes.find((l) => !l.trash);
    if (!inbox) return null;
    const at = new Date().toISOString();
    for (const { title, id, why } of wanted) {
      if ((id && knownIds.has(id)) || knownTitles.some((t) => sameTitle(t, title))) { skipped.push(title); continue; }
      const item = { id: crypto.randomUUID().slice(0, 12), title, steam: id ? [id] : [], tags: [], suggested: true, suggestedAt: at };
      if (why) item.why = why;
      inbox.items.unshift(item);
      if (id) knownIds.add(id);
      knownTitles.push(title);
      added.push(item);
    }
    return added.length ? added.map((i) => `suggested “${i.title}”`) : null;
  });
  if (!inbox) return json({ error: "No inbox" }, 409);
  if (!saved) return json({ error: "The board kept changing. Try again." }, 409);
  return json({ added: added.map((i) => ({ title: i.title, steam: i.steam })), skipped });
}

// ---- weekly tidy (same agent): look up pending adds, fix titles -------------
// Body: {updates: [{id, title?, steam?: [appid], url?, cover?}]}. Any update to an
// item clears its "pending" flag, so the agent sends {id} alone to give up on one.
async function tidyBoard(request, env, ctx) {
  const auth = request.headers.get("Authorization") || "";
  if (!env.SUGGEST_TOKEN || auth !== `Bearer ${env.SUGGEST_TOKEN}`) return json({ error: "Unauthorized" }, 401);
  let body;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return json({ error: "Bad JSON" }, 400);
  }
  const updates = (Array.isArray(body.updates) ? body.updates : []).slice(0, 80);

  let texts, applied, missing;
  const saved = await editBoard(env, ctx, "AI tidy", ({ lanes }) => {
    texts = []; applied = []; missing = [];
    const byId = new Map(lanes.flatMap((l) => l.items.map((i) => [i.id, i])));
    for (const u of updates) {
      const it = byId.get(str(u && u.id, 40));
      if (!it) { missing.push(u && u.id); continue; }
      const was = it.title;
      const title = str(u.title, 200);
      if (title && title !== it.title) { texts.push(`renamed “${was}” to “${title}”`); it.title = title; }
      if (Array.isArray(u.steam)) {
        const ids = u.steam.map(String).filter((s) => /^\d{1,9}$/.test(s)).slice(0, 5);
        if (ids.length && ids.join() !== it.steam.join()) { it.steam = ids; texts.push(`linked “${it.title}” on Steam`); }
      }
      const url = safeUrl(u.url);
      if (url) it.url = url;
      const cover = safeCover(u.cover);
      if (cover) it.cover = cover;
      if (it.pending) {
        delete it.pending;
        if (!it.steam.length && !title) texts.push(`couldn't find “${it.title}”`);
      }
      applied.push(it.id);
    }
    return applied.length ? texts : null;
  });
  if (!saved) return json({ error: "The board kept changing. Try again." }, 409);
  return json(applied.length ? { applied, missing, changes: texts } : { applied, missing });
}

// ---- votes: one vote per person per game; "new vote" clears them all --------

// The board, the votes and the Activity log. A Durable Object handles one
// request at a time, so two people saving (or voting) at the same moment can't
// overwrite each other the way a KV read-modify-write would.
export class Votes extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // One-time move of the log out of KV (where it lived before 2026-10-03).
    ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.get("activity")) === undefined) {
        await ctx.storage.put("activity", ((await env.GAMES_KV.get("activity", "json")) || []).slice(0, ACTIVITY_MAX));
      }
    });
  }
  async state() {
    const m = await this.ctx.storage.get(["votes", "round", "activity", "board"]);
    return { votes: m.get("votes") || {}, round: m.get("round") || null, activity: (m.get("activity") || []).slice(0, 150), board: m.get("board") };
  }
  // Compares the version and writes in one step: nothing else runs between the
  // storage reads and the writes, so of two saves made from the same version the
  // second is turned down. texts replaces the Activity lines worked out here.
  // saveId stays on the board, so a page that never got its answer can tell the
  // save was its own.
  async save({ version, lanes, dismissed, texts, saveId }, who) {
    const m = await this.ctx.storage.get(["board", "activity"]);
    const alarm = await this.ctx.storage.getAlarm();
    const current = m.get("board") || { version: 0, lanes: [] };
    if (version !== (current.version || 0)) {
      if (!m.has("board")) throw new Error("this board hasn't come over from KV yet");
      return { conflict: current };
    }
    const at = new Date().toISOString();
    const board = { version: version + 1, savedAt: at, lanes, dismissed: dismissed || cleanDismissed(current.dismissed) };
    if (saveId) board.saveId = saveId;
    if (!texts) {
      texts = describeChanges(current.lanes || [], lanes);
      if (texts.length > 12) texts = [...texts.slice(0, 10), `made ${texts.length - 10} more changes`];
    }
    const activity = [...texts.map((text) => ({ at, ...who, text })), ...(m.get("activity") || [])].slice(0, ACTIVITY_MAX);
    const stored = this.ctx.storage.put({ board, activity, [historyKey(current)]: current });
    this.copySoon(alarm);
    await stored; // the storage can refuse (over a limit), and then this isn't a save
    return { board, activity: activity.slice(0, 150) };
  }
  // Takes KV's copy when that's the newer one (see currentBoard). It gets a version
  // above the one it replaces, so a page open on that one can't save over it, and a
  // later time, so a city where KV still shows the replaced one can't bring it back.
  async adopt(copy) {
    const board = await this.ctx.storage.get("board");
    const alarm = await this.ctx.storage.getAlarm();
    if (!newer(copy, board)) return board;
    if (board) {
      const later = (copy.savedAt || "") > (board.savedAt || "");
      copy = { ...copy, version: Math.max(copy.version, board.version + 1), savedAt: later ? copy.savedAt : new Date().toISOString() };
    }
    const stored = this.ctx.storage.put(board ? { board: copy, [historyKey(board)]: board } : { board: copy });
    if (board) this.copySoon(alarm);
    await stored;
    return copy;
  }
  copySoon(alarm) {
    const at = Date.now() + KV_COPY_MS;
    if (alarm === null || alarm > at) this.ctx.storage.setAlarm(at);
  }
  // A moment after a save, KV gets the board and the versions that were replaced.
  // Only from here, because KV takes one write a second per key: a burst of saves
  // is one write. What KV turns down waits here and is tried again in a minute.
  // KV should still hold the copy from last time. Anything else was put there by
  // something else and is never just written over: it's taken over, or kept.
  async alarm() {
    let again = 0;
    try {
      const copy = parseBoard(await this.env.GAMES_KV.get("board"));
      const board = await this.adopt(copy);
      if (copy && historyKey(copy) !== historyKey(board) && !(await this.ctx.storage.get(historyKey(copy)))) {
        await this.env.GAMES_KV.put(historyKey(copy), JSON.stringify(copy), { expirationTtl: HISTORY_TTL });
      }
      await this.env.GAMES_KV.put("board", JSON.stringify(board));
      const replaced = await this.ctx.storage.list({ prefix: "history:", limit: 20 });
      for (const [key, old] of replaced) {
        await this.env.GAMES_KV.put(key, JSON.stringify(old), { expirationTtl: HISTORY_TTL });
        await this.ctx.storage.delete(key);
      }
      if (replaced.size === 20) again = KV_COPY_MS;
    } catch (e) {
      console.log("couldn't copy the board to KV", e);
      again = 60000;
    }
    if (again) await this.ctx.storage.setAlarm(Date.now() + again);
  }
  async cast(id, title, key, name, tag, on) {
    const m = await this.ctx.storage.get(["votes", "activity"]);
    const all = m.get("votes") || {};
    let activity = m.get("activity") || [];
    const before = all[id] || [];
    const list = before.filter((v) => v.k !== key);
    const had = list.length !== before.length;
    if (on) list.push({ k: key, n: name, at: new Date().toISOString() });
    if (list.length) all[id] = list.slice(-50);
    else delete all[id];
    if (on !== had) activity = logVote(activity, { at: new Date().toISOString(), key, name, tag, id, title, on }).slice(0, ACTIVITY_MAX);
    await this.ctx.storage.put({ votes: all, activity });
    return { votes: all, activity: activity.slice(0, 150) };
  }
  // Old rounds are kept (last 20) so a mistaken reset can be undone by hand.
  async reset(entry) {
    const m = await this.ctx.storage.get(["votes", "rounds", "activity"]);
    const all = m.get("votes") || {};
    const rounds = m.get("rounds") || [];
    if (Object.keys(all).length) rounds.unshift({ endedAt: entry.at, by: entry.name, votes: all });
    const round = { startedAt: entry.at, by: entry.name };
    const activity = [entry, ...(m.get("activity") || [])].slice(0, ACTIVITY_MAX);
    await this.ctx.storage.put({ votes: {}, rounds: rounds.slice(0, 20), round, activity });
    return { round, activity: activity.slice(0, 150) };
  }
}

// One person voting on several games in a row becomes one line ("voted for
// “A”, “B” and “C”) instead of a line per click. Taking a vote back within
// 15 minutes just removes it from that line; later it's logged on its own.
const VOTE_MERGE_MS = 15 * 60 * 1000;
function listTitles(games) {
  const q = games.map((g) => `“${g.title}”`);
  if (q.length > 5) return `${q.slice(0, 4).join(", ")} and ${q.length - 4} more`;
  return q.length > 1 ? `${q.slice(0, -1).join(", ")} and ${q[q.length - 1]}` : q[0];
}
function logVote(activity, { at, key, name, tag, id, title, on }) {
  const recent = (e) => e.kind === "vote" && e.key === key && Date.parse(at) - Date.parse(e.at) < VOTE_MERGE_MS;
  const line = (e, games) => ({ ...e, games, text: `voted for ${listTitles(games)}` });
  if (on) {
    const top = activity[0];
    if (top && recent(top)) return [{ ...line(top, [...top.games.filter((g) => g.id !== id), { id, title }]), at }, ...activity.slice(1)];
    return [line({ at, name, tag, kind: "vote", key }, [{ id, title }]), ...activity];
  }
  const i = activity.findIndex((e) => recent(e) && e.games.some((g) => g.id === id));
  if (i < 0) return [{ at, name, tag, text: `took back their vote for “${title}”` }, ...activity];
  const games = activity[i].games.filter((g) => g.id !== id);
  return games.length
    ? activity.map((e, j) => (j === i ? line(e, games) : e))
    : activity.filter((_, j) => j !== i);
}

const historyKey = (board) => `history:${board.savedAt || "seed"}:v${board.version}`;
const votesDO = (env) => env.VOTES.get(env.VOTES.idFromName("board"));
const voterKey = (name) => name.toLowerCase().replace(/\s+/g, " ");
// Public shape: { itemId: ["Name", ...] } in voting order.
const publicVotes = (all) => Object.fromEntries(Object.entries(all).map(([id, l]) => [id, l.map((v) => v.n)]));

// { votes, round, activity, board }: round is when the current vote started and who started it.
async function readLive(env) {
  try {
    const { votes, round, activity, board } = await votesDO(env).state();
    return { votes: publicVotes(votes), round, activity, board };
  } catch {
    return { votes: {}, round: null, activity: [] }; // never let votes take the board down
  }
}

async function voteBody(request, env) {
  if (!(await authorized(request, env))) return { error: json({ error: "Wrong password" }, 401) };
  let body;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return { error: json({ error: "Bad JSON" }, 400) };
  }
  const name = str(body.name, 30);
  if (!name) return { error: json({ error: "Set your name first" }, 400) };
  return { body, name };
}

async function castVote(request, env) {
  const { body, name, error } = await voteBody(request, env);
  if (error) return error;
  const id = str(body.id, 40);
  const board = await currentBoard(env);
  const item = id && board.lanes.filter((l) => !l.trash).flatMap((l) => l.items).find((i) => i.id === id);
  if (!item) return json({ error: "That game isn't on the board anymore" }, 404);
  const { votes, activity } = await votesDO(env).cast(id, item.title, voterKey(name), name, await ipTag(request, env), !!body.on);
  return json({ votes: publicVotes(votes), activity });
}

async function resetVotes(request, env) {
  const { name, error } = await voteBody(request, env);
  if (error) return error;
  const entry = { at: new Date().toISOString(), name, tag: await ipTag(request, env), text: "started a new vote" };
  const { round, activity } = await votesDO(env).reset(entry);
  return json({ votes: {}, round, activity });
}

// ---- activity ---------------------------------------------------------------

// Short anonymous tag per visitor: HMAC of the IP with a secret salt, so the
// same person gets the same tag but the IP itself is never stored or shown.
// Without the ACTIVITY_SALT secret there are no tags: a known salt would let
// anyone check a guessed IP against a tag.
async function ipTag(request, env) {
  if (!env.ACTIVITY_SALT) return "";
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(env.ACTIVITY_SALT), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(ip)));
  return [...sig.slice(0, 2)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function describeChanges(before, after) {
  const out = [];
  const q = (s) => `“${s}”`;
  const index = (lanes) => {
    const m = new Map();
    for (const l of lanes) for (const it of l.items) m.set(it.id, { it, lane: l });
    return m;
  };
  const A = index(before), B = index(after);
  const laneName = (l) => (l.trash ? "Trashed" : l.name);

  for (const [id, { it, lane }] of B) {
    const old = A.get(id);
    if (!old) { out.push(`added ${q(it.title)} to ${laneName(lane)}`); continue; }
    if (old.it.suggested && !it.suggested) out.push(`kept suggestion ${q(it.title)}`);
    if (old.lane.id !== lane.id) {
      if (lane.trash) out.push(`trashed ${q(it.title)}`);
      else if (old.lane.trash) out.push(`restored ${q(it.title)} to ${laneName(lane)}`);
      else out.push(`moved ${q(it.title)} from ${laneName(old.lane)} to ${laneName(lane)}`);
    }
    if (old.it.title !== it.title) out.push(`renamed ${q(old.it.title)} to ${q(it.title)}`);
    else if (
      JSON.stringify([old.it.steam, old.it.tags, old.it.url || "", old.it.cover || ""]) !==
      JSON.stringify([it.steam, it.tags, it.url || "", it.cover || ""])
    ) out.push(`edited ${q(it.title)}`);
  }
  for (const [id, { it, lane }] of A) {
    if (!B.has(id)) out.push(it.suggested ? `passed on suggestion ${q(it.title)}` : lane.trash ? `permanently deleted ${q(it.title)}` : `deleted ${q(it.title)}`);
  }

  const LA = new Map(before.map((l) => [l.id, l])), LB = new Map(after.map((l) => [l.id, l]));
  for (const l of after) {
    if (l.trash) continue;
    const o = LA.get(l.id);
    if (!o) { out.push(`added column ${q(l.name)}`); continue; }
    if (o.name !== l.name) out.push(`renamed column ${q(o.name)} to ${q(l.name)}`);
    if (o.color !== l.color) out.push(`recolored ${q(l.name)}`);
    if (!!o.sortByDiscount !== !!l.sortByDiscount) out.push(`${l.sortByDiscount ? "turned on" : "turned off"} price sorting for ${q(l.name)}`);
    if ((o.showPrices !== false) !== (l.showPrices !== false)) out.push(`${l.showPrices !== false ? "turned on" : "turned off"} prices for ${q(l.name)}`);
  }
  for (const l of before) if (!l.trash && !LB.has(l.id)) out.push(`deleted column ${q(l.name)}`);
  const order = (ls) => ls.filter((l) => !l.trash && LA.has(l.id) && LB.has(l.id)).map((l) => l.id).join();
  if (order(before) !== order(after)) out.push("reordered columns");

  return out;
}

// ---- Steam ----------------------------------------------------------------

// shared.cloudflare.steamstatic.com 301-redirects every image here; go direct.
const ASSET_BASE = "https://shared.steamstatic.com/store_item_assets/";

// A lookup nobody answers is given up on. One new game takes three in a row, which
// has to fit in the 30 seconds Cloudflare gives work that goes on after an answer.
const LOOKUP_MS = 8000;
const lookup = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(LOOKUP_MS) });
const lookedUp = (app) => !!app && "price" in app && "earlyAccess" in app;

// lanes === null: refresh everything. Otherwise only look up what's missing: new
// games, and the ones Steam didn't answer about before.
async function refreshSteam(env, lanes) {
  const full = lanes === null;
  const cache = (await env.GAMES_KV.get("steam", "json")) || { apps: {} };
  if (full) lanes = (await currentBoard(env)).lanes;
  const all = [...new Set(lanes.flatMap((l) => l.items.flatMap((i) => i.steam)))];
  const todo = full ? all : all.filter((a) => !lookedUp(cache.apps[a]));
  if (!todo.length) return;

  const found = Object.fromEntries(all.map((a) => [a, {}])); // only what this run learned
  let priced = false;
  for (let i = 0; i < todo.length; i += 50) {
    const chunk = todo.slice(i, i + 50);

    try {
      const r = await lookup(
        `https://store.steampowered.com/api/appdetails?filters=price_overview&cc=us&appids=${chunk.join(",")}`,
        { headers: { "User-Agent": "Mozilla/5.0" } }
      );
      const data = await r.json();
      if (data) priced = true;
      for (const [a, v] of Object.entries(data || {})) {
        const app = found[a]; // none for an id typed with a leading zero: Steam answers without it
        if (!app) continue;
        const po = v && v.data && !Array.isArray(v.data) ? v.data.price_overview : null;
        app.price = po
          ? {
              discount: po.discount_percent,
              final: po.final_formatted,
              initial: po.initial_formatted,
            }
          : null;
      }
    } catch (e) {
      console.log("price lookup failed", e);
    }

    try {
      const q = JSON.stringify({
        ids: chunk.map((a) => ({ appid: Number(a) })),
        context: { language: "english", country_code: "US" },
        data_request: { include_assets: true, include_platforms: true, include_release: true },
      });
      const r = await lookup(
        `https://api.steampowered.com/IStoreBrowseService/GetItems/v1/?input_json=${encodeURIComponent(q)}`
      );
      const items = ((await r.json()).response || {}).store_items || [];
      for (const it of items) {
        const app = found[it.appid || it.id]; // `appid` is 0 for a game Steam no longer lists
        if (!app) continue;
        const as = it.assets || {};
        const name = as.library_capsule || as.header;
        if (as.asset_url_format && name) {
          app.cover = ASSET_BASE + as.asset_url_format.replace("${FILENAME}", name);
        }
        if (it.name) app.name = it.name;
        app.earlyAccess = !!(it.is_early_access || it.release?.is_early_access);
        const pf = it.platforms;
        if (pf) {
          Object.assign(app, {
            deck: pf.steam_deck_compat_category || 0, // 0 unknown, 1 unsupported, 2 playable, 3 verified
            steamos: pf.steam_os_compat_category || 0,
            linuxNative: !!pf.steamos_linux,
          });
        }
      }
    } catch (e) {
      console.log("cover lookup failed", e);
    }
  }
  // ProtonDB tiers change slowly, and Workers cap outbound requests per run,
  // so refresh a rotating slice each time (oldest first), plus any new games.
  const checked = (a) => cache.apps[a]?.proton?.checked || "";
  const proton = all
    .filter((a) => full || !cache.apps[a]?.proton)
    .sort((x, y) => checked(x).localeCompare(checked(y)))
    .slice(0, full ? 30 : 15);
  await Promise.all(proton.map(async (a) => {
    try {
      const r = await lookup(`https://www.protondb.com/api/v1/reports/summaries/${a}.json`, { headers: { "User-Agent": "Mozilla/5.0" } });
      if (!r.ok && r.status !== 404) return; // 404 is a game nobody reported on; trouble there keeps what we had
      const d = r.ok ? await r.json() : null;
      found[a].proton = { tier: d ? d.tier : null, checked: new Date().toISOString() };
    } catch (e) {
      console.log("protondb lookup failed", a, e);
    }
  }));

  const learned = Object.entries(found).filter(([, app]) => Object.keys(app).length);
  if (!learned.length) return;
  // Another save's lookup can have finished since this one started, so what was
  // learned goes on top of what's there now. A full run also drops games that left the board.
  const store = async () => {
    const now = (await env.GAMES_KV.get("steam", "json")) || { apps: {} };
    const kept = Object.entries(now.apps).filter(([a]) => !full || found[a] || !cache.apps[a]);
    const apps = Object.fromEntries(kept);
    for (const [a, app] of learned) apps[a] = { ...apps[a], ...app };
    if (!full && JSON.stringify(apps) === JSON.stringify(now.apps)) return; // a free KV plan has few writes a day
    // The page shows "updated" as the time of the prices, so a run that got none leaves it.
    const updated = full && priced ? new Date().toISOString() : now.updated || new Date().toISOString();
    await env.GAMES_KV.put("steam", JSON.stringify({ updated, apps }));
  };
  // KV takes one write a second per key: of two games added in a row, the second needs another try.
  await store().catch(() => new Promise((r) => setTimeout(r, 1100)).then(store))
    .catch((e) => console.log("couldn't store the Steam cache", e));
}

async function steamSearch(q) {
  q = q.trim().slice(0, 300);
  if (!q) return json({ items: [] });
  // A pasted store/community link (or a bare app id) resolves straight to that app.
  const link = /(?:steampowered\.com|steamcommunity\.com)\/app\/(\d{1,9})/i.exec(q) || /^(\d{1,9})$/.exec(q);
  if (link) {
    const input = JSON.stringify({
      ids: [{ appid: Number(link[1]) }],
      context: { language: "english", country_code: "US" },
      data_request: { include_assets: true },
    });
    const r = await fetch(`https://api.steampowered.com/IStoreBrowseService/GetItems/v1/?input_json=${encodeURIComponent(input)}`)
      .then((r) => r.json()).catch(() => ({}));
    const it = ((r.response || {}).store_items || [])[0];
    if (it && it.name) {
      const as = it.assets || {};
      const file = as.small_capsule || as.header;
      const image = as.asset_url_format && file ? ASSET_BASE + as.asset_url_format.replace("${FILENAME}", file) : "";
      return json({ items: [{ id: link[1], name: it.name, image }] });
    }
    if (!/^\d+$/.test(q)) return json({ items: [] });
  }
  q = q.slice(0, 100);
  const r = await fetch(
    `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(q)}&cc=us&l=en`,
    { headers: { "User-Agent": "Mozilla/5.0" } }
  );
  const data = await r.json().catch(() => ({}));
  return json({
    items: (data.items || []).slice(0, 8).map((i) => ({ id: String(i.id), name: i.name, image: i.tiny_image })),
  });
}

// Small pre-resized covers (192x288 JPEG) made by make-thumbs.py on the Mac.
async function thumb(file, env) {
  const m = /^(\d{1,9})\.jpg$/.exec(file);
  if (!m) return new Response("Not found", { status: 404 });
  const value = await env.GAMES_KV.get(`thumb:${m[1]}`, { type: "arrayBuffer", cacheTtl: 86400 });
  if (!value) return new Response("Not found", { status: 404 });
  return new Response(value, {
    headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=2592000, immutable" },
  });
}

async function image(name, env) {
  if (!/^[\w.-]+$/.test(name)) return new Response("Not found", { status: 404 });
  const { value, metadata } = await env.GAMES_KV.getWithMetadata(`img:${name}`, "arrayBuffer");
  if (!value) return new Response("Not found", { status: 404 });
  return new Response(value, {
    headers: {
      "Content-Type": (metadata && metadata.type) || "image/jpeg",
      "Cache-Control": "public, max-age=86400",
    },
  });
}
