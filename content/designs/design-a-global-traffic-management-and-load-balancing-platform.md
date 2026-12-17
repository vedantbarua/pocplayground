---
number: 86
title: Design a Global Traffic Management and Load Balancing Platform
summary: Route internet traffic across regions and healthy backends using anycast, DNS, L4 and L7 load balancing, adaptive health, capacity-aware placement, safe failover, overload protection, and staged configuration rollout.
category: Networking
date: "December 4, 2026"
readTime: 16 min read
scale: 1B requests/second · 100M concurrent connections · thousands of edge locations
---

## Understanding the Problem

### What is a Global Traffic Management and Load Balancing Platform?

A global traffic management platform accepts connections close to users and routes them to healthy application capacity across zones and regions. It combines global placement, anycast or DNS steering, transport-level load balancing, application-aware routing, health evaluation, failover, draining, and overload protection.

The difficult part is that routing decisions affect live traffic immediately. Health signals can lie, control-plane updates can be stale, networks can partition asymmetrically, and moving traffic away from one region can overload the next. The platform must prefer safe degradation over amplifying a local failure into a global outage.

### Core Functional Requirements

- Publish global service endpoints through anycast, DNS, or both
- Terminate or pass through TCP, UDP, TLS, HTTP, and HTTP/3 traffic
- Route by service, protocol, host, path, headers, source geography, and policy
- Balance across regions, zones, clusters, and individual backends
- Support weights, priorities, locality, affinity, and canary traffic
- Combine active, passive, and application-provided health signals
- Drain backends, zones, and regions without dropping healthy sessions
- Shift traffic during incidents, maintenance, and capacity changes
- Enforce connection, request, bandwidth, and tenant limits
- Expose configuration, route, health, capacity, and decision telemetry

### Core Non-Functional Requirements

- Handle one billion requests per second and one hundred million concurrent connections
- Add less than one millisecond p99 edge overhead for L4 forwarding
- Keep the global ingress path above 99.999% availability
- Converge urgent route changes within seconds
- Continue serving from last-known-good configuration during control-plane failure
- Prevent tenant configuration, certificates, traffic, and telemetry leakage
- Avoid routing traffic to a stale or unfenced ownership epoch
- Bound the blast radius of bad health signals and configuration changes


### Below the Line (Out of Scope)

This design focuses on the core requirements above. Adjacent product features are included only when they materially affect architecture, scale, reliability, privacy, or safety.

## The Set Up

### Planning the Approach

Start with the smallest end-to-end version of the global traffic management and load balancing platform. Define the core state and interface, make one request path correct and durable, then use the deep dives to remove bottlenecks, contain failures, and extend the design across regions.

## Back-of-the-Envelope Estimation

Assume thousands of edge locations, hundreds of regions and zones, millions of backend endpoints, and a mix of short HTTP requests and long-lived connections.

| Resource | Estimate |
| --- | ---: |
| Peak requests | 1B/second |
| Concurrent connections | 100M |
| New connections | Tens of millions/second |
| Active backend endpoints | Millions |
| Route and health updates | Millions/second globally |
| Telemetry | Trillions of raw events/day before aggregation |

The data plane must make decisions locally from compiled state. A remote control-plane lookup per connection would add latency and make control failure a traffic outage.

## Layers of traffic management

| Layer | Typical decision | Timescale |
| --- | --- | --- |
| DNS | Which global endpoint or region should a client resolve? | Seconds to minutes |
| Anycast routing | Which edge location receives a packet? | Network convergence timescale |
| L4 load balancing | Which proxy or backend receives a connection or flow? | Per connection or flow |
| L7 load balancing | Which route, version, or backend receives a request? | Per request or stream |
| Application routing | Which shard, tenant, or business destination handles work? | Application-specific |

Each layer has different visibility and failure behavior. DNS cannot instantly retract cached answers, and L4 routing cannot inspect an encrypted HTTP path without terminating TLS.

## Defining the Core Entities

```text
Service {
  serviceId, tenantId, protocols,
  domains, virtualAddresses, routingPolicyVersion
}

Endpoint {
  endpointId, serviceId, region, zone,
  address, port, capacity, health, epoch
}

Route {
  routeId, match, destinations,
  weights, priority, affinity, failoverPolicy
}

DataPlaneSnapshot {
  snapshotId, generation, routes,
  endpointSets, certificates, limits, expiresAt
}
```

