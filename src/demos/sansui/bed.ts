import * as THREE from 'three';
import { NOISE } from '../../core/glsl';
import { Pass, clamp, type Bag, type Uniforms } from '../../core/gpu';

/*
 * The gravel, kept as a map of how high it lies. Raking, ploughing and combing are small
 * passes over the part of the map they touch, and then anything left steeper than gravel
 * will stand slides until it isn't.
 */

/** Metres, centred on the origin. */
export const BED = new THREE.Vector2(8.96, 6.72);
/** From one tine to the next. */
export const TINE = 0.105;
export const STONES = 5;
export const PATTERNS = ['Lines', 'Rings', 'Waves', 'Whirl'];
const W = 2048;
const H = 1536;

/** Texels, for reading the map without blending. */
export const GRID = `vec2(${W}.,${H}.)`;

/** Where the stones stand, how far it is to the nearest, and what a tine leaves behind it. */
export const GROUND = /* glsl */ `
const float L=${TINE}; const vec2 BED=vec2(${BED.x.toFixed(2)},${BED.y.toFixed(2)});
uniform vec4 uStone[${STONES}]; // x, z, radius, turn
uniform vec4 uLump[${STONES}]; // how its outline departs from a circle
uniform vec4 uIsle[${STONES}]; // the moss it stands in: offset, radius, and a number to wobble by
// How far outside one stone, and the moss that goes with it
float rim(vec2 d,vec4 s,vec4 l,vec4 m,float moss){ float a=atan(d.y,d.x)+s.w,e=length(d)-s.z*(1.+l.x*cos(2.*a+l.y)+l.z*cos(3.*a+l.w)); if(moss<=0.) return e; d-=m.xy; a=atan(d.y,d.x); float f=length(d)-m.z*(1.+.09*cos(2.*a+m.w)+.06*cos(3.*a+m.w*1.7)+.035*cos(5.*a+m.w*2.9)),h=max(.10-abs(e-f),0.)/.10; return min(e,f)-h*h*.025; }
float shore(vec2 p,float moss){ float d=9.; for(int i=0;i<${STONES};i++){ float e=rim(p-uStone[i].xy,uStone[i],uLump[i],uIsle[i],moss),h=max(.34-abs(d-e),0.)/.34; d=min(d,e)-h*h*.085; } return d; }
// Valley under the tine, crest halfway to the next. A little sharper than a sine: gravel is not water.
float groove(float u){ float x=abs(fract(u/L)-.5)*2.; return .0165*(2.*mix(x,x*x*(3.-2.*x),.62)-1.); }
// The same, going round: the first valley is hard against whatever it goes round
float ripple(float d){ return groove(max(d,0.)+.5*L); }
`;

const HEAD = /* glsl */ `
precision highp float; precision highp sampler2D; out vec4 o; uniform sampler2D uH; ${NOISE}${GROUND}
vec2 here(){ return (gl_FragCoord.xy/vec2(${W}.,${H}.)-.5)*BED; }
vec4 was(){ return texelFetch(uH,ivec2(gl_FragCoord.xy),0); }
float hand(vec2 p){ return .90+.22*vnoise(p*5.3); }
float crumb(){ return (hash12(gl_FragCoord.xy)-.5)*.0016; }
`;

interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  ttl: number;
}

export interface Pose {
  x: number;
  z: number;
  /** The way the head is being drawn, as an angle. */
  a: number;
}

/** No part of a stone or its moss is further from its middle than this. */
const reach = (s: THREE.Vector4, m: THREE.Vector4) => Math.max(s.z * 1.4, Math.hypot(m.x, m.y) + m.z * 1.2);

export class Bed {
  readonly uniforms: Uniforms;
  private readonly a: THREE.WebGLRenderTarget;
  private readonly b: THREE.WebGLRenderTarget;
  private readonly rakePass: Pass;
  private readonly ploughPass: Pass;
  private readonly combPass: Pass;
  private readonly slidePass: Pass;
  private readonly levelPass: Pass;
  private readonly copyPass: Pass;
  private live: Rect[] = [];
  private jobs: (() => void)[] = [];
  private front = 2; // how far across the bed the comb has got, 0 to 1
  private rings: { i: number; r: number }[] = [];
  level = false;
  pattern = 0;

