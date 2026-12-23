// Notion's blocks as Markdown. What Markdown has no words for becomes the
// nearest thing it has, by the rules of Obsidian's importer
// (github.com/obsidianmd/obsidian-importer, MIT): a toggle is a callout
// that folds, columns go one after another, a synced block is an embed.
import { type J, plain } from "./notion";

/** A link to what may not be imported yet; `resolveLinks` makes it one. */
export const mark = (id: string, label = "") => `[[notion:${id}${label ? `|${label.replace(/[[\]|\n]/g, " ").trim()}` : ""}]]`;
const MARK = /(!?)\[\[notion:([0-9a-fA-F-]{32,36})(?:(\\?\|)([^\]\n]*))?\]\]/g;

export const hasMarks = (text: string) => text.includes("[[notion:");

/** The ids `text` still waits for. */
export const marksIn = (text: string) => [...text.matchAll(MARK)].map((m) => m[2]);
/** The same, `!` before one that is embedded. */
export const wants = (text: string) => [...new Set([...text.matchAll(MARK)].map((m) => m[1] + m[2]))];

const page = (id: string) => `https://www.notion.so/${id.replace(/-/g, "")}`;

/** `text` with its link to a page of Notion one to its note, now that there
 * is one: `want` as `wants` gave it. */
export function relink(text: string, want: string, to: string): string {
  const embed = want.startsWith("!");
  const url = page(want.replace("!", "")).replace(/[.]/g, "\\.");
  return text.replace(new RegExp(`\\[([^\\]\\n]*)\\]\\(${url}\\)`, "g"), (_, label: string) =>
    embed ? `![[${to}]]` : `[[${to}${label && label !== to.slice(to.lastIndexOf("/") + 1) ? `|${label}` : ""}]]`);
}

/** `text` with every mark a link: `target` names an id's file as a link
 * does (null: it was not imported), `title` what is known of its name. */
export function resolveLinks(text: string, target: (id: string) => string | null, title: (id: string) => string): string {
  return text.replace(MARK, (_, embed: string, id: string, bar = "|", label = "") => {
    const to = target(id);
    if (to !== null) {
      const name = to.slice(to.lastIndexOf("/") + 1);
      return `${embed}[[${to}${!embed && label && label !== name ? `${bar}${label}` : ""}]]`;
    }
    return `[${label || title(id) || "Notion"}](${page(id)})`;
  });
}

export type Context = {
  /** Where a block's file is: a link from the note, or a web address. */
  files: Map<string, string>;
  /** The databases on the page that only show another one's rows. */
  linked: Set<string>;
  /** Told of a block with nothing to write for it. */
  dropped(type: string): void;
};

// ------------------------------------------------------------ text

const fenced = (text: string) => {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const tick = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${tick}${pad}${text}${pad}${tick}`;
};

function mention(r: J): string {
  const m = r.mention ?? {};
  switch (m.type) {
    case "page":
    case "database":
      return mark(m[m.type].id, r.plain_text ?? "");
    case "date":
      return m.date?.start ? `${m.date.start}${m.date.end ? ` → ${m.date.end}` : ""}` : r.plain_text ?? "";
    case "link_mention":
      return `[${m.link_mention?.title || r.plain_text || m.link_mention?.href}](${m.link_mention?.href ?? ""})`;
    default:
      return r.plain_text ?? "";
  }
}

/** Rich text as Markdown. Spaces go outside the marks: `**a **` isn't bold. */
export function rich(list: J): string {
  if (!Array.isArray(list)) return "";
  return list.map((r) => {
    if (r.type === "equation") return `$${String(r.equation?.expression ?? "").trim()}$`;
    if (r.type === "mention") return mention(r);
    const raw = String(r.plain_text ?? "");
    const a = r.annotations ?? {};
    const [, before, text, after] = raw.match(/^(\s*)([\s\S]*?)(\s*)$/)!;
    if (!text) return raw;
    let out = a.code ? fenced(text) : text;
    if (a.bold) out = `**${out}**`;
    if (a.italic) out = `*${out}*`;
    if (a.strikethrough) out = `~~${out}~~`;
    if (a.underline) out = `<u>${out}</u>`;
    if (String(a.color ?? "").includes("background")) out = `==${out}==`;
    if (r.href) out = `[${out}](${/^\//.test(r.href) ? `https://www.notion.so${r.href}` : r.href})`;
    return before + out + after;
  }).join("");
}

// ------------------------------------------------------------ blocks

const LIST = new Set(["bulleted_list_item", "numbered_list_item", "to_do"]);

const CALLOUTS: Record<string, string> = {
  "💡": "tip", "⚡": "tip", "⚠": "warning", "❗": "warning", "❌": "danger", "🚫": "danger",
  "✅": "success", "✔": "success", "ℹ": "info", "❓": "question", "🤔": "question",
};

const quoted = (lines: string[]) => lines.map((l) => (l ? `> ${l}` : ">"));
const indented = (lines: string[], by: number) => lines.map((l) => (l ? " ".repeat(by) + l : l));

/** Whether an address plays where it is embedded. */
const plays = (url: string) => /^https?:\/\/([\w-]+\.)*(youtube\.com|youtu\.be|twitter\.com|x\.com)\//i.test(url);

export const FILES = new Set(["image", "video", "audio", "file", "pdf"]);

/** A file block's address, and whether Notion keeps the file. */
export function fileOf(block: J): { url: string; hosted: boolean; name: string } | null {
  const f = block[block.type];
  const url = f?.type === "external" ? f.external?.url : f?.file?.url;
  return url ? { url, hosted: f.type !== "external", name: String(f.name ?? "") } : null;
}

