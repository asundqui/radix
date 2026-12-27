import type { LodNodesData } from "./LodNodes.js";
import { LodNodes } from "./LodNodes.js";

/** Options of LodBlocks.build. */
export interface LodBlocksOptions {
  /**
   * The most nodes a block adds to the cut.
   *
   * @default 4096
   */
  blockSize?: number;
  /**
   * How much smaller a block leaves the largest node it refines, above 1.
   * Nearer 1 a block covers a larger region and a narrower range of sizes.
   *
   * @default 1.5
   */
  ratio?: number;
}

/**
 * A tree cut into blocks in advance, in flat arrays. A block refines a group of
 * nearby nodes of blocks above it, and adds the nodes that take their place.
 * Block 0 adds the root, and a block comes after its parent.
 *
 * A block's nodes are a run of order, split into spans: first the leaves,
 * which nothing replaces, then a span for each block that refines some of them.
 */
export interface LodBlocksData {
  /** The nodes of the tree. */
  count: number;
  /**
   * The nodes that a cut can hold, a run per block. A node that is refined by
   * the block that would add it is left out, as no cut stops there.
   */
  order: Uint32Array<ArrayBuffer>;
  /** Where each span starts in order, and at the end the length of order. */
  spans: Uint32Array<ArrayBuffer>;
  /** The block that takes the place of each span, or LodBlocks.NONE. */
  replacedBy: Uint32Array<ArrayBuffer>;
  /** The first span of each block, and at the end the number of spans. */
  blockSpans: Uint32Array<ArrayBuffer>;
  /** A box per block, minimum then maximum, of the centers that it and the blocks below it refine. */
  boxes: Float32Array<ArrayBuffer>;
  /** The largest size of those nodes, per block. */
  sizes: Float32Array<ArrayBuffer>;
  /** How many more nodes a cut has with the block, per block. */
  gains: Int32Array<ArrayBuffer>;
  /** Where the children of each block start in children, and at the end its length. */
  childStarts: Uint32Array<ArrayBuffer>;
  /** The blocks below each block. */
  children: Uint32Array<ArrayBuffer>;
}

const NONE = 0xffffffff;
// The mark of a node that the block being built added itself
const FRESH = 0x80000000;

// Nodes by size, largest first. The top bit of an entry is not part of the node.
class SizeHeap {
  length = 0;
  private data = new Uint32Array(1024);
  private readonly sizes: Float32Array;

  constructor(sizes: Float32Array) {
    this.sizes = sizes;
  }

  build(nodes: Uint32Array) {
    this.length = 0;
    this.room(nodes.length);
    this.data.set(nodes);
    this.length = nodes.length;
    for (let i = (this.length >> 1) - 1; i >= 0; i -= 1) {
      this.down(i);
    }
  }

  peek() {
    return this.data[0];
  }

  push(entry: number) {
    this.room(this.length + 1);
    const { data } = this;
    let i = this.length++;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.above(entry, data[parent])) {
        break;
      }
      data[i] = data[parent];
      i = parent;
    }
    data[i] = entry;
  }

  pop() {
    const top = this.data[0];
    this.length -= 1;
    if (this.length > 0) {
      this.data[0] = this.data[this.length];
      this.down(0);
    }
    return top;
  }

  entries() {
    return this.data.slice(0, this.length);
  }

  // By size, then by node, so a build gives the same blocks every time
  private above(a: number, b: number) {
    const [x, y] = [a & ~FRESH, b & ~FRESH];
    return this.sizes[x] !== this.sizes[y]
      ? this.sizes[x] > this.sizes[y]
      : x < y;
  }

  private down(i: number) {
    const { data, length } = this;
    const entry = data[i];
    for (;;) {
      let child = 2 * i + 1;
      if (child >= length) {
        break;
      }
      if (child + 1 < length && this.above(data[child + 1], data[child])) {
        child += 1;
      }
      if (!this.above(data[child], entry)) {
        break;
      }
      data[i] = data[child];
      i = child;
    }
    data[i] = entry;
  }

  private room(length: number) {
    if (length > this.data.length) {
      const grown = new Uint32Array(Math.max(length, 2 * this.data.length));
      grown.set(this.data.subarray(0, this.length));
      this.data = grown;
    }
  }
}

