---
number: 94
title: Design a Global Presence and Online Status Platform
summary: Track and distribute online, idle, offline, and activity state across billions of users using ephemeral device leases, privacy-aware aggregation, subscription fan-out, hot-key protection, and bounded-stale regional views.
category: Real-time systems
date: "December 12, 2026"
readTime: 16 min read
scale: 10B users · 100B device sessions · 1T presence reads/second
---

## Understanding the Problem

### What is a Global Presence and Online Status Platform?

A presence platform answers questions such as: Is this user online? Which device classes are active? When were they last seen? Are they available for a call? The data appears simple, but it is highly dynamic, privacy-sensitive, and consumed by products with very different freshness needs.

A user may have several devices, browser tabs, and network connections. Connections disappear without a clean logout. Mobile apps sleep. Popular accounts can have millions of watchers. Regional partitions create contradictory observations, and exposing exact activity can create safety risks.

The platform must treat presence as an ephemeral, approximate signal rather than a durable source of truth.

### Core Functional Requirements

- Track device sessions as online, idle, background, or disconnected
- Aggregate many device sessions into one user-level status
- Publish presence changes to authorized subscribers
- Support point lookups, batched lookups, and streaming subscriptions
- Expose coarse last-active time when policy allows it
- Honor invisible mode, block lists, audience rules, and tenant boundaries
- Represent product-specific states such as available, busy, or in a call
- Expire stale sessions when clients vanish without disconnecting
- Preserve useful regional behavior during partitions
- Provide reason and freshness metadata for internal debugging

### Core Non-Functional Requirements

- Local presence lookup below 5 milliseconds at p99
- Typical online and offline propagation below 5 seconds
- 99.99% regional read availability
- No synchronous global dependency on a user request path
- Bounded storage for ephemeral state
- Protection against celebrities, large channels, and reconnect storms
- Privacy rules enforced before data enters broad fan-out tiers


### Below the Line (Out of Scope)

This design focuses on the core requirements above. Adjacent product features are included only when they materially affect architecture, scale, reliability, privacy, or safety.

## The Set Up

### Planning the Approach

Start with the smallest end-to-end version of the global presence and online status platform. Define the core state and interface, make one request path correct and durable, then use the deep dives to remove bottlenecks, contain failures, and extend the design across regions.

## Semantics

Presence is a claim based on recent evidence, not proof that a person is looking at a screen.

The public state is intentionally small:

```text
ONLINE      recent foreground-capable session exists
IDLE        sessions exist, but no qualifying activity is recent
OFFLINE     no valid visible session exists
UNKNOWN     the platform cannot establish a sufficiently fresh view
```

Products may add a separate availability layer such as `AVAILABLE`, `BUSY`, or `DO_NOT_DISTURB`. Availability can be user-declared or derived from calendars and calls, but it must not silently redefine transport presence.

### Guarantees

The platform provides:

- Eventual convergence after session or policy changes
- Monotonic revisions within one user's presence stream
- Bounded session lifetime through server-issued leases
- At-least-once update delivery with idempotent revisions
- Privacy filtering evaluated for the viewer

It does not guarantee that an online user will respond, that offline means unreachable, or that every observer sees a transition at the same instant.

## Back-of-the-Envelope Estimation

Assume:

- 10 billion registered users
- 100 billion possible device installations
- 5 billion concurrently connected device sessions at peak
- 60-second leases renewed every 20 seconds
- 250 million heartbeat or activity updates per second
- 1 trillion logical presence reads per second, mostly cache hits
- 100 billion active subscription edges
- 5 million updates per second normally and 100 million during regional recovery

The raw current state is manageable compared with the update and fan-out volume. If an active session record averages 200 bytes, 5 billion sessions require about 1 TB before indexes and replication. The dominant problem is distributing a popular user's change efficiently.

## High-Level Design