Configuration snapshots are immutable and signed. Generations increase monotonically so delayed updates cannot replace newer state.

## High-Level Design

```mermaid
flowchart TB
  Clients[Internet and Private Clients] --> Anycast[Global Anycast and DNS Ingress]
  Anycast --> Edge[Regional Edge Load Balancers]
  Edge --> L4[L4 Flow Distribution]
  L4 --> L7[L7 Proxy Fleet]
  L7 --> Backends[Regional and Zonal Backends]
  Control[Global Traffic Control Plane] --> Compiler[Configuration Compiler]
  Compiler --> Distribution[Snapshot Distribution]
  Distribution --> Edge
  Discovery[Service Discovery] --> Control
  Health[Active and Passive Health] --> Aggregator[Health and Capacity Aggregator]
  Aggregator --> Control
  Edge --> Telemetry[(Telemetry Pipeline)]
  Telemetry --> Aggregator
```

The control plane computes desired state. Data planes enforce locally from signed snapshots and continue operating when the control plane is temporarily unavailable.


## Potential Deep Dives

With the core design established, the remaining sections test the decisions that usually matter most in a system-design interview: data distribution, consistency, scaling limits, failure recovery, security, and operational trade-offs.

## Service onboarding

A service owner declares domains or virtual addresses, protocols, TLS policy, endpoint discovery, routing rules, health checks, capacity, affinity, limits, and failure behavior.

```mermaid
sequenceDiagram
  participant O as Service Owner
  participant C as Control Plane
  participant V as Validator
  participant D as Distribution
  participant E as Edge Fleet
  O->>C: Submit versioned service configuration
  C->>V: Validate routes, ownership, certificates, and limits
  V-->>C: Compiled data-plane snapshot
  C->>D: Stage immutable generation
  D->>E: Canary distribution
  E-->>C: Load, validation, and health acknowledgement
  C->>D: Expand rollout
```

Domain and address ownership must be proven before publication. Conflicting routes, ambiguous priorities, invalid certificates, and capacity-free destinations are rejected before rollout.

## Global ingress

### Anycast

Multiple edge locations advertise the same IP prefix. Internet routing generally sends clients to a nearby reachable location. Anycast offers fast connection setup and natural distribution, but routing depends on external networks and may not choose the lowest-latency or healthiest application region.

Withdraw an advertisement only for severe location failure. Frequent route flapping creates broader instability. Application failures are usually handled inside the edge by forwarding to another healthy region.

### DNS steering

DNS returns region-specific or edge-specific addresses based on resolver location, latency measurements, health, policy, and capacity. It offers flexible placement but is constrained by resolver caching and TTLs.

Use multiple independent authoritative locations and return only routes valid beyond the advertised TTL. DNS is unsuitable as the only mechanism for second-by-second failover.

### Hybrid design

DNS selects a legal and capacity-appropriate global pool; anycast brings the connection to a nearby edge within that pool. The edge can then proxy to the best permitted backend using fresher health information.

## Edge architecture

```mermaid
flowchart LR
  NIC[Network Interface] --> DDoS[Stateless Filtering and DDoS Defense]
  DDoS --> L4[L4 Load Balancer]
  L4 --> Proxy[L7 Proxy Workers]
  Proxy --> Policy[Local Route and Limit Runtime]
  Policy --> Pools[Backend Connection Pools]
  Pools --> Network[Private Backbone or Internet Egress]
```

Separate packet steering from application proxies. The L4 tier distributes flows using stable hashing and does not require every packet to cross a centralized process. L7 workers handle TLS, HTTP semantics, routing, retries, and request policy.

Edge locations reserve management and recovery capacity so traffic saturation cannot lock out health or configuration operations.

## L4 flow balancing

The L4 layer maps a connection or UDP flow to a proxy worker or backend. Consistent hashing over the five-tuple minimizes remapping when workers change.

```text
flow_key = protocol + source_ip + source_port + destination_ip + destination_port
worker = consistent_hash(flow_key, healthy_worker_set_generation)
```

Existing flows remain on their selected worker while new flows use updated membership. Connection tracking has explicit idle and maximum lifetimes with protocol-specific rules.

