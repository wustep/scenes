import { Cloth, type Fabric, type Field, type Plinth, type Weather } from './cloth';

/** The cloth's own thread. It gets a frame's worth of orders, works them out, and hands back a net. */

export type Order =
  | { do: 'grab'; i: number; j: number }
  | { do: 'hold'; at: [number, number, number] }
  | { do: 'drop' }
  | { do: 'lift'; on: boolean }
  | { do: 'petrify'; on: boolean; now?: boolean };

export type Send =
  | { field: Field; plinth: Plinth; net: Float32Array; pose: Float32Array | null; stone: boolean; cloth: Fabric; air: Weather }
  | { dt: number; time: number; cloth: Fabric; air: Weather; orders: Order[]; back: Float32Array };

export interface Reply {
  net: Float32Array;
  top: number;
  speed: number;
  petrified: number;
  cost: number;
}

const port = self as unknown as { onmessage: (e: MessageEvent<Send>) => void; postMessage(m: Reply, move: Transferable[]): void };
let cloth: Cloth | null = null;

port.onmessage = ({ data }) => {
  if ('field' in data) {
    cloth = new Cloth(data.field, data.plinth);
    if (data.pose) cloth.pose = data.pose;
    else {
      cloth.hang(data.cloth, data.air);
      cloth.lay();
    }
    if (data.stone) cloth.petrify(true, true);
    cloth.x.set(data.net);
    return;
  }
  if (!cloth) return;
  const t = performance.now();
  for (const o of data.orders) obey(cloth, o);
  cloth.step(data.dt, data.time, data.cloth, data.air);
  data.back.set(cloth.x);
  port.postMessage({ net: data.back, top: cloth.top, speed: cloth.speed, petrified: cloth.petrified, cost: performance.now() - t }, [data.back.buffer]);
};

function obey(c: Cloth, o: Order) {
  if (o.do === 'grab') c.grab(o.i, o.j);
  else if (o.do === 'hold') c.hold(...o.at);
  else if (o.do === 'drop') c.drop();
  else if (o.do === 'lift') c.lift(o.on);
  else c.petrify(o.on, o.now);
}