  constructor(private renderer: THREE.WebGLRenderer, bag: Bag, stones: Uniforms) {
    const target = () =>
      bag.add(new THREE.WebGLRenderTarget(W, H, { type: THREE.HalfFloatType, format: THREE.RGBAFormat, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter }));
    this.a = target();
    this.b = target();
    this.uniforms = { uH: { value: this.a.texture }, ...stones };
    const pass = (body: string, extra: Uniforms = {}) => bag.add(new Pass(HEAD + body, { ...this.uniforms, ...extra }));

    // Everything the head passed over between one frame and the next, each point touched exactly once
    this.rakePass = pass(/* glsl */ `uniform vec4 uA,uB; uniform float uTines;
      void main(){ vec2 p=here(); vec4 c=was(); vec2 ra=p-uA.xy,rb=p-uB.xy; float va=dot(ra,uA.zw),vb=dot(rb,uB.zw),wide=.5*uTines*L; float ua=dot(ra,vec2(-uA.w,uA.z)),ub=dot(rb,vec2(-uB.w,uB.z));
        if(va>0.&&vb<=0.){ float u=mix(ua,ub,va/(va-vb)),w=smoothstep(wide+L*.45,wide-L*.05,abs(u)); if(w>0.){ float odd=mod(uTines,2.)*.5*L;
            float h=groove(u+odd+.004*(vnoise(p*7.)-.5))*hand(p)+.010*exp(-sq((abs(u)-wide-L*.12)/(L*.2)))+crumb(); c.r=mix(c.r,h+.12*c.r,w); if(w>.5) c.g=mod(c.g+1.,61.); } }
        else if(vb>0.&&vb<.09){ float w=smoothstep(wide+L*.2,wide-L*.2,abs(ub))*exp(-sq(vb/.040)); c.r=mix(c.r,.013+.012*vnoise(p*31.),w*.5); }
        o=c; }`, { uA: { value: new THREE.Vector4() }, uB: { value: new THREE.Vector4() }, uTines: { value: 7 } });

    // A stone being dragged throws up a bank ahead of it and leaves a trough
    this.ploughPass = pass(/* glsl */ `uniform vec4 uS,uSL,uSI; uniform vec2 uV;
      void main(){ vec2 p=here(); vec4 c=was(); vec2 d=p-uS.xy; float r=length(d),e=rim(d,uS,uSL,uSI,1.);
        float way=dot(d/max(r,1e-4),normalize(uV+1e-6)),go=min(length(uV)*60.,1.); float n=vnoise(p*23.);
        float in_=smoothstep(.02,-.03,e); if(in_>0.){ c.r=mix(c.r,-.016+.010*n+crumb()*2.,in_*go); if(in_*go>.5) c.g=mod(c.g+1.,61.); }
        float bank=(.020+.034*max(way,0.))*(.7+.6*n)*exp(-sq((e-.045)/.045))*smoothstep(-.45,.25,way)*go;
        // Only where there is a bank to speak of. The furrows further out lie lower than none at all, and are not to be filled in.
        float on=smoothstep(.0015,.009,bank); if(on>0.&&bank>c.r){ c.r=mix(c.r,bank,.45*on); if(on>.5) c.g=mod(c.g+1.,61.); }
        o=c; }`, { uS: { value: new THREE.Vector4() }, uSL: { value: new THREE.Vector4() }, uSI: { value: new THREE.Vector4() }, uV: { value: new THREE.Vector2() } });

    // The four ways of combing it, and the rings that go round whatever is standing there
    this.combPass = pass(/* glsl */ `uniform vec4 uSweep; uniform int uKind; uniform vec4 uRing; // sweep: from, to, slant. ring: x, z, from, to
      float scale_(vec2 p){ const float R=10.*L; float y=-p.y/(R*.5); float r0=floor(y)-1.; for(int k=0;k<3;k++){ float r=r0+float(k); float x=p.x/(2.*R)-.5*mod(r,2.); vec2 c=vec2((floor(x+.5)+.5*mod(r,2.))*2.*R,-r*R*.5); float d=length(p-c); if(d<R) return d; } return 0.; }
      void main(){ vec2 p=here(); vec4 c=was(); float d=shore(p,1.); const float Z=4.*L; float h,on;
        if(uRing.w>0.){ if(d<uRing.z||d>=min(uRing.w,Z)){ o=c; return; } h=ripple(d)*hand(p); on=smoothstep(Z,Z-.02,d); }
        else { float s=gl_FragCoord.x/${W}.+uSweep.z*(vnoise(p*3.)-.5)+uSweep.z*.6*p.y/BED.y; if(s<uSweep.x||s>=uSweep.y){ o=c; return; } on=1.; float u;
          if(d<Z) u=max(d,0.)+.5*L; else if(uKind==0) u=p.x+.014*sin(p.y*1.7+1.)+.005*sin(p.y*5.1); else if(uKind==1) u=d+.5*L; else if(uKind==2) u=scale_(p); else { vec2 q=p-vec2(.75,.95); u=length(q)+atan(q.y,q.x)/6.2831853*L*7.; }
          h=groove(u)*hand(p); }
        o=vec4(mix(c.r,h+crumb(),on),mod(c.g+step(.5,on),61.),c.ba); }`, { uSweep: { value: new THREE.Vector4() }, uKind: { value: 0 }, uRing: { value: new THREE.Vector4() } });

    this.slidePass = pass(/* glsl */ `void main(){ ivec2 i=ivec2(gl_FragCoord.xy); vec4 c=was(); const float S=.74*BED.x/${W}.; float s=0.; const ivec2 n[4]=ivec2[4](ivec2(1,0),ivec2(-1,0),ivec2(0,1),ivec2(0,-1));
        for(int k=0;k<4;k++){ float d=texelFetch(uH,clamp(i+n[k],ivec2(0),ivec2(${W - 1},${H - 1})),0).r-c.r; s+=sign(d)*max(abs(d)-S,0.); } c.r+=s*.22; o=c; }`);
    this.levelPass = pass(/* glsl */ `uniform float uK; void main(){ vec4 c=was(); ivec2 i=ivec2(gl_FragCoord.xy); const int R=5; ivec2 hi=ivec2(${W - 1},${H - 1}); float m=(texelFetch(uH,clamp(i+ivec2(R,0),ivec2(0),hi),0).r+texelFetch(uH,clamp(i-ivec2(R,0),ivec2(0),hi),0).r+texelFetch(uH,clamp(i+ivec2(0,R),ivec2(0),hi),0).r+texelFetch(uH,clamp(i-ivec2(0,R),ivec2(0),hi),0).r)*.25;
        c.r=mix(c.r,m*.6+crumb()*1.4,uK); c.g=mod(c.g+step(hash12(floor(gl_FragCoord.xy/14.)+c.g),uK*.7),61.); o=c; }`, { uK: { value: 0 } });
    this.copyPass = bag.add(new Pass('precision highp float; precision highp sampler2D; out vec4 o; uniform sampler2D uB_; void main(){ o=texelFetch(uB_,ivec2(gl_FragCoord.xy),0); }', { uB_: { value: this.b.texture } }));
    // One texel each, so that the first stroke of the rake doesn't have to wait for its shader
    for (const p of [this.rakePass, this.ploughPass, this.combPass, this.slidePass, this.levelPass]) this.on(p, { x0: 0, y0: 0, x1: 1, y1: 1, ttl: 0 });
  }

