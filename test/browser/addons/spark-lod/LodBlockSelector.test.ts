import * as THREE from "three";
import {
  SplatRenderer,
  type AnySplatObject,
  type SplatModifier,
  type StoredSplats,
} from "@sparkjsdev/radix";
import {
  LodBlockSelector,
  LodBlocks,
  LodNodes,
  buildLodBlocks,
} from "@sparkjsdev/radix/addons/spark-lod";
import { expect } from "vitest";
import { treeSource } from "../../../unit/addons/spark-lod/helpers.js";
import { test } from "../../fixtures.js";
import { makeCamera, meanAbsDiff } from "../../helpers.js";
import { cutProblem, indicesOf, show, wordsOf } from "./lod.js";

const COUNT = 60000;
const data = treeSource(COUNT, { seed: 3 });
const words = wordsOf(data);
const blocks = LodBlocks.build(LodNodes.from(data), { blockSize: 500 });
const NARROW = { coneFov0: 30, coneFov: 60, coneFoveate: 0.1 };

const listOf = (object: AnySplatObject) =>
  indicesOf((object.data as StoredSplats).indices!, object.count);

test("buildLodBlocks builds on a worker what LodBlocks.build builds here, and leaves its nodes unless they are transferred", async () => {
  const nodes = LodNodes.from(data);
  const options = { blockSize: 500 };
  expect(await buildLodBlocks(nodes, options)).toEqual(blocks);
  expect(wordsOf(data)).toEqual(
    nodes.bundles.lodNodes.channels.node.data.slice(0, COUNT * 5),
  );
  await buildLodBlocks(nodes, { ...options, transfer: true });
  expect(nodes.bundles.lodNodes.channels.node.data).toHaveLength(0);
});

test("select returns cuts of the tree at once, and the same array until something changes", async ({
  renderer,
}) => {
  const selector = new LodBlockSelector({
    renderer,
    minPixels: 6,
    foveation: NARROW,
  });
  const camera = makeCamera(renderer, [0, 0, 6]);
  try {
    const tree = selector.addTree({ splats: data.clone(), blocks });
    const ahead = selector.select(camera, [tree]);
    const nodes = await listOf(ahead[0]);
    expect(cutProblem(words, nodes)).toBeUndefined();
    expect(selector.stats()).toMatchObject({
      objects: 1,
      lists: 1,
      selected: nodes.length,
      bound: false,
    });
    expect(selector.select(camera, [tree])).toBe(ahead);

    // A turn changes the cut in the call after it
    camera.lookAt(0, 0, 100);
    const [behind] = selector.select(camera, [tree]);
    expect(behind).not.toBe(ahead[0]);
    expect(behind.count).toBeLessThan(nodes.length);
    expect(cutProblem(words, await listOf(behind))).toBeUndefined();

    // Another viewpoint has objects of its own
    camera.lookAt(0, 0, 0);
    const [other] = selector.select(camera, [tree], { key: "other" });
    expect(await listOf(other)).toEqualValues(nodes);
    expect(selector.select(camera, [tree], { budget: 900 })[0].count).toBe(
      selector.stats().selected,
    );
    expect(selector.stats().selected).toBeLessThanOrEqual(900);
    expect(selector.stats().bound).toBe(true);

    // A matrix that moves is read at every call, and the object carries it
    const matrixWorld = new THREE.Matrix4();
    const instance = { tree, matrixWorld };
    const [near] = selector.select(camera, [instance]);
    expect(near.matrixWorld).toBe(matrixWorld);
    matrixWorld.makeTranslation(0, 0, -300);
    expect(selector.select(camera, [instance])[0].count).toBeLessThan(
      near.count,
    );

    const tint: SplatModifier = (splat) => splat;
    const [plain] = selector.select(camera, [tree]);
    const [tinted] = selector.select(camera, [{ tree, modifiers: [tint] }]);
    expect(tinted.generator).not.toBe(plain.generator);
    expect(() =>
      new LodBlockSelector({ renderer }).select(camera, [tree]),
    ).toThrow("not in this selector");
    expect(() => selector.addTree({ splats: treeSource(100), blocks })).toThrow(
      "100 splats",
    );
  } finally {
    selector.dispose();
  }
});

test("a cut down to the leaves draws what the leaves draw, released objects are made anew, and a removed tree's arrays go with its last object", async ({
  renderer,
}) => {
  const selector = new LodBlockSelector({ renderer, budget: Infinity });
  const camera = makeCamera(renderer, [0, 0, 20]);
  const scene = new THREE.Scene();
  const splats = new SplatRenderer({ renderer });
  scene.add(splats);
  try {
    const tree = selector.addTree({ splats: data.clone(), blocks });
    const fine = { minPixels: 1e-6 };
    const objects = selector.select(camera, [tree], fine);
    const leaves = LodNodes.leaves(LodNodes.from(data));
    expect(await listOf(objects[0])).toEqualValues([...leaves]);
    const drawn = await show(renderer, splats, camera, objects, scene);
    const empty = await show(renderer, splats, camera, [], scene);
    expect(meanAbsDiff(drawn, empty)).toBeGreaterThan(1);
    expect(selector.stats().objects).toBe(0);

    const again = selector.select(camera, [tree], fine);
    expect(again[0]).not.toBe(objects[0]);
    expect(
      meanAbsDiff(await show(renderer, splats, camera, again, scene), drawn),
    ).toBeLessThan(0.01);

    tree.remove();
    expect(tree.splats.capacity).toBeGreaterThan(0);
    await show(renderer, splats, camera, [], scene);
    expect(tree.splats.capacity).toBe(0);
    expect(() => selector.select(camera, [tree])).toThrow(
      "not in this selector",
    );
  } finally {
    splats.dispose();
    selector.dispose();
  }
});
