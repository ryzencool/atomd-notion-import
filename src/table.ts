// A Notion data source as a note table (`.table`): its fields, options,
// formulas and boards. The rows are notes; the table only says which.
import { type Kind, translate } from "./formula";
import { type J, bare, plain } from "./notion";
import type { Yaml } from "./yaml";

/** What a property is in a note and in the table. */
export type Column = {
  id: string;
  name: string;
  type: string;
  schema: J;
  /** Its key in the notes' front matter; null: the notes don't keep it. */
  key: string | null;
  field: number;
  /** The formula in atomd's words; else the values are kept. */
  formula?: string;
};

export type Source = {
  id: string;
  name: string;
  columns: Column[];
  /** Columns whose values said what the schema doesn't: dates with an end. */
  ranged: Set<string>;
  /** Dates with a time of day. */
  timed: Set<string>;
  /** What the values of a formula kept as values were. */
  seen: Map<string, Set<string>>;
};

/** A number for a Notion id: the same at every import, so a table written
 * again keeps its views. 52 bits, as JSON's numbers hold exactly. */
export function idOf(...parts: string[]): number {
  let [a, b] = [0xdeadbeef, 0x41c6ce57];
  for (const c of parts.join("\u0000")) {
    const n = c.codePointAt(0)!;
    a = Math.imul(a ^ n, 2654435761);
    b = Math.imul(b ^ n, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return ((b >>> 0) & 0xfffff) * 4294967296 + (a >>> 0) || 1;
}

const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** The `n`th of a list's sort keys. */
export function order(n: number): string {
  if (n < 62) return `a${DIGITS[n]}`;
  const m = n - 62;
  return m < 3844 ? `b${DIGITS[Math.floor(m / 62)]}${DIGITS[m % 62]}` : `c${DIGITS[Math.floor((m - 3844) / 3844) % 62]}${DIGITS[Math.floor((m - 3844) / 62) % 62]}${DIGITS[(m - 3844) % 62]}`;
}

/** The keys the import and atomd write themselves. */
const TAKEN = ["notion-id", "base", "cover", "tags", "aliases", "id", "title", "created", "file", "icon"];

/** Whether two property ids are one: only some of Notion's answers encode them. */
const same = (id: string, key: string) => {
  if (id === key) return true;
  try {
    return decodeURIComponent(id) === decodeURIComponent(key);
  } catch {
    return false;
  }
};

/** The properties of a data source, as columns. */
export function columns(source: J): Column[] {
  const used = new Set(TAKEN);
  let tagged = false;
  const all = Object.entries(source.properties ?? {}) as [string, J][];
  // The title names the note: it comes first.
  all.sort((a, b) => Number(b[1].type === "title") - Number(a[1].type === "title"));
  const out = all.map(([name, p]): Column => {
    let key: string | null = null;
    if (p.type !== "title" && p.type !== "button" && p.type !== "rollup") {
      const base = name.replace(/\s+/g, " ").trim() || p.type;
      // Tags are the note's tags.
      if (p.type === "multi_select" && /^tags$/i.test(base) && !tagged) {
        tagged = true;
        return { id: p.id, name, type: p.type, schema: p, key: "tags", field: idOf(source.id, p.id) };
      }
      let free = base;
      for (let n = 2; used.has(free.toLowerCase()); n++) free = `${base} ${n}`;
      used.add(free.toLowerCase());
      key = free;
    }
    return { id: p.id, name, type: p.type, schema: p, key, field: idOf(source.id, p.id) };
  });
  const done = new Set<string>();
  const doing = new Set<string>();
  const kinds = new Map<string, Kind>();
  /** A formula's own words, those of the formulas it reads first. */
  const settle = (c: Column): Kind | null => {
    const kind = KINDS[c.type];
    if (kind) return kind;
    if (c.type !== "formula") return null;
    if (doing.has(c.id)) return null;
    if (!done.has(c.id)) {
      doing.add(c.id);
      const made = translate(String(c.schema.formula?.expression ?? ""), (key, byId) => {
        const found = out.find((o) => (byId ? same(o.id, key) : o.name === key));
        const of = found && settle(found);
        return found && of ? { id: found.field, kind: of } : null;
      });
      doing.delete(c.id);
      done.add(c.id);
      if (made) {
        c.formula = made.formula;
        c.key = null;
        kinds.set(c.id, made.kind);
      }
    }
    return kinds.get(c.id) ?? null;
  };
  for (const c of out) settle(c);
  return out;
}

/** What a formula reads of a property as: only those with one plain value. */
const KINDS: Record<string, Kind | undefined> = {
  title: "text", rich_text: "text", url: "text", email: "text", phone_number: "text", select: "text", status: "text",
  unique_id: "text", number: "number", checkbox: "bool", date: "date", created_time: "date", last_edited_time: "date",
};

// ------------------------------------------------------------ values

const two = (n: number) => String(n).padStart(2, "0");
/** A time as the clock said: Notion's own (`…Z`) on this device's clock. */
export function moment(s: string): string {
  const day = s.match(/^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}))?/);
  if (!day) return s;
  if (!s.endsWith("Z")) return day[2] ? `${day[1]}T${day[2]}` : day[1];
  const d = new Date(s);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`;
}

const person = (p: J): string => p?.name || p?.person?.email || p?.id || "";
export const span = (d: J): string | null => (d?.start ? (d.end ? `${moment(d.start)} to ${moment(d.end)}` : moment(d.start)) : null);

/** A property's value in front matter. Relations, files and rollups aren't
 * here: they name other files. */
export function value(source: Source, c: Column, p: J): Yaml {
  const v = p[p.type];
  switch (p.type) {
    case "rich_text": return plain(v) || null;
    case "number": return typeof v === "number" ? v : null;
    case "checkbox": return Boolean(v);
    case "select":
    case "status": return v?.name ?? null;
    case "multi_select": return (v ?? []).map((o: J) => o.name);
    case "people": return [...new Set<string>((v ?? []).map(person).filter(Boolean))];
    case "created_by":
    case "last_edited_by": return person(v) || null;
    case "date":
      if (v?.end) source.ranged.add(c.id);
      if (String(v?.start ?? "").includes("T")) source.timed.add(c.id);
      return span(v);
    case "created_time":
    case "last_edited_time": return v ? moment(v) : null;
    case "url":
    case "email":
    case "phone_number": return v || null;
    case "unique_id": return v?.number == null ? null : `${v.prefix ? `${v.prefix}-` : ""}${v.number}`;
    case "place": return v?.name || v?.address || null;
    case "verification": return v?.state ?? null;
    case "formula": {
      if (!v) return null;
      const made: Yaml = v.type === "date" ? span(v.date) : v[v.type] ?? null;
      const seen = source.seen.get(c.id) ?? new Set<string>();
      if (made !== null && made !== "") seen.add(v.type === "date" && v.date?.end ? "string" : v.type);
      source.seen.set(c.id, seen);
      return made;
    }
    default: return null;
  }
}

// ------------------------------------------------------------ the file

const COLORS: Record<string, number> = { blue: 0, green: 1, yellow: 2, orange: 3, red: 4, pink: 5, purple: 6, gray: 9, default: 9, brown: 13 };

const CURRENCIES: Record<string, string> = {
  dollar: "$", australian_dollar: "A$", canadian_dollar: "CA$", singapore_dollar: "S$", euro: "€", pound: "£", yen: "¥", yuan: "¥",
  won: "₩", rupee: "₹", ruble: "₽", real: "R$", lira: "₺", franc: "CHF", hong_kong_dollar: "HK$", new_zealand_dollar: "NZ$",
  krona: "kr", norwegian_krone: "kr", danish_krone: "kr", mexican_peso: "MX$", rand: "R", new_taiwan_dollar: "NT$", zloty: "zł",
  baht: "฿", shekel: "₪", forint: "Ft", koruna: "Kč", rupiah: "Rp", philippine_peso: "₱", dirham: "AED", riyal: "SAR", ringgit: "RM",
};

const ROLLUPS: Record<string, string> = {
  show_original: "values", show_unique: "unique", count: "count_all", count_values: "count", not_empty: "count",
  unique: "count_unique", empty: "empty", percent_empty: "percent_empty", percent_not_empty: "percent_not_empty",
  checked: "checked", unchecked: "unchecked", percent_checked: "percent_checked", percent_unchecked: "percent_unchecked",
  sum: "sum", average: "average", median: "median", min: "min", max: "max", range: "range",
  earliest_date: "min", latest_date: "max", date_range: "range",
};

/** Where a data source went: how a relation names it. */
export type Placed = { path: string; source: Source };

export type Boards = { name: string; stack: string; order: string[] | null; shown: Set<string>; cover: string | null | "page" }[];

/** The boards among a database's views. */
export function boards(views: J[]): Boards {
  return views.flatMap((v) => {
    const c = v.configuration;
    if (v.type !== "board" || c?.type !== "board" || !c.group_by?.property_id) return [];
    return [{
      name: v.name || "Board",
      stack: c.group_by.property_id,
      order: c.group_by.sort?.type && c.group_by.sort.type !== "manual" ? [c.group_by.sort.type] : null,
      shown: new Set<string>((c.properties ?? []).filter((p: J) => p.visible).map((p: J) => p.property_id)),
      cover: c.cover?.type === "page_cover" ? "page" : c.cover?.property_id ?? null,
    }];
  });
}

export type Written = { text: string; notes: { kind: "formula" | "rollup" | "button" | "board"; name: string }[] };

/** The `.table` of `source`, whose rows' `base` is `link`. */
export function write(source: Source, at: {
  link: string;
  folder: string;
  people: Map<string, Set<string>>;
  covers: boolean;
  boards: Boards;
  templates: { id: string; name: string; path: string }[];
  placed(source: string): Placed | null;
  labels: { table: string; cover: string };
}): Written {
  const t = idOf(source.id);
  const notes: Written["notes"] = [];
  const lines: Record<string, unknown>[] = [
    { atomd_table: 3 },
    {
      k: "table", id: t, name: source.name, next_auto: 1, o: "a0",
      source: { notes: { in: [], where: { field: "frontmatter.base", op: "eq", value: at.link }, new_in: at.folder } },
    },
  ];
  const options = (c: Column) => {
    const own = c.schema[c.type] ?? {};
    const groups = new Map<string, string>();
    (own.groups ?? []).forEach((g: J, i: number, all: J[]) => {
      for (const id of g.option_ids ?? []) groups.set(id, i === 0 ? "todo" : i === all.length - 1 ? "done" : "doing");
    });
    return (own.options ?? []).map((o: J) => {
      const group = groups.get(o.id);
      return { id: idOf(source.id, c.id, o.id), name: o.name, color: COLORS[o.color] ?? 9, ...(group && group !== "todo" ? { group } : {}) };
    });
  };
  const made = new Set<string>();
  let n = 0;
  const field = (id: number, name: string, type: string, opts: Record<string, unknown> | null, bind: string | null) =>
    lines.push({ k: "field", id, t, o: order(n++), name, type, ...(opts && Object.keys(opts).length ? { opts } : {}), ...(bind ? { bind } : {}) });

  for (const c of source.columns) {
    const bind = c.key === null ? null : `fm.${c.key}`;
    const put = (type: string, opts: Record<string, unknown> | null = null, to = bind) => {
      field(c.field, c.name || c.type, type, opts, to);
      made.add(c.id);
    };
    switch (c.type) {
      case "title": put("text", null, "file.name"); break;
      case "url": put("url"); break;
      case "email": put("email"); break;
      case "phone_number": put("phone"); break;
      case "checkbox": put("checkbox"); break;
      case "number": {
        const format = String(c.schema.number?.format ?? "number");
        if (format === "percent") put("number", { style: "percent" });
        else if (CURRENCIES[format]) put("currency", { currency: CURRENCIES[format] });
        else put("number", format === "number_with_commas" ? { style: "thousands" } : null);
        break;
      }
      case "select": put("single_select", { options: options(c) }); break;
      case "status": put("status", { options: options(c) }); break;
      case "multi_select": put("multi_select", { options: options(c) }); break;
      case "people":
        put("person", { options: [...(at.people.get(c.id) ?? [])].map((name) => ({ id: idOf(source.id, c.id, name), name, color: 9 })) });
        break;
      case "files": put("attachment"); break;
      case "date": put(source.ranged.has(c.id) ? "text" : "date", source.ranged.has(c.id) ? null : { date: "dash", ...(source.timed.has(c.id) ? { time: true } : {}) }); break;
      case "created_time":
      case "last_edited_time": put("date", { date: "dash", time: true }); break;
      case "relation": {
        const to = at.placed(c.schema.relation?.data_source_id ?? "");
        put("link", {
          link: to ? { path: to.path, table: idOf(to.source.id), notes: true } : { notes: true },
          ...(c.schema.relation?.limit === 1 ? { single: true } : {}),
        });
        break;
      }
      case "formula": {
        if (c.formula) {
          put("formula", { formula: c.formula }, null);
          break;
        }
        const seen = source.seen.get(c.id) ?? new Set();
        const only = seen.size === 1 ? [...seen][0] : "";
        put(only === "number" ? "number" : only === "boolean" ? "checkbox" : only === "date" ? "date" : "text", only === "date" ? { date: "dash", time: true } : null);
        notes.push({ kind: "formula", name: c.name });
        break;
      }
      case "rollup": {
        const own = c.schema.rollup ?? {};
        const via = source.columns.find((x) => x.type === "relation" && (same(x.id, own.relation_property_id ?? "") || x.name === own.relation_property_name));
        const to = via && at.placed(via.schema.relation?.data_source_id ?? "");
        const target = to?.source.columns.find((x) => same(x.id, own.rollup_property_id ?? "") || x.name === own.rollup_property_name);
        const fold = ROLLUPS[own.function];
        // A rollup of a rollup, or of a button, has nothing to read there.
        if (via && target && fold && (target.type === "title" || target.key !== null || target.formula)) {
          put("lookup", { via: via.field, target: target.field, ...(fold === "values" ? {} : { rollup: fold }) }, null);
        } else notes.push({ kind: "rollup", name: c.name });
        break;
      }
      case "button": notes.push({ kind: "button", name: c.name }); break;
      default: put("text");
    }
  }
  const cover = idOf(source.id, "cover");
  if (at.covers) field(cover, at.labels.cover, "attachment", null, "fm.cover");

  let v = 0;
  const view = (id: string, name: string, kind: string, rows: Record<string, unknown>, data: Record<string, unknown>) =>
    lines.push({
      k: "view", id: idOf(source.id, "view", id), t, o: order(v++), name, kind,
      ...(Object.keys(rows).length ? { rows } : {}), ...(Object.keys(data).length ? { data } : {}),
    });
  view("grid", at.labels.table, "grid", at.covers ? { hidden: [cover] } : {}, {});
  at.boards.forEach((b, i) => {
    const stack = source.columns.find((c) => same(c.id, b.stack));
    if (!stack || !["select", "status", "people"].includes(stack.type)) {
      notes.push({ kind: "board", name: b.name });
      return;
    }
    const ids: number[] = options(stack).map((o: { id: number }) => o.id);
    if (b.order) {
      const names = new Map<number, string>(options(stack).map((o: J) => [o.id, o.name]));
      ids.sort((x, y) => names.get(x)!.localeCompare(names.get(y)!) * (b.order![0] === "descending" ? -1 : 1));
    }
    const image = b.cover === "page" ? (at.covers ? cover : null) : source.columns.find((c) => b.cover && same(c.id, b.cover) && c.type === "files")?.field ?? null;
    const hidden = source.columns.filter((c) => made.has(c.id) && c.type !== "title" && ![...b.shown].some((id) => same(id, c.id))).map((c) => c.field);
    if (at.covers) hidden.push(cover);
    view(`board ${i}`, b.name, "kanban", hidden.length ? { hidden: hidden.sort((x, y) => x - y) } : {}, {
      stack: stack.field, ...(image ? { cover: image } : {}), ...(ids.length ? { columns: [0, ...ids] } : {}),
    });
  });
  at.templates.forEach((x, i) => lines.push({ k: "template", id: idOf(x.id), t, o: order(i), name: x.name, note: x.path }));
  return { text: lines.map((l) => JSON.stringify(l)).join("\n") + "\n", notes };
}
