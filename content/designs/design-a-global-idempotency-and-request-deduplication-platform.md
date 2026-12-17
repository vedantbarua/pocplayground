---
number: 99
title: Design a Global Idempotency and Request Deduplication Platform
summary: Prevent repeated API calls and events from applying side effects twice using scoped idempotency keys, atomic claim-and-commit, response replay, execution leases, regional ownership, and bounded retention.
category: Distributed systems
date: "December 16, 2026"
readTime: 16 min read
scale: 100B operations/day · 10M decisions/second · trillions of retained deduplication records
---

## Understanding the Problem

### What is a Global Idempotency and Request Deduplication Platform?

Distributed systems retry. Clients lose responses, load balancers time out, workers crash after committing, queues redeliver, and operators replay batches. A retry is necessary for availability, but repeating a non-idempotent operation can charge a card twice, create duplicate orders, send several emails, or allocate the same logical resource more than once.

An idempotency platform gives repeated attempts for one logical operation a single stable outcome. It coordinates concurrent attempts, records the committed result, and safely replays that result until the duplicate window expires.

The difficult boundary is the side effect itself. Recording “done” before the business transaction can lose work; recording it afterward can duplicate work after a crash. The platform must integrate atomically with local state or use a durable workflow when the effect spans systems.

### Core Functional Requirements

- Accept caller-supplied idempotency keys scoped to an operation
- Reject reuse of one key with a different request
- Elect one execution owner among concurrent attempts
- Replay a completed response without re-executing side effects
- Recover abandoned in-progress attempts through fenced leases
- Support API requests, asynchronous commands, and event consumers
- Store compact success and deterministic failure outcomes
- Allow status polling for long-running operations
- Enforce configurable duplicate-retention windows
- Support tenant isolation and regional residency
- Explain whether a response was executed, joined, or replayed
- Reconcile idempotency state with business state after failures

### Core Non-Functional Requirements

- Decision latency below 10 milliseconds at p99 regionally
- At least 99.99% availability
- Ten million decisions per second globally
- Linearizable ownership for one idempotency scope
- No duplicate committed effect within the documented boundary
- Bounded storage through expiry and compaction
- Protection against high-cardinality key abuse and hot keys


### Below the Line (Out of Scope)

This design focuses on the core requirements above. Adjacent product features are included only when they materially affect architecture, scale, reliability, privacy, or safety.

## The Set Up

### Planning the Approach

Start with the smallest end-to-end version of the global idempotency and request deduplication platform. Define the core state and interface, make one request path correct and durable, then use the deep dives to remove bottlenecks, contain failures, and extend the design across regions.

## Idempotency is not exactly-once delivery

Networks and queues commonly provide at-least-once delivery. Idempotency makes repeated delivery safe by ensuring the business effect is applied once for a defined operation key.

The platform does not make arbitrary external actions exactly once. If a downstream provider neither accepts an idempotency key nor exposes a queryable transaction identity, a crash can leave the outcome ambiguous. That uncertainty must be modeled and reconciled rather than hidden.

## Operation identity

The effective identity is a tuple, not just a client string:

```text
(tenant_id, caller_id, operation_name, idempotency_key, API_version)
```

Scoping prevents two tenants or endpoints from colliding accidentally. The key is opaque, high entropy, and stable across retries of the same logical action.

### Request fingerprint

The platform canonicalizes the semantic request and computes a keyed digest:

```text
fingerprint = HMAC(domain_key, canonical_request)
```

Repeated attempts must match the stored fingerprint. Reusing a key with different parameters returns a conflict instead of replaying an unrelated response.

Canonicalization is versioned. It excludes transport-only fields such as trace IDs while including every input that changes the effect.

## Back-of-the-Envelope Estimation

Assume:

- 100 billion new protected operations per day
- 10 million claim or replay decisions per second at peak
- 20% of traffic consists of retries or concurrent duplicates during incidents
- 30-day default retention
- 1 KB average compact record and cached response metadata
- 100 regions

