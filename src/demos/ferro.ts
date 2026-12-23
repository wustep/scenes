import * as THREE from 'three';
import { DISC, NOISE, SHADOW } from '../core/glsl';
import { Bag, Pass, SkyBake, Spring, SunShadow, clamp, filmLUT, lerp, patchPhysical, rng, smooth, type Uniforms } from '../core/gpu';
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
 *
 * The field is a handful of point sources, so a ball, a ring and a spinning pair
 * are the same physics with the points somewhere else.
 */

const SITES = 244;
const GRID = 576;
const CELLS = 24; // the surface is cut into cells that know which spikes reach them
const PER_CELL = 32;
const SOURCES = 10;
const DISH = 1.9;
const LEVEL = 0.2;
const MAG_R = 0.4;
const RING_R = 0.56;
const RING_W = 0.15;
const PAIR_R = 0.27;
const PAIR_X = 0.56;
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
  if(k==t.y){ // a rooflight, with glazing bars
    vec2 w=vec2(p.x+.55,p.z+.4); vec2 e=smoothstep(vec2(.62,2.7),vec2(.54,2.62),abs(w)); float bars=smoothstep(.02,.05,abs(fract(w.y/.9)-.5)*.9);
    return mix(wall*.85,vec3(6.2,7.2,8.6),e.x*e.y*bars);
  }
  if(k==t.x&&q.x>0.){
    vec2 w=vec2(p.z-.55,p.y-1.62); vec2 h=vec2(1.72,1.28);
    vec2 e=smoothstep(h+.03,h-.03,abs(w)); float in_=e.x*e.y;
    float bars=smoothstep(.045,.075,abs(abs(w.x)-.0))*smoothstep(.03,.055,abs(w.y-.32));
    bars*=smoothstep(.03,.055,abs(abs(w.x)-.86));
    vec3 out_=mix(vec3(6.5,7.1,7.6),vec3(12.5,14.2,16.5),smoothstep(-1.1,1.0,w.y));
    float trees=fbm(vec2(w.x*2.3,w.y*2.9)+3.); out_*=mix(1.,.34,smoothstep(.42,.62,trees-.32*(w.y+.35)));
    return mix(wall*.5,out_*mix(.02,1.,bars),in_);
  }
  if(k==t.x){ // far wall, with an open door into a dark hall
    float door=smoothstep(.78,.74,abs(p.z+1.1))*step(p.y,2.35); vec3 c=mix(wall*.72,vec3(.012,.012,.014),door);
    float blind=smoothstep(.62,.58,abs(p.z-1.3))*smoothstep(.35,.42,p.y)*smoothstep(2.35,2.28,p.y); return mix(c,vec3(5.4,5.0,4.3)*(.72+.28*step(.35,fract(p.y*9.))),blind);
  }
  // side walls: one with a tall dark cabinet, one with a slot of light
  if(q.z>0.){
    float cab=smoothstep(1.32,1.28,abs(p.x+.7))*step(p.y,2.2);
    return mix(wall*.8,vec3(.02,.018,.016),cab);
  }
  float slot=max(smoothstep(.40,.36,abs(p.x+1.35)),smoothstep(.16,.13,abs(p.x-.55)))*step(.15,p.y)*step(p.y,2.7);
  return mix(wall*.8,vec3(8.6,8.0,7.2),slot);
}`;

/** The light in the room and everything that receives it. Shared by all materials here. */
const WORLD = /* glsl */ `
precision highp float; precision highp sampler2D; precision highp samplerCube;
${NOISE}
${DISC}
${SHADOW}
uniform vec3 uSun,uSunCol,uAmb,uMag,uOrb; uniform float uT,uTime,uMagR,uField;
uniform samplerCube uEnv; uniform sampler2D uShape,uFilmLut; uniform float uFilm; uniform vec4 uSrc[${SOURCES}]; uniform int uKind; uniform float uTop;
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
  vec3 w1=(vec3(ring2)-.055-.11*a+off)/.034,w2=(vec3(length(p.xz-o1*1.32)-R*.985)+off)/.055; vec3 c=exp(-w1*w1)*1.9*smoothstep(.15,.95,a);
  c+=exp(-w2*w2)*.75*smoothstep(.45,1.,a);
  return k+c*step(DISH+.09,r);
}
vec3 stoneLit(vec3 p,vec3 V,bool full){
  float gl=0.; vec3 alb=full?stone(p.xz,gl):mix(vec3(.51,.465,.405),vec3(.62,.58,.52),vnoise(p.xz*1.7));
  vec3 n=vec3(0.,1.,0.);
  if(full){ float e=.004; vec2 q=p.xz*38.; vec2 g=vec2(vnoise(q+vec2(e*38.,0.))-vnoise(q),vnoise(q+vec2(0.,e*38.))-vnoise(q))/e; n=normalize(vec3(-g.x*.0016,1.,-g.y*.0016)); }
  float r=length(p.xz);
  float ao=1.-.62*exp(-max(r-DISH-.09,0.)*7.)*step(DISH,r)-.16*exp(-max(r-DISH-.09,0.)*1.6);
  vec3 c0=mix(uMag,uOrb,uT); float rr=mix(uMagR,.98,uT);
  if(uKind==0||uT>.5) ao*=ballShade(p,vec3(0.,1.,0.),c0,rr);
  float sh=full?sunShadow(p,vec3(0.,1.,0.)):1.;
  if(!full&&(uKind==0||uT>.5)){ vec3 d=c0-p; float t=dot(d,uSun); float m=length(d-uSun*t); sh*=smoothstep(rr-.12,rr+.12,m); }
  vec3 sun=uSunCol*gobo(p)*sh*max(dot(n,uSun),0.)*dishLight(p);
  // The window is wide, so ambient light leans toward it.
  vec3 amb=uAmb*ao*(.8+.35*smoothstep(-5.,5.,dot(p.xz,normalize(uSun.xz))));
  vec3 c=alb*(sun+amb);
  if(full){ vec3 H=normalize(uSun+V); float nh=max(dot(n,H),0.); vec3 R=reflect(-V,n);
    float F=.035+.965*pow(1.-clamp(dot(n,V),0.,1.),5.);
    c+=gl*F*(textureLod(uEnv,R,5.2).rgb*ao*.75+uSunCol*sh*gobo(p)*pow(nh,60.)*2.2); }
  return c;
}