const link = (text: string, url: string) => `[${text || url}](${url})`;

/** One block's lines; `n` is its number in a numbered list. */
function lines(b: J, n: number, cx: Context): string[] {
  const own = b[b.type] ?? {};
  const kids: J[] = b.children ?? [];
  const inside = () => blocks(kids, cx);
  const item = (marker: string, width: number) => {
    const text = rich(own.rich_text).split("\n");
    const out = [marker + text[0], ...indented(text.slice(1), width)];
    if (kids.length) {
      // Text right under an item would run into it.
      if (!LIST.has(kids[0].type)) out.push("");
      out.push(...indented(inside(), width));
    }
    return out;
  };
  switch (b.type) {
    case "paragraph": {
      const text = rich(own.rich_text);
      const out = text.trim() ? text.split("\n") : [];
      if (kids.length) out.push(...(out.length ? [""] : []), ...inside());
      return out;
    }
    case "heading_1":
    case "heading_2":
    case "heading_3":
    case "heading_4": {
      const out = [`${"#".repeat(Number(b.type.at(-1)))} ${rich(own.rich_text).replace(/\n/g, " ").trim()}`];
      if (kids.length) out.push("", ...inside());
      return out;
    }
    case "bulleted_list_item":
      return item("- ", 2);
    case "numbered_list_item":
      return item(`${n}. `, `${n}. `.length);
    case "to_do":
      return item(own.checked ? "- [x] " : "- [ ] ", 2);
    case "toggle":
      return [`> [!note]+ ${rich(own.rich_text).replace(/\n/g, " ")}`, ...quoted(inside())];
    case "quote": {
      const text = rich(own.rich_text);
      const under = inside();
      return quoted([...(text ? text.split("\n") : []), ...(text && under.length ? [""] : []), ...under]);
    }
    case "callout": {
      const icon = own.icon?.emoji ?? "";
      const kind = CALLOUTS[icon.replace(/\uFE0F/g, "")] ?? "note";
      const text = rich(own.rich_text);
      const under = inside();
      return [
        `> [!${kind}]${icon ? ` ${icon}` : ""}`,
        ...quoted([...(text ? text.split("\n") : []), ...(text && under.length ? [""] : []), ...under]),
      ];
    }
    case "divider":
      return ["---"];
    case "equation":
      return own.expression ? ["$$", ...String(own.expression).split("\n"), "$$"] : [];
    case "code": {
      const code = (own.rich_text ?? []).map((r: J) => r.plain_text ?? "").join("");
      const fence = "`".repeat(Math.max(3, 1 + Math.max(0, ...[...code.matchAll(/`+/g)].map((m) => m[0].length))));
      const caption = rich(own.caption);
      return [`${fence}${own.language === "plain text" ? "" : own.language ?? ""}`, ...code.split("\n"), fence, ...(caption ? ["", caption] : [])];
    }
    case "table": {
      const rows = kids.filter((k) => k.type === "table_row");
      return rows.flatMap((row, i) => {
        const cells: string[] = (row.table_row.cells ?? []).map((c: J) => rich(c).replace(/\\?\|/g, "\\|").replace(/\n/g, "<br>") || " ");
        return [`| ${cells.join(" | ")} |`, ...(i ? [] : [`| ${cells.map(() => "---").join(" | ")} |`])];
      });
    }
    case "column_list":
      return blocks(kids.flatMap((column) => column.children ?? []), cx);
    case "column":
      return inside();
    case "synced_block":
      return [`!${mark(own.synced_from?.block_id ?? b.id)}`];
    case "child_page":
      return [mark(b.id, own.title)];
    case "child_database":
      return cx.linked.has(b.id) ? [`<!-- Linked database: ${String(own.title ?? "").replace(/--/g, "")} -->`] : [`!${mark(b.id, own.title)}`];
    case "link_to_page":
      return own[own.type] ? [mark(own[own.type])] : [];
    case "image":
    case "video":
    case "audio":
    case "file":
    case "pdf": {
      const file = fileOf(b);
      if (!file) return [];
      const at = cx.files.get(b.id) ?? file.url;
      const local = at !== file.url;
      const caption = rich(own.caption).replace(/\n/g, " ");
      const shown = b.type === "image" || plays(at) || (local && b.type !== "file");
      return [shown ? `![${caption}](${at})` : link(caption || file.name, at)];
    }
    case "embed":
      return own.url ? [plays(own.url) ? `![${rich(own.caption)}](${own.url})` : link(rich(own.caption), own.url)] : [];
    case "bookmark":
    case "link_preview":
      return own.url ? [link(rich(own.caption), own.url)] : [];
    case "transcription":
    case "meeting_notes": {
      const title = plain(own.title);
      return [...(title ? [`## ${title}`, ""] : []), ...inside()];
    }
    case "breadcrumb":
    case "table_of_contents":
      return [];
    default:
      cx.dropped(b.unsupported?.block_type ?? b.type);
      return inside();
  }
}

/** Blocks as lines, an empty one between any two but items of a list. */
export function blocks(list: J[], cx: Context): string[] {
  const out: string[] = [];
  let before = "";
  let n = 0;
  for (const b of list) {
    n = b.type === "numbered_list_item" ? n + 1 : 0;
    const own = lines(b, n, cx);
    if (!own.length) continue;
    if (before && !(LIST.has(before) && LIST.has(b.type))) out.push("");
    out.push(...own);
    before = b.type;
  }
  return out;
}

/** Every block of a page, those in others too. */
export function* walk(list: J[]): Generator<J> {
  for (const b of list) {
    yield b;
    if (b.children) yield* walk(b.children);
  }
}
