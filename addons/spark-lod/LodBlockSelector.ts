import {
  GpuArrays,
  Sh,
  SplatGenerator,
  Splats,
  type AnySplatObject,
  type ArrayData,
  type ShPalette,
  type SplatModifier,
  type SplatObjectParams,
  type StoredSplats,
} from "@sparkjsdev/radix";
import * as THREE from "three/webgpu";
import type { WebGPURenderer } from "three/webgpu";
import { CAMERA, readCamera } from "./camera.js";
import {
  LodBlockCut,
  type LodBlockCutList,
  type LodBlockCutTree,
} from "./core/LodBlockCut.js";
import type { LodBlocksData } from "./core/LodBlocks.js";
import type { LodFoveation } from "./core/LodCut.js";
import { deviceSplats } from "./device.js";
import { IndexLists } from "./indexLists.js";
import { modifiedGenerator } from "./modified.js";

const DEFAULT_KEY = Symbol("default");
const IDENTITY = new THREE.Matrix4();
// Index lists are uploaded in whole texture rows
const ROW = 4096;

/** A tree in blocks with a place in the world, as LodBlockSelector.select takes it. */
export interface LodBlockInstance {
  tree: LodBlockTree;
  /**
   * The tree's world transform, or a function returning it, which the returned
   * object carries. It is read at every select and every render.
   *
   * @default the identity
   */
  matrixWorld?: THREE.Matrix4 | (() => THREE.Matrix4);
  /**
   * A factor on the size of every node, so 2 refines as if twice as near.
   *
   * @default 1
   */
  detail?: number;
  /** This instance's foveation, over the call's. */
  foveation?: Partial<LodFoveation>;
  /** The returned object's params. */
  params?: Partial<SplatObjectParams>;
  /** The returned object's projectionData. */
  projectionData?: unknown;
  /**
   * Functions run in turn on each splat of the instance, in the tree's space.
   * Make each once and keep it, since a new function compiles new programs.
   */
  modifiers?: readonly SplatModifier[];
}

/** Options of a LodBlockSelector. */
export interface LodBlockSelectorOptions {
  renderer: WebGPURenderer;
  /**
   * The size on screen, in pixels, below which a node is not refined.
   *
   * @default 1
   */
  minPixels?: number;
  /**
   * The most splats one call's instances draw together. Infinity for no limit.
   *
   * @default LodSelector.deviceBudget()
   */
  budget?: number;
  /** The foveation, over LodCut.DEFAULT_FOVEATION. */
  foveation?: Partial<LodFoveation>;
}

/** Options of one select call, over the selector's settings. */
export interface LodBlockSelectOptions {
  /**
   * The viewpoint, any value, and the same one every time. The selector keeps
   * each key's latest objects until removeView.
   */
  key?: unknown;
  /** The most splats the call's instances draw together. */
  budget?: number;
  /** The size on screen, in pixels, below which a node is not refined. */
  minPixels?: number;
  /** The call's foveation, over the selector's. */
  foveation?: Partial<LodFoveation>;
  /**
   * The height, in pixels, of the viewport the cut is drawn in.
   *
   * @default the renderer's drawing buffer, or the first eye's viewport in an XR session
   */
  height?: number;
}

/** Counts of a LodBlockSelector, and the times of its latest select, in milliseconds. */
export interface LodBlockSelectorStats {
  /** Live objects the selector returned. */
  objects: number;
  /** Calls of select so far. */
  selects: number;
  /** Index lists written so far. */
  lists: number;
  /** The splats the latest select selected. */
  selected: number;
  /** The blocks in the latest cut. */
  blocks: number;
  /** Whether the budget stopped the latest cut. */
  bound: boolean;
  /** The time of the latest cut. */
  cutMs: number;
  /** The time to write and upload the lists that the latest cut changed, 0 where it changed none. */
  listMs: number;
}

// What select made for an instance, reused while its blocks stay the same
interface Entry {
  tree: LodBlockTree;
  object: AnySplatObject;
  released: boolean;
}

interface View {
  cut: LodBlockCut;
  entries: Entry[];
  objects: readonly AnySplatObject[];
}

/** A whole tree in a LodBlockSelector, returned by addTree. */
export class LodBlockTree {
  readonly selector: LodBlockSelector;
  readonly blocks: LodBlocksData;
  /** The tree's splats, which its index lists read. */
  readonly splats: GpuArrays;
  /** The palette of a tree with clustered SH. */
  readonly shPalette?: GpuArrays;
  /** @internal */
  readonly generator: SplatGenerator<StoredSplats>;
  /** @internal Live objects of the tree */
  live = 0;
  private readonly owned: GpuArrays[];
  private gone = false;