  /** Draw one pass over a patch of the bed, given in metres. */
  private over(pass: Pass, x0: number, z0: number, x1: number, z1: number, ttl = 14) {
    const px = (v: number, size: number, n: number) => clamp(Math.round((v / size + 0.5) * n), 0, n);
    this.on(pass, { x0: px(x0, BED.x, W), y0: px(z0, BED.y, H), x1: px(x1, BED.x, W), y1: px(z1, BED.y, H), ttl });
  }

  private on(pass: Pass, r: Rect) {
    const w = r.x1 - r.x0;
    const h = r.y1 - r.y0;
    if (w <= 0 || h <= 0) return;
    for (const [p, t] of [[pass, this.b], [this.copyPass, this.a]] as const) {
      t.scissor.set(r.x0, r.y0, w, h);
      t.scissorTest = true;
      p.render(this.renderer, t);
      t.scissorTest = false;
    }
    if (r.ttl > 0) this.live.push(r);
  }

  rake(from: Pose, to: Pose, tines: number) {
    this.jobs.push(() => {
      const u = this.rakePass.uniforms;
      const far = Math.hypot(to.x - from.x, to.z - from.z);
      const turn = to.a - from.a;
      const n = Math.max(1, Math.ceil(Math.max(far / 0.03, Math.abs(turn) / 0.12)));
      const reach = (tines * TINE) / 2 + 0.12;
      u.uTines.value = tines;
      for (let k = 0; k < n; k++) {
        const at = (t: number) => {
          const a = from.a + turn * t;
          return [from.x + (to.x - from.x) * t, from.z + (to.z - from.z) * t, Math.cos(a), Math.sin(a)] as const;
        };
        const A = at(k / n);
        const B = at((k + 1) / n);
        (u.uA.value as THREE.Vector4).set(...A);
        (u.uB.value as THREE.Vector4).set(...B);
        this.over(this.rakePass, Math.min(A[0], B[0]) - reach, Math.min(A[1], B[1]) - reach, Math.max(A[0], B[0]) + reach, Math.max(A[1], B[1]) + reach);
      }
    });
  }

