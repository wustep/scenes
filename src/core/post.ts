import * as THREE from 'three';
import { Pass } from './gpu';

/** How the virtual camera and film respond. Each demo owns one. */
export interface Look {
  exposure: number;
  /** Focus distance in world units. */
  focus: number;
  /** Circle-of-confusion strength. 0 turns depth of field off. */
  aperture: number;
  /** Largest blur radius as a fraction of image height. */
  maxBlur: number;
  bloom: number;
  ao: number;
  aoRadius: number;
  vignette: number;
  grain: number;
  contrast: number;
  saturation: number;
  /** Multiplied into the shadows and highlights after tone mapping. */
  shadowTint: THREE.Color;
  highTint: THREE.Color;
}

export const defaultLook = (over: Partial<Look> = {}): Look => ({
  exposure: 1,
  focus: 5,
  aperture: 0.02,
  maxBlur: 0.02,
  bloom: 0.06,
  ao: 1,
  aoRadius: 0.4,
  vignette: 0.35,
  grain: 0.03,
  contrast: 1.08,
  saturation: 1.1,
  shadowTint: new THREE.Color(1, 1, 1),
  highTint: new THREE.Color(1, 1, 1),
  ...over,
});

const HEAD = /* glsl */ `
precision highp float; precision highp sampler2D;
in vec2 vUv; out vec4 o;
uniform vec2 uPx;
float ign(vec2 p){ return fract(52.9829189*fract(dot(p,vec2(.06711056,.00583715)))); }
`;

const LINZ = /* glsl */ `
uniform sampler2D tDepth; uniform vec2 uNF;
float linz(vec2 uv){ float d=texture(tDepth,uv).r; return uNF.x*uNF.y/(uNF.y-d*(uNF.y-uNF.x)); }
`;

const AO = /* glsl */ `
${HEAD}${LINZ}
uniform vec2 uTan; uniform float uRadius,uShift;
// Whole texels only. A half-size pixel is centred on a corner of the depth map, and rounding there turns flat ground into bands of false shade.
vec3 at(ivec2 i){ ivec2 s=textureSize(tDepth,0); float z=uNF.x*uNF.y/(uNF.y-texelFetch(tDepth,i,0).r*(uNF.y-uNF.x)); return vec3(((vec2(i)+.5)/vec2(s)*2.-1.+vec2(0.,uShift))*uTan*z,-z); }
void main(){
  ivec2 c=ivec2(gl_FragCoord.xy)*2,size=textureSize(tDepth,0); vec3 p=at(c); float z=-p.z;
  if(z>uNF.y*.9){ o=vec4(1.); return; }
  // The slope toward whichever neighbour is closer in depth. At the edge of the frame there is only one.
  bvec2 lo=lessThan(c,ivec2(2)),hi=greaterThanEqual(c+2,size);
  vec3 r=hi.x?p:at(c+ivec2(2,0)), l=lo.x?p:at(c-ivec2(2,0)), t=hi.y?p:at(c+ivec2(0,2)), b=lo.y?p:at(c-ivec2(0,2));
  vec3 dx=lo.x||(!hi.x&&abs(r.z-p.z)<abs(p.z-l.z))?r-p:p-l, dy=lo.y||(!hi.y&&abs(t.z-p.z)<abs(p.z-b.z))?t-p:p-b;
  vec3 n=normalize(cross(dx,dy)); vec3 v=normalize(-p);
  float rs=min(uRadius/(z*uTan.y*2.),.25)*float(size.y);
  float rot=ign(gl_FragCoord.xy), jit=fract(rot*7.31+.37);
  float vis=0.;
  const int S=3; const int K=6;
  for(int s=0;s<S;s++){
    float a=(float(s)+rot)*3.14159265/float(S);
    vec2 dir=vec2(cos(a),sin(a));
    vec3 dv=vec3(dir,0.); vec3 od=dv-dot(dv,v)*v; vec3 ax=normalize(cross(dv,v));
    vec3 pn=n-ax*dot(n,ax); float pl=length(pn);
    float gn=sign(dot(od,pn))*acos(clamp(dot(pn,v)/max(pl,1e-4),-1.,1.));
    for(int side=0;side<2;side++){
      float sg=side==0?-1.:1.;
      float h=cos(gn+sg*1.5707963);
      for(int k=0;k<K;k++){
        float f=(float(k)+jit)/float(K);
        ivec2 i=c+ivec2(round(sg*dir*(1.5+rs*f*f))); if(any(lessThan(i,ivec2(0)))||any(greaterThanEqual(i,size))) break;
        vec3 q=at(i)-p; float len=length(q);
        h=max(h,mix(-1.,dot(q,v)/len,clamp(1.5-1.5*len/uRadius,0.,1.)));
      }
      float hz=sg*acos(clamp(h,-1.,1.));
      hz=gn+clamp(hz-gn,-1.5707963,1.5707963);
      vis+=pl*.25*(cos(gn)+2.*hz*sin(gn)-cos(2.*hz-gn));
    }
  }
  o=vec4(clamp(vis/float(S),0.,1.),z,0.,1.);
}`;

