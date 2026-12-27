import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { game, inTrash, lane, seed, startBoard, titles, until, wait } from "./board.mjs";

const running = [];
const start = async (opts) => { const b = await startBoard(opts); running.push(b); return b; };
after(() => Promise.all(running.map((b) => b.stop())));

const add = (board, item) => { const c = structuredClone(board); c.lanes[0].items.push(item); return c; };
const without = (board, id) => { const c = structuredClone(board); for (const l of c.lanes) l.items = l.items.filter((i) => i.id !== id); return c; };
const move = (board, id, to) => {
  const it = board.lanes.flatMap((l) => l.items).find((i) => i.id === id);
  const c = without(board, id);
  c.lanes.find((l) => l.id === to).items.push(it);
  return c;
};
const codes = (...rs) => rs.map((r) => r.status).sort().join();

test("thirty pairs of saves at the same moment: one is stored, the other is told", async () => {
  const b = await start({ vars: { ANY_RATE: "yes" } });
  for (let i = 0; i < 30; i++) {
    const at = await b.load();
    const mine = { A: add(at, game(`a${i}`)), B: add(at, game(`b${i}`)) };
    const [a, z] = await Promise.all([b.save(mine.A, { name: "A" }), b.save(mine.B, { name: "B" })]);
    assert.equal(codes(a, z), "200,409", `pair ${i}`);
    const [won, lost, told] = a.status === 200 ? ["a", "b", z] : ["b", "a", a];
    assert.ok(titles(await b.load()).includes(won + i), `pair ${i}: the stored one is there`);
    assert.ok(titles(told.board).includes(won + i), `pair ${i}: the other is given the stored version`);
    assert.equal((await b.save(add(told.board, game(lost + i)))).status, 200, `pair ${i}: and redoes the change on it`);
  }
  const end = await b.load();
  assert.equal(end.version, 57 + 60);
  assert.equal(titles(end).length, 3 + 60);
  const { activity } = await b.call("/api/board");
  assert.equal(activity.filter((e) => /^added/.test(e.text)).length, 60);
});

test("a save against votes, deletes and restores at the same moment", async () => {
  const b = await start({ vars: { ANY_RATE: "yes" } });
  for (let i = 0; i < 10; i++) {
    // votes don't clash with a save, or with each other
    let at = await b.load();
    const [s, ...v] = await Promise.all([
      b.save(add(at, game(`v${i}`))),
      b.vote("g1", true, `Ann ${i}`), b.vote("g1", true, `Bo ${i}`), b.vote("g3", true, `Cy ${i}`),
    ]);
    assert.equal(codes(s, ...v), "200,200,200,200");
    const { votes } = await b.call("/api/votes");
    assert.equal(votes.g1.length, 2 * (i + 1));
    assert.equal(votes.g3.length, i + 1);

    // one adds while the other trashes, restores, then deletes forever
    for (const change of [(x) => move(x, `v${i}`, "trash"), (x) => move(x, `v${i}`, "inbox"), (x) => without(x, `v${i}`)]) {
      at = await b.load();
      const other = change(at), extra = `x${i}-${at.version}`;
      const [p, q] = await Promise.all([b.save(add(at, game(extra))), b.save(other)]);
      assert.equal(codes(p, q), "200,409");
      const now = await b.load();
      assert.deepEqual([titles(now), inTrash(now)], p.status === 200
        ? [titles(add(at, game(extra))), inTrash(at)]
        : [titles(other), inTrash(other)]);
      if (p.status === 200) assert.equal((await b.save(change(now))).status, 200);
    }
  }
});

test("two cities: the other person's change is there right away, and a save can't undo it", async () => {
  const b = await start({ staleMs: 60000 });
  await b.load({ city: "chicago" });
  await b.save(add(await b.load({ city: "dallas" }), game("from Dallas")), { city: "dallas" });
  const there = await b.load({ city: "chicago" });
  assert.ok(titles(there).includes("from Dallas"));
  await b.save(add(there, game("from Chicago")), { city: "chicago" });
  const now = titles(await b.load({ city: "dallas" }));
  assert.ok(now.includes("from Dallas") && now.includes("from Chicago"));
  assert.equal((await b.vote("from Chicago", true, "Ann")).status, 200);
});

