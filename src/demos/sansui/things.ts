import * as THREE from 'three';
import { clamp, rng, smooth } from '../../core/gpu';
import { TINE } from './bed';

/*
 * Everything that stands on the gravel or flies over it.
 */

// ---- Noise, for shaping stone

const hash = (x: number, y: number, z: number) => {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 1440670441);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};
const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
function noise(x: number, y: number, z: number) {
  const i = Math.floor(x), j = Math.floor(y), k = Math.floor(z);
  const u = fade(x - i), v = fade(y - j), w = fade(z - k);
  const row = (b: number, c: number) => hash(i, j + b, k + c) * (1 - u) + hash(i + 1, j + b, k + c) * u;
  return (row(0, 0) * (1 - v) + row(1, 0) * v) * (1 - w) + (row(0, 1) * (1 - v) + row(1, 1) * v) * w;
}
/** Sharp-backed noise: ridges, not hills. */
const ridge = (x: number, y: number, z: number, n: number) => {
  let s = 0, a = 0.5, w = 1;
  for (let i = 0; i < n; i++) {
    const r = (1 - Math.abs(noise(x, y, z) * 2 - 1)) ** 2 * w;
    s += r * a;
    w = clamp(r * 1.6);
    a *= 0.5;
    [x, y, z] = [y * 2.07 + 5.2, z * 2.07 + 1.3, x * 2.07 + 9.1];
  }
  return s;
};

export interface StoneSpec {
  x: number;
  z: number;
  r: number;
  h: number;
  /** Which way it leans, and how far. */
  lean: [number, number];
  /** How steeply its sides close in. */
  taper: number;
  seed: number;
  /** The moss it stands in: where its middle is from the stone's, how wide, and a number to wobble by. */
  isle: [number, number, number, number];
}

