import type { Bound, Control, Demo, DemoSpec, Dial, Hold, Knob, Mode, Pad, Param, Range, Wheel } from './types';
import { clamp } from './gpu';

type Kid = Node | string;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', attrs: Record<string, string> = {}, ...kids: Kid[]) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  n.append(...kids);
  return n;
};

const icon = (path: string) => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 16 16');
  s.setAttribute('aria-hidden', 'true');
  s.innerHTML = `<path d="${path}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`;
  return s;
};

const TAU = Math.PI * 2;
const arrow = (e: KeyboardEvent) => (e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 0);
const unit = (r: Range, v = r.get()) => clamp((v - r.min) / (r.max - r.min));
const read = (r: Range) => (r.read ? r.read(r.get()) : `${Math.round(unit(r) * 100)}`);

/** Calls `step` every frame, for as long as it returns true and the control is still on the page. */
function ride(n: HTMLElement, step: (dt: number) => boolean) {
  let last = performance.now();
  let id = requestAnimationFrame(function tick(now) {
    const dt = clamp((now - last) / 1000, 0, 0.05);
    last = now;
    if (n.isConnected && step(dt)) id = requestAnimationFrame(tick);
  });
  return () => cancelAnimationFrame(id);
}

/** Gives a control some mass: let go of it while it is moving and it runs on. `turn` returns false at the end of its travel. */
function coast(n: HTMLElement, turn: (by: number) => boolean) {
  let v = 0;
  let t = 0;
  let stop = () => {};
  return {
    down() {
      stop();
      v = 0;
      t = performance.now();
    },
    move(by: number) {
      const now = performance.now();
      const dt = Math.max(4, now - t) / 1000;
      v += (by / dt - v) * Math.min(1, dt * 28);
      t = now;
    },
    up() {
      if (Panel.calm || performance.now() - t > 50) return;
      stop = ride(n, (dt) => {
        v *= Math.exp(-dt * 4.5);
        return Math.abs(v) > 0.015 && turn(v * dt);
      });
    },
  };
}

/**
 * Moves a value a little at a time. Some values snap or are rounded, and some take a while to get where they are sent, so
 * small steps in quick succession add up here instead of on what the value reads back.
 */
function nudge(r: Pick<Range, 'get' | 'min' | 'max'>, put: (v: number) => void) {
  let v = 0;
  let t = -Infinity;
  return (by: number) => {
    const now = performance.now();
    if (now - t > 600) v = r.get();
    t = now;
    v = clamp(v + by, r.min, r.max);
    put(v);
  };
}

/** Follows one pointer from press to release. */
function track(n: HTMLElement, on: { down?(e: PointerEvent): void; move(e: PointerEvent): void; up?(): void }) {
  n.addEventListener('pointerdown', (e) => {
    if (e.button > 0) return;
    n.setPointerCapture(e.pointerId);
    n.classList.add('is-held');
    on.down?.(e);
  });
  n.addEventListener('pointermove', (e) => n.hasPointerCapture(e.pointerId) && on.move(e));
  const up = () => {
    if (!n.classList.contains('is-held')) return;
    n.classList.remove('is-held');
    on.up?.();
  };
  n.addEventListener('pointerup', up);
  n.addEventListener('pointercancel', up);
}

/** A row of choices with a thumb that slides to the current one. */
class Segments {
  readonly root: HTMLElement;
  private buttons: HTMLButtonElement[];
  private thumb = el('span', 'seg-thumb', { 'aria-hidden': 'true' });
  private current = -1;

  constructor(root: HTMLElement, names: string[], private mark: 'aria-current' | 'aria-checked', onPick: (i: number) => void) {
    this.root = root;
    root.classList.add('seg');
    this.buttons = names.map((name, i) => {
      const b = el('button', '', { type: 'button' }, name);
      if (mark === 'aria-checked') b.setAttribute('role', 'radio');
      b.addEventListener('click', () => onPick(i));
      return b;
    });
    root.append(this.thumb, ...this.buttons);
    root.addEventListener('keydown', (e) => {
      const d = arrow(e);
      if (!d) return;
      e.preventDefault();
      e.stopPropagation();
      const at = this.buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next = (Math.max(0, at) + d + names.length) % names.length;
      this.buttons[next].focus();
      if (mark === 'aria-checked') onPick(next);
    });
    new ResizeObserver(() => {
      this.place();
      this.reveal('instant');
    }).observe(root);
  }

