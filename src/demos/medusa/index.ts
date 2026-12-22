import * as THREE from 'three';
import { NOISE } from '../../core/glsl';
import { Bag, Spring, clamp, lerp, rng, smooth, type Uniforms } from '../../core/gpu';
import { Orbit } from '../../core/orbit';
import { defaultLook } from '../../core/post';
import type { Demo, DemoContext, PointerInfo } from '../../core/types';
import { FISH, Shoal } from './fish';
import { Sparks } from './sparks';

/*
 * Jellyfish in open water.
 *
 * The bell is a muscle: a contraction starts at the crown and runs to the margin,
 * and the thrust it makes carries the animal. Arms and tentacles are chains of
 * nodes dragged along by the water around them, so pulses, currents and your hand
 * all travel down them. Sunlight is refracted through a moving surface, and the
 * same caustics light the shafts and the animals. In the dark, whatever is
 * disturbed makes its own light.
 *
 * Small fish shelter behind it, and leave when you arrive.
 */

const NODES = 32;
const BEND = Math.cos(0.6); // the sharpest turn between two links of a tentacle
const ARMS = 4;
const STRANDS = 24;
const ROWS = ARMS + STRANDS;
const SHOAL = 9; // one up close, the rest behind
const PLANKTON = 3400;
const SURFACE = 7;

type V3 = [number, number, number];

/** Everything that makes one kind of jellyfish different from another. Kinds blend into each other. */
interface Kind {
  bell: [wide: number, high: number, curl: number, scallop: number];
  lappets: number;
  thick: number;
  skin: V3; // colour the bell scatters
  mark: V3; // stripes and freckles
  pattern: [stripes: number, freckles: number, canals: number, milk: number];
  organ: V3;
  organs: [size: number, tube: number, frill: number, show: number];
  arm: V3;
  arms: [length: number, width: number, frill: number, body: number];
  thread: V3;
  threads: [length: number, width: number, share: number, fringe: number];
  glow: V3;
  rate: number;
}

const KINDS: Kind[] = [
  {
    bell: [1, 0.66, 0.56, 0.055],
    lappets: 32,
    thick: 0.15,
    skin: [1.0, 0.5, 0.13],
    mark: [0.5, 0.1, 0.025],
    pattern: [0.75, 0.5, 0.15, 0.16],
    organ: [1.0, 0.63, 0.29],
    organs: [0.85, 1.15, 1, 0.34],
    arm: [1.0, 0.8, 0.56],
    arms: [4.1, 0.27, 1, 1],
    thread: [0.62, 0.13, 0.05],
    threads: [5.8, 1, 1, 0],
    glow: [0.012, 0.36, 1.0],
    rate: 0.42,
  },
  {
    bell: [1.12, 0.42, 0.4, 0.022],
    lappets: 16,
    thick: 0.2,
    skin: [0.6, 0.8, 1.0],
    mark: [0.95, 0.88, 1.0],
    pattern: [0, 0.12, 1, 0.42],
    organ: [1.0, 0.56, 0.72],
    organs: [1.1, 1, 0.35, 1],
    arm: [0.86, 0.9, 1.0],
    arms: [1.35, 0.2, 0.75, 0.75],
    thread: [0.8, 0.88, 1.0],
    threads: [0.9, 0.35, 0.3, 1],
    glow: [0.01, 0.85, 0.5],
    rate: 0.34,
  },
  {
    bell: [0.92, 0.78, 0.5, 0.04],
    lappets: 16,
    thick: 0.17,
    skin: [0.94, 0.42, 0.78],
    mark: [1.0, 0.72, 0.86],
    pattern: [0.1, 1.5, 0.1, 0.24],
    organ: [0.86, 0.3, 0.62],
    organs: [0.9, 1.25, 1, 0.9],
    arm: [1.0, 0.66, 0.84],
    arms: [3.0, 0.25, 0.8, 1.05],
    thread: [0.8, 0.26, 0.52],
    threads: [6.0, 1.25, 0.34, 0],
    glow: [0.34, 0.12, 1.0],
    rate: 0.5,
  },
];

const blend = (a: Kind, b: Kind, t: number): Kind => {
  const mix = <T,>(x: T, y: T): T => {
    if (typeof x === 'number') return lerp(x, y as number, t) as T;
    if (Array.isArray(x)) return x.map((v, i) => mix(v, (y as unknown[])[i])) as T;
    return Object.fromEntries(Object.entries(x as object).map(([k, v]) => [k, mix(v, (y as Record<string, unknown>)[k])])) as T;
  };
  return { ...mix(a, b), lappets: t < 0.5 ? a.lappets : b.lappets };
};

const WATER = /* glsl */ `
precision highp float; precision highp sampler2D;
${NOISE}
uniform vec3 uSun,uSunCol,uTop,uMid,uDeep; uniform float uTime,uDark,uMurk; uniform sampler2D uCaus;
const float SURF=${SURFACE.toFixed(1)};
vec3 water(vec3 d){
  vec3 c=mix(uDeep,uMid,smoothstep(-.75,.12,d.y)); c=mix(c,uTop,smoothstep(.0,.85,d.y));
  float s=max(dot(d,uSun),0.); return c+uTop*.35*pow(s,4.)+uSunCol*(.012*pow(s,6.)+.06*pow(s,30.)); }
float caus(vec3 p,float lod){ vec2 q=p.xz-uSun.xz/uSun.y*(p.y-SURF); return textureLod(uCaus,q*.115,lod).r; }
// Light left after the water between here and the eye
float clear_(float dist){ return exp(-dist*.062*uMurk); }
`;

/** The shape of a bell: s runs from crown (0) to margin (1), a goes round, inn is 1 for the underside. */
const BELL = /* glsl */ `
uniform mat4 uM; uniform float uPhase,uGrip,uSeed,uLap,uThick; uniform vec4 uBell;
float squeeze(float p){ p=fract(p); return smoothstep(0.,.27,p)*(1.-smoothstep(.31,.88,p)); }
float grip(float s){ return max(squeeze(uPhase-s*.12),uGrip*smoothstep(0.,.6,s)); }
vec3 bell(float s,float a,float inn){
  float c=grip(s); float lap=pow(abs(cos(a*uLap*.5)),.6);
  float e=s*(1.+uBell.w*(lap-.55)*smoothstep(.80,1.,s)); float th=e*(1.5+uBell.z*c);
  float A=uBell.x*mix(1.,.80,c),B=uBell.y*mix(1.,1.42,c); float r=A*sin(th),y=B*cos(th);
  r*=1.+(.022*sin(a*3.+uSeed)+.016*sin(a*5.-uTime*.6+uSeed*2.))*s*s; y+=.018*sin(a*2.+uTime*.5+uSeed)*s;
  float fold=(.006+.040*c)*smoothstep(.22,.8,s); r-=fold*(.5+.5*cos(a*16.))*(.35+.65*inn); 
  y+=.016*sin(s*34.-c*3.)*c*inn*smoothstep(.2,.5,s);
  float t=uThick*(1.-s*s)*mix(1.,1.25,c)+.010; y-=inn*t; r-=inn*t*s*.7;
  return vec3(cos(a)*r,y,sin(a)*r); }
`;

const SPLINE = /* glsl */ `
uniform sampler2D uNodes; uniform float uRow;
vec3 node(float row,float i){ return texelFetch(uNodes,ivec2(int(clamp(i,0.,${(NODES - 1).toFixed(1)})),int(row+.5)),0).xyz; }
vec3 spline(float row,float u,out vec3 T){
  float x=clamp(u,0.,.9999)*${(NODES - 1).toFixed(1)}; float i=floor(x),f=x-i; vec3 a=node(row,i-1.),b=node(row,i),c=node(row,i+1.),d=node(row,i+2.);
  if(i<.5) a=2.*b-c; vec3 m=(c-a)*.5,n=(d-b)*.5; float g=f*f,h=g*f;
  T=normalize((6.*g-6.*f)*b+(3.*g-4.*f+1.)*m+(6.*f-6.*g)*c+(3.*g-2.*f)*n+1e-6);
  return (2.*h-3.*g+1.)*b+(h-2.*g+f)*m+(3.*g-2.*h)*c+(h-g)*n; }
`;

/** How sunlight and water light come through living tissue. */
const FLESH = /* glsl */ `
uniform vec3 uGlow; uniform float uFar; uniform vec4 uWave; uniform float uPulse;
vec3 lit(vec3 p,vec3 n,vec3 v,float thin,float lod){
  float c=mix(1.,caus(p,lod),.78); float wrap=clamp((dot(n,uSun)+.55)/1.55,0.,1.); float fwd=pow(max(dot(-v,uSun),0.),3.);
  vec3 sun=uSunCol*c*(wrap*.95+.22+thin*(.45+1.9*fwd));
  return sun*.62+mix(uDeep,uTop,.5+.5*n.y)*1.25+uMid*.5; }
vec4 fog(vec3 c,float a,vec3 p){ // premultiplied, then faded into the water
  vec3 d=p-cameraPosition; float l=length(d); float k=uFar>.5?clear_(l-7.5):1.; return vec4(mix(water(d/l)*a,c,k),a*mix(.82,1.,k)); }
`;

