import { expect, test } from "vitest";
import {
  LodBlockCut,
  LodBlocks,
  LodCut,
  LodNodes,
  type LodBlockCutList,
  type LodBlockCutTree,
  type LodBlocksData,
  type LodBlocksOptions,
  type LodFoveation,
  type LodNodesData,
} from "@sparkjsdev/radix/addons/spark-lod/core";
import { checker, rng, treeSource } from "../helpers.js";

const NO_FOVEATION = { coneFoveate: 1 };

function treeOf(count: number, seed = 1, options?: LodBlocksOptions) {
  const nodes = LodNodes.from(treeSource(count, { seed }));
  return { nodes, blocks: LodBlocks.build(nodes, options) };
}

const view = (
  blocks: LodBlocksData,
  over: Partial<LodBlockCutTree> = {},
): LodBlockCutTree => ({
  blocks,
  origin: [3, 1, 12],
  facing: [0, 0, -1],
  scale: 300,
  ...over,
});

function indicesOf(list: LodBlockCutList) {
  const into = new Uint32Array(list.count + 1).fill(7);
  LodBlockCut.write(list, into);
  expect(into[list.count], "nothing past the count").toBe(7);
  return into.slice(0, list.count);
}

// Whether every path from the root to a leaf meets exactly one of the nodes
function cutProblem(nodes: LodNodesData, indices: Uint32Array) {
  const chosen = new Uint8Array(nodes.count);
  for (const node of indices) {
    chosen[node] += 1;
  }
  let met = 0;
  const stack = [0];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (chosen[node] > 0) {
      met += 1;
      continue;
    }
    const children = LodNodes.childCount(nodes, node);
    if (children === 0) {
      return `leaf ${node} has no node above it`;
    }
    for (let c = 0; c < children; c += 1) {
      stack.push(LodNodes.childStart(nodes, node) + c);
    }
  }
  return met === indices.length
    ? undefined
    : `${indices.length - met} nodes are below or beside others`;
}

// The largest error of the selected nodes that have children
function largestError(
  nodes: LodNodesData,
  indices: Uint32Array,
  { origin, facing, scale, ortho }: LodBlockCutTree,
  foveation: Partial<LodFoveation>,
) {
  const words = nodes.bundles.lodNodes.channels.node.data;
  const floats = new Float32Array(words.buffer);
  let largest = 0;
  for (const node of indices) {
    if (LodNodes.childCount(nodes, node) === 0) {
      continue;
    }
    const at = [0, 1, 2].map((k) => floats[node * 5 + k] - origin[k]);
    const d = Math.max(Math.hypot(...at), 1e-6);
    const cos = at.reduce((sum, x, k) => sum + x * facing[k], 0) / d;
    const size = scale * LodNodes.nodeSize(nodes, node);
    largest = Math.max(
      largest,
      ortho ? size : (size * LodCut.foveationFactor(foveation, cos)) / d,
    );
  }
  return largest;
}

test("blocks: every span but the leaves' is replaced by one later block, and gains add up", () => {
  const { nodes, blocks } = treeOf(50_000, 2, { blockSize: 300 });
  const { order, spans, replacedBy, blockSpans, gains } = blocks;
  const count = LodBlocks.blockCount(blocks);
  expect(count).toBeGreaterThan(50);
  expect(blocks.count).toBe(nodes.count);
  expect(new Set(order).size).toBe(order.length);
  expect(spans.at(-1)).toBe(order.length);
  expect(blockSpans.at(-1)).toBe(replacedBy.length);

  const check = checker();
  const replaced = new Int32Array(count);
  const added = new Int32Array(count);
  for (let b = 0; b < count; b += 1) {
    for (let s = blockSpans[b]; s < blockSpans[b + 1]; s += 1) {
      const length = spans[s + 1] - spans[s];
      added[b] += length;
      const leaf = replacedBy[s] === LodBlocks.NONE;
      if (!leaf) {
        check.that(replacedBy[s] > b, () => `span ${s} is replaced too early`);
        replaced[replacedBy[s]] += length;
      }
      for (let i = spans[s]; i < spans[s + 1]; i += 1) {
        check.that(
          (LodNodes.childCount(nodes, order[i]) === 0) === leaf,
          () => `node ${order[i]} is in the wrong kind of span`,
        );
      }
    }
    check.that(added[b] <= 300, () => `block ${b} adds ${added[b]} nodes`);
  }
  expect(check.problem).toBeUndefined();
  expect([...gains]).toEqual([...added].map((n, b) => n - replaced[b]));

  // Children come after their parent, each once
  expect([...blocks.children].sort((a, b) => a - b)).toEqual(
    Array.from({ length: count - 1 }, (_, i) => i + 1),
  );
  for (let b = 0; b < count; b += 1) {
    const { childStarts, children } = blocks;
    for (let c = childStarts[b]; c < childStarts[b + 1]; c += 1) {
      expect(children[c]).toBeGreaterThan(b);
    }
  }
});

