import * as THREE from 'three';
import { clamp, rng } from '../../core/gpu';

/*
 * Everything on the street that gives off light, as points.
 *
 * A neon tube is a row of points close enough together to look like a line. When
 * the lens is focused elsewhere each point spreads into a disc of the aperture, and
 * the discs add up to exactly what a camera would record. So the same points draw a
 * sharp sign and its bokeh, and everything between the two.
 */

type RGB = [number, number, number];
type Line = [number, number][];

export const BLOCK = 9; // metres of street per building
export const BLOCKS = 17;
export const HALF = 7.2; // street centre to the building line
export const COLS = 6; // windows per building
export const FLOORS = 15;
export const FLOOR0 = 4.4;
export const FLOORH = 3.1;

// ---- Letters -------------------------------------------------------------
// Strokes on a grid ten high. '~' rounds a stroke off into a curve.

const GLYPHS: Record<string, string> = {
  A: '0,0 3,10 6,0;1.2,3.6 4.8,3.6',
  B: '0,0 0,10;~0,10 4,10 5.5,8.7 5.5,6.7 4,5.3 0,5.3;~0,5.3 4.3,5.3 6,4 6,1.6 4.3,0 0,0',
  C: '~6,8 4.6,9.7 2.6,9.9 .6,8.2 0,5 .6,1.8 2.6,.1 4.6,.3 6,2',
  E: '5.5,10 0,10 0,0 5.5,0;0,5.2 4.6,5.2',
  F: '5.5,10 0,10 0,0;0,5.2 4.6,5.2',
  H: '0,0 0,10;6,0 6,10;0,5 6,5',
  I: '3,0 3,10',
  J: '~5,10 5,6 5,2.6 4,.5 2.2,0 .5,.8 0,2.6',
  L: '0,10 0,0 5.4,0',
  M: '0,0 0,10 3.3,3.6 6.6,10 6.6,0',
  N: '0,0 0,10 6,0 6,10',
  O: '~3,0 .8,1.4 0,5 .8,8.6 3,10 5.2,8.6 6,5 5.2,1.4 3,0',
  P: '0,0 0,10;~0,10 4,10 5.8,8.6 5.8,6.2 4,4.8 0,4.8',
  R: '0,0 0,10;~0,10 4,10 5.8,8.6 5.8,6.2 4,4.8 0,4.8;2.8,4.8 6,0',
  T: '0,10 6,10;3,10 3,0',
  U: '~0,10 0,6 0,3 1,.6 3,0 5,.6 6,3 6,6 6,10',
  Z: '0,10 6,10 0,0 6,0',
  2: '~.3,7.6 1,9.4 3,10 5,9.3 5.6,7.4 4.6,5 0,0;0,0 6,0',
  4: '4.4,0 4.4,10 0,3.2 6,3.2',
  ラ: '1.8,9 8.2,9;1,6.3 9,6.3;~9,6.3 8.2,3.6 6,1.4 2.8,0',
  // Set vertically, a long vowel is a vertical stroke
  ー: '5,9.4 5,.6',
  メ: '~7.4,9.6 6.2,6 3.8,2.6 .8,.2;~2.4,6.6 4.6,5 6.6,3.2 8.4,1',
  ン: '1.2,8.2 3.6,6.4;~1.4,.6 4.6,1.6 7.4,4 9,7.6',
  ホ: '1,7 9,7;5,9.8 5,.6 3.8,1.4;~3,5.2 2.2,3.4 1,1.8;~7,5.2 7.8,3.6 9,2',
  テ: '2.2,9 7.8,9;.8,6 9.2,6;~5.2,6 5,3.6 3.8,1.4 2.2,.2',
  ル: '~3.2,8.8 3.2,5 2.6,2.2 .8,.4;6,9.2 6,1.2;~6,1.2 7.8,2.4 9.4,5',
  カ: '1,7 9,7;~9,7 8.8,3.4 8,.8 6.6,.8;~4.8,9.8 4.6,6 3.4,2.6 1,.2',
  オ: '.8,7 9.2,7;6.4,9.8 6.4,.4 5,1.2;~6.4,7 4.4,4 .8,1.6',
  ケ: '~3.2,9.6 2.4,7 .8,4.8;2.6,7.2 9.2,7.2;~6.4,7.2 6,4 4.8,1.6 3,.2',
  コ: '1.4,8.6 8.4,8.6 8.4,1;1,1 9.2,1',
  ヒ: '2,9.4 2,2;~2,2 2.4,.8 4,.5 8.6,.6;~8.2,7.6 5.4,6 2,5.2',
  バ: '~3.4,7.2 2.4,4 .8,1.4;~6,7.2 7.6,4.4 9,1.4;7.2,9.6 8,8.4;8.8,10 9.6,8.8',
  // Pictures
  '*': '5,10 6.5,6.6 10,6.2 7.4,3.8 8.1,.2 5,2 1.9,.2 2.6,3.8 0,6.2 3.5,6.6 5,10',
  '(': '~7,9.6 3.4,8.8 1.2,5 3.4,1.2 7,.4 4.6,2.6 4,5 4.6,7.4 7,9.6',
  Y: '0,10 10,10 5,4.6 0,10;5,4.6 5,0;2,0 8,0;8.4,12 5.2,7.4;~3.6,8 4.4,8.8 5.2,8 4.4,7.2 3.6,8',
  '^': '~0,5 1,1.6 3.4,0 6.6,0 9,1.6 10,5;0,5 10,5;~3,6.2 2.2,7.4 3.8,8.6 3,10;~5,6.2 4.2,7.4 5.8,8.6 5,10;~7,6.2 6.2,7.4 7.8,8.6 7,10',
  '>': '0,5 7.6,5;4,8.6 8,5 4,1.4',
};

