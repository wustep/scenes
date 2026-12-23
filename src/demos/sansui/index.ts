import * as THREE from 'three';
import { Bag, SkyBake, SunShadow, clamp, lerp, rng, smooth, type Uniforms } from '../../core/gpu';
import { Orbit } from '../../core/orbit';
import { defaultLook } from '../../core/post';
import type { Demo, DemoContext, PointerInfo } from '../../core/types';
import { BED, Bed, PATTERNS, TINE } from './bed';
import { Clouds } from './cloud';
import { BIRDS, CRANE_VERT, Flock } from './flock';
import { BACKDROP, CRANE, Canopy, GRAVEL, LEAF, MOSS, MOSS_VERT, ROCK, SKY, WALL, WOOD, WORLD, grit, weather } from './stuff';
import { crane, momiji, moss, rake, stone, tuft, type StoneSpec } from './things';

/*
 * A dry garden. The gravel is water and the stones are mountains, as everyone who has
 * ever raked one will tell you.
 *
 * So the twist takes them at their word. Nothing is swapped out: the bed becomes the top
 * of a cloud, with whatever pattern you left in it standing as waves, the stones are the
 * summits that come through it, and the seven tines of the rake are seven cranes.
 */

const ROCKS: StoneSpec[] = [
  { x: -1.42, z: -0.72, r: 0.5, h: 1.2, lean: [0.2, -0.05], taper: 0.36, seed: 11, isle: [0.02, 0.24, 0.66, 1.3] },
  { x: -0.66, z: -0.36, r: 0.36, h: 0.52, lean: [0.22, 0.1], taper: 0.5, seed: 23, isle: [0.1, 0.05, 0.46, 4.1] },
  { x: -1.86, z: 0.12, r: 0.34, h: 0.25, lean: [-0.1, 0.05], taper: 0.9, seed: 5, isle: [0.06, 0.02, 0.5, 2.2] },
  { x: 1.62, z: -1.42, r: 0.44, h: 0.8, lean: [-0.16, 0], taper: 0.44, seed: 37, isle: [0.05, 0.14, 0.58, 0.4] },
  { x: 2.3, z: -1.02, r: 0.31, h: 0.3, lean: [0.14, 0.06], taper: 0.7, seed: 41, isle: [0.06, 0.06, 0.44, 5.2] },
];
const LEAVES = 26;
const PITCH: [number, number] = [0.09, 1.25];
const RADIUS: [number, number] = [3.2, 10];
/** How far the wall and the ground run to either side. Further than you can see from any side of the garden. */
const WIDE = 70;
/** Shallow enough to keep the wall and the near gravel soft, deep enough for every stone at once to be sharp. */
const APERTURE = 0.006;

