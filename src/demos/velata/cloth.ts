import { clamp, rng } from '../../core/gpu';

/*
 * A square of cloth as a net of particles, solved by position (XPBD with small steps).
 *
 * Threads hardly stretch, shear easily, and bend for almost nothing, and that is all
 * silk is. Each particle also carries how far it has turned to stone. Stone has no
 * inverse mass, so marble is simply cloth that nothing can move.
 *
 * Runs on a thread of its own (see loom.ts), so nothing in here may touch the page.
 */

export const N = 96;
export const SIDE = 4.4;
const COUNT = N * N;
const REST = SIDE / (N - 1);
const SUB = 8;
const TOUCH = 0.026; // how far off the bust the threads lie
const APART = REST * 0.9; // and off each other
const TURN = 0.16; // the way the head is turned
const MEMORY = 0.004; // how readily it goes back to its folds, for as long as it is on the head and nobody is holding it
const MID = (N >> 1) * N + (N >> 1);
const corner = (n: number) => (n & 2 ? COUNT - N : 0) + (n & 1 ? N - 1 : 0);
const ease = (t: number) => t * t * (3 - 2 * t);

export interface Fabric {
  /** Stiffness against creasing and against folding, 0 to 1. The second decides how wide the folds are. */
  bend: number;
  fold: number;
  shear: number;
  /** How much the air holds it up. Light cloth floats. */
  air: number;
  friction: number;
}

export interface Weather {
  x: number;
  y: number;
  z: number;
  gust: number;
  cling: number;
  gravity: number;
}

/** Distances to the bust on a regular grid. */
export interface Field {
  data: Float32Array;
  low: [number, number, number];
  size: [number, number, number];
  step: number;
}

export interface Plinth {
  top: number;
  hx: number;
  hz: number;
}

export class Cloth {
  /** x, y, z and stone for every particle, laid out so it can go to the graphics card as it is. */
  readonly x = new Float32Array(COUNT * 4);
  private readonly p = new Float32Array(COUNT * 4);
  private readonly v = new Float32Array(COUNT * 4);
  private readonly f = new Float32Array(COUNT * 4); // push of the air, worked out once a frame
  private readonly near = new Float32Array(COUNT * 4); // way out of the bust, and how far
  private readonly w = new Float32Array(COUNT).fill(1);
  private readonly grain = new Float32Array(COUNT); // uneven progress of the stone
  private readonly start = new Int32Array(8193);
  private readonly cell = new Int32Array(COUNT);
  private readonly order = new Int32Array(COUNT);
  private readonly pairs = new Int32Array(120000); // two by two, those that may touch in this frame
  private met = 0;
  private grip: { i: Int32Array; k: Float32Array; o: Float32Array } | null = null;
  private readonly hand = [0, 0, 0];
  private lifted = false;
  private wanted = false; // whether someone is still asking for it to be up there
  private hurry = false; // it is off the head already, so there is nothing to linger over
  private liftY = 0;
  private open = 0; // 0 to 1 while the corners are being carried out
  /** How it hangs once it has been smoothed down. Whatever falls on the head is led there. */
  pose: Float32Array | null = null;
  private readonly from = new Float32Array(13); // where the corners set off from, and the middle
  private fell = 9; // seconds since it was last dropped over the head
  private front = 9; // how far the stone, or the thaw, has spread from the crown. Past every edge to begin with
  private origin: [number, number] = [0.5, 0.42];
  private soft = 0; // how far around a finger the marble has given way
  private softAt: [number, number] = [0.5, 0.5];
  private softHold = 0;
  private stone = false;
  private loose = true; // nothing is stone or held still, so every particle weighs the same
  // Only this window of the net can move. A touch on marble need not solve the rest.
  private a0 = 0;
  private a1 = N - 1;
  private b0 = 0;
  private b1 = N - 1;
  /** Share of the cloth that is stone. */
  petrified = 0;

  constructor(private readonly field: Field, private readonly plinth: Plinth) {
    const rand = rng(11);
    const knots = Array.from({ length: 144 }, () => rand());
    for (let j = 0, a = 0; j < N; j++) for (let i = 0; i < N; i++, a++) {
      const u = (i / (N - 1)) * 10.99;
      const v = (j / (N - 1)) * 10.99;
      const [iu, iv, fu, fv] = [u | 0, v | 0, ease(u % 1), ease(v % 1)];
      const k = (p: number, q: number) => knots[q * 12 + p];
      this.grain[a] = (k(iu, iv) * (1 - fu) + k(iu + 1, iv) * fu) * (1 - fv) + (k(iu, iv + 1) * (1 - fu) + k(iu + 1, iv + 1) * fu) * fv;
    }
  }

