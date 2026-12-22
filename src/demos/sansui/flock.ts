import * as THREE from 'three';
import { clamp, lerp } from '../../core/gpu';
import type { Wake } from './cloud';

export const BIRDS = 11;
const SPAN = 0.43;
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

/**
 * Cranes. The first goes where it is shown, or wanders. The rest keep their places in
 * the skein, each a little late, and beat their wings a little after the one ahead.
 */
export class Flock {
  /** x, y, z, heading. Then pitch, roll, wing phase, how hard it is beating. */
  readonly at = new THREE.InstancedBufferAttribute(new Float32Array(BIRDS * 4), 4);
  readonly fly = new THREE.InstancedBufferAttribute(new Float32Array(BIRDS * 4), 4);
  readonly birds = Array.from({ length: BIRDS }, (_, i) => ({ x: -5 - i * 0.2, y: 0.9, z: 1 + (i % 2 ? 1 : -1) * i * 0.1, vx: 0.8, vy: 0, vz: -0.1, h: 0, roll: 0, beat: i * 0.7, hard: 1 }));
  speed = 0;
  private lead = 0.8;

  constructor() {
    this.at.setUsage(THREE.DynamicDrawUsage);
    this.fly.setUsage(THREE.DynamicDrawUsage);
  }

  /** Bring them in from off the edge of the picture. */
  enter(settled: boolean) {
    this.birds.forEach((b, i) => {
      const side = i % 2 ? 1 : -1;
      const rank = Math.ceil(i / 2);
      b.x = (settled ? -3.0 : -4.6) - rank * 0.36;
      b.z = (settled ? 0.95 : 1.6) + side * rank * 0.35;
      b.y = 0.55 + 0.02 * i;
      b.vx = 1;
      b.vz = -0.12;
      b.h = -0.1;
    });
  }

  step(dt: number, time: number, goal: THREE.Vector3 | null, low: boolean, level: number, count: number, wind: THREE.Vector2) {
    const [first] = this.birds;
    const T = time * 0.23;
    const gx = goal ? goal.x : 1.9 * Math.sin(T) + wind.x * 0.4;
    const gz = goal ? goal.z : 0.75 + 1.15 * Math.sin(T * 1.7 + 1.1);
    let dx = gx - first.x;
    let dz = gz - first.z;
    const far = Math.hypot(dx, dz);
    // A bird cannot stop. When it gets there it goes round.
    if (far < 0.42) [dx, dz] = [dx * 0.35 - dz, dz * 0.35 + dx];
    const want = Math.atan2(dz, dx);
    const turn = clamp(wrap(want - first.h) * 3.6, -3.1, 3.1) * (goal ? 1 : 0.55);
    first.h = wrap(first.h + turn * dt);
    this.lead += (clamp(goal ? 0.75 + far * 1.5 : 0.85, 0.75, 3.4) - this.lead) * (1 - Math.exp(-dt * 3.2));
    first.vx = Math.cos(first.h) * this.lead;
    first.vz = Math.sin(first.h) * this.lead;
    first.x += first.vx * dt;
    first.z += first.vz * dt;
    first.roll += (clamp(turn * 0.32, -0.85, 0.85) - first.roll) * (1 - Math.exp(-dt * 5));
    this.speed = this.lead;
    const c = Math.cos(first.h);
    const s = Math.sin(first.h);
    this.birds.forEach((b, i) => {
      const rank = Math.ceil(i / 2);
      const side = i % 2 ? 1 : -1;
      if (i) {
        const back = rank * 0.36 + 0.03 * Math.sin(time * 0.7 + i);
        const out = side * rank * 0.35 * (1 - 0.22 * Math.min(1, Math.abs(turn) / 3)) + 0.02 * Math.sin(time * 0.9 + i * 2);
        const tx = first.x - c * back - s * out;
        const tz = first.z - s * back + c * out;
        const k = 26 / (1 + rank * 0.35);
        const d = 8.2 / (1 + rank * 0.12);
        b.vx += ((tx - b.x) * k + (first.vx - b.vx) * d) * dt;
        b.vz += ((tz - b.z) * k + (first.vz - b.vz) * d) * dt;
        b.x += b.vx * dt;
        b.z += b.vz * dt;
        const h = Math.atan2(b.vz, b.vx);
        const w = wrap(h - b.h);
        b.h = wrap(b.h + w * (1 - Math.exp(-dt * 7)));
        b.roll += (clamp(w * 2.6, -0.85, 0.85) - b.roll) * (1 - Math.exp(-dt * 4));
      }
      const ty = level + (low ? 0.105 + 0.006 * rank : 0.36 + 0.022 * rank) + 0.018 * Math.sin(time * 1.1 + i * 1.7);
      b.vy += ((ty - b.y) * 16 - b.vy * 7) * dt;
      b.y += b.vy * dt;
      // They glide when they can
      const work = clamp(0.42 + b.vy * 1.8 + (Math.hypot(b.vx, b.vz) - 0.9) * 0.45 + 0.65 * Math.sin(time * 0.61 - rank * 0.5), 0.05, 1);
      b.hard += (work - b.hard) * (1 - Math.exp(-dt * 2.4));
      b.beat += dt * lerp(4.2, 9.5, b.hard);
      this.at.setXYZW(i, b.x, b.y, b.z, b.h);
      this.fly.setXYZW(i, clamp(b.vy * 0.5, -0.5, 0.5), b.roll, b.beat - rank * 0.8, i < count ? b.hard : -1);
    });
    this.at.needsUpdate = this.fly.needsUpdate = true;
  }

