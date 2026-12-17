---
number: 98
title: Design a Distributed Resource Lifecycle and Garbage Collection Platform
summary: Reclaim orphaned cloud resources safely using ownership graphs, leases, tombstones, distributed mark-and-sweep, quarantine windows, deletion proofs, and continuous reconciliation across eventually consistent systems.
category: Infrastructure
date: "December 15, 2026"
readTime: 16 min read
scale: 100T resources · 1T dependency edges · billions of lifecycle transitions/day
---

## Understanding the Problem

### What is a Distributed Resource Lifecycle and Garbage Collection Platform?

Large platforms continuously create temporary files, database snapshots, build artifacts, volumes, containers, indexes, reservations, and derived datasets. Their owners can disappear through crashes, failed workflows, account deletion, deployment rollback, or missed events. Without cleanup, orphaned resources waste money, exhaust capacity, and retain data longer than intended.

Deleting an object simply because it appears unused is dangerous. Ownership metadata can lag, a slow workflow may still need it, a backup may be the last recovery point, or another region may hold a reference that has not arrived yet. Safe reclamation therefore requires evidence, grace periods, fencing, and verification.

### Core Functional Requirements

- Register resources, owners, dependencies, and retention policy
- Track creation, active use, release, quarantine, deletion, and restore states
- Discover orphan candidates from inventory and dependency graphs
- Support lease-based temporary ownership
- Run distributed mark-and-sweep over very large graphs
- Apply resource-specific deletion workflows
- Respect retention, legal holds, backup policy, and regional residency
- Quarantine candidates before irreversible action
- Cancel deletion when a valid new reference appears
- Verify physical cleanup and produce evidence
- Reconcile lifecycle metadata with underlying resource systems
- Expose cost, capacity, and retained-data impact

### Core Non-Functional Requirements

- Never delete a resource with a valid protected reference
- Tolerate duplicate, delayed, and out-of-order events
- Scale to 100 trillion resources and one trillion edges
- Continue regional cleanup during control-plane degradation
- Bound metadata staleness before destructive action
- Make every deletion explainable and auditable
- Limit the blast radius of policy or scanner errors


### Below the Line (Out of Scope)

This design focuses on the core requirements above. Adjacent product features are included only when they materially affect architecture, scale, reliability, privacy, or safety.

## The Set Up

### Planning the Approach

Start with the smallest end-to-end version of the distributed resource lifecycle and garbage collection platform. Define the core state and interface, make one request path correct and durable, then use the deep dives to remove bottlenecks, contain failures, and extend the design across regions.

## Scope

The platform coordinates lifecycle and reclamation across heterogeneous systems. It does not implement the physical delete operation for every database, object store, or cloud provider. Resource adapters own those mechanics and report evidence back.

The design handles platform-managed resources. It does not infer ownership of arbitrary customer data without an explicit catalog and policy contract.

## Resource model

```text
Resource {
  resource_id
  tenant_id
  resource_type
  region
  provider_locator
  lifecycle_state
  created_at
  last_observed_at
  retention_class
  owner_set
  lease_epoch
  lease_expires_at
  policy_version
  revision
}
```

Dependencies form directed edges:

```text
Reference {
  source_resource_id
  target_resource_id
  reference_type
  strength
  created_revision
  expires_at
  provenance
}
```

A strong reference protects the target from deletion. A weak reference describes lineage or cache utility but does not by itself keep the target alive. Policy defines reference strength by resource type and purpose.

## Lifecycle states

```mermaid
stateDiagram-v2
    [*] --> Provisioning
    Provisioning --> Active: creation confirmed
    Provisioning --> Candidate: workflow abandoned
    Active --> Candidate: no valid owner or lease
    Candidate --> Quarantined: evidence threshold met
    Quarantined --> Active: reference or hold appears
    Quarantined --> Deleting: grace period and checks pass
    Deleting --> Deleted: adapter verifies absence
    Deleting --> Quarantined: transient or safety failure
    Deleted --> [*]
```

