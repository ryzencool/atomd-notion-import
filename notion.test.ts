// The import against a Notion and a vault made here: what is asked of the
// one, what is written to the other.
import { expect, test } from "nsh/test";
import { translate } from "./src/formula";
import { type Entry, Importer, type Io, type Labels, type Mode, fileName, merge } from "./src/importer";
import { type Context, blocks, resolveLinks } from "./src/markdown";
import { type J, Notion, bare, inBlocks, item, tree } from "./src/notion";
import { boards, columns, idOf, moment, order, write } from "./src/table";
import { frontMatter } from "./src/yaml";

const run = (text: string, annotations: J = {}, href: string | null = null) => ({ type: "text", plain_text: text, annotations, href });
const block = (type: string, own: J = {}, children?: J[]) => ({ object: "block", id: `${type}-1`, type, [type]: own, has_children: Boolean(children), children });
const words = (type: string, text: string, children?: J[], own: J = {}) => block(type, { rich_text: [run(text)], ...own }, children);
const context = (own: Partial<Context> = {}): Context => ({ files: new Map(), linked: new Set(), dropped: () => {}, ...own });
const md = (list: J[], own?: Partial<Context>) => blocks(list, context(own)).join("\n");

// ------------------------------------------------------------ text

test("marks, their spaces outside", () => {
  expect(md([block("paragraph", { rich_text: [run("a "), run("b ", { bold: true }), run("c", { code: true }), run(" d", { color: "red_background" }), run("e", {}, "/abc")] })]))
    .toBe("a **b** `c` ==d==[e](https://www.notion.so/abc)");
  expect(md([block("paragraph", { rich_text: [run("a`b", { code: true })] })])).toBe("``a`b``");
});

test("lists nest by their marker's width and stay together", () => {
  expect(md([
    words("numbered_list_item", "one", [words("bulleted_list_item", "in")]),
    words("numbered_list_item", "two", [words("paragraph", "text")]),
    words("to_do", "done", undefined, { checked: true }),
    words("paragraph", "after"),
    words("numbered_list_item", "again"),
  ])).toBe("1. one\n   - in\n2. two\n\n   text\n- [x] done\n\nafter\n\n1. again");
});

test("toggles, callouts and columns", () => {
  expect(md([words("toggle", "More", [words("paragraph", "a"), words("paragraph", "b")])])).toBe("> [!note]+ More\n> a\n>\n> b");
  expect(md([words("callout", "Mind", undefined, { icon: { emoji: "⚠️" } })])).toBe("> [!warning] ⚠️\n> Mind");
  expect(md([block("column_list", {}, [block("column", {}, [words("paragraph", "l")]), block("column", {}, [words("paragraph", "r")])])]))
    .toBe("l\n\nr");
  expect(md([words("heading_2", "H", [words("paragraph", "in")], { is_toggleable: true })])).toBe("## H\n\nin");
});

test("code and tables keep what would end them", () => {
  expect(md([words("code", "```\nx", undefined, { language: "plain text" })])).toBe("````\n```\nx\n````");
  const row = (...cells: string[]) => block("table_row", { cells: cells.map((c) => [run(c)]) });
  expect(md([block("table", {}, [row("a|b", "c"), row("1\n2", "")])])).toBe("| a\\|b | c |\n| --- | --- |\n| 1<br>2 |   |");
});

test("a block it doesn't know is told, what is in it kept", () => {
  const dropped: string[] = [];
  expect(md([block("future", {}, [words("paragraph", "in")])], { dropped: (t) => dropped.push(t) })).toBe("in");
  expect(dropped).toEqual(["future"]);
});

test("waiting links become links, or addresses", () => {
  const [a, b] = ["1".repeat(32), "2".repeat(32)];
  const text = `[[notion:${a}|Plan]] [[notion:${a}|the plan]] ![[notion:${a}]] [[notion:${b}|Gone]] | [[notion:${a}\\|cell]] |`;
  expect(resolveLinks(text, (id) => (id === a ? "Work/Plan" : null), () => ""))
    .toBe(`[[Work/Plan]] [[Work/Plan|the plan]] ![[Work/Plan]] [Gone](https://www.notion.so/${b}) | [[Work/Plan\\|cell]] |`);
});