const AOBLUR = /* glsl */ `
${HEAD}
uniform sampler2D tAo; uniform vec2 uDir;
void main(){
  vec2 c=texture(tAo,vUv).rg; float s=c.r,w=1.;
  for(int i=-4;i<=4;i++){ if(i==0) continue;
    vec2 q=texture(tAo,vUv+uDir*float(i)).rg;
    float k=exp(-float(i*i)*.09)*exp(-abs(q.g-c.g)*60./c.g); s+=q.r*k; w+=k; }
  o=vec4(s/w,c.g,0.,1.);
}`;

const COC = /* glsl */ `
uniform float uFocus,uAperture,uMaxC;
float coc(float z){ return clamp(uAperture*(z-uFocus)/z,-uMaxC,uMaxC); }
`;

// One broken pixel is enough for the bloom to black out half the frame. Compilers may
// assume that NaN never happens and drop an ordinary check, so this looks at the bits.
const SANE = /* glsl */ `
vec3 sane(vec3 c){ return any(equal(floatBitsToUint(c)&uvec3(0x7f800000u),uvec3(0x7f800000u)))?vec3(0.):c; }
`;

const PREP = /* glsl */ `
${HEAD}${LINZ}${COC}${SANE}
uniform sampler2D tColor,tAo; uniform float uAo;
void main(){
  vec3 s=vec3(0.); float w=0.,cm=1.;
  for(int i=0;i<4;i++){
    vec2 q=vUv+(vec2(i&1,i>>1)-.5)*uPx;
    vec3 c=min(sane(texture(tColor,q).rgb),vec3(60.));
    float a=mix(1.,texture(tAo,q).r,uAo);
    float cc=coc(linz(q)); float k=1./(1.+max(c.r,max(c.g,c.b))*.25);
    s+=c*a*k; w+=k; cm=min(cm,cc);
  }
  o=vec4(s/w,cm);
}`;

// The widest blur in front of the subject, for each tile of the frame. A tile is no smaller than the widest blur there is.
// Done in two goes: so small a target is the work of a single GPU core, and the others would stand and wait for it.
const TILE = /* glsl */ `
${HEAD}
uniform sampler2D tSrc; uniform vec4 uWhich;
void main(){
  vec2 size=vec2(textureSize(tSrc,0)); ivec2 a=ivec2(floor((vUv-uPx*.5)*size)),b=min(ivec2(ceil((vUv+uPx*.5)*size)),ivec2(size)); float m=0.;
  for(int y=a.y;y<b.y;y++) for(int x=a.x;x<b.x;x++) m=max(m,dot(texelFetch(tSrc,ivec2(x,y),0),uWhich));
  o=vec4(m,0.,0.,1.);
}`;

// Two tiles each way, so that fading from one to the next never cuts anything short.
const SPREAD = /* glsl */ `
${HEAD}
uniform sampler2D tTile;
void main(){
  ivec2 c=ivec2(gl_FragCoord.xy),top=textureSize(tTile,0)-1; float m=0.;
  for(int y=-2;y<=2;y++) for(int x=-2;x<=2;x++) m=max(m,texelFetch(tTile,clamp(c+ivec2(x,y),ivec2(0),top),0).r);
  o=vec4(m,0.,0.,1.);
}`;

