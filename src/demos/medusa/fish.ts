import * as THREE from 'three';
import { clamp, rng, smooth, type Bag, type Uniforms } from '../../core/gpu';
import type { Sparks } from './sparks';

/*
 * A shoal of small silver fish that keeps the jellyfish company.
 *
 * Nobody leads it. Each fish minds the ones around it: not too close, going the same
 * way, not left behind. Fright is catching, so a hand put in at one side runs through
 * all of them. Their flanks are upright mirrors, which hides them in open water until
 * one rolls over and flashes. In the dark they are lanternfish, and carry their own lights.
 */

export const FISH = 230;

type Make = (vertex: string, fragment: string, extra?: Uniforms, opts?: Partial<THREE.ShaderMaterialParameters>) => THREE.ShaderMaterial;

/** One fish, a unit long, nose toward +x. `aPart` is how high up the flank a point is, and 2 on a fin. */
function body() {
  const S = 20;
  const A = 12;
  const pos: number[] = [];
  const part: number[] = [];
  const idx: number[] = [];
  const deep = (s: number) => (0.108 * Math.sin(Math.PI * (s * 0.93 + 0.02) ** 0.62) ** 0.8 + 0.013) * Math.sqrt(Math.min(1, s / 0.09));
  for (let i = 0; i <= S; i++) {
    const s = (i / S) ** 1.25;
    const h = deep(s);
    for (let j = 0; j < A; j++) {
      const a = (j / A) * Math.PI * 2;
      const c = Math.cos(a);
      pos.push(0.5 - s * 0.84, c * h * (c < 0 ? 1.12 : 1) - 0.006 * Math.sin(s * 3.1), Math.sin(a) * h * 0.46);
      part.push(c);
    }
  }
  for (let i = 0; i < S; i++)
    for (let j = 0; j < A; j++) {
      const a = i * A + j;
      const b = i * A + ((j + 1) % A);
      idx.push(a, a + A, b, b, a + A, b + A);
    }
  const fin = (pts: [number, number][], faces: number[]) => {
    const base = part.length;
    pts.forEach(([x, y]) => (pos.push(x, y, 0), part.push(2)));
    idx.push(...faces.map((f) => base + f));
  };
  fin([[-0.32, 0.026], [-0.32, -0.026], [-0.4, 0.075], [-0.4, -0.075], [-0.5, 0.135], [-0.5, -0.135], [-0.42, 0]], [0, 2, 6, 0, 6, 1, 1, 6, 3, 2, 4, 6, 3, 6, 5]);
  fin([[0.05, 0.1], [-0.07, 0.088], [-0.05, 0.155]], [0, 2, 1]);
  fin([[-0.12, -0.07], [-0.24, -0.045], [-0.2, -0.105]], [0, 1, 2]);
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aPart', new THREE.Float32BufferAttribute(part, 1));
  g.setIndex(idx);
  g.computeVertexNormals();
  const n = g.attributes.normal;
  part.forEach((p, i) => p === 2 && n.setXYZ(i, 0, 0, 1));
  return g;
}

/** Where a fish means to be when the shoal has got this far: round behind the jellyfish and back, more or less.
 *  They are strung out, so that they pass rather than arrive. */
function berth(lead: number, own: number, to: THREE.Vector3) {
  const back = (own * 13.7) % 1;
  const a = lead - 1.15 * back;
  const wide = 1 - 0.55 * Math.abs(back * 2 - 1);
  const off = (((own * 7.1) % 1) - 0.5) * 1.1 * wide;
  return to.set(0.1 + (3.3 + off) * Math.cos(a), -0.1 + 0.95 * Math.sin(a * 1.7 + 0.9) + (own - 0.5) * 1.5 * wide, -0.35 + (2.0 + off) * Math.sin(a));
}
const PACE = 0.17; // how fast the shoal goes round
const START = -2.5;

export class Shoal {
  /** The ones behind the jellyfish, and the ones in front. It is transparent, so they can't be drawn at one go. */
  readonly meshes: THREE.Mesh[];
  /** How many are about. */
  count = FISH;
  /** How frightened they are, on the whole. */
  alarm = 0;
  private readonly p = new Float32Array(FISH * 4); // where, and how long it is
  private readonly f = new Float32Array(FISH * 4); // which way it points, and where its tail is in the beat
  private readonly w = new Float32Array(FISH * 4); // roll, bend, fright, and a number of its own
  private readonly v = new Float32Array(FISH * 3);
  private readonly attrs: THREE.InstancedBufferAttribute[];
  private readonly ray = new THREE.Ray();
  private near = 0; // how much of a threat the hand is

