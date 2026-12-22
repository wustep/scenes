import * as THREE from 'three';
import { FACE_DIR, FSQ_VERT } from './glsl';

export type Uniforms = Record<string, THREE.IUniform>;

/** Scenes that are drawn somewhere other than on stage: passes, shadow casters, maps of light. */
const wings = new Set<THREE.Scene>();

/** Collects everything a demo allocates so a single call can release it. */
export class Bag {
  private items: { dispose(): void }[] = [];
  private offs: (() => void)[] = [];

  add<T extends { dispose(): void }>(item: T): T {
    this.items.push(item);
    return item;
  }

  defer(fn: () => void) {
    this.offs.push(fn);
  }

  /** A scene for the wings. It signs in, so that `rehearse` knows about it. */
  wing() {
    const s = new THREE.Scene();
    wings.add(s);
    this.defer(() => wings.delete(s));
    return s;
  }

  listen<K extends keyof WindowEventMap>(
    target: EventTarget,
    type: K,
    fn: (e: WindowEventMap[K]) => void,
    opts?: AddEventListenerOptions,
  ) {
    target.addEventListener(type, fn as EventListener, opts);
    this.offs.push(() => target.removeEventListener(type, fn as EventListener, opts));
  }

  /** Track every geometry and material under a root. */
  tree(root: THREE.Object3D) {
    this.offs.push(() => {
      root.traverse((o) => {
        const m = o as THREE.Mesh;
        m.geometry?.dispose();
        const mats = Array.isArray(m.material) ? m.material : m.material ? [m.material] : [];
        mats.forEach((x) => x.dispose());
        if ((o as THREE.InstancedMesh).isInstancedMesh) (o as THREE.InstancedMesh).dispose();
      });
      root.clear();
    });
  }

  dispose() {
    this.offs.splice(0).forEach((f) => f());
    this.items.splice(0).forEach((i) => i.dispose());
  }
}

const triangle = () => {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
  return g;
};

/** One full-screen shader pass. */
export class Pass {
  readonly material: THREE.ShaderMaterial;
  private readonly geometry = triangle();
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.Camera();

  constructor(fragment: string, readonly uniforms: Uniforms = {}, opts: Partial<THREE.ShaderMaterialParameters> = {}) {
    this.material = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FSQ_VERT,
      fragmentShader: fragment,
      uniforms,
      depthTest: false,
      depthWrite: false,
      ...opts,
    });
    const mesh = new THREE.Mesh(this.geometry, this.material);
    mesh.frustumCulled = false;
    this.scene.add(mesh);
    wings.add(this.scene);
  }

  render(renderer: THREE.WebGLRenderer, target: THREE.WebGLRenderTarget | null, face = 0, mip = 0) {
    renderer.setRenderTarget(target, face, mip);
    renderer.render(this.scene, this.camera);
  }

  dispose() {
    wings.delete(this.scene);
    this.geometry.dispose();
    this.material.dispose();
  }
}

/**
 * A shader is built the first time it is drawn, and that frame is late. So once a scene is up,
 * whatever its twist will want is built too, a little every frame. The first question to a new
 * shader waits for all the work already in the queue. Call this before drawing, when there is none.
 */
export function* rehearse(renderer: THREE.WebGLRenderer, camera: THREE.Camera, ...stages: (THREE.Scene | undefined)[]) {
  for (const s of [...stages, ...wings]) {
    if (s) renderer.compile(s, camera);
    yield;
  }
  type Program = { program?: WebGLProgram; isReady(): boolean; getUniforms(): unknown };
  let left = [...renderer.info.programs!] as unknown as Program[];
  for (let patience = 300; left.length && patience; patience--) {
    const t = performance.now();
    left = left.filter((p) => p.program && (performance.now() - t > 0.4 || !p.isReady() || !p.getUniforms()));
    yield;
  }
}

/**
 * A procedural environment: a GLSL function of direction, baked to an HDR cube
 * (for sharp reflections) and to a PMREM (for rough ones and for diffuse light).
 */
export class SkyBake {
  readonly cube: THREE.WebGLCubeRenderTarget;
  private readonly pass: Pass;
  private readonly pmremGen: THREE.PMREMGenerator;
  private pmremTarget: THREE.WebGLRenderTarget | null = null;

  /** `body` must define `vec3 sky(vec3 d)`. */
  constructor(private renderer: THREE.WebGLRenderer, body: string, uniforms: Uniforms, size = 512) {
    this.cube = new THREE.WebGLCubeRenderTarget(size, {
      type: THREE.HalfFloatType,
      generateMipmaps: true,
      minFilter: THREE.LinearMipmapLinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
    });
    this.pass = new Pass(
      /* glsl */ `
      precision highp float;
      in vec2 vUv; out vec4 o; uniform int uFace;
      ${FACE_DIR}
      ${body}
      void main(){
        o=vec4(min(sky(faceDir(vUv,uFace)),vec3(400.)),1.);
      }`,
      { ...uniforms, uFace: { value: 0 } },
    );
    this.pmremGen = new THREE.PMREMGenerator(renderer);
  }