  /** Spread out above the head, or already hanging from it. */
  lay(hanging = false) {
    const shift = hanging ? -0.18 : -0.05;
    const flutes = 48;
    const { x, v } = this;
    for (let j = 0, a = 0; j < N; j++) for (let i = 0; i < N; i++, a++) {
      const px = (i / (N - 1) - 0.5) * SIDE;
      const pz = (j / (N - 1) - 0.5) * SIDE;
      const o = a * 4;
      if (hanging) {
        const r = Math.hypot(px, pz) + 1e-6;
        const t = Math.atan2(px, pz) + TURN; // from the middle of the face
        const arc = Math.min(r / 0.56, 1.5);
        const fall = Math.max(0, r - 0.84);
        // Drawn smooth from temple to temple, as far as there is cloth for it, and gathered behind the ears.
        // What is left over there goes into flutes, just deep enough to use it up.
        const draw = Math.min(0.48, ((arc + 1e-4) / Math.sin(arc + 1e-4) - 1) * 0.5 + fall * 0.41);
        const to = t + draw * Math.sin(2 * t);
        const wide = 0.56 * Math.sin(arc) + fall * (0.1 + 0.2 * Math.sin(to) ** 2);
        const left = Math.sqrt(Math.max(0, r * r - (wide * (1 + 2 * draw * Math.cos(2 * t))) ** 2));
        const out = wide + left * (1.27 / flutes) * Math.min(1, fall * 2) * Math.sin(t * flutes + 1.3 * Math.sin(t * 3 + 1.6));
        x[o] = Math.sin(to - TURN) * out;
        x[o + 1] = 0.12 + 0.56 * Math.cos(arc) - fall;
        x[o + 2] = Math.cos(to - TURN) * out + shift;
      } else {
        x[o] = px;
        x[o + 1] = 1.02 + 0.03 * Math.sin(px * 3.1 + 1) * Math.sin(pz * 2.7) - 0.03 * (px * px + pz * pz);
        x[o + 2] = pz + shift;
      }
    }
    v.fill(0);
    this.fell = hanging ? 9 : 0;
  }

  /** Hang it on the head, smooth it over the face, and leave it alone until it is still.
   *  It is let down gently, or the folds have no time to get out of each other's way. */
  hang(cloth: Fabric, air: Weather) {
    this.lay(true);
    for (let i = 0; i < 110; i++) this.step(1 / 50, i / 50, cloth, i < 60 ? { ...air, x: 0, z: -6, cling: 0.5, gravity: air.gravity * (0.25 + i / 80) } : air);
    this.pose = this.x.slice();
  }

  // ---- Hands ---------------------------------------------------------------

  /** Pinch the cloth at grid point i, j. */
  grab(i: number, j: number, reach = 0.2) {
    const { x } = this;
    this.open = 0;
    if (!this.wanted) this.lifted = false;
    const c = (Math.round(j) * N + Math.round(i)) * 4;
    const ids: number[] = [];
    const ks: number[] = [];
    const os: number[] = [];
    const r = reach / REST;
    for (let q = Math.max(0, Math.ceil(j - r)); q <= Math.min(N - 1, j + r); q++) for (let p = Math.max(0, Math.ceil(i - r)); p <= Math.min(N - 1, i + r); p++) {
      const e = Math.hypot(p - i, q - j) / r;
      if (e > 1) continue;
      const a = (q * N + p) * 4;
      ids.push(a);
      ks.push((1 - e * e) ** 2);
      os.push(x[a] - x[c], x[a + 1] - x[c + 1], x[a + 2] - x[c + 2]);
    }
    this.grip = { i: Int32Array.from(ids), k: Float32Array.from(ks), o: Float32Array.from(os) };
    this.hold(x[c], x[c + 1], x[c + 2]);
    if (this.stone) {
      this.softAt = [i / (N - 1), j / (N - 1)];
      this.softHold = 0.35;
    }
  }

  hold(x: number, y: number, z: number) {
    this.hand[0] = x;
    this.hand[1] = y;
    this.hand[2] = z;
  }

