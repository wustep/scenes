import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { Bag, SkyBake, SunShadow, clamp, lerp, patchPhysical, rng, smooth, type Uniforms } from '../../core/gpu';
import { Orbit } from '../../core/orbit';
import { defaultLook } from '../../core/post';
import { bar, circle, crossings, cut, extrude, gear, ringPoints, trace, turn, union, type P2 } from '../../core/shapes';
import type { Demo, DemoContext, PointerInfo } from '../../core/types';
import { FINISH, METAL_PARS, PLATINGS, SPILL, STUDIO, WIPE, type MetalOptions } from './finish';

/*
 * A hand-wound watch movement, in millimetres, scaled down for the scene.
 *
 * The train is real: tooth counts set the ratios, pitch circles touch, and the
 * escapement releases one tooth per beat. It runs on its mainspring, so it slows
 * and stops unless somebody winds it. It can regulate itself with a plain lever
 * escapement, or with a flying tourbillon: the same parts at half the size, riding
 * in a cage that the fourth wheel carries round once a minute.
 *
 * Put a hand on any wheel and the watch stops, as a watch does. Carry the balance off
 * to one side, let it go, and it swings from there.
 *
 * Metal reflects metal. A small cube map in the middle of the movement is redrawn
 * one face per frame, and everything that is not facing the lamps looks into it.
 */

const MM = 0.2;

// Pivot positions, y pointing away from the viewer
const BARREL: P2 = [5.4, 5.4];
const CENTRE: P2 = [0, 0];
const THIRD: P2 = [4.2, -2.0];
const FOURTH: P2 = [1.8, -5.45];
const ESCAPE: P2 = [-1.3, -7.38];
const PALLET: P2 = [-3.7, -6.48];
const BALANCE: P2 = [-7.0, -4.98];
const CROWNWHEEL: P2 = [0.1, 6.9];
const LEVER = 0;
const TOURBILLON = 1;
// The cage meshes with the fourth wheel, and carries a half-size copy of the escapement around a fixed one
const CAGE_R = 5.6;
const caged = (p: P2): P2 => [(p[0] - BALANCE[0]) * 0.5, (p[1] - BALANCE[1]) * 0.5];
const onCage = (p: P2): P2 => [BALANCE[0] + p[0], BALANCE[1] + p[1]];
const PROBE = new THREE.Vector3(-6, 2.3, -2.2);
const between = (a: P2, b: P2) => Math.atan2(b[1] - a[1], b[0] - a[0]);

interface Part {
  node: THREE.Group;
  home: THREE.Vector3;
  out: THREE.Vector3;
  tilt: THREE.Vector3;
  /** Its turn: 0 is first off the bench, 1 is the last screw. */
  order: number;
  delay: number;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  /** Where the bulk of it is, and how far it reaches. */
  mid: THREE.Vector3;
  size: number;
  /** How far it has been spun while it floats, and how fast it is still going. */
  roll: number;
  rolling: number;
  mix: number;
  spin?: () => number;
  /** Radians of balance phase per radian of finger, for scrubbing the train. */
  ratio: number;
  name: string;
  /** Belongs to one escapement only. */
  only?: number;
  /** Rides on the tourbillon cage. */
  rides?: boolean;
}

