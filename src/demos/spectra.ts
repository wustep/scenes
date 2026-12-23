import * as THREE from 'three';
import { Air } from '../core/air';
import { NOISE, SHADOW } from '../core/glsl';
import { Bag, Pass, SkyBake, Spring, SunShadow, clamp, lerp, patchPhysical, rng, type Uniforms } from '../core/gpu';
import { Orbit } from '../core/orbit';
import { defaultLook } from '../core/post';
import { BLACK, GLASS, GRATING, MIRROR, STRIDE, Tracer, arc, cauchy, flat, wavelength, type Body } from '../core/rays';
import { extrude, fillet, gear, ringPoints, turn, type P2 } from '../core/shapes';
import type { Demo, DemoContext, PointerInfo } from '../core/types';

/*
 * An optical bench in a dark lab.
 *
 * Every wavelength is traced on its own through real glass, so the prism splits
 * white because its index does, and the lens puts white back together. The rays
 * are drawn into one overhead map of light. The haze, the reflections in the
 * bench, the card and the inside of the glass all read that same map.
 *
 * You can't see light go by, only what it lands on. So there is smoke in the room,
 * which curls away from your hand, and dust that takes the colour of the ray it is in.
 */

const AREA: P2 = [6.8, 4.0];
const BEAM_Y = 0.55;
const BEAM_H = 0.05;
const PITCH = 0.5;
const RC = 0.8; // prism circumradius
const LENS_R = 1.12;
const LENS_A = 0.62;
const LENS_X = LENS_R - Math.sqrt(LENS_R ** 2 - LENS_A ** 2) + 0.045; // half thickness on the axis
const FLOOR = 0.176; // top of a stage
const TOP = 1.0;
const ND = 1.62;
const DEG = Math.PI / 180;

const LAB = /* glsl */ `
${NOISE}
uniform float uDim;
float card(vec3 d,vec3 c,vec2 h,float soft){ vec3 r=normalize(cross(vec3(0.,1.,0.),c)),u=cross(c,r); float k=dot(d,c); if(k<=0.) return 0.; vec2 q=vec2(dot(d,r),dot(d,u))/k; vec2 e=smoothstep(h+soft,h-soft,abs(q)); q/=h; return e.x*e.y*(.22+1.1*exp(-dot(q-vec2(.25,.2),q-vec2(.25,.2))*1.6)); }
float led(vec3 d,vec3 c,float r){ return smoothstep(r,r*.82,acos(clamp(dot(d,normalize(c)),-1.,1.))); }
vec3 sky(vec3 d){
  vec3 c=mix(vec3(.008,.0084,.0095),vec3(.020,.022,.027),smoothstep(-.1,.9,d.y));
  c+=vec3(.86,.93,1.)*card(d,normalize(vec3(-.35,.95,-.52)),vec2(.70,.22),.05)*2.3;
  c+=vec3(.80,.90,1.)*card(d,normalize(vec3(.62,.36,-.80)),vec2(.045,.50),.012)*8.5;
  c+=vec3(1.,.76,.52)*card(d,normalize(vec3(-.90,.32,-.38)),vec2(.07,.38),.02)*5.;
  c+=vec3(.55,.72,1.)*card(d,normalize(vec3(.30,.55,.80)),vec2(.42,.06),.02)*1.6;
  // A long low strip behind the bench, so that black things have edges
  c+=vec3(.46,.66,1.)*smoothstep(1.35,.55,abs(atan(d.x,-d.z)))*smoothstep(.12,.20,d.y)*smoothstep(.52,.36,d.y)*(.24+.34*exp(-sq(atan(d.x,-d.z)-.35)*3.));
  return c*uDim+vec3(0.);
}`;

/** The one map of light, and every way of looking at it. */
const BENCH = /* glsl */ `
uniform sampler2D uLight,uSmoke,uAir; uniform float uHaze,uClock,uSpeckle;
const vec2 AREA=vec2(${AREA[0].toFixed(2)},${AREA[1].toFixed(2)});
const float BY=${BEAM_Y.toFixed(3)}; const float BH=${BEAM_H.toFixed(3)};
vec2 lmap(vec2 p){ return p/(2.*AREA)+.5; }
float sheet(float y){ return smoothstep(BH+.035,BH-.035,abs(y-BY)); }
vec3 lightAt(vec2 p,float lod){ return textureLod(uLight,lmap(p),lod).rgb; }
float smoke(vec3 p){
  vec3 k=textureLod(uAir,lmap(p.xz),0.).xyz; vec2 q=p.xz+k.yz;
  vec2 a=textureLod(uSmoke,q*.23+vec2(uClock*.0080,p.y*.45),1.).rg, b=textureLod(uSmoke,q*.71+vec2(-uClock*.0130,uClock*.006+p.y*.9)+a*.10,1.).gb;
  return (.05+2.5*a.r*a.r*a.r+2.7*b.x*b.x*b.y*(.35+a.g))*mix(k.x,1.,.45); }
// Haze lit by the beams along a ray
vec3 beamRay(vec3 o,vec3 d,float tmax,float jit){
  float a=(BY-BH-.04-o.y)/d.y, b=(BY+BH+.04-o.y)/d.y; if(abs(d.y)<1e-4){ a=abs(o.y-BY)<BH+.04?0.:1e5; b=a+tmax; }
  float t0=max(min(a,b),0.), t1=min(max(a,b),min(tmax,t0+5.)); if(t1<=t0) return vec3(0.);
  const int N=9; float dt=(t1-t0)/float(N); vec3 s=vec3(0.); float lod=clamp(log2(dt*length(d.xz)*150.),0.,5.);
  for(int i=0;i<N;i++){ vec3 q=o+d*(t0+(float(i)+jit)*dt); s+=lightAt(q.xz,lod)*sheet(q.y); }
  return s*dt; }
// The same beams mirrored in something that is not quite a mirror
vec3 streak(vec3 p,vec3 r,float rough,float jit){
  float a=(BY-BH-.03-p.y)/r.y, b=(BY+BH+.03-p.y)/r.y; float t0=max(min(a,b),0.),t1=min(max(a,b),7.); if(t1<=t0||abs(r.y)<1e-3) return vec3(0.);
  const int N=7; float dt=(t1-t0)/float(N); vec3 s=vec3(0.);
  for(int i=0;i<N;i++){ float t=t0+(float(i)+jit)*dt; vec3 q=p+r*t; s+=lightAt(q.xz,clamp(log2(1.+rough*t*150.),0.,7.))*sheet(q.y); }
  return s*dt; }
// Light that the haze passes on to whatever stands nearby
vec3 spill(vec3 p,vec3 n){ return (lightAt(p.xz+n.xz*.22,4.6)*.5+lightAt(p.xz+n.xz*.6,6.2)*1.1)*exp(-abs(p.y-BY)*.8); }
`;

const HEAD = /* glsl */ `
precision highp float; precision highp sampler2D; precision highp samplerCube;
${NOISE}
${SHADOW}
${BENCH}
uniform samplerCube uEnv; uniform vec3 uSun,uSunCol;
const float SCAT=58.;
vec3 board(vec3 p,vec3 V,bool full){
  vec2 q=p.xz; vec2 c=floor(q/${PITCH.toFixed(2)}+.5)*${PITCH.toFixed(2)}; vec2 e=q-c; float r=length(e); vec2 en=e/max(r,1e-4);
  float px=full?max(length(dFdx(q)),length(dFdy(q)))*.7:.010;
  float hole=smoothstep(.058+px,.058-px,r), sink=smoothstep(.086+px,.086-px,r)*(1.-hole);
  float grain=full?(vnoise(q*230.)*.6+vnoise(q*97.)*.4-.5)*smoothstep(.012,.002,px):0.;
  float wear=fbm3(q*1.3+4.); float rub=smoothstep(.55,.8,fbm3(q*vec2(2.2,5.)+11.));
  vec3 n=normalize(vec3(-en.x*sink*.75+grain*.05,1.,-en.y*sink*.75+grain*.05));
  float rough=.34+.12*wear+.06*rub; float nv=clamp(dot(n,V),0.,1.); float F=.040+.50*pow(1.-nv,5.);
  vec3 R=reflect(-V,n); R.y=max(R.y,.02);
  float sh=full?sunShadow(p,vec3(0.,1.,0.)):1.;
  vec3 base=mix(vec3(.016,.0168,.019),vec3(.030,.031,.035),wear)*(1.+.9*sink);
  vec3 near=spill(p,vec3(0.));
  vec3 col=base*(uSunCol*sh*max(dot(n,uSun),0.)+near*3.2);
  vec3 lamps=textureLod(uEnv,R,4.2).rgb; lamps*=1.4/(1.+1.2*max(lamps.r,max(lamps.g,lamps.b))); // a rough bench spreads a bright lamp out until it's a sheen
  col+=F*(lamps*mix(.35,1.,sh)+streak(p,R,rough,full?ign(gl_FragCoord.xy):.5)*SCAT*(1.+1.4*sink));
  col+=near*.010*(1.+grain*1.5)+lightAt(q,2.6)*.006;
  if(full){ // Dust finds the light before anything else does
    vec2 g=q*64.; vec2 gi=floor(g); vec3 h=hash32(gi); float d=length(fract(g)-.2-.6*h.xy); float mote=step(.93,h.z)*smoothstep(.11+px*50.,.0,d);
    col+=mote*(near*.22+lightAt(q,3.4)*.10+uSunCol*sh*.012)*(1.-hole); }
  col*=1.-.94*hole; col+=hole*near*.010*smoothstep(0.,.05,dot(e,-V.xz));
  return col;
}
float edgeFade(vec2 p){ return smoothstep(13.,6.5,length(p*vec2(.86,1.))); }
`;

