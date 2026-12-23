import * as THREE from 'three';
import { Bag, SkyBake, SunShadow, clamp, lerp, type Uniforms } from '../../core/gpu';
import { Orbit } from '../../core/orbit';
import { defaultLook } from '../../core/post';
import type { Demo, DemoContext, PointerInfo } from '../../core/types';
import { SIDE, cast, type Weather } from './cloth';
import { FINE, createDrape } from './drape';
import { Loom } from './loom';
import { FOOT, MUSE, carve } from './muse';
import { BLUR, ROOM, WEAVES, WORLD, quarry } from './stuff';

/*
 * A veil over a sleeping face, in a dark room with one window.
 *
 * The cloth is simulated, the wrinkles are grown on top of it, and nothing about the
 * face is painted on: you see it because the silk is lying on it. Then it turns to
 * marble, as sculptors have been pretending for four hundred years, and is silk again
 * only where you touch it.
 */

const PLINTH = new THREE.Vector3(1.62, FOOT, 1.3); // half width, top, half depth
const WALL = -2.7;

export function createVelata({ renderer, canvas, twist, calm }: DemoContext): Demo {
  const bag = new Bag();
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(23, 1, 0.5, 40);
  const orbit = new Orbit(camera, {
    target: new THREE.Vector3(0.04, -0.62, 0),
    radius: 8.0,
    yaw: 0.16,
    pitch: 0.05,
    yawRange: 0.95,
    pitchRange: [-0.06, 0.55],
    radiusRange: [4.2, 11.5],
    span: 0.74,
  });
  const look = defaultLook({ exposure: 1.05, aperture: 0.016, maxBlur: 0.012, bloom: 0.035, ao: 0.85, aoRadius: 0.42, vignette: 0.75, grain: 0.024, contrast: 1.42, saturation: 1.26 });
  look.shadowTint.setRGB(1.02, 0.99, 0.965);
  look.highTint.setRGB(1.0, 0.995, 0.985);

  // The air of a closed room: enough to stir the silk now and then, not to blow it about
  const state = { azimuth: -1.12, windX: 0, windZ: -1.5, cling: 0.6, weight: 1, sheen: 1, weave: 0 };

  const muse = carve(renderer, bag);
  const drape = createDrape(bag, muse, PLINTH);
  const shadow = bag.add(new SunShadow(2048, 3.1, 12, 0.075, 0.016));

  const vec3 = (v: [number, number, number]) => new THREE.Vector3(...v);
  const U: Uniforms = {
    ...shadow.uniforms,
    ...drape.uniforms,
    uSun: { value: new THREE.Vector3(0, 1, 0) },
    uSunCol: { value: new THREE.Color(3.5, 3.05, 2.5) },
    uTone: { value: new THREE.Color(1, 1, 1) },
    uTime: { value: 0 },
    uEnv: { value: null },
    uSoft: { value: null },
    uDull: { value: null },
    uDye: { value: vec3(WEAVES[0].dye) },
    uWeft: { value: vec3(WEAVES[0].weft) },
    uFuzz: { value: vec3(WEAVES[0].fuzz) },
    uHem: { value: vec3(WEAVES[0].hem) },
    uGloss: { value: new THREE.Vector4(...WEAVES[0].gloss) },
    uYarn: { value: new THREE.Vector4(...WEAVES[0].yarn) },
    uSheen: { value: 1 },
    uQuarry: { value: quarry(renderer, bag) },
    uGround: { value: vec3(WEAVES[0].stone.ground) },
    uCloud: { value: vec3(WEAVES[0].stone.cloud) },
    uVein: { value: vec3(WEAVES[0].stone.vein) },
    uCut: { value: new THREE.Vector4(...WEAVES[0].stone.cut) },
    uAt: { value: vec3(WEAVES[0].stone.at) },
    uThick: { value: WEAVES[0].thick },
    uPos: { value: null },
    uNrm: { value: null },
    uTurn: { value: 0 },
  };
  const room = bag.add(new SkyBake(renderer, ROOM, { uSun: U.uSun, uTone: U.uTone }, 256));
  const soft = bag.add(new SkyBake(renderer, BLUR, { uRoom: { value: room.cube.texture }, uLobe: { value: 0.17 } }, 64));
  const dull = bag.add(new SkyBake(renderer, BLUR, { uRoom: { value: room.cube.texture }, uLobe: { value: 0 } }, 16));
  U.uEnv.value = room.cube.texture;
  U.uSoft.value = soft.cube.texture;
  U.uDull.value = dull.cube.texture;

  const material = (vertexShader: string, fragment: string, extra: Uniforms = {}, opts: Partial<THREE.ShaderMaterialParameters> = {}) =>
    new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader, fragmentShader: WORLD + fragment, uniforms: { ...U, ...extra }, ...opts });

  // ---- Cloth

  const SHEET_VERT = /* glsl */ `
    precision highp float; precision highp sampler2D; uniform sampler2D uPos,uNrm; uniform float uThick;
    out vec3 vP; out vec3 vT; centroid out vec3 vN; out vec4 vS; out vec2 vUv;
    void main(){ ivec2 i=ivec2(position.xy); const int F=${FINE}; vec4 p=texelFetch(uPos,i,0),n=texelFetch(uNrm,i,0); vec3 t=texelFetch(uPos,ivec2(min(i.x+1,F-1),i.y),0).xyz-texelFetch(uPos,ivec2(max(i.x-1,0),i.y),0).xyz;
      float s=position.z; vP=p.xyz+n.xyz*(s*.5+.5)*mix(uThick,.012,smoothstep(.2,.9,p.w)); vN=n.xyz*s; vT=t; vS=vec4(p.w,n.w*s,s,0.); vUv=position.xy/float(F-1); gl_Position=projectionMatrix*viewMatrix*vec4(vP,1.); }`;
  const sheetMat = material(SHEET_VERT, /* glsl */ `
    in vec3 vP; in vec3 vT; centroid in vec3 vN; in vec4 vS; in vec2 vUv; out vec4 o; uniform vec3 uHem;
    void main(){ vec3 V=normalize(cameraPosition-vP),N=normalize(vN),T=normalize(vT-N*dot(vT,N)+1e-6); if(dot(N,V)<0.) N=normalize(N-1.03*dot(N,V)*V);
      float hollow=clamp(vS.y*.55,0.,1.);
      vec2 e=min(vUv,1.-vUv)*${SIDE.toFixed(1)}; float edge=min(e.x,e.y); float band=smoothstep(.090,.096,edge)*smoothstep(.150,.144,edge)+smoothstep(.170,.174,edge)*smoothstep(.186,.182,edge)+smoothstep(.022,.016,edge);
      // Stone arrives as veins first, and closes up between them
      float s=vS.x,polish=1.,m=step(.5,s); vec3 c=vec3(0.); if(s>.002&&s<.998){ float n=.72*fbm(vP*3.1+4.)+.25*(1.-abs(2.*fbm(vP*2.2)-1.)); m=smoothstep(n-.04,n+.06,s*1.12-.06); }
      if(m<.999){ c=woven(vP,N,T,V,vUv,hollow);
        if(band>.01){ vec3 B=cross(N,T); float tw=.5+.5*sin((e.x<e.y?vUv.y:vUv.x)*2600.); vec3 H=normalize(uSun+V); float sh=sunShadow(vP,N)*gobo(vP),nl=max(dot(N,uSun),0.); vec3 g=uHem*(uSunCol*sh*nl*(.25+2.4*pow(max(dot(N,H),0.),18.))+env(reflect(-V,N),4.4)*1.5+irr(N))*(.55+.6*tw); c=mix(c,g,clamp(band,0.,1.)*.92); } }
      if(m>.001){ vec3 alb=veined(vP+uAt,polish); alb*=1.-.10*clamp(band,0.,1.); vec3 k=marble(vP,N,V,alb,polish,hollow,true); float rim=m*(1.-m)*4.; c=mix(c,k,m)+rim*vec3(.55,.40,.24)*(.25+gobo(vP)); }
      o=vec4(c,1.); }`);
  const sheet = new THREE.Mesh(drape.geometry, sheetMat);
  sheet.frustumCulled = false;
  scene.add(sheet);

  // ---- The bust, the plinth and the wall

  const SOLID_VERT = /* glsl */ `out vec3 vP; out vec3 vN; void main(){ vec4 w=modelMatrix*vec4(position,1.); vP=w.xyz; vN=mat3(modelMatrix)*normal; gl_Position=projectionMatrix*viewMatrix*w; }`;
  const bust = new THREE.Mesh(
    bag.add(muse.mesh),
    material(SOLID_VERT, /* glsl */ `${MUSE}
      in vec3 vP; in vec3 vN; out vec4 o; uniform float uTurn;
      void main(){ vec3 V=normalize(cameraPosition-vP); vec2 e=vec2(.0022,-.0022); vec3 N=normalize(e.xyy*muse(vP+e.xyy)+e.yyx*muse(vP+e.yyx)+e.yxy*muse(vP+e.yxy)+e.xxx*muse(vP+e.xxx)); if(dot(N,V)<0.) N=normalize(N-1.03*dot(N,V)*V);
        float hollow=0.; for(int i=1;i<4;i++){ float h=.035*float(i); hollow+=(h-solid(vP+N*h))*.8/float(i); } hollow=clamp(hollow*7.,0.,1.);
        vec3 c=vec3(0.); if(uTurn<.999) c=bronze(vP,N,V,hollow); if(uTurn>.001){ float polish; vec3 alb=veined(vP*1.1+7.,polish); c=mix(c,marble(vP,N,V,alb,.35,hollow,false),uTurn); } o=vec4(c,1.); }`),
  );
  bust.renderOrder = 1;
  scene.add(bust);

  const slab = new THREE.Mesh(
    block(PLINTH.x, 2.4, PLINTH.z, 0.06).translate(0, PLINTH.y - 2.4, 0),
    material(SOLID_VERT, /* glsl */ `in vec3 vP; in vec3 vN; out vec4 o;
      void main(){ vec3 V=normalize(cameraPosition-vP),N=normalize(vN); float a=fbm(vP*vec3(3.1,3.1,3.1)+2.),f=vnoise(vP*62.),g=vnoise(vP*24.); vec3 alb=mix(vec3(.050,.047,.044),vec3(.085,.080,.073),a)*(.82+.36*f); alb+=.05*smoothstep(.80,.95,vnoise(vP*38.+7.));
        N=normalize(N+(vec3(f,g,vnoise(vP*62.+31.))-.5)*.05); float nl=max(dot(N,uSun),0.); float sh=nl>0.?sunShadow(vP,normalize(vN)):0.; vec3 R=reflect(-V,N); float F=.04+.16*pow(1.-clamp(dot(N,V),0.,1.),5.);
        float ao=clamp(solid(vP+N*.10)*5.+.35,0.,1.); vec3 c=alb*(uSunCol*gobo(vP)*sh*nl+irr(N)*2.2*ao); vec3 H=normalize(uSun+V); c+=uSunCol*gobo(vP)*sh*nl*ggx(max(dot(N,H),0.),.34)*.012; c+=env(R,4.6)*F*ao*.7; o=vec4(c,1.); }`),
  );
  scene.add(slab);

  const wall = new THREE.Mesh(
    new THREE.PlaneGeometry(40, 24).translate(0, 0, WALL),
    material(SOLID_VERT, /* glsl */ `in vec3 vP; in vec3 vN; out vec4 o;
      void main(){ vec2 p=vP.xy; float big=fbm(p*.55+3.),mid=fbm(p*1.6+big*2.),tr=fbm(vec2(p.x*3.4+mid*3.,p.y*4.4+big*4.)); vec3 alb=mix(vec3(.050,.040,.029),vec3(.115,.090,.064),smoothstep(.25,.75,mid*.55+big*.45)); alb*=.80+.40*tr; alb=mix(alb,vec3(.055,.052,.042),smoothstep(.56,.74,fbm(p*.8+19.))*.55); alb*=uTone;
        float e=.02; vec2 q=vec2(p.x*3.4+mid*3.,p.y*4.4+big*4.); vec3 N=normalize(vec3((fbm(q+vec2(e*3.,0.))-tr)*-.35,(fbm(q+vec2(0.,e*3.))-tr)*-.35,.22)); float nl=max(dot(N,uSun),0.); float sh=sunShadow(vP,vec3(0.,0.,1.)); 
        // The next window along throws its own patch on the wall, on whichever side the bust is dark
        float sx=uSun.x<0.?-1.:1.,k=clamp(uSun.y/(abs(uSun.x)+.05),0.,1.1)*sx; vec2 w=vec2(p.x+sx*1.72,0.); w.y=p.y+.10-k*w.x; vec2 ed=smoothstep(vec2(1.02,1.42),vec2(.86,1.22),abs(w)); float pane=ed.x*ed.y*(1.-.75*exp(-sq(w.x/.07)))*(1.-.75*exp(-sq((w.y-.38)/.07)))*(.62+.38*smoothstep(-1.4,1.2,w.y))*smoothstep(.12,.5,abs(uSun.x));
        vec3 c=alb*(uSunCol*(gobo(vP)*sh*nl+pane*.62*(.8+.4*tr)*max(N.z,0.))+irr(vec3(0.,0.,1.))*vec3(1.05,.95,.85)*1.2*(.55+.45*smoothstep(-3.5,2.5,vP.y)));
        // The room goes dark towards its corners, well before the wall gives out
        c*=1.-smoothstep(6.,17.,abs(p.x)); o=vec4(c,1.); }`),
  );
  scene.add(wall);

  const casters = bag.wing();
  const plain = bag.add(new THREE.MeshBasicMaterial({ colorWrite: false, side: THREE.DoubleSide }));
  const casterSheet = new THREE.Mesh(drape.shell, bag.add(new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, side: THREE.DoubleSide, colorWrite: false, uniforms: { uPos: U.uPos }, vertexShader: 'precision highp sampler2D; uniform sampler2D uPos; void main(){ gl_Position=projectionMatrix*viewMatrix*vec4(texelFetch(uPos,ivec2(position.xy),0).xyz,1.); }', fragmentShader: 'out highp vec4 o; void main(){ o=vec4(1.); }' })));
  casterSheet.frustumCulled = false;
  casters.add(casterSheet, new THREE.Mesh(muse.mesh, plain), new THREE.Mesh(slab.geometry, plain));

  bag.defer(() => [bust, slab, wall, sheet].forEach((m) => m.material.dispose()));
  bag.add(slab.geometry);
  bag.add(wall.geometry);

  // ---- Weaves

  const now = { bend: 0, fold: 0, shear: 0, air: 0, friction: 0 };
  const crease = U.uCrease.value as THREE.Vector4;
  const blend = (k: number) => {
    const w = WEAVES[state.weave];
    const to = (u: string, v: number[]) => {
      const a = (U[u].value as THREE.Vector4).toArray();
      (U[u].value as THREE.Vector4).fromArray(a.map((x, i) => lerp(x, v[i], k)));
    };
    to('uDye', w.dye);
    to('uWeft', w.weft);
    to('uFuzz', w.fuzz);
    to('uHem', w.hem);
    to('uGloss', w.gloss);
    to('uYarn', w.yarn);
    to('uGround', w.stone.ground);
    to('uCloud', w.stone.cloud);
    to('uVein', w.stone.vein);
    to('uCut', w.stone.cut);
    to('uAt', w.stone.at);
    U.uThick.value = lerp(U.uThick.value, w.thick, k);
    crease.set(lerp(crease.x, w.crease[0], k), lerp(crease.y, w.crease[1], k), lerp(crease.z, w.crease[2], k), state.cling);
    for (const key of ['bend', 'fold', 'shear', 'air', 'friction'] as const) now[key] = lerp(now[key], w[key], k);
  };
  blend(1);

  // ---- Light

  let baked = NaN;
  const aim = () => {
    const el = 0.7;
    (U.uSun.value as THREE.Vector3).set(Math.sin(state.azimuth) * Math.cos(el), Math.sin(el), Math.cos(state.azimuth) * Math.cos(el));
    shadow.aim(U.uSun.value as THREE.Vector3, new THREE.Vector3(0, -0.8, -0.2));
    if (state.azimuth === baked) return;
    baked = state.azimuth;
    [room, soft, dull].forEach((r) => r.faces());
  };

  // ---- Hands

  const plane = new THREE.Plane();
  const hit = new THREE.Vector3();
  const grip = new THREE.Vector3();
  const goal = new THREE.Vector3();
  const eye = new THREE.Vector3();
  let dragging = false;
  let astray = 0; // seconds it has been off the head
  let unveil = false;
  let stone = twist;

  const air = (): Weather => ({ x: state.windX, y: 0.25 * Math.hypot(state.windX, state.windZ), z: state.windZ, gust: 0.25, cling: state.cling, gravity: 49 * Math.sqrt(state.weight) });
  const fabric = () => ({ ...now, air: now.air / state.weight });
  const loom = bag.add(new Loom(muse.field, { top: PLINTH.y, hx: PLINTH.x, hz: PLINTH.z }, twist, twist || calm, fabric(), air()));
  drape.upload(loom.net);
  drape.settle(renderer, twist || calm ? 240 : 2);

  const put = (p: PointerInfo) => {
    if (p.ray.intersectPlane(plane, hit)) {
      // Pull a little toward the viewer, or the cloth only drags across the face
      const d = Math.min(1.2, hit.distanceTo(grip));
      eye.copy(camera.position).sub(hit).normalize();
      goal.copy(hit).addScaledVector(eye, d * 0.42);
    }
  };

  return {
    scene,
    camera,
    look,
    modes: [
      {
        label: 'Cloth',
        options: WEAVES.map((w) => w.name),
        get: () => state.weave,
        set: (i) => {
          state.weave = i;
        },
      },
    ],
    controls: [
      { kind: 'dial', label: 'Window', get: () => state.azimuth, set: (v) => (state.azimuth = v) },
      { kind: 'pad', label: 'Air', x: { min: -14, max: 14, get: () => state.windX, set: (v) => (state.windX = v) }, y: { min: 14, max: -14, get: () => state.windZ, set: (v) => (state.windZ = v) } },
      { kind: 'wheel', label: 'Weight', ends: ['Air', 'Lead'], min: 0.25, max: 3, get: () => state.weight, set: (v) => (state.weight = v) },
      { kind: 'knob', label: 'Cling', min: 0, max: 1, get: () => state.cling, set: (v) => (state.cling = v) },
      { kind: 'knob', label: 'Sheen', min: 0, max: 2, get: () => state.sheen, set: (v) => (state.sheen = v) },
      {
        kind: 'hold',
        label: 'Unveil',
        set: (on) => {
          unveil = on;
          loom.order({ do: 'lift', on });
        },
      },
    ],
    twist: {
      get: () => stone,
      set: (on) => {
        stone = on;
        loom.order({ do: 'petrify', on });
      },
    },
    params: [
      { key: 'cloth', get: () => WEAVES[state.weave].name.toLowerCase() },
      { key: 'stone', get: () => WEAVES[state.weave].stone.name.toLowerCase() },
      { key: 'petrified', get: () => loom.petrified, digits: 2 },
      { key: 'speed', get: () => loom.speed, digits: 2 },
      { key: 'windX', get: () => state.windX, set: (v) => (state.windX = v), min: -14, max: 14, digits: 1 },
      { key: 'windZ', get: () => state.windZ, set: (v) => (state.windZ = v), min: -14, max: 14, digits: 1 },
      { key: 'weight', get: () => state.weight, set: (v) => (state.weight = v), min: 0.25, max: 3, digits: 2 },
      { key: 'cling', get: () => state.cling, set: (v) => (state.cling = v), min: 0, max: 1, digits: 2 },
      { key: 'sheen', get: () => state.sheen, set: (v) => (state.sheen = v), min: 0, max: 2, digits: 2 },
      { key: 'window', get: () => Math.atan2(Math.sin(state.azimuth), Math.cos(state.azimuth)), set: (v) => (state.azimuth += Math.atan2(Math.sin(v - state.azimuth), Math.cos(v - state.azimuth))), min: -3.14, max: 3.14, digits: 2 },
    ],
    update(dt, t) {
      U.uTime.value = t;
      blend(1 - Math.exp(-dt * 5));
      U.uSheen.value = state.sheen;
      orbit.step(dt);
      aim();

      if (dragging) {
        grip.lerp(goal, 1 - Math.exp(-dt * 16));
        loom.order({ do: 'hold', at: [grip.x, grip.y, grip.z] });
      }
      // If it has been pulled right off, give them time to look, and put it back
      astray = loom.top < 0 && !dragging && !unveil ? astray + dt : 0;
      if (astray > 5) {
        astray = 0;
        loom.order({ do: 'lift', on: true });
        loom.order({ do: 'lift', on: false });
      }

      loom.step(dt, t, fabric(), air());
      if (loom.news) {
        drape.upload(loom.net);
        drape.settle(renderer);
      }
      U.uPos.value = drape.pos;
      U.uNrm.value = drape.nrm;
      shadow.render(renderer, casters);

      look.focus = orbit.distance - 0.42;
      look.exposure = lerp(1.15, 0.86, loom.petrified);
      U.uTurn.value = loom.petrified;
    },
    pointer(p) {
      if (p.type === 'down') {
        const c = cast(loom.net, p.ray.origin, p.ray.direction);
        if (!c) return false;
        loom.order({ do: 'grab', i: c.i, j: c.j });
        grip.copy(p.ray.origin).addScaledVector(p.ray.direction, c.t);
        plane.setFromNormalAndCoplanarPoint(camera.getWorldDirection(eye).negate(), grip);
        goal.copy(grip);
        dragging = true;
        canvas.dataset.cursor = 'grab';
        return true;
      }
      if (p.type === 'up') {
        dragging = false;
        loom.order({ do: 'drop' });
        return true;
      }
      if (dragging) put(p);
      else if (cast(loom.net, p.ray.origin, p.ray.direction)) canvas.dataset.cursor = 'grab';
      else delete canvas.dataset.cursor;
      return dragging;
    },
    orbit: (dx, dy) => orbit.drag(dx, dy),
    zoom: (d) => orbit.zoom(d),
    resize: (a) => orbit.resize(a),
    dispose: () => {
      delete canvas.dataset.cursor;
      bag.dispose();
    },
  };
}