const BLEND = { transparent: true, depthWrite: false, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor } as const;

const BELL_VERT = /* glsl */ `
${WATER}${BELL}
uniform float uInner; centroid out vec3 vP,vN; centroid out vec2 vS; centroid out float vC;
void main(){
  float s=position.x,a=position.y; float e=.004; vec3 p=bell(s,a,uInner); vec3 ps=bell(s+(s>.5?-e:e),a,uInner),pa=bell(s,a+.006,uInner);
  vec3 n=cross(pa-p,(ps-p)*(s>.5?-1.:1.)); if(s<.012) n=vec3(0.,1.,0.); n=normalize(n);
  vec4 w=uM*vec4(p,1.); vP=w.xyz; vN=normalize(mat3(uM)*n); vS=vec2(s,a); vC=grip(s); gl_Position=projectionMatrix*viewMatrix*w; }`;

const BELL_FRAG = /* glsl */ `
${WATER}${FLESH}
uniform float uInner,uLap,uThick; uniform vec3 uSkin,uMark; uniform vec4 uPattern; out vec4 o;
// Centroid: at an edge seen side-on, a plain varying overshoots, and the tissue would come out thinner than nothing
centroid in vec3 vP,vN; centroid in vec2 vS; centroid in float vC;
float spots(vec3 p,float dens){ vec3 i0=floor(p-.5); float m=0.; for(int k=0;k<8;k++){ vec3 i=i0+vec3(k&1,(k>>1)&1,k>>2); vec3 h=hash33(i); float w=fract(h.x*17.+h.y*31.); if(w>dens) continue; float d=length(i+.5+(h-.5)*.5-p)/(.16+.24*fract(w*37.)); m=max(m,smoothstep(1.,.45,d)); } return m; }
void main(){
  float s=vS.x,a=vS.y; vec3 V=normalize(cameraPosition-vP),N=normalize(vN); float face=dot(N,V); vec3 n=face<0.?-N:N; float mu=clamp(abs(face),.035,1.);
  float ang=a*57.29578; float rad=s*1.05;
  float gr=fbm3(vec2(a*9.,s*18.)); float veins=0.;
  // Stripes: pairs of dark rays that start halfway out
  float ray=abs(fract(a*16./6.2831853)-.5)*2.; float st=smoothstep(.56,.90,ray+.22*(gr-.45))*smoothstep(.20,.50,s+.1*(gr-.5))*smoothstep(1.02,.86,s)*uPattern.x;
  st+=smoothstep(.80,.98,abs(fract(a*uLap/6.2831853)-.5)*2.)*smoothstep(.80,.96,s)*.55*uPattern.x;
  vec3 ball=vec3(cos(a)*sin(s*1.5),cos(s*1.5),sin(a)*sin(s*1.5)); float fr=(spots(ball*17.,.62)+.6*spots(ball*37.+9.,.5))*uPattern.y*smoothstep(1.02,.8,s);
  float fibre=vnoise(vec2(a*70.,s*7.))*.6+vnoise(vec2(a*160.,s*13.))*.4; // radial muscle
  // Canals: straight ones and branching ones, as in a moon jelly
  { float k=a*16./6.2831853; float f=abs(fract(k)-.5); float w=.05/max(rad*2.2,.2); float straight=smoothstep(w+.02,w*.3,abs(f-.5));
    float br=abs(f-.25*smoothstep(.35,.95,s)*(1.+.35*sin(s*21.))); float br2=abs(abs(f-.25*smoothstep(.35,.95,s))-.12*smoothstep(.6,1.,s)); veins=max(straight*.8,max(smoothstep(w+.015,w*.2,br)*.7,smoothstep(w+.012,w*.2,br2)*.5)*smoothstep(.34,.5,s))*smoothstep(.22,.42,s)*uPattern.z; }
  float body=uThick*(1.-s*s)+.012; float path=min(body/mu,.75);
  float skinT=(.055+.10*uPattern.w)*(1.+1.7*pow(1.-mu,2.2))/(.30+mu); float rim=smoothstep(.925,1.0,s);
  float d=1.-exp(-(path*(.62+1.7*uPattern.w)+skinT*(.9+.9*gr+.7*fibre)+st*.72+fr*.34+veins*.24+rim*.34+vC*.05));
  if(uInner>.5) d*=.62;
  vec3 tint=mix(uSkin,uMark,clamp(st*.95+fr*.62+veins*.6,0.,1.)); tint=mix(tint,uSkin*1.12+.10,rim*.5*(1.-st));
  tint=pow(tint,vec3(1.12+1.1*path)); // deeper colour where there is more to look through
  vec3 L=lit(vP,n,V,1.-.45*d,1.6-uInner);
  vec3 c=tint*L*d*1.12*(.80+.4*fibre);
  // The skin is wet inside water: only a glancing sheen
  float F=pow(1.-mu,4.); vec3 H=normalize(uSun+V); if(uInner<.5&&face>0.) c+=(water(reflect(-V,n))*F*.38+uSunCol*(pow(max(dot(n,H),0.),46.)*.20+pow(max(dot(n,H),0.),260.)*.45)*caus(vP,1.));
    // Its own light
  float bead=smoothstep(.55,.0,length(vec2((abs(fract(a*uLap/6.2831853)-.5)-.5)*6.2831853/uLap*9.,(s-.955)*17.)));
  float net=veins*.5+smoothstep(.10,.0,abs(fract(a*16./6.2831853)-.5)*rad)*smoothstep(.12,.3,s)*.55;
  float age=uWave.w; vec3 from=vec3(cos(uWave.y)*uWave.x,0.,sin(uWave.y)*uWave.x); float far_=length(vec3(cos(a)*s,0.,sin(a)*s)-from); float ring=exp(-sq((far_-age*1.35)/.085))*exp(-age*.9)*step(0.,age)+exp(-sq((far_-age*1.35+.34)/.12))*exp(-age*1.1)*.5*step(.25,age);
  float beat=.30+1.1*uPulse; float e=bead*1.35*beat+net*.055*beat+rim*.05*beat+ring*(.10+1.5*net+2.*bead+.9*fr+.35*fibre)+fr*.05+pow(1.-mu,3.)*.085;
  c+=uGlow*e*(uInner>.5?.30:1.)*uDark*2.6; d=mix(d,d*.80,uDark);
  o=fog(c,d,vP); }`;

const ORGAN_VERT = /* glsl */ `
${WATER}${BELL}
uniform vec4 uOrgan; out vec3 vP,vN; out vec2 vS;
vec3 at(float u,float v,float k){
  float open=2.35; float t=mix(-open,open,u); float R=.155*uOrgan.x; float c=grip(.2);
  float wob=uOrgan.z*(.030*sin(u*46.+k)+.018*sin(u*83.+k*2.)); vec2 m=vec2(.30*uOrgan.x-cos(t)*R*1.02,sin(t)*R*1.2); vec2 dir=normalize(vec2(-cos(t),sin(t)));
  float tube=.036*uOrgan.y*(.55+.6*sin(u*3.14159))*(1.+.35*sin(u*61.+v*2.)*uOrgan.z); vec2 q=m+dir*(cos(v)*tube+wob); float a=k*1.5707963+.4; float y=uBell.y*mix(.80,1.08,c)-uThick*1.15-dot(q,q)*.55*uBell.y+sin(v)*tube*1.2;
  return vec3(cos(a)*q.x-sin(a)*q.y,y,sin(a)*q.x+cos(a)*q.y); }
void main(){ float u=position.x,v=position.y,k=position.z; vec3 p=at(u,v,k); vec3 n=normalize(cross(at(u,v+.05,k)-p,at(min(u+.004,1.),v,k)-at(max(u-.004,0.),v,k)));
  vec4 w=uM*vec4(p,1.); vP=w.xyz; vN=normalize(mat3(uM)*n); vS=vec2(u,v); gl_Position=projectionMatrix*viewMatrix*w; }`;

const ORGAN_FRAG = /* glsl */ `
${WATER}${FLESH}
uniform vec3 uOrganCol; uniform vec4 uOrgan; in vec3 vP,vN; in vec2 vS; out vec4 o;
void main(){ vec3 V=normalize(cameraPosition-vP),n=normalize(vN); if(dot(n,V)<0.) n=-n; float mu=clamp(dot(n,V),.05,1.);
  // Soft all through, so there is less of it to see toward its edges and its ends
  float d=(1.-exp(-2.4*mu*mu-.16))*.80*uOrgan.w*smoothstep(0.,.07,vS.x)*smoothstep(1.,.93,vS.x);
  float f=vnoise(vec2(vS.x*90.,vS.y*3.)); vec3 c=mix(uOrganCol,vec3(1.),.10)*lit(vP,n,V,1.,2.5)*(.70+.60*f)*d; c+=uGlow*uDark*d*(.015+.16*f*f*f)*(.5+1.1*uPulse); o=fog(c,d,vP); }`;