/** Split and weathered rather than rounded, and just as much a mountain as a stone. */
export function stone({ r, h, lean, taper, seed }: StoneSpec) {
  const rand = rng(seed * 7919);
  const planes: [number, number, number, number][] = [];
  for (let i = 0; i < 9; i++) {
    const a = ((i + 0.7 * rand()) / 9) * Math.PI * 2;
    const up = taper * (0.55 + 0.9 * rand());
    const l = Math.hypot(1, up);
    planes.push([Math.cos(a) / l, up / l, Math.sin(a) / l, (0.82 + 0.3 * rand()) / l]);
  }
  for (let i = 0; i < 5; i++) {
    const a = rand() * Math.PI * 2;
    const t = 0.35 + 0.8 * rand();
    planes.push([Math.cos(a) * Math.sin(t), Math.cos(t), Math.sin(a) * Math.sin(t), 0.74 + 0.22 * rand()]);
  }
  const NA = 176;
  const NB = 92;
  const row = NA + 1;
  const pos = new Float32Array(row * (NB + 1) * 3);
  const uv = new Float32Array(row * (NB + 1) * 2);
  const tilt = [0.32 * (rand() - 0.5), 0.94, 0.5 * (rand() - 0.5)];
  for (let j = 0; j < NB; j++) {
    // From just under the gravel up to the summit
    const e = -0.16 + (Math.PI / 2 + 0.16) * (j / NB) ** 0.92;
    for (let i = 0; i < NA; i++) {
      const k = (j * row + i) * 3;
      const a = (i / NA) * Math.PI * 2;
      const dx = Math.cos(e) * Math.cos(a), dy = Math.sin(e), dz = Math.cos(e) * Math.sin(a);
      let sum = 0;
      for (const [x, y, z, d] of planes) {
        const c = dx * x + dy * y + dz * z;
        if (c > 0.02) sum += Math.exp((-d / c) * 38);
      }
      let l = Math.min(1.5, -Math.log(sum) / 38);
      const px = dx * l, py = dy * l, pz = dz * l;
      const big = ridge(px * 1.5 + seed, py * 1.1, pz * 1.5, 5);
      const bed = px * tilt[0] + py * tilt[1] + pz * tilt[2] + 0.12 * noise(px * 2.4, py * 2.4 + seed, pz * 2.4);
      const strata = Math.abs(((bed * 9.5) % 1 + 1) % 1 - 0.5) * 2;
      l *= 0.9 + 0.24 * big + 0.011 * smooth(0.1, 0.7, strata) + 0.05 * (ridge(px * 4.1 + 3, py * 3.2 * (h / r) * 0.5, pz * 4.1 + seed, 3) - 0.4) + 0.02 * (noise(px * 17, py * 17, pz * 17) - 0.5);
      const y = dy * l;
      pos[k] = (dx * l + lean[0] * Math.max(y, 0)) * r;
      pos[k + 1] = y * h * 1.06;
      pos[k + 2] = (dz * l + lean[1] * Math.max(y, 0)) * r;
    }
  }
  for (let c = 0; c < 3; c++) {
    let s = 0;
    for (let i = 0; i < NA; i++) s += pos[((NB - 1) * row + i) * 3 + c];
    for (let i = 0; i <= NA; i++) pos[(NB * row + i) * 3 + c] = s / NA;
    for (let j = 0; j < NB; j++) pos[(j * row + NA) * 3 + c] = pos[j * row * 3 + c];
  }
  const idx: number[] = [];
  for (let j = 0; j < NB; j++) for (let i = 0; i < NA; i++) {
    const a = j * row + i, b = a + 1;
    idx.push(a, a + row, b);
    if (j < NB - 1) idx.push(b, a + row, b + row);
  }
  for (let j = 0, k = 0; j <= NB; j++) for (let i = 0; i <= NA; i++, k += 2) (uv[k] = i / NA), (uv[k + 1] = j / NB);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  g.computeBoundingSphere();
  // Close the seam and the summit
  const n = g.getAttribute('normal').array as Float32Array;
  const sum = [0, 0, 0];
  for (let j = 0; j < NB; j++) for (let c = 0; c < 3; c++) {
    const p = (j * row) * 3 + c, q = (j * row + NA) * 3 + c;
    n[p] = n[q] = (n[p] + n[q]) / 2;
  }
  for (let i = 0; i <= NA; i++) for (let c = 0; c < 3; c++) sum[c] += n[(NB * row + i) * 3 + c];
  const len = Math.hypot(...sum);
  for (let i = 0; i <= NA; i++) for (let c = 0; c < 3; c++) n[(NB * row + i) * 3 + c] = sum[c] / len;
  // Its outline where it meets the ground, as a circle with two corrections
  let a0 = 0, c2 = 0, s2 = 0, c3 = 0, s3 = 0;
  const waist = Array.from({ length: NA }, (_, i) => {
    let m = 0;
    for (let j = 0; j < NB; j++) {
      const k = (j * row + i) * 3;
      if (pos[k + 1] > -0.03 && pos[k + 1] < 0.1) m = Math.max(m, Math.hypot(pos[k], pos[k + 2]));
    }
    return m;
  });
  waist.forEach((m, i) => {
    const t = (i / NA) * Math.PI * 2;
    a0 += m / NA;
    c2 += (2 * m * Math.cos(2 * t)) / NA;
    s2 += (2 * m * Math.sin(2 * t)) / NA;
    c3 += (2 * m * Math.cos(3 * t)) / NA;
    s3 += (2 * m * Math.sin(3 * t)) / NA;
  });
  const lump = new THREE.Vector4(Math.hypot(c2, s2) / a0, Math.atan2(-s2, c2), Math.hypot(c3, s3) / a0, Math.atan2(-s3, c3));
  return { geometry: g, radius: a0, lump, waist: (t: number) => waist[((Math.round((t / (Math.PI * 2)) * NA) % NA) + NA) % NA] };
}