Stateless direct-server-return can reduce proxy bandwidth, but complicates symmetry, observability, and policy. Use it only for services whose return path and security model support it.

## L7 request routing

L7 proxies terminate application protocols and route by host, path, method, headers, cookies, client identity, tenant, or explicitly trusted metadata.

```mermaid
flowchart TD
  Request[Incoming Request] --> Listener[Listener and TLS Selection]
  Listener --> Route[Ordered Route Match]
  Route --> Policy[Authentication, Limits, and Locality]
  Policy --> Cluster[Destination Cluster Selection]
  Cluster --> Endpoint[Healthy Endpoint Selection]
  Endpoint --> Execute[Forward Request or Stream]
```

Route matching is deterministic. The compiler detects unreachable and overlapping rules and produces optimized match structures rather than interpreting arbitrary configuration on every request.

Trusted identity headers are stripped from external traffic and added only after authentication. Clients cannot self-select privileged routes by spoofing internal metadata.

## Backend selection

Within an eligible endpoint set, balancing algorithms include:

- Round robin for homogeneous short requests
- Least active requests for variable-duration work
- Power of two choices for scalable approximation
- Weighted selection for heterogeneous capacity
- Consistent hashing for affinity and cache locality
- Peak exponentially weighted moving average for latency-sensitive routing

The algorithm uses configured weight, observed capacity, current load, health, and locality. It must not chase transient latency so aggressively that all edges oscillate between backends.

Use slow start when a backend becomes healthy: ramp its effective weight while caches, connection pools, and runtime warm up.

## Locality and global placement

Global placement filters destinations in order:

1. Residency, regulatory, and tenant policy
2. Service and protocol compatibility
3. Health and ownership epoch
4. Available capacity and overload state
5. Network reachability
6. Latency, cost, and locality preference

```mermaid
flowchart TD
  Request[Traffic Demand] --> Legal[Residency and Policy Filter]
  Legal --> Health[Healthy Destination Filter]
  Health --> Capacity[Capacity and Headroom]
  Capacity --> Locality[Latency and Network Cost]
  Locality --> Split[Stable Weighted Traffic Split]
```

Policy is a hard constraint. The closest region is not eligible if data residency forbids it.

## Health signals

Health is multidimensional:

- Process: endpoint responds to a local probe
- Dependency: critical downstream systems are usable
- Readiness: endpoint can accept new work
- Capacity: endpoint or cluster has safe headroom
- Correctness: synthetic requests return valid results
- Network: edge-to-backend path is reachable
- Regional: shared failure indicators remain acceptable

No single signal should control global traffic without safeguards.

## Active health checking

Active probes originate from several locations and use protocol-aware checks. Probe schedules include jitter to avoid synchronized load.

```mermaid
stateDiagram-v2
  [*] --> Unknown
  Unknown --> Healthy: Success threshold reached
  Healthy --> Suspect: Failure or degradation
  Suspect --> Healthy: Recovery threshold reached
  Suspect --> Unhealthy: Failure threshold reached
  Unhealthy --> Warming: Recovery threshold reached
  Warming --> Healthy: Slow start completes
```

Use different failure and recovery thresholds to avoid flapping. A probe must test the intended serving path without performing harmful mutations.

## Passive health and outlier detection

Proxies observe connection errors, resets, timeouts, status codes, latency, and protocol failures from real traffic. Compare an endpoint to peers in the same service and zone.

Outlier ejection removes a backend temporarily after sufficient evidence. Cap the fraction ejected from any cluster so a common upstream failure does not make every backend look individually bad.

Passive signals are request-specific. An endpoint failing one tenant or route should not necessarily be removed for all traffic.

## Health aggregation

Regional aggregators combine active probes, passive telemetry, service readiness, capacity, and control-plane state.

```mermaid
flowchart LR
  Active[Active Probes] --> Aggregate[Health Aggregator]
  Passive[Passive Traffic Signals] --> Aggregate
  Service[Application Readiness] --> Aggregate
  Capacity[Capacity Controller] --> Aggregate
  Aggregate --> Local[Local Endpoint State]
  Aggregate --> Global[Regional Eligibility State]
```

Local edges react quickly to endpoint failures. Removing an entire zone or region requires broader quorum, sustained evidence, and capacity checks for receiving regions.