  /** `split` is how deep into the picture the jellyfish is. */
  constructor(bag: Bag, make: Make, water: string, split: THREE.IUniform) {
    const g = bag.add(body());
    const rand = rng(77);
    const here = new THREE.Vector3();
    const next = new THREE.Vector3();
    for (let i = 0; i < FISH; i++) {
      const own = rand();
      berth(START, own, here);
      berth(START + 0.05, own, next).sub(here).normalize();
      this.p.set([here.x, here.y, here.z, 0.15 + 0.14 * rand() ** 1.7], i * 4);
      this.f.set([next.x, next.y, next.z, rand() * 6.28], i * 4);
      this.w.set([0, 0, 0, own], i * 4);
      this.v.set([next.x * 0.6, next.y * 0.6, next.z * 0.6], i * 3);
    }
    this.attrs = [this.p, this.f, this.w].map((a, i) => {
      const at = new THREE.InstancedBufferAttribute(a, 4);
      at.setUsage(THREE.DynamicDrawUsage);
      g.setAttribute(['aP', 'aF', 'aW'][i], at);
      return at;
    });
    g.instanceCount = FISH;
    this.meshes = [0, 1].map((front) => {
      const m = new THREE.Mesh(g, skin(front));
      m.frustumCulled = false;
      m.renderOrder = front ? 45 : 6;
      return m;
    });

    function skin(front: number) {
      return make(
        /* glsl */ `${water} uniform float uSplit; in float aPart; in vec4 aP,aF,aW; centroid out vec3 vP,vN,vS; centroid out vec3 vL; flat out vec2 vQ;
        void main(){ float z=-(viewMatrix*vec4(aP.xyz,1.)).z; if(${front ? 'z>=uSplit' : 'z<uSplit'}){ gl_Position=vec4(2.,2.,2.,1.); return; }
          vec3 q=position,n=normal; float s=.5-q.x,fr=aW.z; float k=s*6.4-aF.w,A=(.010+.125*s*s)*(.62+.6*fr);
          q.z+=A*sin(k)+aW.y*s*s*.30; n.x+=(A*6.4*cos(k)+.25*s*sin(k)*(.62+.6*fr)+aW.y*s*.6)*n.z; // the wave that swims it, and the turn
          vec3 f=aF.xyz,side=normalize(cross(f,vec3(0.,1.,0.))),up=cross(side,f); float c=cos(aW.x),d=sin(aW.x); vec3 u=up*c+side*d,r=side*c-up*d; mat3 B=mat3(f,u,r);
          vP=aP.xyz+B*q*aP.w; vN=normalize(B*n); vS=r; vL=vec3(position.x,position.y,aPart); vQ=vec2(fr,aW.w); gl_Position=projectionMatrix*viewMatrix*vec4(vP,1.); }`,
        /* glsl */ `${water} const vec3 LAMP=vec3(.16,1.,.56); centroid in vec3 vP,vN,vS; centroid in vec3 vL; flat in vec2 vQ; out vec4 o;
        void main(){ vec3 V=normalize(cameraPosition-vP),N=normalize(vN); if(dot(N,V)<0.) N=-N; float fin=step(1.5,vL.z),h=vL.z; vec3 S=normalize(vS); S*=sign(dot(S,N)+1e-4);
          float back=smoothstep(.30,.72,h)*(1.-fin),belly=smoothstep(-.45,-.9,h); vec3 M=normalize(mix(N,S,.62*(1.-back)*(1.-fin)));
          vec2 g=vec2(vL.x*46.+.5*floor(vL.y*62.),vL.y*62.); float scale_=(vnoise(floor(g)+vQ.y*37.)-.5)*(1.-fin); M=normalize(M+vec3(0.,scale_*.22,0.));
          vec3 R=reflect(-V,M); float c=mix(1.,caus(vP,1.2),.85),s=max(dot(R,uSun),0.);
          vec3 mirror=(water(R)*.85+uTop*.24)*(1.+.7*scale_)+uSunCol*c*(.03+.17*pow(max(dot(M,uSun)*.5+.5,0.),3.)+(1.-uDark)*(1.2*pow(s,5.)+5.*pow(s,38.))); // silver is whatever it faces
          float sky_=.5+.5*N.y; vec3 day=mix(uDeep,uTop,sky_)*1.1+uSunCol*c*max(dot(N,uSun),0.)*.34; vec3 skin=vec3(.055,.12,.15)*day;
          vec3 col=mix(mirror,skin+mirror*.10,back); col=mix(col,vec3(.8)*day+mirror*.4,belly*.7); col=mix(col,vec3(.45,.55,.55)*day+uSunCol*c*pow(max(dot(-V,uSun),0.),2.)*.25,fin);
          float e=length(vec2(vL.x-.405,(vL.y-.012)*1.05)); float face=step(.35,abs(dot(N,S))); col=mix(col,mirror*1.2+.02*uTop,smoothstep(.027,.024,e)*face*(1.-fin)); col*=1.-.94*smoothstep(.016,.013,e)*face*(1.-fin);
          col*=1.-.5*smoothstep(.006,.0,abs(vL.x-.33+.8*vL.y*vL.y))*(1.-fin)*(1.-back); // the edge of the gill
          // Lights along the belly, no two alike, and one behind the eye. Now and then a shimmer goes through all of them
          vec2 d=vec2(fract(vL.x*10.)-.5,(vL.y+.050+.02*sin(vL.x*7.))*10.); float each=hash11(floor(vL.x*10.)+vQ.y*91.),pass=pow(.5+.5*sin(uTime*1.3-vP.x*2.1-vP.y*1.2+vQ.y*2.),5.);
          float lamp=exp(-dot(d,d)*mix(40.,15.,each))*(.2+1.6*each*each)*step(-.30,vL.x)*step(vL.x,.34)*(1.-fin)+exp(-sq(length(vL.xy-vec2(.365,-.02))*75.))*1.6;
          col+=LAMP*uDark*(lamp*(.55+8.*pass+7.*vQ.x)*(.5+.9*vQ.y)+.005+.05*pass+.012*vQ.x);
          vec3 w=vP-cameraPosition; float l=length(w); o=vec4(mix(water(w/l),col,clear_(l-6.5)),1.); }`,
        { uSplit: split },
        { side: THREE.DoubleSide, transparent: true, blending: THREE.NoBlending },
      );
    }
  }

