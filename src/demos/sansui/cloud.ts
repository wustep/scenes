import * as THREE from 'three';
import { NOISE } from '../../core/glsl';
import { Pass, type Bag, type Uniforms } from '../../core/gpu';

/*
 * The gravel, seen from a great deal further away.
 *
 * The top of the cloud is a height map like the bed was, and whatever pattern was raked
 * stands in it as waves. A second map holds, for every column, how high you must climb to
 * be out of the shadow of everything between it and the sun. With those two in hand the
 * march through the cloud itself needs only a few reads a step.
 */

const SEA = `vec2(15.,12.)`;
const MID = `vec2(0.,-1.2)`;
const W = 1024;
const H = 820;
const WAKES = 18;

const TOP = /* glsl */ `
uniform sampler2D uPuff; uniform vec2 uDrift; uniform float uLevel,uSwell;
float puff(vec2 p){ return texture(uPuff,p).r; }
float lump(vec2 p){ vec2 q=p-uDrift; float a=puff(q*.052+.3),b=puff(q*.137+uDrift*.03+a*.07+.6),c=puff(q*.37-uDrift*.06+b*.06); return uSwell*((a-.5)*.60+(b-.5)*.40+(c-.5)*.17); }
`;

export interface Wake {
  x0: number;
  z0: number;
  x1: number;
  z1: number;
  r: number;
  depth: number;
}

export class Clouds {
  readonly uniforms: Uniforms;
  /** Everything solid, so the march knows where to stop. */
  readonly solids: THREE.Scene;
  readonly wakes: Wake[] = [];
  private readonly field: THREE.WebGLRenderTarget;
  private readonly tops: THREE.WebGLRenderTarget;
  private readonly wake: THREE.WebGLRenderTarget[];
  private readonly deep: THREE.WebGLRenderTarget;
  private readonly cloud: THREE.WebGLRenderTarget;
  private readonly topPass: Pass;
  private readonly fieldPass: Pass;
  private readonly wakePass: Pass;
  private readonly marchPass: Pass;
  private readonly size = new THREE.Vector2();
  private readonly drift = new THREE.Vector2();

