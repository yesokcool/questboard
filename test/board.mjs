// Runs a board on this computer for the tests, with made-up games.
import { fileURLToPath } from "node:url";
import { createTestHarness } from "wrangler";

export const game = (id, title = id) => ({ id, title, steam: [], tags: [] });
export const lane = (id, name, items = []) => ({ id, name, color: "#4a90e2", sortByDiscount: false, showPrices: true, items });
export const seed = (version = 57) => ({
  version,
  savedAt: "2026-12-01T00:00:00.000Z",
  lanes: [lane("inbox", "Inbox", [game("g1", "Game 1"), game("g2", "Game 2")]), lane("play", "To Play", [game("g3", "Game 3")])],
  dismissed: [],
});

// board: what KV holds before the first request (a board from before the Durable
// Object kept it). staleMs: how long a city keeps seeing the KV value it read.
export async function startBoard({ board = seed(), staleMs = 0, vars, root = fileURLToPath(new URL("..", import.meta.url)) } = {}) {
  const server = createTestHarness({
    root,
    workers: [{
      config: {
        name: "board",
        main: "test/cloudflare.js",
        compatibility_date: "2024-09-23",
        rules: [{ type: "Text", globs: ["**/*.html", "**/*.svg"], fallthrough: true }],
        kv_namespaces: [{ binding: "GAMES_KV", id: "test" }],
        durable_objects: { bindings: [{ name: "VOTES", class_name: "Votes" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["Votes"] }],
        vars: { OPEN_EDITING: "true", ACTIVITY_SALT: "test", SUGGEST_TOKEN: "test", STALE_MS: String(staleMs), ...vars },
      },
    }],
  });
  const { url } = await server.listen();
  const worker = server.getWorker();
  const kv = (await worker.getEnv()).GAMES_KV;
  if (board) await kv.put("board", JSON.stringify(board));

  const call = async (path, { method = "GET", body, name = "Tester", city = "here", token } = {}) => {
    const r = await fetch(new URL(path, url), {
      method,
      headers: { "X-Editor": name, "X-City": city, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body && JSON.stringify(body),
    });
    return { status: r.status, ...(await r.json().catch(() => ({}))) }; // an uncaught error answers 500 with a page
  };
  return {
    server, worker, url, kv, call,
    load: async (opts) => (await call("/api/board", opts)).board,
    save: (b, opts) => call("/api/board", { method: "PUT", body: { version: b.version, lanes: b.lanes, dismissed: b.dismissed || [] }, ...opts }),
    vote: (id, on, name) => call("/api/vote", { method: "POST", body: { id, on, name } }),
    inKv: async (key = "board") => JSON.parse(await kv.get(key)),
    stop: () => server.close(),
  };
}

export const titles = (b) => b.lanes.filter((l) => !l.trash).flatMap((l) => l.items.map((i) => i.title));
export const inTrash = (b) => b.lanes.filter((l) => l.trash).flatMap((l) => l.items.map((i) => i.title));
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// Waits until check() gives something, up to ten seconds.
export async function until(check) {
  for (const end = Date.now() + 10000; Date.now() < end; await wait(100)) {
    const got = await check();
    if (got) return got;
  }
  throw new Error("waited ten seconds for it");
}