  select(i: number) {
    if (i === this.current) return;
    this.current = i;
    this.buttons.forEach((b, k) => {
      if (this.mark === 'aria-checked') {
        b.setAttribute('aria-checked', String(k === i));
        b.tabIndex = k === i ? 0 : -1; // one stop for Tab, and the arrows from there
      } else if (k === i) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    });
    this.place();
    this.reveal('smooth');
  }

  /** Where there are more choices than fit, scrolls the current one to the middle. */
  private reveal(behavior: ScrollBehavior) {
    const { root } = this;
    const b = this.buttons[this.current];
    if (b && root.scrollWidth > root.clientWidth) root.scrollTo({ left: b.offsetLeft - (root.clientWidth - b.offsetWidth) / 2, behavior });
  }

  private place() {
    const b = this.buttons[this.current];
    this.thumb.hidden = !b;
    if (!b) return;
    this.thumb.style.width = `${b.offsetWidth}px`;
    this.thumb.style.transform = `translateX(${b.offsetLeft}px)`;
  }
}

/** Top-centre pill. Stays mounted across demos. */
export class Switcher {
  readonly root: HTMLElement;
  private seg: Segments;

  constructor(specs: DemoSpec[], onPick: (i: number) => void) {
    const track = el('div', 'track');
    this.root = el('nav', 'switcher glass', { 'aria-label': 'Scenes' }, track);
    this.seg = new Segments(track, specs.map((s) => s.name), 'aria-current', onPick);
    // On a phone the names scroll, and fade out on whichever side there are more
    const fade = () => {
      const more = track.scrollWidth - track.clientWidth - track.scrollLeft;
      track.style.setProperty('--l', `${clamp(track.scrollLeft, 0, 30)}px`);
      track.style.setProperty('--r', `${clamp(more, 0, 30)}px`);
    };
    track.addEventListener('scroll', fade, { passive: true });
    new ResizeObserver(fade).observe(track);
  }

  select(i: number) {
    this.seg.select(i);
  }
}

/** Controls for one demo. Rebuilt on every switch. */
export class Panel {
  readonly root = el('div', 'panel');
  private refreshers: (() => void)[] = [];
  private hint: HTMLElement;
  private hush = 0;
  private codeOpen = false;
  private lastTick = 0;
  private dock: HTMLElement;
  private modes: HTMLElement;
  private bench: HTMLElement;
  private deck: HTMLElement;
  private turn: HTMLElement;
  private fold: HTMLButtonElement;
  private settle = () => {};
  closeCode = () => {};
  /** Where the controls begin, in pixels from the top of the window. */
  top = innerHeight;
  /** Set when the visitor has asked for less movement. */
  static calm = false;
  /** Whether the deck is tucked away. Survives switching scenes. */
  private static folded = Math.min(innerWidth, innerHeight) < 560;

  constructor(private spec: DemoSpec, private demo: Demo, private onTwist: () => void) {
    this.hint = el('p', 'hint', { 'aria-live': 'polite' }, demo.twist.get() ? spec.twistHint : spec.hint);
    this.modes = el('div', 'modes', {}, ...demo.modes.map((m) => this.mode(m)));
    this.bench = el('div', 'bench', {}, ...demo.controls.map((c) => this.control(c)));
    this.turn = this.twist();
    this.fold = el('button', 'fold', { type: 'button' });
    this.fold.addEventListener('click', () => this.toggleFold());
    this.deck = el('section', 'deck glass', { 'aria-label': `${spec.name} controls` }, this.bench, this.turn, this.fold);
    this.dock = el('div', 'dock', {}, this.hint, ...(demo.modes.length ? [this.modes] : []), this.deck);
    const { button, pop } = this.popover();
    this.root.append(this.dock, button, pop);
    this.root.style.setProperty('--accent', spec.accent);
    this.showFold();
    this.refresh();
  }

  private showFold() {
    this.root.classList.toggle('is-folded', Panel.folded);
    this.fold.setAttribute('aria-label', Panel.folded ? 'Show controls' : 'Hide controls');
    this.fold.setAttribute('aria-expanded', String(!Panel.folded));
    this.fold.replaceChildren(icon(Panel.folded ? 'M2 5h5m4 0h3M9 3.2v3.6M2 11h2m4 0h6M6 9.2v3.6' : 'M4 6.2 8 10l4-3.8'));
  }

