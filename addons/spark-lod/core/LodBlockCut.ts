import type { LodBlocksData } from "./LodBlocks.js";
import {
  LodCut,
  coneDot,
  foveate,
  type LodFoveation,
  type LodPoint,
} from "./LodCut.js";

/** One instance of a tree in blocks as a cut sees it, with the viewpoint in the tree's frame. */
export interface LodBlockCutTree {
  blocks: LodBlocksData;
  /** The viewpoint, in the tree's frame. */
  origin: LodPoint;
  /** The unit view direction, in the tree's frame. */
  facing: LodPoint;
  /** What a node's size over its distance is multiplied by, as LodCutTree's. */
  scale: number;
  /**
   * Whether the camera is orthographic, as LodCutTree's.
   *
   * @default false
   */
  ortho?: boolean;
  /** This instance's foveation, over the call's. */
  foveation?: Partial<LodFoveation>;
}

/** Options of LodBlockCut.select. */
export interface LodBlockCutOptions {
  /**
   * The most nodes selected over all the trees, or one per tree if that is more.
   *
   * @default Infinity
   */
  budget?: number;
  /** The foveation, over LodCut.DEFAULT_FOVEATION. */
  foveation?: Partial<LodFoveation>;
}

/** One instance's part of a cut. Its arrays are the cut's own until the next select. */
export interface LodBlockCutList {
  blocks: LodBlocksData;
  /** The selected runs of the blocks' order: a start and a length each. */
  ranges: Uint32Array;
  /** The number of runs. */
  rangeCount: number;
  /** The nodes in them. */
  count: number;
  /** Whether they differ from what the latest select gave the tree in this place. */
  changed: boolean;
}

/** What LodBlockCut.select found. */
export interface LodBlockCutResult {
  /** A list per tree, in the order given. */
  lists: LodBlockCutList[];
  /** The nodes selected over all the trees. */
  selected: number;
  /** The blocks in the cut over all the trees. */
  blocks: number;
  /** Whether the budget stopped the refinement. */
  bound: boolean;
}

// Runs shorter than this are copied value by value
const SHORT_RUN = 32;

// One instance's state, kept between cuts to tell whether its blocks changed
class State implements LodBlockCutList {
  blocks!: LodBlocksData;
  ranges = new Uint32Array(0);
  rangeCount = 0;
  count = 0;
  changed = false;
  active = new Uint8Array(0);
  private last = new Uint8Array(0);
  private fresh = true;
  private ox = 0;
  private oy = 0;
  private oz = 0;
  private fx = 0;
  private fy = 0;
  private fz = 0;
  private dot0 = 1;
  private dot1 = 1;
  private cone = 1;
  private flat = true;
  private ortho = false;
  private scale = 1;

  set(tree: LodBlockCutTree, foveation: LodFoveation) {
    const { blocks } = tree;
    if (blocks !== this.blocks) {
      this.blocks = blocks;
      this.ranges = new Uint32Array(2 * blocks.replacedBy.length);
      this.active = new Uint8Array(blocks.sizes.length);
      this.last = new Uint8Array(blocks.sizes.length);
      this.fresh = true;
    } else {
      [this.active, this.last] = [this.last, this.active];
      this.active.fill(0);
    }
    [this.ox, this.oy, this.oz] = tree.origin;
    [this.fx, this.fy, this.fz] = tree.facing;
    const { coneFov0, coneFov, coneFoveate } = {
      ...foveation,
      ...tree.foveation,
    };
    this.dot0 = coneDot(coneFov0);
    this.dot1 = Math.min(coneDot(coneFov), this.dot0);
    this.cone = Math.min(Math.max(coneFoveate, 0), 1);
    this.ortho = tree.ortho === true;
    this.flat = this.cone === 1 || this.ortho;
    this.scale = tree.scale;
  }