  /** @internal Made by LodBlockSelector.addTree */
  constructor(
    selector: LodBlockSelector,
    {
      blocks,
      splats,
      shPalette,
      owned,
    }: {
      blocks: LodBlocksData;
      splats: GpuArrays;
      shPalette?: GpuArrays;
      owned: GpuArrays[];
    },
  ) {
    this.selector = selector;
    this.blocks = blocks;
    this.splats = splats;
    this.shPalette = shPalette;
    this.owned = owned;
    this.generator = SplatGenerator.forArrays(splats, {
      remap: "indices",
      shPalette,
    });
  }

  /** Whether remove was called. */
  get removed(): boolean {
    return this.gone;
  }

  /**
   * Takes the tree out of the selector. The arrays that the selector made for
   * it are freed once the objects already returned are released.
   */
  remove() {
    this.gone = true;
    this.selector.trees.delete(this);
    this.settle();
  }

  /** @internal Frees the selector's arrays once no object reads them */
  settle() {
    if (this.gone && this.live === 0) {
      this.owned.splice(0).forEach((arrays) => arrays.dispose());
    }
  }
}

/**
 * Cuts trees in blocks on the calling thread, for a view that may turn at once:
 * call select in every frame and draw what it returns in that frame. It is
 * LodSelector's counterpart for whole trees, without a worker, a queue or
 * paging, and its cuts hold more splats for the same detail. Experimental.
 *
 * An object is made anew when its blocks change, and owns its index list until
 * its release. Objects that never reach a SplatCollection must be released by
 * the app.
 */
export class LodBlockSelector {
  readonly renderer: WebGPURenderer;
  /**
   * The size on screen, in pixels, below which a node is not refined.
   *
   * @default 1
   */
  minPixels: number;
  /**
   * The most splats one call's instances draw together. Infinity for no limit.
   *
   * @default LodSelector.deviceBudget()
   */
  budget: number;
  /** The foveation, over LodCut.DEFAULT_FOVEATION. */
  foveation: Partial<LodFoveation>;

  /** @internal The trees added and not removed */
  readonly trees = new Set<LodBlockTree>();
  private readonly views = new Map<unknown, View>();
  private readonly lists: IndexLists;
  // Where lists are written before their upload, which copies them
  private staging = new Uint32Array(ROW);
  private readonly camera = new Float64Array(CAMERA);
  private readonly inverse = new THREE.Matrix4();
  private readonly point = new THREE.Vector3();
  private readonly counts: LodBlockSelectorStats = {
    objects: 0,
    selects: 0,
    lists: 0,
    selected: 0,
    blocks: 0,
    bound: false,
    cutMs: 0,
    listMs: 0,
  };

  constructor({
    renderer,
    minPixels = 1,
    budget = deviceSplats(),
    foveation = {},
  }: LodBlockSelectorOptions) {
    this.renderer = renderer;
    this.minPixels = minPixels;
    this.budget = budget;
    this.foveation = foveation;
    this.lists = new IndexLists(renderer);
  }

  /** Counts, and the times of the latest select. */
  stats(): LodBlockSelectorStats {
    return { ...this.counts };
  }

  /**
   * Adds a whole tree.
   *
   * @param tree.splats The tree's splats, a row per node, which the selector
   *   uploads and frees, or the app's own arrays.
   * @param tree.blocks The tree's blocks, from buildLodBlocks or LodBlocks.build.
   * @param tree.shPalette The palette of clustered SH.
   */
  addTree({
    splats,
    blocks,
    shPalette,
  }: {
    splats: ArrayData | GpuArrays;
    blocks: LodBlocksData;
    shPalette?: ShPalette | GpuArrays;
  }): LodBlockTree {
    if (splats.count !== blocks.count) {
      throw new Error(
        `LodBlockSelector.addTree: ${splats.count} splats for blocks of ${blocks.count} nodes`,
      );
    }
    const { renderer } = this;
    const owned: GpuArrays[] = [];
    let arrays: GpuArrays;
    if (splats instanceof GpuArrays) {
      arrays = splats;
    } else {
      const sh = Sh.find(splats.bundles);
      arrays = GpuArrays.fromData(renderer, splats, {
        bundles: [
          Splats.get(splats).name,
          ...(sh ? [sh.name] : []),
          ...(shPalette && splats.bundles.shLabel ? ["shLabel"] : []),
        ],
      });
      owned.push(arrays);
    }
    let palette: GpuArrays | undefined;
    if (shPalette instanceof GpuArrays) {
      palette = shPalette;
    } else if (shPalette) {
      palette = GpuArrays.fromData(renderer, shPalette.data);
      owned.push(palette);
    }
    const tree = new LodBlockTree(this, {
      blocks,
      splats: arrays,
      shPalette: palette,
      owned,
    });
    this.trees.add(tree);
    return tree;
  }