At 100 billion records per day, 30 days yields three trillion records and roughly 3 PB before replication. Large response bodies cannot live inline. They are compressed, stored in object storage, or reconstructed from business state.

## High-Level Design

```mermaid
flowchart LR
    C[Clients and workers] --> G[Regional idempotency gateway]
    G --> S[Strongly consistent operation shards]
    G --> P[Policy and schema registry]
    S --> L[Lifecycle change log]
    L --> R[Regional replay cache]
    S --> B[Response blob store]
    A[Applications] --> G
    S --> X[Reconciliation pipeline]
    X --> D[Business state adapters]
```

The gateway validates scope and fingerprints. Operation shards serialize claims for each key. Applications execute effects and atomically commit an outcome where possible. A cache accelerates completed replays but never decides ownership independently.


## Potential Deep Dives

With the core design established, the remaining sections test the decisions that usually matter most in a system-design interview: data distribution, consistency, scaling limits, failure recovery, security, and operational trade-offs.

## Defining the Core Entities

```text
IdempotencyRecord {
  operation_scope
  request_fingerprint
  state
  owner_attempt_id
  execution_epoch
  lease_expires_at
  outcome_class
  response_status
  response_headers
  response_inline_or_pointer
  business_reference
  created_at
  completed_at
  expires_at
  revision
}
```

States are:

```text
ABSENT -> CLAIMED -> COMMITTED
                  -> FAILED_FINAL
                  -> AMBIGUOUS
CLAIMED -> AVAILABLE after safe lease recovery
```

`FAILED_FINAL` stores deterministic failures that should replay. Transient infrastructure errors usually release or expire the claim so a later attempt can retry.

## Basic request flow

```mermaid
sequenceDiagram
    participant C as Client
    participant G as Idempotency gateway
    participant S as Operation shard
    participant A as Application
    C->>G: Request with key and payload
    G->>S: Claim(scope, fingerprint, attempt)
    alt First attempt
      S-->>G: CLAIMED with epoch and lease
      G->>A: Execute with claim token
      A-->>G: Outcome
      G->>S: Commit outcome conditionally
      S-->>G: COMMITTED
      G-->>C: Original response
    else Completed duplicate
      S-->>G: COMMITTED outcome
      G-->>C: Replayed response
    else Concurrent duplicate
      S-->>G: CLAIMED by another attempt
      G-->>C: Wait, poll, or operation status
    end
```

The claim token includes operation scope, fingerprint, owner attempt, execution epoch, and expiry. Commit succeeds only for the current epoch.

## Atomic claim

The shard performs a conditional transaction:

1. If no record exists, create `CLAIMED`
2. If a completed record with matching fingerprint exists, return its outcome
3. If the fingerprint differs, return key-reuse conflict
4. If another valid claim exists, return in-progress state
5. If the claim is expired and recoverable, advance the epoch and elect a new owner

Only the authoritative shard may transfer ownership. Cache misses never authorize execution.

## Execution leases and fencing

The first attempt receives a short lease. Long-running work renews it while making progress. Lease expiry permits recovery but does not automatically prove the old execution stopped.

Every business write carries the execution epoch. Systems integrated with the platform reject writes from an older epoch after ownership transfers.

Without fencing, a paused process can wake after lease expiry and apply a late effect concurrently with the replacement attempt.

### Lease duration

Leases should exceed normal request duration but remain short enough to recover promptly. The platform supports operation-specific values and bounded renewal. A stuck client cannot extend a claim forever.

## The atomicity boundary

The safest design stores business state and idempotency outcome in one database transaction:

```mermaid
sequenceDiagram
    participant A as Application
    participant DB as Business database
    A->>DB: Begin transaction
    A->>DB: Insert or update business record
    A->>DB: Insert committed idempotency outcome
    A->>DB: Commit transaction
    DB-->>A: Durable success
```

The central platform can supply schemas, libraries, and claim tokens, while the final committed marker lives beside the business effect. A change-data-capture stream copies the outcome to the global replay tier.

