/*
 * A two-dimensional spectral ray tracer for things standing on a bench.
 *
 * Each ray carries a wavelength, a power, and its differentials: how its position
 * and direction change with its place in the beam. Those give the local width of
 * the beam at every point, so light can be drawn as overlapping ribbons that
 * thin out as they spread and blaze where they cross, with no stepping.
 */

export const GLASS = 0;
export const MIRROR = 1;
export const BLACK = 2;
export const GRATING = 3;

/** A flat side from a to b, or the part of a circle on one side of its centre. */
export interface Surface {
  kind: number;
  ax: number;
  az: number;
  bx: number;
  bz: number;
  /** Radius, or 0 for a flat side. Arcs are centred on (ax, 0), face `side`, and reach to |z| = bz. */
  r: number;
  side: number;
}

export interface Body {
  x: number;
  z: number;
  a: number;
  surfaces: Surface[];
  /** Everything fits inside this radius. */
  reach: number;
}

export const flat = (kind: number, ax: number, az: number, bx: number, bz: number): Surface => ({ kind, ax, az, bx, bz, r: 0, side: 0 });
export const arc = (kind: number, cx: number, r: number, side: number, half: number): Surface => ({ kind, ax: cx, az: 0, bx: 0, bz: half, r, side });

/** n = A + B / wavelength^2, in micrometres, from the index at 587.6 nm and the Abbe number. */
export function cauchy(nd: number, abbe: number): [number, number] {
  const b = (nd - 1) / (abbe * 1.9103);
  return [nd - 2.8963 * b, b];
}

/** Numbers stored per ribbon: ends, half widths, times, colour, inside flag, and the surface tangents at each end. */
export const STRIDE = 16;

const DEEP = 17;
const FRAME = 13;

export class Tracer {
  readonly out: Float32Array;
  readonly capacity: number;
  count = 0;
  bodies: Body[] = [];
  /** Lines per micrometre on the grating. */
  lines = 0.6;
  /** Rays dimmer than this fraction are dropped. */
  floor = 0.004;
  bound = 9;
  /** How much of the Fresnel reflection survives the coating on the glass. */
  coating = 0.4;
  private stack = new Float64Array(FRAME * 64);
  private c: number[] = [];
  private s: number[] = [];

  constructor(capacity = 16000) {
    this.capacity = capacity;
    this.out = new Float32Array(capacity * STRIDE);
  }

  begin() {
    this.count = 0;
    this.bodies.forEach((b, i) => {
      this.c[i] = Math.cos(b.a);
      this.s[i] = Math.sin(b.a);
    });
  }

