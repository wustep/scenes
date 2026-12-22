import * as THREE from 'three';
import { Pass, type Bag, type Uniforms } from '../../core/gpu';
import { N, SIDE } from './cloth';
import type { Muse } from './muse';

/*
 * Fine wrinkles. The simulation knows the cloth to within a centimetre. This takes
 * its net, runs a smooth sheet through it, and then lets a net four times finer
 * settle around that sheet: threads keep their length, so wherever the coarse net
 * has bunched up the fine one has to buckle. (Wrinkle meshes, Müller and Chentanez.)
 *
 * What it settles on is kept as an offset from the sheet, so the wrinkles travel with
 * the cloth, and in marble they simply stop.
 */

export const FINE = 384;
const REST = SIDE / (FINE - 1);
const ROUNDS = 10;

export const SOLID = /* glsl */ `
precision highp sampler3D; uniform sampler3D uMuse; uniform vec3 uLow,uSpan; uniform vec3 uPlinth;
float solid(vec3 p){ vec3 q=(p-uLow)*uSpan; vec3 e=max(max(-q,q-1.),0.)/uSpan; return texture(uMuse,clamp(q,.004,.996)).r+length(e); }
// The grid is only linear between its points, and silk shows every facet. A cubic blend in eight reads hides them.
float smoother(vec3 p){ vec3 q=(p-uLow)*uSpan; if(any(lessThan(q,vec3(.02)))||any(greaterThan(q,vec3(.98)))) return solid(p); vec3 s=vec3(textureSize(uMuse,0)),c=q*s-.5,i=floor(c),f=c-i,o=1.-f;
  vec3 w0=o*o*o/6.,w1=2./3.-.5*f*f*(2.-f),w2=2./3.-.5*o*o*(2.-o),w3=f*f*f/6.,g0=w0+w1,g1=w2+w3,a=(i+w1/g0-.5)/s,b=(i+1.5+w3/g1)/s;
  #define R_(x,y,z) texture(uMuse,vec3(x,y,z)).r
  return g0.z*(g0.y*(g0.x*R_(a.x,a.y,a.z)+g1.x*R_(b.x,a.y,a.z))+g1.y*(g0.x*R_(a.x,b.y,a.z)+g1.x*R_(b.x,b.y,a.z)))+g1.z*(g0.y*(g0.x*R_(a.x,a.y,b.z)+g1.x*R_(b.x,a.y,b.z))+g1.y*(g0.x*R_(a.x,b.y,b.z)+g1.x*R_(b.x,b.y,b.z))); }
vec3 outward(vec3 p){ vec2 e=vec2(.02,0.); return normalize(vec3(solid(p+e.xyy)-solid(p-e.xyy),solid(p+e.yxy)-solid(p-e.yxy),solid(p+e.yyx)-solid(p-e.yyx))+1e-6); }
float slab(vec3 p){ vec3 q=vec3(abs(p.x)-uPlinth.x,p.y-uPlinth.y,abs(p.z)-uPlinth.z)+.06; return length(max(q,0.))+min(max(q.x,max(q.y,q.z)),0.)-.06; }
`;

export interface Drape {
  uniforms: Uniforms;
  /** Position and stone, then normal and hollow, for every point of the fine net. */
  pos: THREE.Texture;
  nrm: THREE.Texture;
  geometry: THREE.BufferGeometry;
  /** Just the outer face, for the shadow. */
  shell: THREE.BufferGeometry;
  upload(net: Float32Array): void;
  settle(renderer: THREE.WebGLRenderer, rounds?: number): void;
}