  plough(stone: THREE.Vector4, lump: THREE.Vector4, isle: THREE.Vector4, dx: number, dz: number) {
    const s = stone.clone();
    this.jobs.push(() => {
      const u = this.ploughPass.uniforms;
      const n = Math.max(1, Math.ceil(Math.hypot(dx, dz) / 0.03));
      const r = reach(s, isle) + 0.16;
      (u.uSL.value as THREE.Vector4).copy(lump);
      (u.uSI.value as THREE.Vector4).copy(isle);
      (u.uV.value as THREE.Vector2).set(dx, dz);
      for (let k = 1; k <= n; k++) {
        const x = s.x - dx * (1 - k / n);
        const z = s.y - dz * (1 - k / n);
        (u.uS.value as THREE.Vector4).set(x, z, s.z, s.w);
        this.over(this.ploughPass, x - r, z - r, x + r, z + r);
      }
    });
  }

  /** Somebody walks round the stone with a rake. */
  ring(i: number) {
    this.rings = this.rings.filter((r) => r.i !== i);
    this.rings.push({ i, r: -0.06 });
  }

  /** Comb the whole bed, sweeping across it, or all at once. */
  comb(pattern = this.pattern, now = false) {
    this.pattern = pattern;
    this.rings = [];
    if (!now) this.front = -0.12;
    else this.jobs.push(() => this.sweep(-1, 3));
  }

  /** 0 to 1 while a sweep is crossing, otherwise -1. */
  get sweeping() {
    return this.front < 1.12 ? this.front : -1;
  }

  private sweep(from: number, to: number) {
    const u = this.combPass.uniforms;
    (u.uSweep.value as THREE.Vector4).set(from, to, to > 2 ? 0 : 0.12, 0);
    (u.uRing.value as THREE.Vector4).set(0, 0, 0, 0);
    u.uKind.value = this.pattern;
    this.on(this.combPass, { x0: Math.round(clamp(from - 0.2) * W), y0: 0, x1: Math.round(clamp(to + 0.2) * W), y1: H, ttl: 10 });
  }

  step(dt: number) {
    this.jobs.splice(0).forEach((f) => f());
    if (this.front < 1.12) {
      const next = this.front + dt / 1.7;
      this.sweep(this.front, next);
      this.front = next;
    }
    for (const g of this.rings) {
      const next = g.r + dt * 0.42;
      const u = this.combPass.uniforms;
      const s = (this.uniforms.uStone.value as THREE.Vector4[])[g.i];
      (u.uRing.value as THREE.Vector4).set(s.x, s.y, g.r, next);
      const m = reach(s, (this.uniforms.uIsle.value as THREE.Vector4[])[g.i]) + TINE * 4 + 0.1;
      this.over(this.combPass, s.x - m, s.y - m, s.x + m, s.y + m, 6);
      g.r = next;
    }
    this.rings = this.rings.filter((g) => g.r < TINE * 4 + 0.05);
    if (this.level) {
      this.levelPass.uniforms.uK.value = 1 - Math.exp(-dt * 5);
      this.on(this.levelPass, { x0: 0, y0: 0, x1: W, y1: H, ttl: 0 });
    }
    // Let it slide, but only where something has just happened
    if (this.live.length) {
      const all = this.live.reduce((a, r) => ({ x0: Math.min(a.x0, r.x0), y0: Math.min(a.y0, r.y0), x1: Math.max(a.x1, r.x1), y1: Math.max(a.y1, r.y1), ttl: 0 }));
      this.live = this.live.map((r) => ({ ...r, ttl: r.ttl - 1 })).filter((r) => r.ttl > 0);
      for (let i = 0; i < 3; i++) this.on(this.slidePass, { ...all, ttl: 0 });
    }
    this.renderer.setRenderTarget(null);
  }
}
