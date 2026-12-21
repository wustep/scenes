import * as THREE from 'three';
import { DISC, NOISE, SHADOW } from '../core/glsl';
import { Bag, Pass, SkyBake, Spring, SunShadow, clamp, filmLUT, lerp, rng, smooth, type Uniforms } from '../core/gpu';
import { Orbit } from '../core/orbit';
import { defaultLook } from '../core/post';
import type { Demo, DemoContext, PointerInfo } from '../core/types';

/*
 * Ferrofluid under a pendulum magnet, on limestone, by a window.
 *
 * Spikes are particles: they repel each other, chase the magnet, and rise once
 * the field passes the Rosensweig threshold. A fragment shader turns them into a
 * "geometry image" of the liquid surface, and the mesh reads its vertices back.
 * The same image can wrap a sphere, which is how the pool becomes the urchin.
 */

const SITES = 176;
const GRID = 576;
const DISH = 1.9;
const LEVEL = 0.2;
const MAG_R = 0.4;
const PIVOT = new THREE.Vector3(0, 7.2, 0);

const ROOM = /* glsl */ `
${NOISE}
uniform vec3 uSun;
vec3 sky(vec3 d){
  vec2 l=normalize(uSun.xz);
  vec3 q=vec3(dot(d.xz,l),d.y,dot(d.xz,vec2(-l.y,l.x)));
  vec3 table=vec3(.50,.465,.42);
  if(q.y<-.001){ float f=exp(q.y*2.2); return table*mix(.55,.95,f)*(.75+.5*smoothstep(-1.,1.,q.x)); }
  vec3 b=vec3(3.4,3.1,4.4);
  vec3 t=b/max(abs(q),1e-4); float k=min(t.x,min(t.y,t.z)); vec3 p=q*k;
  float fall=1./(1.+.16*dot(p-vec3(3.4,1.4,0.),p-vec3(3.4,1.4,0.)));
  vec3 wall=vec3(.60,.565,.52)*(.12+1.5*fall);
  if(k==t.y) return wall*.85;
  if(k==t.x&&q.x>0.){
    vec2 w=vec2(p.z,p.y-1.62); vec2 h=vec2(1.72,1.28);
    vec2 e=smoothstep(h+.03,h-.03,abs(w)); float in_=e.x*e.y;
    float bars=smoothstep(.045,.075,abs(abs(w.x)-.0))*smoothstep(.03,.055,abs(w.y-.32));
    bars*=smoothstep(.03,.055,abs(abs(w.x)-.86));
    vec3 out_=mix(vec3(6.5,7.1,7.6),vec3(12.5,14.2,16.5),smoothstep(-1.1,1.0,w.y));
    float trees=fbm(vec2(w.x*2.3,w.y*2.9)+3.); out_*=mix(1.,.34,smoothstep(.42,.62,trees-.32*(w.y+.35)));
    return mix(wall*.5,out_*mix(.02,1.,bars),in_);
  }
  if(k==t.x){ // far wall, with an open door into a dark hall
    float door=smoothstep(.78,.74,abs(p.z+1.1))*step(p.y,2.35);
    return mix(wall*.72,vec3(.012,.012,.014),door);
  }
  // side walls: one with a tall dark cabinet, one with a slot of light
  if(q.z>0.){
    float cab=smoothstep(1.32,1.28,abs(p.x+.7))*step(p.y,2.2);
    return mix(wall*.8,vec3(.02,.018,.016),cab);
  }
  float slot=smoothstep(.27,.23,abs(p.x+1.5))*step(.15,p.y)*step(p.y,2.7);
  return mix(wall*.8,vec3(5.2,4.9,4.5),slot);
}`;

