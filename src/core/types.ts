import type * as THREE from 'three';
import type { Look } from './post';

export interface Bound {
  get(): number;
  set(v: number): void;
}

/** A bounded value. `read` formats it for people; without one it shows as a share of the range. */
export interface Range extends Bound {
  min: number;
  max: number;
  read?(v: number): string;
}

/** An endless angle with a lit bead. Every scene uses it to walk its light around. */
export interface Dial extends Bound {
  kind: 'dial';
  label: string;
}

export interface Knob extends Range {
  kind: 'knob';
  label: string;
  /** Where the lit arc starts. Defaults to `min`. */
  origin?: number;
}

/** A knurled thumbwheel, for the one value in a scene that wants a long throw. */
export interface Wheel extends Range {
  kind: 'wheel';
  label: string;
  ends: [string, string];
  origin?: number;
}

/** Two coupled values under one finger. */
export interface Pad {
  kind: 'pad';
  label: string;
  x: Range;
  y: Range;
  /** Springs back here when released. */
  home?: [number, number];
}

/** Acts for as long as it is pressed. */
export interface Hold {
  kind: 'hold';
  label: string;
  set(on: boolean): void;
}

export type Control = Dial | Knob | Wheel | Pad | Hold;

/** A big choice, shown as a row of pills above the deck. */
export interface Mode {
  label: string;
  options: string[];
  get(): number;
  set(i: number): void;
}

/** A row in the scene.js popover. Rows without `set` are live read-outs. */
export interface Param {
  key: string;
  get(): number | string;
  set?(v: number): void;
  min?: number;
  max?: number;
  digits?: number;
}

export interface PointerInfo {
  type: 'down' | 'move' | 'up';
  ndc: THREE.Vector2;
  ray: THREE.Ray;
  /** Movement in CSS pixels since the last event. */
  dx: number;
  dy: number;
  dt: number;
  /** On an `up` that was not a release: a second finger came down and the drag became a pinch. */
  cancel?: boolean;
}

export interface DemoContext {
  renderer: THREE.WebGLRenderer;
  canvas: HTMLCanvasElement;
  /** Start with the twist already engaged and settled. */
  twist: boolean;
  calm: boolean;
}

export interface Demo {
  scene: THREE.Scene;
  /** Drawn sharp, after depth of field. For transparent subjects at the focal plane. */
  overlay?: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  /** Fills the frame from edge to edge, so there is nothing to lift out from behind the deck. */
  bleed?: boolean;
  look: Look;
  modes: Mode[];
  controls: Control[];
  twist: { get(): boolean; set(on: boolean): void };
  params: Param[];
  update(dt: number, time: number): void;
  /** Return true from `down` to claim the drag. Otherwise it orbits the camera. */
  pointer(p: PointerInfo): boolean;
  /** Return true to use the scroll instead of zooming. */
  scroll?(p: PointerInfo, delta: number): boolean;
  orbit(dx: number, dy: number): void;
  zoom(delta: number): void;
  resize(aspect: number): void;
  dispose(): void;
}

export interface DemoSpec {
  name: string;
  slug: string;
  hint: string;
  twistHint: string;
  twistLabel: string;
  accent: string;
  load(): Promise<(ctx: DemoContext) => Demo>;
}