// Golden-angle gather, no wider than anything here can reach. Radii are in units of image height.
// Alpha is how much of the pixel is covered by something blurred in front of it, which is how such a thing gets past its own outline.
const DOF = /* glsl */ `
${HEAD}
uniform sampler2D tHalf,tReach; uniform float uAspect,uMaxC;
const mat2 SPIN=mat2(-.73736888,.67549029,-.67549029,-.73736888); // the golden angle
void main(){
  vec4 c=texture(tHalf,vUv); float px=uPx.y,cs=abs(c.a),soft=px*1.6,R=min(max(texture(tReach,vUv).r,cs*2.),uMaxC);
  if(R<px*.3){ o=vec4(c.rgb,0.); return; }
  R+=soft*.5; int n=clamp(int(R*R/(px*px)*3.),12,96);
  vec3 col=c.rgb,front=vec3(0.); float tot=1.,cover=0.,ring=R*R/float(n),r2=ring*.5,ramp=.5/soft,lim=min(c.a-px*.5,0.); vec2 d=vec2(1.,0.),wide=vec2(1./uAspect,1.);
  for(int i=0;i<n;i++){
    float r=sqrt(r2); vec4 s=texture(tHalf,vUv+d*wide*r); float ss=abs(s.a); r2+=ring; d=SPIN*d;
    if(s.a<lim){ float k=clamp((ss-r)*ramp+.5,0.,1.)*clamp(ss/px-.25,0.,1.)*R*R/(ss*ss+soft*soft*.3); front+=s.rgb*k; cover+=k; }
    else { if(s.a>c.a) ss=c.a<0.?max(ss,cs):min(ss,cs*2.); tot+=1.; col+=(s.rgb-col)*clamp((ss-r)*ramp+.5,0.,1.)/tot; } // what is behind shows through a blurred edge
  }
  float near=clamp(cover/float(n),0.,1.),back=smoothstep(.3,1.2,cs/px)*(1.-near);
  o=vec4(near+back>1e-3?(col*back+front/max(cover,1e-4)*near)/(near+back):c.rgb,near);
}`;

// Smooths over the gaps between gather samples, scaled to the local blur.
const FILL = /* glsl */ `
${HEAD}
uniform sampler2D tDof,tHalf,tReach; uniform float uAspect;
void main(){
  vec4 c=texture(tDof,vUv); float r=max(abs(texture(tHalf,vUv).a),min(c.a*2.,1.)*texture(tReach,vUv).r)*.17; vec4 s=c; float w=1.;
  for(int i=0;i<12;i++){ float q=i<4?.55:1.05; float a=i<4?float(i)*1.5707963+.4:float(i)*.7853982;
    vec4 t=texture(tDof,vUv+vec2(cos(a)/uAspect,sin(a))*r*q); float k=i<4?.9:.6; s+=t*k; w+=k; }
  o=s/w;
}`;

const MERGE = /* glsl */ `
${HEAD}${LINZ}${COC}${SANE}
uniform sampler2D tColor,tAo,tDof,tReach,tOver; uniform float uAo,uOver;
void main(){
  vec3 c=sane(texture(tColor,vUv).rgb)*mix(1.,texture(tAo,vUv).r,uAo); float z=linz(vUv);
  if(uAperture>0.&&(abs(coc(z))>uPx.y*.6||texture(tReach,vUv).r>0.)){
    vec4 d=vec4(0.);
    for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++) d+=texture(tDof,vUv+vec2(x,y)*uPx*2.)*float((2-abs(x))*(2-abs(y)))/16.;
    // An edge pixel holds a little of two things and the depth of either. It goes with a blurred thing in front, and halfway with a sharp one, or outlines come out dotted.
    float e=z; for(int i=0;i<4;i++) e=min(e,linz(vUv+(i<2?vec2(float(i*2-1),0.):vec2(0.,float(i*2-5)))*uPx));
    vec3 k=smoothstep(.6,2.4,vec3(coc(z),coc(e),-coc(e))/uPx.y);
    c=mix(d.rgb,c,(1.-max(k.z,(k.x+k.y)*.5))*(1.-d.a));
  }
  if(uOver>.5){ vec4 v=texture(tOver,vUv); c=c*(1.-v.a)+sane(v.rgb); }
  o=vec4(max(c,vec3(0.)),1.);
}`;

const DOWN = /* glsl */ `
${HEAD}
uniform sampler2D tSrc; uniform float uFirst;
vec3 T(vec2 k){ vec3 c=texture(tSrc,vUv+k*uPx).rgb; return uFirst>.5?c/(1.+max(c.r,max(c.g,c.b))*.03):c; }
void main(){
  vec3 a=T(vec2(-2,2)),b=T(vec2(0,2)),c=T(vec2(2,2)),d=T(vec2(-2,0)),e=T(vec2(0)),f=T(vec2(2,0)),g=T(vec2(-2,-2)),h=T(vec2(0,-2)),i=T(vec2(2,-2));
  vec3 j=T(vec2(-1,1)),k=T(vec2(1,1)),l=T(vec2(-1,-1)),m=T(vec2(1,-1));
  o=vec4(e*.125+(a+c+g+i)*.03125+(b+d+f+h)*.0625+(j+k+l+m)*.125,1.);
}`;

