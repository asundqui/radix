// A comparison of two ways to cut a LoD tree for the camera, switched live on
// the same tree under the same budget: in blocks built in advance, on this
// thread in every frame (LodBlockSelector, experimental), and node by node on a
// worker (LodSelector). Files are loaded whole. docs/spark-lod-details.md has
// how the blocks work
//   ?asset=         sutro (default) | another name in catalog.ts
//   ?url=           any splat file; one without a LoD tree gets one built in the page
//   ?cut=nodes      starts with the worker's cuts (default blocks)
//   ?budget=        the most splats a cut draws (default Spark's for the device, 2500000 on desktop)
//   ?minPixels=     the size on screen below which a node is not refined (default 1)
//   ?foveate=       the detail outside the foveation's cones (default 0.4; 1 turns it off)
//   ?blockSize=     the most splats a block adds (default 4096)
//   ?ratio=         how much smaller a block leaves its largest splat (default 1.5)
//   ?tint=          blocks | size | off (default)
//   ?spin=          turns the camera by so many degrees a second (default off)
//   ?sh=1           loads spherical harmonics too, with 2 to 4 times the memory
//   ?sort=cpu       the worker sort on WebGPU too (default gpu on WebGPU)
//   ?gpu=           webgpu | webgpu-gl (default WebGPU when available)
//   ?flip=0         opened files as stored (default a half turn about x)
//   ?dpr=1          the device's pixel ratio (default 1)
//   radixLodBlocks  ready, error, stats(), check(), and the page's objects and actions
//   keys            B the other way to cut; R turns around at once; V keeps turning; Space freezes the cuts; T the next tint
import * as THREE from "three";
import {
  ArrayData,
  CameraControls,
  GpuArrays,
  Sh,
  SplatCollection,
  SplatRenderer,
  Splats,
  createRenderer,
  getGpuCaps,
  type AnySplatObject,
} from "@sparkjsdev/radix";
import {
  LodBlockSelector,
  LodBlocks,
  LodSelector,
  buildLod,
  buildLodBlocks,
  loadLodSplats,
  type LodBlockTree,
  type LodNodesData,
  type LodTreeHandle,
} from "@sparkjsdev/radix/addons/spark-lod";
import { ASSETS, assetRotation, creditHtml, type Asset } from "./catalog.js";
import { formatCount, makePanel } from "./panel.js";
import { TINTS, bindBlocks, setTint, tintModifier, type Tint } from "./tint.js";

const params = new URLSearchParams(location.search);
const element = (id: string) => document.getElementById(id)!;
const picker = element("picker") as HTMLInputElement;

const gpu = params.get("gpu");
const renderer = await createRenderer({
  backend: gpu === "webgpu" || gpu === "webgpu-gl" ? gpu : "auto",
});
const webgpu = getGpuCaps(renderer).backend === "webgpu";
document.body.prepend(renderer.domElement);

const spin = Number(params.get("spin")) || 0;
export const state = {
  asset: params.get("asset") ?? (params.has("url") ? "" : "sutro"),
  cutter: (params.get("cut") === "nodes" ? "nodes" : "blocks") as
    | "blocks"
    | "nodes",
  budget: Number(params.get("budget")) || LodSelector.deviceBudget(),
  minPixels: Number(params.get("minPixels")) || 1,
  foveation: {
    coneFov0: 90,
    coneFov: 120,
    coneFoveate: Number(params.get("foveate")) || 0.4,
  },
  blockSize: Number(params.get("blockSize")) || 4096,
  ratio: Number(params.get("ratio")) || 1.5,
  tint: (TINTS.find((tint) => tint === params.get("tint")) ?? "off") as Tint,
  spin: spin !== 0,
  spinSpeed: spin || 180,
  frozen: false,
  devicePixels: params.get("dpr") === "1",
};
export type PageState = typeof state;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(60, 1, 0.01, 1000);
const controls = new CameraControls({
  canvas: renderer.domElement,
  object: camera,
  settings: { mode: "fly" },
});
const SKY = new THREE.Color("#8fb4d8");
const BLACK = new THREE.Color(0);

