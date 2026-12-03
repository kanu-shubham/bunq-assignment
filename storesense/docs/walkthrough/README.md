# Line-by-line walkthrough

This follows **one real user action from the browser to the database and back**, file by file. Open the file next to the chapter: every code block shows its real line numbers.

Each block has two notes:

- **Beginner:** what the line literally does, in plain words.
- **Staff:** why it's written this way, what would break if it weren't, and what you'd change at scale.

Trivial lines (imports, closing brackets) are grouped; important lines get their own note.

## The journey

You open the dashboard, click a freezer, and press **Defrost**. Here is everything that happens, in order:

| Step | What happens | Chapter |
|---|---|---|
| 1 | The browser loads the page, opens a live stream, and renders | [1. Frontend](01-frontend.md) |
| 2 | The click sends `POST /api/commands` to the gateway | [1. Frontend](01-frontend.md) |
| 3 | The gateway rate-limits, picks an upstream, forwards with a timeout | [2. Gateway](02-gateway.md) |
| 4 | Node's HTTP layer parses, validates and traces the request | [3. HTTP framework](03-http-framework.md) |
| 5 | The command API saves the command **and** an outbox row in one transaction | [4. Write path](04-write-path.md) |
| 6 | The outbox relay publishes the row to Kafka | [5. Outbox and Kafka](05-outbox-and-kafka.md) |
| 7 | The store's edge receives the command, the device runs it, an ack flows back | [6. Edge](06-edge.md) |
| 8 | Meanwhile, every device's readings flow through the normaliser and the health checker | [7. Stream processing](07-stream-processing.md) |
| 9 | Readings are stored in Postgres in batches, exactly once | [8. Storage](08-storage.md) |
| 10 | The query API pushes the new state back to the browser | [9. Read path](09-read-path.md) |
| 0 | How a process starts all of this, and how it shuts down | [0. Startup](00-startup.md) |

Read 0 first if you want to know how the program boots; otherwise start at 1.

Writing this walkthrough line by line found **13 real issues**, including a remote crash and two security holes. They're all fixed, and listed [at the bottom of this page](#everything-fixed-while-writing-this-walkthrough).

## Everything fixed while writing this walkthrough

Reading code slowly, line by line, found **thirteen** issues in code that already passed its tests and survived load and chaos testing. That's the real lesson: tests cover what you thought of; careful reading covers what you didn't.

| # | Where | Problem | Severity |
|---|---|---|---|
| 1 | `platform/http.ts` | **One malformed URL (`%E0%A4%A`) crashed the whole process** (unhandled rejection) | Critical (remote DoS) |
| 2 | `gateway/service.ts` | **`X-Forwarded-For` trusted from any client**: rate limiting could be bypassed with a fake header | High (security) |
| 3 | `normaliser/normaliser.ts` | **A device could impersonate another** (payload `deviceId` trusted over the authenticated sender) | High (security) |
| 4 | `command-api/service.ts` | **Crash window lost `SET_MAX_TEMP` updates** after ack redelivery | High (data loss) |
| 5 | `edge/gateway.ts` | **Duplicate commands were applied twice** at the device | High (correctness) |
| 6 | `data/pg/telemetry.ts` | One failed partition stopped today's and tomorrow's from being created | Medium |
| 7 | `health/healthLogic.ts` | Random alert ids: redelivery could page on-call twice for one breach | Medium |
| 8 | `health/healthLogic.ts` | A late reading could leave `device.state` saying OFFLINE next to a BACK_ONLINE alert | Medium |
| 9 | `query-api/service.ts` | Overlapping timer ticks could pile load onto a slow Kafka | Medium |
| 10 | `outbox-relay/service.ts` | Shutdown didn't wait for the claim in progress | Medium |
| 11 | `edge/gateway.ts` | A store backlog drained one row per round trip (~10 min after a 4-hour outage) | Medium (performance) |
| 12 | command-api, query-api | Bad `If-Match`, non-UUID ids and bad `?from=` caused 500 instead of 4xx | Low |
| 13 | `public/app.js` | "undefined duplicates dropped" tile; error toasts ignored the API's error shape (and hid zod details) | Low |

Each has a regression test where it can be tested in isolation, and each chapter explains the fix where it happens.