// A block as it is built
interface Block {
  parent: number;
  leaves: number[];
  // Nodes with children, each of which a later block refines
  waiting: number[];
  // Nodes of other blocks that it refines
  replaced: number;
}

function build(
  nodes: LodNodesData,
  { blockSize = 4096, ratio = 1.5 }: LodBlocksOptions = {},
): LodBlocksData {
  if (!(blockSize >= 1)) {
    throw new Error(`LodBlocks.build: blockSize is ${blockSize}, below 1`);
  }
  if (!(ratio > 1)) {
    throw new Error(`LodBlocks.build: ratio must be above 1, and is ${ratio}`);
  }
  const { count } = nodes;
  const words = nodes.bundles.lodNodes.channels.node.data;
  if (count < 1 || words.length < count * 5) {
    throw new Error(
      "LodBlocks.build: lodNodes is empty, as a table is once its nodes were transferred",
    );
  }
  const floats = new Float32Array(words.buffer, words.byteOffset, words.length);
  const expHalf = LodNodes.expHalf();
  const nodeSizes = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    nodeSizes[i] = expHalf[words[i * 5 + 3] >>> 16];
  }
  const childCount = (node: number) => words[node * 5 + 3] & 0xffff;

  const heap = new SizeHeap(nodeSizes);
  const refinedBy = new Uint32Array(count).fill(NONE);
  const rootLeaf = childCount(0) === 0;
  const blocks: Block[] = [
    {
      parent: 0,
      leaves: rootLeaf ? [0] : [],
      waiting: rootLeaf ? [] : [0],
      replaced: 0,
    },
  ];
  const boxes = [0, 0, 0, 0, 0, 0];
  const sizes = [0];
  // Groups of nearby nodes to refine, deepest first
  const groups = rootLeaf ? [] : [{ nodes: Uint32Array.of(0), parent: 0 }];

  while (groups.length > 0) {
    const group = groups.pop()!;
    heap.build(group.nodes);
    const largest = nodeSizes[heap.peek() & ~FRESH];
    const leaves: number[] = [];
    const refined: number[] = [];
    let replaced = 0;
    let fresh = 0;
    // The largest node first, while its children fit. The first is refined
    // whatever its children, so every block refines something.
    while (heap.length > 0) {
      const entry = heap.peek();
      const node = (entry & ~FRESH) >>> 0;
      const own = entry >= FRESH ? 1 : 0;
      const children = childCount(node);
      if (
        refined.length > 0 &&
        leaves.length + fresh - own + children > blockSize
      ) {
        break;
      }
      heap.pop();
      refined.push(node);
      fresh -= own;
      replaced += 1 - own;
      const first = words[node * 5 + 4];
      for (let child = first; child < first + children; child += 1) {
        if (childCount(child) > 0) {
          heap.push((child | FRESH) >>> 0);
          fresh += 1;
        } else {
          leaves.push(child);
        }
      }
    }

    const next =
      heap.length > 0 ? nodeSizes[(heap.peek() & ~FRESH) >>> 0] : undefined;
    if (
      group.nodes.length > 1 &&
      next !== undefined &&
      largest / next < ratio
    ) {
      // Too many nodes of about one size: half of them at a time
      const [low, high] = halves(group.nodes, floats);
      groups.push(
        { nodes: high, parent: group.parent },
        { nodes: low, parent: group.parent },
      );
      continue;
    }

    const block = blocks.length;
    const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    let size = 0;
    for (const node of refined) {
      for (let k = 0; k < 3; k += 1) {
        const x = floats[node * 5 + k];
        box[k] = Math.min(box[k], x);
        box[k + 3] = Math.max(box[k + 3], x);
      }
      size = Math.max(size, nodeSizes[node]);
      refinedBy[node] = block;
    }
    const waiting: number[] = [];
    const left = heap.entries();
    for (let i = 0; i < left.length; i += 1) {
      if (left[i] >= FRESH) {
        left[i] &= ~FRESH;
        waiting.push(left[i]);
      }
    }
    blocks.push({ parent: group.parent, leaves, waiting, replaced });
    boxes.push(...box);
    sizes.push(size);
    if (left.length > 0) {
      groups.push({ nodes: left, parent: block });
    }
  }

  // A block's error is then never below that of a block under it, so a node
  // left in a cut is never larger on screen than the cut allows
  for (let b = blocks.length - 1; b > 1; b -= 1) {
    const { parent } = blocks[b];
    if (parent > 0) {
      for (let k = 0; k < 3; k += 1) {
        const [low, high] = [parent * 6 + k, parent * 6 + k + 3];
        boxes[low] = Math.min(boxes[low], boxes[b * 6 + k]);
        boxes[high] = Math.max(boxes[high], boxes[b * 6 + k + 3]);
      }
      sizes[parent] = Math.max(sizes[parent], sizes[b]);
    }
  }
  return assemble(blocks, refinedBy, boxes, sizes);
}