/** A box whose edges have been rubbed round. Stands on its base. */
function block(hx: number, h: number, hz: number, r: number) {
  const n = 14;
  const g = new THREE.BoxGeometry(2, 2, 2, n, n, n);
  const p = g.getAttribute('position');
  const m = g.getAttribute('normal');
  const half = [hx, h / 2, hz];
  const v = [0, 0, 0];
  const q = [0, 0, 0];
  for (let i = 0; i < p.count; i++) {
    v[0] = p.getX(i);
    v[1] = p.getY(i);
    v[2] = p.getZ(i);
    let l = 0;
    for (let k = 0; k < 3; k++) {
      // The outer four rows go to the rounding, the rest spread over the flat
      const s = Math.abs(v[k]) * (n / 2);
      const e = n / 2 - 4;
      const d = s <= e ? (s / e) * (half[k] - r) : half[k] - r + r * Math.tan(((s - e) / 4) * (Math.PI / 4));
      v[k] = Math.sign(v[k]) * d;
      q[k] = clamp(v[k], -(half[k] - r), half[k] - r);
      l += (v[k] - q[k]) ** 2;
    }
    l = Math.sqrt(l) || 1;
    p.setXYZ(i, q[0] + ((v[0] - q[0]) / l) * r, q[1] + ((v[1] - q[1]) / l) * r + h / 2, q[2] + ((v[2] - q[2]) / l) * r);
    m.setXYZ(i, (v[0] - q[0]) / l, (v[1] - q[1]) / l, (v[2] - q[2]) / l);
  }
  return g;
}
