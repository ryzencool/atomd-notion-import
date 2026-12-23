// Notion's API: what the import reads of it, at the rate Notion allows.

/** What Notion answers, read as it comes: its types change with its API. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type J = any;

/** The version the shapes here are of (databases have data sources). */
const VERSION = "2025-09-03";
const API = "https://api.notion.com/v1/";
/** Notion's documented rate, after a first burst. */
const RATE = 3;
const BURST = 60;
const RETRIES = 4;

export class NotionError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export class Stopped extends Error {}

export type Answer = { status: number; retryAfter: string | null; body: string };
export type Http = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<Answer>;
export type Clock = { now(): number; sleep(ms: number): Promise<void> };

/** Ids compare without their dashes. */
export const bare = (id: string) => id.replace(/-/g, "").toLowerCase();

export class Notion {
  private tokens = BURST;
  private filled: number;
  private blocked = 0;
  private turn: Promise<void> = Promise.resolve();
  stopped = false;

  constructor(private readonly token: string, private readonly http: Http, private readonly clock: Clock) {
    this.filled = clock.now();
  }

  /** Waits until a request may go, one after another. */
  private wait(): Promise<void> {
    const mine = this.turn.then(async () => {
      for (;;) {
        if (this.stopped) throw new Stopped();
        const now = this.clock.now();
        if (this.blocked > now) {
          await this.clock.sleep(Math.min(this.blocked - now, 1000));
          continue;
        }
        this.tokens = Math.min(BURST, this.tokens + ((now - this.filled) * RATE) / 1000);
        this.filled = now;
        if (this.tokens >= 1) {
          this.tokens--;
          return;
        }
        await this.clock.sleep(Math.ceil(((1 - this.tokens) * 1000) / RATE));
      }
    });
    this.turn = mine.catch(() => {});
    return mine;
  }

  async request(method: "GET" | "POST", path: string, body?: unknown): Promise<J> {
    for (let attempt = 0; ; attempt++) {
      await this.wait();
      let error: NotionError;
      let after = 0;
      try {
        const answer = await this.http(API + path, {
          method,
          headers: {
            Authorization: `Bearer ${this.token}`,
            "Notion-Version": VERSION,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        if (answer.status < 300) return JSON.parse(answer.body);
        let said: J = {};
        try {
          said = JSON.parse(answer.body);
        } catch {
          // A gateway's page, not Notion's JSON.
        }
        error = new NotionError(answer.status, String(said?.code ?? ""), String(said?.message ?? `HTTP ${answer.status}`));
        after = Number.parseInt(answer.retryAfter ?? "", 10) || 0;
      } catch (e) {
        if (e instanceof Stopped) throw e;
        error = new NotionError(0, "network", e instanceof Error ? e.message : String(e));
      }
      const again = error.status === 0 || error.status === 408 || error.status === 409 || error.status === 429 || error.status >= 500
        || /retry with exponential backoff/i.test(error.message);
      if (!again || attempt >= RETRIES) throw error;
      this.tokens = Math.min(this.tokens, 1);
      this.blocked = Math.max(this.blocked, this.clock.now() + (after || 2 ** attempt) * 1000);
    }
  }

  /** Every page of a list, a page of 100 at a time. */
  async *pages(method: "GET" | "POST", path: string, body: Record<string, unknown> = {}): AsyncGenerator<J[]> {
    let cursor: string | undefined;
    do {
      const query = { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) };
      const answer: J = method === "GET"
        ? await this.request("GET", `${path}${path.includes("?") ? "&" : "?"}${Object.entries(query).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join("&")}`)
        : await this.request("POST", path, { ...body, ...query });
      yield answer.results ?? [];
      cursor = answer.has_more ? answer.next_cursor ?? undefined : undefined;
    } while (cursor);
  }

  private async all(method: "GET" | "POST", path: string): Promise<J[]> {
    const out: J[] = [];
    for await (const page of this.pages(method, path)) out.push(...page);
    return out;
  }

  search = () => this.pages("POST", "search");
  children = async (id: string) => (await this.all("GET", `blocks/${id}/children`)).filter((b) => b.type);
  block = (id: string) => this.request("GET", `blocks/${id}`);
  page = (id: string) => this.request("GET", `pages/${id}`);
  database = (id: string) => this.request("GET", `databases/${id}`);
  dataSource = (id: string) => this.request("GET", `data_sources/${id}`);
  rows = (source: string) => this.pages("POST", `data_sources/${source}/query`);
  /** The rest of a property a page answers 25 of. */
  property = (page: string, property: string) => this.all("GET", `pages/${page}/properties/${encodeURIComponent(property)}`);

  async templates(source: string): Promise<J[]> {
    return (await this.request("GET", `data_sources/${source}/templates`)).templates ?? [];
  }

  /** The database's own views of `source`, in their order. */
  async views(database: string, source: string): Promise<J[]> {
    const out: J[] = [];
    for (const { id } of await this.all("GET", `views?database_id=${database}`)) {
      const view = await this.request("GET", `views/${id}`);
      if (!view.data_source_id || bare(view.data_source_id) === bare(source)) out.push(view);
    }
    return out;
  }
}

// ------------------------------------------------------------ the tree to choose from

export type TreeNode = { id: string; title: string; database: boolean; children: TreeNode[] };

export const plain = (rich: J): string => (Array.isArray(rich) ? rich.map((r) => r.plain_text ?? r.text?.content ?? "").join("") : "").trim();

export function pageTitle(page: J): string {
  for (const p of Object.values(page.properties ?? {}) as J[]) if (p.type === "title") return plain(p.title);
  return "";
}

type Item = { id: string; title: string; database: boolean; parent: string | null; row: boolean; block: string | null };

/** What a search result is in the tree; null for what isn't in it. */
export function item(raw: J): Item | null {
  if (raw.object !== "page" && raw.object !== "data_source") return null;
  const database = raw.object === "data_source";
  const parent = (database ? raw.database_parent : raw.parent) ?? {};
  if (raw.archived || raw.in_trash) return null;
  return {
    id: raw.id,
    title: database ? plain(raw.title) || String(raw.name ?? "") : pageTitle(raw),
    database,
    parent: parent[parent.type] && parent.type !== "workspace" && parent.type !== "block_id" ? String(parent[parent.type]) : null,
    row: parent.type === "data_source_id" || parent.type === "database_id",
    // In a column, a toggle…: the page around it imports it.
    block: parent.type === "block_id" ? String(parent.block_id) : null,
  };
}

/** The pages in a block, and which: a line of text can hold one, and says no
 * more of it than of any page it names. */
export const inBlocks = (items: Item[]) => new Map(items.filter((i) => i.block && !i.database).map((i) => [bare(i.id), bare(i.block!)]));

/** The items as a tree; a database's rows aren't shown, they come with it. */
export function tree(items: Item[]): TreeNode[] {
  const nodes = new Map<string, TreeNode>();
  for (const i of items) nodes.set(bare(i.id), { id: i.id, title: i.title, database: i.database, children: [] });
  const roots: TreeNode[] = [];
  for (const i of items) {
    const node = nodes.get(bare(i.id))!;
    const above = i.parent ? nodes.get(bare(i.parent)) : undefined;
    if (i.block) continue;
    if (!above) roots.push(node);
    else if (!i.row) above.children.push(node);
  }
  const sort = (list: TreeNode[]) => {
    list.sort((a, b) => a.title.localeCompare(b.title));
    for (const n of list) sort(n.children);
  };
  sort(roots);
  return roots;
}
