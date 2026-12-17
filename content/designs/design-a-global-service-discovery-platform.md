---
number: 92
title: Design a Global Service Discovery Platform
summary: Register, discover, and continuously update healthy service endpoints across regions using leased membership, locality-aware resolution, scalable watches, bounded staleness, failure isolation, and secure service identity.
category: Infrastructure
date: "December 11, 2026"
readTime: 16 min read
scale: 100M service instances · 10B lookups/second · millions of endpoint changes/second
---

## Understanding the Problem

### What is a Global Service Discovery Platform?

A service discovery platform answers a deceptively simple question: where should a client send a request for a logical service name right now?

In a large system, instances start, stop, move, fail health checks, drain for deployment, and become unreachable from particular networks. A static address list becomes stale immediately. Discovery must maintain a trustworthy view of service membership, distribute changes quickly, prefer nearby healthy capacity, and remain useful when the control plane is impaired.

### Core Functional Requirements

- Register service instances with identity, address, port, protocol, zone, region, version, and metadata
- Renew registrations through leases and remove expired instances
- Incorporate readiness, liveness, draining, and network health
- Resolve a logical service and optional subset into routable endpoints
- Prefer local zone and region while respecting capacity and policy
- Stream membership changes to clients, proxies, and load balancers
- Support DNS, HTTP, gRPC, and xDS-compatible discovery interfaces
- Enforce tenant, namespace, and service-level authorization
- Preserve a last-known-good view during control-plane failures
- Expose provenance, freshness, and reasons for endpoint eligibility

### Core Non-Functional Requirements

- Lookup availability of at least 99.999%
- Local cached lookup latency below 1 millisecond at p99
- Direct regional lookup latency below 20 milliseconds at p99
- Typical registration-to-observation delay below 2 seconds
- No single global dependency on the request path
- Bounded stale routing after instance failure or drain
- Horizontal scaling to millions of changes and billions of lookups


### Below the Line (Out of Scope)

This design focuses on the core requirements above. Adjacent product features are included only when they materially affect architecture, scale, reliability, privacy, or safety.

## The Set Up

### Planning the Approach

Start with the smallest end-to-end version of the global service discovery platform. Define the core state and interface, make one request path correct and durable, then use the deep dives to remove bottlenecks, contain failures, and extend the design across regions.

## Scope and assumptions

The platform discovers network endpoints for internal services. It does not replace a load balancer, service mesh, deployment orchestrator, DNS authority, or identity provider. It integrates with those systems and provides the membership data they consume.

The design assumes most workloads run in orchestrated environments, but it also supports virtual machines, appliances, and externally managed endpoints. A service can expose several ports and protocols. An endpoint belongs to one administrative region and failure domain at a time.

## Back-of-the-Envelope Estimation

Assume:

- 100 million registered endpoints globally
- 10 million logical services and subsets
- 30-second lease renewals, or roughly 3.3 million renewals per second
- 2 million membership changes per second during normal operation
- 20 million changes per second during large failovers
- 10 billion logical lookups per second, overwhelmingly served from local caches
- 5 million connected watch clients
- 1 KB average endpoint record including indexes and metadata

Raw endpoint state is about 100 GB before replication and indexing. The challenge is not storage volume. It is fan-out: one endpoint change may affect thousands of subscribers, and a regional incident may change millions of endpoints together.

## Discovery semantics

Each lookup returns an endpoint set plus metadata:

```text
resolve(namespace, service, subset, client_context)
  -> revision
  -> generated_at
  -> expires_at
  -> policy_version
  -> endpoints[]
```

An endpoint is eligible only if its registration is live, its service identity is valid, its readiness state permits new traffic, and routing policy allows the requesting client to see it.

Discovery does not promise that every returned endpoint will accept a connection. Failure can occur after resolution. Clients still need connection timeouts, retries with budgets, circuit breakers, and load balancing.

### Consistency model

Strong consistency is required within the authoritative shard for registration state transitions and fencing. Resolution is intentionally bounded-stale so it can remain available and fast.

Each endpoint-set update has a monotonically increasing revision. Watch clients apply snapshots and deltas in order. A client detecting a revision gap requests a fresh snapshot instead of guessing how to repair state.