test("a run of quick edits is stored, and KV catches up with every version", async () => {
  const b = await start();
  const at = await b.load();
  for (let i = 0; i < 6; i++) {
    at.lanes[0].items.push(game(`quick ${i}`));
    const r = await b.save(at);
    assert.equal(r.status, 200);
    at.version = r.version;
  }
  const copy = await until(async () => { const c = await b.inKv(); return c.version === 63 && c; });
  assert.deepEqual(copy, await b.load());
  const kept = await until(async () => { const { keys } = await b.kv.list({ prefix: "history:" }); return keys.length === 6 && keys; });
  assert.deepEqual(kept.map((k) => k.name.split(":v")[1]).sort(), ["57", "58", "59", "60", "61", "62"]);
  assert.ok(kept.every((k) => k.expiration > Date.now() / 1000 + 29 * 86400));
});

for (const [first, go] of [
  ["looking at it", async (b) => { assert.equal((await b.load()).version, 57); return 57; }],
  ["a save from a page that was already open", async (b) => { assert.equal((await b.save(add(seed(), game("new")))).status, 200); return 58; }],
  ["a save from an old version", async (b) => { const r = await b.save(add(seed(41), game("new"))); assert.equal(r.status, 409); assert.equal(r.board.version, 57); return 57; }],
  ["a vote", async (b) => { assert.equal((await b.vote("g3", true, "Ann")).status, 200); return 57; }],
  ["twenty at once", async (b) => {
    const rs = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? b.call("/api/board") : b.save(add(seed(), game("new"))))));
    assert.equal(rs.filter((r) => r.status === 409).length, 9);
    return 58;
  }],
]) {
  test(`a board that was in KV comes over by itself, the first thing being ${first}`, async () => {
    const b = await start();
    const version = await go(b);
    const now = await b.load();
    assert.equal(now.version, version);
    assert.deepEqual(titles(now).filter((t) => t !== "new"), ["Game 1", "Game 2", "Game 3"]);
  });
}

test("going back to the worker.js before this, and forward again, loses nothing", async () => {
  const b = await start();
  await b.save(add(await b.load(), game("before")));
  // what it reads
  const old = await until(async () => { const c = await b.inKv(); return c.version === 58 && c; });
  assert.ok(titles(old).includes("before"));
  // what it writes: straight to KV
  await b.kv.put("board", JSON.stringify({ ...add(old, game("meanwhile")), version: 59 }));
  const now = await b.load();
  assert.equal(now.version, 59);
  assert.equal((await b.save(add(now, game("after")))).status, 200);
  assert.deepEqual(titles(await b.load()), ["Game 1", "Game 2", "before", "meanwhile", "after", "Game 3"]);
});

test("a backup put back by hand with a higher version is the board, and what it replaced is kept", async () => {
  const b = await start();
  await b.save(without(await b.load(), "g1"));
  await until(async () => (await b.inKv()).version === 58);
  await b.kv.put("board", JSON.stringify(seed(100)));
  const now = await b.load();
  assert.equal(now.version, 100);
  assert.ok(titles(now).includes("Game 1"));
  await until(async () => (await b.kv.list({ prefix: "history:" })).keys.some((k) => k.name.endsWith(":v58")));
});

const kept = async (b) => Promise.all((await b.kv.list({ prefix: "history:" })).keys.map(async (k) => titles(await b.inKv(k.name)).join()));

test("going back before the last save reached KV, and forward again, loses nothing", async () => {
  const b = await start();
  const at = await b.load();
  await b.call("/test/kv-down");
  const last = await b.save(add(at, game("not copied")));
  assert.equal(last.version, 58);
  // the worker.js before this never saw that one, and also calls its save 58
  await b.kv.put("board", JSON.stringify({ ...add(at, game("meanwhile")), version: 58, savedAt: new Date(Date.now() + 50).toISOString() }));
  await b.call("/test/kv-up");
  const now = await b.load();
  assert.ok(titles(now).includes("meanwhile"), "the newest save is the board");
  assert.equal((await b.save({ ...add(at, game("x")), version: 58 })).status, 409, "a page open on the other 58 can't save over it");
  assert.equal((await b.save(add(now, game("after")))).status, 200);
  await until(async () => titles(await b.inKv()).includes("after"));
  await until(async () => { const k = await kept(b); return k.some((t) => t.includes("not copied")) && k.some((t) => t.includes("meanwhile")); });
});

test("a backup put back a moment after a save isn't written over by that save's copy", async () => {
  const b = await start();
  await b.save(add(await b.load(), game("mess")));
  await b.kv.put("board", JSON.stringify(seed(100)));
  await until(async () => (await kept(b)).some((t) => t.includes("mess")));
  assert.deepEqual(titles(await b.inKv()), ["Game 1", "Game 2", "Game 3"]);
  assert.deepEqual(titles(await b.load()), ["Game 1", "Game 2", "Game 3"]);
});