export function createDrape(bag: Bag, muse: Muse, plinth: THREE.Vector3): Drape {
  const coarse = bag.add(new THREE.DataTexture(new Float32Array(N * N * 4), N, N, THREE.RGBAFormat, THREE.FloatType));
  const opts = { depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter } as const;
  const float = { ...opts, type: THREE.FloatType } as const;
  const half = { ...opts, type: THREE.HalfFloatType } as const;
  const base = bag.add(new THREE.WebGLRenderTarget(FINE, FINE, float));
  const pos = [0, 1].map(() => bag.add(new THREE.WebGLRenderTarget(FINE, FINE, float)));
  const fair = bag.add(new THREE.WebGLRenderTarget(FINE, FINE, float));
  const off = [0, 1].map(() => bag.add(new THREE.WebGLRenderTarget(FINE, FINE, half)));
  const nrm = bag.add(new THREE.WebGLRenderTarget(FINE, FINE, half));

  const uniforms: Uniforms = {
    uMuse: { value: muse.texture },
    uLow: { value: muse.low },
    uSpan: { value: muse.span },
    uPlinth: { value: plinth },
    /** How much longer the threads are than the sheet, how far they may stray, stiffness, and cling. */
    uCrease: { value: new THREE.Vector4(1.012, 0.05, 0.5, 0) },
  };

  const HEAD = /* glsl */ `
    precision highp float; precision highp sampler2D; in vec2 vUv; out vec4 o;
    const int F=${FINE}; const float L=${REST.toFixed(7)};
    uniform sampler2D uBase,uPos,uOff; uniform vec4 uCrease;
    bool in_(ivec2 i){ return all(greaterThanEqual(i,ivec2(0)))&&all(lessThan(i,ivec2(F))); }
    // Frame of the smooth sheet: along the warp, across it, out of it
    mat3 frame(ivec2 i){ ivec2 a=ivec2(min(i.x+1,F-1),i.y),b=ivec2(max(i.x-1,0),i.y),c=ivec2(i.x,min(i.y+1,F-1)),d=ivec2(i.x,max(i.y-1,0));
      vec3 u=texelFetch(uBase,a,0).xyz-texelFetch(uBase,b,0).xyz,v=texelFetch(uBase,c,0).xyz-texelFetch(uBase,d,0).xyz; vec3 n=normalize(cross(v,u)+1e-12),t=normalize(u-n*dot(u,n)+1e-9); return mat3(t,cross(n,t),n); }
  `;
  // A cubic B-spline through the coarse net, so highlights never see its squares
  const basePass = bag.add(new Pass(/* glsl */ `${HEAD} uniform sampler2D uNet;
    vec4 w(float t){ float a=1.-t; return vec4(a*a*a,3.*t*t*t-6.*t*t+4.,3.*a*a*a-6.*a*a+4.,t*t*t)/6.; }
    vec4 at(ivec2 i){ ivec2 c=clamp(i,ivec2(0),ivec2(${N - 1})); vec4 p=texelFetch(uNet,c,0); vec2 e=vec2(i-c); if(e.x!=0.) p.xyz+=(p.xyz-texelFetch(uNet,ivec2(c.x-int(sign(e.x)),c.y),0).xyz)*abs(e.x); if(e.y!=0.) p.xyz+=(p.xyz-texelFetch(uNet,ivec2(c.x,c.y-int(sign(e.y))),0).xyz)*abs(e.y); return p; }
    void main(){ vec2 q=(gl_FragCoord.xy-.5)*${((N - 1) / (FINE - 1)).toFixed(8)}; ivec2 i=min(ivec2(q),ivec2(${N - 2})); vec2 f=q-vec2(i); vec4 a=w(f.x),b=w(f.y); vec4 s=vec4(0.);
      for(int y=0;y<4;y++) for(int x=0;x<4;x++) s+=at(i+ivec2(x-1,y-1))*a[x]*b[y]; o=s; }`, { uNet: { value: coarse } }));
  const startPass = bag.add(new Pass(/* glsl */ `${HEAD}
    void main(){ ivec2 i=ivec2(gl_FragCoord.xy); vec4 b=texelFetch(uBase,i,0); vec3 k=texelFetch(uOff,i,0).xyz; o=vec4(b.xyz+frame(i)*k,b.w); }`, { uBase: { value: base.texture }, uOff: { value: null } }));
  const relaxPass = bag.add(new Pass(/* glsl */ `${HEAD}${SOLID} uniform float uMelt;
    vec3 sum; float wt;
    void pull(vec3 p,ivec2 j,float r,float k,float squeeze){ if(!in_(j)) return; vec3 d=texelFetch(uPos,j,0).xyz-p; float l=max(length(d),1e-6),e=l-r; float s=e>0.?k:k*squeeze; sum+=d*(e/l)*.5*s; wt+=k; }
    void main(){ ivec2 i=ivec2(gl_FragCoord.xy); vec4 b=texelFetch(uBase,i,0),c=texelFetch(uPos,i,0); float stone=b.w*(1.-uMelt); if(stone>.97){ o=vec4(c.xyz,b.w); return; }
      // Silk lying on skin takes up its slack without creasing. Off the face it has to fold.
      float high=solid(b.xyz),face=smoothstep(-.92,-.55,b.y),hug=uCrease.w*mix(uCrease.w,1.,face),lies=smoothstep(.088,.034,high)*mix(hug*.55,.30+.70*hug,face),slack=mix(1.,.10,lies);
      // One fold lying on another must not sink through to the skin, so each keeps near its own height. The front of the face has only the one.
      float bed=mix(clamp(high-.012,.016,.07),.016,face*smoothstep(.12,.32,b.z)); vec3 p=c.xyz; sum=vec3(0.); wt=1e-5; float r=L*mix(uCrease.x,min(uCrease.x,1.),lies);
      pull(p,i+ivec2(1,0),r,1.,slack); pull(p,i-ivec2(1,0),r,1.,slack); pull(p,i+ivec2(0,1),r,1.,slack); pull(p,i-ivec2(0,1),r,1.,slack);
      float g=r*1.41421; pull(p,i+ivec2(1,1),g,.35,.6*slack); pull(p,i-ivec2(1,1),g,.35,.6*slack); pull(p,i+ivec2(1,-1),g,.35,.6*slack); pull(p,i+ivec2(-1,1),g,.35,.6*slack);
      // Reaching further for company keeps the folds from getting smaller than the cloth would allow
      float s=uCrease.z; pull(p,i+ivec2(3,0),r*3.,s,.9*slack); pull(p,i-ivec2(3,0),r*3.,s,.9*slack); pull(p,i+ivec2(0,3),r*3.,s,.9*slack); pull(p,i-ivec2(0,3),r*3.,s,.9*slack);
      pull(p,i+ivec2(5,5),r*7.07107,s*.5,.8*slack); pull(p,i-ivec2(5,5),r*7.07107,s*.5,.8*slack); pull(p,i+ivec2(5,-5),r*7.07107,s*.5,.8*slack); pull(p,i+ivec2(-5,5),r*7.07107,s*.5,.8*slack);
      vec3 q=p+sum/wt*1.7; // Where it lies on the face it may stray further, or it would never find the corners of the eyes
      float far=uCrease.y+.06*lies; vec3 k=q-b.xyz; float l=length(k); k*=.996*min(1.,far/max(l,1e-6)); q=b.xyz+k;
      float d=smoother(q)-bed; if(d<0.) q-=outward(q)*d; else if(d<.12) q-=outward(q)*d*hug*.20*(1.-d/.12);
      float f=slab(q)-.008; if(f<0.) q.y-=f*step(uPlinth.y-.05,q.y);
      o=vec4(mix(q,p,smoothstep(.5,.97,stone)),b.w); }`, { uBase: { value: base.texture }, uPos: { value: null }, uMelt: { value: 0 }, ...uniforms }));
  const keepPass = bag.add(new Pass(/* glsl */ `${HEAD}
    void main(){ ivec2 i=ivec2(gl_FragCoord.xy); o=vec4((texelFetch(uPos,i,0).xyz-texelFetch(uBase,i,0).xyz)*frame(i),1.); }`, { uBase: { value: base.texture }, uPos: { value: null } }));
  // A crease sharper than the net can follow would come out as a saw. Those are rounded off, for show only.
  const fairPass = bag.add(new Pass(/* glsl */ `${HEAD}
    vec3 P(ivec2 i){ ivec2 c=clamp(i,ivec2(0),ivec2(F-1)); vec3 p=texelFetch(uPos,c,0).xyz; return c==i?p:2.*p-texelFetch(uPos,clamp(2*c-i,ivec2(0),ivec2(F-1)),0).xyz; }
    void main(){ ivec2 i=ivec2(gl_FragCoord.xy); vec4 p=texelFetch(uPos,i,0); vec3 s=vec3(0.); const float w[5]=float[5](1.,4.,6.,4.,1.);
      for(int y=-2;y<=2;y++) for(int x=-2;x<=2;x++) s+=P(i+ivec2(x,y))*w[x+2]*w[y+2]; vec3 d=s/256.-p.xyz; o=vec4(p.xyz+d*smoothstep(.10,.45,length(d)/L),p.w); }`, { uPos: { value: null } }));
  const nrmPass = bag.add(new Pass(/* glsl */ `${HEAD}
    vec3 P(ivec2 i){ return texelFetch(uPos,clamp(i,ivec2(0),ivec2(F-1)),0).xyz; }
    void main(){ ivec2 i=ivec2(gl_FragCoord.xy); vec3 p=P(i); const ivec2 x=ivec2(1,0),y=ivec2(0,1);
      vec3 u=P(i+x)-P(i-x)+.5*(P(i+x+y)-P(i-x+y)+P(i+x-y)-P(i-x-y)),v=P(i+y)-P(i-y)+.5*(P(i+y+x)-P(i-y+x)+P(i+y-x)-P(i-y-x)); vec3 n=normalize(cross(v,u)+1e-12);
      float h=dot((P(i+x*3)+P(i-x*3)+P(i+y*3)+P(i-y*3))*.25-p,n)/L; o=vec4(n,h); }`, { uPos: { value: null } }));

  const { full, shell } = sheet(FINE);
  bag.add(full);
  bag.add(shell);

  let first = true;
  const drape: Drape = {
    uniforms,
    pos: fair.texture,
    nrm: nrm.texture,
    geometry: full,
    shell,
    upload(net) {
      coarse.image.data = net;
      coarse.needsUpdate = true;
    },
    settle(renderer, rounds = ROUNDS) {
      if (first) {
        // Nothing starts out perfectly flat: a crease has to know which way to go
        const seed = new Pass(/* glsl */ `precision highp float; out vec4 o; float h(vec2 p){ return fract(sin(dot(p,vec2(12.9898,78.233)))*43758.5453); } float n(vec2 p){ vec2 i=floor(p),f=fract(p); f*=f*(3.-2.*f); return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+1.),f.x),f.y)-.5; }
          void main(){ vec2 p=gl_FragCoord.xy; o=vec4(0.,0.,(n(p*.09)+n(p*.21+7.)*.5)*.012,1.); }`);
        seed.render(renderer, off[0]);
        seed.dispose();
        first = false;
      }
      // A long settle is the first one. Even what starts out as stone was cloth once.
      relaxPass.uniforms.uMelt.value = rounds > ROUNDS ? 1 : 0;
      basePass.render(renderer, base);
      startPass.uniforms.uOff.value = off[0].texture;
      startPass.render(renderer, pos[0]);
      for (let i = 0; i < rounds; i++) {
        relaxPass.uniforms.uPos.value = pos[i & 1].texture;
        relaxPass.render(renderer, pos[(i & 1) ^ 1]);
      }
      const last = pos[rounds & 1].texture;
      keepPass.uniforms.uPos.value = last;
      keepPass.render(renderer, off[1]);
      off.reverse();
      fairPass.uniforms.uPos.value = last;
      fairPass.render(renderer, fair);
      nrmPass.uniforms.uPos.value = fair.texture;
      nrmPass.render(renderer, nrm);
      renderer.setRenderTarget(null);
    },
  };
  return drape;
}