  /** Seven tines, more or less. */
  wakes(out: Wake[], dt: number, count: number, depth: number) {
    for (let i = 0; i < count; i++) {
      const b = this.birds[i];
      out.push({ x0: b.x - b.vx * dt, z0: b.z - b.vz * dt, x1: b.x, z1: b.z, r: 0.078, depth });
    }
  }
}

export const CRANE_VERT = /* glsl */ `
in float wing,ink; in vec4 iAt,iFly; out vec3 vP; out vec3 vN; out vec3 vK;
void main(){
  vec3 p=position,n=normal; float u=abs(wing),side=sign(wing),b=max(iFly.w,0.),A=.62*b*sin(iFly.z)+.10+.06*(1.-b),B=.80*b*sin(iFly.z-.95)-.16*(1.-b)-.05;
  // Shoulder, then wrist
  if(u>0.){ float i=min(u,.42),j=max(u-.42,0.); vec2 q=vec2(.03,0.)+.47*(i*vec2(cos(A),sin(A))+j*vec2(cos(A+B),sin(A+B))); p.z=side*q.x; p.y+=q.y; float a=side*(A+B*step(.42,u)); n.yz=mat2(cos(a),-sin(a),sin(a),cos(a))*n.yz; p.x+=.05*b*cos(iFly.z)*u*u; }
  p*=${SPAN}; float cp=cos(iFly.x),sp=sin(iFly.x),cr=cos(iFly.y),sr=sin(iFly.y),ch=cos(iAt.w),sh=sin(iAt.w);
  mat3 roll=mat3(1.,0.,0.,0.,cr,-sr,0.,sr,cr),pitch=mat3(cp,sp,0.,-sp,cp,0.,0.,0.,1.),yaw=mat3(ch,0.,sh,0.,1.,0.,-sh,0.,ch); mat3 m=yaw*pitch*roll;
  vP=m*p+iAt.xyz; vN=m*n; vK=vec3(wing,ink,0.); gl_Position=projectionMatrix*viewMatrix*vec4(vP,iFly.w<0.?1e9:1.); if(iFly.w<0.) gl_Position=vec4(2.,2.,2.,1.); }`;
