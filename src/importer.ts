// The import itself: what was chosen, page by page, into the vault. Links
// between what is imported are written last, when every name is known.
import { type Context, FILES, blocks, fileOf, hasMarks, mark, marksIn, relink, resolveLinks, walk, wants } from "./markdown";
import { type J, type Notion, NotionError, Stopped, type TreeNode, bare, pageTitle, plain } from "./notion";
import { type Boards, type Column, type Placed, type Source, boards, columns, idOf, order, value, write } from "./table";
import { type Yaml, frontMatter } from "./yaml";

export type Mode = "update" | "skip" | "copy";
type Kind = "page" | "database" | "source" | "synced";

/** What the last import knew of a page, a database or a synced block. */
export type Entry = {
  path: string;
  /** Notion's time of the last change. */
  edited: string;
  /** The file as the import left it. */
  hash: string;
  /** What is under it, for when it hasn't changed itself. */
  kids?: [Kind, string][];
  /** Its attachments, by their address. */
  files?: Record<string, string>;
  /** Written with links that wait: the import was stopped. */
  open?: boolean;
  /** What it links to that was not imported, as addresses of Notion. */
  wants?: string[];
  /** A table's fields as written: one gone since was removed by hand. */
  fields?: number[];
};

export type Io = {
  /** Every file of the vault. */
  paths(): Promise<string[]>;
  /** The notes that say which page of Notion they are. */
  noted(): Promise<Map<string, string>>;
  read(path: string): Promise<{ text: string; hash: string }>;
  /** Both answer the file's hash. */
  create(path: string, text: string): Promise<string>;
  write(path: string, text: string, ifHash: string): Promise<string>;
  /** Puts what is at `url` at `path`. */
  download(url: string, path: string): Promise<void>;
  entries(): Promise<Map<string, Entry>>;
  save(entries: [string, Entry][]): Promise<void>;
};

export type Issue = {
  kind: "failed" | "kept" | "file" | "block" | "linked" | "formula" | "rollup" | "button" | "board";
  /** The page or database. */
  where: string;
  detail: string;
};

export type Report = { notes: number; tables: number; same: number; stopped: boolean; error: string | null; issues: Issue[]; first: string | null };

export type Labels = { untitled: string; synced: string; table: string; cover: string; summary: string; notes: string; transcript: string };

export type Options = {
  folder: string;
  mode: Mode;
  roots: TreeNode[];
  /** Pages by the block each is in. */
  inBlocks: Map<string, string>;
  chosen: Set<string>;
  labels: Labels;
  progress(done: number, title: string): void;
};

type Job = { kind: Kind; id: string; dir: string; name?: string };
/** A row's database, as its note names it. */
type Row = { source: Source; base: string; people: Map<string, Set<string>>; covers: { any: boolean } };
type Table = Row & { dir: string; id: string; path: string | null; boards: Boards; templates: { id: string; name: string; path: string }[]; old: Entry | null };

const AT_ONCE = 4;

const said = (e: unknown) => (e instanceof Error ? e.message : String(e));
const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const stem = (path: string) => nameOf(path).replace(/\.md$/i, "");
const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

/** `title` as a file's name, links and every system take it. */
export function fileName(title: string, untitled: string): string {
  let out = title.replace(/[\\/:*?"<>|#^[\]\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").replace(/^[. ]+|[. ]+$/g, "");
  // 200 bytes: what file systems take, with room for a number and an ending.
  let bytes = 0;
  let end = 0;
  for (const c of out) {
    const n = c.codePointAt(0)!;
    bytes += n < 0x80 ? 1 : n < 0x800 ? 2 : n < 0x10000 ? 3 : 4;
    if (bytes > 200) break;
    end += c.length;
  }
  out = out.slice(0, end).trim();
  if (/^(?:con|prn|aux|nul|com\d|lpt\d)$/i.test(out)) out = `${out}_`;
  return out || untitled;
}

/** Runs `work` over `list`, a few at once. A failure is thrown once the
 * others under way are done, so nothing goes on behind it. */
async function each<T>(list: T[], work: (one: T) => Promise<void>): Promise<void> {
  let next = 0;
  const failed: unknown[] = [];
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, list.length) }, async () => {
    while (next < list.length && !failed.length) await work(list[next++]).catch((e) => failed.push(e));
  }));
  if (failed.length) throw failed[0];
}

