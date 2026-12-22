import * as THREE from 'three';
import { rng, type Bag, type Uniforms } from '../../core/gpu';

/*
 * What happens when you touch one.
 *
 * Wet, a hole opens under the finger and its edge runs round to the far side, rolling the
 * film up as it goes and throwing off what it can't carry. A real one is over in a fortieth
 * of a second. This one takes a third, so that you can see it.
 *
 * Frozen, it comes apart where the ferns met, which is where ice is weakest, and the pieces
 * fall like eggshell because they weigh about as much.
 */

/** Radians a second at which the hole opens. */
export const RIP = 9;

export const HOLE = /* glsl */ `
uniform vec4 uHole; // where it was touched, and how far the hole has opened. Negative while there isn't one.
// x: whether there is any film left here. y: how much has been gathered up.
vec2 torn(vec3 p){ if(uHole.w<0.) return vec2(1.,0.); float c=dot(p,uHole.xyz),a=acos(clamp(c,-1.,1.)); vec3 e=normalize(p-uHole.xyz*c+1e-5);
  float rag=(vnoise(e*3.7+uHole.w*.8)-.5)*.26+(vnoise(e*11.+uHole.w*1.7)-.5)*.13,d=a-uHole.w-rag*smoothstep(0.,1.5,uHole.w)*smoothstep(3.4,2.5,uHole.w);
  return vec2(smoothstep(-.004,.004,d),exp(-d*d/.0009)+.30*exp(-max(d,0.)/.09)); }
`;

type Make = (vertex: string, fragment: string, opts?: Partial<THREE.ShaderMaterialParameters>, extra?: Uniforms) => THREE.ShaderMaterial;

/** The droplets the rim throws off. Where each one is depends only on how long ago it left. */
export class Spray {
  readonly mesh: THREE.Mesh;
  private readonly when = { value: new THREE.Vector2(-1, 1) }; // seconds since, and the radius at the time
  private readonly spot = { value: new THREE.Vector3() };
  private readonly from = { value: new THREE.Vector4(0, 1, 0, 0) };

  constructor(geometry: THREE.BufferGeometry, make: Make, over: Partial<THREE.ShaderMaterialParameters>, head: string, focus: THREE.IUniform) {
    this.mesh = new THREE.Mesh(
      geometry,
      make(
        /* glsl */ `precision highp float; uniform vec4 uFrom; uniform vec2 uWhen; uniform vec3 uSpot; uniform float uFocus; in vec4 aSeed; out vec2 q; out float k; out vec3 vP;
        void main(){ q=position.xy; vec3 h=uFrom.xyz,u=normalize(abs(h.y)<.98?cross(vec3(0.,1.,0.),h):cross(vec3(1.,0.,0.),h)),v=cross(h,u); float th=.22+2.8*pow(aSeed.x,.7),ph=6.2831853*aSeed.y,t=uWhen.x-th/${RIP.toFixed(1)},life=.7+1.1*aSeed.w;
          if(uWhen.x<0.||t<0.||t>life){ gl_Position=vec4(2.,2.,2.,1.); return; }
          vec3 e=u*cos(ph)+v*sin(ph),n=h*cos(th)+e*sin(th),g=e*cos(th)-h*sin(th); float some=fract(aSeed.x*13.7+aSeed.w*3.1);
          vec3 p=uSpot+uWhen.y*n+(g*(.7+3.0*aSeed.z*aSeed.z)+n*(.3+1.1*fract(aSeed.w*7.3))+vec3(0.,.35,0.))*(1.-exp(-2.6*t))/2.6; p.y-=.80*t*t;
          vec4 w=viewMatrix*vec4(p,1.); float z=-w.z,size=uWhen.y*(.0045+.020*pow(some,5.))*smoothstep(0.,.05,t)*smoothstep(life,life*.55,t),r=size+abs(z-uFocus)*.011; k=min(1.,1.5*size*size/(r*r)); if(p.y<.0||size<=0.){ gl_Position=vec4(2.,2.,2.,1.); return; }
          vP=p; w.xy+=position.xy*r; gl_Position=projectionMatrix*w; }`,
        // A drop is a small lens, with the whole evening upside down in it
        /* glsl */ `${head} in vec2 q; in float k; in vec3 vP; out vec4 o; void main(){ float r=length(q); if(r>1.) discard; vec3 rd=normalize(vP-cameraPosition),x=normalize(cross(rd,vec3(0.,1.,0.))),y=cross(x,rd),N=normalize(x*q.x+y*q.y-rd*sqrt(max(1.-r*r,0.)));
          vec3 c=textureLod(uEnv,refract(rd,N,.75),1.5).rgb*.9+textureLod(uEnv,reflect(rd,N),1.).rgb*(.03+.6*pow(r,5.)); c+=sunTint()*uKey*(1.-uSoft)*(pow(max(dot(reflect(rd,N),uSun),0.),90.)*7.+pow(max(dot(rd,uSun),0.),8.)*.55); float a=smoothstep(1.,.8,r)*k; o=vec4(c*a,a); }`,
        { ...over, depthTest: false, depthWrite: false },
        { uFrom: this.from, uWhen: this.when, uSpot: this.spot, uFocus: focus },
      ),
    );
    this.mesh.visible = false;
  }

