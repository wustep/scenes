import * as THREE from 'three';
import { NOISE } from '../core/glsl';
import { Bag, Pass, SkyBake, Spring, clamp, filmLUT, lerp, rng, smooth, type Uniforms } from '../core/gpu';
import { Orbit } from '../core/orbit';
import { defaultLook } from '../core/post';
import type { Demo, DemoContext, PointerInfo } from '../core/types';

/*
 * A soap bubble on snow, backlit at first light.
 *
 * The film's colour is real thin-film interference, integrated over the visible
 * spectrum. The bubble rings like a drop: each spherical harmonic is a spring at
 * its Rayleigh frequency. Freezing grows branching ice ferns from nucleation
 * points. Every fern stores the time its tips arrived, so growth is a threshold.
 */

const NUCLEI = 20;
const TAPS = 5;
const REACH = 0.95; // radians covered by one fern
const CENTER = new THREE.Vector3(0, 0.935, 0);
const FIELD = 12; // world size of the baked snow

const SKY = /* glsl */ `
uniform vec3 uSun; uniform float uWarm,uCold;
vec3 sunTint(){ return mix(vec3(1.,.86,.70),vec3(1.,.56,.25),uWarm); }
vec3 snowFar(vec3 d,float az){
  vec3 c=mix(vec3(.085,.13,.27),vec3(.13,.175,.31),smoothstep(-.35,0.,d.y))*mix(1.,.55,uCold);
  float path=pow(max(az,0.),60.)*exp(d.y*5.)+.13*pow(max(az,0.),9.)*exp(d.y*7.);
  float drift=fbm3(vec2(atan(d.x,-d.z)*7.,1./(abs(d.y)+.05)));
  return c*(.78+.45*drift)+sunTint()*(1.15*path*(.5+.9*drift)+.06*exp(d.y*9.));
}
vec3 bokeh(vec2 p){
  vec3 s=vec3(0.); vec2 g=p*26.; vec2 i0=floor(g);
  for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){ vec2 i=i0+vec2(x,y); vec3 h=hash32(i+71.); if(h.z<.40) continue;
    vec2 c=i+.5+(h.xy-.5)*.9; float r=.20+.36*hash12(i+9.); float d=length(g-c)/r;
    float disc=smoothstep(1.,.86,d)*(.66+.34*smoothstep(.4,.95,d)); s+=disc*mix(vec3(1.,.50,.22),vec3(1.,.78,.52),h.x)*(.15+1.7*h.y*h.y*h.y); }
  return s;
}
// Height of a spruce skyline, already softened by the lens
float spruce(float a,float f,float seed,float tall){
  float h=0.; float q=a*f+seed; float i0=floor(q);
  for(int k=-1;k<=1;k++){ float i=i0+float(k); float x=i+.5+(hash11(i+seed)-.5)*.7; float w=.42+.45*hash11(i+seed*3.1); float t=tall*(.45+.75*hash11(i+seed*7.7));
    float d=abs(q-x)/w; h=max(h,t*max(0.,1.-pow(d,.82))); }
  return h;
}
vec3 sky(vec3 d){
  float s=dot(d,uSun); vec2 sh=normalize(uSun.xz); vec2 dh=normalize(d.xz+1e-5); float az=dot(dh,sh);
  float el=d.y; float side=az*.5+.5; float dim=mix(1.,.46,uCold);
  vec3 zen=vec3(.10,.19,.42),mid=vec3(.36,.42,.64),hor=mix(vec3(.74,.50,.62),vec3(1.25,.66,.38),side);
  hor=mix(vec3(.72,.76,.88),hor,.35+.65*uWarm);
  vec3 c=mix(hor,mid,smoothstep(.02,.30,el)); c=mix(c,zen,smoothstep(.22,.9,el)); c*=mix(vec3(1.),vec3(.26,.36,.58),uCold);
  // Bright high cloud behind the camera. It is what the film mostly reflects.
  float cl=fbm(vec3(d.x*2.2,d.y*5.,d.z*2.2)+4.); c+=vec3(1.45,1.16,1.20)*smoothstep(.40,.68,cl)*smoothstep(.10,.5,el)*(.30+1.1*(1.-side))*mix(1.,.6,uCold);
  float ang=acos(clamp(s,-1.,1.)); vec3 st=sunTint();
  c+=st*(2.4*exp(-ang*9.)+.85*exp(-ang*mix(3.0,4.2,uCold))*dim);
  float a=atan(dot(dh,vec2(-sh.y,sh.x)),az);
  // Two ranks of defocused spruce with mist lying between them
  float hf=.075+spruce(a,23.,3.,.075); float tf=smoothstep(hf+.022,hf-.022,el);
  vec3 cf=vec3(.13,.18,.32)*dim+st*(.80*exp(-ang*4.6)+.05); c=mix(c,cf,tf*.88);
  float gap=smoothstep(.06,.36,ang); float hn=.035+spruce(a,12.5,11.,.20)*mix(.35,1.,gap); float tn=smoothstep(hn+.017,hn-.017,el);
  vec3 cn=vec3(.017,.032,.062)*dim+st*(.34*exp(-ang*5.2)+.006); c=mix(c,cn,tn*.95);
  c+=st*bokeh(vec2(a,el))*2.6*exp(-ang*3.0)*smoothstep(.27,.10,el)*smoothstep(-.005,.03,el)*(.15+.85*max(tn,tf*.6));
  c=mix(c,mix(vec3(.36,.38,.54)*dim,st*1.1+.12,exp(-ang*2.6)),.62*exp(-max(el,0.)*34.));
  c+=st*mix(20.,32.,1.-uWarm)*smoothstep(.041,.0355,ang);
  return mix(snowFar(d,az),c,smoothstep(-.010,.012,el));
}`;

