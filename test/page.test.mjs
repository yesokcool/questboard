import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startBoard, titles, until, wait } from "./board.mjs";
import { openPage } from "./page.mjs";

let b;
before(async () => { b = await startBoard({ vars: { ANY_RATE: "yes" } }); });
after(() => b.stop());

const votes = async () => Object.values((await b.call("/api/votes")).votes).flat().length;

test("New vote asks about the votes there are now, not the ones the page last saw", async () => {
  await b.vote("g1", true, "Ann");
  await b.vote("g2", true, "Ann");
  const page = await openPage(b);
  for (const who of ["Bo", "Cy", "Di"]) await b.vote("g3", true, who);
  page.click("New vote");
  page.click("New vote"); // a double click is one question
  await until(() => page.says() === "New vote started ✓");
  assert.deepEqual(page.asked, ["Start a new vote? This clears all 5 votes for everyone."]);
  assert.equal(await votes(), 0);
});

test("New vote clears nothing while the page can't see the votes", async () => {
  await b.vote("g1", true, "Ann");
  const page = await openPage(b);
  page.offline = true;
  page.click("New vote");
  await until(() => page.says() === "Couldn't start a new vote: Failed to fetch");
  page.offline = false;
  page.instead["/api/votes"] = () => Response.json({ votes: {}, round: null, activity: [] }); // what the server says when the votes don't answer it
  page.click("New vote");
  await until(() => page.says() === "Couldn't start a new vote: the votes didn't load");
  assert.deepEqual(page.asked, []);
  assert.equal(await votes(), 1);
});

const NOT_SAVED = "Not saved — click to retry";
const addGame = (page, title) => page.run(`quickAdd({ title: ${JSON.stringify(title)}, steam: [] })`);
const stored = async (title) => titles(await b.load()).includes(title);

for (const back of ["online", "focus"]) {
  test(`a change that didn't reach the server is sent again by itself (${back})`, async () => {
    const page = await openPage(b), title = `Back on ${back}`;
    page.offline = true;
    addGame(page, title);
    await until(() => page.says() === NOT_SAVED);
    page.tell(back); // still no connection: nothing is lost by trying
    await until(() => page.says() === NOT_SAVED);
    page.offline = false;
    page.tell(back);
    page.tell(back);
    await until(() => page.says() === "Saved ✓");
    assert.ok(await stored(title));
    assert.equal(titles(await b.load()).filter((t) => t === title).length, 1);
  });
}

test("the browser asks before the page closes on a change that isn't stored, and only then", async () => {
  const page = await openPage(b);
  assert.equal(page.leave(), false);
  let answer;
  page.instead["/api/board"] = () => new Promise((r) => { answer = r; });
  addGame(page, "First");
  addGame(page, "Second"); // waits for the first one's answer
  assert.equal(page.says(), "Saving…");
  assert.equal(page.leave(), true);
  answer(Response.json({ error: "no" }, { status: 500 }));
  page.offline = true;
  await until(() => page.says() === NOT_SAVED);
  assert.equal(page.leave(), true);
  page.offline = false;
  page.instead = {};
  page.tell("online");
  await until(() => page.says() === "Saved ✓");
  assert.ok((await stored("First")) && (await stored("Second")));
  assert.equal(page.leave(), false);

  const visitor = await openPage(b, { name: "" });
  addGame(visitor, "Never named"); // the page is asking who they are: closing it is an answer
  assert.equal(visitor.leave(), false);
  visitor.tell("focus");
  await wait(300);
  assert.equal(await stored("Never named"), false);
});

test("another message doesn't hide a change that isn't stored", async () => {
  await b.vote("g1", true, "Ann");
  const page = await openPage(b);
  page.instead["/api/board"] = () => Response.json({ error: "no" }, { status: 500 });
  addGame(page, "Covered");
  await until(() => page.says() === NOT_SAVED);
  page.click("New vote");
  await until(() => page.says() === "New vote started ✓");
  await until(() => page.says() === NOT_SAVED);
  page.offline = true;
  page.run("toggleVote(board.lanes[0].items[0])");
  await until(() => page.says() === "Vote not saved: Failed to fetch");
  await until(() => page.says() === NOT_SAVED);
  page.offline = false;
  page.instead = {};
  page.tell("online");
  await until(() => page.says() === "Saved ✓");
  await until(() => page.says() === "");
  assert.ok(await stored("Covered"));
});
