import {
  LodBlocks,
  type LodBlocksData,
  type LodBlocksOptions,
} from "./core/LodBlocks.js";
import type { LodNodesData } from "./core/LodNodes.js";
import { LodWorkers } from "./workers.js";

/** Options of buildLodBlocks: those of LodBlocks.build, on one of the add-on's workers. */
export interface BuildLodBlocksOptions extends LodBlocksOptions {
  /**
   * Whether the nodes are handed to the worker, which leaves the table empty.
   * Otherwise they are copied.
   *
   * @default false
   */
  transfer?: boolean;
  /**
   * Whether the build runs on one of the add-on's workers.
   *
   * @default true where workers are available
   */
  worker?: boolean;
  /** Stops the build, which then rejects. */
  signal?: AbortSignal;
}

/**
 * Cuts a tree into blocks on a worker, as LodBlocks.build does on the calling
 * thread. Experimental.
 *
 * @param nodes The tree's nodes, as loadLodSplats and buildLod return them.
 * @return The blocks for LodBlockSelector.addTree.
 */
export async function buildLodBlocks(
  nodes: LodNodesData,
  {
    transfer = false,
    worker = LodWorkers.available,
    signal,
    ...options
  }: BuildLodBlocksOptions = {},
): Promise<LodBlocksData> {
  signal?.throwIfAborted();
  if (!worker) {
    return LodBlocks.build(nodes, options);
  }
  if (!LodWorkers.available) {
    throw new Error("Workers are unavailable here");
  }
  return LodWorkers.call(
    "buildBlocks",
    {
      nodes: (transfer ? nodes : nodes.clone()).toTransferable(),
      ...options,
    },
    // The builder runs to its end without reading a message
    { signal, terminate: true },
  );
}
