import * as THREE from 'three';
import { FACE_DIR, NOISE } from '../../core/glsl';
import { Bag, Pass, SkyBake, Spring, clamp, filmLUT, lerp, rng, smooth, type Uniforms } from '../../core/gpu';
import { Orbit } from '../../core/orbit';
import { defaultLook } from '../../core/post';
import type { Demo, DemoContext, PointerInfo } from '../../core/types';
import { HOLE, RIP, Shards, Spray } from './burst';
import { growFerns } from './ferns';
import { AURORA, HOURS, SKY } from './sky';

/*
 * A soap bubble on snow, backlit.
 *
 * The film's colour is thin-film interference, integrated over the visible
 * spectrum. Its thickness is a liquid of its own: it lives in a cube map, thin
 * soap rises, thick soap sinks, and a crowd of point vortices stirs it, some of
 * them made by your finger. The bubble rings like a drop: each spherical harmonic
 * is a spring at its Rayleigh frequency. Freezing grows branching ice ferns from
 * nuclei that first drift around the film, the way they do in a snow globe. Every
 * fern stores the time its tips arrived, so growth is a threshold.
 */

const NUCLEI = 24;
const TAPS = 5;
const REACH = 0.95; // radians covered by one fern
const FIELD = 12; // world size of the baked snow
const SINK = 0.065; // how far the bubble settles into the snow
const WANDER = 13; // vortices that roam by themselves
const VORT = WANDER + 6; // and three pairs for the finger
const CORE = 1.011;
const FLOW_SIZE = 512;
const FLOW_STEP = 1 / 9;

const HEAD = /* glsl */ `
precision highp float; precision highp sampler2D; precision highp samplerCube;
${NOISE}
${SKY}
uniform samplerCube uEnv; uniform sampler2D uHeight; uniform float uIce,uR,uSoft,uThere; uniform vec3 uCenter,uDrift;
const float FIELD=${FIELD.toFixed(1)};
float H(vec2 p){ return textureLod(uHeight,p/FIELD+.5,0.).r; }
`;

const HEIGHT = /* glsl */ `
precision highp float; in vec2 vUv; out vec4 o; ${NOISE}
void main(){
  vec2 p=(vUv-.5)*${FIELD.toFixed(1)}; float r=length(p);
  float m=(fbm3(p*.62+vec2(2.3,8.1))-.44)*.62; m+=(fbm3(p*2.3+5.)-.44)*.13; m+=(fbm3(p*8.+3.)-.44)*.030; m+=(fbm(p*31.)-.47)*.012;
  float open=smoothstep(.25,1.9,r); m*=.16+.84*open; m+=.055*exp(-sq((r-.62)/.17))*(.6+.8*vnoise(p*3.));
  m-=.05*smoothstep(1.,4.,p.y); // stay clear of the lens
  vec2 e=smoothstep(vec2(6.),vec2(4.6),abs(p)); o=vec4(m*e.x*e.y,0.,0.,1.);
}`;

const SNOW_VERT = /* glsl */ `
precision highp sampler2D; uniform sampler2D uHeight; out vec3 vP;
void main(){ vP=position; vP.y=textureLod(uHeight,position.xz/${FIELD.toFixed(1)}+.5,0.).r; gl_Position=projectionMatrix*viewMatrix*vec4(vP,1.); }
`;

const SNOW = /* glsl */ `
vec3 grain(vec3 p,float s,out float id){ vec3 i=floor(p*s),f=fract(p*s); float b=9.; vec3 bi=i;
  for(int z=-1;z<=1;z++) for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){ vec3 g=vec3(x,y,z); vec3 h=hash33(i+g); vec3 r=g+h-f; float d=dot(r,r); if(d<b){ b=d; bi=i+g; } }
  id=b; return hash33(bi+17.)*2.-1.; }
// Sunlight that gets through (or around) the bubble before it reaches the snow
vec3 bubbleShade(vec3 p){
  vec3 d=(uCenter-p)/uR; float t=dot(d,uSun); if(t<0.) return vec3(1.); float b=length(d-uSun*t);
  vec3 clear=vec3(1.)-vec3(.10,.09,.07)-.55*smoothstep(.80,.985,b); vec3 ice=vec3(.40,.47,.58)-.25*smoothstep(.75,.98,b);
  ice+=.22*(fbm3(vec2(atan(d.y,d.x)*3.,b*7.))-.45);
  vec3 k=mix(clear,ice,uIce); k+=vec3(.9,.8,.7)*exp(-sq((b-1.02)/.022))*(1.-.6*uIce);
  return mix(vec3(1.),k,uThere*(1.-smoothstep(.99,1.03,b)*step(1.03,b)));
}
vec3 snowLit(vec3 p,vec3 V){
  float e=.012; vec2 q=p.xz; float hx=H(q+vec2(e,0.))-H(q-vec2(e,0.)), hz=H(q+vec2(0.,e))-H(q-vec2(0.,e));
  vec3 n=normalize(vec3(-hx,2.*e,-hz)); float dist=length(cameraPosition-p);
  float id1,id2; vec3 g1=grain(p,38.,id1), g2=grain(p,92.,id2);
  float fine=smoothstep(16.,4.,dist);
  vec3 ng=normalize(n+(g1*.34+g2*.30)*fine);
  // Low sun: every ridge throws a shadow
  float sh=1.; float t=.03; for(int i=0;i<14;i++){ vec3 s=p+uSun*t; float h=s.y-H(s.xz); sh=min(sh,smoothstep(-.035,.02,h/ (t*.10+.02)*.02+h)); t*=1.38; }
  float nl=dot(ng,uSun); float wrap=max((nl+.30)/1.30,0.); wrap*=wrap;
  float toward=max(dot(-V,uSun),0.);
  sh=mix(sh,.8,uSoft); vec3 st=sunTint()*uKey; vec3 bs=mix(bubbleShade(p),vec3(1.),uSoft*.8);
  float pocket=mix(.72,1.12,smoothstep(.05,.7,id1))*mix(.85,1.08,smoothstep(.05,.6,id2));
  vec3 sun=st*sh*bs*(wrap*1.05+.10+.55*pow(toward,3.)*(.35+.65*wrap));
  float r=length(p.xz-uCenter.xz)/uR; float ao=1.-uThere*(mix(.16,.55,uIce)*exp(-sq(r/.52))+mix(.03,.12,uIce)*exp(-r*.9)); // a soap film hardly shades anything
  vec3 amb=textureLod(uEnv,normalize(n+vec3(0.,.4,0.)),7.).rgb*vec3(.72,.92,1.30)*.78*ao;
  // Light that entered the snow elsewhere and leaked back out, bluer the further it went
  vec3 leak=st*vec3(.028,.050,.085)*(.6+.4*bs);
  vec3 c=vec3(.88,.92,.97)*(sun+amb+leak)*pocket;
  // Crystal faces that happen to line up
  vec3 hv=normalize(uSun+V); float tw=0.;
  float a1=dot(normalize(g1+n*.4),hv), a2=dot(normalize(g2+n*.4),hv);
  tw+=smoothstep(.978,.998,a1)*smoothstep(.30,.05,id1)*9.; tw+=smoothstep(.985,.999,a2)*smoothstep(.34,.05,id2)*16.;
  c+=st*bs*(.25+.75*sh)*tw*fine*.55;
  // Frozen bubble glows onto the snow around it
  c+=st*vec3(1.,.8,.7)*uIce*uThere*.058*exp(-r*1.7);
  // A wind lifts the loose top layer and runs it along the surface in ropes
  float gale=abs(uDrift.z); if(gale>.12){ vec2 k=vec2(p.x-uDrift.x*1.3,p.z*3.4+.5*sin(p.x*.8+uTime*.3)); float veil=smoothstep(.50,.80,fbm(k*vec2(.7,1.)))*smoothstep(.12,.8,gale); c=mix(c,amb*1.35+st*(.10+.30*pow(toward,4.)),veil*.55); }
  vec3 d=-V; vec3 far_=snowFar(vec3(d.x,min(d.y,0.),d.z),dot(normalize(d.xz),normalize(uSun.xz)));
  return mix(c,far_,smoothstep(3.2,9.5,length(p.xz)));
}
`;