  drop() {
    this.grip = null;
  }

  /** Draw the whole cloth up by its middle. Let go of, it is opened out above the head and dropped. */
  lift(on: boolean) {
    this.wanted = on;
    if (this.gone) {
      if (on) return;
      this.lay();
      this.yield();
    } else if (on && !this.lifted) {
      this.lifted = true;
      this.liftY = this.crown;
      this.hurry = this.liftY < 0.2;
      this.open = 0;
    }
  }

  /** It has slipped off the plinth and fallen out of sight. */
  private get gone() {
    return this.crown < this.plinth.top - 7;
  }

  private hoist(dt: number) {
    if (this.lifted) {
      this.liftY = Math.min(4.3, this.liftY + dt * (this.hurry ? 3.4 : 0.6 + 2.2 * clamp(this.liftY - 0.4)));
      if (this.wanted || (this.hurry && this.liftY < 2)) return;
      this.lifted = false;
      if (this.liftY < 0.95) return; // It never left the head, and falls back onto it
      for (let n = 0; n < 4; n++) for (let k = 0; k < 3; k++) this.from[n * 3 + k] = this.x[corner(n) * 4 + k];
      this.from[12] = this.liftY;
      this.open = 1e-3;
    } else if (this.open > 0) {
      this.open += dt / 0.9;
      if (this.open >= 1) this.open = this.fell = 0;
      this.liftY = this.from[12] + (1.02 - this.from[12]) * ease(this.open);
    }
  }

  /** Moves where the cloth is and where it was by the same amount, so that nobody can feel the push. */
  private follow(k: number) {
    const { x, p, w, pose } = this;
    if (!pose) return;
    for (let q = 0; q < COUNT * 4; q++) {
      if ((q & 3) === 3 || w[q >> 2] === 0) continue;
      const d = (pose[q] - x[q]) * k;
      x[q] += d;
      p[q] += d;
    }
  }

  /** Four hands take the corners up and then out, the way a cloth is laid on a table. */
  private unfold() {
    const { x, w, from, open } = this;
    const out = ease(open);
    const up = 1 - (1 - open) ** 2;
    const pull = 0.22 * Math.min(1, open * 6);
    const far = SIDE * 0.485;
    for (let n = 0; n < 4; n++) {
      const sx = n & 1 ? 1 : -1;
      const sz = n & 2 ? 1 : -1;
      const gx = from[n * 3] + (sx * far - from[n * 3]) * out;
      const gy = from[n * 3 + 1] + (1.24 - from[n * 3 + 1]) * up;
      const gz = from[n * 3 + 2] + (sz * far - 0.05 - from[n * 3 + 2]) * out;
      for (let b = 0; b < 5; b++) for (let c = 0; c < 5; c++) {
        const a = corner(n) - sz * b * N - sx * c;
        const q = a * 4;
        if (w[a] === 0) continue;
        x[q] += (gx - sx * c * REST - x[q]) * pull;
        x[q + 1] += (gy - x[q + 1]) * pull;
        x[q + 2] += (gz - sz * b * REST - x[q + 2]) * pull;
      }
    }
  }

  /** Marble that has to move is cloth again until it has moved. */
  private yield() {
    this.soft = 2;
    this.softAt = [0.5, 0.5];
    this.softHold = 2.2;
  }

  /** Turn to stone, spreading from the crown, or let it soften again from there. Caught in mid-air, it stays there. */
  petrify(on: boolean, now = false) {
    this.stone = on;
    this.front = now ? 9 : 0;
    if (!this.lifted && this.open === 0) this.soft = 0;
    if (now) for (let a = 0; a < COUNT; a++) this.x[a * 4 + 3] = on ? 1 : 0;
  }

  // ---- Physics -------------------------------------------------------------

