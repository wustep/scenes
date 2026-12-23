import * as THREE from 'three';
import { NOISE, SHADOW } from '../../core/glsl';
import { Pass, rng, type Bag, type Uniforms } from '../../core/gpu';
import { GRID, GROUND } from './bed';

/*
 * Two places that turn out to be the same place: a raked garden in the last hour of sun,
 * and a sea of cloud in the first.
 */

const TILE = 0.62; // metres of gravel before it repeats

/** The sky over each of them. `uDawn` goes from the garden to the summit. */
export const SKY = /* glsl */ `
${NOISE}
uniform vec3 uSun; uniform float uDawn;
vec3 dawn(vec3 d){
  // Straight away from the sun, rounding can take the dot just past -1, and the pow below of anything under zero is NaN
  float h=max(d.y,0.),to=clamp(dot(normalize(d.xz+1e-5),normalize(uSun.xz))*.5+.5,0.,1.); vec3 low=mix(vec3(.62,.52,.64),vec3(1.85,1.02,.52),pow(to,2.2)),c=mix(low,mix(vec3(.12,.25,.56),vec3(.24,.34,.60),to),smoothstep(.0,.60,pow(h,.66)));
  float s=max(dot(d,uSun),0.); c+=vec3(1.5,.70,.28)*(pow(s,10.)*.35+pow(s,60.)*.8)+vec3(4.,2.7,1.6)*pow(s,900.)*6.;
  if(d.y<0.) c=mix(c,mix(vec3(.30,.31,.45),vec3(.95,.62,.48),to*to),smoothstep(0.,-.25,d.y)); return c; }
vec3 yard(vec3 d){
  float to=dot(normalize(d.xz+1e-5),normalize(uSun.xz))*.5+.5; vec3 c=mix(vec3(1.25,1.06,.84),vec3(.60,.74,1.0),smoothstep(.1,.8,d.y))*mix(.75,1.25,to);
  float leaf=fbm(d*3.1+2.); float trees=smoothstep(.62,.38,d.y+.55*(leaf-.5)); c=mix(c,mix(vec3(.035,.055,.020),vec3(.40,.46,.12),smoothstep(.35,.75,leaf)*to),trees*.92);
  float s=max(dot(d,uSun),0.); c+=vec3(5.,3.8,2.4)*pow(s,40.)*.7;
  if(d.y<.05) c=mix(c,vec3(.52,.45,.36),smoothstep(.05,-.12,d.y)); return c; }
vec3 sky(vec3 d){ return uDawn<=0.?yard(d):uDawn>=1.?dawn(d):mix(yard(d),dawn(d),uDawn); }
`;

export const WORLD = /* glsl */ `
precision highp float; precision highp sampler2D; precision highp samplerCube;
${SKY}${SHADOW}${GROUND}
uniform vec3 uSunCol; uniform samplerCube uEnv; uniform sampler2D uGobo,uH; uniform float uTime,uPeak;
vec3 env(vec3 d,float lod){ return textureLod(uEnv,d,lod).rgb; }
vec3 irr(vec3 n){ return (env(n,5.5)*2.+env(normalize(n+vec3(.6,.3,.2)),5.)+env(normalize(n+vec3(-.5,.4,-.4)),5.))*.25; }
// Sun through leaves lands on the ground as pictures of the sun
float leaves(vec3 p){ vec2 q=(p.xz-uSun.xz/uSun.y*p.y)/12.+.5; return mix(texture(uGobo,q).r,1.,uDawn); }
float ggx(float nh,float a){ float a2=a*a,d=nh*nh*(a2-1.)+1.; return a2/(3.14159*d*d); }
// The same soft shadow with fewer looks, for ground that is dappled anyway
float quickShadow(vec3 p){ vec3 c=(uShMat*vec4(p+vec3(0.,uShP.w*2.,0.),1.)).xyz*.5+.5; if(any(lessThan(c,vec3(.002)))||any(greaterThan(c,vec3(.998)))) return 1.; float rot=shIgn(gl_FragCoord.xy)*6.2831853,bias=uShP.w/uShP.y,wide=clamp(uShP.z*c.z*uShP.y*.5/uShP.x,.002,.06),sum=0.,cnt=0.;
  for(int i=0;i<7;i++){ float r=sqrt((float(i)+.5)/7.),a=float(i)*2.3999632+rot,d=texture(uShTex,c.xy+vec2(cos(a),sin(a))*r*wide).r; if(d<c.z-bias){ sum+=d; cnt+=1.; } } if(cnt<.5) return 1.; float pen=clamp((c.z-sum/cnt)*uShP.y*uShP.z/uShP.x,.0006,.06),lit=0.;
  for(int i=0;i<12;i++){ float r=sqrt((float(i)+.5)/12.),a=float(i)*2.3999632+rot; lit+=step(c.z-bias*(1.+r),texture(uShTex,c.xy+vec2(cos(a),sin(a))*r*pen).r); } return lit/12.; }

// Cloud is worked out at half size. Each surface picks out the samples that were taken in front of it.
uniform sampler2D uCloud,uDeep; uniform vec2 uShare; uniform float uVeil;
vec4 cloud(float far){ if(uVeil<=0.) return vec4(0.,0.,0.,1.); vec2 q=gl_FragCoord.xy*uShare-.5,f=fract(q); ivec2 i=ivec2(floor(q)),hi=textureSize(uCloud,0)-1; vec4 s=vec4(0.); float w=0.;
  for(int y=-1;y<3;y++) for(int x=-1;x<3;x++){ ivec2 j=clamp(i+ivec2(x,y),ivec2(0),hi); vec2 d=abs(vec2(x,y)-f); float k=max(1.6-d.x,0.)*max(1.6-d.y,0.)/(.015+abs(texelFetch(uDeep,j,0).r-far)/far); s+=texelFetch(uCloud,j,0)*k; w+=k; } return s/w; }
vec3 veil(vec3 c,float far){ vec4 s=cloud(far); return c*s.a+s.rgb; }
// Whatever is lost in cloud need not be worked out. After any derivatives: those want every pixel still running.
#define HIDDEN(far) vec4 s=cloud(far); if(s.a<.003){ o=vec4(s.rgb,1.); return; }
`;