Health events carry generation and expiry. A delayed recovery signal cannot revive an endpoint already removed under a newer ownership epoch.

## Capacity-aware routing

Every destination advertises safe capacity as requests, concurrency, bandwidth, or service-specific units. The platform subtracts observed load and reserved headroom.

```text
available = admitted_capacity - active_load - recovery_reserve
```

Capacity is a constraint, not merely a weight. If all destinations are full, shed or queue bounded traffic instead of blindly selecting the least overloaded backend.

Large traffic shifts reserve destination capacity before increasing weights. This prevents multiple control loops from simultaneously sending traffic to the same apparent spare region.

## Load feedback and stability

Fast local control loops handle endpoint outliers. Slower regional loops adjust weights and failover. Global loops plan capacity and policy.

Use smoothing, dead bands, bounded step sizes, minimum hold times, and stable cohorts. Without damping, latency-based routing can create positive feedback: traffic moves to one region, raises its latency, moves away, and repeats.

Record why every weight changed-operator configuration, health, capacity, latency, cost, or emergency policy.

## Connection pooling

L7 proxies reuse backend connections to avoid handshake cost. Pools are keyed by service, endpoint, protocol, TLS identity, and tenant isolation requirements.

HTTP/2 and HTTP/3 multiplex many streams per connection, so balancing happens at both connection and request levels. Limit streams per connection to prevent one backend connection from becoming a single failure bottleneck.

Pool creation uses slow start and bounded rates. During recovery, millions of edges must not create simultaneous backend connections.

## Affinity

Affinity can use a signed cookie, header, source identity, or stable key. The affinity value maps through consistent hashing to an eligible endpoint set.

Affinity is a preference, not permission to route to an unhealthy or forbidden backend. When membership changes, consistent hashing limits remapping.

Avoid source-IP affinity for large carrier networks and proxies, where many users share one address. Bound affinity lifetime and validate tokens to prevent clients from targeting internal endpoint IDs.

## Traffic splitting and canaries

Weighted routes support canary releases, experiments, migrations, and blue-green deployments.

```mermaid
flowchart LR
  Request[Eligible Request] --> Cohort[Stable Cohort Hash]
  Cohort --> Stable[Stable Version 95%]
  Cohort --> Canary[Canary Version 5%]
  Stable --> Metrics[Version-Scoped Health]
  Canary --> Metrics
  Metrics --> Gate[Automated Rollout Gate]
```

Use a stable hash so a user or session remains in one cohort. Health is compared by version and route, not only globally.

The rollout controller changes weights in bounded stages and publishes a new immutable snapshot. Rollback is a newer generation restoring the last-known-good weights.

## Retries and hedging

Retries can hide transient failures and multiply load. The proxy retries only when:

- The operation is safe or has an explicit idempotency mechanism
- No response body has been committed to the client
- The retry budget has capacity
- The overall deadline allows it
- An alternate healthy destination exists

Retry budgets are a fraction of original traffic per service and route. When failures rise, budgets prevent retry storms.

Hedged requests send a second copy after a latency threshold and accept the first response. Restrict them to idempotent reads with strict budgets; they trade capacity for tail latency.

## Timeouts and cancellation

Apply layered timeouts for connection, TLS, headers, upstream response, stream idle, and total request duration. The client deadline is propagated and the smallest valid deadline wins.

When a client disconnects, cancel upstream work where the protocol supports it. Long default timeouts allow abandoned work to consume capacity during incidents.

Timeout errors distinguish proxy queueing, connection failure, upstream execution, and response transfer for correct diagnosis.

## Overload protection

Admission control occurs before expensive work:

```mermaid
flowchart TD
  Request[New Connection or Request] --> Edge[Edge Capacity Limit]
  Edge --> Tenant[Tenant and Service Quota]
  Tenant --> Route[Route Concurrency and Rate]
  Route --> Backend[Backend Capacity Budget]
  Backend --> Admit{Capacity Available?}
  Admit -->|Yes| Forward[Forward]
  Admit -->|Bounded wait| Queue[Short Fair Queue]
  Admit -->|No| Shed[Fail Fast with Retry Guidance]
```

Queues are bounded by requests, bytes, and time. Reserve capacity for health checks, control operations, high-priority traffic, and recovery.