test("a build is the same every time, and odd trees and options are handled", () => {
  expect(treeOf(20_000, 3).blocks).toEqual(treeOf(20_000, 3).blocks);

  // A root alone is a leaf, which every cut holds
  const one = treeOf(1);
  const cut = new LodBlockCut();
  expect(indicesOf(cut.select([view(one.blocks)]).lists[0])).toEqual(
    Uint32Array.of(0),
  );

  // Blocks smaller than a node's children still refine a node each
  const small = treeOf(2000, 4, { blockSize: 1 });
  const all = indicesOf(
    cut.select([view(small.blocks, { scale: 1e9 })]).lists[0],
  );
  expect(all.sort()).toEqual(LodNodes.leaves(small.nodes));

  const { nodes } = small;
  expect(() => LodBlocks.build(nodes, { ratio: 1 })).toThrow("ratio");
  expect(() => LodBlocks.build(nodes, { blockSize: 0 })).toThrow("blockSize");
  nodes.bundles.lodNodes.channels.node.data = new Uint32Array(0);
  expect(() => LodBlocks.build(nodes)).toThrow("empty");
});

test("without a budget a cut holds no node above an error of 1, from anywhere and with any foveation", () => {
  const random = rng(5);
  for (const options of [
    {},
    { blockSize: 200 },
    { ratio: 3, blockSize: 500 },
  ]) {
    const { nodes, blocks } = treeOf(60_000, 6, options);
    const words = nodes.bundles.lodNodes.channels.node.data;
    const cut = new LodBlockCut();
    for (let i = 0; i < 24; i += 1) {
      const angle = random() * 7;
      const foveation = [
        NO_FOVEATION,
        {},
        { coneFov0: 20, coneFov: 60, coneFoveate: 0.05 },
      ][i % 3];
      const from = view(blocks, {
        origin: [random() * 24 - 12, random() * 10 - 5, random() * 24 - 12],
        facing: [Math.sin(angle), 0, Math.cos(angle)],
        scale: 20 * 30 ** random(),
        ortho: i % 8 === 7,
      });
      const { lists, selected, bound } = cut.select([from], { foveation });
      const indices = indicesOf(lists[0]);
      expect(bound).toBe(false);
      expect(selected).toBe(indices.length);
      expect(cutProblem(nodes, indices)).toBeUndefined();
      expect(largestError(nodes, indices, from, foveation)).toBeLessThanOrEqual(
        1 + 1e-5,
      );
      const exact = new LodCut().select(
        [{ ...from, chunks: [words.subarray(0, nodes.count * 5)] }],
        { foveation },
      );
      expect(selected).toBeGreaterThanOrEqual(exact.selected);
    }
  }
});

test("a budget is held over all the trees, spent on the nearest, and one per tree at least", () => {
  const { nodes, blocks } = treeOf(60_000, 7, { blockSize: 400 });
  const cut = new LodBlockCut();
  const near = view(blocks, { scale: 3000 });
  const far = view(blocks, { scale: 3000, origin: [3, 1, 400] });
  const { lists, selected, bound } = cut.select([far, near], {
    budget: 9000,
    foveation: NO_FOVEATION,
  });
  expect(bound).toBe(true);
  expect(selected).toBeLessThanOrEqual(9000);
  expect(selected).toBeGreaterThan(9000 - 2 * 400);
  expect(lists[0].count + lists[1].count).toBe(selected);
  expect(lists[1].count).toBeGreaterThan(lists[0].count);
  for (const list of lists) {
    expect(cutProblem(nodes, indicesOf(list))).toBeUndefined();
  }
  const least = cut.select([far, near], { budget: 0 });
  expect(least.selected).toBe(2);
  expect(indicesOf(least.lists[0])).toEqual(Uint32Array.of(0));
});

test("a list says whether it changed since the cut before, and turning round changes it back", () => {
  const { blocks } = treeOf(60_000, 8, { blockSize: 400 });
  const other = treeOf(5000, 9).blocks;
  const cut = new LodBlockCut();
  const foveation = { coneFov0: 30, coneFov: 60, coneFoveate: 0.1 };
  const at = (facing: [number, number, number]) => {
    const [list] = cut.select(
      [view(blocks, { origin: [0, 0, 0], facing, scale: 40 })],
      {
        foveation,
      },
    ).lists;
    return { changed: list.changed, indices: indicesOf(list) };
  };
  const ahead = at([0, 0, -1]);
  expect(ahead.changed).toBe(true);
  const same = at([0, 0, -1]);
  expect(same.changed).toBe(false);
  expect(same.indices).toEqual(ahead.indices);
  const behind = at([0, 0, 1]);
  expect(behind.changed).toBe(true);
  expect(behind.indices).not.toEqual(ahead.indices);
  expect(at([0, 0, -1])).toEqual({ changed: true, indices: ahead.indices });

  // Another tree in its place
  expect(cut.select([view(other)]).lists[0].changed).toBe(true);
  expect(cut.select([view(other)]).lists[0].changed).toBe(false);
});