const PLAIN = /* glsl */ `
out vec3 vP,vN,vO;
void main(){ vec4 w=modelMatrix*vec4(position,1.); vP=w.xyz; vO=position; vN=normalize(mat3(modelMatrix)*normal); gl_Position=projectionMatrix*viewMatrix*w; }`;

/** Glass is traced for real: in through the face you see, round the inside until it finds a way out. */
const GLASS_FRAG = (lens: boolean) => /* glsl */ `
in vec3 vP,vN,vO; out vec4 o; uniform vec4 uPose; uniform vec2 uIndex;
vec3 toL(vec3 p){ vec2 e=p.xz-uPose.xy; return vec3(uPose.z*e.x+uPose.w*e.y,p.y,-uPose.w*e.x+uPose.z*e.y); }
vec3 toW(vec3 p){ return vec3(uPose.z*p.x-uPose.w*p.z+uPose.x,p.y,uPose.w*p.x+uPose.z*p.z+uPose.y); }
vec3 dirL(vec3 d){ return vec3(uPose.z*d.x+uPose.w*d.z,d.y,-uPose.w*d.x+uPose.z*d.z); }
vec3 dirW(vec3 d){ return vec3(uPose.z*d.x-uPose.w*d.z,d.y,uPose.w*d.x+uPose.z*d.z); }
const float Y0=${FLOOR.toFixed(3)}, Y1=${TOP.toFixed(3)}, BEV=.017;
float leave(vec3 q,vec3 d,out vec3 n){
  float t=1e5,s; n=vec3(0.,1.,0.);
  if(d.y>1e-5){ t=(Y1-q.y)/d.y; } else if(d.y<-1e-5){ t=(Y0-q.y)/d.y; n=vec3(0.,-1.,0.); }
  ${
    lens
      ? `for(int i=0;i<2;i++){ float sg=i==0?1.:-1.; vec2 c=vec2(sg*${(LENS_X - LENS_R).toFixed(4)},0.); vec2 e=q.xz-c; float a=dot(d.xz,d.xz),b=dot(e,d.xz),k=dot(e,e)-${(LENS_R ** 2).toFixed(4)}; float h=b*b-a*k;
      if(h>0.&&a>1e-7){ s=(-b+sqrt(h))/a; if(s>0.&&s<t){ t=s; vec2 m=(e+d.xz*s)/${LENS_R.toFixed(3)}; n=vec3(m.x,0.,m.y); } } }
    if(abs(d.z)>1e-5){ s=(sign(d.z)*${LENS_A.toFixed(3)}-q.z)/d.z; if(s<t){ t=s; n=vec3(0.,0.,sign(d.z)); } }`
      : `vec3 m0; for(int i=0;i<3;i++){ float a=1.0471976+float(i)*2.0943951; vec3 m=vec3(cos(a),0.,sin(a)); float k=dot(d,m); if(k>1e-5){ s=(${(RC / 2).toFixed(4)}-dot(q,m))/k; if(s<t){ t=s; n=m; } } }
`
  }
  return max(t,0.);
}
// Distance to the nearest edge. The edges are ground, so they scatter instead of refracting.
float edge(vec3 q){
  float a=1e3,b=1e3,g; g=Y1-q.y; a=g; g=q.y-Y0+.012; if(g<a){ b=a; a=g; } else b=g;
  ${
    lens
      ? `for(int i=0;i<2;i++){ float sg=i==0?1.:-1.; g=${LENS_R.toFixed(3)}-length(q.xz-vec2(sg*${(LENS_X - LENS_R).toFixed(4)},0.)); if(g<a){ b=a; a=g; } else b=min(b,g); }
  g=${LENS_A.toFixed(3)}-abs(q.z); if(g<a){ b=a; a=g; } else b=min(b,g);`
      : `for(int i=0;i<3;i++){ float t=1.0471976+float(i)*2.0943951; g=${(RC / 2).toFixed(4)}-dot(q,vec3(cos(t),0.,sin(t))); if(g<a){ b=a; a=g; } else b=min(b,g); }`
  }
  return b; }
vec3 ground(vec3 p,vec3 n){ return vec3(.80,.86,.92)*(uSunCol*.085+spill(p,n)*7.+lightAt(p.xz,2.5)*sheet(p.y)*3.); }
float fres(float ci,float eta){ float g=eta*eta-1.+ci*ci; if(g<=0.) return 1.; g=sqrt(g); float a=(g-ci)/(g+ci),b=(ci*(g+ci)-1.)/(ci*(g-ci)+1.); return .5*a*a*(1.+b*b); }
float gJit;
// What lies that way, both in world space, with the lamps overhead kept apart
vec3 world(vec3 p,vec3 d,out vec3 lamps){ lamps=vec3(0.);
  if(d.y<-1e-3){
    float t=(p.y-.16)/-d.y; vec3 h=p+d*t; float r=length(h.xz-uPose.xy);
    if(r<.98&&t>0.){ float tick=smoothstep(.02,.0,abs(fract(atan(h.z-uPose.y,h.x-uPose.x)*57.2958/10.+.5)-.5)-.02)*smoothstep(.02,.0,abs(r-.89)-.035); float pr=smoothstep(.835,.820,r); vec3 R=reflect(d,vec3(0.,1.,0.)); return vec3(.012,.013,.015)*(1.+2.*abs(r-.83)*pr)+tick*vec3(.14)+(textureLod(uEnv,R,3.).rgb*.045+vec3(.03)*smoothstep(.012,.0,abs(r-.83)))+spill(h,vec3(0.))*.10+beamRay(p,d,t,gJit)*SCAT*uHaze; }
    t=p.y/-d.y; h=p+d*t; return board(h,-d,false)*edgeFade(h.xz)+beamRay(p,d,t,gJit)*SCAT*uHaze; }
  lamps=textureLod(uEnv,d,0.).rgb*1.25; return beamRay(p,d,5.,gJit)*SCAT*uHaze;
}
vec3 world(vec3 p,vec3 d){ vec3 l,c=world(p,d,l); return c+l; }
void main(){
  vec3 rd=normalize(vP-cameraPosition),N=normalize(vN); if(dot(N,rd)>0.) N=normalize(N-1.02*dot(N,rd)*rd);
  gJit=ign(gl_FragCoord.xy);
  vec3 q0=toL(vP),d0=dirL(rd),n0=dirL(N); float ci=-dot(d0,n0);
  float smear=fbm3(vO.xy*3.+vO.z*4.); float F=fres(ci,uIndex.x+uIndex.y*3.);
  vec3 col=F*world(vP,reflect(rd,N));
  col+=pow(max(dot(N,normalize(uSun-rd)),0.),900.)*uSunCol*2.;
  col+=(.0010+.0045*smoothstep(.55,.8,smear))*(spill(vP,N)*2.+uSunCol*.10); // fingerprints
  float rim=smoothstep(BEV+.008,BEV-.004,edge(q0-n0*.004)); vec3 matte=ground(vP,N),lit=vec3(0.);
  if(rim<.99) for(int c=0;c<3;c++){
    float um=c==0?.615:c==1?.540:.462; float n=uIndex.x+uIndex.y/(um*um);
    vec3 q=q0,d=refract(d0,n0,1./n); float w=1.-F; float got=0.;
    for(int b=0;b<6;b++){
      vec3 m; float t=leave(q,d,m); vec3 a=toW(q),dw=dirW(d);
      got+=w*beamRay(a,dw,t,gJit)[c]*SCAT*.55; // what little the glass itself scatters
      w*=exp(-t*(c==1?.035:c==0?.075:.055));
      q+=d*t; float fr=smoothstep(BEV+.004,BEV-.004,edge(q)); if(fr>0.){ got+=w*fr*.75*ground(toW(q),dirW(m))[c]; w*=1.-fr*.8; }
      float cx=dot(d,m); float R=fres(cx,1./n);
      if(R<.999){ vec3 e=refract(d,-m,n); if(dot(e,e)>.5){ vec3 l; got+=w*(1.-R)*world(toW(q),dirW(e),l)[c]; lit[c]+=w*(1.-R)*l[c]; } }
      w*=R; if(w<.015) break;
      d=reflect(d,m); q+=d*1e-4;
    }
    col[c]+=got;
  }
  // A face that happens to look straight at a lamp would be nothing but white, and brighter than the beam
  col+=lit/(1.+.42*max(lit.r,max(lit.g,lit.b)));
  o=vec4(mix(col,matte*1.5+F*world(vP,reflect(rd,N))*.6,rim*.85),1.);
}`;

type Name = 'lamp' | 'prism' | 'twin' | 'lens' | 'mirror' | 'gate' | 'comb' | 'card';
type Spot = [x: number, z: number, a: number];

interface Optic {
  name: Name;
  node: THREE.Group;
  body: Body;
  x: Spring;
  z: Spring;
  a: Spring;
  /** Radius of the turning ring, height, and how far the body reaches sideways. */
  ring: number;
  tall: number;
  wide: number;
  hot: { value: number };
}

