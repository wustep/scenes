import * as THREE from 'three';
import './style.css';
import { lerp, rehearse } from './core/gpu';
import { Post } from './core/post';
import { Panel, Switcher } from './core/ui';
import type { Demo, DemoSpec, PointerInfo } from './core/types';

const touch = matchMedia('(pointer: coarse)').matches;

const SPECS: DemoSpec[] = [
  {
    name: 'Ferro',
    slug: 'ferro',
    hint: 'Drag the magnet and let it swing',
    twistHint: 'Drag the fluid',
    twistLabel: 'Zero gravity',
    accent: '#ffc98f',
    load: () => import('./demos/ferro').then((m) => m.createFerro),
  },
  {
    name: 'Rime',
    slug: 'rime',
    hint: 'Stroke the bubble, or burst it',
    twistHint: 'Turn it, or tap twice to break it',
    twistLabel: 'Freeze',
    accent: '#ff9d6b',
    load: () => import('./demos/rime').then((m) => m.createRime),
  },
  {
    name: 'Calibre',
    slug: 'calibre',
    hint: 'Flick the balance wheel or wind the barrel',
    twistHint: 'Pull a part out of the air',
    twistLabel: 'Stop time',
    accent: '#e2b46b',
    load: () => import('./demos/calibre').then((m) => m.createCalibre),
  },
  {
    name: 'Spectra',
    slug: 'spectra',
    hint: 'Drag the glass, or stir the haze',
    twistHint: 'Watch each colour take its own time',
    twistLabel: 'Slow light',
    accent: '#9fc4ff',
    load: () => import('./demos/spectra').then((m) => m.createSpectra),
  },
  {
    name: 'Medusa',
    slug: 'medusa',
    hint: 'Touch the bell, or scatter the fish',
    twistHint: 'Everything you disturb lights up',
    twistLabel: 'Lights out',
    accent: '#6fd3ff',
    load: () => import('./demos/medusa').then((m) => m.createMedusa),
  },
  {
    name: 'Nocturne',
    slug: 'nocturne',
    hint: `Draw on the glass, ${touch ? 'pinch' : 'scroll'} to pull focus`,
    twistHint: 'Hold a finger under water for the koi',
    twistLabel: 'High tide',
    accent: '#ff7eb6',
    load: () => import('./demos/nocturne').then((m) => m.createNocturne),
  },
  {
    name: 'Velata',
    slug: 'velata',
    hint: 'Pull the silk, or lift the veil',
    twistHint: 'Marble, except where you touch it',
    twistLabel: 'Petrify',
    accent: '#e8a08c',
    load: () => import('./demos/velata').then((m) => m.createVelata),
  },
  {
    name: 'Sansui',
    slug: 'sansui',
    hint: 'Rake the gravel, or move a stone',
    twistHint: 'Lead the cranes through the clouds',
    twistLabel: 'Ascend',
    accent: '#b9cc7c',
    load: () => import('./demos/sansui').then((m) => m.createSansui),
  },
];