  go(from: THREE.Vector3, centre: THREE.Vector3, radius: number) {
    this.from.value.set(from.x, from.y, from.z, 0);
    this.spot.value.copy(centre);
    this.when.value.set(0, radius);
    this.mesh.visible = true;
  }

  step(dt: number) {
    if (!this.mesh.visible) return;
    this.when.value.x += dt;
    if (this.when.value.x > 2.2) this.mesh.visible = false;
  }
}

/** What the ice was doing at the moment it broke. */
export interface Frozen {
  uNuc: THREE.Vector4[];
  uNucT: THREE.Vector3[];
  uTap: THREE.Vector4[];
  uTapT: THREE.Vector3[];
  uTurn: THREE.Matrix3;
  uGrow: number;
}

export class Shards {
  readonly mesh: THREE.Mesh;
  private readonly u: Uniforms;
  private readonly bits: { c: THREE.Vector3; p: THREE.Vector3; v: THREE.Vector3; w: THREE.Vector3; q: THREE.Quaternion; wait: number }[];
  private readonly rand = rng(91);
  private age = -1;

  /** `surface` is the shader for the skin of the bubble. `lie` says how high the snow is. */
  constructor(bag: Bag, count: number, taps: number, make: Make, over: Partial<THREE.ShaderMaterialParameters>, surface: string, private lie: (x: number, z: number) => number) {
    this.bits = Array.from({ length: count }, () => ({ c: new THREE.Vector3(), p: new THREE.Vector3(), v: new THREE.Vector3(), w: new THREE.Vector3(), q: new THREE.Quaternion(), wait: 0 }));
    const v3 = () => new THREE.Vector3();
    const v4 = () => new THREE.Vector4();
    this.u = {
      uNuc: { value: Array.from({ length: count }, v4) },
      uNucT: { value: Array.from({ length: count }, v3) },
      uTap: { value: Array.from({ length: taps }, v4) },
      uTapT: { value: Array.from({ length: taps }, v3) },
      uTurn: { value: new THREE.Matrix3() },
      uGrow: { value: 0 },
      uAt: { value: Array.from({ length: count }, v3) },
      uHow: { value: Array.from({ length: count }, v4) },
      uWas: { value: 1 },
      uLeft: { value: 1 },
    };
    // Every triangle goes with the crystal its middle belongs to
    const g = bag.add(new THREE.IcosahedronGeometry(1, 46));
    const pos = g.getAttribute('position').array;
    const mid = new Float32Array(pos.length);
    for (let i = 0; i < pos.length; i += 9) for (let c = 0; c < 3; c++) mid[i + c] = mid[i + 3 + c] = mid[i + 6 + c] = (pos[i + c] + pos[i + 3 + c] + pos[i + 6 + c]) / 3;
    g.setAttribute('aMid', new THREE.BufferAttribute(mid, 3));
    this.mesh = new THREE.Mesh(
      g,
      make(
        /* glsl */ `in vec3 aMid; uniform vec4 uNuc[${count}],uHow[${count}]; uniform vec3 uAt[${count}]; uniform float uWas; out vec3 vDir; out vec3 vP; flat out vec4 vQ;
        void main(){ vec3 m=normalize(aMid); int id=0; float b=99.; for(int i=0;i<${count};i++){ float t=acos(clamp(dot(m,uNuc[i].xyz),-1.,1.))+uNuc[i].w; if(t<b){ b=t; id=i; } }
          vec3 l=uWas*(position-uNuc[id].xyz); vQ=uHow[id]; vDir=position; vP=uAt[id]+l+2.*cross(vQ.xyz,cross(vQ.xyz,l)+vQ.w*l); gl_Position=projectionMatrix*viewMatrix*vec4(vP,1.); }`,
        /* glsl */ `${surface} in vec3 vDir; in vec3 vP; flat in vec4 vQ; out vec4 o; uniform float uLeft;
        void main(){ vec4 q=vQ; gTilt=mat3(1.-2.*(q.y*q.y+q.z*q.z),2.*(q.x*q.y+q.w*q.z),2.*(q.x*q.z-q.w*q.y),2.*(q.x*q.y-q.w*q.z),1.-2.*(q.x*q.x+q.z*q.z),2.*(q.y*q.z+q.w*q.x),2.*(q.x*q.z+q.w*q.y),2.*(q.y*q.z-q.w*q.x),1.-2.*(q.x*q.x+q.y*q.y));
          vec3 rd=normalize(vP-cameraPosition),p=normalize(vDir),N=gTilt*p; bool inside=dot(N,rd)>0.; if(inside) N=-N; gWhere=vP; vec4 c=layer(p,N,rd,inside); float melt=smoothstep(0.,.25,uLeft-.75*vnoise(p*9.)); c*=melt; if(c.a<.01) discard; o=c; }`,
        { ...over, side: THREE.DoubleSide },
        this.u,
      ),
    );
    this.mesh.visible = false;
  }

