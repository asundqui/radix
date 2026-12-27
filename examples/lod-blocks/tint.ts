// Debug colors: a modifier that tints each splat by the block that adds it to
// a cut or by its size, as one uniform says
import {
  GpuArrayReader,
  GpuArrays,
  TSL,
  defineBundle,
  type ArrayData,
  type SplatNode,
  type TslNode,
} from "@sparkjsdev/radix";
import {
  LodBlocks,
  type LodBlocksData,
} from "@sparkjsdev/radix/addons/spark-lod";
import type { WebGPURenderer } from "three/webgpu";

const { abs, clamp, float, fract, log2, max, mix, select, uniform, vec3 } = TSL;

export const TINTS = ["off", "blocks", "size"] as const;
export type Tint = (typeof TINTS)[number];

const tint = uniform(0);
// World units per unit of the file
const unit = uniform(1);

export function setTint(to: Tint, scale: number) {
  tint.value = TINTS.indexOf(to);
  unit.value = scale;
}

// A node's block, plus 1, or 0 for a node that only LodCut's cuts can hold
const BLOCK_OF = defineBundle({ block: "uint32" }, { packing: 4 });
const reader = new GpuArrayReader(BLOCK_OF);

// The blocks of a tree's nodes on the GPU, which the tint reads from now on
export function bindBlocks(
  renderer: WebGPURenderer,
  blocks: LodBlocksData,
  table: ArrayData,
): GpuArrays {
  table.addBundle("blockOf", BLOCK_OF);
  const block = table.bundles.blockOf.channels.block.data;
  const { order, spans, blockSpans } = blocks;
  for (let b = 0; b < LodBlocks.blockCount(blocks); b += 1) {
    for (let i = spans[blockSpans[b]]; i < spans[blockSpans[b + 1]]; i += 1) {
      block[order[i]] = b + 1;
    }
  }
  const arrays = GpuArrays.fromData(renderer, table);
  reader.bind(arrays, "blockOf");
  return arrays;
}

const hueColor = (hue: TslNode) =>
  clamp(
    abs(
      fract(vec3(hue, hue, hue).add(vec3(0, 2 / 3, 1 / 3)))
        .mul(6)
        .sub(3),
    ).sub(1),
    0,
    1,
  );

// By the golden ratio, so blocks with near numbers differ, and gray for none
const blockColor = (splat: SplatNode) => {
  const block = float(reader.load("block", splat.get("index"))).toVar();
  const none = block.equal(0);
  const color = hueColor(fract(block.mul(0.61803398875))).toVar();
  return vec3(
    select(none, 0.5, color.x),
    select(none, 0.5, color.y),
    select(none, 0.5, color.z),
  );
};

// A splat's longest scale in world units: blue at 1/128 and below, through
// green, to red at 1/4 and above
const sizeColor = (splat: SplatNode) => {
  const scales = splat.get("scales");
  const size = max(max(scales.x, scales.y), scales.z).mul(unit);
  const coarse = clamp(log2(size).add(7).div(5), 0, 1);
  return hueColor(
    float(1)
      .sub(coarse)
      .mul(2 / 3),
  );
};

export const tintModifier = (splat: SplatNode): SplatNode => {
  const out = splat.toVar();
  const color = mix(blockColor(splat), sizeColor(splat), tint.equal(2));
  const amount = select(tint.equal(0), 0, 0.6);
  out.get("rgb").assign(mix(splat.get("rgb"), color, amount) as never);
  return out;
};
