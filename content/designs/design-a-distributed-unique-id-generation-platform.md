---
number: 95
title: Design a Distributed Unique ID Generation Platform
summary: Generate globally unique, roughly time-sortable identifiers without a database round trip using leased worker namespaces, clock safeguards, sequence control, privacy-safe public formats, and multi-region failure isolation.
category: Distributed systems
date: "December 12, 2026"
readTime: 16 min read
scale: 1T IDs/second · millions of generators · decades of collision-free operation
---

## Understanding the Problem

### What is a Distributed Unique ID Generation Platform?

Almost every distributed system needs identifiers for records, events, requests, files, jobs, and user-visible resources. A single database sequence is simple until writes span many shards and regions. Random UUIDs scale easily but may fragment indexes, consume more space, and reveal no useful ordering.

An ID platform must generate identifiers locally at very high throughput while guaranteeing that two healthy generators never issue the same value. It must also survive clock rollback, process restart, network partitions, worker reuse, and regional failover without quietly weakening uniqueness.

### Core Functional Requirements

- Generate globally unique identifiers without a remote call per ID
- Support roughly time-sortable identifiers for databases and event logs
- Offer opaque, non-enumerable public identifiers
- Encode type or namespace only when explicitly required
- Allocate and renew generator identities safely
- Detect clock rollback and sequence exhaustion
- Provide SDKs for multiple languages and runtime environments
- Decode operational metadata for authorized debugging
- Support migration from database sequences and legacy UUIDs
- Track format versions for long-term evolution

### Core Non-Functional Requirements

- Sustain one trillion generated IDs per second globally
- Local generation below one microsecond at p99 for in-process SDKs
- Zero collisions under the defined fault model
- No central service dependency on the hot generation path
- Continue safely during a control-plane outage while a lease remains valid
- Preserve uniqueness across regions, tenants, and restarts
- Avoid exposing sensitive infrastructure topology in public IDs


### Below the Line (Out of Scope)

This design focuses on the core requirements above. Adjacent product features are included only when they materially affect architecture, scale, reliability, privacy, or safety.

## The Set Up

### Planning the Approach

Start with the smallest end-to-end version of the distributed unique id generation platform. Define the core state and interface, make one request path correct and durable, then use the deep dives to remove bottlenecks, contain failures, and extend the design across regions.

## What an identifier should guarantee

The word “unique” hides several independent properties:

- **Uniqueness:** no two successful generations produce the same ID
- **Ordering:** later IDs usually compare after earlier IDs
- **Monotonicity:** one generator never moves backward
- **Opacity:** observers cannot infer volume, time, or topology
- **Unpredictability:** an attacker cannot guess another valid ID
- **Compactness:** the value fits efficiently in indexes and protocols

No single format maximizes every property. The platform offers separate internal sortable IDs and public opaque IDs instead of pretending one representation is ideal everywhere.

## Back-of-the-Envelope Estimation

Assume:

- 1 trillion IDs generated per second globally at peak
- 10 million active generator processes
- 100 regions and isolated edge environments
- 20-year minimum format lifetime
- Bursts of 10 million IDs per second from one high-throughput process
- 128-bit canonical representation
- One control-plane lease renewal every 10 minutes per generator

At one trillion IDs per second, raw generated identifiers represent about 16 TB per second, but the platform does not store them. The data belongs to calling applications. The control plane stores only generator allocations, lease epochs, format policy, and audit history.

The key scaling insight is to allocate disjoint generation spaces infrequently, then generate locally.

## Identifier formats

### Internal sortable ID

Use a 128-bit canonical value:

```text
+----------------+---------+------------+----------+----------+
| format version | time    | region     | worker   | sequence |
+----------------+---------+------------+----------+----------+
```

One example allocation is:

```text
4 bits   format version
52 bits  milliseconds since a custom epoch
12 bits  region namespace
24 bits  leased worker namespace
36 bits  per-millisecond sequence
```

The exact split depends on projected lifetime, region count, generator count, and maximum burst. The format is versioned so future systems can choose a new layout without reinterpreting old values.