  private harden(dt: number) {
    const { x, w, grain } = this;
    this.front += dt * 0.62;
    if (this.stone && this.grip) {
      const q = this.grip.i[this.grip.i.length >> 1];
      const pull = Math.hypot(this.hand[0] - x[q], this.hand[1] - x[q + 1], this.hand[2] - x[q + 2]);
      this.soft += (0.13 + Math.min(pull, 0.6) * 0.16 - this.soft) * Math.min(1, dt * 7);
      this.softHold = 0.4;
    } else if ((this.softHold -= dt) < 0) {
      // After a pinch it closes in again. If all of it had to move, it sets from the crown down.
      if (this.soft > 1 && this.stone) this.front = 0;
      this.soft = this.soft > 1 ? 0 : Math.max(0, this.soft - dt * (0.35 + Math.max(0, this.soft - 0.3) * 1.2));
    }
    if (this.lifted || this.open > 0) {
      this.soft = Math.min(2, this.soft + dt * 3);
      this.softAt = [0.5, 0.5];
      this.softHold = 2.2;
    }
    const [su, sv] = this.softAt;
    const [ou, ov] = this.origin;
    let sum = 0;
    let light = Infinity;
    let a0 = N, a1 = -1, b0 = N, b1 = -1;
    for (let j = 0, a = 0; j < N; j++) for (let i = 0; i < N; i++, a++) {
      const u = i / (N - 1);
      const v = j / (N - 1);
      const g = grain[a];
      const far = Math.sqrt((u - ou) * (u - ou) + (v - ov) * (v - ov)) * 0.72;
      const hard = this.soft > 0 ? clamp((Math.sqrt((u - su) * (u - su) + (v - sv) * (v - sv)) + (g - 0.5) * 0.05 - this.soft * 0.72) / (this.soft * 0.28 + 1e-4)) : 1;
      const o = a * 4 + 3;
      const s = (x[o] += clamp((this.stone === this.front > far + g * 0.16 ? hard : 0) - x[o], -dt * 5, dt * 1.9));
      const k = 1 - s;
      sum += s;
      // Stillness runs ahead of the stone, and in a clean line, so marble keeps the very shape the cloth had
      w[a] = k < 0.04 || (this.stone && this.front * 4 > far && hard > s + 0.02) ? 0 : k * k;
      light = Math.min(light, w[a]);
      if (w[a] > 0) {
        if (i < a0) a0 = i;
        if (i > a1) a1 = i;
        if (j < b0) b0 = j;
        if (j > b1) b1 = j;
      }
    }
    this.petrified = sum / COUNT;
    this.loose = light === 1;
    this.a0 = Math.max(0, a0 - 10);
    this.a1 = Math.min(N - 1, a1 + 10);
    this.b0 = Math.max(0, b0 - 10);
    this.b1 = Math.min(N - 1, b1 + 10);
    return a1 >= 0;
  }