  /** By layout, not by eye: the controls may still be sliding into place. */
  measure() {
    const n = Panel.folded || !this.modes.isConnected ? this.deck : this.modes;
    this.top = this.dock.offsetTop + n.offsetTop;
  }

  toggleFold() {
    const { deck, bench, turn, fold, hint } = this;
    const box = (n: HTMLElement) => n.getBoundingClientRect();
    const movers = [turn, fold, hint];
    const from = box(deck);
    const was = movers.map(box);
    this.settle();
    Panel.folded = !Panel.folded;
    this.showFold();
    this.measure();
    if (Panel.calm) return;

    // The glass grows or shrinks to its new size. What sits on it is pinned where it will end up, so nothing
    // re-wraps on the way, and the switch slides over from where it was.
    const to = box(deck);
    const pinned = [bench, turn, fold].map((n) => [n, box(n)] as const);
    for (const [n, r] of pinned) Object.assign(n.style, { position: 'absolute', margin: '0', left: `calc(50% + ${r.left - to.left - to.width / 2}px)`, bottom: `${to.bottom - r.bottom}px`, width: `${r.width}px`, height: `${r.height}px` });
    const how = { duration: 380, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' };
    const size = (r: DOMRect) => ({ width: `${r.width}px`, height: `${r.height}px`, overflow: 'clip' });
    const moves = [deck.animate([size(from), size(to)], how)];
    movers.forEach((n, i) => {
      const at = box(n);
      moves.push(n.animate([{ transform: `translate(${was[i].left - at.left}px, ${was[i].top - at.top}px)` }, { transform: 'none' }], how));
    });
    if (!Panel.folded) for (const n of [bench, this.modes]) moves.push(n.animate([{ opacity: 0 }, { opacity: 0, offset: 0.2 }, { opacity: 1 }], how.duration));
    this.settle = () => {
      this.settle = () => {};
      moves.forEach((m) => m.cancel());
      pinned.forEach(([n]) => (n.style.cssText = ''));
    };
    moves[0].onfinish = () => this.settle();
  }

  toggleTwist() {
    const on = !this.demo.twist.get();
    this.demo.twist.set(on);
    this.onTwist();
    this.say(on ? this.spec.twistHint : this.spec.hint);
    this.refresh();
  }

  private mode(m: Mode) {
    const seg = new Segments(el('div', 'pills glass', { role: 'radiogroup', 'aria-label': m.label }), m.options, 'aria-checked', (i) => {
      m.set(i);
      this.refresh();
    });
    this.refreshers.push(() => seg.select(m.get()));
    return seg.root;
  }

  private control(c: Control) {
    switch (c.kind) {
      case 'dial':
        return this.dial(c);
      case 'knob':
        return this.knob(c);
      case 'wheel':
        return this.wheel(c);
      case 'pad':
        return this.pad(c);
      case 'hold':
        return this.hold(c);
    }
  }

  /** Shared behaviour for anything that acts like a slider: keys, scroll, double-click to reset. */
  private sliderlike(n: HTMLElement, label: string, r: Range, step: number) {
    const first = r.get();
    const put = (v: number) => {
      r.set(clamp(v, r.min, r.max));
      this.refresh();
    };
    const by = nudge(r, put);
    n.tabIndex = 0;
    n.setAttribute('role', 'slider');
    n.setAttribute('aria-label', label);
    n.setAttribute('aria-valuemin', String(r.min));
    n.setAttribute('aria-valuemax', String(r.max));
    n.addEventListener('keydown', (e) => {
      const s = e.key === 'Home' ? -1e3 : e.key === 'End' ? 1e3 : arrow(e) * (e.shiftKey ? 0.2 : 1);
      if (!s) return;
      e.preventDefault();
      by(s * step * (r.max - r.min));
    });
    n.addEventListener('wheel', (e) => (e.preventDefault(), by(-(e.deltaY + e.deltaX) * 0.0012 * (r.max - r.min))), { passive: false });
    n.addEventListener('dblclick', () => put(first));
    return put;
  }

  private dial(c: Dial) {
    const hand = el('span', 'dial-hand', {}, el('span', 'dial-light'));
    const text = el('span');
    const d = el('div', 'dial', { role: 'slider', tabindex: '0', 'aria-label': c.label, 'aria-valuemin': '0', 'aria-valuemax': '360' }, hand, el('span', 'dial-read', {}, text));
    this.onValue(c, (v) => {
      const a = ((v % TAU) + TAU) % TAU;
      const deg = Math.round((a * 360) / TAU) % 360;
      hand.style.transform = `rotate(${a}rad)`;
      text.textContent = String(deg);
      d.setAttribute('aria-valuenow', String(deg));
      d.setAttribute('aria-valuetext', `${deg} degrees`);
    });
    const first = c.get();
    let last: number | null = null;
    // On the number in the middle there is no telling which way is meant, so a press there turns nothing until it leaves
    const at = (e: PointerEvent) => {
      const r = d.getBoundingClientRect();
      const x = e.clientX - r.left - r.width / 2;
      const y = e.clientY - r.top - r.height / 2;
      return Math.hypot(x, y) < r.width * 0.14 ? null : Math.atan2(x, -y);
    };
    const by = (da: number) => {
      c.set(c.get() + da);
      this.refresh();
      return true;
    };
    const mass = coast(d, by);
    track(d, {
      down: (e) => {
        mass.down();
        last = at(e);
        if (last === null) return;
        c.set(last);
        this.refresh();
      },
      move: (e) => {
        const a = at(e);
        const was = last;
        last = a;
        if (a === null || was === null) return;
        let da = a - was;
        if (da > Math.PI) da -= TAU;
        if (da < -Math.PI) da += TAU;
        mass.move(da);
        by(da);
      },
      up: mass.up,
    });
    d.addEventListener('keydown', (e) => {
      const s = arrow(e);
      if (!s) return;
      e.preventDefault();
      by((s * TAU) / (e.shiftKey ? 360 : 72));
    });
    d.addEventListener('wheel', (e) => (e.preventDefault(), by(-(e.deltaY + e.deltaX) * 0.0006 * TAU)), { passive: false });
    d.addEventListener('dblclick', () => by(first - c.get()));
    return d;
  }

  private knob(c: Knob) {
    const face = el('span', 'knob-face', {}, el('span', 'knob-mark'));
    const body = el('span', 'knob', {}, face);
    const text = el('span', 'cap-read');
    const n = el('div', 'ctl', {}, body, el('span', 'cap', {}, el('span', 'cap-name', {}, c.label), text));
    const put = this.sliderlike(n, c.label, c, 0.04);
    const from = unit(c, c.origin ?? c.min);
    this.onValue(c, () => {
      const v = unit(c);
      body.style.setProperty('--a', `${Math.min(v, from) * 270}deg`);
      body.style.setProperty('--b', `${Math.max(v, from) * 270}deg`);
      face.style.transform = `rotate(${v * 270 - 135}deg)`;
      text.textContent = read(c);
      n.setAttribute('aria-valuenow', c.get().toFixed(3));
      n.setAttribute('aria-valuetext', read(c));
    });
    let v = 0;
    let x = 0;
    let y = 0;
    track(n, {
      down: (e) => {
        v = c.get();
        x = e.clientX;
        y = e.clientY;
      },
      move: (e) => {
        v = clamp(v + ((e.clientX - x - (e.clientY - y)) / (e.shiftKey ? 700 : 170)) * (c.max - c.min), c.min, c.max);
        x = e.clientX;
        y = e.clientY;
        put(v);
      },
    });
    return n;
  }

  private wheel(c: Wheel) {
    const band = el('span', 'band');
    const text = el('span', 'cap-read');
    const n = el(
      'div',
      'thumb',
      {},
      el('span', 'thumb-head', {}, el('span', '', {}, c.ends[0]), el('span', 'cap', {}, el('span', 'cap-name', {}, c.label), text), el('span', '', {}, c.ends[1])),
      band,
      el('span', 'thumb-scale'),
    );
    const put = this.sliderlike(n, c.label, c, 0.025);
    const from = unit(c, c.origin ?? c.min);
    const THROW = 300;
    this.onValue(c, () => {
      const v = unit(c);
      band.style.backgroundPositionX = `${v * THROW}px, 0`;
      n.style.setProperty('--a', String(Math.min(v, from)));
      n.style.setProperty('--b', String(Math.max(v, from)));
      text.textContent = read(c);
      n.setAttribute('aria-valuenow', c.get().toFixed(3));
      n.setAttribute('aria-valuetext', read(c));
    });
    let v = 0;
    let x = 0;
    const by = (d: number) => {
      const to = clamp(v + d * (c.max - c.min), c.min, c.max);
      const free = to !== v;
      v = to;
      put(v);
      return free;
    };
    const mass = coast(n, by);
    track(n, {
      down: (e) => {
        mass.down();
        v = c.get();
        x = e.clientX;
      },
      move: (e) => {
        const d = (e.clientX - x) / (e.shiftKey ? THROW * 4 : THROW);
        x = e.clientX;
        mass.move(d);
        by(d);
      },
      up: mass.up,
    });
    return n;
  }

  private pad(c: Pad) {
    const puck = el('span', 'pad-puck');
    const n = el('div', 'pad', { role: 'slider', tabindex: '0', 'aria-label': c.label, 'aria-roledescription': 'two-axis pad' }, el('span', 'pad-x'), el('span', 'pad-y'), puck, el('span', 'pad-name', {}, c.label));
    const show = () => {
      n.style.setProperty('--x', String(unit(c.x)));
      n.style.setProperty('--y', String(1 - unit(c.y)));
      n.setAttribute('aria-valuenow', c.x.get().toFixed(3));
      n.setAttribute('aria-valuetext', `${read(c.x)}, ${read(c.y)}`);
    };
    this.onValue(c.x, show);
    this.onValue(c.y, show);
    const put = (x: number, y: number) => {
      c.x.set(c.x.min + clamp(x) * (c.x.max - c.x.min));
      c.y.set(c.y.min + clamp(y) * (c.y.max - c.y.min));
      this.refresh();
    };
    const at = (e: PointerEvent) => {
      const r = n.getBoundingClientRect();
      const m = 11;
      put((e.clientX - r.left - m) / (r.width - 2 * m), 1 - (e.clientY - r.top - m) / (r.height - 2 * m));
    };
    // Springs back rather than jumping, so whatever it drives dies down instead of stopping dead
    let stop = () => {};
    const rest = () => {
      if (!c.home) return;
      stop();
      const axes = [c.x, c.y].map((r, i) => ({ r, to: c.home![i], x: r.get(), v: 0, w: r.max - r.min }));
      stop = ride(n, (dt) => {
        let moving = false;
        for (const a of axes) {
          a.v += ((a.to - a.x) * 150 - a.v * 17) * dt;
          a.x += a.v * dt;
          const near = Panel.calm || Math.abs(a.to - a.x) + Math.abs(a.v) * 0.1 < a.w * 0.004;
          a.r.set(near ? a.to : clamp(a.x, a.r.min, a.r.max));
          moving ||= !near;
        }
        this.refresh();
        return moving;
      });
    };
    const hold = (e: PointerEvent) => (stop(), at(e));
    track(n, { down: hold, move: at, up: rest });
    const first: [number, number] = [c.x.get(), c.y.get()];
    n.addEventListener('dblclick', () => put((first[0] - c.x.min) / (c.x.max - c.x.min), (first[1] - c.y.min) / (c.y.max - c.y.min)));
    n.addEventListener('keydown', (e) => {
      const dx = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      const dy = e.key === 'ArrowUp' ? 1 : e.key === 'ArrowDown' ? -1 : 0;
      if (!dx && !dy) return;
      e.preventDefault();
      put(unit(c.x) + dx * 0.05, unit(c.y) + dy * 0.05);
    });
    n.addEventListener('blur', rest);
    return n;
  }

  private hold(c: Hold) {
    const b = el('button', 'ctl hold', { type: 'button', 'aria-label': c.label }, el('span', 'hold-key'), el('span', 'cap', {}, el('span', 'cap-name', {}, c.label)));
    let on = false;
    const put = (v: boolean) => {
      if (v === on) return;
      on = v;
      b.classList.toggle('is-held', v);
      c.set(v);
    };
    track(b, { down: () => put(true), move: () => {}, up: () => put(false) });
    b.addEventListener('keydown', (e) => (e.key === ' ' || e.key === 'Enter') && (e.preventDefault(), put(true)));
    b.addEventListener('keyup', () => put(false));
    b.addEventListener('blur', () => put(false));
    return b;
  }

  private twist() {
    const b = el('button', 'twist', { type: 'button', role: 'switch' }, el('span', 'twist-track', { 'aria-hidden': 'true' }, el('span', 'twist-knob')), el('span', 'twist-label', {}, this.spec.twistLabel));
    b.addEventListener('click', () => this.toggleTwist());
    this.refreshers.push(() => b.setAttribute('aria-checked', String(this.demo.twist.get())));
    return b;
  }

  private popover() {
    const pop = el('div', 'code glass', { id: 'scene-code' });
    pop.hidden = true;
    const button = el('button', 'code-toggle glass', { type: 'button', 'aria-expanded': 'false', 'aria-controls': 'scene-code', 'aria-label': 'scene.js' }, el('span', 'wide', {}, 'scene.js'), el('span', 'slim', {}, '{ }'));
    const open = (on: boolean) => {
      this.codeOpen = on;
      pop.hidden = !on;
      button.setAttribute('aria-expanded', String(on));
      this.refresh();
    };
    button.addEventListener('click', () => open(!this.codeOpen));
    this.closeCode = () => {
      if (!this.codeOpen) return;
      if (pop.contains(document.activeElement)) button.focus();
      open(false);
    };
    const line = (...k: Kid[]) => el('div', 'code-line', {}, ...k);
    pop.append(line(el('span', 'tk', {}, 'export const'), ` ${this.spec.slug} = {`));
    this.demo.params.forEach((p) => pop.append(line('  ', p.key, ': ', this.value(p), ',')));
    pop.append(line('}'));
    return { button, pop };
  }

  private value(p: Param) {
    const n = el('span', p.set ? 'num is-live' : 'num');
    const fmt = (v: number | string) => (typeof v === 'number' ? v.toFixed(p.digits ?? 2).replace(/^-(0(\.0+)?)$/, '$1') : `'${v}'`);
    this.refreshers.push(() => {
      if (!this.codeOpen) return;
      const t = fmt(p.get());
      if (n.textContent !== t) n.textContent = t;
    });
    if (p.set) {
      const lo = p.min ?? 0;
      const hi = p.max ?? 1;
      const put = (v: number) => {
        p.set!(clamp(v, lo, hi));
        this.refresh();
      };
      const by = nudge({ get: () => Number(p.get()), min: lo, max: hi }, put);
      n.tabIndex = 0;
      n.setAttribute('role', 'slider');
      n.setAttribute('aria-label', p.key);
      n.setAttribute('aria-valuemin', String(lo));
      n.setAttribute('aria-valuemax', String(hi));
      this.refreshers.push(() => this.codeOpen && n.setAttribute('aria-valuenow', String(p.get())));
      let v = 0;
      let x = 0;
      track(n, {
        down: (e) => {
          e.preventDefault();
          v = Number(p.get());
          x = e.clientX;
        },
        move: (e) => {
          v = clamp(v + ((e.clientX - x) * (hi - lo)) / (e.shiftKey ? 960 : 240), lo, hi);
          x = e.clientX;
          put(v);
        },
      });
      n.addEventListener('keydown', (e) => {
        const s = arrow(e);
        if (!s) return;
        e.preventDefault();
        // Never less than the last digit that shows, or a whole number might not move at all
        by(s * Math.max((hi - lo) / 50, 10 ** -(p.digits ?? 2)));
      });
    }
    return n;
  }

  /** Redraws a control only when its value has moved. */
  private onValue(b: Bound, show: (v: number) => void) {
    let last = NaN;
    this.refreshers.push(() => {
      const v = b.get();
      if (v === last) return;
      last = v;
      show(v);
    });
  }

  /** Changes the line above the controls. An alert is shown even where there is no room for hints. */
  say(text: string, alert = false) {
    const show = () => {
      this.hint.textContent = text;
      this.hint.classList.toggle('is-alert', alert);
      this.hint.classList.remove('is-gone');
    };
    clearTimeout(this.hush);
    if (this.hint.classList.contains('is-gone')) return show();
    this.hint.classList.add('is-gone');
    this.hush = window.setTimeout(show, 160);
  }

  /** The hint has done its job once someone touches the scene. */
  touched() {
    clearTimeout(this.hush);
    this.hint.classList.add('is-gone');
  }

  refresh() {
    this.refreshers.forEach((f) => f());
  }

  /** Scenes move their own values too. Keeps the deck honest without touching the DOM every frame. */
  tick(now: number) {
    if (now - this.lastTick < 90) return;
    this.lastTick = now;
    this.refresh();
  }
}
