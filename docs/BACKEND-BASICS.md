# Backend basics: what a beginner should know first

Read this before the two platforms (`java-backend-platform/` and `node-backend-platform/`). Every idea has a **"In your code"** line pointing to where you can see it working.

Suggested order: sections 1 to 5 in week one, 6 to 10 in week two, then the platforms' `docs/LEARNING.md`.

---

## 1. What a backend is

A **frontend** is what the user sees: a web page or a mobile app. A **backend** is the program on a server that the frontend talks to. It:
- receives requests ("send 25 euros to Bob"),
- checks them (is the amount valid? does Alice have the money?),
- stores data (in a database),
- answers (a "done" or "refused" response).

The backend is where the rules and the data live. The frontend can never be trusted: anyone can send any request, so **the backend must check everything**.

**In your code:** `ledger-service` checks every transfer itself, even though the gateway forwarded it.

---

## 2. HTTP: how frontends and backends talk

A request has:
- a **method** (what to do),
- a **path** (what it's about),
- **headers** (extra information),
- sometimes a **body** (data, usually JSON).

```
POST /v1/transfers                          ← method + path
Content-Type: application/json              ← headers
Idempotency-Key: 7f3e...

{"fromAccount":"a1","toAccount":"b2","amountCents":2500,"currency":"EUR"}   ← body
```

| Method | Meaning | Safe to repeat? |
|---|---|---|
| GET | Read something | Yes |
| POST | Create something or do an action | **No**, unless it carries an idempotency key |
| PUT | Replace something | Yes |
| PATCH | Change part of something | Depends |
| DELETE | Remove something | Yes |

**Status codes** tell the caller what happened. Learn these by heart:

| Code | Meaning | Example in your code |
|---|---|---|
| 200 OK | Worked | Read an account; replayed transfer |
| 201 Created | Something new was made | New account or transfer |
| 400 Bad Request | Your request is malformed | Missing field, missing Idempotency-Key |
| 401 / 403 | Not logged in / not allowed | (Not built yet: authentication) |
| 404 Not Found | Doesn't exist | Unknown account id |
| 409 Conflict | Clashes with current state | Same idempotency key, different body |
| 422 Unprocessable | Understood, but the rules say no | Insufficient funds |
| 429 Too Many Requests | Slow down | Rate limit hit |
| 500 Internal Error | Our bug | Should never happen |
| 502 Bad Gateway | A service behind us failed | Ledger kept failing |
| 503 Unavailable | Overloaded or down, try later | Load shedding, open circuit |
| 504 Gateway Timeout | A service behind us was too slow | Ledger didn't answer in time |

Rule of thumb: **4xx is the caller's fault, 5xx is the server's.** Clients may retry 5xx and 429, never 4xx.

---

## 3. JSON and APIs

**JSON** is the text format APIs use:

```json
{"id": "a1", "owner": "alice", "balanceCents": 7500, "tags": ["vip"]}
```

An **API** is the set of requests a backend accepts and what it answers. **REST** is a style for designing them:
- nouns in paths (`/accounts/{id}`),
- methods for verbs (GET, POST),
- status codes for outcomes.

Good API habits, all in your code:
- **One error shape:** `{"error": {"code": "NOT_FOUND", "message": "..."}}`. The `code` is for programs, the `message` for humans.
- **Version the path** (`/v1/...`) so you can change things later without breaking old apps.
- **Validate input at the door** and say exactly what's wrong (`"amountCents must not be null"`).

---

## 4. Money: never use floating point

```java
System.out.println(0.1 + 0.2);   // 0.30000000000000004
```

Floating-point numbers (`double`, JavaScript `number` with decimals) can't represent most decimals exactly. For money, use **whole cents in an integer** (`long amountCents = 2500` means 25.00), or `BigDecimal` in Java.

**In your code:** every amount is `amountCents` (`long` / `bigint`).

---

## 5. Databases and SQL

A **relational database** (Postgres, MySQL) stores data in **tables**: rows and columns, like a spreadsheet with strict rules. You talk to it in **SQL**:

```sql
select id, balance_cents from accounts where owner = 'alice';            -- read
insert into accounts (id, owner, balance_cents) values ('a1', 'alice', 10000);
update accounts set balance_cents = balance_cents - 2500 where id = 'a1';
delete from accounts where id = 'a1';
```

Words you must know:

| Term | Meaning | In your code |
|---|---|---|
| Primary key | The unique id of a row | `accounts.id` |
| Foreign key | A column pointing at another table's row; the database refuses broken links | `transfers.from_account references accounts(id)` |
| Unique constraint | No two rows may share this value | `transfers.idempotency_key` |
| Check constraint | A rule every row must obey | `balance_cents >= 0` |
| Index | A lookup structure that makes searches fast (like a book index); costs some write speed | `ledger_entries (account_id, id desc)` |
| Migration | A versioned script that changes the schema, applied in order | `V1__init.sql`, `001_init.sql` |
| Connection pool | A fixed set of open database connections reused by all requests | Hikari (Java), `pg.Pool` (Node) |

**Constraints are your safety net.** Code has bugs; the database rules still hold.

### Transactions and ACID
A **transaction** groups several changes so they happen **all or nothing**:

```sql
begin;
update accounts set balance_cents = balance_cents - 2500 where id = 'alice';
update accounts set balance_cents = balance_cents + 2500 where id = 'bob';
commit;   -- both happen, or (on error / rollback) neither does
```

**ACID:**
- **Atomic:** all or nothing.
- **Consistent:** the rules always hold.
- **Isolated:** concurrent transactions don't see each other's half-done work.
- **Durable:** once committed, it survives a crash.

**In your code:** one transfer is one transaction in `LedgerService.transfer`.

---

## 6. Concurrency: many things at once

A real server handles many requests **at the same time**. That creates bugs that never show up when you test alone.

**The classic bug, a lost update:**

```
Request 1 reads balance = 100      Request 2 reads balance = 100
Request 1 writes 100 - 30 = 70     Request 2 writes 100 - 50 = 50   ← request 1's change is lost
```

**Fixes:**
1. Let the database do it in one step: `update ... set balance = balance - 30 where balance >= 30`.
2. Lock the row first: `select ... for update`.
3. Optimistic locking: a version number, and retry if someone else changed the row.

**In your code:** the demos (`L3RaceConditions.java`, `03-race-conditions.ts`) show the naive version letting **100 withdrawals "succeed" against a balance of 50**.

Terms:

| Term | Meaning |
|---|---|
| Thread | One line of execution. Java runs many threads. Node runs your code on one thread plus async I/O |
| Race condition | The result depends on timing between concurrent operations |
| Lock | Only one thread at a time may enter |
| Deadlock | Two parties each wait for the other's lock forever. Fix: always lock in the same order |
| Atomic | Happens as one indivisible step |
| Async / await | Start a slow operation and do other work until it finishes (Node, `CompletableFuture`) |

**Node in one sentence:** never run long synchronous work in a request handler, because it blocks *everyone* (`01-event-loop.ts`: 575 ms blocked).

**Java in one sentence:** use virtual threads for waiting-heavy work, and protect shared data with the right tool (`L1VirtualThreads`, `L3RaceConditions`).

---

## 7. Idempotency: making retries safe

Networks fail. A client sends "pay 25 euros", the connection drops, and it doesn't know whether the payment happened. If it retries, Bob might get paid twice.

The fix:
1. The client sends a unique **Idempotency-Key** with the request.
2. The server stores the key with the result, in the same transaction as the payment.
3. A retry with the same key gets the stored result, and no money moves again.

**Idempotent** means doing it twice has the same effect as doing it once.

**In your code:** the `Idempotency-Key` header. The test sends 20 identical requests at once, and money moves exactly once.

---

## 8. Caching

A **cache** keeps a copy of data somewhere fast (memory, Redis) so you don't ask the slow source every time.

- **Cache-aside:** look in the cache; if it's missing, load from the database and store a copy with an expiry time (TTL).
- **The catch: cached data can be stale.** Never use a cached balance to approve a payment. Use caches for things where being a few seconds old is fine.
- **Cache stampede:** a popular entry expires and 1,000 requests hit the database together. The fix is singleflight: only one loads, the rest wait for its result.

**In your code:** the overview endpoint (`CacheAside`, 2-second TTL).

---

## 9. Microservices, queues and events

- **Monolith:** one program does everything. It's simple, and the right start for most projects.
- **Microservices:** separate programs (services), each owning one job and **its own data**, talking over the network. Teams can deploy and scale independently, but you pay in network failures, harder debugging and harder consistency.

Services talk in two ways:

| Style | How | When |
|---|---|---|
| Synchronous | HTTP request, wait for the answer | The caller needs the answer *now* ("is this account valid?") |
| Asynchronous | Publish an **event** to a queue or log (Kafka); interested services react later | Others only need to *know* ("a transfer completed") |

**Kafka basics:** a **topic** is an append-only log of events, split into **partitions**. Producers write; consumers read at their own pace, in **consumer groups**. Messages are kept after reading, so several services can each read everything.

**At-least-once:** an event may arrive twice, so consumers must ignore duplicates (by event id).

**In your code:** the ledger publishes `transfer.completed`. The notifier and risk services both receive it, independently.

---

## 10. Things every production service has

| Thing | Why | In your code |
|---|---|---|
| Logs (structured JSON) | Find out what happened | pino (Node), ECS logging (Java) |
| Request id | Follow one request through every service's logs | `x-request-id` |
| Metrics | Numbers over time: requests/s, error rate, latency **percentiles** | `/metrics`, `/actuator/prometheus` |
| Health checks | Is it alive? Is it ready for traffic? | `/health/live`, `/actuator/health/readiness` |
| Timeouts | Never wait forever for another service | `HttpRequest.timeout`, `withTimeout` |
| Graceful shutdown | Finish in-flight requests before stopping | `server.shutdown: graceful`, `shutdown.ts` |
| Config from environment | Same code everywhere, different settings | `${DATABASE_URL:...}` |
| Tests | Prove it works, and keep it working | 54 Node + 56 Java tests |

**Percentiles:** **p50** is the typical request. **p99** is the slowest 1 in 100, and it's what your unhappiest users feel. Averages hide slow requests, so always look at p95 and p99.

---

## 11. Tools you'll use every day

| Tool | Learn first |
|---|---|
| **Git** | `clone`, `status`, `add`, `commit`, `push`, `pull`, branches, reading a diff |
| **Terminal** | `cd`, `ls`, `cat`, `grep`, pipes `\|`, environment variables |
| **curl** | `curl -s -XPOST url -H 'content-type: application/json' -d '{...}'` |
| **psql** | `\dt` (tables), `\d table` (columns), run SQL |
| **Docker** | Images versus containers, `docker compose up`, reading `docker-compose.yml` |
| **Your IDE's debugger** | Breakpoints, stepping, watching variables |
| **Build tool** | Maven (`mvn verify`) or npm (`npm test`) |

---

## 12. Common beginner mistakes

1. Trusting the frontend and not validating on the server.
2. Using `double` or floats for money.
3. "Read, change in code, write back" without a transaction or lock (lost updates).
4. Calling another service with no timeout.
5. Retrying a POST that has no idempotency key, so the work runs twice.
6. Building SQL by gluing strings together with user input. That's **SQL injection**: always use parameters (`?` or `$1`).
7. Swallowing errors (`catch (e) {}`), so the failure disappears.
8. Logging passwords, tokens or full card numbers.
9. `await` inside a loop for independent calls, when they could run in parallel.
10. `SELECT *` with no `LIMIT` on a big table, or deep `OFFSET` pagination.
11. Caching data that must be exact.
12. Only testing alone. Concurrency bugs only appear under concurrent load.

---

## 13. How to read the two platforms as a beginner

1. Start the system and send requests with curl (README "Try it"). Watch it work before reading code.
2. Read **one request end to end**: gateway controller → ledger controller → `LedgerService.transfer` → SQL. Follow it with the debugger.
3. Read the **migrations** (`V1__init.sql`) to see the data model.
4. Run the **demos**, in order, and the **tests** one by one. Each test name is a sentence saying what it proves.
5. Then follow `docs/LEARNING.md`, level by level.

You don't need to understand everything at once. Get comfortable with sections 1 to 5, then build on them.
