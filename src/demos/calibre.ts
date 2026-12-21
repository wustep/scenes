import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { NOISE, SHADOW } from '../core/glsl';
import { Bag, SkyBake, SunShadow, clamp, lerp, patchPhysical, rng, smooth, type Uniforms } from '../core/gpu';
import { Orbit } from '../core/orbit';
import { defaultLook } from '../core/post';
import { bar, circle, crossings, cut, extrude, gear, ringPoints, trace, turn, union, type P2 } from '../core/shapes';
import type { Demo, DemoContext, PointerInfo } from '../core/types';

/*
 * A hand-wound watch movement, in millimetres, scaled down for the scene.
 *
 * The train is real: tooth counts set the ratios, pitch circles touch, and the
 * escapement releases one tooth per beat. Finishes are done the way a workshop
 * would: Geneva stripes, perlage, snailing and sunrays are brush directions, and
 * each one stretches the reflection of the lamps across its own grain.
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
const between = (a: P2, b: P2) => Math.atan2(b[1] - a[1], b[0] - a[0]);

const STUDIO = /* glsl */ `
${NOISE}
uniform vec3 uSun;
float card(vec3 d,vec3 c,vec2 h,float soft){ vec3 r=normalize(cross(vec3(0.,1.,0.),c)),u=cross(c,r); float k=dot(d,c); if(k<=0.) return 0.; vec2 q=vec2(dot(d,r),dot(d,u))/k; vec2 e=smoothstep(h+soft,h-soft,abs(q)); return e.x*e.y; }
vec3 sky(vec3 d){
  vec3 c=mix(vec3(.020,.017,.015),vec3(.060,.058,.062),smoothstep(-.2,1.,d.y));
  vec2 l=normalize(uSun.xz); vec3 side=vec3(-l.y,0.,l.x);
  // Key: a big tungsten softbox with a hot centre
  vec3 k=normalize(vec3(l.x*.80,.86,l.y*.80)); vec3 r=normalize(cross(vec3(0.,1.,0.),k)); vec3 u=cross(k,r); vec2 q=vec2(dot(d,r),dot(d,u))/max(dot(d,k),1e-3);
  c+=vec3(1.,.90,.77)*card(d,k,vec2(.60,.36),.05)*(1.7+10.5*exp(-dot(q-vec2(.12,.04),q-vec2(.12,.04))*9.));
  // Fill: a tall cool strip, and a low one behind the camera
  vec3 f=normalize(vec3(-l.x*.9+side.x*.5,.42,-l.y*.9+side.z*.5)); c+=vec3(.62,.80,1.)*card(d,f,vec2(.10,.62),.02)*5.2;
  vec3 g=normalize(vec3(side.x+l.x*.25,.62,side.z+l.y*.25)); c+=vec3(1.,.90,.78)*card(d,g,vec2(.16,.50),.03)*3.4;
  vec3 h=normalize(vec3(-side.x+l.x*.5,.20,-side.z+l.y*.5)); c+=vec3(1.,.70,.42)*card(d,h,vec2(.55,.07),.02)*4.0;
  // A graded wash low on the far wall, so flat faces have something to mirror at a glance
  float back=dot(normalize(d.xz+1e-5),l); c+=mix(vec3(.95,.62,.36),vec3(1.,.86,.72),smoothstep(0.,.5,d.y))*2.3*smoothstep(-.25,.95,back)*smoothstep(-.02,.12,d.y)*smoothstep(.62,.16,d.y);
  c+=vec3(.95,.93,.92)*.30*smoothstep(.86,.97,d.y);
  vec3 floor_=mix(vec3(.24,.19,.15),vec3(.018,.020,.018),smoothstep(0.,-.7,d.y))*(.6+.8*smoothstep(-.4,1.,back));
  return mix(c,floor_,smoothstep(.0,-.06,d.y));
}`;

const METAL_PARS = /* glsl */ `
${NOISE}
${SHADOW}
varying vec3 vOX,vOY,vOZ;
uniform float uRose,uDim;
vec3 gB=vec3(0.); float gSpread=0.; float gVis=1.; float gDark=1.;
vec3 brushed(vec3 V,vec3 N,float r){
  if(gSpread<.001) return getIBLRadiance(V,N,r);
  vec3 s=vec3(0.); float w=0.;
  for(int i=-4;i<=4;i++){ float x=float(i)*.25; float k=exp(-x*x*2.4); s+=k*getIBLRadiance(V,normalize(N+gB*x*gSpread),r); w+=k; }
  return s/w;
}
// Lay a grain: t is the brush direction in the part's own plane, n is scratch noise in -.5...5
void grain(inout vec3 N,vec2 t,float n,float amp,float spread){
  vec3 T=normalize(vOX*t.x+vOZ*t.y); gB=normalize(cross(N,T)); gSpread=spread; N=normalize(N+gB*n*amp); }
float fade(float f){ return smoothstep(.9,.25,fwidth(f)); }
float scratch(float a,float b){ return vnoise(vec2(a,b))*.6+vnoise(vec2(a*2.7,b*1.3+9.))*.4-.5; }
`;