## High-Level Design

```mermaid
flowchart LR
    O[Orchestrators and agents] --> G[Regional registration gateway]
    H[Health signals] --> G
    G --> C[Authoritative membership shards]
    C --> L[Change log]
    L --> M[Materialized endpoint views]
    M --> W[Watch fan-out tier]
    M --> D[DNS and query tier]
    W --> A[Node discovery agents]
    W --> P[Proxies and load balancers]
    D --> X[Legacy clients]
    A --> R[Local applications]
```

The write path is regional and authoritative. A replicated change log feeds materialized views optimized for different query patterns. Applications normally resolve through a node-local agent or sidecar so the global lookup volume never reaches the control plane directly.


## Potential Deep Dives

With the core design established, the remaining sections test the decisions that usually matter most in a system-design interview: data distribution, consistency, scaling limits, failure recovery, security, and operational trade-offs.

## Defining the Core Entities

### Service

```text
Service {
  tenant_id
  namespace
  service_name
  owner
  allowed_protocols
  default_port
  discovery_policy_id
  identity_policy
  created_at
}
```

### Endpoint registration

```text
Endpoint {
  endpoint_id
  service_key
  address
  ports[]
  protocol
  region
  zone
  network
  workload_identity
  version
  labels
  capacity_weight
  lifecycle_state
  lease_epoch
  lease_expires_at
  revision
}
```

### Health observation

Health is kept separately from declared registration so one signal cannot silently overwrite another.

```text
HealthObservation {
  endpoint_id
  observer_id
  signal_type
  status
  observed_at
  expires_at
  evidence
}
```

### Discovery policy

A versioned policy defines subset selection, locality preference, failover order, health requirements, metadata exposure, and visibility. Policy changes use the same revisioned distribution path as endpoint changes.

## Registration path

An orchestrator or node agent authenticates to the regional gateway and submits an endpoint registration. The gateway validates ownership of the service name, workload identity, network range, metadata size, and allowed ports.

```mermaid
sequenceDiagram
    participant A as Node agent
    participant G as Registration gateway
    participant S as Membership shard
    participant E as Change log
    A->>G: Register(endpoint, identity, nonce)
    G->>G: Authenticate and validate
    G->>S: Conditional create or update
    S->>S: Increment lease epoch and revision
    S->>E: Append membership change
    S-->>A: Lease token, epoch, expiry
```

The endpoint ID is stable for the lifetime of one workload incarnation. Restarts receive a new incarnation nonce even if the IP address is reused. This prevents a delayed renewal from reviving an old process at an address now owned by another workload.

### Idempotency

Registration includes an idempotency key derived from workload identity and incarnation. Repeating the same request returns the current lease. Conflicting payloads for the same key are rejected rather than merged implicitly.

## Leases and fencing

Registrations are leases, not permanent records. The owner renews before expiration. A successful registration or ownership transfer increments `lease_epoch`; renewals must present the latest epoch.

Lease expiry is evaluated against server time. Clients cannot extend their lifetime by claiming a future timestamp. Shards use monotonic clocks for elapsed-duration decisions and record wall time only for observability.

An expired endpoint transitions to ineligible immediately in the authoritative view. Physical removal can happen later. This separates safe routing behavior from storage cleanup.

### Renewal storm control

Agents add deterministic jitter to renewals. Gateways support batch renewal and compact heartbeats. If a gateway is overloaded, it can extend leases conservatively for already-known healthy identities, but it cannot create new registrations without an authoritative commit.

Lease duration balances failure detection and write load. A common default is 30 to 60 seconds, with renewals at one-third of the lease and active health signals providing faster removal.

## Health model

Health is multi-dimensional:

- **Registration:** the endpoint still owns a valid lease
- **Readiness:** the application accepts new requests
- **Liveness:** the process is responsive enough to remain running
- **Network reachability:** probes can reach it from relevant failure domains
- **Dependency health:** critical downstream dependencies are available
- **Administrative state:** serving, draining, quarantined, or disabled