export function createSansui({ renderer, canvas, twist, calm }: DemoContext): Demo {
  const bag = new Bag();
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(26, 1, 0.1, 400);
  const orbit = new Orbit(camera, {
    target: new THREE.Vector3(0.05, 0.24, 0.05),
    radius: 7.6,
    yaw: -0.1,
    pitch: 0.27,
    yawRange: 0.8,
    pitchRange: PITCH,
    radiusRange: RADIUS,
  });
  const look = defaultLook({ exposure: 1.45, aperture: APERTURE, maxBlur: 0.012, bloom: 0.05, ao: 0.9, aoRadius: 0.3, vignette: 0.45, grain: 0.022, contrast: 1.2, saturation: 1.16 });
  look.shadowTint.setRGB(0.97, 0.99, 1.03);
  look.highTint.setRGB(1.01, 1.0, 0.975);

  const state = { azimuth: -1.72, tines: 7, cover: 0.42, breeze: 0.3 };
  const shadow = bag.add(new SunShadow(2048, 5.2, 18, 0.034, 0.012));

  // ---- The stones, and what grows round them

  const cut = ROCKS.map((s) => stone(s));
  const spots = ROCKS.map((s, i) => new THREE.Vector4(s.x, s.z, cut[i].radius, 0));
  const isles = ROCKS.map((s) => new THREE.Vector4(...s.isle));
  const U: Uniforms = {
    ...shadow.uniforms,
    uSun: { value: new THREE.Vector3(0, 1, 0) },
    uSunCol: { value: new THREE.Color(5, 3.8, 2.5) },
    uDawn: { value: 0 },
    uPeak: { value: 0 },
    uTime: { value: 0 },
    uEnv: { value: null },
    uGobo: { value: null },
    uH: { value: null },
    uStone: { value: spots },
    uLump: { value: cut.map((c) => c.lump) },
    uIsle: { value: isles },
  };
  const bed = new Bed(renderer, bag, { uStone: U.uStone, uLump: U.uLump, uIsle: U.uIsle });
  U.uH.value = bed.uniforms.uH.value;
  const canopy = new Canopy(bag, U.uSun);
  U.uGobo.value = canopy.texture;
  const sky = bag.add(new SkyBake(renderer, SKY, { uSun: U.uSun, uDawn: U.uDawn }, 64));
  U.uEnv.value = sky.cube.texture;
  const clouds = new Clouds(renderer, bag, WORLD, U);
  Object.assign(U, clouds.uniforms);

  const PLAIN = /* glsl */ `out vec3 vP; out vec3 vN; out vec3 vO; void main(){ vec4 w=modelMatrix*vec4(position,1.); vP=w.xyz; vN=mat3(modelMatrix)*normal; vO=position; gl_Position=projectionMatrix*viewMatrix*w; }`;
  const material = (vertexShader: string, fragment: string, extra: Uniforms = {}, opts: Partial<THREE.ShaderMaterialParameters> = {}) =>
    bag.add(new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader, fragmentShader: WORLD + fragment, uniforms: { ...U, ...extra }, ...opts }));

  const casters = bag.wing();
  const plain = bag.add(new THREE.MeshBasicMaterial({ colorWrite: false, side: THREE.DoubleSide }));
  /** A second mesh that casts the shadow of the first, wherever the first goes. */
  const cast = (m: THREE.Mesh, mat: THREE.Material = plain) => {
    const c = new THREE.Mesh(m.geometry, mat);
    c.matrixAutoUpdate = c.matrixWorldAutoUpdate = false;
    c.matrixWorld = m.matrixWorld;
    c.frustumCulled = false;
    casters.add(c);
    return c;
  };

  const tuftMat = material(
    MOSS_VERT + /* glsl */ `in vec4 at;
      void main(){ float r=at.w,s=mix(.012,.027,fract(r*7.3))*(1.-smoothstep(.0,.5,uPeak)),a=r*44.,c=cos(a),k=sin(a); vec3 p=position; p.xz=mat2(c,k,-k,c)*p.xz; vec4 w=modelMatrix*vec4(at.xyz+p*vec3(s,s*(1.+.9*fract(r*3.1)),s),1.); vP=w.xyz; vN=mat3(modelMatrix)*normalize(vec3(p.x,.55,p.z)); vec3 f=(modelMatrix*vec4(at.xyz,1.)).xyz+vec3(0.,.02,0.); vK=vec3(position.y,r,glance(f)); gl_Position=projectionMatrix*viewMatrix*w; }`,
    MOSS,
    { uBank: { value: 0 } },
    { side: THREE.DoubleSide },
  );
  const bankMat = material(MOSS_VERT + /* glsl */ `void main(){ vec4 w=modelMatrix*vec4(position,1.); vP=w.xyz; vN=mat3(modelMatrix)*normal; vK=vec3(.3,.5,glance(vP)); gl_Position=projectionMatrix*viewMatrix*w; }`, MOSS, { uBank: { value: 1 } }, { side: THREE.DoubleSide });
  const blade = tuft();
  const banks: THREE.Object3D[] = [];
  const stones = ROCKS.map((s, i) => {
    const m = new THREE.Mesh(bag.add(cut[i].geometry), material(/* glsl */ `out vec3 vP; out vec3 vN; out vec3 vO; out vec2 vUv; out mat3 vM; void main(){ vec4 w=modelMatrix*vec4(position,1.); vP=w.xyz; vM=mat3(modelMatrix); vN=vM*normal; vO=position; vUv=uv; gl_Position=projectionMatrix*viewMatrix*w; }`, ROCK, { uSkin: { value: weather(renderer, bag, cut[i].geometry, s.seed * 1.7, i ? 1024 : 2048) } }));
    m.position.set(s.x, -0.012, s.z);
    const grown = moss(cut[i].waist, s.seed, isles[i], 6000);
    const bank = new THREE.Mesh(bag.add(grown.bank), bankMat);
    const g = bag.add(new THREE.InstancedBufferGeometry());
    g.setAttribute('position', blade.getAttribute('position'));
    g.setAttribute('at', new THREE.InstancedBufferAttribute(new Float32Array(grown.at), 4));
    g.instanceCount = grown.at.length / 4;
    const tufts = new THREE.Mesh(g, tuftMat);
    tufts.frustumCulled = false;
    m.add(bank, tufts);
    banks.push(bank, tufts);
    m.renderOrder = -2;
    scene.add(m);
    cast(m);
    clouds.solid(m);
    return m;
  });
  bag.add(blade);

  // ---- The gravel

  const stuff = grit(renderer, bag);
  const gravel = new THREE.Mesh(
    bag.add(ground(576, 400)),
    material(/* glsl */ `precision highp sampler2D; out vec3 vP; uniform sampler2D uH; void main(){ vP=position; vP.y=textureLod(uH,position.xz/vec2(${BED.x.toFixed(2)},${BED.y.toFixed(2)})+.5,0.).r; gl_Position=projectionMatrix*viewMatrix*vec4(vP,1.); }`, GRAVEL, { uGrit: { value: stuff.shape }, uTint: { value: stuff.tint } }),
  );
  gravel.frustumCulled = false;
  scene.add(gravel);
  const floor = clouds.solid(new THREE.Mesh(bag.add(new THREE.PlaneGeometry(2 * WIDE, 24).rotateX(-Math.PI / 2)), plain), 'ground');

  // ---- The wall, the trees, and the sky that takes their place

  const wallGeo = bag.add(new THREE.BoxGeometry(2 * WIDE, 0.96, 0.22).translate(0, 0.46, -3.62));
  const tiles = bag.add(new THREE.BoxGeometry(2 * WIDE, 0.045, 0.36).rotateX(0.52).translate(0, 1.0, -3.5));
  const trees = bag.add(new THREE.PlaneGeometry(2.4 * WIDE, 16).translate(0, 7, -5.8));
  const walls = [wallGeo, tiles, trees].map((g, i) => {
    const m = new THREE.Mesh(g, material(PLAIN, WALL, { uPart: { value: i } }));
    scene.add(m);
    return m;
  });
  const stops = [floor, clouds.solid(walls[0], 'wall'), clouds.solid(walls[2], 'wall')];
  const backdrop = new THREE.Mesh(
    bag.add(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3))),
    material(/* glsl */ `out vec3 vD; uniform mat4 uBack; uniform vec3 uEye; void main(){ vec4 h=uBack*vec4(position.xy,1.,1.); vD=h.xyz/h.w-uEye; gl_Position=vec4(position.xy,1.,1.); }`, BACKDROP, { uBack: { value: new THREE.Matrix4() }, uEye: { value: new THREE.Vector3() } }, { depthWrite: false }),
  );
  backdrop.frustumCulled = false;
  backdrop.renderOrder = 5;
  scene.add(backdrop);

  // ---- The rake

  const tool = new THREE.Mesh(rake(state.tines), material(/* glsl */ `in float tag; out vec3 vP; out vec3 vN; out vec3 vO; out float vTag; void main(){ vec4 w=modelMatrix*vec4(position,1.); vP=w.xyz; vN=mat3(modelMatrix)*normal; vO=position; vTag=tag; gl_Position=projectionMatrix*viewMatrix*w; }`, WOOD));
  const toolShade = cast(tool);
  scene.add(tool);
  bag.defer(() => tool.geometry.dispose());
  // Put down on the gravel, handle toward whoever left it there
  const rest = { x: 0.92, z: 1.12, a: 0.34 };
  const held = { x: rest.x, z: rest.z, y: 0, a: rest.a, vy: 0, lie: 1 };
  tool.rotation.order = 'YXZ';
  let raked = 0;

  // ---- Leaves

  const rand = rng(77);
  const leafA = new THREE.InstancedBufferAttribute(new Float32Array(LEAVES * 4), 4).setUsage(THREE.DynamicDrawUsage);
  const leafB = new THREE.InstancedBufferAttribute(new Float32Array(LEAVES * 4), 4).setUsage(THREE.DynamicDrawUsage);
  const maple = bag.add(new THREE.InstancedBufferGeometry());
  const shape = bag.add(momiji());
  maple.setAttribute('position', shape.getAttribute('position'));
  maple.setAttribute('normal', shape.getAttribute('normal'));
  maple.setIndex(shape.getIndex());
  maple.setAttribute('iA', leafA);
  maple.setAttribute('iB', leafB);
  const LEAF_VERT = /* glsl */ `in vec4 iA,iB; out vec3 vP; out vec3 vN; out vec2 vK;
    void main(){ float c=cos(iB.x),s=sin(iB.x); vec3 p=position,n=normal; p.y*=1.+1.4*fract(iB.w*9.); mat3 yaw=mat3(c,0.,-s,0.,1.,0.,s,0.,c); float a=cos(iB.y),b=sin(iB.y),d=cos(iB.z),e=sin(iB.z); mat3 m=yaw*mat3(1.,0.,0.,0.,a,b,0.,-b,a)*mat3(d,e,0.,-e,d,0.,0.,0.,1.); vP=m*p*iA.w+iA.xyz; vN=m*n; vK=vec2(length(position.xz),iB.w); gl_Position=projectionMatrix*viewMatrix*vec4(vP,1.); }`;
  const foliage = new THREE.Mesh(maple, material(LEAF_VERT, LEAF, {}, { side: THREE.DoubleSide }));
  foliage.frustumCulled = false;
  scene.add(foliage);
  const leafShade = cast(foliage, bag.add(new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, side: THREE.DoubleSide, colorWrite: false, vertexShader: LEAF_VERT, fragmentShader: 'out highp vec4 o; void main(){ o=vec4(1.); }' })));
  const drop = (l: { x: number; z: number; y: number }, high: boolean) => {
    l.x = -3.4 + 7 * rand();
    l.z = -2.4 + 5 * rand();
    l.y = high ? 2.4 + 1.6 * rand() : 0;
  };
  const leaves = Array.from({ length: LEAVES }, (_, i) => {
    const l = { x: 0, y: 0, z: 0, vx: 0, vz: 0, vy: 0, a: rand() * 6.3, spin: 0, tx: 0.2 * (rand() - 0.5), tz: 0.2 * (rand() - 0.5), hue: rand(), size: 0.048 + 0.026 * rand(), born: i < 11 ? 0 : 4 + (i - 11) * 5.5 };
    drop(l, i >= 11);
    return l;
  });

  // ---- The cranes

  const flock = new Flock();
  const bird = bag.add(crane());
  bird.setAttribute('iAt', flock.at);
  bird.setAttribute('iFly', flock.fly);
  bird.instanceCount = BIRDS;
  const craneMat = material(CRANE_VERT, CRANE, { uShow: { value: 0 } }, { side: THREE.DoubleSide });
  const skein = new THREE.Mesh(bird, craneMat);
  skein.frustumCulled = false;
  skein.renderOrder = 9;
  scene.add(skein);
  const skeinShade = cast(skein, bag.add(new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, side: THREE.DoubleSide, colorWrite: false, vertexShader: CRANE_VERT, fragmentShader: 'out highp vec4 o; void main(){ o=vec4(1.); }' })));

  // ---- Where we are, between the two

  let up = twist;
  let morph = twist ? 1 : 0;
  // The camera's goal is carried from one view to the other along an S-curve. Set all at once, the camera would
  // set off at full speed the moment the switch is thrown.
  const shot = () => ({ y: orbit.target.y, z: orbit.target.z, pitch: orbit.pitch, radius: orbit.radius });
  const glide = { from: shot(), to: shot(), u: 1 };
  const aim = (g: ReturnType<typeof shot>) => {
    orbit.target.set(0.05, g.y, g.z);
    orbit.pitch = g.pitch;
    orbit.radius = g.radius;
  };
  const view = (on: boolean) => {
    glide.from = shot();
    glide.to = { y: on ? 0.42 : 0.24, z: on ? -0.1 : 0.05, pitch: on ? 0.17 : 0.27, radius: on ? 8.3 : 7.6 };
    glide.u = 0;
  };
  const carry = (dt: number) => {
    if (glide.u >= 1) return;
    glide.u = Math.min(1, glide.u + dt / 2.5);
    const e = smooth(0, 1, glide.u);
    const { from: a, to: b } = glide;
    aim({ y: lerp(a.y, b.y, e), z: lerp(a.z, b.z, e), pitch: lerp(a.pitch, b.pitch, e), radius: lerp(a.radius, b.radius, e) });
  };
  view(up);
  glide.u = 1;
  aim(glide.to);
  orbit.snap();
  if (up) flock.enter(true);

  let baked = '';
  const light = () => {
    const d = smooth(0.06, 0.72, morph);
    const el = lerp(0.44, 0.25, d);
    const az = state.azimuth - 0.78 * d;
    (U.uSun.value as THREE.Vector3).set(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el));
    (U.uSunCol.value as THREE.Color).setRGB(lerp(6.4, 5.6, d), lerp(4.5, 3.25, d), lerp(2.6, 1.7, d));
    U.uDawn.value = d;
    U.uPeak.value = smooth(0.34, 0.74, morph);
    shadow.aim(U.uSun.value as THREE.Vector3, new THREE.Vector3(0, 0.1, -0.2));
    const key = `${state.azimuth.toFixed(4)} ${d.toFixed(3)}`;
    if (key !== baked) sky.faces();
    baked = key;
    look.exposure = lerp(1.45, 1.12, d);
    look.shadowTint.setRGB(lerp(0.97, 0.93, d), lerp(0.99, 0.985, d), lerp(1.03, 1.09, d));
    look.highTint.setRGB(lerp(1.01, 1.03, d), 1, lerp(0.975, 0.94, d));
    look.aperture = lerp(APERTURE, 0, smooth(0.1, 0.42, morph));
    look.ao = lerp(0.9, 0, smooth(0.16, 0.42, morph));
    look.bloom = lerp(0.05, 0.085, d);
    look.contrast = lerp(1.2, 1.24, d);
    look.saturation = lerp(1.16, 1.3, d);
  };

  // ---- Hands

  const flat = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const hit = new THREE.Vector3();
  const goal = new THREE.Vector3(rest.x, 0, rest.z);
  const wind = new THREE.Vector2();
  let hand: 'rake' | 'stone' | 'lead' | null = null;
  let over = false; // the pointer is above the gravel
  let picked = -1;
  let offX = 0;
  let offZ = 0;

  /** Which stone is under the pointer. A cone is near enough. */
  const under = (ray: THREE.Ray) => {
    let best = -1;
    let near = Infinity;
    ROCKS.forEach((s, i) => {
      const m = stones[i].position;
      const top = s.h * 1.05;
      const t0 = (top - ray.origin.y) / ray.direction.y;
      const t1 = -ray.origin.y / ray.direction.y;
      const a = Math.max(0, Math.min(t0, t1));
      const b = Math.max(t0, t1);
      if (!(b > 0)) return;
      for (let k = 0; k <= 28; k++) {
        const t = lerp(a, b, k / 28);
        const y = (ray.origin.y + ray.direction.y * t) / top;
        if (y < -0.01 || y > 1.01) continue;
        const x = ray.origin.x + ray.direction.x * t - m.x - s.lean[0] * y * s.r;
        const z = ray.origin.z + ray.direction.z * t - m.z - s.lean[1] * y * s.r;
        if (Math.hypot(x, z) < cut[i].radius * (1.04 - 0.72 * y) && t < near) {
          near = t;
          best = i;
        }
      }
    });
    return best;
  };
  const onBed = () => Math.abs(hit.x) < BED.x / 2 && hit.z < BED.y / 2 && hit.z > -3.3;

  /** Keep the head of the rake off the stones and out of the moss. */
  const clear = (p: { x: number; z: number; a: number }) => {
    const half = (state.tines * TINE) / 2;
    const ex = -Math.sin(p.a);
    const ez = Math.cos(p.a);
    const off = (x: number, z: number, min: number) => {
      const t = clamp((x - p.x) * ex + (z - p.z) * ez, -half, half);
      const dx = p.x + ex * t - x;
      const dz = p.z + ez * t - z;
      const d = Math.hypot(dx, dz) || 1e-3;
      if (d < min) {
        p.x += (dx / d) * (min - d);
        p.z += (dz / d) * (min - d);
      }
    };
    spots.forEach((s, i) => {
      off(s.x, s.y, s.z * 1.12 + 0.05);
      off(s.x + isles[i].x, s.y + isles[i].y, isles[i].z + 0.04);
    });
    p.x = clamp(p.x, -BED.x / 2 + 0.1, BED.x / 2 - 0.1);
    p.z = clamp(p.z, -3.2, BED.y / 2 - 0.05);
  };

  const moveRake = (dt: number, time: number) => {
    const down = hand === 'rake';
    const from = { ...held };
    if (down || (over && !hand)) {
      const k = 1 - Math.exp(-dt * (down ? 17 : 12));
      held.x += (goal.x - held.x) * k;
      held.z += (goal.z - held.z) * k;
    } else {
      const k = 1 - Math.exp(-dt * 3.2);
      held.x += (rest.x - held.x) * k;
      held.z += (rest.z - held.z) * k;
    }
    clear(held);
    const dx = held.x - from.x;
    const dz = held.z - from.z;
    const far = Math.hypot(dx, dz);
    if (down && far > 1e-5) {
      // It trails, and either way round is the same to a rake
      let d = Math.atan2(dz, dx) - held.a;
      d = Math.atan2(Math.sin(d), Math.cos(d));
      if (Math.abs(d) > Math.PI / 2) d -= Math.sign(d) * Math.PI;
      held.a += d * (1 - Math.exp(-far / 0.1));
      const back = dx * Math.cos(held.a) + dz * Math.sin(held.a) < 0 ? Math.PI : 0;
      bed.rake({ x: from.x, z: from.z, a: from.a + back }, { x: held.x, z: held.z, a: held.a + back }, state.tines);
      raked += far;
      sweepLeaves(held, held.a + back, dx, dz);
    } else if (!down) {
      const want = over ? Math.atan2(camera.position.z - held.z, camera.position.x - held.x) - 0.62 : rest.a;
      const d = want - held.a;
      held.a += Math.atan2(Math.sin(d), Math.cos(d)) * (1 - Math.exp(-dt * 4));
    }
    const near = Math.hypot(rest.x - held.x, rest.z - held.z);
    const lift = down ? 0 : over && !hand ? 0.13 + 0.01 * Math.sin(time * 2.1) : Math.min(0.3, near * 0.5);
    held.vy += ((lift - held.y) * 420 - held.vy * 34) * dt;
    held.y += held.vy * dt;
    const lie = !down && !over && near < 0.6 ? 1 : 0;
    held.lie += (lie - held.lie) * (1 - Math.exp(-dt * (lie ? 5 : 14)));
    tool.position.set(held.x, held.y - 0.004 + 0.012 * held.lie, held.z);
    tool.rotation.set(0, -held.a, -0.635 * held.lie);
    tool.updateMatrixWorld();
  };

  // ---- What the leaves do about it

  const sweepLeaves = (p: { x: number; z: number }, a: number, dx: number, dz: number) => {
    const c = Math.cos(a);
    const s = Math.sin(a);
    const half = (state.tines * TINE) / 2 + 0.03;
    for (const l of leaves) {
      if (l.y > 0.1) continue;
      const x = l.x - p.x;
      const z = l.z - p.z;
      const v = x * c + z * s;
      if (Math.abs(-x * s + z * c) < half && v > -0.09 && v < 0.05) {
        const push = 0.05 - v;
        l.x += c * push + dx * 0.4;
        l.z += s * push + dz * 0.4;
        l.a += (rand() - 0.5) * 0.5;
        l.tx = 0.7 * (rand() - 0.5);
        l.tz = 0.7 * (rand() - 0.5);
        l.y = Math.max(l.y, 0.012);
      }
    }
  };
  /** Moss is a soft place to land. */
  const cushion = (x: number, z: number) => {
    let h = 0;
    spots.forEach((s, i) => {
      const k = Math.hypot(x - s.x - isles[i].x, z - s.y - isles[i].y) / isles[i].z;
      if (k < 1) h = Math.max(h, 0.03 + 0.055 * Math.sqrt(1 - k * k));
    });
    return h;
  };
  const moveLeaves = (dt: number, time: number) => {
    const front = bed.sweeping;
    leaves.forEach((l, i) => {
      if (l.born > 0) l.born -= calm ? 0 : dt;
      const waiting = l.born > 0;
      if (!waiting) {
        if (front >= 0 && Math.abs((front - 0.5) * BED.x - l.x) < 0.35 && l.y < 0.6) {
          // Combing the whole bed at once takes a gust
          l.vx = 3.4 + 2 * rand();
          l.vy = 1.1 + 1.2 * rand();
          l.vz = (rand() - 0.5) * 1.4;
          l.spin = 9 * (rand() - 0.5);
        }
        if (l.y > 0.002) {
          const f = time * 2.3 + i * 1.7;
          l.vx += (state.breeze * 0.9 + 0.55 * Math.sin(f) - l.vx) * Math.min(1, dt * 1.4);
          l.vz += (0.4 * Math.cos(f * 0.8) - l.vz) * Math.min(1, dt * 1.4);
          l.vy += (-0.62 - 0.22 * Math.cos(f * 2) - l.vy) * Math.min(1, dt * 2.6);
          l.x += l.vx * dt;
          l.z += l.vz * dt;
          l.y += l.vy * dt;
          l.tx = 0.75 * Math.sin(f * 1.1);
          l.tz = 0.75 * Math.cos(f * 0.9);
          l.a += (l.spin + 0.9 * Math.sin(f * 0.4)) * dt;
          if (l.y <= 0) {
            l.y = 0;
            l.vx = l.vy = l.vz = l.spin = 0;
            l.tx = 0.3 * (rand() - 0.5);
            l.tz = 0.3 * (rand() - 0.5);
          }
          if (Math.abs(l.x) > 5.4) {
            drop(l, true);
            l.born = 2 + 7 * rand();
          }
        }
        for (const s of spots) {
          const d = Math.hypot(l.x - s.x, l.z - s.y);
          if (d < s.z * 1.1 && l.y < 0.3 && d > 1e-3) {
            l.x = s.x + ((l.x - s.x) / d) * s.z * 1.1;
            l.z = s.y + ((l.z - s.y) / d) * s.z * 1.1;
          }
        }
      }
      leafA.setXYZW(i, l.x, l.y + 0.013 + (l.y < 0.4 ? cushion(l.x, l.z) : 0), l.z, waiting ? 0 : l.size);
      leafB.setXYZW(i, l.a, l.tx, l.tz, l.hue);
    });
    leafA.needsUpdate = leafB.needsUpdate = true;
  };

  /** Move one, and whatever is in its way. */
  const shove = (i: number, dx: number, dz: number, dt: number, depth = 0) => {
    const m = stones[i];
    const s = spots[i];
    const x = clamp(s.x + dx, -3.7, 3.7);
    const z = clamp(s.y + dz, -2.75, 2.6);
    dx = x - s.x;
    dz = z - s.y;
    if (Math.hypot(dx, dz) < 1e-6) return;
    m.position.x = s.x = x;
    m.position.z = s.y = z;
    moved.add(i);
    spots.forEach((o, j) => {
      if (j === i) return;
      const ox = o.x - s.x;
      const oz = o.y - s.y;
      const d = Math.hypot(ox, oz) || 1e-3;
      const min = (s.z + o.z) * 0.98;
      if (d >= min) return;
      if (depth < 3) shove(j, (ox / d) * (min - d), (oz / d) * (min - d), dt, depth + 1);
      // If that one had nowhere to go, neither has this
      const left = min - Math.hypot(o.x - s.x, o.y - s.y);
      if (left > 1e-4) {
        m.position.x = s.x -= (ox / d) * left;
        m.position.z = s.y -= (oz / d) * left;
      }
    });
    m.rotation.x = lerp(m.rotation.x, clamp((-dz / dt) * 0.03, -0.05, 0.05), 0.2);
    m.rotation.z = lerp(m.rotation.z, clamp((dx / dt) * 0.03, -0.05, 0.05), 0.2);
    bed.plough(s, cut[i].lump, isles[i], dx, dz);
    for (const l of leaves) if (l.y < 0.05 && Math.hypot(l.x - x, l.z - z) < s.z * 1.25) (l.x += dx * 1.1), (l.z += dz * 1.1);
    if (morph > 0.3) clouds.wakes.push({ x0: x - dx, z0: z - dz, x1: x, z1: z, r: s.z * 1.25, depth: 0.22 });
  };
  const moved = new Set<number>();
  const moveStone = (dt: number) => {
    if (hand !== 'stone') return;
    const s = spots[picked];
    // Heavy, but not so heavy as to be dull
    const k = 1 - Math.exp(-dt * 9);
    const dx = (goal.x + offX - s.x) * k;
    const dz = (goal.z + offZ - s.y) * k;
    const slow = Math.min(1, (2.1 * dt) / (Math.hypot(dx, dz) || 1));
    shove(picked, dx * slow, dz * slow, dt);
  };

  const count = () => clamp(Math.round(state.tines), 3, BIRDS);

  /**
   * In focus are the stones, all of them, wherever they have been moved and however near you are: focused between the
   * nearest and the furthest, so that both are as sharp as each other.
   */
  const middle = new THREE.Vector3();
  const focus = () => {
    let near = Infinity;
    let far = 0;
    stones.forEach((m, i) => {
      const d = camera.position.distanceTo(middle.set(m.position.x, ROCKS[i].h * 0.45, m.position.z));
      near = Math.min(near, d);
      far = Math.max(far, d);
    });
    return (2 * near * far) / (near + far);
  };

  /** Turning or zooming while the camera glides moves both ends of the glide, so neither is undone. */
  const nudge = (move: () => void) => {
    const was = shot();
    move();
    if (glide.u >= 1) return;
    const now = shot();
    for (const g of [glide.from, glide.to]) {
      g.pitch = clamp(g.pitch + now.pitch - was.pitch, PITCH[0], PITCH[1]);
      g.radius = clamp((g.radius * now.radius) / was.radius, RADIUS[0], RADIUS[1]);
    }
  };
  bed.comb(0, true);
  if (!twist && !calm) {
    // Arrive as the last of it is being combed
    bed.step(0);
    bed.comb(0);
  }

  const step = (dt: number, t: number) => {
    U.uTime.value = t;
    morph = clamp(morph + (up ? dt : -dt) / 3.1);
    // The ground is drawn until the cloud has closed over it, and the wall until it has turned to sky. One goes before
    // the other comes in: what lies past each costs as much to find as either does to draw.
    const ground = morph < 0.48;
    const garden = morph < 0.56;
    wind.set(state.breeze, state.breeze * 0.16);
    carry(dt);
    orbit.step(dt);
    light();
    moveStone(dt);
    for (const m of stones) {
      m.rotation.x *= Math.exp(-dt * 5);
      m.rotation.z *= Math.exp(-dt * 5);
      m.updateMatrixWorld();
    }
    if (garden) {
      moveRake(dt, t);
      moveLeaves(dt, t);
      canopy.render(renderer, t, state.cover, state.breeze);
    }
    bed.step(dt);

    if (morph > 0.4) {
      flock.step(dt, t, hand === 'lead' || over ? goal : null, hand === 'lead', 0.13, count(), wind);
      if (morph > 0.9) flock.wakes(clouds.wakes, dt, count(), hand === 'lead' ? 0.2 : 0.03);
    }
    craneMat.uniforms.uShow.value = smooth(0.55, 0.8, morph);

    gravel.visible = foliage.visible = leafShade.visible = tool.visible = toolShade.visible = floor.visible = ground;
    for (const o of banks) o.visible = ground;
    for (const o of [...walls, ...stops.slice(1)]) o.visible = garden;
    // The moss goes down into the gravel as the cloud comes up. Looked at past the foot of a stone, it would be left out.
    for (const o of banks) o.position.y = -0.14 * smooth(0.26, 0.46, morph);
    skein.visible = skeinShade.visible = morph > 0.4;
    backdrop.visible = morph > 0;
    shadow.render(renderer, casters);

    // The ground goes out from under the cloud as it comes up, so that everything on it is gone before it is hidden.
    // Then the far sea comes in behind the wall, once the wall has turned to sky.
    clouds.under(smooth(0.3, 0.48, morph), smooth(0.48, 0.56, morph));
    const level = lerp(-0.5, 0.06 + 0.2 * state.cover, smooth(0.0, 0.55, morph));
    const swell = 0.56 * lerp(0.55, 1.35, state.cover) * smooth(0.05, 0.6, morph) + 0.05;
    // Until the highest of it is up through the ground there is nothing to see, and nothing to work out
    const seen = morph > 0 && (level + 0.52 * swell + 0.06 > -0.01 || morph > 0.32);
    U.uVeil.value = seen ? 1 : 0;
    if (!seen) clouds.wakes.length = 0;
    else {
      clouds.render(dt, camera, level, swell, wind.multiplyScalar(0.55), bed.level ? 0.5 : 7.5);
      (backdrop.material.uniforms.uBack.value as THREE.Matrix4).multiplyMatrices(camera.matrixWorld, camera.projectionMatrixInverse);
      (backdrop.material.uniforms.uEye.value as THREE.Vector3).copy(camera.position);
    }
    look.focus = focus();
  };

  // The knob turns smoothly and the rake follows in whole tines. Keys and small scrolls add up until they reach the next one.
  let turned: number = state.tines;
  const setTines = (v: number) => {
    turned = clamp(v, 3, BIRDS);
    const n = Math.round(turned);
    if (n === state.tines) return;
    state.tines = n;
    tool.geometry.dispose();
    tool.geometry = toolShade.geometry = rake(n);
  };

  return {
    scene,
    camera,
    look,
    modes: [{ label: 'Pattern', options: PATTERNS, get: () => bed.pattern, set: (i) => bed.comb(i) }],
    controls: [
      { kind: 'dial', label: 'Sun', get: () => state.azimuth, set: (v) => (state.azimuth = v) },
      { kind: 'wheel', label: 'Cover', ends: ['Clear', 'Deep'], min: 0, max: 1, get: () => state.cover, set: (v) => (state.cover = v) },
      { kind: 'knob', label: 'Tines', min: 3, max: BIRDS, get: () => turned, set: setTines, read: (v) => String(Math.round(v)) },
      { kind: 'knob', label: 'Breeze', min: 0, max: 1, get: () => state.breeze, set: (v) => (state.breeze = v) },
      { kind: 'hold', label: 'Level', set: (on) => (bed.level = on) },
    ],
    twist: {
      get: () => up,
      set: (on) => {
        up = on;
        hand = null;
        view(on);
        if (on && morph < 0.4) flock.enter(false);
      },
    },
    params: [
      { key: 'place', get: () => (up ? 'above the clouds' : 'the garden') },
      { key: 'pattern', get: () => PATTERNS[bed.pattern].toLowerCase() },
      { key: 'raked', get: () => `${raked.toFixed(1)} m` },
      { key: 'tines', get: () => turned, set: setTines, min: 3, max: BIRDS, digits: 0 },
      { key: 'cover', get: () => state.cover, set: (v) => (state.cover = v), min: 0, max: 1, digits: 2 },
      { key: 'breeze', get: () => state.breeze, set: (v) => (state.breeze = v), min: 0, max: 1, digits: 2 },
      { key: 'sun', get: () => Math.atan2(Math.sin(state.azimuth), Math.cos(state.azimuth)), set: (v) => (state.azimuth += Math.atan2(Math.sin(v - state.azimuth), Math.cos(v - state.azimuth))), min: -3.14, max: 3.14, digits: 2 },
      { key: 'climb', get: () => morph, digits: 2 },
    ],
    update: step,
    pointer(p: PointerInfo) {
      const met = p.ray.intersectPlane(flat, hit);
      if (p.type === 'up') {
        if (hand === 'stone') moved.forEach((i) => bed.ring(i));
        moved.clear();
        hand = null;
        // A finger that lifts is gone. Nothing will say it has left the gravel.
        if (!matchMedia('(hover: hover)').matches) over = false;
        return true;
      }
      if (met && hand) goal.set(hit.x, 0, hit.z);
      if (hand) return true;
      const s = under(p.ray);
      over = !!met && onBed() && s < 0 && (p.type === 'down' || matchMedia('(hover: hover)').matches);
      if (over) goal.set(hit.x, 0, hit.z);
      if (s >= 0) canvas.dataset.cursor = 'grab';
      else delete canvas.dataset.cursor;
      if (p.type !== 'down') return false;
      if (s >= 0 && met) {
        hand = 'stone';
        picked = s;
        offX = stones[s].position.x - hit.x;
        offZ = stones[s].position.z - hit.z;
        goal.set(hit.x, 0, hit.z);
        return true;
      }
      if (!over) return false;
      hand = up ? 'lead' : 'rake';
      return true;
    },
    orbit: (dx, dy) => nudge(() => orbit.drag(dx, dy)),
    zoom: (d) => nudge(() => orbit.zoom(d)),
    resize: (a) => orbit.resize(a),
    dispose: () => {
      delete canvas.dataset.cursor;
      bag.dispose();
    },
  };
}

/** A grid over the bed, with its outermost rows pulled a long way out. */
function ground(nx: number, nz: number) {
  const pos = new Float32Array((nx + 1) * (nz + 1) * 3);
  const idx = new Uint32Array(nx * nz * 6);
  for (let j = 0, k = 0; j <= nz; j++) for (let i = 0; i <= nx; i++, k += 3) {
    pos[k] = i === 0 ? -WIDE : i === nx ? WIDE : ((i - 1) / (nx - 2) - 0.5) * BED.x;
    pos[k + 2] = j === 0 ? -3.6 : j === nz ? 12 : ((j - 1) / (nz - 2) - 0.5) * BED.y;
  }
  for (let j = 0, k = 0; j < nz; j++) for (let i = 0; i < nx; i++, k += 6) {
    const a = j * (nx + 1) + i;
    idx.set([a, a + nx + 1, a + 1, a + 1, a + nx + 1, a + nx + 2], k);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  return g;
}