test("a city where KV still shows the board from before a backup was put back can't bring it back", async () => {
  const b = await start({ staleMs: 60000 });
  await b.save(add(await b.load(), game("mess")));
  await until(async () => (await b.inKv()).version === 58);
  await b.load({ city: "chicago" });
  await b.kv.put("board", JSON.stringify(seed(100)));
  for (const city of ["dallas", "chicago"]) assert.ok(!titles(await b.load({ city })).includes("mess"), city);
});

test("an old version sent as a save is the board at once, in every city, and stays it", async () => {
  const b = await start({ staleMs: 60000 });
  await b.save(add(await b.load({ city: "chicago" }), game("mess")), { city: "chicago" });
  const mess = await until(async () => { const c = await b.inKv(); return c.version === 58 && c; });
  assert.equal((await b.save({ ...seed(), version: mess.version }, { city: "dallas" })).status, 200);
  assert.equal((await b.save(add(mess, game("more mess")), { city: "chicago" })).status, 409);
  const back = await b.load({ city: "chicago" });
  assert.deepEqual(titles(back), ["Game 1", "Game 2", "Game 3"]);
  await b.save(add(back, game("after")), { city: "chicago" });
  assert.deepEqual(titles(await until(() => b.inKv().then((c) => c.version === 60 && c))), ["Game 1", "Game 2", "after", "Game 3"]);
  await until(async () => (await kept(b)).some((t) => t.includes("mess")));
});

test("something in KV that isn't a board doesn't take the board down", async () => {
  const b = await start();
  await b.save(add(await b.load(), game("fine")));
  await until(async () => (await b.inKv()).version === 58);
  for (const bad of ['{"version":99,"lanes":[{"id"', "[]", '{"version":99}', '{"version":99,"lanes":[{}]}']) {
    await b.kv.put("board", bad);
    assert.ok(titles(await b.load()).includes("fine"), bad);
  }
  assert.equal((await b.save(add(await b.load(), game("more")))).status, 200);
  assert.ok(titles(await until(() => b.inKv().then((c) => c.version === 59 && c))).includes("more"));
});

test("a damaged board on the first visit is left alone, and isn't shown as an empty one", async () => {
  const b = await start({ board: null });
  await b.kv.put("board", "{oops");
  assert.equal((await b.call("/api/board")).status, 500);
  assert.equal((await b.save({ version: 0, lanes: [] })).status, 500);
  await wait(2500);
  assert.equal(await b.kv.get("board"), "{oops");
});

test("a board without a version, typed by hand or very old, can be edited", async () => {
  const { version, savedAt, dismissed, ...old } = seed();
  const b = await start({ board: old });
  assert.equal((await b.save(add(await b.load(), game("new")))).status, 200);
  assert.deepEqual(titles(await b.load()), ["Game 1", "Game 2", "new", "Game 3"]);
});

test("with KV turning writes down, saves are stored and the copy follows later", async () => {
  const b = await start();
  await b.call("/test/kv-down");
  assert.equal((await b.save(add(await b.load(), game("kept")))).status, 200);
  await wait(2500);
  assert.equal((await b.inKv()).version, 57);
  assert.ok(titles(await b.load()).includes("kept"));
  await b.call("/test/kv-up");
  assert.equal((await b.save(add(await b.load(), game("also")))).status, 200);
  await until(async () => (await b.inKv()).version === 59);
  await until(async () => (await b.kv.list({ prefix: "history:" })).keys.length === 2);
});

test("a save the object couldn't store doesn't say it was saved", async () => {
  const b = await start();
  const at = await b.load();
  await b.call("/test/storage-down");
  assert.equal((await b.save(add(at, game("new")))).status, 500);
  await b.call("/test/storage-up");
  assert.equal((await b.save(add(at, game("new")))).status, 200);
});

test("the monthly picks and the tidy don't undo a save made at the same moment", async () => {
  const b = await start({ vars: { ANY_RATE: "yes" } });
  for (let i = 0; i < 10; i++) {
    const at = await b.load();
    const [mine, picks, tidy] = await Promise.all([
      b.save(add(at, game(`mine${i}`))),
      b.call("/api/suggestions", { method: "POST", token: "test", body: { items: [{ title: `Pick ${i}`, steam: String(1000 + i), why: "fun" }] } }),
      b.call("/api/tidy", { method: "POST", token: "test", body: { updates: [{ id: "g1", title: `Tidied ${i}` }] } }),
    ]);
    assert.equal(codes(picks, tidy), "200,200");
    assert.equal(picks.added.length, 1);
    const now = titles(await b.load());
    assert.ok(now.includes(`Pick ${i}`) && now.includes(`Tidied ${i}`));
    assert.equal(now.includes(`mine${i}`), mine.status === 200);
  }
  const { activity } = await b.call("/api/board");
  assert.equal(activity.filter((e) => e.name === "Weekly picks" && /^suggested/.test(e.text)).length, 10);
  assert.equal(activity.filter((e) => e.name === "AI tidy" && /^renamed/.test(e.text)).length, 10);
});

