# 0. Startup and shutdown

Files: `src/main.ts`, `src/runtime.ts`, `src/platform/config.ts`, `src/platform/lifecycle.ts`

How one command (`npm start`, or `SERVICES=normaliser node dist/main.js` in a container) becomes a running service, and how it stops without losing data.

## Choosing services (`main.ts` lines 19–36)

```ts
19 const ALL: ServiceModule[] = [
20   commandApiService,      // seeds the devices table (source of truth)
21   cdcPollerService,
22   telemetryStoreService,
23   normaliserService,
24   healthService,          // waits for the registry before consuming
...
28   edgeService,            // starts producing telemetry
29   gatewayService,         // opens the front door last
30 ];
```

- **Beginner:** the list of every service, in the order they start.
- **Staff:** **start order is a design decision.** The source of truth first (it creates and seeds the tables), then consumers, then producers (the edge), and the public gateway **last**. If the gateway started first, users could reach services that aren't ready; if the edge started before consumers, its first readings would sit unprocessed. In Kubernetes, each service is its own deployment, and readiness probes plus `depends_on`-style ordering do this job.

```ts
32 const selected = process.env.SERVICES && process.env.SERVICES !== "all" ? process.env.SERVICES.split(",").map(s => s.trim()) : null;
33 const services = selected ? ALL.filter(s => selected.includes(s.name)) : ALL;
34 const unknown = selected?.filter(n => !ALL.some(s => s.name === n)) ?? [];
```

- **Beginner:** read the `SERVICES` environment variable. "all" (or nothing) runs everything in one process; "normaliser" runs just that one; "normaliser,health" runs those two.
- **Staff:** **one codebase, one image, many deployables.** The same Docker image runs as any service. That's simpler than nine repositories (one build, one dependency tree, shared types), while still letting each service scale and deploy independently. Line 34 catches typos: `SERVICES=normalizer` fails at startup with a list of valid names, instead of starting nothing and looking healthy.

```ts
36 const rt = createRuntime(selected?.length === 1 ? selected[0]! : "storesense");
37 rt.lifecycle.installSignalHandlers();
```

- **Beginner:** create the shared tools (config, logger, metrics) and start listening for stop signals.
- **Staff:** the process name goes into every log line (`service: "normaliser"`), so logs from nine processes can be told apart. Signal handlers are installed **before** anything starts, so a `SIGTERM` during a slow startup is still handled cleanly.

```ts
45 for (const s of services) {
46   const t0 = Date.now();
47   await s.start(rt);
48   rt.log.info("service started", { service: s.name, ms: Date.now() - t0 });
49 }
53 main().catch(err => { rt.log.error("startup failed", { err }); void rt.lifecycle.shutdown("startup failure", 1); });
```

- **Beginner:** start the services one by one, logging how long each took. If anything fails, log it and shut down with an error code.
- **Staff:** **fail fast at startup.** A service that can't connect to Kafka or migrate the database should exit non-zero, so the orchestrator notices and restarts it (with backoff), rather than limp along "up" but broken. Timing each start shows which one makes deploys slow (for example, a large registry replay).

## The runtime: shared, lazy resources (`runtime.ts` lines 43–86)

```ts
44 const cfg = loadConfig();
45 const log = createLogger({ service: processName });
46 const metrics = new Registry();
47 registerProcessMetrics(metrics);
48 const lifecycle = new Lifecycle(log, { drainDelayMs: process.env.NODE_ENV === "production" ? 5_000 : 0 });
```