const HEAD = /* glsl */ `
precision highp float; precision highp sampler2D; precision highp samplerCube;
${NOISE}
${SKY}
uniform samplerCube uEnv; uniform sampler2D uHeight; uniform float uTime,uIce; uniform vec3 uCenter;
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
  vec3 d=uCenter-p; float t=dot(d,uSun); if(t<0.) return vec3(1.); float b=length(d-uSun*t);
  vec3 clear=vec3(1.)-vec3(.10,.09,.07)-.55*smoothstep(.80,.985,b); vec3 ice=vec3(.40,.47,.58)-.25*smoothstep(.75,.98,b);
  ice+=.22*(fbm3(vec2(atan(d.y,d.x)*3.,b*7.))-.45);
  vec3 k=mix(clear,ice,uIce); k+=vec3(.9,.8,.7)*exp(-sq((b-1.02)/.022))*(1.-.6*uIce);
  return mix(k,vec3(1.),smoothstep(.99,1.03,b)*step(1.03,b));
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
  vec3 st=sunTint()*mix(5.2,2.5,1.-uWarm)*mix(1.,.62,uCold);
  vec3 bs=bubbleShade(p);
  float pocket=mix(.72,1.12,smoothstep(.05,.7,id1))*mix(.85,1.08,smoothstep(.05,.6,id2));
  vec3 sun=st*sh*bs*(wrap*1.05+.10+.55*pow(toward,3.)*(.35+.65*wrap));
  float r=length(p-uCenter*vec3(1.,0.,1.)); float ao=1.-.55*exp(-sq(r/.52))-.12*exp(-r*.9);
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
  c+=sunTint()*vec3(1.,.8,.7)*uIce*.30*exp(-r*1.7);
  vec3 d=-V; vec3 far_=snowFar(vec3(d.x,min(d.y,0.),d.z),dot(normalize(d.xz),normalize(uSun.xz)));
  return mix(c,far_,smoothstep(3.2,9.5,length(p.xz)));
}
`;

const FILM = /* glsl */ `
uniform sampler2D uFilmLut,uFern; uniform float uThick,uGrow; uniform vec4 uNuc[${NUCLEI}]; uniform vec4 uTap[${TAPS}]; uniform vec4 uStir[6];
uniform float uSH[21]; uniform vec3 uLean;
float bump(vec3 p){
  float x=p.x,y=p.y,z=p.z,x2=x*x,y2=y*y,z2=z*z; float s=0.;
  s+=uSH[0]*1.09*x*z+uSH[1]*1.09*z*y+uSH[2]*.315*(3.*y2-1.)+uSH[3]*1.09*x*y+uSH[4]*.546*(x2-z2);
  s+=uSH[5]*.59*z*(3.*x2-z2)+uSH[6]*2.89*x*z*y+uSH[7]*.457*z*(5.*y2-1.)+uSH[8]*.373*y*(5.*y2-3.)+uSH[9]*.457*x*(5.*y2-1.)+uSH[10]*1.445*y*(x2-z2)+uSH[11]*.59*x*(x2-3.*z2);
  s+=uSH[12]*2.5*x*z*(x2-z2)+uSH[13]*1.77*z*y*(3.*x2-z2)+uSH[14]*.946*x*z*(7.*y2-1.)+uSH[15]*.669*z*y*(7.*y2-3.)+uSH[16]*.106*(35.*y2*y2-30.*y2+3.)+uSH[17]*.669*x*y*(7.*y2-3.)+uSH[18]*.473*(x2-z2)*(7.*y2-1.)+uSH[19]*1.77*x*y*(x2-3.*z2)+uSH[20]*.626*(x2*(x2-3.*z2)-z2*(3.*x2-z2));
  return s;
}
`;

