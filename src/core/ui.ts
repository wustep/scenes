import type { Demo, DemoSpec, Param, SliderSpec } from './types';
import { clamp } from './gpu';

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', attrs: Record<string, string> = {}, ...kids: (Node | string)[]) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  n.append(...kids);
  return n;
};

const TAU = Math.PI * 2;

/** Top-centre pill. Stays mounted across demos. */
export class Switcher {
  readonly root = el('nav', 'switcher glass', { 'aria-label': 'Demos' });
  private buttons: HTMLButtonElement[];
  private thumb = el('span', 'switcher-thumb', { 'aria-hidden': 'true' });

  constructor(specs: DemoSpec[], onPick: (i: number) => void) {
    this.buttons = specs.map((s, i) => {
      const b = el('button', '', { type: 'button' }, s.name);
      b.addEventListener('click', () => onPick(i));
      return b;
    });
    this.root.append(this.thumb, ...this.buttons);
  }

  select(i: number) {
    this.buttons.forEach((b, k) => (k === i ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current')));
    const b = this.buttons[i];
    this.thumb.style.width = `${b.offsetWidth}px`;
    this.thumb.style.transform = `translateX(${b.offsetLeft}px)`;
  }
}

/** Controls for one demo. Rebuilt on every switch. */
export class Panel {
  readonly root = el('div', 'panel');
  private refreshers: (() => void)[] = [];
  private hint: HTMLElement;
  private code: HTMLElement;
  private codeOpen = false;
  private lastTick = 0;

  constructor(private spec: DemoSpec, private demo: Demo) {
    this.hint = el('p', 'hint', {}, demo.twist.get() ? spec.twistHint : spec.hint);
    const deck = el('section', 'deck glass', { 'aria-label': `${spec.name} controls` });
    deck.append(this.dial(), el('div', 'sliders', {}, ...demo.sliders.map((s) => this.slider(s))), this.twist());
    const { button, pop } = this.popover();
    this.code = pop;
    this.root.append(this.hint, deck, button, pop);
    this.root.style.setProperty('--accent', spec.accent);
    this.refresh();
  }

  private dial() {
    const { azimuth } = this.demo;
    const hand = el('span', 'dial-hand', {}, el('span', 'dial-light'));
    const read = el('span', 'dial-read');
    const d = el('div', 'dial', { role: 'slider', tabindex: '0', 'aria-label': this.spec.lightLabel, 'aria-valuemin': '0', 'aria-valuemax': '360' }, hand, read);
    const show = () => {
      const a = ((azimuth.get() % TAU) + TAU) % TAU;
      const deg = Math.round((a * 360) / TAU);
      hand.style.transform = `rotate(${a}rad)`;
      read.textContent = `${deg}°`;
      d.setAttribute('aria-valuenow', String(deg));
      d.setAttribute('aria-valuetext', `${deg} degrees`);
    };
    let last = 0;
    const at = (e: PointerEvent) => {
      const r = d.getBoundingClientRect();
      return Math.atan2(e.clientX - r.left - r.width / 2, -(e.clientY - r.top - r.height / 2));
    };
    d.addEventListener('pointerdown', (e) => {
      d.setPointerCapture(e.pointerId);
      d.classList.add('is-held');
      last = at(e);
      azimuth.set(last);
      show();
    });
    d.addEventListener('pointermove', (e) => {
      if (!d.hasPointerCapture(e.pointerId)) return;
      const a = at(e);
      let da = a - last;
      if (da > Math.PI) da -= TAU;
      if (da < -Math.PI) da += TAU;
      last = a;
      azimuth.set(azimuth.get() + da);
      show();
    });
    const up = () => d.classList.remove('is-held');
    d.addEventListener('pointerup', up);
    d.addEventListener('pointercancel', up);
    d.addEventListener('keydown', (e) => {
      const s = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 0;
      if (!s) return;
      e.preventDefault();
      azimuth.set(azimuth.get() + (s * TAU) / 72);
      show();
    });
    this.refreshers.push(show);
    return d;
  }

  private slider(s: SliderSpec) {
    const input = el('input', '', { type: 'range', min: String(s.min), max: String(s.max), step: String((s.max - s.min) / 400), 'aria-label': s.label });
    const show = () => {
      input.value = String(s.get());
      input.style.setProperty('--fill', String(clamp((s.get() - s.min) / (s.max - s.min))));
    };
    input.addEventListener('input', () => {
      s.set(Number(input.value));
      show();
    });
    this.refreshers.push(show);
    return el(
      'label',
      'slider',
      {},
      el('span', 'slider-head', {}, el('span', 'slider-end', {}, s.ends[0]), el('span', 'slider-name', {}, s.label), el('span', 'slider-end', {}, s.ends[1])),
      input,
    );
  }

  private twist() {
    const b = el('button', 'twist', { type: 'button', role: 'switch' }, el('span', 'twist-track', { 'aria-hidden': 'true' }, el('span', 'twist-knob')), el('span', 'twist-label', {}, this.spec.twistLabel));
    b.addEventListener('click', () => {
      this.demo.twist.set(!this.demo.twist.get());
      this.say(this.demo.twist.get() ? this.spec.twistHint : this.spec.hint);
      this.refresh();
    });
    this.refreshers.push(() => b.setAttribute('aria-checked', String(this.demo.twist.get())));
    return b;
  }

  private popover() {
    const pop = el('div', 'code glass', { id: 'scene-code' });
    pop.hidden = true;
    const button = el('button', 'code-toggle glass', { type: 'button', 'aria-expanded': 'false', 'aria-controls': 'scene-code' }, 'scene.js');
    button.addEventListener('click', () => {
      this.codeOpen = !this.codeOpen;
      pop.hidden = !this.codeOpen;
      button.setAttribute('aria-expanded', String(this.codeOpen));
      this.refresh();
    });
    const line = (...k: (Node | string)[]) => el('div', 'code-line', {}, ...k);
    pop.append(line(el('span', 'tk', {}, 'export const'), ` ${this.spec.name.toLowerCase()} = {`));
    this.demo.params.forEach((p) => pop.append(line('  ', p.key, ': ', this.value(p), ',')));
    pop.append(line('}'));
    return { button, pop };
  }

  private value(p: Param) {
    const n = el('span', p.set ? 'num is-live' : 'num');
    const fmt = (v: number | string) => (typeof v === 'number' ? v.toFixed(p.digits ?? 2) : `'${v}'`);
    const show = () => {
      const t = fmt(p.get());
      if (n.textContent !== t) n.textContent = t;
    };
    this.refreshers.push(show);
    if (p.set) {
      const lo = p.min ?? 0;
      const hi = p.max ?? 1;
      const put = (v: number) => {
        p.set!(clamp(v, lo, hi));
        this.refresh();
      };
      n.tabIndex = 0;
      n.setAttribute('role', 'slider');
      n.setAttribute('aria-label', p.key);
      n.setAttribute('aria-valuemin', String(lo));
      n.setAttribute('aria-valuemax', String(hi));
      this.refreshers.push(() => n.setAttribute('aria-valuenow', String(p.get())));
      n.addEventListener('pointerdown', (e) => {
        n.setPointerCapture(e.pointerId);
        e.preventDefault();
      });
      n.addEventListener('pointermove', (e) => {
        if (n.hasPointerCapture(e.pointerId)) put(Number(p.get()) + (e.movementX * (hi - lo)) / 240);
      });
      n.addEventListener('keydown', (e) => {
        const s = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : 0;
        if (!s) return;
        e.preventDefault();
        put(Number(p.get()) + (s * (hi - lo)) / 50);
      });
    }
    return n;
  }

  private say(text: string) {
    this.hint.textContent = text;
    this.hint.classList.remove('is-gone');
  }

  /** The hint has done its job once someone touches the scene. */
  touched() {
    this.hint.classList.add('is-gone');
  }

  refresh() {
    this.refreshers.forEach((f) => f());
  }

  /** Keeps live read-outs moving without touching the DOM every frame. */
  tick(now: number) {
    if (!this.codeOpen || now - this.lastTick < 100) return;
    this.lastTick = now;
    if (!this.code.hidden) this.refresh();
  }
}