### Why a remote commit is insufficient

If the application commits the business row and crashes before telling the idempotency service, a retry can repeat the effect. If it marks the key committed first and crashes before the business write, the operation is lost.

There is no ordering that fixes this dual-write problem without a transaction, an idempotent downstream operation, or a reconciliation protocol.

## Transactional outbox pattern

For asynchronous side effects, the application atomically writes business state and an outbox command. A worker delivers the command with the same operation identity.

```mermaid
flowchart LR
    R[API request] --> T[Database transaction]
    T --> B[Business row]
    T --> O[Outbox row]
    O --> W[Outbox worker]
    W --> D[Downstream service with idempotency key]
    D --> O
```

The outbox guarantees the command is eventually attempted. Downstream idempotency guarantees redelivery does not duplicate the effect.

## External providers

The platform classifies integrations:

- **Native idempotency:** provider accepts a stable key and replays outcome
- **Queryable reference:** caller supplies a unique merchant or client reference that can be searched
- **Compensatable:** duplicates can be detected and reversed through a saga
- **Ambiguous:** provider offers no stable key or reliable query

Ambiguous integrations cannot promise exactly-once effects. They enter an `AMBIGUOUS` state after uncertain timeouts, stop automatic retries, and trigger reconciliation or human review.

## Response replay

Completed duplicates should receive the same semantic outcome, but not necessarily byte-for-byte transport metadata.

Store:

- HTTP or RPC status
- Stable application error code
- Safe response headers
- Small response body or pointer
- Business resource reference
- Response schema version

Hop-by-hop headers, trace IDs, dates, expiring signatures, and authentication cookies are regenerated or omitted.

Large responses are reconstructed from the committed business resource or stored encrypted in an object store with the same retention as the idempotency record.

### Deterministic failures

Validation errors caused by the request can be stored as final outcomes. Dependency timeouts and overload errors should usually not be cached as permanent failure.

Policy defines which error classes are replayable. Applications cannot mark arbitrary internal errors final without an approved contract.

## Concurrent duplicates

When a second request finds an active claim, the platform can:

- Wait briefly on a shard-local completion notification
- Return `202 Accepted` with an operation-status URL
- Return a conflict or in-progress response with retry guidance
- Join the original execution stream for supported protocols

Waiting is bounded. Thousands of duplicate callers never create thousands of watchers on the database record; a regional notification tier multiplexes completion.

## Long-running operations

Operations that take minutes or hours return an operation resource:

```text
OperationStatus {
  operation_id
  idempotency_scope
  state
  progress_class
  result_reference
  retry_after
  updated_at
}
```

The idempotency key identifies creation of the long-running operation. The workflow engine then owns durable steps and compensation. Repeated create requests return the same operation ID.

## Event and message deduplication

Consumers derive a deduplication identity from producer, topic, partition, and event ID or from a domain operation ID.

The consumer transaction should atomically record the event ID and apply local business state. If the broker and database support coordinated offset commits, the offset advances with the transaction; otherwise inbox and outbox patterns bridge the boundary.

```text
ConsumerInbox {
  consumer_group
  event_id
  payload_fingerprint
  status
  business_reference
  processed_at
  expires_at
}
```

The deduplication retention window must exceed the broker's maximum redelivery and replay horizon. Replaying older archives requires a separate replay namespace so expired production keys are not assumed safe.

## Batch idempotency

A batch has one identity and each item has its own stable subkey. This supports partial progress without reapplying successful items.

Batch retries use the same immutable item set or an explicit batch version. Adding items under the same key is rejected because it changes the request fingerprint.

For atomic all-or-nothing batches, the business datastore must provide the atomicity. The idempotency service cannot manufacture a distributed transaction over unrelated systems.

## Regional ownership

Each operation scope maps to a home region through tenant residency and consistent routing. Claims and commits for that key go to one authoritative shard.

