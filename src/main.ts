import * as THREE from 'three';
import './style.css';
import { Post } from './core/post';
import { Panel, Switcher } from './core/ui';
import type { Demo, DemoSpec, PointerInfo } from './core/types';

const SPECS: DemoSpec[] = [
  {
    name: 'Ferro',
    hint: 'Drag the magnet and let it swing',
    twistHint: 'Drag the fluid',
    twistLabel: 'Zero gravity',
    lightLabel: 'Window direction',
    accent: '#ffc98f',
    load: () => import('./demos/ferro').then((m) => m.createFerro),
  },
  {
    name: 'Rime',
    hint: 'Push the bubble',
    twistHint: 'Tap the film to seed a crystal',
    twistLabel: 'Freeze',
    lightLabel: 'Sun direction',
    accent: '#ff9d6b',
    load: () => import('./demos/rime').then((m) => m.createRime),
  },
  {
    name: 'Calibre',
    hint: 'Flick the balance wheel or wind the barrel',
    twistHint: 'Pull a part out of the air',
    twistLabel: 'Stop time',
    lightLabel: 'Lamp direction',
    accent: '#e2b46b',
    load: () => import('./demos/calibre').then((m) => m.createCalibre),
  },
];

const query = new URLSearchParams(location.search);
const canvas = document.querySelector<HTMLCanvasElement>('#view')!;
const ui = document.querySelector<HTMLElement>('#ui')!;
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;

function boot() {
  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance', depth: false, stencil: false });
  } catch {
    ui.append(Object.assign(document.createElement('p'), { className: 'fault', textContent: 'These scenes need WebGL 2. Turn on hardware acceleration in your browser settings, then reload.' }));
    return;
  }
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
  renderer.autoClear = false;
  renderer.info.autoReset = false;

  const post = new Post(renderer);
  let demo: Demo | null = null;
  let panel: Panel | null = null;
  let index = -1;
  let token = 0;
  let fade = 0;
  let time = 0;
  let last = performance.now();

  // Render scale adapts to the machine, unless pinned with ?q=
  const pinned = Number(query.get('q')) || 0;
  let scale = pinned || 1;
  let slow = 0;
  let frames = 0;

  const resize = () => {
    const w = innerWidth;
    const h = innerHeight;
    const dpr = Math.min(devicePixelRatio || 1, 2) * scale;
    const cap = Math.min(1, Math.sqrt(6.2e6 / (w * h * dpr * dpr)));
    renderer.setPixelRatio(dpr * cap);
    renderer.setSize(w, h, false);
    const s = renderer.getDrawingBufferSize(new THREE.Vector2());
    post.resize(s.x, s.y);
    demo?.resize(w / h);
  };

  async function show(i: number, twist = false) {
    if (i === index) return;
    index = i;
    const mine = ++token;
    switcher.select(i);
    const url = new URL(location.href);
    url.searchParams.set('demo', String(i + 1));
    if (!twist) url.searchParams.delete('twist');
    history.replaceState(null, '', url);
    document.title = SPECS[i].name;
    delete document.documentElement.dataset.ready;

    const create = await SPECS[i].load();
    if (mine !== token) return;
    panel?.root.remove();
    demo?.dispose();
    renderer.renderLists.dispose();
    demo = create({ renderer, canvas, twist, calm });
    panel = new Panel(SPECS[i], demo);
    ui.append(panel.root);
    fade = 0;
    frames = 0;
    resize();
  }

  const switcher = new Switcher(SPECS, (i) => void show(i));
  ui.append(switcher.root);

  // Pointer routing: the demo gets first refusal, the camera gets the rest.
  const caster = new THREE.Raycaster();
  let held: 'demo' | 'orbit' | null = null;
  let px = 0;
  let py = 0;
  let pt = 0;
  const info = (type: PointerInfo['type'], e: PointerEvent): PointerInfo => {
    const ndc = new THREE.Vector2((e.clientX / innerWidth) * 2 - 1, 1 - (e.clientY / innerHeight) * 2);
    caster.setFromCamera(ndc, demo!.camera);
    const out = { type, ndc, ray: caster.ray.clone(), dx: e.clientX - px, dy: e.clientY - py, dt: Math.max(1, e.timeStamp - pt) / 1000 };
    px = e.clientX;
    py = e.clientY;
    pt = e.timeStamp;
    return out;
  };
  canvas.addEventListener('pointerdown', (e) => {
    if (!demo || held) return;
    canvas.setPointerCapture(e.pointerId);
    px = e.clientX;
    py = e.clientY;
    pt = e.timeStamp;
    held = demo.pointer(info('down', e)) ? 'demo' : 'orbit';
    canvas.classList.add('is-held');
    panel?.touched();
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!demo) return;
    const p = info('move', e);
    if (held === 'orbit') demo.orbit(p.dx, p.dy);
    else demo.pointer(p);
  });
  const release = (e: PointerEvent) => {
    if (demo && held === 'demo') demo.pointer(info('up', e));
    held = null;
    canvas.classList.remove('is-held');
  };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);
  canvas.addEventListener('wheel', (e) => { e.preventDefault(); demo?.zoom(e.deltaY); }, { passive: false });
  addEventListener('resize', () => {
    resize();
    switcher.select(index);
  });
  addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const n = Number(e.key);
    if (n >= 1 && n <= SPECS.length) void show(n - 1);
  });

  const loop = (now: number) => {
    requestAnimationFrame(loop);
    const raw = (now - last) / 1000;
    last = now;
    if (!demo) return;
    const dt = Math.min(raw, 1 / 20);
    time += dt;
    fade = Math.min(1, fade + dt * 2.2);
    renderer.info.reset();
    demo.update(dt, time);
    post.render(demo.scene, demo.camera, demo.look, time, fade * fade * (3 - 2 * fade), demo.overlay);
    panel?.tick(now);

    frames++;
    if (frames === 30) document.documentElement.dataset.ready = String(index + 1);
    if (!pinned && frames > 40) {
      slow = slow * 0.95 + (raw > 1 / 38 ? 0.05 : 0);
      if (slow > 0.6 && scale > 0.5) {
        scale = Math.max(0.5, scale * 0.82);
        slow = 0;
        frames = 31;
        resize();
      }
    }
  };

  const first = Math.min(SPECS.length, Math.max(1, Number(query.get('demo')) || 1)) - 1;
  void show(first, query.get('twist') === '1');
  requestAnimationFrame(loop);

  if (query.has('debug')) Object.assign(window, { opus: { renderer, show, demo: () => demo } });
}

boot();
