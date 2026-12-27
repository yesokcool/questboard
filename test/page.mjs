// Runs index.html's own script against a test board without a browser: a stand-in
// document that keeps what the page puts in it, and the board's server behind fetch.
import { readFileSync } from "node:fs";
import vm from "node:vm";

const SCRIPT = /<script>\n("use strict";[\s\S]*?)<\/script>/.exec(readFileSync(new URL("../index.html", import.meta.url), "utf8"))[1];

class El {
  kids = []; dataset = {}; style = {}; value = ""; heard = {}; content = { firstChild: this };
  classes = new Set();
  classList = {
    toggle: (c, on) => { this.classes[on ? "add" : "delete"](c); },
    add: (...c) => c.forEach((x) => this.classes.add(x)),
    remove: (...c) => c.forEach((x) => this.classes.delete(x)),
    contains: (c) => this.classes.has(c),
  };
  get textContent() { return this.kids.map((k) => k.textContent ?? k).join(""); }
  set textContent(text) { this.kids = [String(text)]; }
  append(...kids) { this.kids.push(...kids); }
  replaceChildren(...kids) { this.kids = kids; }
  addEventListener(type, f) { (this.heard[type] ||= []).push(f); }
  tell(type, e = {}) { for (const f of this.heard[type] || []) f(e); }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  find(test) { return test(this) ? this : this.kids.reduce((got, k) => got || k.find?.(test), null); }
}
for (const m of ["setAttribute", "showModal", "close", "focus", "remove"]) El.prototype[m] = () => {};

// offline: every request fails. instead: { path: () => Response } answers for the server.
export async function openPage(b, { name = "Me" } = {}) {
  const ids = {}, stored = { "gk-name": name }, window = new El(), document = new El();
  const $ = (id) => (ids[id] ||= new El());
  Object.assign(document, {
    hidden: false, documentElement: new El(), getElementById: $, createElement: () => new El(),
    querySelector: (what) => (what.startsWith("meta") ? new El() : null),
  });
  const page = {
    offline: false, instead: {}, asked: [],
    run: (code) => vm.runInContext(code, context),
    says: () => $("save-state").textContent,
    tell: (type) => window.tell(type),
    click: (text) => Object.values(ids).reduce((got, el) => got || el.find((k) => k.heard.click && k.textContent === text), null).tell("click"),
    // Closes the page: does the browser ask first?
    leave() { let asks = false; window.tell("beforeunload", { preventDefault() { asks = true; } }); return asks; },
  };
  const context = vm.createContext({
    window, document, console, crypto, structuredClone, URL, AbortSignal, clearTimeout, CSS: { escape: String },
    setTimeout: (...a) => setTimeout(...a).unref(),
    setInterval() {},
    localStorage: { getItem: (k) => stored[k] ?? null, setItem(k, v) { stored[k] = v; }, removeItem(k) { delete stored[k]; } },
    confirm(question) { page.asked.push(question); return true; },
    async fetch(path, opts) {
      if (page.offline) throw new TypeError("Failed to fetch");
      return page.instead[path.split("?")[0]]?.() || fetch(new URL(path, b.url), opts);
    },
  });
  vm.runInContext(SCRIPT, context);
  while (!page.run("board.version")) await new Promise((r) => setTimeout(r, 20));
  return page;
}