const VIEW = "main";
const splats = new SplatRenderer({
  renderer,
  sortMode: webgpu && params.get("sort") !== "cpu" ? "gpu" : "cpu",
  viewKey: () => VIEW,
});
scene.add(splats);
const model = new THREE.Object3D();
scene.add(model);

// Both selectors draw from one upload of the splats
const blockSelector = new LodBlockSelector({ renderer });
const nodeSelector = new LodSelector({
  renderer,
  onError: (error) => fail(error),
});

interface Session {
  name: string;
  nodes: LodNodesData;
  splats: GpuArrays;
  blockOf: GpuArrays;
  blockTree: LodBlockTree;
  nodeTree: LodTreeHandle;
  buildMs: number;
}
let session: Session | undefined;

const handle: { ready: boolean; error?: string } = { ready: false };
const messages = { task: "", error: "" };
function fail(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  handle.error = messages.error = text;
}

// The camera that a collection's cut was made for, and when
const madeFor = new WeakMap<
  SplatCollection,
  { matrix: THREE.Matrix4; at: number }
>();
// The camera that cuts are made for while they are frozen
let frozen: THREE.PerspectiveCamera | undefined;
let objects: readonly AnySplatObject[] = [];
// The cut on screen is by the other way, or of a file that is gone
let stale = true;
let asked = false;

function show(
  cutter: PageState["cutter"],
  next: readonly (AnySplatObject | undefined)[],
) {
  splats.collection = new SplatCollection(next);
  shownBy = cutter;
  stale = false;
  handle.ready = true;
}
let shownBy: PageState["cutter"] | undefined;

const TINTED = [tintModifier];

// With the CPU sort a collection is drawn once its order lands, so another cut
// before that would never be seen
function waitsForSort() {
  return (
    splats.sortMode === "cpu" &&
    splats.collection.count > 0 &&
    splats.views.get(VIEW)?.order?.collection !== splats.collection
  );
}

function cut() {
  const cutting = session;
  if (!cutting) {
    return;
  }
  if (!state.frozen) {
    frozen = undefined;
  } else {
    frozen ??= camera.clone();
  }
  const eye = frozen ?? camera;
  eye.updateMatrixWorld();
  const { matrixWorld } = model;
  const modifiers = state.tint === "off" ? undefined : TINTED;
  const { budget, minPixels, foveation } = state;
  const options = { budget, minPixels, foveation };
  stale ||= shownBy !== state.cutter;

  if (state.cutter === "blocks") {
    if (!stale && waitsForSort()) {
      return;
    }
    const next = blockSelector.select(
      eye,
      [{ tree: cutting.blockTree, matrixWorld, modifiers }],
      options,
    );
    // The same array while nothing changed
    if (stale || next !== objects) {
      objects = next;
      show("blocks", next);
    }
    madeFor.set(splats.collection, {
      matrix: eye.matrixWorld.clone(),
      at: performance.now(),
    });
    return;
  }

  const instances = [{ tree: cutting.nodeTree, matrixWorld, modifiers }];
  if (
    asked ||
    !(
      stale ||
      nodeSelector.isDirty(eye, instances, { ...options, shownBy: splats })
    )
  ) {
    return;
  }
  asked = true;
  const at = performance.now();
  const from = eye.matrixWorld.clone();
  nodeSelector
    .traverse(eye, instances, { ...options, queue: true })
    .then((made) => {
      if (session !== cutting || state.cutter !== "nodes") {
        made?.forEach((object) => object?.release?.());
        return;
      }
      if (made && !nodeSelector.error) {
        show("nodes", made);
        madeFor.set(splats.collection, { matrix: from, at });
      }
    })
    .catch(fail)
    .finally(() => (asked = false));
}