  // The most that the error of a node the block refines can be: its largest
  // size at the nearest point of its box, with the foveation factor of the
  // direction into the ball around the box that is nearest to the view's
  error(block: number): number {
    const { boxes, sizes } = this.blocks;
    const s = this.scale * sizes[block];
    if (this.ortho) {
      return s;
    }
    const o = block * 6;
    // The box from the viewpoint
    const x0 = boxes[o] - this.ox;
    const y0 = boxes[o + 1] - this.oy;
    const z0 = boxes[o + 2] - this.oz;
    const x1 = boxes[o + 3] - this.ox;
    const y1 = boxes[o + 4] - this.oy;
    const z1 = boxes[o + 5] - this.oz;
    const x = Math.max(x0, 0, -x1);
    const y = Math.max(y0, 0, -y1);
    const z = Math.max(z0, 0, -z1);
    const d = Math.sqrt(Math.max(x * x + y * y + z * z, 1e-12));
    if (this.flat) {
      return s / d;
    }
    const cx = 0.5 * (x0 + x1);
    const cy = 0.5 * (y0 + y1);
    const cz = 0.5 * (z0 + z1);
    const c2 = cx * cx + cy * cy + cz * cz;
    const r2 = 0.25 * ((x1 - x0) ** 2 + (y1 - y0) ** 2 + (z1 - z0) ** 2);
    if (c2 <= r2) {
      return s / d;
    }
    const cos = (this.fx * cx + this.fy * cy + this.fz * cz) / Math.sqrt(c2);
    const sinBall = Math.sqrt(r2 / c2);
    const cosBall = Math.sqrt(1 - r2 / c2);
    const nearest =
      cos >= cosBall
        ? 1
        : cos * cosBall + Math.sqrt(Math.max(0, 1 - cos * cos)) * sinBall;
    return (s * foveate(nearest, this.dot0, this.dot1, this.cone)) / d;
  }

  // The runs of the active blocks' spans that no active block replaces
  finish() {
    const { active, last, ranges } = this;
    const { spans, replacedBy, blockSpans } = this.blocks;
    this.changed = this.fresh;
    for (let b = 0; b < active.length && !this.changed; b += 1) {
      this.changed = active[b] !== last[b];
    }
    this.fresh = false;
    if (!this.changed) {
      return;
    }
    let n = 0;
    let count = 0;
    let end = -1;
    for (let b = 0; b < active.length; b += 1) {
      if (active[b] === 0) {
        continue;
      }
      for (let s = blockSpans[b]; s < blockSpans[b + 1]; s += 1) {
        // LodBlocks.NONE is past every block, so it reads undefined
        if (active[replacedBy[s]] === 1) {
          continue;
        }
        const start = spans[s];
        const length = spans[s + 1] - start;
        if (start === end) {
          ranges[2 * n - 1] += length;
        } else {
          ranges[2 * n] = start;
          ranges[2 * n + 1] = length;
          n += 1;
        }
        end = start + length;
        count += length;
      }
    }
    this.rangeCount = n;
    this.count = count;
  }
}

// Blocks waiting to be taken into the cut, highest priority first
class BlockHeap {
  size = 0;
  // The entry pop took out
  tree = 0;
  block = 0;
  priority = 0;
  private priorities = new Float64Array(256);
  private trees = new Uint32Array(256);
  private blocks = new Uint32Array(256);