  /** Something hit it just there. */
  go(at: THREE.Vector3, centre: THREE.Vector3, radius: number, ice: Frozen) {
    const { u, rand } = this;
    (['uNuc', 'uNucT', 'uTap', 'uTapT'] as const).forEach((k) => (u[k].value as THREE.Vector4[]).forEach((v, i) => v.copy(ice[k][i] as THREE.Vector4)));
    (u.uTurn.value as THREE.Matrix3).copy(ice.uTurn);
    u.uGrow.value = ice.uGrow;
    u.uWas.value = radius;
    this.bits.forEach((b, i) => {
      b.c.set(ice.uNuc[i].x, ice.uNuc[i].y, ice.uNuc[i].z);
      b.p.copy(centre).addScaledVector(b.c, radius);
      const far = b.c.distanceTo(at);
      const kick = Math.exp(-far * 1.3);
      // Knocked inward under the finger, and shoved outward everywhere else
      b.v.copy(b.c).multiplyScalar(0.16 + 0.34 * rand() - 1.2 * kick).addScaledVector(at, -0.9 * kick);
      b.v.y += 0.12 * rand();
      b.w.set(rand() - 0.5, rand() - 0.5, rand() - 0.5).multiplyScalar(2.2 + 5 * kick);
      b.q.identity();
      b.wait = far * 0.11 + 0.07 * rand();
    });
    this.age = 0;
    this.mesh.visible = true;
    this.pose();
  }

  private pose() {
    this.bits.forEach((b, i) => {
      (this.u.uAt.value as THREE.Vector3[])[i].copy(b.p);
      (this.u.uHow.value as THREE.Vector4[])[i].set(b.q.x, b.q.y, b.q.z, b.q.w);
    });
  }

  private readonly n = new THREE.Vector3();
  private readonly axis = new THREE.Vector3();
  private readonly turn = new THREE.Quaternion();

  step(dt: number) {
    if (this.age < 0) return;
    this.age += dt;
    const R = this.u.uWas.value as number;
    const steps = Math.max(1, Math.ceil(dt / 0.009));
    const h = dt / steps;
    for (let s = 0; s < steps; s++)
      for (const b of this.bits) {
        if ((b.wait -= h) > 0) continue;
        b.v.y -= 3.6 * h;
        b.v.multiplyScalar(Math.exp(-h * 1.0));
        b.p.addScaledVector(b.v, h);
        const spin = b.w.length();
        if (spin > 1e-4) b.q.premultiply(this.turn.setFromAxisAngle(this.axis.copy(b.w).divideScalar(spin), spin * h)).normalize();
        // Near enough a saucer
        this.n.copy(b.c).applyQuaternion(b.q);
        const low = b.p.y - R * (0.3 * Math.sqrt(Math.max(0, 1 - this.n.y ** 2)) + (this.n.y > 0 ? 0.045 : 0));
        const floor = this.lie(b.p.x, b.p.z);
        if (low > floor) continue;
        b.p.y += (floor - low) * Math.min(1, h * 40);
        b.v.y = Math.max(b.v.y, -0.12 * b.v.y);
        b.v.x *= Math.exp(-h * 8);
        b.v.z *= Math.exp(-h * 8);
        b.w.multiplyScalar(Math.exp(-h * 9));
        // It rocks over until it lies one way up or the other
        this.axis.set(this.n.z, 0, -this.n.x).multiplyScalar(this.n.y > 0 ? -1 : 1);
        const lean = this.axis.length();
        if (lean > 0.02) b.w.addScaledVector(this.axis, (h * 34) / Math.max(lean, 0.2));
      }
    this.u.uLeft.value = 1 - Math.max(0, this.age - 2.6) / 1.5;
    if (this.age > 4.1) {
      this.age = -1;
      this.mesh.visible = false;
    }
    this.pose();
  }
}