test("front matter that YAML reads back the same", () => {
  expect(frontMatter([["a", "yes"], ["b: c", "x"], ["count", 3], ["day", "2026-12-20"], ["t", "2026-12-20T09:30"], ["span", "2026-12-01 to 2026-12-02"], ["none", null], ["list", ["[[A]]", "b"]], ["num", "42"], ["ok", false]]))
    .toBe('---\na: "yes"\n"b: c": x\ncount: 3\nday: 2026-12-20\nt: 2026-12-20T09:30\nspan: "2026-12-01 to 2026-12-02"\nlist:\n  - "[[A]]"\n  - b\nnum: "42"\nok: false\n---\n');
});

test("names every system takes", () => {
  expect(fileName("A/B: \"c\" [d] #e", "x")).toBe("A B c d e");
  expect(fileName(" ..hidden. ", "x")).toBe("hidden");
  expect(fileName("///", "x")).toBe("x");
  expect(fileName("字".repeat(100), "x").length).toBe(66);
  expect(moment("2026-12-20T09:30:00.000+08:00")).toBe("2026-12-20T09:30");
  expect(moment("2026-12-20")).toBe("2026-12-20");
});

test("ids are whole, the same each time, and sort keys grow", () => {
  expect(idOf("a", "b")).toBe(idOf("a", "b"));
  const ids = new Set(Array.from({ length: 5000 }, (_, i) => idOf("ds", String(i))));
  expect(ids.size).toBe(5000);
  expect([...ids].every((n) => Number.isSafeInteger(n) && n > 0)).toBe(true);
  const keys = Array.from({ length: 5000 }, (_, i) => order(i));
  expect(keys.every((k, i) => !i || keys[i - 1] < k)).toBe(true);
});

// ------------------------------------------------------------ formulas

const fields: Record<string, { id: number; kind: "text" | "number" | "bool" | "date" }> = {
  Name: { id: 1, kind: "text" }, Price: { id: 2, kind: "number" }, Done: { id: 3, kind: "bool" }, Due: { id: 4, kind: "date" },
};
const f = (src: string) => translate(src, (key, byId) => (byId ? (key === "pid" ? fields.Price : null) : fields[key] ?? null))?.formula ?? null;

test("formulas in atomd's words", () => {
  expect(f('prop("Price") * 2 + 1')).toBe("(({#2} * 2) + 1)");
  expect(f("{{notion:block_property:pid:ds:x}} / 4")).toBe("({#2} / 4)");
  expect(f('if(prop("Done"), "yes", "no")')).toBe('IF({#3}, "yes", "no")');
  expect(f('prop("Done") ? prop("Price") : 0')).toBe("IF({#3}, {#2}, 0)");
  expect(f('prop("Name") == "A" and not empty(prop("Due"))')).toBe('AND(EXACT({#1}, "A"), NOT(ISBLANK({#4})))');
  expect(f('prop("Name").contains("x")')).toBe('CONTAINS({#1}, "x")');
  expect(f('"No. " + prop("Price")')).toBe('("No. " & {#2})');
  expect(f('dateBetween(prop("Due"), now(), "days")')).toBe("IFERROR(TRUNC(({#4} - NOW()) * 1))");
  expect(f('dateAdd(prop("Due"), 1, "quarters")')).toBe('IFERROR(DATEADD({#4}, 1 * 3, "months"))');
  expect(f('formatDate(prop("Due"), "YYYY-MM-DD")')).toBe('IFERROR(TEXT({#4}, "YYYY-MM-DD"))');
  expect(f('let(x, prop("Price") + 1, x * x)')).toBe("(({#2} + 1) * ({#2} + 1))");
  expect(f('replaceAll(prop("Name"), "\\d+", "#")')).toBe('REGEXREPLACE({#1}, "\\\\d+", "#")');
  expect(f('ifs(prop("Price") > 9, "a", prop("Price") > 5, "b", "c")')).toBe('IF(({#2} > 9), "a", IF(({#2} > 5), "b", "c"))');
});

