import * as THREE from 'three';
import { NOISE, SHADOW } from '../../core/glsl';
import { Pass, type Bag } from '../../core/gpu';
import { SOLID } from './drape';

/*
 * What things are made of: cloth in four weaves, and the four stones they turn into.
 */

/** A dark room with one tall window, a door ajar behind you, and very little else. */
export const ROOM = /* glsl */ `
${NOISE}
uniform vec3 uSun; uniform vec3 uTone;
vec3 sky(vec3 d){
  vec2 l=normalize(uSun.xz); vec3 q=vec3(dot(d.xz,l),d.y,dot(d.xz,vec2(-l.y,l.x)));
  vec3 b=vec3(3.4,3.,3.9),t=b/max(abs(q),1e-4); float k=min(t.x,min(t.y,t.z)); vec3 p=q*k;
  vec3 at=p-vec3(3.4,1.3,0.); vec3 wall=vec3(.30,.225,.155)*uTone*(.02+.62/(1.+.75*dot(at,at)));
  if(k==t.x&&q.x>0.){ // two lights and a transom
    vec2 w=vec2(p.z,p.y-1.15); vec2 e=smoothstep(vec2(1.02,1.72),vec2(.94,1.64),abs(w)); float bars=smoothstep(.03,.07,abs(w.x))*smoothstep(.03,.07,abs(w.y-.72));
    vec3 out_=mix(vec3(5.,5.2,5.4),vec3(17.,19.,21.5),smoothstep(-1.5,1.2,w.y)); out_*=mix(1.,.55,smoothstep(.45,.62,fbm(w*1.7+4.)-.22*w.y));
    return mix(wall,out_*bars,e.x*e.y); }
  if(k==t.x){ float door=smoothstep(.34,.28,abs(p.z-2.0))*step(p.y,1.7); return mix(wall*.8,vec3(3.4,2.3,1.25),door); }
  if(k==t.y) return q.y<0.?vec3(.075,.056,.040)*uTone*(1.+3.*exp(-dot(p.xz-vec2(-.4,0.),p.xz-vec2(-.4,0.))*.5)):wall*.6;
  float slot=smoothstep(.30,.25,abs(p.x+1.9))*step(-1.6,p.y)*step(p.y,2.1)*step(q.z,0.); return mix(wall*.9,vec3(3.,2.7,2.3),slot);
}`;

/** The same room out of focus. `uLobe` is how far: a spread in radians, or nothing at all for what a matt wall would gather. */
export const BLUR = /* glsl */ `
uniform samplerCube uRoom; uniform float uLobe;
vec3 sky(vec3 d){
  vec3 u=normalize(cross(abs(d.y)<.9?vec3(0.,1.,0.):vec3(1.,0.,0.),d)),v=cross(d,u); vec3 sum=vec3(0.); float w=0.; const int N=96;
  for(int i=0;i<N;i++){ float r=sqrt((float(i)+.5)/float(N)),a=float(i)*2.39996; vec3 s=u*cos(a)+v*sin(a);
    vec3 e=uLobe>0.?d+s*r*uLobe*2.3:d*sqrt(1.-r*r)+s*r; float k=uLobe>0.?exp(-2.65*r*r):1.; sum+=textureLod(uRoom,e,uLobe>0.?3.6:5.).rgb*k; w+=k; }
  return sum/w; }`;

const BLOCK = '5.2';

/** How the beds of the stone are bent, worked out once. Only the thin veins are left to do per pixel. */
export function quarry(renderer: THREE.WebGLRenderer, bag: Bag, size = 72) {
  const target = bag.add(new THREE.WebGL3DRenderTarget(size, size, size, { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter }));
  const t = target.texture;
  t.wrapS = t.wrapT = t.wrapR = THREE.MirroredRepeatWrapping;
  const pass = new Pass(/* glsl */ `precision highp float; in vec2 vUv; out vec4 o; uniform float uZ; ${NOISE}
    void main(){ vec3 q=(vec3(vUv,uZ)-.5)*${BLOCK}; vec3 b=vec3(fbm(q*1.15+3.1),fbm(q*1.15+17.3),fbm(q*1.15+31.7)); o=vec4(b,fbm((q*1.05+b*1.9-.95)*1.4+5.)); }`, { uZ: { value: 0 } });
  for (let z = 0; z < size; z++) {
    pass.uniforms.uZ.value = (z + 0.5) / size;
    pass.render(renderer, target, z);
  }
  renderer.setRenderTarget(null);
  pass.dispose();
  return t;
}