/** Moss around the foot of a stone: a low bank, and the tufts that grow on it. */
export function moss(waist: (t: number) => number, seed: number, isle: THREE.Vector4, tufts: number) {
  const rand = rng(seed * 104729);
  // Its outline is one the rake knows about too, so the rings go round it. See `rim`.
  const outside = (x: number, z: number) => {
    x -= isle.x;
    z -= isle.y;
    const a = Math.atan2(z, x);
    return Math.hypot(x, z) - isle.z * (1 + 0.09 * Math.cos(2 * a + isle.w) + 0.06 * Math.cos(3 * a + isle.w * 1.7) + 0.035 * Math.cos(5 * a + isle.w * 2.9));
  };
  const TURN = 720;
  const widths = Float32Array.from({ length: TURN }, (_, i) => {
    const t = (i / TURN) * Math.PI * 2;
    let a = 0;
    let b = isle.z * 2.4;
    for (let k = 0; k < 18; k++) {
      const m = (a + b) / 2;
      if (outside(Math.cos(t) * m, Math.sin(t) * m) < 0) a = m;
      else b = m;
    }
    return Math.max(0, a - waist(t));
  });
  const w = (t: number) => widths[((Math.round((t / (Math.PI * 2)) * TURN) % TURN) + TURN) % TURN];
  const wide = widths.reduce((m, v) => Math.max(m, v), 0);
  const lift = (t: number, k: number) => {
    const d = w(t);
    return d < 0.004 ? -0.03 : Math.min(0.075, 0.42 * d) * Math.sqrt(Math.max(0, 1 - k * k)) * (0.6 + 0.9 * noise(Math.cos(t) * 9, Math.sin(t) * 9, k * 3 + seed)) - 0.014 + 0.022 * smooth(0.02, 0.09, d);
  };
  const NA = 180;
  const NB = 11;
  const pos = new Float32Array(NA * NB * 3);
  const idx: number[] = [];
  for (let j = 0, k = 0; j < NB; j++) for (let i = 0; i < NA; i++, k += 3) {
    const t = (i / NA) * Math.PI * 2;
    // The last ring is a skirt: a cushion sits on the gravel, it does not sink into it
    const skirt = j === NB - 1;
    const q = Math.min(1, j / (NB - 2));
    const r = waist(t) - 0.07 + (w(t) + 0.07) * q + (skirt ? 0.006 : 0);
    pos[k] = Math.cos(t) * r;
    pos[k + 1] = skirt ? -0.035 : lift(t, q);
    pos[k + 2] = Math.sin(t) * r;
    if (j < NB - 1) {
      const a = j * NA + i, b = j * NA + ((i + 1) % NA);
      idx.push(a, b, a + NA, b, b + NA, a + NA);
    }
  }
  const bank = new THREE.BufferGeometry();
  bank.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  bank.setIndex(idx);
  bank.computeVertexNormals();
  // x, y, z and a random number for each tuft
  const at: number[] = [];
  for (let n = 0; n < tufts * 6 && at.length < tufts * 4; n++) {
    const t = rand() * Math.PI * 2;
    const d = w(t);
    if (rand() * wide > d) continue;
    const q = Math.sqrt(rand());
    const r = waist(t) - 0.05 + (d + 0.055) * q;
    at.push(Math.cos(t) * r, lift(t, Math.min(1, q)) - 0.004, Math.sin(t) * r, rand());
  }
  return { bank, at };
}

/** Six blades, leaning out. */
export function tuft() {
  const pos: number[] = [];
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2 + (i % 2) * 0.3;
    const c = Math.cos(a), s = Math.sin(a);
    const out = i % 2 ? 0.62 : 0.3;
    const w = 0.13;
    pos.push(-s * w, 0, c * w, s * w, 0, -c * w, c * out, 1 - 0.25 * (i % 3) * 0.6, s * out);
  }
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  return g;
}