const query = new URLSearchParams(location.search);
const canvas = document.querySelector<HTMLCanvasElement>('#view')!;
const ui = document.querySelector<HTMLElement>('#ui')!;
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
Panel.calm = calm;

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
  let index = -1; // the scene that was asked for
  let live = 0; // the scene on stage
  let token = 0;
  let held: 'demo' | 'orbit' | 'pinch' | null = null; // who has the pointer
  let fade = 0;
  let dark: (() => void) | null = null; // waiting for the old scene to go dark
  let stage = { lift: 0, zoom: 1 }; // how the picture has been moved to keep clear of the controls
  let time = 0;
  let last = performance.now();
  let rehearsal: Generator | null = null; // getting ready for the twist

  // Each scene finds the render scale this machine can hold, unless it is pinned with ?q=
  const pinned = Number(query.get('q')) || 0;
  const scales = SPECS.map(() => pinned || 1);
  const settled = new Set<number>();
  let frames = 0;
  let mean = 0; // smoothed frame time
  let before = 0; // what it was at full size

  const resize = () => {
    const w = innerWidth;
    const h = innerHeight;
    const dpr = Math.min(devicePixelRatio || 1, 2) * scales[live];
    const cap = Math.min(1, Math.sqrt(6.2e6 / (w * h * dpr * dpr)));
    renderer.setPixelRatio(dpr * cap);
    renderer.setSize(w, h, false);
    const s = renderer.getDrawingBufferSize(new THREE.Vector2());
    post.resize(s.x, s.y);
    demo?.resize(w / h);
    panel?.measure();
    raise();
  };

  // On a small screen the controls cover a good part of the picture, so the lens shifts to centre it in what is left.
  // A phone on its side has so little height that it has to shrink as well.
  const clear = () => {
    const [w, h] = [innerWidth, innerHeight];
    if (!panel || !demo || demo.bleed || Math.min(w, h) >= 560) return { lift: 0, zoom: 1 };
    const top = w > h ? 50 : 60;
    return { lift: Math.min(0.3, Math.max(0, 0.5 - (top + panel.top) / 2 / h)), zoom: w > h ? Math.min(1, (panel.top - top) / h / 0.8) : 1 };
  };
  const raise = () => {
    if (!demo || (!stage.lift && stage.zoom === 1 && !demo.camera.view)) return;
    const a = innerWidth / innerHeight;
    demo.camera.zoom = stage.zoom;
    demo.camera.setViewOffset(a, 1, 0, stage.lift, a, 1);
  };

  // Links that came in as ?demo=2 stay that way. Everything else gets the readable ?scene=rime.
  const link = (i: number, twist: boolean) => {
    const url = new URL(location.href);
    const q = url.searchParams;
    if (q.has('demo') && !q.has('scene')) q.set('demo', String(i + 1));
    else {
      q.delete('demo');
      q.set('scene', SPECS[i].slug);
    }
    if (twist) q.set('twist', '1');
    else q.delete('twist');
    history.replaceState(null, '', url);
  };

  // Chrome skips a frame a fifth of a second after the address changes, just as a twist gets going.
  // So the address waits until things have settled, or until someone reaches for it.
  let owed = 0;
  const catchUp = () => {
    clearTimeout(owed);
    if (owed && demo && live === index) link(live, demo.twist.get());
    owed = 0;
  };
  const linkLater = () => {
    clearTimeout(owed);
    owed = window.setTimeout(catchUp, 4000);
  };
  addEventListener('blur', catchUp);
  addEventListener('pagehide', catchUp);
  document.documentElement.addEventListener('pointerleave', catchUp);

  /** The old scene goes dark before the new one is built. */
  const dim = () =>
    new Promise<void>((done) => {
      panel?.root.classList.add('is-leaving');
      if (!demo || document.hidden) done();
      else dark = done;
    });

  /** The names, the address and the title all say which scene this is. */
  const announce = (i: number, twist: boolean) => {
    index = i;
    switcher.select(i);
    clearTimeout(owed);
    owed = 0;
    link(i, twist);
    document.title = SPECS[i].name;
  };

  /** Stay with the scene on stage, or come back to it before it has gone. */
  const stay = (d: Demo) => {
    dark = null;
    panel?.root.classList.remove('is-leaving');
    announce(live, d.twist.get());
    if (frames >= 30) document.documentElement.dataset.ready = String(live + 1);
  };

  let fault: HTMLElement | null = null;
  const complain = (text: string) => {
    fault = Object.assign(document.createElement('p'), { className: 'fault', textContent: text });
    fault.setAttribute('role', 'alert');
    ui.append(fault);
  };

  type Create = Awaited<ReturnType<DemoSpec['load']>>;
  const build = (i: number, create: Create, twist: boolean) => {
    panel?.root.remove();
    demo?.dispose();
    renderer.renderLists.dispose();
    demo = create({ renderer, canvas, twist, calm });
    panel = new Panel(SPECS[i], demo, linkLater);
    ui.append(panel.root);
    panel.measure();
    live = i;
    held = rehearsal = null;
    fade = frames = mean = before = 0;
    stage = clear();
    resize();
  };

  async function show(i: number, twist = false) {
    if (i === index) return;
    const mine = ++token;
    if (demo && i === live) return stay(demo);
    dark = null;
    panel?.root.classList.remove('is-leaving');
    announce(i, twist);
    delete document.documentElement.dataset.ready;
    fault?.remove();

    let create: Create;
    try {
      create = await SPECS[i].load();
    } catch {
      if (mine !== token) return;
      const { name } = SPECS[i];
      if (demo) {
        stay(demo);
        panel?.say(`${name} didn’t load. Try again, or reload the page.`, true);
      } else {
        index = -1; // so that its name can be picked again
        complain(`${name} didn’t load. Pick a scene above to try again, or reload the page.`);
      }
      return;
    }
    if (mine !== token) return;
    await dim();
    if (mine === token) build(i, create, twist);
  }

  const switcher = new Switcher(SPECS, (i) => void show(i));
  ui.append(switcher.root);

  // Pointer routing: the demo gets first refusal, the camera gets the rest.
  const caster = new THREE.Raycaster();
  let px = 0;
  let py = 0;
  let pt = 0;
  const info = (type: PointerInfo['type'], e: MouseEvent): PointerInfo => {
    const ndc = new THREE.Vector2((e.clientX / innerWidth) * 2 - 1, 1 - (e.clientY / innerHeight) * 2);
    caster.setFromCamera(ndc, demo!.camera);
    const out = { type, ndc, ray: caster.ray.clone(), dx: e.clientX - px, dy: e.clientY - py, dt: Math.max(1, e.timeStamp - pt) / 1000 };
    px = e.clientX;
    py = e.clientY;
    pt = e.timeStamp;
    return out;
  };
  // Two fingers zoom and turn at once, whatever they are on
  const fingers = new Map<number, PointerEvent>();
  let grip = { span: 0, x: 0, y: 0 };
  const pinch = () => {
    const [a, b] = [...fingers.values()];
    return { span: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 };
  };
  canvas.addEventListener('pointerdown', (e) => {
    if (!demo) return;
    canvas.setPointerCapture(e.pointerId);
    fingers.set(e.pointerId, e);
    if (fingers.size === 2) {
      if (held === 'demo') demo.pointer({ ...info('up', e), cancel: true });
      held = 'pinch';
      grip = pinch();
    }
    if (held) return;
    px = e.clientX;
    py = e.clientY;
    pt = e.timeStamp;
    // The other button, or Shift, gets past anything that would rather be picked up
    const aside = e.button > 0 || e.shiftKey;
    held = !aside && demo.pointer(info('down', e)) ? 'demo' : 'orbit';
    canvas.classList.add('is-held');
    panel?.touched();
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!demo) return;
    if (fingers.has(e.pointerId)) fingers.set(e.pointerId, e);
    if (held === 'pinch') {
      if (fingers.size !== 2) return;
      const now = pinch();
      demo.zoom((grip.span - now.span) * 2.4);
      demo.orbit(now.x - grip.x, now.y - grip.y);
      grip = now;
      return;
    }
    const p = info('move', e);
    if (held === 'orbit') demo.orbit(p.dx, p.dy);
    else demo.pointer(p);
  });
  const release = (e: PointerEvent) => {
    fingers.delete(e.pointerId);
    if (held === 'pinch' && fingers.size) {
      // With a third finger gone, the two that are left carry on from where they are now
      if (fingers.size === 2) grip = pinch();
      return;
    }
    if (demo && held === 'demo') demo.pointer(info('up', e));
    held = null;
    canvas.classList.remove('is-held');
  };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);
  canvas.addEventListener('pointerleave', () => delete canvas.dataset.cursor);
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      if (!demo) return;
      const p = info('move', e);
      // A pinch on a trackpad arrives as a very small scroll with Ctrl held
      const by = e.deltaY * (e.ctrlKey ? 7 : 1);
      if (!demo.scroll?.(p, by)) demo.zoom(by);
    },
    { passive: false },
  );
  addEventListener('resize', resize);
  addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const n = Number(e.key);
    const key = e.key.toLowerCase();
    if (n >= 1 && n <= SPECS.length) void show(n - 1);
    else if (key === 'escape') panel?.closeCode();
    else if (e.repeat) return; // a key held down is still one press
    else if (key === 't') panel?.toggleTwist();
    else if (key === 'h') panel?.toggleFold();
  });

  // When the browser takes the graphics away and gives them back, everything a scene had worked out is gone.
  // So it is built again, as it was.
  canvas.addEventListener('webglcontextlost', () => (rehearsal = null));
  canvas.addEventListener('webglcontextrestored', async () => {
    const create = await SPECS[live].load();
    if (demo && index === live) build(live, create, demo.twist.get());
  });

  const loop = (now: number) => {
    requestAnimationFrame(loop);
    const raw = (now - last) / 1000;
    last = now;
    if (!demo) return;
    const dt = Math.min(raw, 1 / 20);
    time += dt;
    fade = Math.min(1, Math.max(0, fade + dt * (dark ? -7 : 2.2)));
    // Chrome complains about shaders that are thrown away while they are being built
    if (dark && !fade && !rehearsal) {
      dark();
      dark = null;
    }
    const goal = clear();
    if (Math.abs(goal.lift - stage.lift) + Math.abs(goal.zoom - stage.zoom) > 3e-4) {
      const k = calm ? 1 : 1 - Math.exp(-dt * 9);
      stage = { lift: lerp(stage.lift, goal.lift, k), zoom: lerp(stage.zoom, goal.zoom, k) };
      raise();
    }
    if (frames === 50 && !dark) rehearsal = rehearse(renderer, demo.camera, demo.scene, demo.overlay);
    if (rehearsal?.next().done) rehearsal = null;
    renderer.info.reset();
    demo.update(dt, time);
    post.render(demo.scene, demo.camera, demo.look, time, fade * fade * (3 - 2 * fade), demo.overlay);
    panel?.tick(now);

    frames++;
    if (frames === 30) document.documentElement.dataset.ready = String(live + 1);
    // Fetch the other scenes while nobody is waiting for one
    if (frames === 100) SPECS.reduce<Promise<unknown>>((line, s) => line.then(s.load), Promise.resolve()).catch(() => {});
    if (!pinned && frames > 40 && !settled.has(live)) adapt(raw);
  };

  function adapt(raw: number) {
    mean = mean ? mean + (Math.min(raw, 0.1) - mean) * 0.04 : raw;
    if (frames < 100 || mean < 1 / 50) return;
    before ||= mean;
    if (scales[live] > 0.5) scales[live] = Math.max(0.5, scales[live] * 0.84);
    else {
      // If a quarter of the pixels is no faster, pixels are not the problem. Some browsers cap at 30 to save power.
      if (mean > before * 0.9) scales[live] = 1;
      settled.add(live);
    }
    mean = 0;
    frames = 31;
    resize();
  }

  const named = SPECS.findIndex((s) => s.slug === query.get('scene')?.toLowerCase());
  const first = named >= 0 ? named : Math.min(SPECS.length, Math.max(1, Math.floor(Number(query.get('demo'))) || 1)) - 1;
  void show(first, query.get('twist') === '1');
  requestAnimationFrame(loop);

  if (query.has('debug')) Object.assign(window, { opus: { renderer, post, show, demo: () => demo } });
}

boot();
