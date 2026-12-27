import * as EssentialsPlugin from "@tweakpane/plugin-essentials";
import { Pane, type FolderApi } from "tweakpane";
import type { SplatRenderer } from "@sparkjsdev/radix";
import { ASSETS } from "./catalog.js";
import type { PageState } from "./main.js";
import { TINTS } from "./tint.js";

export interface Monitors {
  tree: string;
  cut: string;
  time: string;
  age: string;
  frame: string;
}

export const formatCount = (n: number) =>
  n >= 1e6
    ? `${(n / 1e6).toFixed(2)}M`
    : n >= 1e3
      ? `${(n / 1e3).toFixed(0)}k`
      : n.toFixed(0);

const segmented = (
  label: string,
  titles: readonly string[],
  values = titles,
) => ({
  label,
  view: "radiogrid",
  groupName: label,
  size: [titles.length, 1],
  cells: (x: number) => ({ title: titles[x], value: values[x] }),
});

export function makePanel({
  state,
  webgpu,
  splats,
  actions,
}: {
  state: PageState;
  webgpu: boolean;
  splats: SplatRenderer;
  actions: {
    openAsset(name: string): void;
    pickFile(): void;
    turn(): void;
    resetView(): void;
    rebuild(): void;
  };
}) {
  const pane = new Pane({ title: "LoD in blocks (experimental)" });
  pane.registerPlugin(EssentialsPlugin);
  const slider = (
    folder: FolderApi | Pane,
    target: object,
    key: string,
    label: string,
    [min, max, step]: [number, number, number],
  ) =>
    folder.addBinding(target as never, key as never, { label, min, max, step });

  pane.addBinding(
    state,
    "cutter",
    segmented("cut by (B)", ["blocks", "LodCut"], ["blocks", "nodes"]),
  );
  const file = {
    asset: Object.keys(ASSETS).find((name) => name === state.asset) ?? "",
  };
  pane
    .addBinding(file, "asset", {
      label: "scene",
      options: {
        "...": "",
        ...Object.fromEntries(
          Object.entries(ASSETS).map(([name, { label }]) => [label, name]),
        ),
      },
    })
    .on("change", ({ value }) => value && actions.openAsset(value));
  pane.addButton({ title: "Open a file..." }).on("click", actions.pickFile);

  const monitors = pane.addFolder({
    title: `Latest cut  ·  ${webgpu ? "WebGPU" : "WebGL2"}`,
  });
  const fps = monitors.addBlade({
    view: "fpsgraph",
    label: "fps",
    rows: 2,
    min: 0,
    max: 144,
  }) as unknown as { begin(): void; end(): void };
  const shown: Monitors = { tree: "", cut: "", time: "", age: "", frame: "" };
  const lines = { readonly: true, multiline: true, rows: 2 } as const;
  monitors.addBinding(shown, "tree", lines);
  monitors.addBinding(shown, "cut", lines);
  monitors.addBinding(shown, "time", lines);
  monitors.addBinding(shown, "age", { readonly: true, label: "oldest cut" });
  monitors.addBinding(shown, "frame", {
    readonly: true,
    label: "longest frame",
  });

  const motion = pane.addFolder({ title: "Motion" });
  motion
    .addButton({ title: "Turn around at once (R)" })
    .on("click", actions.turn);
  motion.addBinding(state, "spin", { label: "keep turning (V)" });
  slider(motion, state, "spinSpeed", "degrees a second", [10, 720, 10]);
  motion.addBinding(state, "frozen", { label: "freeze cuts (Space)" });
  motion.addButton({ title: "Start view" }).on("click", actions.resetView);

  const lod = pane.addFolder({ title: "Level of detail" });
  lod.addBinding(state, "budget", {
    label: "budget (splats)",
    min: 100_000,
    max: 10_000_000,
    step: 50_000,
    format: formatCount,
  });
  slider(lod, state, "minPixels", "min pixels", [0.25, 16, 0.25]);
  slider(lod, state.foveation, "coneFov0", "full detail (deg)", [0, 360, 1]);
  slider(lod, state.foveation, "coneFov", "falls until (deg)", [0, 360, 1]);
  slider(
    lod,
    state.foveation,
    "coneFoveate",
    "detail outside",
    [0.02, 1, 0.01],
  );
  lod.addBinding(state, "tint", segmented("tint (T)", TINTS));

  const blocks = pane.addFolder({ title: "Blocks", expanded: false });
  blocks.addBinding(state, "blockSize", {
    label: "most splats",
    options: {
      512: 512,
      1024: 1024,
      2048: 2048,
      4096: 4096,
      8192: 8192,
      16384: 16384,
    },
  });
  slider(blocks, state, "ratio", "size ratio", [1.1, 4, 0.05]);
  blocks.addButton({ title: "Build them again" }).on("click", actions.rebuild);

  const render = pane.addFolder({ title: "Renderer", expanded: false });
  render.addBinding(state, "devicePixels", { label: "device pixels" });
  if (webgpu) {
    render.addBinding(splats, "sortMode", segmented("sort", ["gpu", "cpu"]));
  }

  return {
    frameBegin: () => fps.begin(),
    frameEnd: () => fps.end(),
    refresh: () => pane.refresh(),
    monitor: (values: Monitors) => Object.assign(shown, values),
  };
}