  /** Redraw the sharp copy only, or just one face of it when the sky moves every frame. */
  faces(from = 0, count = 6) {
    for (let f = from; f < from + count; f++) {
      this.pass.uniforms.uFace.value = f % 6;
      this.pass.render(this.renderer, this.cube, f % 6);
    }
    this.renderer.setRenderTarget(null);
  }

  bake() {
    this.faces();
    this.pmremTarget = this.pmremGen.fromCubemap(this.cube.texture, this.pmremTarget as never) as THREE.WebGLRenderTarget;
    return this.pmremTarget.texture;
  }

  get pmrem() {
    return this.pmremTarget!.texture;
  }

  dispose() {
    this.cube.dispose();
    this.pmremTarget?.dispose();
    this.pmremGen.dispose();
    this.pass.dispose();
  }
}

/** Depth map from a directional light, sampled by SHADOW in glsl.ts. */
export class SunShadow {
  readonly target: THREE.WebGLRenderTarget;
  readonly camera = new THREE.OrthographicCamera();
  readonly uniforms: Uniforms;
  private readonly depthMaterial = new THREE.MeshBasicMaterial({ colorWrite: false, side: THREE.DoubleSide });

  constructor(size: number, private half: number, private range: number, tanRadius: number, bias = 0.012) {
    const depth = new THREE.DepthTexture(size, size, THREE.UnsignedIntType);
    depth.minFilter = depth.magFilter = THREE.NearestFilter;
    this.target = new THREE.WebGLRenderTarget(size, size, { depthTexture: depth, generateMipmaps: false });
    this.uniforms = {
      uShTex: { value: depth },
      uShMat: { value: new THREE.Matrix4() },
      uShP: { value: new THREE.Vector4(half * 2, range, tanRadius, bias) },
    };
  }

  aim(dir: THREE.Vector3, center: THREE.Vector3) {
    const c = this.camera;
    c.left = c.bottom = -this.half;
    c.right = c.top = this.half;
    c.near = 0;
    c.far = this.range;
    c.position.copy(center).addScaledVector(dir, this.range * 0.5);
    c.up.set(0, 1, 0);
    c.lookAt(center);
    c.updateProjectionMatrix();
    c.updateMatrixWorld();
    (this.uniforms.uShMat.value as THREE.Matrix4).multiplyMatrices(c.projectionMatrix, c.matrixWorldInverse);
  }

  /** Renders a scene of casters. With `override`, every mesh uses a plain depth material. */
  render(renderer: THREE.WebGLRenderer, scene: THREE.Scene, override = false) {
    const prev = scene.overrideMaterial;
    const bg = scene.background;
    if (override) scene.overrideMaterial = this.depthMaterial;
    scene.background = null;
    renderer.setRenderTarget(this.target);
    renderer.clear();
    renderer.render(scene, this.camera);
    renderer.setRenderTarget(null);
    scene.overrideMaterial = prev;
    scene.background = bg;
  }

  dispose() {
    this.target.depthTexture?.dispose();
    this.target.dispose();
    this.depthMaterial.dispose();
  }
}

export interface PhysicalPatch {
  key: string;
  uniforms?: Uniforms;
  /** Declarations for the fragment shader. */
  pars?: string;
  /** Declarations for the vertex shader, and code that may move `transformed` and `objectNormal`. */
  vertexPars?: string;
  vertex?: string;
  /** Replaces the single environment lookup. Must evaluate to a vec3. */
  radiance?: string;
  /** Runs before the normal is used. May change `normal`, `roughnessFactor`, `metalnessFactor`, `diffuseColor`. */
  surface?: string;
  /** Expression for how much sun reaches the fragment. */
  sun?: string;
  /** Runs last. May change `outgoingLight`. */
  final?: string;
}

/**
 * Adds procedural surface detail to three's physical material. Provides vWPos
 * (world position), vOPos and vONrm (object space) to the injected code.
 */