  /**
   * Follows one ray to its end, and every ray that splits off it.
   * `dp` is how far apart neighbouring rays start, `dd` how much they diverge.
   */
  ray(um: number, index: (body: number) => [number, number], r: number, g: number, b: number, x: number, z: number, dx: number, dz: number, dp: number, dd: number) {
    const st = this.stack;
    const inv = 1 / (um * um);
    let top = 0;
    const push = (px: number, pz: number, ux: number, uz: number, dpx: number, dpz: number, ddx: number, ddz: number, pw: number, t: number, inside: number, deep: number, tan: number) => {
      if (top >= 64) return;
      const o = top++ * FRAME;
      st[o] = px;
      st[o + 1] = pz;
      st[o + 2] = ux;
      st[o + 3] = uz;
      st[o + 4] = dpx;
      st[o + 5] = dpz;
      st[o + 6] = ddx;
      st[o + 7] = ddz;
      st[o + 8] = pw;
      st[o + 9] = t;
      st[o + 10] = inside;
      st[o + 11] = deep;
      st[o + 12] = tan;
    };
    push(x, z, dx, dz, -dz * dp, dx * dp, -dz * dd, dx * dd, 1, 0, -1, 0, Math.atan2(dx, -dz));

    while (top > 0) {
      const o = --top * FRAME;
      let px = st[o];
      let pz = st[o + 1];
      let ux = st[o + 2];
      let uz = st[o + 3];
      let dpx = st[o + 4];
      let dpz = st[o + 5];
      let ddx = st[o + 6];
      let ddz = st[o + 7];
      let pw = st[o + 8];
      let time = st[o + 9];
      let inside = st[o + 10];
      let deep = st[o + 11];
      let tan = st[o + 12];

      while (deep++ < DEEP && pw > this.floor) {
        // Nearest surface. Inside glass, only its own walls count.
        let best = 1e9;
        let nx = 0;
        let nz = 0;
        let who = -1;
        let what = -1;
        let radius = 0;
        for (let i = 0; i < this.bodies.length; i++) {
          if (inside >= 0 && i !== inside) continue;
          const bd = this.bodies[i];
          const ex = px - bd.x;
          const ez = pz - bd.z;
          if (inside < 0) {
            const bb = ex * ux + ez * uz;
            if (ex * ex + ez * ez - bb * bb > bd.reach * bd.reach || bb > bd.reach) continue;
          }
          const c = this.c[i];
          const s = this.s[i];
          const lx = c * ex + s * ez;
          const lz = -s * ex + c * ez;
          const vx = c * ux + s * uz;
          const vz = -s * ux + c * uz;
          for (const f of bd.surfaces) {
            if (f.r === 0) {
              const wx = f.bx - f.ax;
              const wz = f.bz - f.az;
              const den = vx * wz - vz * wx;
              if (Math.abs(den) < 1e-9) continue;
              const qx = f.ax - lx;
              const qz = f.az - lz;
              const t = (qx * wz - qz * wx) / den;
              if (t < 1e-5 || t >= best) continue;
              const u = (qx * vz - qz * vx) / den;
              if (u < 0 || u > 1) continue;
              const l = Math.hypot(wx, wz);
              const mx = wz / l;
              const mz = -wx / l;
              best = t;
              nx = c * mx - s * mz;
              nz = s * mx + c * mz;
              who = i;
              what = f.kind;
              radius = 0;
            } else {
              const qx = lx - f.ax;
              const bq = qx * vx + lz * vz;
              const h = bq * bq - (qx * qx + lz * lz - f.r * f.r);
              if (h < 0) continue;
              const rt = Math.sqrt(h);
              for (const t of [-bq - rt, -bq + rt]) {
                if (t < 1e-5 || t >= best) continue;
                const hx = qx + vx * t;
                const hz = lz + vz * t;
                if (hx * f.side <= 0 || Math.abs(hz) > f.bz) continue;
                best = t;
                nx = (c * hx - s * hz) / f.r;
                nz = (s * hx + c * hz) / f.r;
                who = i;
                what = f.kind;
                radius = f.r;
              }
            }
          }
        }

        const gone = who < 0;
        if (gone) best = this.bound * 2;
        const material = inside >= 0 ? index(inside) : null;
        const n1 = material ? material[0] + material[1] * inv : 1;
        const group = material ? material[0] + 3 * material[1] * inv : 1;
        const ex = px + ux * best;
        const ez = pz + uz * best;
        const t1 = time + best * group;
        const tanEnd = gone ? Math.atan2(ux, -uz) : Math.atan2(nx, -nz);
        // Signed width across the ray, at both ends
        const w0 = -dpx * uz + dpz * ux;
        const w1 = -(dpx + best * ddx) * uz + (dpz + best * ddz) * ux;
        this.emit(px, pz, ex, ez, w0, w1, time, t1, r * pw, g * pw, b * pw, inside >= 0 ? 1 : 0, tan, tanEnd);
        if (gone || what === BLACK) break;

        // Carry the differentials to the surface
        dpx += best * ddx;
        dpz += best * ddz;
        let dn = ux * nx + uz * nz;
        const dt = -(dpx * nx + dpz * nz) / dn;
        dpx += dt * ux;
        dpz += dt * uz;
        let dnx = 0;
        let dnz = 0;
        if (radius) {
          dnx = dpx / radius;
          dnz = dpz / radius;
        }
        if (dn > 0) {
          nx = -nx;
          nz = -nz;
          dnx = -dnx;
          dnz = -dnz;
          dn = -dn;
        }
        px = ex;
        pz = ez;
        time = t1;
        tan = tanEnd;
        const ddn = ddx * nx + ddz * nz + ux * dnx + uz * dnz;

        const rx = ux - 2 * dn * nx;
        const rz = uz - 2 * dn * nz;
        const rdx = ddx - 2 * (dn * dnx + ddn * nx);
        const rdz = ddz - 2 * (dn * dnz + ddn * nz);

        if (what === MIRROR) {
          ux = rx;
          uz = rz;
          ddx = rdx;
          ddz = rdz;
          pw *= 0.95;
          continue;
        }

        if (what === GRATING) {
          // Angles are measured along the surface: sin(out) = sin(in) + order * lines * wavelength
          const tx = -nz;
          const tz = nx;
          const si = ux * tx + uz * tz;
          const dsi = ddx * tx + ddz * tz;
          for (const [m, eff] of ORDERS) {
            const so = si + m * this.lines * um;
            if (Math.abs(so) > 0.985) continue;
            const co = Math.sqrt(1 - so * so);
            const dco = (-so * dsi) / co;
            push(px, pz, tx * so - nx * co, tz * so - nz * co, dpx, dpz, tx * dsi - nx * dco, tz * dsi - nz * dco, pw * eff, time, inside, deep, tan);
          }
          break;
        }

        // Glass: Snell for the direction, Fresnel for the split
        const into = inside < 0;
        const m2 = into ? index(who) : null;
        const n2 = m2 ? m2[0] + m2[1] * inv : 1;
        const eta = n1 / n2;
        const ci = -dn;
        const k = 1 - eta * eta * (1 - ci * ci);
        let refl = 1;
        if (k > 0) {
          const ct = Math.sqrt(k);
          const rs = (n1 * ci - n2 * ct) / (n1 * ci + n2 * ct);
          const rp = (n1 * ct - n2 * ci) / (n1 * ct + n2 * ci);
          refl = ((rs * rs + rp * rp) / 2) * this.coating;
          const mu = eta * dn + ct;
          const dmu = (eta - (eta * eta * dn) / -ct) * ddn;
          const tx = eta * ux - mu * nx;
          const tz = eta * uz - mu * nz;
          const tdx = eta * ddx - (mu * dnx + dmu * nx);
          const tdz = eta * ddz - (mu * dnz + dmu * nz);
          if (pw * refl > this.floor * 3 && deep < 7) push(px, pz, rx, rz, dpx, dpz, rdx, rdz, pw * refl, time, inside, deep + 3, tan);
          ux = tx;
          uz = tz;
          ddx = tdx;
          ddz = tdz;
          pw *= 1 - refl;
          inside = into ? who : -1;
        } else {
          ux = rx;
          uz = rz;
          ddx = rdx;
          ddz = rdz;
        }
      }
    }
  }