Load shedding should be priority-aware and deterministic enough that retrying clients do not all succeed and fail together.

## DDoS resistance

Apply stateless filtering, source validation where possible, SYN protection, UDP amplification controls, connection quotas, TLS handshake limits, and application-layer rate limits.

Push simple filtering to the earliest capable layer. Expensive TLS or HTTP inspection occurs only after cheaper limits pass.

Attack traffic must not pollute backend health and cause unnecessary global failover. Separate edge saturation, malicious traffic, and origin health signals.

## Draining

Draining removes a backend from new selection while allowing existing work to finish.

```mermaid
stateDiagram-v2
  [*] --> Active
  Active --> Draining: Maintenance or deployment
  Draining --> Removed: Connections finish or deadline expires
  Draining --> Active: Drain canceled
  Active --> Ejected: Health failure
  Ejected --> Warming: Recovery
  Warming --> Active
```

For HTTP/2, send protocol-level graceful shutdown signals and stop assigning new streams. For TCP, preserve established connections until the drain deadline. UDP flows expire through connection tracking.

Regional drain first shifts a small traffic fraction, verifies destination headroom, and then proceeds in stages.

## Regional failover

Failover is a capacity and consistency workflow, not a binary health toggle.

```mermaid
sequenceDiagram
  participant H as Health Aggregator
  participant C as Global Controller
  participant R as Receiving Regions
  participant E as Edge Fleet
  H->>C: Region degraded with confidence and scope
  C->>R: Reserve failover capacity
  R-->>C: Accepted capacity budgets
  C->>E: Publish bounded traffic shift generation
  E-->>C: Adoption and route telemetry
  C->>C: Re-evaluate health and saturation
  C->>E: Continue, hold, or roll back shift
```

The platform considers data placement, application failover readiness, write ownership, session state, and residency. A healthy load balancer cannot make an unpromoted database region safe for writes.

Prefer partial service with shed low-priority traffic over sending full load to an underprovisioned region.

## Network partitions

During a partition, edges may disagree about health. Local data planes continue with signed configuration and local path evidence.

Rules include:

- Never invent a new write-primary ownership epoch
- Keep traffic local when remote reachability is uncertain and local service is healthy
- Expire stale health claims conservatively
- Prevent isolated control-plane writers from publishing conflicting generations
- Reconcile observations after connectivity returns

The platform exposes partition state so applications can choose read-only or degraded behavior.

## Configuration compilation

Human-readable configuration is compiled into optimized data-plane structures: listener tables, TLS selections, route match trees, endpoint sets, limits, and failover policy.

```mermaid
flowchart LR
  Source[Service Configuration] --> Validate[Ownership and Semantic Validation]
  Validate --> Compile[Deterministic Compilation]
  Compile --> Simulate[Route and Failure Simulation]
  Simulate --> Sign[Sign Immutable Snapshot]
  Sign --> Rollout[Staged Distribution]
```

Validation checks route conflicts, certificate coverage, destination existence, capacity, cycles, timeout relationships, retry budgets, and residency.

Simulation evaluates representative requests and failure scenarios. A configuration that leaves a required region with no legal destination is rejected before publication.

## Data-plane configuration rollout

Edges receive the snapshot into a staging area, verify signature and compatibility, load it, run local checks, then atomically switch active generation.

Roll out through internal edges, small production cohorts, regions, and the full fleet. Gates monitor load failures, route errors, TLS errors, backend health, latency, and memory.

Edges keep several last-known-good snapshots. A rejected generation never replaces the active one. Rollback publishes a newer generation pointing to known-good content so monotonic ordering remains intact.

## Certificates and TLS

Certificate management provisions, validates, renews, and distributes certificate references through the control plane. Private keys are stored in hardware-backed or tightly isolated key services and delivered only to authorized termination locations.

Support overlapping certificate versions during rotation. Edges select certificates by server name and policy, never by untrusted arbitrary identifiers.

Backend TLS independently authenticates origins. Terminating client TLS does not justify plaintext traffic to backends.

## Multi-tenancy

Tenant isolation applies to configuration, certificates, routes, limits, backend pools, logs, traces, and administrative APIs.

Shared edge workers use namespaced immutable configuration and per-tenant resource budgets. High-risk or regulated tenants can receive dedicated workers, addresses, or locations.