  step(dt: number, time: number, cloth: Fabric, air: Weather) {
    if (!this.harden(dt) || this.gone) {
      this.v.fill(0);
      return;
    }
    this.hoist(dt);
    this.fell += dt;
    const lead = 0.03 * ease(clamp((this.fell - 0.25) / 1.1)) * (1 - ease(clamp((this.fell - 1.7) / 0.6)));
    const { x, p, v, w, f, hand, a0, a1, b0, b1, pose } = this;
    const slid = pose ? Math.hypot(x[MID * 4] - pose[MID * 4], x[MID * 4 + 1] - pose[MID * 4 + 1], x[MID * 4 + 2] - pose[MID * 4 + 2]) : 9;
    const recall = lead > 0 ? lead : this.grip || this.lifted || this.open > 0 ? 0 : MEMORY * ease(clamp(1.6 - slid * 4));
    const h = dt / SUB;
    this.breeze(time, cloth, air);
    const g = air.gravity;
    const damp = Math.pow(0.55, h);
    const raise = this.lifted ? 0.3 : 0.3 * Math.min(1, (1 - this.open) * 4);
    // While it is being led, one fold may slip past another to where it belongs
    if (lead === 0) this.meet();
    for (let s = 0; s < SUB; s++) {
      for (let j = b0; j <= b1; j++) for (let a = j * N + a0, q = a * 4, e = j * N + a1; a <= e; a++, q += 4) {
        const px = (p[q] = x[q]), py = (p[q + 1] = x[q + 1]), pz = (p[q + 2] = x[q + 2]);
        if (w[a] === 0) continue;
        x[q] = px + (v[q] + f[q] * h) * damp * h;
        x[q + 1] = py + (v[q + 1] + (f[q + 1] - g) * h) * damp * h;
        x[q + 2] = pz + (v[q + 2] + f[q + 2] * h) * damp * h;
      }
      if (recall > 0) this.follow(recall);
      // Sweeping one way and then the other carries a pull across the whole cloth in a single pass
      const back = (s & 1) === 1;
      if (s & 1) {
        this.link(2, 0, REST * 2, 0, cloth.bend, back);
        this.link(0, 2, REST * 2, 0, cloth.bend, back);
        this.link(5, 0, REST * 4.85, 0, cloth.fold, back);
        this.link(0, 5, REST * 4.85, 0, cloth.fold, back);
        this.link(9, 0, REST * 8.2, 0, cloth.fold * 0.6, back);
        this.link(0, 9, REST * 8.2, 0, cloth.fold * 0.6, back);
        this.link(1, 1, REST * Math.SQRT2, cloth.shear, cloth.shear * 0.5, back);
      } else {
        this.link(8, 0, REST * 8 * 1.003, 0.9, 0, back);
        this.link(0, 8, REST * 8 * 1.003, 0.9, 0, back);
        this.link(-1, 1, REST * Math.SQRT2, cloth.shear, cloth.shear * 0.5, back);
      }
      this.link(1, 0, REST, 1, 0.45, back);
      this.link(0, 1, REST, 1, 0.45, back);
      if (this.grip) {
        const { i, k, o } = this.grip;
        for (let n = 0; n < i.length; n++) {
          const q = i[n];
          const pull = k[n] * 0.3;
          x[q] += (hand[0] + o[n * 3] * 0.55 - x[q]) * pull;
          x[q + 1] += (hand[1] + o[n * 3 + 1] * 0.55 - x[q + 1]) * pull;
          x[q + 2] += (hand[2] + o[n * 3 + 2] * 0.55 - x[q + 2]) * pull;
        }
      }
      if (this.open > 0) this.unfold();
      if (this.lifted || this.open > 0) for (let b = -3; b <= 3; b++) for (let c = -3; c <= 3; c++) {
        const a = MID + b * N + c;
        const q = a * 4;
        if (w[a] === 0) continue;
        x[q] += (c * REST * 0.6 - x[q]) * 0.02;
        x[q + 1] += (this.liftY - x[q + 1]) * raise;
        x[q + 2] += (b * REST * 0.6 - 0.05 - x[q + 2]) * 0.02;
      }
      this.collide((s & 3) === 0, cloth.friction, air.cling);
      if (lead === 0) this.apart();
      const i = 1 / h;
      for (let j = b0; j <= b1; j++) for (let q = (j * N + a0) * 4, e = (j * N + a1) * 4; q <= e; q += 4) {
        v[q] = (x[q] - p[q]) * i;
        v[q + 1] = (x[q + 1] - p[q + 1]) * i;
        v[q + 2] = (x[q + 2] - p[q + 2]) * i;
      }
    }
  }

  /** One family of threads. `pull` answers stretching, `push` answers squeezing. */
  private link(di: number, dj: number, rest: number, pull: number, push: number, back: boolean) {
    const { x, w, loose } = this;
    const i0 = Math.max(this.a0, this.a0 - di);
    const i1 = Math.min(this.a1, this.a1 - di);
    const j0 = this.b0;
    const j1 = this.b1 - dj;
    const wide = i1 - i0;
    if (wide < 0 || j1 < j0) return;
    const jump = dj * N + di;
    const step = jump * 4;
    const go = back ? -4 : 4;
    for (let r = j0; r <= j1; r++) {
      let q = ((back ? j1 + j0 - r : r) * N + (back ? i1 : i0)) * 4;
      if (loose) {
        for (let c = 0; c <= wide; c++, q += go) {
          const o = q + step;
          const dx = x[o] - x[q], dy = x[o + 1] - x[q + 1], dz = x[o + 2] - x[q + 2];
          const l2 = dx * dx + dy * dy + dz * dz;
          if (push === 0 && l2 < rest * rest) continue;
          const l = Math.sqrt(l2) + 1e-9;
          const e = l - rest;
          const m = ((e > 0 ? pull : push) * 0.5 * e) / l;
          x[q] += dx * m;
          x[q + 1] += dy * m;
          x[q + 2] += dz * m;
          x[o] -= dx * m;
          x[o + 1] -= dy * m;
          x[o + 2] -= dz * m;
        }
        continue;
      }
      for (let c = 0; c <= wide; c++, q += go) {
        const wa = w[q >> 2];
        const wb = w[(q >> 2) + jump];
        if (wa + wb === 0) continue;
        const o = q + step;
        const dx = x[o] - x[q], dy = x[o + 1] - x[q + 1], dz = x[o + 2] - x[q + 2];
        const l = Math.sqrt(dx * dx + dy * dy + dz * dz) + 1e-9;
        const e = l - rest;
        const m = ((e > 0 ? pull : push) * e) / (l * (wa + wb));
        const ma = m * wa;
        const mb = m * wb;
        x[q] += dx * ma;
        x[q + 1] += dy * ma;
        x[q + 2] += dz * ma;
        x[o] -= dx * mb;
        x[o + 1] -= dy * mb;
        x[o + 2] -= dz * mb;
      }
    }
  }

