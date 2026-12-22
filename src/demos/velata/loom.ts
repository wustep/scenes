import { Cloth, type Fabric, type Field, type Plinth, type Weather } from './cloth';
import type { Order, Reply, Send } from './loom.worker';

/**
 * The page's end of the cloth. Rendering never waits for the simulation: if a net is
 * late, the last one is drawn again and the next step covers the time that was missed.
 */
export class Loom {
  /** The latest net to come back. */
  net: Float32Array;
  /** Height of its highest point. */
  top = 1;
  speed = 0;
  petrified = 0;
  /** Milliseconds the last step took, over there. */
  cost = 0;
  private spare: Float32Array | null;
  private orders: Order[] = [];
  private owed = 0;
  private fresh = true;
  private readonly worker = new Worker(new URL('./loom.worker.ts', import.meta.url), { type: 'module' });

  /** `settled` works out where the cloth comes to rest before showing it. Otherwise you get to watch it fall. */
  constructor(field: Field, plinth: Plinth, stone: boolean, settled: boolean, cloth: Fabric, air: Weather) {
    const first = new Cloth(field, plinth);
    if (settled) first.hang(cloth, air);
    else first.lay();
    if (stone) first.petrify(true, true);
    this.petrified = stone ? 1 : 0;
    this.net = first.x;
    this.top = first.top;
    this.spare = new Float32Array(first.x.length);
    this.send({ field, plinth, net: first.x, pose: first.pose, stone, cloth, air });
    this.worker.onmessage = ({ data }: MessageEvent<Reply>) => {
      this.spare = this.net;
      this.net = data.net;
      this.top = data.top;
      this.speed = data.speed;
      this.petrified = data.petrified;
      this.cost += (data.cost - this.cost) * 0.1;
      this.fresh = true;
    };
  }

  order(o: Order) {
    // Only the last place a hand has been matters
    if (o.do === 'hold') this.orders = this.orders.filter((p) => p.do !== 'hold');
    this.orders.push(o);
  }

  step(dt: number, time: number, cloth: Fabric, air: Weather) {
    this.owed = Math.min(this.owed + dt, 1 / 24);
    const back = this.spare;
    if (!back) return;
    this.spare = null;
    this.send({ dt: this.owed, time, cloth, air, orders: this.orders, back }, [back.buffer]);
    this.owed = 0;
    this.orders = [];
  }

  /** True once for every net that arrives. */
  get news() {
    const f = this.fresh;
    this.fresh = false;
    return f;
  }

  private send(m: Send, move: Transferable[] = []) {
    this.worker.postMessage(m, move);
  }

  dispose() {
    this.worker.terminate();
  }
}