// Lamp spill on the wall behind the bench. The bench fades into it, so there is no horizon.
const SPILL = /* glsl */ `
vec3 spill(vec3 d){ vec3 c=normalize(vec3(.30,.16,-1.)); float g=max(dot(d,c),0.); return vec3(.0050,.0058,.0062)+vec3(.030,.021,.0145)*pow(g,5.)+vec3(.030,.020,.012)*pow(g,26.); }`;

type Finish = 'polish' | 'geneva' | 'perlage' | 'snail' | 'sunray' | 'grain' | 'matte';

const FINISH: Record<Finish, string> = {
  polish: `normal=normalize(normal+(vnoise(vOPos*3.1)-.5)*.010*vOX);`,
  matte: `float n=vnoise(vOPos*26.)-.5; normal=normalize(normal+n*.05*vOX);`,
  grain: `if(vONrm.y>.9){ float c=vOPos.z*17.; grain(normal,vec2(1.,0.),scratch(c,vOPos.x*.35)*fade(c),.10,.30); }`,
  snail: `if(vONrm.y>.9){ float r=length(vOPos.xz); vec2 e=vOPos.xz/max(r,1e-4); float a=atan(e.y,e.x); float c=r*21.; grain(normal,vec2(-e.y,e.x),scratch(c,a*2.)*fade(c),.09,.30); }`,
  sunray: `if(vONrm.y>.9){ float r=length(vOPos.xz); vec2 e=vOPos.xz/max(r,1e-4); float a=atan(e.y,e.x)+r*.10; float c=a*62.; grain(normal,vec2(cos(a-r*.10+.35),sin(a-r*.10+.35)),scratch(c,r*.4)*fade(c),.10,.34); }`,
  geneva: `if(vONrm.y>.9){
      vec2 q=mat2(.829,.559,-.559,.829)*vOPos.xz; const float W=1.55; float id=floor(q.x/W); float s=fract(q.x/W)*2.-1.;
      float R=1.35; float y=q.y-sqrt(max(R*R-s*s*W*W*.25,0.)); float ang=asin(clamp(s*W*.5/R,-1.,1.));
      vec2 t=vec2(cos(ang),-sin(ang)); t=transpose(mat2(.829,.559,-.559,.829))*t; float c=y*15.;
      vec3 X=normalize(vOX*.829+vOZ*(-.559)); normal=normalize(normal+X*s*.12);
      grain(normal,t,scratch(c,id*7.3+s*.4)*fade(c),.11,.20);
      gDark*=1.-.30*smoothstep(.90,1.,abs(s)); }`,
  perlage: `if(vONrm.y>.9){
      const float G=.80; const float R=.60; vec2 p=vOPos.xz; vec2 g=p/vec2(G,G*.866); vec2 i0=floor(g); float best=-1e9; vec2 bc=vec2(0.);
      for(int y=-1;y<=1;y++) for(int x=-2;x<=2;x++){ vec2 i=i0+vec2(x,y); vec2 c=(i+vec2(.5*mod(i.y,2.),0.)+.5)*vec2(G,G*.866)+(hash22(i)-.5)*.045; if(length(p-c)<R){ float o=i.y*64.+i.x; if(o>best){ best=o; bc=c; } } }
      vec2 e=p-bc; float r=length(e); e/=max(r,1e-4); float c=r*34.;
      if(best>-1e8){ grain(normal,vec2(-e.y,e.x),scratch(c,best)*fade(c),.12,.42); gDark*=1.-.34*smoothstep(.86,1.,r/R)-.12*smoothstep(.12,.0,r); } }`,
};

interface MetalOptions {
  finish?: Finish;
  roughness?: number;
  /** Responds to the rhodium to rose gold slider. */
  plated?: boolean;
}

interface Part {
  node: THREE.Group;
  home: THREE.Vector3;
  out: THREE.Vector3;
  tilt: THREE.Vector3;
  delay: number;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  mix: number;
  spin?: () => number;
  /** Radians of balance phase per radian of finger, for scrubbing the train. */
  ratio: number;
  name: string;
}

