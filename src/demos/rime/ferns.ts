import * as THREE from 'three';
import { rng, type Bag } from '../../core/gpu';

/** Draws four different ice ferns into one texture. Red is ridge height, green is one minus arrival time. */
export function growFerns(renderer: THREE.WebGLRenderer, bag: Bag) {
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
      const even = len / n;
      const sway = rand() * 6.28;
      for (let s = 0; s < n; s++) {
        const f0 = s / n;
        const f1 = (s + 1) / n;
        const ds = even * (0.75 + 0.5 * rand());
        ang += (curve + (lvl === 0 ? 1.5 * Math.sin(f0 * 5 + sway) : 0.9 * Math.sin(f0 * 4 + sway))) * ds;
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
            // Branches come in runs: a few long ones that shade the next few short
            const run = lvl === 0 ? 0.55 + 0.45 * Math.sin(s * 0.9 + sway * side) * Math.sin(s * 0.37 + sway) : 1;
            const l = lvl === 0 ? (0.09 + (1 - f1) * 0.46) * run * (0.6 + 0.6 * rand()) : (0.01 + (1 - f1) * 0.06) * (0.4 + rand());
            limb(x, y, ang + side * (0.96 + 0.2 * (rand() - 0.5)), l, lvl === 0 ? 0.0104 : 0.0066, t, lvl + 1, -side * (lvl === 0 ? 0.9 : 0.4) * rand(), armAng, half);
          }
      }
    };
    for (let a = 0; a < arms; a++) {
      const ang = phase + ((a + (rand() - 0.5) * 0.3) / arms) * Math.PI * 2;
      const c = (rand() - 0.5) * 1.1;
      limb(0, 0, ang, 1.05, 0.0165, 0, 0, c, ang + c * 0.45, (Math.PI / arms) * 1.05);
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