/** The sky above the summit, with the far ranges standing in it. The garden's wall turns into this before it goes. */
const BEYOND = /* glsl */ `
vec3 beyond(vec3 d){ vec3 c=dawn(d); float a=atan(d.x,-d.z),to=dot(normalize(d.xz),normalize(uSun.xz))*.5+.5;
  if(d.y>.02) c=mix(c,c*1.18+vec3(.08,.04,.03),smoothstep(.52,.78,fbm(vec2(a*2.6+d.y*3.,d.y*26.)))*smoothstep(.02,.10,d.y)*.6);
  float y=max(d.y,0.); vec3 low=dawn(normalize(vec3(d.x,0.,d.z)));
  if(d.y<0.) return low;
  if(y>.125) return c; // no range stands higher
  for(int k=0;k<4;k++){ float n=float(k); vec2 q=vec2(a*(2.6+n*1.5)+n*13.7,n*5.); float r=0.,w=.52,g=1.; for(int i=0;i<6;i++){ float v=1.-abs(2.*vnoise(q)-1.); r+=w*v*v*g; g=clamp(v*1.5,0.,1.); w*=.5; q=q*2.07+3.1; }
    float top=(.118-.026*n)*r-.004*n,in_=smoothstep(top+.0011,top-.0011,y); vec3 far=mix(vec3(.150,.185,.335),vec3(.46,.27,.25),to*to); far=mix(low,far,(.26+.17*n)*smoothstep(0.,.030-.004*n,y)); far+=uSunCol*vec3(.030,.022,.016)*smoothstep(.55,1.,y/max(top,1e-3))*(.3+to); c=mix(c,far,in_); }
  return c; }
`;

/** Clear, then the sky itself. */
export const BACKDROP = /* glsl */ `${BEYOND}
in vec3 vD; out vec4 o;
void main(){ o=vec4(veil(beyond(normalize(vD)),900.),1.); }`;

export const GRAVEL = /* glsl */ `
in vec3 vP; out vec4 o; uniform sampler2D uGrit,uTint;
float H(vec2 s){ return texture(uH,s).r; }
void main(){
  vec3 eye=cameraPosition-vP; float far=length(eye); vec3 V=eye/far; vec2 p=vP.xz,st=p/BED+.5; vec2 gx=dFdx(p),gy=dFdy(p); float wide=max(length(gx),length(gy)); HIDDEN(far)
  vec2 e=max(vec2(1.4)/${GRID},wide*.55/BED); float h=H(st); vec3 N=normalize(vec3((H(st-vec2(e.x,0.))-H(st+vec2(e.x,0.)))/(2.*e.x*BED.x),1.,(H(st-vec2(0.,e.y))-H(st+vec2(0.,e.y)))/(2.*e.y*BED.y)));
  vec2 r=.040/BED; float hollow=clamp(((H(st+vec2(r.x,0.))+H(st-vec2(r.x,0.))+H(st+vec2(0.,r.y))+H(st-vec2(0.,r.y)))*.25-h)/.020,-1.,1.);
  // Turned gravel is different gravel
  float turn=floor(texelFetch(uH,clamp(ivec2(st*${GRID}),ivec2(0),ivec2(${GRID})-1),0).g+.5); vec2 uv=p/${TILE}+hash22(vec2(turn,turn*1.7+3.)); gx/=${TILE}; gy/=${TILE};
  vec4 g=textureGrad(uGrit,uv,gx,gy),t=textureGrad(uTint,uv,gx,gy); vec3 alb=t.rgb*t.rgb; float fine=smoothstep(.0052,.0016,wide);
  vec3 n=normalize(N+vec3(g.x*2.-1.,0.,g.y*2.-1.)*1.15);
  float big=fbm3(p*.9+4.); alb*=mix(vec3(.93,.90,.86),vec3(1.05,1.03,1.),big); alb*=1.-.10*smoothstep(-.2,1.,hollow);
  float nl=dot(n,uSun),light=0.;
  if(dot(N,uSun)>-.25){ float go=leaves(vP); if(go>.004){ // the ridge between here and the sun, then the pebble
      float lit=1.,s=.0035*(1.+ign(gl_FragCoord.xy)); vec2 to=uSun.xz/BED; for(int i=0;i<9;i++){ lit=min(lit,(h+.0009+uSun.y*s-H(st+to*s))/(s*.17)+.55); if(lit<=0.) break; s*=1.52; }
      lit=smoothstep(0.,1.,lit); float up=textureGrad(uGrit,uv+uSun.xz*(.0042/${TILE}),gx,gy).b; lit*=mix(1.,smoothstep(.30,-.02,up-g.b),.8*fine);
      if(lit>.003) light=lit*go*quickShadow(vP); } }
  vec3 sun=uSunCol*light; float ao=mix(1.,g.a,.85)*(1.-.62*max(hollow,0.)+.16*max(-hollow,0.));
  vec3 c=alb*(sun*max(nl,0.)+irr(n)*vec3(.80,.76,.72)*ao+sun*.05);
  // Quartz
  float q=smoothstep(.93,.99,t.a)*fine*light; vec3 Hv=normalize(uSun+V); if(q>.01) c+=uSunCol*q*pow(max(dot(normalize(n+.35*(hash32(floor(uv*340.))-.5)),Hv),0.),60.)*2.2;
  o=vec4(c*s.a+s.rgb,1.); }`;