/** Two faces and the hem that joins them. x and y are places on the net, z says which face. */
function sheet(n: number) {
  const pos = new Float32Array(n * n * 2 * 3);
  for (let s = 0, k = 0; s < 2; s++) for (let j = 0; j < n; j++) for (let i = 0; i < n; i++, k += 3) {
    pos[k] = i;
    pos[k + 1] = j;
    pos[k + 2] = s ? -1 : 1;
  }
  const quads = (n - 1) * (n - 1);
  const idx = new Uint32Array(quads * 12 + (n - 1) * 24);
  let k = 0;
  for (let s = 0; s < 2; s++) for (let j = 0; j < n - 1; j++) for (let i = 0; i < n - 1; i++) {
    const a = s * n * n + j * n + i;
    if (s) idx.set([a, a + 1, a + n, a + 1, a + n + 1, a + n], k);
    else idx.set([a, a + n, a + 1, a + 1, a + n, a + n + 1], k);
    k += 6;
  }
  const rim = (a: number, b: number) => {
    const m = n * n;
    idx.set([a, b, a + m, b, b + m, a + m], k);
    k += 6;
  };
  for (let i = 0; i < n - 1; i++) {
    rim(i, i + 1);
    rim((n - 1) * n + i + 1, (n - 1) * n + i);
    rim((i + 1) * n, i * n);
    rim(i * n + n - 1, (i + 1) * n + n - 1);
  }
  const attr = new THREE.BufferAttribute(pos, 3);
  const full = new THREE.BufferGeometry();
  full.setAttribute('position', attr);
  full.setIndex(new THREE.BufferAttribute(idx, 1));
  const shell = new THREE.BufferGeometry();
  shell.setAttribute('position', attr);
  shell.setIndex(new THREE.BufferAttribute(idx.slice(0, quads * 6), 1));
  return { full, shell };
}