The aggregator evaluates these signals under service policy. A single missed probe does not necessarily evict an endpoint. Thresholds and time windows prevent flapping, while severe signals such as identity revocation can remove it immediately.

### Passive health

Proxies report connection failures and outlier statistics. Passive signals are useful because they observe the real request path, but they must be aggregated carefully. One broken client network must not globally mark a healthy endpoint down.

Health views are scoped by observer region, zone, and network. An endpoint can be healthy for clients in one network and unreachable from another.

## Endpoint lifecycle

```mermaid
stateDiagram-v2
    [*] --> Pending
    Pending --> Serving: readiness succeeds
    Serving --> Draining: deployment or operator action
    Draining --> Removed: drain deadline reached
    Serving --> Unhealthy: health policy fails
    Unhealthy --> Serving: recovery threshold met
    Pending --> Removed: lease expires
    Serving --> Removed: lease expires or identity revoked
    Unhealthy --> Removed: lease expires
    Removed --> [*]
```

Draining endpoints remain visible to clients that maintain existing long-lived connections but are excluded from new connection selection. The update carries a drain deadline so proxies can close or migrate connections gracefully.

## Materialized endpoint views

Serving raw endpoint records for every lookup is too expensive. Stream processors build materialized endpoint sets keyed by:

```text
(tenant, namespace, service, subset, region, network, policy_version)
```

Views contain only routing-relevant fields and are stored in memory with durable snapshots. Changes are coalesced over very short windows to avoid emitting thousands of intermediate sets during a deployment.

Coalescing must preserve safety transitions. Identity revocation and administrative disable bypass normal batching and publish immediately.

## Lookup path

The preferred path is application to node-local discovery agent:

```mermaid
sequenceDiagram
    participant C as Client library
    participant A as Node agent
    participant W as Regional watch tier
    participant V as Materialized view
    C->>A: Resolve service and subset
    A-->>C: Cached endpoint set
    W->>A: Ordered delta
    A->>A: Validate revision and atomically swap
    Note over A,W: On gap or restart
    A->>W: Snapshot request with last revision
    W->>V: Read current view
    V-->>A: Snapshot and revision
```

The node agent maintains a bounded cache shared by local processes. Reads are memory-only and do not block on the control plane. If its watch disconnects, it continues serving the last-known-good view until its stale deadline.

### Staleness policy

Not all staleness is equal. A newly added endpoint being absent briefly reduces capacity. A removed or revoked endpoint remaining present can be unsafe.

Negative changes therefore use short validity windows and may be distributed through an urgent invalidation channel. Clients stop using an endpoint when its local validity expires even if they cannot reconnect to discovery.

## Watch distribution

Millions of direct watches against authoritative storage would overwhelm it. A hierarchical fan-out tree distributes changes:

```mermaid
flowchart TD
    L[Regional change log] --> R1[Fan-out root]
    R1 --> F1[Zone fan-out]
    R1 --> F2[Zone fan-out]
    F1 --> N1[Node agents]
    F1 --> N2[Proxies]
    F2 --> N3[Node agents]
    F2 --> N4[Load balancers]
```

Fan-out nodes keep recent deltas in memory and periodically persist compact snapshots. Subscribers acknowledge revisions. Slow subscribers receive a coalesced snapshot rather than an unbounded delta backlog.

### Backpressure

Each subscription has byte and message limits. When a client falls behind, the server marks the stream as requiring resynchronization, drops queued deltas, and sends the newest snapshot. Membership is state, not an event history every client must replay in full.

## Locality-aware resolution

The client context includes region, zone, network, protocol capability, and optionally cell. Policy ranks endpoint groups rather than selecting a single address.

A typical order is:

1. Healthy endpoints in the same zone
2. Healthy endpoints in another zone of the same region
3. Approved endpoints in a paired region
4. A fail-closed response if no policy-approved destination exists

The response includes priority and weight. The client-side load balancer performs per-request selection and reacts faster to observed failures than the control plane can.

Capacity weights are advisory. Discovery avoids rapid weight oscillation by applying smoothing, minimum change thresholds, and bounded update frequency.

## DNS compatibility