/**
 * Both a stone in a garden and a mountain above cloud, by way of `uPeak`. All the hard
 * looking at it is done once, unrolled into textures: see `weather`.
 */
export const ROCK = /* glsl */ `
in vec3 vP; in vec3 vN; in vec3 vO; in vec2 vUv; in mat3 vM; out vec4 o; uniform sampler2D uSkin[4];
void main(){
  vec3 eye=cameraPosition-vP; float far=length(eye); vec3 V=eye/far,N0=normalize(vN); vec4 a0=vec4(0.),n0=a0,a1=a0,n1=a0; float mid=.35*vnoise(vO*6.)-.17+.12*N0.y,k=smoothstep(.35,.65,uPeak+mid*step(.001,uPeak));
  vec2 gx=dFdx(vUv),gy=dFdy(vUv); gx.x-=round(gx.x); gy.x-=round(gy.x);
  if(k<1.){ n0=textureGrad(uSkin[0],vUv,gx,gy); a0=textureGrad(uSkin[1],vUv,gx,gy); a0.rgb*=a0.rgb; a0.rgb*=.72+.56*vnoise(vO*190.); } if(k>0.){ n1=textureGrad(uSkin[2],vUv,gx,gy); a1=textureGrad(uSkin[3],vUv,gx,gy); a1.rgb*=a1.rgb; }
  vec4 nm=mix(n0,n1,k); vec3 alb=mix(a0.rgb,a1.rgb,k),N=normalize(vM*(nm.xyz*2.-1.)); float snow=a1.a*k;
  float nl=dot(N,uSun),go=leaves(vP),sh=nl>0.?sunShadow(vP,N0)*go:0.; vec3 sun=uSunCol*sh; vec3 amb=irr(N);
  // Light comes back up off whatever pale thing it is standing in
  vec3 bounce=mix(vec3(.62,.54,.42)*uSunCol*.10,mix(vec3(.42,.40,.52),vec3(1.0,.68,.52),max(dot(normalize(N.xz+1e-4),normalize(uSun.xz)),0.))*.7,k)*max(.55-.45*N.y,0.)*exp(-max(vP.y,0.)*mix(2.6,1.6,k));
  float ao=nm.a*mix(smoothstep(-.10,.16,vP.y)*.6+.4,1.,k); vec3 c=alb*(sun*max(nl,0.)+(amb+bounce)*ao);
  c+=vec3(.10,.13,.24)*snow*amb; vec3 Hv=normalize(uSun+V); float a=mix(.42,.5,k); float F=.04+.96*pow(1.-clamp(dot(N,V),0.,1.),5.); c+=sun*max(nl,0.)*ggx(max(dot(N,Hv),0.),a)*.05+env(reflect(-V,N),4.5)*min(F,.16)*ao*.4*(1.-k);
  // There is a lot of morning between here and there
  if(k>0.){ vec3 air=dawn(normalize(vec3(-V.x,.03,-V.z))); float to=dot(normalize(-V.xz),normalize(uSun.xz))*.5+.5,low=exp(-max(vP.y-.02-.30*(vnoise(vec3(vP.x*3.1,vP.y*7.-uTime*.05,vP.z*3.1)+uTime*.07)-.5),0.)*4.6);
    air=mix(air,mix(vec3(.37,.35,.49),vec3(1.02,.76,.66),to*to),low); c=mix(c,air,k*(1.-exp(-far*.021))*(.5+3.2*low)); }
  o=vec4(veil(c,far),1.); }`;