  /** The bust and the plinth. The grid is read twice a frame; in between, its surface is flat enough to extrapolate. */
  private collide(ask: boolean, mu: number, cling: number) {
    const { x, w, near, plinth, a0, a1, b0, b1 } = this;
    const { data, low, size, step } = this.field;
    const [nx, ny, nz] = size;
    const slice = nx * ny;
    const inv = 1 / step;
    for (let j = b0; j <= b1; j++) for (let a = j * N + a0, q = a * 4, end = j * N + a1; a <= end; a++, q += 4) {
      if (w[a] === 0) continue;
      const px = x[q], py = x[q + 1], pz = x[q + 2];
      if (ask) {
        const gx = (px - low[0]) * inv, gy = (py - low[1]) * inv, gz = (pz - low[2]) * inv;
        if (gx >= 0 && gy >= 0 && gz >= 0 && gx < nx - 1 && gy < ny - 1 && gz < nz - 1) {
          const i = gx | 0, k = gy | 0, m = gz | 0;
          const fx = gx - i, fy = gy - k, fz = gz - m;
          const o = m * slice + k * nx + i;
          const A = data[o], B = data[o + 1], C = data[o + nx], D = data[o + nx + 1];
          const E = data[o + slice], F = data[o + slice + 1], G = data[o + slice + nx], H = data[o + slice + nx + 1];
          const ab = A + (B - A) * fx, cd = C + (D - C) * fx, ef = E + (F - E) * fx, gh = G + (H - G) * fx;
          const lo = ab + (cd - ab) * fy, hi = ef + (gh - ef) * fy;
          let ox = ((B - A) * (1 - fy) + (D - C) * fy) * (1 - fz) + ((F - E) * (1 - fy) + (H - G) * fy) * fz;
          let oy = (cd - ab) * (1 - fz) + (gh - ef) * fz;
          let oz = hi - lo;
          const l = 1 / (Math.sqrt(ox * ox + oy * oy + oz * oz) || 1);
          ox *= l;
          oy *= l;
          oz *= l;
          near[q] = ox;
          near[q + 1] = oy;
          near[q + 2] = oz;
          near[q + 3] = lo + (hi - lo) * fz - ox * px - oy * py - oz * pz;
        } else {
          near[q] = near[q + 1] = near[q + 2] = 0;
          near[q + 3] = 1;
        }
      }
      const gap = near[q + 3] + near[q] * px + near[q + 1] * py + near[q + 2] * pz - TOUCH;
      if (gap < 0) this.rest(q, near[q], near[q + 1], near[q + 2], -gap, mu);
      else if (gap < 0.1 && cling > 0) {
        // The face draws it in first. Below the chin it takes more, or no fold would ever hang free.
        const face = clamp((py + 0.92) / 0.37);
        const c = cling * (cling + (1 - cling) * face) * 0.05 * (1 - gap / 0.1) * gap;
        x[q] -= near[q] * c;
        x[q + 1] -= near[q + 1] * c;
        x[q + 2] -= near[q + 2] * c;
      }
      // The plinth is a slab with rounded edges
      const y = x[q + 1] - plinth.top;
      if (y > TOUCH) continue;
      const r = 0.06;
      const ex = Math.abs(x[q]) - plinth.hx + r, ey = y + r, ez = Math.abs(x[q + 2]) - plinth.hz + r;
      const ox = Math.max(ex, 0), oy = Math.max(ey, 0), oz = Math.max(ez, 0);
      const l = Math.sqrt(ox * ox + oy * oy + oz * oz);
      const e = l + Math.min(0, Math.max(ex, ey, ez)) - r - TOUCH * 0.6;
      if (e >= 0) continue;
      const sx = x[q] < 0 ? -1 : 1, sz = x[q + 2] < 0 ? -1 : 1;
      if (l > 1e-6) this.rest(q, (ox * sx) / l, oy / l, (oz * sz) / l, -e, mu * 1.4);
      else if (ey > ex && ey > ez) this.rest(q, 0, 1, 0, -e, mu * 1.4);
      else if (ex > ez) this.rest(q, sx, 0, 0, -e, mu);
      else this.rest(q, 0, 0, sz, -e, mu);
    }
  }