/** A seven-pointed leaf with a stalk, curling at the tips. z of the uv says how far out. */
export function momiji() {
  const pos: number[] = [0, 0, 0];
  const n = 168;
  for (let i = 0; i <= n; i++) {
    const t = (i / n) * Math.PI * 2;
    let r = 0.13;
    for (let k = -3; k <= 3; k++) {
      const c = k * 0.74;
      const d = Math.atan2(Math.sin(t - c), Math.cos(t - c));
      const long = [1, 0.95, 0.78, 0.5][Math.abs(k)];
      const saw = 0.94 + 0.06 * Math.abs(((Math.abs(d) * 26) % 2) - 1);
      r = Math.max(r, long * saw * Math.max(0, 1 - Math.pow(Math.abs(d) / 0.33, 0.8)) + 0.16 * Math.exp(-(d * d) / 0.12));
    }
    if (Math.abs(Math.atan2(Math.sin(t - Math.PI), Math.cos(t - Math.PI))) < 0.035) r = 0.62;
    pos.push(Math.sin(t) * r, 0.16 * r * r - 0.05 * r, Math.cos(t) * r);
  }
  const idx: number[] = [];
  for (let i = 1; i <= n; i++) idx.push(0, i, i + 1);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

function join(parts: { g: THREE.BufferGeometry; tag: number }[]) {
  const pos: number[] = [], nrm: number[] = [], tag: number[] = [], idx: number[] = [];
  for (const { g, tag: t } of parts) {
    const base = pos.length / 3;
    const p = g.getAttribute('position'), n = g.getAttribute('normal');
    for (let i = 0; i < p.count; i++) {
      pos.push(p.getX(i), p.getY(i), p.getZ(i));
      nrm.push(n.getX(i), n.getY(i), n.getZ(i));
      tag.push(t);
    }
    const ix = g.getIndex();
    if (ix) for (let i = 0; i < ix.count; i++) idx.push(base + ix.getX(i));
    else for (let i = 0; i < p.count; i++) idx.push(base + i);
    g.dispose();
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('tag', new THREE.Float32BufferAttribute(tag, 1));
  g.setIndex(idx);
  return g;
}

const rod = (r0: number, r1: number, a: THREE.Vector3, b: THREE.Vector3, seg = 14) => {
  const d = b.clone().sub(a);
  const g = new THREE.CylinderGeometry(r1, r0, d.length(), seg, 1);
  g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.normalize()));
  return g.translate((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
};

/** A garden rake, head along z, drawn along x. The tag says which piece of wood each point belongs to. */
export function rake(tines: number) {
  const v = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  const half = (tines * TINE) / 2 + 0.015;
  const parts = [] as { g: THREE.BufferGeometry; tag: number }[];
  const bar = new THREE.BoxGeometry(0.046, 0.05, half * 2, 1, 1, 1).translate(0, 0.088, 0);
  parts.push({ g: bar, tag: 1 });
  for (let i = 0; i < tines; i++) {
    const z = (i - (tines - 1) / 2) * TINE;
    // Chisel-shaped, broad across the pull
    const g = new THREE.CylinderGeometry(0.030, 0.011, 0.098, 4, 1).rotateY(Math.PI / 4).scale(0.62, 1, 1.0).translate(0, 0.022, z).toNonIndexed();
    g.computeVertexNormals();
    parts.push({ g, tag: 2 + i * 0.13 });
  }
  const neck = v(0.015, 0.1, 0);
  const end = v(1.42, 1.06, 0);
  parts.push({ g: rod(0.0185, 0.015, neck, end, 18), tag: 5 });
  const mid = neck.clone().lerp(end, 0.17);
  for (const s of [-1, 1]) parts.push({ g: rod(0.0095, 0.0085, v(0.005, 0.1, s * half * 0.62), mid, 10), tag: 6 + s * 0.4 });
  parts.push({ g: rod(0.0215, 0.0215, neck.clone().lerp(end, 0.155), neck.clone().lerp(end, 0.187), 18), tag: 9 });
  const g = join(parts);
  return g;
}

/**
 * A red-crowned crane in flight, facing +x, one unit from tip to tip.
 * `wing` is how far along the wing a point is (signed), `ink` is how black, `red` the crown.
 */
export function crane() {
  const pos: number[] = [], wing: number[] = [], ink: number[] = [], idx: number[] = [];
  const add = (x: number, y: number, z: number, w: number, k: number) => {
    pos.push(x, y, z);
    wing.push(w);
    ink.push(k);
    return pos.length / 3 - 1;
  };
  // Beak to toe: x, height, radius, how black
  const line: [number, number, number, number][] = [
    [0.505, 0.012, 0.0008, 0.55], [0.43, 0.014, 0.0055, 0.55], [0.418, 0.0155, 0.0105, 2], [0.395, 0.016, 0.0125, 0], [0.37, 0.013, 0.0098, 1], [0.31, 0.004, 0.0082, 1], [0.24, -0.004, 0.0098, 1], [0.185, -0.004, 0.018, 0.4], [0.15, -0.003, 0.03, 0],
    [0.09, -0.004, 0.043, 0], [0.02, -0.006, 0.046, 0], [-0.06, -0.004, 0.036, 0], [-0.13, 0, 0.02, 0], [-0.19, 0.003, 0.009, 0], [-0.2, 0.002, 0.0055, 1], [-0.3, -0.002, 0.0042, 1], [-0.375, -0.004, 0.0045, 1], [-0.4, -0.004, 0.0006, 1],
  ];
  const seg = 10;
  line.forEach(([x, y, r, k], j) => {
    for (let i = 0; i < seg; i++) {
      const a = (i / seg) * Math.PI * 2;
      add(x, y + Math.sin(a) * r * 0.92, Math.cos(a) * r, 0, k);
      if (j) {
        const b = (j - 1) * seg, c = j * seg, n = (i + 1) % seg;
        idx.push(b + i, c + i, b + n, b + n, c + i, c + n);
      }
    }
  });
  // Wings: a cambered sheet that breaks into fingers
  const NS = 26;
  const NC = 7;
  for (const s of [1, -1]) {
    const row = (u: number, k: number, finger = 0) => {
      const lead = 0.12 + 0.055 * Math.sin(Math.min(1, u * 1.6) * Math.PI * 0.62) - 0.16 * Math.max(0, u - 0.42) ** 1.35;
      const chord = (0.175 - 0.035 * u) * (1 - 0.18 * smooth(0.6, 1, u));
      return [lead - chord * k - finger, 0.02 + 0.02 * Math.sin(Math.min(1, k * 1.25) * Math.PI) * (1 - 0.6 * u), s * (0.03 + 0.47 * u)] as const;
    };
    const base = pos.length / 3;
    const U = 0.74;
    for (let i = 0; i <= NS; i++) for (let j = 0; j <= NC; j++) {
      const u = (i / NS) * U, k = j / NC;
      const [x, y, z] = row(u, k);
      // The inner flight feathers are the black ones
      add(x - (j === NC ? 0.012 * Math.abs(((i * 0.9) % 2) - 1) : 0), y, z, s * u, smooth(0.52, 0.6, k) * smooth(0.5, 0.36, u));
      if (i && j) {
        const a = base + (i - 1) * (NC + 1) + j - 1, b = a + NC + 1;
        if (s > 0) idx.push(a, a + 1, b, b, a + 1, b + 1);
        else idx.push(a, b, a + 1, b, b + 1, a + 1);
      }
    }
    for (let f = 0; f < 8; f++) {
      const k0 = f / 8, k1 = (f + 0.94) / 8;
      const reach = 1 - 0.018 * f * f * 0.42;
      const splay = 0.012 * f;
      const a = [row(U - 0.02, k0), row(U - 0.02, k1)];
      const m = [row((U + reach) / 2, k0 + 0.012, splay * 0.5), row((U + reach) / 2, k1 - 0.012, splay * 0.5)];
      const t = row(reach, (k0 + k1) / 2, splay * 1.5);
      const lift = 0.004 * (7 - f);
      const i0 = add(a[0][0], a[0][1], a[0][2], s * (U - 0.02), 0), i1 = add(a[1][0], a[1][1], a[1][2], s * (U - 0.02), 0);
      const i2 = add(m[0][0], m[0][1] + lift * 0.4, m[0][2], (s * (U + reach)) / 2, 0), i3 = add(m[1][0], m[1][1] + lift * 0.4, m[1][2], (s * (U + reach)) / 2, 0);
      const i4 = add(t[0], t[1] + lift, t[2], s * reach, 0);
      const tri = s > 0 ? [i0, i1, i2, i2, i1, i3, i2, i3, i4] : [i0, i2, i1, i2, i3, i1, i2, i4, i3];
      idx.push(...tri);
    }
  }
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('wing', new THREE.Float32BufferAttribute(wing, 1));
  g.setAttribute('ink', new THREE.Float32BufferAttribute(ink, 1));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}
