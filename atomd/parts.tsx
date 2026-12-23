/** @jsxImportSource nsh */
// A plugin's components part (`manifest.json` `components`): its code that
// runs in atomd's own engine, where atomd places its components (a block in
// a Markdown file or a table's view). Its entry's default export is
// `components({ components, hooks })` from `./components` (generated with
// the plugin's id). A component is an NSH function component: it draws
// with `nsh` and `atomd/panel`, and calls atomd with every helper of
// `atomd` (`queryTasks`, `rowsOf`, `setTask`…), as a panel does.
// `atomd plugin sync` rewrites this file.
import { cleanup, signal } from "nsh";
import type { JSX } from "nsh/jsx-runtime";

import type { TableRow } from "./api";
import { bindHost, inPart, type Host } from "./host";
import type { Reload } from "./ui";

/** A block's props (`contributes.blocks` with `component`): what
 * `blockInstance()` gives a panel's block, as props. */
export type BlockProps<I = Record<string, unknown>, S = Record<string, unknown>> = {
  key: string;
  /** The block's id in `contributes.blocks`. */
  block: string;
  /** Where it is placed: in a Markdown file, or as a table's view. */
  surface: "markdown" | "table";
  /** The Markdown file or table it is in (vault path). */
  path: string;
  /** Its bindings, resolved (`inputs` in its declaration). */
  inputs: I;
  /** Its state as last saved, or null. */
  state: S | null;
  /** In a Markdown file: the fenced block's body. */
  source?: string;
  /** The row selected in the table showing it; null when none. */
  selected: () => TableRow | null;
  /** When a table its inputs bind changed: `resource(…, { reloadOn: [props.changed] })`. */
  changed: Reload;
  /** Keeps `state` where it is placed (16 KB at most). */
  save(state: S): Promise<null>;
  /** The vault it is placed in. */
  vault: string;
};

/** What a components part exports by name. */
export type Table = {
  components?: Record<string, (props: any) => JSX.Element>;
  hooks?: Record<string, (...args: any[]) => unknown>;
};

/** The `api` atomd's root gives each components part. */
type Root = {
  register(plugin: string, api: string, table: {
    components: Record<string, (kind: string, props: Record<string, unknown>) => JSX.Element>;
    hooks: Record<string, (...args: any[]) => unknown>;
  }): Promise<Host>;
};

/** `components()` of plugin `plugin`, built for plugin API `api`
 * (`./components` makes it with the plugin's). */
export function componentsOf(plugin: string, api: string) {
  return (table: Table) => async function activate(root: Root) {
    const drawn: Record<string, (kind: string, props: Record<string, unknown>) => JSX.Element> = {};
    for (const [name, Component] of Object.entries(table.components ?? {})) {
      drawn[name] = (kind, props) => {
        // Once per place: a spread of a call would be made again at each read.
        const given = placed(kind, props);
        return <Component {...given} />;
      };
    }
    bindHost(await root.register(plugin, api, { components: drawn, hooks: table.hooks ?? {} }));
  };
}

// Loaded, this code is a components part's: its host is the root's.
inPart();

/** A place's props as its kind gives them to the component. */
function placed(kind: string, props: Record<string, unknown>): Record<string, unknown> {
  if (kind !== "block") return props;
  const host = props.host as Host;
  const key = props.key as string;
  const selected = signal((props.selected ?? null) as TableRow | null);
  cleanup(host.on<{ key: string; selected: TableRow | null }>("atomd.block.selected", (e) => {
    if (e.key === key) selected.set(e.selected);
  }));
  return {
    ...props,
    selected: () => selected(),
    changed: { on: "block", when: (data: { key?: string }) => data?.key === key },
    save: (state: unknown) => host.call<null>("atomd.block.setState", { key, state }),
  };
}