// The nodes in two halves, either side of the middle of their longest axis
function halves(nodes: Uint32Array, floats: Float32Array) {
  let axis = 0;
  let longest = -1;
  for (let k = 0; k < 3; k += 1) {
    let [low, high] = [Infinity, -Infinity];
    for (const node of nodes) {
      low = Math.min(low, floats[node * 5 + k]);
      high = Math.max(high, floats[node * 5 + k]);
    }
    if (high - low > longest) {
      longest = high - low;
      axis = k;
    }
  }
  const sorted = nodes
    .slice()
    .sort((a, b) => floats[a * 5 + axis] - floats[b * 5 + axis] || a - b);
  const middle = sorted.length >> 1;
  return [sorted.slice(0, middle), sorted.slice(middle)];
}

function assemble(
  blocks: Block[],
  refinedBy: Uint32Array,
  boxes: number[],
  sizes: number[],
): LodBlocksData {
  const count = refinedBy.length;
  const order = new Uint32Array(
    blocks.reduce(
      (n, block) => n + block.leaves.length + block.waiting.length,
      0,
    ),
  );
  const spans: number[] = [];
  const replacedBy: number[] = [];
  const blockSpans = new Uint32Array(blocks.length + 1);
  const gains = new Int32Array(blocks.length);
  const childStarts = new Uint32Array(blocks.length + 1);
  const children = new Uint32Array(blocks.length - 1);
  let at = 0;
  blocks.forEach(({ parent, leaves, waiting, replaced }, b) => {
    blockSpans[b] = spans.length;
    gains[b] = leaves.length + waiting.length - replaced;
    if (b > 0) {
      childStarts[parent + 1] += 1;
    }
    // In the order of the nodes within a span, which are read from textures
    if (leaves.length > 0) {
      spans.push(at);
      replacedBy.push(NONE);
      order.set(Uint32Array.from(leaves).sort(), at);
      at += leaves.length;
    }
    // By the block that refines them, then by node, in one number
    const keys = Float64Array.from(
      waiting,
      (node) => refinedBy[node] * 2 ** 32 + node,
    ).sort();
    let last = NONE;
    for (const key of keys) {
      const node = key % 2 ** 32;
      if (refinedBy[node] !== last) {
        last = refinedBy[node];
        spans.push(at);
        replacedBy.push(last);
      }
      order[at++] = node;
    }
  });
  blockSpans[blocks.length] = spans.length;
  spans.push(at);

  for (let b = 0; b < blocks.length; b += 1) {
    childStarts[b + 1] += childStarts[b];
  }
  const filled = childStarts.slice();
  for (let b = 1; b < blocks.length; b += 1) {
    children[filled[blocks[b].parent]++] = b;
  }
  return {
    count,
    order,
    spans: Uint32Array.from(spans),
    replacedBy: Uint32Array.from(replacedBy),
    blockSpans,
    boxes: Float32Array.from(boxes),
    sizes: Float32Array.from(sizes),
    gains,
    childStarts,
    children,
  };
}

/**
 * Cuts a tree into blocks in advance, so that LodBlockCut reads a few thousand
 * boxes where LodCut reads the nodes. Experimental.
 */
export class LodBlocks {
  /** In replacedBy: a span of leaves, which no block replaces. */
  static readonly NONE = NONE;

  /**
   * Builds the blocks of a whole tree. buildLodBlocks does so on a worker.
   *
   * @param nodes The tree's nodes, which are only read.
   */
  static build(nodes: LodNodesData, options?: LodBlocksOptions): LodBlocksData {
    return build(nodes, options);
  }

  /** The number of blocks. */
  static blockCount(blocks: LodBlocksData): number {
    return blocks.sizes.length;
  }
}
