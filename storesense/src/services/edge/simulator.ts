import type { Bus } from "../../platform/bus/Bus.js";
import type { Registry } from "../../platform/metrics.js";
import { Bridge } from "./bridge.js";
import { buildFleet, type FaultMode, type SimDevice } from "./devices.js";
import { StoreGateway } from "./gateway.js";

export interface SimConfig { stores: number; devicesPerStore: number; readingIntervalMs: number; duplicateRate: number; garbageRate: number }

/** The edge: devices + store gateways + bridge. Also exposes chaos controls for the dashboard. */
export class EdgeSimulator {
  readonly devices: SimDevice[];
  readonly gateways = new Map<string, StoreGateway>();
  private bridge: Bridge;
  private timer?: NodeJS.Timeout;

  constructor(bus: Bus, private cfg: SimConfig, metrics: Registry) {
    this.devices = buildFleet(cfg.stores, cfg.devicesPerStore);
    this.bridge = new Bridge(bus, metrics);
    const byStore = Map.groupBy(this.devices, d => d.profile.storeId);
    for (const [storeId, devs] of byStore) {
      const gw = new StoreGateway(storeId, devs, this.bridge, cfg);
      this.gateways.set(storeId, gw);
      this.bridge.register(gw);
    }
  }

  async start() {
    // Device profiles are NOT published from here any more: the asset database is the
    // source of truth and CDC (Debezium, or the polling stand-in) feeds device.registry.
    await this.bridge.start();
    this.seedScenarios();
    this.timer = setInterval(() => {
      const now = Date.now();
      for (const gw of this.gateways.values()) gw.tick(now);
    }, this.cfg.readingIntervalMs);
  }

  async stop() { clearInterval(this.timer); await this.bridge.drain(); }

  /** A few problems from the start so the dashboard has a story to tell. */
  private seedScenarios() {
    const find = (store: number, kind: string) =>
      this.devices.find(d => d.profile.storeId === `store-${String(store).padStart(3, "0")}` && d.profile.kind === kind);
    const degrading = find(3, "FREEZER");
    if (degrading) degrading.fault = "DEGRADING";
    const failing = find(7, "FRIDGE");
    if (failing) setTimeout(() => (failing.fault = "FAILED"), 25_000);
  }

  device(id: string) { return this.devices.find(d => d.profile.deviceId === id); }

  setFault(deviceId: string, fault: FaultMode) {
    const d = this.device(deviceId);
    if (!d) return false;
    d.fault = fault;
    if (fault === "NONE") d.efficiency = 1;
    return true;
  }

  injectGarbage(deviceId: string) {
    const d = this.device(deviceId);
    if (d) d.sendGarbageNext = true;
    return !!d;
  }

  setWan(storeId: string, up: boolean) {
    const gw = this.gateways.get(storeId);
    gw?.setWan(up);
    return !!gw;
  }

  edgeStatus() {
    return [...this.gateways.values()].map(g => ({ storeId: g.storeId, wanUp: g.wanUp, queued: g.queued }));
  }
  faults() {
    return Object.fromEntries(this.devices.filter(d => d.fault !== "NONE").map(d => [d.profile.deviceId, d.fault]));
  }
}