function close() {
  const closing = session;
  session = undefined;
  splats.collection = SplatCollection.EMPTY;
  objects = [];
  stale = true;
  if (closing) {
    closing.blockTree.remove();
    closing.nodeTree.remove();
    closing.blockOf.dispose();
    closing.splats.dispose();
  }
}

// The two trees of a file, on splats that are on the GPU
async function addTrees(
  name: string,
  nodes: LodNodesData,
  arrays: GpuArrays,
  signal?: AbortSignal,
): Promise<Session> {
  const { blockSize, ratio } = state;
  const start = performance.now();
  const blocks = await buildLodBlocks(nodes, { blockSize, ratio, signal });
  const buildMs = performance.now() - start;
  return {
    name,
    nodes,
    splats: arrays,
    blockOf: bindBlocks(
      renderer,
      blocks,
      new ArrayData({ count: nodes.count }),
    ),
    blockTree: blockSelector.addTree({ splats: arrays, blocks }),
    // Its nodes go to the worker by transfer
    nodeTree: nodeSelector.addTree({ splats: arrays, lodNodes: nodes.clone() }),
    buildMs,
  };
}

let opening: AbortController | undefined;
async function open(name: string, input: string | File, asset?: Asset) {
  opening?.abort();
  const { signal } = (opening = new AbortController());
  const progress = (label: string) => (fraction: number) =>
    (messages.task = `${label} ${Math.round(100 * fraction)}%`);
  messages.error = "";
  handle.error = undefined;
  messages.task = `Loading ${name}`;
  let arrays: GpuArrays | undefined;
  try {
    const loaded = await loadLodSplats(input, {
      name,
      tree: "optional",
      sh: params.get("sh") === "1" ? "ext" : false,
      onProgress: progress(`Loading ${name}`),
      signal,
    });
    const { splats: table, lodNodes: nodes } = loaded.lodNodes
      ? { splats: loaded.splats as ArrayData, lodNodes: loaded.lodNodes }
      : await buildLod(loaded.splats, {
          transfer: true,
          onProgress: progress("Building a tree"),
          signal,
        });
    messages.task = "Building blocks";
    const sh = Sh.find(table.bundles);
    // The file on screen goes first, so that two are never on the GPU
    close();
    arrays = GpuArrays.fromData(renderer, table, {
      bundles: [Splats.get(table).name, ...(sh ? [sh.name] : [])],
    });
    const next = await addTrees(name, nodes, arrays, signal);
    session = next;
    arrays = undefined;
    messages.task = "";
    place(asset);
    resetView();
    element("credit").innerHTML = asset?.credit ? creditHtml(asset.credit) : "";
  } catch (error) {
    arrays?.dispose();
    // An open that another took the place of has nothing to report
    if (!signal.aborted) {
      messages.task = "";
      fail(error);
    }
  }
}

function openAsset(name: string) {
  const asset = ASSETS[name];
  if (asset) {
    state.asset = name;
    void open(asset.label, asset.url, asset);
  }
}

let rebuilding = false;
async function rebuild() {
  const old = session;
  if (!old || rebuilding) {
    return;
  }
  rebuilding = true;
  messages.task = "Building blocks";
  try {
    const next = await addTrees(old.name, old.nodes, old.splats);
    if (session !== old) {
      next.blockTree.remove();
      next.nodeTree.remove();
      next.blockOf.dispose();
      return;
    }
    session = next;
    stale = true;
    old.blockTree.remove();
    old.nodeTree.remove();
    old.blockOf.dispose();
  } catch (error) {
    fail(error);
  } finally {
    rebuilding = false;
    messages.task = "";
  }
}

let start: Asset["view"] | undefined;
function place(asset?: Asset) {
  model.position.set(...(asset?.position ?? [0, 0, 0]));
  model.quaternion.copy(
    assetRotation(asset ?? { upright: params.get("flip") === "0" }),
  );
  model.updateMatrixWorld();
  splats.objectParams.blurAmount = asset?.preBlur ? 0 : 0.3;
  splats.objectParams.preBlurAmount = asset?.preBlur ? 0.3 : 0;
  scene.background = asset?.sky ? SKY : BLACK;
  start = asset?.view;
}

