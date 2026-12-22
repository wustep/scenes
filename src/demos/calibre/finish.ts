import { NOISE, SHADOW } from '../../core/glsl';

/*
 * How the metal is finished. Geneva stripes, perlage, snailing and sunrays are
 * brush directions, and each one stretches the reflection of the lamps across its
 * own grain.
 */

/** Size of the ball that nearby reflections are projected onto. */
const NEAR_R = 3.4;

/** The lamps, as the metal sees them. */
export const STUDIO = /* glsl */ `
${NOISE}
uniform vec3 uSun;
float card(vec3 d,vec3 c,vec2 h,float soft){ vec3 r=normalize(cross(vec3(0.,1.,0.),c)),u=cross(c,r); float k=dot(d,c); if(k<=0.) return 0.; vec2 q=vec2(dot(d,r),dot(d,u))/k; vec2 e=smoothstep(h+soft,h-soft,abs(q)); return e.x*e.y; }
vec3 sky(vec3 d){
  vec3 c=mix(vec3(.020,.017,.015),vec3(.060,.058,.062),smoothstep(-.2,1.,d.y));
  vec2 l=normalize(uSun.xz); vec3 side=vec3(-l.y,0.,l.x);
  // Key: a big tungsten softbox with a hot centre
  vec3 k=normalize(vec3(l.x*.80,.86,l.y*.80)); vec3 r=normalize(cross(vec3(0.,1.,0.),k)); vec3 u=cross(k,r); vec2 q=vec2(dot(d,r),dot(d,u))/max(dot(d,k),1e-3);
  c+=vec3(1.,.90,.77)*card(d,k,vec2(.60,.36),.05)*(1.7+10.5*exp(-dot(q-vec2(.12,.04),q-vec2(.12,.04))*9.));
  // Fill: a tall cool strip, and a low one behind the camera
  vec3 f=normalize(vec3(-l.x*.9+side.x*.5,.42,-l.y*.9+side.z*.5)); c+=vec3(.62,.80,1.)*card(d,f,vec2(.10,.62),.02)*5.2;
  vec3 g=normalize(vec3(side.x+l.x*.25,.62,side.z+l.y*.25)); c+=vec3(1.,.90,.78)*card(d,g,vec2(.16,.50),.03)*3.4;
  vec3 h=normalize(vec3(-side.x+l.x*.5,.20,-side.z+l.y*.5)); c+=vec3(1.,.70,.42)*card(d,h,vec2(.55,.07),.02)*4.0;
  // A graded wash low on the far wall, so flat faces have something to mirror at a glance
  float back=dot(normalize(d.xz+1e-5),l); c+=mix(vec3(.95,.62,.36),vec3(1.,.86,.72),smoothstep(0.,.5,d.y))*2.3*smoothstep(-.25,.95,back)*smoothstep(-.02,.12,d.y)*smoothstep(.62,.16,d.y);
  c+=vec3(.95,.93,.92)*.30*smoothstep(.86,.97,d.y);
  vec3 floor_=mix(vec3(.24,.19,.15),vec3(.018,.020,.018),smoothstep(0.,-.7,d.y))*(.6+.8*smoothstep(-.4,1.,back));
  return mix(c,floor_,smoothstep(.0,-.06,d.y));
}`;

export const METAL_PARS = /* glsl */ `
${NOISE}
${SHADOW}
varying vec3 vOX,vOY,vOZ;
uniform float uDim; uniform samplerCube uNear; uniform vec3 uNearAt;
vec3 gB=vec3(0.); float gSpread=0.; float gVis=1.; float gDark=1.; float gTurn=0.;
// Up there are the lamps, unless something is in the way. Level with the metal, or below it, there is mostly more metal.
vec3 seen(vec3 V,vec3 N,float r){
  vec3 R=inverseTransformDirection(reflect(-V,N),viewMatrix); vec2 e=vWPos.xz;
  float w=smoothstep(.62,.16,R.y)*smoothstep(3.56,3.34,length(e)-max(0.,dot(normalize(e+1e-4),-R.xz))*.4);
  vec3 c=w<1.?getIBLRadiance(V,N,r)*mix(uDim,1.,gVis):vec3(0.); if(w<=0.) return c;
  vec3 o=vWPos-uNearAt; float b=dot(o,R); vec3 d=o+R*(sqrt(max(b*b-dot(o,o)+${(NEAR_R * NEAR_R).toFixed(2)},0.))-b);
  return mix(c,textureLod(uNear,d,max(r*9.,gTurn)).rgb,w);
}
vec3 brushed(vec3 V,vec3 N,float r){
  // On a tight curve one pixel mirrors half the bench, so it gets the average of it
  vec3 n=normalize(vNormal); gTurn=log2(max(length(dFdx(n)),length(dFdy(n)))*330.+1e-4);
  if(gSpread<.001) return seen(V,N,r);
  vec3 s=vec3(0.); float w=0.;
  for(int i=-3;i<=3;i++){ float x=float(i)*.3333; float k=exp(-x*x*2.4); s+=k*seen(V,normalize(N+gB*x*gSpread),r); w+=k; }
  return s/w;
}
// Lay a grain: t is the brush direction in the part's own plane, n is scratch noise in -.5...5
void grain(inout vec3 N,vec2 t,float n,float amp,float spread){
  vec3 T=normalize(vOX*t.x+vOZ*t.y); gB=normalize(cross(N,T)); gSpread=spread; N=normalize(N+gB*n*amp); }
float fade(float f){ return smoothstep(.9,.25,fwidth(f)); }
float scratch(float a,float b){ return vnoise(vec2(a,b))*.6+vnoise(vec2(a*2.7,b*1.3+9.))*.4-.5; }
`;

