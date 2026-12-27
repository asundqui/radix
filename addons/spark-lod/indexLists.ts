import { ArrayData, GpuArrays } from "@sparkjsdev/radix";
import type { WebGPURenderer } from "three/webgpu";

// Index lists kept for the next cuts
const FREE_LISTS = 512;

// Index lists as GpuArrays, kept between cuts so a cut allocates few textures
export class IndexLists {
  private readonly renderer: WebGPURenderer;
  private free: GpuArrays[] = [];
  private closed = false;

  constructor(renderer: WebGPURenderer) {
    this.renderer = renderer;
  }

  // indices holds whole texture rows, so it is uploaded as it is
  upload(indices: Uint32Array<ArrayBuffer>, count: number): GpuArrays {
    const { free } = this;
    // The smallest that fits, else the largest, which grows
    let best = -1;
    for (let i = 0; i < free.length; i += 1) {
      const [a, b] = [free[i].capacity, best < 0 ? 0 : free[best].capacity];
      if (best < 0 || (b >= count ? a >= count && a < b : a > b)) {
        best = i;
      }
    }
    const arrays =
      best < 0
        ? new GpuArrays({
            renderer: this.renderer,
            bundles: { indices: ArrayData.INDICES },
            capacity: count,
          })
        : free.splice(best, 1)[0];
    arrays.upload(
      new ArrayData({ count }).addBundle("indices", ArrayData.INDICES, {
        data: { index: indices },
      }),
    );
    return arrays;
  }

  // The textures move to a holder of their own, which leaves the released
  // object's list empty: drawn again, the object fails at its bind, where it
  // would draw another cut's indices
  give(arrays: GpuArrays) {
    if (this.closed || this.free.length >= FREE_LISTS) {
      arrays.dispose();
      return;
    }
    const kept: GpuArrays = new GpuArrays({
      renderer: this.renderer,
      bundles: { indices: ArrayData.INDICES },
      capacity: 0,
    });
    kept.swap(arrays);
    this.free.push(kept);
  }

  dispose() {
    this.closed = true;
    this.free.forEach((arrays) => arrays.dispose());
    this.free = [];
  }
}