```mermaid
flowchart LR
    C[Global client] --> E[Nearest edge]
    E --> D[Operation directory]
    D --> H[Home-region shard]
    H --> L[Replication log]
    L --> C1[Regional replay caches]
    L --> C2[Disaster-recovery replica]
```

Completed replay caches may serve locally when policy allows, but all new ownership decisions route home.

### Regional failure

Two modes are available:

- Fail closed for high-value effects until the home region recovers
- Promote a synchronous replica using a higher ownership epoch after fencing the old region

The platform never permits active-active independent claims for one key. Reduced latency is not worth duplicate financial or security effects.

## Sharding and hot keys

Records are sharded by a keyed hash of the full operation scope. This distributes unrelated operations while keeping one key on one shard.

A hot key caused by a retry storm is handled with:

- Edge request coalescing
- Cached completed outcomes
- One shard-local completion channel
- Per-key attempt rate limits
- Exponential retry guidance with jitter
- Abuse detection for mismatched fingerprints

The system does not scale one logical operation by allowing several owners.

## Retention and expiry

The duplicate window depends on product semantics:

- Minutes for ephemeral UI actions
- Days for order creation
- Months for payment or compliance workflows
- At least the replay horizon for event consumers

Expiry removes replay protection. Reusing the same key afterward may create a new effect, so API documentation must state the retention guarantee.

Records transition to an expiration partition and are removed only after replicas, caches, blobs, and indexes agree. A short tombstone prevents delayed replica writes from resurrecting an expired record inconsistently.

### Privacy and deletion

Keys should be random and contain no email, account number, or personal data. Fingerprints are keyed and request bodies are not retained by default.

Response data follows the underlying resource's retention and deletion policy. The record can retain a minimal nonpersonal duplicate marker after sensitive response content is removed.

## API or System Interface

Typical request headers or RPC metadata include:

```text
Idempotency-Key: caller-generated opaque key
Idempotency-Scope: inferred from authenticated tenant and operation
```

Responses expose safe diagnostics:

```text
Idempotency-Status: executed | replayed | joined | in-progress
Idempotency-Expires-At: documented duplicate horizon
Operation-Id: stable status resource when asynchronous
```

Clients must reuse a key only for the exact same logical request and persist it across uncertainty. Generating a new key after timeout defeats protection.

## Security controls

- Derive tenant and caller scope from authenticated identity
- Enforce operation-level authorization before replaying response data
- Use keyed request fingerprints to resist offline guessing
- Encrypt stored outcomes and response blobs
- Redact keys and payloads from routine logs
- Rate-limit new keys, retries, polls, and key conflicts separately
- Fence claims with signed execution epochs
- Audit administrative replay, repair, and retention changes
- Prevent cross-environment reuse through namespace separation
- Limit response replay to callers allowed to view the current resource

Idempotency is not authorization. A valid key does not grant access to the associated result.

## Abuse scenarios

Attackers may generate unlimited keys to exhaust storage, probe key existence, or pin claims indefinitely. Controls include tenant quotas, entropy and length checks, maximum active claims, bounded lease renewal, and generic cross-scope errors.

Repeated fingerprint conflicts are strong indicators of a client bug or attack and trigger alerts without exposing the stored request.

## Failure scenarios

### Client times out before receiving success

The client retries with the same key. If commit finished, it receives the stored outcome; if execution remains active, it waits or polls.

### Gateway crashes after claim

The lease expires. A replacement attempt advances the epoch only after the business adapter confirms safe recovery or the operation contract supports fenced re-execution.

### Application commits business state but not remote outcome

Reconciliation locates the business row by operation ID and repairs the idempotency record. Preferred integrations avoid this gap with a local transaction.

### Response blob is unavailable

The platform reconstructs from the business reference when supported. Otherwise it returns the committed status and stable resource reference rather than re-executing.

### Shard leader fails

A replica takes leadership through consensus. Conditional records and epochs preserve one owner. Clients retry the claim idempotently.

### Clock skew