  push(tree: number, block: number, priority: number) {
    if (this.size === this.priorities.length) {
      this.grow();
    }
    const { priorities } = this;
    let i = this.size++;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (priorities[parent] >= priority) {
        break;
      }
      this.move(parent, i);
      i = parent;
    }
    this.put(i, tree, block, priority);
  }

  pop() {
    const { priorities, trees, blocks } = this;
    this.tree = trees[0];
    this.block = blocks[0];
    this.priority = priorities[0];
    const n = (this.size -= 1);
    if (n === 0) {
      return;
    }
    const last = priorities[n];
    let i = 0;
    for (;;) {
      let child = 2 * i + 1;
      if (child >= n) {
        break;
      }
      if (child + 1 < n && priorities[child + 1] > priorities[child]) {
        child += 1;
      }
      if (priorities[child] <= last) {
        break;
      }
      this.move(child, i);
      i = child;
    }
    this.put(i, trees[n], blocks[n], last);
  }

  private move(from: number, to: number) {
    this.put(to, this.trees[from], this.blocks[from], this.priorities[from]);
  }

  private put(i: number, tree: number, block: number, priority: number) {
    this.trees[i] = tree;
    this.blocks[i] = block;
    this.priorities[i] = priority;
  }

  private grow() {
    const priorities = new Float64Array(2 * this.size);
    const trees = new Uint32Array(2 * this.size);
    const blocks = new Uint32Array(2 * this.size);
    priorities.set(this.priorities);
    trees.set(this.trees);
    blocks.set(this.blocks);
    Object.assign(this, { priorities, trees, blocks });
  }
}

/**
 * Cuts through trees in blocks (LodBlocks), for one viewpoint: LodCut's
 * counterpart that takes whole blocks, fast enough for the calling thread in
 * every frame. Experimental.
 *
 * A block's error is the most that the error of a node it refines can be. The
 * cut therefore holds no node above an error of 1 unless the budget stopped it,
 * and holds more nodes than LodCut's at the same scale. Under a budget its
 * coarsest nodes are coarser.
 *
 * Give each viewpoint a LodBlockCut of its own, since it compares each cut
 * with the one before.
 */
export class LodBlockCut {
  private readonly states: State[] = [];
  private readonly heap = new BlockHeap();

  /**
   * Selects a cut through each tree. The block of highest error is taken
   * first, until the errors left are 1 or below or the budget is reached.
   *
   * @return The lists, which are valid until the next select.
   */
  select(
    trees: readonly LodBlockCutTree[],
    { budget = Infinity, foveation }: LodBlockCutOptions = {},
  ): LodBlockCutResult {
    const { states, heap } = this;
    const fov = { ...LodCut.DEFAULT_FOVEATION, ...foveation };
    states.length = Math.min(states.length, trees.length);
    heap.size = 0;
    // Every root counts before any tree is refined
    let selected = trees.length;
    let blocks = trees.length;
    let bound = false;
    trees.forEach((tree, i) => {
      const state = (states[i] ??= new State());
      state.set(tree, fov);
      this.take(i, 0, Infinity);
    });
    while (heap.size > 0) {
      heap.pop();
      const { tree, block, priority } = heap;
      const gain = states[tree].blocks.gains[block];
      if (selected + gain > budget) {
        bound = true;
        break;
      }
      selected += gain;
      blocks += 1;
      this.take(tree, block, priority);
    }
    states.forEach((state) => state.finish());
    return { lists: [...states], selected, blocks, bound };
  }

  /**
   * Writes a list's nodes as an index list.
   *
   * @param into An array of at least list.count values.
   */
  static write(
    { blocks, ranges, rangeCount }: LodBlockCutList,
    into: Uint32Array,
  ) {
    const { order } = blocks;
    let at = 0;
    for (let r = 0; r < rangeCount; r += 1) {
      const start = ranges[2 * r];
      const length = ranges[2 * r + 1];
      if (length < SHORT_RUN) {
        for (let i = start; i < start + length; i += 1) {
          into[at++] = order[i];
        }
      } else {
        into.set(order.subarray(start, start + length), at);
        at += length;
      }
    }
  }

  // Puts a block in the cut, and the blocks below it that may follow in line
  private take(tree: number, block: number, priority: number) {
    const state = this.states[tree];
    const { childStarts, children } = state.blocks;
    state.active[block] = 1;
    for (let c = childStarts[block]; c < childStarts[block + 1]; c += 1) {
      const error = state.error(children[c]);
      if (error > 1) {
        this.heap.push(tree, children[c], Math.min(error, priority));
      }
    }
  }
}