export const WORLD = /* glsl */ `
precision highp float; precision highp sampler2D; precision highp samplerCube;
${NOISE}${SHADOW}${SOLID}
uniform vec3 uSun,uSunCol,uTone; uniform samplerCube uEnv,uSoft,uDull; uniform float uTime;
vec3 env(vec3 d,float lod){ return textureLod(uEnv,d,lod).rgb; }
vec3 soft(vec3 d,float lod){ return textureLod(uSoft,d,lod).rgb; }
vec3 irr(vec3 n){ return textureLod(uDull,n,0.).rgb; }
// The window lets in a tall soft patch and leaves the rest of the room alone
float gobo(vec3 p){ vec3 r=normalize(cross(vec3(0.,1.,0.),uSun)),u=cross(uSun,r); vec2 q=vec2(dot(p,r),dot(p,u)+.42); float s=.10+.09*max(-p.z,0.);
  float w=smoothstep(1.75+s,1.75-s,abs(q.x))*smoothstep(1.95+s,1.95-s,abs(q.y)); w*=1.-.30*exp(-sq((q.x-.72)/(.05+s*.30)))-.30*exp(-sq((q.x+.72)/(.05+s*.30)))-.35*exp(-sq((q.y-.95)/(.05+s*.30))); return w; }
// The sun comes in by the window, so whatever hides the one from here hides the other, only less sharply
float window(vec3 p){ vec3 c=(uShMat*vec4(p+uSun*.06,1.)).xyz*.5+.5; float a=shIgn(gl_FragCoord.xy+7.)*6.2832,s=0.; for(int i=0;i<12;i++){ a+=2.39996; s+=step(c.z-.003,texture(uShTex,c.xy+vec2(cos(a),sin(a))*sqrt((float(i)+.5)/12.)*.034).r); }
  vec2 odd=mod(floor(gl_FragCoord.xy),2.)-.5; s-=dFdx(s)*odd.x; s-=dFdy(s)*odd.y; return clamp(s/12.,0.,1.); } // each block of four pixels pools what it found
float seen(vec3 d,float w){ return mix(1.,.10+.90*w,smoothstep(-.3,.6,dot(d,uSun))); }
float ggx(float nh,float a){ float a2=a*a,d=nh*nh*(a2-1.)+1.; return a2/(3.14159*d*d); }

// ---- Stone ---------------------------------------------------------------

uniform sampler3D uQuarry; uniform vec3 uGround,uCloud,uVein,uAt; uniform vec4 uCut; // cut: how thick the veins, how many, how clouded, how deep light gets in
vec3 veined(vec3 q,out float polish){
  vec4 bed=texture(uQuarry,q/${BLOCK}+.5); vec3 w=q*1.05+bed.xyz*1.9-.95; float c=bed.w; float r=1.-abs(2.*fbm(w*vec3(.9,.62,.9)*uCut.y+2.)-1.); float v=smoothstep(1.-.13*uCut.x,1.,r);
  float r2=1.-abs(2.*fbm(w*2.3*uCut.y+9.)-1.); float f=smoothstep(1.-.09*uCut.x,1.,r2)*smoothstep(.42,.72,c)*uCut.x;
  float halo=smoothstep(1.-.42*uCut.x,1.,r); vec3 col=mix(uGround,uCloud,uCut.z*smoothstep(.25,.8,c)+.45*halo*uCut.z); col=mix(col,uVein,v*.62+f*.36); polish=1.-.25*v; return col; }
/** Light goes a little way in before it comes back out, so shadows in marble have warm, soft edges. */
vec3 marble(vec3 P,vec3 N,vec3 V,vec3 alb,float polish,float hollow,bool thin){
  float nl=dot(N,uSun),nv=clamp(dot(N,V),0.,1.),g=gobo(P); float deep=uCut.w;
  float sh=sunShadow(nl>0.?P:P+uSun*.10,nl>0.?N:uSun); vec3 wrap=vec3(.20,.12,.08)*deep; vec3 k=clamp((nl+wrap)/(1.+wrap),0.,1.); k*=k*(1.+.6*wrap)/(1.+.25*k);
  vec3 lit=uSunCol*g*mix(vec3(sh),pow(vec3(sh),vec3(.62,.82,.95)),deep)*k; if(thin) lit+=uSunCol*g*sh*vec3(1.,.62,.36)*.26*deep*sq(max(-nl,0.));
  float w=window(P+N*.07); vec3 up=irr(N)*seen(N,w); vec3 c=alb*(lit+up*1.55*mix(vec3(1.),vec3(1.05,.96,.86),hollow)*(1.-.62*hollow)+(uSunCol*g*.012+.003)*deep*vec3(1.,.86,.72));
  vec3 R=reflect(-V,N),H=normalize(uSun+V); float F=.040+.96*pow(1.-nv,5.); float a=mix(.30,.115,polish);
  c+=uSunCol*g*sh*max(nl,0.)*min(ggx(max(dot(N,H),0.),a)*.25,14.)*(.04+.96*pow(1.-max(dot(H,V),0.),5.))*1.4; c+=soft(R,1.2*(1.-polish))*seen(R,w)*min(F,.35)*(1.-.7*hollow)*.8;
  return c; }

/** Old bronze: brown where it has been left alone, green in the hollows, bright where hands have been. */
vec3 bronze(vec3 P,vec3 N,vec3 V,float hollow){
  float n=fbm(P*5.+3.),worn=clamp(1.-hollow*2.2-.5*n,0.,1.),nl=max(dot(N,uSun),0.),nv=clamp(dot(N,V),0.,1.),g=gobo(P),sh=nl>0.?sunShadow(P,N):0.; float green=smoothstep(.25,.8,hollow+.55*(fbm(P*3.+9.)-.35));
  vec3 metal=mix(vec3(.10,.050,.026),vec3(.42,.235,.11),worn),skin=mix(vec3(.022,.013,.008),vec3(.045,.105,.085),green); float a=mix(.46,.31,worn); vec3 H=normalize(uSun+V),F=metal+(1.-metal)*pow(1.-nv,5.); F*=1.-.8*green;
  return skin*(uSunCol*g*sh*nl+irr(N)*1.7*(1.-.6*hollow))+uSunCol*g*sh*nl*F*min(ggx(max(dot(N,H),0.),a)*.3,9.)+env(reflect(-V,N),mix(5.6,4.5,worn))*F*1.5*(1.-.7*hollow); }

// ---- Cloth ---------------------------------------------------------------

uniform vec3 uDye,uWeft,uFuzz; uniform vec4 uGloss,uYarn; uniform float uSheen; // gloss: strength, along, across, tint. yarn: metal, thinness, weave, slub
float floats(vec3 H,vec3 N,vec3 t,vec3 b,float along,float across){ vec3 h=vec3(dot(H,t)/along,dot(H,b)/across,max(dot(H,N),0.)); return 1./(3.14159*along*across*sq(dot(h,h))+1e-4); }
vec3 shine(vec3 dye){ return mix(mix(vec3(.035),mix(vec3(.30),sqrt(dye)*.95,uGloss.w),uGloss.x),dye,uYarn.x); }
vec3 woven(vec3 P,vec3 N,vec3 T,vec3 V,vec2 uv,float hollow){
  vec3 B=normalize(cross(N,T)); T=cross(B,N);
  // Threads are never quite even. Slubs run along the weft, and each catches the light at its own angle.
  vec2 y=uv*${(4.4).toFixed(1)}; float px=length(fwidth(y)),far=smoothstep(.0060,.0018,px),mid=smoothstep(.011,.004,px); float slub=(vnoise(vec2(y.x*7.,y.y*110.))-.5)*.6+(vnoise(vec2(y.x*17.,y.y*300.))-.5)*.5*far; float warp=(vnoise(vec2(y.x*240.,y.y*9.))-.5)*mid; float nap=fbm3(y*3.1+9.),win=window(P+N*.07);
  float thick=smoothstep(.66,.95,vnoise(vec2(y.x*2.3+3.,y.y*64.)))*mid; slub=(slub+thick*.55)*uYarn.w; warp*=uYarn.w;
  N=normalize(N+T*warp*.05+B*slub*.09);
  // Nor does it ever hang quite true
  vec2 q=y*vec2(8.,2.4),d1=vec2(.09,0.); N=normalize(N+(T*(vnoise(q+d1)-vnoise(q-d1))+B*.5*(vnoise(q+d1.yx+9.)-vnoise(q-d1.yx+9.))+.6*T*(vnoise(q*3.1+d1)-vnoise(q*3.1-d1)))*(.05+.16*uGloss.x));
  float knit=uYarn.z*(sin(y.x*560.)*sin(y.y*560.)*.5)*far; N=normalize(N+(T*cos(y.x*560.)+B*cos(y.y*560.))*uYarn.z*.10*far);
  float nl=dot(N,uSun),nv=clamp(abs(dot(N,V)),.0,1.),go=gobo(P); float sh=sunShadow(nl>0.?P:P+uSun*.09,nl>0.?N:uSun);
  // Woven of two colours, it shows the one or the other according to where you stand
  float uneven=(1.+.35*slub)*(1.+.25*knit)*(.90+.2*nap); vec3 dye=mix(uDye,uWeft,.05+.30*sq(dot(V,T)))*uneven,weft=uWeft*uneven; vec3 sun=uSunCol*go*sh;
  // Folds light each other. Red cloth lit by red cloth is redder.
  vec3 glow=mix(vec3(1.),pow(max(dye,.004),vec3(.35))*1.15,hollow*.8);
  vec3 up=irr(N)*seen(N,win)*1.25*(1.-.7*hollow)*glow; float wrap=.12; vec3 c=dye*(1.-uYarn.x)*(sun*max((nl+wrap)/(1.+wrap),0.)+up);
  c+=dye*dye*(1.-uYarn.x)*uYarn.y*(uSunCol*go*sh*max(-nl,0.)*1.6+irr(-N)*1.1);
  // Threads shine across themselves, not along. The warp and the weft do it at right angles to each other.
  float at=uGloss.y,ab=uGloss.z,fr=pow(1.-nv,5.)*.10*uGloss.x; vec3 H=normalize(uSun+V),f=shine(dye),g=shine(weft); f+=(1.-f)*fr; g+=(1.-g)*fr;
  float vis=.25/max(mix(1.,max(nl,0.)*nv*4.,.35)+.12,.2); c+=sun*(f*min(floats(H,N,T,B,at,ab)*vis,5.)+g*min(floats(H,N,B,T,at,ab)*vis,5.)*.7)*max(nl,0.)*uSheen*.62;
  vec3 e=vec3(0.); float w=0.,hair=slub*.26+warp*.2; for(int i=-3;i<=3;i++){ float s=float(i)*.62,k=exp(-s*s*.5); s+=hair; vec3 d=reflect(-V,normalize(N+B*s*ab*.7)),u=reflect(-V,normalize(N+T*s*ab*.7)); e+=(soft(d,at*3.-.6)*seen(d,win)*f+((i&1)==0?soft(u,1.+at*3.)*seen(u,win)*g*.9:vec3(0.)))*k; w+=k; }
  c+=e/w*uSheen*(1.-.66*hollow)*glow*.95;
  // Velvet: a pile of fibres on end is brightest where you look along it
  float rim=pow(1.-nv,2.6); c+=uFuzz*(rim*1.5+.05)*(sun*max(nl*.7+.3,0.)+up)*(.75+.5*nap);
  return c; }
`;

