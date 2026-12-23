import * as THREE from 'three';
import { clamp } from './gpu';

export interface OrbitOptions {
  target: THREE.Vector3;
  radius: number;
  yaw: number;
  pitch: number;
  yawRange: number;
  pitchRange: [number, number];
  radiusRange: [number, number];
  /** How wide the subject is, in frame heights. Narrower screens than this pull back until it fits. */
  span?: number;
}

/** Seconds a camera takes to glide into place when its scene opens. */
const ARRIVE = 1.9;

/** A camera on a short leash: eased, bounded, and never upside down. */
export class Orbit {
  readonly target: THREE.Vector3;
  yaw: number;
  pitch: number;
  radius: number;
  /** How much further off than `radius` to stand, as a factor, when the scene needs the room. */
  back = 1;
  private y: number;
  private p: number;
  private r: number;
  private b = 1;
  private readonly t: THREE.Vector3;
  private readonly yaw0: number;
  private fit = 1;
  private near = 1;
  private age = matchMedia('(prefers-reduced-motion: reduce)').matches ? ARRIVE : 0;

  constructor(readonly camera: THREE.PerspectiveCamera, private o: OrbitOptions) {
    this.target = o.target.clone();
    this.t = o.target.clone();
    this.yaw = this.y = this.yaw0 = o.yaw;
    this.pitch = this.p = o.pitch;
    this.radius = this.r = o.radius;
    this.step(0);
  }

  drag(dx: number, dy: number) {
    this.yaw = clamp(this.yaw - dx * 0.005, this.yaw0 - this.o.yawRange, this.yaw0 + this.o.yawRange);
    this.pitch = clamp(this.pitch + dy * 0.004, this.o.pitchRange[0], this.o.pitchRange[1]);
  }

  zoom(d: number) {
    this.radius = clamp(this.radius * Math.exp(d * 0.0012), this.o.radiusRange[0], this.o.radiusRange[1]);
  }

  /** Pull back on narrow screens so the subject still fits. */
  resize(aspect: number) {
    this.camera.aspect = aspect;
    const span = this.o.span ?? 1.25;
    this.fit = aspect < span ? Math.pow(span / aspect, 0.92) : 1;
    this.camera.updateProjectionMatrix();
  }

  /** Jump to the current goal with no easing. */
  snap() {
    this.y = this.yaw;
    this.p = this.pitch;
    this.r = this.radius;
    this.b = this.back;
    this.t.copy(this.target);
    this.step(0);
  }

  step(dt: number) {
    const k = 1 - Math.exp(-dt * 5);
    this.y += (this.yaw - this.y) * k;
    this.p += (this.pitch - this.p) * k;
    this.r += (this.radius - this.r) * k;
    this.b += (this.back - this.b) * k;
    this.t.lerp(this.target, k);
    this.age += dt;
    const off = (1 - clamp(this.age / ARRIVE)) ** 3;
    this.near = 1 + off * 0.16;
    const r = this.distance;
    const y = this.y - off * 0.14;
    const p = this.p + off * 0.05;
    const c = Math.cos(p);
    this.camera.position.set(this.t.x + Math.sin(y) * c * r, this.t.y + Math.sin(p) * r, this.t.z + Math.cos(y) * c * r);
    this.camera.lookAt(this.t);
    this.camera.updateMatrixWorld();
  }

  get distance() {
    return this.r * this.b * this.fit * this.near;
  }
}