export function createCalibre({ renderer, canvas, twist, calm }: DemoContext): Demo {
  const bag = new Bag();
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(25, 1, 0.1, 80);
  const orbit = new Orbit(camera, {
    target: new THREE.Vector3(0.22, 0.1, 0.52),
    radius: 12.4,
    yaw: -0.16,
    pitch: 0.8,
    yawRange: 1.5,
    pitchRange: [0.12, 1.35],
    radiusRange: [3.6, 20],
  });
  const look = defaultLook({ exposure: 1.0, aperture: 0.045, maxBlur: 0.02, bloom: 0.05, ao: 0.9, aoRadius: 0.34, vignette: 0.7, grain: 0.02, contrast: 1.32, saturation: 1.1 });
  look.shadowTint.setRGB(0.98, 0.99, 1.03);
  look.highTint.setRGB(1.02, 1.0, 0.965);

  const state = { azimuth: -0.62, elevation: 0.95, rate: 1, plating: 0, escapement: TOURBILLON, regulate: 0, reserve: 0.82, spread: 0.84, amplitude: 4.4, exposure: 1.25 };
  const shadow = bag.add(new SunShadow(2048, 4.6, 16, 0.05, 0.014));
  const U: Uniforms = { ...shadow.uniforms, uSun: { value: new THREE.Vector3(0, 1, 0) }, uDim: { value: 0.34 }, uTime: { value: 0 } };
  // Two copies, so that one can be read while the other is drawn, and reflections can hold reflections
  const nearRT = [0, 1].map(() => bag.add(new THREE.WebGLCubeRenderTarget(256, { type: THREE.HalfFloatType, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter })));
  const near = new THREE.CubeCamera(0.02, 60, nearRT[0]);
  near.coordinateSystem = renderer.coordinateSystem;
  near.updateCoordinateSystem();
  near.position.copy(PROBE).multiplyScalar(MM);
  near.updateMatrixWorld(true);
  U.uNear = { value: nearRT[0].texture };
  U.uNearAt = { value: near.position };
  U.uPlateA = { value: new THREE.Vector3(...PLATINGS[0].colour) };
  U.uPlateB = { value: new THREE.Vector3(...PLATINGS[0].colour) };
  U.uWipe = { value: new THREE.Vector3(9, 0, 0) };
  const studio = bag.add(new SkyBake(renderer, STUDIO, { uSun: U.uSun }, 512));

  // ---- Materials --------------------------------------------------------

  const metal = (color: number[], o: MetalOptions = {}) => {
    const finish = o.finish ?? 'polish';
    const m = new THREE.MeshStandardMaterial({ color: new THREE.Color(color[0], color[1], color[2]), metalness: 1, roughness: o.roughness ?? (finish === 'polish' ? 0.13 : 0.24) });
    return patchPhysical(m, {
      key: `calibre-${finish}-${o.plated ? 1 : 0}`,
      uniforms: U,
      vertexPars: 'varying vec3 vOX,vOY,vOZ;',
      vertex: FRAME,
      pars: o.plated ? METAL_PARS + WIPE : METAL_PARS,
      surface: `${o.plated ? 'if(clearAt(vWPos)>.5) discard;' : ''} ${FINISH[finish]}
        ${o.plated ? 'diffuseColor.rgb=mix(uPlateA,uPlateB,wiped(vWPos));' : ''}
        float smudge=fbm3(vOPos.xz*.42+vOPos.y); roughnessFactor*=.86+.36*smudge;
        gVis=sunShadow(vWPos,normalize(vONrm.x*vec3(vOX)+vONrm.y*vOY+vONrm.z*vOZ)*mat3(viewMatrix));`,
      sun: 'gVis',
      radiance: 'brushed(geometryViewDir,geometryNormal,material.roughness)',
      final: `outgoingLight*=gDark;${o.plated ? ' outgoingLight+=wipeLine(vWPos);' : ''}`,
    });
  };
  const FRAME = 'mat3 mv3=mat3(modelViewMatrix); vOX=normalize(mv3*vec3(1.,0.,0.)); vOY=normalize(mv3*vec3(0.,1.,0.)); vOZ=normalize(mv3*vec3(0.,0.,1.));';

  const RHODIUM = [0.83, 0.835, 0.83];
  const GOLD = [0.93, 0.62, 0.27];
  const STEEL = [0.66, 0.665, 0.675];
  const mats = {
    plate: metal([0.235, 0.232, 0.235], { finish: 'perlage', roughness: 0.25 }),
    bridge: metal(RHODIUM, { finish: 'geneva', roughness: 0.2, plated: true }),
    gold: metal(GOLD, { finish: 'snail', roughness: 0.2 }),
    goldPolish: metal(GOLD, { roughness: 0.15 }),
    steel: metal(STEEL, { roughness: 0.1 }),
    sunray: metal(STEEL, { finish: 'sunray', roughness: 0.17 }),
    snailed: metal([0.7, 0.68, 0.65], { finish: 'snail', roughness: 0.18 }),
    brushed: metal([0.44, 0.445, 0.455], { finish: 'snail', roughness: 0.26 }),
    blued: metal([0.016, 0.056, 0.29], { finish: 'blued', roughness: 0.08 }),
    silver: metal([0.8, 0.79, 0.77], { finish: 'snail', roughness: 0.3 }),
    ink: metal([0.03, 0.03, 0.034], { finish: 'matte', roughness: 0.5 }),
  };

  // Grown sapphire, for bridges you can see the train through. The stripes are still cut into it, and its edges are ground.
  const sapphire = patchPhysical(
    new THREE.MeshPhysicalMaterial({ color: 0xffffff, metalness: 0, roughness: 0.02, ior: 1.77, transmission: 1, thickness: 0.2, dispersion: 2, attenuationColor: new THREE.Color(0.5, 0.76, 1), attenuationDistance: 0.42 }),
    {
      key: 'calibre-sapphire',
      uniforms: U,
      vertexPars: 'varying vec3 vOX,vOY,vOZ;',
      vertex: FRAME,
      pars: 'varying vec3 vOX,vOY,vOZ; float gEdge=0.;' + WIPE,
      surface: `if(clearAt(vWPos)<.5) discard;
        gEdge=1.-smoothstep(.25,.6,abs(vONrm.y)); roughnessFactor=mix(roughnessFactor,.42,gEdge);
        if(vONrm.y>.9){ float q=dot(vOPos.xz,vec2(.829,-.559))/1.55; float s=fract(q)*2.-1.; normal=normalize(normal+normalize(vOX*.829-vOZ*.559)*s*.13*smoothstep(1.,.96,abs(s))); }`,
      final: `vec3 ground=getIBLIrradiance(normal)*vec3(.78,.94,1.06)*.58; outgoingLight=mix(outgoingLight,ground+outgoingLight*.35,gEdge*.75);
        float bevel=smoothstep(.60,.68,vONrm.y)*smoothstep(.80,.74,vONrm.y); outgoingLight+=getIBLRadiance(geometryViewDir,normal,.12)*bevel*.55;
        outgoingLight+=wipeLine(vWPos);`,
    },
  );

  // The far walls of a clear bridge, seen through its face. Drawing the glass itself on both sides would cost another pass.
  const farWall = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    side: THREE.BackSide,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    uniforms: U,
    vertexShader: 'out vec3 vWPos,vN; out float vFlat; void main(){ vec4 w=modelMatrix*vec4(position,1.); vWPos=w.xyz; vN=-mat3(modelMatrix)*normal; vFlat=abs(normal.y); gl_Position=projectionMatrix*viewMatrix*w; }',
    fragmentShader: `precision highp float; in vec3 vWPos,vN; in float vFlat; out vec4 o; uniform samplerCube uNear; ${WIPE}
      void main(){ if(vFlat>.5||clearAt(vWPos)<.5) discard; o=vec4(textureLod(uNear,normalize(vN),5.).rgb*vec3(.72,.92,1.08)*.30,1.); }`,
  });

  // Synthetic ruby: light goes in clear, bounces off the seat, and comes back red
  const ruby = patchPhysical(new THREE.MeshPhysicalMaterial({ color: 0x1a0004, metalness: 0, roughness: 0.04, ior: 1.76 }), {
    key: 'calibre-ruby',
    uniforms: U,
    vertexPars: 'varying vec3 vOX,vOY,vOZ; attribute vec3 aJ; varying vec3 vJ;',
    vertex: `${FRAME} vJ=aJ;`,
    pars: `${METAL_PARS} varying vec3 vJ; uniform vec3 uSun;`,
    surface: 'gVis=sunShadow(vWPos,vec3(0.,1.,0.));',
    sun: 'gVis',
    radiance: 'getIBLRadiance(geometryViewDir,geometryNormal,material.roughness)*(vJ.y<.02?.42:.8)', // the setting stands round it
    // Follow the ray in through the face, off the wall of the setting, and down to the seat. In units of the jewel's own radius.
    final: `mat3 O=mat3(vOX,vOY,vOZ); vec3 T=refract(-geometryViewDir,normal,1./1.76)*O,s=(mat3(viewMatrix)*uSun)*O,p=vJ;
      float a=max(dot(T.xz,T.xz),1e-4),b=dot(p.xz,T.xz),w=(-b+sqrt(max(b*b+a*(1.-min(dot(p.xz,p.xz),1.)),0.)))/a,d=max(p.y+.62,.05)/max(-T.y,.08),path=min(w,d); vec3 e=p+T*path; float side=step(w,d);
      vec2 r=normalize(e.xz+1e-4); vec3 B=side>.5?reflect(T,vec3(-r.x,0.,-r.y)):reflect(T,vec3(0.,1.,0.)); path+=mix(.35,max(e.y+.62,0.)/max(-T.y,.2),side); vec3 q=textureLod(envMap,inverseTransformDirection(O*normalize(B*vec3(1.,-1.,1.)+vec3(0.,.35,0.)),viewMatrix),2.5).rgb;
      // The lamp goes in one side and gathers against the other
      float far=dot(r,-normalize(s.xz+1e-4)),glow=pow(max(far*.5+.5,0.),5.)*smoothstep(.25,.95,length(e.xz)); float facet=.82+.36*vnoise(vec2(atan(r.y,r.x)*3.2,e.y*4.));
      outgoingLight+=((q*.75+.06)*facet+vec3(1.,.9,.8)*(2.2*glow+.11)*gVis)*exp(-vec3(.22,3.7,2.5)*path)*mix(.4,1.,gVis);`,
  });

  // ---- Parts ------------------------------------------------------------

  const movement = new THREE.Group();
  movement.scale.setScalar(MM);
  scene.add(movement);
  const parts: Part[] = [];
  const plated: THREE.Mesh[] = [];
  const clear: THREE.Mesh[] = [];
  const rand = rng(3);
  const add = (name: string, at: P2, y: number, out: [number, number, number], pieces: [THREE.BufferGeometry | THREE.BufferGeometry[], THREE.Material][], ratio = 0) => {
    const node = new THREE.Group();
    for (const [g, m] of pieces) {
      if (Array.isArray(g) && !g.length) continue;
      const geo = Array.isArray(g) ? mergeGeometries(g.map(strip)) : g;
      const mesh = new THREE.Mesh(geo, m);
      node.add(mesh);
      if (m !== mats.bridge) continue;
      plated.push(mesh);
      for (const g of [farWall, sapphire]) {
        const twin = new THREE.Mesh(geo, g);
        twin.renderOrder = 1;
        clear.push(twin);
        node.add(twin);
      }
    }
    const home = new THREE.Vector3(at[0], y, -at[1]);
    const p: Part = {
      node,
      home,
      out: new THREE.Vector3(out[0], out[1], out[2]),
      tilt: new THREE.Vector3(rand() - 0.5, (rand() - 0.5) * 0.5, rand() - 0.5).multiplyScalar(0.3),
      order: 0,
      delay: rand() * 0.22,
      pos: new THREE.Vector3(),
      vel: new THREE.Vector3(),
      mid: new THREE.Vector3(),
      size: 0,
      roll: 0,
      rolling: 0,
      mix: twist ? 1 : 0,
      ratio,
      name,
    };
    const box = new THREE.Box3().setFromObject(node);
    const reach = box.getSize(p.mid).x + p.mid.z;
    p.size = Math.min(5, reach * 0.22);
    box.getCenter(p.mid);
    node.position.copy(home);
    node.userData.part = p;
    movement.add(node);
    parts.push(p);
    return p;
  };
  const strip = (g: THREE.BufferGeometry) => {
    const o = g.index ? g.toNonIndexed() : g;
    for (const k of Object.keys(o.attributes)) if (k !== 'position' && k !== 'normal' && k !== 'aJ') o.deleteAttribute(k);
    return o;
  };
  const move = (g: THREE.BufferGeometry, x: number, y: number, z: number) => g.translate(x, y, -z);
  const only = (p: Part, which: number, rides = false) => {
    p.only = which;
    p.rides = rides;
    return p;
  };

  // A polished land, and a bowl in the middle to hold the oil
  const bowl = Array.from({ length: 9 }, (_, i): P2 => [lerp(0.66, 0.17, i / 8), 0.1 - 0.3 * Math.sqrt(1 - ((8 - i) / 8) ** 2)]);
  const jewel = (r: number, y: number) => {
    const g = turn([[r, y - 0.3], [r, y - 0.02], [r * 0.95, y + r * 0.06], [r * 0.84, y + r * 0.1], [r * 0.7, y + r * 0.11], ...bowl.map(([x, h]): P2 => [r * x, y + r * h]), [r * 0.17, y - 0.3]], 56, 0.6);
    const at = g.attributes.position;
    g.setAttribute('aJ', new THREE.BufferAttribute(Float32Array.from({ length: at.count * 3 }, (_, i) => (at.array[i] - (i % 3 === 1 ? y : 0)) / r), 3));
    return g;
  };
  const chaton = (r: number, y: number) => turn([[r * 1.45, y - 0.3], [r * 1.45, y + 0.03], [r * 1.38, y + 0.09], [r * 1.12, y + 0.09], [r, y + 0.01], [r, y - 0.3]], 64, 0.75);
  const pivot = (r: number, y0: number, y1: number) => turn([[r, y0], [r, y1 - r * 0.6], [r * 0.7, y1 - r * 0.15], [0, y1]], 24, 0.4);
  /** Holes for the jewels to sit in, wide enough for the gold round them to hide the edge. */
  const drill = (pts: [P2, number][]) => pts.map(([p, r]) => circle(p[0], p[1], r * 1.22));
  const setting = (pts: [P2, number][], y: number) => ({
    ruby: pts.map(([p, r]) => move(jewel(r, y), p[0], 0, p[1])),
    gold: pts.map(([p, r]) => move(chaton(r, y), p[0], 0, p[1])),
    pins: pts.map(([p, r]) => move(pivot(r * 0.155, y - 0.6, y + 0.12), p[0], 0, p[1])),
  });

  const screwHead = (r: number, h: number) => {
    const w = r * 0.13;
    const half = (s: number): P2[] => {
      const a0 = Math.asin(w / r);
      const l: P2[] = [];
      for (let i = 0; i <= 26; i++) {
        const a = a0 + ((Math.PI - 2 * a0) * i) / 26;
        l.push([Math.cos(a) * r * s, Math.sin(a) * r * s]);
      }
      return l;
    };
    return [extrude([half(1)], h * 0.45, h, r * 0.1), extrude([half(-1)], h * 0.45, h, r * 0.1), turn([[r, 0], [r, h * 0.46], [0, h * 0.46]], 48)];
  };
  const thread = (r: number, len: number) => {
    const p: P2[] = [[0, -len], [r * 0.7, -len]];
    for (let y = -len + 0.1; y < -0.5; y += 0.14) p.push([r, y], [r * 0.8, y + 0.07]);
    p.push([r * 0.9, -0.4], [r * 0.9, 0]);
    return turn(p, 24, 0.3);
  };
  const screw = (at: P2, y: number, r: number, out: number, mat = mats.blued, len = 3.4) => {
    const p = add('screw', at, y, [at[0] * (0.2 + 0.05 * Math.max(0, -at[1] - 4.6)), out + rand() * 1.4, -at[1] * 0.2], [[[...screwHead(r, r * 0.62), thread(r * 0.48, len)], mat]]);
    p.node.rotation.y = rand() * 3.14;
    p.tilt.multiplyScalar(1.8);
    return p;
  };

  // Case ring, crown and stem
  add('case', [0, 0], 0, [0, 0, 0], [
    [turn([[15.35, -2.6], [18.0, -2.6], [18.35, -2.2], [18.35, 0.1], [17.9, 0.62], [17.6, 0.72], [15.7, 0.72], [15.5, 0.6], [15.35, 0.3], [15.35, -2.6]], 220, 0.86), mats.brushed],
  ]);
  const crownGeo = [extrude([gear(38, 2.15, 0.9)], 0, 2.5, 0.22, 0.6).rotateZ(-Math.PI / 2).translate(19.2, 0, 0), turn([[0, 0], [1.75, 0], [1.75, 0.05], [1.5, 0.32], [0, 0.42]], 64, 0.8).rotateZ(-Math.PI / 2).translate(21.7, 0, 0), turn([[0.8, 0], [0.8, 1.4]], 40).rotateZ(-Math.PI / 2).translate(18.1, 0, 0)];
  add('crown', [0, 0], -0.95, [4.2, 0, 0], [[crownGeo, mats.goldPolish]]);

  // Main plate: a lower disc and an upper one with recesses milled through it
  const recess = cut(circle(0, 0, 15.2), circle(BALANCE[0], BALANCE[1], 5.0), circle(BARREL[0], BARREL[1], 7.0), union(1.2, circle(ESCAPE[0], ESCAPE[1], 2.5), bar(...ESCAPE, ...PALLET, 1.6)), circle(-10.8, 7.2, 1.0));
  const seats: [P2, number][] = [[BALANCE, 0.85], [ESCAPE, 0.6], [PALLET, 0.55]];
  const plateJewels = setting(seats, -0.72);
  const pillars: P2[] = [[12.4, 1.6], [-2.2, 11.6], [12.2, -4.6], [-6.8, 9.2], [9.4, -9.2], [-2.6, -12.6], [-12.0, 2.4]];
  add('plate', [0, 0], 0, [0, 1.2, 0], [
    [extrude([ringPoints(15.2, 220), ...seats.map(([p, r]) => ringPoints(r * 1.22, 48, p[0], p[1], true))], -1.9, -0.8, 0.1), mats.plate],
    [extrude(trace(recess, 16, 0.2, 0.2), -0.82, 0, 0.13), mats.plate],
    [pillars.map((p) => move(turn([[1.2, 0], [1.2, 0.35], [1.08, 0.5], [0.86, 0.62], [0.86, 3.9], [1.08, 4.02], [1.2, 4.17], [1.2, 4.5], [0, 4.5]], 48, 0.7), p[0], 0, p[1])), mats.steel],
    [plateJewels.ruby, ruby],
    [plateJewels.gold, mats.goldPolish],
  ]).tilt.multiplyScalar(0.15);
  ([[-10.8, 7.2], [13.2, 5.6], [6.2, -12.6], [-13.0, -1.6]] as P2[]).forEach((p, i) => screw(p, i ? 0 : -0.8, 0.72, 3, mats.steel));

  /** Lets a coil move along its own length. aS runs from 0 at the inner end to 1 at the outer. */
  const bend = (m: THREE.MeshStandardMaterial, key: string, uniforms: Uniforms, pars: string, code: string) => {
    const patched = m.onBeforeCompile;
    m.onBeforeCompile = (shader, r) => {
      patched.call(m, shader, r);
      Object.assign(shader.uniforms, uniforms);
      shader.vertexShader = shader.vertexShader.replace('#include <common>', `#include <common>\nattribute float aS; ${pars}`).replace('#include <begin_vertex>', `#include <begin_vertex>\n${code}`);
    };
    m.customProgramCacheKey = () => `calibre-${key}`;
  };

  // Barrel, with the mainspring coiled inside
  const drum = extrude([gear(80, 6.5), ringPoints(5.4, 90, 0, 0, true)], 0.4, 1.35, 0.06);
  const wall = turn([[5.4, 0.42], [5.75, 0.42], [5.75, 2.3], [5.65, 2.4], [5.4, 2.4], [5.4, 0.42]], 128);
  const barrelSpin = () => ang.barrel;
  add('barrel', BARREL, 0, [3.4, 3.4, -1.4], [[[drum, wall, turn([[0, 0.42], [5.5, 0.42], [5.5, 0.6], [0, 0.6]], 96)], mats.gold], [turn([[1.1, 0.5], [1.1, 2.3], [0, 2.3]], 32), mats.steel]], 0.012).spin = barrelSpin;
  const coil = (turns: number, r0: number, r1: number, h: number, t: number, seg: number) => {
    const g = new THREE.PlaneGeometry(1, 1, seg, 1);
    const front = g.toNonIndexed();
    const make = (off: number) => {
      const c = front.clone();
      const p = c.attributes.position as THREE.BufferAttribute;
      const n = c.attributes.normal as THREE.BufferAttribute;
      const s = new Float32Array(p.count);
      for (let i = 0; i < p.count; i++) {
        const k = p.getX(i) + 0.5;
        const a = k * turns * 6.2831853;
        const r = r0 + (r1 - r0) * k + off;
        n.setXYZ(i, Math.cos(a) * Math.sign(off || 1), 0, -Math.sin(a) * Math.sign(off || 1));
        s[i] = k;
        p.setXYZ(i, Math.cos(a) * r, (p.getY(i) + 0.5) * h, -Math.sin(a) * r);
      }
      c.setAttribute('aS', new THREE.BufferAttribute(s, 1));
      c.deleteAttribute('uv');
      return c;
    };
    const top = front.clone();
    const p = top.attributes.position as THREE.BufferAttribute;
    const n = top.attributes.normal as THREE.BufferAttribute;
    const s = new Float32Array(p.count);
    for (let i = 0; i < p.count; i++) {
      const k = p.getX(i) + 0.5;
      const a = k * turns * 6.2831853;
      const r = r0 + (r1 - r0) * k + p.getY(i) * t;
      p.setXYZ(i, Math.cos(a) * r, h, -Math.sin(a) * r);
      n.setXYZ(i, 0, 1, 0);
      s[i] = k;
    }
    top.setAttribute('aS', new THREE.BufferAttribute(s, 1));
    top.deleteAttribute('uv');
    return mergeGeometries([make(t / 2), make(-t / 2), top]);
  };
  // Wound, its coils hug the arbor. Run down, they lie against the wall of the barrel.
  const uWound = { value: 1 };
  const mainspring = metal([0.5, 0.5, 0.52], { roughness: 0.2 });
  mainspring.side = THREE.DoubleSide;
  bend(mainspring, 'mainspring', { uWound }, 'uniform float uWound;', `float r0_=length(transformed.xz); float r_=r0_-(1.2+4.*aS)+1.2+4.*pow(aS,mix(.40,2.3,uWound)); transformed.xz*=r_/r0_;`);
  add('mainspring', BARREL, 0.62, [3.8, 7.2, -1.6], [[coil(11, 1.2, 5.2, 1.5, 0.1, 1100), mainspring]], 0.012).spin = barrelSpin;
  add('barrel lid', BARREL, 2.4, [4.2, 10.6, -1.8], [[extrude([ringPoints(5.72, 160), ringPoints(0.6, 40, 0, 0, true), ...crossings(3, 4.9, 2.0, 0.42, 0.5, 0.6)], 0, 0.24, 0.09), mats.snailed]], 0.012).spin = barrelSpin;

  // Going train
  interface W { z: number; r: number; rim: number; hub: number; spokes: number; w: number; y: number; pz: number; pr: number; p0: number; p1: number; a0: number; a1: number }
  const arbor = (w: W, wheelPhase: number, pinionPhase: number) => ({
    wheel: extrude([gear(w.z, w.r), ringPoints(0.3, 24, 0, 0, true), ...crossings(w.spokes, w.rim, w.hub, w.w, 0.3)], w.y, w.y + 0.3, 0.055).rotateY(wheelPhase),
    steel: [extrude([gear(w.pz, w.pr, 0.95)], w.p0, w.p1, 0.05).rotateY(pinionPhase), turn([[w.pr * 0.5, w.a0], [w.pr * 0.5, w.a1 - 0.3], [w.pr * 0.22, w.a1 - 0.28], [w.pr * 0.2, w.a1], [0, w.a1]], 24)],
    hub: turn([[w.hub * 0.62, w.y - 0.05], [w.hub * 0.62, w.y + 0.42], [w.hub * 0.5, w.y + 0.52], [0, w.y + 0.52]], 40),
  });
  const train = (name: string, at: P2, w: W, prev: P2, next: P2, out: [number, number, number], ratio: number, spin: () => number) => {
    // A tooth points at the next wheel; a gap in the pinion faces the previous one.
    const g = arbor(w, between(at, next), between(at, prev) + Math.PI / w.pz);
    add(name, at, 0, out, [[g.wheel, mats.gold], [[...g.steel], mats.steel], [g.hub, mats.goldPolish]], ratio).spin = spin;
  };
  train('centre wheel', CENTRE, { z: 80, r: 4.0, rim: 3.3, hub: 1.15, spokes: 5, w: 0.27, y: 2.8, pz: 14, pr: 1.1375, p0: 0.35, p1: 1.5, a0: 0, a1: 5.4 }, BARREL, THIRD, [-1.2, 9.6, -1.4], 0.07, () => ang.centre);
  train('third wheel', THIRD, { z: 72, r: 3.6, rim: 2.95, hub: 0.95, spokes: 5, w: 0.24, y: 3.6, pz: 13, pr: 0.65, p0: 2.6, p1: 3.4, a0: 0, a1: 5.4 }, CENTRE, FOURTH, [3.6, 10.6, 1.6], 0.42, () => ang.third);
  train('fourth wheel', FOURTH, { z: 64, r: 3.2, rim: 2.6, hub: 0.85, spokes: 5, w: 0.2, y: 2.0, pz: 12, pr: 0.6, p0: 3.35, p1: 4.1, a0: 0, a1: 5.4 }, THIRD, ESCAPE, [1.8, 6.4, 3.4], 2.5, () => ang.fourth);

  const clubs: P2[] = [];
  const CLUB: P2[] = [[0.0, 1.4], [0.3, 1.86], [0.27, 1.95], [0.55, 2.08], [0.6, 1.96], [0.54, 1.78], [0.5, 1.55], [0.64, 1.4]];
  for (let i = 0; i < 15; i++) for (const [t, r] of CLUB) clubs.push([Math.cos(((i + t) / 15) * 6.2831853) * r, Math.sin(((i + t) / 15) * 6.2831853) * r]);
  const escapeRim = () => extrude([clubs, ...crossings(4, 1.12, 0.48, 0.12, 0, 0.14)], 1.12, 1.36, 0.035);
  only(add('escape wheel', ESCAPE, 0, [-0.6, 5.0, 4.6], [
    [escapeRim(), mats.steel],
    [[extrude([gear(9, 0.45, 0.95)], 1.7, 2.6, 0.04).rotateY(between(ESCAPE, FOURTH) + Math.PI / 9), pivot(0.16, -0.6, 5.4)], mats.steel],
  ], 16), LEVER).spin = () => ang.escape;

  const forkAngle = between(PALLET, BALANCE);
  const toEscape = between(PALLET, ESCAPE) - forkAngle;
  const arm = (s: number): P2 => [Math.cos(toEscape + s * 0.95) * 1.6, Math.sin(toEscape + s * 0.95) * 1.6];
  const forkShape = cut(union(0.35, circle(0, 0, 0.42), bar(0, 0, ...arm(1), 0.3, 0.2), bar(0, 0, ...arm(-1), 0.3, 0.2), bar(0, 0, 2.55, 0, 0.26, 0.17), bar(2.55, 0, 3.0, 0.3, 0.17, 0.09), bar(2.55, 0, 3.0, -0.3, 0.17, 0.09)), circle(0, 0, 0.12));
  const stones = () => [1, -1].map((s) => {
    const a = arm(s);
    const g = new THREE.BoxGeometry(0.62, 0.3, 0.24);
    const at = g.attributes.position;
    g.setAttribute('aJ', new THREE.BufferAttribute(Float32Array.from({ length: at.count * 3 }, (_, i) => [at.getX((i / 3) | 0) * 2.2, at.getY((i / 3) | 0) * 1.6 - 0.24, at.getZ((i / 3) | 0) * 4][i % 3]), 3));
    return g.rotateY(toEscape + s * 0.35).translate(a[0] + Math.cos(toEscape) * 0.18, 1.24, -(a[1] + Math.sin(toEscape) * 0.18));
  });
  const fork = () => extrude(trace(forkShape, 4, 0.05, 0.06), 1.1, 1.38, 0.05);
  only(add('pallet fork', PALLET, 0, [-2.0, 4.0, 5.0], [[[fork(), pivot(0.12, -0.7, 2.2)], mats.steel], [stones(), ruby]]), LEVER).spin = () => forkAngle + ang.fork;

  // Balance: rim, timing screws, roller and impulse jewel
  const rim = extrude([ringPoints(4.25, 200), ...crossings(3, 3.78, 0.7, 0.24, 0, 0.3)], 3.02, 3.5, 0.07);
  const timing: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 18; i++) {
    const a = ((i + 0.5) / 18) * 6.2831853;
    timing.push(turn([[0.1, 0], [0.1, 0.1], [0.2, 0.1], [0.2, 0.34], [0.16, 0.4], [0, 0.4]], 20, 0.7).rotateZ(-Math.PI / 2).translate(4.2, 3.26, 0).rotateY(a));
  }
  const balance = (top: P2[], k: number): [THREE.BufferGeometry | THREE.BufferGeometry[], THREE.Material][] => [
    [[rim, ...timing], mats.goldPolish],
    [[turn([[0.62, 1.5], [0.62, 1.72], [0.3, 1.74], [0.3, 2.9], [0.72, 2.92], [0.72, 3.62], [0.32, 3.7], ...top], 40, 0.7), pivot(0.12, -0.8, 1.5)], mats.steel],
    [new THREE.CylinderGeometry(0.075 * k, 0.075 * k, 0.5, 16).translate(0.56 * k, 1.35, 0), ruby],
  ];
  // At rest the impulse jewel sits in the fork
  const inBeat = between(BALANCE, PALLET);
  only(add('balance', BALANCE, 0, [-3.0, 8.4, 2.6], balance([[0.26, 4.4], [0.1, 4.5], [0.09, 5.5], [0, 5.5]], 1), -1), LEVER).spin = () => ang.balance + inBeat;
  only(add('balance', BALANCE, 0, [-3.0, 9.0, 2.6], balance([[0.26, 4.1], [0.1, 4.2], [0.09, 4.42], [0, 4.42]], 0.5), -1), TOURBILLON).spin = () => ang.balance + inBeat + ang.cage;

  // Hairspring: breathes with the balance, and stretches into a cone when time stops
  const uCoil = { value: new THREE.Vector2() };
  const hair = metal([0.035, 0.13, 0.72], { roughness: 0.22 });
  hair.side = THREE.DoubleSide;
  bend(
    hair,
    'hairspring',
    { uCoil },
    'uniform vec2 uCoil;',
    `float w_=uCoil.x*(1.-aS); float r_=length(transformed.xz)*(1.+.035*uCoil.x*sin(aS*3.14159)); vec2 e_=normalize(transformed.xz); float c_=cos(w_),s_=sin(w_);
     transformed.xz=vec2(e_.x*c_+e_.y*s_,-e_.x*s_+e_.y*c_)*r_; transformed.y+=uCoil.y*pow(1.-aS,1.4);`,
  );
  add('hairspring', BALANCE, 3.95, [-3.2, 11.0, 2.8], [[coil(11.4, 0.42, 2.75, 0.24, 0.075, 1300), hair]]).spin = () => ang.cage * shows[TOURBILLON];

  const onRing = (a: number): [number, number, number] => [Math.cos(a) * 4.96, 0, Math.sin(a) * 4.96];

  // The tourbillon. Everything on the cage turns with it, and its escape pinion rolls around a wheel that never moves.
  const E = caged(ESCAPE);
  const F = caged(PALLET);
  const small = (g: THREE.BufferGeometry) => g.scale(0.5, 1, 0.5);
  const polarP = (r: number, a: number): P2 => [Math.cos(a) * r, Math.sin(a) * r];
  const posts = [0, 1, 2].map((k) => 0.35 + (k * Math.PI * 2) / 3);
  only(
    add('fixed wheel', BALANCE, 0, [-3.0, 1.7, 2.6], [
      [extrude([gear(52, 2.59), ...crossings(4, 2.05, 1.1, 0.26, 0.4, 0.3)], -0.36, -0.06, 0.05), mats.gold],
      [turn([[1.5, -0.82], [1.5, -0.5], [1.0, -0.38], [1.0, 0.12], [0.84, 0.28], [0.5, 0.28], [0.5, -0.8]], 64, 0.7), mats.steel],
    ]),
    TOURBILLON,
  );
  const track = cut(union(1.4, circle(BALANCE[0], BALANCE[1], 6.62), circle(ESCAPE[0], ESCAPE[1], 2.75), bar(...ESCAPE, ...PALLET, 1.8)), circle(BALANCE[0], BALANCE[1], 5.04));
  const ticks = Array.from({ length: 60 }, (_, i) => {
    const long = i % 5 === 0;
    return move(new THREE.BoxGeometry(long ? 0.62 : 0.36, 0.02, long ? 0.12 : 0.055).translate(long ? 6.1 : 6.23, 0.17, 0).rotateY((i / 60) * Math.PI * 2), BALANCE[0], 0, BALANCE[1]);
  });
  only(add('seconds track', [0, 0], 0, [-1.6, 3.0, 1.6], [[extrude(trace(track, 16, 0.14, 0.14), 0.01, 0.17, 0.05), mats.silver], [ticks, mats.ink]]), TOURBILLON);
  const cageSeats: [P2, number][] = [[E, 0.32], [F, 0.27]];
  const cageCock = cut(union(0.6, circle(E[0], E[1], 0.52), circle(F[0], F[1], 0.44), bar(...E, ...F, 0.3), bar(...E, ...polarP(4.85, Math.atan2(E[1], E[0])), 0.4, 0.3)), ...drill(cageSeats));
  const cageJewels = setting(cageSeats, 1.9);
  only(
    add('cage base', BALANCE, 0, [-3.2, 4.4, 2.8], [
      [extrude([gear(112, CAGE_R), ...crossings(3, 4.72, 1.0, 0.24, posts[0], 0.5)], 2.0, 2.3, 0.05), mats.gold],
      [[turn([[0.66, 2.52], [0.66, 1.72], [0.98, 1.72], [0.98, 2.4], [0.86, 2.52], [0.66, 2.52]], 64, 0.8), extrude(trace(cageCock, 6, 0.08, 0.08), 1.64, 1.88, 0.05), ...posts.map((a) => move(turn([[0.24, 2.3], [0.24, 2.42], [0.15, 2.52], [0.15, 4.04], [0.24, 4.14], [0.24, 4.24], [0, 4.24]], 28, 0.6), ...onRing(a)))], mats.steel],
      [extrude([[[5.35, -0.17], [6.2, 0], [5.35, 0.17]]], 2.3, 2.42, 0.03).rotateY(posts[0]), mats.blued],
      [cageJewels.ruby, ruby],
      [cageJewels.gold, mats.goldPolish],
    ], 4),
    TOURBILLON,
    true,
  ).spin = () => ang.cage;
  only(add('cage escape wheel', onCage(E), 0, [-1.5, 6.9, 4.6], [[[small(escapeRim()), extrude([gear(10, 0.498, 0.95)], -0.42, 0.06, 0.03), pivot(0.08, -0.6, 1.75)], mats.steel]], 16), TOURBILLON, true).spin = () => ang.escape + ang.cage;
  only(add('cage fork', onCage(F), 0, [-3.6, 6.4, 4.6], [[[small(fork()), pivot(0.06, 0.6, 1.75)], mats.steel], [stones().map(small), ruby]]), TOURBILLON, true).spin = () => forkAngle + ang.fork + ang.cage;
  const arms = posts.map((a) => union(0.3, bar(0, 0, ...polarP(2.5, a + 0.5), 0.42, 0.25), bar(...polarP(2.5, a + 0.5), ...polarP(4.96, a), 0.25, 0.22), circle(...polarP(4.96, a), 0.4)));
  const cageTop = setting([[[0, 0], 0.46]], 4.5);
  only(add('cage bridge', BALANCE, 0, [-3.2, 14.4, 2.6], [[extrude(trace(cut(union(0.5, circle(0, 0, 0.98), ...arms), ...drill([[[0, 0], 0.46]])), 6, 0.08, 0.08), 4.24, 4.46, 0.075), mats.steel], [cageTop.ruby, ruby], [cageTop.gold, mats.goldPolish]], 4), TOURBILLON, true).spin = () => ang.cage;
  posts.forEach((a) => only(screw(onCage(polarP(4.96, a)), 4.46, 0.27, 16.6, mats.blued, 1.4), TOURBILLON, true));

  // Bridges
  const bridge = (name: string, shape: ReturnType<typeof union>, jewels: [P2, number][], out: [number, number, number], y0 = 4.5, y1 = 5.5, extra: [THREE.BufferGeometry[], THREE.Material][] = []) => {
    const j = setting(jewels, y1);
    return add(name, [0, 0], 0, out, [[extrude(trace(cut(shape, ...drill(jewels)), 16, 0.18, 0.17), y0, y1, 0.17), mats.bridge], [j.ruby, ruby], [j.gold, mats.goldPolish], [j.pins, mats.steel], ...extra]);
  };
  const seat = (p: P2, r: number) => circle(p[0], p[1], r);
  const barrelBridge = cut(
    union(2.2, seat(BARREL, 4.5), bar(...BARREL, 12.4, 1.6, 2.6, 1.75), bar(...CROWNWHEEL, -2.2, 11.6, 2.7, 1.8), seat(CROWNWHEEL, 2.9), bar(...BARREL, 3.2, 12.0, 2.6, 2.0)),
    seat([1.4, 11.0], 0.7),
  );
  bridge('barrel bridge', barrelBridge, [], [3.2, 14.2, -3.6]);
  bridge('train bridge', union(1.4, bar(...CENTRE, ...THIRD, 1.75, 1.6), bar(...THIRD, 12.2, -4.6, 1.35, 1.7), bar(...CENTRE, -4.6, 3.6, 1.5, 1.2), bar(-4.6, 3.6, -6.8, 9.2, 1.2, 1.7)), [[CENTRE, 0.78], [THIRD, 0.66]], [0.4, 14.0, 0.4]);
  bridge('escapement bridge', union(1.2, bar(9.4, -9.2, ...FOURTH, 1.7, 1.4), bar(...FOURTH, ...ESCAPE, 1.3, 1.15), bar(...ESCAPE, -2.6, -12.6, 1.05, 1.6)), [[FOURTH, 0.62], [ESCAPE, 0.54]], [2.0, 9.8, 5.0]);
  const cock = union(1.2, bar(-12.0, 2.4, -10.1, -1.2, 1.9, 1.45), bar(-10.1, -1.2, ...BALANCE, 1.3, 1.25), seat(BALANCE, 1.55));
  const regulator = cut(union(0.4, circle(0, 0, 1.28), bar(0, 0, 2.55, 1.15, 0.42, 0.16), bar(0, 0, -0.6, 2.2, 0.36, 0.2)), circle(0, 0, 0.98));
  only(add('regulator', BALANCE, 0, [-4.2, 17.2, 1.6], [[extrude(trace(regulator, 4, 0.06, 0.07), 5.52, 5.74, 0.06), mats.steel]]), LEVER).spin = () => 0.6 - state.regulate * 0.42;
  only(bridge('balance cock', cock, [], [-4.2, 15.6, 1.6], 4.5, 5.5, [
    [[move(chaton(0.62, 5.62), BALANCE[0], 0, BALANCE[1]), move(extrude([ringPoints(0.62, 40), ringPoints(0.46, 40, 0, 0, true)], 5.7, 5.78, 0.02), BALANCE[0], 0, BALANCE[1])], mats.goldPolish],
    [[move(turn([[0.6, 5.3], [0.6, 5.56], [0.5, 5.66], [0.28, 5.72], [0, 5.74]], 48, 0.4), BALANCE[0], 0, BALANCE[1])], ruby],
  ]), LEVER);

  // Power reserve: how much of the mainspring is left
  const GAUGE: P2 = [10.0, 3.0];
  add('reserve hand', GAUGE, 5.5, [3.4, 16.2, -3.4], [[[extrude(trace(union(0.2, circle(0, 0, 0.27), bar(0, 0, 1.34, 0, 0.12, 0.035), bar(0, 0, -0.42, 0, 0.12, 0.15)), 2, 0.03, 0.04), 0.1, 0.2, 0.03), turn([[0.14, 0], [0.14, 0.24], [0.1, 0.3], [0, 0.3]], 24, 0.6)], mats.blued]]).spin = () => lerp(2.5, 0.35, state.reserve);

  // Winding work on top of the barrel bridge
  const wolf = (z: number, r: number): P2[] => gear(z, r, 1.05);
  const mesh = between(BARREL, CROWNWHEEL);
  add('ratchet wheel', BARREL, 5.52, [4.6, 18.6, -4.0], [[extrude([wolf(33, 3.3)], 0, 0.5, 0.11).rotateY(mesh), mats.sunray], [turn([[1.25, 0.5], [1.25, 0.62], [0, 0.62]], 48), mats.steel]], 0).spin = () => ang.ratchet;
  add('crown wheel', CROWNWHEEL, 5.52, [0.4, 17.4, -4.6], [[extrude([wolf(22, 2.2), ringPoints(0.9, 40, 0, 0, true)], 0, 0.5, 0.1).rotateY(mesh + Math.PI + Math.PI / 22), mats.sunray], [turn([[0.9, 0], [0.9, 0.42], [0, 0.42]], 40), mats.steel]], 0).spin = () => -ang.ratchet * 1.5;
  const click = union(0.5, circle(0, 0, 0.62), bar(0, 0, 1.5, 0.55, 0.42, 0.16), bar(0, 0, -0.9, 0.6, 0.35, 0.2));
  add('click', [10.0, 7.3], 5.52, [6.6, 17.2, -4.4], [[extrude(trace(click, 3, 0.06, 0.07), 0, 0.42, 0.07).rotateY(2.55), mats.steel]]).spin = () => {
    const t = (ang.ratchet * 33) / (2 * Math.PI);
    return -0.16 * smooth(0, 0.8, t - Math.floor(t)) * (1 - smooth(0.84, 1, t - Math.floor(t)));
  };
  screw([10.0, 7.3], 5.94, 0.5, 19);
  screw(BARREL, 6.14, 0.95, 21.5);
  screw(CROWNWHEEL, 5.94, 0.72, 20.2);
  const [, , , , , , cockScrew] = pillars.map((p, i) => screw(p, 5.5, 1.02, i === 4 ? 14 : 18)); // one hangs lower, or it would hide the one behind it

  // Engraving, filled with gilt
  const engrave = (w: number, h: number, draw: (x: CanvasRenderingContext2D, cw: number, ch: number) => void) => {
    const c = document.createElement('canvas');
    c.width = 1024;
    c.height = Math.round((1024 * h) / w);
    const x = c.getContext('2d')!;
    x.fillStyle = x.strokeStyle = '#fff';
    x.textAlign = 'center';
    x.textBaseline = 'middle';
    draw(x, c.width, c.height);
    const t = bag.add(new THREE.CanvasTexture(c));
    t.anisotropy = 8;
    const m = new THREE.MeshStandardMaterial({ color: new THREE.Color(0.2, 0.085, 0.016), metalness: 1, roughness: 0.42, alphaMap: t, transparent: true, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 });
    return new THREE.Mesh(new THREE.PlaneGeometry(w, h).rotateX(-Math.PI / 2), m);
  };
  const letters = (lines: string[], size: number) => (x: CanvasRenderingContext2D, cw: number, ch: number) => {
    x.font = `600 ${size}px "Optima", "Gill Sans", "Trebuchet MS", sans-serif`;
    (x as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = `${size * 0.14}px`;
    lines.forEach((l, i) => x.fillText(l, cw / 2, ch * ((i + 0.5) / lines.length)));
  };
  const engraved: THREE.Mesh[] = [];
  const place = (m: THREE.Mesh, on: string, x: number, z: number, turned: number) => {
    m.position.set(x, 5.505, z);
    m.rotation.y = turned;
    parts.find((p) => p.name === on)!.node.add(m);
    engraved.push(m);
    return m;
  };
  const names = ['eleven jewels', 'thirteen jewels'].map((n) => place(engrave(4.7, 1.75, letters(['Calibre 3', n], 112)), 'train bridge', 8.05, 3.25, -0.314));
  place(engrave(2.2, 0.5, letters(['+             –'], 190)), 'balance cock', -9.5, 1.75, -0.85);
  place(
    engrave(3.6, 3.6, (x, cw) => {
      x.lineCap = 'butt';
      for (let i = 0; i <= 8; i++) {
        const a = lerp(-2.5, -0.35, i / 8);
        const [c, d] = [Math.cos(a), Math.sin(a)];
        x.lineWidth = i % 4 ? 12 : 24;
        x.beginPath();
        x.moveTo(cw / 2 + c * cw * 0.4, cw / 2 + d * cw * 0.4);
        x.lineTo(cw / 2 + c * cw * (i % 4 ? 0.45 : 0.475), cw / 2 + d * cw * (i % 4 ? 0.45 : 0.475));
        x.stroke();
      }
      x.lineWidth = 9;
      x.beginPath();
      x.arc(cw / 2, cw / 2, cw * 0.4, -2.5, -0.35);
      x.stroke();
    }),
    'barrel bridge',
    GAUGE[0],
    -GAUGE[1],
    0,
  );

  // The bench: dark green leather
  const mat = patchPhysical(new THREE.MeshStandardMaterial({ color: new THREE.Color(0.016, 0.03, 0.026), roughness: 0.62, metalness: 0 }), {
    key: 'calibre-leather',
    uniforms: U,
    vertexPars: 'varying vec3 vOX,vOY,vOZ;',
    vertex: FRAME,
    pars: `${METAL_PARS} ${SPILL} float hide(vec2 p){ vec2 i0=floor(p); float a=9.,b=9.; for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){ vec2 i=i0+vec2(x,y); float d=length(i+hash22(i)-p); if(d<a){ b=a; a=d; } else b=min(b,d); } return smoothstep(-.05,.42,b-a); }`,
    surface: `vec2 q=vWPos.xz*17.+fbm3(vWPos.xz*4.)*1.8; float e=.05; float h=hide(q); vec2 g=vec2(hide(q+vec2(e,0.))-h,hide(q+vec2(0.,e))-h)/e; vec2 fw=fwidth(vWPos.xz*17.); float near=smoothstep(1.1,.3,max(fw.x,fw.y)); g*=near; h=mix(.72,h,near);
      normal=normalize(normal-(vOX*g.x+vOZ*g.y)*.085); diffuseColor.rgb*=.8+.3*h; roughnessFactor=.50+.2*(1.-h); gVis=sunShadow(vWPos,vec3(0.,1.,0.));`,
    sun: 'gVis',
    final: 'float rr=length(vWPos.xz); outgoingLight*=mix(.45,1.,gVis)*(1.-.75*exp(-max(rr-3.62,0.)*2.6)); outgoingLight=mix(outgoingLight,spill(normalize(vWPos-cameraPosition)),smoothstep(4.5,17.,rr));',
  });
  const bench = new THREE.Mesh(new THREE.PlaneGeometry(60, 60).rotateX(-Math.PI / 2).translate(0, -0.55, 0), mat);
  scene.add(bench);

  // The wall behind the bench, with the lamp's spill on it
  const wallMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    side: THREE.BackSide,
    depthWrite: false,
    vertexShader: 'out vec3 vD; void main(){ vD=(modelMatrix*vec4(position,1.)).xyz-cameraPosition; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }',
    fragmentShader: `precision highp float; in vec3 vD; out vec4 o; ${SPILL} void main(){ o=vec4(spill(normalize(vD)),1.); }`,
  });
  const wallMesh = new THREE.Mesh(new THREE.SphereGeometry(48, 48, 32), wallMat);
  wallMesh.renderOrder = -1;
  scene.add(wallMesh);
  // What stands in for the wall when the metal looks around: the lamps themselves
  const lamps = new THREE.Mesh(
    wallMesh.geometry,
    new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: { uStudio: { value: studio.cube.texture } },
      vertexShader: wallMat.vertexShader,
      fragmentShader: 'precision highp float; uniform samplerCube uStudio; in vec3 vD; out vec4 o; void main(){ o=vec4(textureLod(uStudio,normalize(vD),0.).rgb,1.); }',
    }),
  );
  lamps.renderOrder = -1;
  lamps.visible = false;
  scene.add(lamps);

  // Dust in the lamp light. It hangs still when time does.
  const overlay = new THREE.Scene();
  const DUST = 150;
  const dg = new THREE.InstancedBufferGeometry();
  dg.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
  dg.setIndex([0, 1, 2, 0, 2, 3]);
  dg.setAttribute('aSeed', new THREE.InstancedBufferAttribute(Float32Array.from({ length: DUST * 4 }, () => rand()), 4));
  dg.instanceCount = DUST;
  const uFocus = { value: 8 };
  const dust = new THREE.Mesh(
    dg,
    new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: { uTime: U.uTime, uFocus },
      vertexShader: `uniform float uTime,uFocus; in vec4 aSeed; out vec2 q; out float b; void main(){ q=position.xy; vec3 s=aSeed.xyz; float t=uTime*.02;
        vec3 p=vec3((fract(s.x+t*(.2+aSeed.w*.4))-.5)*9.,fract(s.y+t*.3*(aSeed.w-.3))*5.4,(s.z-.5)*8.); p.xz+=.2*sin(uTime*.3+s.yx*40.);
        vec4 v=viewMatrix*vec4(p,1.); float z=-v.z; float c=abs(z-uFocus)/z*.022; float r=(.0011+c)*z*.42; b=min(1.,.0000022/(r*r)*z+.010)*(.4+.6*aSeed.w)*step(1.2,z); v.xy+=position.xy*r; gl_Position=projectionMatrix*v; }`,
      fragmentShader: `precision highp float; in vec2 q; in float b; out vec4 o; void main(){ float r=length(q); o=vec4(vec3(1.,.80,.56)*b*smoothstep(1.,.8,r)*1.5,0.); }`,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
    }),
  );
  dust.frustumCulled = false;
  overlay.add(dust);

  const lamp = new THREE.DirectionalLight(0xffffff, 1);
  scene.add(lamp, lamp.target);
  // three keeps the buffer it refracts through until the page closes, so release it by hand.
  const refraction = renderer.transmissionResolutionScale;
  renderer.transmissionResolutionScale = 0.5;
  bag.defer(() => {
    renderer.transmissionResolutionScale = refraction;
    const held = renderer.properties.get(sapphire) as { uniforms?: Record<string, THREE.IUniform<THREE.Texture | null>> };
    held.uniforms?.transmissionSamplerMap?.value?.renderTarget?.dispose();
  });
  bag.defer(() => sapphire.dispose());
  bag.tree(scene);
  bag.tree(overlay);

  // ---- Motion -----------------------------------------------------------

  const ang = { barrel: 0, centre: 0, third: 0, fourth: 0, escape: 0, fork: 0, balance: 0, ratchet: 0, cage: 0 };
  const shows = [state.escapement === LEVER ? 1 : 0, state.escapement === TOURBILLON ? 1 : 0];
  let winding = false;
  let wipe = 9;
  let twisted = twist;
  let flow = twist ? 0 : 1; // how fast time runs, eased
  let phase = 0.35; // balance phase, in radians
  let amp = state.amplitude;
  let scrub = 0;
  let ratchetV = 0;
  let burst = twist ? 1 : 0;
  let drift = 0;
  let inHand = false; // somebody has hold of the balance
  let carried = 0; // and has taken it this far round
  let carriedTo = 0;
  let carriedV = 0;
  const FULL = 5.8; // as far as a balance goes before the jewel comes round and knocks on the wrong side of the fork

  /** Held, the balance goes where the finger does, and still lets a tooth go each time it passes the middle. */
  function carry(dt: number, w: number) {
    const holding = !twisted && grabbed?.name === 'balance';
    if (holding && !inHand) carried = carriedTo = ang.balance;
    if (holding || inHand) {
      const side = carried < 0 ? -1 : 1;
      let beat = Math.floor(phase / Math.PI);
      if ((beat % 2 === 0 ? 1 : -1) !== side) beat += 1;
      if (holding) {
        carriedV = (carriedTo - carried) * 24;
        carried += carriedV * Math.min(dt, 0.03);
        const a = Math.asin(Math.min(1, Math.abs(carried) / (0.62 * FULL)));
        amp = FULL;
        phase = Math.PI * beat + (carriedV * side > 0 ? a : Math.PI - a);
      } else {
        amp = Math.min(FULL, Math.hypot(carried, carriedV / w) / 0.62);
        phase = Math.PI * beat + Math.atan2(Math.abs(carried), (side * carriedV) / w);
      }
    }
    inHand = holding;
  }

  function mechanism(dt: number) {
    const w = 2 * Math.PI * 1.25;
    carry(dt, w);
    // A hand on the train stops the watch
    const braked = !twisted && !!grabbed && grabbed.ratio !== 0;
    const go = braked ? 0 : 1;
    const target = twisted ? 0 : 1;
    flow += (target - flow) * (1 - Math.exp(-dt * (twisted ? 7 : 2.2)));
    if (Math.abs(flow - target) < 0.001) flow = target;
    shows.forEach((v, i) => {
      const to = state.escapement === i ? 1 : 0;
      shows[i] = Math.abs(to - v) < 0.002 ? to : v + (to - v) * (1 - Math.exp(-dt * (to ? 3.2 : 5)));
    });

    // The mainspring drives everything. As it runs down the swing gets smaller, until the escapement cannot unlock.
    if (winding && !twisted) {
      ratchetV = lerp(ratchetV, state.reserve < 1 ? 6.5 : 0, 1 - Math.exp(-dt * 9));
      state.reserve = Math.min(1, state.reserve + dt * 0.42);
    }
    const run = smooth(0.14, 0.7, amp);
    state.reserve = Math.max(0, state.reserve - (dt * Math.abs(state.rate) * flow * run * go) / 900);
    if (!inHand) amp += (state.amplitude * Math.sqrt(smooth(0, 0.3, state.reserve)) * lerp(0.82, 1.02, state.reserve) - amp) * (1 - Math.exp(-dt * 0.8));
    phase += (w * state.rate * (1 + state.regulate * 0.12) * flow * run * go + scrub) * dt;
    scrub *= Math.exp(-dt * (braked ? 16 : 3.2));
    ang.balance = Math.sin(phase) * amp * 0.62;
    // The jewel knocks the fork across as it goes through the middle, and that lets one tooth past
    const beats = phase / Math.PI + 0.05;
    const n = Math.floor(beats);
    const f = beats - n;
    const step = n + smooth(0, 0.16, f) - 1 + 0.06 * Math.sin(clamp(f / 0.3) * 9) * Math.exp(-f * 16);
    ang.fork = 0.13 * (n % 2 === 0 ? -1 : 1) * (2 * smooth(0, 0.1, f) - 1);
    const turned = (step * Math.PI) / 15 - ang.escape;
    ang.escape += turned;
    // A cage goes round once a minute, so the wheels behind it have to hurry
    const fourth = ((-turned * 9) / 64) * lerp(1, 2.4, shows[TOURBILLON]);
    ang.fourth += fourth;
    ang.cage -= (fourth * 3.2) / CAGE_R;
    ang.third = (-ang.fourth * 12) / 72;
    ang.centre = (-ang.third * 13) / 80;
    ang.barrel = (-ang.centre * 14) / 80;
    ang.ratchet += ratchetV * dt;
    ratchetV *= Math.exp(-dt * 4);
    uCoil.value.x = ang.balance * 0.9;
    uWound.value = state.reserve;
  }

  const goal = new THREE.Vector3();
  const euler = new THREE.Euler();
  let grabbed: Part | null = null;
  const hand = new THREE.Vector3();

  // With time stopped, the wheel that ran it walks the parts home or further out
  const reach = () => clamp((state.rate + 2) / 3, 0, 1.4);

  /** Seconds from the first screw to the last wheel, and how long each of them takes. */
  const TAKES = 1.75;
  const EACH = 0.95;
  let clock = twist ? TAKES : 0;

  /** Carry one part through the others and they make way. */
  function jostle(p: Part, h: number) {
    if (!grabbed || grabbed === p || p.mix < 0.6 || p.name === 'case') return;
    away.copy(p.mid).add(p.node.position).sub(grabbed.node.position).sub(grabbed.mid);
    away.y *= 1.9; // they are mostly flat
    const d = away.length();
    const near = (p.size + grabbed.size) * 0.72;
    if (d > near || d < 1e-3) return;
    const push = 1 - d / near;
    away.multiplyScalar(1 / d);
    p.vel.addScaledVector(away, push * 210 * h);
    p.rolling += (away.x * grabbed.vel.z - away.z * grabbed.vel.x) * push * h * 1.4;
  }
  const away = new THREE.Vector3();

  function choreography(dt: number, time: number) {
    burst += ((twisted ? 1 : 0) - burst) * (1 - Math.exp(-dt * 2.4));
    if (Math.abs(burst - (twisted ? 1 : 0)) < 0.0006) burst = twisted ? 1 : 0;
    clock = clamp(clock + (twisted ? dt : -dt), 0, TAKES);
    drift = time;
    const steps = Math.max(1, Math.ceil(dt / 0.01));
    const h = dt / steps;
    for (const p of parts) {
      // Top down to take it apart, bottom up to put it back, and the screws go in last
      const s = smooth(0, 1, (clock - (1 - p.order) * (TAKES - EACH)) / EACH);
      p.mix = s;
      p.rolling *= Math.exp(-dt * 0.9);
      p.roll = (p.roll + p.rolling * dt) * (twisted ? 1 : s);
      goal.copy(p.out).multiplyScalar(s * state.spread * reach());
      const shown = p.only === undefined ? 1 : shows[p.only];
      p.node.visible = shown > 0.01;
      if (!p.node.visible) continue;
      goal.addScaledVector(p.out, (1 - shown) * 0.7 * (1 - s));
      p.node.scale.setScalar(smooth(0, 0.4, shown));
      if (!calm) goal.y += Math.sin(drift * 0.45 + p.delay * 60) * 0.16 * s;
      for (let i = 0; i < steps; i++) {
        // p.pos is how far a hand has carried the part from where it wants to be
        if (grabbed === p) p.vel.addScaledVector(dv.copy(hand).sub(p.pos), 130 * h).multiplyScalar(Math.exp(-17 * h));
        else p.vel.addScaledVector(p.pos, -(twisted ? 5 : 60) * h).multiplyScalar(Math.exp(-(twisted ? 1.6 : 12) * h));
        if (twisted) jostle(p, h);
        p.pos.addScaledVector(p.vel, h);
      }
      p.node.position.copy(p.home);
      if (p.rides) {
        const x = p.home.x - BALANCE[0];
        const z = p.home.z + BALANCE[1];
        const [c, d] = [Math.cos(ang.cage), Math.sin(ang.cage)];
        p.node.position.set(BALANCE[0] + c * x + d * z, p.home.y, -BALANCE[1] - d * x + c * z);
      }
      p.node.position.add(goal).add(p.pos);
      const wob = calm ? 0 : Math.sin(drift * 0.3 + p.delay * 40) * 0.05;
      const spin = p.spin ? p.spin() : p.name === 'screw' ? (p.node.userData.turn ??= p.node.rotation.y) + s * 17 + (p.rides ? ang.cage : 0) : 0;
      const roll = p.name === 'crown' ? -ang.ratchet * 1.5 : 0;
      euler.set((p.tilt.x + wob) * s + p.vel.z * 0.012 + roll, spin + p.roll, (p.tilt.z - wob) * s - p.vel.x * 0.012, 'XZY');
      p.node.setRotationFromEuler(euler);
    }
    cockScrew.home.y = lerp(4.5, 5.5, shows[LEVER]);
    uCoil.value.y = 4.2 * hairPart.mix * Math.min(1, reach());
  }
  const dv = new THREE.Vector3();

  const highest = Math.max(...parts.map((p) => p.out.y + p.home.y * 0.2));
  parts.forEach((p) => (p.order = clamp((p.out.y + p.home.y * 0.2) / highest) * 0.94 + p.delay * 0.27));
  const named = (n: string) => parts.find((p) => p.name === n && (p.only === undefined || p.only === state.escapement))!;
  const hairPart = named('hairspring');

  // Plating is laid down by a line that crosses the movement once
  const plateA = U.uPlateA.value as THREE.Vector3;
  const plateB = U.uPlateB.value as THREE.Vector3;
  const line = U.uWipe.value as THREE.Vector3;
  function plate(i: number) {
    if (i === state.plating) return;
    // Picked again before the line has crossed: the new wipe starts over whichever plating covers more of the movement
    if (wipe >= 0) {
      plateA.copy(plateB);
      line.y = line.z;
    }
    plateB.fromArray(PLATINGS[i].colour);
    line.z = PLATINGS[i].label === 'Sapphire' ? 1 : 0;
    wipe = -4.4;
    state.plating = i;
  }

  let nearFace = 0;
  let nearAt = 0;
  function reflectNeighbours(faces: number) {
    const bridges = clear.map((m) => m.visible);
    clear.forEach((m) => (m.visible = false));
    wallMesh.visible = false;
    lamps.visible = true;
    for (let k = 0; k < faces; k++) {
      renderer.setRenderTarget(nearRT[1 - nearAt], nearFace);
      renderer.clear();
      renderer.render(scene, near.children[nearFace] as THREE.PerspectiveCamera);
      nearFace = (nearFace + 1) % 6;
      if (nearFace) continue;
      nearAt = 1 - nearAt;
      U.uNear.value = nearRT[nearAt].texture;
    }
    renderer.setRenderTarget(null);
    wallMesh.visible = true;
    lamps.visible = false;
    clear.forEach((m, i) => (m.visible = bridges[i]));
  }

  let sunDirty = true;
  let fresh = true;
  function aimSun() {
    const c = Math.cos(state.elevation);
    const v = U.uSun.value as THREE.Vector3;
    v.set(Math.sin(state.azimuth) * c, Math.sin(state.elevation), -Math.cos(state.azimuth) * c);
    lamp.position.copy(v).multiplyScalar(10);
    lamp.color.setRGB(1, 0.88, 0.74);
    lamp.intensity = 2.6;
    scene.environment = studio.bake();
    sunDirty = false;
  }

  // Focus goes to whatever was touched last, like a camera
  const focusAt = new THREE.Vector3();
  const focusGoal = new THREE.Vector3();
  const lookAt = new THREE.Vector3();
  let touched = false;
  function update(dt: number, time: number) {
    if (sunDirty) aimSun();
    mechanism(dt);
    choreography(dt, time);
    U.uTime.value = (U.uTime.value as number) + dt * flow * Math.sign(state.rate || 1) * Math.min(1, Math.abs(state.rate));
    wipe = wipe > 4.4 ? 9 : wipe + dt * 6.4;
    line.x = wipe;
    const all = wipe > 4.4;
    const metalOn = !(line.z && (all || line.y));
    const glassOn = !!(line.z || (!all && line.y));
    movement.updateMatrixWorld(true);
    shadow.aim(U.uSun.value as THREE.Vector3, lookAt.set(0, lerp(0.2, 1.9, burst), 0));
    names.forEach((m, i) => (m.visible = i === state.escapement));
    const lit = names.map((m) => m.visible);
    // Clear bridges let the light through, so they stay out of the shadow map
    bench.visible = wallMesh.visible = false;
    engraved.forEach((m) => (m.visible = false));
    clear.forEach((m) => (m.visible = false));
    plated.forEach((m) => (m.visible = wipe > 0 ? !line.z : !line.y));
    shadow.render(renderer, scene, true);
    bench.visible = wallMesh.visible = true;
    engraved.forEach((m) => (m.visible = true));
    names.forEach((m, i) => (m.visible = lit[i]));
    plated.forEach((m) => (m.visible = metalOn));
    clear.forEach((m) => (m.visible = glassOn));
    reflectNeighbours(fresh ? 12 : 1);

    const b = smooth(0, 1, burst);
    orbit.target.set(lerp(0.12, 0.25, b), lerp(0.1, 0.5 + 1.1 * reach(), b), lerp(0.56, 0, b));
    orbit.step(dt);
    if (grabbed && twisted) focusGoal.copy(grabbed.node.position).multiplyScalar(MM);
    else if (!touched) focusGoal.set(lerp(-0.9, -1.6, b), lerp(0.85, 0.7 + reach(), b), lerp(0.95, 1.3, b));
    focusAt.lerp(focusGoal, fresh ? 1 : 1 - Math.exp(-dt * 5));
    look.focus = camera.position.distanceTo(focusAt);
    look.aperture = lerp(0.045, 0.027, b);
    uFocus.value = look.focus;
    look.exposure = state.exposure;
    fresh = false;
  }

  const caster = new THREE.Raycaster();
  const plane = new THREE.Plane();
  const hit = new THREE.Vector3();
  const from = new THREE.Vector3();
  let lastA = 0;
  let over = 0;
  const partAt = (p: PointerInfo) => {
    caster.ray.copy(p.ray);
    const shown = parts.flatMap((q) => (q.node.visible ? q.node.children.filter((c) => c.visible) : []));
    const h = caster.intersectObjects(shown, false)[0];
    if (!h) return null;
    let o: THREE.Object3D | null = h.object;
    while (o && !o.userData.part) o = o.parent;
    hit.copy(h.point);
    return (o?.userData.part as Part) ?? null;
  };
  const polar = (p: PointerInfo, part: Part) => {
    if (!p.ray.intersectPlane(plane, hit)) return null;
    movement.worldToLocal(hit);
    return Math.atan2(-(hit.z - part.node.position.z), hit.x - part.node.position.x);
  };

  const WINDS = ['ratchet wheel', 'crown wheel', 'crown', 'barrel bridge', 'click'];
  const wind = (turned: number, v: number) => {
    // The click only lets it go one way
    ratchetV = state.reserve < 1 ? clamp(Math.abs(v), 0, 14) : 0;
    state.reserve = Math.min(1, state.reserve + Math.abs(turned) * 0.05);
  };

  /** What a finger here would take hold of. Leaves the point it touched in `hit`. */
  function under(p: PointerInfo) {
    let part = partAt(p);
    if (twisted) return part;
    // The cage and the hairspring sit right on top of the balance, so a hand on them is a hand on it
    if (part && ((part.rides && !part.ratio) || part.name === 'hairspring' || part.name === 'fixed wheel')) part = named('balance');
    else if (part?.name === 'screw' && Math.hypot(part.home.x - BARREL[0], part.home.z + BARREL[1]) < 1) part = named('ratchet wheel');
    if (part && part.name !== 'plate' && part.name !== 'case') return part;
    // Wheels are mostly air. Anywhere inside the rim counts.
    plane.setFromNormalAndCoplanarPoint(dv.set(0, 1, 0), from.set(0, 3.2 * MM, 0));
    const grabs: [string, P2, number][] = [['balance', BALANCE, 5.1], ['fourth wheel', FOURTH, 3.4], ['centre wheel', CENTRE, 4.2], ['third wheel', THIRD, 3.8], ['barrel', BARREL, 6.7]];
    if (!p.ray.intersectPlane(plane, dv)) return part;
    const g = grabs.find(([, c, r]) => Math.hypot(dv.x / MM - c[0], -dv.z / MM - c[1]) < r);
    if (!g) return part;
    hit.copy(dv);
    return named(g[0]);
  }

  function pointer(p: PointerInfo) {
    if (p.type === 'move' && !grabbed) {
      // Once in a while is often enough to know what the cursor is on
      if (performance.now() - over < 45) return false;
      over = performance.now();
      const part = under(p);
      const can = part && part.name !== 'case' && (twisted || part.ratio ? 'grab' : WINDS.includes(part.name) ? 'turn' : '');
      if (can) canvas.dataset.cursor = can;
      else delete canvas.dataset.cursor;
      return false;
    }
    if (p.type === 'down') {
      const part = under(p);
      if (part) {
        touched = true;
        focusGoal.copy(hit);
      }
      if (!part || part.name === 'case') return false;
      if (twisted) {
        plane.setFromNormalAndCoplanarPoint(camera.getWorldDirection(dv).negate(), hit);
        from.copy(movement.worldToLocal(hit.clone())).sub(part.pos);
        hand.copy(part.pos);
        grabbed = part;
        return true;
      }
      const winds = WINDS.includes(part.name);
      if (!part.ratio && !winds) return false;
      plane.setFromNormalAndCoplanarPoint(dv.set(0, 1, 0), hit);
      grabbed = part;
      lastA = polar(p, winds ? named('ratchet wheel') : part) ?? 0;
      return true;
    }
    if (!grabbed) return false;
    if (p.type === 'up') {
      if (twisted) grabbed.rolling = clamp(grabbed.vel.x * 0.16 - grabbed.vel.z * 0.16, -7, 7); // let go of on the move, it tumbles
      grabbed = null;
      return true;
    }
    if (twisted) {
      if (p.ray.intersectPlane(plane, hit)) hand.copy(movement.worldToLocal(hit)).sub(from).clampLength(0, 16);
      return true;
    }
    const part = grabbed;
    if (part.name === 'crown') {
      wind(p.dy * 0.03, (p.dy * 0.03) / p.dt);
      return true;
    }
    const winds = !part.ratio;
    const a = polar(p, winds ? named('ratchet wheel') : part);
    if (a === null) return true;
    let d = a - lastA;
    if (d > Math.PI) d -= 2 * Math.PI;
    if (d < -Math.PI) d += 2 * Math.PI;
    lastA = a;
    const v = d / p.dt;
    if (winds) wind(d, v);
    else if (part.name === 'balance') carriedTo = clamp(carriedTo + d, -FULL * 0.61, FULL * 0.61);
    else {
      // Push a wheel and the rest of the train has to follow
      const sign = ang.escape === 0 ? 1 : Math.sign((part.spin?.() ?? 1) * ang.escape) || 1;
      scrub = clamp((v * sign * 1.3) / Math.max(0.05, part.ratio) + scrub * 0.4, -60, 60);
    }
    return true;
  }

  if (twist) {
    orbit.target.set(0.25, 1.6, 0);
    orbit.radius = 17.6;
    orbit.pitch = 0.33;
    orbit.yaw = -0.4;
  }
  orbit.snap();

  return {
    scene,
    overlay,
    camera,
    look,
    modes: [
      { label: 'Escapement', options: ['Lever', 'Tourbillon'], get: () => state.escapement, set: (i) => (state.escapement = i) },
      { label: 'Plating', options: PLATINGS.map((p) => p.label), get: () => state.plating, set: plate },
    ],
    controls: [
      {
        kind: 'dial',
        label: 'Lamp direction',
        get: () => state.azimuth,
        set: (v) => {
          state.azimuth = v;
          sunDirty = true;
        },
      },
      { kind: 'wheel', label: 'Time', ends: ['Reverse', 'Forward'], min: -2, max: 2, origin: 0, get: () => state.rate, set: (v) => (state.rate = Math.abs(v) < 0.05 ? 0 : v), read: (v) => `${v.toFixed(1)}×` },
      { kind: 'knob', label: 'Regulate', min: -1, max: 1, origin: 0, get: () => state.regulate, set: (v) => (state.regulate = Math.abs(v) < 0.03 ? 0 : v), read: (v) => `${v > 0 ? '+' : ''}${Math.round(v * 40)} s/d` },
      { kind: 'knob', label: 'Reserve', min: 0, max: 1, get: () => state.reserve, set: (v) => (state.reserve = v), read: (v) => `${Math.round(v * 72)} h` },
      { kind: 'hold', label: 'Wind', set: (on) => (winding = on) },
    ],
    twist: {
      get: () => twisted,
      set: (on) => {
        twisted = on;
        touched = false;
        grabbed = null;
        orbit.radius = on ? 17.6 : 12.4;
        orbit.pitch = on ? 0.33 : 0.8;
        orbit.yaw = on ? -0.4 : -0.16;
      },
    },
    params: [
      { key: 'rate', get: () => state.rate, set: (v) => (state.rate = v), min: -2, max: 2 },
      { key: 'reserveHours', get: () => state.reserve * 72, set: (v) => (state.reserve = v / 72), min: 0, max: 72, digits: 1 },
      { key: 'spread', get: () => state.spread, set: (v) => (state.spread = v), min: 0.3, max: 1.4 },
      { key: 'exposure', get: () => state.exposure, set: (v) => (state.exposure = v), min: 0.4, max: 2 },
      { key: 'amplitudeDeg', get: () => (amp * 0.62 * 180) / Math.PI, digits: 0 },
      { key: 'beatsPerHour', get: () => 9000 * Math.abs(state.rate) * flow * (1 + state.regulate * 0.12) * smooth(0.14, 0.7, amp), digits: 0 },
      { key: 'escapeTooth', get: () => ((Math.floor(phase / Math.PI) % 30) + 30) % 30, digits: 0 },
      { key: 'parts', get: () => parts.filter((p) => p.only === undefined || p.only === state.escapement).length, digits: 0 },
    ],
    update,
    pointer,
    scroll: (p, delta) => {
      if (twisted || !WINDS.includes(partAt(p)?.name ?? '')) return false;
      wind(delta * 0.006, delta * 0.25);
      return true;
    },
    orbit: (dx, dy) => orbit.drag(dx, dy),
    zoom: (d) => orbit.zoom(d),
    resize: (a) => orbit.resize(a),
    dispose: () => {
      delete canvas.dataset.cursor;
      bag.dispose();
    },
  };
}
