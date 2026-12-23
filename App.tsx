// Notion import: pages as Markdown notes, databases as tables of notes, by
// Notion's own API. Only this device and Notion talk; nothing is sent back.
import { signal } from "nsh";
import "./atomd/assets";
import { Button, Checkbox, Column, IconButton, Input, Row, Text, call, commands, dialog, settings, state, statusBar, t, toast, vault, workspace } from "atomd";
import type { Condition } from "atomd";
import { type Entry, Importer, type Io, type Issue, type Mode, type Report } from "./src/importer";
import { type Http, Notion, NotionError, type TreeNode, bare, inBlocks, item, tree } from "./src/notion";

const TOKENS = "https://www.notion.so/profile/integrations";
const ID = "frontmatter.notion-id" as const;
const scope = "vault" as const;
/** Where a file waits on its way into the vault. */
const WORK = "download";

type Settings = { token?: string; folder?: string; mode?: Mode };

const message = (e: unknown) => (e instanceof NotionError && e.status === 401 ? t("error.token") : e instanceof Error ? e.message : String(e));
const openTokens = () => call("atomd.app.openUrl", { url: TOKENS });
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const http: Http = async (url, init) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(t("error.timeout"))), 60_000);
  });
  try {
    return await Promise.race([
      fetch(url, init).then(async (r) => ({ status: r.status, retryAfter: r.headers.get("retry-after"), body: await r.text() })),
      late,
    ]);
  } finally {
    clearTimeout(timer);
  }
};

// ------------------------------------------------------------ the vault

async function files<T>(where: Condition | undefined, select: ("path" | typeof ID)[], each: (row: { path: string; frontmatter?: Record<string, unknown> }) => T) {
  for (let cursor: string | null = null; ; ) {
    const page: Awaited<ReturnType<typeof vault.queryFiles>> = await vault.queryFiles({ ...(where ? { where } : {}), select, limit: 1000, cursor });
    if (!page.ready) throw new Error(t("error.indexing"));
    for (const row of page.rows) each(row as { path: string; frontmatter?: Record<string, unknown> });
    if (!page.next) return;
    cursor = page.next;
  }
}

let seq = 0;

const io: Io = {
  async paths() {
    const out: string[] = [];
    await files(undefined, ["path"], (row) => out.push(row.path));
    return out;
  },
  async noted() {
    const out = new Map<string, string>();
    await files({ field: ID, op: "exists" }, ["path", ID], (row) => {
      const id = row.frontmatter?.["notion-id"];
      if (typeof id === "string" && !out.has(bare(id))) out.set(bare(id), row.path);
    });
    return out;
  },
  async read(path) {
    const { text, hash } = await call("atomd.vault.read", { path });
    return { text: text ?? "", hash };
  },
  create: async (path, text) => (await call("atomd.vault.create", { path, text })).hash,
  write: async (path, text, ifHash) => (await call("atomd.vault.write", { path, text, ifHash })).hash,
  async download(url, path) {
    const to = `${WORK}/${seq++ % 16}`;
    const { path: from } = await call("atomd.data.download", { url, to }, { timeout: 0 });
    await call("atomd.vault.create", { path, from }, { timeout: 0 });
  },
  async entries() {
    const out = new Map<string, Entry>();
    for (let after: string | undefined; ; ) {
      const { entries, next } = await call("atomd.storage.list", { prefix: "p/", values: true, limit: 1000, scope, ...(after ? { after } : {}) });
      for (const e of entries) out.set(e.key.slice(2), e.value as Entry);
      if (!next) return out;
      after = next;
    }
  },
  async save(entries) {
    for (let i = 0; i < entries.length; i += 200) {
      await call("atomd.storage.batch", { scope, ops: entries.slice(i, i + 200).map(([id, value]) => ({ op: "set" as const, key: `p/${id}`, value })) });
    }
  },
};

// ------------------------------------------------------------ asking