const BUBBLE_FRAG = /* glsl */ `
in vec3 vDir; in vec3 vP; out vec4 o;
void basis(vec3 n,out vec3 u,out vec3 v){ u=normalize(abs(n.y)<.98?cross(vec3(0.,1.,0.),n):cross(vec3(1.,0.,0.),n)); v=cross(n,u); }
vec3 skin(vec3 p){ vec3 u,v; basis(p,u,v); float e=.02; float b=bump(p);
  float du=(bump(normalize(p+u*e))-b)/e, dv=(bump(normalize(p+v*e))-b)/e; return normalize(p-u*du-v*dv); }
// Film thickness: gravity drains it, convection stirs it, and so does your finger
float thickness(vec3 p){
  for(int i=0;i<6;i++){ float w=uStir[i].w; if(abs(w)<.002) continue; vec3 a=uStir[i].xyz; float k=w*exp(-(1.-dot(p,a))*16.);
    float c=cos(k),s=sin(k); p=p*c+cross(a,p)*s+a*dot(a,p)*(1.-c); }
  float t=uTime*.055; vec3 q=vec3(p.x,p.y*1.9,p.z);
  vec3 w=vec3(fbm(q*1.5+vec3(0.,-t,3.)),fbm(q*1.5+vec3(5.2,t,1.3)),fbm(q*1.5+vec3(2.1,7.7,-t)))-.45;
  float n=fbm(q*1.9+w*2.6+vec3(0.,t*1.4,0.)); float fine=fbm(q*5.5+w*5.);
  float g=mix(.20,.60,smoothstep(1.05,-1.,p.y));
  return uThick*clamp(g+(n-.46)*.62+(fine-.46)*.09,.015,1.);
}
vec3 envAt(vec3 p,vec3 R,float lod){
  vec3 c=textureLod(uEnv,R,lod).rgb;
  if(R.y<0.){ float t=max(p.y,.02)/max(-R.y,.02); vec2 h=p.xz+R.xz*t; float r=length(h); c*=1.-.5*exp(-r*r*2.2); c+=sunTint()*.16*exp(-t); }
  return c;
}
float gGrain;
// x: ridge height, y: coverage, zw: slope in the tangent frame returned through u and v
vec4 ice(vec3 p,out vec3 u,out vec3 v){
  float b1=1e3,b2=1e3; int id=0; float n=(fbm3(p.xy*5.+p.z*4.)-.45)*.10;
  for(int i=0;i<${NUCLEI};i++){ float t=acos(clamp(dot(p,uNuc[i].xyz),-1.,1.))+uNuc[i].w; if(t<b1){ b2=b1; b1=t; id=i; } else b2=min(b2,t); }
  vec4 c=uNuc[id]; float grow=uGrow; float tile=float(id);
  for(int i=0;i<${TAPS};i++){ if(uTap[i].w<0.) continue; float a=acos(clamp(dot(p,uTap[i].xyz),-1.,1.)); if(a<.46+n){ c=vec4(uTap[i].xyz,0.); grow=min(uGrow,uTap[i].w); b1=a; b2=.92+n*2.-a; tile=float(i)+1.7; } }
  gGrain=.62+.76*hash11(tile*3.7+1.3);
  basis(c.xyz,u,v); float a=acos(clamp(dot(p,c.xyz),-1.,1.)); vec2 q=vec2(dot(p,u),dot(p,v)); q=q/max(length(q),1e-5)*a/${REACH.toFixed(2)};
  float th=tile*2.4; q=mat2(cos(th),sin(th),-sin(th),cos(th))*q; u=normalize(u-p*dot(u,p)); v=normalize(v-p*dot(v,p));
  vec2 cell=vec2(mod(tile,2.),mod(floor(tile*.5),2.)); vec2 uv=(clamp(q,-.985,.985)*.5+.5+floor(cell))*.5;
  float px=max(length(dFdx(p)),length(dFdy(p)))*1024./(2.*${REACH.toFixed(2)}); float lod=clamp(log2(max(px,1e-3)),0.,5.);
  vec2 T=textureLod(uFern,uv,lod).rg; float e=1.2/2048.*exp2(lod);
  float gx=textureLod(uFern,uv+vec2(e,0.),lod).r-textureLod(uFern,uv-vec2(e,0.),lod).r, gy=textureLod(uFern,uv+vec2(0.,e),lod).r-textureLod(uFern,uv-vec2(0.,e),lod).r;
  float arrive=(1.-T.g)*1.45*${REACH.toFixed(2)}+c.w; float on=smoothstep(.0,.035,grow-arrive)*step(.01,T.g);
  float fill=smoothstep(.0,.16,grow-(a*1.22+c.w+.10+n)); float edge=smoothstep(.022,.0,b2-b1)*fill;
  float ridge=T.r*on; vec2 g=mat2(cos(th),-sin(th),sin(th),cos(th))*vec2(gx,gy)*on;
  float film=fill*(.07+.24*fbm3(p.xy*31.+p.z*23.));
  return vec4(max(ridge,film*.5+edge*.55),clamp(max(on*(.10+1.1*T.r),film)+edge*.30,0.,1.),g);
}
vec4 layer(vec3 p,vec3 N,vec3 rd,bool back){
  vec3 V=-rd; float nv=clamp(abs(dot(N,V)),.02,1.); vec3 wp=uCenter+p;
  float t=thickness(p); vec3 R=reflect(rd,N);
  vec3 film=texture(uFilmLut,vec2(nv,t)).rgb;
  vec3 c=film*envAt(wp,R,0.)*2.9; float a=clamp(dot(film,vec3(.33)),0.,1.)*.92;
  if(uGrow>0.){
    vec3 u,v; vec4 k=ice(p,u,v);
    if(k.y>.002){
      vec3 st=sunTint(); vec3 ni=normalize(N*(back?-1.:1.)-(u*k.z+v*k.w)*2.6*(back?-1.:1.)); if(dot(ni,V)<.05) ni=normalize(ni+V*(.05-dot(ni,V)));
      float path=1.-exp(-(k.y*1.5+.05)/(nv*.8+.14));
      float fs=max(dot(rd,uSun),0.); float lit=smoothstep(-1.15,1.05,dot(p,normalize(uSun+vec3(0.,.35,0.)))+.55*dot(ni,uSun)-.45*dot(p,vec3(-uSun.z,0.,uSun.x))); float hg=.22+3.4*pow(fs,9.)+1.1*pow(fs,2.);
      vec3 scat=st*hg*(.03+1.75*lit*lit*lit)*gGrain*1.7+textureLod(uEnv,ni,6.).rgb*vec3(.60,.95,1.55)*1.25;
      vec3 through=textureLod(uEnv,normalize(refract(rd,ni,1./1.31)+rd*.15),1.6).rgb;
      float F=.03+.97*pow(1.-clamp(dot(ni,V),0.,1.),5.);
      vec3 spec=envAt(wp,reflect(rd,ni),1.2)*F;
      vec3 hv=normalize(uSun+V); float gl=pow(max(dot(ni,hv),0.),70.)*4.5*k.x;
      vec3 icec=mix(scat*(.10+1.25*k.x),through,.26)+spec*1.6+st*gl;
      float ia=path*(.16+.84*min(1.,k.x*1.25));
      c=mix(c*(1.-.7*k.y),icec,ia); a=mix(a*(1.-.4*k.y),1.,ia);
      c+=spec*.5*k.y*(1.-ia);
    }
  }
  return vec4(c,a);
}
void main(){
  vec3 rd=normalize(vP-cameraPosition); vec3 p=normalize(vDir);
  vec3 N=skin(p); if(dot(N,rd)>0.) N=normalize(N-1.01*dot(N,rd)*rd);
  // The far wall, found analytically
  vec3 oc=p; float b=dot(oc,rd); vec3 q=normalize(oc-2.*b*rd); vec3 Nb=skin(q);
  vec4 F=layer(p,N,rd,false);
  vec4 B=vec4(0.); float clear_=smoothstep(-.02,.05,uCenter.y+q.y-H(uCenter.xz+q.xz)); if(clear_>0.) B=layer(q,-Nb,rd,true)*clear_;
  o=vec4(F.rgb+B.rgb*(1.-F.a),F.a+B.a*(1.-F.a));
}`;

