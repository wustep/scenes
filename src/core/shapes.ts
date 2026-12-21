import * as THREE from 'three';

/** Outlines wind so that material is on the left: outer loops counter-clockwise, holes clockwise. */
export type P2 = [number, number];
export type SDF = (x: number, y: number) => number;

export const circle =
  (cx: number, cy: number, r: number): SDF =>
  (x, y) =>
    Math.hypot(x - cx, y - cy) - r;

/** A bar with rounded ends whose radius tapers from ra to rb. */
export const bar = (ax: number, ay: number, bx: number, by: number, ra: number, rb = ra): SDF => {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  return (x, y) => {
    const t = Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / l2));
    return Math.hypot(x - ax - dx * t, y - ay - dy * t) - (ra + (rb - ra) * t);
  };
};

export const union =
  (k: number, ...fs: SDF[]): SDF =>
  (x, y) => {
    let d = 1e9;
    for (const f of fs) {
      const e = f(x, y);
      const h = Math.max(k - Math.abs(d - e), 0) / k;
      d = Math.min(d, e) - h * h * k * 0.25;
    }
    return d;
  };

export const cut =
  (f: SDF, ...holes: SDF[]): SDF =>
  (x, y) =>
    holes.reduce((d, h) => Math.max(d, -h(x, y)), f(x, y));

/** Traces the zero level of a distance function with marching squares, then snaps and evens out the points. */
export function trace(f: SDF, size: number, cell = 0.16, spacing = 0.16): P2[][] {
  const n = Math.ceil((size * 2) / cell) + 1;
  const at = (i: number) => -size + i * cell;
  const v = new Float32Array(n * n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) v[j * n + i] = f(at(i), at(j)) || 1e-6;
  const next = new Map<number, number>();
  const pt = new Map<number, P2>();
  const H = (i: number, j: number) => {
    const id = 2 * (j * n + i);
    if (!pt.has(id)) pt.set(id, [at(i) + (cell * v[j * n + i]) / (v[j * n + i] - v[j * n + i + 1]), at(j)]);
    return id;
  };
  const V = (i: number, j: number) => {
    const id = 2 * (j * n + i) + 1;
    if (!pt.has(id)) pt.set(id, [at(i), at(j) + (cell * v[j * n + i]) / (v[j * n + i] - v[(j + 1) * n + i])]);
    return id;
  };
  for (let j = 0; j < n - 1; j++)
    for (let i = 0; i < n - 1; i++) {
      const c =
        (v[j * n + i] < 0 ? 1 : 0) | (v[j * n + i + 1] < 0 ? 2 : 0) | (v[(j + 1) * n + i + 1] < 0 ? 4 : 0) | (v[(j + 1) * n + i] < 0 ? 8 : 0);
      if (c === 0 || c === 15) continue;
      const B = () => H(i, j);
      const T = () => H(i, j + 1);
      const L = () => V(i, j);
      const R = () => V(i + 1, j);
      const go = (a: number, b: number) => next.set(a, b);
      if (c === 1) go(B(), L());
      else if (c === 2) go(R(), B());
      else if (c === 3) go(R(), L());
      else if (c === 4) go(T(), R());
      else if (c === 5) (go(B(), L()), go(T(), R()));
      else if (c === 6) go(T(), B());
      else if (c === 7) go(T(), L());
      else if (c === 8) go(L(), T());
      else if (c === 9) go(B(), T());
      else if (c === 10) (go(R(), B()), go(L(), T()));
      else if (c === 11) go(R(), T());
      else if (c === 12) go(L(), R());
      else if (c === 13) go(B(), R());
      else go(L(), B());
    }
  const loops: P2[][] = [];
  while (next.size) {
    const start = next.keys().next().value as number;
    const loop: P2[] = [];
    let k = start;
    while (next.has(k)) {
      loop.push(pt.get(k)!);
      const m = next.get(k)!;
      next.delete(k);
      k = m;
    }
    if (loop.length > 8) loops.push(resample(loop, spacing));
  }
  for (const l of loops)
    for (const p of l)
      for (let s = 0; s < 2; s++) {
        const e = 0.004;
        const d = f(p[0], p[1]);
        const gx = (f(p[0] + e, p[1]) - d) / e;
        const gy = (f(p[0], p[1] + e) - d) / e;
        const g = gx * gx + gy * gy || 1;
        p[0] -= (d * gx) / g;
        p[1] -= (d * gy) / g;
      }
  return loops.sort((a, b) => Math.abs(area(b)) - Math.abs(area(a)));
}

const area = (l: P2[]) => l.reduce((s, p, i) => s + p[0] * l[(i + 1) % l.length][1] - l[(i + 1) % l.length][0] * p[1], 0) / 2;