/** The token, asked for when there is none (or it was refused). */
async function askToken(error: string): Promise<string | null> {
  const answer = await dialog.show(
    { title: t("token.title"), buttons: [{ id: "cancel", label: t("cancel") }, { id: "ok", label: t("next"), variant: "primary" }] },
    () => {
      const form = state({ token: "" });
      return (
        <Column gap={10}>
          <Text>{t("token.how")}</Text>
          <Row><Button id="open" label={t("token.open")} variant="outline" icon="external-link" onPress={openTokens} /></Row>
          <Input id="token" type="password" value={form.bind("token")} placeholder={t("token.shape")} />
          {error ? <Text tone="danger">{error}</Text> : null}
        </Column>
      );
    },
  );
  const token = String(answer.state.token ?? "").trim();
  return answer.button === "ok" && token ? token : null;
}

/** Everything the token sees, as a tree. */
async function look(notion: Notion): Promise<{ roots: TreeNode[]; inBlocks: Map<string, string> }> {
  const items: NonNullable<ReturnType<typeof item>>[] = [];
  for await (const page of notion.search()) {
    for (const raw of page) {
      const one = item(raw);
      if (one) items.push(one);
    }
    statusBar.set(t("status.looking", { count: items.length }), { icon: "download" });
  }
  return { roots: tree(items), inBlocks: inBlocks(items) };
}

/** The rows shown at once: more are found by typing. */
const SHOWN = 100;

type Choice = { chosen: Set<string>; folder: string };

const under = (n: TreeNode, each: (n: TreeNode) => void): void => {
  each(n);
  n.children.forEach((c) => under(c, each));
};