State changes are versioned and conditional. A delayed cleanup command cannot delete a resource that has since returned to active use.

## Back-of-the-Envelope Estimation

Assume:

- 100 trillion known resources
- 1 trillion active dependency edges
- 10 billion lifecycle events per day
- 1 billion new resources per hour during peak batch workloads
- 100 regions
- 500 bytes of compact resource metadata
- 100 bytes per edge before replication

Resource and edge metadata require hundreds of terabytes before indexes and history. A full global scan is too expensive to run frequently. The system relies on incremental events, partitioned inventories, generational scans, and sampled verification.

## High-Level Design

```mermaid
flowchart LR
    S[Resource systems] --> I[Inventory and event ingestion]
    I --> C[Lifecycle catalog]
    C --> G[Ownership and dependency graph]
    G --> M[Mark coordinators]
    M --> Q[Candidate and quarantine service]
    P[Retention and safety policy] --> Q
    Q --> W[Deletion workflow engine]
    W --> A[Resource adapters]
    A --> S
    A --> E[Evidence and audit store]
    R[Reconciliation scanners] --> C
```

Incremental ingestion keeps the catalog current. Periodic graph analysis finds unreachable resources. Candidates enter quarantine, then durable workflows execute resource-specific deletion only after final safety checks.


## Potential Deep Dives

With the core design established, the remaining sections test the decisions that usually matter most in a system-design interview: data distribution, consistency, scaling limits, failure recovery, security, and operational trade-offs.

## Sources of lifecycle truth

No single source is complete. The platform combines:

- Resource-provider inventory
- Workflow and scheduler ownership
- Application dependency declarations
- Storage metadata and object manifests
- Billing and allocation records
- Tenant and project lifecycle
- Retention and legal-hold policy
- Active leases and heartbeats
- Backup and disaster-recovery catalogs

Every fact carries provenance, observed time, and revision. The platform does not collapse contradictory evidence silently.

## Resource registration

Creation follows a register-before-use pattern when possible:

```mermaid
sequenceDiagram
    participant C as Creator
    participant L as Lifecycle catalog
    participant R as Resource provider
    C->>L: Reserve resource identity and ownership
    L-->>C: Creation token and revision
    C->>R: Create with lifecycle labels
    R-->>C: Provider locator
    C->>L: Confirm active resource
```

The creation token binds tenant, type, owner, region, and expiry. If confirmation never arrives, the reservation and any discovered provider object become cleanup candidates after a provisioning grace period.

Legacy systems may register after creation. Reconciliation then discovers unlabeled resources and places them in a longer, conservative quarantine.

## Ownership and leases

Durable resources have explicit owner sets such as a project, dataset, deployment, or customer account. Temporary resources use leases renewed by the owning workflow.

Lease expiry means the owner has stopped proving liveness; it is evidence of abandonment, not immediate permission to delete. The resource still passes retention, reference, and quarantine checks.

Each ownership lease carries an epoch. Transfer or reacquisition increments the epoch so delayed renewals and deletion commands from an earlier owner are fenced.

### Shared ownership

A resource can have several independent owners. It becomes unowned only after every protecting owner has released or expired. Reference counts alone are insufficient because duplicate and missed events can corrupt counts; the graph remains the repair source.

## Incremental candidate discovery

Most candidates arise from lifecycle events:

- Owner deleted or detached
- Lease expired
- Workflow reached a terminal state
- Parent resource deleted
- Retention deadline reached
- Reference removed
- Resource discovered without catalog metadata

An event triggers evaluation of the affected resource and nearby graph, not a global scan. The evaluator records why the resource became a candidate and the evidence revisions used.

## Distributed mark-and-sweep

Periodic mark-and-sweep repairs missed events and finds unreachable graph components.

### Roots

Roots are resources that policy says must remain reachable:

- Active tenant and project anchors
- Live deployments and workflows
- Current database manifests
- Protected backups and recovery points
- Legal-hold objects
- Explicitly pinned resources
- Active leases with valid epochs