export function patchPhysical<T extends THREE.MeshStandardMaterial>(mat: T, patch: PhysicalPatch): T {
  mat.onBeforeCompile = (s) => {
    Object.assign(s.uniforms, patch.uniforms ?? {});
    s.vertexShader = s.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWPos; varying vec3 vOPos; varying vec3 vONrm;\n' + (patch.vertexPars ?? ''))
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${patch.vertex ?? ''}`)
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
        vec4 wp_=vec4(transformed,1.);
        #ifdef USE_INSTANCING
          wp_=instanceMatrix*wp_;
        #endif
        vWPos=(modelMatrix*wp_).xyz; vOPos=position; vONrm=normal;`,
      );
    const lights = THREE.ShaderChunk.lights_fragment_begin.replace(
      'getDirectionalLightInfo( directionalLight, directLight );',
      `getDirectionalLightInfo( directionalLight, directLight );
       directLight.color *= ${patch.sun ?? '1.0'};`,
    );
    s.fragmentShader = s.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWPos; varying vec3 vOPos; varying vec3 vONrm;')
      .replace('#include <clipping_planes_pars_fragment>', `#include <clipping_planes_pars_fragment>\n${patch.pars ?? ''}`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>\n{\n${patch.surface ?? ''}\n}`)
      .replace('#include <lights_fragment_begin>', lights)
      .replace(
        '#include <lights_fragment_maps>',
        patch.radiance
          ? THREE.ShaderChunk.lights_fragment_maps.replace(
              'vec3 iblRadiance = getIBLRadiance( geometryViewDir, geometryNormal, material.roughness );',
              `vec3 iblRadiance = ${patch.radiance};`,
            )
          : '#include <lights_fragment_maps>',
      )
      .replace('#include <opaque_fragment>', `{\n${patch.final ?? ''}\n}\n#include <opaque_fragment>`);
  };
  mat.customProgramCacheKey = () => patch.key;
  return mat;
}

/** Critically damped-ish spring, one scalar. */
export class Spring {
  v = 0;
  constructor(public x: number, public target = x, public k = 60, public c = 14) {}
  step(dt: number) {
    const n = Math.max(1, Math.ceil(dt / 0.008));
    const h = dt / n;
    for (let i = 0; i < n; i++) {
      this.v += ((this.target - this.x) * this.k - this.v * this.c) * h;
      this.x += this.v * h;
    }
    return this.x;
  }
}

export const clamp = (x: number, a = 0, b = 1) => Math.min(b, Math.max(a, x));
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const smooth = (a: number, b: number, x: number) => {
  const t = clamp((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

/** Small deterministic generator, so every load builds the same world. */
export function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Reflectance of a thin film in air, integrated over the visible spectrum.
 * x: cos(view angle), y: thickness from 0 to `maxNm`.
 */
export function filmLUT(ior = 1.33, maxNm = 1400, w = 64, h = 512) {
  const g = (x: number, m: number, a: number, b: number) => Math.exp(-0.5 * ((x - m) * (x < m ? a : b)) ** 2);
  const lambdas: number[] = [];
  for (let l = 385; l <= 715; l += 10) lambdas.push(l);
  const cmf = lambdas.map((l) => {
    const X = 1.056 * g(l, 599.8, 0.0264, 0.0323) + 0.362 * g(l, 442, 0.0624, 0.0374) - 0.065 * g(l, 501.1, 0.049, 0.0382);
    const Y = 0.821 * g(l, 568.8, 0.0213, 0.0247) + 0.286 * g(l, 530.9, 0.0613, 0.0322);
    const Z = 1.217 * g(l, 437, 0.0845, 0.0278) + 0.681 * g(l, 459, 0.0385, 0.0725);
    return [3.2406 * X - 1.5372 * Y - 0.4986 * Z, -0.9689 * X + 1.8758 * Y + 0.0415 * Z, 0.0557 * X - 0.204 * Y + 1.057 * Z];
  });
  const white = [0, 1, 2].map((c) => cmf.reduce((s, m) => s + m[c], 0));
  const data = new Uint16Array(w * h * 4);
  for (let j = 0; j < h; j++) {
    const d = (j / (h - 1)) * maxNm;
    for (let i = 0; i < w; i++) {
      const ct = Math.max(1e-3, i / (w - 1));
      const ctt = Math.sqrt(1 - (1 - ct * ct) / (ior * ior));
      const rs = ((ct - ior * ctt) / (ct + ior * ctt)) ** 2;
      const rp = ((ior * ct - ctt) / (ior * ct + ctt)) ** 2;
      const rgb = [0, 0, 0];
      lambdas.forEach((l, k) => {
        const cd = Math.cos((4 * Math.PI * ior * d * ctt) / l);
        let R = 0;
        for (const r of [rs, rp]) R += (0.5 * (2 * r * (1 - cd))) / (1 + r * r - 2 * r * cd);
        for (let c = 0; c < 3; c++) rgb[c] += R * cmf[k][c];
      });
      const o = (j * w + i) * 4;
      for (let c = 0; c < 3; c++) data[o + c] = THREE.DataUtils.toHalfFloat(clamp(rgb[c] / white[c], 0, 1));
      data[o + 3] = THREE.DataUtils.toHalfFloat(1);
    }
  }
  const t = new THREE.DataTexture(data, w, h, THREE.RGBAFormat, THREE.HalfFloatType);
  t.minFilter = t.magFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
}