const cache = new Map<string, Line[]>();
function glyph(c: string): Line[] {
  let g = cache.get(c);
  if (g) return g;
  g = (GLYPHS[c] ?? '').split(';').filter(Boolean).map((s) => {
    const round = s[0] === '~';
    const pts = (round ? s.slice(1) : s).trim().split(' ').map((p) => p.split(',').map((v) => Number(v) / 10) as [number, number]);
    if (!round) return pts;
    const closed = pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1];
    const curve = new THREE.CatmullRomCurve3((closed ? pts.slice(0, -1) : pts).map((p) => new THREE.Vector3(p[0], p[1], 0)), closed, 'centripetal');
    return curve.getPoints(28).map((v) => [v.x, v.y] as [number, number]);
  });
  cache.set(c, g);
  return g;
}
const isKana = (c: string) => c > '\u3000';
const wide = (c: string) => (isKana(c) || '*(Y^>'.includes(c) ? 1 : c === 'M' ? 0.66 : 0.6);

// ---- Signs ---------------------------------------------------------------

const RED: RGB = [1, 0.045, 0.02];
const PINK: RGB = [1, 0.06, 0.36];
const MAGENTA: RGB = [0.9, 0.04, 0.95];
const VIOLET: RGB = [0.34, 0.08, 1];
const BLUE: RGB = [0.04, 0.2, 1];
const CYAN: RGB = [0.03, 0.72, 1];
const GREEN: RGB = [0.05, 1, 0.3];
const AMBER: RGB = [1, 0.36, 0.035];
const WARM: RGB = [1, 0.66, 0.34];
const WHITE: RGB = [0.8, 0.92, 1];

interface Sign {
  text: string;
  x: number;
  y: number; // centre
  z: number;
  cell: number;
  down?: boolean; // set vertically
  ink: RGB;
  trim?: RGB; // border tube
  bulbs?: boolean; // border of bulbs instead
  box?: RGB; // a lit plastic panel with dark lettering
  late?: boolean; // still on at four in the morning
  sick?: boolean; // the tube is on its way out
}