- **Beginner:** load and check the configuration, create the logger, the metrics registry (with Node's own health metrics) and the shutdown manager.
- **Staff:** `drainDelayMs` is 5 seconds in production: after a `SIGTERM`, the service reports "not ready" and **keeps serving** for 5 seconds while the load balancer notices and stops sending traffic. Without that pause, requests arriving in that window hit a closed port, which shows up as errors on every deploy.

```ts
58 bus() {
59   bus ??= (async () => {
60     const b = createBus(cfg.BUS, cfg.kafkaBrokers, log.child({ component: "bus" }), `storesense-${processName}`);
61     await b.start();
62     lifecycle.onShutdown("bus", () => b.stop());
63     return b;
64   })();
65   return bus;
```

- **Beginner:** create the Kafka connection the first time a service asks for it, and share the same one with every later caller.
- **Staff:**
  - **Lazy:** a service that doesn't use Kafka never connects.
  - **Shared:** all services in one process use one producer and one bus. With the in-memory bus that's *required* (they must share the same in-process topics).
  - **The promise is cached, not the result.** `bus ??= (async () => …)()` stores the promise immediately, so two services asking at the same moment get the **same** connection. Caching only the finished result would let both start their own connection: a classic async race.
  - The shutdown hook is registered at creation time. Hooks run in **reverse** order, so the bus (registered first) closes **last**, after the services that use it have stopped.

```ts
57 viewGroup: name => `view.${name}.${instanceId}`,
```

- **Beginner:** a name for temporary consumer groups, unique to this run of the process.
- **Staff:** in-memory views must re-read their topic from the start on every boot. A normal group name would resume from its saved position and miss everything before it. The `view.` prefix lets dashboards hide them and lets the bus delete them on clean shutdown.

## Configuration (`config.ts` lines 47–52)

```ts
48 const parsed = Env.safeParse(env);
49 if (!parsed.success) {
50   const problems = parsed.error.issues.map(i => `  ${i.path.join(".")}: ${i.message}`).join("\n");
51   throw new Error(`invalid configuration:\n${problems}`);
```

- **Beginner:** check every environment variable against rules at startup, and refuse to start with a clear list of problems.
- **Staff:** **12-factor configuration**, validated. A typo like `BUS=kafak` fails in the first millisecond with a precise message, rather than at 3 AM on the first request that needs Kafka. Defaults live in one schema, so `loadConfig` is also the documentation of every setting.

## Readiness and graceful shutdown (`lifecycle.ts`)

```ts
27 onShutdown(name: string, fn: () => Promise<void> | void) { this.hooks.push({ name, fn }); }
28 addReadinessCheck(name: string, check: () => boolean) { this.readyChecks.push({ name, check }); }
```

- **Beginner:** services register "what to do when stopping" and "am I ready yet?" checks.
- **Staff:** inversion of control: the lifecycle doesn't know about Kafka or Postgres; each component registers its own cleanup. Readiness checks (registry loaded, read model loaded) feed `/readyz`.

```ts
38 process.once("SIGTERM", () => void this.shutdown("SIGTERM"));
40 process.on("unhandledRejection", err => { this.log.error("unhandled promise rejection", { err }); void this.shutdown("unhandledRejection", 1); });
```

- **Beginner:** when the system asks the process to stop (SIGTERM), shut down cleanly. If a promise fails and nobody handles it, log it and shut down with an error.
- **Staff:**
  - `SIGTERM` is what Kubernetes, ECS, Docker and systemd send. Then they wait (30 s by default) before `SIGKILL`. Everything must fit in that window.
  - **Crash on unknown state:** an unhandled rejection means the program is in a state its author didn't plan for. Continuing risks corrupt data, so it shuts down (gracefully) and the orchestrator restarts it clean. The flip side: anything that *can* be handled must be handled, or this turns small bugs into outages. The malformed-URL crash in chapter 3 is exactly that.

```ts
44 async shutdown(reason: string, exitCode = 0) {
45   if (this.stopping) return;
48   await sleep(this.opts.drainDelayMs ?? 0);
49   for (const h of [...this.hooks].reverse()) {
51     await Promise.race([Promise.resolve(h.fn()), sleep(this.opts.hookTimeoutMs ?? 10_000).then(() => { throw new Error("timeout"); })]);
...
59   process.exit(exitCode);
```

- **Beginner:** stop only once. Wait a moment for the load balancer to notice. Run every cleanup step in reverse order, each with a 10-second limit. Then exit.
- **Staff:**
  - Line 45: `SIGTERM` followed by a crash during shutdown must not start a second shutdown.
  - **Reverse order** mirrors startup: HTTP servers close first (no new work), then consumers stop, then the shared bus and database pool close last.
  - **A timeout per hook:** one stuck hook (a Kafka broker that never answers) must not use up the whole grace period and get the process `SIGKILL`ed mid-flush.
  - **Tested:** `scripts/run-services.sh stop` sent `SIGTERM` to all nine services; all nine logged `bye` with exit code 0, and the temporary Kafka groups were deleted. Compare `kill -9` in the chaos tests: no cleanup, and the group waits for the session timeout before others take over.