```mermaid
flowchart LR
    C[Clients] --> G[Regional presence gateway]
    G --> S[Session lease shards]
    G --> A[Activity aggregator]
    S --> L[Presence change log]
    A --> L
    L --> U[User-state materializer]
    U --> R[Regional presence cache]
    U --> F[Subscription fan-out]
    P[Privacy policy service] --> U
    R --> Q[Lookup API]
    F --> E[Edge gateways]
    E --> C
```

Clients maintain device-session leases with a nearby gateway. Session shards authoritatively own lease state. A stream processor aggregates sessions and policy into user-level states. Regional caches serve reads, while a separate fan-out system distributes changes to connected subscribers.


## Potential Deep Dives

With the core design established, the remaining sections test the decisions that usually matter most in a system-design interview: data distribution, consistency, scaling limits, failure recovery, security, and operational trade-offs.

## Defining the Core Entities

### Device session

```text
DeviceSession {
  session_id
  user_id
  tenant_id
  device_id
  device_class
  home_region
  connection_epoch
  lifecycle_state
  last_activity_bucket
  lease_expires_at
  visibility_mode
  revision
}
```

### User presence

```text
UserPresence {
  user_id
  tenant_id
  public_state
  availability
  last_active_bucket
  active_device_classes
  visibility_policy_version
  source_revision
  generated_at
  valid_until
}
```

Exact activity timestamps and IP addresses are not exposed in the materialized public view. Time is bucketed according to policy, such as “active now,” “active today,” or no last-active value.

### Subscription

```text
Subscription {
  subscriber_id
  subject_id
  audience_context
  edge_region
  expires_at
}
```

Subscriptions are ephemeral routing hints. Durable friend, membership, and block relationships remain in their owning systems.

## Establishing presence

After authentication, a client opens a real-time connection or calls a presence endpoint. The gateway verifies the session, assigns a unique connection epoch, and creates a leased device session.

```mermaid
sequenceDiagram
    participant C as Client
    participant G as Presence gateway
    participant S as Session shard
    participant L as Change log
    C->>G: Connect with authenticated session
    G->>S: Create device lease and new epoch
    S->>L: Session became eligible
    S-->>G: Lease token and expiry
    G-->>C: Connected and heartbeat policy
```

The epoch distinguishes a new connection from delayed messages sent by an older connection using the same device ID. Every heartbeat and disconnect must carry the current epoch.

### Leases

The server grants a short lease, commonly 30 to 90 seconds. The client renews with jitter before expiry. Server time determines validity, so a client cannot extend its presence by changing its clock.

An explicit disconnect removes the session quickly. If the process crashes or loses connectivity, lease expiry eventually removes it. Physical cleanup can happen later; eligibility changes immediately.

### Heartbeat optimization

Writing every heartbeat to durable consensus is too expensive. Gateways batch renewals, and shards persist a coarse deadline while tracking near-term renewals in replicated memory. A session becomes durable enough to survive a gateway failure without turning every packet into a disk write.

Heartbeats are never broadcast as presence events unless they change the derived state or extend its validity boundary materially.

## Activity and idle detection

Transport connectivity and user activity are different signals. A laptop can remain connected while untouched; a sleeping mobile application may be temporarily unreachable even though the user was active seconds ago.

Clients report coarse activity transitions rather than every input event. The operating system and application determine whether an interaction qualifies. Raw keystrokes, screen contents, and detailed behavior are never collected.

The activity aggregator uses hysteresis:

- Become active immediately after a qualifying interaction
- Become idle only after a configurable quiet period
- Suppress rapid active-idle oscillation
- Ignore activity from stale connection epochs

Idle thresholds are product policy, not global truth. A collaboration tool and a multiplayer game may use different views derived from the same session evidence.

## Multi-device aggregation

The materializer computes user presence from all visible, valid sessions.

```mermaid
flowchart TD
    D[Device session change] --> V{Lease valid and visible?}
    V -- no --> X[Exclude session]
    V -- yes --> F{Foreground or recently active?}
    F -- yes --> O[Candidate ONLINE]
    F -- no --> I[Candidate IDLE]
    O --> P[Apply privacy and availability policy]
    I --> P
    X --> P
    P --> U[Publish user state if changed]
```

