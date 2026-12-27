import * as THREE from "three";

export interface Credit {
  title: string;
  author: string;
  url?: string;
}

// A splat file that is loaded whole, and how the page places and enters it
export interface Asset {
  label: string;
  url: string;
  credit?: Credit;
  // Trained with the 3DGS screen-space dilation: pre-blur instead of blur
  preBlur?: boolean;
  sky?: boolean;
  // Stored y-up: no half turn about x
  upright?: boolean;
  // The ground normal after the flip, turned to +y
  up?: [number, number, number];
  position?: [number, number, number];
  // Where the camera starts, in world units
  view: {
    position: [number, number, number];
    target: [number, number, number];
    fov: number;
  };
}

const ROOT = "https://storage.googleapis.com/forge-dev-public/asundqui";
const VINCENT_WOO = "Vincent Woo";

export const ASSETS: Record<string, Asset> = {
  sutro: {
    label: "Sutro Tower (2M)",
    url: `${ROOT}/rad/260217/sutro_2m-lod.rad`,
    sky: true,
    view: { position: [0, 1.5, -1.2], target: [0, 1.5, 0], fov: 60 },
    credit: {
      title: "Sutro Tower",
      url: "https://vincentwoo.com/2025/02/18/sutro-tower-in-3d/",
      author: "Vincent Woo and Daylen Yang",
    },
  },
  garden: {
    label: "Garden (5.8M)",
    url: `${ROOT}/test/260411/garden-lod.rad`,
    preBlur: true,
    sky: true,
    up: [-0.01, 0.877, 0.48],
    view: {
      position: [-3.15, 0.43, 0.36],
      target: [1.5, -2.81, -0.36],
      fov: 50,
    },
  },
  bicycle: {
    label: "Bicycle (6.1M)",
    url: `${ROOT}/test/260411/bicycle-lod.rad`,
    preBlur: true,
    sky: true,
    up: [-0.015, 0.97, 0.244],
    view: { position: [-3.5, 0.9, 0], target: [0, -0.7, 0], fov: 55 },
  },
  spaceship: {
    label: "Cozy spaceship (5.8M)",
    url: `${ROOT}/rad/260217/cozy-spaceship_2-lod.rad`,
    upright: true,
    position: [0, -6.5, 0],
    view: { position: [0, 0, 0], target: [0, 0, -1], fov: 75 },
    credit: {
      title: "Cozy Spaceship",
      author: "Britt Casado, with World Labs Marble",
    },
  },
  "haunted-house": {
    label: "Haunted house (2.5M)",
    url: `${ROOT}/test/260409/haunted-house-lod.rad`,
    view: { position: [0, 0, 0], target: [0, 0, -1], fov: 75 },
    credit: { title: "Haunted house", author: "Ian Curtis" },
  },
  // Without a tree, which is built in the page
  grace: {
    label: "Grace interior (10M, builds a tree)",
    url: `${ROOT}/radix/261009/rdx/grace-interior-10m.rdx`,
    view: { position: [-14, 8, -3], target: [-4, 8, -3], fov: 60 },
    credit: {
      title: "Grace Cathedral",
      url: "https://vincentwoo.com/3d/grace_cathedral/",
      author: VINCENT_WOO,
    },
  },
};

export const creditHtml = ({ title, url, author }: Credit) =>
  `${url ? `<a href="${url}" target="_blank" rel="noopener">${title}</a>` : title} by ${author}`;

// The half turn of a y-down file, then the up correction
export function assetRotation({ up, upright }: Partial<Asset>) {
  const stored = upright
    ? new THREE.Quaternion()
    : new THREE.Quaternion(1, 0, 0, 0);
  return up
    ? new THREE.Quaternion()
        .setFromUnitVectors(
          new THREE.Vector3(...up).normalize(),
          new THREE.Vector3(0, 1, 0),
        )
        .multiply(stored)
    : stored;
}