const ARM_VERT = /* glsl */ `
${WATER}${SPLINE}
uniform vec4 uArms; uniform float uSeed,uScale; out vec3 vP,vN; out vec3 vS;
vec3 frill(float u,float v,float k,float layer){
  vec3 T; vec3 c=spline(uRow+k,u,T); vec3 ref=normalize(cross(T,vec3(.31,.17,.93))); vec3 bi=cross(T,ref);
  float tw=k*1.5707963+u*(9.5+2.1*k)+sin(uTime*.25+k)*.25+layer*1.5707963; vec3 S=ref*cos(tw)+bi*sin(tw),N=cross(S,T);
  float env=(.34+.66*smoothstep(0.,.09,u))*pow(1.-u,.55)*(1.+.16*sin(u*17.+k*2.1+uSeed)+.10*sin(u*41.+k)); float W=uArms.y*uScale*env; float L=uArms.x*3.6;
  float av=abs(v); float sg=sign(v); float ph=k*2.3+sg*1.1+layer*2.+uSeed; float drift=uTime*.35;
  float r1=sin(u*L*2.6+ph+sin(u*L*.9+ph)*1.1-drift),r2=sin(u*L*8.3+ph*1.7+v*1.1+r1*.6-drift*1.6),r3=sin(u*L*21.+ph*2.3+v*1.6+r2*.5);
  float A=uArms.z*W; vec3 p=c+S*v*W*(.62+.07*r2*av+.03*r3*av)+N*(r1*A*.55*pow(av,1.3)+r2*A*.20*av*av+r3*A*.075*av*av*av);
  return p; }
void main(){ float u=position.x,v=position.y,k=floor(position.z/2.+.01),l=mod(position.z,2.); vec3 p=frill(u,v,k,l); vec3 a=frill(min(u+.0022,.999),v,k,l)-p,b=frill(u,v+(v>.5?-.05:.05),k,l)-p; if(v>.5) b=-b;
  vN=normalize(cross(a,b)+1e-7); vP=p; vS=vec3(u,v,k+l*.37); gl_Position=projectionMatrix*viewMatrix*vec4(p,1.); }`;

const ARM_FRAG = /* glsl */ `
${WATER}${FLESH}
uniform vec3 uArmCol,uSkin; uniform vec4 uArms; in vec3 vP,vN,vS; out vec4 o;
void main(){ float u=vS.x,v=vS.y,av=abs(v); vec3 V=normalize(cameraPosition-vP),n=normalize(vN); if(dot(n,V)<0.) n=-n; float mu=clamp(dot(n,V),.06,1.);
  float len=u*uArms.x; float scal=.94-.10*vnoise(vec2(len*16.,vS.z*7.+sign(v)*3.))-.07*vnoise(vec2(len*47.,vS.z*5.+sign(v)*9.)); float cell=vnoise(vec2(len*22.,v*4.+vS.z*9.))*.6+vnoise(vec2(len*61.,v*11.+vS.z*5.))*.4; float lace=smoothstep(.25,.70,cell+.10*(1.-av)); float stem=smoothstep(.30,.0,av); float hem=smoothstep(scal-.20,scal-.04,av);
  float d=(.05+.34*stem+.17*hem+.17*lace*(.5+av))*(.42+.55/(.40+mu*1.3))*uArms.w*smoothstep(scal+.03,scal-.03,av); float root=smoothstep(.0,.10,u); d*=smoothstep(1.,.9,u)*smoothstep(.0,.03,u); d=clamp(d,0.,.93);
  float shade=smoothstep(.0,.30,u); vec3 tint=mix(uArmCol,uArmCol*uSkin*1.15,.55*stem*(1.-.5*u)+.35*(1.-shade)); 
  vec3 c=tint*lit(vP,n,V,.55,1.2)*d*mix(.50,.98,shade)*(.72+.42*lace);
  float run=pow(abs(.5+.5*sin(u*15.-uTime*2.1+vS.z*2.)),10.); c+=uGlow*uDark*(hem*(.075+1.35*run)+(.018+.11*run)*lace+.02*stem)*1.6*(1.-.5*u)*root*root;
  o=fog(c,mix(d,d*.6,uDark),vP); }`;

const THREAD_VERT = /* glsl */ `
${WATER}${SPLINE}
uniform vec4 uThreads; uniform float uScale; uniform vec2 uView; in float aRow; out vec3 vP,vT; out vec3 vS;
void main(){ float u=position.x; vec3 T; vec3 p=spline(uRow+${ARMS.toFixed(1)}+aRow,u,T); vec3 v=normalize(cameraPosition-p); vec3 S=normalize(cross(T,v)+1e-6);
  float have=step(hash11(aRow*7.13+.5),uThreads.z+.001); float w=(.0105*pow(1.-u,.8)+.0040)*uThreads.y*uScale*(1.+.20*sin(u*210.+aRow)); float px=length(p-cameraPosition)*uView.x*.8; float full=w; w=max(w,px); 
  vP=p+S*position.y*w*have; vT=S*position.y; vS=vec3(u,aRow,min(1.,full/w)*have); gl_Position=projectionMatrix*viewMatrix*vec4(vP,1.); }`;

const THREAD_FRAG = /* glsl */ `
${WATER}${FLESH}
uniform vec3 uThreadCol; in vec3 vP,vT,vS; out vec4 o;
void main(){ vec3 V=normalize(cameraPosition-vP); float x=length(vT); vec3 n=normalize(vT+V*sqrt(max(0.,1.-x*x))); float u=vS.x; float band=.75+.35*sin(u*170.+vS.y);
  float d=(.80-.30*u)*vS.z*smoothstep(1.,.82,x)*smoothstep(1.,.93,u); vec3 c=mix(uThreadCol,uThreadCol*1.4+.06,u*.6)*lit(vP,n,V,.8,2.)*d*band*(.75+.55*x*x);
  float pack=pow(abs(.5+.5*sin(u*17.-uTime*1.7-vS.y*2.4)),26.); float dot_=pow(abs(.5+.5*sin(u*330.)),4.); c+=uGlow*uDark*(.025+dot_*(.10+.22*(1.-u))+pack*(.6+2.6*dot_))*vS.z*1.7;
  o=fog(c,d*mix(1.,.45,uDark),vP); }`;

// The short fringe of a moon jelly needs no simulation: it lags the margin by its own length
const FRINGE_VERT = /* glsl */ `
${WATER}${BELL}
uniform vec4 uThreads; uniform vec2 uView; in float aRow; out vec3 vP,vT; out vec3 vS;
vec3 hang(float u,float a){ float c=grip(1.),l=squeeze(uPhase-.12-u*.22); vec3 m=bell(.985,a,0.); vec3 out_=vec3(cos(a),0.,sin(a)); float L=uThreads.w*.34*(.7+.6*hash11(aRow+3.)); return m+vec3(0.,-1.,0.)*u*L*(1.-.25*l)+out_*u*L*(.30-.75*(c-l)+.22*sin(uTime*1.1+aRow*2.4+u*3.)); }
void main(){ float u=position.x,a=aRow*6.2831853/192.+.01*sin(aRow*7.); vec3 p=hang(u,a),q=hang(u+.05,a); p=(uM*vec4(p,1.)).xyz; q=(uM*vec4(q,1.)).xyz; vec3 T=normalize(q-p+1e-6),v=normalize(cameraPosition-p),S=normalize(cross(T,v)+1e-6);
  float w=.0042*(1.1-u); float px=length(p-cameraPosition)*uView.x*.8; float f=min(1.,w/px)*step(.02,uThreads.w); w=max(w,px); vP=p+S*position.y*w; vT=S*position.y; vS=vec3(u,aRow,f*.8); gl_Position=projectionMatrix*viewMatrix*vec4(vP,1.); }`;

interface Jelly {
  pos: THREE.Vector3;
  home: THREE.Vector3;
  vel: THREE.Vector3;
  axis: THREE.Vector3;
  lean: THREE.Vector3;
  phase: number;
  pace: number;
  seed: number;
  scale: number;
  show: number;
  grip: number;
  spin: number;
  m: THREE.Matrix4;
  group: THREE.Group;
  u: Uniforms;
}