This design is roughly time-sortable across generators. It is strictly monotonic only within one worker lease under the SDK's clock rules.

### Public opaque ID

Public resource IDs should not directly expose creation time, region, worker, or sequence. Options include:

- A cryptographically random 128-bit value
- A keyed permutation of an internal sortable ID
- A versioned type prefix plus random payload
- A mapping from public ID to internal ID when unlinkability is essential

A keyed permutation preserves one-to-one uniqueness without storage, but key rotation and compromise require careful versioning. Pure random IDs are simpler and sufficiently collision-resistant with at least 122 effective random bits.

## Collision analysis for random IDs

Random identifiers cannot provide mathematical impossibility, only negligible probability. With `n` values drawn uniformly from a space of size `N`, approximate collision probability is:

```text
p ≈ n² / (2N)
```

At extreme global volumes, select enough entropy for the full system lifetime, not one service's daily load. The platform rejects truncated formats whose birthday bound does not meet policy.

Randomness comes from the operating system's cryptographically secure generator. Application pseudo-random libraries and timestamp-seeded generators are forbidden.

## High-Level Design

```mermaid
flowchart LR
    O[Namespace owners] --> C[Global ID control plane]
    C --> R[Regional allocation services]
    R --> W[Worker lease store]
    R --> S[Generator SDKs]
    K[Format and key service] --> R
    S --> A[Applications]
    S --> M[Local safety state]
    R --> U[Audit and utilization pipeline]
```

The global control plane owns format definitions and assigns non-overlapping region namespaces. Regional allocators lease worker namespaces. SDKs generate IDs locally using time, worker identity, and sequence. The control plane is never consulted for each ID.


## Potential Deep Dives

With the core design established, the remaining sections test the decisions that usually matter most in a system-design interview: data distribution, consistency, scaling limits, failure recovery, security, and operational trade-offs.

## Worker namespace allocation

Each generator receives a worker namespace plus a lease epoch and validity interval:

```text
WorkerLease {
  format_version
  region_id
  worker_id
  lease_epoch
  owner_identity
  issued_at
  not_before
  expires_at
  max_clock_skew
}
```

The lease is signed by the regional allocator. The SDK persists it with its local high-water mark.

### Why a lease is not enough

If worker ID 42 is reused immediately after expiry, the old process might still be partitioned and generating IDs. Time usually separates the values, but a clock rollback can create overlap.

The allocator therefore uses a quarantine interval before reassigning a worker ID. The interval exceeds:

- Maximum lease duration
- Allowed offline generation window
- Maximum clock rollback tolerance
- Operational propagation delay

For stronger isolation, the lease epoch contributes to the generation namespace or worker IDs are allocated from a large enough space that reuse is practically unnecessary during the format lifetime.

## Generation algorithm

For a sortable ID, the SDK maintains:

```text
last_logical_millisecond
next_sequence
worker_lease
persisted_high_water_mark
```

Generation follows:

1. Read the local monotonic and wall clocks
2. Derive a safe logical millisecond
3. If time advanced, reset the sequence
4. If time is unchanged, increment the sequence
5. If sequence space is exhausted, wait for safe time advancement or fail explicitly
6. Encode version, logical time, region, worker, and sequence
7. Update the local high-water mark according to durability policy

```mermaid
flowchart TD
    G[Generate request] --> L{Lease valid?}
    L -- no --> X[Fail closed or use approved fallback]
    L -- yes --> C[Read safe clock]
    C --> B{Clock behind high-water mark?}
    B -- yes --> H[Use logical time or quarantine]
    B -- no --> T[Use wall time]
    H --> S{Sequence available?}
    T --> S
    S -- yes --> E[Encode ID]
    S -- no --> W[Wait, expand block, or fail]
```

The SDK never silently wraps a sequence counter. Wrap would create a collision within the same worker and millisecond.

## Clock handling

Wall clocks can jump backward because of synchronization, virtualization, manual changes, snapshot restore, or faulty hardware. Assuming time always increases is unsafe.

### Small rollback

