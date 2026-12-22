import * as THREE from 'three';
import { NOISE } from '../../core/glsl';
import { Bag, Pass, Spring, clamp, lerp, rng, smooth, type Uniforms } from '../../core/gpu';
import { defaultLook } from '../../core/post';
import type { Demo, DemoContext, PointerInfo } from '../../core/types';
import { SCHOOL, School, koiGeometry, koiMaterial } from './koi';
import { Group, buildStreet } from './signs';
import { CARS, FISH, LIGHTMAP, MAX_BOARDS, MAX_LIGHTS, MEN, POINT_FRAG, POINT_VERT, STREET, VIEW } from './street';

/*
 * A window in the rain.
 *
 * Two pictures, half a metre and thirty metres away, and one lens to look at both.
 * Drops on the glass are lenses themselves: each one holds the whole street upside
 * down. They pin, grow, swallow their neighbours and run, and they clear a path
 * through the condensation as they go. So does a finger.
 */

type V3 = [number, number, number];

const SHEET = 1400; // rows in the water map
const DROPS = 420;
const SPECKS = 5200;
const GLASS = 0.5; // metres from eye to window
const EDGE = 0.371; // field strength at the rim of a drop
const COLUMNS = 256;

/** Metres of water, sky colours, and which lights are still on, by the hour. */
const HOURS: { low: V3; high: V3; air: V3; mist: V3; thick: number; signs: number; rooms: number; bulbs: number }[] = [
  { low: [0.30, 0.20, 0.27], high: [0.030, 0.085, 0.27], air: [0.035, 0.055, 0.11], mist: [0.032, 0.040, 0.075], thick: 0.006, signs: 1.1, rooms: 1.1, bulbs: 1 },
  { low: [0.026, 0.012, 0.026], high: [0.0028, 0.0034, 0.011], air: [0.0035, 0.0045, 0.009], mist: [0.006, 0.0035, 0.008], thick: 0.006, signs: 1.1, rooms: 0.62, bulbs: 1 },
  { low: [0.014, 0.034, 0.045], high: [0.003, 0.009, 0.018], air: [0.005, 0.011, 0.016], mist: [0.022, 0.034, 0.04], thick: 0.022, signs: 0.2, rooms: 0.1, bulbs: 0 },
];