/** How the film moves, shared by the pass that advances it and the shader that draws it. */
const FLOW = /* glsl */ `
uniform vec4 uVort[${VORT}]; uniform vec3 uSpin; uniform samplerCube uFlow; uniform float uRise;
// Soap drains downward, so a film left alone is thin above and thick below
float rest(float y){ return .05+.70*pow(max(.5-.5*y,0.),1.05); }
vec3 drift(vec3 p){
  vec3 u=cross(uSpin,p); for(int i=0;i<${VORT};i++){ vec4 c=uVort[i]; u+=cross(c.xyz,p)*(c.w/(${CORE}-dot(c.xyz,p))); }
  // Thin film floats, but as whole patches. If every point rose at a speed of its own, each soft edge would steepen into a cliff.
  return u+(vec3(0.,1.,0.)-p*p.y)*(rest(p.y)-textureLod(uFlow,p,4.6).r)*uRise; }
vec3 upstream(vec3 p,float t){ vec3 m=normalize(p-drift(p)*t*.5); return normalize(p-drift(m)*t); }
`;

const FLOW_START = /* glsl */ `
precision highp float; precision highp samplerCube; in vec2 vUv; out vec4 o; uniform int uFace; ${NOISE} ${FACE_DIR} ${FLOW}
void main(){ vec3 p=faceDir(vUv,uFace); vec3 q=vec3(p.x,p.y*1.9,p.z); vec3 w=vec3(fbm(q*1.5+vec3(0.,0.,3.)),fbm(q*1.5+vec3(5.2,0.,1.3)),fbm(q*1.5+vec3(2.1,7.7,0.)))-.45;
  float n=fbm(q*1.9+w*2.6)-.46; o=vec4(clamp(rest(p.y)+n*.75+(fbm(q*6.+w*5.)-.46)*.16,.02,1.),0.,0.,1.); }`;

const FLOW_NEXT = /* glsl */ `
precision highp float; precision highp samplerCube; in vec2 vUv; out vec4 o; uniform int uFace; uniform float uStep,uTime,uFeed; ${NOISE} ${FACE_DIR} ${FLOW}
void main(){ vec3 p=faceDir(vUv,uFace); float h=textureLod(uFlow,upstream(p,uStep),0.).r;
  h+=(rest(p.y)-h)*uStep*.08*uFeed; h+=(fbm(p*3.4+vec3(0.,uTime*.12,0.))-.468)*uStep*.42*uFeed;
  // Where the film meets the snow it pinches, and lets go of thin patches that float up through the rest
  float a=atan(p.z,p.x); float plume=smoothstep(.56,.74,vnoise(vec2(cos(a),sin(a))*2.6+vec2(uTime*.13,-uTime*.09)))*smoothstep(-.62,-.86,p.y); h=mix(h,.17+.16*vnoise(p*5.+uTime*.2),clamp(plume*uStep*2.2*uFeed,0.,1.));
  o=vec4(clamp(h,.015,1.),0.,0.,1.); }`;

const FILM = /* glsl */ `
uniform sampler2D uFilmLut,uFern; uniform float uThick,uGrow,uTau; uniform vec4 uNuc[${NUCLEI}],uTap[${TAPS}]; uniform vec3 uNucT[${NUCLEI}],uTapT[${TAPS}]; uniform mat3 uTurn;
uniform float uSH[21]; uniform vec3 uLean;
float bump(vec3 p){
  float x=p.x,y=p.y,z=p.z,x2=x*x,y2=y*y,z2=z*z; float s=0.;
  s+=uSH[0]*1.09*x*z+uSH[1]*1.09*z*y+uSH[2]*.315*(3.*y2-1.)+uSH[3]*1.09*x*y+uSH[4]*.546*(x2-z2);
  s+=uSH[5]*.59*z*(3.*x2-z2)+uSH[6]*2.89*x*z*y+uSH[7]*.457*z*(5.*y2-1.)+uSH[8]*.373*y*(5.*y2-3.)+uSH[9]*.457*x*(5.*y2-1.)+uSH[10]*1.445*y*(x2-z2)+uSH[11]*.59*x*(x2-3.*z2);
  s+=uSH[12]*2.5*x*z*(x2-z2)+uSH[13]*1.77*z*y*(3.*x2-z2)+uSH[14]*.946*x*z*(7.*y2-1.)+uSH[15]*.669*z*y*(7.*y2-3.)+uSH[16]*.106*(35.*y2*y2-30.*y2+3.)+uSH[17]*.669*x*y*(7.*y2-3.)+uSH[18]*.473*(x2-z2)*(7.*y2-1.)+uSH[19]*1.77*x*y*(x2-3.*z2)+uSH[20]*.626*(x2*(x2-3.*z2)-z2*(3.*x2-z2));
  return s;
}
`;