/** The light in the room and everything that receives it. Shared by all materials here. */
const WORLD = /* glsl */ `
precision highp float; precision highp sampler2D; precision highp samplerCube;
${NOISE}
${DISC}
${SHADOW}
uniform vec3 uSun,uSunCol,uAmb,uMag,uOrb; uniform float uT,uTime,uMagR,uField;
uniform samplerCube uEnv; uniform sampler2D uShape,uFilmLut; uniform float uFilm;
const float DISH=${DISH.toFixed(3)};
const float LEVEL=${LEVEL.toFixed(3)};

// Daylight through one sash window with a tree outside it.
float gobo(vec3 p){
  vec3 r=normalize(cross(vec3(0.,1.,0.),uSun)); vec3 u=cross(uSun,r);
  vec2 q=vec2(dot(p,r),dot(p,u))+vec2(.35,-.15);
  float w=smoothstep(4.1,2.9,abs(q.x))*smoothstep(3.3,2.3,abs(q.y+.2));
  w*=1.-.82*exp(-sq((q.x+1.85)/.2)); w*=1.-.7*exp(-sq((q.y-1.55)/.17));
  vec2 s=vec2(sin(uTime*.31),cos(uTime*.23))*.12;
  float leaf=fbm3(q*.62+s+vec2(4.2,1.7)); leaf=smoothstep(.36,.6,leaf+.14*smoothstep(2.6,-2.6,q.x));
  return w*mix(.34,1.,leaf);
}
float ballShade(vec3 p,vec3 n,vec3 c,float r){ vec3 d=c-p; float l=length(d); return 1.-clamp(dot(n,d/l),0.,1.)*sq(r/l); }

vec3 stone(vec2 p,out float gloss){
  float m=fbm(p*.9+vec2(3.,7.)); float v=fbm(vec2(p.x*1.1+m*1.6,p.y*3.4+m)); float f=vnoise(p*46.)*.5+vnoise(p*113.)*.5;
  vec3 c=mix(vec3(.50,.455,.395),vec3(.63,.59,.53),smoothstep(.25,.72,m*.6+v*.5));
  vec2 wq=p+.06*vec2(vnoise(p*17.),vnoise(p*17.+31.)); float bed=smoothstep(.46,.66,fbm3(p*vec2(.9,2.3)+9.));
  float pit=smoothstep(.60,.72,fbm3(wq*34.+3.))*bed; pit=max(pit,.9*smoothstep(.63,.70,fbm3(wq*vec2(8.,17.)+40.))*bed);
  c*=1.-.55*pit; c*=.86+.26*f; c*=1.-.10*smoothstep(.55,.75,vnoise(p*9.+m*4.)); gloss=(1.-pit)*(.6+.4*m); return c;
}
// Glass bends the sun into a bright crescent on the far side of the dish.
vec3 dishLight(vec3 p){
  vec2 lh=normalize(uSun.xz); float cot=length(uSun.xz)/uSun.y; float r=length(p.xz);
  vec2 o1=-lh*.40*cot; float R=DISH+.09;
  float a=dot(normalize(p.xz+1e-4),-lh);
  float ring=abs(length(p.xz-o1)-R); float ring2=length(p.xz-o1*.5)-R;
  float inside=smoothstep(R+.02,R-.02,length(p.xz-o1*clamp(dot(p.xz-0.,o1)/dot(o1,o1),0.,1.)));
  float body=step(DISH+.06,r)*inside;
  vec3 k=vec3(1.-.36*body*(1.-.55*smoothstep(.2,1.,a))); k*=1.-.5*exp(-sq(ring/.028))*step(DISH+.06,r);
  vec3 off=vec3(-.018,0.,.018);
  vec3 c=exp(-pow((vec3(ring2)-.055-.11*a+off)/.034,vec3(2.)))*1.9*smoothstep(.15,.95,a);
  c+=exp(-pow((vec3(length(p.xz-o1*1.32)-R*.985)+off)/.055,vec3(2.)))*.75*smoothstep(.45,1.,a);
  return k+c*step(DISH+.09,r);
}
vec3 stoneLit(vec3 p,vec3 V,bool full){
  float gl; vec3 alb=stone(p.xz,gl);
  vec3 n=vec3(0.,1.,0.);
  if(full){ float e=.004; vec2 q=p.xz*38.; vec2 g=vec2(vnoise(q+vec2(e*38.,0.))-vnoise(q),vnoise(q+vec2(0.,e*38.))-vnoise(q))/e; n=normalize(vec3(-g.x*.0016,1.,-g.y*.0016)); }
  float r=length(p.xz);
  float ao=1.-.62*exp(-max(r-DISH-.09,0.)*7.)*step(DISH,r)-.16*exp(-max(r-DISH-.09,0.)*1.6);
  vec3 c0=mix(uMag,uOrb,uT); float rr=mix(uMagR,.98,uT);
  ao*=ballShade(p,vec3(0.,1.,0.),c0,rr);
  float sh=full?sunShadow(p,vec3(0.,1.,0.)):1.;
  if(!full){ vec3 d=c0-p; float t=dot(d,uSun); float m=length(d-uSun*t); sh*=smoothstep(rr-.12,rr+.12,m); }
  vec3 sun=uSunCol*gobo(p)*sh*max(dot(n,uSun),0.)*dishLight(p);
  // The window is wide, so ambient light leans toward it.
  vec3 amb=uAmb*ao*(.8+.35*smoothstep(-5.,5.,dot(p.xz,normalize(uSun.xz))));
  vec3 c=alb*(sun+amb);
  if(full){ vec3 H=normalize(uSun+V); float nh=max(dot(n,H),0.); vec3 R=reflect(-V,n);
    float F=.035+.965*pow(1.-max(dot(n,V),0.),5.);
    c+=gl*F*(textureLod(uEnv,R,5.2).rgb*ao*.75+uSunCol*sh*gobo(p)*pow(nh,60.)*2.2); }
  return c;
}

// March the liquid's own surface so spikes darken each other.
float selfHit(vec3 p,vec3 R){
  float pool=step(uT,.5); float t=.02; float occ=0.;
  for(int i=0;i<20;i++){
    vec3 q=p+R*t; float s;
    if(pool>.5){ vec2 d=q.xz/DISH; if(dot(d,d)>.98||q.y>1.2) break; s=q.y-textureLod(uShape,disc2sq(d)*.5+.5,0.).a; }
    else { vec3 e=q-uOrb; float l=length(e); if(l>1.35) break; e/=l; float rho=acos(clamp(e.y,-1.,1.))/3.14159265; vec2 d=rho*e.xz/max(length(e.xz),1e-4); s=l-textureLod(uShape,disc2sq(d)*.5+.5,0.).a; }
    occ=max(occ,smoothstep(.0,-.03,s)); if(occ>.99) break;
    t+=.024+t*.09;
  }
  return occ;
}
vec3 around(vec3 p,vec3 R,float lod){
  vec3 c=textureLod(uEnv,R,lod).rgb;
  if(R.y<-.02){ float t=-p.y/R.y; vec3 h=p+R*t; float r=length(h.xz);
    vec3 s=r<DISH&&uT<.5?vec3(.006):stoneLit(h,-R,false); c=mix(s,c,smoothstep(6.,16.,t)); }
  return c;
}
const vec3 CHROME=vec3(.60,.585,.565);
vec3 fluid(vec3 P,vec3 N,vec3 V,float march){
  float nv=max(dot(N,V),0.); vec3 R=reflect(-V,N);
  float rough=.02; vec3 refl;
  float hit=march>.5?selfHit(P+N*.012,R):0.;
  vec3 e=around(P,R,.6);
  if(uT<.5){ // the magnet, seen in the liquid
    vec3 oc=P-uMag; float b=dot(oc,R),c=dot(oc,oc)-uMagR*uMagR,h=b*b-c;
    if(h>0.&&-b-sqrt(h)>0.){ vec3 q=P+R*(-b-sqrt(h)); vec3 n2=normalize(q-uMag); vec3 R2=reflect(R,n2);
      e=mix(CHROME*(R2.y<-.15&&length(q.xz)<DISH?vec3(.02):textureLod(uEnv,R2,1.).rgb),e,1.-smoothstep(0.,.03,h)); }
  }
  refl=mix(e,textureLod(uEnv,normalize(R+vec3(0.,1.2,0.)),4.).rgb*.05,hit);
  float F=.052+.948*pow(1.-nv,5.);
  float th=.18+.34*fbm3(P.xz*1.3+vec2(uTime*.03,0.)+N.xz*.5)+.22*(P.y-LEVEL)*(1.-uT)+.1*N.y;
  vec3 film=texture(uFilmLut,vec2(nv,th)).rgb;
  vec3 f=mix(vec3(F),film*1.5+vec3(F)*.25,uFilm);
  float sh=sunShadow(P,N); vec3 H=normalize(uSun+V); float nh=max(dot(N,H),0.); float a2=rough*rough;
  float D=a2/(3.14159*sq(nh*nh*(a2-1.)+1.)); float spec=min(D*.25,90.)*max(dot(N,uSun),0.);
  float Fs=.052+.948*pow(1.-max(dot(H,V),0.),5.);
  vec3 c=refl*f+uSunCol*spec*mix(vec3(Fs),film*1.5,uFilm)*sh*gobo(P);
  c+=vec3(.0065,.0046,.0036)*(textureLod(uEnv,N,6.).rgb+uSunCol*sh*max(dot(N,uSun),0.));
  return c;
}
`;

