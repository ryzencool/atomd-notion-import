// Front matter as atomd reads it: what the import writes at a note's top.

export type Yaml = string | number | boolean | null | string[];

/** Text that YAML would read as something else, or not at all. */
const quote = (s: string) =>
  s === "" || s !== s.trim() || /^[-?:,[\]{}#&*!|>'"%@`]/.test(s) || /[:#]\s|\s#|:$|[\n\t\r\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(s)
  || /^(?:true|false|yes|no|on|off|y|n|null|~|\.nan|[-+]?\.inf)$/i.test(s) || /^[-+.]?\d/.test(s) || /^(?:---|\.\.\.|<<|=)/.test(s)
    ? JSON.stringify(s).replace(/[\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
    : s;
/** Dates go as they are, as atomd writes them. */
const scalar = (v: string | number | boolean) =>
  typeof v !== "string" ? String(v) : /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?)?$/.test(v) ? v : quote(v);

/** `entries` as front matter with its fences; one with nothing is left out. */
export function frontMatter(entries: [string, Yaml][]): string {
  const lines: string[] = [];
  for (const [key, value] of entries) {
    if (value === null || value === "" || (Array.isArray(value) && !value.length)) continue;
    if (Array.isArray(value)) lines.push(`${quote(key)}:`, ...value.map((v) => `  - ${scalar(v)}`));
    else lines.push(`${quote(key)}: ${scalar(value)}`);
  }
  return lines.length ? `---\n${lines.join("\n")}\n---\n` : "";
}