test("the picks skip a game that's on the board or was turned down, in any script, and no other", async () => {
  const board = { ...seed(), dismissed: [{ title: "Ведьмак 3", steam: [] }, { title: "Turned Down", steam: ["31337"] }] };
  board.lanes[0].items.push(...["원신", "Pokémon Légendes", "Baldur's Gate 3", "ELDEN RING 艾尔登法环", "龍が如く7", "???"].map((t) => game(t)));
  const b = await start({ board });
  const pick = async (...picks) => {
    const items = picks.map(([title, steam], i) => ({ title, steam: steam || String(5000 + i) }));
    const r = await b.call("/api/suggestions", { method: "POST", token: "test", body: { items } });
    return [r.added.map((i) => i.title), r.skipped];
  };
  const there = ["원신!", "POKÉMON LÉGENDES", "Baldurs Gate 3™", "Elden Ring", "龍が如く 7", "ведьмак 3", "turned down"];
  assert.deepEqual(await pick(...there.map((t) => [t]), ["Another name", "31337"]), [[], [...there, "Another name"]]);
  const fresh = ["モンスターハンター", "ペルソナ7", "Сталкер 3", "ELDEN RING NIGHTREIGN", "!!!"];
  assert.deepEqual(await pick(...fresh.map((t) => [t])), [fresh, []]);
});

test("a pick without an app id gets the Steam page of that game or none, never another game's", async () => {
  const b = await start();
  const r = await b.call("/api/suggestions", { method: "POST", token: "test", body: { items: [
    { title: "Found by name" }, { title: "Not on Steam 1", steam: "" }, { title: "Not on Steam 2", steam: "" },
  ] } });
  assert.deepEqual([r.added, r.skipped], [[
    { title: "Found by name", steam: ["777"] }, { title: "Not on Steam 1", steam: [] }, { title: "Not on Steam 2", steam: [] },
  ], []]);
});

test("the page and the server compare titles the same way", () => {
  const [page, server] = ["index.html", "worker.js"].map((f) =>
    /const norm = [\s\S]*?\n}\n/.exec(readFileSync(new URL(`../${f}`, import.meta.url), "utf8"))[0]);
  assert.equal(page, server);
});

test("two Steam games added in a row both keep their price", async () => {
  const b = await start();
  const at = await b.load();
  for (const id of ["111", "222"]) {
    at.lanes[0].items.push({ ...game(id), steam: [id] });
    const r = await b.save(at);
    assert.equal(r.status, 200);
    at.version = r.version;
  }
  const apps = await until(async () => { const { steam } = await b.call("/api/board"); return steam.apps["111"] && steam.apps["222"] && steam.apps; });
  for (const id of ["111", "222"]) assert.equal(apps[id].price.final, "$9.99");
});

test("a save is answered at once when Steam and ProtonDB never answer, and so are the picks and the tidy", async () => {
  const b = await start();
  await b.call("/test/answers-down");
  const soon = (what) => Promise.race([what, wait(4000).then(() => ({ status: "no answer in 4 seconds" }))]);
  const at = await b.load();
  const mine = await soon(b.save(add(at, { ...game("mine"), steam: ["111"] })));
  assert.equal(mine.status, 200);
  assert.equal((await soon(b.save({ ...add(at, { ...game("mine"), steam: ["111"], tags: ["co-op"] }), version: mine.version }))).status, 200);
  const send = (path, body) => soon(b.call(path, { method: "POST", token: "test", body }));
  assert.equal((await send("/api/suggestions", { items: [{ title: "Pick", steam: "222" }] })).status, 200);
  assert.equal((await send("/api/tidy", { updates: [{ id: "g1", steam: ["333"] }] })).status, 200);
  assert.deepEqual(titles(await b.load()), ["Pick", "Game 1", "Game 2", "mine", "Game 3"]);
});

test("a game Steam didn't answer about is looked up again at the next save", async () => {
  const b = await start();
  await b.call("/test/steam-down");
  assert.equal((await b.save(add(await b.load(), { ...game("new"), steam: ["111"] }))).status, 200);
  await wait(500);
  await b.call("/test/steam-up");
  assert.equal((await b.save(add(await b.load(), game("another")))).status, 200);
  const app = await until(async () => (await b.call("/api/board")).steam.apps["111"]);
  assert.deepEqual([app.price.final, app.name, app.proton.tier], ["$9.99", "Steam game 111", "gold"]);
});