  /** A hand in the water, somewhere along this ray, moving this fast. */
  threat(ray: THREE.Ray, speed: number) {
    this.ray.copy(ray);
    this.near = Math.max(this.near, 0.3 + clamp(speed / 2.2) * 0.9);
  }

  /** Something happened over there. */
  alert(at: THREE.Vector3, reach: number) {
    for (let i = 0; i < this.count; i++) {
      const d = Math.hypot(this.p[i * 4] - at.x, this.p[i * 4 + 1] - at.y, this.p[i * 4 + 2] - at.z);
      this.w[i * 4 + 2] = Math.max(this.w[i * 4 + 2], 1 - d / reach);
    }
  }

  /** What they stir up on the way, more so in a panic. */
  wake(sparks: Sparks) {
    const { p, f, w } = this;
    for (let i = 0; i < this.count * 4; i += 4) sparks.stir(p[i] - f[i] * 0.12, p[i + 1] - f[i + 1] * 0.12, p[i + 2] - f[i + 2] * 0.12, 0.25, 0.24 + 0.76 * w[i + 2]);
  }

  private readonly at = new THREE.Vector3();
  private readonly on = new THREE.Vector3();

  /** `stinger` and `axis` say where the jellyfish is and which way it is swimming. */
  step(dt: number, t: number, stinger: THREE.Vector3, axis: THREE.Vector3) {
    const { p, f, w, v, at, on } = this;
    const n = this.count;
    const lead = t * PACE + START;
    const calm = Math.exp(-dt * 1.15);
    const catching = 1 - Math.exp(-dt * 8);
    let alarm = 0;
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      const q = i * 3;
      const x = p[o];
      const y = p[o + 1];
      const z = p[o + 2];
      let ax = 0;
      let ay = 0;
      let az = 0;
      let mx = 0;
      let my = 0;
      let mz = 0;
      let cx = 0;
      let cy = 0;
      let cz = 0;
      let seen = 0;
      let scare = 0;
      const own = w[o + 3];
      const room = 0.15 + 0.2 * ((own * 23.3) % 1); // some like company more than others
      for (let j = 0; j < n; j++) {
        if (j === i) continue;
        const k = j * 4;
        const dx = p[k] - x;
        const dy = p[k + 1] - y;
        const dz = p[k + 2] - z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > 0.3) continue;
        const d = Math.sqrt(d2) + 1e-4;
        seen++;
        mx += v[j * 3];
        my += v[j * 3 + 1];
        mz += v[j * 3 + 2];
        cx += dx;
        cy += dy;
        cz += dz;
        if (d < room) {
          const s = (1 - d / room) / d;
          ax -= dx * s * 5.5;
          ay -= dy * s * 6.5;
          az -= dz * s * 5.5;
        }
        if (w[k + 2] > scare) scare = w[k + 2];
      }
      if (seen) {
        ax += (mx / seen - v[q]) * 2.4 + (cx / seen) * 0.7;
        ay += (my / seen - v[q + 1]) * 2.4 + (cy / seen) * 0.7;
        az += (mz / seen - v[q + 2]) * 2.4 + (cz / seen) * 0.7;
      }
      berth(lead, own, at);
      ax += (at.x - x) * 0.5 + 0.28 * Math.sin(t * 0.7 + own * 40);
      ay += (at.y - y) * 0.55 + 0.16 * Math.sin(t * 0.9 + own * 63);
      az += (at.z - z) * 0.5 + 0.2 * Math.cos(t * 0.6 + own * 51);
      // It stings, bell and all the way down
      at.set(x, y, z).sub(stinger);
      at.addScaledVector(axis, clamp(-at.dot(axis), -0.35, 4.2));
      const reach = at.length() + 1e-3;
      if (reach < 1.35) {
        const s = ((1.35 - reach) * 9) / reach;
        ax += at.x * s;
        ay += at.y * s * 0.6;
        az += at.z * s;
      }
      let fright = w[o + 2] * calm;
      if (scare * 0.94 > fright) fright += (scare * 0.94 - fright) * catching;
      if (this.near > 0.02) {
        this.ray.closestPointToPoint(at.set(x, y, z), on);
        at.sub(on);
        const d = at.length() + 1e-3;
        if (d < 1.35) {
          const s = (1 - d / 1.35) * this.near;
          fright = Math.max(fright, Math.min(1, s * 1.5));
          ax += (at.x / d) * s * 17;
          ay += (at.y / d) * s * 11;
          az += (at.z / d) * s * 17;
        }
      }
      w[o + 2] = fright;
      alarm += fright;
      let vx = v[q] + ax * dt;
      let vy = (v[q + 1] + ay * dt) * Math.exp(-dt * 0.9);
      let vz = v[q + 2] + az * dt;
      const sp = Math.hypot(vx, vy, vz) + 1e-5;
      const want = (0.56 + own * 0.12) * (1 + 3.4 * fright);
      const keep = 1 + (want / sp - 1) * (1 - Math.exp(-dt * 3.2));
      v[q] = vx *= keep;
      v[q + 1] = vy *= keep;
      v[q + 2] = vz *= keep;
      p[o] = x + vx * dt;
      p[o + 1] = y + vy * dt;
      p[o + 2] = z + vz * dt;
      // The nose follows the way it is going, and the body follows the nose
      const turn = 1 - Math.exp(-dt * (7 + 9 * fright));
      const m = 1 / (sp * keep);
      const yaw = f[o] * vz * m - f[o + 2] * vx * m;
      let fx = f[o] + (vx * m - f[o]) * turn;
      let fy = f[o + 1] + (vy * m * 0.8 - f[o + 1]) * turn;
      let fz = f[o + 2] + (vz * m - f[o + 2]) * turn;
      const l = 1 / (Math.hypot(fx, fy, fz) || 1);
      f[o] = fx *= l;
      f[o + 1] = fy *= l;
      f[o + 2] = fz *= l;
      f[o + 3] += dt * (9 + 24 * smooth(0.5, 2.4, sp));
      const soft = 1 - Math.exp(-dt * 9);
      // Never quite upright, and every so often one rolls right over and shows its side to the sun
      const flash = Math.max(0, Math.sin(t * (0.55 + 0.5 * own) + own * 131)) ** 30;
      w[o] += (clamp(yaw * 1.9, -1.1, 1.1) + 0.2 * Math.sin(t * (1.1 + 1.4 * own) + own * 77) - Math.sign(fx) * 0.95 * flash - w[o]) * soft;
      w[o + 1] += (clamp(yaw * 2.6, -1.3, 1.3) - w[o + 1]) * soft;
    }
    this.near *= Math.exp(-dt * 7);
    this.alarm = n ? alarm / n : 0;
    (this.meshes[0].geometry as THREE.InstancedBufferGeometry).instanceCount = n;
    this.meshes.forEach((m) => (m.visible = n > 0));
    this.attrs.forEach((a) => (a.needsUpdate = true));
  }
}