export function createSpectra({ renderer, canvas, twist, calm }: DemoContext): Demo {
  const bag = new Bag();
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(27, 1, 0.1, 80);
  const orbit = new Orbit(camera, {
    target: new THREE.Vector3(0.12, 0.3, 0.2),
    radius: 11.9,
    yaw: 0.0,
    pitch: 0.5,
    yawRange: 1.3,
    pitchRange: [0.2, 1.45],
    radiusRange: [4.2, 17],
  });
  const look = defaultLook({ exposure: 1, aperture: 0.024, maxBlur: 0.014, bloom: 0.085, ao: 0.85, aoRadius: 0.4, vignette: 0.6, grain: 0.02, contrast: 1.22, saturation: 1.16 });
  look.shadowTint.setRGB(0.985, 0.995, 1.025);
  look.highTint.setRGB(1.01, 1, 0.99);

  const state = { setup: 0, lamp: 0, slit: 0.075, abbe: 9, haze: 0.62, aim: 0, shift: 0, exposure: 1.15, speed: 1 };

  // ---- Light map ----------------------------------------------------------

  const tracer = new Tracer(30000);
  const LW = 2304;
  const lightRT = bag.add(
    new THREE.WebGLRenderTarget(LW, Math.round((LW * AREA[1]) / AREA[0]), {
      type: THREE.HalfFloatType,
      depthBuffer: false,
      generateMipmaps: true,
      minFilter: THREE.LinearMipmapLinearFilter,
      magFilter: THREE.LinearFilter,
    }),
  );
  const smokeRT = bag.add(new THREE.WebGLRenderTarget(256, 256, { depthBuffer: false, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter, wrapS: THREE.RepeatWrapping, wrapT: THREE.RepeatWrapping }));
  {
    const p = new Pass(/* glsl */ `precision highp float; in vec2 vUv; out vec4 o; ${NOISE}
      float tile(vec2 p,float n){ vec2 i=floor(p),f=fract(p); vec2 u=f*f*(3.-2.*f); 
        return mix(mix(hash12(mod(i,n)),hash12(mod(i+vec2(1,0),n)),u.x),mix(hash12(mod(i+vec2(0,1),n)),hash12(mod(i+vec2(1,1),n)),u.x),u.y); }
      float f(vec2 p,float s){ float a=.5,r=0.,n=6.; for(int i=0;i<6;i++){ r+=a*tile(p*n+s*n,n); n*=2.; a*=.52; } return r; }
      void main(){ vec2 w=vec2(f(vUv,3.),f(vUv,7.)); o=vec4(smoothstep(.22,.82,f(vUv+w*.0,11.)),smoothstep(.2,.8,f(vUv,17.)),smoothstep(.2,.8,f(vUv,23.)),1.); }`);
    p.render(renderer, smokeRT);
    p.dispose();
  }
  const air = bag.add(new Air(renderer, [AREA[0], AREA[1]]));
  const uPulse = { value: new THREE.Vector4(0, 1.55, 0.07, 0) }; // clock, spacing, length, mix
  const ribbonGeo = new THREE.InstancedBufferGeometry();
  ribbonGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, -1, 0, 1, -1, 0, 1, 1, 0, 0, 1, 0]), 3));
  ribbonGeo.setIndex([0, 1, 2, 0, 2, 3]);
  const ribbons = new THREE.InstancedInterleavedBuffer(tracer.out, STRIDE);
  ribbons.setUsage(THREE.DynamicDrawUsage);
  ['iAB', 'iHT', 'iCol', 'iTan'].forEach((n, i) => ribbonGeo.setAttribute(n, new THREE.InterleavedBufferAttribute(ribbons, 4, i * 4)));
  const ribbonMat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms: { uPulse },
    vertexShader: /* glsl */ `
      in vec4 iAB,iHT,iCol,iTan; out vec2 vS,vW; flat out vec4 fHT; flat out vec4 fCol;
      const float LEAST=.0075;
      void main(){
        vec2 a=iAB.xy,b=iAB.zw,d=b-a; float L=max(length(d),1e-5); d/=L; vec2 n=vec2(-d.y,d.x);
        fHT=vec4(max(iHT.xy,LEAST),iHT.zw); fCol=iCol;
        float h=mix(fHT.x,fHT.y,position.x); vec2 t=mix(iTan.xy,iTan.zw,position.x); float k=dot(t,n); k=abs(k)<.28?(k<0.?-.28:.28):k;
        vec2 p=mix(a,b,position.x)+t/k*h*position.y; vec2 q=p-a; vW=p; vS=vec2(dot(q,d)/L,dot(q,n));
        gl_Position=vec4(p/vec2(${AREA[0].toFixed(2)},${AREA[1].toFixed(2)}),0.,1.); }`,
    fragmentShader: /* glsl */ `
      precision highp float; in vec2 vS,vW; flat in vec4 fHT; flat in vec4 fCol; out vec4 o; uniform vec4 uPulse;
      void main(){ float s=clamp(vS.x,0.,1.); float h=mix(fHT.x,fHT.y,s); float k=max(0.,1.-abs(vS.y)/h)/h;
        float t=mix(fHT.z,fHT.w,vS.x)-uPulse.x; float x=t-uPulse.y*floor(t/uPulse.y+.5); float g=exp(-x*x/(uPulse.z*uPulse.z))*uPulse.y/(uPulse.z*1.7725);
        k*=mix(1.,.05+.42*g,uPulse.w); vec2 e=smoothstep(vec2(0.),vec2(1.5,1.3),vec2(${AREA[0].toFixed(2)},${AREA[1].toFixed(2)})-abs(vW)); k*=e.x*e.y; o=vec4(fCol.rgb*k,1.); }`,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    depthTest: false,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const ribbonScene = bag.wing();
  const ribbonMesh = new THREE.Mesh(ribbonGeo, ribbonMat);
  ribbonMesh.frustumCulled = false;
  ribbonScene.add(ribbonMesh);
  const noCamera = new THREE.Camera();

  // ---- Shared light -------------------------------------------------------

  const shadow = bag.add(new SunShadow(2048, 5.4, 16, 0.16, 0.012));
  const U: Uniforms = {
    ...shadow.uniforms,
    uSun: { value: new THREE.Vector3(-0.34, 0.86, -0.38).normalize() },
    uSunCol: { value: new THREE.Color(1.06, 1.14, 1.27) },
    uEnv: { value: null },
    uLight: { value: lightRT.texture },
    uSmoke: { value: smokeRT.texture },
    uAir: air.uniforms.uAir,
    uHaze: { value: state.haze },
    uClock: { value: 0 },
    uSpeckle: { value: 0 },
  };
  const lab = bag.add(new SkyBake(renderer, LAB, { uDim: { value: 1 } }, 512));
  scene.environment = lab.bake();
  U.uEnv.value = lab.cube.texture;
  shadow.aim(U.uSun.value as THREE.Vector3, new THREE.Vector3(0, 0.4, 0));
  const key = new THREE.DirectionalLight(0xffffff, 1);
  key.position.copy(U.uSun.value as THREE.Vector3).multiplyScalar(10);
  key.color.copy(U.uSunCol.value as THREE.Color);
  key.intensity = 3.0;
  scene.add(key, key.target);

  // ---- Materials ----------------------------------------------------------

  const BEAMLIT = /* glsl */ `
    vec3 nW=inverseTransformDirection(normal,viewMatrix), vW=normalize(cameraPosition-vWPos); vec3 rW=reflect(-vW,nW);
    vec3 f0=mix(vec3(.04),diffuseColor.rgb,metalnessFactor); vec3 fr=f0+(1.-f0)*pow(1.-clamp(dot(nW,vW),0.,1.),5.);
    float jj=ign(gl_FragCoord.xy);
    vec3 dif=diffuseColor.rgb*(1.-.6*metalnessFactor)+.012;
    outgoingLight+=dif*spill(vWPos,nW)*3.4+fr*streak(vWPos+nW*.01,rW,roughnessFactor*.55,jj)*34.;
    outgoingLight+=(dif+fr*.35)*lightAt(vWPos.xz+nW.xz*.012,.5)*sheet(vWPos.y)*step(.05,length(nW.xz))*3.0;`;
  const metal = (color: number[], roughness: number, metalness = 1, surface = '', keyName = '') =>
    patchPhysical(new THREE.MeshStandardMaterial({ color: new THREE.Color(color[0], color[1], color[2]), roughness, metalness }), {
      key: `spectra-metal-${keyName}`,
      uniforms: U,
      pars: `${NOISE}${SHADOW}${BENCH}`,
      surface: `float gr=vnoise(vOPos*90.)-.5; normal=normalize(normal+gr*.03*fwidth(1.)); roughnessFactor*=.85+.4*fbm3(vOPos.xz*3.+vOPos.y*2.); ${surface}`,
      sun: 'sunShadow(vWPos,inverseTransformDirection(normal,viewMatrix))',
      final: BEAMLIT,
    });
  const black = metal([0.028, 0.029, 0.032], 0.42, 0.35);
  // Frames are black too, but their corners are cut after they are blacked, which leaves a line of bare metal
  const frame = metal([0.028, 0.029, 0.032], 0.42, 0.35, 'float cx=abs(vONrm.x),cut=smoothstep(.2,.4,cx)*smoothstep(.98,.9,cx); diffuseColor.rgb=mix(diffuseColor.rgb,vec3(.60,.62,.66),cut); metalnessFactor=mix(metalnessFactor,1.,cut); roughnessFactor=mix(roughnessFactor,.34,cut);', 'frame');
  const steel = metal([0.62, 0.63, 0.65], 0.2);
  const brass = metal([0.83, 0.6, 0.27], 0.2);
  const rubber = metal([0.012, 0.012, 0.013], 0.7, 0);

  // Stage tops carry engraved degrees that light up under your hand
  const stageMat = (hot: { value: number }, r: number) => {
    const m = patchPhysical(new THREE.MeshStandardMaterial({ color: new THREE.Color(0.026, 0.027, 0.03), roughness: 0.4, metalness: 0.35 }), {
      key: 'spectra-stage',
      uniforms: { ...U, uHot: hot, uStage: { value: r } },
      pars: `${NOISE}${SHADOW}${BENCH} uniform float uHot,uStage;`,
      surface: `float rr=length(vOPos.xz); if(vONrm.y>.5&&rr>uStage*.5){ float dg=atan(vOPos.z,vOPos.x)*57.2958; float big=step(abs(fract(dg/30.+.5)-.5)*30.,1.); float lon=mix(.62,1.,big);
        float d1=abs(fract(dg/5.+.5)-.5)*5.*.01745*rr; float w=.0042; float aa=fwidth(rr)*.8+1e-4; float inn=uStage*.965-.105*lon*uStage; float k=smoothstep(w+aa,w-aa,d1)*smoothstep(inn-aa,inn+aa,rr)*smoothstep(uStage*.965+aa,uStage*.965-aa,rr);
        diffuseColor.rgb=mix(diffuseColor.rgb,vec3(.55,.56,.58),k); roughnessFactor=mix(roughnessFactor,.7,k); metalnessFactor*=1.-k; }`,
      sun: 'sunShadow(vWPos,inverseTransformDirection(normal,viewMatrix))',
      final: `${BEAMLIT} float r2=length(vOPos.xz); float dg2=atan(vOPos.z,vOPos.x)*57.2958; float t2=smoothstep(.0075,.003,abs(fract(dg2/5.+.5)-.5)*5.*.01745*r2)*smoothstep(uStage*.85,uStage*.87,r2)*step(.5,vONrm.y); outgoingLight+=uHot*(t2*vec3(.9,1.05,1.3)*.55+vec3(.010,.013,.018));`,
    });
    return m;
  };

  const raw = (vertexShader: string, fragmentShader: string, extra: Uniforms = {}, opts: Partial<THREE.ShaderMaterialParameters> = {}) =>
    new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader, fragmentShader, uniforms: { ...U, ...extra }, ...opts });

  // ---- Bench --------------------------------------------------------------

  const bench = new THREE.Mesh(
    new THREE.PlaneGeometry(60, 60).rotateX(-Math.PI / 2),
    raw(PLAIN, `${HEAD} in vec3 vP,vN,vO; out vec4 o; void main(){ vec3 V=normalize(cameraPosition-vP); o=vec4(board(vP,V,true)*edgeFade(vP.xz),1.); }`),
  );
  scene.add(bench);

  // The far side of the room: instrument lights, well out of focus
  const room = new THREE.Mesh(
    new THREE.SphereGeometry(45, 32, 24),
    raw(
      `out vec3 vD; void main(){ vec4 w=modelMatrix*vec4(position,1.); vD=w.xyz-cameraPosition; gl_Position=projectionMatrix*viewMatrix*w; }`,
      `precision highp float; ${NOISE} in vec3 vD; out vec4 o; void main(){ vec3 d=normalize(vD); vec3 c=vec3(.0022,.0030,.0046)*(1.+1.5*smoothstep(.1,-.2,abs(d.y)));
        vec2 p=vec2(atan(d.x,-d.z),d.y); for(int i=0;i<16;i++){ vec3 h=hash32(vec2(float(i),3.7)); vec3 k=hash32(vec2(float(i),9.1)); vec2 q=vec2((h.x-.5)*2.4,.015+h.y*.22); float r=.010+.012*h.z; float e=length(p-q)/r;
          vec3 t=k.x<.34?vec3(.10,.9,.45):k.x<.62?vec3(1.,.42,.10):k.x<.84?vec3(.18,.45,1.):vec3(1.,.08,.06); c+=t*smoothstep(1.,.86,e)*(.65+.35*smoothstep(.3,.95,e))*(.03+.16*k.y*k.y); }
        o=vec4(c,1.); }`,
      {},
      { side: THREE.BackSide, depthWrite: false },
    ),
  );
  room.renderOrder = -1;
  scene.add(room);

  // ---- Optics -------------------------------------------------------------

  const optics: Optic[] = [];
  const by = {} as Record<Name, Optic>;
  const casterLayer = 1;
  const optic = (name: Name, ring: number, tall: number, wide: number, reach: number, surfaces: Body['surfaces'], build: (node: THREE.Group, hot: { value: number }) => void) => {
    const node = new THREE.Group();
    const hot = { value: 0 };
    build(node, hot);
    const o: Optic = { name, node, body: { x: 0, z: 0, a: 0, surfaces, reach }, x: new Spring(0, 0, 46, 11.5), z: new Spring(0, 0, 46, 11.5), a: new Spring(0, 0, 40, 10.5), ring, tall, wide, hot };
    optics.push(o);
    by[name] = o;
    scene.add(node);
  };
  const put = (node: THREE.Group, g: THREE.BufferGeometry, m: THREE.Material, cast = true) => {
    const mesh = new THREE.Mesh(g, m);
    if (cast) mesh.layers.enable(casterLayer);
    node.add(mesh);
    return mesh;
  };
  const stage = (node: THREE.Group, hot: { value: number }, r: number, platform = 0.8) => {
    put(node, turn([[r * 1.02, 0], [r * 1.02, 0.03], [r * 0.985, 0.045], [0, 0.045]], 160), black);
    put(node, extrude([gear(Math.round(150 * r), r * 0.985, 0.3)], 0.045, 0.118, 0.008, 0.3), black);
    put(node, turn([[r * 0.985, 0.118], [r * 0.985, 0.135], [r * 0.97, 0.148], [0, 0.148]], 160), stageMat(hot, r));
    if (platform) put(node, turn([[r * platform, 0.148], [r * platform, 0.164], [r * platform * 0.985, 0.171], [0, 0.171]], 120), black);
  };
  const outline = (pts: P2[]): P2[] => pts.map(([x, z]) => [x, -z]);
  const ccw = (pts: P2[]) => (pts.reduce((s, p, i) => s + p[0] * pts[(i + 1) % pts.length][1] - pts[(i + 1) % pts.length][0] * p[1], 0) < 0 ? [...pts].reverse() : pts);

  const uIndex = { value: new THREE.Vector2() };
  const crown = cauchy(1.6, 220);
  const glassPose = new Map<Name, { value: THREE.Vector4 }>();
  const glass = (name: Name, lens: boolean) => {
    const pose = { value: new THREE.Vector4() };
    glassPose.set(name, pose);
    return raw(PLAIN, HEAD + GLASS_FRAG(lens), { uPose: pose, uIndex: lens ? { value: new THREE.Vector2(...crown) } : uIndex });
  };

  const tri: P2[] = [0, 1, 2].map((k): P2 => [Math.cos((k * Math.PI * 2) / 3) * RC, Math.sin((k * Math.PI * 2) / 3) * RC]);
  for (const name of ['prism', 'twin'] as const)
    optic(name, 1, TOP, 0.55, RC + 0.01, tri.map((p, i) => flat(GLASS, p[0], p[1], tri[(i + 1) % 3][0], tri[(i + 1) % 3][1])), (node, hot) => {
      stage(node, hot, 1, 0.83);
      put(node, extrude([fillet(ccw(outline(tri)), 0.03, 5)], FLOOR, TOP, 0.022, 0.5), glass(name, false));
    });

  {
    const prof: P2[] = [];
    const cx = LENS_X - LENS_R;
    const amax = Math.asin(LENS_A / LENS_R);
    for (let i = 0; i <= 40; i++) prof.push([cx + Math.cos(-amax + (2 * amax * i) / 40) * LENS_R, Math.sin(-amax + (2 * amax * i) / 40) * LENS_R]);
    for (let i = 0; i <= 40; i++) prof.push([-cx - Math.cos(amax - (2 * amax * i) / 40) * LENS_R, Math.sin(amax - (2 * amax * i) / 40) * LENS_R]);
    const edge = cx + Math.cos(amax) * LENS_R;
    optic('lens', 0.8, TOP, 0.4, LENS_A + 0.12, [arc(GLASS, cx, LENS_R, 1, LENS_A), arc(GLASS, -cx, LENS_R, -1, LENS_A), flat(BLACK, -edge, LENS_A, edge, LENS_A), flat(BLACK, -edge, -LENS_A, edge, -LENS_A)], (node, hot) => {
      stage(node, hot, 0.8, 0.86);
      put(node, extrude([ccw(outline(prof))], FLOOR, TOP, 0.018, 0.6), glass('lens', true));
    });
  }

  const upright = (pts: P2[], x0: number, x1: number, bevel = 0.012) => extrude([ccw(pts)], x0, x1, bevel).rotateZ(-Math.PI / 2); // outline in (y, -z), thickness along x
  const rect = (y0: number, y1: number, z0: number, z1: number, r = 0.03): P2[] => fillet([[-y0, z0], [-y0, z1], [-y1, z1], [-y1, z0]].map(([a, b]): P2 => [a, b]), r, 4);

  optic('mirror', 0.62, 1.1, 0.35, 0.7, [flat(MIRROR, 0.05, -0.56, 0.05, 0.56), flat(BLACK, -0.07, -0.6, -0.07, 0.6), flat(BLACK, -0.07, -0.6, 0.05, -0.6), flat(BLACK, -0.07, 0.6, 0.05, 0.6), flat(BLACK, 0.05, -0.6, 0.05, -0.56), flat(BLACK, 0.05, 0.56, 0.05, 0.6)], (node, hot) => {
    stage(node, hot, 0.62, 0);
    put(node, upright(rect(0.2, 1.04, -0.6, 0.6, 0.05), -0.07, 0.04, 0.016), frame);
    put(node, upright(rect(0.24, 1.0, -0.56, 0.56, 0.035), 0.038, 0.05, 0.004), raw(PLAIN, `${HEAD} in vec3 vP,vN,vO; out vec4 o; void main(){ vec3 V=normalize(cameraPosition-vP),N=normalize(vN); vec3 R=reflect(-V,N); float j=ign(gl_FragCoord.xy);
      vec3 c; if(R.y<-1e-3){ float t=vP.y/-R.y; vec3 h=vP+R*t; c=board(h,-R,false)*edgeFade(h.xz)+beamRay(vP,R,t,j)*SCAT*uHaze; } else c=textureLod(uEnv,R,0.).rgb+beamRay(vP,R,6.,j)*SCAT*uHaze;
      c=c*vec3(.93,.95,.96)+lightAt(vP.xz+N.xz*.012,.5)*sheet(vP.y)*.10; o=vec4(c,1.); }`));
    put(node, new THREE.CylinderGeometry(0.05, 0.05, 0.1, 24).translate(-0.12, 0.3, 0.42), brass);
    for (const [y, z] of [[0.34, 0.44], [0.9, -0.44], [0.34, -0.44]] as P2[]) {
      put(node, new THREE.CylinderGeometry(0.018, 0.018, 0.12, 16).rotateZ(Math.PI / 2).translate(-0.13, y, z), steel);
      put(node, extrude([gear(26, 0.062, 0.6)], 0, 0.07, 0.006, 0.4).rotateZ(Math.PI / 2).translate(-0.17, y, z), brass);
    }
    put(node, new THREE.CylinderGeometry(0.055, 0.055, 0.12, 24).translate(-0.02, 0.17, 0), steel);
  });

  const GAP = 0.026;
  optic('gate', 0.62, 1.05, 0.32, 0.9, [flat(BLACK, 0, GAP, 0, 0.86), flat(BLACK, 0, -0.86, 0, -GAP)], (node, hot) => {
    stage(node, hot, 0.62, 0);
    for (const s of [-1, 1]) {
      const z0 = s > 0 ? 0.12 : -0.86;
      const z1 = s > 0 ? 0.86 : -0.12;
      put(node, upright(rect(0.2, 1.0, z0, z1, 0.03), -0.026, 0.026, 0.014), frame);
      // Steel jaws, ground to an edge
      const jaw: P2[] = [[-0.014, s * 0.2], [0.014, s * 0.2], [0.014, s * (GAP + 0.03)], [0, s * GAP], [-0.014, s * (GAP + 0.03)]];
      put(node, extrude([ccw(outline(jaw))], 0.26, 0.92, 0.004), steel);
      for (const y of [0.34, 0.84]) put(node, new THREE.CylinderGeometry(0.018, 0.018, 0.012, 20).rotateZ(Math.PI / 2).translate(-0.024, y, s * 0.24), brass);
    }
    put(node, upright(rect(0.93, 1.0, -0.14, 0.14, 0.01), -0.024, 0.024, 0.008), frame);
    put(node, upright(rect(0.2, 0.25, -0.14, 0.14, 0.01), -0.024, 0.024, 0.008), frame);
  });

  optic('comb', 0.62, 1.05, 0.32, 0.62, [flat(GRATING, 0, -0.44, 0, 0.44), flat(BLACK, 0, 0.44, 0, 0.55), flat(BLACK, 0, -0.55, 0, -0.44)], (node, hot) => {
    stage(node, hot, 0.62, 0);
    put(node, extrude([ccw(rect(0.2, 1.0, -0.55, 0.55, 0.05)), [...ccw(rect(0.29, 0.91, -0.44, 0.44, 0.02))].reverse()], -0.035, 0.035, 0.015).rotateZ(-Math.PI / 2), frame);
    // Fine grooves throw a different colour at every angle
    put(node, upright(rect(0.29, 0.91, -0.44, 0.44, 0.02), -0.008, 0.008, 0), raw(PLAIN, `${HEAD} uniform vec4 uPose; in vec3 vP,vN,vO; out vec4 o; void main(){ vec3 V=normalize(cameraPosition-vP),N=normalize(vN); if(dot(N,V)<0.) N=-N; vec3 T=vec3(-uPose.w,0.,uPose.z); vec3 R=reflect(-V,N); float j=ign(gl_FragCoord.xy);
      vec3 c=vec3(0.); vec3 L1=normalize(vec3(-.35,.95,-.42)),L2=normalize(vec3(.62,.34,-.80)); for(int i=0;i<2;i++){ vec3 L=i==0?L1:L2; float s=abs(dot(T,L+V))*1.667; for(int m=1;m<4;m++){ float um=s/float(m); vec3 k=vec3(um)-vec3(.62,.54,.45); c+=exp(-k*k*420.)*(i==0?.005:.013); } }
      float F=.04+.96*pow(1.-clamp(dot(N,V),0.,1.),5.); c+=textureLod(uEnv,R,0.).rgb*F+streak(vP,R,.02,j)*SCAT*F; c+=lightAt(vP.xz+N.xz*.01,.5)*sheet(vP.y)*.9; o=vec4(c,.10+F); }`, { uPose: { value: new THREE.Vector4() } }, { transparent: true, side: THREE.DoubleSide, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor, depthWrite: false }), false);
    put(node, new THREE.CylinderGeometry(0.055, 0.055, 0.1, 24).translate(0, 0.17, 0), steel);
  });

  const CARD_W = 1.15;
  optic('card', 0.62, 1.25, 0.4, CARD_W + 0.1, [flat(BLACK, 0.022, -CARD_W, 0.022, CARD_W), flat(BLACK, -0.022, -CARD_W, -0.022, CARD_W)], (node, hot) => {
    stage(node, hot, 0.62, 0);
    put(node, upright(rect(0.19, 1.2, -CARD_W, CARD_W, 0.02), -0.022, 0.022, 0.006), raw(PLAIN, `${HEAD} in vec3 vP,vN,vO; out vec4 o; void main(){ vec3 V=normalize(cameraPosition-vP),N=normalize(vN);
      // Opal glass: bright where the light lands, and glowing through from behind
      float s=sheet(vP.y); vec2 f=N.xz*step(.05,length(N.xz)); float soft=vnoise(vec3(vO.y*160.,vO.z*160.,0.));
      vec3 hit=lightAt(vP.xz+f*.020,.6), back=lightAt(vP.xz-f*.066,1.6); 
      vec3 halo=(lightAt(vP.xz+f*.06,3.2)+lightAt(vP.xz-f*.09,3.6))*exp(-sq((vP.y-BY)/.22))*.55+(lightAt(vP.xz+f*.2,5.4)+lightAt(vP.xz-f*.2,5.6))*exp(-abs(vP.y-BY)*1.6)*.9;
      float sp=mix(1.,smoothstep(.1,1.,vnoise(vec3(vO.y*150.,vO.z*150.,uClock*.6))*vnoise(vec3(vO.y*210.,vO.z*210.,4.))*2.8)*2.,uSpeckle);
      vec3 c=(hit*9.+back*6.5)*s*sp*(.94+.12*soft)+halo*1.15; float sh=sunShadow(vP,N);
      c+=vec3(.80,.81,.80)*(uSunCol*max(dot(N,uSun),0.)*sh*.62+textureLod(uEnv,N,6.).rgb*.9+vec3(.020,.024,.031))*(.96+.06*soft)+(spill(vP,N)+spill(vP,-N))*.22; vec3 R=reflect(-V,N); c+=textureLod(uEnv,R,2.).rgb*(.03+.5*pow(1.-clamp(dot(N,V),0.,1.),5.)); o=vec4(c,1.); }`));
    put(node, extrude([ccw(outline([[-0.09, -0.3], [0.09, -0.3], [0.09, 0.3], [-0.09, 0.3]]))], 0.148, 0.26, 0.014), black);
    for (const z of [-0.2, 0.2]) put(node, new THREE.CylinderGeometry(0.026, 0.026, 0.02, 24).rotateZ(Math.PI / 2).translate(0.098, 0.205, z), brass);
  });

  // The lamp: a finned housing, a brass focusing ring and a slit you can close
  const jaws: THREE.Mesh[] = [];
  const uLampCol = { value: new THREE.Color(1, 1, 1) };
  const APERTURE = 0.72;
  optic('lamp', 0.62, 0.95, 0.42, 1.0, [flat(BLACK, APERTURE - 0.02, -0.26, APERTURE - 0.02, 0.26), flat(BLACK, -0.9, -0.33, -0.9, 0.33), flat(BLACK, -0.9, -0.33, APERTURE, -0.33), flat(BLACK, -0.9, 0.33, APERTURE, 0.33)], (node, hot) => {
    stage(node, hot, 0.62, 0);
    const lay = (g: THREE.BufferGeometry) => g.rotateZ(-Math.PI / 2).translate(0, BEAM_Y, 0);
    put(node, lay(turn([[0, -0.72], [0.27, -0.72], [0.285, -0.7], [0.285, 0.22], [0.27, 0.24], [0.22, 0.25], [0.22, 0.6], [0.2, 0.62], [0, 0.62]], 96, 0.75)), black);
    for (let i = 0; i < 8; i++) put(node, lay(turn([[0.2, -0.66 + i * 0.066], [0.335, -0.66 + i * 0.066], [0.342, -0.654 + i * 0.066], [0.342, -0.636 + i * 0.066], [0.335, -0.63 + i * 0.066], [0.2, -0.63 + i * 0.066]], 96, 0.75)), black);
    put(node, lay(extrude([gear(64, 0.243, 0.35), ringPoints(0.18, 40, 0, 0, true)], 0.32, 0.43, 0.01, 0.4)), brass);
    put(node, lay(turn([[0.232, 0.46], [0.236, 0.465], [0.236, 0.475], [0.232, 0.48]], 96)), steel);
    // Heat finds its way out through the vents
    const vent = raw(PLAIN, `precision highp float; in vec3 vP,vN,vO; out vec4 o; uniform vec3 uLampCol; void main(){ vec3 V=normalize(cameraPosition-vP); float f=max(dot(normalize(vN),V),0.); o=vec4(uLampCol*vec3(1.,.50,.18)*(.9+1.6*f*f)*1.25,1.); }`, { uLampCol });
    for (const s of [-1, 1]) for (let i = 0; i < 3; i++) put(node, new THREE.BoxGeometry(0.16, 0.012, 0.004).rotateX(0.55 * s).translate(-0.02, BEAM_Y + 0.247 - i * 0.032, s * (0.146 + i * 0.041)), vent, false);
    put(node, lay(turn([[0.215, 0.62], [0.215, 0.69], [0.205, 0.7], [0.12, 0.7], [0.12, 0.62]], 72, 0.75)), black);
    for (const s of [-1, 1]) {
      const j: P2[] = [[APERTURE - 0.012, 0], [APERTURE + 0.004, 0.02], [APERTURE + 0.004, 0.13], [APERTURE - 0.012, 0.13]].map(([x, z]): P2 => [x, z * s]);
      jaws.push(put(node, extrude([ccw(outline(j))], BEAM_Y - 0.13, BEAM_Y + 0.13, 0.003), steel));
    }
    put(node, new THREE.PlaneGeometry(0.24, BEAM_H * 2 + 0.03).rotateY(Math.PI / 2).translate(APERTURE - 0.014, BEAM_Y, 0), raw(PLAIN, `precision highp float; in vec3 vP,vN,vO; out vec4 o; uniform vec3 uLampCol; void main(){ o=vec4(uLampCol*26.,1.); }`, { uLampCol }), false);
    for (const x of [-0.42, 0.12]) {
      put(node, new THREE.CylinderGeometry(0.05, 0.05, 0.22, 28).translate(x, 0.22, 0), steel);
      put(node, turn([[0.085, 0.148], [0.085, 0.19], [0.075, 0.2], [0.05, 0.2]], 40).translate(x, 0, 0), brass);
    }
    const cable = new THREE.CatmullRomCurve3([[-0.72, BEAM_Y, 0], [-1.0, BEAM_Y + 0.02, 0.02], [-1.35, 0.3, 0.12], [-1.6, 0.06, 0.4], [-2.2, 0.045, 0.75], [-3.4, 0.045, 0.6], [-5, 0.045, 1.2]].map(([x, y, z]) => new THREE.Vector3(x, y, z)));
    put(node, new THREE.TubeGeometry(cable, 90, 0.042, 14), rubber);
    put(node, lay(turn([[0.1, -0.82], [0.1, -0.72]], 40)), rubber);
  });

  // ---- Haze ---------------------------------------------------------------

  const SLICES = 18;
  const sliceGeo = new THREE.InstancedBufferGeometry();
  sliceGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, 0, -1, -1, 0, 1, 1, 0, 1, 1, 0, -1]), 3));
  sliceGeo.setIndex([0, 1, 2, 0, 2, 3]);
  sliceGeo.setAttribute('aS', new THREE.InstancedBufferAttribute(Float32Array.from({ length: SLICES }, (_, i) => (i + 0.5) / SLICES), 1));
  sliceGeo.instanceCount = SLICES;
  const TALL = 2 * (BEAM_H + 0.04);
  const haze = new THREE.Mesh(
    sliceGeo,
    raw(
      `in float aS; out vec3 vP; void main(){ vP=vec3(position.x*${AREA[0].toFixed(2)},${(BEAM_Y - BEAM_H - 0.04).toFixed(3)}+aS*${TALL.toFixed(3)},position.z*${AREA[1].toFixed(2)}); gl_Position=projectionMatrix*viewMatrix*vec4(vP,1.); }`,
      `${HEAD} in vec3 vP; out vec4 o; void main(){ vec3 rd=normalize(vP-cameraPosition); float dy=${(TALL / SLICES).toFixed(5)}; float step_=dy/max(abs(rd.y),.12); vec3 p=vP+rd*(ign(gl_FragCoord.xy+vP.y*733.)-.5)*step_;
        vec3 L=lightAt(p.xz,0.),wide=lightAt(p.xz,4.2); if(dot(L+wide,vec3(1.))<.0006) discard;
        o=vec4((L*sheet(p.y)*smoke(p)+wide*.05)*uHaze*SCAT*step_,0.); }`,
      {},
      { transparent: true, depthWrite: false, side: THREE.DoubleSide, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor },
    ),
  );
  haze.frustumCulled = false;
  haze.renderOrder = 10;
  scene.add(haze);

  // Dust, which shows up only where there is light, and in that light's colour
  const MOTES = 11000;
  const moteGeo = new THREE.InstancedBufferGeometry();
  moteGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
  moteGeo.setIndex([0, 1, 2, 0, 2, 3]);
  const rand = rng(41);
  moteGeo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(Float32Array.from({ length: MOTES * 4 }, () => rand()), 4));
  moteGeo.instanceCount = MOTES;
  const motes = new THREE.Mesh(
    moteGeo,
    raw(
      /* glsl */ `precision highp float; precision highp sampler2D; ${BENCH} in vec4 aSeed; out vec2 q; out vec3 vL;
      void main(){ q=position.xy; vec4 s=aSeed; float t=uClock; vec3 p=vec3((s.x-.5)*11.6,BY+(s.y-.5)*2.*(BH+.03),(s.z-.5)*7.2);
        p+=.05*vec3(sin(t*(.21+.3*s.w)+s.y*40.),.55*sin(t*(.33+.2*s.x)+s.z*50.),sin(t*(.17+.3*s.z)+s.x*60.)); p.xz-=textureLod(uAir,lmap(p.xz),0.).yz;
        // Flakes catch the light as they turn over
        float turn=.06+.94*pow(abs(sin(t*(.5+1.7*s.w)+s.z*70.)),7.); vec3 L=textureLod(uLight,lmap(p.xz),.8).rgb*smoothstep(BH+.02,BH-.03,abs(p.y-BY))*turn; float m=max(L.r,max(L.g,L.b));
        vec4 v=viewMatrix*vec4(p,1.); float z=-v.z,size=.0046+.0080*pow(fract(s.w*7.3),4.),r=max(size,z*.00062); vL=L*min(size*size/(r*r)*1.6,1.)*uHaze*(.15+.85*s.x*s.x)*330.;
        if(m<.012){ gl_Position=vec4(2.,2.,2.,1.); return; } v.xy+=position.xy*r; gl_Position=projectionMatrix*v; }`,
      /* glsl */ `precision highp float; in vec2 q; in vec3 vL; out vec4 o; void main(){ float m=max(vL.r,max(vL.g,vL.b)); o=vec4(vL*(min(m,34.)/max(m,1e-4))*smoothstep(1.,.35,length(q)),0.); }`,
      {},
      { transparent: true, depthWrite: false, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor },
    ),
  );
  motes.frustumCulled = false;
  motes.renderOrder = 11;
  scene.add(motes);

  bag.tree(scene);
  bag.tree(ribbonScene);

  // ---- Lamps --------------------------------------------------------------

  interface Line { um: number; rgb: [number, number, number] }
  const spectrum = (lines: [number, number][], balance: boolean): Line[] => {
    const out = lines.map(([nm, w]): Line => {
      const c = wavelength(nm).map((v) => Math.max(0, v) * w) as [number, number, number];
      return { um: nm / 1000, rgb: c };
    });
    const sum = [0, 1, 2].map((k) => out.reduce((s, l) => s + l.rgb[k], 0));
    const lum = 0.2126 * sum[0] + 0.7152 * sum[1] + 0.0722 * sum[2];
    out.forEach((l) => l.rgb.forEach((_, k) => (l.rgb[k] /= balance ? sum[k] : lum)));
    return out;
  };
  const LAMPS = [
    { lines: spectrum(Array.from({ length: 120 }, (_, i): [number, number] => [394 + i * 2.62, 1]), true), rays: 9, gain: 1 },
    { lines: spectrum([[450, 1], [532, 1], [640, 1]], true), rays: 19, gain: 1.15 },
    { lines: spectrum([[404.7, 5], [435.8, 1.5], [491.6, 0.12], [546.1, 0.8], [577, 0.5], [579.1, 0.5], [615, 0.12], ...Array.from({ length: 40 }, (_, i): [number, number] => [400 + i * 7.4, 0.012])], false), rays: 11, gain: 1.05 },
  ];

  // ---- Layouts ------------------------------------------------------------

  // Each piece is stood where a green ray from the piece before it lands.
  const probe = new Tracer(64);
  probe.floor = 0.3;
  const dev = 2 * Math.asin(ND / 2) - Math.PI / 3; // least deviation
  interface Path { x: number; z: number; a: number }
  const rayAfter = (set: [Name, Spot][], from: Path, um = 0.5876): Path => {
    probe.bodies = set.map(([n, s]) => ({ ...by[n].body, x: s[0], z: s[1], a: s[2] }));
    probe.begin();
    const g = cauchy(ND, state.abbe);
    probe.ray(um, (i) => (set[i][0] === 'lens' ? crown : g), 1, 1, 1, from.x, from.z, Math.cos(from.a), Math.sin(from.a), 0.001, 0);
    const o = (probe.count - 1) * STRIDE;
    const q = probe.out;
    return { x: q[o], z: q[o + 1], a: Math.atan2(q[o + 3] - q[o + 1], q[o + 2] - q[o]) };
  };
  const along = (r: Path, d: number): P2 => [r.x + Math.cos(r.a) * d, r.z + Math.sin(r.a) * d];
  /** Stands a prism so the ray enters it at least deviation, bending toward the viewer (1) or away (-1). */
  const prismOn = (r: Path, d: number, way: number): Spot => {
    const [x, z] = along(r, d);
    const apex = r.a + way * (dev / 2 - Math.PI / 2);
    const through = r.a + (way * dev) / 2;
    return [x + Math.cos(through) * 0.346 - Math.cos(apex) * 0.2, z + Math.sin(through) * 0.346 - Math.sin(apex) * 0.2, apex];
  };
  const spot = (p: P2, a: number): Spot => [p[0], p[1], a];
  /** Where a lamp stands to send out a given ray. */
  const lampFor = (r: Path): Spot => [r.x - Math.cos(r.a) * APERTURE, r.z - Math.sin(r.a) * APERTURE, r.a];

  function layouts(): { spots: Record<Name, Spot>; frame: [x: number, z: number, radius: number] }[] {
    // Angles run clockwise seen from above: +x is right, +z is toward the viewer.
    const park: Record<Name, Spot> = { lamp: [-4.4, 2.2, -0.5], prism: [0, 0, 0], twin: [-3.2, -2.75, 0.4], lens: [2.35, -3.0, 1.2], mirror: [-0.9, -3.15, 1.25], gate: [0.75, -3.3, 1.9], comb: [4.35, -2.7, 2.2], card: [4, 1, 0] };

    // Split: up into the prism, down across the bench, onto the card
    const r1: Path = { x: -3.23, z: 1.03, a: -33 * DEG };
    const p1 = prismOn(r1, 2.33, 1);
    const e1 = rayAfter([['prism', p1]], r1);
    const split = { ...park, lamp: lampFor(r1), prism: p1, card: spot(along(e1, 3.95), e1.a + 0.92) };

    // Rejoin: a lens images one prism onto its mirror twin, which folds the colours back into white
    const r2: Path = { x: -4.0, z: 1.35, a: -dev };
    const p2 = prismOn(r2, 1.75, 1);
    const e2 = rayAfter([['prism', p2]], r2);
    let best = { miss: 1e9, lens: p2, twin: p2 };
    for (let s = 1.4; s < 2.6; s += 0.02) {
      const lens = spot(along(e2, s), e2.a);
      const twin: Spot = [2 * lens[0] - p2[0], p2[1], Math.PI - p2[2]];
      const set: [Name, Spot][] = [['prism', p2], ['lens', lens], ['twin', twin]];
      const g = rayAfter(set, r2);
      const miss = [0.45, 0.65].reduce((m, um) => m + Math.abs(rayAfter(set, r2, um).a - g.a), 0);
      if (miss < best.miss) best = { miss, lens, twin };
    }
    const e2b = rayAfter([['prism', p2], ['lens', best.lens], ['twin', best.twin]], r2);
    const rejoin = { ...park, lamp: lampFor(r2), prism: p2, lens: best.lens, twin: best.twin, card: spot(along(e2b, 2.0), e2b.a + 0.75), gate: [-0.3, -3.3, 1.75] as Spot, mirror: [-2.2, -3.2, 1.2] as Spot };

    // Sieve: one colour is let through, and the second prism cannot split it again
    const r3: Path = { x: -4.15, z: 0.95, a: -30 * DEG };
    const p3 = prismOn(r3, 1.6, 1);
    const e3 = rayAfter([['prism', p3]], r3, 0.545);
    const g3 = spot(along(e3, 2.7), e3.a);
    const t3 = prismOn(e3, 3.85, -1);
    const e3b = rayAfter([['prism', p3], ['twin', t3]], r3, 0.545);
    const sieve = { ...park, lamp: lampFor(r3), prism: p3, gate: g3, twin: t3, card: spot(along(e3b, 2.0), e3b.a + 1.15), mirror: [-3.9, -2.9, 1.1] as Spot, lens: [0.4, -3.2, 1.3] as Spot, comb: [-1.7, -3.2, 1.5] as Spot };

    // Comb: a grating sends the spectrum out both sides at once
    const r4: Path = { x: -3.7, z: 0.35, a: -5 * DEG };
    const c4 = along(r4, 2.0);
    const comb = { ...park, lamp: lampFor(r4), comb: spot(c4, r4.a), mirror: [1.45, -1.85, 98 * DEG] as Spot, card: [3.55, 0.45, r4.a + 0.95] as Spot, prism: [-3.7, -2.6, 0.7] as Spot, twin: [-1.5, -3.1, 1.2] as Spot, gate: [0.35, -3.5, 1.7] as Spot, lens: [4.5, -2.9, 0.6] as Spot };
    return [
      { spots: split, frame: [0.08, 0.1, 11.9] },
      { spots: rejoin, frame: [0.1, 0.05, 12.8] },
      { spots: sieve, frame: [0.05, 0, 12.4] },
      { spots: comb, frame: [0.1, 0.15, 12.0] },
    ];
  }

  const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
  function arrange(i: number, now = false) {
    state.setup = i;
    state.aim = state.shift = 0;
    const { spots, frame } = layouts()[i];
    orbit.target.set(frame[0], 0.3, frame[1]);
    orbit.radius = frame[2];
    for (const o of optics) {
      const [x, z, a] = spots[o.name];
      o.x.target = x;
      o.z.target = z;
      o.a.target = o.a.x + wrap(a - o.a.x);
      if (now) [o.x, o.z, o.a].forEach((s) => ((s.x = s.target), (s.v = 0)));
    }
  }
  arrange(0, true);

  // ---- Trace --------------------------------------------------------------

  let dirty = true;
  function trace() {
    const lamp = LAMPS[state.lamp];
    const g = cauchy(ND, state.abbe);
    uIndex.value.set(g[0], g[1]);
    tracer.bodies = optics.map((o) => o.body);
    tracer.begin();
    const l = by.lamp.body;
    const a = l.a + state.aim;
    const c = Math.cos(a);
    const s = Math.sin(a);
    const W = state.slit;
    const n = lamp.rays;
    const spread = 0.012;
    const x0 = l.x + Math.cos(l.a) * APERTURE - Math.sin(l.a) * state.shift;
    const z0 = l.z + Math.sin(l.a) * APERTURE + Math.cos(l.a) * state.shift;
    const k = lamp.gain / n;
    const lensIndex = optics.indexOf(by.lens);
    const index = (i: number) => (i === lensIndex ? crown : g);
    for (const line of lamp.lines)
      for (let j = 0; j < n; j++) {
        const u = (j + 0.5) / n - 0.5;
        const d = a + u * spread;
        const w = k * W;
        tracer.ray(line.um, index, line.rgb[0] * w, line.rgb[1] * w, line.rgb[2] * w, x0 - s * u * W, z0 + c * u * W, Math.cos(d), Math.sin(d), W / n, spread / n);
      }
    ribbonGeo.instanceCount = tracer.count;
    ribbons.clearUpdateRanges();
    ribbons.addUpdateRange(0, tracer.count * STRIDE);
    ribbons.needsUpdate = true;
  }

  const casterCam = shadow.camera;
  casterCam.layers.set(casterLayer);

  let slow = twist;
  const ease = new Spring(twist ? 1 : 0, twist ? 1 : 0, 14, 7.5);
  let clock = 0;

  // ---- Hands --------------------------------------------------------------

  let held: Optic | null = null;
  let turning = false;
  let hover: Optic | null = null;
  let hoverRing = false;
  const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const hit = new THREE.Vector3();
  const off = new THREE.Vector2();
  let lastA = 0;
  const palm = new THREE.Vector4(0, 0, 0, 0); // where the hand is over the bench, and how fast it is going
  let palmAt = -1;

  /** The hand moves air whether or not it is holding anything. */
  function waft(p: PointerInfo) {
    if (!onPlane(p, BEAM_Y)) return;
    const now = performance.now();
    const dt = (now - palmAt) / 1000;
    if (palmAt > 0 && dt < 0.12 && dt > 0) {
      const k = 1 - Math.exp(-dt * 30);
      palm.z += (clamp((hit.x - palm.x) / dt, -7, 7) - palm.z) * k;
      palm.w += (clamp((hit.z - palm.y) / dt, -7, 7) - palm.w) * k;
    } else palm.z = palm.w = 0;
    palm.x = hit.x;
    palm.y = hit.z;
    palmAt = now;
  }

  /** Two stands can't be in one place. Whatever is being carried goes first. */
  const gaps = new Map<Optic, number>();
  function shoulder(o: Optic, deep = 0) {
    for (const n of optics) {
      if (n === o || n === held) continue;
      const dx = n.x.target - o.x.target;
      const dz = n.z.target - o.z.target;
      const d = Math.hypot(dx, dz) || 1e-3;
      const least = o === held ? (gaps.get(n) ?? 0) : (o.ring + n.ring) * 0.98;
      if (d >= least) continue;
      n.x.target = clamp(n.x.target + (dx / d) * (least - d), -5.6, 5.6);
      n.z.target = clamp(n.z.target + (dz / d) * (least - d), -3.7, 3.3);
      if (deep < 2) shoulder(n, deep + 1);
    }
  }

  const onPlane = (p: PointerInfo, y: number) => {
    plane.constant = -y;
    return p.ray.intersectPlane(plane, hit);
  };
  const axisA = new THREE.Vector3();
  const axisB = new THREE.Vector3();
  function find(p: PointerInfo): [Optic, boolean] | null {
    let best: [Optic, boolean] | null = null;
    let near = 1e9;
    for (const o of optics) {
      const x = o.x.x;
      const z = o.z.x;
      const d2 = p.ray.distanceSqToSegment(axisA.set(x, 0.2, z), axisB.set(x, o.tall, z), hit);
      const depth = hit.distanceTo(p.ray.origin);
      if (d2 < o.wide * o.wide && depth < near) {
        near = depth;
        best = [o, false];
      }
    }
    if (best) return best;
    for (const o of optics) {
      if (!onPlane(p, 0.14)) continue;
      const r = Math.hypot(hit.x - o.x.x, hit.z - o.z.x);
      const depth = hit.distanceTo(p.ray.origin);
      if (r < o.ring + 0.12 && depth < near) {
        near = depth;
        best = [o, r > o.ring * 0.62];
      }
    }
    return best;
  }

  function pointer(p: PointerInfo) {
    if (p.type === 'move') waft(p);
    if (p.type === 'down') {
      const f = find(p);
      if (!f || !onPlane(p, f[1] ? 0.14 : 0.3)) return false;
      [held, turning] = f;
      // Some setups stand them closer than their rings. That is as close as they get.
      for (const o of optics) gaps.set(o, Math.min((held.ring + o.ring) * 1.02, Math.hypot(o.x.x - held.x.x, o.z.x - held.z.x)));
      hover = held;
      hoverRing = turning;
      off.set(held.x.x - hit.x, held.z.x - hit.z);
      lastA = Math.atan2(hit.z - held.z.x, hit.x - held.x.x);
      return true;
    }
    if (p.type === 'up') {
      held = null;
      return true;
    }
    if (!held) {
      const f = find(p);
      hover = f?.[0] ?? null;
      hoverRing = f?.[1] ?? false;
      if (hover) canvas.dataset.cursor = hoverRing ? 'turn' : 'grab';
      else delete canvas.dataset.cursor;
      return false;
    }
    if (!onPlane(p, turning ? 0.14 : 0.3)) return true;
    if (turning) {
      const a = Math.atan2(hit.z - held.z.x, hit.x - held.x.x);
      held.a.target += wrap(a - lastA);
      lastA = a;
    } else {
      held.x.target = clamp(hit.x + off.x, -5.4, 5.4);
      held.z.target = clamp(hit.z + off.y, -3.5, 3.1);
      shoulder(held);
    }
    return true;
  }

  function scroll(p: PointerInfo, d: number) {
    const f = find(p);
    if (!f) return false;
    f[0].a.target += d * 0.0009;
    return true;
  }

  // ---- Frame --------------------------------------------------------------

  const m = new THREE.Vector3();
  function update(dt: number, time: number) {
    let moved = 0;
    for (const o of optics) {
      const stiff = held === o ? 4 : 1;
      for (const s of [o.x, o.z, o.a]) {
        const k = s === o.a ? 40 : 46;
        s.k = k * stiff;
        s.c = (s === o.a ? 10.5 : 11.5) * Math.sqrt(stiff) * 1.05;
        const was = s.x;
        s.step(dt);
        if (Math.abs(s.x - s.target) < 1e-5 && Math.abs(s.v) < 1e-4) s.x = s.target;
        moved = Math.max(moved, Math.abs(s.x - was));
      }
      o.body.x = o.x.x;
      o.body.z = o.z.x;
      o.body.a = o.a.x;
      o.node.position.set(o.x.x, 0, o.z.x);
      o.node.rotation.y = -o.a.x;
      o.hot.value += ((hover === o ? (hoverRing ? 1 : 0.45) : 0) - o.hot.value) * (1 - Math.exp(-dt * 10));
      glassPose.get(o.name)?.value.set(o.x.x, o.z.x, Math.cos(o.a.x), Math.sin(o.a.x));
      if (o.name === 'comb') o.node.traverse((n) => ((n as THREE.Mesh).material as THREE.ShaderMaterial)?.uniforms?.uPose?.value.set(o.x.x, o.z.x, Math.cos(o.a.x), Math.sin(o.a.x)));
    }
    ease.target = slow ? 1 : 0;
    // Damped as it is, the spring never quite reaches its rest, and the light map is drawn every frame until it does
    if (Math.abs(ease.step(dt) - ease.target) + Math.abs(ease.v) < 1e-3) [ease.x, ease.v] = [ease.target, 0];
    const mix = clamp(ease.x, 0, 1);
    clock += dt * 0.8 * state.speed * lerp(5, 1, mix);
    uPulse.value.x = clock;
    uPulse.value.w = mix < 0.002 ? 0 : mix;

    if (moved > 1e-7) dirty = true;
    if (dirty) trace();
    if (dirty || mix > 0) {
      renderer.setRenderTarget(lightRT);
      renderer.setClearColor(0x000000, 0);
      renderer.clear();
      renderer.render(ribbonScene, noCamera);
      renderer.setRenderTarget(null);
    }
    if (dirty) {
      scene.updateMatrixWorld();
      shadow.render(renderer, scene, true);
    }
    dirty = false;

    const still = Math.exp(-(performance.now() - palmAt) / 90);
    const speed = Math.hypot(palm.z, palm.w) * still;
    if (speed > 0.05) air.push(palm.x, palm.y, palm.z * still, palm.w * still, 0.34, Math.min(speed, 5) * 0.55);
    for (const o of optics) {
      const v = Math.hypot(o.x.v, o.z.v);
      if (v > 0.08) air.push(o.x.x, o.z.x, o.x.v, o.z.v, o.wide * 1.1, Math.min(v, 5) * 0.12);
    }
    air.step(calm && speed < 0.05 ? 0 : dt);
    U.uClock.value = calm ? 0 : time;
    U.uHaze.value = state.haze * 1.25;
    U.uSpeckle.value += ((state.lamp === 1 ? 1 : 0) - U.uSpeckle.value) * (1 - Math.exp(-dt * 6));
    const tint = [0.55, 0.62, 0.85];
    const phase = clock % uPulse.value.y;
    const flash = Math.exp(-(Math.min(phase, uPulse.value.y - phase) ** 2) / 0.02);
    const on = lerp(1, 0.12 + 1.6 * flash, mix);
    uLampCol.value.setRGB(1, 1, 1).lerp(new THREE.Color(tint[0], tint[1], tint[2]), state.lamp === 2 ? 0.8 : 0).multiplyScalar(on);
    jaws.forEach((j, i) => (j.position.z = (i ? 1 : -1) * (state.slit * 0.5) + state.shift));

    orbit.step(dt);
    look.focus = camera.position.distanceTo(m.set(by.prism.x.x * 0.4, 0.5, by.prism.z.x * 0.5 + 0.15));
    look.exposure = state.exposure;
  }

  orbit.snap();
  look.focus = orbit.distance;

  const knob = (key: 'slit' | 'abbe' | 'haze' | 'aim' | 'shift') => ({
    get: () => state[key],
    set: (v: number) => {
      state[key] = v;
      dirty = true;
    },
  });

  return {
    scene,
    camera,
    look,
    modes: [
      { label: 'Setup', options: ['Split', 'Rejoin', 'Sieve', 'Comb'], get: () => state.setup, set: (i) => (arrange(i), (dirty = true)) },
      {
        label: 'Lamp',
        options: ['Sun', 'Laser', 'Mercury'],
        get: () => state.lamp,
        set: (i) => {
          state.lamp = i;
          dirty = true;
        },
      },
    ],
    controls: [
      { kind: 'dial', label: 'Prism angle', get: () => by.prism.a.target + Math.PI / 2, set: (v) => (by.prism.a.target = by.prism.a.target + wrap(v - Math.PI / 2 - by.prism.a.target)) },
      { kind: 'pad', label: 'Aim', x: { min: -0.09, max: 0.09, ...knob('aim'), read: (v) => `${(v / DEG).toFixed(1)}°` }, y: { min: -0.16, max: 0.16, get: () => -state.shift, set: (v) => ((state.shift = -v), (dirty = true)), read: (v) => `${(v * 100).toFixed(0)} mm` } },
      { kind: 'knob', label: 'Slit', min: 0.016, max: 0.22, ...knob('slit'), read: (v) => `${(v * 50).toFixed(1)} mm` },
      { kind: 'knob', label: 'Dispersion', min: -64, max: -6.5, get: () => -state.abbe, set: (v) => ((state.abbe = -v), (dirty = true)), read: (v) => `V ${(-v).toFixed(0)}` },
      { kind: 'knob', label: 'Haze', min: 0, max: 1.4, ...knob('haze') },
    ],
    twist: { get: () => slow, set: (on) => (slow = on) },
    params: [
      { key: 'setup', get: () => ['split', 'rejoin', 'sieve', 'comb'][state.setup] },
      { key: 'slitMm', get: () => state.slit * 50, set: (v) => ((state.slit = v / 50), (dirty = true)), min: 0.8, max: 11, digits: 1 },
      { key: 'abbe', get: () => state.abbe, set: (v) => ((state.abbe = v), (dirty = true)), min: 6.5, max: 64, digits: 1 },
      { key: 'nRed', get: () => uIndex.value.x + uIndex.value.y / 0.4306, digits: 3 },
      { key: 'nViolet', get: () => uIndex.value.x + uIndex.value.y / 0.1638, digits: 3 },
      { key: 'haze', get: () => state.haze, set: (v) => (state.haze = v), min: 0, max: 1.4 },
      { key: 'exposure', get: () => state.exposure, set: (v) => (state.exposure = v), min: 0.4, max: 2.5 },
      { key: 'rays', get: () => tracer.count, digits: 0 },
      { key: 'c', get: () => (slow ? `${(state.speed * 4).toFixed(1)} cm/s` : '299792 km/s') },
    ],
    update,
    pointer,
    scroll,
    orbit: (dx, dy) => orbit.drag(dx, dy),
    zoom: (d) => orbit.zoom(d),
    resize: (a) => orbit.resize(a),
    dispose: () => {
      delete canvas.dataset.cursor;
      bag.dispose();
    },
  };
}