### Mark phase

```mermaid
flowchart TD
    R[Root snapshot] --> F[Partitioned frontier]
    F --> W1[Graph worker]
    F --> W2[Graph worker]
    W1 --> B[Visited bitmap and epoch]
    W2 --> B
    W1 --> F
    W2 --> F
    B --> D{Frontier drained?}
    D -- no --> F
    D -- yes --> S[Sweep comparison]
```

Workers traverse protecting edges from a consistent-enough graph snapshot and mark reachable resource IDs with a collection epoch. The visited set is partitioned and compacted using bitmaps or sorted ID ranges when the namespace permits.

### Sweep phase

Resources not marked are not deleted immediately. They become candidates only if:

- They existed before the mark snapshot boundary
- Their catalog revision has not advanced unexpectedly
- No newer protecting reference exists
- Their resource type participates in this collection policy
- The scanner's input partitions are complete

This converts uncertain graph results into reviewable lifecycle transitions.

## Snapshot boundaries

A perfectly consistent global graph snapshot is impractical. The collector uses a bounded snapshot protocol:

1. Record per-partition high-water revisions
2. Complete ingestion through those revisions
3. Define roots at the same logical boundary
4. Traverse edges visible at or before the boundary
5. Treat newer resources and references as protected for this cycle

Favoring false retention over false deletion is intentional. A later cycle can reclaim an object that was conservatively preserved.

## Generational collection

Most new temporary resources either die quickly or become long-lived. The platform groups resources by age and stability:

- Young generation scanned frequently
- Mature generation scanned less often
- Pinned and archival generation scanned mainly for policy verification

Promotion occurs after surviving several cycles or receiving a durable owner. This reduces repeated graph work while preserving fast cleanup of abandoned temporary resources.

## Candidate scoring

Candidate evaluation combines independent evidence:

```text
owner absent
lease expired
no protecting references
provider reports no recent use
resource older than grace period
retention allows deletion
no hold or pin
```

Safety-critical types require all mandatory signals. A score never overrides a legal hold or protected reference; it only controls automation versus manual review.

## Quarantine

Quarantine creates time for delayed references and operator correction. A quarantined resource is often made unavailable for new attachment while remaining recoverable.

```text
QuarantineRecord {
  resource_id
  candidate_revision
  reason_set
  policy_version
  started_at
  delete_after
  restore_deadline
  safety_snapshot
}
```

Duration depends on resource risk. A cache segment may wait minutes; a customer backup may wait weeks and require approval.

### Reanimation

If a valid owner, lease, hold, or strong reference appears, the system cancels quarantine through a conditional revision change. Any queued deletion command carrying the old candidate revision becomes invalid.

## Deletion workflow

Deletion is a durable, resource-specific saga:

```mermaid
sequenceDiagram
    participant W as Workflow engine
    participant C as Lifecycle catalog
    participant P as Policy service
    participant A as Resource adapter
    participant V as Verifier
    W->>C: Read candidate revision and current graph state
    W->>P: Final retention and hold decision
    P-->>W: Authorized policy version
    W->>C: Transition to DELETING conditionally
    W->>A: Delete with resource ID, epoch, and idempotency key
    A-->>W: Provider operation evidence
    W->>V: Verify absence or terminal deletion state
    V-->>W: Verification result
    W->>C: Mark DELETED and attach evidence
```

The adapter validates type, tenant, provider locator, and deletion epoch. A human-readable name alone is never sufficient authority for deletion.

### Idempotency

Repeated delete requests return the same provider operation or terminal outcome. A “not found” response is accepted only after identity and scope checks show that it refers to the intended resource.

## Resource-specific adapters

Different resources require different mechanics:

- Object stores delete manifests, versions, replicas, and multipart uploads
- Databases drain connections, snapshot if required, then drop storage
- Volumes detach safely before deletion
- Search indexes remove aliases before segments
- Compute jobs cancel work before releasing reservations
- Encryption domains may destroy keys only after all protected objects qualify
- External vendors require tracked asynchronous deletion requests