  /** Push a particle out along a normal, and let friction take back some of its slide. */
  private rest(q: number, nx: number, ny: number, nz: number, deep: number, mu: number) {
    const { x, p } = this;
    const dx = x[q] + nx * deep - p[q], dy = x[q + 1] + ny * deep - p[q + 1], dz = x[q + 2] + nz * deep - p[q + 2];
    const n = dx * nx + dy * ny + dz * nz;
    const tx = dx - n * nx, ty = dy - n * ny, tz = dz - n * nz;
    const l = Math.sqrt(tx * tx + ty * ty + tz * tz) + 1e-9;
    const k = 1 - Math.min(1, (mu * deep) / l);
    x[q] = p[q] + n * nx + tx * k;
    x[q + 1] = p[q + 1] + n * ny + ty * k;
    x[q + 2] = p[q + 2] + n * nz + tz * k;
  }

  /** Air pushes on a surface only as far as the surface faces it. */
  private breeze(time: number, cloth: Fabric, air: Weather) {
    const { x, v, f, w, a0, a1, b0, b1 } = this;
    const c = cloth.air * 0.06;
    for (let j = b0; j <= b1; j++) for (let i = a0, a = j * N + a0, q = a * 4; i <= a1; i++, a++, q += 4) {
      if (w[a] === 0) continue;
      const l = i > 0 ? q - 4 : q, r = i < N - 1 ? q + 4 : q;
      const u = j > 0 ? q - N * 4 : q, d = j < N - 1 ? q + N * 4 : q;
      const ax = x[r] - x[l], ay = x[r + 1] - x[l + 1], az = x[r + 2] - x[l + 2];
      const bx = x[d] - x[u], by = x[d + 1] - x[u + 1], bz = x[d + 2] - x[u + 2];
      const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
      // Slow swells, not flurries
      const g = 1 + air.gust * (Math.sin(x[q] * 1.7 + time * 1.15) * Math.sin(x[q + 1] * 1.3 - time * 0.85) + 0.6 * Math.sin(x[q + 1] * 3.1 + x[q + 2] * 2.3 + time * 2.05));
      const rx = air.x * g - v[q], ry = air.y * g - v[q + 1], rz = air.z * g - v[q + 2];
      const n = ((rx * nx + ry * ny + rz * nz) * cloth.air) / (nx * nx + ny * ny + nz * nz + 1e-12);
      f[q] = nx * n + rx * c;
      f[q + 1] = ny * n + ry * c;
      f[q + 2] = nz * n + rz * c;
    }
  }

  /** Who is close enough to touch this frame? Sort the cloth into cells, then look in the eight nearest. */
  private meet() {
    const { x, w, start, cell, order, pairs, a0, a1, b0, b1 } = this;
    const reach = APART * 1.35;
    const inv = 0.5 / reach;
    let met = 0;
    start.fill(0);
    for (let j = b0; j <= b1; j++) for (let a = j * N + a0, q = a * 4, e = j * N + a1; a <= e; a++, q += 4) {
      const c = ((Math.imul(Math.floor(x[q] * inv), 73856093) ^ Math.imul(Math.floor(x[q + 1] * inv), 19349663) ^ Math.imul(Math.floor(x[q + 2] * inv), 83492791)) >>> 0) & 8191;
      cell[a] = c;
      start[c]++;
    }
    for (let c = 0, s = 0; c <= 8192; c++) start[c] = s += start[c];
    for (let j = b0; j <= b1; j++) for (let a = j * N + a0, e = j * N + a1; a <= e; a++) order[--start[cell[a]]] = a;
    for (let j = b0; j <= b1; j++) for (let i = a0, a = j * N + a0, q = a * 4; i <= a1; i++, a++, q += 4) {
      const px = x[q], py = x[q + 1], pz = x[q + 2];
      const cx = Math.floor(px * inv - 0.5), cy = Math.floor(py * inv - 0.5), cz = Math.floor(pz * inv - 0.5);
      for (let k = 0; k < 8; k++) {
        const c = ((Math.imul(cx + (k & 1), 73856093) ^ Math.imul(cy + ((k >> 1) & 1), 19349663) ^ Math.imul(cz + (k >> 2), 83492791)) >>> 0) & 8191;
        for (let n = start[c], m = start[c + 1]; n < m; n++) {
          const b = order[n];
          if (b >= a) continue;
          const o = b * 4;
          const dx = px - x[o];
          if (dx > reach || dx < -reach) continue;
          const dy = py - x[o + 1], dz = pz - x[o + 2];
          if (dx * dx + dy * dy + dz * dz >= reach * reach) continue;
          const bj = (b / N) | 0;
          if (Math.abs(i - (b - bj * N)) + (j - bj) < 3 || w[a] + w[b] === 0 || met >= pairs.length) continue;
          pairs[met++] = a;
          pairs[met++] = b;
        }
      }
    }
    this.met = met;
  }

