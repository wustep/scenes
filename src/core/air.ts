import * as THREE from 'three';
import { NOISE } from './glsl';
import { Pass, type Uniforms } from './gpu';

/*
 * A layer of air, seen from above.
 *
 * The velocity is a small incompressible fluid. What it carries is not smoke but the
 * place each bit of smoke came from, so a scene can draw smoke as finely as it likes
 * and still have it stretch and curl wherever somebody waves a hand.
 */

const HEAD = /* glsl */ `precision highp float; in vec2 vUv; out vec4 o; uniform vec2 uArea; uniform float uDt,uCell;`;
const PUSHES = 8;
const SOLVE = 12;

export class Air {
  /** x: how thick the smoke is, 1 at rest. yz: add this to a position to find where that air came from. */
  readonly uniforms: Uniforms = { uAir: { value: null } };
  private readonly v: THREE.WebGLRenderTarget[];
  private readonly p: THREE.WebGLRenderTarget[];
  private readonly d: THREE.WebGLRenderTarget[];
  private readonly spare: THREE.WebGLRenderTarget;
  private readonly U: Uniforms;
  private readonly passes: Record<'curl' | 'move' | 'gather' | 'solve' | 'settle' | 'carry', Pass>;
  private pushes = 0;

  /** Covers -area to +area, `w` cells across. */
  constructor(private renderer: THREE.WebGLRenderer, area: [number, number], w = 272) {
    const h = Math.round((w * area[1]) / area[0]);
    const make = (k: number) => new THREE.WebGLRenderTarget(w * k, h * k, { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
    this.v = [make(1), make(1)];
    this.p = [make(1), make(1)];
    this.d = [make(2), make(2)];
    this.spare = make(1);
    this.U = {
      uArea: { value: new THREE.Vector2(...area) },
      uCell: { value: (2 * area[0]) / w },
      uDt: { value: 0 },
      uTime: { value: 0 },
      uV: { value: null },
      uP: { value: null },
      uC: { value: null },
      uD: { value: null },
      uN: { value: 0 },
      uPush: { value: Array.from({ length: PUSHES }, () => new THREE.Vector4()) },
      uHow: { value: Array.from({ length: PUSHES }, () => new THREE.Vector2()) },
    };
    const pass = (body: string) => new Pass(HEAD + body, this.U);
    const AROUND = (t: string, c: string) => `vec2 e=1./vec2(textureSize(${t},0)); float l=texture(${t},vUv-vec2(e.x,0.)).${c},r=texture(${t},vUv+vec2(e.x,0.)).${c},b=texture(${t},vUv-vec2(0.,e.y)).${c},t=texture(${t},vUv+vec2(0.,e.y)).${c};`;
    const HANDS = `uniform int uN; uniform vec4 uPush[${PUSHES}]; uniform vec2 uHow[${PUSHES}];`;
    this.passes = {
      curl: pass(`uniform sampler2D uV; void main(){ vec2 e=1./vec2(textureSize(uV,0)); o=vec4((texture(uV,vUv+vec2(e.x,0.)).y-texture(uV,vUv-vec2(e.x,0.)).y-texture(uV,vUv+vec2(0.,e.y)).x+texture(uV,vUv-vec2(0.,e.y)).x)*.5/uCell); }`),
      // Carried along by itself, kept curling, pushed about, and never quite still
      move: pass(`${NOISE} ${HANDS} uniform sampler2D uV,uC; uniform float uTime;
        void main(){ vec2 p=(vUv-.5)*2.*uArea; vec2 v=texture(uV,vUv-texture(uV,vUv).xy*uDt/(2.*uArea)).xy*exp(-uDt*.42);
          ${AROUND('uC', 'x')} vec2 g=vec2(abs(r)-abs(l),abs(t)-abs(b)); v+=uDt*uCell*5.5*texture(uC,vUv).x*vec2(g.y,-g.x)/(length(g)+1e-3);
          vec3 q=vec3(p*.55,uTime*.05); float n0=vnoise(q),n1=vnoise(q+vec3(.08,0.,0.)),n2=vnoise(q+vec3(0.,.08,0.)); v+=uDt*.5*vec2(n2-n0,n0-n1);
          for(int i=0;i<uN;i++){ vec2 d=p-uPush[i].xy; v=mix(v,uPush[i].zw,.75*exp(-dot(d,d)/(uHow[i].x*uHow[i].x))); }
          vec2 w=smoothstep(vec2(0.),vec2(.05),.5-abs(vUv-.5)); o=vec4(clamp(v,-9.,9.)*w.x*w.y,0.,1.); }`),
      gather: pass(`uniform sampler2D uV; void main(){ vec2 e=1./vec2(textureSize(uV,0)); o=vec4((texture(uV,vUv+vec2(e.x,0.)).x-texture(uV,vUv-vec2(e.x,0.)).x+texture(uV,vUv+vec2(0.,e.y)).y-texture(uV,vUv-vec2(0.,e.y)).y)*.5/uCell); }`),
      solve: pass(`uniform sampler2D uP,uC; void main(){ ${AROUND('uP', 'x')} o=vec4((l+r+b+t-texture(uC,vUv).x*uCell*uCell)*.25); }`),
      settle: pass(`uniform sampler2D uP,uV; void main(){ ${AROUND('uP', 'x')} o=vec4(texture(uV,vUv).xy-.5*vec2(r-l,t-b)/uCell,0.,1.); }`),
      carry: pass(`${HANDS} uniform sampler2D uV,uD; void main(){ vec2 p=(vUv-.5)*2.*uArea,v=texture(uV,vUv).xy; vec4 d=texture(uD,vUv-v*uDt/(2.*uArea));
          d.x+=(1.-d.x)*(1.-exp(-uDt*.30)); d.yz=(d.yz-v*uDt)*exp(-uDt*.16);
          for(int i=0;i<uN;i++){ vec2 q=p-uPush[i].xy; d.x+=uDt*uHow[i].y*exp(-dot(q,q)/(uHow[i].x*uHow[i].x)); } o=vec4(min(d.x,3.2),d.yz,1.); }`),
    };
    const still = new Pass(`${HEAD} void main(){ o=vec4(1.,0.,0.,1.); }`, this.U);
    this.d.forEach((t) => still.render(renderer, t));
    still.dispose();
    const none = new Pass(`${HEAD} void main(){ o=vec4(0.); }`, this.U);
    [...this.v, ...this.p].forEach((t) => none.render(renderer, t));
    none.dispose();
    renderer.setRenderTarget(null);
    this.uniforms.uAir.value = this.d[0].texture;
  }

  /** Something at (x, z) is moving at (vx, vz) and taking the air with it. `smoke` thickens it as it goes. */
  push(x: number, z: number, vx: number, vz: number, radius: number, smoke = 0) {
    if (this.pushes >= PUSHES) return;
    (this.U.uPush.value as THREE.Vector4[])[this.pushes].set(x, z, vx, vz);
    (this.U.uHow.value as THREE.Vector2[])[this.pushes++].set(radius, smoke);
  }

  step(dt: number) {
    const { U, v, p, d, spare, passes } = this;
    const r = this.renderer;
    const run = (pass: Pass, pair: THREE.WebGLRenderTarget[]) => {
      pass.render(r, pair[1]);
      pair.reverse();
    };
    U.uDt.value = Math.min(dt, 1 / 30);
    U.uTime.value += dt;
    U.uN.value = this.pushes;
    U.uC.value = spare.texture;
    U.uV.value = v[0].texture;
    passes.curl.render(r, spare);
    run(passes.move, v);
    U.uV.value = v[0].texture;
    passes.gather.render(r, spare);
    for (let i = 0; i < SOLVE; i++) {
      U.uP.value = p[0].texture;
      run(passes.solve, p);
    }
    U.uP.value = p[0].texture;
    run(passes.settle, v);
    U.uV.value = v[0].texture;
    U.uD.value = d[0].texture;
    run(passes.carry, d);
    r.setRenderTarget(null);
    this.uniforms.uAir.value = d[0].texture;
    this.pushes = 0;
  }

  dispose() {
    [...this.v, ...this.p, ...this.d, this.spare].forEach((t) => t.dispose());
    Object.values(this.passes).forEach((q) => q.dispose());
  }
}