Adapters publish capability metadata: reversible quarantine, deletion latency, verification method, backup behavior, and maximum retry window.

## Tombstones

A deletion tombstone prevents delayed creation events, retries, or restored backups from recreating an object after cleanup.

Tombstones contain minimal identity, deletion epoch, reason class, and expiry. They exclude sensitive payload. Their lifetime covers maximum event delay, retry policy, and backup restore window.

On restore, systems replay tombstones before making recovered resources visible.

## Retention and legal holds

Retention policy can impose both minimum and maximum lifetime. Garbage collection must not delete before a minimum retention deadline, and it should flag resources retained beyond a maximum deadline.

Legal holds override routine deletion. Holds are independently versioned, scoped, and audited. If hold state is unavailable or ambiguous, protected resource classes fail closed.

The lifecycle platform integrates with the deletion orchestration system but remains responsible for resource reachability and safe provider cleanup.

## Multi-region design

Resource metadata is authoritative in its residency region. A global directory maps resource IDs to home regions and stores only non-sensitive routing metadata.

Each region runs ingestion, graph partitions, candidate evaluation, and deletion adapters locally. Cross-region references are replicated as protected boundary edges.

### Partition behavior

If cross-region replication is stale, resources with possible external references are not swept. Regions can continue deleting purely local resources whose boundary-edge watermark is current.

Availability never justifies ignoring an unknown remote reference for an irreversible action.

### Regional failover

A secondary may take ownership only with a higher fencing epoch. Old workflows cannot continue deleting when the original region returns. Provider adapters check the current regional ownership epoch before destructive calls.

## Sharding

The catalog is sharded by resource ID. Graph edges are stored by source for traversal and by target for reverse ownership checks. Hot parents with millions of children use partitioned adjacency blocks.

Mark frontiers are partitioned consistently with graph ownership. Work stealing balances skew while keeping visited-state updates local.

Candidate and deletion queues are separated by resource type and risk class so a flood of cheap cache cleanup cannot delay sensitive backup verification.

## Safety controls

- Maximum deletions per tenant, region, type, and time window
- Percentage-of-inventory circuit breakers
- Canary deletion before large policy rollouts
- Independent policy and inventory freshness checks
- Multi-party approval for high-risk classes
- Dry-run and shadow modes
- Restore drills for reversible quarantine
- Automatic stop on unexpected not-found or permission rates
- Immutable deletion evidence
- Separation of scanner, policy, and executor identities

No component can both redefine roots and immediately execute unrestricted deletion.

## Failure scenarios

### Missed reference event

Periodic graph scans and reverse-edge reconciliation repair the catalog. Quarantine delays deletion long enough for ordinary event lag.

### Duplicate release

Conditional ownership revisions make the duplicate a no-op. Reference removal is keyed by edge identity, not a blind decrement.

### Collector crashes mid-mark

The epoch remains incomplete and no sweep is authorized. Workers resume from checkpointed frontier partitions or abandon the epoch.

### Incomplete graph partition

Partition completeness is part of the scan manifest. Missing input prevents sweep for affected resource ranges.

### Adapter times out after deletion

The workflow queries provider operation status and verifies absence before retrying. It does not assume timeout means failure.

### Policy misconfiguration

Simulation, change limits, canaries, quarantine, and deletion-rate circuit breakers stop broad damage. The previous policy remains available for rollback.

### Provider inventory outage

Candidates requiring fresh provider evidence remain quarantined. Existing confirmed deletions can continue verification later.

### Workflow engine replay

Every transition and adapter call is idempotent and fenced by resource revision and deletion epoch.

### Backup restore resurrects data

Tombstones and deletion receipts replay before restored resources become active. Reconciliation re-enqueues anything that reappears.

## Reconciliation

Continuous reconcilers compare:

- Provider inventory against lifecycle catalog
- Owner systems against catalog owner sets
- Forward edges against reverse edges
- Active leases against workflow state
- Quarantine records against current references
- Deletion receipts against physical provider state
- Tombstones against restored or recreated resources
- Billing inventory against known active resources