function resample(l: P2[], ds: number): P2[] {
  const seg = l.map((p, i) => Math.hypot(l[(i + 1) % l.length][0] - p[0], l[(i + 1) % l.length][1] - p[1]));
  const total = seg.reduce((a, b) => a + b, 0);
  const n = Math.max(12, Math.round(total / ds));
  const out: P2[] = [];
  let i = 0;
  let acc = 0;
  for (let k = 0; k < n; k++) {
    const t = (k / n) * total;
    while (acc + seg[i] < t) acc += seg[i++];
    const f = seg[i] ? (t - acc) / seg[i] : 0;
    const a = l[i];
    const b = l[(i + 1) % l.length];
    out.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]);
  }
  return out;
}

export const ringPoints = (r: number, n: number, cx = 0, cy = 0, hole = false): P2[] => {
  const l = Array.from({ length: n }, (_, i): P2 => [cx + Math.cos((i / n) * 6.2831853) * r, cy + Math.sin((i / n) * 6.2831853) * r]);
  return hole ? l.reverse() : l;
};

/** Rounds every sharp corner of a polygon. */
export function fillet(l: P2[], r: number, seg = 5): P2[] {
  const out: P2[] = [];
  l.forEach((p, i) => {
    const a = l[(i + l.length - 1) % l.length];
    const b = l[(i + 1) % l.length];
    const u: P2 = [a[0] - p[0], a[1] - p[1]];
    const v: P2 = [b[0] - p[0], b[1] - p[1]];
    const lu = Math.hypot(...u);
    const lv = Math.hypot(...v);
    const cosA = (u[0] * v[0] + u[1] * v[1]) / (lu * lv);
    if (cosA < -0.9) return void out.push(p);
    const k = Math.min(r, lu * 0.48, lv * 0.48);
    const s: P2 = [p[0] + (u[0] / lu) * k, p[1] + (u[1] / lu) * k];
    const e: P2 = [p[0] + (v[0] / lv) * k, p[1] + (v[1] / lv) * k];
    for (let j = 0; j <= seg; j++) {
      const t = j / seg;
      const w = 1 - t;
      out.push([w * w * s[0] + 2 * w * t * p[0] + t * t * e[0], w * w * s[1] + 2 * w * t * p[1] + t * t * e[1]]);
    }
  });
  return out;
}

/** Cycloidal-looking watch teeth. */
export function gear(z: number, r: number, height = 1): P2[] {
  const a = ((2 * r) / z) * 1.08 * height;
  const prof: P2[] = [[-0.31, r - 1.1 * a], [-0.255, r], [-0.18, r + 0.58 * a], [-0.075, r + 0.95 * a], [0.075, r + 0.95 * a], [0.18, r + 0.58 * a], [0.255, r], [0.31, r - 1.1 * a]];
  const out: P2[] = [];
  for (let i = 0; i < z; i++) for (const [t, q] of prof) {
    const ang = ((i + t) / z) * 6.2831853;
    out.push([Math.cos(ang) * q, Math.sin(ang) * q]);
  }
  return out;
}

/** The openings between the spokes of a wheel. */
export function crossings(spokes: number, rim: number, hub: number, half: number, phase = 0, round = 0.35): P2[][] {
  return Array.from({ length: spokes }, (_, k) => {
    const a0 = phase + (k / spokes) * 6.2831853;
    const a1 = phase + ((k + 1) / spokes) * 6.2831853;
    const pts: P2[] = [];
    const o = Math.asin(half / rim);
    const h = Math.asin(Math.min(0.99, (half * 1.35) / hub));
    for (let i = 0; i <= 18; i++) {
      const a = a0 + o + ((a1 - a0 - 2 * o) * i) / 18;
      pts.push([Math.cos(a) * rim, Math.sin(a) * rim]);
    }
    for (let i = 0; i <= 6; i++) {
      const a = a1 - h - ((a1 - a0 - 2 * h) * i) / 6;
      pts.push([Math.cos(a) * hub, Math.sin(a) * hub]);
    }
    return fillet(pts, round).reverse();
  });
}

/**
 * Extrudes outlines from y0 to y1 with a flat polished chamfer around the top
 * edge. That chamfer catches the light, which is most of what makes metal look machined.
 */
