# Architecture and business rules

## Domain and money

`Money` stores `Decimal`, accepts decimal strings with at most two fractional
digits, and serializes with a fixed two-digit scale. HTTP and SQS inputs reject
non-positive operation amounts; negative values are only used internally for
arithmetic. Currency mismatches fail before persistence.

The wallet starts at version `1`. A non-zero initial balance creates an internal
`OPENING` transaction and a `CREDIT` ledger entry atomically. Every later
balance change increments the version and writes exactly one immutable ledger
entry. `LOSS` and rejected transactions do not write ledger entries.

## Persistence and concurrency

MikroORM owns PostgreSQL connections, transaction boundaries, and versioned
migrations. The critical writes use parameterized SQL inside
`EntityManager.transactional()` so PostgreSQL row locks, advisory locks,
`SKIP LOCKED`, and constraints are explicit.
Raw SQL helpers pass the active transaction context to MikroORM so every query
uses the connection held by that transaction.

Each use case forks its own EntityManager and locks the wallet with
`SELECT ... FOR UPDATE`. Different wallets are not serialized. A
transaction-scoped PostgreSQL advisory lock on the
idempotency key serializes requests using the same key, including requests
arriving at separate application instances. A unique database constraint
remains the final guard. Hash collisions in advisory-lock hashing can only
serialize unrelated keys; they cannot make duplicate effects possible.

Money uses PostgreSQL `numeric(20,2)`. Database constraints enforce wallet
uniqueness, non-negative balances, valid ledger arithmetic, one ledger row per
transaction, reference context, and currency consistency. A trigger rejects
ledger updates and deletes. The wallet update, transaction status, ledger,
inbox (for SQS), and outbox event are committed together.

## Idempotency and transaction semantics

The required `Idempotency-Key` is globally unique. A SHA-256 hash is calculated
over the sorted business fields (`providerId`, external transaction ID, player,
wallet, round, game, kind, money and optional reference); transport headers and
SQS metadata are excluded. An identical request returns its persisted result
and original balance snapshot; a different payload under the same key is `409`.

- `BET`: debit or reject with `INSUFFICIENT_FUNDS`.
- `WIN`: credit; an optional reference must be a processed `BET` in the same
  provider, player, wallet, currency and round.
- `LOSS`: process without changing balance.
- `REFUND`: credit a processed `BET` once, for its full amount.
- `ROLLBACK`: reverse a processed `BET`, `WIN`, or `REFUND` once per operation
  type. If its debit would overdraw the wallet, reject with
  `REVERSAL_INSUFFICIENT_FUNDS`.

Missing or still-pending references remain `PENDING_REFERENCE`. A worker retries
with exponential backoff; after ten due attempts the transaction is rejected
as `REFERENCE_NOT_FOUND`. Terminal statuses are never reprocessed.

## SQS inbox and transactional outbox

The FIFO request queue is an optimization, not a financial consistency
boundary. The consumer calls the same wagering use case as HTTP and inserts a
durable inbox row in the same SQL transaction. It acknowledges only after that
transaction commits. Invalid messages go to the DLQ; transient failures are
retried, with a five-delivery limit before manual DLQ transfer.

Integration events are stored in the same database transaction as the wallet
operation. Publishers claim rows using `FOR UPDATE SKIP LOCKED` plus an expiring
lease, publish only after commit, and retry with backoff. A crash after SQS
accepts an event but before its outbox row is marked published can cause a
duplicate; the stable `eventId` is the consumer deduplication key. SQS FIFO
deduplication is not treated as an indefinite guarantee.

## Authentication

Authentication is intentionally omitted: the challenge explicitly accepts
documenting this choice and gives it no evaluation points. The API has a clear
controller boundary where an OIDC guard (for example, Keycloak or Zitadel)
should be installed before production use. Health endpoints remain open.

## Operations and known limits

`/health/live` checks only process liveness; `/health/ready` checks PostgreSQL
and both SQS queues. `/metrics` exposes process-local Prometheus counters for
statuses, duplicates, retries, DLQ transfers, lock conflicts, processing
duration, and outbox lag. Scrape every application instance; counters are not
shared between instances.

The ten-attempt reference policy and five-delivery SQS policy are explicit
timebox choices. Outbox events retry indefinitely to avoid losing committed
events. This implementation does not include multi-process race tests,
automated crash/restart tests, a production OIDC provider, or durable metrics
aggregation; those remain follow-up work for a production deployment.
