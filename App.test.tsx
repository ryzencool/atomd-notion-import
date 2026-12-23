// The command as a person runs it: the token, the pages, the import.
import { type App, expect, open, test } from "nsh/test";
import type { UiSpec } from "atomd";
import { fakeAtomd, shown, uiTexts } from "atomd/test";
import en from "./i18n/en.json";

const PAGE = "00000000-0000-4000-8000-000000000001";
const list = (results: unknown[]) => ({ results, has_more: false, next_cursor: null });
const page = { object: "page", id: PAGE, parent: { type: "workspace" }, last_edited_time: "2026-12-20T00:00:00.000Z", properties: { title: { id: "title", type: "title", title: [{ plain_text: "Hello" }] } } };
const block = { object: "block", id: "b", type: "paragraph", has_children: false, paragraph: { rich_text: [{ type: "text", plain_text: "Hi", annotations: {} }] } };

/** Answers dialog `n` (from 0): the button, its state, and what is checked first. */
type Reply = { button: string | null; state?: Record<string, unknown>; check?: string };

function setup(token: string, replies: Reply[]) {
  const storage = new Map<string, unknown>();
  const dialogs: { title: string; words: string[] }[] = [];
  let shownNow: { id: string; spec: UiSpec } | undefined;
  let answer = () => {};
  /** Checks the box that says `words` in the dialog that waits, then answers it. */
  const check = async (app: App, words: string) => {
    await app.waitUntil(() => shownNow !== undefined);
    const { id } = shown(shownNow!.spec).find(({ el, props }) => el.type === "Checkbox" && props.label === words)!;
    const drawn = atomd.renders.length;
    void atomd.viewEvent(app, { view: `modal:${shownNow!.id}`, id, action: "change", value: true } as never);
    await app.waitUntil(() => atomd.renders.length > drawn);
    answer();
  };
  const atomd = fakeAtomd({}, {
    i18n: { en }, settings: { token },
    handlers: {
      "atomd.dialog.show": (data: { id: string; title: string; spec: UiSpec }) => {
        const { check, ...reply } = replies[dialogs.length] ?? { button: null };
        dialogs.push({ title: data.title, words: uiTexts(data.spec) });
        if (!check) return { state: {}, ...reply };
        shownNow = data;
        return new Promise((resolve) => (answer = () => resolve({ state: {}, ...reply })));
      },
      "atomd.statusBar.set": () => null,
      "atomd.storage.list": () => ({ entries: [...storage].map(([key, value]) => ({ key, value })), next: null }),
      "atomd.storage.batch": ({ ops }: { ops: { key: string; value: unknown }[] }) => {
        ops.forEach((o) => storage.set(o.key, o.value));
        return null;
      },
    } as never,
  });
  const network = {
    "POST https://api.notion.com/v1/search": (r: { headers: Record<string, string> }) =>
      JSON.stringify(r.headers).includes("Bearer good") ? { body: list([page]) } : { status: 401, body: { code: "unauthorized", message: "no" } },
    [`https://api.notion.com/v1/pages/${PAGE}`]: { body: page },
    [`https://api.notion.com/v1/blocks/${PAGE}/children*`]: { body: list([block]) },
  };
  return { atomd, storage, dialogs, check, options: { host: atomd.host, network } as never };
}

test("asks for a token until Notion takes it, then for pages, and imports", async () => {
  const w = setup("bad", [{ button: "ok", state: { token: " good " } }, { button: "ok", check: "Hello" }]);
  using app = await open("./App.tsx", w.options);
  // Not awaited: the plugin waits on the dialog.
  void w.atomd.command(app, "notion-import.import");
  await w.check(app, "Hello");
  await app.waitUntil(() => w.atomd.notices.length > 0);
  expect(w.dialogs.map((d) => d.title)).toEqual(["Connect Notion", "Import from Notion"]);
  expect(w.dialogs[0].words.includes("Notion refused the token.")).toBe(true);
  expect(w.atomd.settings.token).toBe("good");
  expect(w.atomd.notices.at(-1)?.message).toBe("1 notes, 0 tables");
  expect(w.atomd.notes.get("Notion/Hello.md")).toBe(`---\nnotion-id: "${PAGE}"\n---\nHi\n`);
  expect(w.atomd.opened.at(-1)?.path).toBe("Notion/Hello.md");
  expect([...w.storage.keys()]).toEqual([`p/${PAGE.replace(/-/g, "")}`]);
});

test("nothing chosen asks again, cancelling writes nothing", async () => {
  const w = setup("good", [{ button: "ok" }, { button: null }]);
  using app = await open("./App.tsx", w.options);
  await w.atomd.command(app, "notion-import.import");
  await app.waitUntil(() => w.dialogs.length === 2);
  expect(w.dialogs[1].words.includes("Choose a page.")).toBe(true);
  expect(w.atomd.notes.size).toBe(0);
});