export class Importer {
  readonly report: Report = { notes: 0, tables: 0, same: 0, stopped: false, error: null, issues: [], first: null };
  private taken = new Set<string>();
  /** How many notes have each name: a link says more when it isn't one. */
  private names = new Map<string, number>();
  private entries = new Map<string, Entry>();
  private noted = new Map<string, string>();
  private unsaved = new Set<string>();
  /** Where each thing is, by its bare id; a table with its ending. */
  private placed = new Map<string, string>();
  private titles = new Map<string, string>();
  private queued = new Set<string>();
  private queue: Job[] = [];
  /** Tables only a relation led to: where they are in Notion goes first. */
  private related: Job[] = [];
  private tables = new Map<string, Table>();
  private waiting: string[] = [];
  private left = new Set<string>();
  private done = 0;

  constructor(private readonly notion: Notion, private readonly io: Io, private readonly o: Options) {}

  async run(): Promise<Report> {
    for (const path of await this.io.paths()) this.claim(path);
    this.entries = await this.io.entries();
    if (this.o.mode !== "copy") this.noted = await this.io.noted();
    const roots: Job[] = [];
    const all: Job[] = [];
    const visit = (nodes: TreeNode[], above: boolean) => {
      for (const n of nodes) {
        const chosen = this.o.chosen.has(n.id);
        const job: Job = { kind: n.database ? "source" : "page", id: n.id, dir: this.o.folder };
        this.titles.set(bare(n.id), n.title);
        if (!chosen) this.left.add(bare(n.id));
        else {
          all.push(job);
          if (!above) roots.push(job);
        }
        visit(n.children, chosen);
      }
    };
    visit(this.o.roots, false);
    try {
      roots.forEach((j) => this.add(j));
      await this.drain();
      // Chosen, but where nothing led: a page moved while importing.
      all.forEach((j) => this.add(j));
      await this.drain();
      while (this.related.length) {
        this.related.splice(0).forEach((j) => this.add(j, false));
        await this.drain();
      }
    } catch (e) {
      if (e instanceof Stopped) this.report.stopped = true;
      else this.report.error = said(e);
    }
    // Also after a stop: what is there should be whole.
    await this.finish();
    // Opened when it is done: the first that was asked for, if anything is new.
    const first = roots.map((j) => this.placed.get(bare(j.id))).find(Boolean);
    if (this.report.first && first) this.report.first = first;
    return this.report;
  }

  // ---------------------------------------------------------- names

  private claim(path: string) {
    const lower = path.toLowerCase();
    if (this.taken.has(lower)) return;
    for (let p = lower; p; p = folderOf(p)) this.taken.add(p);
    const name = stem(lower);
    this.names.set(name, (this.names.get(name) ?? 0) + 1);
  }

  /** The first of `make("")`, `make(" 2")`… that is free. */
  private free(make: (n: string) => string, also: (n: string) => boolean = () => true): string {
    for (let n = 1; ; n++) {
      const tail = n === 1 ? "" : ` ${n}`;
      const path = make(tail);
      if (!this.taken.has(path.toLowerCase()) && also(tail)) return path;
    }
  }

  private has = (path: string) => this.taken.has(path.toLowerCase());

  /** Where `id` was imported to before, if it is still there. */
  private before(id: string): string | null {
    if (this.o.mode === "copy") return null;
    const known = this.entries.get(bare(id))?.path;
    const now = this.noted.get(bare(id));
    if (known && this.has(known) && (!now || now === known)) return known;
    return now ?? null;
  }

  private issue(kind: Issue["kind"], where: string, detail = "") {
    if (!this.report.issues.some((i) => i.kind === kind && i.where === where && i.detail === detail)) this.report.issues.push({ kind, where, detail });
  }

  private async keep(id: string, entry: Entry) {
    this.entries.set(bare(id), entry);
    this.unsaved.add(bare(id));
    if (this.unsaved.size >= 20) await this.save();
  }

  private async save() {
    const list = [...this.unsaved].map((id): [string, Entry] => [id, this.entries.get(id)!]);
    this.unsaved.clear();
    if (list.length) await this.io.save(list);
  }

  // ---------------------------------------------------------- the queue

