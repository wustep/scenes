import * as THREE from 'three';
import { Pass, type Bag } from '../../core/gpu';
import type { Field } from './cloth';

/*
 * The figure under the cloth: a bust, written down as one distance function.
 *
 * The graphics card fills a grid with distances once. The cloth collides with that
 * grid, the wrinkles press against it, and the mesh you see when the cloth is lifted
 * is cut from it. Fine work like the eyelids is too small for the grid, so the
 * fragment shader asks the function itself.
 */

export const MUSE = /* glsl */ `
float smin(float a,float b,float k){ float h=max(k-abs(a-b),0.)/k; return min(a,b)-h*h*k*.25; }
float smax(float a,float b,float k){ return -smin(-a,-b,k); }
float ell(vec3 p,vec3 r){ float a=length(p/r),b=length(p/(r*r)); return a*(a-1.)/max(b,1e-4); }
float rod(vec3 p,vec3 a,vec3 b,float ra,float rb){ vec3 d=b-a,q=p-a; float t=clamp(dot(q,d)/dot(d,d),0.,1.); return length(q-d*t)-mix(ra,rb,t); }
// Chin to crown is 1.2. x to the side, y up, z out of the face.
float head(vec3 p){
  vec3 q=vec3(sqrt(p.x*p.x+2e-5),p.yz);
  float d=ell(p-vec3(0.,.19,-.07),vec3(.375,.415,.470));                      // skull
  d=smin(d,ell(p-vec3(0.,-.07,.105),vec3(.310,.445,.325)),.14);               // mask of the face
  d=smin(d,ell(p-vec3(0.,.24,.185),vec3(.270,.20,.225)),.12);                 // forehead
  d=smin(d,rod(q,vec3(.225,-.17,.02),vec3(.080,-.440,.262),.105,.095),.14);   // jaw
  d=smin(d,ell(p-vec3(0.,-.465,.350),vec3(.085,.075,.078)),.11);              // chin
  d=smin(d,ell(q-vec3(.170,-.115,.262),vec3(.115,.125,.110)),.12);            // cheeks
  d=smin(d,rod(q,vec3(.045,.105,.392),vec3(.215,.118,.290),.024,.020),.085);  // brow
  d=smax(d,-ell(q-vec3(.128,.030,.462),vec3(.080,.050,.082)),.085);           // sockets
  d=smin(d,ell(q-vec3(.130,.000,.312),vec3(.088,.066,.076)),.030);            // lids, closed
  { vec3 e=q-vec3(.130,-.036,.372); float line=length(vec2(e.y+.004-2.1*e.x*e.x,e.z*.20))-.0042; d=smax(d,-max(line,abs(e.x)-.074),.012); }
  float nose=rod(p,vec3(0.,.115,.400),vec3(0.,-.140,.492),.030,.040);
  nose=smin(nose,length(p-vec3(0.,-.150,.490))-.047,.025); nose=smin(nose,ell(q-vec3(.043,-.168,.442),vec3(.032,.028,.040)),.024);
  d=smin(d,nose,.055);
  d=smax(d,-ell(q-vec3(.022,-.199,.468),vec3(.012,.013,.020)),.012);
  d=smin(d,ell(p-vec3(0.,-.312,.318),vec3(.140,.125,.112)),.085);             // around the mouth
  d=smax(d,-rod(p,vec3(0.,-.212,.460),vec3(0.,-.262,.456),.008,.012),.022);
  float up=ell(q-vec3(.030,-.289-.16*q.x,.417),vec3(.066,.024,.036)),lo=ell(p-vec3(0.,-.346+1.1*p.x*p.x,.413),vec3(.080,.031,.038));
  d=smin(d,smin(up,lo,.006),.020);
  { float line=length(vec2(p.y+.3165-.50*q.x*q.x+.009*exp(-q.x*q.x*900.),(p.z-.453)*.30))-.0042; d=smax(d,-max(line,q.x-.094),.012); }
  d=smax(d,-ell(p-vec3(0.,-.404,.440),vec3(.060,.016,.024)),.034);
  d=smin(d,ell(q-vec3(.348,-.045,-.05),vec3(.028,.100,.058)),.03);            // ears
  // Hair: parted in the middle, drawn back over the ears into a knot
  float hair=ell(p-vec3(0.,.205,-.095),vec3(.432,.452,.512));
  hair=smax(hair,p.z-(.40-.30*q.x-1.6*q.x*q.x)+(.315-1.1*q.x*q.x-p.y)*.85,.045);
  hair=smax(hair,-(p.y+.15+.55*(p.z+.10)),.09);
  float a=atan(q.x,p.y-.02),s=smoothstep(.0,.10,q.x); hair+=(.011*sin(a*17.+p.z*7.+1.2*sin(p.z*6.+a*3.))+.004*sin(a*41.+p.z*15.))*s;
  hair=smax(hair,-(length(vec2(p.x,(p.y-.66)*.16))-.004),.018);
  float knot=ell(p-vec3(0.,.10,-.60),vec3(.205,.185,.165))+.013*sin(atan(p.x,p.y-.10)*2.+length(p.xy-vec2(0.,.10))*52.); hair=smin(hair,knot,.06);
  return smin(d,hair,.014);
}
// Bowed, and turned a little aside
const vec3 NECK=vec3(0.,-.34,-.12);
vec3 pose(vec3 p){ p-=NECK; float a=-.24,b=.13,c=.16; p.xz=mat2(cos(c),-sin(c),sin(c),cos(c))*p.xz; p.xy=mat2(cos(b),sin(b),-sin(b),cos(b))*p.xy; p.yz=mat2(cos(a),sin(a),-sin(a),cos(a))*p.yz; return p+NECK; }
float muse(vec3 p){
  float d=p.y>-1.05?head(pose(p)):length(p-vec3(0.,.1,0.))-.8; vec3 q=vec3(sqrt(p.x*p.x+4e-4),p.yz);
  float n=rod(p,vec3(0.,-.30,-.06),vec3(0.,-.82,-.20),.170,.200);
  n=smin(n,rod(q,vec3(.19,-.24,-.12),vec3(.050,-.80,.040),.034,.030),.12);
  d=smin(d,n,.09);
  float t=ell(p-vec3(0.,-1.28,-.16),vec3(.64,.56,.33)); t=smin(t,rod(q,vec3(.08,-.76,-.22),vec3(.70,-.985,-.19),.13,.165),.24);
  t=smin(t,rod(q,vec3(.055,-.845,.070),vec3(.36,-.835,.055),.014,.018),.13); t=smin(t,rod(q,vec3(.36,-.835,.055),vec3(.62,-.88,-.06),.018,.016),.13);
  t=smax(t,-ell(p-vec3(0.,-.815,.115),vec3(.040,.045,.045)),.07);
  // Cut off the way a sculptor does it, on a turned foot
  t=smax(t,ell(p-vec3(0.,-.90,-.12),vec3(.80,.66,.60)),.05);
  d=smin(d,t,.11);
  float r=length(p.xz-vec2(0.,-.12)),y=p.y+1.62; float foot=max(r-(.17+.13*exp(-y*y*50.)+.17*exp(-(y+.24)*(y+.24)*160.)),abs(p.y+1.66)-.22)-.012;
  return smin(d,foot,.04);
}
`;

