---
number: 96
title: Design a Distributed Quota Management Platform
summary: Enforce hierarchical resource budgets across regions using versioned policy, leased quota slices, reservations, refunds, fairness controls, bounded oversubscription, and auditable usage reconciliation.
category: Infrastructure
date: "December 13, 2026"
readTime: 16 min read
scale: 100B quota keys · 1B decisions/second · millions of policy changes/day
---

## Understanding the Problem

### What is a Distributed Quota Management Platform?

A quota platform determines whether a tenant, project, user, or workload may consume more of a finite resource. Examples include stored bytes, virtual CPUs, concurrent jobs, database connections, model tokens, active devices, and daily exports.

Quota is not the same as rate limiting. A rate limiter controls how quickly operations happen. Quota controls how much capacity may be allocated or consumed over a longer lifetime. A request can satisfy its per-second rate limit and still exceed its storage or concurrency budget.

The hard part is making fast decisions across regions without losing control of a global budget. Every synchronous global decision would be slow and fragile, while independent regional counters can overspend the same quota.

### Core Functional Requirements

- Define versioned quotas for multiple resource types
- Support tenant, organization, project, user, and resource scopes
- Inherit limits through a hierarchy with explicit overrides
- Check and consume quota atomically
- Reserve capacity before long-running work begins
- Commit, resize, release, and expire reservations
- Track durable allocations and replenishing usage windows
- Distribute global capacity across regions
- Support hard limits, soft limits, warnings, and emergency overrides
- Explain each allow or deny decision
- Reconcile observed resource state with accounted usage
- Expose usage, remaining capacity, and forecasted exhaustion

### Core Non-Functional Requirements

- Regional decision latency below 10 milliseconds at p99
- At least 99.99% decision availability
- One billion decisions per second globally
- No synchronous cross-region request on the ordinary path
- Bounded oversubscription under partitions and failures
- No underflow, double refund, or duplicate consumption
- Tenant isolation and auditable administrative changes


### Below the Line (Out of Scope)

This design focuses on the core requirements above. Adjacent product features are included only when they materially affect architecture, scale, reliability, privacy, or safety.

## The Set Up

### Planning the Approach

Start with the smallest end-to-end version of the distributed quota management platform. Define the core state and interface, make one request path correct and durable, then use the deep dives to remove bottlenecks, contain failures, and extend the design across regions.

## Quota semantics

The platform supports four common models:

- **Allocated quota:** current durable resources, such as 500 VMs
- **Concurrent quota:** active work, such as 1,000 running jobs
- **Consumable quota:** a nonrenewing budget, such as promotional credits
- **Windowed quota:** usage replenished by calendar or rolling window

The resource definition declares its unit, scope, accounting model, and enforcement behavior. Clients cannot arbitrarily mix bytes, objects, requests, and currency.

### Hard and soft limits

A hard limit rejects consumption when insufficient capacity remains. A soft limit allows the operation but emits warnings and policy actions. Soft limits are useful for migrations and forecasting; they must not be mistaken for security boundaries.

### Quota versus billing

Quota protects resources and product policy. Billing determines financial charges from authoritative metering. The two may share dimensions, but quota decisions are not invoices and should not silently alter financial records.

## Back-of-the-Envelope Estimation

Assume:

- 100 billion active quota keys across scopes and resources
- 1 billion checks or mutations per second
- 50 million reservation transitions per second
- 10 million policy changes per day
- 100 regions
- 1 KB average materialized quota state
- 30 days of detailed decision evidence before compaction

Materialized state is roughly 100 TB before replication and indexes. The dominant challenge is high-cardinality decision traffic and coordination of popular parent quotas, not raw policy storage.

## High-Level Design

```mermaid
flowchart LR
    O[Operators and product control planes] --> P[Quota policy service]
    P --> M[Policy materializer]
    M --> R[Regional quota coordinators]
    G[Global budget authority] --> R
    R --> A[Application quota agents]
    A --> C[Calling services]
    A --> L[Usage and reservation log]
    L --> X[Reconciliation pipeline]
    X --> G
    X --> D[Usage and audit store]
```

The global authority owns each global budget and leases bounded slices to regions. Regional coordinators subdivide slices among local agents. Applications make low-latency decisions against local state and report ordered mutations asynchronously.


## Potential Deep Dives

With the core design established, the remaining sections test the decisions that usually matter most in a system-design interview: data distribution, consistency, scaling limits, failure recovery, security, and operational trade-offs.

## Defining the Core Entities

### Resource definition