const SIGNS: Sign[] = [
  { text: 'カラオケ', x: -5.65, y: 7.35, z: 14.2, cell: 0.98, down: true, ink: MAGENTA, trim: CYAN },
  { text: 'HOTEL', x: 5.75, y: 7.7, z: 15.6, cell: 0.92, down: true, ink: RED, bulbs: true, late: true },
  { text: 'YBAR', x: -5.35, y: 4.0, z: 20.4, cell: 0.72, ink: CYAN, trim: PINK },
  { text: 'ラーメン', x: 5.7, y: 5.9, z: 22, cell: 0.94, down: true, ink: [0.95, 0.02, 0.01], box: [1, 0.72, 0.36], late: true },
  { text: 'JAZZ', x: -5.8, y: 9.4, z: 27.5, cell: 1.25, down: true, ink: BLUE, trim: WARM },
  { text: '24H', x: 5.0, y: 3.55, z: 29.5, cell: 0.74, ink: GREEN, box: [0.05, 0.3, 0.12], late: true },
  { text: 'NOCTURNE', x: 0, y: 7.7, z: 38, cell: 1.12, ink: PINK, trim: RED, late: true },
  { text: 'ホテル', x: 5.7, y: 9.9, z: 34, cell: 1.2, down: true, ink: PINK, trim: VIOLET },
  { text: '^', x: -5.2, y: 5.2, z: 36, cell: 1.45, ink: AMBER, trim: RED },
  { text: 'CINEMA', x: -5.7, y: 10.2, z: 45, cell: 1.25, down: true, ink: AMBER, bulbs: true },
  { text: 'コーヒー', x: 5.9, y: 5.4, z: 47, cell: 1.0, down: true, ink: [0.16, 0.05, 0.02], box: [1, 0.55, 0.22] },
  { text: 'バー', x: -5.4, y: 5.4, z: 54, cell: 1.35, down: true, ink: VIOLET, trim: PINK, sick: true },
  { text: '(*', x: 4.9, y: 12.6, z: 57, cell: 1.7, ink: CYAN, trim: BLUE },
];

const FAR_WORDS: [string, boolean][] = [['BAR', true], ['ホテル', true], ['CAFE', true], ['カラオケ', true], ['ラーメン', true], ['OPEN', false], ['*', false], ['バー', true], ['JAZZ', true], ['HOTEL', true], ['24H', false], ['(', false]];
const FAR_INKS = [RED, PINK, CYAN, AMBER, GREEN, MAGENTA, BLUE, WHITE, VIOLET];

export interface Board {
  /** centre x, y, distance, and half depth */
  at: THREE.Vector4;
  /** half width, half height, atlas tile, 1 for a lit panel */
  dim: THREE.Vector4;
  ink: THREE.Vector4; // w: on at 4 am
  face: THREE.Vector4;
}

/** Which switch a light hangs on. */
export const enum Group {
  Neon,
  Window,
  Lamp,
  Car,
  Bulb,
  Panel,
  Halo,
  Signal,
  City,
}

export interface Street {
  points: THREE.InstancedBufferGeometry;
  count: number;
  boards: Board[];
  lights: { at: THREE.Vector4; col: THREE.Vector4 }[];
  blocks: THREE.Vector4[];
  windows: THREE.DataTexture;
  atlas: THREE.CanvasTexture;
}

const TILE = 256;
const GRID = 6;
export const ATLAS = GRID;