  /** Keep the cloth from passing through itself. */
  private apart() {
    const { x, w, pairs, met } = this;
    for (let n = 0; n < met; n += 2) {
      const a = pairs[n], b = pairs[n + 1];
      const q = a * 4, o = b * 4;
      const dx = x[q] - x[o], dy = x[q + 1] - x[o + 1], dz = x[q + 2] - x[o + 2];
      const l2 = dx * dx + dy * dy + dz * dz;
      if (l2 >= APART * APART || l2 < 1e-12) continue;
      const l = Math.sqrt(l2);
      const t = ((APART - l) * 0.5) / (l * (w[a] + w[b]));
      const ta = t * w[a], tb = t * w[b];
      x[q] += dx * ta;
      x[q + 1] += dy * ta;
      x[q + 2] += dz * ta;
      x[o] -= dx * tb;
      x[o + 1] -= dy * tb;
      x[o + 2] -= dz * tb;
    }
  }

  /** Height of its middle. */
  private get crown() {
    return this.x[MID * 4 + 1];
  }

  /** Height of its highest point, to tell when nothing is left on the head. */
  get top() {
    let y = -1e9;
    for (let q = 1; q < COUNT * 4; q += 12) if (this.x[q] > y) y = this.x[q];
    return y;
  }

  /** Mean speed, for the read-out. */
  get speed() {
    let s = 0;
    for (let q = 0; q < COUNT * 4; q += 36) s += Math.hypot(this.v[q], this.v[q + 1], this.v[q + 2]);
    return s / (COUNT / 9);
  }
}

/** Nearest point on a net under a ray, front or back. */
export function cast(x: Float32Array, o: { x: number; y: number; z: number }, d: { x: number; y: number; z: number }) {
  let best = 1e9;
  let bi = 0;
  let bj = 0;
  for (let j = 0; j < N - 1; j++) for (let i = 0; i < N - 1; i++) for (let s = 0; s < 2; s++) {
    const q = (j * N + i) * 4;
    const a = s ? q + N * 4 + 4 : q;
    const b = s ? q + N * 4 : q + 4;
    const c = s ? q + 4 : q + N * 4;
    const ax = x[a], ay = x[a + 1], az = x[a + 2];
    const e1x = x[b] - ax, e1y = x[b + 1] - ay, e1z = x[b + 2] - az;
    const e2x = x[c] - ax, e2y = x[c + 1] - ay, e2z = x[c + 2] - az;
    const px = d.y * e2z - d.z * e2y, py = d.z * e2x - d.x * e2z, pz = d.x * e2y - d.y * e2x;
    const det = e1x * px + e1y * py + e1z * pz;
    if (Math.abs(det) < 1e-9) continue;
    const inv = 1 / det;
    const tx = o.x - ax, ty = o.y - ay, tz = o.z - az;
    const u = (tx * px + ty * py + tz * pz) * inv;
    if (u < 0 || u > 1) continue;
    const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
    const v = (d.x * qx + d.y * qy + d.z * qz) * inv;
    if (v < 0 || u + v > 1) continue;
    const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
    if (t < 0.01 || t > best) continue;
    best = t;
    bi = s ? i + 1 - u : i + u;
    bj = s ? j + 1 - v : j + v;
  }
  return best < 1e9 ? { t: best, i: bi, j: bj } : null;
}