  /** `world` is the shader source and uniforms shared with the rest of the scene. */
  constructor(private renderer: THREE.WebGLRenderer, private bag: Bag, world: string, shared: Uniforms) {
    this.solids = bag.wing();
    const map = (w: number, h: number, extra: Partial<THREE.RenderTargetOptions> = {}) =>
      bag.add(new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, ...extra }));
    this.tops = map(W, H);
    this.field = map(W, H);
    this.wake = [map(W, H), map(W, H)];
    this.deep = map(4, 4, { depthBuffer: true, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    this.cloud = map(4, 4, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });

    // Heaped, like cauliflower: distance to scattered points, turned upside down, several sizes deep
    const puff = map(512, 512, { wrapS: THREE.RepeatWrapping, wrapT: THREE.RepeatWrapping, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter });
    const heap = bag.add(new Pass(/* glsl */ `precision highp float; in vec2 vUv; out vec4 o; ${NOISE}
      float cell(vec2 uv,float n){ vec2 p=uv*n,i=floor(p); float d=1.; for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){ vec2 g=i+vec2(x,y); vec2 r=hash22(mod(g,n)+n*1.7); d=min(d,length(p-g-r)); } return 1.-min(d,1.); }
      float wave(vec2 uv,float n){ vec2 p=uv*n,i=floor(p),f=fract(p); f=f*f*(3.-2.*f); return mix(mix(hash12(mod(i,n)+n),hash12(mod(i+vec2(1,0),n)+n),f.x),mix(hash12(mod(i+vec2(0,1),n)+n),hash12(mod(i+1.,n)+n),f.x),f.y); }
      void main(){ vec2 u=vUv+.02*vec2(wave(vUv,7.),wave(vUv+.37,7.)); float h=cell(u,5.)*.46+cell(u,11.)*.26+cell(u,23.)*.15+cell(u,47.)*.08+cell(u,95.)*.05; o=vec4(clamp((h-.30)*1.35+.35*(wave(vUv,4.)-.5),0.,1.)); }`));
    heap.render(renderer, puff);

    const wisp = bag.add(new THREE.WebGL3DRenderTarget(64, 64, 64, { depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter }));
    wisp.texture.wrapS = wisp.texture.wrapT = wisp.texture.wrapR = THREE.RepeatWrapping;
    const curl = new Pass(/* glsl */ `precision highp float; in vec2 vUv; out vec4 o; uniform float uZ; ${NOISE}
      float cell(vec3 u,float n){ vec3 p=u*n,i=floor(p); float d=1.; for(int z=-1;z<=1;z++) for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){ vec3 g=i+vec3(x,y,z); d=min(d,length(p-g-hash33(mod(g,n)+n))); } return 1.-min(d,1.); }
      void main(){ vec3 u=vec3(vUv,uZ); o=vec4(clamp((cell(u,4.)*.55+cell(u,8.)*.28+cell(u,16.)*.17-.2)*1.7,0.,1.)); }`, { uZ: { value: 0 } });
    for (let z = 0; z < 64; z++) {
      curl.uniforms.uZ.value = (z + 0.5) / 64;
      curl.render(renderer, wisp, z);
    }
    curl.dispose();
    renderer.setRenderTarget(null);

    this.uniforms = {
      uCloud: { value: this.cloud.texture },
      uDeep: { value: this.deep.texture },
      uShare: { value: new THREE.Vector2(0.5, 0.5) },
      uVeil: { value: 0 },
    };
    const own: Uniforms = {
      ...shared,
      ...this.uniforms,
      uPuff: { value: puff.texture },
      uDrift: { value: this.drift },
      uLevel: { value: 0.16 },
      uSwell: { value: 1 },
      uTops: { value: this.tops.texture },
      uField: { value: this.field.texture },
      uWake: { value: null },
      uWisp: { value: wisp.texture },
      uEye: { value: new THREE.Vector3() },
      uBack: { value: new THREE.Matrix4() },
      uFrom: { value: Array.from({ length: WAKES }, () => new THREE.Vector4()) },
      uTo: { value: Array.from({ length: WAKES }, () => new THREE.Vector4()) },
      uCount: { value: 0 },
      uShift: { value: new THREE.Vector2() },
      uHeal: { value: 1 },
      uUnder: this.under_,
    };
    const pass = (body: string) => bag.add(new Pass(`${world}${TOP} in vec2 vUv; out vec4 o; vec2 here(){ return (vUv-.5)*${SEA}+${MID}; }\n${body}`, own));

    this.wakePass = pass(/* glsl */ `uniform sampler2D uWake; uniform vec4 uFrom[${WAKES}],uTo[${WAKES}]; uniform int uCount; uniform vec2 uShift; uniform float uHeal;
      void main(){ vec2 p=here(),q=vUv-uShift,e=1./vec2(${W}.,${H}.); float w=(texture(uWake,q).r*6.+texture(uWake,q+vec2(e.x,0.)).r+texture(uWake,q-vec2(e.x,0.)).r+texture(uWake,q+vec2(0.,e.y)).r+texture(uWake,q-vec2(0.,e.y)).r)*.1*uHeal;
        for(int i=0;i<uCount;i++){ vec2 a=uFrom[i].xy,b=uTo[i].xy,d=b-a; float t=clamp(dot(p-a,d)/max(dot(d,d),1e-6),0.,1.),l=length(p-a-d*t)/uFrom[i].z; w=max(w,uFrom[i].w*exp(-l*l)); } o=vec4(w); }`);

    this.topPass = pass(/* glsl */ `uniform sampler2D uWake;
      void main(){ vec2 p=here(),b=p/BED+.5,e=.012/BED; float t=lump(p); vec2 k=smoothstep(vec2(.5),vec2(.40),abs(b-.5)); float r=(texture(uH,b).r*2.+texture(uH,b+vec2(e.x,0.)).r+texture(uH,b-vec2(e.x,0.)).r+texture(uH,b+vec2(0.,e.y)).r+texture(uH,b-vec2(0.,e.y)).r)/6.;
        // It climbs a little against whatever stands in it
        float d=max(shore(p,0.),0.); t+=r*1.35*k.x*k.y*smoothstep(.30,.62,puff(p*.085+.21-uDrift*.02)*.75+.25*puff(p*.31))+.055*exp(-d*7.)*(.4+puff(p*.5-uDrift*.4)); o=vec4(uLevel+t-texture(uWake,vUv).r,d,0.,1.); }`);

    this.fieldPass = pass(/* glsl */ `uniform sampler2D uTops;
      void main(){ vec2 p=here(); vec4 c=texture(uTops,vUv); float fall=uSun.y/length(uSun.xz),dark=-9.,s=.03+.02*ign(gl_FragCoord.xy); vec2 to=normalize(uSun.xz)/${SEA}; float ao=0.;
        for(int i=0;i<30;i++){ vec2 q=vUv+to*s; if(any(greaterThan(abs(q-.5),vec2(.5)))) break; dark=max(dark,texture(uTops,q).r-fall*s-.004); s*=1.145; }
        for(int i=0;i<10;i++){ float a=float(i)*2.3999632,r=.06+.030*float(i); ao+=max(texture(uTops,vUv+vec2(cos(a),sin(a))*r/${SEA}).r-c.r,0.)/r; }
        o=vec4(c.r,dark,sunShadow(vec3(p.x,c.r+.02,p.y),vec3(0.,1.,0.)),exp(-ao*.22)); }`);

    this.marchPass = pass(/* glsl */ `precision highp sampler3D; uniform sampler2D uField; uniform sampler3D uWisp; uniform vec3 uEye; uniform mat4 uBack; uniform vec2 uUnder;
      vec4 at(vec2 p){ vec2 q=(p-${MID})/${SEA}+.5,k=smoothstep(vec2(.5),vec2(.46),abs(q-.5)); float w=k.x*k.y; vec4 f=vec4(0.); if(w>0.) f=texture(uField,q); if(w<1.){ float t=uLevel+lump(p),u=uLevel+lump(p+normalize(uSun.xz)*.34)-.34*uSun.y/length(uSun.xz)+.012; f=mix(vec4(t,u,1.,.85),f,w); } return f; }
      void main(){ vec4 h=uBack*vec4(vUv*2.-1.,1.,1.); vec3 rd=normalize(h.xyz/h.w-uEye); vec4 solid=texelFetch(uDeep,ivec2(gl_FragCoord.xy),0); float u=solid.b>1.5?uUnder.y:solid.b>.5?uUnder.x:0.,ground=min(solid.r,70.),stop=u>0.?70.:ground,hi=uLevel+.52*uSwell+.06,t=0.;
        if(uEye.y>hi){ if(rd.y>-.001){ o=vec4(0.,0.,0.,1.); return; } t=(hi-uEye.y)/rd.y; }
        t+=.03*ign(gl_FragCoord.xy)*(1.+t*.1); vec3 sum=vec3(0.),low=vec3(0.); float T=1.,Tl=1.; float mu=dot(rd,uSun),fwd=.62+1.5*pow(max(mu,0.),5.)+.35*mu*mu; vec2 toward=normalize(uSun.xz);
        vec3 above=irr(vec3(0.,1.,0.)),shade=mix(above,vec3(.40,.48,.82),.62); vec3 haze=dawn(normalize(vec3(rd.x,.0,rd.z)));
        for(int i=0;i<72;i++){ if(t>=stop||T<.012||Tl<.012) break; vec3 p=uEye+rd*t; vec4 f=at(p.xz); float d=f.r-p.y; float dt=.020+t*.0024;
          if(d>-.05){ vec3 q=vec3(p.x-uDrift.x,p.y*1.4,p.z-uDrift.y); float w=texture(uWisp,q*.72+vec3(0.,uTime*.010,0.)).r*.62+texture(uWisp,q*2.3-vec3(uTime*.013,0.,0.)).r*.38; float rho=smoothstep(.0,.075,d-(1.-w)*.150+.030);
            if(rho>.001){ // The same noise a little nearer the sun: what stands between this and the light
              vec3 qs=q+uSun*vec3(1.,1.4,1.)*.07; float ws=texture(uWisp,qs*.72+vec3(0.,uTime*.010,0.)).r*.62+texture(uWisp,qs*2.3-vec3(uTime*.013,0.,0.)).r*.38,puffed=smoothstep(-.22,.26,w-ws); float up=at(p.xz+toward*.075).r-(p.y+.075*uSun.y/length(uSun.xz)); float face=clamp((d-up)/.075*.55+.5,0.,1.); float lit=smoothstep(-.085,.060,p.y-f.g)*f.b*(.30+.70*face)*(.25+1.05*puffed)*exp(-max(d,0.)*3.4);
              vec3 c=uSunCol*(lit*fwd*.62+.050*exp(-max(d,0.)*4.)*f.b)+shade*(.20+.62*exp(-max(d,0.)*7.))*(.72+.42*puffed)*f.a*.80; float far=1.-exp(-t*t*.0013); c=mix(c,haze,far);
              // The last of it before a solid thing comes in gently, so nothing is cut off at the waterline
              float a=1.-exp(-rho*40.*dt*smoothstep(0.,.10,(t<ground?ground:stop)-t+.02)); if(t<ground){ sum+=T*a*c; T*=1.-a; } else { low+=Tl*a*c; Tl*=1.-a; } } }
          else dt=max(dt,min(-d*.62/max(-rd.y,.09),.5));
          t+=dt; }
        // Past the garden's ground and walls, by however far the climb has got
        o=vec4(sum+T*u*low,T*(1.-u+u*Tl)); }`);

    // What is not there is a long way off
    const far = new THREE.Mesh(
      bag.add(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3))),
      bag.add(new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, depthWrite: false, depthTest: false, vertexShader: 'void main(){ gl_Position=vec4(position.xy,0.,1.); }', fragmentShader: 'out highp vec4 o; void main(){ o=vec4(900.,0.,0.,1.); }' })),
    );
    far.frustumCulled = false;
    far.renderOrder = -1;
    this.solids.add(far);
  }

  /**
   * Adds something to stop the march, sharing the geometry and place of what is drawn. Ground and walls are only there
   * in the garden: by `under`, the march is let past them, so that cloud closes over them before they are taken away.
   */
  solid(mesh: THREE.Mesh, goes: 'ground' | 'wall' | null = null) {
    const k = goes === 'wall' ? 2 : goes ? 1 : 0;
    this.stops[k] ??= this.bag.add(
      new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        side: THREE.DoubleSide,
        vertexShader: 'out highp vec3 vP; void main(){ vec4 w=modelMatrix*vec4(position,1.); vP=w.xyz; gl_Position=projectionMatrix*viewMatrix*w; }',
        fragmentShader: `in highp vec3 vP; out highp vec4 o; void main(){ o=vec4(length(vP-cameraPosition),0.,${k}.,1.); }`,
      }),
    );
    const m = new THREE.Mesh(mesh.geometry, this.stops[k]);
    m.matrixAutoUpdate = false;
    m.frustumCulled = false;
    m.matrix = mesh.matrixWorld;
    m.matrixWorldAutoUpdate = false;
    m.matrixWorld = mesh.matrixWorld;
    this.solids.add(m);
    return m;
  }
  private readonly stops: THREE.ShaderMaterial[] = [];
  private readonly under_ = { value: new THREE.Vector2() };

  /** How much of what lies past the garden's ground, and past its walls, is seen: each from 0 to 1. */
  under(ground: number, wall: number) {
    this.under_.value.set(ground, wall);
  }

  /** `level` is where the top of it lies, `swell` how heaped it is. */
  render(dt: number, camera: THREE.PerspectiveCamera, level: number, swell: number, wind: THREE.Vector2, heal: number) {
    const r = this.renderer;
    const u = this.marchPass.uniforms;
    u.uLevel.value = level;
    u.uSwell.value = swell;
    this.drift.addScaledVector(wind, dt);
    (u.uShift.value as THREE.Vector2).set((wind.x * dt) / 15, (wind.y * dt) / 12);
    u.uHeal.value = Math.exp(-dt / heal);
    const n = Math.min(WAKES, this.wakes.length);
    for (let i = 0; i < n; i++) {
      const w = this.wakes[i];
      (u.uFrom.value as THREE.Vector4[])[i].set(w.x0, w.z0, w.r, w.depth);
      (u.uTo.value as THREE.Vector4[])[i].set(w.x1, w.z1, 0, 0);
    }
    u.uCount.value = n;
    this.wakes.length = 0;
    u.uWake.value = this.wake[0].texture;
    this.wakePass.render(r, this.wake[1]);
    this.wake.reverse();
    u.uWake.value = this.wake[0].texture;
    this.topPass.render(r, this.tops);
    this.fieldPass.render(r, this.field);

    r.getDrawingBufferSize(this.size);
    const w = Math.max(4, Math.round(this.size.x / 2));
    const h = Math.max(4, Math.round(this.size.y / 2));
    if (this.cloud.width !== w || this.cloud.height !== h) {
      this.cloud.setSize(w, h);
      this.deep.setSize(w, h);
    }
    (this.uniforms.uShare.value as THREE.Vector2).set(w / this.size.x, h / this.size.y);
    r.setRenderTarget(this.deep);
    r.clear();
    r.render(this.solids, camera);
    (u.uEye.value as THREE.Vector3).copy(camera.position);
    (u.uBack.value as THREE.Matrix4).multiplyMatrices(camera.matrixWorld, camera.projectionMatrixInverse);
    this.marchPass.render(r, this.cloud);
    r.setRenderTarget(null);
  }
}