export function createCalibre({ renderer, twist, calm }: DemoContext): Demo {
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

  const state = { azimuth: -0.62, elevation: 0.95, rate: 1, rose: 0, spread: 0.84, amplitude: 4.4, exposure: 1.25 };
  const shadow = bag.add(new SunShadow(2048, 4.6, 16, 0.05, 0.014));
  const U: Uniforms = { ...shadow.uniforms, uSun: { value: new THREE.Vector3(0, 1, 0) }, uRose: { value: 0 }, uDim: { value: 0.34 }, uTime: { value: 0 } };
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
      pars: METAL_PARS,
      surface: `${FINISH[finish]}
        ${o.plated ? 'diffuseColor.rgb=mix(diffuseColor.rgb,vec3(.93,.60,.43),uRose);' : ''}
        float smudge=fbm3(vOPos.xz*.42+vOPos.y); roughnessFactor*=.86+.36*smudge;
        gVis=sunShadow(vWPos,normalize(vONrm.x*vec3(vOX)+vONrm.y*vOY+vONrm.z*vOZ)*mat3(viewMatrix));`,
      sun: 'gVis',
      radiance: 'brushed(geometryViewDir,geometryNormal,material.roughness)',
      final: 'outgoingLight*=mix(uDim,1.,gVis)*gDark;',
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
    blued: metal([0.016, 0.046, 0.235], { roughness: 0.1 }),
    dark: metal([0.12, 0.115, 0.11], { finish: 'matte', roughness: 0.5 }),
  };

  // Synthetic ruby: light goes in clear, bounces off the seat, and comes back red
  const ruby = patchPhysical(new THREE.MeshPhysicalMaterial({ color: 0x1a0004, metalness: 0, roughness: 0.04, ior: 1.76 }), {
    key: 'calibre-ruby',
    uniforms: U,
    vertexPars: 'varying vec3 vOX,vOY,vOZ;',
    vertex: FRAME,
    pars: METAL_PARS,
    surface: 'gVis=sunShadow(vWPos,vec3(0.,1.,0.));',
    sun: 'gVis',
    final: `vec3 Vw=normalize(cameraPosition-vWPos); vec3 Nw=inverseTransformDirection(normal,viewMatrix); vec3 T=refract(-Vw,Nw,1./1.76);
      float f=vnoise(vOPos*5.)-.5; vec3 B=reflect(T,normalize(vec3(f*.35,1.,-f*.3))); vec3 q=textureLod(envMap,B,2.2).rgb+textureLod(envMap,normalize(B+vec3(.3,.2,-.3)),3.).rgb*.6;
      float path=1.3+1.9*(1.-abs(Nw.y))+f*.8; vec3 tint=exp(-vec3(.42,4.2,2.9)*path);
      outgoingLight+=(q*.62+vec3(.16)*gVis+.02)*tint*mix(.45,1.,gVis);`,
  });

  // ---- Parts ------------------------------------------------------------

  const movement = new THREE.Group();
  movement.scale.setScalar(MM);
  scene.add(movement);
  const parts: Part[] = [];
  const rand = rng(3);
  const add = (name: string, at: P2, y: number, out: [number, number, number], pieces: [THREE.BufferGeometry | THREE.BufferGeometry[], THREE.Material][], ratio = 0) => {
    const node = new THREE.Group();
    for (const [g, m] of pieces) {
      if (Array.isArray(g) && !g.length) continue;
      const geo = Array.isArray(g) ? mergeGeometries(g.map(strip)) : g;
      const mesh = new THREE.Mesh(geo, m);
      node.add(mesh);
    }
    const home = new THREE.Vector3(at[0], y, -at[1]);
    const p: Part = {
      node,
      home,
      out: new THREE.Vector3(out[0], out[1], out[2]),
      tilt: new THREE.Vector3(rand() - 0.5, (rand() - 0.5) * 0.5, rand() - 0.5).multiplyScalar(0.3),
      delay: rand() * 0.22,
      pos: new THREE.Vector3(),
      vel: new THREE.Vector3(),
      mix: twist ? 1 : 0,
      ratio,
      name,
    };
    node.position.copy(home);
    node.userData.part = p;
    movement.add(node);
    parts.push(p);
    return p;
  };
  const strip = (g: THREE.BufferGeometry) => {
    const o = g.index ? g.toNonIndexed() : g;
    for (const k of Object.keys(o.attributes)) if (k !== 'position' && k !== 'normal') o.deleteAttribute(k);
    return o;
  };
  const move = (g: THREE.BufferGeometry, x: number, y: number, z: number) => g.translate(x, y, -z);

  const jewel = (r: number, y: number) => turn([[r, y - 0.3], [r, y], [r * 0.86, y + 0.1], [r * 0.5, y - 0.03], [r * 0.3, y - 0.09], [r * 0.16, y - 0.1], [r * 0.16, y - 0.3]], 56, 0.6);
  const chaton = (r: number, y: number) => turn([[r * 1.45, y - 0.3], [r * 1.45, y + 0.03], [r * 1.38, y + 0.09], [r * 1.12, y + 0.09], [r, y + 0.01], [r, y - 0.3]], 64, 0.75);
  const pivot = (r: number, y0: number, y1: number) => turn([[r, y0], [r, y1 - r * 0.6], [r * 0.7, y1 - r * 0.15], [0, y1]], 24, 0.4);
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
  const screw = (at: P2, y: number, r: number, out: number, mat = mats.blued) => {
    const p = add('screw', at, y, [at[0] * 0.2, out + rand() * 1.4, -at[1] * 0.2], [[[...screwHead(r, r * 0.62), thread(r * 0.48, 3.4)], mat]]);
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
  const plateJewels = setting([[BALANCE, 0.85], [ESCAPE, 0.6], [PALLET, 0.55]], -0.72);
  const pillars: P2[] = [[12.4, 1.6], [-2.2, 11.6], [12.2, -4.6], [-6.8, 9.2], [9.4, -9.2], [-2.6, -12.6], [-12.0, 2.4]];
  add('plate', [0, 0], 0, [0, 1.2, 0], [
    [extrude([ringPoints(15.2, 220)], -1.9, -0.8, 0.1), mats.plate],
    [extrude(trace(recess, 16, 0.2, 0.2), -0.82, 0, 0.13), mats.plate],
    [pillars.map((p) => move(turn([[1.2, 0], [1.2, 0.35], [1.08, 0.5], [0.86, 0.62], [0.86, 3.9], [1.08, 4.02], [1.2, 4.17], [1.2, 4.5], [0, 4.5]], 48, 0.7), p[0], 0, p[1])), mats.steel],
    [plateJewels.ruby, ruby],
    [plateJewels.gold, mats.goldPolish],
  ]).tilt.multiplyScalar(0.15);
  ([[-10.8, 7.2], [13.2, 5.6], [6.2, -12.6], [-13.0, -1.6]] as P2[]).forEach((p, i) => screw(p, i ? 0 : -0.8, 0.72, 3, mats.steel));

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
  const mainspring = metal([0.5, 0.5, 0.52], { roughness: 0.2 });
  mainspring.side = THREE.DoubleSide;
  const msPart = add('mainspring', BARREL, 0.62, [3.8, 7.2, -1.6], [[coil(9, 1.2, 5.2, 1.5, 0.12, 900), mainspring]], 0.012);
  msPart.spin = barrelSpin;
  add('barrel lid', BARREL, 2.4, [4.2, 10.6, -1.8], [[turn([[0.6, 0], [5.72, 0], [5.72, 0.14], [5.6, 0.24], [0.6, 0.24]], 128), mats.snailed]], 0.012).spin = barrelSpin;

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
  add('escape wheel', ESCAPE, 0, [-0.6, 5.0, 4.6], [
    [extrude([clubs, ...crossings(4, 1.12, 0.48, 0.12, 0, 0.14)], 1.12, 1.36, 0.035), mats.steel],
    [[extrude([gear(9, 0.45, 0.95)], 1.7, 2.6, 0.04).rotateY(between(ESCAPE, FOURTH) + Math.PI / 9), pivot(0.16, -0.6, 5.4)], mats.steel],
  ], 16).spin = () => ang.escape;

  const forkAngle = between(PALLET, BALANCE);
  const toEscape = between(PALLET, ESCAPE) - forkAngle;
  const arm = (s: number): P2 => [Math.cos(toEscape + s * 0.95) * 1.6, Math.sin(toEscape + s * 0.95) * 1.6];
  const forkShape = cut(union(0.35, circle(0, 0, 0.42), bar(0, 0, ...arm(1), 0.3, 0.2), bar(0, 0, ...arm(-1), 0.3, 0.2), bar(0, 0, 2.55, 0, 0.26, 0.17), bar(2.55, 0, 3.0, 0.3, 0.17, 0.09), bar(2.55, 0, 3.0, -0.3, 0.17, 0.09)), circle(0, 0, 0.12));
  const stones = [1, -1].map((s) => {
    const a = arm(s);
    return new THREE.BoxGeometry(0.62, 0.3, 0.24).rotateY(toEscape + s * 0.35).translate(a[0] + Math.cos(toEscape) * 0.18, 1.24, -(a[1] + Math.sin(toEscape) * 0.18));
  });
  add('pallet fork', PALLET, 0, [-2.0, 4.0, 5.0], [[[extrude(trace(forkShape, 4, 0.05, 0.06), 1.1, 1.38, 0.05), pivot(0.12, -0.7, 2.2)], mats.steel], [stones, ruby]]).spin = () => forkAngle + ang.fork;

  // Balance: rim, timing screws, roller and impulse jewel
  const rim = extrude([ringPoints(4.25, 200), ...crossings(3, 3.78, 0.7, 0.24, 0, 0.3)], 3.02, 3.5, 0.07);
  const timing: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 18; i++) {
    const a = ((i + 0.5) / 18) * 6.2831853;
    timing.push(turn([[0.1, 0], [0.1, 0.1], [0.2, 0.1], [0.2, 0.34], [0.16, 0.4], [0, 0.4]], 20, 0.7).rotateZ(-Math.PI / 2).translate(4.2, 3.26, 0).rotateY(a));
  }
  add('balance', BALANCE, 0, [-3.0, 8.4, 2.6], [
    [[rim, ...timing], mats.goldPolish],
    [[turn([[0.62, 1.5], [0.62, 1.72], [0.3, 1.74], [0.3, 2.9], [0.72, 2.92], [0.72, 3.62], [0.32, 3.7], [0.26, 4.4], [0.1, 4.5], [0.09, 5.5], [0, 5.5]], 40, 0.7), pivot(0.12, -0.8, 1.5)], mats.steel],
    [new THREE.CylinderGeometry(0.09, 0.09, 0.5, 16).translate(0.44, 1.35, 0), ruby],
  ], -1).spin = () => ang.balance;

  // Hairspring: breathes with the balance, and stretches into a cone when time stops
  const uCoil = { value: new THREE.Vector2() };
  const hair = metal([0.035, 0.13, 0.72], { roughness: 0.22 });
  hair.side = THREE.DoubleSide;
  const hairPatch = hair.onBeforeCompile;
  hair.onBeforeCompile = (s, r) => {
    hairPatch.call(hair, s, r);
    s.uniforms.uCoil = uCoil;
    s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nattribute float aS; uniform vec2 uCoil;').replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>
       float w_=uCoil.x*(1.-aS); float r_=length(transformed.xz)*(1.+.035*uCoil.x*sin(aS*3.14159)); vec2 e_=normalize(transformed.xz); float c_=cos(w_),s_=sin(w_);
       transformed.xz=vec2(e_.x*c_+e_.y*s_,-e_.x*s_+e_.y*c_)*r_; transformed.y+=uCoil.y*pow(1.-aS,1.4);`,
    );
  };
  hair.customProgramCacheKey = () => 'calibre-hairspring';
  add('hairspring', BALANCE, 3.95, [-3.2, 11.0, 2.8], [[coil(11.4, 0.42, 2.75, 0.24, 0.075, 1300), hair]]);

  // Bridges
  const bridge = (name: string, shape: ReturnType<typeof union>, jewels: [P2, number][], out: [number, number, number], y0 = 4.5, y1 = 5.5, extra: [THREE.BufferGeometry[], THREE.Material][] = []) => {
    const j = setting(jewels, y1);
    return add(name, [0, 0], 0, out, [[extrude(trace(shape, 16, 0.18, 0.17), y0, y1, 0.17), mats.bridge], [j.ruby, ruby], [j.gold, mats.goldPolish], [j.pins, mats.steel], ...extra]);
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
  bridge('balance cock', cock, [], [-4.2, 15.6, 1.6], 4.5, 5.5, [
    [[move(extrude(trace(regulator, 4, 0.06, 0.07), 5.52, 5.74, 0.06).rotateY(0.6), BALANCE[0], 0, BALANCE[1])], mats.steel],
    [[move(chaton(0.62, 5.62), BALANCE[0], 0, BALANCE[1]), move(extrude([ringPoints(0.62, 40), ringPoints(0.46, 40, 0, 0, true)], 5.7, 5.78, 0.02), BALANCE[0], 0, BALANCE[1])], mats.goldPolish],
    [[move(turn([[0.6, 5.3], [0.6, 5.56], [0.5, 5.66], [0.28, 5.72], [0, 5.74]], 48, 0.4), BALANCE[0], 0, BALANCE[1])], ruby],
  ]);

  // Winding work on top of the barrel bridge
  const wolf = (z: number, r: number): P2[] => gear(z, r, 1.05);
  const mesh = between(BARREL, CROWNWHEEL);
  add('ratchet wheel', BARREL, 5.52, [4.6, 18.6, -4.0], [[extrude([wolf(33, 3.3)], 0, 0.5, 0.11).rotateY(mesh), mats.sunray], [turn([[1.25, 0.5], [1.25, 0.62], [0, 0.62]], 48), mats.steel]], 0).spin = () => ang.ratchet;
  add('crown wheel', CROWNWHEEL, 5.52, [0.4, 17.4, -4.6], [[extrude([wolf(22, 2.2), ringPoints(0.9, 40, 0, 0, true)], 0, 0.5, 0.1).rotateY(mesh + Math.PI + Math.PI / 22), mats.sunray], [turn([[0.9, 0], [0.9, 0.42], [0, 0.42]], 40), mats.steel]], 0).spin = () => -ang.ratchet * 1.5;
  const click = union(0.5, circle(0, 0, 0.62), bar(0, 0, 1.5, 0.55, 0.42, 0.16), bar(0, 0, -0.9, 0.6, 0.35, 0.2));
  add('click', [10.0, 7.3], 5.52, [6.6, 17.2, -4.4], [[extrude(trace(click, 3, 0.06, 0.07), 0, 0.42, 0.07).rotateY(2.55), mats.steel]]);
  screw([10.0, 7.3], 5.94, 0.5, 19);
  screw(BARREL, 6.14, 0.95, 21.5);
  screw(CROWNWHEEL, 5.94, 0.72, 20.2);
  pillars.forEach((p) => screw(p, 5.5, 1.02, 18));

  // Engraving, filled with gilt
  const plaque = (lines: string[], size: number, w: number, h: number) => {
    const c = document.createElement('canvas');
    c.width = 1024;
    c.height = Math.round((1024 * h) / w);
    const x = c.getContext('2d')!;
    x.fillStyle = '#fff';
    x.textAlign = 'center';
    x.textBaseline = 'middle';
    x.font = `600 ${size}px "Optima", "Gill Sans", "Trebuchet MS", sans-serif`;
    (x as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = `${size * 0.14}px`;
    lines.forEach((l, i) => x.fillText(l, 512, c.height * ((i + 0.5) / lines.length)));
    const t = bag.add(new THREE.CanvasTexture(c));
    t.anisotropy = 8;
    const m = new THREE.MeshStandardMaterial({ color: new THREE.Color(0.2, 0.085, 0.016), metalness: 1, roughness: 0.42, alphaMap: t, transparent: true, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 });
    return new THREE.Mesh(new THREE.PlaneGeometry(w, h).rotateX(-Math.PI / 2), m);
  };
  const names = plaque(['Calibre 3', 'eleven jewels'], 128, 4.3, 1.75);
  names.position.set(8.05, 5.505, 3.25);
  names.rotation.y = -0.314;
  const byName = (n: string) => parts.find((p) => p.name === n)!;
  byName('train bridge').node.add(names);
  const adjust = plaque(['+             –'], 190, 2.2, 0.5);
  adjust.position.set(-9.5, 5.505, 1.75);
  adjust.rotation.y = -0.85;
  byName('balance cock').node.add(adjust);

  // The bench: dark green leather
  const mat = patchPhysical(new THREE.MeshStandardMaterial({ color: new THREE.Color(0.016, 0.03, 0.026), roughness: 0.62, metalness: 0 }), {
    key: 'calibre-leather',
    uniforms: U,
    vertexPars: 'varying vec3 vOX,vOY,vOZ;',
    vertex: FRAME,
    pars: `${METAL_PARS} ${SPILL} float hide(vec2 p){ vec2 i0=floor(p); float a=9.,b=9.; for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){ vec2 i=i0+vec2(x,y); float d=length(i+hash22(i)-p); if(d<a){ b=a; a=d; } else b=min(b,d); } return smoothstep(-.05,.42,b-a); }`,
    surface: `vec2 q=vWPos.xz*17.+fbm3(vWPos.xz*4.)*1.8; float e=.05; float h=hide(q); vec2 g=vec2(hide(q+vec2(e,0.))-h,hide(q+vec2(0.,e))-h)/e;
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
  bag.tree(scene);
  bag.tree(overlay);

  // ---- Motion -----------------------------------------------------------

  const ang = { barrel: 0, centre: 0, third: 0, fourth: 0, escape: 0, fork: 0, balance: 0, ratchet: 0 };
  let twisted = twist;
  let flow = twist ? 0 : 1; // how fast time runs, eased
  let phase = 0.35; // balance phase, in radians
  let amp = state.amplitude;
  let scrub = 0;
  let ratchetV = 0;
  let burst = twist ? 1 : 0;
  let drift = 0;

  function mechanism(dt: number) {
    const w = 2 * Math.PI * 1.25;
    const target = twisted ? 0 : 1;
    flow += (target - flow) * (1 - Math.exp(-dt * (twisted ? 7 : 2.2)));
    if (Math.abs(flow - target) < 0.001) flow = target;
    phase += (w * state.rate * flow + scrub) * dt;
    scrub *= Math.exp(-dt * 3.2);
    amp += (state.amplitude - amp) * (1 - Math.exp(-dt * 0.8));
    ang.balance = Math.sin(phase) * amp * 0.62;
    // One tooth passes each time the balance swings through the middle
    const beats = phase / Math.PI;
    const n = Math.floor(beats + 0.5);
    const f = beats + 0.5 - n;
    const step = n + smooth(0, 0.16, f) - 1 + 0.06 * Math.sin(clamp(f / 0.3) * 9) * Math.exp(-f * 16);
    ang.fork = 0.13 * (n % 2 === 0 ? 1 : -1) * (2 * smooth(0, 0.1, f) - 1);
    ang.escape = (step * Math.PI) / 15;
    ang.fourth = (-ang.escape * 9) / 64;
    ang.third = (-ang.fourth * 12) / 72;
    ang.centre = (-ang.third * 13) / 80;
    ang.barrel = (-ang.centre * 14) / 80;
    ang.ratchet += ratchetV * dt;
    ratchetV *= Math.exp(-dt * 4);
    uCoil.value.x = ang.balance * 0.9;
  }

  const goal = new THREE.Vector3();
  const euler = new THREE.Euler();
  let grabbed: Part | null = null;
  const hand = new THREE.Vector3();

  function choreography(dt: number, time: number) {
    burst += ((twisted ? 1 : 0) - burst) * (1 - Math.exp(-dt * 2.4));
    if (Math.abs(burst - (twisted ? 1 : 0)) < 0.0006) burst = twisted ? 1 : 0;
    drift = time;
    const steps = Math.max(1, Math.ceil(dt / 0.01));
    const h = dt / steps;
    for (const p of parts) {
      const want = twisted ? 1 : 0;
      const lead = twisted ? smooth(p.delay, 1, burst * 1.2) : 1 - smooth(0.22 - p.delay, 1, (1 - burst) * 1.25);
      const m = clamp(lead);
      p.mix += (m - p.mix) * (1 - Math.exp(-dt * 6));
      if (Math.abs(p.mix - want) < 0.0008) p.mix = want;
      const s = p.mix;
      goal.copy(p.out).multiplyScalar(s * state.spread);
      if (!calm) goal.y += Math.sin(drift * 0.45 + p.delay * 60) * 0.16 * s;
      for (let i = 0; i < steps; i++) {
        // p.pos is how far a hand has carried the part from where it wants to be
        if (grabbed === p) p.vel.addScaledVector(dv.copy(hand).sub(p.pos), 130 * h).multiplyScalar(Math.exp(-17 * h));
        else p.vel.addScaledVector(p.pos, -(twisted ? 5 : 60) * h).multiplyScalar(Math.exp(-(twisted ? 1.6 : 12) * h));
        p.pos.addScaledVector(p.vel, h);
      }
      p.node.position.copy(p.home).add(goal).add(p.pos);
      const wob = calm ? 0 : Math.sin(drift * 0.3 + p.delay * 40) * 0.05;
      const spin = p.spin ? p.spin() : p.name === 'screw' ? (p.node.userData.turn ??= p.node.rotation.y) + s * 9 : 0;
      euler.set((p.tilt.x + wob) * s + p.vel.z * 0.012, spin, (p.tilt.z - wob) * s - p.vel.x * 0.012, 'XZY');
      p.node.setRotationFromEuler(euler);
    }
    uCoil.value.y = 4.2 * byName('hairspring').mix;
  }
  const dv = new THREE.Vector3();

  let sunDirty = true;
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

  const focusAt = new THREE.Vector3();
  function update(dt: number, time: number) {
    if (sunDirty) aimSun();
    mechanism(dt);
    choreography(dt, time);
    U.uRose.value = state.rose;
    U.uTime.value = (U.uTime.value as number) + dt * flow * Math.sign(state.rate || 1) * Math.min(1, Math.abs(state.rate));
    movement.updateMatrixWorld(true);
    shadow.aim(U.uSun.value as THREE.Vector3, focusAt.set(0, lerp(0.2, 1.9, burst), 0));
    bench.visible = wallMesh.visible = false;
    names.visible = adjust.visible = false;
    shadow.render(renderer, scene, true);
    bench.visible = wallMesh.visible = names.visible = adjust.visible = true;

    const b = smooth(0, 1, burst);
    orbit.target.set(lerp(0.22, 0.25, b), lerp(0.1, 1.6, b), lerp(0.52, 0, b));
    orbit.step(dt);
    focusAt.set(-0.6, lerp(0.9, 1.8, b), 0.9);
    look.focus = camera.position.distanceTo(focusAt);
    look.aperture = lerp(0.045, 0.034, b);
    uFocus.value = look.focus;
    look.exposure = state.exposure;
  }

  const caster = new THREE.Raycaster();
  const plane = new THREE.Plane();
  const hit = new THREE.Vector3();
  const from = new THREE.Vector3();
  let lastA = 0;
  const partAt = (p: PointerInfo) => {
    caster.ray.copy(p.ray);
    const h = caster.intersectObject(movement, true)[0];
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

  function pointer(p: PointerInfo) {
    if (p.type === 'down') {
      let part = partAt(p);
      if (!twisted && (!part || part.name === 'plate' || part.name === 'case')) {
        // Wheels are mostly air. Anywhere inside the rim counts.
        plane.setFromNormalAndCoplanarPoint(dv.set(0, 1, 0), from.set(0, 3.2 * MM, 0));
        const grabs: [string, P2, number][] = [['balance', BALANCE, 5.1], ['fourth wheel', FOURTH, 3.4], ['centre wheel', CENTRE, 4.2], ['third wheel', THIRD, 3.8], ['barrel', BARREL, 6.7]];
        if (p.ray.intersectPlane(plane, hit)) {
          const x = hit.x / MM;
          const y = -hit.z / MM;
          const g = grabs.find(([, c, r]) => Math.hypot(x - c[0], y - c[1]) < r);
          if (g) part = byName(g[0]);
        }
      }
      if (!part || part.name === 'case') return false;
      if (twisted) {
        plane.setFromNormalAndCoplanarPoint(camera.getWorldDirection(dv).negate(), hit);
        from.copy(movement.worldToLocal(hit.clone())).sub(part.pos);
        hand.copy(part.pos);
        grabbed = part;
        return true;
      }
      const winds = ['ratchet wheel', 'crown wheel', 'crown', 'barrel bridge', 'click'].includes(part.name);
      if (!part.ratio && !winds) return false;
      plane.setFromNormalAndCoplanarPoint(dv.set(0, 1, 0), hit);
      grabbed = part;
      lastA = polar(p, winds ? byName('ratchet wheel') : part) ?? 0;
      return true;
    }
    if (!grabbed) return false;
    if (p.type === 'up') {
      grabbed = null;
      return true;
    }
    if (twisted) {
      if (p.ray.intersectPlane(plane, hit)) hand.copy(movement.worldToLocal(hit)).sub(from).clampLength(0, 16);
      return true;
    }
    const part = grabbed;
    const winds = !part.ratio;
    const a = polar(p, winds ? byName('ratchet wheel') : part);
    if (a === null) return true;
    let d = a - lastA;
    if (d > Math.PI) d -= 2 * Math.PI;
    if (d < -Math.PI) d += 2 * Math.PI;
    lastA = a;
    const v = d / p.dt;
    if (winds) {
      ratchetV = clamp(v, -14, 14);
      amp = clamp(amp + Math.abs(d) * 0.35, 0, 5.6);
    } else if (part.name === 'balance') {
      amp = clamp(amp + Math.abs(d) * 0.8, 0, 5.8);
      scrub = clamp(scrub + d * 9, -26, 26);
    } else {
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
    azimuth: {
      get: () => state.azimuth,
      set: (v) => {
        state.azimuth = v;
        sunDirty = true;
      },
    },
    sliders: [
      { label: 'Time', ends: ['Reverse', 'Forward'], min: -2, max: 2, get: () => state.rate, set: (v) => (state.rate = Math.abs(v) < 0.06 ? 0 : v) },
      { label: 'Plating', ends: ['Rhodium', 'Rose'], min: 0, max: 1, get: () => state.rose, set: (v) => (state.rose = v) },
    ],
    twist: {
      get: () => twisted,
      set: (on) => {
        twisted = on;
        grabbed = null;
        orbit.radius = on ? 17.6 : 12.4;
        orbit.pitch = on ? 0.33 : 0.8;
        orbit.yaw = on ? -0.4 : -0.16;
      },
    },
    params: [
      { key: 'rate', get: () => state.rate, set: (v) => (state.rate = v), min: -2, max: 2 },
      { key: 'roseGold', get: () => state.rose, set: (v) => (state.rose = v) },
      { key: 'spread', get: () => state.spread, set: (v) => (state.spread = v), min: 0.3, max: 1.4 },
      { key: 'exposure', get: () => state.exposure, set: (v) => (state.exposure = v), min: 0.4, max: 2 },
      { key: 'balanceDeg', get: () => (ang.balance * 180) / Math.PI, digits: 0 },
      { key: 'escapeTooth', get: () => ((Math.floor(phase / Math.PI) % 30) + 30) % 30, digits: 0 },
      { key: 'parts', get: () => parts.length, digits: 0 },
    ],
    update,
    pointer,
    orbit: (dx, dy) => orbit.drag(dx, dy),
    zoom: (d) => orbit.zoom(d),
    resize: (a) => orbit.resize(a),
    dispose: () => bag.dispose(),
  };
}