/** Draws four different ice ferns into one texture. Red is ridge height, green is one minus arrival time. */
function growFerns(renderer: THREE.WebGLRenderer, bag: Bag) {
  const rand = rng(41);
  const seg: number[] = [];
  const emit = (ox: number, oy: number, x0: number, y0: number, x1: number, y1: number, w0: number, w1: number, t0: number, t1: number, h: number) =>
    seg.push(ox + x0 * 0.5, oy + y0 * 0.5, ox + x1 * 0.5, oy + y1 * 0.5, w0 * 0.5, w1 * 0.5, t0, t1, h);
  const STEP = [0.026, 0.019, 0.016];
  const HGT = [1, 0.74, 0.5];

  for (let tile = 0; tile < 4; tile++) {
    const ox = (tile % 2) - 0.5;
    const oy = Math.floor(tile / 2) - 0.5;
    const arms = 5 + (tile % 3);
    const phase = rand() * 6.28;
    const limb = (x: number, y: number, ang: number, len: number, w: number, t: number, lvl: number, curve: number, armAng: number, half: number) => {
      const n = Math.max(1, Math.round(len / STEP[lvl]));
      const ds = len / n;
      for (let s = 0; s < n; s++) {
        const f0 = s / n;
        const f1 = (s + 1) / n;
        ang += curve * ds;
        const nx = x + Math.cos(ang) * ds;
        const ny = y + Math.sin(ang) * ds;
        if (Math.hypot(nx, ny) > 0.985) return;
        if (lvl > 0) {
          // Neighbouring arms starve each other: stop at the midline between them.
          let d = Math.atan2(ny, nx) - armAng;
          d = Math.atan2(Math.sin(d), Math.cos(d));
          if (Math.abs(d) > half) return;
        }
        const w0 = w * (1 - 0.8 * f0);
        const w1 = w * (1 - 0.8 * f1);
        emit(ox, oy, x, y, nx, ny, w0, w1, t, t + ds, HGT[lvl] * (0.8 + 0.2 * rand()));
        t += ds;
        x = nx;
        y = ny;
        if (lvl < 2)
          for (const side of [-1, 1]) {
            if (rand() < 0.1) continue;
            const l = lvl === 0 ? (0.1 + (1 - f1) * 0.42) * (0.55 + 0.6 * rand()) : (0.012 + (1 - f1) * 0.055) * (0.6 + 0.7 * rand());
            limb(x, y, ang + side * (0.98 + 0.12 * (rand() - 0.5)), l, lvl === 0 ? 0.0125 : 0.0078, t, lvl + 1, -side * (lvl === 0 ? 0.55 : 0) * rand(), armAng, half);
          }
      }
    };
    for (let a = 0; a < arms; a++) {
      const ang = phase + ((a + (rand() - 0.5) * 0.3) / arms) * Math.PI * 2;
      const c = (rand() - 0.5) * 0.7;
      limb(0, 0, ang, 0.985, 0.021, 0, 0, c, ang + c * 0.45, (Math.PI / arms) * 1.05);
    }
  }

  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, -1, 0, 1, -1, 0, 1, 1, 0, 0, 1, 0]), 3));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  const buf = new THREE.InstancedInterleavedBuffer(new Float32Array(seg), 9);
  g.setAttribute('aSeg', new THREE.InterleavedBufferAttribute(buf, 4, 0));
  g.setAttribute('aInk', new THREE.InterleavedBufferAttribute(buf, 4, 4));
  g.setAttribute('aH', new THREE.InterleavedBufferAttribute(buf, 1, 8));
  g.instanceCount = seg.length / 9;
  const m = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: /* glsl */ `in vec4 aSeg,aInk; in float aH; out vec4 v; out float h;
      void main(){ vec2 d=aSeg.zw-aSeg.xy; float l=length(d); d/=l; vec2 n=vec2(-d.y,d.x); float w=mix(aInk.x,aInk.y,position.x); float w2=w*2.4;
        vec2 p=mix(aSeg.xy-d*w,aSeg.zw+d*w,position.x)+n*position.y*w2; v=vec4(position.y*2.4,mix(aInk.z,aInk.w,position.x),0.,0.); h=aH; gl_Position=vec4(p,0.,1.); }`,
    fragmentShader: /* glsl */ `precision highp float; in vec4 v; in float h; out vec4 o;
      void main(){ float d=abs(v.x); float core=max(0.,1.-d); float skirt=exp(-d*d*.9)*.20; o=vec4(h*max(pow(core,.75),skirt),d<1.25?1.-v.y/1.45:0.,0.,1.); }`,
    blending: THREE.CustomBlending,
    blendEquation: THREE.MaxEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    depthTest: false,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const rt = bag.add(
    new THREE.WebGLRenderTarget(2048, 2048, {
      type: THREE.HalfFloatType,
      depthBuffer: false,
      generateMipmaps: true,
      minFilter: THREE.LinearMipmapLinearFilter,
      magFilter: THREE.LinearFilter,
    }),
  );
  const s = new THREE.Scene();
  const mesh = new THREE.Mesh(g, m);
  mesh.frustumCulled = false;
  s.add(mesh);
  renderer.setRenderTarget(rt);
  renderer.setClearColor(0x000000, 1);
  renderer.clear();
  renderer.render(s, new THREE.Camera());
  renderer.setRenderTarget(null);
  g.dispose();
  m.dispose();
  return rt.texture;
}