/** The skin itself, wet or frozen. `gTilt` turns it, for the pieces that have come away. */
const SKIN = /* glsl */ `
mat3 gTilt=mat3(1.); vec3 gWhere;
void basis(vec3 n,out vec3 u,out vec3 v){ u=normalize(abs(n.y)<.98?cross(vec3(0.,1.,0.),n):cross(vec3(1.,0.,0.),n)); v=cross(n,u); }
vec3 skin(vec3 p){ vec3 u,v; basis(p,u,v); float e=.02; float b=bump(p);
  float du=(bump(normalize(p+u*e))-b)/e, dv=(bump(normalize(p+v*e))-b)/e; return normalize(p-u*du-v*dv); }
vec3 envAt(vec3 p,vec3 R,float lod){
  vec3 c=textureLod(uEnv,R,lod).rgb;
  if(R.y<0.){ float t=max(p.y,.02)/max(-R.y,.02); vec2 h=p.xz+R.xz*t; float r=length(h)/uR; c*=1.-.5*exp(-r*r*2.2); c+=sunTint()*uKey*.031*exp(-t); }
  return c;
}
float gGrain;
// x: ridge height, y: coverage, zw: slope in the tangent frame returned through u and v
vec4 ice(vec3 p,out vec3 u,out vec3 v){
  vec3 own=uTurn*p; float b1=1e3,b2=1e3; int id=0; float n=(fbm3(own.xy*5.+own.z*4.)-.45)*.10;
  for(int i=0;i<${NUCLEI};i++){ float t=acos(clamp(dot(p,uNuc[i].xyz),-1.,1.))+uNuc[i].w; if(t<b1){ b2=b1; b1=t; id=i; } else b2=min(b2,t); }
  vec4 c=uNuc[id]; u=uNucT[id]; float grow=uGrow; float tile=float(id);
  for(int i=0;i<${TAPS};i++){ if(uTap[i].w<0.) continue; float a=acos(clamp(dot(p,uTap[i].xyz),-1.,1.)); if(a<.46+n){ c=vec4(uTap[i].xyz,0.); u=uTapT[i]; grow=min(uGrow,uTap[i].w); b1=a; b2=.92+n*2.-a; tile=float(i)+1.7; } }
  gGrain=.62+.76*hash11(tile*3.7+1.3);
  v=cross(c.xyz,u); float a=acos(clamp(dot(p,c.xyz),-1.,1.)); vec2 q=vec2(dot(p,u),dot(p,v)); q=q/max(length(q),1e-5)*a/${REACH.toFixed(2)};
  u=normalize(u-p*dot(u,p)); v=normalize(v-p*dot(v,p));
  vec2 cell=vec2(mod(floor(tile),2.),mod(floor(tile*.5),2.)); vec2 uv=(clamp(q,-.985,.985)*.5+.5+cell)*.5;
  float px=max(length(dFdx(p)),length(dFdy(p)))*1024./(2.*${REACH.toFixed(2)}); float lod=clamp(log2(max(px,1e-3)),0.,5.);
  vec2 T=textureLod(uFern,uv,lod).rg; float e=1.2/2048.*exp2(lod);
  float gx=textureLod(uFern,uv+vec2(e,0.),lod).r-textureLod(uFern,uv-vec2(e,0.),lod).r, gy=textureLod(uFern,uv+vec2(0.,e),lod).r-textureLod(uFern,uv-vec2(0.,e),lod).r;
  float arrive=(1.-T.g)*1.45*${REACH.toFixed(2)}+c.w; float on=smoothstep(.0,.035,grow-arrive)*step(.01,T.g);
  float fill=smoothstep(.0,.16,grow-(a*1.22+c.w+.10+n)); float edge=smoothstep(.022,.0,b2-b1)*fill;
  float ridge=T.r*on; vec2 g=vec2(gx,gy)*on; float film=fill*(.07+.24*fbm3(own.xy*31.+own.z*23.));
  return vec4(max(ridge,film*.5+edge*.55),clamp(max(on*(.10+1.1*T.r),film)+edge*.30,0.,1.),g);
}
vec4 layer(vec3 p,vec3 N,vec3 rd,bool back){
  vec2 tear=torn(p); if(tear.x<=0.) return vec4(0.);
  vec3 V=-rd; float nv=clamp(abs(dot(N,V)),.02,1.); vec3 wp=gWhere;
  float t=clamp(uThick*textureLod(uFlow,upstream(p,uTau),0.).r*(1.+2.6*tear.y),.008,1.); vec3 R=reflect(rd,N);
  vec3 film=texture(uFilmLut,vec2(nv,t)).rgb; film=max(mix(vec3(dot(film,vec3(.2126,.7152,.0722))),film,1.3),0.);
  vec3 c=film*envAt(wp,R,4.*smoothstep(.2,.02,nv))*2.9; // the rim squeezes the whole horizon into a few pixels
  float a=clamp(dot(film,vec3(.33)),0.,1.)*1.15;
  if(uGrow>0.){
    vec3 u,v; vec4 k=ice(p,u,v); u=gTilt*u; v=gTilt*v; vec3 pw=gTilt*p;
    if(k.y>.002){
      vec3 st=sunTint()*uKey*.19; vec3 ni=normalize(N*(back?-1.:1.)-(u*k.z+v*k.w)*2.6*(back?-1.:1.)); if(dot(ni,V)<.05) ni=normalize(ni+V*(.05-dot(ni,V)));
      float path=1.-exp(-(k.y*1.5+.05)/(nv*.8+.14));
      float fs=max(dot(rd,uSun),0.); float lit=smoothstep(-1.15,1.05,dot(pw,normalize(uSun+vec3(0.,.35,0.)))+.55*dot(ni,uSun)-.45*dot(pw,vec3(-uSun.z,0.,uSun.x))); float hg=.22+3.4*pow(fs,9.)+1.1*pow(fs,2.);
      vec3 scat=st*hg*(.03+1.75*lit*lit*lit)*gGrain*1.7+textureLod(uEnv,ni,6.).rgb*vec3(.60,.95,1.55)*1.25;
      vec3 through=textureLod(uEnv,normalize(refract(rd,ni,1./1.31)+rd*.15),1.6).rgb;
      float F=.03+.97*pow(1.-clamp(dot(ni,V),0.,1.),5.);
      vec3 spec=envAt(wp,reflect(rd,ni),1.2)*F;
      vec3 hv=normalize(uSun+V); float gl=pow(max(dot(ni,hv),0.),70.)*4.5*k.x;
      // Facets, each with a tilt of its own, that flash as you move
      vec3 fc=hash33(floor(uTurn*p*96.)+3.)*2.-1.; gl+=smoothstep(.972,.997,dot(normalize(ni+fc*.62),hv))*11.*k.x*(back?.4:1.);
      vec3 icec=mix(scat*(.08+1.22*k.x),through,.34)+spec*1.6+st*gl;
      float ia=path*(.16+.84*min(1.,k.x*1.25));
      c=mix(c*(1.-.7*k.y),icec,ia); a=mix(a*(1.-.4*k.y),1.,ia);
      c+=spec*.5*k.y*(1.-ia);
    }
  }
  if(tear.y>.003){ // the rim is a cord of water with the light behind it
    vec3 cord=envAt(wp,normalize(refract(rd,N,.75)),2.)*1.1+sunTint()*uKey*(1.-uSoft)*(.10+.9*pow(max(dot(rd,uSun),0.),4.)); float g=min(tear.y,1.); c=mix(c,cord,g*.8); a=mix(a,1.,g*.75); }
  return vec4(c,min(a,1.))*tear.x;
}`;

const BUBBLE_FRAG = /* glsl */ `
in vec3 vDir; in vec3 vP; out vec4 o;
void main(){
  vec3 rd=normalize(vP-cameraPosition); vec3 p=normalize(vDir);
  vec3 N=skin(p); if(dot(N,rd)>0.) N=normalize(N-1.01*dot(N,rd)*rd);
  // The far wall, found analytically
  vec3 oc=p; float b=dot(oc,rd); vec3 q=normalize(oc-2.*b*rd); vec3 Nb=skin(q);
  gWhere=uCenter+p*uR; vec4 F=layer(p,N,rd,false); gWhere=uCenter+q*uR;
  vec4 B=vec4(0.); float clear_=smoothstep(-.02,.05,uCenter.y+q.y*uR-H(uCenter.xz+q.xz*uR)); if(clear_>0.) B=layer(q,-Nb,rd,true)*clear_;
  o=vec4(F.rgb+B.rgb*(1.-F.a),F.a+B.a*(1.-F.a)); if(uHole.w>=0.&&o.a<=0.) discard;
}`;

const SURFACE = HEAD + FLOW + FILM + HOLE + SKIN;