One tenant's telemetry cardinality or traffic surge cannot exhaust shared memory or block configuration updates for others.

## Observability

Track at edge, service, route, region, zone, version, endpoint, and tenant levels:

- Connections, requests, bandwidth, and active streams
- Handshake, queue, proxy, network, and backend latency
- Response codes, resets, timeouts, retries, and hedges
- Endpoint health, ejections, slow start, and drain status
- Capacity, admission, queueing, and load shedding
- Traffic distribution versus configured weights
- Snapshot generation, rollout, rejection, and staleness
- DNS answer and anycast path performance
- Failover reservation, shift, and recovery progress

Use exemplars and bounded-cardinality labels. Raw source addresses, headers, and URLs may contain sensitive data and require sampling, tokenization, or omission.

## Reliability and degradation

| Failure | Safe behavior |
| --- | --- |
| Global control plane unavailable | Continue with last verified snapshots and local health |
| Health pipeline delayed | Retain bounded prior state and rely more on local passive signals |
| One edge location fails | Anycast or DNS directs new traffic to other locations |
| L7 proxy fleet saturates | Shed low-priority traffic and preserve control capacity |
| Backend region fails | Shift only to reserved, policy-eligible capacity |
| Certificate service fails | Continue using valid cached certificates; block unsafe new publication |
| Telemetry backend fails | Keep local bounded aggregates; do not block traffic |
| Snapshot is invalid | Reject locally and remain on last-known-good generation |

The platform separates control, distribution, health, telemetry, and request-path failure domains. A monitoring outage must not stop traffic, and a traffic surge must not block emergency configuration.

## Service objectives

Suggested objectives include:

- 99.999% global ingress availability
- Less than one millisecond p99 L4 forwarding overhead within an edge
- Less than five milliseconds p99 L7 proxy overhead excluding TLS and backend time
- 99% of urgent route generations active on healthy edges within ten seconds
- 99.99% of traffic sent to endpoints considered healthy at decision time
- No regional failover beyond confirmed destination capacity reservations
- Zero cross-tenant certificate or route selection

Report platform health separately from backend application health. A correctly shedding edge protecting an overloaded origin is not equivalent to a load-balancer outage.

## Design Trade-offs

### Anycast versus DNS steering

Anycast provides fast, simple global ingress but depends on external routing. DNS allows policy-aware placement but cannot revoke cached answers immediately. A hybrid design covers both weaknesses.

### L4 versus L7 balancing

L4 is fast and protocol-agnostic. L7 enables rich routing, retries, identity, and observability at higher CPU, latency, and complexity. Use the lowest layer that satisfies the service contract.

### Fast failover versus stability

Fast reaction reduces outage time and risks flapping or capacity cascades. Use local fast ejection for endpoints and slower evidence-backed shifts for regions.

### Local autonomy versus global optimization

Edges need autonomy during partitions. Global controllers understand capacity and policy. Distribute signed constraints and let edges optimize only within them.

### Affinity versus even load

Affinity improves cache and session locality but creates skew and harder drains. Treat it as a bounded preference unless the application explicitly requires stateful routing.

## Evolution path

1. Begin with regional L4 balancing, static endpoint discovery, active health checks, and connection limits.
2. Add L7 TLS termination, route matching, retries, telemetry, and configuration snapshots.
3. Introduce global DNS and anycast ingress, locality, passive health, and capacity-aware balancing.
4. Add staged regional failover, traffic reservations, adaptive weighting, and canary automation.
5. Mature with multi-region simulations, stable control loops, tenant isolation tiers, and continuous correctness probes.

## Final Design Recap

The platform combines hybrid DNS and anycast ingress with regional L4 and L7 data planes. Signed immutable snapshots give every edge deterministic routes, endpoint sets, limits, and failure policy, while active probes, passive traffic signals, and application readiness produce local health decisions.

Fast loops eject failing endpoints; slower capacity-aware controllers shift traffic across zones and regions only after validating policy and reserving headroom. Bounded retries, queues, affinity, and load shedding prevent failure amplification. Staged configuration rollout and last-known-good snapshots keep the request path independent of control-plane availability. The result is a global traffic layer that can move demand quickly without confusing reachability with application health or turning failover into the next outage.
