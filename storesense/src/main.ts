import { startServer } from "./api/server.js";
import { ReadModel } from "./api/readModel.js";
import { createBus } from "./bus/index.js";
import { config } from "./config.js";
import { EdgeSimulator } from "./edge/simulator.js";
import { CommandService } from "./pipeline/commandService.js";
import { HealthProcessor } from "./pipeline/healthProcessor.js";
import { Normaliser } from "./pipeline/normaliser.js";
import { Predictor } from "./pipeline/predictor.js";

/**
 * One process for the demo; in production each block is its own deployment
 * (edge on store hardware, bridge next to the MQTT broker, each processor scaled
 * by partitions). They only share the bus, so splitting them changes no code.
 */
async function main() {
  const bus = createBus(config);
  await bus.start();

  const normaliser = new Normaliser(bus);
  const health = new HealthProcessor(bus, config);
  const predictor = new Predictor(bus, config);
  const commands = new CommandService(bus);
  const model = new ReadModel(bus);
  const edge = new EdgeSimulator(bus, config);

  // Consumers first, then the producers at the edge.
  await Promise.all([normaliser.start(), health.start(), predictor.start(), commands.start(), model.start()]);
  await edge.start();

  const server = startServer(config.port, { bus, model, edge, commands, normaliser });

  const shutdown = async () => {
    console.log("shutting down");
    edge.stop(); health.stop(); predictor.stop(); server.close();
    await bus.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch(err => { console.error(err); process.exit(1); });