export interface Weave {
  name: string;
  /** Colour of the warp, then of the weft. */
  dye: [number, number, number];
  weft: [number, number, number];
  fuzz: [number, number, number];
  gloss: [number, number, number, number];
  yarn: [number, number, number, number];
  hem: [number, number, number];
  bend: number;
  fold: number;
  shear: number;
  air: number;
  friction: number;
  crease: [number, number, number];
  thick: number;
  /** `at` is where in the block it was cut. A sculptor turns the block until no vein runs through the face. */
  stone: { name: string; ground: [number, number, number]; cloud: [number, number, number]; vein: [number, number, number]; cut: [number, number, number, number]; at: [number, number, number] };
}

export const WEAVES: Weave[] = [
  {
    name: 'Silk',
    dye: [0.085, 0.0008, 0.0035],
    weft: [0.2, 0.026, 0.006],
    fuzz: [0.02, 0.0, 0.0],
    gloss: [1, 0.2, 0.5, 0.7],
    yarn: [0, 0.2, 0, 0.42],
    hem: [0.86, 0.55, 0.2],
    bend: 0.9,
    fold: 0.12,
    shear: 0.3,
    air: 7,
    friction: 0.7,
    crease: [1.003, 0.024, 0.7],
    thick: 0.004,
    stone: { name: 'Carrara', ground: [0.83, 0.815, 0.785], cloud: [0.62, 0.62, 0.625], vein: [0.27, 0.28, 0.31], cut: [0.62, 0.95, 0.6, 1], at: [0.35, 0, 0] },
  },
  {
    name: 'Velvet',
    dye: [0.006, 0.034, 0.03],
    weft: [0.006, 0.034, 0.03],
    fuzz: [0.045, 0.23, 0.2],
    gloss: [0.04, 0.55, 0.6, 0.5],
    yarn: [0, 0, 0, 0.3],
    hem: [0.8, 0.52, 0.2],
    bend: 1,
    fold: 0.26,
    shear: 0.4,
    air: 3.2,
    friction: 1.1,
    crease: [1.0, 0.02, 1],
    thick: 0.016,
    stone: { name: 'Verde Alpi', ground: [0.03, 0.085, 0.066], cloud: [0.075, 0.17, 0.13], vein: [0.62, 0.72, 0.66], cut: [0.9, 1.5, 0.8, 0.25], at: [0, 0, 0.8] },
  },
  {
    name: 'Linen',
    dye: [0.66, 0.58, 0.46],
    weft: [0.62, 0.55, 0.45],
    fuzz: [0.05, 0.045, 0.038],
    gloss: [0.05, 0.5, 0.6, 0.4],
    yarn: [0, 0.75, 1, 1.15],
    hem: [0.62, 0.56, 0.46],
    bend: 1,
    fold: 0.16,
    shear: 0.4,
    air: 5,
    friction: 1.0,
    crease: [1.012, 0.032, 0.6],
    thick: 0.006,
    stone: { name: 'Alabaster', ground: [0.8, 0.62, 0.4], cloud: [0.86, 0.77, 0.6], vein: [0.42, 0.24, 0.11], cut: [1.2, 0.8, 0.9, 1.7], at: [0.5, -0.5, -0.3] },
  },
  {
    name: 'Lamé',
    dye: [0.93, 0.6, 0.23],
    weft: [0.9, 0.5, 0.2],
    fuzz: [0, 0, 0],
    gloss: [1, 0.2, 0.4, 1],
    yarn: [1, 0, 0, 1.3],
    hem: [0.95, 0.72, 0.36],
    bend: 0.9,
    fold: 0.22,
    shear: 0.35,
    air: 4.6,
    friction: 0.6,
    crease: [1.01, 0.032, 0.45],
    thick: 0.004,
    stone: { name: 'Portoro', ground: [0.012, 0.011, 0.011], cloud: [0.03, 0.026, 0.024], vein: [0.8, 0.5, 0.16], cut: [0.42, 1.15, 0.6, 0.05], at: [0, 0, -0.4] },
  },
];