const GRID_VERT = /* glsl */ `
precision highp sampler2D;
uniform sampler2D uPos; out vec3 vP; out vec2 vUv;
void main(){ vUv=position.xy; vP=texelFetch(uPos,ivec2(position.xy*${(GRID - 1).toFixed(1)}+.5),0).xyz; gl_Position=projectionMatrix*viewMatrix*vec4(vP,1.); }
`;

function gridGeometry(n: number) {
  const g = new THREE.BufferGeometry();
  const pos = new Float32Array(n * n * 3);
  for (let j = 0, k = 0; j < n; j++) for (let i = 0; i < n; i++, k += 3) {
    pos[k] = i / (n - 1);
    pos[k + 1] = j / (n - 1);
  }
  const idx = new Uint32Array((n - 1) * (n - 1) * 6);
  for (let j = 0, k = 0; j < n - 1; j++) for (let i = 0; i < n - 1; i++) {
    const a = j * n + i;
    // Split along the diagonal that follows the disc, so the rim stays round.
    if (i < n / 2 === j < n / 2) idx.set([a, a + 1, a + n, a + 1, a + n + 1, a + n], k);
    else idx.set([a, a + n + 1, a + n, a, a + 1, a + n + 1], k);
    k += 6;
  }
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  return g;
}

export function createFerro({ renderer, twist, calm }: DemoContext): Demo {
  const bag = new Bag();
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(27, 1, 0.1, 60);
  const orbit = new Orbit(camera, {
    target: new THREE.Vector3(0, 0.22, 0),
    radius: 8.7,
    yaw: 0,
    pitch: 0.42,
    yawRange: 1.2,
    pitchRange: [0.16, 1.1],
    radiusRange: [4.6, 11],
  });
  const look = defaultLook({ exposure: 1.0, aperture: 0.034, maxBlur: 0.016, bloom: 0.04, ao: 0.0, vignette: 0.55, grain: 0.022, contrast: 1.38, saturation: 1.18 });
  look.shadowTint.setRGB(0.985, 0.995, 1.02);
  look.highTint.setRGB(1.01, 1.0, 0.985);

  const state = {
    azimuth: -0.7,
    elevation: 0.62,
    field: 1,
    film: 0.05,
    viscosity: 0.35,
    height: 1.34,
    exposure: 1.12,
  };

  // Shared uniforms
  const film = bag.add(filmLUT(1.42, 1100));
  const shadow = bag.add(new SunShadow(2048, 3.6, 12, 0.055, 0.012));
  const U: Uniforms = {
    ...shadow.uniforms,
    uSun: { value: new THREE.Vector3(0, 1, 0) },
    uSunCol: { value: new THREE.Color(5.0, 4.15, 3.05) },
    uAmb: { value: new THREE.Color(0.52, 0.6, 0.72) },
    uMag: { value: new THREE.Vector3(0, state.height, 0) },
    uOrb: { value: new THREE.Vector3(0, 1.34, 0) },
    uT: { value: 0 },
    uTime: { value: 0 },
    uMagR: { value: MAG_R },
    uField: { value: 1 },
    uEnv: { value: null },
    uShape: { value: null },
    uFilmLut: { value: film },
    uFilm: { value: state.film },
  };
  const room = bag.add(new SkyBake(renderer, ROOM, { uSun: U.uSun }, 512));
  U.uEnv.value = room.cube.texture;

  // Geometry image: positions, then normals plus a height field for self reflection
  const float = { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false } as const;
  const posRT = bag.add(new THREE.WebGLRenderTarget(GRID, GRID, float));
  const shapeRT = bag.add(new THREE.WebGLRenderTarget(GRID, GRID, { type: renderer.extensions.has('OES_texture_float_linear') ? THREE.FloatType : THREE.HalfFloatType, depthBuffer: false }));
  U.uShape.value = shapeRT.texture;
  const siteData = new Float32Array(SITES * 2 * 4);
  const siteTex = bag.add(new THREE.DataTexture(siteData, SITES, 2, THREE.RGBAFormat, THREE.FloatType));
  const lag = new THREE.Vector3();
  const posPass = bag.add(
    new Pass(
      /* glsl */ `
      precision highp float; precision highp sampler2D;
      in vec2 vUv; out vec4 o; ${DISC}
      uniform sampler2D uSites; uniform vec3 uMag,uOrb,uLag; uniform float uT,uTime,uField;
      const float R=${DISH.toFixed(3)}, L=${LEVEL.toFixed(3)}, G=${(GRID - 1).toFixed(1)};
      vec3 pool(vec2 d){
        vec2 x=d*R; float h=0.;
        for(int i=0;i<${SITES};i++){ vec4 s=texelFetch(uSites,ivec2(i,0),0); vec2 q=x-s.xy; float r2=dot(q,q);
          if(r2<.4){ float r=sqrt(r2+.00055)-.02345; h+=s.z*exp(-r*s.w); } }
        vec2 to=uMag.xz-x; float gap=max(uMag.y-L,.4); float f=1./pow(1.+dot(to,to)/(gap*gap),1.5);
        float rise=h+.1*uField*f*f;
        rise+=.045*exp(-(1.-length(d))*R/.05);
        return vec3(x.x,L+rise,x.y)+vec3(to.x,0.,to.y)/gap*h*.42;
      }
      vec3 orb(vec2 d){
        float rho=length(d),th=3.14159265*rho; vec2 e=rho>1e-5?d/rho:vec2(1.,0.); vec3 n=vec3(sin(th)*e.x,cos(th),sin(th)*e.y);
        float h=0.;
        for(int i=0;i<${SITES};i++){ vec4 s=texelFetch(uSites,ivec2(i,1),0); float c=dot(n,s.xyz);
          if(c>.78){ float a=acos(min(c,1.)); float r=sqrt(a*a+.0011)-.03317; h+=s.w*exp(-r*10.5); } }
        float r=.50+h+.012*sin(n.y*5.+uTime*1.1)+.01*sin(n.x*4.-uTime*.9);
        return uOrb+n*r-uLag*(h*1.1+.05);
      }
      void main(){
        vec2 d=sq2disc(floor(vUv*${GRID.toFixed(1)})/G*2.-1.); float rho=length(d);
        float m=clamp(uT*1.9-rho*.9,0.,1.); m=m*m*(3.-2.*m);
        vec3 p; if(m<=0.) p=pool(d); else if(m>=1.) p=orb(d); else { vec3 a=pool(d),b=orb(d); p=mix(a,b,m); p.xz=mix(p.xz,uOrb.xz,.55*m*(1.-m)*4.*rho); }
        o=vec4(p,1.);
      }`,
      { uSites: { value: siteTex }, uMag: U.uMag, uOrb: U.uOrb, uLag: { value: lag }, uT: U.uT, uTime: U.uTime, uField: U.uField },
    ),
  );
  const shapePass = bag.add(
    new Pass(
      /* glsl */ `
      precision highp float; precision highp sampler2D; in vec2 vUv; out vec4 o;
      uniform sampler2D uPos; uniform vec3 uOrb; uniform float uT;
      vec3 P(ivec2 i){ return texelFetch(uPos,clamp(i,ivec2(0),ivec2(${GRID - 1})),0).xyz; }
      void main(){
        ivec2 i=ivec2(gl_FragCoord.xy); vec3 p=P(i);
        vec3 a=P(i+ivec2(1,0))-P(i-ivec2(1,0)), b=P(i+ivec2(0,1))-P(i-ivec2(0,1));
        vec3 n=cross(b,a); float l=length(n); vec3 away=normalize(p-uOrb);
        n=l>1e-9?n/l:mix(vec3(0.,1.,0.),away,step(.5,uT));
        if(uT>.98) n=normalize(mix(away,n,smoothstep(0.,2e-6,l)));
        o=vec4(n,uT<.5?p.y:length(p-uOrb));
      }`,
      { uPos: { value: posRT.texture }, uOrb: U.uOrb, uT: U.uT },
    ),
  );

  // Liquid
  const world = (fragment: string, vertex: string, extra: Uniforms = {}, opts: Partial<THREE.ShaderMaterialParameters> = {}) =>
    new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader: vertex, fragmentShader: WORLD + fragment, uniforms: { ...U, ...extra }, ...opts });
  const uPos = { value: posRT.texture };
  const fluidFrag = (march: number) => /* glsl */ `
    in vec3 vP; in vec2 vUv; out vec4 o;
    void main(){ vec3 V=normalize(cameraPosition-vP); vec3 N=normalize(textureLod(uShape,vUv*${((GRID - 1) / GRID).toFixed(6)}+${(0.5 / GRID).toFixed(6)},0.).xyz);
      if(dot(N,V)<0.) N=normalize(N-1.02*dot(N,V)*V);
      o=vec4(fluid(vP,N,V,${march.toFixed(1)}),1.); }`;
  const gridHi = gridGeometry(GRID);
  const gridLo = gridGeometry(193);
  const liquid = new THREE.Mesh(gridHi, world(fluidFrag(1), GRID_VERT, { uPos }, { side: THREE.DoubleSide }));
  const liquidLo = new THREE.Mesh(gridLo, world(fluidFrag(0), GRID_VERT, { uPos }, { side: THREE.DoubleSide }));
  liquid.frustumCulled = liquidLo.frustumCulled = false;
  liquidLo.layers.set(1);
  scene.add(liquid, liquidLo);

  // Droplets left on the glass, and the ones that follow the urchin around
  const PASS_VERT = /* glsl */ `
    out vec3 vP; out vec3 vN;
    void main(){ mat4 m=modelMatrix;
      #ifdef USE_INSTANCING
        m=m*instanceMatrix;
      #endif
      vec4 w=m*vec4(position,1.); vP=w.xyz; vN=normalize(mat3(m)*(normal/vec3(dot(m[0].xyz,m[0].xyz),dot(m[1].xyz,m[1].xyz),dot(m[2].xyz,m[2].xyz)))); gl_Position=projectionMatrix*viewMatrix*w; }`;
  const rand = rng(7);
  const drops = Array.from({ length: 46 }, (_, i) => {
    const sat = i < 9;
    const r = sat ? 1.25 + rand() * 0.55 : Math.sqrt(rand()) * 1.72;
    return { sat, r, a: rand() * 6.283, s: sat ? 0.024 + rand() ** 2 * 0.075 : 0.018 + rand() ** 3 * 0.11, w: 0.1 + rand() * 0.22, y: rand() * 2 - 1, k: 0.9 + rand() * 0.5 };
  });
  const dropMat = world(`in vec3 vP; in vec3 vN; out vec4 o; void main(){ vec3 V=normalize(cameraPosition-vP); o=vec4(fluid(vP,normalize(vN),V,0.),1.); }`, PASS_VERT, {}, { transparent: true, blending: THREE.NoBlending });
  const dropMesh = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 40, 28), dropMat, drops.length);
  dropMesh.frustumCulled = false;
  dropMesh.layers.enable(1);
  scene.add(dropMesh);

  // Limestone
  const table = new THREE.Mesh(
    new THREE.PlaneGeometry(60, 60).rotateX(-Math.PI / 2),
    world(`in vec3 vP; in vec3 vN; out vec4 o; void main(){ vec3 V=normalize(cameraPosition-vP); vec3 c=stoneLit(vP,V,true); o=vec4(c,1.); }`, PASS_VERT),
  );
  table.layers.enable(1);
  scene.add(table);

  // Stain on the glass once the fluid has gone
  const stain = new THREE.Mesh(
    new THREE.CircleGeometry(DISH - 0.01, 96).rotateX(-Math.PI / 2).translate(0, 0.092, 0),
    world(
      `in vec3 vP; in vec3 vN; out vec4 o; void main(){ float r=length(vP.xz)/DISH; float n=fbm(vP.xz*2.6+4.),m=fbm(vP.xz*vec2(7.,7.)+9.);
        float a=smoothstep(.93,1.,r)*.8+.62*smoothstep(.46,.72,n+.12*r)+.25*smoothstep(.5,.75,m); a*=smoothstep(.35,.9,uT);
        vec3 V=normalize(cameraPosition-vP); vec3 R=reflect(-V,normalize(vec3((m-.5)*.12,1.,(n-.5)*.12)));
        vec3 c=vec3(.03,.017,.010)*(uAmb+uSunCol*gobo(vP)*sunShadow(vP,vec3(0.,1.,0.)))*1.4+textureLod(uEnv,R,2.).rgb*.05;
        o=vec4(c,a*.9); }`,
      PASS_VERT,
      {},
      { transparent: true, depthWrite: false },
    ),
  );
  scene.add(stain);

  // Dish: borosilicate, 90 mm, standard lab issue
  const prof: [number, number][] = [[0, 0.012], [1.9, 0.012]];
  for (let i = 0; i <= 8; i++) prof.push([1.9 + 0.088 * Math.sin((i / 8) * 1.5708), 0.1 - 0.088 * Math.cos((i / 8) * 1.5708)]);
  for (let i = 0; i <= 10; i++) prof.push([1.948 + 0.04 * Math.cos((i / 10) * Math.PI), 0.42 + 0.04 * Math.sin((i / 10) * Math.PI)]);
  for (let i = 0; i <= 6; i++) prof.push([1.908 - 0.05 * (1 - Math.cos((i / 6) * 1.5708)), 0.14 - 0.05 * Math.sin((i / 6) * 1.5708)]);
  prof.push([0, 0.09]);
  const glass = new THREE.MeshPhysicalMaterial({
    color: 0xffffff,
    roughness: 0,
    metalness: 0,
    transmission: 1,
    ior: 1.52,
    thickness: 0.05,
    envMapIntensity: 1.5,
    dispersion: 2.5,
    attenuationColor: new THREE.Color(0.72, 0.9, 0.86),
    attenuationDistance: 0.9,
    side: THREE.DoubleSide,
  });
  const dish = new THREE.Mesh(new THREE.LatheGeometry(prof.map(([x, y]) => new THREE.Vector2(x, y)), 192), glass);
  scene.add(dish);
  const sun = new THREE.DirectionalLight(0xffffff, 1);
  scene.add(sun, sun.target);

  // Magnet: nickel-plated, with a live reflection of the liquid below it
  const liveRT = bag.add(new THREE.WebGLCubeRenderTarget(256, { type: THREE.HalfFloatType, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter }));
  const live = new THREE.CubeCamera(0.1, 40, liveRT);
  live.layers.set(1);
  scene.add(live);
  const backdrop = new THREE.Mesh(
    new THREE.SphereGeometry(30, 24, 16),
    world(`in vec3 vP; in vec3 vN; out vec4 o; void main(){ o=vec4(textureLod(uEnv,normalize(vP-vec3(0.,.5,0.)),0.).rgb,1.); }`, PASS_VERT, {}, { side: THREE.BackSide }),
  );
  backdrop.layers.enable(1);
  scene.add(backdrop);
  const magnet = new THREE.Group();
  const steel = world(
    `uniform samplerCube uLive; in vec3 vP; in vec3 vN; out vec4 o; void main(){
      vec3 V=normalize(cameraPosition-vP),N=normalize(vN); vec3 q=N*9.;
      float sm=smoothstep(.45,.75,fbm(q*.35+2.)); float scr=vnoise(vec3(q.x*2.,q.y*46.,q.z*2.))-.5;
      N=normalize(N+scr*.004*vec3(0.,1.,0.)); vec3 R=reflect(-V,N);
      vec3 e=mix(textureLod(uLive,R,.3).rgb,textureLod(uLive,R,3.4).rgb,.10+.22*sm);
      float f=pow(1.-max(dot(N,V),0.),5.); vec3 F=CHROME+(1.-CHROME)*f;
      vec3 H=normalize(uSun+V); float nh=max(dot(N,H),0.); float a2=.0009; float D=a2/(3.14159*sq(nh*nh*(a2-1.)+1.));
      o=vec4(e*F+uSunCol*F*min(D*.25,70.)*gobo(vP)*max(dot(N,uSun),0.),1.); }`,
    PASS_VERT,
    { uLive: { value: liveRT.texture } },
  );
  const ball = new THREE.Mesh(new THREE.SphereGeometry(MAG_R, 128, 96), steel);
  const eye = new THREE.Mesh(new THREE.TorusGeometry(0.036, 0.011, 16, 40).translate(0, MAG_R + 0.035, 0), steel);
  const collar = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.05, 0.03, 40).translate(0, MAG_R + 0.004, 0), steel);
  const wire = new THREE.Mesh(new THREE.CylinderGeometry(0.0062, 0.0062, 8, 10).translate(0, MAG_R + 0.07 + 4, 0), steel);
  magnet.add(ball, eye, collar, wire);
  scene.add(magnet);

  // Casters
  const casters = new THREE.Scene();
  const depthOnly = (vertex: string, u: Uniforms = {}) =>
    new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader: vertex, fragmentShader: 'precision highp float; out vec4 o; void main(){ o=vec4(1.); }', uniforms: u, side: THREE.DoubleSide, colorWrite: false });
  const fluidCaster = new THREE.Mesh(gridLo, depthOnly(GRID_VERT, { uPos }));
  fluidCaster.frustumCulled = false;
  const plain = depthOnly('void main(){ gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }');
  const magCaster = new THREE.Group();
  [ball, eye, wire].forEach((m) => magCaster.add(new THREE.Mesh(m.geometry, plain)));
  casters.add(fluidCaster, magCaster);

  // three keeps the buffer it refracts through until the page closes, so release it by hand.
  const refraction = renderer.transmissionResolutionScale;
  renderer.transmissionResolutionScale = 0.5;
  bag.defer(() => {
    renderer.transmissionResolutionScale = refraction;
    const held = renderer.properties.get(glass) as { uniforms?: Record<string, THREE.IUniform<THREE.Texture | null>> };
    held.uniforms?.transmissionSamplerMap?.value?.renderTarget?.dispose();
  });
  bag.tree(scene);
  bag.tree(casters);

  // ---- Simulation -------------------------------------------------------

  const px = new Float32Array(SITES);
  const pz = new Float32Array(SITES);
  const vx = new Float32Array(SITES);
  const vz = new Float32Array(SITES);
  const amp = new Float32Array(SITES);
  const ampV = new Float32Array(SITES);
  const orbAmp = new Float32Array(SITES);
  const orbV = new Float32Array(SITES);
  const seed = new Float32Array(SITES);
  const dirs: THREE.Vector3[] = [];
  for (let i = 0; i < SITES; i++) {
    const r = 0.105 * Math.sqrt(i + 0.5);
    const a = i * 2.39996;
    px[i] = Math.cos(a) * r;
    pz[i] = Math.sin(a) * r;
    seed[i] = rand();
    dirs.push(new THREE.Vector3(rand() - 0.5, rand() - 0.5, rand() - 0.5).normalize());
  }
  // Let the urchin's spikes push each other apart, so they pack like liquid and not like a lattice.
  const push = new THREE.Vector3();
  for (let n = 0; n < 40; n++)
    for (const a of dirs) {
      push.set(0, 0, 0);
      for (const b of dirs) {
        const d2 = a.distanceToSquared(b);
        if (d2 > 1e-9 && d2 < 0.25) push.addScaledVector(a, 1 / d2).addScaledVector(b, -1 / d2);
      }
      a.addScaledVector(push, 0.0011).normalize();
    }

  const mag = new THREE.Vector3(0.42, state.height, 0.1);
  const magV = new THREE.Vector3(0, 0, calm ? 0 : 0.35);
  const goal = new THREE.Vector3();
  const orbPos = new THREE.Vector3(0, 1.34, 0);
  const orbVel = new THREE.Vector3();
  const orbGoal = new THREE.Vector3(0, 1.34, 0);
  const lagPos = new THREE.Vector3(0, 1.34, 0);
  const morph = new Spring(twist ? 1 : 0, twist ? 1 : 0, 9, 5.6);
  let twisted = twist;
  let held = false;
  let touched = false;
  const poke = new THREE.Vector3();
  let pokeAmt = 0;

  function simulate(dt: number, time: number) {
    // Pendulum, or a spring to the hand
    const len = PIVOT.y - state.height;
    if (held && !twisted) {
      magV.x += ((goal.x - mag.x) * 160 - magV.x * 22) * dt;
      magV.z += ((goal.z - mag.z) * 160 - magV.z * 22) * dt;
    } else {
      const w2 = 9.8 / len;
      const drive = touched || calm ? 0 : 0.16;
      magV.x += (-mag.x * w2 * 2.2 - magV.x * 0.22 + Math.cos(time * 1.95) * drive) * dt;
      magV.z += (-mag.z * w2 * 2.2 - magV.z * 0.22 + Math.sin(time * 1.95) * drive * 0.8) * dt;
    }
    mag.x += magV.x * dt;
    mag.z += magV.z * dt;
    const rr = Math.hypot(mag.x, mag.z);
    mag.y = PIVOT.y - Math.sqrt(Math.max(1, len * len - rr * rr));

    const visc = lerp(9, 26, state.viscosity);
    const gap = Math.max(0.5, mag.y - LEVEL);
    const space = 0.212;
    for (let i = 0; i < SITES; i++) {
      let fx = 0;
      let fz = 0;
      for (let j = 0; j < SITES; j++) {
        if (j === i) continue;
        const dx = px[i] - px[j];
        const dz = pz[i] - pz[j];
        const d2 = dx * dx + dz * dz;
        const reach = space * 1.15;
        if (d2 < reach * reach) {
          const d = Math.sqrt(d2) + 1e-5;
          const f = ((1 - d / reach) * 300) / d;
          fx += dx * f;
          fz += dz * f;
        }
      }
      const tx = mag.x - px[i];
      const tz = mag.z - pz[i];
      const pull = 13 * state.field;
      const d = Math.hypot(tx, tz);
      const g = pull / (1 + d * 0.8);
      fx += tx * g;
      fz += tz * g;
      const r = Math.hypot(px[i], pz[i]);
      const lim = DISH - 0.13;
      if (r > lim) {
        fx -= (px[i] / r) * (r - lim) * 900;
        fz -= (pz[i] / r) * (r - lim) * 900;
      }
      vx[i] += (fx - vx[i] * visc) * dt;
      vz[i] += (fz - vz[i] * visc) * dt;
      px[i] += vx[i] * dt;
      pz[i] += vz[i] * dt;
      const B = state.field / Math.pow(1 + (d * d) / (gap * gap), 1.5) * (1.14 / gap);
      const goalA = 0.6 * Math.sqrt(Math.max(0, B - 0.26)) * (0.93 + 0.14 * seed[i]) * (0.35 + 0.72 * B);
      ampV[i] += ((goalA - amp[i]) * 210 - ampV[i] * lerp(11, 26, state.viscosity)) * dt;
      amp[i] += ampV[i] * dt;

      const n = dirs[i];
      const axis = n.x * Math.sin(time * 0.17) * 0.5 + n.y * 0.86 + n.z * Math.cos(time * 0.17) * 0.5;
      const near = pokeAmt > 0.001 ? Math.exp((n.dot(poke) - 1) * 9) * pokeAmt : 0;
      const goalO = (0.21 + 0.13 * axis * axis + 0.035 * Math.sin(time * 1.5 + seed[i] * 6.28)) * lerp(0.25, 1.08, state.field) * (0.88 + 0.24 * seed[i]) - near * 0.3;
      orbV[i] += ((goalO - orbAmp[i]) * 120 - orbV[i] * lerp(4.5, 16, state.viscosity)) * dt;
      orbAmp[i] += orbV[i] * dt;
    }
    pokeAmt *= Math.exp(-dt * 7);

    // The urchin
    const home = held && twisted ? orbGoal : orbHome.set(0, 1.34 + Math.sin(time * 0.8) * 0.04, 0);
    const k = held ? 60 : 7;
    const c = held ? 11 : 2.6;
    orbVel.addScaledVector(orbDelta.copy(home).sub(orbPos), k * dt).multiplyScalar(Math.exp(-c * dt));
    orbPos.addScaledVector(orbVel, dt);
    lagPos.lerp(orbPos, 1 - Math.exp(-dt * 7));
    lag.copy(orbPos).sub(lagPos).multiplyScalar(2.6).clampLength(0, 1.1);
  }
  const orbHome = new THREE.Vector3();
  const orbDelta = new THREE.Vector3();

  const m4 = new THREE.Matrix4();
  const quat = new THREE.Quaternion();
  const sc = new THREE.Vector3();
  const at = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);

  function upload(time: number) {
    for (let i = 0; i < SITES; i++) {
      const o = i * 4;
      siteData[o] = px[i];
      siteData[o + 1] = pz[i];
      siteData[o + 2] = Math.max(0, amp[i]);
      siteData[o + 3] = 12.5;
      const q = (SITES + i) * 4;
      siteData[q] = dirs[i].x;
      siteData[q + 1] = dirs[i].y;
      siteData[q + 2] = dirs[i].z;
      siteData[q + 3] = Math.max(0.01, orbAmp[i]);
    }
    siteTex.needsUpdate = true;
    const T = U.uT.value as number;
    drops.forEach((d, i) => {
      if (d.sat) {
        const a = d.a + time * d.w;
        const g = smooth(0.55, 1, T);
        at.set(Math.cos(a) * d.r, d.y * 0.62 + Math.sin(a * 1.7) * 0.12, Math.sin(a) * d.r).multiplyScalar(g).add(lagPos);
        const w = 0.09 * Math.sin(time * 3 * d.k + d.a);
        sc.set(d.s * (1 - w), d.s * (1 + w), d.s * (1 - w)).multiplyScalar(Math.max(1e-4, g));
      } else {
        const g = smooth(0.45, 0.95, T);
        at.set(Math.cos(d.a) * d.r, 0.09, Math.sin(d.a) * d.r);
        sc.set(d.s * d.k, d.s * 0.42, d.s).multiplyScalar(Math.max(1e-4, g));
      }
      dropMesh.setMatrixAt(i, m4.compose(at, quat.identity(), sc));
    });
    dropMesh.instanceMatrix.needsUpdate = true;
    dropMesh.visible = T > 0.4;
  }

  let sunDirty = true;
  function aimSun() {
    const v = U.uSun.value as THREE.Vector3;
    const c = Math.cos(state.elevation);
    v.set(Math.sin(state.azimuth) * c, Math.sin(state.elevation), -Math.cos(state.azimuth) * c);
    sun.position.copy(v).multiplyScalar(10);
    sun.color.copy(U.uSunCol.value as THREE.Color);
    sun.intensity = 2.6;
    shadow.aim(v, new THREE.Vector3(0, 0.5, 0));
    scene.environment = room.bake();
    sunDirty = false;
  }

  function update(dt: number, time: number) {
    if (sunDirty) aimSun();
    const steps = Math.max(1, Math.ceil(dt / 0.0085));
    for (let i = 0; i < steps; i++) simulate(dt / steps, time);
    morph.target = twisted ? 1 : 0;
    const T = clamp(morph.step(dt), 0, 1);
    U.uT.value = T > 0.995 ? 1 : T < 0.004 ? 0 : T;
    U.uTime.value = time;
    U.uField.value = state.field;
    U.uFilm.value = state.film;
    (U.uMag.value as THREE.Vector3).copy(mag);
    (U.uOrb.value as THREE.Vector3).copy(orbPos);

    // The wire lets go and slides up out of frame as gravity fades.
    const gone = smooth(0.0, 0.55, T);
    magnet.position.copy(mag).lerp(orbPos, smooth(0.1, 0.6, T));
    quat.setFromUnitVectors(up, at.copy(PIVOT).sub(mag).normalize());
    magnet.quaternion.copy(quat);
    wire.position.y = gone * 9;
    eye.visible = collar.visible = T < 0.75;
    ball.visible = T < 0.8;
    wire.visible = gone < 0.99;
    magCaster.position.copy(magnet.position);
    magCaster.quaternion.copy(magnet.quaternion);
    magCaster.children[2].position.y = wire.position.y;
    magCaster.visible = ball.visible;
    stain.visible = T > 0.3;

    upload(time);
    posPass.render(renderer, posRT);
    shapePass.render(renderer, shapeRT);
    shadow.render(renderer, casters);

    if (ball.visible) {
      const lo = liquidLo.material as THREE.ShaderMaterial;
      live.position.copy(magnet.position);
      magnet.visible = false;
      renderer.autoClear = true;
      lo.visible = true;
      live.update(renderer, scene);
      renderer.autoClear = false;
      magnet.visible = true;
    }

    orbit.target.y = lerp(0.22, 0.6, smooth(0, 1, T));
    orbit.step(dt);
    at.set(lerp(mag.x * 0.8, orbPos.x, T), lerp(0.4, orbPos.y, T), lerp(mag.z * 0.8 + 0.7, orbPos.z + 0.62, T));
    look.focus += (camera.position.distanceTo(at) - look.focus) * (1 - Math.exp(-dt * 6));
    look.exposure = state.exposure;
  }

  if (twist) for (let i = 0; i < 240; i++) simulate(1 / 120, i / 120);
  else for (let i = 0; i < 200; i++) simulate(1 / 120, 0);

  const plane = new THREE.Plane();
  const hit = new THREE.Vector3();
  function pointer(p: PointerInfo) {
    if (p.type === 'down') {
      const c = twisted ? orbPos : mag;
      const near = p.ray.distanceToPoint(c);
      plane.setFromNormalAndCoplanarPoint(up, twisted ? orbPos : at.set(0, mag.y, 0));
      if (twisted) {
        if (near > 1.05) return false;
        p.ray.closestPointToPoint(orbPos, hit);
        poke.copy(p.ray.origin).sub(orbPos).normalize().multiplyScalar(0.8).add(hit.sub(orbPos)).normalize();
        pokeAmt = 1;
        plane.setFromNormalAndCoplanarPoint(camera.getWorldDirection(at).negate(), orbPos);
        p.ray.intersectPlane(plane, grab);
        grab.sub(orbPos);
        orbGoal.copy(orbPos);
      } else {
        if (near > MAG_R * 1.5) {
          // Pressing the pool calls the magnet over
          plane.setFromNormalAndCoplanarPoint(up, at.set(0, LEVEL, 0));
          if (!p.ray.intersectPlane(plane, hit) || Math.hypot(hit.x, hit.z) > DISH) return false;
          grab.set(0, 0, 0);
          floorDrag = true;
        } else {
          p.ray.intersectPlane(plane, grab);
          grab.sub(mag);
          floorDrag = false;
        }
      }
      held = touched = true;
    }
    if (!held) return false;
    if (p.type === 'up') {
      held = false;
      return true;
    }
    if (twisted) {
      if (p.ray.intersectPlane(plane, hit)) orbGoal.copy(hit).sub(grab).clamp(MIN, MAX);
    } else {
      plane.setFromNormalAndCoplanarPoint(up, at.set(0, floorDrag ? LEVEL : mag.y, 0));
      if (p.ray.intersectPlane(plane, hit)) {
        goal.copy(hit).sub(grab);
        goal.y = 0;
        goal.clampLength(0, 1.75);
      }
    }
    return true;
  }
  const grab = new THREE.Vector3();
  let floorDrag = false;
  const MIN = new THREE.Vector3(-1.9, 1.15, -1.4);
  const MAX = new THREE.Vector3(1.9, 2.3, 1.4);

  orbit.target.y = twist ? 0.6 : 0.22;
  orbit.snap();
  look.focus = camera.position.distanceTo(at.set(0, twist ? 1.3 : 0.4, 0.65));

  return {
    scene,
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
      { label: 'Field', ends: ['Calm', 'Strong'], min: 0.2, max: 1.35, get: () => state.field, set: (v) => (state.field = v) },
      { label: 'Oil film', ends: ['Black', 'Spectral'], min: 0, max: 1, get: () => state.film, set: (v) => (state.film = v) },
    ],
    twist: {
      get: () => twisted,
      set: (on) => {
        twisted = on;
        held = false;
        if (on) {
          orbPos.copy(mag);
          lagPos.copy(mag);
          orbVel.set(0, 0.2, 0);
        } else {
          mag.set(clamp(orbPos.x, -1.2, 1.2), state.height, clamp(orbPos.z, -1.2, 1.2));
          magV.set(0, 0, 0);
        }
      },
    },
    params: [
      { key: 'field', get: () => state.field, set: (v) => (state.field = v), min: 0.2, max: 1.35 },
      { key: 'oilFilm', get: () => state.film, set: (v) => (state.film = v) },
      { key: 'viscosity', get: () => state.viscosity, set: (v) => (state.viscosity = v) },
      { key: 'magnetHeight', get: () => state.height, set: (v) => (state.height = v), min: 1.15, max: 2 },
      {
        key: 'sunElevation',
        get: () => state.elevation,
        set: (v) => {
          state.elevation = v;
          sunDirty = true;
        },
        min: 0.35,
        max: 1.2,
      },
      { key: 'exposure', get: () => state.exposure, set: (v) => (state.exposure = v), min: 0.4, max: 2 },
      { key: 'spikes', get: () => amp.reduce((n, a) => n + (a > 0.02 ? 1 : 0), 0), digits: 0 },
      { key: 'gravity', get: () => (1 - (U.uT.value as number)) * 9.81 },
    ],
    update,
    pointer,
    orbit: (dx, dy) => orbit.drag(dx, dy),
    zoom: (d) => orbit.zoom(d),
    resize: (a) => orbit.resize(a),
    dispose: () => bag.dispose(),
  };
}