  /**
   * Cuts the instances for a camera.
   *
   * @return An object per instance, in the order given: the same array as the
   *   call before with the same key while nothing of it changed, so an app
   *   makes a new SplatCollection only for a new array.
   */
  select(
    camera: THREE.Camera,
    instances: readonly (LodBlockTree | LodBlockInstance)[],
    options: LodBlockSelectOptions = {},
  ): readonly AnySplatObject[] {
    const given = instances.map((item) =>
      item instanceof LodBlockTree ? { tree: item } : item,
    );
    if (given.some(({ tree }) => tree.selector !== this || tree.removed)) {
      throw new Error(
        "LodBlockSelector.select: an instance's tree is not in this selector",
      );
    }
    const { counts } = this;
    const { key = DEFAULT_KEY } = options;
    let view = this.views.get(key);
    if (!view) {
      view = { cut: new LodBlockCut(), entries: [], objects: [] };
      this.views.set(key, view);
    }

    const start = performance.now();
    const cut = view.cut.select(this.cutTrees(camera, given, options), {
      budget: options.budget ?? this.budget,
      foveation: { ...this.foveation, ...options.foveation },
    });
    const landed = performance.now();
    const { entries } = view;
    let changed = entries.length !== given.length;
    let lists = 0;
    entries.length = Math.min(entries.length, given.length);
    given.forEach((instance, i) => {
      const list = cut.lists[i];
      if (list.changed || !isFor(entries[i], instance)) {
        entries[i] = this.entryOf(instance, list);
        changed = true;
        lists += 1;
      }
    });
    if (changed) {
      view.objects = entries.map(({ object }) => object);
    }
    counts.selects += 1;
    counts.lists += lists;
    counts.selected = cut.selected;
    counts.blocks = cut.blocks;
    counts.bound = cut.bound;
    counts.cutMs = landed - start;
    counts.listMs = lists > 0 ? performance.now() - landed : 0;
    return view.objects;
  }

  /** Forgets a viewpoint. Its objects stay drawable until their release. */
  removeView(key: unknown = DEFAULT_KEY) {
    this.views.delete(key);
  }

  /** Removes every tree and frees the index lists that no object holds. */
  dispose() {
    this.views.clear();
    this.trees.forEach((tree) => tree.remove());
    this.lists.dispose();
  }

  private cutTrees(
    camera: THREE.Camera,
    given: readonly LodBlockInstance[],
    { minPixels = this.minPixels, height }: LodBlockSelectOptions,
  ): LodBlockCutTree[] {
    const { camera: c, inverse, point } = this;
    readCamera(this.renderer, camera, height, c);
    const ortho = c[8] === 1;
    // A node of size s at distance d is s / d * height * lens / 2 pixels tall
    const base = (c[9] * c[7]) / (2 * Math.max(minPixels, 1e-9));
    return given.map(({ tree, matrixWorld, detail = 1, foveation }) => {
      const matrix =
        (typeof matrixWorld === "function" ? matrixWorld() : matrixWorld) ??
        IDENTITY;
      inverse.copy(matrix).invert();
      return {
        blocks: tree.blocks,
        origin: point.set(c[0], c[1], c[2]).applyMatrix4(inverse).toArray(),
        facing: point
          .set(c[3], c[4], c[5])
          .transformDirection(inverse)
          .toArray(),
        // An orthographic size is not divided by a distance, so the tree's own scale counts
        scale:
          base *
          detail *
          (ortho ? Math.cbrt(Math.abs(matrix.determinant())) : 1),
        ortho,
        foveation,
      };
    });
  }

  private entryOf(instance: LodBlockInstance, list: LodBlockCutList): Entry {
    const { tree, modifiers } = instance;
    const { count } = list;
    const rows = Math.ceil(count / ROW) * ROW;
    if (this.staging.length < rows) {
      this.staging = new Uint32Array(Math.max(rows, 2 * this.staging.length));
    }
    LodBlockCut.write(list, this.staging);
    const indices = this.lists.upload(this.staging, count);
    const entry: Entry = {
      tree,
      released: false,
      object: {
        generator: modifiers?.length
          ? modifiedGenerator(tree.generator, modifiers)
          : tree.generator,
        data: { splats: tree.splats, indices, shPalette: tree.shPalette },
        count,
        matrixWorld: instance.matrixWorld,
        params: instance.params,
        projectionData: instance.projectionData,
        release: () => {
          if (!entry.released) {
            entry.released = true;
            this.lists.give(indices);
            this.counts.objects -= 1;
            tree.live -= 1;
            tree.settle();
          }
        },
      },
    };
    this.counts.objects += 1;
    tree.live += 1;
    return entry;
  }
}

// Whether an object still draws an instance: one that was released has no
// index list, as when the app took it out of its collection for a while
function isFor(
  entry: Entry | undefined,
  { tree, matrixWorld, params, projectionData, modifiers }: LodBlockInstance,
) {
  return (
    entry !== undefined &&
    !entry.released &&
    entry.tree === tree &&
    entry.object.matrixWorld === matrixWorld &&
    entry.object.params === params &&
    entry.object.projectionData === projectionData &&
    entry.object.generator ===
      (modifiers?.length
        ? modifiedGenerator(tree.generator, modifiers)
        : tree.generator)
  );
}