const SKIN = /* glsl */ `
precision highp float; in vec3 vO; in vec3 vN; out vec4 o; uniform float uSeed; uniform int uWhat; ${NOISE}
const mat3 R=mat3(.36,.48,-.8,-.8,.6,0.,.48,.64,.6);
float rough_(vec3 q){ return fbm(q*7.)+.40*(1.-abs(2.*vnoise(q*19.+3.)-1.))+.22*vnoise(q*47.); }
// Where it split: each cell of the stone has a face of its own
vec3 chip(vec3 q,out float seam){ vec3 i=floor(q),w=vec3(0.); float a=9.,b=9.; for(int z=-1;z<=1;z++) for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){ vec3 g=i+vec3(x,y,z),r=hash33(g); float d=length(q-g-r); if(d<a){ b=a; a=d; w=hash33(g+31.)-.5; } else b=min(b,d); } seam=b-a; return w; }
float crag(vec3 q){ float a=.5,s=0.,w=1.; q=R*q*4.3; for(int i=0;i<6;i++){ float r=1.-abs(2.*vnoise(q)-1.); r*=r*w; s+=a*r; w=clamp(r*1.7,0.,1.); a*=.52; q=q.yzx*2.03+5.7; } return s; }
void main(){ vec3 N0=normalize(vN),q=vO+uSeed,t=R*q; const vec2 e=vec2(.0045,0.); float n1=fbm(q*2.3),n2=fbm(q*5.1+9.),b,s1,s2; vec3 N;
  if(uWhat<2){ // blue-grey chert, stained, with lichen where it stays damp
    b=rough_(q); vec3 w=(vec3(vnoise(q*4.),vnoise(q*4.+7.),vnoise(q*4.+15.))-.5)*.22;
    N=normalize(N0+chip((q+w)*vec3(5.2,3.6,5.2),s1)*.80+chip((q+w*.5)*vec3(13.,9.,13.),s2)*.42+(vec3(vnoise(q*120.),vnoise(q*120.+7.),vnoise(q*120.+13.))-.5)*.34-.0072*(vec3(rough_(q+e.xyy),rough_(q+e.yxy),rough_(q+e.yyx))-b)/e.x);
    float ao=1.-.55*smoothstep(.62,.30,b); if(uWhat==0){ o=vec4(N*.5+.5,ao); return; }
    float bed=vO.y*9.+n1*3.; vec3 st=mix(vec3(.050,.054,.060),vec3(.150,.146,.138),smoothstep(.25,.75,n1*.6+n2*.4)); st=mix(st,vec3(.150,.098,.060),smoothstep(.56,.74,n2)*.55); st*=.72+.5*smoothstep(.2,.9,b); st*=mix(1.,.80+.4*vnoise(vec3(bed*2.2,q.x*2.,q.z*2.)),.7);
    st*=1.-.72*smoothstep(.93,.995,1.-abs(2.*fbm(q*vec3(3.4,2.2,3.4)+31.)-1.)); float deep=.75*smoothstep(.50,.78,vnoise(t*3.1+5.)); st*=mix(1.-.62*deep,1.,smoothstep(.0,.03+.06*deep,s1))*mix(1.-.35*deep,1.,smoothstep(.0,.08,s2));
    float li=smoothstep(.56,.66,fbm(t*13.)+.10*vnoise(t*57.))*smoothstep(.46,.66,n1+.22*N0.y); st=mix(st,mix(vec3(.21,.235,.18),vec3(.38,.385,.30),vnoise(q*90.)),li*.7); st=mix(st,vec3(.045,.075,.018)*(.7+.8*vnoise(q*80.)),smoothstep(.16,.02,vO.y+.10*(n2-.5)-.10*max(N0.y,0.))*.85);
    st*=.72+.56*(.6*vnoise(q*170.)+.4*vnoise(q*83.+4.)); st=mix(st,vec3(.30,.29,.27),smoothstep(.80,.92,vnoise(q*230.+9.))*.5); o=vec4(sqrt(clamp(st*1.0,0.,1.)),1.); }
  else { // bare rock where it is too steep for snow to lie
    b=crag(q); N=normalize(N0-(vec3(crag(q+e.xyy),crag(q+e.yxy),crag(q+e.yyx))-b)/e.x*.095); float lie=N.y+.42*(fbm(q.yzx*7.3+q.zxy*2.1)-.5)+.62*(vO.y-.60),snow=smoothstep(.40,.62,lie); if(uWhat==2){ o=vec4(N*.5+.5,1.-.55*smoothstep(.62,.30,b)); return; }
    vec3 mt=mix(vec3(.105,.100,.115),vec3(.235,.190,.165),n1)*(.60+.8*b); mt=mix(mt,vec3(.040,.062,.050),smoothstep(.46,.28,vO.y+.2*(n2-.5))*.7*(1.-snow)); mt=mix(mt,vec3(.80,.84,.92),snow); o=vec4(sqrt(mt),snow); } }`;