```text
QuotaResource {
  resource_type
  unit
  accounting_model
  default_scope
  enforcement_mode
  refill_policy
  reservation_ttl
  oversubscription_policy
}
```

### Quota policy

```text
QuotaPolicy {
  policy_id
  version
  scope_key
  resource_type
  hard_limit
  soft_limit
  effective_at
  expires_at
  parent_policy
  override_reason
}
```

### Account state

```text
QuotaAccount {
  scope_key
  resource_type
  policy_version
  committed_usage
  reserved_usage
  leased_out
  available_local
  revision
}
```

### Reservation

```text
Reservation {
  reservation_id
  account_key
  amount
  status
  idempotency_key
  created_at
  expires_at
  owner
  revision
}
```

Reservations transition through `HELD`, `COMMITTED`, `RELEASED`, or `EXPIRED`. Terminal transitions are immutable.

## Hierarchical quotas

A resource can be constrained at several levels:

```text
organization: 10,000 CPUs
  project A: 4,000 CPUs
  project B: 5,000 CPUs
  unallocated reserve: 1,000 CPUs
```

A request must satisfy every applicable hard constraint. The effective limit is not simply the smallest number because dimensions can differ: an organization may limit total CPUs while a project also limits GPU count and one user limits concurrent jobs.

The policy compiler resolves inheritance into a compact evaluation plan. The hot path does not traverse an arbitrary organizational graph.

### Borrowing

Child scopes can optionally borrow unused parent capacity. Borrowing is revocable and lower priority than guaranteed allocations. A child never borrows capacity promised as another child's minimum guarantee.

When demand rises, the platform stops new borrowed allocations before forcing existing resources to terminate. Reclamation policy belongs to the resource control plane and is explicit.

## Decision API

```text
Check(account, amount, context) -> decision
Reserve(account, amount, ttl, idempotency_key) -> reservation
Commit(reservation_id, actual_amount) -> result
Resize(reservation_id, new_amount) -> result
Release(reservation_id) -> result
GetUsage(account) -> usage and freshness
```

`Check` is advisory and does not consume capacity. Any operation that must prevent races uses `Reserve` or an atomic consume method.

The decision includes policy version, evaluated constraints, remaining local capacity, retry guidance, and a stable reason code. Sensitive hierarchy details are filtered from untrusted clients.

## Reservation workflow

Long-running work reserves quota before creating the underlying resource.

```mermaid
sequenceDiagram
    participant C as Resource service
    participant Q as Regional quota agent
    participant S as Quota state shard
    participant R as Resource control plane
    C->>Q: Reserve 8 CPUs with idempotency key
    Q->>S: Atomic hold against applicable accounts
    S-->>C: Reservation token and expiry
    C->>R: Create resource
    R-->>C: Created with actual size
    C->>Q: Commit reservation with actual size
    Q->>S: HELD to COMMITTED
```

If creation fails, the caller releases the reservation. If the caller disappears, expiry returns capacity. A sweeper is a recovery mechanism; normal clients release promptly.

### Idempotency

The idempotency key is scoped to the caller and intended operation. Repeating the same request returns the original reservation. Reusing the key with a different amount or account is rejected.

Commit and release use conditional terminal transitions, so duplicate messages cannot double consume or double refund capacity.

### Actual usage differs from reservation

Commit can shrink a reservation and refund the difference. Increasing beyond the held amount requires an atomic additional allocation. The resource must not become externally active until the increase succeeds.

## Global budget leasing

For a global limit of 1 million units, the authority leases slices to regions rather than coordinating every request.

```mermaid
flowchart TD
    G[Global budget: 1,000,000] --> A[Region A lease: 350,000]
    G --> B[Region B lease: 300,000]
    G --> C[Region C lease: 200,000]
    G --> H[Unleased headroom: 150,000]
    A --> A1[Local agents]
    B --> B1[Local agents]
    C --> C1[Local agents]
```

The invariant is:

```text
committed global usage + outstanding regional leases <= global hard limit
```

A region can make local decisions up to its lease. Network partitions cannot produce unbounded overspend because isolated regions have only their existing slices.

### Lease sizing

Large leases reduce control-plane traffic and improve resilience but strand capacity in quiet regions. Small leases improve utilization but increase refill latency and coordination.

The authority sizes leases from recent demand, forecasted bursts, minimum guarantees, and risk policy. It preserves an unleased reserve for sudden demand and disaster recovery.

### Returning unused capacity