test("a formula atomd would answer otherwise isn't translated", () => {
  for (const src of ['prop("Other")', 'map([1, 2], current)', 'week(prop("Due"))', 'prop("Due") + 1', 'formatDate(prop("Due"), "MMMM D")', '"a" + prop("Due")', 'if(prop("Done"), 1, "x")', 'prop("Price") +', ""]) expect(f(src)).toBe(null);
});

// ------------------------------------------------------------ Notion

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const T = "2026-12-20T00:00:00.000Z";
const page = (n: number, title: string, parent: J, properties: J = {}, own: J = {}) => ({
  object: "page", id: uuid(n), parent, last_edited_time: T, properties: { Name: { id: "title", type: "title", title: [run(title)] }, ...properties }, ...own,
});
const say = (n: number, text: string) => ({ ...words("paragraph", text), id: uuid(n) });

const TASKS = uuid(100);
const CLIENTS = uuid(200);
const option = (id: string, name: string, color: string) => ({ id, name, color });

function world() {
  const status = { options: [option("o1", "Todo", "gray"), option("o2", "Doing", "blue"), option("o3", "Done", "green")], groups: [{ option_ids: ["o1"] }, { option_ids: ["o2"] }, { option_ids: ["o3"] }] };
  const tasks = {
    object: "data_source", id: TASKS, title: [run("Tasks")], parent: { type: "database_id", database_id: uuid(101) }, database_parent: { type: "page_id", page_id: uuid(1) },
    properties: {
      Price: { id: "p", name: "Price", type: "number", number: { format: "dollar" } },
      Name: { id: "title", type: "title", title: {} },
      Status: { id: "s", type: "status", status },
      Due: { id: "d", type: "date", date: {} },
      Who: { id: "w", type: "people", people: {} },
      Client: { id: "c", type: "relation", relation: { data_source_id: CLIENTS } },
      Files: { id: "f", type: "files", files: {} },
      Double: { id: "x", type: "formula", formula: { expression: "{{notion:block_property:p:ds:u}} * 2" } },
      Odd: { id: "y", type: "formula", formula: { expression: 'map([1], current)' } },
      City: { id: "r", type: "rollup", rollup: { relation_property_id: "c", rollup_property_id: "city", function: "show_original" } },
      Go: { id: "b", type: "button", button: {} },
      base: { id: "z", type: "rich_text", rich_text: {} },
    },
  };
  const clients = {
    object: "data_source", id: CLIENTS, title: [run("Clients")], parent: { type: "database_id", database_id: uuid(201) }, database_parent: { type: "workspace" },
    properties: { Name: { id: "title", type: "title", title: {} }, City: { id: "city", type: "select", select: { options: [option("k", "Paris", "red")] } } },
  };
  const row = (n: number, title: string, own: J) => page(n, title, { type: "data_source_id", data_source_id: TASKS }, {
    Price: { id: "p", type: "number", number: 5 }, Status: { id: "s", type: "status", status: status.options[1] },
    Due: { id: "d", type: "date", date: { start: "2026-12-24" } }, Who: { id: "w", type: "people", people: [{ id: "u", name: "Ann" }] },
    Client: { id: "c", type: "relation", relation: [{ id: uuid(210) }, { id: uuid(299) }] }, Files: { id: "f", type: "files", files: [] },
    Double: { id: "x", type: "formula", formula: { type: "number", number: 10 } }, Odd: { id: "y", type: "formula", formula: { type: "number", number: 1 } },
    base: { id: "z", type: "rich_text", rich_text: [run("b")] }, ...own,
  });
  const w = {
    pages: new Map<string, J>(),
    search: [] as J[],
    blocks: new Map<string, J[]>(),
    calls: [] as string[],
    status: 0,
    sources: { [TASKS]: tasks, [CLIENTS]: clients } as Record<string, J>,
    rows: {
      [TASKS]: [
        row(110, "Ship / it", { Files: { id: "f", type: "files", files: [{ name: "a.pdf", type: "file", file: { url: "https://s3.amazonaws.com/x/a.pdf?sig=1" } }, { name: "e", type: "external", external: { url: "https://e.org/e.pdf" } }] } }),
        row(111, "Rest", {}),
      ],
      [CLIENTS]: [page(210, "Acme", { type: "data_source_id", data_source_id: CLIENTS }, { City: { id: "city", type: "select", select: option("k", "Paris", "red") } })],
    } as Record<string, J[]>,
  };
  const home = page(1, "Home", { type: "workspace" });
  const sub = page(2, "Sub", { type: "page_id", page_id: uuid(1) });
  for (const p of [home, sub, ...w.rows[TASKS], ...w.rows[CLIENTS]]) w.pages.set(p.id, p);
  w.pages.set(uuid(299), page(299, "Hidden", { type: "workspace" }));
  w.search = [home, sub, tasks, clients, ...w.rows[TASKS], ...w.rows[CLIENTS]];
  w.blocks.set(uuid(1), [
    say(10, "Hi"),
    { ...block("child_page", { title: "Sub" }), id: uuid(2) },
    { ...block("child_database", { title: "Tasks" }), id: uuid(101) },
    { ...block("child_database", { title: "Elsewhere" }), id: uuid(301) },
    { ...block("image", { type: "file", file: { url: "https://s3.amazonaws.com/x/p%20q.png?sig=1" }, caption: [] }), id: uuid(11) },
    { ...block("synced_block", { synced_from: null }), id: uuid(12), has_children: true },
  ]);
  w.blocks.set(uuid(12), [say(13, "Shared")]);
  w.blocks.set(uuid(2), [
    { ...block("paragraph", { rich_text: [{ type: "mention", plain_text: "Ship / it", mention: { type: "page", page: { id: uuid(110) } } }] }), id: uuid(20) },
    { ...block("synced_block", { synced_from: { block_id: uuid(12) } }), id: uuid(21), has_children: true },
  ]);
  return w;
}