  private emit(ax: number, az: number, bx: number, bz: number, w0: number, w1: number, t0: number, t1: number, r: number, g: number, b: number, inside: number, tanA: number, tanB: number) {
    if (w0 * w1 < 0) {
      // Rays cross here. Cut the ribbon at the crossing so it can pinch.
      const k = w0 / (w0 - w1);
      const mx = ax + (bx - ax) * k;
      const mz = az + (bz - az) * k;
      const tm = t0 + (t1 - t0) * k;
      const across = Math.atan2(bx - ax, -(bz - az));
      this.emit(ax, az, mx, mz, w0, 0, t0, tm, r, g, b, inside, tanA, across);
      this.emit(mx, mz, bx, bz, 0, w1, tm, t1, r, g, b, inside, across, tanB);
      return;
    }
    if (this.count >= this.capacity) return;
    const o = this.count++ * STRIDE;
    const q = this.out;
    q[o] = ax;
    q[o + 1] = az;
    q[o + 2] = bx;
    q[o + 3] = bz;
    q[o + 4] = Math.abs(w0);
    q[o + 5] = Math.abs(w1);
    q[o + 6] = t0;
    q[o + 7] = t1;
    q[o + 8] = r;
    q[o + 9] = g;
    q[o + 10] = b;
    q[o + 11] = inside;
    q[o + 12] = Math.cos(tanA);
    q[o + 13] = Math.sin(tanA);
    q[o + 14] = Math.cos(tanB);
    q[o + 15] = Math.sin(tanB);
  }
}

const ORDERS: [number, number][] = [
  [0, 0.3],
  [1, 0.27],
  [-1, 0.27],
  [2, 0.07],
  [-2, 0.07],
];

const lobe = (x: number, m: number, a: number, b: number) => Math.exp(-0.5 * ((x - m) * (x < m ? a : b)) ** 2);

/** Linear sRGB of a single wavelength in nanometres, before clipping (Wyman, Sloan and Shirley's fit). */
export function wavelength(l: number): [number, number, number] {
  const X = 1.056 * lobe(l, 599.8, 0.0264, 0.0323) + 0.362 * lobe(l, 442, 0.0624, 0.0374) - 0.065 * lobe(l, 501.1, 0.049, 0.0382);
  const Y = 0.821 * lobe(l, 568.8, 0.0213, 0.0247) + 0.286 * lobe(l, 530.9, 0.0613, 0.0322);
  const Z = 1.217 * lobe(l, 437, 0.0845, 0.0278) + 0.681 * lobe(l, 459, 0.0385, 0.0725);
  return [3.2406 * X - 1.5372 * Y - 0.4986 * Z, -0.9689 * X + 1.8758 * Y + 0.0415 * Z, 0.0557 * X - 0.204 * Y + 1.057 * Z];
}