// Cubic B-spline in four taps. A tent is only piecewise linear, and the widest mips then show their texel rows as bands.
const UP = /* glsl */ `
${HEAD}
uniform sampler2D tSrc,tHi; uniform float uMix;
vec4 weights(float t){ vec4 n=vec4(1.,2.,3.,4.)-t,s=n*n*n; vec3 w=vec3(s.x,s.y-4.*s.x,s.z-4.*s.y+6.*s.x); return vec4(w,6.-w.x-w.y-w.z)/6.; }
void main(){
  vec2 p=vUv/uPx-.5,f=fract(p); p-=f;
  vec4 x=weights(f.x),y=weights(f.y),s=vec4(x.xz+x.yw,y.xz+y.yw);
  vec4 q=(p.xxyy+vec4(-.5,1.5,-.5,1.5)+vec4(x.yw,y.yw)/s)*uPx.xxyy;
  vec3 low=mix(mix(texture(tSrc,q.yw).rgb,texture(tSrc,q.xw).rgb,s.x),mix(texture(tSrc,q.yz).rgb,texture(tSrc,q.xz).rgb,s.x),s.z);
  o=vec4(mix(texture(tHi,vUv).rgb,low,uMix),1.);
}`;

const FINAL = /* glsl */ `
${HEAD}
uniform sampler2D tSrc,tBloom;
uniform float uExposure,uBloom,uVignette,uGrain,uContrast,uSat,uAspect,uTime,uFade;
uniform vec3 uShadow,uHigh;
// AgX, after Troy Sobotka, with Benjamin Wrensch's polynomial fit.
vec3 agxCurve(vec3 x){ vec3 x2=x*x,x4=x2*x2; return 15.5*x4*x2-40.14*x4*x+31.96*x4-6.868*x2*x+.4298*x2+.1191*x-.00232; }
vec3 agx(vec3 v){
  const mat3 I=mat3(.842479062253094,.0423282422610123,.0423756549057051,.0784335999999992,.878468636469772,.0784336,.0792237451477643,.0791661274605434,.879142973793104);
  v=I*v; v=clamp(log2(max(v,1e-10)),-12.47393,4.026069); v=(v+12.47393)/16.5; return agxCurve(v);
}
vec3 agxEotf(vec3 v){
  const mat3 O=mat3(1.19687900512017,-.0528968517574562,-.0529716355144438,-.0980208811401368,1.15190312990417,-.0980434501171241,-.0990297440797205,-.0989611768448433,1.15107367264116);
  v=O*v; return pow(max(v,0.),vec3(2.2));
}
vec3 toSrgb(vec3 c){ return mix(1.055*pow(c,vec3(1./2.4))-.055,c*12.92,lessThanEqual(c,vec3(.0031308))); }
float h12(vec2 p){ vec3 p3=fract(vec3(p.xyx)*.1031); p3+=dot(p3,p3.yzx+33.33); return fract((p3.x+p3.y)*p3.z); }
void main(){
  vec2 q=vUv-.5; float r2=dot(q*vec2(uAspect,1.),q*vec2(uAspect,1.));
  vec2 ca=q*r2*.0035;
  vec3 c=vec3(texture(tSrc,vUv+ca).r,texture(tSrc,vUv).g,texture(tSrc,vUv-ca).b);
  c=mix(c,texture(tBloom,vUv).rgb,uBloom);
  c*=uExposure*mix(1.,1./sq2(1.+r2*1.3),uVignette);
  c=agx(c);
  float l=dot(c,vec3(.2126,.7152,.0722));
  c=pow(max(c,0.),vec3(uContrast)); l=pow(max(l,0.),uContrast);
  c=l+(c-l)*uSat;
  c*=mix(uShadow,uHigh,smoothstep(.1,.8,l));
  c=agxEotf(c);
  c=toSrgb(clamp(c,0.,1.));
  float g=h12(gl_FragCoord.xy+fract(uTime)*417.)+h12(gl_FragCoord.xy*1.3+fract(uTime*1.7)*231.)-1.;
  c+=g*uGrain*(.35+.65*(1.-l));
  o=vec4(c*uFade,1.);
}`.replace('void main(){', 'float sq2(float x){return x*x;}\nvoid main(){');

