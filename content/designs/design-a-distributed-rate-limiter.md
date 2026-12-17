---
number: 2
title: Design a Distributed Rate Limiter
summary: Protect APIs consistently across regions while keeping enforcement fast and failure modes predictable.
category: Distributed systems
date: "August 29, 2026"
readTime: 14 min read
scale: 1M decisions/second
---

## Understanding the Problem

### What is a Distributed Rate Limiter?

The limiter evaluates a policy for each request and returns a decision in a few milliseconds. Limits may apply per user, API key, route, or tenant.

### Core Functional Requirements

- Low-latency decisions
- Consistent limits across instances
- Configurable windows and quotas
- Safe behavior during dependency failures

### Core Non-Functional Requirements

- Return regional decisions in under 5 milliseconds at p99
- Sustain at least 1 million decisions per second
- Keep limits consistent across service instances
- Continue with an explicit fail-open or fail-closed policy during dependency failure


### Below the Line (Out of Scope)

This design focuses on the core requirements above. Adjacent product features are included only when they materially affect architecture, scale, reliability, privacy, or safety.

## The Set Up

### Planning the Approach

Start with the smallest end-to-end version of the distributed rate limiter. Define the core state and interface, make one request path correct and durable, then use the deep dives to remove bottlenecks, contain failures, and extend the design across regions.

## Back-of-the-Envelope Estimation

At 1 million decisions per second, the service evaluates 86.4 billion requests per day. If one decision touches a 64-byte counter record, raw counter traffic reaches roughly 64 MB/second before replication. Most keys are cold, so capacity is driven by peak decision throughput, hot-key skew, and the number of simultaneously active windows rather than long-term storage.

## API or System Interface

```text
CheckAndConsume(policy_key, subject_key, cost, request_id)
  -> allowed
  -> remaining
  -> retry_after
  -> policy_version
```

The request ID makes client retries safe. A response identifies the policy version so operators can explain a decision after configuration changes.

## Algorithm

A token bucket supports bursts while enforcing a stable average rate. Each key stores its current tokens and last refill timestamp. An atomic script updates both values in one operation.

## High-Level Design

Application servers call a local rate-limit client. The client evaluates cached policies and executes an atomic operation in a regional Redis cluster. Configuration changes arrive through a pub/sub channel.

```mermaid
flowchart LR
  Request --> Gateway
  Gateway --> Client[Rate-limit Client]
  Client --> Policy[Policy Cache]
  Client --> Redis[(Regional Redis)]
  Redis --> Decision{Allowed?}
  Decision -->|Yes| Service
  Decision -->|No| Reject[429 Response]
```


## Potential Deep Dives

With the core design established, the remaining sections test the decisions that usually matter most in a system-design interview: data distribution, consistency, scaling limits, failure recovery, security, and operational trade-offs.

## Defining the Core Entities

```text
Policy {
  policy_id, scope, key_expression,
  algorithm, limit, burst, window,
  enforcement_mode, version
}

BucketState {
  policy_id, subject_key,
  available_tokens, last_refill_time,
  revision, expires_at
}
```

The policy describes who is limited and how. Bucket state is the minimal mutable enforcement record. Keeping configuration separate from counters allows policies to be reviewed and distributed without rewriting every active key.

The subject key might be a user, API key, tenant, IP prefix, route, or composite such as `(tenant, model, region)`. Keys must be derived from authenticated context when possible; trusting an arbitrary client header lets attackers choose a new bucket for every request.

## Rate-limiting algorithms

### Fixed window

Count requests in a wall-clock interval. It is cheap and easy to explain, but a client can send one full limit at the end of a window and another at the start of the next.

### Sliding log and sliding window

A sliding log stores every request timestamp and is exact but expensive. A sliding-window counter approximates it by weighting the current and previous fixed windows. It smooths boundaries with bounded state.

### Token bucket

Tokens refill at a stable rate up to a burst capacity. Each request spends tokens. This permits intentional bursts while enforcing a long-term average and is the usual API-gateway choice.

```text
elapsed = max(0, now - last_refill)
available = min(burst, tokens + elapsed * refill_rate)

if available >= cost:
    allow and store available - cost
else:
    deny and compute retry_after
```

### Leaky bucket

Requests drain at a constant rate, often through a queue. It shapes traffic rather than simply rejecting excess and is useful when a downstream service needs a smooth workload.

Algorithm choice follows product semantics. A login endpoint may need a strict sliding limit; an API plan often wants a token bucket; a batch worker may need queued leaky-bucket shaping.

## Atomic decision path

The read-modify-write of bucket state must be atomic. Two gateway instances cannot both read ten tokens and each spend eight.

```mermaid
sequenceDiagram
  participant G as API Gateway
  participant C as Rate-limit Client
  participant P as Policy Cache
  participant S as Counter Shard
  G->>C: Check request context
  C->>P: Resolve policy and key expression
  P-->>C: Versioned token-bucket policy
  C->>S: Atomic consume(key, cost, now, version)
  S-->>C: Allowed, remaining, retry-after
  C-->>G: Decision and headers
```

Redis scripts, a transactional key-value store, or a purpose-built in-memory shard can perform this transition. Server time is authoritative. Client timestamps would allow clock manipulation and inconsistent refill.

An idempotency ID prevents a retried internal check from spending twice when the gateway is uncertain whether the first counter mutation completed. The deduplication window only needs to cover request retries, so it can remain short.

## Policy distribution and versioning

The control plane validates policies, compiles key expressions, and publishes immutable versions. Regional clients subscribe to updates and keep the last-known-good snapshot.

