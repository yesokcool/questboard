// The Worker, with KV behaving the way Cloudflare documents it and a local copy
// doesn't: it answers after a moment, takes one write a second per key (more
// throw, unless ANY_RATE is set), and a city that has read a key keeps seeing
// that value for a while (60 seconds there, STALE_MS here).
//   https://developers.cloudflare.com/kv/platform/limits/
//   https://developers.cloudflare.com/kv/concepts/how-kv-works/
// A request's X-City header says where it lands; the Durable Object is in a
// city of its own. Steam and ProtonDB are made up: nothing reaches the internet.
import worker, { Votes as Real } from "../worker.js";

const lastPut = new Map(); // key -> when
const seen = new Map(); // "city key" -> { at, value }
// What's down: "kv" (every write fails), "storage" (the object's writes), "steam" (it and
// ProtonDB refuse), "answers" (they take a request and never answer), "protondb" (only it does that).
const broken = new Set();

const travel = () => new Promise((r) => setTimeout(r, 5 + Math.random() * 20));

const like = (env, city) => ({
  ...env,
  GAMES_KV: {
    async get(key, type) {
      const hit = seen.get(`${city} ${key}`);
      const fresh = hit && Date.now() - hit.at < Number(env.STALE_MS || 0);
      if (!fresh) await travel();
      const text = fresh ? hit.value : await env.GAMES_KV.get(key);
      if (!fresh) seen.set(`${city} ${key}`, { at: Date.now(), value: text });
      return text !== null && type === "json" ? JSON.parse(text) : text;
    },
    async put(key, value, options) {
      await travel();
      const tooSoon = !env.ANY_RATE && Date.now() - (lastPut.get(key) || 0) < 1000;
      if (broken.has("kv") || tooSoon) throw new Error("KV PUT failed: 429 Too Many Requests");
      lastPut.set(key, Date.now());
      await env.GAMES_KV.put(key, value, options);
      seen.set(`${city} ${key}`, { at: Date.now(), value });
    },
    getWithMetadata: (...a) => env.GAMES_KV.getWithMetadata(...a),
  },
});

export default {
  fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    const [, what, state] = /^\/test\/(kv|storage|steam|answers|protondb)-(down|up)$/.exec(pathname) || [];
    if (what) {
      broken[state === "down" ? "add" : "delete"](what);
      return new Response("{}");
    }
    return worker.fetch(request, like(env, request.headers.get("X-City") || "here"), ctx);
  },
  scheduled: (event, env, ctx) => worker.scheduled(event, like(env, "cron"), ctx),
};

export class Votes extends Real {
  constructor(ctx, env) {
    super(ctx, like(env, "object"));
    // What a value over 8 MB or a used-up daily limit does: the write fails, on its own.
    const put = ctx.storage.put.bind(ctx.storage);
    ctx.storage.put = async (...a) => {
      if (broken.has("storage")) throw new Error("the storage refused");
      return put(...a);
    };
  }
}

// Every app costs $9.99 and has a cover, except one that Steam no longer lists: about
// that it answers the way the real one does. So does the search about a game Steam
// never had: with another game.
const UNLISTED = 404;
const ELSEWHERE = /^Not on Steam/;
globalThis.fetch = async (input, { signal } = {}) => {
  if (broken.has("steam")) return new Response("Too many requests", { status: 429 });
  const url = new URL(input);
  if (broken.has("answers") || (broken.has("protondb") && url.hostname === "www.protondb.com")) {
    await new Promise((_, giveUp) => {
      setTimeout(giveUp, 60000);
      signal?.addEventListener("abort", () => giveUp(signal.reason));
    });
  }
  if (url.pathname === "/api/appdetails") {
    const price_overview = { discount_percent: 0, final_formatted: "$9.99", initial_formatted: "$9.99" };
    return Response.json(Object.fromEntries(url.searchParams.get("appids").split(",").map(Number)
      .map((id) => [id, id === UNLISTED ? { success: false } : { success: true, data: { price_overview } }])));
  }
  if (url.pathname.startsWith("/IStoreBrowseService/")) {
    const { ids } = JSON.parse(url.searchParams.get("input_json"));
    return Response.json({ response: { store_items: ids.map(({ appid }) => appid === UNLISTED ? { id: appid, success: 15, visible: false, name: "", appid: 0 } : ({
      id: appid, success: 1, appid, name: `Steam game ${appid}`,
      assets: { asset_url_format: `steam/apps/${appid}/\${FILENAME}`, library_capsule: "cover.jpg", small_capsule: "small.jpg" },
      platforms: { steam_deck_compat_category: 3 },
    })) } });
  }
  if (url.pathname === "/api/storesearch/") {
    const term = url.searchParams.get("term");
    return Response.json({ items: [{ id: 777, name: ELSEWHERE.test(term) ? "Some Other Game" : term }] });
  }
  if (url.hostname === "www.protondb.com") return Response.json({ tier: "gold" });
  throw new Error(`the tests don't know ${url}`);
};