/** Rows of tiles down the frame. No scene may blur further than one of them. */
const TILES = 32;

export class Post {
  private hdr!: THREE.WebGLRenderTarget;
  private over!: THREE.WebGLRenderTarget;
  private ao!: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget];
  private half!: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget, THREE.WebGLRenderTarget];
  private tiles!: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget, THREE.WebGLRenderTarget];
  private merged!: THREE.WebGLRenderTarget;
  private chain: THREE.WebGLRenderTarget[] = [];
  private ups: THREE.WebGLRenderTarget[] = [];
  private w = 0;
  private h = 0;

  private passes = {
    ao: new Pass(AO, u('uPx', 'tDepth', 'uNF', 'uTan', 'uRadius', 'uShift')),
    aoBlur: new Pass(AOBLUR, u('uPx', 'tAo', 'uDir')),
    prep: new Pass(PREP, u('uPx', 'tDepth', 'uNF', 'tColor', 'tAo', 'uAo', 'uFocus', 'uAperture', 'uMaxC')),
    tile: new Pass(TILE, u('uPx', 'tSrc', 'uWhich')),
    spread: new Pass(SPREAD, u('uPx', 'tTile')),
    dof: new Pass(DOF, u('uPx', 'tHalf', 'tReach', 'uAspect', 'uMaxC')),
    fill: new Pass(FILL, u('uPx', 'tDof', 'tHalf', 'tReach', 'uAspect')),
    merge: new Pass(MERGE, u('uPx', 'tDepth', 'uNF', 'tColor', 'tAo', 'tDof', 'tReach', 'tOver', 'uAo', 'uOver', 'uFocus', 'uAperture', 'uMaxC')),
    down: new Pass(DOWN, u('uPx', 'tSrc', 'uFirst')),
    up: new Pass(UP, u('uPx', 'tSrc', 'tHi', 'uMix')),
    final: new Pass(
      FINAL,
      u('uPx', 'tSrc', 'tBloom', 'uExposure', 'uBloom', 'uVignette', 'uGrain', 'uContrast', 'uSat', 'uAspect', 'uTime', 'uFade', 'uShadow', 'uHigh'),
    ),
  };

  constructor(private renderer: THREE.WebGLRenderer) {}

  resize(w: number, h: number) {
    if (w === this.w && h === this.h) return;
    this.free();
    this.w = w;
    this.h = h;
    const rt = (a: number, b: number, o: THREE.RenderTargetOptions = {}) =>
      new THREE.WebGLRenderTarget(Math.max(1, a), Math.max(1, b), {
        type: THREE.HalfFloatType,
        depthBuffer: false,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        ...o,
      });
    const depth = new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
    depth.minFilter = depth.magFilter = THREE.NearestFilter;
    this.hdr = rt(w, h, { samples: 4, depthBuffer: true, depthTexture: depth });
    this.over = rt(w, h, { samples: 4, depthBuffer: true });
    const hw = Math.ceil(w / 2);
    const hh = Math.ceil(h / 2);
    this.ao = [rt(hw, hh), rt(hw, hh)];
    this.half = [rt(hw, hh), rt(hw, hh), rt(hw, hh)];
    const across = Math.max(1, Math.floor((TILES * w) / h));
    this.tiles = [rt(Math.ceil(hw / 4), Math.ceil(hh / 4)), rt(across, TILES), rt(across, TILES)];
    this.merged = rt(w, h);
    let a = hw;
    let b = hh;
    for (let i = 0; i < 7 && Math.min(a, b) > 8; i++) {
      this.chain.push(rt(a, b));
      this.ups.push(rt(a, b));
      a = Math.ceil(a / 2);
      b = Math.ceil(b / 2);
    }
  }

  render(scene: THREE.Scene, camera: THREE.PerspectiveCamera, look: Look, time: number, fade: number, overlay?: THREE.Scene) {
    const r = this.renderer;
    const p = this.passes;
    const { w, h } = this;
    const depth = this.hdr.depthTexture;
    const nf = new THREE.Vector2(camera.near, camera.far);
    const tan = Math.tan((camera.fov * Math.PI) / 360) / camera.zoom;

    r.setRenderTarget(this.hdr);
    r.clear();
    r.render(scene, camera);

    if (overlay) {
      r.setRenderTarget(this.over);
      r.setClearColor(0x000000, 0);
      r.clear();
      r.render(overlay, camera);
    }

    if (look.ao > 0) {
      set(p.ao, { uPx: [2 / w, 2 / h], tDepth: depth, uNF: nf, uTan: [tan * camera.aspect, tan], uRadius: look.aoRadius, uShift: camera.projectionMatrix.elements[9] });
      p.ao.render(r, this.ao[0]);
      set(p.aoBlur, { uPx: [2 / w, 2 / h], tAo: this.ao[0].texture, uDir: [2 / w, 0] });
      p.aoBlur.render(r, this.ao[1]);
      set(p.aoBlur, { tAo: this.ao[1].texture, uDir: [0, 2 / h] });
      p.aoBlur.render(r, this.ao[0]);
    }

    const common = {
      uPx: [1 / w, 1 / h],
      tDepth: depth,
      uNF: nf,
      tColor: this.hdr.texture,
      tAo: this.ao[0].texture,
      uAo: look.ao,
      uFocus: look.focus,
      uAperture: look.aperture,
      uMaxC: look.maxBlur,
    };
    if (look.aperture > 0) {
      set(p.prep, common);
      p.prep.render(r, this.half[0]);
      const [quarter, near, reach] = this.tiles;
      set(p.tile, { uPx: [1 / quarter.width, 1 / quarter.height], tSrc: this.half[0].texture, uWhich: [0, 0, 0, -1] });
      p.tile.render(r, quarter);
      set(p.tile, { uPx: [1 / near.width, 1 / near.height], tSrc: quarter.texture, uWhich: [1, 0, 0, 0] });
      p.tile.render(r, near);
      set(p.spread, { tTile: near.texture });
      p.spread.render(r, reach);
      set(p.dof, { uPx: [2 / w, 2 / h], tHalf: this.half[0].texture, tReach: reach.texture, uAspect: w / h, uMaxC: look.maxBlur });
      p.dof.render(r, this.half[1]);
      set(p.fill, { tDof: this.half[1].texture, tHalf: this.half[0].texture, tReach: reach.texture, uAspect: w / h });
      p.fill.render(r, this.half[2]);
    }
    set(p.merge, { ...common, tDof: this.half[2].texture, tReach: this.tiles[2].texture, tOver: this.over.texture, uOver: overlay ? 1 : 0 });
    p.merge.render(r, this.merged);

    let src = this.merged;
    this.chain.forEach((t, i) => {
      set(p.down, { uPx: [1 / src.width, 1 / src.height], tSrc: src.texture, uFirst: i === 0 ? 1 : 0 });
      p.down.render(r, t);
      src = t;
    });
    for (let i = this.chain.length - 2; i >= 0; i--) {
      const low = i === this.chain.length - 2 ? this.chain[i + 1] : this.ups[i + 1];
      set(p.up, { uPx: [1 / low.width, 1 / low.height], tSrc: low.texture, tHi: this.chain[i].texture, uMix: 0.72 });
      p.up.render(r, this.ups[i]);
    }

    set(p.final, {
      uPx: [1 / w, 1 / h],
      tSrc: this.merged.texture,
      tBloom: this.ups[0].texture,
      uExposure: look.exposure,
      uBloom: look.bloom,
      uVignette: look.vignette,
      uGrain: look.grain,
      uContrast: look.contrast,
      uSat: look.saturation,
      uAspect: w / h,
      uTime: time,
      uFade: fade,
      uShadow: look.shadowTint,
      uHigh: look.highTint,
    });
    p.final.render(r, null);
  }

  private free() {
    if (!this.w) return;
    this.hdr.depthTexture?.dispose();
    [this.hdr, this.over, ...this.ao, ...this.half, ...this.tiles, this.merged, ...this.chain, ...this.ups].forEach((t) => t.dispose());
    this.chain = [];
    this.ups = [];
  }

  dispose() {
    this.free();
    Object.values(this.passes).forEach((p) => p.dispose());
  }
}

function u(...names: string[]) {
  return Object.fromEntries(names.map((n) => [n, { value: null }])) as Record<string, THREE.IUniform>;
}

function set(pass: Pass, values: Record<string, unknown>) {
  for (const [k, v] of Object.entries(values)) {
    if (!pass.uniforms[k]) continue;
    pass.uniforms[k].value = Array.isArray(v) ? new THREE.Vector2(v[0], v[1]) : v;
  }
}