  private add(job: Job, asked = true) {
    const id = bare(job.id);
    if (this.queued.has(id) || (asked && this.left.has(id))) return;
    this.queued.add(id);
    this.queue.push(job);
  }

  private async drain() {
    while (this.queue.length) {
      const pages = this.queue.filter((j) => j.kind === "page" || j.kind === "synced");
      const now = pages.length ? pages : this.queue.slice(0, 1);
      this.queue = this.queue.filter((j) => !now.includes(j));
      await each(now, (job) => this.guard(job.name || this.titles.get(bare(job.id)) || job.id, async () => {
        if (job.kind === "page") await this.page(await this.notion.page(job.id), job.dir);
        else if (job.kind === "synced") await this.synced(job);
        else await this.database(job);
      }));
    }
  }

  /** `work`, its failure told; what stops it all goes on up. */
  private async guard(where: string, work: () => Promise<void>) {
    try {
      await work();
    } catch (e) {
      if (e instanceof Stopped || (e instanceof NotionError && e.status === 401)) throw e;
      this.issue("failed", where, said(e));
    }
  }

  // ---------------------------------------------------------- pages

  /** `list` with what is in each block. */
  private async inside(list: J[]): Promise<J[]> {
    await each(list, async (b) => {
      if (b.type === "child_page" || b.type === "child_database" || b.type === "synced_block") return;
      if (b.type === "transcription" || b.type === "meeting_notes") b.children = await this.meeting(b[b.type] ?? {});
      else if (b.has_children) b.children = await this.inside(await this.notion.children(b.id));
    });
    return list;
  }

  /** What is in an AI meeting note: its parts, each under its heading. */
  private async meeting(own: J): Promise<J[]> {
    const heading = own.title?.length ? "heading_3" : "heading_2";
    const out: J[] = [];
    for (const part of ["summary", "notes", "transcript"] as const) {
      const id = own.children?.[`${part}_block_id`];
      const list = id ? await this.inside(await this.notion.children(id)) : [];
      if (list.length) out.push({ type: heading, [heading]: { rich_text: [{ type: "text", plain_text: this.o.labels[part] }] } }, ...list);
    }
    return out;
  }

  /** The note's body: its files are fetched, what is under it queued. */
  private async body(id: string, path: string, title: string, dir: string, files: Files): Promise<{ text: string; kids: [Kind, string][] }> {
    const tree = files.tree ?? await this.inside(await this.notion.children(id));
    const cx: Context = { files: new Map(), linked: new Set(), dropped: (type) => this.issue("block", title, type) };
    const kids: [Kind, string][] = [];
    for (const b of walk(tree)) {
      for (const r of b[b.type]?.rich_text ?? []) {
        const page = r.mention?.page?.id;
        if (page && this.o.inBlocks.get(bare(page)) === bare(b.id)) kids.push(["page", page]);
      }
      if (b.type === "child_page") kids.push(["page", b.id]);
      else if (b.type === "synced_block") {
        const of = b.synced_block?.synced_from?.block_id ?? b.id;
        this.add({ kind: "synced", id: of, dir: folderOf(path), name: `${stem(path)} ${this.o.labels.synced}` });
        kids.push(["synced", of]);
      } else if (b.type === "child_database") {
        const db = await this.notion.database(b.id).catch((e) => {
          if (e instanceof NotionError && e.status !== 401) return null;
          throw e;
        });
        if (db?.data_sources?.length) kids.push(["database", b.id]);
        else {
          cx.linked.add(b.id);
          this.issue("linked", title, b.child_database?.title ?? "");
        }
      } else if (FILES.has(b.type)) {
        const file = fileOf(b);
        if (!file?.hosted) continue;
        const at = await this.file(files, file.url, file.name, title);
        if (at) cx.files.set(b.id, `${nameOf(folderOf(at))}/${nameOf(at)}`.split("/").map(encodeURIComponent).join("/").replace(/[()]/g, (c) => (c === "(" ? "%28" : "%29")));
      }
    }
    this.under(kids, dir);
    return { text: blocks(tree, cx).join("\n"), kids };
  }

  private under(kids: [Kind, string][], dir: string) {
    for (const [kind, id] of kids) this.add({ kind, id, dir });
  }

