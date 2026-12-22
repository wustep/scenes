import * as THREE from 'three';
import { clamp, lerp, smooth, type Uniforms } from '../../core/gpu';
import { LIGHTS, VIEW } from './street';

/*
 * Koi, for when the street has water in it. One mesh, swum by the vertex shader.
 *
 * Each has a round of its own to swim, and steers after it like something with weight.
 * They have been fed by hand before, so a finger on the glass brings them over.
 */

const lookup = (table: [number, number][], s: number) => {
  for (let i = 1; i < table.length; i++)
    if (s <= table[i][0]) {
      const [a, b] = [table[i - 1], table[i]];
      const t = (s - a[0]) / (b[0] - a[0]);
      return a[1] + (b[1] - a[1]) * (t * t * (3 - 2 * t));
    }
  return table[table.length - 1][1];
};
const TALL: [number, number][] = [[0, 0.012], [0.05, 0.055], [0.14, 0.098], [0.3, 0.132], [0.45, 0.135], [0.62, 0.108], [0.8, 0.062], [0.92, 0.043], [1, 0.003]];
const BROAD: [number, number][] = [[0, 0.018], [0.05, 0.05], [0.14, 0.083], [0.3, 0.105], [0.45, 0.1], [0.62, 0.075], [0.8, 0.036], [0.92, 0.015], [1, 0.001]];

type P3 = [number, number, number];