export function createRime({ renderer, twist, calm }: DemoContext): Demo {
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
  });
  const look = defaultLook({ exposure: 1, aperture: 0.052, maxBlur: 0.026, bloom: 0.11, ao: 0, vignette: 0.6, grain: 0.022, contrast: 1.34, saturation: 1.12 });
  look.shadowTint.setRGB(0.96, 0.99, 1.05);
  look.highTint.setRGB(1.02, 1.0, 0.97);

  const state = { azimuth: -0.255, elevation: 0.105, film: 0.62, growth: 0.24, wobble: 1, breeze: 0.4, exposure: 1 };

  const film = bag.add(filmLUT(1.33, 1400));
  const heightRT = bag.add(new THREE.WebGLRenderTarget(1536, 1536, { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter }));
  const heightPass = new Pass(HEIGHT);
  heightPass.render(renderer, heightRT);
  heightPass.dispose();

  const rand = rng(12);
  const nuclei = Array.from({ length: NUCLEI }, () => new THREE.Vector4());
  {
    // Ice starts where the film touches snow, then flakes break off and drift up.
    const pts: THREE.Vector3[] = [];
    while (pts.length < NUCLEI) {
      let best = new THREE.Vector3();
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
    pts.forEach((p, i) => nuclei[i].set(p.x, p.y, p.z, 0.12 + (p.y * 0.5 + 0.5) * 0.34 + rand() * 0.22));
  }
  const GROW_MAX = 1.95;
  const sh = new Float32Array(21);
  const stir = Array.from({ length: 6 }, () => new THREE.Vector4(0, 1, 0, 0));
  const taps = Array.from({ length: TAPS }, () => new THREE.Vector4(0, 1, 0, -1));
  const center = CENTER.clone();

  const U: Uniforms = {
    uSun: { value: new THREE.Vector3() },
    uWarm: { value: 1 },
    uCold: { value: 0 },
    uEnv: { value: null },
    uHeight: { value: heightRT.texture },
    uTime: { value: 0 },
    uIce: { value: 0 },
    uCenter: { value: center },
    uFilmLut: { value: film },
    uFern: { value: growFerns(renderer, bag) },
    uThick: { value: state.film },
    uGrow: { value: 0 },
    uNuc: { value: nuclei },
    uTap: { value: taps },
    uStir: { value: stir },
    uSH: { value: sh },
    uLean: { value: new THREE.Vector3() },
  };
  const dawn = bag.add(new SkyBake(renderer, NOISE + SKY, { uSun: U.uSun, uWarm: U.uWarm, uCold: U.uCold }, 512));
  U.uEnv.value = dawn.cube.texture;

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
        vec3 V=normalize(cameraPosition-vP),N=normalize(vN),rd=-V; vec3 bs=bubbleShade(vP); vec3 st=sunTint()*mix(5.4,2.8,1.-uWarm)*bs;
        vec3 thr=textureLod(uEnv,refract(rd,N,1./1.31),3.).rgb; float F=.03+.97*pow(1.-max(dot(N,V),0.),5.);
        float sp=pow(max(dot(reflect(rd,N),uSun),0.),220.)*26.; float fw=pow(max(dot(normalize(rd+N*.35*(vR-.5)),uSun),0.),6.);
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
        vec3 st=sunTint()*mix(5.4,2.8,1.-uWarm)*bubbleShade(vP); float fw=pow(max(dot(rd,uSun),0.),5.);
        vec3 c=textureLod(uEnv,vec3(0.,1.,0.),7.).rgb*vec3(.8,.95,1.2)*.75+st*(.10+.36*fw+.25*max(dot(N,uSun),0.))+textureLod(uEnv,reflect(rd,N),2.).rgb*(.08+.5*rim);
        c+=st*pow(max(dot(reflect(rd,N),uSun),0.),160.)*20.; o=vec4(c,al); }`,
      { side: THREE.DoubleSide, alphaToCoverage: true },
    ),
  );
  grains.frustumCulled = flakes.frustumCulled = false;
  scene.add(grains, flakes);

  // Bubble
  const bubble = new THREE.Mesh(
    new THREE.IcosahedronGeometry(1, 48),
    mat(
      `uniform vec3 uCenter; ${FILM} out vec3 vDir; out vec3 vP; void main(){ vDir=position; vP=uCenter+position*(1.+bump(position))+uLean*(.5+.5*position.y); gl_Position=projectionMatrix*viewMatrix*vec4(vP,1.); }`,
      `${HEAD}${FILM}${BUBBLE_FRAG}`,
      { transparent: true, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor },
    ),
  );
  bubble.frustumCulled = false;
  overlay.add(bubble);

  // Diamond dust in the backlight
  const DUST = 260;
  const dg = new THREE.InstancedBufferGeometry();
  dg.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
  dg.setIndex([0, 1, 2, 0, 2, 3]);
  dg.setAttribute('aSeed', new THREE.InstancedBufferAttribute(Float32Array.from({ length: DUST * 4 }, () => rand()), 4));
  dg.instanceCount = DUST;
  const dust = new THREE.Mesh(
    dg,
    mat(
      `uniform float uTime; uniform vec3 uSun; in vec4 aSeed; out vec2 q; out float b; void main(){ q=position.xy; vec3 s=aSeed.xyz;
        vec3 p=vec3((fract(s.x+uTime*.007*(.4+aSeed.w))-.5)*8.,fract(s.y-uTime*.012*(.5+aSeed.w))*3.2-.1,(s.z-.5)*8.4);
        p.xz+=.12*sin(uTime*.4+s.yx*40.); vec4 v=viewMatrix*vec4(p,1.); float z=-v.z; float c=abs(z-5.2)/z*.030; float r=(.0035+c)*z*.36;
        float tw=.5+.5*sin(uTime*(1.+3.*aSeed.w)+aSeed.x*60.); vec3 d=normalize(p-cameraPosition); float f=pow(max(dot(d,uSun),0.),10.);
        b=(.05+2.4*f)*(.25+.75*tw*tw)*min(1.,.00003/(r*r)+.018)*step(.9,z); v.xy+=position.xy*r; gl_Position=projectionMatrix*v; }`,
      `${HEAD} in vec2 q; in float b; out vec4 o; void main(){ float r=length(q); float a=smoothstep(1.,.86,r)*(.7+.3*smoothstep(.4,.95,r)); o=vec4(sunTint()*b*a*5.,0.); }`,
      { transparent: true, depthWrite: false, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor },
    ),
  );
  dust.frustumCulled = false;
  dust.renderOrder = 5;
  overlay.add(dust);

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

  let frozen = twist;
  let grow = twist ? GROW_MAX : 0;
  let melt = 0;
  const lean = U.uLean.value as THREE.Vector3;
  const leanV = new THREE.Vector3();
  const pull = new THREE.Vector3();
  const temp = new Spring(twist ? -18 : -6, twist ? -18 : -6, 2, 2.4);
  let holding = false;
  const holdDir = new THREE.Vector3();
  let tapIndex = 0;
  let stirIndex = 0;

  let sunDirty = true;
  function aimSun() {
    const c = Math.cos(state.elevation);
    (U.uSun.value as THREE.Vector3).set(Math.sin(state.azimuth) * c, Math.sin(state.elevation), -Math.cos(state.azimuth) * c);
    U.uWarm.value = 1 - smooth(0.09, 0.36, state.elevation);
    dawn.bake();
    sunDirty = false;
  }

  function simulate(dt: number, time: number, stiff: number) {
    const breeze = calm ? 0 : state.breeze * (1 - stiff);
    for (let i = 0; i < 21; i++) {
      const w = omega[i];
      const gust = breeze * 0.05 * Math.sin(time * (0.7 + i * 0.13) + i * 1.9) * w * w * (i < 5 ? 0.22 : 0.07);
      shV[i] += (-sh[i] * w * w * (1 + stiff * 6) - shV[i] * lerp(0.55, 14, stiff) + shF[i] * (1 - stiff * 0.97) + gust) * dt;
      sh[i] = clamp(sh[i] + shV[i] * dt, -0.2, 0.2);
    }
    const k = lerp(26, 260, stiff);
    leanV.x += ((pull.x - lean.x) * k - leanV.x * lerp(1.5, 18, stiff)) * dt;
    leanV.z += ((pull.z - lean.z) * k - leanV.z * lerp(1.5, 18, stiff)) * dt;
    lean.addScaledVector(leanV, dt);
  }

  function update(dt: number, time: number) {
    if (sunDirty) aimSun();
    if (frozen) grow = Math.min(GROW_MAX, grow + dt * state.growth);
    else grow = Math.max(0, grow - dt * 1.1);
    melt = clamp(grow / GROW_MAX);
    const stiff = smooth(0.15, 0.8, melt);
    const steps = Math.max(1, Math.ceil(dt / 0.006));
    for (let i = 0; i < steps; i++) simulate(dt / steps, time, stiff);
    taps.forEach((t) => t.w >= 0 && (t.w = Math.min(GROW_MAX, t.w + dt * state.growth * 1.2)));
    if (grow <= 0) taps.forEach((t) => (t.w = -1));
    stir.forEach((s) => (s.w *= Math.exp(-dt * 0.12)));
    temp.target = frozen ? -18 : -6;
    temp.step(dt);

    U.uTime.value = calm ? 0 : time;
    U.uThick.value = state.film;
    U.uGrow.value = grow;
    U.uIce.value = smooth(0.1, 0.75, melt);
    // The light drains out of the sky as the temperature falls
    const cold = smooth(0, 0.85, melt);
    if (Math.abs(cold - (U.uCold.value as number)) > 0.004) {
      U.uCold.value = cold;
      sunDirty = true;
    }
    look.shadowTint.setRGB(lerp(0.96, 0.88, cold), lerp(0.99, 0.98, cold), lerp(1.05, 1.14, cold));
    look.exposure = state.exposure * lerp(1, 1.12, cold);
    orbit.step(dt);
    look.focus = camera.position.distanceTo(CENTER) - 0.55;
  }

  const ray = new THREE.Vector3();
  function hitBubble(p: PointerInfo, out: THREE.Vector3) {
    const oc = ray.copy(p.ray.origin).sub(CENTER);
    const b = oc.dot(p.ray.direction);
    const h = b * b - (oc.lengthSq() - 1.0);
    if (h < 0) return false;
    out.copy(p.ray.direction).multiplyScalar(-b - Math.sqrt(h)).add(oc).normalize();
    return true;
  }
  const dir = new THREE.Vector3();
  const side = new THREE.Vector3();
  const axis = new THREE.Vector3();

  function pointer(p: PointerInfo) {
    const on = hitBubble(p, dir);
    if (p.type === 'down') {
      if (!on) return false;
      holding = true;
      holdDir.copy(dir);
      const y = Y(dir);
      for (let i = 0; i < 21; i++) shV[i] -= y[i] * 0.34 * state.wobble * (1 - smooth(0.15, 0.8, melt));
      if (frozen) {
        taps[tapIndex].set(dir.x, dir.y, dir.z, 0);
        tapIndex = (tapIndex + 1) % TAPS;
      }
    }
    side.setFromMatrixColumn(camera.matrixWorld, 0);
    if (holding && p.type === 'move') {
      pull.addScaledVector(side, p.dx * 0.0022);
      pull.y = 0;
      pull.clampLength(0, 0.34);
      const y = Y(on ? dir : holdDir);
      for (let i = 0; i < 21; i++) shF[i] = -y[i] * 1.5 * state.wobble;
    }
    // Moving across the film stirs it, pressed or not
    if (on && p.type === 'move' && melt < 0.9) {
      const speed = Math.hypot(p.dx, p.dy);
      if (speed > 1.5) {
        const s = stir[stirIndex];
        axis.set(s.x, s.y, s.z);
        if (axis.distanceTo(dir) > 0.32) {
          stirIndex = (stirIndex + 1) % stir.length;
          stir[stirIndex].set(dir.x, dir.y, dir.z, 0);
        }
        const t = stir[stirIndex];
        t.w = clamp(t.w + (p.dx - p.dy * 0.4) * 0.006 * (holding ? 2 : 1), -2.4, 2.4);
      }
    }
    if (p.type === 'up') {
      holding = false;
      pull.set(0, 0, 0);
      shF.fill(0);
      const y = Y(holdDir);
      for (let i = 0; i < 21; i++) shV[i] += y[i] * 0.25 * state.wobble * (1 - smooth(0.15, 0.8, melt));
    }
    return holding || p.type === 'up';
  }

  orbit.snap();

  return {
    scene,
    overlay,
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
      { label: 'Film', ends: ['Thin', 'Thick'], min: 0.12, max: 1, get: () => state.film, set: (v) => (state.film = v) },
      {
        label: 'Hour',
        ends: ['Dawn', 'Morning'],
        min: 0.06,
        max: 0.42,
        get: () => state.elevation,
        set: (v) => {
          state.elevation = v;
          sunDirty = true;
        },
      },
    ],
    twist: {
      get: () => frozen,
      set: (on) => {
        frozen = on;
        if (on && grow <= 0) grow = 0.1;
      },
    },
    params: [
      { key: 'filmNm', get: () => state.film * 1400, set: (v) => (state.film = v / 1400), min: 168, max: 1400, digits: 0 },
      {
        key: 'sunElevation',
        get: () => state.elevation,
        set: (v) => {
          state.elevation = v;
          sunDirty = true;
        },
        min: 0.06,
        max: 0.42,
      },
      { key: 'wobble', get: () => state.wobble, set: (v) => (state.wobble = v), min: 0, max: 2 },
      { key: 'breeze', get: () => state.breeze, set: (v) => (state.breeze = v), min: 0, max: 2 },
      { key: 'growthRate', get: () => state.growth, set: (v) => (state.growth = v), min: 0.05, max: 1 },
      { key: 'exposure', get: () => state.exposure, set: (v) => (state.exposure = v), min: 0.4, max: 2 },
      { key: 'celsius', get: () => temp.x, digits: 1 },
      { key: 'frozen', get: () => melt * 100, digits: 0 },
    ],
    update,
    pointer,
    orbit: (dx, dy) => orbit.drag(dx, dy),
    zoom: (d) => orbit.zoom(d),
    resize: (a) => orbit.resize(a),
    dispose: () => bag.dispose(),
  };
}
