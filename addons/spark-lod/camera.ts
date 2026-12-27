// What a cut reads of a camera, as numbers
import { SplatRenderer } from "@sparkjsdev/radix";
import * as THREE from "three/webgpu";
import type { WebGPURenderer } from "three/webgpu";

// Position, direction, the lens's x and y scales, orthographic, viewport height
export const CAMERA = 10;

const position = new THREE.Vector3();
const direction = new THREE.Vector3();
const size = new THREE.Vector2();
const headMatrix = new THREE.Matrix4();

// three's XR camera, for a camera that stands for it. While three presents
// an XR session it draws from cameras of its own, which it places under the
// app camera's parent as it renders, and it gives the app's camera the
// first eye's lens. A camera with another lens is a view of the app's own,
// read as outside a session.
export function headsetOf(renderer: WebGPURenderer, camera: THREE.Camera) {
  const xrCamera = renderer.xr.isPresenting
    ? renderer.xr.getCamera()
    : undefined;
  return xrCamera &&
    (camera === xrCamera ||
      camera.projectionMatrix.equals(xrCamera.projectionMatrix))
    ? xrCamera
    : undefined;
}

// The cut of a session is made from the head the splats are sorted from,
// the middle of the eyes, with the first eye's lens. A viewport height left
// undefined is the drawing buffer's, or the first eye's viewport's.
export function readCamera(
  renderer: WebGPURenderer,
  camera: THREE.Camera,
  viewportHeight: number | undefined,
  into: Float64Array,
) {
  const headset = headsetOf(renderer, camera);
  let head = camera.matrixWorld;
  let eye = camera;
  let height = 0;
  if (headset) {
    eye = headset.cameras[0] ?? headset;
    head = SplatRenderer.headOf(renderer, headset, headMatrix);
    height = (eye as { viewport?: THREE.Vector4 }).viewport?.w ?? 0;
  } else {
    camera.updateWorldMatrix(true, false);
    const array = camera as THREE.ArrayCamera;
    if (array.isArrayCamera && array.cameras.length > 0) {
      eye = array.cameras[0];
    }
  }
  const lens = eye.projectionMatrix.elements;
  position.setFromMatrixPosition(head).toArray(into, 0);
  direction.set(0, 0, -1).transformDirection(head).toArray(into, 3);
  into[6] = lens[0];
  into[7] = lens[5];
  into[8] = lens[15] === 1 ? 1 : 0;
  into[9] =
    viewportHeight ??
    (height > 0 ? height : renderer.getDrawingBufferSize(size).y);
}