export function buildStreet(): Street {
  const rand = rng(41);
  const p0: number[] = []; // x y distance radius
  const p1: number[] = []; // rgb power, spacing
  const p2: number[] = []; // order, group, seed, id
  const boards: Board[] = [];
  const lights: Street['lights'] = [];

  const order = (i: number) => {
    if (i === 0) return 12;
    let n = 0;
    while (!(i & 1)) (i >>= 1), n++;
    return n;
  };
  let id = 0;
  const add = (x: number, y: number, z: number, r: number, c: RGB, power: number, spacing: number, i: number, group: Group, seed = 0, key = id) => {
    p0.push(x, y, z, r);
    p1.push(c[0] * power, c[1] * power, c[2] * power, spacing);
    p2.push(order(i), group, seed, key);
  };

  /** Walks a polyline in even steps. */
  const walk = (line: Line, step: number, put: (x: number, y: number, i: number) => void, from: number) => {
    let carry = 0;
    let i = from;
    for (let k = 1; k < line.length; k++) {
      const [ax, ay] = line[k - 1];
      const dx = line[k][0] - ax;
      const dy = line[k][1] - ay;
      const len = Math.hypot(dx, dy);
      let t = carry;
      for (; t < len; t += step) put(ax + (dx * t) / len, ay + (dy * t) / len, i++);
      carry = t - len;
    }
    return i;
  };

  // ---- Boards and their lettering

  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = TILE * GRID;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.lineCap = ctx.lineJoin = 'round';

  const RADIANCE = 15;
  const sign = (s: Sign) => {
    id++;
    const far = s.z > 40;
    const letters = [...s.text];
    const pad = s.cell * 0.34;
    const pitch = s.cell * (s.down ? 1.16 : 1);
    const gap = s.cell * 0.24;
    const across = s.down ? Math.max(...letters.map(wide)) * s.cell : letters.reduce((w, c) => w + wide(c) * s.cell + gap, -gap);
    const w = across / 2 + pad;
    const h = s.down ? (letters.length * pitch - (pitch - s.cell)) / 2 + pad : s.cell / 2 + pad;
    // Lay the letters out around the middle of the board
    const strokes: Line[] = [];
    let cx = -across / 2;
    let cy = h - pad - s.cell;
    for (const c of letters) {
      const gw = wide(c) * s.cell;
      const ox = s.down ? -gw / 2 : cx;
      for (const l of glyph(c)) strokes.push(l.map(([x, y]) => [ox + x * s.cell, cy + y * s.cell]));
      if (s.down) cy -= pitch;
      else cx += gw + gap;
    }
    const edge: Line = [[-w + 0.09, -h + 0.09], [w - 0.09, -h + 0.09], [w - 0.09, h - 0.09], [-w + 0.09, h - 0.09], [-w + 0.09, -h + 0.09]];
    const r = far ? 0.026 : 0.019;
    const step = far ? 0.055 : 0.024;
    const seed = s.sick ? 9 : rand();
    const key = s.late ? 0.05 + rand() * 0.1 : 0.3 + rand() * 0.7;
    const z = s.z - 0.12;
    let length = 0;
    if (!s.box) {
      let i = 0;
      for (const l of strokes) i = walk(l, step, (x, y, k) => add(s.x + x, s.y + y, z, r, s.ink, RADIANCE * 2 * r * step, step, k, Group.Neon, seed, key), i + 1);
      length = i * step;
    } else {
      // A panel, sampled all over: bright where there is no lettering
      const n = 9;
      const m = Math.max(6, Math.round((n * h) / w));
      const area = (4 * w * h) / (n * m);
      const near = (x: number, y: number) => strokes.some((l) => l.some(([a, b]) => Math.hypot(a - x, b - y) < s.cell * 0.085));
      for (let k = 0; k < n * m; k++) {
        const x = (((k % n) + rand()) / n) * 2 * w - w;
        const y = ((Math.floor(k / n) + rand()) / m) * 2 * h - h;
        add(s.x + x, s.y + y, z, 0.12, near(x, y) ? s.ink : s.box, 1.7 * area, Math.sqrt(area), Math.floor(rand() * 64) + 1, Group.Panel, seed, key);
      }
      length = 14;
    }
    if (s.trim) {
      const st = far ? 0.07 : 0.03;
      walk(edge, st, (x, y, k) => add(s.x + x, s.y + y, z, r * 0.8, s.trim!, RADIANCE * 0.8 * 2 * r * st, st, k, Group.Neon, seed + 0.3, key), 1);
    }
    if (s.bulbs) walk(edge, 0.21, (x, y, k) => add(s.x + x, s.y + y, z, 0.035, WARM, 26 * 0.0039, 0.21, k * 2 + 1, Group.Bulb, k, key), 1);
    const glowOf: RGB = s.box ?? s.ink;
    for (let k = 0; k < (h > 1.6 ? 3 : 1); k++) add(s.x, s.y + (h > 1.6 ? (k - 1) * h * 0.62 : 0), z, 0.75 + w * 0.7, glowOf, 0.05 * Math.min(length, 26), 99, 0, Group.Halo, seed, key);
    if (lights.length < 40) {
      const power = Math.min(length, 26) * (s.box ? 0.16 : 0.115);
      const tint = s.trim ? (s.ink.map((v, i) => v * 0.7 + s.trim![i] * 0.4) as RGB) : glowOf;
      lights.push({ at: new THREE.Vector4(s.x, s.y, s.z, 0.6 + h * 0.5), col: new THREE.Vector4(tint[0] * power, tint[1] * power, tint[2] * power, key) });
    }
    if (boards.length < 30) {
      const tile = boards.length;
      const tx = (tile % GRID) * TILE;
      const ty = Math.floor(tile / GRID) * TILE;
      ctx.save();
      ctx.beginPath();
      ctx.rect(tx, ty, TILE, TILE);
      ctx.clip();
      const sx = TILE / (2 * w);
      const sy = TILE / (2 * h);
      const path = (l: Line) => {
        ctx.beginPath();
        l.forEach(([x, y], i) => (i ? ctx.lineTo : ctx.moveTo).call(ctx, tx + (x + w) * sx, ty + (h - y) * sy));
      };
      const draw = (l: Line, metres: number, style: string) => {
        path(l);
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.lineWidth = metres * Math.min(sx, sy);
        ctx.strokeStyle = style;
        ctx.stroke();
        ctx.restore();
      };
      ctx.globalCompositeOperation = 'lighter';
      // Green: light the tubes throw on their own backing. Red: the lettering itself.
      for (const [m, g] of [[0.62, 10], [0.46, 14], [0.32, 22], [0.2, 34], [0.11, 48]] as const) for (const l of strokes) draw(l, m * s.cell, `rgb(0,${g},0)`);
      for (const l of strokes) draw(l, (s.box ? 0.15 : 0.05) * s.cell, 'rgb(255,0,0)');
      if (s.trim) for (const [m, g] of [[0.4, 14], [0.2, 40]] as const) draw(edge, m, `rgb(0,0,${g})`);
      ctx.restore();
      boards.push({
        at: new THREE.Vector4(s.x, s.y, s.z, 0.1),
        dim: new THREE.Vector4(w, h, tile, s.box ? 1 : 0),
        ink: new THREE.Vector4(...s.ink, key),
        face: new THREE.Vector4(...(s.box ?? s.trim ?? s.ink), s.box ? 1 : s.trim ? 1 : 0),
      });
    }
  };
  SIGNS.forEach(sign);
  let wordAt = 0;
  for (let z = 64; z < 146; z += 13 + rand() * 4) {
    for (const side of [-1, 1]) {
      const [text, down] = FAR_WORDS[wordAt++ % FAR_WORDS.length];
      const cell = 1.2 + rand() * 0.8;
      sign({ text, x: side * (5.3 + rand() * 0.6), y: 4.6 + rand() * rand() * 12, z: z + rand() * 3, cell, down, ink: FAR_INKS[Math.floor(rand() * FAR_INKS.length)], trim: rand() > 0.5 ? FAR_INKS[Math.floor(rand() * FAR_INKS.length)] : undefined, late: rand() > 0.8 });
    }
  }

  // ---- Buildings and who is still up

  const blocks: THREE.Vector4[] = [];
  const cell = new Uint8Array(BLOCKS * 8 * 32 * 4);
  const ROOMS: RGB[] = [[1, 0.6, 0.26], [1, 0.68, 0.36], [1, 0.5, 0.18], [0.72, 0.86, 1], [0.9, 0.95, 1], [0.36, 0.5, 1]];
  for (let s = 0; s < 2; s++) {
    for (let b = 0; b < BLOCKS; b++) {
      const setback = b === 1 ? 0.15 : rand() * 1.5;
      const height = 15 + rand() * rand() * 34;
      const style = rand();
      blocks.push(new THREE.Vector4(setback, height, style, rand()));
      const x = (s ? 1 : -1) * (HALF + setback);
      for (let f = 0; f < FLOORS; f++) {
        const y = FLOOR0 + (f + 0.58) * FLOORH;
        if (y + 1.6 > height) break;
        for (let c = 0; c < COLS; c++) {
          const o = ((s * 16 + f) * BLOCKS * 8 + b * 8 + c) * 4;
          const lit = rand();
          if (lit > 0.36) continue;
          const tone = ROOMS[Math.floor(rand() * ROOMS.length)];
          const v = 0.35 + rand() * 0.65;
          cell.set([tone[0] * v * 255, tone[1] * v * 255, tone[2] * v * 255, Math.max(1, lit * 700)], o);
          const z = b * BLOCK + (c + 0.5) * (BLOCK / COLS);
          for (let k = 0; k < 4; k++) add(x, y + (k > 1 ? 0.42 : -0.42), z + (k % 2 ? 0.28 : -0.28), 0.24, tone, v * 0.15, 0.6, Math.floor(rand() * 16) + 1, Group.Window, rand(), (lit * 700) / 255);
        }
      }
      // Ground floor: a shop, or a shutter
      const shop = rand();
      const tone = shop < 0.42 ? ROOMS[Math.floor(rand() * 3)] : shop < 0.72 ? WHITE : shop < 0.8 ? PINK : ([0, 0, 0] as RGB);
      const o = ((s * 16 + 15) * BLOCKS * 8 + b * 8) * 4;
      const key = shop > 0.5 && shop < 0.62 ? 0.05 : 0.35 + rand() * 0.6;
      cell.set([tone[0] * 255, tone[1] * 255, tone[2] * 255, key * 255], o);
      if (tone[0] + tone[2] > 0) {
        for (let k = 0; k < 40; k++) add(x, 0.6 + rand() * 2.3, b * BLOCK + 0.7 + rand() * (BLOCK - 1.4), 0.16, tone, 0.2, 0.65, k + 1, Group.Window, rand(), key);
        if (b > 0) lights.push({ at: new THREE.Vector4(x * 0.93, 1.9, (b + 0.5) * BLOCK, 1.6), col: new THREE.Vector4(tone[0] * 1.7, tone[1] * 1.7, tone[2] * 1.7, key) });
      }
    }
  }
  const windows = new THREE.DataTexture(cell, BLOCKS * 8, 32, THREE.RGBAFormat, THREE.UnsignedByteType);
  windows.minFilter = windows.magFilter = THREE.NearestFilter;
  windows.needsUpdate = true;

  // ---- Lamps, bulbs on a wire, lanterns, signals, traffic, and the city beyond

  for (let z = 17; z < 150; z += 17) {
    for (const side of [-1, 1]) {
      const lampZ = z + (side > 0 ? 8 : 0);
      add(side * 4.36, 7.08, lampZ, 0.12, [1, 0.56, 0.24], 1.25, 0.2, 1, Group.Lamp, rand(), 0);
      add(side * 4.4, 7, lampZ, 1.5, [1, 0.72, 0.42], 0.55, 99, 0, Group.Halo, 0, 0);
      if (lampZ < 90) lights.push({ at: new THREE.Vector4(side * 4.4, 7, lampZ, 1), col: new THREE.Vector4(2.6, 1.8, 1.02, 0) });
    }
  }
  for (const [z, y, sag, n] of [[11.5, 7.2, 1.0, 26], [17.5, 8.6, 1.3, 26], [24.5, 8.4, 1.2, 24], [31, 9.4, 1.4, 22]] as const)
    for (let k = 0; k < n; k++) {
      const u = (k + 0.5) / n;
      add(lerpTo(-HALF, HALF, u), y - sag * 4 * u * (1 - u), z + (u - 0.5) * 2.4, 0.024, [1, 0.46, 0.14], 0.06, 0.5, 1, Group.Bulb, 2000 + k, 0.4 + rand() * 0.2);
    }
  for (let k = 0; k < 9; k++) for (let i = 0; i < 6; i++) add(-6.2 + (i % 2) * 0.16, 3.1 + (Math.floor(i / 2) - 1) * 0.16, 11 + k * 1.05, 0.11, [1, 0.12, 0.02], 2.4 * 0.05, 0.18, i + 1, Group.Panel, rand(), 0.3);
  for (const side of [-1, 1]) for (let k = 0; k < 3; k++) add(side * 4.55, 5.4, 33 - k * 0.001, 0.13, ([RED, [1, 0.5, 0.02], [0.02, 1, 0.5]] as RGB[])[k], 30 * 0.05, 0.3, 1, Group.Signal, k, 0);
  for (let c = 0; c < 6; c++)
    for (const side of [-1, 1]) {
      // x is the offset across the car; the shader puts the car on the road
      for (let k = 0; k < 3; k++) add(side * (0.62 + k * 0.05), 0.72, -1, 0.075, [0.92, 0.96, 1], 70 * 0.012, 0.1, 1, Group.Car, 1, c);
      for (let k = 0; k < 5; k++) add(side * (0.5 + k * 0.07), 0.86, 1, 0.05, RED, 15 * 0.008, 0.1, k + 1, Group.Car, -1, c);
      add(side * 0.68, 0.72, -1, 0.7, [0.9, 0.95, 1], 0.3, 99, 0, Group.Halo, 1, 100 + c);
    }
  // Towers at the far end, a few floors still lit
  for (let k = 0; k < 9; k++) {
    const x = (k - 4) * 5.4 + rand() * 3;
    const z = 165 + rand() * 90;
    const top = 16 + rand() * 40;
    const wide_ = 3 + Math.floor(rand() * 4);
    const tone = [WARM, WHITE, AMBER][Math.floor(rand() * 3)];
    for (let y = 3; y < top; y += 2.9) for (let c = 0; c < wide_; c++) if (rand() < 0.4) add(x + c * 1.9, y, z, 0.2, tone, 0.1 + rand() * rand() * 0.5, 2.4, Math.floor(rand() * 32) + 1, Group.City, rand(), rand());
    add(x + wide_, top + 3, z, 0.3, RED, 2.2, 3, 0, Group.City, 0.9, 0.1);
  }

  // ---- Buffers

  const points = new THREE.InstancedBufferGeometry();
  points.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
  points.setIndex([0, 1, 2, 0, 2, 3]);
  points.setAttribute('a0', new THREE.InstancedBufferAttribute(new Float32Array(p0), 4));
  points.setAttribute('a1', new THREE.InstancedBufferAttribute(new Float32Array(p1), 4));
  points.setAttribute('a2', new THREE.InstancedBufferAttribute(new Float32Array(p2), 4));
  points.instanceCount = p0.length / 4;

  const atlas = new THREE.CanvasTexture(canvas);
  atlas.generateMipmaps = true;
  atlas.minFilter = THREE.LinearMipmapLinearFilter;
  atlas.anisotropy = 8;
  return { points, count: p0.length / 4, boards, lights: lights.sort((a, b) => a.at.z - b.at.z).slice(0, 56), blocks, windows, atlas };
}

const lerpTo = (a: number, b: number, t: number) => a + (b - a) * clamp(t);