Repairs write normal versioned events with provenance. They never bypass quarantine to make counters agree.

## Observability

Track:

- Resources by type, lifecycle state, age, and region
- Orphan candidates and reason distribution
- Mark duration, frontier size, and graph coverage
- Quarantine entries, cancellations, and age
- Deletion attempts, success, retry, and verification latency
- Bytes, cost, and capacity reclaimed
- Inventory and graph staleness
- Reconciliation drift by source
- Circuit-breaker activation
- Tombstone prevention and restored-resource suppression

Metrics avoid resource IDs at full cardinality. Detailed evidence is available through an authenticated investigation interface.

### SLOs

- 99.99% of eligible temporary resources enter evaluation within one hour
- 99.9% of completed deletions have independently verified evidence
- Zero deletions with a known valid protected reference
- 99.9% of expired leases are evaluated within 15 minutes
- 99% of material inventory drift is repaired within 24 hours
- 100% of high-risk deletion batches pass canary and rate controls

## Cost and capacity optimization

Cleanup priority considers recoverable cost and capacity pressure, but safety requirements do not change. A large unattached volume may be evaluated before a tiny cache entry, yet both require valid evidence.

Forecasting identifies resource types whose orphan rate is rising. The best cleanup is prevention: owners receive reports about workflows that repeatedly leak resources, and creation APIs can require lifecycle registration before allocation.

## Design Trade-offs

### Reference counting versus tracing

Reference counting provides fast local updates but fails with missed events and cycles. Mark-and-sweep finds unreachable cycles and repairs drift but is expensive. Use incremental ownership updates plus periodic tracing.

### Fast reclamation versus safety

Short grace periods recover capacity quickly but amplify metadata lag and workflow pauses into deletion risk. Quarantine duration should match resource value, event delay, and restore capability.

### Global snapshot versus regional progress

A global consistent snapshot simplifies reasoning but couples every region. Regional scans with protected boundary watermarks allow safe partial progress.

### Automatic versus manual deletion

Automation is necessary at scale. Manual review remains appropriate for rare, high-value, ambiguous classes. Policy chooses based on evidence quality and reversibility.

### Tombstone lifetime versus metadata cost

Long tombstones prevent late resurrection but retain identity metadata. Size lifetime from actual event and backup horizons, then minimize retained fields.

### Exact graph versus conservative graph

An exact global graph is expensive and still becomes stale. Conservative edges may retain extra objects, but deletion proceeds only when absence of protection is sufficiently proven.

## Evolution path

1. Start with inventory reconciliation, explicit ownership labels, and lease expiry reports.
2. Add candidate state, quarantine, idempotent adapters, and deletion-rate safeguards.
3. Introduce dependency graphs, incremental evaluation, tombstones, and durable verification workflows.
4. Add distributed mark-and-sweep, generations, regional boundary watermarks, and legal-hold integration.
5. Mature with leak prevention at creation, cost-aware prioritization, automated policy simulation, and continuous recovery drills.

## Final Design Recap

The platform models resource cleanup as a guarded lifecycle rather than a background delete script. Creation registers identity and ownership, temporary owners renew fenced leases, and ingestion builds a provenance-aware dependency graph. Incremental evaluators catch common lifecycle events, while partitioned mark-and-sweep cycles repair missed updates and discover unreachable resource groups.

Unreachable does not mean immediately deletable. Candidates pass retention, hold, snapshot-freshness, and boundary-reference checks before entering a reversible quarantine. Durable workflows revalidate the current revision, call resource-specific idempotent adapters, independently verify physical absence, and record minimal deletion evidence. Tombstones prevent delayed events and restored backups from resurrecting reclaimed resources. Regional ownership and circuit breakers keep failures bounded. The result recovers cost and capacity continuously while making irreversible deletion the final conclusion of accumulated evidence, not a guess based on one stale signal.