function answer(w: ReturnType<typeof world>, method: string, url: string): J {
  const path = url.slice("https://api.notion.com/v1/".length).split("?")[0];
  const list = (results: J[]) => ({ results, has_more: false, next_cursor: null });
  const [a, id, b] = path.split("/");
  if (a === "search") return list(w.search);
  if (a === "blocks") return b ? list(w.blocks.get(id) ?? []) : { id, last_edited_time: T };
  if (a === "pages") return w.pages.get(id) ?? null;
  if (a === "databases") {
    const own = Object.values(w.sources).filter((s) => s.parent.database_id === id);
    return { id, title: own[0]?.title ?? [], data_sources: own.map((s) => ({ id: s.id })) };
  }
  if (a === "data_sources") {
    if (b === "query") return list(w.rows[id]);
    if (b === "templates") return { templates: [] };
    return w.sources[id];
  }
  if (a === "views") {
    if (!id) return list(url.includes(uuid(101)) ? [{ id: "v1" }] : []);
    return { id, type: "board", name: "Board", data_source_id: TASKS, configuration: { type: "board", group_by: { type: "status", property_id: "s", sort: { type: "manual" } }, properties: [{ property_id: "p", visible: true }] } };
  }
  throw new Error(`${method} ${path}`);
}

const clone = <V,>(v: V): V => JSON.parse(JSON.stringify(v));