export function createMedusa({ renderer, canvas, twist, calm }: DemoContext): Demo {
  const bag = new Bag();
  const scene = new THREE.Scene();
  const overlay = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 80);
  const orbit = new Orbit(camera, {
    target: new THREE.Vector3(0.12, -0.28, 0),
    radius: 9.6,
    yaw: 0,
    pitch: -0.06,
    yawRange: 1.4,
    pitchRange: [-0.7, 0.55],
    radiusRange: [3.6, 12],
    span: 0.92,
  });
  const look = defaultLook({ exposure: 1, aperture: 0.045, maxBlur: 0.014, bloom: 0.12, ao: 0, vignette: 0.75, grain: 0.024, contrast: 1.2, saturation: 1.16 });
  look.shadowTint.setRGB(0.96, 0.99, 1.05);
  look.highTint.setRGB(1.02, 1, 0.97);

  const state = { kind: 0, azimuth: 0.5, currentX: 0, currentY: 0, pulse: 1, depth: 0.24, swarm: 6, snow: 1, exposure: 1.1 };
  let kind = KINDS[0];
  let from = KINDS[0];
  let morph = 1;

  const rand = rng(23);
  const nodes = new Float32Array(NODES * ROWS * SHOAL * 4);
  const nodeTex = bag.add(new THREE.DataTexture(nodes, NODES, ROWS * SHOAL, THREE.RGBAFormat, THREE.FloatType));
  nodeTex.needsUpdate = true;

  const causRT = bag.add(new THREE.WebGLRenderTarget(512, 512, { type: THREE.HalfFloatType, depthBuffer: false, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter, wrapS: THREE.RepeatWrapping, wrapT: THREE.RepeatWrapping }));

  const U: Uniforms = {
    uTime: { value: 0 },
    uDark: { value: twist ? 1 : 0 },
    uMurk: { value: 1 },
    uSun: { value: new THREE.Vector3(0, 1, 0) },
    uSunCol: { value: new THREE.Color() },
    uTop: { value: new THREE.Color() },
    uMid: { value: new THREE.Color() },
    uDeep: { value: new THREE.Color() },
    uCaus: { value: causRT.texture },
    uNodes: { value: nodeTex },
    uView: { value: new THREE.Vector2(0.0006, 1) },
    uWave: { value: new THREE.Vector4(0, 0, 0, -1) },
  };
  // One set of these per kind, shared by the whole shoal
  const K: Uniforms = {
    uBell: { value: new THREE.Vector4() },
    uLap: { value: 32 },
    uThick: { value: 0.15 },
    uSkin: { value: new THREE.Vector3() },
    uMark: { value: new THREE.Vector3() },
    uPattern: { value: new THREE.Vector4() },
    uOrganCol: { value: new THREE.Vector3() },
    uOrgan: { value: new THREE.Vector4() },
    uArmCol: { value: new THREE.Vector3() },
    uArms: { value: new THREE.Vector4() },
    uThreadCol: { value: new THREE.Vector3() },
    uThreads: { value: new THREE.Vector4() },
    uGlow: { value: new THREE.Vector3() },
  };
  function dress() {
    kind = morph >= 1 ? KINDS[state.kind] : blend(from, KINDS[state.kind], smooth(0, 1, morph));
    (K.uBell.value as THREE.Vector4).set(...kind.bell);
    K.uLap.value = kind.lappets;
    K.uThick.value = kind.thick;
    (K.uSkin.value as THREE.Vector3).set(...kind.skin);
    (K.uMark.value as THREE.Vector3).set(...kind.mark);
    (K.uPattern.value as THREE.Vector4).set(...kind.pattern);
    (K.uOrganCol.value as THREE.Vector3).set(...kind.organ);
    (K.uOrgan.value as THREE.Vector4).set(...kind.organs);
    (K.uArmCol.value as THREE.Vector3).set(...kind.arm);
    (K.uArms.value as THREE.Vector4).set(...kind.arms);
    (K.uThreadCol.value as THREE.Vector3).set(...kind.thread);
    (K.uThreads.value as THREE.Vector4).set(...kind.threads);
    (K.uGlow.value as THREE.Vector3).set(...kind.glow);
  }
  dress();

  // ---- Caustics: a rippled surface, and where it bends the sun ------------

  const waves = Array.from({ length: 16 }, (_, i) => {
    const k = 2 + Math.floor(i * 0.75);
    const a = rand() * Math.PI * 2;
    return new THREE.Vector4(Math.round(Math.cos(a) * k) || 1, Math.round(Math.sin(a) * k), rand() * 6.28, 0.0105 / Math.pow(k, 1.25));
  });
  const causGeo = new THREE.InstancedBufferGeometry();
  {
    const g = new THREE.PlaneGeometry(1, 1, 200, 200);
    causGeo.index = g.index;
    causGeo.setAttribute('position', g.attributes.position);
    causGeo.setAttribute('aOff', new THREE.InstancedBufferAttribute(new Float32Array([0, 0, 1, 0, -1, 0, 0, 1, 0, -1, 1, 1, 1, -1, -1, 1, -1, -1]), 2));
    causGeo.instanceCount = 9;
  }
  const causScene = bag.wing();
  const causMesh = new THREE.Mesh(
    causGeo,
    new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: { uW: { value: waves }, uTime: U.uTime },
      vertexShader: /* glsl */ `in vec2 aOff; uniform vec4 uW[16]; uniform float uTime; out float vI;
        void main(){ vec2 p=position.xy+.5; vec2 g=vec2(0.); vec3 h=vec3(0.); for(int i=0;i<16;i++){ vec2 k=uW[i].xy*6.2831853; float f=dot(k,p)+uW[i].z+uTime*.42*sqrt(length(k)); float a=uW[i].w; g-=a*k*sin(f); h-=a*vec3(k.x*k.x,k.x*k.y,k.y*k.y)*cos(f); }
          const float D=.62; float J=(1.+D*h.x)*(1.+D*h.z)-D*D*h.y*h.y; vI=1./max(abs(J),.045); gl_Position=vec4((p+g*D+aOff)*2.-1.,0.,1.); }`,
      fragmentShader: 'precision highp float; in float vI; out vec4 o; void main(){ o=vec4(vI,0.,0.,1.); }',
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
    }),
  );
  causMesh.frustumCulled = false;
  causScene.add(causMesh);
  const noCamera = new THREE.Camera();

  // ---- Water --------------------------------------------------------------

  const mat = (vertexShader: string, fragmentShader: string, extra: Uniforms = {}, opts: Partial<THREE.ShaderMaterialParameters> = {}) =>
    new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader, fragmentShader, uniforms: { ...U, ...K, ...extra }, ...opts });
  const SHAFTS = /* glsl */ `
    float shafts(vec3 o,vec3 d,float t0,float t1,float j){ const int N=16; float dt=(t1-t0)/float(N),s=0.; for(int i=0;i<N;i++){ vec3 p=o+d*(t0+(float(i)+j)*dt); float up=clamp(1.-(SURF-p.y)*.075,0.,1.); s+=pow(caus(p,2.2),2.)*up*up*step(p.y,SURF); } return s/float(N); }`;
  const dome = new THREE.Mesh(
    new THREE.SphereGeometry(40, 48, 32),
    mat(
      'out vec3 vD; void main(){ vD=position; gl_Position=projectionMatrix*viewMatrix*vec4(position+cameraPosition,1.); }',
      `${WATER}${SHAFTS} in vec3 vD; out vec4 o; void main(){ vec3 d=normalize(vD); vec3 c=water(d); float j=ign(gl_FragCoord.xy); float s=shafts(cameraPosition,d,5.,20.,j); float f=pow(max(dot(d,uSun),0.),2.);
        c+=(uSunCol*.020+uTop*.30)*(s-.62)*(.30+1.25*f)*smoothstep(-.75,.45,d.y); c*=.94+.12*fbm(d*2.6+uTime*.02); o=vec4(max(c,vec3(0.)),1.); }`,
      {},
      { side: THREE.BackSide, depthWrite: false },
    ),
  );
  dome.frustumCulled = false;
  dome.renderOrder = -10;
  scene.add(dome);
  // Shafts between the eye and the subject
  const veil = new THREE.Mesh(
    new THREE.SphereGeometry(2, 32, 24),
    mat(
      'out vec3 vD; void main(){ vD=position; gl_Position=projectionMatrix*viewMatrix*vec4(position+cameraPosition,1.); }',
      `${WATER}${SHAFTS} in vec3 vD; out vec4 o; void main(){ vec3 d=normalize(vD); float s=shafts(cameraPosition,d,1.,7.5,ign(gl_FragCoord.xy+17.)); float f=pow(max(dot(d,uSun),0.),2.); o=vec4((uSunCol*.007+uTop*.055)*max(s-.4,0.)*(.25+f)*smoothstep(-.6,.5,d.y),0.); }`,
      {},
      { side: THREE.BackSide, transparent: true, depthWrite: false, depthTest: false, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor },
    ),
  );
  veil.frustumCulled = false;
  veil.renderOrder = 60;
  overlay.add(veil);

  // ---- Animals ------------------------------------------------------------

  const grid = (nu: number, nv: number, copies: number, at: (u: number, v: number, k: number) => [number, number, number]) => {
    const pos = new Float32Array((nu + 1) * (nv + 1) * copies * 3);
    const idx = new Uint32Array(nu * nv * copies * 6);
    let p = 0;
    let q = 0;
    for (let k = 0; k < copies; k++) {
      const base = p / 3;
      for (let j = 0; j <= nv; j++) for (let i = 0; i <= nu; i++) (pos.set(at(i / nu, j / nv, k), p), (p += 3));
      for (let j = 0; j < nv; j++)
        for (let i = 0; i < nu; i++) {
          const a = base + j * (nu + 1) + i;
          idx.set([a, a + 1, a + nu + 1, a + 1, a + nu + 2, a + nu + 1], q);
          q += 6;
        }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    return bag.add(g);
  };
  const TAU = Math.PI * 2;
  const near = { bell: grid(72, 256, 1, (u, v) => [Math.pow(u, 0.85), v * TAU, 0]), organ: grid(120, 14, 4, (u, v, k) => [u, v * TAU, k]), arm: grid(640, 18, ARMS * 2, (u, v, k) => [u, v * 2 - 1, k]) };
  const far = { bell: grid(30, 96, 1, (u, v) => [Math.pow(u, 0.85), v * TAU, 0]), organ: grid(40, 8, 4, (u, v, k) => [u, v * TAU, k]), arm: grid(150, 8, ARMS * 2, (u, v, k) => [u, v * 2 - 1, k]) };
  const strands = (seg: number, count: number) => {
    const g = new THREE.InstancedBufferGeometry();
    const pos: number[] = [];
    const idx: number[] = [];
    for (let i = 0; i <= seg; i++) pos.push(i / seg, -1, 0, i / seg, 1, 0);
    for (let i = 0; i < seg; i++) idx.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 1, i * 2 + 3, i * 2 + 2);
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setIndex(idx);
    g.setAttribute('aRow', new THREE.InstancedBufferAttribute(Float32Array.from({ length: count }, (_, i) => i), 1));
    g.instanceCount = count;
    return bag.add(g);
  };
  const threadNear = strands(150, STRANDS);
  const threadFar = strands(48, STRANDS);
  const fringe = strands(8, 192);

  const shoal: Jelly[] = [];
  for (let i = 0; i < SHOAL; i++) {
    const hero = i === 0;
    const own: Uniforms = {
      uM: { value: new THREE.Matrix4() },
      uPhase: { value: 0 },
      uGrip: { value: 0 },
      uPulse: { value: 0 },
      uSeed: { value: i * 1.7 },
      uRow: { value: i * ROWS },
      uScale: { value: 1 },
      uFar: { value: hero ? 0 : 1 },
      ...(hero ? {} : { uWave: { value: new THREE.Vector4(0, 0, 0, -1) } }),
    };
    const g = hero ? near : far;
    const group = new THREE.Group();
    const add = (geo: THREE.BufferGeometry, v: string, f: string, order: number, side: THREE.Side, extra: Uniforms = {}) => {
      const m = new THREE.Mesh(geo, mat(v, f, { ...own, ...extra }, { ...BLEND, side, depthTest: !hero, depthWrite: !hero && order >= 4 }));
      m.frustumCulled = false;
      m.renderOrder = hero ? 10 + order : order - 9 + i * 0.01;
      group.add(m);
    };
    add(g.bell, BELL_VERT, BELL_FRAG, 1, THREE.BackSide, { uInner: { value: 0 } });
    add(g.bell, BELL_VERT, BELL_FRAG, 2, THREE.BackSide, { uInner: { value: 1 } });
    add(g.organ, ORGAN_VERT, ORGAN_FRAG, 3, THREE.DoubleSide);
    add(hero ? threadNear : threadFar, THREAD_VERT, THREAD_FRAG, 4, THREE.DoubleSide);
    add(g.arm, ARM_VERT, ARM_FRAG, 5, THREE.DoubleSide);
    if (hero) add(fringe, FRINGE_VERT, THREAD_FRAG, 5.5, THREE.DoubleSide);
    add(g.bell, BELL_VERT, BELL_FRAG, 6, THREE.FrontSide, { uInner: { value: 1 } });
    add(g.bell, BELL_VERT, BELL_FRAG, 7, THREE.FrontSide, { uInner: { value: 0 } });
    (hero ? overlay : scene).add(group);
    const spots: V3[] = [[-0.5, 0.74, 0], [3.7, 1.75, -5.2], [-4.6, -0.7, -6.4], [1.9, -1.9, -8.5], [-2.6, 3.0, -9.5], [6.4, -0.9, -10.5], [-7.0, 1.9, -12], [2.6, 4.0, -13], [9.0, 2.9, -14]];
    const home = new THREE.Vector3(...spots[i]);
    const axis = hero ? new THREE.Vector3(-0.42, 0.88, 0.2) : new THREE.Vector3((rand() - 0.5) * 1.1, 0.9, (rand() - 0.5) * 0.8);
    shoal.push({ pos: home.clone(), home, vel: new THREE.Vector3(), axis: axis.clone().normalize(), lean: axis.normalize(), phase: hero ? 0.62 : rand(), pace: 0.88 + rand() * 0.25, seed: i * 1.7, scale: hero ? 1 : 0.62 + rand() * 0.42, show: hero ? 1 : 0, grip: 0, spin: rand() * 6, m: own.uM.value as THREE.Matrix4, group, u: own });
  }
  const hero = shoal[0];

  // ---- Plankton -----------------------------------------------------------

  const specks = new Float32Array(PLANKTON * 4); // x y z glow
  const drift = new Float32Array(PLANKTON * 3);
  const BOX: V3 = [11, 7.6, 12];
  for (let i = 0; i < PLANKTON; i++) {
    specks[i * 4] = (rand() - 0.5) * BOX[0];
    specks[i * 4 + 1] = (rand() - 0.5) * BOX[1];
    specks[i * 4 + 2] = (rand() - 0.62) * BOX[2];
  }
  const snowGeo = new THREE.InstancedBufferGeometry();
  snowGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
  snowGeo.setIndex([0, 1, 2, 0, 2, 3]);
  const speckAttr = new THREE.InstancedBufferAttribute(specks, 4);
  speckAttr.setUsage(THREE.DynamicDrawUsage);
  snowGeo.setAttribute('aP', speckAttr);
  snowGeo.setAttribute('aR', new THREE.InstancedBufferAttribute(Float32Array.from({ length: PLANKTON }, () => rand()), 1));
  snowGeo.instanceCount = PLANKTON;
  const uSnow = { value: 1 };
  const uFocus = { value: 9.6 };
  const snowVert = (front: number) => /* glsl */ `
    ${WATER} uniform float uSnow,uFocus; in vec4 aP; in float aR; out vec2 q; out vec3 vL; out float vA;
    void main(){ q=position.xy; vec4 v=viewMatrix*vec4(aP.xyz,1.); float z=-v.z; float side=${front > 0 ? 'step(z,uFocus-.25)' : 'step(uFocus-.25,z)'}; float big=pow(aR,9.); float base=.0036+.011*big+.004*aP.w; float coc=min(abs(z-uFocus)/max(z,.6)*.021*z/8.,.16*z/8.); float r=base+coc;
      vec3 d=normalize(aP.xyz-cameraPosition); float f=.35+2.6*pow(max(dot(d,uSun),0.),3.); float keep=min(1.,base*base/(r*r)*1.6+.004);
      vL=(uSunCol*caus(aP.xyz,2.)*f*.62+uTop*1.1)*clear_(max(z-6.,0.))*(1.-.94*uDark)+uGlowS*aP.w*(5.+16.*(1.-big));
      vA=keep*side*step(.7,z)*step(aR*.999,uSnow*.72+aP.w); v.xy+=position.xy*r*(side*step(.001,vA)); gl_Position=projectionMatrix*v; }`.replace('uniform float uSnow', 'uniform vec3 uGlowS; uniform float uSnow');
  const uGlowS = { value: new THREE.Vector3(0.12, 0.72, 1) };
  for (const front of [0, 1]) {
    const m = new THREE.Mesh(
      snowGeo,
      mat(snowVert(front), 'precision highp float; in vec2 q; in vec3 vL; in float vA; out vec4 o; void main(){ float r=length(q); float a=smoothstep(1.,.62,r)*vA; o=vec4(vL*a,a*.16); }', { uSnow, uFocus, uGlowS }, { ...BLEND, depthTest: false }),
    );
    m.frustumCulled = false;
    m.renderOrder = front ? 50 : 5;
    overlay.add(m);
  }

  const fish = new Shoal(bag, mat, WATER, uFocus);
  const sparks = new Sparks(bag, mat, WATER, uFocus, BOX, [0.5, 0.5, 0.62]);
  sparks.points.visible = twist;
  overlay.add(...fish.meshes, sparks.points);

  bag.tree(scene);
  bag.tree(overlay);
  bag.tree(causScene);

  // ---- Water in motion ----------------------------------------------------

  interface Push { x: number; y: number; z: number; vx: number; vy: number; vz: number; r2: number; life: number }
  const pushes: Push[] = Array.from({ length: 12 }, () => ({ x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, r2: 1, life: 0 }));
  let pushAt = 0;
  const stream = new THREE.Vector3();
  const flow = new Float64Array(3);
  let heroJet = 0;

  function waterAt(x: number, y: number, z: number, t: number, jet: boolean) {
    let ux = stream.x + 0.05 * Math.sin(y * 1.3 + t * 0.31) + 0.045 * Math.sin(z * 1.7 - t * 0.23 + y);
    let uy = stream.y + 0.05 * Math.sin(x * 1.1 - t * 0.27) + 0.03 * Math.cos(z * 2.1 + t * 0.19);
    let uz = stream.z + 0.055 * Math.sin(x * 1.5 + y * 0.9 + t * 0.22);
    for (const p of pushes) {
      if (p.life < 0.01) continue;
      const dx = x - p.x;
      const dy = y - p.y;
      const dz = z - p.z;
      const d2 = (dx * dx + dy * dy + dz * dz) / p.r2;
      if (d2 > 9) continue;
      // A puff of water, with the return flow around its sides
      const k = Math.exp(-d2) * p.life;
      const along = (dx * p.vx + dy * p.vy + dz * p.vz) / p.r2;
      ux += k * (p.vx * (1 - d2 * 0.6) + dx * along * 0.6);
      uy += k * (p.vy * (1 - d2 * 0.6) + dy * along * 0.6);
      uz += k * (p.vz * (1 - d2 * 0.6) + dz * along * 0.6);
    }
    if (jet && heroJet > 0.01) {
      const h = hero;
      const dx = x - (h.pos.x - h.axis.x * 0.35);
      const dy = y - (h.pos.y - h.axis.y * 0.35);
      const dz = z - (h.pos.z - h.axis.z * 0.35);
      const k = Math.exp(-(dx * dx + dy * dy + dz * dz) * 0.55) * heroJet;
      ux -= h.axis.x * k;
      uy -= h.axis.y * k;
      uz -= h.axis.z * k;
    }
    flow[0] = ux;
    flow[1] = uy;
    flow[2] = uz;
  }

  const squeeze = (p: number) => {
    p -= Math.floor(p);
    return smooth(0, 0.27, p) * (1 - smooth(0.31, 0.88, p));
  };
  /** The same margin the shader draws, for hanging things from. */
  const margin = (j: Jelly, s: number, a: number, out: THREE.Vector3) => {
    const c = Math.max(squeeze(j.phase - s * 0.12), j.grip * smooth(0, 0.6, s));
    const [wide, high, curl] = kind.bell;
    const th = s * (1.5 + curl * c);
    const r = wide * lerp(1, 0.8, c) * Math.sin(th) * (1 + (0.022 * Math.sin(a * 3 + j.seed) + 0.016 * Math.sin(a * 5 - clockT * 0.6 + j.seed * 2)) * s * s);
    return out.set(Math.cos(a) * r, high * lerp(1, 1.42, c) * Math.cos(th) + 0.018 * Math.sin(a * 2 + clockT * 0.5 + j.seed) * s, Math.sin(a) * r).applyMatrix4(j.m);
  };
  let clockT = 0;

  // Velocities for the simulated chains
  const nv = new Float32Array(NODES * ROWS * 3);
  const root = new THREE.Vector3();
  const v1 = new THREE.Vector3();
  const v2 = new THREE.Vector3();
  const v3 = new THREE.Vector3();
  const rootOf = (j: Jelly, row: number, out: THREE.Vector3) => {
    if (row < ARMS) {
      const a = row * (Math.PI / 2) + 0.4;
      return out.set(Math.cos(a) * 0.1, kind.bell[1] * 0.42 - kind.thick, Math.sin(a) * 0.1).applyMatrix4(j.m);
    }
    // Tentacles sit in the clefts between lappets; every fourth cleft holds a sense organ instead
    const i = row - ARMS;
    const cleft = Math.floor(i / 3) * 4 + (i % 3) + 1;
    return margin(j, 0.975, ((cleft + 0.0) / 32) * TAU, out);
  };
  const lengthOf = (row: number) => (row < ARMS ? kind.arms[0] * (0.9 + 0.1 * ((row * 7) % 3)) : kind.threads[0] * (0.78 + 0.3 * Math.abs(Math.sin(row * 12.9))));

  /** Chains that are not simulated: a wave that travels from root to tip. */
  function drape(j: Jelly, index: number, t: number) {
    for (let r = 0; r < ROWS; r++) {
      rootOf(j, r, root);
      const L = lengthOf(r) * j.scale;
      const o = (index * ROWS + r) * NODES * 4;
      const out = v1.copy(root).sub(j.pos).addScaledVector(j.axis, -v2.copy(root).sub(j.pos).dot(j.axis));
      for (let i = 0; i < NODES; i++) {
        const u = i / (NODES - 1);
        const w = u * (1 - 0.3 * u);
        const s1 = Math.sin(t * 0.8 - u * 4.2 + r * 1.3 + j.seed) * 0.34 * u;
        const s2 = Math.cos(t * 0.6 - u * 3.1 + r * 2.1 + j.seed * 2) * 0.3 * u;
        const k = L * u;
        const spread = 1 - 0.45 * smooth(0, 0.5, u) + 0.05 * Math.sin(u * 9 - t * 1.4 + r);
        nodes[o + i * 4] = j.pos.x + (root.x - j.pos.x - out.x) + out.x * spread - j.axis.x * k + s1 * j.scale - stream.x * -0.9 * w * L * 0.4;
        nodes[o + i * 4 + 1] = j.pos.y + (root.y - j.pos.y - out.y) + out.y * spread - j.axis.y * k + stream.y * 0.36 * w * L;
        nodes[o + i * 4 + 2] = j.pos.z + (root.z - j.pos.z - out.z) + out.z * spread - j.axis.z * k + s2 * j.scale;
      }
    }
  }

  function chains(dt: number, t: number) {
    // Frames are uneven. A correction carried over from a long one must not turn into speed in a short one.
    const inv = 1 / Math.max(dt, 1 / 70);
    const most = 1.8;
    const steps = dt * 60;
    const slack = Math.pow(0.9, steps);
    const keep = 1 - Math.pow(0.92, steps);
    for (let r = 0; r < ROWS; r++) {
      const arm = r < ARMS;
      const L = lengthOf(r) / (NODES - 1);
      const o = r * NODES * 4;
      const q = r * NODES * 3;
      rootOf(hero, r, root);
      // Each beat tugs at the root. The tissue stretches and takes it up, so the tip hardly knows.
      v1.set(root.x - nodes[o], root.y - nodes[o + 1], root.z - nodes[o + 2]);
      for (let i = 1; i < NODES; i++) {
        const w = Math.pow(1 - i / (NODES - 1), 1.5);
        nodes[o + i * 4] += v1.x * w;
        nodes[o + i * 4 + 1] += v1.y * w;
        nodes[o + i * 4 + 2] += v1.z * w;
      }
      let px = (nodes[o] = root.x);
      let py = (nodes[o + 1] = root.y);
      let pz = (nodes[o + 2] = root.z);
      // Leave the bell along its axis, then let the water decide
      let ax = -hero.axis.x;
      let ay = -hero.axis.y;
      let az = -hero.axis.z;
      const drag = 1 - Math.exp(-dt * (arm ? 5.5 : 7));
      for (let i = 1; i < NODES; i++) {
        const k = o + i * 4;
        const v = q + i * 3;
        const x = nodes[k];
        const y = nodes[k + 1];
        const z = nodes[k + 2];
        waterAt(x, y, z, t + r * 0.7, true);
        const u = i / (NODES - 1);
        const curl = arm ? 0.1 : 0.12;
        // The animal is always under way, so the whole length is drawn out behind it
        const lag = arm ? 0.26 + 0.48 * u : 0.24 + 0.54 * u;
        const wx = flow[0] + curl * Math.sin(t * 0.9 + r * 2.4 - i * 0.34) - hero.axis.x * lag;
        const wy = flow[1] - (arm ? 0.06 : 0.03) - hero.axis.y * lag;
        const wz = flow[2] + curl * Math.cos(t * 0.8 + r * 1.9 - i * 0.29) - hero.axis.z * lag;
        const vx = nv[v] + (wx - nv[v]) * drag;
        const vy = nv[v + 1] + (wy - nv[v + 1]) * drag;
        const vz = nv[v + 2] + (wz - nv[v + 2]) * drag;
        let nx = x + vx * dt;
        let ny = y + vy * dt;
        let nz = z + vz * dt;
        const stiff = 1 - Math.pow(1 - (arm ? 0.16 : 0.09) * Math.pow(1 - u, 2.2) - (arm ? 0.02 : 0.009), steps);
        nx += (px + ax * L - nx) * stiff;
        ny += (py + ay * L - ny) * stiff;
        nz += (pz + az * L - nz) * stiff;
        const dx = nx - px;
        const dy = ny - py;
        const dz = nz - pz;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz) + 1e-6;
        let ex = dx / d;
        let ey = dy / d;
        let ez = dz / d;
        // Soft, but no string: a link can only turn so far from the last one, so slack falls into loops and never folds
        const along = ex * ax + ey * ay + ez * az;
        if (along < BEND) {
          const s = Math.sqrt((1 - BEND * BEND) / Math.max(1 - along * along, 1e-6));
          ex = ax * BEND + (ex - ax * along) * s;
          ey = ay * BEND + (ey - ay * along) * s;
          ez = az * BEND + (ez - az * along) * s;
        }
        const f = clamp(d > L ? L + (d - L) * slack : d, L * 0.9, L * 1.3);
        nx = px + ex * f;
        ny = py + ey * f;
        nz = pz + ez * f;
        // Thick water: what the chain itself does to a node is mostly lost again
        nv[v] = vx + (clamp((nx - x) * inv, -most, most) - vx) * keep;
        nv[v + 1] = vy + (clamp((ny - y) * inv, -most, most) - vy) * keep;
        nv[v + 2] = vz + (clamp((nz - z) * inv, -most, most) - vz) * keep;
        nodes[k] = nx;
        nodes[k + 1] = ny;
        nodes[k + 2] = nz;
        ax = ex;
        ay = ey;
        az = ez;
        px = nx;
        py = ny;
        pz = nz;
      }
    }
  }

  const quat = new THREE.Quaternion();
  const quat2 = new THREE.Quaternion();
  const UP = new THREE.Vector3(0, 1, 0);
  const size = new THREE.Vector3();
  function pose(j: Jelly) {
    quat.setFromUnitVectors(UP, j.axis).multiply(quat2.setFromAxisAngle(UP, j.spin));
    j.m.compose(j.pos, quat, size.setScalar(j.scale));
  }

  let startle = 0;
  function swim(dt: number, t: number) {
    const beat = kind.rate * state.pulse;
    shoal.forEach((j, i) => {
      const was = squeeze(j.phase);
      j.phase += dt * beat * j.pace * (i ? 1 : 1 + startle * 1.6);
      const c = squeeze(j.phase);
      const push = Math.max(0, (c - was) / dt);
      const target = i ? 0 : startle;
      j.grip += (target * 0.95 - j.grip) * (1 - Math.exp(-dt * (target > j.grip ? 16 : 3)));
      // Thrust on the squeeze, drag all the time, and a loose pull back to its place in the frame
      j.vel.addScaledVector(j.axis, push * dt * 0.42 * j.scale);
      v1.copy(j.home);
      v1.x += Math.sin(t * 0.11 + i * 2.1) * (i ? 0.7 : 0.16);
      v1.y += Math.sin(t * 0.093 + i) * (i ? 0.5 : 0.1) - 0.1;
      v1.z += Math.sin(t * 0.07 + i * 1.3) * (i ? 0.6 : 0.12);
      j.vel.addScaledVector(v1.sub(j.pos), dt * 0.5);
      waterAt(j.pos.x, j.pos.y, j.pos.z, t, false);
      const s = 1 - Math.exp(-dt * 0.9);
      j.vel.x += (flow[0] - stream.x * 0.55 - j.vel.x) * s;
      j.vel.y += (flow[1] - stream.y * 0.55 - j.vel.y) * s;
      j.vel.z += (flow[2] - j.vel.z) * s;
      j.pos.addScaledVector(j.vel, dt);
      v2.copy(j.lean).addScaledVector(j.vel, 0.5);
      v2.x += state.currentX * 0.55;
      v2.y += state.currentY * 0.25;
      j.axis.lerp(v2.normalize(), 1 - Math.exp(-dt * 0.8)).normalize();
      j.spin += dt * 0.03;
      const want = i < Math.round(state.swarm) ? 1 : 0;
      j.show += (want - j.show) * (1 - Math.exp(-dt * 1.6));
      j.group.visible = j.show > 0.02;
      const base = i ? 0.62 + ((i * 37) % 10) * 0.045 : 1;
      j.scale = base * j.show;
      pose(j);
      j.u.uPhase.value = j.phase;
      j.u.uGrip.value = j.grip;
      j.u.uPulse.value = squeeze(j.phase - 0.08);
      j.u.uScale.value = j.scale;
      if (!i) heroJet += (push * 0.3 - heroJet) * (1 - Math.exp(-dt * 6));
      else if (j.group.visible) drape(j, i, t);
    });
    startle *= Math.exp(-dt * 1.9);
  }

  function plankton(dt: number, t: number) {
    const dark = U.uDark.value as number;
    const ease = 1 - Math.exp(-dt * 5);
    const fade = Math.exp(-dt * 1.35);
    for (let i = 0; i < PLANKTON; i++) {
      const o = i * 4;
      const v = i * 3;
      const x = specks[o];
      const y = specks[o + 1];
      const z = specks[o + 2];
      waterAt(x, y, z, t + (i % 7) * 0.8, true);
      const bx = flow[0] - stream.x;
      const by = flow[1] - stream.y;
      const bz = flow[2] - stream.z;
      drift[v] += (flow[0] - drift[v]) * ease;
      drift[v + 1] += (flow[1] - 0.035 - drift[v + 1]) * ease;
      drift[v + 2] += (flow[2] - drift[v + 2]) * ease;
      let nx = x + drift[v] * dt;
      let ny = y + drift[v + 1] * dt;
      let nz = z + drift[v + 2] * dt;
      if (nx > BOX[0] / 2) nx -= BOX[0];
      else if (nx < -BOX[0] / 2) nx += BOX[0];
      if (ny > BOX[1] / 2) ny -= BOX[1];
      else if (ny < -BOX[1] / 2) ny += BOX[1];
      if (nz > BOX[2] * 0.38) nz -= BOX[2];
      else if (nz < -BOX[2] * 0.62) nz += BOX[2];
      specks[o] = nx;
      specks[o + 1] = ny;
      specks[o + 2] = nz;
      const stir = Math.sqrt(bx * bx + by * by + bz * bz);
      specks[o + 3] = Math.max(specks[o + 3] * fade, dark * smooth(0.22, 1.0, stir));
    }
    speckAttr.needsUpdate = true;
  }

  /** Everything that swims leaves a trail in the dark. */
  function glimmer(dt: number) {
    sparks.step(dt, stream, U.uDark.value as number);
    if (!sparks.points.visible) return;
    fish.wake(sparks);
    for (const j of shoal) {
      if (!j.group.visible) continue;
      const c = squeeze(j.phase);
      const out = c - squeeze(j.phase - 0.03);
      if (out < 0.02) continue;
      // Each stroke throws water back out of the bell
      v1.copy(j.axis).multiplyScalar(-(0.1 + 0.7 * c) * j.scale).add(j.pos);
      sparks.stir(v1.x, v1.y, v1.z, 0.85 * j.scale, clamp(out * 3.4) * 0.6);
    }
  }

  // ---- Light --------------------------------------------------------------

  const col = new THREE.Color();
  const dark = new Spring(twist ? 1 : 0, twist ? 1 : 0, 5, 4.6);
  let dim = twist;
  const RAMP: { sun: V3; top: V3; mid: V3; deep: V3 }[] = [
    { sun: [2.7, 2.65, 2.2], top: [0.1, 0.52, 0.66], mid: [0.022, 0.27, 0.42], deep: [0.004, 0.085, 0.2] },
    { sun: [2.35, 2.2, 1.72], top: [0.032, 0.27, 0.6], mid: [0.0065, 0.105, 0.33], deep: [0.0012, 0.022, 0.105] },
    { sun: [1.15, 1.3, 1.5], top: [0.011, 0.095, 0.34], mid: [0.002, 0.03, 0.15], deep: [0.0005, 0.0055, 0.04] },
    { sun: [0.2, 0.32, 0.5], top: [0.0025, 0.017, 0.075], mid: [0.0006, 0.005, 0.028], deep: [0.0002, 0.001, 0.007] },
  ];
  function light() {
    const x = clamp(state.depth) * (RAMP.length - 1);
    const i = Math.min(RAMP.length - 2, Math.floor(x));
    const f = x - i;
    const d = clamp(dark.x);
    const set = (u: string, k: 'sun' | 'top' | 'mid' | 'deep', left: number) => {
      const a = RAMP[i][k];
      const b = RAMP[i + 1][k];
      (U[u].value as THREE.Color).copy(col.setRGB(lerp(a[0], b[0], f), lerp(a[1], b[1], f), lerp(a[2], b[2], f))).multiplyScalar(lerp(1, left, d));
    };
    set('uSunCol', 'sun', 0.012);
    set('uTop', 'top', 0.035);
    set('uMid', 'mid', 0.035);
    set('uDeep', 'deep', 0.05);
    const el = 1.02;
    (U.uSun.value as THREE.Vector3).set(Math.sin(state.azimuth) * Math.cos(el), Math.sin(el), -Math.cos(state.azimuth) * Math.cos(el));
    U.uMurk.value = lerp(1.15, 0.9, state.depth);
  }

  // ---- Frame --------------------------------------------------------------

  let steps = 0;
  function update(dt: number, time: number) {
    const t = calm ? time * 0.4 : time;
    clockT = t;
    if (morph < 1) {
      morph = Math.min(1, morph + dt * 0.9);
      dress();
    }
    dark.target = dim ? 1 : 0;
    U.uDark.value = clamp(dark.step(dt));
    U.uTime.value = t;
    light();
    // The camera follows the animal, so its own speed shows up as water streaming past
    const go = 0.17 * kind.rate * state.pulse * 2.3;
    v3.copy(hero.axis).multiplyScalar(-go * (0.55 + 0.9 * squeeze(hero.phase - 0.12)));
    stream.x += (v3.x + state.currentX * 0.75 - stream.x) * (1 - Math.exp(-dt * 2));
    stream.y += (v3.y + state.currentY * 0.6 - stream.y) * (1 - Math.exp(-dt * 2));
    stream.z += (v3.z - stream.z) * (1 - Math.exp(-dt * 2));
    for (const p of pushes) {
      p.life *= Math.exp(-dt * 1.15);
      p.x += p.vx * p.life * dt * 0.8;
      p.y += p.vy * p.life * dt * 0.8;
      p.z += p.vz * p.life * dt * 0.8;
      p.r2 += dt * 0.12;
    }
    swim(dt, t);
    chains(Math.max(dt, 1 / 240), t);
    plankton(dt, t);
    fish.step(Math.min(dt, 1 / 30), t, hero.pos, hero.axis);
    glimmer(dt);
    nodeTex.needsUpdate = true;
    const w = U.uWave.value as THREE.Vector4;
    if (w.w >= 0) w.w = w.w > 4 ? -1 : w.w + dt;
    // Left alone in the dark, it flashes now and then anyway
    if (dim && w.w < 0 && Math.floor(t / 3.4) !== steps) {
      steps = Math.floor(t / 3.4);
      w.set(0.15, t, 0, 0);
    }

    renderer.setRenderTarget(causRT);
    renderer.setClearColor(0x000000, 0);
    renderer.clear();
    renderer.render(causScene, noCamera);
    renderer.setRenderTarget(null);

    orbit.step(dt);
    const h = renderer.getDrawingBufferSize(size2).y;
    (U.uView.value as THREE.Vector2).set((2 * Math.tan((camera.fov * Math.PI) / 360)) / camera.zoom / h, h);
    uFocus.value = v1.copy(hero.pos).sub(camera.position).dot(camera.getWorldDirection(v2));
    look.focus = uFocus.value;
    look.exposure = state.exposure * lerp(1, 1.35, U.uDark.value as number);
    look.bloom = lerp(0.12, 0.2, U.uDark.value as number);
    uSnow.value = state.snow;
  }
  const size2 = new THREE.Vector2();

  // ---- Hands --------------------------------------------------------------

  const plane = new THREE.Plane();
  const hit = new THREE.Vector3();
  const last = new THREE.Vector3();
  let had = false;
  let holding = false;
  const inverse = new THREE.Matrix4();

  function touchBell(p: PointerInfo) {
    v1.copy(hero.axis).multiplyScalar(kind.bell[1] * 0.35).add(hero.pos);
    if (p.ray.distanceToPoint(v1) > kind.bell[0] * 0.92) return false;
    p.ray.closestPointToPoint(v1, hit);
    hit.addScaledVector(p.ray.direction, -0.6).applyMatrix4(inverse.copy(hero.m).invert());
    (U.uWave.value as THREE.Vector4).set(clamp(Math.hypot(hit.x, hit.z)), Math.atan2(hit.z, hit.x), 0, 0);
    startle = 1;
    fish.alert(hero.pos, 2.6);
    return true;
  }

  function pointer(p: PointerInfo) {
    plane.setFromNormalAndCoplanarPoint(camera.getWorldDirection(v2).negate(), hero.pos);
    const on = p.ray.intersectPlane(plane, hit);
    if (p.type === 'down') {
      holding = touchBell(p) || (on !== null && hit.distanceTo(hero.pos) < 1.7);
      if (p.ray.intersectPlane(plane, last)) sparks.stir(last.x, last.y, last.z, 0.95, 1);
      had = true;
      return holding;
    }
    if (p.type === 'up') {
      holding = false;
      return true;
    }
    v1.copy(hero.axis).multiplyScalar(kind.bell[1] * 0.35).add(hero.pos);
    if (p.ray.distanceToPoint(v1) < kind.bell[0] * 0.92) canvas.dataset.cursor = 'touch';
    else delete canvas.dataset.cursor;
    fish.threat(p.ray, on && had ? hit.distanceTo(last) / Math.max(p.dt, 0.008) : 0);
    if (!on) return holding;
    if (had) {
      v3.copy(hit).sub(last);
      const d = v3.length();
      if (d > 0.03) {
        const q = pushes[pushAt];
        const speed = clamp(d / Math.max(p.dt, 0.008), 0, holding ? 5 : 3);
        pushAt = (pushAt + 1) % pushes.length;
        for (let s = 0; s < d; s += 0.2) sparks.stir(last.x + (v3.x * s) / d, last.y + (v3.y * s) / d, last.z + (v3.z * s) / d, holding ? 0.72 : 0.5, 0.45 + 0.2 * speed);
        v3.multiplyScalar(speed / d);
        Object.assign(q, { x: hit.x, y: hit.y, z: hit.z + (rand() - 0.5) * 0.3, vx: v3.x, vy: v3.y, vz: v3.z, r2: holding ? 0.42 : 0.24, life: holding ? 0.85 : 0.5 });
        last.copy(hit);
      }
    }
    if (!had) last.copy(hit);
    had = true;
    return holding;
  }

  // Start with everything already trailing
  light();
  for (let i = 0; i < SHOAL; i++) shoal[i].show = i < state.swarm ? 1 : 0;
  shoal.forEach((j, i) => {
    j.scale = j.show * (i ? 0.62 + ((i * 37) % 10) * 0.045 : 1);
    pose(j);
    drape(j, i, 0);
  });
  stream.copy(hero.axis).multiplyScalar(-0.16);
  for (let i = 0; i < 420; i++) {
    clockT = i / 60 - 7;
    swim(1 / 60, clockT);
    chains(1 / 60, clockT);
    fish.step(1 / 60, clockT, hero.pos, hero.axis);
  }
  if (twist) (U.uWave.value as THREE.Vector4).set(0.2, 0.6, 0, 0);
  orbit.snap();

  const bind = (key: 'currentX' | 'currentY' | 'pulse' | 'depth' | 'swarm' | 'snow') => ({ get: () => state[key], set: (v: number) => void (state[key] = v) });
  const metres = (v: number) => Math.round(3 * Math.pow(240, v));

  return {
    scene,
    overlay,
    camera,
    look,
    modes: [
      {
        label: 'Kind',
        options: ['Nettle', 'Moon', 'Mauve'],
        get: () => state.kind,
        set: (i) => {
          if (i === state.kind) return;
          from = kind;
          state.kind = i;
          morph = 0;
        },
      },
    ],
    controls: [
      { kind: 'dial', label: 'Sunlight direction', get: () => state.azimuth, set: (v) => (state.azimuth = v) },
      { kind: 'pad', label: 'Current', x: { min: -1, max: 1, ...bind('currentX') }, y: { min: -1, max: 1, ...bind('currentY') } },
      { kind: 'wheel', label: 'Depth', ends: ['Surface', 'Abyss'], min: 0, max: 1, ...bind('depth'), read: (v) => `${metres(v)} m` },
      { kind: 'knob', label: 'Pulse', min: 0.2, max: 2.6, ...bind('pulse'), read: (v) => `${(v * kind.rate * 60).toFixed(0)} bpm` },
      { kind: 'knob', label: 'Bloom', min: 1, max: SHOAL, ...bind('swarm'), read: (v) => `${Math.round(v)}` },
    ],
    twist: { get: () => dim, set: (on) => (dim = on) },
    params: [
      { key: 'kind', get: () => ['chrysaora', 'aurelia', 'pelagia'][state.kind] },
      { key: 'depthM', get: () => metres(state.depth), digits: 0 },
      { key: 'pulseRate', get: () => state.pulse, set: (v) => (state.pulse = v), min: 0.2, max: 2.6 },
      { key: 'bloom', get: () => Math.round(state.swarm), set: (v) => (state.swarm = v), min: 1, max: SHOAL, digits: 0 },
      { key: 'fish', get: () => fish.count, set: (v) => (fish.count = Math.round(v)), min: 0, max: FISH, digits: 0 },
      { key: 'alarm', get: () => fish.alarm },
      { key: 'snow', get: () => state.snow, set: (v) => (state.snow = v), min: 0, max: 1.4 },
      { key: 'exposure', get: () => state.exposure, set: (v) => (state.exposure = v), min: 0.4, max: 2.2 },
      { key: 'squeeze', get: () => squeeze(hero.phase) },
      { key: 'speed', get: () => hero.vel.length() },
      { key: 'nodes', get: () => NODES * ROWS, digits: 0 },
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