// Lamp spill on the wall behind the bench. The bench fades into it, so there is no horizon.
export const SPILL = /* glsl */ `
vec3 spill(vec3 d){ vec3 c=normalize(vec3(.30,.16,-1.)); float g=max(dot(d,c),0.); return vec3(.0050,.0058,.0062)+vec3(.030,.021,.0145)*pow(g,5.)+vec3(.030,.020,.012)*pow(g,26.); }`;

export type Finish = 'polish' | 'blued' | 'geneva' | 'perlage' | 'snail' | 'sunray' | 'grain' | 'matte';

export const FINISH: Record<Finish, string> = {
  polish: `normal=normalize(normal+(vnoise(vOPos*3.1)-.5)*.010*vOX);`,
  // Black-polished and slightly domed, so a head mirrors a sweep of the room and not one flat patch of it.
  // The colour is a film of oxide, and a film goes violet when it is seen at a slant.
  blued: `float d=length(vOPos.xz); if(vONrm.y>.9) normal=normalize(normal+(vOX*vOPos.x+vOZ*vOPos.z)/max(d,1e-4)*.19*(1.-exp(-d*1.9)));
    diffuseColor.rgb=mix(diffuseColor.rgb,vec3(.105,.030,.20),smoothstep(.62,.12,abs(dot(normal,normalize(vViewPosition)))));`,
  matte: `float n=vnoise(vOPos*26.)-.5; normal=normalize(normal+n*.05*vOX);`,
  grain: `if(vONrm.y>.9){ float c=vOPos.z*17.; grain(normal,vec2(1.,0.),scratch(c,vOPos.x*.35)*fade(c),.10,.30); }`,
  snail: `if(vONrm.y>.9){ float r=length(vOPos.xz); vec2 e=vOPos.xz/max(r,1e-4); float a=atan(e.y,e.x); float c=r*21.; grain(normal,vec2(-e.y,e.x),scratch(c,a*2.)*fade(c),.09,.30); }`,
  sunray: `if(vONrm.y>.9){ float r=length(vOPos.xz); vec2 e=vOPos.xz/max(r,1e-4); float a=atan(e.y,e.x)+r*.10; float c=a*62.; grain(normal,vec2(cos(a-r*.10+.35),sin(a-r*.10+.35)),scratch(c,r*.4)*fade(c),.10,.34); }`,
  geneva: `if(vONrm.y>.9){
      vec2 q=mat2(.829,.559,-.559,.829)*vOPos.xz; const float W=1.55; float id=floor(q.x/W); float s=fract(q.x/W)*2.-1.;
      float R=1.35; float y=q.y-sqrt(max(R*R-s*s*W*W*.25,0.)); float ang=asin(clamp(s*W*.5/R,-1.,1.));
      vec2 t=vec2(cos(ang),-sin(ang)); t=transpose(mat2(.829,.559,-.559,.829))*t; float c=y*15.;
      vec3 X=normalize(vOX*.829+vOZ*(-.559)); normal=normalize(normal+X*s*.12);
      grain(normal,t,scratch(c,id*7.3+s*.4)*fade(c),.11,.20);
      gDark*=1.-.30*smoothstep(.90,1.,abs(s)); }`,
  perlage: `if(vONrm.y>.9){
      const float G=.80; const float R=.60; vec2 p=vOPos.xz; vec2 g=p/vec2(G,G*.866); vec2 i0=floor(g); float best=-1e9; vec2 bc=vec2(0.);
      for(int y=-1;y<=1;y++) for(int x=-2;x<=2;x++){ vec2 i=i0+vec2(x,y); vec2 c=(i+vec2(.5*mod(i.y,2.),0.)+.5)*vec2(G,G*.866)+(hash22(i)-.5)*.045; if(length(p-c)<R){ float o=i.y*64.+i.x; if(o>best){ best=o; bc=c; } } }
      vec2 e=p-bc; float r=length(e); e/=max(r,1e-4); float c=r*34.;
      if(best>-1e8){ grain(normal,vec2(-e.y,e.x),scratch(c,best)*fade(c),.12,.42); gDark*=1.-.34*smoothstep(.86,1.,r/R)-.12*smoothstep(.12,.0,r); } }`,
};

export interface MetalOptions {
  finish?: Finish;
  roughness?: number;
  /** Takes whichever plating is chosen for the bridges. */
  plated?: boolean;
}

/** The four platings a bridge can wear. The last one is clear, and is a different material altogether. */
export const PLATINGS: { label: string; colour: [number, number, number] }[] = [
  { label: 'Rhodium', colour: [0.83, 0.835, 0.83] },
  { label: 'Rose', colour: [0.93, 0.6, 0.43] },
  { label: 'Onyx', colour: [0.085, 0.09, 0.1] },
  { label: 'Sapphire', colour: [0.83, 0.835, 0.83] },
];

/** Changing plating is a line that travels across the movement. Metal lives on one side of it and glass on the other. */
export const WIPE = /* glsl */ `
uniform vec3 uPlateA,uPlateB; uniform vec3 uWipe; // where the line is, and whether each side is clear
float wiped(vec3 p){ return smoothstep(-.012,.012,uWipe.x-dot(p.xz,vec2(.93,.37))); }
float clearAt(vec3 p){ return mix(uWipe.y,uWipe.z,wiped(p)); }
vec3 wipeLine(vec3 p){ return vec3(1.,.80,.52)*exp(-abs(uWipe.x-dot(p.xz,vec2(.93,.37)))*22.)*3.; }
`;