Legacy clients can use DNS A, AAAA, and SRV records generated from endpoint views. DNS provides broad compatibility but weaker update semantics because resolvers may ignore time-to-live values or cache negative results.

The DNS tier uses short TTLs, deterministic response subsets, and anycast regional serving. It should not return the full list for very large services. Answers rotate stable subsets to remain within UDP response limits and reduce client churn.

DNS is not used for security-sensitive instant revocation. Such consumers use the streaming API and short endpoint validity.

## Multi-region architecture

Each service has a home region for authoritative writes, usually aligned with its workload control plane. Endpoint views replicate to all regions allowed to route to that service.

```mermaid
flowchart LR
    subgraph Region A
      GA[Gateway] --> SA[Membership shards]
      SA --> LA[Change log]
      LA --> VA[Views and watches]
    end
    subgraph Region B
      GB[Gateway] --> SB[Membership shards]
      SB --> LB[Change log]
      LB --> VB[Views and watches]
    end
    LA --> X[Global replication bus]
    LB --> X
    X --> VA
    X --> VB
```

Registration remains regional so a global consensus round is not required for every heartbeat. Service names and ownership are globally unique through a separate, low-volume namespace authority.

### Regional isolation

If inter-region replication fails, each region continues resolving its last replicated remote view and its current local view. Stale remote endpoints expire according to policy. A region never invents replacement endpoints or silently route around residency restrictions.

If a home region is lost, a pre-authorized secondary can take ownership through a fenced failover epoch. Old-region writes carrying the previous epoch are rejected when connectivity returns.

## Sharding and storage

Membership is sharded by a hash of the service key, keeping all endpoints for a service together when practical. Extremely large services receive dedicated subshards by endpoint ID, with a service-level coordinator assigning revisions.

Each shard is a replicated state machine across three failure domains. The leader handles conditional writes and lease transitions. Followers serve recovery and snapshot generation, not arbitrary stale authoritative writes.

Lease expiry uses hierarchical timing wheels rather than scanning every record. The change log is partitioned by service key so endpoint transitions remain ordered for each materialized view.

## Service identity and authorization

Registration requires a workload identity issued by the orchestration or identity platform. Authorization checks that the identity may register the named service, namespace, region, network, and metadata.

Clients also authenticate. Discovery responses expose only services and metadata the caller may see. Sensitive labels are filtered before materialization so fan-out nodes never receive fields they should not distribute.

Connections to endpoints should authenticate independently with mutual TLS or an equivalent mechanism. Discovery tells a client where a service may be; cryptographic identity proves what it reached.

### Abuse controls

- Quotas per tenant, service, and registration identity
- Limits on metadata size, label count, ports, and update frequency
- Address ownership validation to prevent registering another tenant's IP
- Audit logs for registration, policy, and administrative actions
- Rate limits and admission priority for renewal versus new registration
- Automatic quarantine for identities producing excessive churn

## Failure scenarios

### Endpoint crashes without deregistering

Active and passive health signals remove it quickly; the lease provides an upper bound if health infrastructure also fails.

### Registration gateway failure

Agents reconnect to another gateway in the same region. Existing leases and cached discovery continue working.

### Membership leader failure

A follower is elected. Renewals are retried idempotently. Lease grace absorbs a short election without mass expiry.

### Watch tier overload

The tier sheds noncritical metadata updates, coalesces endpoint deltas into snapshots, and prioritizes removals, revocations, and drain changes.

### Change-log lag

Freshness metrics expose the lag. Local caches continue with bounded validity. When safety deadlines expire, affected endpoints are removed locally even without a new delta.

### Clock anomalies

Servers use monotonic time for lease durations. Large wall-clock jumps alert operators but do not immediately expire the fleet.

### Network partition

The isolated region serves cached local and permitted remote data. It does not accept ownership transfers without a quorum of the configured failure domain.

### Accidental mass deregistration

The control plane detects abnormal removal rates and applies a circuit breaker to bulk administrative actions. Natural lease expiry still proceeds, because freezing dead instances indefinitely is unsafe.

## Safe deployments

Discovery is part of every request path indirectly, so changes use staged rollout:

1. Validate schemas and policies offline
2. Shadow-build endpoint views and compare them with production
3. Canary one internal tenant and zone
4. Expand by region while monitoring set differences and routing errors
5. Retain the previous policy and snapshot for rapid rollback

Schema evolution uses additive fields first. Readers ignore unknown fields, and writers preserve fields owned by newer versions. A minimum-supported-version gate prevents a server rollout from emitting data old agents cannot safely interpret.

## Observability

Key metrics include:

- Registration, renewal, expiry, and rejection rates
- Endpoint churn by service, tenant, region, and cause
- Health transition latency and flapping rate
- Change-log and materialization lag
- Watch connection count, delta backlog, resnapshot rate, and disconnects
- Cache hit rate, lookup latency, and endpoint-set age
- Revision gaps and stale-deadline expirations
- Empty endpoint responses and cross-region fallback rate
- Difference between declared, observed, and served membership

Distributed traces attach a discovery revision and selected endpoint ID to outgoing calls. This makes it possible to distinguish stale discovery from load-balancer choice, network failure, and application error.

### SLOs

- 99.999% of local cached lookups succeed
- 99.99% of endpoint changes reach healthy regional agents within 5 seconds
- 99.99% of administrative revocations reach agents within 2 seconds
- Fewer than 0.01% of selections use endpoints past their validity deadline
- 99.9% of watch reconnects recover within 10 seconds

## Reconciliation

Streaming updates can be lost through bugs, corruption, or operator mistakes. Continuous reconciliation compares:

- Orchestrator workload inventory against registered endpoints
- Authoritative membership against materialized views
- Materialized views against sampled node-agent caches
- Service ownership policy against active registrants
- Health observations against endpoint eligibility

Mismatch repair writes a normal revisioned change rather than mutating replicas out of band. This preserves ordering and makes remediation auditable.

## Design Trade-offs

### Push versus pull

Push gives fast updates and efficient repeated reads but creates connection and fan-out cost. Pull is operationally simple but amplifies lookup traffic and staleness. Use streaming push to shared local agents, with snapshots as the recovery mechanism.

### Strong consistency versus availability

Strong global reads would add latency and couple request serving to quorum health. Use strong regional registration and revisioned bounded-stale resolution. Reserve strict coordination for ownership and fencing.

### Short versus long leases

Short leases remove silent failures quickly but create renewal load and storm risk. Longer leases reduce writes but preserve dead endpoints. Combine moderate leases with active and passive health.

### Central probes versus client observations

Central probes are controlled and comparable but may miss failures on real traffic paths. Client observations are realistic but biased. Keep both, scope them by network, and aggregate with confidence thresholds.

### Rich metadata versus control-plane stability

Arbitrary metadata enables flexible routing but increases cardinality, privacy risk, and update fan-out. Admit only bounded indexed labels and separate routing metadata from descriptive inventory.

## Evolution path

1. Start with regional registration, leases, basic health, and DNS lookup.
2. Add node-local agents, revisioned watches, snapshots, and locality-aware endpoint sets.
3. Introduce passive health, draining, subsets, policy-based visibility, and multi-region replication.
4. Add hierarchical fan-out, urgent invalidation, fenced regional failover, and automated reconciliation.
5. Mature with shadow evaluation, policy simulation, adaptive capacity weighting, and continuous correctness audits.

## Final Design Recap

The platform separates authoritative membership from the high-volume lookup path. Regional replicated shards validate identity, own leases, fence stale workloads, and append ordered membership changes. Stream processors compile those changes with health and routing policy into compact endpoint views. A hierarchical watch tier distributes snapshots and deltas to node-local agents, which answer application lookups from memory and preserve last-known-good state during outages.

Endpoint validity, revision gaps, and stale deadlines keep cached availability bounded by safety. Locality-aware policies prefer nearby capacity without allowing clients to bypass network, residency, or tenant constraints. DNS supports legacy consumers, while streaming APIs provide fast drain and revocation. Multi-region replication avoids a global heartbeat quorum, and fenced ownership transfer protects recovery after regional loss. The result is a discovery system that remains fast because reads are local, reliable because state is reconciled continuously, and secure because an address never substitutes for service identity.