  /** The file at `url` beside its note; null when it couldn't be fetched. */
  private async file(files: Files, url: string, name: string, where: string): Promise<string | null> {
    // Notion signs the address anew each time; the rest is the file's.
    const key = url.split("?")[0];
    const old = files.old[key];
    if (old && this.has(old)) {
      files.now[key] = old;
      return old;
    }
    let raw = name;
    if (!raw) {
      const last = url.split(/[?#]/)[0].split("/").pop() ?? "";
      try {
        raw = decodeURIComponent(last);
      } catch {
        raw = last;
      }
    }
    const safe = fileName(raw, "file");
    const dot = safe.lastIndexOf(".");
    const [base, end] = dot > 0 ? [safe.slice(0, dot), safe.slice(dot)] : [safe, ""];
    const path = this.free((n) => join(files.dir, `${base}${n}${end}`));
    this.taken.add(path.toLowerCase());
    try {
      await this.io.download(url, path);
    } catch (e) {
      if (this.notion.stopped) throw new Stopped();
      // Without the signature in the address: it is long, and opens the file.
      this.issue("file", where, `${safe}: ${said(e).replace(/\?[^\s”"]*/g, "")}`);
      return null;
    }
    files.now[key] = path;
    return path;
  }

  /** What the row's property holds, all of it: a page answers 25. */
  private async whole(page: J, p: J): Promise<J> {
    const list = p[p.type];
    if (!Array.isArray(list) || !["relation", "people", "rich_text", "title"].includes(p.type) || !(p.has_more || list.length >= 25)) return p;
    const items = await this.notion.property(page.id, p.id);
    return { ...p, [p.type]: items.map((i) => i[i.type]).filter(Boolean) };
  }

  /** The row's properties as front matter. */
  private async properties(page: J, row: Row, files: Files | null, title: string): Promise<[string, Yaml][]> {
    const out: [string, Yaml][] = [];
    const byId = new Map<string, J>((Object.values(page.properties ?? {}) as J[]).map((p) => [p.id, p]));
    for (const c of row.source.columns) {
      const raw = byId.get(c.id);
      if (!raw || c.key === null) continue;
      const p = await this.whole(page, raw);
      if (c.type === "relation") out.push([c.key, (p.relation ?? []).map((r: J) => mark(r.id))]);
      else if (c.type === "files") {
        if (!files) continue;
        const list: string[] = [];
        for (const f of p.files ?? []) {
          if (f.type === "external") list.push(f.external.url);
          else if (f.file?.url) {
            const at = await this.file(files, f.file.url, f.name, title);
            if (at) list.push(`[[${at}]]`);
          }
        }
        out.push([c.key, list]);
      } else {
        const v = value(row.source, c, p);
        if (c.type === "people") {
          const known = row.people.get(c.id) ?? new Set();
          (v as string[]).forEach((name) => known.add(name));
          row.people.set(c.id, known);
        }
        out.push([c.key, v]);
      }
    }
    return out;
  }

  /** One page; `row`: of a database, `name`: a database's template. */
  private async page(page: J, dir: string, row?: Row, name?: string): Promise<string | null> {
    const id = bare(page.id);
    this.queued.add(id);
    const title = name ?? pageTitle(page);
    this.titles.set(id, title);
    const untitled = this.o.labels.untitled;
    this.o.progress(this.done++, title || untitled);
    const existing = this.before(id);
    const old = existing ? this.entries.get(id) : undefined;
    if (page.cover && row) row.covers.any = true;

    if (existing) {
      this.placed.set(id, existing);
      const same = old && old.edited === page.last_edited_time && !old.open;
      // What a table says of all its rows is known from these too.
      const learn = async () => void (row && await this.properties(page, row, null, title));
      if (this.o.mode === "skip" || same) {
        await learn();
        this.report.same++;
        this.under(old?.kids ?? [], this.home(existing));
        return existing;
      }
      const now = await this.io.read(existing);
      if (!old || now.hash !== old.hash) {
        await learn();
        this.issue("kept", existing);
        this.under(old?.kids ?? [], this.home(existing));
        return existing;
      }
    }

    const tree = await this.inside(await this.notion.children(page.id));
    const parent = [...walk(tree)].some((b) => b.type === "child_page" || b.type === "child_database");
    const base = fileName(title, untitled);
    let path = existing;
    if (!path) {
      path = parent
        ? this.free((n) => join(dir, `${base}${n}/${base}${n}.md`), (n) => !this.has(join(dir, `${base}${n}`)))
        : this.free((n) => join(dir, `${base}${n}.md`));
      this.claim(path);
    }
    const files: Files = { dir: path.replace(/\.md$/i, ".assets"), old: old?.files ?? {}, now: {}, tree };
    const entries: [string, Yaml][] = [];
    if (name === undefined) entries.push(["notion-id", String(page.id)]);
    if (row) entries.push(["base", row.base]);
    if (title && stem(path) !== title) entries.push(["aliases", [title]]);
    const cover = page.cover?.type === "external" ? page.cover.external?.url : page.cover?.file?.url;
    if (cover) {
      const at = page.cover.type === "external" ? null : await this.file(files, cover, "", title);
      entries.push(["cover", at ? `[[${at}]]` : cover]);
    }
    if (row) entries.push(...await this.properties(page, row, files, title));
    const { text, kids } = await this.body(page.id, path, title || untitled, this.home(path), files);
    await this.put(id, path, `${frontMatter(entries)}${text ? `${text}\n` : ""}`, existing, {
      edited: page.last_edited_time ?? "", kids, files: files.now,
    });
    return path;
  }

  /** The folder of what is under a note. */
  private home(path: string) {
    const [dir, name] = [folderOf(path), stem(path)];
    return nameOf(dir) === name ? dir : join(dir, name);
  }

  private async put(id: string, path: string, text: string, existing: string | null, entry: Omit<Entry, "path" | "hash">) {
    const open = hasMarks(text);
    const hash = existing
      ? await this.io.write(path, text, this.entries.get(id)!.hash)
      : await this.io.create(path, text);
    this.placed.set(id, path);
    if (open) this.waiting.push(id);
    this.report.notes++;
    this.report.first ??= path;
    await this.keep(id, { path, hash, ...entry, ...(open ? { open } : {}) });
  }

  /** What several pages show: a note of its own they embed. */
  private async synced(job: Job) {
    const id = bare(job.id);
    const block = await this.notion.block(job.id);
    const existing = this.before(id);
    const old = existing ? this.entries.get(id) : undefined;
    if (existing) {
      this.placed.set(id, existing);
      if (this.o.mode === "skip") return;
      if (!old || (await this.io.read(existing)).hash !== old.hash) return this.issue("kept", existing);
    }
    const base = fileName(job.name ?? this.o.labels.synced, this.o.labels.synced);
    const path = existing ?? this.free((n) => join(job.dir, `${base}${n}.md`));
    this.claim(path);
    const files: Files = { dir: path.replace(/\.md$/i, ".assets"), old: old?.files ?? {}, now: {} };
    const { text, kids } = await this.body(job.id, path, stem(path), folderOf(path), files);
    await this.put(id, path, `${frontMatter([["notion-id", String(job.id)]])}${text}\n`, existing, { edited: block.last_edited_time ?? "", kids, files: files.now });
  }

  // ---------------------------------------------------------- databases

  private async database(job: Job) {
    if (job.kind === "database") {
      const db = await this.notion.database(job.id);
      const list: string[] = (db.data_sources ?? []).map((s: J) => s.id).filter((id: string) => !this.left.has(bare(id)));
      for (const id of list) {
        if (this.queued.has(bare(id))) continue;
        this.queued.add(bare(id));
        await this.source(await this.notion.dataSource(id), job.dir, db);
      }
      // A link to the database is one to its first table.
      const first = list.map((id) => this.placed.get(bare(id))).find(Boolean);
      if (first) this.placed.set(bare(job.id), first);
      return;
    }
    const raw = await this.notion.dataSource(job.id);
    const owner = raw.parent?.database_id;
    const db = owner ? await this.notion.database(owner).catch(() => null) : null;
    await this.source(raw, job.dir, db);
    if (owner && !this.placed.has(bare(owner))) {
      this.queued.add(bare(owner));
      this.placed.set(bare(owner), this.placed.get(bare(raw.id))!);
      // The rest of a database that has several.
      for (const s of db?.data_sources ?? []) this.add({ kind: "source", id: s.id, dir: job.dir });
    }
  }

  /** The table of `raw` where it was, wherever it is now. */
  private async tableBefore(id: string): Promise<string | null> {
    if (this.o.mode === "copy" || !this.entries.has(id)) return null;
    const known = this.before(id);
    if (known) return known;
    const line = `"id":${idOf(id)},`;
    for (const path of await this.io.paths()) {
      if (!/\.table$/i.test(path)) continue;
      const text = await this.io.read(path).then((r) => r.text, () => "");
      if (text.slice(0, 2000).split("\n").some((l) => l.includes(line) && l.includes('"k":"table"'))) return path;
    }
    return null;
  }

  private async source(raw: J, dir: string, db: J | null) {
    const id = bare(raw.id);
    const title = plain(raw.title) || plain(db?.title) || this.o.labels.untitled;
    this.titles.set(id, title);
    const base = fileName(title, this.o.labels.untitled);
    // The table's id is of the bare one, however Notion writes it.
    const source: Source = { id, name: title, columns: columns({ ...raw, id }), ranged: new Set(), timed: new Set(), seen: new Map() };
    const existing = await this.tableBefore(id);
    let path = existing;
    if (!path) {
      // Rows name their table by its file's name alone: it is the only one.
      path = this.free((n) => join(dir, `${base}${n}/${base}${n}.table`), (n) => !this.has(join(dir, `${base}${n}`)) && !this.names.has(`${base}${n}.table`.toLowerCase()));
      this.claim(path);
    }
    this.placed.set(id, path);
    let link = `[[${nameOf(path)}]]`;
    if (existing) {
      const said = lines((await this.io.read(existing)).text).find((l) => l.k === "table")?.source?.notes?.where?.value;
      if (typeof said === "string") link = said;
    }
    const table: Table = {
      id, dir: folderOf(path), path: existing, source, base: link, people: new Map(), covers: { any: false },
      boards: [], templates: [], old: this.entries.get(id) ?? null,
    };
    this.tables.set(id, table);
    const optional = async <T>(work: Promise<T>, none: T) => work.catch((e) => {
      if (e instanceof Stopped || !(e instanceof NotionError) || e.status === 401) throw e;
      return none;
    });
    if (db) table.boards = boards(await optional(this.notion.views(db.id, raw.id), []));

    for await (const rows of this.notion.rows(raw.id)) {
      await each(rows.filter((r) => r.object === "page"), (r) => this.guard(pageTitle(r) || title, async () => {
        await this.page(r, table.dir, table);
      }));
    }
    for (const x of await optional(this.notion.templates(raw.id), [])) {
      await this.guard(`${title} ${x.name ?? ""}`, async () => {
        const at = await this.page(await this.notion.page(x.id), table.dir, undefined, `${title} ${x.name ?? ""}`.trim());
        if (at) table.templates.push({ id: x.id, name: x.name || title, path: at });
      });
    }
    // A relation goes nowhere without the other table.
    for (const c of source.columns) {
      const to = c.type === "relation" && c.schema.relation?.data_source_id;
      if (to) this.related.push({ kind: "source", id: to, dir: this.o.folder });
    }
  }

  // ---------------------------------------------------------- at the end

  private async finish() {
    for (const table of this.tables.values()) {
      await this.guard(table.source.name, () => this.table(table)).catch((e) => this.issue("failed", table.source.name, said(e)));
    }
    for (const id of this.waiting) {
      const entry = this.entries.get(id)!;
      try {
        const { text, hash } = await this.io.read(entry.path);
        const next = await this.linked(text);
        const now = next === text ? hash : await this.io.write(entry.path, next, hash);
        const short = this.report.stopped || this.report.error !== null;
        const missing = wants(text).filter((w) => !this.target(w.replace("!", "")));
        const { open: _, ...rest } = entry;
        await this.keep(id, {
          // Edited while importing: the next import sees that it was.
          ...rest, hash: hash === entry.hash ? now : entry.hash,
          ...(missing.length ? (short ? { open: true } : { wants: missing }) : {}),
        });
      } catch (e) {
        this.issue("failed", entry.path, said(e));
      }
    }
    // Notes of earlier imports that link to what this one brought.
    for (const [id, entry] of this.entries) {
      const found = (entry.wants ?? []).filter((w) => this.target(w.replace("!", "")));
      if (!found.length || !this.has(entry.path)) continue;
      try {
        const { text, hash } = await this.io.read(entry.path);
        const next = found.reduce((all, w) => relink(all, w, this.target(w.replace("!", ""))!), text);
        const now = next === text ? hash : await this.io.write(entry.path, next, hash);
        await this.keep(id, { ...entry, hash: hash === entry.hash ? now : entry.hash, wants: entry.wants!.filter((w) => !found.includes(w)) });
      } catch (e) {
        this.issue("failed", entry.path, said(e));
      }
    }
    await this.save();
  }

  private target = (id: string): string | null => {
    const path = this.placed.get(bare(id)) ?? this.before(id);
    if (!path) return null;
    if (!/\.md$/i.test(path)) return nameOf(path);
    return this.names.get(stem(path).toLowerCase()) === 1 ? stem(path) : path.slice(0, -3);
  };

  /** A note's text, its waiting links made. */
  private async linked(text: string): Promise<string> {
    const end = text.startsWith("---\n") ? text.indexOf("\n---\n", 3) + 1 : 0;
    const head = text.slice(0, end);
    // A relation to what wasn't imported is one to a note not written yet.
    for (const id of new Set(marksIn(head))) {
      if (this.target(id) || this.titles.has(bare(id)) || this.report.stopped || this.report.error) continue;
      this.titles.set(bare(id), await this.notion.page(id).then(pageTitle, () => ""));
    }
    const title = (id: string) => this.titles.get(bare(id)) ?? "";
    const kept = head.split("\n").flatMap((line) => {
      const id = marksIn(line)[0];
      if (!id) return [line];
      const name = this.target(id) ?? fileName(title(id), "");
      return name ? [`  - "[[${name}]]"`] : [];
    });
    // `key:` with no item left would say it is null.
    const clean = kept.filter((line, i) => !(line.endsWith(":") && !line.startsWith(" ") && !kept[i + 1]?.startsWith("  - ")));
    return clean.join("\n") + resolveLinks(text.slice(end), this.target, title);
  }

  private async table(t: Table) {
    const path = this.placed.get(t.id)!;
    const made = write(t.source, {
      link: t.base, folder: t.dir, people: t.people, covers: t.covers.any, boards: t.boards, templates: t.templates,
      labels: this.o.labels,
      placed: (id): Placed | null => {
        const to = this.tables.get(bare(id));
        return to ? { path: this.placed.get(to.id)!, source: to.source } : null;
      },
    });
    for (const n of made.notes) this.issue(n.kind, t.source.name, n.name);
    const fields = lines(made.text).filter((l) => l.k === "field").map((l) => l.id as number);
    let hash: string;
    if (t.path) {
      const now = await this.io.read(path);
      const text = now.hash === t.old?.hash ? made.text : merge(now.text, made.text, new Set(t.old?.fields ?? []));
      hash = text === now.text ? now.hash : await this.io.write(path, text, now.hash);
      // A table with changes of its own is merged again next time.
      if (now.hash !== t.old?.hash) hash = t.old?.hash ?? "";
    } else hash = await this.io.create(path, made.text);
    this.report.tables++;
    this.report.first = path;
    await this.keep(t.id, { path, edited: "", hash, fields });
  }
}

type Files = { dir: string; old: Record<string, string>; now: Record<string, string>; tree?: J[] };

const lines = (text: string): J[] => text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));

/** A table changed by hand, with the fields and options Notion has since:
 * `known` are the fields it was given before, not put back if removed. */
export function merge(mine: string, theirs: string, known: Set<number>): string {
  const own = lines(mine);
  const fields = new Map<number, J>(own.filter((l) => l.k === "field").map((l) => [l.id, l]));
  const last = [...fields.values()].map((f) => String(f.o ?? "")).sort().pop() || "a0";
  let n = 0;
  for (const l of lines(theirs)) {
    if (l.k !== "field") continue;
    const f = fields.get(l.id);
    if (f) {
      const have = new Set((f.opts?.options ?? []).flatMap((o: J) => [o.id, o.name]));
      const more = (l.opts?.options ?? []).filter((o: J) => !have.has(o.id) && !have.has(o.name));
      if (more.length) f.opts = { ...f.opts, options: [...(f.opts?.options ?? []), ...more] };
    } else if (!known.has(l.id)) {
      // After the last: its key and one digit more.
      own.push({ ...l, o: last + order(n++ % 61 + 1).slice(1) });
    }
  }
  return own.map((l) => JSON.stringify(l)).join("\n") + "\n";
}