/** Unrolls a stone and paints it, both ways. Tilt and shade, then colour, for the garden and then the summit. */
export function weather(renderer: THREE.WebGLRenderer, bag: Bag, geometry: THREE.BufferGeometry, seed: number, size: number) {
  const m = new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, side: THREE.DoubleSide, depthTest: false, uniforms: { uSeed: { value: seed }, uWhat: { value: 0 } }, vertexShader: 'out vec3 vO; out vec3 vN; void main(){ vO=position; vN=normal; gl_Position=vec4(uv*2.-1.,0.,1.); }', fragmentShader: SKIN });
  const mesh = new THREE.Mesh(geometry, m);
  mesh.frustumCulled = false;
  const scene = new THREE.Scene().add(mesh);
  const camera = new THREE.Camera();
  const skins = [0, 1, 2, 3].map((k) => {
    const t = bag.add(new THREE.WebGLRenderTarget(size, size / 2, { depthBuffer: false, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter, wrapS: THREE.RepeatWrapping }));
    t.texture.anisotropy = 4;
    m.uniforms.uWhat.value = k;
    renderer.setRenderTarget(t);
    renderer.render(scene, camera);
    return t.texture;
  });
  renderer.setRenderTarget(null);
  m.dispose();
  return skins;
}

/** Too small to light a pixel at a time: the vertex shader works out how much sun each blade gets. */
export const MOSS_VERT = /* glsl */ `
precision highp sampler2D; uniform sampler2D uShTex,uGobo; uniform mat4 uShMat; uniform vec4 uShP; uniform vec3 uSun; uniform float uDawn,uPeak;
float glance(vec3 p){ vec3 c=(uShMat*vec4(p+vec3(0.,uShP.w*2.,0.),1.)).xyz*.5+.5; float s=0.,r=fract(p.x*71.3+p.z*37.7)*6.28; for(int i=0;i<4;i++){ float a=r+1.5708*float(i); s+=step(c.z-uShP.w/uShP.y,textureLod(uShTex,c.xy+vec2(cos(a),sin(a))*.0035,0.).r); }
  return s*.25*mix(textureLod(uGobo,(p.xz-uSun.xz/uSun.y*p.y)/12.+.5,0.).r,1.,uDawn); }
out vec3 vP; out vec3 vN; out vec3 vK;`;
export const MOSS = /* glsl */ `
in vec3 vP; in vec3 vN; in vec3 vK; out vec4 o; uniform float uBank;
void main(){ vec3 eye=cameraPosition-vP; float far=length(eye); HIDDEN(far) vec3 V=eye/far,N=normalize(vN); if(dot(N,V)<0.) N=-N; float n=vnoise(vP.xz*4.+3.)*.6+vnoise(vP.xz*9.)*.3,tip=vK.x;
  vec3 alb=mix(vec3(.020,.034,.008),mix(vec3(.120,.180,.028),vec3(.245,.245,.050),smoothstep(.35,.7,n+.3*(vK.y-.5))),tip*tip); if(uBank>.5) alb=vec3(.022,.036,.009)*(.6+.9*vnoise(vP.xz*160.));
  float nl=dot(N,uSun); vec3 c=alb*(uSunCol*vK.z*(max(nl*.6+.4,0.)+.55*max(-nl,0.)*tip)+env(normalize(N+vec3(0.,1.2,0.)),5.5)*(.35+.75*tip)); o=vec4(c*s.a+s.rgb,1.); }`;

export const LEAF = /* glsl */ `
in vec3 vP; in vec3 vN; in vec2 vK; out vec4 o;
void main(){ vec3 eye=cameraPosition-vP; float far=length(eye); HIDDEN(far) vec3 V=eye/far,N=normalize(vN); float back=dot(N,V)<0.?1.:0.; if(back>.5) N=-N; vec3 dye=mix(mix(vec3(.50,.030,.012),vec3(.62,.13,.018),smoothstep(.3,.8,vK.y)),vec3(.70,.34,.04),smoothstep(.82,.95,vK.y)); dye*=1.-.35*smoothstep(.5,0.,vK.x);
  float go=leaves(vP)*sunShadow(vP,vec3(0.,1.,0.)),nl=dot(N,uSun); vec3 c=dye*(uSunCol*go*(max(nl,0.)+.7*max(-nl,0.))+irr(N)); vec3 H=normalize(uSun+V); c+=uSunCol*go*max(nl,0.)*ggx(max(dot(N,H),0.),.42)*.03; o=vec4(c*s.a+s.rgb,1.); }`;