const STEP = 0.025;
const LOW = new THREE.Vector3(-0.98, -1.94, -0.98);
const SIZE = [80, 108, 66] as const;
export const FOOT = -1.88; // where the bust stands

export interface Muse {
  field: Field;
  texture: THREE.Data3DTexture;
  /** Corner of the grid, and one over its extent, for the texture lookup. */
  low: THREE.Vector3;
  span: THREE.Vector3;
  mesh: THREE.BufferGeometry;
}

export function carve(renderer: THREE.WebGLRenderer, bag: Bag): Muse {
  const [nx, ny, nz] = SIZE;
  const across = 11;
  const down = Math.ceil(nz / across);
  const target = new THREE.WebGLRenderTarget(nx * across, ny * down, { type: THREE.FloatType, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
  const pass = new Pass(/* glsl */ `
    precision highp float; out vec4 o; ${MUSE}
    void main(){ ivec2 i=ivec2(gl_FragCoord.xy),t=i/ivec2(${nx},${ny}),c=i-t*ivec2(${nx},${ny}); int z=t.y*${across}+t.x;
      o=vec4(muse(vec3(${LOW.x.toFixed(3)},${LOW.y.toFixed(3)},${LOW.z.toFixed(3)})+vec3(c,z)*${STEP}),0.,0.,1.); }`);
  pass.render(renderer, target);
  const raw = new Float32Array(target.width * target.height * 4);
  renderer.readRenderTargetPixels(target, 0, 0, target.width, target.height, raw);
  renderer.setRenderTarget(null);
  pass.dispose();
  target.dispose();

  const grid = new Float32Array(nx * ny * nz);
  const half = new Uint16Array(grid.length);
  for (let z = 0, k = 0; z < nz; z++) {
    const ox = (z % across) * nx;
    const oy = Math.floor(z / across) * ny;
    for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++, k++) {
      grid[k] = raw[((oy + y) * nx * across + ox + x) * 4];
      half[k] = THREE.DataUtils.toHalfFloat(grid[k]);
    }
  }
  const texture = bag.add(new THREE.Data3DTexture(half, nx, ny, nz));
  texture.format = THREE.RedFormat;
  texture.type = THREE.HalfFloatType;
  texture.minFilter = texture.magFilter = THREE.LinearFilter;
  texture.unpackAlignment = 1;
  texture.needsUpdate = true;

  return {
    field: { data: grid, low: [LOW.x, LOW.y, LOW.z], size: [nx, ny, nz], step: STEP },
    texture,
    low: LOW.clone().addScalar(-STEP / 2),
    span: new THREE.Vector3(1 / (nx * STEP), 1 / (ny * STEP), 1 / (nz * STEP)),
    mesh: nets(grid),
  };
}

/** Surface nets: one vertex per cell the surface passes through, joined across every edge it cuts. */
function nets(grid: Float32Array) {
  const [nx, ny, nz] = SIZE;
  const slice = nx * ny;
  const id = new Int32Array(grid.length).fill(-1);
  const pos: number[] = [];
  const idx: number[] = [];
  const step = [1, nx, slice];
  for (let k = 0; k < nz - 1; k++) for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
    const o = k * slice + j * nx + i;
    let mask = 0;
    for (let c = 0; c < 8; c++) if (grid[o + (c & 1) + (c & 2 ? nx : 0) + (c & 4 ? slice : 0)] < 0) mask |= 1 << c;
    if (mask === 0 || mask === 255) continue;
    let x = 0, y = 0, z = 0, n = 0;
    for (let c = 0; c < 8; c++) for (let e = 0; e < 3; e++) {
      const d = c | (1 << e);
      if (d === c || !!(mask & (1 << c)) === !!(mask & (1 << d))) continue;
      const a = grid[o + (c & 1) + (c & 2 ? nx : 0) + (c & 4 ? slice : 0)];
      const b = grid[o + (d & 1) + (d & 2 ? nx : 0) + (d & 4 ? slice : 0)];
      const t = a / (a - b);
      x += (c & 1) + (e === 0 ? t : 0);
      y += ((c >> 1) & 1) + (e === 1 ? t : 0);
      z += (c >> 2) + (e === 2 ? t : 0);
      n++;
    }
    id[o] = pos.length / 3;
    pos.push(LOW.x + (i + x / n) * STEP, LOW.y + (j + y / n) * STEP, LOW.z + (k + z / n) * STEP);
  }
  for (let k = 1; k < nz - 1; k++) for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) {
    const o = k * slice + j * nx + i;
    const inside = grid[o] < 0;
    for (let e = 0; e < 3; e++) {
      if (inside === grid[o + step[e]] < 0) continue;
      const u = step[(e + 1) % 3];
      const v = step[(e + 2) % 3];
      const quad = [id[o], id[o - u], id[o - u - v], id[o - v]];
      if (quad.some((q) => q < 0)) continue;
      const [a, b, c, d] = inside ? quad : quad.reverse();
      idx.push(a, b, c, a, c, d);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}