For a rollback within a configured bound, the SDK continues using the previous logical millisecond and increments its sequence. This preserves monotonicity at the cost of temporarily reporting a timestamp slightly ahead of wall time.

### Large rollback

If the clock moves behind the persisted high-water mark beyond the allowed bound, the SDK stops sortable generation and enters quarantine. It can:

- Wait until wall time catches up
- Obtain a new non-overlapping worker namespace
- Switch to a policy-approved random format
- Fail the request if ordering is mandatory

It must not reset local state and continue with the same namespace.

### Monotonic versus wall time

Monotonic time measures elapsed duration but has no shared epoch. Wall time provides the encoded timestamp. The SDK combines them: wall time anchors the logical clock, while monotonic time detects suspicious jumps during a process lifetime.

### Restart safety

Before graceful shutdown, the generator persists its high-water mark. After restart, it compares wall time with that mark. For crash safety, it periodically reserves future logical ranges on durable local storage instead of syncing every ID.

In ephemeral environments without reliable disk, each process restart must receive a fresh worker namespace.

## Sequence allocation

A large per-millisecond sequence supports bursty generators but consumes ID bits. Most processes never need the maximum range.

Two strategies are useful:

- **Fixed local counter:** simple and fastest for normal generators
- **Range blocks:** a regional allocator grants a disjoint sequence or time block to specialized generators

Range blocks help accelerators and batch systems generate IDs in parallel across threads without one shared atomic counter. Unused values are harmless gaps.

The platform prioritizes uniqueness over density. IDs are not expected to be contiguous.

## Concurrency inside one process

The SDK uses an atomic packed state containing logical time and sequence. Threads update it with compare-and-swap, avoiding a global mutex on the common path.

If throughput exceeds one counter's capacity, the SDK assigns subranges to thread-local generators from a process-level block. Thread identity is not permanently encoded because threads are frequently reused.

Forking runtimes are dangerous: child processes can copy worker state and counters. SDK initialization registers fork handlers and invalidates generation in the child until it obtains a new process namespace.

## Regional control plane

Each region has a strongly consistent worker-lease store replicated across failure domains. The allocator authenticates workload identity, enforces namespace policy, and conditionally assigns an unused worker ID.

```mermaid
sequenceDiagram
    participant S as Generator SDK
    participant A as Regional allocator
    participant W as Lease store
    participant K as Signing service
    S->>A: Request lease with workload identity
    A->>W: Conditional worker allocation
    W-->>A: Worker ID and lease epoch
    A->>K: Sign lease
    A-->>S: Signed lease and format policy
```

Renewal normally preserves the worker ID and advances lease expiry. Ownership changes advance the lease epoch. Allocator responses are idempotent for a workload incarnation.

### Region namespace allocation

A low-volume global authority assigns disjoint region IDs and format versions. Region IDs describe allocation domains, not necessarily physical geography. Private clouds, disconnected factories, and edge fleets receive reserved ranges.

The global service is not required for ordinary regional leasing. A region can continue within its previously assigned namespace during a global outage.

## Disconnected and edge generation

Some environments remain offline for weeks. Short worker leases do not work there. The control plane can allocate a large, long-lived offline namespace to a managed device or site.

Offline allocation has stricter requirements:

- Hardware-backed device identity where available
- Persistent high-water storage
- No cloning of machine images after allocation
- Explicit namespace revocation and retirement
- Sufficient bits to avoid namespace reuse
- Usage reporting after reconnection

If durable state cannot be trusted, use random IDs rather than time-and-worker IDs.

## Privacy-safe public identifiers

Sortable IDs can leak creation time, regional placement, and business volume. They must not appear directly in URLs or APIs unless that disclosure is acceptable.

The public ID service supports type-prefixed opaque values:

```text
usr_7K4M8Q2Y...
ord_B9N3V6PX...
```

Prefixes improve operability and reduce accidental cross-type use. They are validated separately from the random or transformed payload and included in any integrity check.

The platform does not treat unguessability as authorization. Every resource lookup still performs access control.

### Keyed transformation

When an application needs reversible mapping without a database, it can transform the internal 128-bit ID with a versioned format-preserving permutation or authenticated encryption construction.