export const WOOD = /* glsl */ `
in vec3 vP; in vec3 vN; in vec3 vO; in float vTag; out vec4 o;
void main(){ vec3 eye=cameraPosition-vP; float far=length(eye); HIDDEN(far) vec3 V=eye/far,N=normalize(vN); vec3 q=vTag<1.5?vO.zxy:vTag<4.5?vO.yxz:normalize(vec3(.842,.539,0.))*0.+vec3(dot(vO,vec3(.842,.539,0.)),dot(vO,vec3(-.539,.842,0.)),vO.z);
  float g=fbm(vec3(q.x*3.,q.yz*62.)+vTag*7.),l=vnoise(vec3(q.x*9.,q.yz*230.)+vTag); vec3 alb=mix(vec3(.20,.115,.056),vec3(.52,.360,.205),smoothstep(.25,.75,g)); alb=mix(alb,vec3(.40,.35,.285),.32)*(.72+.42*l); if(vTag>8.5) alb=vec3(.045,.035,.028)*(.6+.8*step(.5,fract(q.x*190.)));
  if(vTag>1.5&&vTag<4.5) alb*=mix(.62,1.,smoothstep(-.02,.05,vO.y));
  float go=leaves(vP)*sunShadow(vP,N),nl=dot(N,uSun); vec3 c=alb*(uSunCol*go*max(nl,0.)+irr(N)); vec3 H=normalize(uSun+V); c+=uSunCol*go*max(nl,0.)*ggx(max(dot(N,H),0.),.36)*.018; o=vec4(c*s.a+s.rgb,1.); }`;

/** A clay wall under a tiled coping, and the trees behind it. None of it is ever in focus. */
export const WALL = /* glsl */ `${BEYOND}
in vec3 vP; in vec3 vN; in vec3 vO; out vec4 o; uniform float uPart;
void main(){ vec3 eye=cameraPosition-vP; float far=length(eye); vec3 c=vec3(0.); vec3 N=normalize(vN); float gone=smoothstep(.25,.75,uDawn); HIDDEN(far)
  // On the way up it fades into exactly what stands behind it, so that it can go without a trace
  if(gone>=1.){ o=vec4(beyond(normalize(-eye))*s.a+s.rgb,1.); return; }
  if(uPart>1.5){ vec2 p=vP.xy; float sway=.05*sin(uTime*.7+p.x*1.3)+.03*sin(uTime*1.9+p.y*3.); p.x+=sway*smoothstep(.5,3.,p.y); float a=fbm(p*1.05+3.),b=fbm(p*3.1+7.),d=vnoise(p*9.); float turn=smoothstep(.38,.66,fbm(p*vec2(.42,.6)+21.)+.16*(b-.5)); vec3 dark=mix(vec3(.010,.019,.006),vec3(.034,.011,.005),turn),lit=turn<.5?mix(vec3(.17,.27,.045),vec3(.46,.33,.045),turn*2.):mix(vec3(.46,.33,.045),vec3(.55,.095,.020),turn*2.-1.);
    float to=max(-uSun.z,0.)*.8+.5; c=mix(dark,lit*to,smoothstep(.36,.76,a*.46+b*.32+d*.22));
    // Single leaves with the sun in them, thrown out of focus: a few that dazzle, and a great many that only glow
    for(int k=0;k<4;k++){ float n=float(k); vec2 g=p*(k==0?5.3:k==1?8.9:k==2?3.1:4.3)+n*3.7; vec3 h=hash32(floor(g)+n*17.); float r=(k<2?.16:.30)+.12*h.x,l=length(fract(g)-.5-(.5-r)*(h.xy*2.-1.)*.9),on=smoothstep(r,r*.72,l)*(.72+.28*smoothstep(r*.4,r*.9,l)); vec3 glow=mix(lit*2.1,vec3(.46,.42,.24),.25*h.y);
      c+=on*smoothstep(.36,.60,a)*to*(k<2?pow(h.z,14.)*(lit*.8+vec3(.26,.24,.12))*13.:pow(h.z,3.5)*glow*.62); } c+=vec3(1.7,1.9,2.)*smoothstep(.66,.74,b*.6+a*.4+.05*(p.y-2.))*1.3; }
  else { vec3 alb; if(uPart>.5){ float r=abs(fract(vP.x*4.6)-.5)*2.; N=normalize(N+vec3((fract(vP.x*4.6)-.5)*-1.8,0.,0.)); alb=vec3(.092,.084,.076)*(.6+.6*vnoise(vP.xz*vec2(9.,30.))); alb*=.45+.55*smoothstep(0.,.35,r); }
    else { float n=fbm(vP.xy*vec2(1.6,1.6)+2.),m=fbm(vP.xy*vec2(6.,1.1)+9.); alb=mix(vec3(.37,.255,.150),vec3(.52,.395,.255),n); alb*=mix(.55,1.,smoothstep(-.05,.34,vP.y+.24*(m-.5))); alb*=mix(1.,.62,smoothstep(.5,.75,m)*smoothstep(.2,.9,vP.y)); alb=mix(alb,vec3(.09,.075,.06),smoothstep(.07,.05,vP.y)); }
    float go=leaves(vP)*sunShadow(vP,N); c=alb*(uSunCol*go*max(dot(N,uSun),0.)+irr(N)*(.55+.45*smoothstep(0.,.5,vP.y))); }
  // Into the sky first, then the far ranges come out in it: they are dear to work out, and hardly seen through a wall
  if(gone>0.){ vec3 d=normalize(-eye); float r=smoothstep(.5,1.,gone); c=mix(c,r>0.?mix(dawn(d),beyond(d),r):dawn(d),gone); } o=vec4(c*s.a+s.rgb,1.); }`;

