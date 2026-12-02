/**
 * Pack device windows into ONE Float64Array so they can be *transferred* to a
 * worker thread (zero-copy: ownership of the memory moves) instead of being
 * structured-cloned. Cloning 50,000 x 60 small arrays costs more main-thread
 * time than the math we wanted to offload. Measure before you offload:
 * scripts/bench/eventLoop.ts shows both effects.
 *
 * Layout per device: WINDOW slots of [ts, tempC, compressorOn] (NaN = null),
 * plus a lengths array saying how many slots are used.
 */
export const WINDOW = 60;
export type Window = Array<[number, number | null, boolean | null]>;
export interface Packed { ids: string[]; stores: string[]; lengths: Int32Array<ArrayBuffer>; data: Float64Array<ArrayBuffer> }

export function pack(devices: Array<{ deviceId: string; storeId: string; w: Window }>): Packed {
  const data = new Float64Array(devices.length * WINDOW * 3);
  const lengths = new Int32Array(devices.length);
  devices.forEach((d, i) => {
    const n = Math.min(d.w.length, WINDOW);
    lengths[i] = n;
    let o = i * WINDOW * 3;
    for (let j = d.w.length - n; j < d.w.length; j++) {
      const [ts, t, on] = d.w[j]!;
      data[o++] = ts; data[o++] = t ?? NaN; data[o++] = on === null ? NaN : on ? 1 : 0;
    }
  });
  return { ids: devices.map(d => d.deviceId), stores: devices.map(d => d.storeId), lengths, data };
}

export function unpackWindow(p: Packed, i: number) {
  const out: Array<{ ts: number; tempC: number | null; compressorOn: boolean | null }> = [];
  let o = i * WINDOW * 3;
  for (let j = 0; j < p.lengths[i]!; j++) {
    const ts = p.data[o++]!, t = p.data[o++]!, on = p.data[o++]!;
    out.push({ ts, tempC: Number.isNaN(t) ? null : t, compressorOn: Number.isNaN(on) ? null : on === 1 });
  }
  return out;
}