Regions periodically return excess capacity. A returned slice cannot be reissued until the authority knows the old lease is fenced or expired. Lease epochs prevent delayed messages from reviving a prior allocation.

## Regional quota agents

Applications normally call a node-local or cluster-local quota agent. The agent holds a sublease from the regional coordinator and answers common decisions from memory.

Subleases cap the damage if an agent is partitioned. High-value or scarce resources use small subleases and stronger synchronization; abundant low-risk resources use larger batches.

When local capacity runs low, the agent asynchronously requests more. Refill begins before exhaustion using low-water marks and demand forecasts.

## Consistency model

Policy and global lease allocation require strong consistency. Regional consumption uses serializable updates within the affected account shard. Cross-region usage views are eventually consistent but carry freshness metadata.

Quota enforcement offers a bounded oversubscription guarantee defined by outstanding leases and explicitly configured emergency buffers. It does not claim an instantly exact global counter on every edge.

### Popular parent accounts

A giant tenant can make its organization account a hot key. The platform pre-allocates capacity to project or region child accounts so every request does not update the parent.

The parent remains the authority for total capacity; children spend only disjoint slices. This is escrow accounting applied hierarchically.

## Policy changes

Policy is immutable by version. Updates have explicit activation times and pass validation before publication.

```mermaid
sequenceDiagram
    participant O as Operator
    participant P as Policy service
    participant C as Compiler
    participant R as Regional coordinators
    O->>P: Propose limit change
    P->>C: Validate hierarchy and simulate
    C-->>P: Impact and compiled policy
    P->>R: Publish version and activation time
    R-->>P: Ready acknowledgement
    R->>R: Atomically activate version
```

Lowering a limit below current usage does not delete resources automatically. The account becomes over-quota, new reservations are denied, and a resource-specific remediation workflow decides whether and how to reclaim.

### Emergency overrides

Emergency increases and freezes use short-lived, approved overrides with reason, owner, and expiry. Overrides never silently become permanent policy.

## Windowed quotas

Daily or monthly quotas use explicit calendar boundaries in a configured timezone or UTC. Rolling windows use bucketed counters.

Calendar resets create burst boundaries: a client can consume at the end of one window and beginning of the next. If that behavior is unacceptable, use rolling windows or combine quota with rate limiting.

Windowed counters are still allocated regionally through slices. Unused slices expire with the window and cannot carry forward unless policy says so.

## Fairness and admission control

A valid quota does not guarantee physical capacity. The scheduler or resource service performs admission after quota reservation.

Quota can encode:

- Guaranteed minimums
- Maximum limits
- Priority classes
- Borrowable pools
- Per-tenant concurrency caps
- Emergency system reserves

Within shared capacity, weighted fair queuing prevents one tenant from monopolizing the decision or refill pipeline. Control-plane operations and releases receive priority over new consumption so overload does not trap capacity.

## Reconciliation

Distributed workflows inevitably drift. A resource may be created but its commit response lost, or deleted while release events are delayed.

Reconcilers compare quota state with authoritative resource inventory:

```mermaid
flowchart LR
    I[Resource inventory] --> R[Reconciler]
    Q[Quota accounts and reservations] --> R
    R --> D{Difference}
    D -->|Missing charge| C[Create corrective charge]
    D -->|Orphan charge| F[Release with evidence]
    D -->|Pending workflow| W[Wait or investigate]
```

Corrections use normal idempotent ledger entries with provenance. They do not overwrite counters directly.

### Accounting ledger

Materialized counters make decisions fast, while an append-only ledger provides evidence:

```text
RESERVE +10
COMMIT reservation -10 reserved, +8 committed
REFUND +2
RELEASE committed -8
```

The ledger is partitioned by account and ordered within that scope. Snapshots compact old history after audit retention requirements are met.

## Failure scenarios

### Regional coordinator unavailable

Agents continue within valid subleases. They cannot obtain additional capacity, which bounds risk. Releases are queued durably and capacity may be temporarily underutilized.

### Global authority unavailable

Regions spend existing leases but cannot expand them. High-priority recovery reserves can be activated only through a pre-authorized regional policy.

### Region partitioned

The region cannot exceed its lease. When the lease expires, policy decides whether to fail closed or permit a small preconfigured emergency allowance for noncritical resources.

### Agent crashes

Its sublease remains unavailable until reclaimed or expired. Durable reservations survive and are reconciled. Capacity is stranded temporarily, not duplicated.

### Duplicate release

Conditional reservation state makes the second release a no-op. Counter arithmetic is never driven directly by an untrusted delta without an operation identity.