A user is online if at least one qualifying session is online. They are idle if sessions exist but none qualifies as recently active. They are offline when no visible lease remains.

Aggregation uses a compact per-user session index. A change recomputes only the affected user, not a global table.

### Conflicting observations

During a partition, two regions may both hold sessions for one user. This is valid: users can use several devices. The system unions independently valid sessions rather than choosing one winner.

Disconnect and activity changes apply only to their session epoch. User-level state is derived, preventing one region from overwriting unrelated sessions elsewhere.

## Read path

Products use three interfaces:

- `GetPresence(user, viewer_context)` for one subject
- `BatchGetPresence(users, viewer_context)` for lists
- `SubscribePresence(subjects, viewer_context)` for streaming changes

Regional caches store the internal derived state. The query tier applies viewer-specific policy and returns a minimal external representation.

Batch requests have strict limits and preserve per-item authorization results. Callers should batch visible viewport users instead of requesting every member of a large community.

### Cache model

Cache entries include `generated_at`, `valid_until`, and a monotonic subject revision. When an entry passes its validity boundary, the query tier returns `UNKNOWN` or a policy-defined offline approximation rather than claiming stale online state indefinitely.

Negative results are cached briefly. A reconnect should become visible quickly, but a large offline contact list must not create repeated misses.

## Subscription fan-out

Directly sending every change to every watcher is impossible for popular accounts. The fan-out strategy depends on subject popularity.

### Ordinary subjects: fan-out on write

For users with a moderate watcher set, the routing index maps the subject to interested edge gateways. One update is delivered once per gateway, and the gateway multiplexes it to local clients.

### Hot subjects: fan-out on read

For celebrities, large live events, and giant channels, the system publishes one update to a regional topic. Edge gateways keep a shared cached copy and notify local subscribers by reference. It never creates millions of durable per-recipient messages.

```mermaid
flowchart LR
    U[Presence update] --> H{Hot subject?}
    H -- no --> I[Subscriber routing index]
    I --> E1[Interested edge gateways]
    H -- yes --> T[Regional shared topic]
    T --> E2[Edges with active local interest]
    E1 --> C[Client connections]
    E2 --> C
```

The hot-subject classification uses moving rates and hysteresis. Switching strategies too frequently would cause more load than it saves.

### Coalescing and backpressure

Presence represents current state, not a history every client must observe. If a user moves online, idle, and online before delivery, the system may send only the newest revision.

Each connection has bounded queues. A slow client receives a resynchronization marker and a fresh snapshot for visible subjects instead of an unbounded backlog.

## Privacy and visibility

Privacy is part of state derivation, not an optional filter after global broadcast.

Visibility can depend on:

- Tenant and workspace membership
- Friendship or contact relationship
- Block and safety relationships
- User-selected audience
- Invisible mode
- Age and regional policy
- Application-specific permissions

The materializer creates broad visibility classes where possible, such as workspace, contacts, or nobody. The query and fan-out tiers perform the final viewer check.

### Invisible mode

Invisible users continue receiving messages and may retain internal transport sessions, but external presence is offline or hidden. Internal operational systems can still see bounded connection health under audited access.

A user switching to invisible produces an urgent privacy invalidation. Edges remove cached visible state and notify active authorized subscriptions with the new hidden representation.

### Block changes

Block and unblock events use a high-priority policy stream. Existing subscriptions are re-evaluated, not merely future lookups. The platform avoids revealing whether a blocked subject is online through timing, error text, or subscription behavior.

## Last-active status

Exact last-seen timestamps can expose routines and enable stalking. The platform stores coarse activity internally and applies progressive disclosure:

- Active now
- Active recently
- Active today
- Active this week
- Hidden

Buckets grow coarser with age and can vary by audience. The system does not infer a precise timestamp from bucket transitions.

Last-active retention is limited. If policy disables the feature, historical buckets are removed rather than merely hidden from the UI.

## Regional architecture