async function askPages(roots: TreeNode[], folder: string): Promise<Choice | null> {
  const chosen = signal(new Set<string>());
  const open = signal(new Set<string>());
  const find = signal("");
  const into = signal(folder);
  for (let error = ""; ; ) {
    const answer = await dialog.show(
      { title: t("pick.title"), size: "medium", buttons: [{ id: "cancel", label: t("cancel") }, { id: "ok", label: t("import"), variant: "primary" }] },
      () => {
        const words = find().trim().toLowerCase();
        const rows: { node: TreeNode; depth: number }[] = [];
        let more = 0;
        const list = (nodes: TreeNode[], depth: number) => {
          for (const node of nodes) {
            if (!words || node.title.toLowerCase().includes(words)) {
              if (rows.length < SHOWN) rows.push({ node, depth: words ? 0 : depth });
              else more++;
            }
            if (words || open().has(node.id)) list(node.children, depth + 1);
          }
        };
        list(roots, 0);
        const every = () => {
          let all = true;
          roots.forEach((r) => under(r, (n) => (all &&= chosen().has(n.id))));
          return all;
        };
        const set = (nodes: TreeNode[], on: boolean) => {
          const next = new Set(chosen());
          nodes.forEach((r) => under(r, (n) => (on ? next.add(n.id) : next.delete(n.id))));
          chosen.set(next);
        };
        return (
          <Column gap={10}>
            <Input id="find" value={find()} placeholder={t("pick.find")} onChange={(v) => find.set(String(v))} />
            {words ? null : <Checkbox id="all" label={t("pick.all")} value={every()} onChange={(on) => set(roots, Boolean(on))} />}
            <Column gap={2}>
              {rows.map(({ node, depth }) => (
                <Row key={node.id} gap={4} style={{ align: "center", paddingLeft: depth * 20 + (words || node.children.length ? 0 : 32), minHeight: 24 }}>
                  {!words && node.children.length ? (
                    <IconButton
                      id={`open-${node.id}`} icon={open().has(node.id) ? "chevron-down" : "chevron-right"}
                      onPress={() => {
                        const next = new Set(open());
                        if (!next.delete(node.id)) next.add(node.id);
                        open.set(next);
                      }}
                    />
                  ) : null}
                  <Checkbox
                    id={`pick-${node.id}`} label={`${node.database ? "▦ " : ""}${node.title || t("untitled")}`}
                    value={chosen().has(node.id)} onChange={(on) => set([node], Boolean(on))}
                  />
                </Row>
              ))}
            </Column>
            {more ? <Text tone="muted" size="sm">{t("pick.more", { count: more })}</Text> : null}
            <Row gap={8}>
              <Text>{t("pick.folder")}</Text>
              <Input id="folder" value={into()} onChange={(v) => into.set(String(v))} />
            </Row>
            {error ? <Text tone="danger">{error}</Text> : null}
          </Column>
        );
      },
    );
    if (answer.button !== "ok") return null;
    const at = into().trim().replace(/^\/+|\/+$/g, "");
    if (at.split("/").some((p) => p.startsWith(".") || /[\\:*?"<>|]/.test(p))) error = t("error.folder");
    else if (!chosen().size) error = t("error.none");
    else return { chosen: chosen(), folder: at };
  }
}

// ------------------------------------------------------------ the command

let running: Notion | null = null;
let busy = false;

async function run() {
  if (busy) return toast.show(t("error.busy"));
  busy = true;
  try {
    const saved = await settings.get<Settings>();
    let token = (saved.token ?? "").trim();
    let notion: Notion;
    let found: Awaited<ReturnType<typeof look>>;
    for (let error = ""; ; ) {
      if (!token || error) {
        const given = await askToken(error);
        if (!given) return;
        token = given;
      }
      notion = new Notion(token, http, { now: () => Date.now(), sleep });
      try {
        statusBar.set(t("status.looking", { count: 0 }), { icon: "download" });
        found = await look(notion);
        break;
      } catch (e) {
        if (!(e instanceof NotionError && e.status === 401)) throw e;
        error = t("error.token");
      } finally {
        statusBar.set(null);
      }
    }
    if (token !== saved.token) await settings.set("token", token);
    if (!found.roots.length) {
      if (await dialog.confirm(t("empty.title"), { message: t("empty.message"), confirmLabel: t("token.open") })) await openTokens();
      return;
    }
    const { roots } = found;
    const choice = await askPages(roots, saved.folder ?? "Notion");
    if (!choice) return;
    if (choice.folder !== saved.folder) await settings.set("folder", choice.folder);
    running = notion;
    const report = await new Importer(notion, io, {
      folder: choice.folder, mode: saved.mode ?? "update", ...found, chosen: choice.chosen,
      labels: { untitled: t("untitled"), synced: t("name.synced"), table: t("name.table"), cover: t("name.cover"), summary: t("name.summary"), notes: t("name.notes"), transcript: t("name.transcript") },
      progress: (done, title) => statusBar.set(t("status.importing", { done, title }), { icon: "download", tooltip: t("status.stop") }),
    }).run();
    statusBar.set(null);
    await tell(report);
  } catch (e) {
    toast.show(t("error.failed", { error: message(e) }));
  } finally {
    busy = false;
    running = null;
    statusBar.set(null);
  }
}

const ISSUES: Issue["kind"][] = ["failed", "file", "kept", "linked", "formula", "rollup", "board", "button", "block"];

async function tell(report: Report) {
  const lines = [
    t("done.count", { notes: report.notes, tables: report.tables }),
    ...(report.same ? [t("done.same", { count: report.same })] : []),
  ];
  if (!report.issues.length && !report.stopped && !report.error) toast.show(lines.join(" · "));
  else {
    await dialog.show({ title: t(report.error ? "done.broken" : report.stopped ? "done.stopped" : "done.title"), buttons: [{ id: "ok", label: t("ok"), variant: "primary" }] }, () => (
      <Column gap={12}>
        <Text>{lines.join(" · ")}</Text>
        {report.error ? <Text tone="danger">{report.error}</Text> : null}
        {ISSUES.map((kind) => {
          const of = report.issues.filter((i) => i.kind === kind);
          return of.length ? (
            <Column key={kind} gap={2}>
              <Text weight="semibold">{t(`issue.${kind}` as "issue.failed", { count: of.length })}</Text>
              {of.slice(0, 20).map((i, n) => <Text key={`${kind}${n}`} size="sm" tone="muted">{[i.where, i.detail].filter(Boolean).join(" · ")}</Text>)}
              {of.length > 20 ? <Text size="sm" tone="muted">…</Text> : null}
            </Column>
          ) : null;
        })}
      </Column>
    ));
  }
  if (report.first) await workspace.openFile(report.first).catch(() => {});
}

statusBar.onPressed(async () => {
  const notion = running;
  if (notion && await dialog.confirm(t("stop.title"), { confirmLabel: t("stop.confirm"), danger: true })) notion.stopped = true;
});

commands.onInvoked((id) => {
  if (id === "notion-import.import") void run();
});