// A file from elsewhere is entered from outside the box of block 1, which refines the root
function resetView() {
  let view = start;
  const boxes = session?.blockTree.blocks.boxes;
  if (!view && boxes && boxes.length > 6) {
    const box = new THREE.Box3(
      new THREE.Vector3().fromArray(boxes, 6),
      new THREE.Vector3().fromArray(boxes, 9),
    ).applyMatrix4(model.matrixWorld);
    const middle = box.getCenter(new THREE.Vector3());
    const size = Math.max(0.1, box.getSize(new THREE.Vector3()).length() / 4);
    view = {
      position: [middle.x, middle.y + 0.3 * size, middle.z + 1.5 * size],
      target: middle.toArray(),
      fov: 60,
    };
  }
  if (view) {
    camera.fov = view.fov;
    camera.updateProjectionMatrix();
    camera.position.fromArray(view.position);
    controls.lookAt(new THREE.Vector3(...view.target));
  }
}

const UP = new THREE.Vector3(0, 1, 0);
// Turns the camera about the vertical, in place
function turn(radians: number) {
  controls.lookAt(
    camera
      .getWorldDirection(new THREE.Vector3())
      .applyAxisAngle(UP, radians)
      .add(camera.position),
  );
}

const panel = makePanel({
  state,
  webgpu,
  splats,
  actions: {
    openAsset,
    pickFile: () => picker.click(),
    turn: () => turn(Math.PI),
    resetView,
    rebuild: () => void rebuild(),
  },
});

const KEYS: Record<string, () => void> = {
  KeyB: () => (state.cutter = state.cutter === "blocks" ? "nodes" : "blocks"),
  KeyR: () => turn(Math.PI),
  KeyV: () => (state.spin = !state.spin),
  KeyT: () =>
    (state.tint = TINTS[(TINTS.indexOf(state.tint) + 1) % TINTS.length]),
  Space: () => (state.frozen = !state.frozen),
};
addEventListener("keydown", (event) => {
  const typing = (event.target as HTMLElement | null)?.tagName === "INPUT";
  const act = KEYS[event.code];
  if (act && !typing && !event.metaKey && !event.ctrlKey && !event.repeat) {
    act();
    event.preventDefault();
    panel.refresh();
  }
});

picker.addEventListener("change", () => {
  const file = picker.files?.[0];
  if (file) {
    void open(file.name, file);
  }
  picker.value = "";
});
addEventListener("dragover", (event) => event.preventDefault());
addEventListener("drop", (event) => {
  event.preventDefault();
  const file = event.dataTransfer?.files[0];
  if (file) {
    void open(file.name, file);
  }
});

function resize() {
  renderer.setPixelRatio(state.devicePixels ? devicePixelRatio : 1);
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
}
resize();
addEventListener("resize", resize);

// The worst of the frames since the last report
let worst = { age: 0, frame: 0 };
let lastFrame = performance.now();
let lastReport = lastFrame;

// How long ago the cut on screen was made, where the camera has moved since.
// With the CPU sort a cut is on screen once its order is.
function age(now: number) {
  const made = madeFor.get(
    splats.sortMode === "cpu"
      ? (splats.views.get(VIEW)?.order?.collection ?? splats.collection)
      : splats.collection,
  );
  const moved = made?.matrix.elements.some(
    (x, i) => Math.abs(x - camera.matrixWorld.elements[i]) > 1e-6,
  );
  return made && moved && !state.frozen ? now - made.at : 0;
}

