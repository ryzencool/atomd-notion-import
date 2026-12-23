// A Notion formula as one of atomd's, or null when atomd would answer
// something else: the values Notion computed are kept then.

export type Kind = "text" | "number" | "bool" | "date";
/** A field a formula may read: its id in the table, and what it holds. */
export type Ref = { id: number; kind: Kind };
/** The field `key` names: a property's name (`byId` false) or its id. */
export type Resolve = (key: string, byId: boolean) => Ref | null;

/** A piece of atomd's formula, what it gives, and its text if it is a literal. */
type Piece = { src: string; kind: Kind; text?: string };
type Token = { t: "num" | "str" | "word" | "op" | "field"; v: string };

class No extends Error {}
function no(): never {
  throw new No();
}

function lex(src: string): Token[] {
  const out: Token[] = [];
  const re = /\s+|\/\*[\s\S]*?\*\/|\{\{notion:block_property:([^:}]+)[^}]*\}\}|(\d+(?:\.\d+)?|\.\d+)|"((?:[^"\\]|\\[\s\S])*)"|'((?:[^'\\]|\\[\s\S])*)'|([A-Za-z_][A-Za-z0-9_]*)|(==|!=|>=|<=|&&|\|\||[-+*/%^(),.?:!<>])/y;
  while (re.lastIndex < src.length) {
    const m = re.exec(src) ?? no();
    const str = m[3] ?? m[4];
    if (m[1] !== undefined) out.push({ t: "field", v: m[1] });
    else if (m[2] !== undefined) out.push({ t: "num", v: m[2] });
    else if (str !== undefined) {
      out.push({ t: "str", v: str.replace(/\\([\s\S])/g, (all, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : /["'\\]/.test(c) ? c : all)) });
    } else if (m[5] !== undefined) out.push({ t: "word", v: m[5] });
    else if (m[6] !== undefined) out.push({ t: "op", v: m[6] });
  }
  return out;
}

const text = (v: string): Piece => ({
  src: `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\t/g, "\\t")}"`, kind: "text", text: v,
});
const number = (src: string): Piece => ({ src, kind: "number" });
const bool = (src: string): Piece => ({ src, kind: "bool" });
const date = (src: string): Piece => ({ src, kind: "date" });
const want = (p: Piece | undefined, kind: Kind): string => (p && p.kind === kind ? p.src : no());
/** A condition: Notion takes only what is true or false. */
const cond = (p: Piece | undefined) => want(p, "bool");

/** A value as Notion writes it in text. */
const shown = (p: Piece): string => {
  if (p.kind === "bool") return `IF(${p.src}, "true", "false")`;
  if (p.kind === "date") return no();
  return p.src;
};

/** What either of two values gives; an empty text goes with anything. */
const either = (list: Piece[]): Kind => {
  const kinds = new Set(list.filter((p) => p.text !== "").map((p) => p.kind));
  return kinds.size === 0 ? "text" : kinds.size === 1 ? [...kinds][0] : no();
};

const UNITS: Record<string, [string, number]> = {
  years: ["years", 1], quarters: ["months", 3], months: ["months", 1], weeks: ["weeks", 1],
  days: ["days", 1], hours: ["hours", 1], minutes: ["minutes", 1],
};
/** How many of each fit in a day. */
const PER_DAY: Record<string, string> = { weeks: "/ 7", days: "* 1", hours: "* 24", minutes: "* 1440", seconds: "* 86400" };

/** A regular expression both read alike, or no. */
const pattern = (p: Piece | undefined): string => {
  if (p?.text === undefined || /\(\?[=!<]|\\[1-9]/.test(p.text)) return no();
  return p.text;
};
const isPlain = (re: string) => !/[\\^$.*+?()[\]{}|]/.test(re);

function compare(op: string, a: Piece, b: Piece): Piece {
  const same = a.kind === b.kind;
  if (op === "==" || op === "!=") {
    // An empty text on one side asks whether there is anything.
    if (!same && a.text !== "" && b.text !== "") return no();
    const src = !same
      ? `ISBLANK(${a.text === "" ? b.src : a.src})`
      // `=` takes no notice of case; Notion does.
      : a.kind === "text" ? `EXACT(${a.src}, ${b.src})` : `(${a.src} = ${b.src})`;
    return bool(op === "==" ? src : `NOT(${src})`);
  }
  if (!same || a.kind === "text") return no();
  return bool(`(${a.src} ${op} ${b.src})`);
}

function plus(a: Piece, b: Piece): Piece {
  if (a.kind === "number" && b.kind === "number") return number(`(${a.src} + ${b.src})`);
  if (a.kind !== "text" && b.kind !== "text") return no();
  return { src: `(${shown(a)} & ${shown(b)})`, kind: "text" };
}

const math = (op: string) => (a?: Piece, b?: Piece) => number(`(${want(a, "number")} ${op} ${want(b, "number")})`);
const rest = (a?: Piece, b?: Piece) => {
  const [x, y] = [want(a, "number"), want(b, "number")];
  // Notion's remainder has the sign of what is divided, atomd's of the divisor.
  return number(`(${x} - ${y} * TRUNC(${x} / ${y}))`);
};
const one = (name: string, from: Kind, to: Kind) => (a: Piece[]): Piece => (a.length === 1 ? { src: `${name}(${want(a[0], from)})`, kind: to } : no());
/** One of a date: nothing for no date, as Notion has it, where atomd's is an error. */
const ofDate = (name: string) => (a: Piece[]): Piece => number(blank(one(name, "date", "number")(a).src));
const blank = (src: string) => `IFERROR(${src})`;
const many = (name: string) => (a: Piece[]): Piece => (a.length ? number(`${name}(${a.map((p) => want(p, "number")).join(", ")})`) : no());

function shift(sign: string) {
  return ([d, n, unit]: Piece[]): Piece => {
    const [name, times] = UNITS[unit?.text ?? ""] ?? no();
    return date(blank(`DATEADD(${want(d, "date")}, ${sign}${want(n, "number")}${times > 1 ? ` * ${times}` : ""}, "${name}")`));
  };
}

const CALLS: Record<string, (a: Piece[]) => Piece> = {
  if: ([c, a, b]) => {
    if (!a) no();
    const other = b ?? text("");
    return { src: `IF(${cond(c)}, ${a.src}, ${other.src})`, kind: either([a, other]) };
  },
  ifs: (a) => {
    if (a.length < 2) no();
    const last = a.length % 2 ? a[a.length - 1] : text("");
    const values = a.filter((_, i) => i % 2 === 1);
    let src = last.src;
    for (let i = a.length - (a.length % 2 ? 3 : 2); i >= 0; i -= 2) src = `IF(${cond(a[i])}, ${a[i + 1].src}, ${src})`;
    return { src, kind: either([...values, last]) };
  },
  and: (a) => bool(`AND(${a.map(cond).join(", ")})`),
  or: (a) => bool(`OR(${a.map(cond).join(", ")})`),
  not: ([a]) => bool(`NOT(${cond(a)})`),
  empty: ([a]) => {
    if (!a) no();
    if (a.kind === "bool") return bool(`NOT(${a.src})`);
    return bool(a.kind === "number" ? `(${a.src} = 0)` : `ISBLANK(${a.src})`);
  },
  equal: ([a, b]) => (a && b ? compare("==", a, b) : no()),
  unequal: ([a, b]) => (a && b ? compare("!=", a, b) : no()),
  larger: ([a, b]) => (a && b ? compare(">", a, b) : no()),
  largerEq: ([a, b]) => (a && b ? compare(">=", a, b) : no()),
  smaller: ([a, b]) => (a && b ? compare("<", a, b) : no()),
  smallerEq: ([a, b]) => (a && b ? compare("<=", a, b) : no()),
  add: ([a, b]) => (a && b ? plus(a, b) : no()),
  subtract: ([a, b]) => math("-")(a, b),
  multiply: ([a, b]) => math("*")(a, b),
  divide: ([a, b]) => math("/")(a, b),
  mod: ([a, b]) => rest(a, b),
  pow: ([a, b]) => number(`POWER(${want(a, "number")}, ${want(b, "number")})`),
  unaryMinus: ([a]) => number(`(-${want(a, "number")})`),
  abs: one("ABS", "number", "number"),
  ceil: one("CEILING", "number", "number"),
  floor: one("INT", "number", "number"),
  sqrt: one("SQRT", "number", "number"),
  exp: one("EXP", "number", "number"),
  ln: one("LN", "number", "number"),
  log10: one("LOG10", "number", "number"),
  log2: ([a]) => number(`LOG(${want(a, "number")}, 2)`),
  sign: one("SIGN", "number", "number"),
  round: ([a, n]) => number(`ROUND(${want(a, "number")}${n ? `, ${want(n, "number")}` : ""})`),
  pi: () => number("PI()"),
  e: () => number("EXP(1)"),
  min: many("MIN"),
  max: many("MAX"),
  sum: many("SUM"),
  mean: many("AVERAGE"),
  median: many("MEDIAN"),
  toNumber: ([a]) => {
    if (!a || a.kind === "date") no();
    if (a.kind === "number") return a;
    return number(a.kind === "bool" ? `IF(${a.src}, 1, 0)` : `IFERROR(VALUE(${a.src}))`);
  },
  format: ([a]) => (a ? (a.kind === "text" ? a : { src: `(${shown(a)} & "")`, kind: "text" }) : no()),
  length: one("LEN", "text", "number"),
  lower: one("LOWER", "text", "text"),
  upper: one("UPPER", "text", "text"),
  // atomd's TRIM makes one space of several inside too.
  trim: ([a]) => ({ src: `REGEXREPLACE(${want(a, "text")}, "^\\\\s+|\\\\s+$", "")`, kind: "text" }),
  repeat: ([a, n]) => ({ src: `REPT(${want(a, "text")}, ${want(n, "number")})`, kind: "text" }),
  contains: ([a, b]) => bool(`CONTAINS(${want(a, "text")}, ${want(b, "text")})`),
  substring: ([a, from, to]) => {
    const [s, x] = [want(a, "text"), want(from, "number")];
    return { src: `MID(${s}, MAX(${x}, 0) + 1, ${to ? `MAX(${want(to, "number")} - MAX(${x}, 0), 0)` : `LEN(${s})`})`, kind: "text" };
  },
  test: ([a, re]) => bool(`REGEXMATCH(${want(a, "text")}, ${text(pattern(re)).src})`),
  replace: ([a, re, by]) => {
    const p = pattern(re);
    return isPlain(p) ? { src: `SUBSTITUTE(${want(a, "text")}, ${text(p).src}, ${want(by, "text")}, 1)`, kind: "text" } : no();
  },
  replaceAll: ([a, re, by]) => {
    const p = pattern(re);
    if (isPlain(p)) return { src: `SUBSTITUTE(${want(a, "text")}, ${text(p).src}, ${want(by, "text")})`, kind: "text" };
    if (by?.text === undefined || by.text.includes("$")) return no();
    return { src: `REGEXREPLACE(${want(a, "text")}, ${text(p).src}, ${by.src})`, kind: "text" };
  },
  // Colours and weights, which a cell has none of.
  style: ([a]) => a ?? no(),
  unstyle: ([a]) => a ?? no(),
  now: () => date("NOW()"),
  today: () => date("TODAY()"),
  year: ofDate("YEAR"),
  month: ofDate("MONTH"),
  date: ofDate("DAY"),
  hour: ofDate("HOUR"),
  minute: ofDate("MINUTE"),
  day: ([a]) => number(blank(`WEEKDAY(${want(a, "date")}, 2)`)),
  // A field with an end anywhere is text here, so these have a start only.
  dateStart: ([a]) => date(want(a, "date")),
  dateEnd: ([a]) => date(want(a, "date")),
  dateAdd: shift(""),
  dateSubtract: shift("-"),
  dateBetween: ([a, b, unit]) => {
    const [x, y, u] = [want(a, "date"), want(b, "date"), unit?.text ?? ""];
    if (PER_DAY[u]) return number(blank(`TRUNC((${x} - ${y}) ${PER_DAY[u]})`));
    const [name, by] = ({ years: ["Y", 1], quarters: ["M", 3], months: ["M", 1] } as Record<string, [string, number]>)[u] ?? no();
    const whole = `IF(${x} >= ${y}, DATEDIF(${y}, ${x}, "${name}"), -DATEDIF(${x}, ${y}, "${name}"))`;
    return number(blank(by > 1 ? `TRUNC(${whole} / ${by})` : whole));
  },
  formatDate: ([a, format]) => {
    if (!/^(?!.*(?:MMM|DDD|YYYYY))(?:YYYY|MM?|DD?|HH:mm(?::ss)?|[-/. ,年月日])+$/.test(format?.text ?? "")) no();
    return { src: blank(`TEXT(${want(a, "date")}, ${format.src})`), kind: "text" };
  },
  parseDate: ([a]) => date(`DATEVALUE(${want(a, "text")})`),
};

const LEVELS = [["||", "or"], ["&&", "and"], ["==", "!="], [">", ">=", "<", "<="], ["+", "-"], ["*", "/", "%"]];

class Parser {
  private i = 0;
  private names = new Map<string, Piece>();
  constructor(private readonly tokens: Token[], private readonly resolve: Resolve) {}

  all(): Piece {
    const out = this.expr();
    return this.i === this.tokens.length ? out : no();
  }
  private at(v: string) {
    const t = this.tokens[this.i];
    return (t?.t === "op" || t?.t === "word") && t.v === v;
  }
  private eat(v: string) {
    if (!this.at(v)) return false;
    this.i++;
    return true;
  }
  private need(v: string) {
    if (!this.eat(v)) no();
  }
  private expr(): Piece {
    const c = this.binary(0);
    if (!this.eat("?")) return c;
    const a = this.expr();
    this.need(":");
    return CALLS.if([c, a, this.expr()]);
  }
  private binary(level: number): Piece {
    if (level === LEVELS.length) return this.unary();
    let left = this.binary(level + 1);
    for (;;) {
      const op = LEVELS[level].find((o) => this.at(o));
      if (!op) return left;
      this.i++;
      const right = this.binary(level + 1);
      if (level === 0) left = CALLS.or([left, right]);
      else if (level === 1) left = CALLS.and([left, right]);
      else if (level < 4) left = compare(op, left, right);
      else if (op === "+") left = plus(left, right);
      else if (op === "%") left = rest(left, right);
      else left = math(op)(left, right);
    }
  }
  private unary(): Piece {
    if (this.eat("!") || this.eat("not")) return CALLS.not([this.unary()]);
    if (this.eat("-")) return CALLS.unaryMinus([this.unary()]);
    if (this.eat("+")) return this.unary();
    const base = this.postfix();
    return this.eat("^") ? CALLS.pow([base, this.unary()]) : base;
  }
  private postfix(): Piece {
    let out = this.primary();
    while (this.eat(".")) {
      const name = this.tokens[this.i++];
      if (name?.t !== "word") no();
      out = this.call(name.v, [out, ...(this.eat("(") ? this.args() : [])]);
    }
    return out;
  }
  private args(): Piece[] {
    const out: Piece[] = [];
    if (this.eat(")")) return out;
    do {
      if (this.at(")")) break;
      out.push(this.expr());
    } while (this.eat(","));
    this.need(")");
    return out;
  }
  private call(name: string, args: Piece[]): Piece {
    return Object.hasOwn(CALLS, name) ? CALLS[name](args) : no();
  }
  private field(key: string, byId: boolean): Piece {
    const f = this.resolve(key, byId) ?? no();
    return { src: `{#${f.id}}`, kind: f.kind };
  }
  /** `let(x, 1, x + 1)`, `lets(x, 1, y, 2, x + y)`: the names put in place. */
  private let(): Piece {
    const before = new Map(this.names);
    for (;;) {
      const [name, comma] = [this.tokens[this.i], this.tokens[this.i + 1]];
      if (name?.t !== "word" || comma?.v !== ",") break;
      this.i += 2;
      const value = this.expr();
      this.names.set(name.v, value);
      this.need(",");
    }
    const out = this.expr();
    this.eat(",");
    this.need(")");
    this.names = before;
    return out;
  }
  private primary(): Piece {
    const t = this.tokens[this.i++] ?? no();
    if (t.t === "num") return number(t.v);
    if (t.t === "str") return text(t.v);
    if (t.t === "field") return this.field(t.v, true);
    if (t.t === "op") {
      if (t.v !== "(") no();
      const out = this.expr();
      this.need(")");
      return { ...out, src: `(${out.src})` };
    }
    if (t.v === "true" || t.v === "false") return bool(`${t.v.toUpperCase()}()`);
    const bound = this.names.get(t.v);
    if (bound && !this.at("(")) return bound;
    if (!this.eat("(")) return no();
    if (t.v === "prop") {
      const name = this.tokens[this.i++];
      this.need(")");
      return name?.t === "str" ? this.field(name.v, false) : no();
    }
    if (t.v === "let" || t.v === "lets") return this.let();
    return this.call(t.v, this.args());
  }
}

/** `src` as an atomd formula and what it gives; null when it has something
 * atomd has not, or would answer otherwise. */
export function translate(src: string, resolve: Resolve): { formula: string; kind: Kind } | null {
  try {
    const out = new Parser(lex(src), resolve).all();
    // Names put in place several times over can grow without end.
    return out.src.length > 4000 ? null : { formula: out.src, kind: out.kind };
  } catch (e) {
    if (e instanceof No || e instanceof RangeError) return null;
    throw e;
  }
}