/** A vault in memory. */
function vault() {
  const files = new Map<string, string>();
  const entries = new Map<string, Entry>();
  const copied: string[] = [];
  const io: Io = {
    paths: async () => [...files.keys()],
    noted: async () => new Map([...files].flatMap(([path, text]) => {
      const id = text.match(/^notion-id: "?([\w-]+)/m)?.[1];
      return id ? [[bare(id), path] as [string, string]] : [];
    })),
    read: async (path) => {
      if (!files.has(path)) throw new Error(`no ${path}`);
      return { text: files.get(path)!, hash: files.get(path)! };
    },
    create: async (path, text) => {
      if (files.has(path)) throw new Error(`${path} already exists`);
      files.set(path, text);
      return text;
    },
    write: async (path, text, ifHash) => {
      if (files.get(path) !== ifHash) throw new Error("ERR_CONFLICT");
      files.set(path, text);
      return text;
    },
    download: async (url, path) => {
      copied.push(url);
      files.set(path, "bytes");
    },
    entries: async () => new Map([...entries].map(([id, e]) => [id, clone(e)])),
    save: async (list) => list.forEach(([id, e]) => entries.set(id, clone(e))),
  };
  return { files, entries, copied, io };
}

const labels: Labels = { untitled: "Untitled", synced: "synced block", table: "Table", cover: "Cover", summary: "Summary", notes: "Notes", transcript: "Transcript" };

async function importAll(w: ReturnType<typeof world>, v: ReturnType<typeof vault>, own: { mode?: Mode; leave?: string[]; stopAfter?: number } = {}) {
  let now = 0;
  const notion: Notion = new Notion("t", async (url, init) => {
    w.calls.push(`${init.method} ${url.slice("https://api.notion.com/v1/".length)}`);
    if (own.stopAfter !== undefined && w.calls.length > own.stopAfter) notion.stopped = true;
    if (w.status) return { status: w.status, retryAfter: null, body: '{"message":"no"}' };
    const body = answer(w, init.method, url);
    return body ? { status: 200, retryAfter: null, body: JSON.stringify(body) } : { status: 404, retryAfter: null, body: '{"message":"not found"}' };
  }, { now: () => now, sleep: async (ms) => void (now += ms) });
  const roots = tree(w.search.map(item).filter((i) => i !== null));
  const chosen = new Set(w.search.map((s) => s.id as string).filter((id) => !own.leave?.includes(id)));
  return new Importer(notion, v.io, { folder: "Notion", mode: own.mode ?? "update", roots, inBlocks: new Map(), chosen, labels, progress: () => {} }).run();
}
const table = (text: string): J[] => text.trim().split("\n").map((l) => JSON.parse(l));

test("the tree shows pages and databases, not rows", () => {
  const roots = tree(world().search.map(item).filter((i) => i !== null));
  expect(roots.map((r) => [r.title, r.children.map((c) => c.title)])).toEqual([["Clients", []], ["Home", ["Sub", "Tasks"]]]);
});

test("rows of a table in a column aren't pages of their own, nor is a page in a line of text", () => {
  const found = [
    { object: "data_source", id: "ds", title: [run("Income")], database_parent: { type: "block_id", block_id: "col" } },
    { object: "page", id: "row", parent: { type: "data_source_id", data_source_id: "ds" }, properties: {} },
    { object: "page", id: "in-text", parent: { type: "block_id", block_id: "li-ne" }, properties: {} },
    { object: "page", id: "home", parent: { type: "workspace", workspace: true }, properties: {} },
    { object: "page", id: "alone", parent: { type: "data_source_id", data_source_id: "not-shared" }, properties: {} },
  ].map(item).filter((i) => i !== null);
  expect(tree(found).map((r) => r.id).sort()).toEqual(["alone", "home"]);
  expect([...inBlocks(found)]).toEqual([["intext", "line"]]);
});

test("tables that name each other stay under their page, a page in a line comes too", async () => {
  const [HOME, SUB, LINE] = [uuid(901), uuid(902), uuid(903)];
  const DB: Record<string, string> = { a: uuid(904), b: uuid(905) };
  const at = (id: string, title: string, parent: J) => ({ object: "page", id, parent, last_edited_time: "x", properties: { t: { id: "title", type: "title", title: [run(title)] } } });
  const base = (id: string, other: string) => ({
    object: "data_source", id, title: [run(id)], parent: { type: "database_id", database_id: DB[id] }, database_parent: { type: "page_id", page_id: HOME },
    properties: { Name: { id: "title", type: "title" }, To: { id: "r", type: "relation", relation: { data_source_id: other } } },
  });
  const pages: Record<string, J> = { [HOME]: at(HOME, "Home", { type: "workspace", workspace: true }), [SUB]: at(SUB, "Sub", { type: "block_id", block_id: LINE }) };
  const line = { ...block("paragraph", { rich_text: [{ type: "mention", plain_text: "Sub", mention: { type: "page", page: { id: SUB } } }] }), id: LINE };
  const kids: Record<string, J[]> = { [HOME]: [line, ...["a", "b"].map((n) => ({ ...block("child_database", { title: n }), id: DB[n] }))] };
  const sources: Record<string, J> = { a: base("a", "b"), b: base("b", "a") };
  const notion = new Notion("t", async (url) => {
    const [a, id, b] = url.slice("https://api.notion.com/v1/".length).split("?")[0].split("/");
    const list = (results: J[]) => ({ results, has_more: false });
    const body = a === "blocks" ? (b ? list(kids[id] ?? []) : { id })
      : a === "pages" ? pages[id]
      : a === "databases" ? { id, title: [], data_sources: [{ id: Object.keys(DB).find((n) => DB[n] === id) }] }
      : a === "views" ? list([]) : b === "query" ? list([]) : b ? { templates: [] } : sources[id];
    return { status: 200, retryAfter: null, body: JSON.stringify(body) };
  }, { now: () => 0, sleep: async () => {} });
  const found = [...Object.values(pages), ...Object.values(sources)].map(item).filter((i) => i !== null);
  const v = vault();
  const report = await new Importer(notion, v.io, {
    folder: "N", mode: "update", roots: tree(found), inBlocks: inBlocks(found), chosen: new Set([HOME, "a", "b"]), labels, progress: () => {},
  }).run();
  expect(report.issues).toEqual([]);
  expect(report.first).toBe("N/Home/Home.md");
  expect([...v.files.keys()].sort()).toEqual(["N/Home/Home.md", "N/Home/Sub.md", "N/Home/a/a.table", "N/Home/b/b.table"]);
  expect(v.files.get("N/Home/Home.md")).toContain("[[Sub]]");
});

test("a board finds its field however its id is written, and Tags are the note's tags", () => {
  const select = { options: [{ id: "o", name: "High", color: "red" }] };
  const raw = { id: "ds", properties: { Name: { id: "title", type: "title" }, Rank: { id: "Fr%5Cl", type: "select", select }, Tags: { id: "g", type: "multi_select", multi_select: select } } };
  const made = columns(raw);
  expect(made.map((c) => c.key)).toEqual([null, "Rank", "tags"]);
  const views = [{ type: "board", name: "By rank", configuration: { type: "board", group_by: { type: "select", property_id: "Fr\\l", sort: { type: "manual" } }, properties: [{ property_id: "Fr\\l", visible: true }] } }];
  const { text, notes } = write({ id: "ds", name: "T", columns: made, ranged: new Set(), timed: new Set(), seen: new Map() }, {
    link: "[[T.table]]", folder: "N/T", people: new Map(), covers: false, boards: boards(views), templates: [], labels, placed: () => null,
  });
  expect(notes).toEqual([]);
  const board = table(text).find((l) => l.kind === "kanban");
  expect(board.data.stack).toBe(made[1].field);
  expect(board.rows.hidden).toEqual([made[2].field]);
});

test("a workspace becomes notes and tables", async () => {
  const [w, v] = [world(), vault()];
  const report = await importAll(w, v);
  expect(report.error).toBe(null);
  expect([...v.files.keys()].sort()).toEqual([
    "Notion/Clients/Acme.md", "Notion/Clients/Clients.table", "Notion/Home/Home synced block.md", "Notion/Home/Home.assets/p q.png", "Notion/Home/Home.md",
    "Notion/Home/Sub.md", "Notion/Home/Tasks/Rest.md", "Notion/Home/Tasks/Ship it.assets/a.pdf", "Notion/Home/Tasks/Ship it.md", "Notion/Home/Tasks/Tasks.table",
  ]);
  expect(v.files.get("Notion/Home/Home.md")).toBe(
    `---\nnotion-id: ${uuid(1)}\n---\nHi\n\n[[Sub]]\n\n![[Tasks.table]]\n\n<!-- Linked database: Elsewhere -->\n\n![](Home.assets/p%20q.png)\n\n![[Home synced block]]\n`.replace(uuid(1), JSON.stringify(uuid(1))),
  );
  expect(v.files.get("Notion/Home/Sub.md")!.endsWith("---\n[[Ship it|Ship / it]]\n\n![[Home synced block]]\n")).toBe(true);
  expect(v.files.get("Notion/Home/Home synced block.md")!.endsWith("---\nShared\n")).toBe(true);
  expect(v.files.get("Notion/Home/Tasks/Ship it.md")).toBe([
    "---", `notion-id: "${uuid(110)}"`, 'base: "[[Tasks.table]]"', "aliases:", "  - Ship / it", "Price: 5", "Status: Doing", "Due: 2026-12-24", "Who:", "  - Ann",
    "Client:", '  - "[[Acme]]"', '  - "[[Hidden]]"', "Files:", '  - "[[Notion/Home/Tasks/Ship it.assets/a.pdf]]"', "  - https://e.org/e.pdf", "Odd: 1", "base 2: b", "---", "",
  ].join("\n"));
  expect(report.issues.map((i) => `${i.kind} ${i.detail}`).sort()).toEqual(["button Go", "formula Odd", "linked Elsewhere"]);
  expect([report.notes, report.tables]).toEqual([6, 2]);

  const lines = table(v.files.get("Notion/Home/Tasks/Tasks.table")!);
  expect(lines[1].source).toEqual({ notes: { in: [], where: { field: "frontmatter.base", op: "eq", value: "[[Tasks.table]]" }, new_in: "Notion/Home/Tasks" } });
  const by = new Map(lines.filter((l) => l.k === "field").map((l) => [l.name, l]));
  expect([...by.values()].map((l) => `${l.name} ${l.type} ${l.bind ?? "-"}`)).toEqual([
    "Name text file.name", "Price currency fm.Price", "Status status fm.Status", "Due date fm.Due", "Who person fm.Who", "Client link fm.Client",
    "Files attachment fm.Files", "Double formula -", "Odd number fm.Odd", "City lookup -", "base text fm.base 2",
  ]);
  expect(by.get("Double")!.opts.formula).toBe(`({#${by.get("Price")!.id}} * 2)`);
  expect(by.get("Client")!.opts.link).toEqual({ path: "Notion/Clients/Clients.table", table: idOf(bare(CLIENTS)), notes: true });
  expect(by.get("City")!.opts).toEqual({ via: by.get("Client")!.id, target: idOf(bare(CLIENTS), "city") });
  expect(by.get("Status")!.opts.options.map((o: J) => o.group ?? "todo")).toEqual(["todo", "doing", "done"]);
  expect(lines.filter((l) => l.k === "view").map((l) => [l.name, l.kind, l.data?.stack])).toEqual([["Table", "grid", undefined], ["Board", "kanban", by.get("Status")!.id]]);
  // Nothing waits any more.
  expect([...v.files.values()].some((text) => text.includes("notion:"))).toBe(false);
  expect([...v.entries.values()].some((e) => e.open)).toBe(false);
});

test("again: nothing changed, nothing written; a change here stays", async () => {
  const [w, v] = [world(), vault()];
  await importAll(w, v);
  const before = new Map(v.files);
  const copied = v.copied.length;
  let report = await importAll(w, v);
  expect([...v.files]).toEqual([...before]);
  expect(v.copied.length).toBe(copied);
  expect([report.same, report.notes]).toEqual([5, 1]);

  const later = "2026-12-21T00:00:00.000Z";
  w.rows[TASKS][0].last_edited_time = w.rows[TASKS][1].last_edited_time = later;
  w.rows[TASKS][0].properties.Price.number = w.rows[TASKS][1].properties.Price.number = 7;
  v.files.set("Notion/Home/Tasks/Rest.md", `${v.files.get("Notion/Home/Tasks/Rest.md")}Mine\n`);
  report = await importAll(w, v);
  expect(v.files.get("Notion/Home/Tasks/Ship it.md")!.includes("Price: 7")).toBe(true);
  expect(v.files.get("Notion/Home/Tasks/Rest.md")!.includes("Price: 5")).toBe(true);
  expect(report.issues.filter((i) => i.kind === "kept").map((i) => i.where)).toEqual(["Notion/Home/Tasks/Rest.md"]);
  expect(v.copied.length).toBe(copied);
});

test("a note moved is found where it is, a copy goes beside", async () => {
  const [w, v] = [world(), vault()];
  await importAll(w, v);
  v.files.set("Else/Sub.md", v.files.get("Notion/Home/Sub.md")!);
  v.files.delete("Notion/Home/Sub.md");
  w.pages.get(uuid(2))!.last_edited_time = "2026-12-21T00:00:00.000Z";
  await importAll(w, v);
  expect(v.files.has("Notion/Home/Sub.md")).toBe(false);
  await importAll(w, v, { mode: "copy" });
  expect(v.files.has("Notion/Home 2/Home 2.md")).toBe(true);
  expect(v.files.get("Notion/Home 2/Tasks 2/Ship it.md")!.includes('base: "[[Tasks 2.table]]"')).toBe(true);
});

test("a page left out is a link to Notion, a related table comes along", async () => {
  const [w, v] = [world(), vault()];
  await importAll(w, v, { leave: [uuid(2), CLIENTS] });
  expect(v.files.has("Notion/Home/Sub.md")).toBe(false);
  expect(v.files.get("Notion/Home/Home.md")!.includes(`[Sub](https://www.notion.so/${bare(uuid(2))})`)).toBe(true);
  expect(v.files.has("Notion/Clients/Clients.table")).toBe(true);
  // Imported later, the link finds it.
  await importAll(w, v);
  expect(v.files.get("Notion/Home/Home.md")!.includes("\n[[Sub]]\n")).toBe(true);
});

test("a meeting's parts come under their headings", async () => {
  const parts: Record<string, J[]> = {
    page: [
      block("transcription", { title: [run("Sync")], children: { summary_block_id: "s", transcript_block_id: "t" } }, []),
      block("meeting_notes", { children: { notes_block_id: "s" } }, []),
      block("meeting_notes", { title: [run("Now")] }, []),
    ],
    s: [words("paragraph", "Ship")],
    t: [words("paragraph", "Ada: when?")],
  };
  const notion = new Notion("t", async (url) => {
    const id = url.match(/blocks\/(\w+)\/children/)?.[1];
    const body = id ? parts[id] && { results: parts[id], has_more: false } : { object: "page", id: "page", last_edited_time: "x", properties: { t: { id: "title", type: "title", title: [run("Page")] } } };
    return { status: body ? 200 : 404, retryAfter: null, body: JSON.stringify(body ?? { message: "not found" }) };
  }, { now: () => 0, sleep: async () => {} });
  const v = vault();
  const roots = [{ id: "page", title: "Page", database: false, children: [] }];
  const report = await new Importer(notion, v.io, { folder: "N", mode: "update", roots, inBlocks: new Map(), chosen: new Set(["page"]), labels, progress: () => {} }).run();
  expect(report.issues).toEqual([]);
  expect([...v.files.values()][0]).toContain("## Sync\n\n### Summary\n\nShip\n\n### Transcript\n\nAda: when?\n\n## Notes\n\nShip\n\n## Now");
});

test("a stop leaves whole notes; the next import goes on", async () => {
  for (const stopAfter of [8, 14, 20]) await stopped(stopAfter);
});

async function stopped(stopAfter: number) {
  const [w, v] = [world(), vault()];
  const report = await importAll(w, v, { stopAfter });
  expect(report.stopped).toBe(true);
  expect([...v.files.values()].some((text) => text.includes("[[notion:"))).toBe(false);
  const again = await importAll(w, v);
  expect(again.error).toBe(null);
  const fresh = vault();
  await importAll(world(), fresh);
  expect([...v.files.keys()].sort()).toEqual([...fresh.files.keys()].sort());
  for (const [path, text] of fresh.files) expect(v.files.get(path)).toBe(text);
}

test("a refused token stops it all", async () => {
  const [w, v] = [world(), vault()];
  w.status = 401;
  const report = await importAll(w, v);
  expect(report.error).toBe("no");
  expect(v.files.size).toBe(0);
});

test("a table changed here gets only what is new", () => {
  const field = (id: number, o: string, options: J[] = []) => JSON.stringify({ k: "field", id, t: 1, o, name: `f${id}`, type: "single_select", opts: { options } });
  const mine = [`{"atomd_table":3}`, field(1, "a0", [{ id: 7, name: "x" }]), `{"t":1,"id":9,"note":"a.md"}`].join("\n");
  const theirs = [`{"atomd_table":3}`, field(1, "a0", [{ id: 7, name: "y" }, { id: 8, name: "z" }]), field(2, "a1"), field(3, "a2")].join("\n");
  const out = table(merge(mine, theirs, new Set([1, 2])));
  expect(out.map((l) => l.id)).toEqual([undefined, 1, 9, 3]);
  expect(out[1].opts.options.map((o: J) => o.name)).toEqual(["x", "z"]);
  expect(out[3].o > "a0").toBe(true);
});
