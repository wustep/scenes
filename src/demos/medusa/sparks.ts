import * as THREE from 'three';
import { type Bag, type Uniforms } from '../../core/gpu';

/*
 * The plankton too small to see, until something touches it.
 *
 * Whatever moves in the dark leaves warmth in a coarse volume of water, and every
 * spark looks up its own spot in there. The volume drifts with the stream and wraps
 * round at its edges, so a spark keeps one address for good and nothing has to be
 * moved: a quarter of a million of them cost one small texture and a point each.
 * Half are spread through the whole sea, and half crowd round the jellyfish.
 */

const SPARKS = 240_000;
const NX = 44;
const NY = 30;
const NZ = 44;

type V3 = [number, number, number];
type Make = (vertex: string, fragment: string, extra?: Uniforms, opts?: Partial<THREE.ShaderMaterialParameters>) => THREE.ShaderMaterial;

const wrap = (i: number, n: number) => ((i % n) + n) % n;

export class Sparks {
  readonly points: THREE.Points;
  private readonly heat = new Float32Array(NX * NY * NZ);
  private readonly bytes = new Uint8Array(NX * NY * NZ);
  private readonly tex: THREE.Data3DTexture;
  private readonly drift = new THREE.Vector3();

  /** The water is `box` in size, and the origin sits at `mid` of the way through it. */
  constructor(bag: Bag, make: Make, water: string, focus: THREE.IUniform, private readonly box: V3, private readonly mid: V3) {
    const tex = (this.tex = bag.add(new THREE.Data3DTexture(this.bytes, NX, NY, NZ)));
    tex.format = THREE.RedFormat;
    tex.minFilter = tex.magFilter = THREE.LinearFilter;
    tex.wrapS = tex.wrapT = tex.wrapR = THREE.RepeatWrapping;
    tex.unpackAlignment = 1;
    tex.needsUpdate = true;
    const g = bag.add(new THREE.BufferGeometry());
    g.setDrawRange(0, SPARKS);
    this.points = new THREE.Points(
      g,
      make(
        /* glsl */ `${water} precision highp sampler3D; uniform sampler3D uStir; uniform vec3 uBox,uMidst,uDrift; uniform float uFocus; uniform vec2 uView; flat out vec3 vL; flat out float vHard;
        uvec3 pcg(uvec3 v){ v=v*1664525u+1013904223u; v.x+=v.y*v.z; v.y+=v.z*v.x; v.z+=v.x*v.y; v^=v>>16u; v.x+=v.y*v.z; v.y+=v.z*v.x; v.z+=v.x*v.y; return v; }
        void main(){ vec3 s=vec3(pcg(uvec3(gl_VertexID,gl_VertexID>>7,11)))/4294967296.; float own=fract(dot(s,vec3(913.7,421.3,712.9)));
          gl_Position=vec4(2.,2.,2.,1.); gl_PointSize=1.; vL=vec3(0.); vHard=.45;
          bool close=gl_VertexID%2==0; vec3 B=close?vec3(9.,7.,4.6):uBox,mid=close?vec3(.5):uMidst; vec3 at=fract(s+uDrift*uBox/B),in_=min(at,1.-at),p=(at-mid)*B;
          // Some are easier to upset than others. Now and then one goes off for no reason at all.
          float e=textureLod(uStir,p/uBox+uMidst-uDrift,0.).r; e=smoothstep(own*.62,own*.62+.38,e)*(.22+.78*e*e);
          if(fract(own*77.)<.05) e=max(e,pow(max(sin(uTime*(.2+.4*own)+own*628.),0.),900.)*.8); if(e<.008) return;
          p+=e*.16*sin(uTime*(1.3+own)+own*vec3(61.,83.,47.));
          vec4 v=viewMatrix*vec4(p,1.); float z=-v.z; if(z<.8) return;
          float base=.0024+.0050*own*own*own*own,coc=min(abs(z-uFocus)/z*.021*z/8.,.16*z/8.),r=base+coc,px=max(r/(z*uView.x),.8);
          float light=e*(.74+.26*sin(uTime*(11.+17.*own)+own*99.))*base*base/(r*r)*pow(min(1.,r/(z*uView.x*.8)),2.)*smoothstep(0.,.07,min(in_.x,min(in_.y,in_.z)))*clear_(max(z-6.,0.));
          vL=mix(vec3(.01,.27,1.),vec3(.34,.95,1.),min(1.,e*1.1))*light*uDark*44.;
          // A few stand in for all the ones too faint to tell apart
          if(gl_VertexID%31==0){ px=.34/(z*uView.x); vHard=-.1; vL=vec3(.006,.21,.62)*e*uDark*.11; }
          gl_PointSize=2.*px+1.; gl_Position=projectionMatrix*v; }`,
        'precision highp float; flat in vec3 vL; flat in float vHard; out vec4 o; void main(){ o=vec4(vL*smoothstep(1.,vHard,length(gl_PointCoord*2.-1.)),0.); }',
        { uStir: { value: tex }, uBox: { value: new THREE.Vector3(...box) }, uMidst: { value: new THREE.Vector3(...mid) }, uDrift: { value: this.drift }, uFocus: focus },
        { transparent: true, depthWrite: false, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor },
      ),
    );
    this.points.frustumCulled = false;
    this.points.renderOrder = 52;
  }

  /** Something went by here. */
  stir(x: number, y: number, z: number, radius: number, much: number) {
    const { heat, box, mid, drift } = this;
    if (!this.points.visible || much < 0.01) return;
    const cx = (x / box[0] + mid[0] - drift.x) * NX - 0.5;
    const cy = (y / box[1] + mid[1] - drift.y) * NY - 0.5;
    const cz = (z / box[2] + mid[2] - drift.z) * NZ - 0.5;
    const rx = (radius / box[0]) * NX;
    const ry = (radius / box[1]) * NY;
    const rz = (radius / box[2]) * NZ;
    for (let k = Math.ceil(cz - rz); k <= cz + rz; k++) {
      const dz = (k - cz) / rz;
      for (let j = Math.ceil(cy - ry); j <= cy + ry; j++) {
        const dy = (j - cy) / ry;
        const row = (wrap(k, NZ) * NY + wrap(j, NY)) * NX;
        for (let i = Math.ceil(cx - rx); i <= cx + rx; i++) {
          const dx = (i - cx) / rx;
          const h = much * (1 - dx * dx - dy * dy - dz * dz);
          const at = row + wrap(i, NX);
          if (h > heat[at]) heat[at] = h;
        }
      }
    }
  }

  step(dt: number, stream: THREE.Vector3, dark: number) {
    this.points.visible = dark > 0.01;
    if (!this.points.visible) return;
    const { heat, bytes, box, drift } = this;
    drift.set(drift.x + (stream.x * dt) / box[0], drift.y + (stream.y * dt) / box[1], drift.z + (stream.z * dt) / box[2]);
    const fade = Math.exp(-dt * 1.05);
    for (let i = 0; i < heat.length; i++) bytes[i] = (heat[i] *= fade) * 255;
    this.tex.needsUpdate = true;
  }
}
