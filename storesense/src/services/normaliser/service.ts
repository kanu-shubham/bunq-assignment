import type { Runtime, ServiceModule } from "../../runtime.js";
import { Normaliser } from "./normaliser.js";

export const normaliserService: ServiceModule = {
  name: "normaliser",
  async start(rt: Runtime) {
    const n = new Normaliser(await rt.bus(), rt.metrics);
    await n.start();
    await rt.serveOps("normaliser");
  },
};