function report() {
  const { age: oldest, frame } = worst;
  worst = { age: 0, frame: 0 };
  if (!session) {
    return;
  }
  const { blockTree, buildMs, nodes } = session;
  const s = blockSelector.stats();
  const n = nodeSelector.stats();
  const blocks = LodBlocks.blockCount(blockTree.blocks);
  const by = ({ bound }: { bound: boolean }) =>
    bound ? "the budget" : "min pixels";
  panel.monitor({
    tree: `${formatCount(nodes.count)} nodes\n${blocks} blocks in ${(buildMs / 1000).toFixed(1)} s`,
    ...(state.cutter === "blocks"
      ? {
          cut: `${formatCount(s.selected)} by ${by(s)}\n${s.blocks} blocks`,
          time: `${s.cutMs.toFixed(2)} ms here\n+ ${s.listMs.toFixed(2)} ms for its list`,
        }
      : {
          cut: `${formatCount(n.selected)} by ${by(n)}\n${formatCount(n.visited)} nodes read`,
          time: `${n.cutMs.toFixed(1)} ms on the worker\n+ ${n.landMs.toFixed(2)} ms here`,
        }),
    age: `${oldest.toFixed(0)} ms`,
    frame: `${frame.toFixed(1)} ms`,
  });
}

let pixels = state.devicePixels;
renderer.setAnimationLoop(() => {
  panel.frameBegin();
  const now = performance.now();
  const elapsed = now - lastFrame;
  lastFrame = now;
  if (pixels !== state.devicePixels) {
    pixels = state.devicePixels;
    resize();
  }
  controls.update();
  if (state.spin && session) {
    turn((THREE.MathUtils.degToRad(state.spinSpeed) * elapsed) / 1000);
  }
  camera.updateMatrixWorld();
  setTint(state.tint, model.scale.x);
  cut();
  renderer.render(scene, camera);
  worst.age = Math.max(worst.age, age(performance.now()));
  worst.frame = Math.max(worst.frame, elapsed);
  if (now - lastReport > 500) {
    lastReport = now;
    report();
  }
  element("status").textContent = [messages.task, messages.error]
    .filter(Boolean)
    .join("\n");
  element("cutter").textContent =
    state.cutter === "blocks"
      ? "Blocks, cut in this frame"
      : "LodCut, on a worker";
  panel.frameEnd();
});

const stats = () => ({
  blocks: blockSelector.stats(),
  nodes: nodeSelector.stats(),
  age: age(performance.now()),
});

const frames = (count: number) =>
  new Promise<void>((resolve) => {
    const step = () => (count-- > 0 ? requestAnimationFrame(step) : resolve());
    step();
  });

// What npm run test:e2e runs: both ways draw a cut within the budget, and a
// turn is cut for in its frame by the blocks where the GPU sorts
async function check(): Promise<{ ok: boolean; reason: string }> {
  const problems: string[] = [];
  const said: string[] = [];
  for (const cutter of ["nodes", "blocks"] as const) {
    state.cutter = cutter;
    const until = performance.now() + 60_000;
    while (
      (shownBy !== cutter || asked || waitsForSort()) &&
      performance.now() < until
    ) {
      await frames(1);
    }
    const drawn = splats.collection.count;
    said.push(`${cutter} ${drawn}`);
    if (shownBy !== cutter || drawn === 0 || drawn > state.budget) {
      problems.push(`${cutter} drew ${drawn} splats, shown by ${shownBy}`);
    }
  }
  const before = blockSelector.stats().lists;
  turn(Math.PI);
  await frames(splats.sortMode === "gpu" ? 2 : 60);
  if (blockSelector.stats().lists === before) {
    problems.push("a turn made no new list");
  }
  if (handle.error) {
    problems.push(handle.error);
  }
  return {
    ok: problems.length === 0,
    reason: [...said, ...problems].join("; "),
  };
}

const url = params.get("url");
if (url && !ASSETS[state.asset]) {
  void open(url.split("/").pop()!, url);
} else {
  openAsset(ASSETS[state.asset] ? state.asset : "sutro");
}

Object.assign(window, {
  radixLodBlocks: Object.assign(handle, {
    renderer,
    camera,
    controls,
    splats,
    state,
    blockSelector,
    nodeSelector,
    open,
    openAsset,
    turn,
    stats,
    check,
    session: () => session,
  }),
});