Keys are scoped by tenant or resource domain, stored in managed key infrastructure, and identified by a nonsecret version. Rotation creates new public IDs only when product semantics permit stable identifiers to change; otherwise old keys remain available for decoding under retention policy.

## API and SDK surface

```text
GenerateSortable(namespace) -> ID
GenerateOpaque(resource_type) -> PublicID
GenerateBatch(namespace, count) -> IDs
Parse(id) -> version and safe metadata
Compare(a, b) -> ordering within documented semantics
Validate(id, expected_type) -> result
```

Batch generation reduces function-call overhead but has strict size limits. SDKs expose metrics and health state so applications can distinguish capacity exhaustion, lease expiry, clock quarantine, and invalid configuration.

Parsing an ID is not proof it was legitimately issued. It verifies structure and optional integrity only.

## Database behavior

Roughly ordered IDs improve B-tree locality compared with fully random UUIDs, reducing page splits and cache churn. They are not perfectly ordered across regions because clock skew and concurrent generators remain.

Applications should not use ID ordering as a substitute for a committed timestamp or event sequence. Pagination uses a stable tuple such as `(created_at, id)`.

Binary 16-byte storage is preferred internally. Human-facing encodings use URL-safe base32 or base64 alphabets with canonical casing. The decoder rejects ambiguous, overlong, and noncanonical forms.

## Migration from database sequences

A safe migration proceeds in stages:

1. Add a new ID column and indexes without changing current keys
2. Generate new IDs alongside legacy sequence values
3. Backfill old records with deterministic or allocated IDs
4. Update references and APIs to accept both formats
5. Switch new writes to the distributed generator
6. Monitor collisions, parse errors, and index behavior
7. Retire legacy generation only after all writers migrate

Never pack a legacy numeric ID into an overlapping region or worker namespace without a format-version bit. Old and new domains must be provably disjoint.

## Format evolution

Identifier formats outlive services and teams. Every ID includes a version, and the registry records:

- Bit layout and custom epoch
- Encoding alphabet and canonical form
- Valid namespaces and resource types
- Ordering guarantees
- Decoder support window
- Security and privacy classification
- Retirement plan

Writers move to a new version only after readers and storage systems accept it. Decoders remain backward compatible for the data retention lifetime.

The platform avoids consuming all version values early. A reserved escape version can point to an extended future format.

## Security controls

- Authenticate generator workloads and bind leases to workload identity
- Sign worker leases and format policy
- Encrypt allocator traffic and durable local state
- Separate internal sortable and external opaque namespaces
- Rate-limit allocation, renewal, and batch requests
- Audit namespace creation, region assignment, and key operations
- Prevent tenant-controlled prefixes from colliding with reserved types
- Fuzz parsers across all supported languages
- Reject unsupported versions rather than guessing
- Keep transformation keys in managed key infrastructure

An attacker obtaining one internal ID may infer approximate time but cannot claim another resource. Authorization remains independent.

## Failure scenarios

### Regional allocator unavailable

Generators continue until their leases or allocated blocks expire. They retry renewal with jitter. New generators fail closed or use an explicitly approved random fallback.

### Lease store leader failure

A follower is elected. Conditional allocation prevents two leaders from committing the same worker namespace. Clients retry idempotently.

### Clock moves backward

The SDK advances logical time for a small rollback and quarantines for a large rollback. It never emits from an already-used time and sequence range.

### Sequence exhausted

The generator waits for safe logical time advancement, requests another block if the format supports it, or returns a capacity error. It never wraps.

### Process image cloned

Workload incarnation identity changes, and the copied lease is rejected. Environments that cannot guarantee this receive random generation or unique offline namespaces.

### Local state corrupted

The SDK discards the lease and obtains a new worker namespace. Reusing the old namespace without its high-water mark is prohibited.

### Region namespace collision

The global registry uses strongly consistent conditional assignment. Region bootstrap verifies signed namespace configuration before serving leases.

### Key compromise

Opaque transformation keys are disabled by version. New IDs use a fresh key. Impact analysis identifies exposed domains, and stable public identifiers are remapped only through a product-specific migration.