/** position: along the body, up, across. part: which piece, and where on it. */
export function koiGeometry() {
  const pos: number[] = [];
  const nrm: number[] = [];
  const part: number[] = [];
  const idx: number[] = [];
  const grid = (nu: number, nv: number, kind: number, at: (u: number, v: number) => P3) => {
    const base = pos.length / 3;
    const e = 1e-3;
    for (let j = 0; j <= nv; j++)
      for (let i = 0; i <= nu; i++) {
        const [u, v] = [i / nu, j / nv];
        const [a, b, c, d] = [at(Math.min(1, u + e), v), at(Math.max(0, u - e), v), at(u, v + e), at(u, v - e)];
        const [ax, ay, az] = [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
        const [bx, by, bz] = [c[0] - d[0], c[1] - d[1], c[2] - d[2]];
        const n = [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
        const k = (kind === 0 ? -1 : 1) / (Math.hypot(...n) || 1);
        pos.push(...at(u, v));
        nrm.push(n[0] * k, n[1] * k, n[2] * k);
        part.push(kind, u, v);
      }
    for (let j = 0; j < nv; j++)
      for (let i = 0; i < nu; i++) {
        const a = base + j * (nu + 1) + i;
        idx.push(a, a + 1, a + nu + 1, a + 1, a + nu + 2, a + nu + 1);
      }
  };
  // Body: ovals, a little flatter on top
  grid(64, 36, 0, (u, v) => {
    const a = v * Math.PI * 2;
    const c = Math.cos(a);
    const s = Math.sin(a);
    return [u, c * lookup(TALL, u) * (c > 0 ? 0.92 : 1) - 0.012 * smooth(0.25, 0, u), Math.sign(s) * Math.pow(Math.abs(s), 0.86) * lookup(BROAD, u)];
  });
  // Tail: two long lobes
  grid(22, 26, 1, (u, v) => {
    const w = v * 2 - 1;
    const reach = 0.13 + 0.17 * Math.pow(Math.abs(w), 1.4);
    return [0.915 + u * (reach + 0.055), w * (0.036 + 0.175 * Math.pow(u, 0.9)), 0];
  });
  // Dorsal and anal fins
  grid(26, 10, 2, (u, v) => {
    const x = 0.3 + u * 0.36;
    return [x + v * 0.07, lookup(TALL, x) * 0.88 + v * 0.1 * Math.pow(1 - u, 0.45) * smooth(0, 0.1, u + 0.05), 0];
  });
  grid(10, 8, 2, (u, v) => {
    const x = 0.76 + u * 0.09;
    return [x + v * 0.06, -lookup(TALL, x) * 0.9 - v * 0.09 * (1 - u * 0.6), 0];
  });
  // Paired fins, held out like oars
  for (const side of [-1, 1]) {
    grid(12, 12, side * 3, (u, v) => {
      const a = -0.35 + v * 1.25;
      const r = 0.17 * u * (0.75 + 0.35 * Math.sin(v * Math.PI));
      return [0.19 + Math.sin(a) * r, -0.062 - r * 0.42, side * (0.07 + Math.cos(a) * r * 0.9)];
    });
    grid(9, 9, side * 3, (u, v) => {
      const a = v * 1.15;
      const r = 0.1 * u * (0.75 + 0.35 * Math.sin(v * Math.PI));
      return [0.47 + Math.sin(a) * r, -0.105 - r * 0.5, side * (0.045 + Math.cos(a) * r * 0.7)];
    });
  }
  // Two pairs of whiskers at the corners of the mouth
  for (const side of [-1, 1])
    for (const [x, y, l] of [[0.022, -0.028, 0.055], [0.034, -0.034, 0.035]] as P3[])
      grid(10, 5, 4, (u, v) => {
        const a = v * Math.PI * 2;
        const r = 0.0032 * (1 - 0.75 * u);
        return [x + u * l * 0.75 + Math.cos(a) * r * 0.5, y - u * l * (0.55 + 0.35 * u) + Math.cos(a) * r, side * (0.024 + u * l * 0.5) + Math.sin(a) * r];
      });
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('part', new THREE.Float32BufferAttribute(part, 3));
  g.setIndex(idx);
  return g;
}

export const SCHOOL = 7;

/** Length in metres, tail beats, its phase, climb. Then which pattern, and a seed for it. */
export const KOI: { body: [number, number, number, number]; look: [number, number] }[] = [
  { body: [2.5, 3.1, 0, 0.02], look: [0, 0.13] },
  { body: [2.1, 3.6, 2, -0.03], look: [2, 0.4] },
  { body: [2.9, 2.6, 4, 0.03], look: [1, 0.71] },
  { body: [1.8, 4, 1, 0], look: [0, 0.55] },
  { body: [2.3, 3.3, 5, 0.02], look: [3, 0.27] },
  { body: [2, 3.7, 3, -0.02], look: [0, 0.93] },
  { body: [2.6, 2.9, 6, 0], look: [1, 0.35] },
];

/** Middle of each round, how wide and how deep it is, how high they swim, and where on it they begin: side on, for the most part. */
const ROUNDS = [
  [-0.6, 6.2, 2.3, 1.5, 3.25, 0.9],
  [1.2, 8.4, 2.5, 2.2, 2.55, 3.2],
  [0.2, 10.5, 3.4, 2.6, 2.2, 4.4],
  [-1.4, 12.5, 3, 3, 3.1, 7.8],
  [1.6, 15, 3.6, 4, 2.3, 10.1],
  [0, 18, 4.2, 4, 1.4, 12.4],
  [-0.5, 22, 4.4, 5, 2.7, 14.7],
];
/** Where to come from when there is something to eat: a side, a height, and from behind. */
const PLACES = [[-0.9, 0.03, 0.42], [0.86, -0.07, 0.5], [-0.2, 0.12, 0.97], [0.45, -0.24, 0.85]];
const turnTo = (a: number, b: number) => ((((b - a + Math.PI) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)) - Math.PI;

interface Koi { i: number; x: number; y: number; z: number; turn: number; speed: number; phase: number; bend: number; climb: number; place: number }

export class School {
  private readonly koi: Koi[] = KOI.map((k, i) => ({ i, x: 0, y: 0, z: 0, turn: 0, speed: 0.4, phase: k.body[2], bend: 0, climb: 0, place: -1 }));
  /** Set this to false and they start their rounds afresh. */
  awake = false;
  private hunger = 0;
  private readonly food = new THREE.Vector3();

  private round(i: number, t: number, level: number) {
    const s = i % 2 ? -1 : 1;
    const [cx, cz, rx, rz, y, from] = ROUNDS[i];
    const a = t * (0.105 + i * 0.011) * s + from;
    return { x: cx + Math.cos(a) * rx, y: Math.min(y + 0.18 * Math.sin(t * 0.4 + i * 2), level - 0.45), z: cz + Math.sin(a) * rz, turn: Math.atan2(Math.cos(a) * rz * s, -Math.sin(a) * rx * s) };
  }

  /** A finger on the glass, seen through it at this point in the water. */
  call(at: THREE.Vector3) {
    if (this.hunger <= 0) {
      // The nearest few, each to the place it can reach most easily
      const near = [...this.koi].sort((a, b) => Math.hypot(a.x - at.x, a.z - at.z) - Math.hypot(b.x - at.x, b.z - at.z));
      const free = PLACES.map((_, k) => k);
      near.forEach((f, k) => {
        f.place = -1;
        if (k >= PLACES.length) return;
        free.sort((a, b) => Math.hypot(at.x + PLACES[a][0] * 2 - f.x, at.z + PLACES[a][2] * 2 - f.z) - Math.hypot(at.x + PLACES[b][0] * 2 - f.x, at.z + PLACES[b][2] * 2 - f.z));
        f.place = free.shift()!;
      });
    }
    this.hunger = 2.2;
    this.food.copy(at);
  }
  step(dt: number, t: number, level: number) {
    this.hunger -= dt;
    for (const f of this.koi) {
      const [length, beat, , lift] = KOI[f.i].body;
      const home = this.round(f.i, t + 1.1, level);
      if (!this.awake) Object.assign(f, this.round(f.i, t, level));
      const eager = this.hunger > 0 && f.place >= 0;
      let { x: wx, y: wy, z: wz } = home;
      let face = home.turn;
      if (eager) {
        // Its nose goes to the finger, so the rest of it has to stop short
        const [px, py, pz] = PLACES[f.place];
        const back = length * 0.42 + 0.1 + 0.05 * Math.sin(t * 2.3 + f.i * 2);
        wx = this.food.x + px * back;
        wy = Math.min(this.food.y + py * length * 0.5, level - 0.3);
        wz = this.food.z + pz * back;
        face = Math.atan2(-pz, -px);
      }
      const dx = wx - f.x;
      const dz = wz - f.z;
      const far = Math.hypot(dx, dz);
      const there = smooth(0.75, 0.2, far);
      const way = turnTo(f.turn, Math.atan2(dz, dx));
      const off = eager ? way * (1 - there) + turnTo(f.turn, face) * there : far > 0.15 ? way : turnTo(f.turn, face);
      const nimble = eager ? 2.6 : 1.1;
      const rate = clamp(off * (eager ? 2.4 : 1.4), -nimble, nimble);
      f.turn += rate * dt;
      const want = clamp(far * (eager ? 1.5 : 0.55), eager ? 0 : 0.12, eager ? 2.5 : 1.3) * Math.max(0.12, Math.cos(off));
      f.speed += (want - f.speed) * (1 - Math.exp(-dt * (want > f.speed ? 2.2 : 3.2)));
      f.x += Math.cos(f.turn) * f.speed * dt;
      f.z += Math.sin(f.turn) * f.speed * dt;
      const rise = clamp((wy - f.y) * 1.5, -0.7, 0.7);
      f.y += rise * dt;
      f.climb += (clamp((rise / (f.speed + 0.35)) * 0.7, -0.45, 0.45) + lift - f.climb) * (1 - Math.exp(-dt * 3));
      f.bend += (clamp(-rate * 0.2, -0.34, 0.34) - f.bend) * (1 - Math.exp(-dt * 4));
      f.phase += dt * (beat * (0.62 + 0.5 * f.speed) + Math.abs(rate) * 1.4);
      // They are too heavy to swim through each other
      for (const g of this.koi) {
        if (g === f) continue;
        const [ox, oy, oz] = [f.x - g.x, f.y - g.y, f.z - g.z];
        const gap = Math.hypot(ox, oy * 2.4, oz) + 1e-3;
        const room = (length + KOI[g.i].body[0]) * 0.17;
        if (gap > room) continue;
        const push = ((room - gap) / gap) * dt * 1.6;
        f.x += ox * push;
        f.y += (oy || 0.05) * push * 1.4;
        f.z += oz * push;
      }
    }
    this.awake = true;
  }

  /** Fins are clear, so the far fish go down first. */
  put(way: THREE.Vector4[], body: THREE.InstancedBufferAttribute, look: THREE.InstancedBufferAttribute) {
    [...this.koi].sort((a, b) => b.z - a.z).forEach((f, k) => {
      const kind = KOI[f.i];
      way[k].set(f.x, f.y, f.z, f.turn);
      body.setXYZW(k, kind.body[0], f.bend, f.phase, f.climb);
      look.setXYZ(k, kind.look[0], kind.look[1], lerp(0.6, 1.25, clamp(f.speed / 1.6)));
    });
    body.needsUpdate = look.needsUpdate = true;
  }
}

export function koiMaterial(uniforms: Uniforms) {
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    side: THREE.DoubleSide,
    transparent: true,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor,
    blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    uniforms,
    vertexShader: /* glsl */ `
      ${VIEW}
      in vec3 part,aLook; in vec4 aFish; uniform vec4 uWay[${SCHOOL}]; out vec3 vP,vPart,vB,vN,vTail; flat out vec2 vLook;
      float sway(float s,float ph){ return aLook.z*((.012+.085*s*s+.05*smoothstep(1.,1.25,s))*sin(5.2*s-ph)+.018*sin(-ph+.6)*(1.-smoothstep(0.,.3,s)))+aFish.y*(sq(max(s-.22,0.))-.10*(1.-smoothstep(0.,.34,s))); }
      vec3 swim(vec3 p,float ph){ p.z+=sway(p.x,ph); float k=abs(part.x);
        if(k>2.5&&k<3.5) p.y+=.035*part.y*sin(ph*.5+part.z*2.+part.x); if(abs(k-1.)<.5) p.z+=.05*part.y*sin(ph-6.6-abs(part.z-.5)*2.6); if(abs(k-2.)<.5) p.z+=.025*part.z*sin(ph-p.x*9.); return p; }
      void main(){ vec4 w=uWay[gl_InstanceID]; float ph=aFish.z; vec3 p=swim(position,ph); vB=position; vPart=part; vLook=aLook.xy;
        vec2 h=vec2(cos(w.w),sin(w.w)); vec3 fwd=normalize(vec3(h.x,aFish.w,h.y)),side=normalize(vec3(-h.y,0.,h.x)),up=cross(side,fwd); if(up.y<0.) up=-up; vP=w.xyz+(-(p.x-.42)*fwd+p.y*up+p.z*side)*aFish.x;
        // The body bends sideways as it swims, and its normals lean with it
        float lean=(sway(position.x+.01,ph)-sway(position.x-.01,ph))/.02; vec3 m=vec3(normal.x-lean*normal.z,normal.yz); vN=-m.x*fwd+m.y*up+m.z*side; vTail=-fwd+side*lean;
        vec3 v=vP-uEye; vec3 c=vec3(dot(v,uRt),dot(v,uUp),dot(v,uFw)); c.xy*=1.27; gl_Position=vec4(c.xy/uHalf,c.z*1.002-.4,max(c.z,.01)); }`,
    fragmentShader: /* glsl */ `
      ${VIEW}${LIGHTS}
      in vec3 vP,vPart,vB,vN,vTail; flat in vec2 vLook; uniform float uSoftLine; out vec4 o;
      // Scales lie like roof tiles. Finds the one on top: where we are on it, and how close to its edge.
      vec3 tile(vec2 g){ vec3 r=vec3(0.,0.,.74); float best=1e9; vec2 i0=floor(g); for(int y=-1;y<=1;y++) for(int x=-2;x<=1;x++){ vec2 i=i0+vec2(x,y),c=i+vec2(.5+.5*mod(i.y,2.),.5),e=g-c; float d=length(e*vec2(.74,.92)); if(d<.74&&c.x<best){ best=c.x; r=vec3(e,d); } } return r; }
      // Light focused by the ripples overhead, a web about a hand wide, split very slightly into colours
      vec3 web(vec2 q){ q*=2.1; float t=uTime*.6; vec3 a=vec3(caustic(q,t),caustic(q+.012,t),caustic(q+.024,t)); return smoothstep(vec3(.008),vec3(.50),a)*1.5+a*.5; }
      void main(){
        vec3 v=normalize(uEye-vP),n=normalize(vN); float s=vB.x,kind=abs(vPart.x); if(kind>.5&&dot(n,v)<0.) n=-n; vec3 t=normalize(vTail-n*dot(vTail,n)),b=cross(n,t);
        vec3 L=roadLight(vP.x,vP.z+4.)*1.7,A=wallLight(0.,vP.z+3.,vP.y+3.),B=wallLight(1.,vP.z+3.,vP.y+3.); vec3 ca=web(vP.xz+vP.y*vec2(.42,.30));
        float skin=smoothstep(.155,.20,s)*smoothstep(1.,.92,s); vec3 k=vec3(0.,0.,.4); float fine=0.;
        if(kind<.5){ vec2 g=vec2(s*44.,vPart.z*40.); fine=skin*smoothstep(.55,.18,max(fwidth(g.x),fwidth(g.y))); k=tile(g); }
        // Colour changes at the edge of a scale, not across it
        float sc=s-k.x/44.*skin; vec3 white=vec3(.88,.84,.77),red=vec3(.92,.085,.006),ink=vec3(.014,.014,.019),gold=vec3(.98,.50,.055);
        float n1=fbm(vec3(sc*4.6+vLook.y*17.,vB.y*9.+vLook.y*3.,vB.z*9.)),n2=fbm(vec3(sc*6.+vLook.y*31.,vB.y*11.,vB.z*11.+4.)); float back=smoothstep(-.06,.03,vB.y+.03*(n2-.5));
        vec3 col=vLook.x<.5?mix(white,red,smoothstep(.50,.52,n1+.10*back-.04)*back):vLook.x<1.5?mix(mix(white,red,smoothstep(.47,.49,n1+.06*back)*back),ink,smoothstep(.60,.62,n2+.04*back)):vLook.x<2.5?gold*(.75+.5*n2):mix(ink*1.6,red,smoothstep(.50,.53,n1));
        float a=1.,metal=.10,shade=1.;
        if(kind<.5){
          // Each scale tilts up toward the tail and shades the root of the next
          col*=mix(1.,mix(.74,1.06,smoothstep(-.55,.30,k.x))*(1.-.42*smoothstep(.655,.735,k.z)),fine*mix(.95,.62,step(vLook.x,1.5))); n=normalize(n+(t*(k.x*.17-.05)+b*k.y*.13)*fine); metal=mix(.08,.20,skin);
          float belly=smoothstep(-.03,-.10,vB.y); col=mix(col,mix(col,white,.5),belly*step(vLook.x,1.5)); 
          // Head: gill plate, mouth, nostril, eye
          float gill=s-.158-.034*cos(vB.y*21.),in_=smoothstep(.085,.05,abs(vB.y+.01)); shade*=1.-.62*in_*smoothstep(.012,.0,abs(gill))*step(-.002,gill); n=normalize(n+t*in_*exp(-gill*gill*2400.)*.7*sign(gill+.001)); shade*=1.-.5*smoothstep(.005,.0,abs(vB.y+.018-s*.22))*smoothstep(.038,.02,s);
          vec2 e=vec2(s-.077,vB.y-.020); float er=length(e*vec2(1.,1.12)),ey=step(.018,abs(vB.z)); vec3 iris=mix(vec3(.75,.48,.12),vec3(.25,.13,.03),smoothstep(.008,.0145,er)); vec3 eye_=mix(vec3(.004),iris,smoothstep(.0072,.0082,er)); float em=smoothstep(.0155,.0140,er)*ey; col=mix(col,eye_,em); metal=mix(metal,.55,em); shade*=1.-.55*ey*smoothstep(.021,.0155,er)*(1.-em); if(em>.5) n=normalize(n+(t*e.x+b*e.y)*46.);
        } else if(kind<3.5) {
          float across=kind<1.5||kind>2.5?vPart.z:vPart.y,u=kind>1.5&&kind<2.5?vPart.z:vPart.y; float rn=kind<1.5?34.:kind<2.5?26.:15.; float ray=abs(fract(across*rn+.08*sin(u*9.))-.5)*2.; float bone=smoothstep(.72,.96,ray)*(1.-.55*u); 
          float edge=1.-.045*(1.-ray)-.04*sin(across*rn*.9)-.02*sin(across*rn*2.1); a=mix(.88,.20,smoothstep(.0,.85,u))+.34*bone; a*=smoothstep(edge,edge-.05,u); col=mix(col,vec3(.93,.90,.86),.30+.45*u*step(vLook.x,1.5)); shade=.75+.5*bone; n=normalize(n+b*(fract(across*rn)-.5)*.5); metal=.05;
        } else { col=mix(white,red,.25); metal=.05; }
        // Neon pours through the surface above and breaks into moving lines. The walls glow from either side.
        float top=.5+.5*n.y; vec3 light=L*(.05+.62*top*top+4.2*ca*max(n.y*.62+.38,0.))+(A*sq(max(.5-.5*n.x,0.))+B*sq(max(.5+.5*n.x,0.)))*(.22+.72*top)+vec3(.003,.012,.015);
        vec3 c=col*light*3.1*shade; if(kind>.5) c+=col*(A*.7+B*.7+L*(.5+2.4*ca))*.85*(1.-.5*vPart.y);
        vec3 r=reflect(-v,n); float F=pow(1.-clamp(dot(n,v),0.,1.),5.); float ov=caustic((vP.xz+r.xz*1.6)*.9,uTime*.5);
        vec3 seen=roadLight(vP.x+r.x*2.5,vP.z+4.+r.z*2.5)*smoothstep(-.1,.8,r.y)*(.8+7.*ov)+mix(A,B,smoothstep(-.2,.2,r.x))*(.25+abs(r.x))*smoothstep(-.7,.2,r.y)+vec3(.003,.012,.015);
        c+=seen*mix(vec3(1.),.35+col,.55)*(metal*(.6+.7*fine*smoothstep(-.4,.5,k.x))+.75*F)*2.6*shade;
        float d=length(vP-uEye); vec3 thru=exp(-d*vec3(.070,.036,.032)); c=c*thru+L*vec3(.10,.14,.15)*(1.-thru);
        vec2 px=gl_FragCoord.xy*uPxl; float w=1.-smoothstep(-uSoftLine,uSoftLine,px.y-shore(px.x/uAspect)); a*=w*smoothstep(1.4,2.6,d); if(a<.004) discard; o=vec4(c*a,a); }`,
  });
}