A policy change raises a subtle question: what happens to existing bucket state? The compiled policy declares one of these semantics:

- Preserve the current token ratio
- Clamp tokens to the new burst capacity
- Reset at a future activation boundary
- Start a new bucket namespace and retire the old one

Updates roll out by tenant and region with shadow evaluation. The system compares old and new decisions before enforcement, catching an accidentally broad key expression or overly strict limit.

## Sharding and hot keys

Hash `(policy_id, subject_key)` to a counter shard. This spreads ordinary subjects, but one global tenant or shared IP can become a hot key.

Hot-key strategies include:

- Local token leasing from one authoritative bucket
- Hierarchical limits with per-region or per-node child buckets
- Request coalescing for identical checks
- Dedicated shards for known global limits
- Approximate sketches for abuse detection followed by exact enforcement

Splitting a counter into independent writable replicas without reserving disjoint capacity causes overshoot. Token leasing preserves a bound: the sum of outstanding local tokens never exceeds the global allocation.

## Hierarchical limits

A request may need to satisfy several limits simultaneously:

```text
tenant: 100,000 requests/minute
user:       500 requests/minute
route:       20 requests/second
```

The operation should consume all applicable buckets atomically when they share a shard. Across shards, reserve in a stable order and compensate failed partial reservations, or accept a documented conservative approximation. Checking each bucket and then consuming later creates races.

Hierarchical limits protect both fairness and infrastructure. The tenant limit contains aggregate load even if every individual user remains below their personal limit.

## Multi-region enforcement

Strict global limits require cross-region coordination and add latency to every request. Most systems allocate regional token slices from a global budget.

```mermaid
flowchart TD
  G[Global Budget: 1,000,000/min] --> A[Region A: 400,000]
  G --> B[Region B: 350,000]
  G --> C[Region C: 200,000]
  G --> H[Unallocated Headroom: 50,000]
```

Regions enforce locally and request additional slices before exhaustion. Large slices improve availability but strand capacity; small slices improve utilization but increase refill traffic. Rebalancing follows observed demand and preserves emergency headroom.

For security-sensitive limits such as password guessing, route a subject to a home region or use a strongly consistent global authority. A small amount of added latency is preferable to allowing every region a fresh attack budget.

## Local fallback and failure strategy

Choose fail-open for low-risk endpoints and fail-closed for expensive or security-sensitive operations. A small local emergency bucket prevents unlimited traffic when the shared store is unavailable.

The fallback budget is explicitly bounded and short-lived. It is not an unlimited “cache says allow.” Decisions include a degraded-mode flag for telemetry.

- Public read APIs may fail open with a small local ceiling
- Expensive compute endpoints usually fail closed or shed to a queue
- Authentication, password reset, and abuse controls fail closed
- Internal health checks should bypass user limits through a separate authenticated policy

Clients use tight timeouts because waiting on the limiter can be worse than rejecting the request. Circuit breakers stop repeated calls to an unhealthy counter cluster.

## Expiration and storage control

Inactive bucket state expires after enough time has passed to refill fully plus a safety margin. Expiry is safe because a missing full bucket is equivalent to a completely refilled idle bucket.

Window counters expire after their window and retry horizon. This keeps storage proportional to active keys rather than every identity ever observed.

## Security and abuse resistance

- Derive subject keys from authenticated identity and normalized network data
- Bound key length and reject attacker-controlled high-cardinality dimensions
- Keep policy administration separate from application traffic
- Sign policy snapshots and audit changes
- Rate-limit the rate-limiter API itself by caller and shard
- Prevent response headers from exposing another tenant's limit state
- Reserve capacity for releases, configuration, and health operations during overload

IP limits require normalized IPv4 and IPv6 prefixes. Treating every IPv6 address as unrelated lets attackers rotate through a huge space; limiting too broad a prefix can punish shared networks.

## Observability and correctness

Track allowed and denied decisions, remaining-token distribution, retry-after accuracy, counter latency, policy version skew, fallback use, regional slice utilization, and hot-key concentration.

Useful SLOs include:

- 99.99% of regional decisions complete successfully
- 99.9% finish within 5 milliseconds
- Policy updates reach healthy regions within 30 seconds
- Global overshoot never exceeds documented outstanding regional leases

Shadow counters and sampled decision replay help validate algorithms. Logs include policy ID, safe hashed subject, version, algorithm, and reason-never raw credentials.

## Failure scenarios

- **Counter leader fails:** a replica takes leadership; idempotent request IDs make uncertain mutations safe to retry.
- **Policy stream is delayed:** clients use a signed last-known-good version and expose its age.
- **Region is partitioned:** it spends only its existing token slice and then follows policy-specific degradation.
- **Clock moves backward:** the counter shard clamps elapsed time to zero and alerts; it never creates extra tokens.
- **Shard overloads:** clients shed low-priority checks, hot keys move to dedicated capacity, and enforcement uses bounded local slices.
- **Bad policy deploys:** staged rollout, shadow comparison, and rapid version rollback contain impact.

## Design Trade-offs

- Central counters improve consistency but add network latency and a regional dependency.
- Local token slices keep decisions available but permit bounded temporary overshoot.
- Fixed windows are cheap but create boundary bursts; token buckets provide smoother control with more state.

## Final Design Recap

Applications evaluate cached policy through a local client and update regional token buckets atomically. Regional ownership, bounded local emergency capacity, idempotent requests, and explicit fail-open or fail-closed policy keep enforcement predictable during retries and dependency failures.