export function createNocturne({ renderer, canvas, twist, calm }: DemoContext): Demo {
  const bag = new Bag();
  const rand = rng(77);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 10);
  const look = defaultLook({ exposure: 1, aperture: 0, ao: 0, bloom: 0.1, vignette: 0.9, grain: 0.034, contrast: 1.14, saturation: 1.12 });
  look.shadowTint.setRGB(0.97, 0.99, 1.04);
  look.highTint.setRGB(1.01, 1, 0.985);

  const state = { focus: twist ? 1 : 0, wind: 0.12, rain: 0.55, fog: 0.56, hour: 1, traffic: 1, iris: 1, exposure: 1 };
  const street = buildStreet();
  [street.points, street.windows, street.atlas].forEach((x) => bag.add(x));

  // ---- Shared uniforms ----------------------------------------------------

  const v4s = (n: number) => Array.from({ length: n }, () => new THREE.Vector4());
  const surface = new Float32Array(COLUMNS);
  const surfTex = bag.add(new THREE.DataTexture(surface, COLUMNS, 1, THREE.RedFormat, THREE.FloatType));
  const eye = new THREE.Vector3();
  const cars = v4s(CARS);
  const men = v4s(MEN);
  const way = v4s(SCHOOL);
  const lightAt = v4s(MAX_LIGHTS);
  const lightCol = v4s(MAX_LIGHTS);
  street.lights.forEach((l, i) => lightAt[i].copy(l.at));
  const boards = Array.from({ length: MAX_BOARDS }, (_, i) => street.boards[i]);

  const V: Uniforms = {
    uEye: { value: eye },
    uRt: { value: new THREE.Vector3(1, 0, 0) },
    uUp: { value: new THREE.Vector3(0, 1, 0) },
    uFw: { value: new THREE.Vector3(0, 0, 1) },
    uHalf: { value: new THREE.Vector2(0.5, 0.3) },
    uTime: { value: 0 },
    uH: { value: 0 },
    uPxl: { value: 1 / 900 },
    uAspect: { value: 1.6 },
    uSurf: { value: surfTex },
    uLine: { value: -9 },
    uSoftLine: { value: 0.001 },
  };
  const vec = (k: string) => V[k].value as THREE.Vector3;

  // ---- Targets ------------------------------------------------------------

  const rt = (w: number, h: number, o: THREE.RenderTargetOptions = {}) => new THREE.WebGLRenderTarget(Math.max(4, Math.round(w)), Math.max(4, Math.round(h)), { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, ...o });
  const mips = { generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter } as const;
  const lightRT = bag.add(rt(192, 144));
  const pano = bag.add(rt(1024, 1024, mips));
  const make = (w: number, h: number) => {
    return {
      full: rt(w, h),
      half: rt(w / 2, h / 2),
      dim: rt(w / 4, h / 4),
      dimB: rt(w / 4, h / 4),
      mirS: rt(w / 2, h / 2, mips),
      mirB: rt(w / 4, h / 4, mips),
      softA: rt(w / 10, h / 10),
      softB: rt(w / 10, h / 10),
      wideA: rt(w / 32, h / 32),
      wideB: rt(w / 32, h / 32),
      pane: rt(w, h),
      paneH: rt(w / 2, h / 2, mips),
      paneB: rt(w / 2, h / 2),
      fish: rt(w / 2, h / 2, { depthBuffer: true, samples: 4 }),
      fishB: rt(w / 2, h / 2),
    };
  };
  // Water keeps its own size, so that changing resolution never dries the window
  const sheet = (a: number) => ({ water: rt(SHEET * a, SHEET), fog: rt(520 * a, 520) });
  let glass: ReturnType<typeof sheet> | null = null;
  let cut = 0; // the aspect it was made for
  let T: ReturnType<typeof make> | null = null;
  let W = 0;
  let H = 0;
  bag.defer(() => [T, glass].forEach((set) => set && Object.values(set).forEach((t) => t.dispose())));

  // ---- Street passes ------------------------------------------------------

  const P: Uniforms = {
    ...V,
    uPxl: { value: 1 },
    uK: { value: 0.016 },
    uD: { value: 2 },
    uFish: { value: 0 },
    uMirror: { value: 0 },
    uStretch: { value: 0 },
    uLod: { value: 0.42 },
    uArea: { value: 1 },
    uCat: { value: 0.34 },
    uCar: { value: cars },
    uGain: { value: Array(9).fill(1) },
    uOn: { value: Array(9).fill(1.1) },
  };
  const gain = P.uGain.value as number[];
  const on = P.uOn.value as number[];
  const additive = { transparent: true, depthTest: false, depthWrite: false, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneFactor } as const;
  const pointScene = bag.wing();
  const pointMesh = new THREE.Mesh(street.points, new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader: POINT_VERT, fragmentShader: POINT_FRAG, uniforms: P, ...additive }));
  pointMesh.frustumCulled = false;
  pointScene.add(pointMesh);
  bag.tree(pointScene);
  const noCamera = new THREE.Camera();

  const lightPass = bag.add(new Pass(LIGHTMAP, { ...V, uLA: { value: lightAt }, uLC: { value: lightCol }, uAmb: { value: new THREE.Vector3() } }));
  const S: Uniforms = {
    ...V,
    uLm: { value: lightRT.texture },
    uB: { value: street.blocks },
    uBAt: { value: boards.map((b) => b?.at ?? new THREE.Vector4(0, 0, -9, 0)) },
    uBDim: { value: boards.map((b) => b?.dim ?? new THREE.Vector4()) },
    uBInk: { value: boards.map((b) => b?.ink ?? new THREE.Vector4()) },
    uBFace: { value: boards.map((b) => b?.face ?? new THREE.Vector4()) },
    uCar: { value: cars },
    uMan: { value: men },
    uWin: { value: street.windows },
    uAtlas: { value: street.atlas },
    uMir: { value: null },
    uPano: { value: null },
    uFish: { value: 0 },
    uEmit: { value: 1 },
    uOnW: { value: 1 },
    uOnS: { value: 1 },
    uRain: { value: 0.5 },
    uMist: { value: 0.007 },
    uGale: { value: 0 },
    uSkyA: { value: new THREE.Vector3() },
    uSkyB: { value: new THREE.Vector3() },
    uMistCol: { value: new THREE.Vector3() },
  };
  const streetPass = bag.add(new Pass(STREET, S));

  const PLAIN = 'precision highp float; precision highp sampler2D; in vec2 vUv; out vec4 o;';
  const blurPass = bag.add(
    new Pass(`${PLAIN} uniform sampler2D tA; uniform vec2 uDir; void main(){ vec4 c=vec4(0.); float w=0.; for(int i=-8;i<=8;i++){ float k=exp(-float(i*i)*.045); c+=texture(tA,vUv+uDir*float(i))*k; w+=k; } o=c/w; }`, { tA: { value: null }, uDir: { value: new THREE.Vector2() } }),
  );
  const downPass = bag.add(
    new Pass(`${PLAIN} uniform sampler2D tA; uniform vec2 uDir; void main(){ vec4 c=vec4(0.); for(int y=0;y<5;y++) for(int x=0;x<5;x++) c+=min(texture(tA,vUv+(vec2(x,y)-2.)*.2*uDir),vec4(30.)); o=c/25.; }`, { tA: { value: null }, uDir: { value: new THREE.Vector2() } }),
  );
  const copyPass = bag.add(new Pass(`${PLAIN} uniform sampler2D tA; void main(){ o=vec4(texture(tA,vUv).rgb,1.); }`, { tA: { value: null } }));
  // An even disc, for whatever is wholly out of focus
  const discPass = bag.add(
    new Pass(
      `${PLAIN} uniform sampler2D tA; uniform float uR,uAspect,uRows; float ign(vec2 p){ return fract(52.9829189*fract(dot(p,vec2(.06711056,.00583715)))); }
      void main(){ vec4 c=vec4(0.); float j=ign(gl_FragCoord.xy)*6.2831853; float lod=max(log2(uR*uRows*.24),0.); for(int i=0;i<56;i++){ float r=sqrt((float(i)+.5)/56.)*uR,a=float(i)*2.39996323+j; c+=textureLod(tA,vUv+vec2(cos(a)/uAspect,sin(a))*r,lod); } o=c/56.; }`,
      { tA: { value: null }, uR: { value: 0 }, uAspect: V.uAspect, uRows: { value: 450 } },
    ),
  );

  // ---- Koi ----------------------------------------------------------------

  const fishGeo = koiGeometry();
  const fishBody = new THREE.InstancedBufferAttribute(new Float32Array(SCHOOL * 4), 4);
  const fishLook = new THREE.InstancedBufferAttribute(new Float32Array(SCHOOL * 3), 3);
  const school = new School();
  fishGeo.setAttribute('aFish', fishBody);
  fishGeo.setAttribute('aLook', fishLook);
  fishGeo.instanceCount = SCHOOL;
  const fishScene = bag.wing();
  const fishMesh = new THREE.Mesh(fishGeo, koiMaterial({ ...V, uWay: { value: way }, uLm: { value: lightRT.texture } }));
  fishMesh.frustumCulled = false;
  fishScene.add(fishMesh);
  bag.tree(fishScene);

  // ---- Water on the glass: drawing ----------------------------------------

  const quad = (items: Record<string, number>, max: number) => {
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    for (const [k, n] of Object.entries(items)) {
      const a = new THREE.InstancedBufferAttribute(new Float32Array(max * n), n);
      a.setUsage(THREE.DynamicDrawUsage);
      g.setAttribute(k, a);
    }
    g.instanceCount = 0;
    return g;
  };
  // Each drop adds a soft hill to the map, drawn out behind it if it is running.
  // Where hills overlap, the rims flow into one.
  const splat = () => {
    const g = quad({ aA: 4, aB: 4 }, DROPS + SPECKS);
    const m = new THREE.Mesh(
      g,
      new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        uniforms: { uAspect: V.uAspect },
        vertexShader: `precision highp float; in vec4 aA,aB; uniform float uAspect; out vec2 vQ; flat out vec2 vR,vS,vT; void main(){ vR=aA.zw; vS=aB.xy; vT=aB.zw/aA.z; float m=1.72*max(1.,max(vS.x,vS.y)); vQ=mix(min(vec2(0.),vT)-m,max(vec2(0.),vT)+m,position.xy*.5+.5); vec2 p=aA.xy+vQ*aA.z; gl_Position=vec4(p.x/uAspect*2.-1.,p.y*2.-1.,0.,1.); }`,
        fragmentShader: `precision highp float; in vec2 vQ; flat in vec2 vR,vS,vT; out vec4 o; void main(){ float l=dot(vT,vT),t=clamp(dot(vQ,vT)/max(l,1e-6),0.,1.),R=1.-.77*smoothstep(-.08,1.05,t); vec2 q=(vQ-vT*t)/(R*vS); float a=atan(q.y,q.x),s=vR.y*6.2831853; float big=smoothstep(.004,.012,vR.x)/(1.+l); float k=length(q); k/=1.+big*min(k*k,1.6)*(.085*cos(2.*a+s)+.055*cos(3.*a+s*2.3)+.022*cos(5.*a+s*3.7)); k=length(q/max(length(q),1e-4)*k+vec2(0.,-.16*big)*max(0.,1.-k*k)); float w=max(0.,1.-k*k*.390625); w*=w; o=vec4(w,w*vR.x*R*50.,0.,0.); }`,
        ...additive,
      }),
    );
    m.frustumCulled = false;
    const s = bag.wing();
    s.add(m);
    bag.tree(s);
    const A = g.getAttribute('aA') as THREE.InstancedBufferAttribute;
    const B = g.getAttribute('aB') as THREE.InstancedBufferAttribute;
    return {
      scene: s,
      n: 0,
      put(x: number, y: number, r: number, seed: number, sx = 1, sy = 1, tx = 0, ty = 0) {
        if (this.n >= A.count) return;
        A.setXYZW(this.n, x, y, r, seed);
        B.setXYZW(this.n++, sx, sy, tx, ty);
      },
      flush() {
        g.instanceCount = this.n;
        A.needsUpdate = B.needsUpdate = true;
        this.n = 0;
      },
    };
  };
  const ink = splat();
  // Strokes: a finger, a running drop or a breath, each pulling the map toward a value
  const strokes = () => {
    const g = quad({ aA: 4, aB: 4 }, 512);
    const m = new THREE.Mesh(
      g,
      new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        uniforms: { uAspect: V.uAspect },
        vertexShader: `precision highp float; in vec4 aA,aB; uniform float uAspect; out vec2 vP; flat out vec4 vA,vB; void main(){ vec2 lo=min(aA.xy,aA.zw)-aB.x,hi=max(aA.xy,aA.zw)+aB.x; vP=mix(lo,hi,position.xy*.5+.5); vA=aA; vB=aB; gl_Position=vec4(vP.x/uAspect*2.-1.,vP.y*2.-1.,0.,1.); }`,
        fragmentShader: `precision highp float; ${NOISE} in vec2 vP; flat in vec4 vA,vB; out vec4 o; void main(){ vec2 pa=vP-vA.xy,ba=vA.zw-vA.xy; float t=clamp(dot(pa,ba)/max(dot(ba,ba),1e-9),0.,1.); float d=length(pa-ba*t)/vB.x; d+=(fbm3(vP*mix(60.,9.,step(.5,vB.y)))-.44)*mix(.16,.5,step(.5,vB.y)); float a=smoothstep(1.,vB.w,d)*vB.z; o=vec4(vec3(vB.y),a); }`,
        transparent: true,
        depthTest: false,
        depthWrite: false,
        blending: THREE.CustomBlending,
        blendSrc: THREE.SrcAlphaFactor,
        blendDst: THREE.OneMinusSrcAlphaFactor,
      }),
    );
    m.frustumCulled = false;
    const s = bag.wing();
    s.add(m);
    bag.tree(s);
    const A = g.getAttribute('aA') as THREE.InstancedBufferAttribute;
    const B = g.getAttribute('aB') as THREE.InstancedBufferAttribute;
    return {
      scene: s,
      n: 0,
      put(ax: number, ay: number, bx: number, by: number, r: number, value: number, strength: number, core: number) {
        if (this.n >= A.count) return;
        A.setXYZW(this.n, ax, ay, bx, by);
        B.setXYZW(this.n++, r, value, strength, core);
      },
      flush() {
        g.instanceCount = this.n;
        A.needsUpdate = B.needsUpdate = true;
        this.n = 0;
      },
    };
  };
  const wipeFog = strokes();
  const fadePass = bag.add(
    new Pass(`${PLAIN} uniform vec2 uTo; void main(){ o=vec4(vec3(uTo.x),uTo.y); }`, { uTo: { value: new THREE.Vector2() } }, { transparent: true, blending: THREE.CustomBlending, blendSrc: THREE.SrcAlphaFactor, blendDst: THREE.OneMinusSrcAlphaFactor }),
  );

  // ---- Water on the glass: optics -----------------------------------------

  const G: Uniforms = {
    ...V,
    uWater: { value: null },
    uFogMap: { value: null },
    uPano: { value: pano.texture },
    uSoft: { value: null },
    uWide: { value: null },
    uRows: { value: 900 },
    uWet: { value: 0 },
  };
  const panePass = bag.add(
    new Pass(
      /* glsl */ `
      ${VIEW}
      in vec2 vUv; out vec4 o; uniform sampler2D uWater,uFogMap,uPano,uSoft,uWide; uniform float uRows,uWet;
      vec2 field(vec2 u){ return texture(uWater,u).rg; }
      vec3 beyond(vec3 d,float lod){ float r=acos(clamp(-d.z,-1.,1.))/${FISH}; vec3 c=textureLod(uPano,normalize(d.xy+1e-6)*min(r,1.)*.5+.5,lod).rgb; float l=dot(c,vec3(.25,.6,.15)); return max(mix(vec3(l),c,1.45),0.)/(1.+.42*l); }
      // What the eye sees through water whose far side leans by phi toward dir
      vec3 through(vec3 ray,vec2 dir,float phi,float lod,out float lost){
        vec3 N=vec3(dir*sin(phi),-cos(phi)); vec3 t=refract(ray,-N,1.33); lost=1.; if(dot(t,t)<.5) return vec3(0.); lost=.02+.98*pow(1.-clamp(dot(t,N),0.,1.),4.); return beyond(t,lod)*(1.-lost); }
      void main(){
        vec2 e=vec2(1./uAspect,1.)/${SHEET.toFixed(1)}; vec2 f=field(vUv); vec2 g=vec2(field(vUv+vec2(e.x,0.)).r-field(vUv-vec2(e.x,0.)).r,field(vUv+vec2(0.,e.y)).r-field(vUv-vec2(0.,e.y)).r);
        float dl=1.; if(uWet>.5){ dl=vUv.y-shore(vUv.x); f.r*=smoothstep(.002,.012,dl); }
        vec3 ray=refract(normalize(vec3((vUv*2.-1.)*uHalf,-1.)),vec3(0.,0.,1.),1./1.33); vec3 soft=texture(uSoft,vUv).rgb,wide=texture(uWide,vUv).rgb; vec2 px=vUv*vec2(uAspect,1.)*uRows;
        float w=clamp(fwidth(f.r)*.8,.006,.2); float a=smoothstep(${EDGE.toFixed(3)}-w,${EDGE.toFixed(3)}+w,f.r); vec3 c=vec3(0.);
        if(a>.001){
          float r=f.g/max(f.r,1e-3)/50.; float q=min(1.6*sqrt(max(0.,1.-sqrt(min(f.r,1.)))),1.); float gl=length(g); vec2 dir=gl>1e-6?-g/gl:vec2(0.);
          // Small drops are caps; large ones sag into flat pools with steep banks, steepest underneath
          float phi=.97*pow(q,mix(1.,2.3,smoothstep(.009,.034,r)))*(1.-.10*dir.y*q);
          // In the neck between two drops that are about to join, the surface is level
          phi*=smoothstep(.05,.5,gl*r*${(SHEET / 2).toFixed(1)}/(1.56*q*(1.-.39*q*q)+.03)); float lod=clamp(log2(330.*uPxl/max(r,1e-4))+smoothstep(.8,1.,q),0.,7.); float lost; c=through(ray,dir,phi,lod,lost);
          c+=lost*(wide*.30+vec3(.002)); vec3 N=vec3(dir*sin(phi),-cos(phi)); vec3 back=reflect(ray,-N); float lamp=pow(max(dot(back,normalize(vec3(-.42,.62,.66))),0.),90.); c+=vec3(1.,.72,.42)*lamp*(.05+.5*lost)*.5;
          c*=1.-.35*smoothstep(.86,1.,q)*smoothstep(.004,.008,r); }
        float shade=smoothstep(${(EDGE - 0.17).toFixed(3)},${EDGE.toFixed(3)},f.r)*(1.-a)*.22;
        // Condensation: droplets too small to see, scattering whatever is behind them
        float m=texture(uFogMap,vUv).r; float grain=vnoise(px*1.05)*.55+vnoise(px*.46+7.)*.45,cloud=fbm3(vUv*vec2(uAspect,1.)*5.+3.); float mist=smoothstep(.0,1.,m*(.66+.24*grain+.50*cloud))*.92*(1.-a)*(uWet>.5?mix(.22,1.,smoothstep(-.03,.03,dl)):1.); // cold water keeps its half of the window clear
        // Each of them is a lens, so mist takes the colour of the lights behind it, and glows with them
        vec3 veil=mix(soft,wide,.52); veil=max(mix(vec3(dot(veil,vec3(.25,.6,.15))),veil,1.65),0.)*(.90+.24*grain+.24*m*m)+vec3(.0040,.0044,.0064);
        vec4 s=vec4(c*a+veil*mist,a+mist*(1.-a)*1.); s.a=min(a+mist,1.); s.a+=shade*(1.-s.a);
        if(uWet>.5){
          // The meniscus: water climbing the glass, a lens the width of the window
          float hgt=.0105; if(dl>-.004&&dl<hgt){ float k=1.-clamp(dl/hgt,0.,1.); float lost; vec3 cc=through(ray,vec2(0.,1.),1.05*k*k+.05,2.5,lost)+lost*soft*.9; float in_=smoothstep(hgt,hgt-.0016,dl)*smoothstep(-.004,-.001,dl); cc+=soft*.8*smoothstep(.0022,.0,abs(dl-hgt*.12)); s=mix(s,vec4(cc,1.),in_); }
          if(dl<0.){ // Bubbles, and dust in the water
            for(int k=0;k<3;k++){ float z=mix(8.,30.,float(k)*.5); vec2 p=vec2(vUv.x*uAspect,vUv.y)*z; p.y-=uTime*(1.1+.7*float(k)); p.x+=.10*sin(p.y*1.3+float(k)*2.); vec2 i=floor(p); vec3 h=hash32(i+float(k)*31.); if(h.z>.085+.03*float(k)) continue; float R=.05+.17*h.x*h.x; vec2 u=(fract(p)-.5-(h.yx-.5)*.4)/R; float l=length(u); if(l>1.1||dl*z>-R*1.3) continue;
              float in_=smoothstep(1.+uPxl*z/R,1.-uPxl*z/R,l); float rim=smoothstep(.62,.98,l); vec3 b=mix(texture(uSoft,vUv-u*vec2(.03,.05)).rgb*.55,soft*1.5+wide*.6,rim)+wide*2.2*smoothstep(.34,.1,length(u-vec2(-.35,.42)))+soft*1.2*smoothstep(.3,.05,length(u-vec2(.3,-.5))); s=mix(s,vec4(b,1.),in_*mix(.45,.95,rim)); }
            float dust=smoothstep(.988,1.,hash12(floor(px*.5+vec2(uTime*3.,-uTime*5.)))); s.rgb+=soft*dust*.25; } }
        o=s; }`,
      G,
    ),
  );

  const C: Uniforms = {
    ...V,
    tView: { value: null },
    tPane: { value: null },
    tFish: { value: null },
    uFishOn: { value: 0 },
    uSoft: { value: null },
    uWide: { value: null },
    uSharp: { value: 0 },
    uRain: S.uRain,
    uWind: { value: 0 },
  };
  scene.add(
    new THREE.Mesh(
      new THREE.PlaneGeometry(2, 2),
      new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        depthTest: false,
        depthWrite: false,
        uniforms: C,
        vertexShader: 'out vec2 vUv; void main(){ vUv=uv; gl_Position=vec4(position.xy,.999,1.); }',
        fragmentShader: /* glsl */ `
        ${VIEW}
        in vec2 vUv; out vec4 o; uniform sampler2D tView,tPane,tFish,uSoft,uWide; uniform float uFishOn,uSharp,uRain,uWind;
        // Rain between here and there, drawn out by the shutter
        float falling(vec2 p){ float s=0.; for(int k=0;k<4;k++){ float z=1.+float(k)*.85; vec2 q=p; q.x+=q.y*uWind*(.42-.03*z); q*=vec2(46.,1.9)*z; float col=floor(q.x); float h=hash11(col+float(k)*71.3); q.y+=uTime*(5.4+h*1.2)*(1.+.25*z)+h*57.; float n=hash12(vec2(col,floor(q.y))); float f=fract(q.y); s+=step(n,uRain*.17)*smoothstep(0.,.35,f)*smoothstep(1.,.6,f)*smoothstep(.5,.15,abs(fract(q.x)-.5))/z; } return s; }
        void main(){
          vec3 c=texture(tView,vUv).rgb; float over=uLine>-.2?smoothstep(0.,.01,vUv.y-shore(vUv.x)):1.;
          if(uFishOn>.5){ vec4 k=texture(tFish,vUv); c=c*(1.-k.a)+k.rgb; }
          vec3 soft=texture(uSoft,vUv).rgb,wide=texture(uWide,vUv).rgb; c+=(soft*.20+wide*.16+.001)*falling(vec2(vUv.x*uAspect,vUv.y))*uSharp*over;
          vec4 g=texture(tPane,vUv); c=c*(1.-g.a)+g.rgb;
          // The room we are standing in, faintly
          vec2 p=(vUv-vec2(.86,.80))*vec2(uAspect,1.); c+=vec3(1.,.62,.32)*(.0055*exp(-dot(p,p)*5.)+.0014); 
          o=vec4(c,1.); }`,
      }),
    ),
  );
  (scene.children[0] as THREE.Mesh).frustumCulled = false;
  bag.tree(scene);

  // ---- Water on the glass: behaviour --------------------------------------
  // Lengths are in window heights. A drop's mass is its radius cubed.

  interface Drop { x: number; y: number; r: number; vx: number; vy: number; seed: number; next: number; jolt: number; phase: number; tx: number; ty: number }
  const drops: Drop[] = [];
  let aspect = 1.6;

  // Specks are too light to run. They stay where they land, drying, until something
  // larger drinks them. They are filed in cells, so that finding them is quick.
  interface Speck { x: number; y: number; r: number; seed: number }
  const COLS = 96;
  const ROWS = 28;
  const cells: Speck[][] = Array.from({ length: COLS * ROWS }, () => []);
  const at = (v: number, n: number) => clamp(Math.floor(v * 26), 0, n - 1);
  const TOUCH = 1.2; // surfaces reach for each other just before they meet
  const HEAVY = 0.0078; // a speck this wide counts as a drop
  const sip = { mass: 0, x: 0, y: 0 };
  /** Take up every speck that touches a disc, and return how much water that was. */
  function drink(x: number, y: number, r: number) {
    const reach = (r + HEAVY) * TOUCH;
    sip.mass = sip.x = sip.y = 0;
    for (let j = at(y - reach, ROWS); j <= at(y + reach, ROWS); j++)
      for (let i = at(x - reach, COLS); i <= at(x + reach, COLS); i++) {
        const cell = cells[j * COLS + i];
        for (let k = cell.length - 1; k >= 0; k--) {
          const s = cell[k];
          if (Math.hypot(s.x - x, s.y - y) > (r + s.r) * TOUCH) continue;
          const m = s.r ** 3;
          sip.mass += m;
          sip.x += s.x * m;
          sip.y += s.y * m;
          cell[k] = cell[cell.length - 1];
          cell.pop();
        }
      }
    return sip.mass;
  }
  /** A speck arrives. If it lands against other water, it becomes part of it. */
  function land(x: number, y: number, r: number) {
    const m = r ** 3;
    for (const d of drops) {
      if (Math.hypot(d.x - x, d.y - y) > (d.r + r) * TOUCH) continue;
      d.r = Math.cbrt(d.r ** 3 + m);
      return;
    }
    const all = m + drink(x, y, r);
    const s = { x: (x * m + sip.x) / all, y: (y * m + sip.y) / all, r: Math.cbrt(all), seed: rand() };
    if (s.r > HEAVY && drops.length < DROPS) birth(s.x, s.y, s.r);
    else cells[at(s.y, ROWS) * COLS + at(s.x, COLS)].push(s);
  }

  const birth = (x: number, y: number, size: number): Drop => {
    const r = Math.cbrt(size ** 3 + drink(x, y, size));
    const d: Drop = { x, y, r, vx: 0, vy: 0, seed: rand(), next: r * 2, jolt: 0, phase: rand() * 6, tx: x, ty: y };
    drops.push(d);
    return d;
  };
  const speck = () => 0.0017 + 0.0052 * Math.pow(rand(), 2.4);
  const bead = () => 0.0065 + 0.0125 * Math.pow(rand(), 1.7);
  let beads = 0; // everything on the glass, large and small
  let mist = 0; // specks and drops still owed
  let owed = 0;
  let frames = 0;
  const finger = { x: 0, y: 0, down: false, carry: 0, since: 0 };
  let breath = 0;
  const mouth = { x: 0.8, y: 0.52 };

  function weather(dt: number, t: number) {
    const { rain, wind } = state;
    const line = V.uLine.value as number;
    // Arrivals
    mist += dt * rain * rain * 210;
    for (; mist > 1; mist--) land(rand() * aspect, rand(), speck());
    owed += dt * rain * rain * 15;
    for (; owed > 1; owed--) if (drops.length < DROPS - 20) birth(rand() * aspect, rand() * 1.05, bead());
    const gust = wind * (0.8 + 0.5 * Math.sin(t * 0.7) * Math.sin(t * 0.31 + 1));
    for (let i = drops.length - 1; i >= 0; i--) {
      const d = drops[i];
      // Dirt pins a drop until it is heavy enough; once it is moving, less holds it
      const grip = 0.0195 * (0.78 + 0.5 * Math.abs(Math.sin(d.seed * 40 + d.y * 11) * Math.cos(d.x * 23 + d.seed * 9)));
      const moving = d.vy < -0.012;
      const hold = grip * (moving ? 0.74 : 1);
      if (d.r > hold) {
        d.vy -= 2.6 * (1 - hold / d.r) * dt * (d.jolt > 0 ? 3 : 1);
        d.vx += (gust * 0.5 * Math.min(0.5, -d.vy + 0.05) + 0.09 * d.vy * Math.sin(d.y * 26 + d.seed * 30) - d.vx) * (1 - Math.exp(-dt * 7));
      } else {
        d.vy *= Math.exp(-dt * 14);
        d.vx *= Math.exp(-dt * 14);
      }
      const drag = Math.exp(-dt * 2.6 * (0.02 / Math.max(d.r, 0.004)));
      d.vy *= drag;
      d.jolt = Math.max(0, d.jolt - dt * 2.2);
      d.phase += dt * 22;
      const ox = d.x;
      const oy = d.y;
      d.x += d.vx * dt;
      d.y += d.vy * dt;
      const ds = Math.hypot(d.x - ox, d.y - oy);
      if (ds > 1e-5) {
        // It drinks the specks in its way
        const steps = Math.ceil(ds / d.r);
        for (let k = 1; k <= steps; k++) d.r = Math.cbrt(d.r ** 3 + drink(lerp(ox, d.x, k / steps), lerp(oy, d.y, k / steps), d.r));
        wipeFog.put(ox, oy, d.x, d.y, d.r * 1.12, 0, 0.94, 0.7);
        d.next -= ds;
      }
      // It is drawn out behind, never below,
      const long = Math.min(1, (d.r * 3 * smooth(0.02, 0.5, Math.hypot(d.vx, d.vy))) / (Math.hypot(d.tx - d.x, d.ty - d.y) || 1));
      d.tx = d.x + (d.tx - d.x) * long;
      d.ty = d.y + Math.max(0, d.ty - d.y) * long;
      // and leaves a few of its own behind
      if (d.next < 0 && d.r > 0.007) {
        const s = d.r * (0.13 + 0.25 * rand() * rand());
        d.r = Math.cbrt(d.r ** 3 - s ** 3);
        d.next = d.r * (0.7 + 2.6 * rand());
        land(d.tx + (rand() - 0.5) * d.r * 0.5, Math.max(d.ty + s, d.y + (d.r + s) * TOUCH * 1.05), s);
      }
      if (d.y < -0.06 || (line > -0.05 && d.y < line - 0.02)) drops.splice(i, 1);
    }
    // Neighbours that touch become one
    for (let i = 0; i < drops.length; i++) {
      const a = drops[i];
      for (let j = drops.length - 1; j > i; j--) {
        const b = drops[j];
        const reach = (a.r + b.r) * TOUCH;
        const dx = a.x - b.x;
        if (dx > reach || dx < -reach) continue;
        const dy = a.y - b.y;
        if (dx * dx + dy * dy > reach * reach) continue;
        const ma = a.r ** 3;
        const mb = b.r ** 3;
        const m = ma + mb;
        if (mb > ma) {
          a.tx = b.tx;
          a.ty = b.ty;
        }
        a.x = (a.x * ma + b.x * mb) / m;
        a.y = (a.y * ma + b.y * mb) / m;
        a.vx = (a.vx * ma + b.vx * mb) / m;
        a.vy = (a.vy * ma + b.vy * mb) / m;
        a.r = Math.cbrt(m);
        a.r = Math.cbrt(m + drink(a.x, a.y, a.r));
        a.jolt = 1;
        a.phase = 0;
        drops.splice(j, 1);
      }
    }
    // A breath on the glass
    if (breath > 0) {
      breath = Math.min(breath + dt, 3);
      for (let k = 0; k < 3; k++) wipeFog.put(mouth.x + (rand() - 0.5) * 0.12, mouth.y + (rand() - 0.5) * 0.1, mouth.x + (rand() - 0.5) * 0.12, mouth.y + (rand() - 0.5) * 0.1, 0.14 + 0.17 * smooth(0, 1.8, breath), 1, 1 - Math.exp(-dt * 2.4), 0);
    }
  }

  /** A fingertip pulled across the glass. What it wipes off is left standing along both sides. */
  let bank = 0;
  function stroke(ox: number, oy: number, x: number, y: number, R: number) {
    const d = Math.hypot(x - ox, y - oy);
    wipeFog.put(ox, oy, x, y, R * 1.12, 0, 0.985, 0.78);
    const steps = Math.ceil(d / R);
    let water = 0;
    for (let k = 1; k <= steps; k++) water += drink(lerp(ox, x, k / steps), lerp(oy, y, k / steps), R * 0.85);
    for (bank += d; bank > 0; bank -= 0.0052 + 0.009 * rand()) {
      const u = clamp(bank / (d || 1));
      const side = (rand() < 0.5 ? -1 : 1) * R * (1.02 + 0.16 * rand());
      if (rand() < 0.25 + state.fog) land(lerp(x, ox, u) - ((y - oy) / (d || 1)) * side, lerp(y, oy, u) + ((x - ox) / (d || 1)) * side, 0.0011 + 0.0028 * rand() ** 2);
    }
    return water;
  }

  function finger_(x: number, y: number, lift: boolean) {
    const { x: ox, y: oy } = finger;
    const d = Math.hypot(x - ox, y - oy);
    const R = 0.027;
    if (d > 0.002) finger.carry += stroke(ox, oy, x, y, R) + d * R * 1.1e-4 * state.fog;
    // Whatever stood in the way is pushed along
    for (let i = drops.length - 1; i >= 0; i--) {
      const k = drops[i];
      if (Math.hypot(k.x - x, k.y - y) < R + k.r * 0.6) {
        finger.carry += k.r ** 3;
        drops.splice(i, 1);
      }
    }
    finger.since += d;
    const heavy = Math.cbrt(finger.carry);
    if ((lift && heavy > 0.004) || heavy > 0.0225 || (finger.since > 0.16 && heavy > 0.012)) {
      const n = birth(x + (rand() - 0.5) * R * 0.8, y - R * 1.02, Math.min(heavy, 0.026));
      n.jolt = 1;
      finger.carry = 0;
      finger.since = 0;
    }
    finger.x = x;
    finger.y = y;
  }

  function drawWater(dt: number) {
    const t = glass!;
    // Small drops dry at the same rate per area as large ones, so they are gone sooner
    const dried = dt * 2.6e-7;
    const line = V.uLine.value as number;
    beads = drops.length;
    for (const cell of cells)
      for (let k = cell.length - 1; k >= 0; k--) {
        const s = cell[k];
        const left = s.r * s.r - dried;
        if (left < 4e-7 || s.y < line) {
          cell[k] = cell[cell.length - 1];
          cell.pop();
          continue;
        }
        s.r = Math.sqrt(left);
        ink.put(s.x, s.y, s.r, s.seed);
        beads++;
      }
    for (const d of drops) {
      const v = clamp(-d.vy * 1.2, 0, 0.5);
      const wob = d.jolt * 0.16 * Math.sin(d.phase);
      ink.put(d.x, d.y, d.r, d.seed, (1 - v * 0.3) * (1 + wob), (1 + v * 0.35) * (1 - wob), d.tx - d.x, d.ty - d.y);
    }
    ink.flush();
    renderer.setRenderTarget(t.water);
    renderer.clear();
    renderer.render(ink.scene, noCamera);
    if (wipeFog.n) {
      wipeFog.flush();
      renderer.setRenderTarget(t.fog);
      renderer.render(wipeFog.scene, noCamera);
    }
    // Slow changes are applied in steps large enough for half floats to notice
    const fade = (to: number, by: number) => {
      (fadePass.uniforms.uTo.value as THREE.Vector2).set(to, by);
      fadePass.render(renderer, t.fog);
    };
    dry += dt;
    frames++;
    if (frames % 10 === 0) {
      fade(steam(), 1 - Math.exp(-dry * 0.055));
      dry = 0;
    }
    // More steam or less shows at once, everywhere in proportion, so a drawing outlives it
    const now = steam();
    if (frames % 2 === 0 && now !== misted) {
      if (now < misted) fade(0, 1 - now / misted);
      else fade(1, 1 - (1 - now) / (1 - misted));
      misted = now;
    }
  }
  let dry = 0;
  let misted = 0;
  /** How misted the glass wants to be. Flood water keeps it cold and clear. */
  const steam = () => state.fog * lerp(1, 0.45, smooth(0.2, 0.9, tide));

  /** Somebody has been here before. They breathed on the glass, and drew in it. */
  function keepsake() {
    const size = Math.min(1, aspect * 1.35);
    const [cx, cy, s] = [aspect * 0.565, 0.35, 0.0076 * size];
    for (let i = 0; i < 9; i++) {
      const a = i * 2.4;
      const r = i ? 0.075 * size : 0;
      wipeFog.put(cx + r * Math.cos(a), cy + r * Math.sin(a), cx + r * Math.cos(a) * 1.3, cy + r * Math.sin(a) * 1.1, 0.19 * size, 1, 0.42, 0);
    }
    drawWater(0);
    let px = 0;
    let py = 0;
    for (let i = 0; i <= 64; i++) {
      const a = (i / 64) * 6.05 + 0.12;
      const x = cx - s * 16 * Math.sin(a) ** 3 + 0.0016 * Math.sin(i * 1.7);
      const y = cy + s * (13 * Math.cos(a) - 5 * Math.cos(2 * a) - 2 * Math.cos(3 * a) - Math.cos(4 * a)) + 0.0016 * Math.cos(i * 2.3);
      if (i) stroke(px, py, x, y, 0.018 * size);
      px = x;
      py = y;
    }
    // Two places where it has started to run
    for (const [u, y, len, r] of [[-8.2 * s, cy - s * 6.4, 0.1, 0.0085 * size], [0.4 * s, cy - s * 17.4, 0.17, 0.0125 * size]]) {
      wipeFog.put(cx + u, y, cx + u + 0.002, y - len, r, 0, 0.94, 0.6);
      drink(cx + u, y - len * 0.5, 0.012);
      birth(cx + u + 0.002, y - len, r * 1.05);
    }
  }

  const black = new THREE.Color(0);
  function fill() {
    // Start in the middle of a wet night, not at the first drop
    const t = glass!;
    renderer.setRenderTarget(t.fog);
    misted = steam();
    renderer.setClearColor(new THREE.Color().setScalar(misted), 1);
    renderer.clear();
    renderer.setClearColor(black, 0);
    drops.length = 0;
    cells.forEach((c) => (c.length = 0));
    const wet = 0.25 + state.rain;
    for (let i = 0; i < 190 * wet; i++) birth(rand() * aspect, rand(), bead());
    for (let i = 0; i < 26 * wet; i++) birth(rand() * aspect, 0.2 + rand() * 1.3, 0.019 + rand() * 0.011);
    for (let i = 0; i < 1500 * wet; i++) land(rand() * aspect, rand(), speck() * (0.6 + 0.4 * rand()));
    for (let i = 0; i < 150; i++) {
      weather(1 / 20, i / 20 - 8);
      if (i % 2) drawWater(1 / 10);
    }
    if (!flooded) keepsake();
  }

  // ---- The flood ----------------------------------------------------------

  let flooded = twist;
  let tide = twist ? 1 : 0;
  const swell = new Float32Array(COLUMNS);
  const surge = new Float32Array(COLUMNS);
  const EYE_Y = 4.35;
  const PITCH = 0.075;
  /** How high water must stand outside to meet the window at a given height, and back. */
  const levelFor = (line: number, tan: number) => eye.y + GLASS * Math.tan(Math.atan((line * 2 - 1) * tan) - PITCH);
  const lineFor = (level: number, tan: number) => {
    const a = Math.atan2(level - eye.y, GLASS) + PITCH;
    return a < -1.4 ? -9 : 0.5 + (0.5 * Math.tan(a)) / tan;
  };

  function slosh(dt: number, t: number) {
    const dx = aspect / COLUMNS;
    const c2 = 0.34 / (dx * dx);
    // The step has to stay inside the solver's limit, 2/sqrt(4 c2), which tightens as the window narrows
    const steps = Math.max(5, Math.ceil(Math.min(dt, 1 / 30) / (dx * 1.2)));
    const h = Math.min(dt, 1 / 30) / steps;
    for (let s = 0; s < steps; s++) {
      for (let i = 0; i < COLUMNS; i++) {
        const l = swell[Math.max(0, i - 1)];
        const r = swell[Math.min(COLUMNS - 1, i + 1)];
        surge[i] += (c2 * (l + r - 2 * swell[i]) - 1.1 * swell[i] - 0.55 * surge[i]) * h;
      }
      for (let i = 0; i < COLUMNS; i++) swell[i] += surge[i] * h;
    }
    const chop = 0.55 + Math.abs(state.wind) * 1.6;
    for (let i = 0; i < COLUMNS; i++) {
      const x = i * dx;
      surface[i] = swell[i] + chop * (0.0062 * Math.sin(x * 5.1 - t * 1.25) + 0.0038 * Math.sin(x * 9.7 + t * 1.9 + 1) + 0.0017 * Math.sin(x * 23 - t * 3.1)) + state.wind * 0.03 * (x / aspect - 0.5) * 2;
    }
    surfTex.needsUpdate = true;
  }

  // ---- Frame --------------------------------------------------------------

  const focus = new Spring(state.focus, state.focus, 7, 5.2);
  const gazeX = new Spring(0, 0, 26, 9);
  const gazeY = new Spring(0, 0, 26, 9);
  const traffic = Array.from({ length: CARS }, (_, i) => ({ z: [24, 41, 66, 33, 58, 97][i], dir: i % 2 ? 1 : -1, v: 5.5 + rand() * 3 }));
  const walkers = [
    { x: 5.65, z: 17, v: -0.9, cross: false },
    { x: -5.9, z: 23, v: 1.05, cross: false },
    { x: -2.4, z: 13.4, v: 0.8, cross: true },
    { x: 6.2, z: 29, v: 0.85, cross: false },
    { x: -5.4, z: 36, v: -1.1, cross: false },
    { x: 5.4, z: 25, v: 1.15, cross: false },
  ];
  // A storm, somewhere behind the houses. Never more than two or three strokes to a second.
  const sky = { bolt: 0, wait: 11, left: 0 };
  const bait = new THREE.Vector3();
  function storm(dt: number) {
    sky.bolt *= Math.exp(-dt * 6.5);
    if (calm || (sky.wait -= dt) > 0) return;
    if (!sky.left) sky.left = 1 + Math.floor(rand() * 2.4);
    sky.bolt = Math.max(sky.bolt, 0.4 + 0.6 * rand());
    sky.wait = --sky.left ? 0.4 + 0.3 * rand() : lerp(40, 8, state.rain) * (0.6 + 0.9 * rand());
  }
  let hourMix = HOURS[1];
  let fovY = 34;

  let settling = 0;
  function resize(dt: number) {
    const s = renderer.getDrawingBufferSize(new THREE.Vector2());
    if (!T || s.x !== W || s.y !== H) {
      if (T) Object.values(T).forEach((t) => t.dispose());
      [W, H] = [s.x, s.y];
      aspect = W / H;
      T = make(W, H);
      V.uAspect.value = aspect;
      mouth.x = aspect * 0.5;
    }
    // A window of a new shape needs new rain, once it has stopped changing
    settling = Math.abs(aspect / cut - 1) > 0.004 ? settling + dt : 0;
    if (glass && settling < 0.25) return;
    if (glass) Object.values(glass).forEach((t) => t.dispose());
    glass = sheet(aspect);
    cut = aspect;
    settling = 0;
    fill();
  }

  function update(dt: number, time: number) {
    const t = calm ? time * 0.5 : time;
    V.uTime.value = t;

    // Lens
    focus.target = state.focus;
    const f = clamp(focus.step(dt));
    const dioptre = lerp(1 / GLASS, 0.04, f);
    const K = 0.0165 * state.iris;
    const paneBlur = K * Math.abs(1 / GLASS - dioptre);
    const farBlur = K * Math.abs(0.045 - dioptre);
    const tan = Math.tan((fovY * Math.PI) / 360) * lerp(1, 0.955, f);
    (V.uHalf.value as THREE.Vector2).set(tan * aspect, tan);

    // Standing at the window, leaning a little
    const mx = gazeX.step(dt);
    const my = gazeY.step(dt);
    eye.set(0.5 + mx * 0.34 + 0.02 * Math.sin(t * 0.4), EYE_Y + my * 0.1 + 0.012 * Math.sin(t * 0.55), 0);
    const yaw = -0.012 + mx * 0.012;
    vec('uFw').set(Math.sin(yaw) * Math.cos(PITCH), -Math.sin(PITCH), Math.cos(yaw) * Math.cos(PITCH));
    vec('uRt').set(Math.cos(yaw), 0, -Math.sin(yaw));
    vec('uUp').crossVectors(vec('uFw'), vec('uRt'));

    // Water in the street
    tide = clamp(tide + (flooded ? dt / 5.5 : -dt / 4));
    const low = lerp(0, EYE_Y - 0.5, smooth(0, 0.62, tide));
    const level = tide <= 0 ? 0 : lerp(low, levelFor(lerp(-0.12, 0.43, smooth(0.5, 1, tide)), tan), smooth(0.45, 0.72, tide));
    V.uH.value = level;
    V.uLine.value = tide <= 0 ? -9 : lineFor(level, tan);
    G.uWet.value = (V.uLine.value as number) > -0.1 ? 1 : 0;
    V.uSoftLine.value = Math.max(paneBlur * 0.7, 0.0011);
    if (tide > 0) slosh(dt, t);

    // Hour
    const h = HOURS[state.hour];
    const k = 1 - Math.exp(-dt * 1.7);
    const mix = (a: V3, b: V3): V3 => [lerp(a[0], b[0], k), lerp(a[1], b[1], k), lerp(a[2], b[2], k)];
    hourMix = { low: mix(hourMix.low, h.low), high: mix(hourMix.high, h.high), air: mix(hourMix.air, h.air), mist: mix(hourMix.mist, h.mist), thick: lerp(hourMix.thick, h.thick, k), signs: lerp(hourMix.signs, h.signs, k), rooms: lerp(hourMix.rooms, h.rooms, k), bulbs: lerp(hourMix.bulbs, h.bulbs, k) };
    storm(dt);
    const flash = (v: unknown, c: V3, r: number, g: number, b: number) => (v as THREE.Vector3).set(c[0] + r * sky.bolt, c[1] + g * sky.bolt, c[2] + b * sky.bolt);
    flash(S.uSkyA.value, hourMix.low, 0.55, 0.68, 1.1);
    flash(S.uSkyB.value, hourMix.high, 0.3, 0.4, 0.8);
    flash(S.uMistCol.value, hourMix.mist, 0.06, 0.08, 0.15);
    flash(lightPass.uniforms.uAmb.value, hourMix.air, 0.3, 0.38, 0.62);
    S.uMist.value = hourMix.thick * (0.6 + state.rain * 0.9);
    S.uRain.value = state.rain;
    S.uGale.value = Math.abs(state.wind);
    S.uOnS.value = hourMix.signs;
    S.uOnW.value = hourMix.rooms;
    for (let g = 0; g < 9; g++) on[g] = hourMix.signs;
    on[Group.Window] = hourMix.rooms;
    on[Group.Bulb] = Math.min(hourMix.signs, hourMix.bulbs * 1.1);
    on[Group.City] = 0.35 + hourMix.rooms * 0.6;
    gain[Group.Halo] = 0.22 + hourMix.thick * 26 + state.rain * 0.22;
    street.lights.forEach((l, i) => {
      const lit = smooth(l.col.w - 0.015, l.col.w + 0.015, l.at.y < 2 ? hourMix.rooms : hourMix.signs);
      lightCol[i].set(l.col.x * lit, l.col.y * lit, l.col.z * lit, 0);
    });

    // Traffic and people go home when the water comes
    const dryRoad = 1 - smooth(0.02, 0.25, tide);
    traffic.forEach((c, i) => {
      c.z -= c.dir * c.v * dt * dryRoad;
      if (c.z < 5) c.z = 150;
      if (c.z > 150) c.z = 5;
      const shown = i < Math.round(state.traffic * CARS) ? 1 : 0;
      cars[i].set(c.dir > 0 ? -2.15 : 2.15, c.z, c.dir, shown * smooth(150, 130, c.z) * smooth(4, 7, c.z));
    });
    walkers.forEach((m, i) => {
      if (m.cross) {
        m.x += m.v * dt;
        if (m.x > 6.4) m.v = -Math.abs(m.v);
        if (m.x < -6.4) m.v = Math.abs(m.v);
      } else {
        m.z += m.v * dt;
        if (m.z > 44) m.v = -Math.abs(m.v);
        if (m.z < 11.5) m.v = Math.abs(m.v);
      }
      men[i].set(dryRoad > 0.02 ? m.x : 99, m.z, m.v, i * 0.37);
    });
    if (tide > 0.2) {
      if (finger.down && finger.y < (V.uLine.value as number) - 0.02) {
        // What the finger points at, a few strides out. Things in water look nearer than they are.
        const half = V.uHalf.value as THREE.Vector2;
        const z = 4.6;
        bait.copy(eye).addScaledVector(vec('uFw'), z).addScaledVector(vec('uRt'), (((finger.x / aspect) * 2 - 1) * half.x * z) / 1.27).addScaledVector(vec('uUp'), ((finger.y * 2 - 1) * half.y * z) / 1.27);
        school.call(bait);
      }
      school.step(Math.min(dt, 1 / 30), t, level);
      school.put(way, fishBody, fishLook);
    } else school.awake = false;

    resize(dt);
    const q = T!;
    weather(dt, t);
    drawWater(dt);

    // ---- Render: light, wide view, reflections, street, glass

    renderer.setClearColor(black, 0);
    lightPass.render(renderer, lightRT);
    const points = (target: THREE.WebGLRenderTarget, rows: number, o: { fish?: boolean; mirror?: boolean; blur?: boolean; stretch?: number; area?: number; clear?: boolean }) => {
      P.uFish.value = o.fish ? 1 : 0;
      P.uMirror.value = o.mirror ? 1 : 0;
      P.uStretch.value = o.stretch ?? 0;
      P.uK.value = o.blur ? K : 0;
      P.uD.value = dioptre;
      P.uArea.value = o.area ?? 1;
      P.uPxl.value = 1 / rows;
      renderer.setRenderTarget(target);
      if (o.clear) renderer.clear();
      renderer.render(pointScene, noCamera);
    };
    const pxl = V.uPxl;

    // The wide view: what every drop has in it
    const real = V.uAspect.value;
    V.uAspect.value = 1;
    S.uFish.value = 1;
    pxl.value = 1 / 1024;
    S.uMir.value = q.softA.texture;
    S.uPano.value = q.softA.texture;
    streetPass.render(renderer, pano);
    points(pano, 1024, { fish: true });
    points(pano, 1024, { fish: true, mirror: true, stretch: 0.02 });
    S.uFish.value = 0;
    V.uAspect.value = real;

    const blurry = farBlur * H > 5;
    const sharp = smooth(0.0052, 0.0018, farBlur);
    const mir = blurry ? q.mirB : q.mirS;
    points(mir, mir.height, { mirror: true, blur: true, clear: true, stretch: 0.004 });
    S.uMir.value = mir.texture;
    S.uPano.value = pano.texture;
    S.uEmit.value = sharp;
    const view = blurry ? q.half : q.full;
    if (blurry) {
      pxl.value = 1 / q.dim.height;
      streetPass.render(renderer, q.dim);
      const blur = (a: THREE.WebGLRenderTarget, b: THREE.WebGLRenderTarget, r: number) => {
        blurPass.uniforms.tA.value = a.texture;
        (blurPass.uniforms.uDir.value as THREE.Vector2).set(r / aspect, 0);
        blurPass.render(renderer, b);
        blurPass.uniforms.tA.value = b.texture;
        (blurPass.uniforms.uDir.value as THREE.Vector2).set(0, r);
        blurPass.render(renderer, a);
      };
      blur(q.dim, q.dimB, farBlur * 0.16);
      copyPass.uniforms.tA.value = q.dim.texture;
      copyPass.render(renderer, view);
    } else {
      pxl.value = 1 / H;
      streetPass.render(renderer, view);
    }
    points(view, view.height, { blur: true, area: 1 - sharp });

    // Two soft copies, for whatever the condensation scatters
    const shrink = (a: THREE.WebGLRenderTarget, b: THREE.WebGLRenderTarget, c: THREE.WebGLRenderTarget, r: number) => {
      downPass.uniforms.tA.value = a.texture;
      (downPass.uniforms.uDir.value as THREE.Vector2).set(1 / b.width, 1 / b.height);
      downPass.render(renderer, b);
      blurPass.uniforms.tA.value = b.texture;
      (blurPass.uniforms.uDir.value as THREE.Vector2).set(r / aspect, 0);
      blurPass.render(renderer, c);
      blurPass.uniforms.tA.value = c.texture;
      (blurPass.uniforms.uDir.value as THREE.Vector2).set(0, r);
      blurPass.render(renderer, b);
    };
    shrink(view, q.softA, q.softB, 0.0062);
    shrink(q.softA, q.wideA, q.wideB, 0.026);

    if (tide > 0.3 && (V.uLine.value as number) > -0.05) {
      renderer.setRenderTarget(q.fish);
      renderer.clear();
      pxl.value = 1 / q.fish.height;
      renderer.render(fishScene, noCamera);
      const b = K * Math.abs(1 / 8.5 - dioptre);
      if (b * q.fish.height > 0.9) {
        discPass.uniforms.tA.value = q.fish.texture;
        discPass.uniforms.uR.value = b;
        discPass.uniforms.uRows.value = 1;
        discPass.render(renderer, q.fishB);
        C.tFish.value = q.fishB.texture;
      } else C.tFish.value = q.fish.texture;
      C.uFishOn.value = 1;
    } else C.uFishOn.value = 0;

    G.uWater.value = glass!.water.texture;
    G.uFogMap.value = glass!.fog.texture;
    G.uSoft.value = C.uSoft.value = q.softA.texture;
    G.uWide.value = C.uWide.value = q.wideA.texture;
    G.uRows.value = 900;
    if (paneBlur * H > 1.4) {
      pxl.value = 1 / q.paneH.height;
      panePass.render(renderer, q.paneH);
      discPass.uniforms.tA.value = q.paneH.texture;
      discPass.uniforms.uR.value = paneBlur;
      discPass.uniforms.uRows.value = q.paneH.height;
      discPass.render(renderer, q.paneB);
      C.tPane.value = q.paneB.texture;
    } else {
      pxl.value = 1 / H;
      panePass.render(renderer, q.pane);
      C.tPane.value = q.pane.texture;
    }
    pxl.value = 1 / H;
    C.tView.value = view.texture;
    C.uSharp.value = smooth(0.012, 0.002, farBlur);
    C.uWind.value = state.wind;
    renderer.setRenderTarget(null);
    look.exposure = state.exposure * 1.05;
  }

  // ---- Hands --------------------------------------------------------------

  function pointer(p: PointerInfo) {
    const x = (p.ndc.x * 0.5 + 0.5) * aspect;
    const y = p.ndc.y * 0.5 + 0.5;
    gazeX.target = p.ndc.x;
    gazeY.target = p.ndc.y;
    const line = V.uLine.value as number;
    canvas.dataset.cursor = 'touch';
    if (p.type === 'down') {
      Object.assign(finger, { x, y, down: true, carry: 0, since: 0 });
      mouth.x = x;
      mouth.y = y;
      wipeFog.put(x, y, x, y, 0.029, 0, 0.9, 0.6);
      finger.carry += drink(x, y, 0.022);
      // A knock shakes loose whatever was about to go
      for (const d of drops) if (Math.hypot(d.x - x, d.y - y) < 0.2 && d.r > 0.011) d.vy -= 0.06 + 0.1 * rand();
    }
    if (finger.down) finger_(x, y, p.type === 'up');
    if (p.type === 'up') finger.down = false;
    if (line > -0.05 && p.type === 'move') {
      const near = Math.exp(-(((y - line) / 0.16) ** 2)) * (finger.down ? 1 : 0.35);
      const s = 1 / Math.max(p.dt, 0.008) / canvas.clientHeight;
      for (let i = 0; i < COLUMNS; i++) {
        const u = ((i / COLUMNS) * aspect - x) / 0.07;
        surge[i] = clamp(surge[i] + near * Math.exp(-u * u) * (clamp(-p.dy * s, -3, 3) * 0.09 + clamp(p.dx * s, -4, 4) * u * 0.09), -0.9, 0.9);
      }
    }
    return p.type === 'down' || finger.down;
  }

  const clock = (i: number) => ['18:52', '23:47', '04:10'][i];
  return {
    scene,
    camera,
    bleed: true,
    look,
    modes: [{ label: 'Hour', options: ['Dusk', 'Midnight', '4 am'], get: () => state.hour, set: (i) => (state.hour = i) }],
    controls: [
      { kind: 'wheel', label: 'Focus', ends: ['Glass', 'Street'], min: 0, max: 1, get: () => state.focus, set: (v) => (state.focus = v), read: (v) => (v > 0.985 ? '∞' : `${(1 / lerp(1 / GLASS, 0.04, v)).toFixed(v > 0.8 ? 1 : 2)} m`) },
      {
        kind: 'pad',
        label: 'Weather',
        x: { min: -1, max: 1, get: () => state.wind, set: (v) => (state.wind = v) },
        y: { min: 0, max: 1, get: () => state.rain, set: (v) => (state.rain = v) },
      },
      { kind: 'knob', label: 'Fog', min: 0, max: 0.9, get: () => state.fog, set: (v) => (state.fog = v) },
      { kind: 'knob', label: 'Iris', min: 0.25, max: 1.6, get: () => state.iris, set: (v) => (state.iris = v), read: (v) => `f/${(1.4 / v).toFixed(1)}` },
      { kind: 'hold', label: 'Breathe', set: (held) => (breath = held ? Math.max(breath, 0.01) : 0) },
    ],
    twist: {
      get: () => flooded,
      set: (v) => {
        flooded = v;
        // The lens follows the event
        state.focus = v ? 1 : 0;
      },
    },
    params: [
      { key: 'clock', get: () => clock(state.hour) },
      { key: 'focus', get: () => state.focus, set: (v) => (state.focus = v), min: 0, max: 1 },
      { key: 'rain', get: () => state.rain, set: (v) => (state.rain = v), min: 0, max: 1 },
      { key: 'wind', get: () => state.wind, set: (v) => (state.wind = v), min: -1, max: 1 },
      { key: 'lightning', get: () => sky.bolt, set: (v) => (sky.bolt = v), min: 0, max: 1 },
      { key: 'traffic', get: () => state.traffic, set: (v) => (state.traffic = v), min: 0, max: 1 },
      { key: 'exposure', get: () => state.exposure, set: (v) => (state.exposure = v), min: 0.4, max: 2.4 },
      { key: 'drops', get: () => beads, digits: 0 },
      { key: 'lights', get: () => street.count, digits: 0 },
      { key: 'floodM', get: () => V.uH.value as number },
    ],
    update,
    pointer,
    scroll: (_p, d) => {
      state.focus = clamp(state.focus + d * 0.0012);
      return true;
    },
    orbit: () => {},
    // Spreading two fingers reaches for whatever is further off
    zoom: (d) => (state.focus = clamp(state.focus - d * 0.0016)),
    resize: (a) => {
      camera.aspect = a;
      // Tall windows get a wider lens, so the street still fits
      fovY = a < 1 ? 2 * (180 / Math.PI) * Math.atan(Math.max(0.3057, 0.27 / a)) : 34;
      camera.fov = fovY;
      camera.updateProjectionMatrix();
    },
    dispose: () => {
      delete canvas.dataset.cursor;
      bag.dispose();
    },
  };
}