// March the liquid's own surface so spikes darken each other.
float selfHit(vec3 p,vec3 R){
  float pool=step(uT,.5); float t=.02; float occ=0.;
  for(int i=0;i<20;i++){
    vec3 q=p+R*t; float s;
    if(pool>.5){ vec2 d=q.xz/DISH; if(dot(d,d)>.98||q.y>uTop) break; s=q.y-textureLod(uShape,disc2sq(d)*.5+.5,0.).a; }
    else { vec3 e=q-uOrb; float l=length(e); if(l>1.35) break; e/=l; float rho=acos(clamp(e.y,-1.,1.))/3.14159265; vec2 d=rho*e.xz/max(length(e.xz),1e-4); s=l-textureLod(uShape,disc2sq(d)*.5+.5,0.).a; }
    occ=max(occ,smoothstep(.0,-.03,s)); if(occ>.99) break;
    t+=.024+t*.09;
  }
  return occ;
}
vec3 around(vec3 p,vec3 R,float lod){
  vec3 c=textureLod(uEnv,R,lod).rgb;
  if(R.y<-.02){ float t=-p.y/R.y; vec3 h=p+R*t; float r=length(h.xz);
    vec3 s=vec3(.006); if(r>DISH||uT>.5) s=stoneLit(h,-R,false); c=mix(s,c,smoothstep(6.,16.,t)); }
  return c;
}
const vec3 CHROME=vec3(.60,.585,.565); const vec2 RING=vec2(.56,.15);
vec3 fluid(vec3 P,vec3 N,vec3 V,float march){
  // How far the surface turns inside this one pixel. A spike seen edge-on turns a long way, and holds a blur of the room, not a sample of it.
  float turn=min(max(length(dFdx(N)),length(dFdy(N))),1.);
  float nv=clamp(max(dot(N,V),turn*.55),0.,1.); vec3 R=reflect(-V,N); vec3 refl;
  float hit=march>.5?selfHit(P+N*.012,R):0.;
  vec3 e=around(P,R,max(.6,log2(turn*420.+1e-4)));
  if(uT<.5&&uKind!=1) for(int i=0;i<(uKind==0?1:2);i++){ // the magnet, seen in the liquid
    vec3 C=uKind==0?uMag:uSrc[i].xyz; vec3 oc=P-C; float b=dot(oc,R),c=dot(oc,oc)-uMagR*uMagR,h=b*b-c;
    if(h>0.&&-b-sqrt(h)>0.){ vec3 q=P+R*(-b-sqrt(h)); vec3 n2=normalize(q-C); vec3 R2=reflect(R,n2);
      e=mix(CHROME*(R2.y<-.15&&length(q.xz)<DISH?vec3(.02):textureLod(uEnv,R2,1.).rgb),e,1.-smoothstep(0.,.03,h)); }
  }
  if(uT<.5&&uKind==1&&R.y>.02){ // the ring, from below
    vec3 q=P+R*((uMag.y-.10-P.y)/R.y); float a=abs(length(q.xz-uMag.xz)-RING.x); vec3 n2=normalize(vec3((q.xz-uMag.xz)*sign(length(q.xz-uMag.xz)-RING.x)*smoothstep(RING.y*.72,RING.y,a),-.35).xzy);
    e=mix(e,CHROME*mix(vec3(.02),textureLod(uEnv,reflect(R,n2),1.5).rgb,smoothstep(.5,1.,a/RING.y)),smoothstep(RING.y,RING.y-.02,a)); }
  refl=mix(e,textureLod(uEnv,normalize(R+vec3(0.,1.2,0.)),4.).rgb*.11,hit);
  float F=.052+.948*pow(1.-nv,5.);
  float th=.18+.34*fbm3(P.xz*1.3+vec2(uTime*.03,0.)+N.xz*.5)+.22*(P.y-LEVEL)*(1.-uT)+.1*N.y;
  vec3 film=texture(uFilmLut,vec2(nv,th)).rgb;
  vec3 f=mix(vec3(F),film*1.5+vec3(F)*.25,uFilm);
  vec3 H=normalize(uSun+V); float nh=max(dot(N,H),0.); float a2=.0004+min(turn*turn*.35,.12);
  float D=a2/(3.14159*sq(nh*nh*(a2-1.)+1.)); float spec=min(D*.25,90.)*max(dot(N,uSun),0.);
  vec3 c=refl*f;
  if(spec>.01){ // most of the surface never faces the sun closely enough to need its shadow
    float Fs=.052+.948*pow(1.-clamp(dot(H,V),0.,1.),5.); c+=uSunCol*spec*mix(vec3(Fs),film*1.5,uFilm)*sunShadow(P,N)*gobo(P); }
  c+=vec3(.0017,.0013,.0012)*(textureLod(uEnv,N,6.).rgb+uSunCol*.5*max(dot(N,uSun),0.));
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

export function createFerro({ renderer, canvas, twist, calm }: DemoContext): Demo {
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
    height: 1.3,
    pulse: 0,
    magnet: 0,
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
    uOrb: { value: new THREE.Vector3(0, 1.3, 0) },
    uT: { value: 0 },
    uTime: { value: 0 },
    uMagR: { value: MAG_R },
    uField: { value: 1 },
    uEnv: { value: null },
    uShape: { value: null },
    uFilmLut: { value: film },
    uFilm: { value: state.film },
    uSrc: { value: Array.from({ length: SOURCES }, () => new THREE.Vector4(0, 9, 0, 0)) },
    uKind: { value: 0 },
    uTop: { value: 1.2 },
    uSnap: { value: 0 },
  };
  const sources = U.uSrc.value as THREE.Vector4[];
  const room = bag.add(new SkyBake(renderer, ROOM, { uSun: U.uSun }, 512));
  U.uEnv.value = room.cube.texture;

  // Geometry image: positions, then normals plus a height field for self reflection
  const float = { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false } as const;
  const posRT = bag.add(new THREE.WebGLRenderTarget(GRID, GRID, float));
  const shapeRT = bag.add(new THREE.WebGLRenderTarget(GRID, GRID, { type: THREE.HalfFloatType, depthBuffer: false }));
  U.uShape.value = shapeRT.texture;
  const siteData = new Float32Array(SITES * 2 * 4);
  const siteTex = bag.add(new THREE.DataTexture(siteData, SITES, 2, THREE.RGBAFormat, THREE.FloatType));
  const lag = new THREE.Vector3();
  const cellData = new Uint8Array(((CELLS * PER_CELL) / 4) * CELLS * 2 * 4).fill(255);
  const cellTex = bag.add(new THREE.DataTexture(cellData, (CELLS * PER_CELL) / 4, CELLS * 2, THREE.RGBAFormat, THREE.UnsignedByteType));
  const ripples = Array.from({ length: 5 }, () => new THREE.Vector4(0, 0, 9, 0)); // x, z, age, height
  const bodyShape = new THREE.Vector3(0.5, 0, 0); // radius, and how it varies toward the poles and the sides
  const posPass = bag.add(
    new Pass(
      /* glsl */ `
      precision highp float; precision highp sampler2D;
      in vec2 vUv; out vec4 o; ${DISC}
      uniform sampler2D uSites,uCells; uniform vec3 uOrb,uLag; uniform vec4 uSrc[${SOURCES}],uRip[5]; uniform float uT,uTime,uField,uLean; uniform vec3 uBody;
      const float R=${DISH.toFixed(3)}, L=${LEVEL.toFixed(3)}, G=${(GRID - 1).toFixed(1)};
      // A cone with hollow flanks and a tip that surface tension has rounded off
      float cone(float r2,float a,float base){ float r=sqrt(r2+.00016)-.01265; float k=max(0.,1.-r/base); return a*k*k*(1.25-.25*k); }
      ivec4 cell(int k,int block){ ivec2 c=min(ivec2(vUv*${CELLS.toFixed(1)}),ivec2(${CELLS - 1})); return ivec4(texelFetch(uCells,ivec2(c.x*${PER_CELL / 4}+k,c.y+block*${CELLS}),0)*255.+.5); }
      vec3 pool(vec2 d){
        vec2 x=d*R; float h=0.; if(dot(d,d)>.9995) return vec3(x.x,.093,x.y); // the outermost ring hangs down the glass
        for(int k=0;k<${PER_CELL / 4};k++){ ivec4 n=cell(k,0); for(int j=0;j<4;j++){ if(n[j]==255) break; vec4 s=texelFetch(uSites,ivec2(n[j],0),0); vec2 q=x-s.xy; h+=cone(dot(q,q),s.z,s.w); } if(n.w==255) break; }
        float swell=0.; vec2 lean=vec2(0.); float w=1e-4; for(int i=0;i<${SOURCES};i++){ vec4 s=uSrc[i]; if(s.w<=0.) continue; vec2 to=s.xz-x; float gap=max(s.y-L,.4); float f=1./pow(1.+dot(to,to)/(gap*gap),1.5); swell+=s.w*f*f; float n=s.w*exp(-length(to)*3.); lean+=to/gap*n; w+=n; }
        float rise=h+.11*uField*swell; rise+=.02*exp(-(1.-length(d))*R/.05);
        for(int i=0;i<5;i++){ vec4 q=uRip[i]; if(q.w<=0.) continue; float r=length(x-q.xy),f=r-q.z*.95; rise+=q.w*sin(f*30.)*exp(-f*f*26.)*exp(-q.z*1.5)*smoothstep(0.,.10,q.z)/(1.+r*1.2)*smoothstep(1.,.93,length(d)); }
        vec2 k=lean/w; return vec3(x.x,L+rise,x.y)+vec3(k.x,0.,k.y)*h*uLean;
      }
      vec3 orb(vec2 d){
        float rho=length(d),th=3.14159265*rho; vec2 e=rho>1e-5?d/rho:vec2(1.,0.); vec3 n=vec3(sin(th)*e.x,cos(th),sin(th)*e.y); float h=0.;
        for(int k=0;k<${PER_CELL / 4};k++){ ivec4 c=cell(k,1); for(int j=0;j<4;j++){ if(c[j]==255) break; vec4 s=texelFetch(uSites,ivec2(c[j],1),0); vec3 q=n-s.xyz; float f=cone(dot(q,q),s.w,.265); h+=f*f; } if(c.w==255) break; }
        h=sqrt(h); // close neighbours share a valley and don't pile up into a ridge
        // The body takes the shape of whatever field is holding it
        float r=uBody.x+uBody.y*n.y*n.y+uBody.z*n.x*n.x+h+.012*sin(n.y*5.+uTime*1.1)+.01*sin(n.x*4.-uTime*.9);
        return uOrb+n*r-uLag*(h*1.1+.05);
      }
      void main(){
        vec2 d=sq2disc(floor(vUv*${GRID.toFixed(1)})/G*2.-1.); float rho=length(d);
        float m=clamp(uT*1.9-rho*.9,0.,1.); m=m*m*(3.-2.*m);
        vec3 p; if(m<=0.) p=pool(d); else if(m>=1.) p=orb(d); else { vec3 a=pool(d),b=orb(d); p=mix(a,b,m); p.xz=mix(p.xz,uOrb.xz,.55*m*(1.-m)*4.*rho); }
        o=vec4(p,1.);
      }`,
      { uSites: { value: siteTex }, uCells: { value: cellTex }, uSrc: U.uSrc, uRip: { value: ripples }, uOrb: U.uOrb, uLag: { value: lag }, uT: U.uT, uTime: U.uTime, uField: U.uField, uBody: { value: bodyShape }, uLean: { value: 0.5 } },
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

  // The dish refracts a picture of everything solid. Whatever hangs in front of the glass has to stay out of it, or it shows up twice.
  const BEHIND = /* glsl */ `
    uniform float uSnap;
    void onlyBehind(vec3 p){ if(uSnap<.5) return; vec3 d=cameraPosition-p; float a=dot(d.xz,d.xz),b=dot(p.xz,d.xz),q=b*b-a*(dot(p.xz,p.xz)-sq(DISH+.09));
      if(q>0.){ vec2 t=(vec2(-sqrt(q),sqrt(q))-b)/a; if(any(lessThan(p.y+d.y*mix(vec2(99.),t,step(0.,t)*step(t,vec2(1.))),vec2(.54)))) return; } discard; }`;
  const snap = (cam: THREE.Camera, m: THREE.Material) => {
    U.uSnap.value = cam === camera && !direct() ? 1 : 0;
    (m as THREE.ShaderMaterial).uniformsNeedUpdate = true;
  };

  // Liquid
  const world = (fragment: string, vertex: string, extra: Uniforms = {}, opts: Partial<THREE.ShaderMaterialParameters> = {}) =>
    new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader: vertex, fragmentShader: WORLD + fragment, uniforms: { ...U, ...extra }, ...opts });
  const uPos = { value: posRT.texture };
  const fluidFrag = (march: number) => /* glsl */ `
    ${march ? 'void onlyBehind(vec3 p){}' : BEHIND} in vec3 vP; in vec2 vUv; out vec4 o;
    void main(){ onlyBehind(vP); vec3 V=normalize(cameraPosition-vP); vec3 N=normalize(textureLod(uShape,vUv*${((GRID - 1) / GRID).toFixed(6)}+${(0.5 / GRID).toFixed(6)},0.).xyz);
      if(dot(N,V)<0.) N=normalize(N-1.02*dot(N,V)*V);
      o=vec4(fluid(vP,N,V,${march.toFixed(1)}),1.); }`;
  const gridHi = gridGeometry(GRID);
  const gridLo = gridGeometry(193);
  const liquid = new THREE.Mesh(gridHi, world(fluidFrag(1), GRID_VERT, { uPos }, { side: THREE.DoubleSide }));
  const liquidLo = new THREE.Mesh(gridLo, world(fluidFrag(0), GRID_VERT, { uPos }, { side: THREE.DoubleSide }));
  liquid.frustumCulled = liquidLo.frustumCulled = false;
  liquidLo.layers.enable(1);
  // The coarse copy stands in wherever the liquid is only seen second-hand: in the magnet and through the dish
  const buffer = new THREE.Vector2();
  const direct = () => (renderer.getRenderTarget()?.width ?? 0) > renderer.getDrawingBufferSize(buffer).x * 0.75;
  liquid.onBeforeRender = () => gridHi.setDrawRange(0, direct() ? Infinity : 0);
  liquidLo.onBeforeRender = (_r, _s, cam) => {
    gridLo.setDrawRange(0, direct() ? 0 : Infinity);
    snap(cam, liquidLo.material);
  };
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
  const LOOSE = 16;
  const loose = Array.from({ length: LOOSE }, () => ({ p: new THREE.Vector3(), v: new THREE.Vector3(), s: 0, age: 0, down: false }));
  const dropMesh = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 40, 28), dropMat, drops.length + LOOSE);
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

  // Iron filings on the stone. They turn to face the poles, and draw the field once they can float.
  const FILINGS = 4200;
  const needle = new THREE.InstancedBufferGeometry();
  needle.setAttribute('position', new THREE.OctahedronGeometry(1).getAttribute('position'));
  needle.setAttribute('normal', new THREE.OctahedronGeometry(1).getAttribute('normal'));
  const seat = new Float32Array(FILINGS * 4);
  const shell = new Float32Array(FILINGS * 4);
  const gauss = () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(rand() * 6.2832);
  const heaps = Array.from({ length: 30 }, () => [rand() * 6.2832, DISH + 0.34 + Math.abs(gauss()) * 0.7, 0.06 + rand() * 0.15]);
  for (let i = 0; i < FILINGS; i++) {
    const [a, r, w] = heaps[Math.floor(rand() ** 1.6 * heaps.length)];
    const loose = rand() < 0.24;
    const b = loose ? rand() * 6.2832 : a + (gauss() * w) / r;
    const q = Math.max(DISH + 0.14, loose ? DISH + 0.14 + Math.abs(gauss()) * 0.9 : r + gauss() * w);
    seat.set([Math.cos(b) * q, Math.sin(b) * q, rand(), 0.5 + rand() ** 2 * 0.9], i * 4);
    // Strung along thirty-six lines, three deep
    const deep = Math.floor(rand() ** 1.3 * 3);
    const line = Math.floor(rand() * 12);
    const L = [1.02, 1.32, 1.84][deep] * (1 + gauss() * 0.018);
    const most = Math.acos(Math.sqrt(0.8 / L));
    shell.set([L, (rand() * 2 - 1) * most, ((line + deep / 3) / 12) * 6.2832 + gauss() * 0.035, most], i * 4);
  }
  needle.setAttribute('aSeat', new THREE.InstancedBufferAttribute(seat, 4));
  needle.setAttribute('aShell', new THREE.InstancedBufferAttribute(shell, 4));
  needle.instanceCount = FILINGS;
  const axis = new THREE.Vector3(0, 1, 0);
  const FILING_VERT = /* glsl */ `
    precision highp float; const float DISH=${DISH.toFixed(3)}; in vec4 aSeat,aShell; uniform vec4 uSrc[${SOURCES}]; uniform vec3 uOrb,uAxis; uniform float uT,uTime,uField; out vec3 vP; out vec3 vN;
    void main(){
      vec3 p=vec3(aSeat.x,.004+.007*fract(aSeat.z*37.),aSeat.y); vec2 g=vec2(0.); float B=1e-6,up=0.;
      for(int i=0;i<${SOURCES};i++){ vec4 s=uSrc[i]; if(s.w<=0.) continue; vec3 r=s.xyz-p; float d2=dot(r,r),k=s.w/(d2*sqrt(d2)); g+=normalize(r.xz)*k; up+=r.y/sqrt(d2)*k; B+=k; }
      float hold=smoothstep(.012,.085,B*uField); float th=atan(g.y,g.x),t0=aSeat.z*6.2832;
      p.xz+=g/B*smoothstep(.03,.26,B*uField)*(.05+.17*fract(aSeat.z*17.))*(1.-uT); p.xz*=max(1.,(DISH+.115)/length(p.xz));
      vec2 q=mix(vec2(cos(2.*t0),sin(2.*t0)),vec2(cos(2.*th),sin(2.*th)),hold*.93); th=.5*atan(q.y,q.x); if(dot(vec2(cos(th),sin(th)),g)<0.) th+=3.14159265;
      vec3 d=normalize(vec3(cos(th),.05+hold*.75*up/B*fract(aSeat.z*91.),sin(th)));
      float len=.046*aSeat.w;
      float T=smoothstep(aSeat.z*.55,aSeat.z*.55+.45,uT);
      if(T>0.){ // along the field lines of a dipole, r = L cos^2(latitude)
        float la=sin(aShell.y/aShell.w*1.5708+uTime*.05*(.5+aSeat.z))*aShell.w,c=cos(la),s=sin(la); float ph=aShell.z+uTime*.045;
        vec3 e1=normalize(cross(uAxis,vec3(.2,.1,1.))),e2=cross(uAxis,e1); vec3 out_=e1*cos(ph)+e2*sin(ph);
        vec3 f=uOrb+(out_*c+uAxis*s)*aShell.x*c*c; vec3 tan_=normalize(out_*(-3.*c*c*s)+uAxis*(c*c*c-2.*c*s*s));
        p=mix(p,f,T)+vec3(0.,.4*sin(T*3.14159),0.); d=normalize(mix(d,tan_*(dot(tan_,d)<0.?-1.:1.),T)); }
      p.y+=len*abs(d.y)*(1.-T);
      vec3 a=normalize(cross(d,abs(d.y)<.9?vec3(0.,1.,0.):vec3(1.,0.,0.))),b=cross(a,d); float w=.0043*(.7+.6*fract(aSeat.z*53.));
      vP=p+d*position.x*len+a*position.y*w+b*position.z*w; vN=normalize(d*normal.x*.12+a*normal.y+b*normal.z); gl_Position=projectionMatrix*viewMatrix*vec4(vP,1.);
    }`;
  const filings = new THREE.Mesh(
    needle,
    world(
      `${BEHIND} in vec3 vP; in vec3 vN; out vec4 o; void main(){ onlyBehind(vP); vec3 V=normalize(cameraPosition-vP),N=normalize(vN),R=reflect(-V,N); float sh=sunShadow(vP,vec3(0.,1.,0.))*gobo(vP);
        vec3 F=vec3(.42,.39,.365); float nh=max(dot(N,normalize(uSun+V)),0.);
        vec3 c=F*textureLod(uEnv,R,4.6).rgb*mix(.42,.8,uT)+uSunCol*F*sh*(.22*max(dot(N,uSun),0.)+pow(nh,40.)*3.2); o=vec4(c,1.); }`,
      FILING_VERT,
      { uAxis: { value: axis } },
    ),
  );
  filings.frustumCulled = false;
  filings.onBeforeRender = (_r, _s, cam) => snap(cam, filings.material);
  scene.add(filings);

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
  const clear = new THREE.MeshPhysicalMaterial({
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
  // What has dried on the bottom takes the shine off it, here more than there
  const glass = patchPhysical(clear, {
    key: 'ferro-dish',
    uniforms: { uT: U.uT },
    pars: `${NOISE} uniform float uT;
      float shine(){ if(uT<.2||vOPos.y>.1||abs(vONrm.y)<.9) return 1.; return mix(1.,.05+.20*smoothstep(.58,.30,fbm(vWPos.xz*2.6+4.)),smoothstep(.2,.8,uT)); }`,
    radiance: 'getIBLRadiance( geometryViewDir, geometryNormal, material.roughness )*shine()',
  });
  const dish = new THREE.Mesh(new THREE.LatheGeometry(prof.map(([x, y]) => new THREE.Vector2(x, y)), 192), glass);
  scene.add(dish);
  const sun = new THREE.DirectionalLight(0xffffff, 1);
  sun.layers.enable(1); // or three builds everything in the reflection a second time, for want of a light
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
      float turn=min(max(length(dFdx(N)),length(dFdy(N))),1.),lod=max(.3,log2(turn*300.+1e-4)); // the wire is thinner than a pixel
      vec3 e=mix(textureLod(uLive,R,lod).rgb,textureLod(uLive,R,max(lod,3.4)).rgb,.10+.22*sm);
      float f=pow(1.-clamp(dot(N,V),0.,1.),5.); vec3 F=CHROME+(1.-CHROME)*f;
      vec3 H=normalize(uSun+V); float nh=max(dot(N,H),0.); float a2=.0009+min(turn*turn*.35,.12); float D=a2/(3.14159*sq(nh*nh*(a2-1.)+1.));
      o=vec4(e*F+uSunCol*F*min(D*.25,70.)*gobo(vP)*max(dot(N,uSun),0.),1.); }`,
    PASS_VERT,
    { uLive: { value: liveRT.texture } },
  );
  // Three rigs hang from the same wire: a ball, a ring on three rods, and a pair on a bar
  const hook = (y: number) => [
    new THREE.Mesh(new THREE.TorusGeometry(0.036, 0.011, 16, 40).translate(0, y + 0.035, 0), steel),
    new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.05, 0.03, 40).translate(0, y + 0.004, 0), steel),
    new THREE.Mesh(new THREE.CylinderGeometry(0.0062, 0.0062, 9, 10).translate(0, y + 0.07 + 4.5, 0), steel),
  ];
  const rod = (from: THREE.Vector3, to: THREE.Vector3, r: number) => {
    const g = new THREE.CylinderGeometry(r, r, from.distanceTo(to), 16);
    g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), to.clone().sub(from).normalize()));
    return new THREE.Mesh(g.translate((from.x + to.x) / 2, (from.y + to.y) / 2, (from.z + to.z) / 2), steel);
  };
  const v3 = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  const ringProfile: THREE.Vector2[] = [];
  for (let c = 0; c < 4; c++)
    for (let i = 0; i <= 6; i++) {
      const t = ((c + i / 6) * Math.PI) / 2;
      ringProfile.push(new THREE.Vector2(RING_R + (c === 0 || c === 3 ? 1 : -1) * (RING_W - 0.028) + Math.cos(t) * 0.028, (c < 2 ? 1 : -1) * 0.082 + Math.sin(t) * 0.028));
    }
  ringProfile.push(ringProfile[0].clone());
  const rigs = [new THREE.Group(), new THREE.Group(), new THREE.Group()];
  rigs[0].add(new THREE.Mesh(new THREE.SphereGeometry(MAG_R, 128, 96), steel), ...hook(MAG_R));
  rigs[1].add(new THREE.Mesh(new THREE.LatheGeometry(ringProfile, 160), steel), ...[0, 1, 2].map((i) => rod(v3(Math.cos(i * 2.0944 + 0.5) * RING_R, 0.1, Math.sin(i * 2.0944 + 0.5) * RING_R), v3(0, 0.66, 0), 0.011)), new THREE.Mesh(new THREE.SphereGeometry(0.05, 40, 24).translate(0, 0.66, 0), steel), ...hook(0.7));
  rigs[2].add(...[-1, 1].map((x) => new THREE.Mesh(new THREE.SphereGeometry(PAIR_R, 96, 64).translate(x * PAIR_X, 0, 0), steel)), rod(v3(-PAIR_X, 0, 0), v3(PAIR_X, 0, 0), 0.03), new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 0.1, 48), steel), rod(v3(0, 0, 0), v3(0, 0.42, 0), 0.014), ...hook(0.42));
  magnet.add(...rigs);
  scene.add(magnet);

  // Casters
  const casters = bag.wing();
  const depthOnly = (vertex: string, u: Uniforms = {}) =>
    new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader: vertex, fragmentShader: 'precision highp float; out vec4 o; void main(){ o=vec4(1.); }', uniforms: u, side: THREE.DoubleSide, colorWrite: false });
  const fluidCaster = new THREE.Mesh(gridLo, depthOnly(GRID_VERT, { uPos }));
  fluidCaster.frustumCulled = false;
  fluidCaster.onBeforeRender = () => gridLo.setDrawRange(0, Infinity);
  const plain = depthOnly('void main(){ gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }');
  const magCaster = new THREE.Group();
  const rigCasters = rigs.map((r) => {
    const g = new THREE.Group();
    r.children.forEach((m) => g.add(new THREE.Mesh((m as THREE.Mesh).geometry, plain)));
    return g;
  });
  magCaster.add(...rigCasters);
  const filingCaster = new THREE.Mesh(needle, depthOnly(FILING_VERT, { ...U, uAxis: { value: axis } }));
  filingCaster.frustumCulled = false;
  const dropCaster = new THREE.InstancedMesh(dropMesh.geometry, depthOnly(PASS_VERT), drops.length + LOOSE);
  dropCaster.instanceMatrix = dropMesh.instanceMatrix;
  dropCaster.frustumCulled = false;
  casters.add(fluidCaster, magCaster, filingCaster, dropCaster);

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
  const push = new THREE.Vector3();
  for (let i = 0; i < SITES; i++) {
    const r = 0.105 * Math.sqrt(i + 0.5);
    const a = i * 2.39996;
    px[i] = Math.cos(a) * r;
    pz[i] = Math.sin(a) * r;
    seed[i] = rand();
    const y = 1 - (2 * i + 1) / SITES;
    dirs.push(new THREE.Vector3(Math.cos(a) * Math.sqrt(1 - y * y), y, Math.sin(a) * Math.sqrt(1 - y * y)).add(push.set(rand() - 0.5, rand() - 0.5, rand() - 0.5).multiplyScalar(0.22)).normalize());
  }
  // Let the urchin's spikes push each other apart, hardest when they are close, until most of them have six neighbours
  for (let n = 0; n < 120; n++)
    for (const a of dirs) {
      push.set(0, 0, 0);
      for (const b of dirs) {
        const d2 = a.distanceToSquared(b);
        if (d2 > 1e-9 && d2 < 0.2) push.addScaledVector(a, 1 / (d2 * d2)).addScaledVector(b, -1 / (d2 * d2));
      }
      a.add(push.multiplyScalar(0.00004).clampLength(0, 0.03)).normalize();
    }

  const mag = new THREE.Vector3(0.42, state.height, 0.1);
  const magV = new THREE.Vector3(0, 0, calm ? 0 : 0.35);
  const goal = new THREE.Vector3();
  const orbPos = new THREE.Vector3(0, 1.3, 0);
  const orbVel = new THREE.Vector3();
  const orbGoal = new THREE.Vector3(0, 1.3, 0);
  const lagPos = new THREE.Vector3(0, 1.3, 0);
  const morph = new Spring(twist ? 1 : 0, twist ? 1 : 0, 9, 5.6);
  let twisted = twist;
  let held = false;
  let touched = false;
  const poke = new THREE.Vector3();
  let pokeAmt = 0;
  let rig = state.magnet; // the one on the wire now, which trails the choice while it is swapped
  let lift = 0;
  let spin = 0.5;
  let spinV = 0.5;
  let fieldNow = state.field;
  let ripAt = 0;
  const ripple = (x: number, z: number, h: number) => ripples[(ripAt = (ripAt + 1) % ripples.length)].set(x, z, 0, h);

  const pulseHz = () => 0.35 + state.pulse * 5.5;

  const BODIES = [new THREE.Vector3(0.5, 0, 0), new THREE.Vector3(0.6, -0.27, 0), new THREE.Vector3(0.4, 0, 0.26)];

  /** Where the poles are, and how sharply the field falls away from each. */
  const RIGS = [
    { n: 1, drop: 0, reach: 1.1, power: 1.5, strength: 1, swell: 1, size: MAG_R },
    { n: SOURCES, drop: 0.3, reach: 0.4, power: 2.5, strength: 0.66, swell: 0.16, size: RING_R + 0.1 },
    { n: 2, drop: 0.13, reach: 0.62, power: 2, strength: 1.02, swell: 0.62, size: PAIR_X + PAIR_R },
  ];
  function placePoles() {
    const k = RIGS[rig];
    for (let i = 0; i < SOURCES; i++) {
      if (i >= k.n) {
        sources[i].w = 0;
        continue;
      }
      const a = rig === 1 ? (i / SOURCES) * Math.PI * 2 : spin + i * Math.PI;
      const r = rig === 0 ? 0 : rig === 1 ? RING_R : PAIR_X;
      sources[i].set(mag.x + Math.cos(a) * r, mag.y - k.drop, mag.z - Math.sin(a) * r, k.swell);
    }
  }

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
    mag.y = PIVOT.y - Math.sqrt(Math.max(1, len * len - rr * rr)) + lift;
    spinV += ((calm ? 0.2 : 0.55) + Math.hypot(magV.x, magV.z) * 1.1 - spinV) * dt * 0.8;
    spin += spinV * dt;
    placePoles();

    // Direct current holds the spikes still; alternating current makes them breathe
    const hz = pulseHz();
    fieldNow = state.field * (1 + 0.52 * smooth(0, 0.1, state.pulse) * Math.sin(time * hz * 6.2832));
    const k = RIGS[rig];
    const visc = lerp(9, 26, state.viscosity);
    const gap = Math.max(0.5, mag.y - LEVEL);
    const reach2 = (k.reach * (gap / 1.1)) ** 2;
    const space = 0.186;
    const near = space * 1.15;
    for (let i = 0; i < SITES; i++) {
      let fx = 0;
      let fz = 0;
      for (let j = 0; j < SITES; j++) {
        const dx = px[i] - px[j];
        if (dx > near || dx < -near) continue;
        const dz = pz[i] - pz[j];
        const d2 = dx * dx + dz * dz;
        if (d2 < near * near && j !== i) {
          const d = Math.sqrt(d2) + 1e-5;
          const f = ((1 - d / near) * 330) / d;
          fx += dx * f;
          fz += dz * f;
        }
      }
      // Drawn to whichever pole is closest, while every pole adds to the field
      let B = 0;
      let ax = 0;
      let az = 0;
      let aw = 1e-6;
      for (let q = 0; q < k.n; q++) {
        const tx = sources[q].x - px[i];
        const tz = sources[q].z - pz[i];
        const d2 = tx * tx + tz * tz;
        const w = Math.exp(-3.4 * Math.sqrt(d2));
        B += Math.pow(1 + d2 / reach2, -k.power);
        ax += tx * w;
        az += tz * w;
        aw += w;
      }
      ax /= aw;
      az /= aw;
      const g = (13 * state.field) / (1 + Math.hypot(ax, az) * 0.8);
      fx += ax * g;
      fz += az * g;
      const r = Math.hypot(px[i], pz[i]);
      const lim = DISH - 0.12;
      if (r > lim) {
        fx -= (px[i] / r) * (r - lim) * 900;
        fz -= (pz[i] / r) * (r - lim) * 900;
      }
      vx[i] += (fx - vx[i] * visc) * dt;
      vz[i] += (fz - vz[i] * visc) * dt;
      px[i] += vx[i] * dt;
      pz[i] += vz[i] * dt;
      B *= fieldNow * k.strength * (1.1 / gap);
      const goalA = 0.62 * Math.sqrt(Math.max(0, B - 0.2)) * (0.92 + 0.16 * seed[i]) * (0.3 + 0.78 * B);
      ampV[i] += ((goalA - amp[i]) * 210 - ampV[i] * lerp(11, 26, state.viscosity)) * dt;
      amp[i] += ampV[i] * dt;

      const n = dirs[i];
      const axis = n.x * Math.sin(time * 0.17) * 0.5 + n.y * 0.86 + n.z * Math.cos(time * 0.17) * 0.5;
      const shape = rig === 0 ? 0.13 * axis * axis : rig === 1 ? 0.2 * (1 - n.y * n.y) ** 2 - 0.05 : 0.19 * n.x * n.x - 0.02;
      const dent = pokeAmt > 0.001 ? Math.exp((n.dot(poke) - 1) * 9) * pokeAmt : 0;
      const goalO = (0.25 + shape + 0.03 * Math.sin(time * 1.5 + seed[i] * 6.28)) * lerp(0.2, 1.08, clamp(fieldNow, 0, 1.6)) * (0.88 + 0.24 * seed[i]) - dent * 0.34;
      orbV[i] += ((goalO - orbAmp[i]) * 120 - orbV[i] * lerp(4.5, 16, state.viscosity)) * dt;
      orbAmp[i] += orbV[i] * dt;
    }
    for (const q of ripples) q.z += dt;
    pokeAmt *= Math.exp(-dt * 7);

    // The urchin
    const home = held && twisted ? orbGoal : orbHome.set(0, 1.3 + Math.sin(time * 0.8) * 0.04, 0);
    const stiff = held ? 60 : 7;
    const damp = held ? 11 : 2.6;
    orbVel.addScaledVector(orbDelta.copy(home).sub(orbPos), stiff * dt).multiplyScalar(Math.exp(-damp * dt));
    orbPos.addScaledVector(orbVel, dt);
    lagPos.lerp(orbPos, 1 - Math.exp(-dt * 7));
    lag.copy(orbPos).sub(lagPos).multiplyScalar(2.6).clampLength(0, 1.1);
  }
  const orbHome = new THREE.Vector3();
  const orbDelta = new THREE.Vector3();

  // Swing it hard enough and some of it comes off. What is thrown off the pool falls back in,
  // or lands on the stone and dries. What is thrown off the urchin hangs there, and is pulled home.
  const before = new THREE.Vector3();
  const pull = new THREE.Vector3();
  let rest = 0;
  function shed(from: THREE.Vector3, v: THREE.Vector3, size: number) {
    const d = loose.reduce((a, b) => (b.s === 0 || (a.s > 0 && b.age > a.age) ? b : a));
    d.p.copy(from);
    d.v.copy(v);
    d.s = size;
    d.age = 0;
    d.down = false;
    rest = 0.045;
  }
  function fling(dt: number) {
    rest -= dt;
    const T = U.uT.value as number;
    const v = twisted ? orbVel : magV;
    pull.copy(v).sub(before).divideScalar(Math.max(dt, 1e-3));
    before.copy(v);
    if (held && rest < 0 && (T === 0 || T === 1)) {
      if (twisted && pull.length() > 26) {
        // Left behind, on the side it is being pulled away from
        const dir = pull.normalize().negate().add(at.set(rand() - 0.5, rand() - 0.5, rand() - 0.5).multiplyScalar(1.1)).normalize();
        shed(at.copy(orbPos).addScaledVector(dir, 0.72), dir.clone().multiplyScalar(0.7 + 0.9 * rand()).addScaledVector(orbVel, 0.35), 0.034 + 0.062 * rand() ** 2);
      } else if (!twisted && Math.hypot(magV.x, magV.z) > 3.6) {
        const i = amp.reduce((a, h, k) => (h * (0.5 + rand()) > amp[a] ? k : a), 0);
        if (amp[i] > 0.12) shed(at.set(px[i], LEVEL + amp[i] * 1.1, pz[i]), new THREE.Vector3(magV.x * 0.34 + rand() - 0.5, 1.5 + 1.3 * rand(), magV.z * 0.34 + rand() - 0.5), 0.024 + 0.034 * rand());
      }
    }
    for (const d of loose) {
      if (d.s === 0) continue;
      d.age += dt;
      if (T > 0.5) {
        pull.copy(orbPos).sub(d.p);
        const far = pull.length();
        d.down = false;
        d.v.addScaledVector(pull, (2.1 * dt) / Math.max(far, 0.4)).multiplyScalar(Math.exp(-dt * 0.55));
        d.p.addScaledVector(d.v, dt);
        if (far < 0.66 && d.age > 0.5) {
          poke.copy(pull).negate().normalize();
          pokeAmt = Math.max(pokeAmt, Math.min(0.6, d.s * 9));
          d.s = 0;
        }
        continue;
      }
      if (d.down) {
        d.s *= Math.exp(-dt * Math.max(0, d.age - 3) * 0.5);
        if (d.s < 0.003) d.s = 0;
        continue;
      }
      d.v.y -= 9.8 * dt;
      d.p.addScaledVector(d.v, dt);
      const r = Math.hypot(d.p.x, d.p.z);
      // The wall of the dish is there to stop this sort of thing
      if (d.p.y < 0.46 && Math.abs(r - DISH) < 0.09) {
        const out = (d.v.x * d.p.x + d.v.z * d.p.z) / r;
        d.v.x -= ((1.3 * out) / r) * d.p.x;
        d.v.z -= ((1.3 * out) / r) * d.p.z;
      }
      if (r < DISH && d.p.y < LEVEL) {
        ripple(d.p.x, d.p.z, 0.006 + d.s * 0.35);
        d.s = 0;
      } else if (d.p.y < 0.006) {
        d.p.y = 0.004;
        d.down = true;
        d.age = 0;
      }
    }
  }

  const m4 = new THREE.Matrix4();
  const quat = new THREE.Quaternion();
  const sc = new THREE.Vector3();
  const at = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  const TINY = new THREE.Vector3(1e-4, 1e-4, 1e-4);

  // Every cell of the surface, as a patch of the pool and as a patch of the sphere
  const cells = Array.from({ length: CELLS * CELLS }, (_, c) => {
    const corner: { x: number; z: number; n: THREE.Vector3 }[] = [];
    for (let j = 0; j <= 4; j++)
      for (let i = 0; i <= 4; i++) {
        const u = (((c % CELLS) + i / 4) / CELLS) * 2 - 1;
        const v = ((Math.floor(c / CELLS) + j / 4) / CELLS) * 2 - 1;
        let rho = 0;
        let phi = 0;
        if (Math.abs(u) > Math.abs(v)) [rho, phi] = [u, (Math.PI / 4) * (v / u)];
        else if (v !== 0) [rho, phi] = [v, Math.PI / 2 - (Math.PI / 4) * (u / v)];
        const dx = rho * Math.cos(phi);
        const dz = rho * Math.sin(phi);
        const l = Math.hypot(dx, dz) || 1;
        const th = Math.PI * Math.min(1, l);
        corner.push({ x: dx * DISH, z: dz * DISH, n: new THREE.Vector3((Math.sin(th) * dx) / l, Math.cos(th), (Math.sin(th) * dz) / l) });
      }
    const x = corner.reduce((a, k) => a + k.x, 0) / 25;
    const z = corner.reduce((a, k) => a + k.z, 0) / 25;
    const n = corner.reduce((a, k) => a.add(k.n), new THREE.Vector3()).normalize();
    return { x, z, n, r: Math.max(...corner.map((k) => Math.hypot(k.x - x, k.z - z))) + 0.012, a: Math.max(...corner.map((k) => k.n.distanceTo(n))) + 0.012 };
  });
  const REACH = 0.172;
  function sort(pool: boolean, orb: boolean) {
    for (let c = 0; c < cells.length; c++) {
      const k = cells[c];
      const cx = c % CELLS;
      const cy = Math.floor(c / CELLS);
      let o = (cy * CELLS * (PER_CELL / 4) + cx * (PER_CELL / 4)) * 4;
      let m = 0;
      if (pool) {
        const reach = k.r + REACH;
        for (let i = 0; i < SITES && m < PER_CELL; i++) {
          const dx = px[i] - k.x;
          const dz = pz[i] - k.z;
          if (amp[i] > 0.0008 && dx * dx + dz * dz < reach * reach) cellData[o + m++] = i;
        }
        if (m < PER_CELL) cellData[o + m] = 255;
        if (m < PER_CELL) cellData[o + (m | 3)] = 255;
      }
      if (!orb) continue;
      o += CELLS * CELLS * (PER_CELL / 4) * 4;
      m = 0;
      const reach = (k.a + 0.268) ** 2;
      for (let i = 0; i < SITES && m < PER_CELL; i++) if (dirs[i].distanceToSquared(k.n) < reach) cellData[o + m++] = i;
      if (m < PER_CELL) cellData[o + m] = cellData[o + (m | 3)] = 255;
    }
    cellTex.needsUpdate = true;
  }

  function upload(time: number) {
    const lifted = U.uT.value as number;
    U.uTop.value = LEVEL + 0.12 + Math.max(...amp);
    sort(lifted < 1, lifted > 0);
    for (let i = 0; i < SITES; i++) {
      const o = i * 4;
      siteData[o] = px[i];
      siteData[o + 1] = pz[i];
      siteData[o + 2] = Math.max(0, amp[i]);
      siteData[o + 3] = lerp(0.17, 0.142, smooth(0.05, 0.5, amp[i]));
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
    loose.forEach((d, i) => {
      const fast = Math.min(0.5, d.v.length() * 0.09);
      const w = 0.16 * Math.exp(-d.age * 0.9) * Math.sin(d.age * 17 + i);
      if (d.down) sc.set(d.s * 1.5, d.s * 0.5, d.s * 1.4), quat.identity();
      else sc.set(1 - fast * 0.4 + w, 1 + fast - w, 1 - fast * 0.4 + w).multiplyScalar(d.s * smooth(0, 0.07, d.age)), quat.setFromUnitVectors(up, d.v.lengthSq() > 1e-6 ? at.copy(d.v).normalize() : up);
      dropMesh.setMatrixAt(drops.length + i, m4.compose(d.p, quat, sc.max(TINY)));
    });
    dropMesh.instanceMatrix.needsUpdate = true;
    dropMesh.visible = dropCaster.visible = T > 0.4 || loose.some((d) => d.s > 0);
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
    fling(dt);
    morph.target = twisted ? 1 : 0;
    const T = clamp(morph.step(dt), 0, 1);
    U.uT.value = T > 0.995 ? 1 : T < 0.004 ? 0 : T;
    U.uTime.value = time;
    U.uFilm.value = state.film;
    (U.uMag.value as THREE.Vector3).copy(mag);
    (U.uOrb.value as THREE.Vector3).copy(orbPos);

    // Changing magnets: up out of frame, and down again as something else
    if (rig !== state.magnet && !twisted) {
      lift += (0.6 + lift * 3.4) * dt * 2.2;
      if (lift > 4.6) rig = state.magnet;
    } else {
      if (twisted) rig = state.magnet;
      const was = lift;
      lift = Math.max(0, lift - (0.05 + lift * 2.6) * dt * 1.5);
      if (was > 0.25 && lift <= 0.25) ripple(mag.x, mag.z, 0.03);
    }
    U.uKind.value = rig;
    U.uMagR.value = rig === 2 ? PAIR_R : MAG_R;
    U.uField.value = fieldNow;
    axis.set(Math.sin(time * 0.17) * 0.5, 0.86, Math.cos(time * 0.17) * 0.5).normalize();
    bodyShape.lerp(BODIES[state.magnet], 1 - Math.exp(-dt * 3.5));

    // The wire lets go and slides up out of frame as gravity fades.
    const gone = smooth(0.0, 0.55, T);
    magnet.position.copy(mag).lerp(orbPos, smooth(0.1, 0.6, T) * (rig ? 0 : 1));
    magnet.position.y -= RIGS[rig].drop - (rig ? gone * 6 : 0);
    quat.setFromUnitVectors(up, at.copy(PIVOT).setY(PIVOT.y + lift).sub(mag).normalize());
    magnet.quaternion.copy(quat);
    if (rig === 2) magnet.quaternion.multiply(quat.setFromAxisAngle(up, spin));
    rigs.forEach((r, i) => (r.visible = rigCasters[i].visible = i === rig && T < (rig ? 0.7 : 0.8)));
    const parts = rigs[0].children;
    parts[1].visible = parts[2].visible = T < 0.75;
    parts[3].position.y = rigCasters[0].children[3].position.y = gone * 9;
    parts[3].visible = gone < 0.99;
    magCaster.position.copy(magnet.position);
    magCaster.quaternion.copy(magnet.quaternion);
    magCaster.visible = rigs[rig].visible;
    stain.visible = T > 0.3;

    upload(time);
    posPass.render(renderer, posRT);
    shapePass.render(renderer, shapeRT);
    shadow.render(renderer, casters);

    if (rigs[rig].visible && lift < 3.5) {
      const lo = liquidLo.material as THREE.ShaderMaterial;
      live.position.copy(magnet.position);
      magnet.visible = false;
      renderer.autoClear = true;
      lo.visible = true;
      live.update(renderer, scene);
      renderer.autoClear = false;
      magnet.visible = true;
    }

    // As the magnet goes up the camera looks up after it and stands back, or it would leave by the top of the frame.
    // An upright screen has room to spare up there.
    const high = smooth(1.3, 2.1, state.height) * smooth(0.7, 1.3, camera.aspect);
    orbit.target.y = lerp(0.22 + 0.36 * high, 0.66, smooth(0, 1, T));
    orbit.back = lerp(1 + 0.12 * high, 1, smooth(0, 1, T));
    orbit.step(dt);
    at.set(mag.x * 0.8, 0.4, mag.z * 0.8 + 0.7);
    const near = lerp(camera.position.distanceTo(at), camera.position.distanceTo(orbPos) - 0.62, T);
    look.focus += (near - look.focus) * (1 - Math.exp(-dt * 6));
    look.aperture = lerp(0.034, 0.024, T);
    look.exposure = state.exposure;
  }

  if (twist) for (let i = 0; i < 240; i++) simulate(1 / 120, i / 120);
  else for (let i = 0; i < 200; i++) simulate(1 / 120, 0);

  const plane = new THREE.Plane();
  const hit = new THREE.Vector3();
  /** What the pointer is over, if anything can be done about it. */
  const over = (ray: THREE.Ray) => {
    if (twisted) return ray.distanceToPoint(orbPos) < 1.05 ? 'grab' : '';
    if (ray.distanceToPoint(magnet.position) < RIGS[rig].size * 1.3 + 0.1) return 'grab';
    plane.setFromNormalAndCoplanarPoint(up, at.set(0, LEVEL, 0));
    return ray.intersectPlane(plane, hit) && Math.hypot(hit.x, hit.z) < DISH ? 'touch' : '';
  };
  function pointer(p: PointerInfo) {
    if (p.type === 'move' && !held) canvas.dataset.cursor = over(p.ray);
    if (p.type === 'down') {
      const c = twisted ? orbPos : magnet.position;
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
        if (near > RIGS[rig].size * 1.3 + 0.1) {
          // Pressing the pool calls the magnet over
          plane.setFromNormalAndCoplanarPoint(up, at.set(0, LEVEL, 0));
          if (!p.ray.intersectPlane(plane, hit) || Math.hypot(hit.x, hit.z) > DISH) return false;
          grab.set(0, 0, 0);
          floorDrag = true;
          ripple(hit.x, hit.z, 0.034);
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

  orbit.target.y = twist ? 0.66 : 0.22;
  orbit.snap();
  look.focus = camera.position.distanceTo(at.set(0, twist ? 1.3 : 0.4, 0.65));

  return {
    scene,
    camera,
    look,
    modes: [{ label: 'Magnet', options: ['Ball', 'Ring', 'Pair'], get: () => state.magnet, set: (i) => (state.magnet = i) }],
    controls: [
      {
        kind: 'dial',
        label: 'Window direction',
        get: () => state.azimuth,
        set: (v) => {
          state.azimuth = v;
          sunDirty = true;
        },
      },
      { kind: 'wheel', label: 'Magnet height', ends: ['Low', 'High'], min: 1.16, max: 2.1, get: () => state.height, set: (v) => (state.height = v), read: (v) => `${((v - LEVEL - 0.4) * 22).toFixed(0)} mm` },
      { kind: 'knob', label: 'Field', min: 0.2, max: 1.4, get: () => state.field, set: (v) => (state.field = v), read: (v) => `${Math.round(v * 420)} mT` },
      { kind: 'knob', label: 'Pulse', min: 0, max: 1, get: () => state.pulse, set: (v) => (state.pulse = v), read: (v) => (v < 0.01 ? 'DC' : `${pulseHz().toFixed(1)} Hz`) },
      { kind: 'knob', label: 'Oil film', min: 0, max: 1, get: () => state.film, set: (v) => (state.film = v) },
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
          ripple(orbPos.x, orbPos.z, 0.07);
        }
      },
    },
    params: [
      { key: 'field', get: () => state.field, set: (v) => (state.field = v), min: 0.2, max: 1.4 },
      { key: 'oilFilm', get: () => state.film, set: (v) => (state.film = v) },
      { key: 'viscosity', get: () => state.viscosity, set: (v) => (state.viscosity = v) },
      { key: 'pulse', get: () => state.pulse, set: (v) => (state.pulse = v), min: 0, max: 1 },
      { key: 'magnetHeight', get: () => state.height, set: (v) => (state.height = v), min: 1.16, max: 2.1 },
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
    scroll: (p, d) => {
      if (twisted || p.ray.distanceToPoint(magnet.position) > RIGS[rig].size * 1.3 + 0.1) return false;
      state.height = clamp(state.height - d * 0.0012, 1.16, 2.1);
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