### Random generator failure

Startup and continuous health tests detect repeated or low-entropy output. The SDK fails rather than falling back to timestamps or ordinary pseudo-random functions.

## Observability

Track:

- IDs generated by format, namespace, region, and SDK version
- Lease allocation, renewal, expiry, and quarantine rates
- Worker namespace utilization and reuse age
- Clock rollback magnitude and logical-clock drift
- Sequence high-water utilization and exhaustion
- Generator latency and contention
- Randomness health failures
- Invalid, unknown-version, and noncanonical IDs
- Public transformation volume and key versions
- SDK adoption and deprecated-format usage

Metrics must not label every worker or tenant at full cardinality. Detailed diagnostics remain in sampled, access-controlled logs.

### SLOs

- 99.999% successful local generation while a valid lease and capacity remain
- 99.99% successful worker renewal
- Zero duplicate IDs in continuous collision monitoring
- 99.9% of lease requests complete within 100 milliseconds regionally
- 100% of large clock rollbacks enter quarantine before sortable generation resumes

## Collision monitoring

No monitor can observe every ID generated globally without recreating a central bottleneck. Use layered detection:

- Database unique constraints at storage boundaries
- Sampled IDs sent to a global duplicate detector
- Per-worker high-water telemetry
- Allocation audit checks for overlapping leases
- SDK self-tests for repeated sequence ranges
- Periodic proofs that region and worker assignments are disjoint

A collision is a severity-one incident. The response preserves both conflicting records, identifies format and generator provenance, fences the affected namespace, and avoids destructive automatic deduplication.

## Design Trade-offs

### Random versus structured IDs

Random IDs need no worker allocation and hide time, but they weaken index locality and provide probabilistic uniqueness. Structured IDs provide deterministic disjointness and rough ordering, but require clock and namespace controls.

### 64-bit versus 128-bit

64-bit values are compact but force tight compromises among lifetime, throughput, regions, and workers. At global scale, 128 bits provide safer evolution and privacy options for modest storage cost.

### Central allocation versus local generation

A central sequence gives simple ordering but becomes a latency and availability dependency. Leasing a disjoint namespace retains centralized safety decisions while keeping generation local.

### Strict global ordering versus availability

Strict total ordering requires coordination and limits throughput. Most applications need uniqueness and rough time locality, not a global sequence. Systems needing order should use a log offset or consensus sequence in their own scope.

### Persist every ID versus range reservation

Persisting every high-water update is safest but destroys local performance. Reserving ranges may create gaps after crashes, which is acceptable because IDs need not be contiguous.

### Embedded metadata versus privacy

Time and region bits aid debugging and indexing but leak operational information. Keep structured IDs internal and issue opaque public forms.

## Evolution path

1. Start with a versioned random 128-bit public ID SDK and canonical encodings.
2. Add sortable internal IDs with statically assigned region and worker namespaces.
3. Introduce regional worker leasing, clock quarantine, durable range reservation, and SDK telemetry.
4. Add disconnected-site namespaces, keyed public transformations, collision monitoring, and migration tools.
5. Mature with automated capacity forecasting, formal layout verification, multi-language conformance tests, and long-term format governance.

## Final Design Recap

The platform separates high-frequency generation from low-frequency coordination. A global registry assigns non-overlapping regional namespaces and publishes immutable format definitions. Regional control planes lease worker namespaces with signed epochs, while in-process SDKs combine version, safe logical time, region, worker, and sequence to produce roughly sortable 128-bit identifiers without a network call.

Clock rollback never resets generation state: small reversals advance logical time, and large reversals quarantine the worker or force a new namespace. Sequence counters never wrap, restarted ephemeral processes receive fresh identities, and disconnected sites use explicitly reserved spaces. Public APIs receive random or cryptographically transformed IDs so infrastructure and business volume remain hidden. Versioned layouts, canonical encodings, strict parsers, collision monitoring, and staged migration keep identifiers safe across decades. The result is a service whose control plane protects uniqueness while its data path is nothing more than fast, local arithmetic.