export function createRime({ renderer, canvas, twist, calm }: DemoContext): Demo {
  const bag = new Bag();
  const scene = new THREE.Scene();
  const overlay = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 80);
  const orbit = new Orbit(camera, {
    target: new THREE.Vector3(0, 0.74, 0),
    radius: 5.9,
    yaw: 0,
    pitch: 0.085,
    yawRange: 0.9,
    pitchRange: [0.05, 0.6],
    radiusRange: [3.2, 7.5],
    span: 0.8,
  });
  const look = defaultLook({ exposure: 1, aperture: 0.052, maxBlur: 0.026, bloom: 0.11, ao: 0, vignette: 0.6, grain: 0.022, contrast: 1.34, saturation: 1.12 });
  look.shadowTint.setRGB(0.96, 0.99, 1.05);
  look.highTint.setRGB(1.02, 1.0, 0.97);

  const state = { hour: 0, azimuth: -0.255, elevation: HOURS[0].elevation, film: 0.62, swirl: 0.5, size: 1, wind: 0.12, fall: 0.3, growth: 0.24, wobble: 1, exposure: 1 };

  const film = bag.add(filmLUT(1.33, 1400));
  const heightRT = bag.add(new THREE.WebGLRenderTarget(1536, 1536, { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter }));
  const heightPass = new Pass(HEIGHT);
  heightPass.render(renderer, heightRT);
  // And a rough copy to keep on this side, for things that land on it
  const LIE = 128;
  const lieRT = new THREE.WebGLRenderTarget(LIE, LIE, { type: THREE.FloatType, depthBuffer: false });
  const lies = new Float32Array(LIE * LIE * 4);
  heightPass.render(renderer, lieRT);
  renderer.readRenderTargetPixels(lieRT, 0, 0, LIE, LIE, lies);
  renderer.setRenderTarget(null);
  lieRT.dispose();
  heightPass.dispose();
  const lie = (x: number, z: number) => {
    const at = (v: number) => clamp(Math.floor((v / FIELD + 0.5) * LIE), 0, LIE - 1);
    return lies[(at(z) * LIE + at(x)) * 4];
  };

  const rand = rng(12);
  const v3 = () => new THREE.Vector3();
  const nuclei = Array.from({ length: NUCLEI }, () => new THREE.Vector4());
  const nucleiT = Array.from({ length: NUCLEI }, v3);
  {
    // Ice starts where the film touches snow, then flakes break off and drift up.
    const pts: THREE.Vector3[] = [];
    while (pts.length < NUCLEI) {
      let best = v3();
      let far = -1;
      for (let k = 0; k < 14; k++) {
        const c = new THREE.Vector3(rand() * 2 - 1, rand() * 2 - 1, rand() * 2 - 1).normalize();
        const d = pts.reduce((m, p) => Math.min(m, p.distanceTo(c)), 9);
        if (d > far) {
          far = d;
          best = c;
        }
      }
      pts.push(best);
    }
    pts.forEach((p, i) => {
      nuclei[i].set(p.x, p.y, p.z, 0.1 + (p.y * 0.5 + 0.5) * 0.34 + rand() * 0.22);
      nucleiT[i].set(rand() - 0.5, rand() - 0.5, rand() - 0.5).projectOnPlane(p).normalize();
    });
  }
  const GROW_MAX = 1.95;
  const sh = new Float32Array(21);
  const taps = Array.from({ length: TAPS }, () => new THREE.Vector4(0, 1, 0, -1));
  const tapsT = Array.from({ length: TAPS }, () => new THREE.Vector3(1, 0, 0));
  const center = new THREE.Vector3(0, 1 - SINK, 0);
  const vort = Array.from({ length: VORT }, () => new THREE.Vector4(0, 1, 0, 0));
  const spin = v3();
  const turn = new THREE.Matrix3();

  // Aurora: a cube of its own, cheap enough to redraw every frame
  const auroraRT = bag.add(new THREE.WebGLCubeRenderTarget(224, { type: THREE.HalfFloatType, depthBuffer: false, generateMipmaps: false }));
  const flowRT = [0, 1].map(() => bag.add(new THREE.WebGLCubeRenderTarget(FLOW_SIZE, { type: THREE.HalfFloatType, format: THREE.RedFormat, depthBuffer: false, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter })));

  const U: Uniforms = {
    uSun: { value: new THREE.Vector3() },
    uPal: { value: HOURS[0].colours.map((c) => c.clone()) },
    uSkyK: { value: HOURS[0].strength.clone() },
    uKey: { value: HOURS[0].key },
    uSoft: { value: 0 },
    uCold: { value: 0 },
    uAur: { value: auroraRT.texture },
    uEnv: { value: null },
    uHeight: { value: heightRT.texture },
    uTime: { value: 0 },
    uIce: { value: 0 },
    uCenter: { value: center },
    uR: { value: 1 },
    uDrift: { value: v3() }, // how far the wind has carried the snow, how far it has fallen, how hard it blows
    uFilmLut: { value: film },
    uFern: { value: growFerns(renderer, bag) },
    uThick: { value: state.film },
    uGrow: { value: 0 },
    uNuc: { value: nuclei },
    uNucT: { value: nucleiT },
    uTap: { value: taps },
    uTapT: { value: tapsT },
    uTurn: { value: turn },
    uSH: { value: sh },
    uLean: { value: v3() },
    uVort: { value: vort },
    uSpin: { value: spin },
    uFlow: { value: flowRT[0].texture },
    uRise: { value: 0.34 },
    uTau: { value: 0 },
    uHole: { value: new THREE.Vector4(0, 1, 0, -1) },
    uThere: { value: 1 },
  };
  const hole = U.uHole.value as THREE.Vector4;
  const colours = U.uPal.value as THREE.Color[];
  const strength = U.uSkyK.value as THREE.Vector4;
  const sky = bag.add(new SkyBake(renderer, `#define BAKE 1\n${NOISE}${SKY}`, { uSun: U.uSun, uPal: U.uPal, uSkyK: U.uSkyK, uKey: U.uKey, uCold: U.uCold, uTime: U.uTime, uAur: U.uAur }, 640));
  U.uEnv.value = sky.cube.texture;
  const face = { value: 0 };
  const auroraPass = bag.add(new Pass(`precision highp float; in vec2 vUv; out vec4 o; uniform int uFace; ${NOISE} ${FACE_DIR} ${AURORA} void main(){ o=vec4(aurora(faceDir(vUv,uFace)),1.); }`, { uFace: face, uTime: U.uTime }));

  // The film's thickness, stepped a few times a second and carried along in between
  const flowU = { uFace: face, uVort: U.uVort, uSpin: U.uSpin, uFlow: U.uFlow, uRise: U.uRise, uTime: U.uTime, uStep: { value: FLOW_STEP }, uFeed: { value: 1 } };
  const flowPass = bag.add(new Pass(FLOW_NEXT, flowU));
  let flowAt = 0;
  const cube = (pass: Pass, target: THREE.WebGLRenderTarget) => {
    const mips = target.texture.minFilter === THREE.LinearMipmapLinearFilter;
    for (let f = 0; f < 6; f++) {
      target.texture.generateMipmaps = mips && f === 5; // once, after the last face
      face.value = f;
      pass.render(renderer, target, f);
    }
    renderer.setRenderTarget(null);
  };
  function stepFlow(dt: number) {
    flowU.uStep.value = dt;
    cube(flowPass, flowRT[1 - flowAt]);
    flowAt = 1 - flowAt;
    U.uFlow.value = flowRT[flowAt].texture;
  }
  const flowStart = new Pass(FLOW_START, flowU);
  U.uFlow.value = flowRT[1].texture;
  cube(flowStart, flowRT[0]);
  U.uFlow.value = flowRT[0].texture;
  flowStart.dispose();

  const mat = (vertexShader: string, fragmentShader: string, opts: Partial<THREE.ShaderMaterialParameters> = {}, extra: Uniforms = {}) =>
    new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader, fragmentShader, uniforms: { ...U, ...extra }, ...opts });

  // Sky, drawn per pixel so its bokeh stays crisp
  const dome = new THREE.Mesh(
    new THREE.SphereGeometry(60, 32, 24),
    mat('out vec3 vD; void main(){ vD=position; gl_Position=projectionMatrix*viewMatrix*vec4(position+cameraPosition,1.); }', `${HEAD} in vec3 vD; out vec4 o; void main(){ o=vec4(sky(normalize(vD)),1.); }`, { side: THREE.BackSide, depthWrite: false }),
  );
  dome.frustumCulled = false;
  dome.renderOrder = -1;
  scene.add(dome);

  // Snow. Vertices crowd toward the bubble.
  const n = 420;
  const snowGeo = new THREE.PlaneGeometry(2, 2, n, n).rotateX(-Math.PI / 2);
  const sp = snowGeo.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < sp.count; i++) {
    const w = (v: number) => Math.sign(v) * (0.32 * Math.abs(v) + 0.68 * Math.abs(v) ** 3) * 14;
    sp.setXYZ(i, w(sp.getX(i)), 0, w(sp.getZ(i)));
  }
  const snow = new THREE.Mesh(snowGeo, mat(SNOW_VERT, `${HEAD}${SNOW} in vec3 vP; out vec4 o; void main(){ o=vec4(snowLit(vP,normalize(cameraPosition-vP)),1.); }`));
  snow.frustumCulled = false;
  scene.add(snow);
  const snowDepth = new THREE.Mesh(snowGeo, mat(SNOW_VERT, 'precision highp float; out vec4 o; void main(){ o=vec4(0.); }', { colorWrite: false }));
  snowDepth.frustumCulled = false;
  snowDepth.renderOrder = -10;
  overlay.add(snowDepth);

  // Loose grains and a few whole flakes on the surface
  const scatter = (count: number, reach: number, inner: number, size: (r: number) => number, flat: boolean) => {
    const g = new THREE.InstancedBufferGeometry();
    const base: THREE.BufferGeometry = flat ? new THREE.PlaneGeometry(2, 2).rotateX(-Math.PI / 2) : new THREE.IcosahedronGeometry(1, 0);
    g.index = base.index;
    g.setAttribute('position', base.attributes.position);
    g.setAttribute('normal', base.attributes.normal);
    const a = new Float32Array(count * 4);
    const b = new Float32Array(count * 4);
    const e = new THREE.Euler();
    const q = new THREE.Quaternion();
    for (let i = 0; i < count; i++) {
      const r = inner + (reach - inner) * Math.pow(rand(), 0.8);
      const t = rand() * 6.283;
      a.set([Math.cos(t) * r, Math.sin(t) * r + 0.6, size(rand()), rand()], i * 4);
      const tilt = flat ? 0.75 : 3.14;
      q.setFromEuler(e.set((rand() - 0.5) * tilt, rand() * 6.28, (rand() - 0.5) * tilt));
      b.set([q.x, q.y, q.z, q.w], i * 4);
    }
    g.setAttribute('aPos', new THREE.InstancedBufferAttribute(a, 4));
    g.setAttribute('aRot', new THREE.InstancedBufferAttribute(b, 4));
    g.instanceCount = count;
    return g;
  };
  const SCATTER_VERT = (lift: number) => /* glsl */ `
    precision highp sampler2D; uniform sampler2D uHeight; in vec4 aPos,aRot; out vec3 vP; out vec3 vN; out vec2 vQ; out float vR;
    vec3 rot(vec4 q,vec3 v){ return v+2.*cross(q.xyz,cross(q.xyz,v)+q.w*v); }
    void main(){ vec3 s=${lift > 0.5 ? 'vec3(1.)' : 'vec3(1.,.45+.5*aPos.w,.7)'}; vec3 l=rot(aRot,position*s*aPos.z); float h=textureLod(uHeight,aPos.xy/${FIELD.toFixed(1)}+.5,0.).r;
      vP=vec3(aPos.x,h+aPos.z*${lift.toFixed(2)},aPos.y)+l; vN=rot(aRot,normalize(normal/s)); vQ=position.xz; vR=aPos.w; gl_Position=projectionMatrix*viewMatrix*vec4(vP,1.); }`;
  const grains = new THREE.Mesh(
    scatter(15000, 3.6, 0.45, (r) => 0.004 + r ** 4 * 0.013, false),
    mat(
      SCATTER_VERT(0.45),
      `${HEAD}${SNOW} in vec3 vP; in vec3 vN; in vec2 vQ; in float vR; out vec4 o; void main(){
        vec3 V=normalize(cameraPosition-vP),N=normalize(vN),rd=-V; vec3 bs=mix(bubbleShade(vP),vec3(1.),uSoft*.8); vec3 st=sunTint()*uKey*bs;
        vec3 thr=textureLod(uEnv,refract(rd,N,1./1.31),3.).rgb; float F=.03+.97*pow(1.-clamp(dot(N,V),0.,1.),5.);
        float sp=pow(max(dot(reflect(rd,N),uSun),0.),220.)*26.*(1.-uSoft); float fw=pow(max(dot(normalize(rd+N*.35*(vR-.5)),uSun),0.),6.);
        vec3 c=mix(textureLod(uEnv,vec3(0.,1.,0.),7.).rgb*vec3(.74,.92,1.25)*.8+st*(.16+.40*max(dot(N,uSun),0.)+.35*fw),thr,.25)+textureLod(uEnv,reflect(rd,N),2.).rgb*F+st*sp;
        o=vec4(c,1.); }`,
    ),
  );
  const flakes = new THREE.Mesh(
    scatter(620, 3.4, 0.7, (r) => 0.014 + r * r * 0.026, true),
    mat(
      SCATTER_VERT(1.1),
      `${HEAD}${SNOW} in vec3 vP; in vec3 vN; in vec2 vQ; in float vR; out vec4 o; void main(){
        float r=length(vQ); float a=atan(vQ.y,vQ.x); a=abs(mod(a+.5235988,1.0471976)-.5235988); vec2 q=r*vec2(cos(a),sin(a));
        float w=.055; float d=q.y-w*(1.-.4*q.x);
        for(int i=0;i<4;i++){ float b=.26+float(i)*.17+.05*vR; float l=(.34-.055*float(i))*(.6+.6*fract(vR*7.3)); vec2 z=q-vec2(b,0.); vec2 dr=vec2(.5,.8660254); float t=clamp(dot(z,dr),0.,l); d=min(d,length(z-dr*t)-w*.62); }
        d=min(d,q.x-.17-.08*vR); d=max(d,q.x-.96); float aa=fwidth(d)+1e-4; float al=smoothstep(aa,-aa,d); if(al<.05) discard;
        vec3 V=normalize(cameraPosition-vP),N=normalize(vN),rd=-V; if(dot(N,V)<0.) N=-N; float rim=smoothstep(-.05,.0,d);
        vec3 st=sunTint()*uKey*mix(bubbleShade(vP),vec3(1.),uSoft*.8); float fw=pow(max(dot(rd,uSun),0.),5.);
        vec3 c=textureLod(uEnv,vec3(0.,1.,0.),7.).rgb*vec3(.8,.95,1.2)*.75+st*(.10+.36*fw+.25*max(dot(N,uSun),0.))+textureLod(uEnv,reflect(rd,N),2.).rgb*(.08+.5*rim);
        c+=st*pow(max(dot(reflect(rd,N),uSun),0.),160.)*20.*(1.-uSoft); o=vec4(c,al); }`,
      { side: THREE.DoubleSide, alphaToCoverage: true },
    ),
  );
  grains.frustumCulled = flakes.frustumCulled = false;
  scene.add(grains, flakes);

  // Bubble
  const over = { transparent: true, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor } as const;
  const bubble = new THREE.Mesh(
    new THREE.IcosahedronGeometry(1, 48),
    mat(`uniform vec3 uCenter; uniform float uR; ${FILM} out vec3 vDir; out vec3 vP; void main(){ vDir=position; vP=uCenter+uR*position*(1.+bump(position))+uLean*(.5+.5*position.y); gl_Position=projectionMatrix*viewMatrix*vec4(vP,1.); }`, `${SURFACE}${BUBBLE_FRAG}`, over),
  );
  bubble.frustumCulled = false;
  overlay.add(bubble);

  const quad = (count: number) => {
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    g.setAttribute('aSeed', new THREE.InstancedBufferAttribute(Float32Array.from({ length: count * 4 }, () => rand()), 4));
    g.instanceCount = count;
    return g;
  };
  const add = (m: THREE.Mesh, order: number) => {
    m.frustumCulled = false;
    m.renderOrder = order;
    overlay.add(m);
  };

  // Diamond dust in the backlight
  add(
    new THREE.Mesh(
      quad(260),
      mat(
        `uniform float uTime; uniform vec3 uSun,uDrift; in vec4 aSeed; out vec2 q; out float b; void main(){ q=position.xy; vec3 s=aSeed.xyz;
          vec3 p=vec3((fract(s.x+uTime*.007*(.4+aSeed.w)+uDrift.x*.02)-.5)*8.,fract(s.y-uTime*.012*(.5+aSeed.w))*3.2-.1,(s.z-.5)*8.4);
          p.xz+=.12*sin(uTime*.4+s.yx*40.); vec4 v=viewMatrix*vec4(p,1.); float z=-v.z; float c=abs(z-5.2)/z*.030; float r=(.0035+c)*z*.36;
          float tw=.5+.5*sin(uTime*(1.+3.*aSeed.w)+aSeed.x*60.); vec3 d=normalize(p-cameraPosition); float f=pow(max(dot(d,uSun),0.),10.);
          b=(.05+2.4*f)*(.25+.75*tw*tw)*min(1.,.00003/(r*r)+.018)*step(.9,z); v.xy+=position.xy*r; gl_Position=projectionMatrix*v; }`,
        `${HEAD} in vec2 q; in float b; out vec4 o; void main(){ float r=length(q); float a=smoothstep(1.,.86,r)*(.7+.3*smoothstep(.4,.95,r)); o=vec4(sunTint()*uKey*b*a*.96,0.); }`,
        { transparent: true, depthWrite: false, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor },
      ),
    ),
    5,
  );

  // Falling snow, drawn once behind the bubble and once in front of it
  const FALL = 1700;
  const fallGeo = quad(FALL);
  const focus = { value: 5 };
  [0, 1].forEach((front) =>
    add(
      new THREE.Mesh(
        fallGeo,
        mat(
          `precision highp samplerCube; uniform float uTime,uFront,uFocus,uR,uKey; uniform vec3 uSun,uDrift,uCenter; uniform vec3 uPal[12]; uniform samplerCube uEnv; in vec4 aSeed; out vec2 q; out vec4 k; out vec3 lit;
          void main(){ q=position.xy; vec3 s=aSeed.xyz; float w=.65+.7*aSeed.w;
            vec3 p=vec3((fract(s.x+uDrift.x*w*.11)-.5)*9.4,fract(s.y-uDrift.y*w*.27)*3.7-.15,(s.z-.5)*9.6-.2); p.xz+=.07*sin(uTime*(.8+w)+s.yx*40.);
            vec4 v=viewMatrix*vec4(p,1.); float z=-v.z; float side=z<distance(uCenter,cameraPosition)?1.:0.;
            if(side!=uFront||z<.8||distance(p,uCenter)<uR*1.04){ gl_Position=vec4(2.,2.,2.,1.); return; }
            float r0=.0055+.0105*aSeed.w*aSeed.w, blur=abs(z-uFocus)*.0125, r=r0+blur; k=vec4(min(.94,sq_(r0/r)*1.7+.010),aSeed.x,clamp(blur/r0,0.,1.),0.);
            float fw=pow(max(dot(normalize(p-cameraPosition),uSun),0.),7.); lit=textureLod(uEnv,vec3(0.,1.,0.),7.).rgb*vec3(.86,.97,1.15)*.95+uPal[4]*uKey*(.10+.62*fw);
            float a=s.z*40.+uTime*(aSeed.w-.5); v.xy+=mat2(cos(a),sin(a),-sin(a),cos(a))*position.xy*r; gl_Position=projectionMatrix*v; }`.replace('void main', 'float sq_(float x){ return x*x; }\n          void main'),
          `precision highp float; in vec2 q; in vec4 k; in vec3 lit; out vec4 o; void main(){ float r=length(q); float disc=smoothstep(1.,.84,r)*(.72+.28*smoothstep(.4,.95,r));
            float a=atan(q.y,q.x)+k.y*9.; float star=smoothstep(1.,.25,r/(.62+.30*cos(a*6.)*(.4+.6*k.y)+.08*cos(a*3.+k.y*20.))); float m=mix(star,disc,smoothstep(.15,.8,k.z))*k.x; o=vec4(lit*m,m); }`,
          { ...over, depthWrite: false },
          { uFront: { value: front }, uFocus: focus },
        ),
      ),
      front ? 6 : -5,
    ),
  );

  const spray = new Spray(quad(420), mat, over, HEAD, focus);
  add(spray.mesh, 5.5);
  const shards = new Shards(bag, NUCLEI, TAPS, mat, over, SURFACE, lie);
  add(shards.mesh, 0.5);

  bag.tree(scene);
  bag.tree(overlay);

  // ---- Simulation -------------------------------------------------------

  const shV = new Float32Array(21);
  const shF = new Float32Array(21);
  const omega = Float32Array.from({ length: 21 }, (_, i) => {
    const l = i < 5 ? 2 : i < 12 ? 3 : 4;
    return 3.1 * Math.sqrt((l - 1) * l * (l + 2) * 0.125);
  });
  const Y = (p: THREE.Vector3) => {
    const { x, y, z } = p;
    const x2 = x * x;
    const y2 = y * y;
    const z2 = z * z;
    return [
      1.09 * x * z, 1.09 * z * y, 0.315 * (3 * y2 - 1), 1.09 * x * y, 0.546 * (x2 - z2),
      0.59 * z * (3 * x2 - z2), 2.89 * x * z * y, 0.457 * z * (5 * y2 - 1), 0.373 * y * (5 * y2 - 3), 0.457 * x * (5 * y2 - 1), 1.445 * y * (x2 - z2), 0.59 * x * (x2 - 3 * z2),
      2.5 * x * z * (x2 - z2), 1.77 * z * y * (3 * x2 - z2), 0.946 * x * z * (7 * y2 - 1), 0.669 * z * y * (7 * y2 - 3), 0.106 * (35 * y2 * y2 - 30 * y2 + 3), 0.669 * x * y * (7 * y2 - 3), 0.473 * (x2 - z2) * (7 * y2 - 1), 1.77 * x * y * (x2 - 3 * z2), 0.626 * (x2 * (x2 - 3 * z2) - z2 * (3 * x2 - z2)),
    ];
  };

  // Point vortices on a sphere. The wanderers come in both signs, so nothing winds up for ever.
  const strengthOf = Float32Array.from({ length: VORT }, (_, i) => (i < WANDER ? (i % 2 ? -1 : 1) * (0.016 + rand() * 0.03) : 0));
  vort.forEach((v, i) => {
    if (i >= WANDER) return;
    const a = v3().set(rand() * 2 - 1, (rand() * 2 - 1) * 0.85, rand() * 2 - 1).normalize();
    v.set(a.x, a.y, a.z, 0);
  });
  const pv = v3();
  const uv = v3();
  function flowAtPoint(p: THREE.Vector3, out: THREE.Vector3, skip = -1) {
    out.crossVectors(spin, p);
    for (let j = 0; j < VORT; j++) {
      const c = vort[j];
      if (j === skip || !c.w) continue;
      const k = c.w / (CORE - (c.x * p.x + c.y * p.y + c.z * p.z));
      out.x += (c.y * p.z - c.z * p.y) * k;
      out.y += (c.z * p.x - c.x * p.z) * k;
      out.z += (c.x * p.y - c.y * p.x) * k;
    }
    return out;
  }

  let frozen = twist;
  let grow = twist ? GROW_MAX : 0;
  let melt = twist ? 1 : 0;
  const lean = U.uLean.value as THREE.Vector3;
  const leanV = v3();
  const pull = v3();
  const temp = new Spring(twist ? -18 : -6, twist ? -18 : -6, 2, 2.4);
  const radius = new Spring(1, 1, 38, 5.5);
  const gust = new Spring(0, 0, 3, 3);
  let holding = false;
  let moved = 0;
  const holdDir = v3();
  const turnBy = v3(); // axis times angle still to be turned, once the ball is solid
  let tapIndex = 0;
  let pair = 0;

  const base = { key: HOURS[0].key, exposure: HOURS[0].exposure, elevation: HOURS[0].elevation };
  function aimSun() {
    const c = Math.cos(base.elevation);
    (U.uSun.value as THREE.Vector3).set(Math.sin(state.azimuth) * c, Math.sin(base.elevation), -Math.cos(state.azimuth) * c);
  }

  /** Ease the sky toward the chosen hour. Returns true while it is still moving. */
  function dress(rate: number) {
    const h = HOURS[state.hour];
    let gap = Math.abs(state.elevation - base.elevation);
    base.elevation = lerp(base.elevation, state.elevation, rate);
    colours.forEach((c, i) => {
      gap = Math.max(gap, Math.abs(c.r - h.colours[i].r), Math.abs(c.b - h.colours[i].b));
      c.lerp(h.colours[i], rate);
    });
    strength.lerp(h.strength, rate);
    base.key = lerp(base.key, h.key, rate);
    base.exposure = lerp(base.exposure, h.exposure, rate);
    look.contrast = lerp(look.contrast, h.contrast, rate);
    U.uSoft.value = lerp(U.uSoft.value as number, state.hour === 2 ? 1 : 0, rate);
    return gap > 0.003;
  }

  let skyDirty = true;

  function stirFlow(dt: number, time: number, loose: number) {
    for (let i = 0; i < VORT; i++) {
      const v = vort[i];
      if (i < WANDER) v.w = strengthOf[i] * (0.65 + 0.35 * Math.sin(time * 0.17 * (1 + (i % 5) * 0.2) + i * 2.4)) * state.swirl * 2 * loose;
      else v.w *= Math.exp(-dt * (0.42 + (1 - loose) * 6));
      if (Math.abs(v.w) < 1e-5) continue;
      flowAtPoint(pv.set(v.x, v.y, v.z), uv, i);
      pv.addScaledVector(uv, dt).normalize();
      v.set(pv.x, pv.y, pv.z, v.w);
    }
    // Young crystals float in the film and spin, until they are big enough to jam
    const free = frozen ? loose * (1 - smooth(0.12, 0.42, melt)) : 0;
    if (free > 0.001)
      nuclei.forEach((c, i) => {
        pv.set(c.x, c.y, c.z);
        flowAtPoint(pv, uv).multiplyScalar(free);
        for (const o of nuclei) {
          const d = (c.x - o.x) ** 2 + (c.y - o.y) ** 2 + (c.z - o.z) ** 2;
          if (d > 1e-6 && d < 0.3) uv.add(orbitTmp.set(c.x - o.x, c.y - o.y, c.z - o.z).multiplyScalar(((0.3 - d) / d) * 0.05 * free));
        }
        pv.addScaledVector(uv, dt).normalize();
        c.set(pv.x, pv.y, pv.z, c.w);
        nucleiT[i].applyAxisAngle(pv, dt * free * (i % 2 ? 0.7 : -0.5)).projectOnPlane(pv).normalize();
      });
  }
  const orbitTmp = v3();

  function simulate(dt: number, time: number, stiff: number) {
    const slow = Math.pow(Math.max(radius.x, 0.62), -1.5);
    const blow = calm ? 0 : (0.3 + Math.abs(state.wind) * 1.5) * (1 - stiff);
    for (let i = 0; i < 21; i++) {
      const w = omega[i] * slow;
      const push = blow * 0.05 * Math.sin(time * (0.7 + i * 0.13) * (1 + Math.abs(state.wind)) + i * 1.9) * w * w * (i < 5 ? 0.22 : 0.07);
      shV[i] += (-sh[i] * w * w * (1 + stiff * 6) - shV[i] * lerp(0.55, 14, stiff) + shF[i] * (1 - stiff * 0.97) + push) * dt;
      sh[i] = clamp(sh[i] + shV[i] * dt, -0.2, 0.2);
    }
    const k = lerp(26, 260, stiff);
    const windLean = calm ? 0 : gust.x * 0.13 * (1 - stiff) * (1 + 0.35 * Math.sin(time * 1.7) + 0.2 * Math.sin(time * 4.1));
    leanV.x += ((pull.x + windLean - lean.x) * k - leanV.x * lerp(1.5, 18, stiff)) * dt;
    leanV.z += ((pull.z - lean.z) * k - leanV.z * lerp(1.5, 18, stiff)) * dt;
    lean.addScaledVector(leanV, dt);
  }

  let without = 0; // seconds until somebody blows another
  let blown = 9; // and how long ago they started
  let cracks = 0;
  let burst = 0;
  let chill = twist ? 1 : 0;
  let frameOn = 1;

  /** One tap is enough while it is wet. Ice takes two. */
  function touchOff(at: THREE.Vector3, solid: boolean) {
    burst++;
    cracks = 0;
    if (solid) {
      shards.go(at, center, radius.x, { uNuc: nuclei, uNucT: nucleiT, uTap: taps, uTapT: tapsT, uTurn: turn, uGrow: grow });
      bubble.visible = false;
      without = 2.1;
    } else {
      spray.go(at, center, radius.x);
      hole.set(at.x, at.y, at.z, 0);
      without = 1.15;
      const y = Y(at);
      for (let i = 0; i < 21; i++) shV[i] -= y[i] * 0.9;
    }
  }
  function blowAnother() {
    bubble.visible = true;
    hole.w = -1;
    blown = 0;
    radius.x = 0.02;
    radius.v = 0;
    grow = frozen ? 0.02 : 0;
    sh.fill(0);
    shV.fill(0);
    lean.set(0, 0, 0);
    leanV.set(0, 0, 0);
    taps.forEach((t) => (t.w = -1));
  }

  let tau = 0;
  const q4 = new THREE.Quaternion();
  const m4 = new THREE.Matrix4();
  const drift = U.uDrift.value as THREE.Vector3;
  let frame = 0;

  function update(dt: number, time: number) {
    spray.step(dt);
    shards.step(dt);
    cracks *= Math.exp(-dt * 1.1);
    if (hole.w >= 0) {
      hole.w += dt * RIP;
      if (hole.w > 3.5) bubble.visible = false;
    }
    if (without > 0 && (without -= dt) <= 0) blowAnother();
    blown += dt;
    U.uThere.value = lerp(U.uThere.value as number, without > 0 ? 0 : 1, 1 - Math.exp(-dt * (without > 0 ? 9 : 5)));

    if (without > 0 || blown < 1.1) grow = Math.min(grow, without > 0 ? grow : 0.02);
    else if (frozen) grow = Math.min(GROW_MAX, grow + dt * state.growth);
    else grow = Math.max(0, grow - dt * 1.1);
    melt = clamp(grow / GROW_MAX);
    const stiff = smooth(0.15, 0.8, melt);
    const loose = 1 - smooth(0.1, 0.6, melt);

    // Blowing it up stretches the same soap over more bubble, so the film thins
    radius.target = stiff > 0.4 ? radius.target : state.size * smooth(-0.1, 1.2, blown);
    const was = radius.x;
    radius.step(dt);
    const swell = (radius.x - was) / Math.max(dt, 1e-3);
    if (Math.abs(swell) > 0.02) shV[2] += clamp(swell, -0.7, 0.7) * dt * 1.6;
    center.y = radius.x - SINK;
    U.uR.value = radius.x;
    U.uThick.value = clamp(state.film / (radius.x * radius.x), 0.03, 1);

    gust.target = state.wind;
    gust.step(dt);
    const steps = Math.max(1, Math.ceil(dt / 0.006));
    for (let i = 0; i < steps; i++) simulate(dt / steps, time, stiff);
    taps.forEach((t) => t.w >= 0 && (t.w = Math.min(GROW_MAX, t.w + dt * state.growth * 1.2)));
    if (grow <= 0) taps.forEach((t) => (t.w = -1));
    temp.target = frozen ? -18 : -6;
    temp.step(dt);

    // The film
    spin.y = (0.045 + gust.x * 0.5) * loose;
    U.uRise.value = 0.34 * loose;
    flowU.uFeed.value = loose;
    if (!calm) {
      stirFlow(dt, time, loose);
      tau += dt;
    }
    if (tau >= FLOW_STEP) {
      if (loose > 0.001) stepFlow(tau);
      tau = 0;
    }
    U.uTau.value = loose > 0.001 ? tau : 0;

    // A solid ball turns under the hand and coasts to a stop
    const angle = turnBy.length();
    if (angle > 1e-5) {
      const now = angle * (1 - Math.exp(-dt * 7));
      q4.setFromAxisAngle(pv.copy(turnBy).divideScalar(angle), now);
      turnBy.multiplyScalar(1 - now / angle);
      const spinOne = (c: THREE.Vector4, t: THREE.Vector3) => {
        pv.set(c.x, c.y, c.z).applyQuaternion(q4).normalize();
        c.set(pv.x, pv.y, pv.z, c.w);
        t.applyQuaternion(q4).projectOnPlane(pv).normalize();
      };
      nuclei.forEach((c, i) => spinOne(c, nucleiT[i]));
      taps.forEach((c, i) => spinOne(c, tapsT[i]));
      turn.multiply(new THREE.Matrix3().setFromMatrix4(m4.makeRotationFromQuaternion(q4.invert())));
    }

    const t = calm ? 0 : time;
    U.uTime.value = t;
    U.uGrow.value = grow;
    U.uIce.value = smooth(0.1, 0.75, melt);
    drift.x += gust.x * dt * 2.2;
    drift.y += dt * (0.42 + 0.25 * state.fall);
    drift.z = gust.x;
    fallGeo.instanceCount = Math.round(FALL * state.fall * state.fall);
    // The camera waits for the next one
    frameOn = lerp(frameOn, without > 0 || blown < 2 ? state.size : radius.x, 1 - Math.exp(-dt * 6));
    focus.value = camera.position.distanceTo(pv.set(0, frameOn - SINK, 0)) - 0.55;

    // The light drains out of the sky as the temperature falls
    chill += (smooth(0, 0.85, melt) - chill) * (1 - Math.exp(-dt * 1.6)); // it doesn't warm up because you broke something
    const cold = chill;
    if (Math.abs(cold - (U.uCold.value as number)) > 0.004) {
      U.uCold.value = cold;
      skyDirty = true;
    }
    if (dress(1 - Math.exp(-dt * 3.4))) skyDirty = true;
    U.uKey.value = base.key * lerp(1, 0.62, cold);
    const night = strength.w > 0.3;
    if (night) cube(auroraPass, auroraRT);
    if (skyDirty) {
      aimSun();
      sky.faces();
      skyDirty = false;
    } else if (night) sky.faces(frame % 6, 1);
    frame++;

    look.shadowTint.setRGB(lerp(0.96, 0.88, cold), lerp(0.99, 0.98, cold), lerp(1.05, 1.14, cold));
    look.exposure = state.exposure * base.exposure * lerp(1, 1.12, cold);
    orbit.target.y = 0.74 + (frameOn - 1) * 0.72;
    orbit.step(dt);
    look.focus = focus.value;
  }

  const ray = v3();
  function hitBubble(p: PointerInfo, out: THREE.Vector3) {
    if (without > 0) return false;
    const oc = ray.copy(p.ray.origin).sub(center);
    const b = oc.dot(p.ray.direction);
    const h = b * b - (oc.lengthSq() - radius.x * radius.x);
    if (h < 0) return false;
    out.copy(p.ray.direction).multiplyScalar(-b - Math.sqrt(h)).add(oc).normalize();
    return true;
  }
  let since = 0;
  const dir = v3();
  const last = v3();
  const side = v3();
  const along = v3();
  const across = v3();
  let lastOn = false;

  function pointer(p: PointerInfo) {
    const on = hitBubble(p, dir);
    const soft = 1 - smooth(0.15, 0.8, melt);
    if (!holding) {
      if (on) canvas.dataset.cursor = soft < 0.3 ? 'grab' : 'touch';
      else delete canvas.dataset.cursor;
    }
    if (p.type === 'down') {
      if (!on) return false;
      holding = true;
      since = performance.now();
      moved = 0;
      holdDir.copy(dir);
      const y = Y(dir);
      for (let i = 0; i < 21; i++) shV[i] -= y[i] * 0.34 * state.wobble * soft;
    }
    if (p.type === 'move' && on && lastOn) {
      along.copy(dir).sub(last);
      const speed = along.length();
      moved += speed;
      if (speed > 1e-4) {
        if (soft < 0.3) {
          if (holding) turnBy.add(across.crossVectors(last, dir).multiplyScalar(1.6));
        } else {
          // A stroke leaves a pair of vortices spinning against each other, which then swim off by themselves
          along.projectOnPlane(dir).normalize();
          across.crossVectors(dir, along);
          const a = vort[WANDER + pair * 2];
          const b = vort[WANDER + pair * 2 + 1];
          if (Math.hypot(a.x + b.x - 2 * dir.x, a.y + b.y - 2 * dir.y, a.z + b.z - 2 * dir.z) > 0.75) pair = (pair + 1) % 3;
          const u = vort[WANDER + pair * 2];
          const w = vort[WANDER + pair * 2 + 1];
          const g = Math.min(0.085, Math.abs(u.w) * 0.94 + speed * (holding ? 0.16 : 0.075)) * soft;
          const s = 0.15;
          pv.copy(dir).addScaledVector(across, s).normalize();
          u.set(pv.x, pv.y, pv.z, g);
          pv.copy(dir).addScaledVector(across, -s).normalize();
          w.set(pv.x, pv.y, pv.z, -g);
        }
      }
    }
    lastOn = on;
    last.copy(dir);
    side.setFromMatrixColumn(camera.matrixWorld, 0);
    if (holding && p.type === 'move' && soft > 0.3) {
      pull.addScaledVector(side, p.dx * 0.0022);
      pull.y = 0;
      pull.clampLength(0, 0.34);
      const y = Y(on ? dir : holdDir);
      for (let i = 0; i < 21; i++) shF[i] = -y[i] * 1.5 * state.wobble;
    }
    if (p.type === 'up') {
      const quick = holding && !p.cancel && moved < 0.03 && performance.now() - since < 380 && blown > 0.7;
      if (quick && soft > 0.3) touchOff(holdDir, false);
      else if (quick && (cracks += 1) > 1.4) touchOff(holdDir, true);
      else if (holding && frozen && !p.cancel && moved < 0.03) {
        taps[tapIndex].set(holdDir.x, holdDir.y, holdDir.z, 0);
        tapsT[tapIndex].set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).projectOnPlane(holdDir).normalize();
        tapIndex = (tapIndex + 1) % TAPS;
      }
      holding = false;
      pull.set(0, 0, 0);
      shF.fill(0);
      const y = Y(holdDir);
      for (let i = 0; i < 21; i++) shV[i] += y[i] * 0.25 * state.wobble * soft;
    }
    return holding || p.type === 'up';
  }

  // Let the film run for a while before anyone sees it
  U.uRise.value = 0.34;
  spin.y = 0.05;
  for (let i = 0; i < 36; i++) {
    stirFlow(FLOW_STEP, i * FLOW_STEP - 4, 1);
    stepFlow(FLOW_STEP);
  }
  aimSun();
  orbit.snap();

  return {
    scene,
    overlay,
    camera,
    look,
    modes: [
      {
        label: 'Hour',
        options: HOURS.map((h) => h.label),
        get: () => state.hour,
        set: (i) => {
          state.hour = i;
          state.elevation = HOURS[i].elevation;
        },
      },
    ],
    controls: [
      {
        kind: 'dial',
        label: 'Sun direction',
        get: () => state.azimuth,
        set: (v) => {
          state.azimuth = v;
          skyDirty = true;
        },
      },
      {
        kind: 'pad',
        label: 'Weather',
        x: { min: -1, max: 1, get: () => state.wind, set: (v) => (state.wind = v) },
        y: { min: 0, max: 1, get: () => state.fall, set: (v) => (state.fall = v) },
      },
      { kind: 'wheel', label: 'Size', ends: ['Small', 'Large'], min: 0.62, max: 1.13, get: () => state.size, set: (v) => (state.size = v), read: (v) => `${(v * 90).toFixed(0)} mm` },
      { kind: 'knob', label: 'Film', min: 0.12, max: 1, get: () => state.film, set: (v) => (state.film = v), read: (v) => `${Math.round((v / state.size ** 2) * 560)} nm` },
      { kind: 'knob', label: 'Swirl', min: 0, max: 1, get: () => state.swirl, set: (v) => (state.swirl = v) },
    ],
    twist: {
      get: () => frozen,
      set: (on) => {
        frozen = on;
        if (on && grow <= 0) grow = 0.1;
      },
    },
    params: [
      { key: 'filmNm', get: () => (U.uThick.value as number) * 560, set: (v) => (state.film = clamp((v / 560) * state.size ** 2, 0.05, 1)), min: 60, max: 560, digits: 0 },
      { key: 'radiusMm', get: () => radius.x * 90, set: (v) => (state.size = v / 90), min: 56, max: 102, digits: 0 },
      {
        key: 'sunElevation',
        get: () => state.elevation,
        set: (v) => {
          state.elevation = v;
          skyDirty = true;
        },
        min: 0.06,
        max: 0.5,
      },
      { key: 'wobble', get: () => state.wobble, set: (v) => (state.wobble = v), min: 0, max: 2 },
      { key: 'wind', get: () => state.wind, set: (v) => (state.wind = v), min: -1, max: 1 },
      { key: 'growthRate', get: () => state.growth, set: (v) => (state.growth = v), min: 0.05, max: 1 },
      { key: 'exposure', get: () => state.exposure, set: (v) => (state.exposure = v), min: 0.4, max: 2 },
      { key: 'celsius', get: () => temp.x, digits: 1 },
      { key: 'frozen', get: () => melt * 100, digits: 0 },
      { key: 'burst', get: () => burst, digits: 0 },
    ],
    update,
    pointer,
    orbit: (dx, dy) => orbit.drag(dx, dy),
    zoom: (d) => orbit.zoom(d),
    resize: (a) => orbit.resize(a),
    dispose: () => {
      delete canvas.dataset.cursor;
      bag.dispose();
    },
  };
}