export const CRANE = /* glsl */ `
in vec3 vP; in vec3 vN; in vec3 vK; out vec4 o; uniform float uShow;
void main(){ if(hash12(gl_FragCoord.xy)>uShow) discard; vec3 V=normalize(cameraPosition-vP),N=normalize(vN); if(dot(N,V)<0.) N=-N; float thin=smoothstep(.05,.3,abs(vK.x)); vec3 alb=mix(vec3(.90,.89,.88),vec3(.030,.030,.036),clamp(vK.y,0.,1.)); alb=mix(alb,vec3(.62,.022,.018),smoothstep(1.2,1.8,vK.y));
  float nl=dot(N,uSun),sh=sunShadow(vP,N); vec3 c=alb*(uSunCol*sh*max(nl,0.)+irr(N)*1.15+uSunCol*sh*max(-nl,0.)*.5*thin*vec3(1.,.82,.62)); c+=pow(1.-clamp(dot(N,V),0.,1.),3.)*max(dot(-V,uSun),0.)*uSunCol*.5*(1.-.8*clamp(vK.y,0.,1.)); o=vec4(c,1.); }`;

/** Crushed granite: chips of two sizes, lying on each other. Tilt, height and shade in one texture, colour in the other. */
export function grit(renderer: THREE.WebGLRenderer, bag: Bag) {
  const N = 1024;
  const raw = new THREE.WebGLRenderTarget(N, N, { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
  const keep = () => {
    const t = bag.add(new THREE.WebGLRenderTarget(N, N, { depthBuffer: false, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter, wrapS: THREE.RepeatWrapping, wrapT: THREE.RepeatWrapping }));
    // The bed is seen nearly edge on: anything less and the far rows smear into one grey.
    t.texture.anisotropy = Math.min(16, renderer.capabilities.getMaxAnisotropy());
    return t;
  };
  const run = (body: string, uniforms: Uniforms, to: THREE.WebGLRenderTarget) => {
    const p = new Pass(`precision highp float; precision highp sampler2D; in vec2 vUv; out vec4 o; ${NOISE}${body}`, uniforms);
    p.render(renderer, to);
    p.dispose();
  };
  run(/* glsl */ `
    vec3 best=vec3(-1.,0.,0.);
    void lay(vec2 uv,float n,float seed,float keep_,float size,float lift){ vec2 q=uv*n,c=floor(q); for(int y=-2;y<=2;y++) for(int x=-2;x<=2;x++){ vec2 g=c+vec2(x,y),id=mod(g,n); vec3 r=hash32(id+seed),s=hash32(id*1.31+seed+77.),u=hash32(id*1.7+seed+191.); if(u.x>keep_) continue;
        vec2 d=q-(g+.12+.76*r.xy); float a=r.z*6.2831853,ca=cos(a),sa=sin(a); d=mat2(ca,sa,-sa,ca)*d/(size*mix(vec2(.50,.38),vec2(.82,.62),s.x)); float k=dot(d,d); if(k>1.) continue;
        // Broken faces, with the corners knocked off
        float h=sqrt(1.-k)*1.05; for(int j=0;j<3;j++){ float b=(float(j)+s[j]*.8)*2.0944; h=min(h,.70+.18*u.y-dot(d,vec2(cos(b),sin(b)))*(.35+.5*fract(s.y*float(j+3)*7.))); } h=h*size*.62+lift+.42*u.z*size; if(h>best.x) best=vec3(h,s.z,u.y); } }
    void main(){ lay(vUv,72.,3.,1.,1.,0.); lay(vUv,46.,41.,.55,1.,.10); lay(vUv,27.,97.,.16,1.,.16); o=vec4(best,1.); }`, {}, raw);
  const shape = keep();
  run(/* glsl */ `uniform sampler2D uR; float h(ivec2 i){ return texelFetch(uR,(i+${N})%${N},0).r; }
    void main(){ ivec2 i=ivec2(gl_FragCoord.xy); float c=h(i); vec2 g=vec2(h(i-ivec2(1,0))-h(i+ivec2(1,0)),h(i-ivec2(0,1))-h(i+ivec2(0,1))); g*=3.4; g/=max(1.,length(g)); float m=0.; for(int k=0;k<12;k++){ float a=float(k)*2.3999632; float r=3.+float(k)*1.1; m+=max(h(i+ivec2(vec2(cos(a),sin(a))*r))-c,0.); }
      o=vec4(g*.5+.5,clamp(c*.62,0.,1.),clamp(1.-m/12.*2.6,0.,1.)); }`, { uR: { value: raw.texture } }, shape);
  const tint = keep();
  run(/* glsl */ `uniform sampler2D uR; void main(){ vec4 c=texelFetch(uR,ivec2(gl_FragCoord.xy),0); float t=c.g,v=c.b; vec3 a=vec3(.60,.565,.505); if(t<.075) a=vec3(.050,.048,.050); else if(t<.20) a=vec3(.27,.255,.24); else if(t<.36) a=vec3(.50,.415,.315); else if(t<.62) a=vec3(.70,.672,.62); else if(t>.94) a=vec3(.80,.79,.765);
      a*=.84+.30*v; a*=.90+.20*vnoise(vUv*340.); o=vec4(sqrt(clamp(a,0.,1.)),fract(t*17.3+v*3.1)); }`, { uR: { value: raw.texture } }, tint);
  raw.dispose();
  return { shape: shape.texture, tint: tint.texture };
}

/** The light that gets through the leaves: a few hundred small round suns, swaying. */
export class Canopy {
  private readonly target: THREE.WebGLRenderTarget;
  private readonly scene: THREE.Scene;
  private readonly camera = new THREE.Camera();
  private readonly tone: Pass;
  private readonly out: THREE.WebGLRenderTarget;
  private readonly u: Uniforms;

  constructor(bag: Bag, sun: THREE.IUniform) {
    this.scene = bag.wing();
    // Mirrored, so that the shade goes on past the edge of the map instead of trailing off in streaks
    const make = (n: number, type: THREE.TextureDataType) => bag.add(new THREE.WebGLRenderTarget(n, n, { type, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, wrapS: THREE.MirroredRepeatWrapping, wrapT: THREE.MirroredRepeatWrapping }));
    this.target = make(768, THREE.HalfFloatType);
    this.out = make(768, THREE.HalfFloatType);
    const count = 2600;
    const rand = rng(4242);
    const at = new Float32Array(count * 4);
    for (let i = 0; i < count * 4; i++) at[i] = rand();
    const g = bag.add(new THREE.InstancedBufferGeometry());
    g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
    g.setAttribute('at', new THREE.InstancedBufferAttribute(at, 4));
    g.instanceCount = count;
    this.u = { uSun: sun, uCover: { value: 0.5 }, uWind: { value: 0.3 }, uTime: { value: 0 } };
    const m = bag.add(
      new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        uniforms: this.u,
        depthTest: false,
        depthWrite: false,
        transparent: true,
        blending: THREE.AdditiveBlending,
        vertexShader: /* glsl */ `precision highp float; in vec4 at; out vec2 vQ; out float vA; uniform vec3 uSun; uniform float uCover,uWind,uTime; ${NOISE}
          void main(){ vec2 c=at.xy*2.-1.; float bough=vnoise(c*2.1+7.); float w=uWind; vec2 sway=vec2(sin(uTime*(.7+at.z)+at.w*40.),cos(uTime*(.9+at.w*.8)+at.z*31.))*.0045*(.2+w*1.7); sway+=vec2(sin(uTime*.55+bough*9.),.5*sin(uTime*.8+bough*7.))*.014*w;
            // Gaps come in clumps, because leaves do
            float open=vnoise(c*1.7+5.2)*.64+vnoise(c*5.3+11.)*.36,show=smoothstep(.0,.16,open+.20*at.w-mix(.08,.92,uCover)+.02*sin(uTime*(1.+at.z*2.))*w); vA=show*(.45+.55*at.z);
            vec2 s=normalize(uSun.xz),p=position.xy*mix(.011,.036,at.z*at.z); vec2 q=s*(p.x/max(uSun.y,.25))+vec2(-s.y,s.x)*p.y; vQ=position.xy; gl_Position=vec4(c+sway+q,0.,show<=0.?2.:1.); }`,
        fragmentShader: /* glsl */ `precision highp float; in vec2 vQ; in float vA; out vec4 o; void main(){ float r=length(vQ); o=vec4(smoothstep(1.,.45,r)*vA); }`,
      }),
    );
    const mesh = new THREE.Mesh(g, m);
    mesh.frustumCulled = false;
    this.scene.add(mesh);
    this.tone = bag.add(new Pass('precision highp float; precision highp sampler2D; in vec2 vUv; out vec4 o; uniform sampler2D uT; uniform float uCover; void main(){ float x=texture(uT,vUv).r; float l=1.-exp(-x*1.05); vec2 e=abs(vUv-.5)*2.; o=vec4(mix(l,1.,max(smoothstep(.12,0.,uCover),0.))+.012); }', { uT: { value: this.target.texture }, uCover: this.u.uCover }));
  }

  get texture() {
    return this.out.texture;
  }

  render(renderer: THREE.WebGLRenderer, time: number, cover: number, wind: number) {
    this.u.uTime.value = time;
    this.u.uCover.value = cover;
    this.u.uWind.value = wind;
    renderer.setRenderTarget(this.target);
    renderer.setClearColor(0, 0);
    renderer.clear();
    renderer.render(this.scene, this.camera);
    this.tone.render(renderer, this.out);
    renderer.setRenderTarget(null);
  }
}