### Delayed event

Revision and lease epoch checks reject updates from older ownership periods. Ledger entries remain idempotent.

### Clock skew

Servers decide lease and reservation expiry using trusted time. Clients cannot extend TTLs with their own clocks.

### Mass policy error

Staged activation, simulation, maximum-change guards, and automatic rollback prevent one edit from denying every tenant immediately.

## Security and isolation

- Authenticate callers with workload identity
- Authorize resource type, scope, and operation separately
- Prevent tenants from choosing another tenant's account key
- Sign lease and reservation tokens
- Encrypt policy, account state, and audit data
- Require approvals for broad increases and emergency overrides
- Rate-limit checks, reservations, and policy mutations independently
- Separate production and nonproduction namespaces
- Audit every policy and administrative state change
- Redact sensitive hierarchy details from denial responses

Reservation tokens are capabilities only for the named operation, amount, account, owner, and expiry. They cannot be edited into broader grants.

## Observability

Track:

- Allowed, denied, reserved, committed, released, and expired amounts
- Decision latency and availability by region and resource type
- Utilization against hard and soft limits
- Regional lease size, refill latency, and stranded capacity
- Sublease exhaustion and emergency allowance use
- Reservation age and terminal-state distribution
- Reconciliation drift and corrective entries
- Policy propagation and activation lag
- Hot accounts and shard contention
- Denial reason, forecasted exhaustion, and over-quota duration

High-cardinality account metrics are aggregated and sampled. Per-account details live in the authenticated usage API.

### SLOs

- 99.99% successful decisions for healthy regional clients
- 99.9% of regional decisions complete within 10 milliseconds
- 99.99% of policy versions activate within the declared window
- Zero global overspend beyond documented outstanding leases and emergency buffers
- 99.9% of expired reservations reclaimed within 5 minutes
- 99.9% of material reconciliation drift corrected within 1 hour

## Usage experience

Users need more than “quota exceeded.” The API and console show:

- Effective hard and soft limits
- Committed, reserved, and locally pending usage
- Which hierarchy level constrained the decision
- Data freshness
- Recent usage trend and exhaustion forecast
- Whether capacity is borrowed or guaranteed
- A stable link to the increase-request workflow

Forecasts are advisory. They must not be used as the enforcement counter.

## Design Trade-offs

### Exact global counters versus local availability

An exact cross-region counter requires coordination on each mutation. Escrow leases trade temporarily stranded capacity for fast local decisions and bounded oversubscription.

### Large versus small leases

Large leases survive outages and reduce refill traffic but lower global utilization. Small leases improve sharing but increase latency risk and control-plane load.

### Check then consume versus reservation

A separate check is easy but races with other consumers. Use it for previews only. Reservations provide correctness for resource creation.

### Fail open versus fail closed

Failing open preserves availability but can violate a hard resource or safety limit. Failing closed protects capacity but can block users. Policy is explicit per resource and any emergency allowance is bounded.

### Immediate consistency versus reconciliation

Synchronous distributed transactions with every resource system are impractical. Idempotent reservations plus authoritative inventory reconciliation provide operational correctness without coupling all systems.

### Flexible hierarchy versus hot-path complexity

Arbitrary policy graphs are expressive but expensive and hard to explain. Compile a constrained hierarchy into deterministic account checks.

## Evolution path

1. Start with a strongly consistent regional counter and idempotent reservation API.
2. Add hierarchical policy, soft limits, expiration, and usage explanations.
3. Introduce global-to-regional escrow leases, local agents, and bounded partition behavior.
4. Add borrowing, fairness, windowed quotas, append-only accounting, and inventory reconciliation.
5. Mature with policy simulation, demand forecasting, automated lease sizing, and cross-resource capacity planning.

## Final Design Recap

The platform separates policy ownership, global budget coordination, and local enforcement. Versioned policies compile hierarchical limits into deterministic account checks. A strongly consistent global authority leases disjoint capacity slices to regions, and regional coordinators subdivide them among local agents. Applications reserve quota atomically before creating resources, then commit actual usage or release the hold through idempotent state transitions.

Escrow leases keep decisions fast and available without permitting unbounded global overspend. Reservation expiry, lease epochs, append-only accounting, and authoritative inventory reconciliation repair the failures that occur between quota and resource systems. Hard limits, soft warnings, guaranteed allocations, borrowing, and emergency reserves remain explicit rather than hidden in counter behavior. The result is a quota system that protects shared capacity during normal load and partitions while still explaining exactly why each decision was made.