export function extrude(loops: P2[][], y0: number, y1: number, bevel = 0.08, crease = 0.72, bottom = true): THREE.BufferGeometry {
  const pos: number[] = [];
  const nrm: number[] = [];
  const quad = (a: number[], b: number[], c: number[], d: number[], na: number[], nb: number[], nc = nb, nd = na) => {
    pos.push(...a, ...b, ...c, ...a, ...c, ...d);
    nrm.push(...na, ...nb, ...nc, ...na, ...nc, ...nd);
  };
  const inner: P2[][] = [];
  for (const l of loops) {
    const n = l.length;
    const en: P2[] = l.map((p, i) => {
      const q = l[(i + 1) % n];
      const k = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
      return [(q[1] - p[1]) / k, -(q[0] - p[0]) / k];
    });
    const vn = l.map((_, i) => {
      const a = en[(i + n - 1) % n];
      const b = en[i];
      const m = Math.hypot(a[0] + b[0], a[1] + b[1]) || 1;
      const mid: P2 = [(a[0] + b[0]) / m, (a[1] + b[1]) / m];
      const soft = a[0] * b[0] + a[1] * b[1] > crease;
      const miter = 1 / Math.max(0.45, mid[0] * b[0] + mid[1] * b[1]);
      return { mid, soft, miter };
    });
    const off = l.map((p, i): P2 => [p[0] - vn[i].mid[0] * bevel * vn[i].miter, p[1] - vn[i].mid[1] * bevel * vn[i].miter]);
    inner.push(off);
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const p = l[i];
      const q = l[j];
      const np = vn[i].soft ? vn[i].mid : en[i];
      const nq = vn[j].soft ? vn[j].mid : en[i];
      quad([p[0], y0, -p[1]], [q[0], y0, -q[1]], [q[0], y1 - bevel, -q[1]], [p[0], y1 - bevel, -p[1]], [np[0], 0, -np[1]], [nq[0], 0, -nq[1]]);
      if (bevel > 0) {
        const s = Math.SQRT1_2;
        quad([p[0], y1 - bevel, -p[1]], [q[0], y1 - bevel, -q[1]], [off[j][0], y1, -off[j][1]], [off[i][0], y1, -off[i][1]], [np[0] * s, s, -np[1] * s], [nq[0] * s, s, -nq[1] * s]);
      }
    }
  }
  const cap = (ls: P2[][], y: number, up: boolean) => {
    const v = ls.map((l) => l.map((p) => new THREE.Vector2(p[0], p[1])));
    const flat = ls.flat();
    for (const t of THREE.ShapeUtils.triangulateShape(v[0], v.slice(1))) {
      const [a, b, c] = t.map((i) => flat[i]);
      const ccw = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]) > 0;
      for (const p of ccw === up ? [a, b, c] : [a, c, b]) {
        pos.push(p[0], y, -p[1]);
        nrm.push(0, up ? 1 : -1, 0);
      }
    }
  };
  cap(inner, y1, true);
  if (bottom) cap(loops, y0, false);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  return g;
}

/** Spins a profile of [radius, y] around the y axis, with hard edges where the profile turns sharply. */
export function turn(profile: P2[], seg = 64, crease = 0.8): THREE.BufferGeometry {
  const pos: number[] = [];
  const nrm: number[] = [];
  const n = profile.length;
  const en = profile.slice(0, -1).map((p, i): P2 => {
    const q = profile[i + 1];
    const k = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
    return [(q[1] - p[1]) / k, -(q[0] - p[0]) / k];
  });
  const vn = (i: number, e: number): P2 => {
    const a = en[i - 1];
    const b = en[i];
    if (!a || !b || a[0] * b[0] + a[1] * b[1] < crease) return en[e];
    const m = Math.hypot(a[0] + b[0], a[1] + b[1]);
    return [(a[0] + b[0]) / m, (a[1] + b[1]) / m];
  };
  for (let i = 0; i < n - 1; i++) {
    const p = profile[i];
    const q = profile[i + 1];
    const np = vn(i, i);
    const nq = vn(i + 1, i);
    for (let s = 0; s < seg; s++) {
      const a = (s / seg) * 6.2831853;
      const b = ((s + 1) / seg) * 6.2831853;
      const w = (r: number, y: number, t: number) => [Math.cos(t) * r, y, -Math.sin(t) * r];
      const A = w(p[0], p[1], a);
      const B = w(p[0], p[1], b);
      const C = w(q[0], q[1], b);
      const D = w(q[0], q[1], a);
      const nA = w(np[0], np[1], a);
      const nB = w(np[0], np[1], b);
      const nC = w(nq[0], nq[1], b);
      const nD = w(nq[0], nq[1], a);
      if (p[0] > 1e-6) (pos.push(...A, ...B, ...C), nrm.push(...nA, ...nB, ...nC));
      if (q[0] > 1e-6) (pos.push(...A, ...C, ...D), nrm.push(...nA, ...nC, ...nD));
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  return g;
}