Servers evaluate lease and retention deadlines using trusted time. Client timestamps never decide ownership.

### Region partition

The home side continues if it retains quorum. Other regions route to it or fail closed. They do not create shadow claims.

### Record expires too early

Late duplicates may execute again. Retention configuration is therefore part of the API contract, monitored against observed retry and replay age.

### Cache contains stale in-progress state

Only completed outcomes are broadly cached. Ownership and recovery always consult the authoritative shard.

## Reconciliation

Continuous jobs compare:

- Claimed records against application operation tables
- Committed records against business resources
- Response pointers against blob existence
- Event inbox records against committed offsets
- Expiry indexes against primary records
- Regional replicas and caches against authoritative revisions
- Ambiguous operations against downstream provider queries

Repairs are conditional and auditable. Reconciliation never blindly repeats an uncertain side effect.

## Observability

Track:

- New claims, replays, joins, conflicts, and in-progress responses
- Claim and commit latency
- Retry age and attempts per operation
- Lease expiry, takeover, and fencing rejection
- Deterministic versus transient failure outcomes
- Ambiguous operations and reconciliation age
- Response reconstruction and blob failures
- Storage volume and expiry lag
- Hot-key coalescing effectiveness
- Region failover and cross-region routing

Metrics use hashed scope buckets and operation classes rather than raw keys.

### SLOs

- 99.99% availability for healthy regional claim and replay operations
- 99.9% of regional decisions complete within 10 milliseconds
- Zero concurrent valid execution owners for one scope and epoch
- 99.99% of committed outcomes replay consistently during retention
- 99.9% of abandoned claims recover within the operation-specific objective
- 100% of ambiguous external outcomes enter reconciliation rather than automatic blind retry

## Design Trade-offs

### Central service versus local transaction

A central service standardizes claims and replay but cannot atomically commit arbitrary business state. Store the final marker with the effect whenever possible and replicate it outward.

### Waiting versus asynchronous status

Waiting gives a simple client experience for short requests but consumes connections during slow work. Long operations should return a stable operation resource.

### Full response versus business reference

Storing full responses makes exact replay easy but increases cost and sensitive-data retention. Prefer compact outcomes and reconstruction from committed state.

### Long versus short retention

Long retention protects against delayed retries but stores more metadata and response data. Size the window from business risk and actual replay horizons.

### Active-active versus single ownership

Multi-writer claims reduce cross-region latency but create conflict windows for irreversible effects. Route one operation scope to a fenced owner.

### Fail open versus fail closed

Executing when idempotency state is unavailable preserves availability but risks duplicate effects. High-value operations fail closed; explicitly low-risk operations may use application-local safeguards.

## Evolution path

1. Start with an application-local idempotency table and one database transaction.
2. Add standard SDKs, request fingerprinting, response replay, and expiry.
3. Introduce a regional claim service, execution leases, long-running status, and transactional outbox support.
4. Add home-region ownership, disaster-recovery fencing, event inboxes, and reconciliation adapters.
5. Mature with automatic contract validation, ambiguity workflows, adaptive retention, and organization-wide duplicate-risk audits.

## Final Design Recap

The platform assigns one scoped operation identity to every retryable effect. A strongly consistent home-region shard atomically claims the key, validates its request fingerprint, and issues a fenced execution epoch. Concurrent attempts either join the owner, poll a stable operation resource, or replay the committed outcome. Completed state and safe response metadata remain available for a documented duplicate window.

Correctness ultimately lives at the side-effect boundary. Business writes and final idempotency markers commit in one local transaction where possible; asynchronous work uses inboxes, outboxes, and downstream keys. External calls with uncertain outcomes become explicit ambiguous operations for reconciliation, never blind retries. Regional ownership avoids split execution, retention bounds storage, and keyed fingerprints prevent one key from representing different work. The result does not promise magical exactly-once networking-it provides a concrete once-only business effect wherever the underlying system exposes a boundary that can actually be made atomic.
