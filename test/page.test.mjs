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