Device sessions are written to the region serving their connection. Session changes replicate through a global log keyed by user ID. Every region materializes presence for users with local readers or subscribers.

```mermaid
flowchart LR
    subgraph A[Region A]
      GA[Gateway] --> SA[Lease shards]
      SA --> LA[Regional log]
      CA[Presence cache]
    end
    subgraph B[Region B]
      GB[Gateway] --> SB[Lease shards]
      SB --> LB[Regional log]
      CB[Presence cache]
    end
    LA --> X[Global replication]
    LB --> X
    X --> CA
    X --> CB
```

This avoids a global consensus round for heartbeats. The tradeoff is bounded regional staleness, which is acceptable for presence if freshness is explicit.

### Network partition

An isolated region continues renewing local sessions and serves cached remote state until validity expires. Remote users then become `UNKNOWN` or offline according to product policy. Local sessions remain available locally.

When connectivity returns, logs merge by session ID and connection epoch. The materializer recomputes user state and suppresses intermediate transitions that no longer matter.

### Region failure

Clients reconnect to a healthy region and receive new connection epochs. Old sessions in the failed region expire naturally. The new online state can precede old-session cleanup because aggregation is a union.

Reconnect attempts use client jitter and gateway admission control to avoid a regional recovery stampede.

## Sharding and storage

Session leases are sharded by `session_id` for even write distribution. A secondary stream groups changes by `user_id` for ordered aggregation.

The materialized user state is sharded by user ID and replicated regionally. Subscription routing is partitioned by subject ID, while client connection ownership is partitioned by edge gateway.

Timing wheels expire leases efficiently. Durable storage retains only current sessions and a short operational event window; it does not become a permanent activity history.

### Hot keys

A single popular subject can overwhelm one partition. Hot subjects receive:

- Dedicated cached topics
- Replicated read state
- Hierarchical regional fan-out
- Update coalescing
- Per-product subscription limits
- Admission control for abusive polling

The subject's authoritative state still has one ordered revision stream, but reads and delivery spread across many nodes.

## Connection management

Edge gateways terminate WebSocket, QUIC, or another long-lived transport. They authenticate once, renew authorization periodically, and multiplex subscriptions.

Gateways maintain soft state and can fail without losing authoritative session leases immediately. Clients reconnect with randomized exponential backoff and present their last observed subscription revision.

Connection migration does not copy an unbounded send queue. The new edge receives the active subject list and fresh presence snapshots.

## Security controls

- Authenticate every connection and bind it to tenant and user identity
- Authorize each subscription or approved subscription set
- Use unguessable IDs internally and prevent cross-tenant enumeration
- Rate-limit lookups, subscriptions, heartbeats, and visibility changes
- Encrypt traffic and sensitive state
- Separate operational connection health from externally visible presence
- Audit privileged searches and policy overrides
- Validate connection epochs to reject delayed or replayed updates
- Bound metadata and protocol message sizes

An attacker must not use the API as a bulk activity oracle. Batch sizes, relationship requirements, behavioral detection, and response shaping limit enumeration.

## Failure scenarios

### Client disappears without disconnecting

The lease expires, producing an offline or idle transition within the bounded timeout.

### Gateway crashes

Existing leases survive briefly. Clients reconnect elsewhere, obtain new epochs, and continue. Duplicate old sessions expire safely.

### Lease shard unavailable

Gateways temporarily preserve existing connections but cannot claim indefinite renewal. When the bounded grace period ends, affected presence becomes unknown or offline.

### Materializer lag

Regional caches expose increasing age. Products can degrade from streaming state to last-known buckets or hide status when freshness exceeds policy.

### Fan-out overload

The system coalesces changes, prioritizes privacy invalidations and offline transitions, converts hot subjects to shared topics, and resynchronizes slow clients.

### Privacy service unavailable

Cached restrictive policy remains in effect. New uncertain relationships fail closed. The platform never broadens visibility because policy cannot be fetched.

### Clock skew