for (const [what, id] of [["a game Steam no longer lists", "404"], ["an app id with a leading zero", "0111"]]) {
  test(`${what} doesn't keep a later game's price and cover away`, async () => {
    const b = await start();
    const app = (a) => until(async () => (await b.call("/api/board")).steam?.apps[a]);
    assert.equal((await b.save(add(await b.load(), { ...game("odd"), steam: [id] }))).status, 200);
    const odd = await app(id);
    if (id === "404") assert.deepEqual([odd.price, odd.earlyAccess], [null, false]); // so it isn't asked about at every save
    await wait(1100);
    assert.equal((await b.save(add(await b.load(), { ...game("new"), steam: ["222"] }))).status, 200);
    const { price, name, cover, deck } = await app("222");
    assert.deepEqual([price?.final, name, !!cover, deck], ["$9.99", "Steam game 222", true, 3]);
  });
}

test("ProtonDB never answering doesn't keep a new game's price away", async () => {
  const b = await start();
  await b.call("/test/protondb-down");
  const asked = Date.now();
  assert.equal((await b.save(add(await b.load(), { ...game("new"), steam: ["111"] }))).status, 200);
  assert.ok(Date.now() - asked < 4000);
  await wait(6000); // it's given up on after eight seconds
  const app = await until(async () => (await b.call("/api/board")).steam.apps["111"]);
  assert.equal(app.price.final, "$9.99");
  assert.equal(app.proton, undefined);
});

test("a slow lookup doesn't undo what a later save's lookup found", async () => {
  const b = await start();
  await b.call("/test/protondb-down");
  const first = await b.save(add(await b.load(), { ...game("one"), steam: ["111"] }));
  await wait(500);
  await b.call("/test/protondb-up");
  const at = await b.load();
  assert.equal(at.version, first.version);
  assert.equal((await b.save(add(at, { ...game("two"), steam: ["222"] }))).status, 200);
  const both = async () => { const { apps } = (await b.call("/api/board")).steam; return apps["111"] && apps["222"] && apps; };
  await until(both);
  await wait(9000); // the first save's lookup has given up on ProtonDB and stored its part
  const apps = await both();
  assert.deepEqual([apps["111"].proton.tier, apps["222"].price.final], ["gold", "$9.99"]);
});

test("Steam being down doesn't fail a save, or pass old prices off as new", async () => {
  const board = seed();
  board.lanes[0].items[0].steam = ["111"];
  const b = await start({ board });
  await b.worker.scheduled({ cron: "0 11 * * *", scheduledTime: new Date() });
  const before = await until(async () => { const { steam } = await b.call("/api/board"); return steam.updated && steam; });
  assert.equal(before.apps["111"].proton.tier, "gold");
  await b.call("/test/steam-down");
  assert.equal((await b.save(add(await b.load(), { ...game("new"), steam: ["222"] }))).status, 200);
  await b.worker.scheduled({ cron: "0 11 * * *", scheduledTime: new Date() });
  await wait(2500);
  const { steam } = await b.call("/api/board");
  assert.equal(steam.updated, before.updated);
  assert.equal(steam.apps["111"].price.final, "$9.99");
  assert.equal(steam.apps["111"].proton.tier, "gold");
});

test("a page whose answer got lost can tell the save was its own", async () => {
  const b = await start();
  const at = await b.load();
  const body = { version: at.version, lanes: add(at, game("mine")).lanes, saveId: "abc" };
  assert.equal((await b.call("/api/board", { method: "PUT", body })).status, 200);
  const again = await b.call("/api/board", { method: "PUT", body });
  assert.equal(again.status, 409);
  assert.equal(again.board.saveId, "abc");
  assert.equal((await b.call("/api/votes")).version, again.board.version);
  await b.save(add(again.board, game("someone else's")));
  assert.equal((await b.call("/api/board", { method: "PUT", body })).board.saveId, undefined);
});

test("the weekly backup is the board as it is, not KV's older copy", async () => {
  const b = await start({ staleMs: 60000 });
  await b.save({ ...(await b.load()), lanes: [lane("inbox", "Inbox", [game("only")])] });
  await b.worker.scheduled({ cron: "0 17 * * 4", scheduledTime: new Date("2026-12-24T17:00:00Z") });
  assert.deepEqual(titles(await b.inKv("backup:2026-12-24")), ["only"]);
});