Servers use monotonic time for lease duration. Clients provide activity ordering hints, but server receipt time and connection epoch define eligibility.

### Mass reconnect

Edges enforce admission budgets by tenant and region. Clients jitter reconnects, resume only visible subscriptions, and receive compact snapshots rather than event replay.

## Reconciliation

Continuous jobs compare:

- Live gateway connections against valid session leases
- Session shards against user-level materialized state
- Change-log offsets against regional caches
- Subscription routes against active edge interest
- Visibility-policy revisions against cached external views
- Expiration indexes against primary session records

Repairs emit normal revisioned events. They do not silently mutate cache state, preserving observability and ordering.

## Observability

Track:

- Connected sessions, renewals, expiry, and reconnect rates
- Online, idle, offline, hidden, and unknown populations
- State-change propagation latency by region
- Materializer and replication lag
- Lookup latency, cache hit rate, and stale-result rate
- Subscription count and fan-out amplification
- Hot-subject transitions and shared-topic load
- Queue depth, coalescing rate, and snapshot resynchronization
- Privacy invalidation latency
- Empty, unauthorized, and rate-limited requests
- Divergence between sessions and derived presence

Traces carry subject revision and cache age but avoid exposing viewer relationship data broadly.

### SLOs

- 99.99% of authorized regional lookups succeed
- 99.9% of online transitions reach healthy subscribed edges within 5 seconds
- 99.9% of lease-expiry offline transitions publish within 10 seconds of deadline
- 99.99% of privacy invalidations reach healthy edges within 3 seconds
- Fewer than 0.01% of responses exceed their declared validity boundary

## Design Trade-offs

### Accuracy versus cost

More frequent heartbeats reduce stale online time but multiply writes, radio use, and reconnect load. Moderate leases plus transport signals and explicit freshness provide a better balance.

### Push versus pull

Push gives responsive interfaces but creates subscription state and fan-out risk. Pull is simpler but expensive for long contact lists. Use push for visible active interest and batch pull for initial snapshots.

### Online versus unknown

Collapsing uncertainty to offline produces a simple UI but can mislead during partitions. Exposing unknown is more honest for operational products, while consumer products may render it as hidden status.

### Per-viewer policy versus precomputed views

Computing every viewer-subject pair is prohibitively expensive. Broad visibility classes reduce cost, while final viewer checks preserve blocks and special relationships.

### Immediate offline versus flapping

Removing a user after one missed heartbeat is fast but unstable on mobile networks. Leases and hysteresis delay offline slightly to avoid noisy transitions.

### Fan-out on write versus fan-out on read

Write fan-out is efficient for ordinary users. It explodes for popular subjects. A hybrid selected by measured audience size protects the system without slowing the common case.

## Evolution path

1. Start with regional device leases, user aggregation, batch lookup, and basic privacy.
2. Add streaming subscriptions, edge multiplexing, idle state, and coarse last-active buckets.
3. Introduce multi-region replication, hot-subject topics, backpressure, and snapshot recovery.
4. Add high-priority privacy invalidation, relationship-aware views, reconciliation, and regional isolation.
5. Mature with adaptive lease policy, product-specific derived views, abuse detection, and formal privacy audits.

## Final Design Recap

The platform models presence as expiring evidence from device sessions rather than a durable boolean. Regional gateways create fenced session leases, accept coarse activity transitions, and write ordered changes. Stream processors aggregate all valid sessions into revisioned user state while applying visibility and availability policy. Regional caches serve point and batch reads, and a hierarchical fan-out tier streams only current state to interested edges.

Ordinary users use fan-out on write; hot subjects switch to shared regional topics. Coalescing and snapshot recovery keep slow clients from accumulating history that no longer matters. Multi-region union semantics allow several devices without global heartbeat consensus, while explicit validity boundaries prevent stale online claims from living forever. Privacy classes, block invalidations, invisible mode, and coarse last-active buckets keep operational connectivity from becoming a surveillance signal. The result is a fast, resilient presence system that communicates useful availability without pretending to know more than its evidence supports.
