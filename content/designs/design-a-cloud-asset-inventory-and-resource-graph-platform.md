---
number: 82
title: Design a Cloud Asset Inventory and Resource Graph Platform
summary: Continuously discover multi-cloud resources, normalize their state, reconstruct relationships and ownership, preserve temporal history, and provide trustworthy search, policy, and change analysis at enterprise scale.
category: Platform engineering
date: "November 29, 2026"
readTime: 16 min read
scale: 10B resources · 100M changes/second · millions of cloud accounts
---

## Understanding the Problem

### What is a Cloud Asset Inventory and Resource Graph Platform?

A cloud asset inventory platform answers deceptively simple questions: What resources exist? Who owns them? How are they connected? Which are public, unencrypted, unused, vulnerable, or changing unexpectedly? What did the environment look like before an incident?

Cloud providers expose thousands of resource types through APIs, event streams, audit logs, configuration exports, and region-specific services. Updates can arrive late, out of order, or not at all. Deletion is especially difficult: an absent resource may have been removed, hidden by permissions, moved, or missed during collection.

The system must build a trustworthy, queryable view without claiming stronger freshness or completeness than the evidence supports.

### Core Functional Requirements

- Connect cloud organizations, accounts, subscriptions, projects, and clusters
- Discover resources through full scans and incremental change feeds
- Preserve raw provider payloads and normalize common resource attributes
- Track resource versions, lifecycle, tags, ownership, and source freshness
- Derive relationships between identity, network, compute, storage, and data resources
- Search by attributes, text, topology, ownership, and time
- Evaluate security, compliance, cost, and operational policies
- Produce diffs, timelines, exposure paths, and blast-radius views
- Notify downstream systems of resource and finding changes
- Support tenant extensions and private on-premises sources

### Core Non-Functional Requirements

- Inventory ten billion active resources and one hundred million changes per second
- Surface stream-backed changes within one minute at p99
- Complete periodic reconciliation within each source's declared freshness objective
- Continue serving the last verified state during provider or regional outages
- Isolate every tenant's credentials, payloads, graph, indexes, and exports
- Make every normalized field and relationship traceable to evidence
- Bound API pressure and respect provider quotas
- Support region-specific storage, processing, and retention policy


### Below the Line (Out of Scope)

This design focuses on the core requirements above. Adjacent product features are included only when they materially affect architecture, scale, reliability, privacy, or safety.

## The Set Up

### Planning the Approach

Start with the smallest end-to-end version of the cloud asset inventory and resource graph platform. Define the core state and interface, make one request path correct and durable, then use the deep dives to remove bottlenecks, contain failures, and extend the design across regions.

## Back-of-the-Envelope Estimation

Assume millions of connected accounts, ten billion current resources, hundreds of versions per long-lived resource, and a large relationship graph.

| Resource | Estimate |
| --- | ---: |
| Active resources | 10B |
| Peak raw events | 100M/second |
| Stored resource versions | Trillions over retention |
| Graph relationships | 100B+ current edges |
| Full-scan API calls | Billions/day |
| Search and graph queries | Millions/second |
| Policy evaluations | Billions/minute during large scans |

Raw payloads and temporal history dominate storage. Current-state search and graph indexes remain separate, compact projections that can be rebuilt from durable evidence.

## Source-of-truth model

The platform is not the authoritative owner of cloud resources. It stores observations from sources with different trust and freshness.

| Evidence source | Strength | Limitation |
| --- | --- | --- |
| Provider read API | Detailed current observation | Expensive, rate-limited, may be permission-filtered |
| Change event | Low-latency transition signal | Can be duplicated, reordered, or missed |
| Audit log | Actor and request context | Request success may not equal final resource state |
| Configuration export | Broad snapshot | Delayed and provider-specific |
| Agent observation | Runtime detail | Partial deployment and potentially compromised host |

Current state is a derived best-known view. Every record carries observation time, effective time when known, source, collector identity, permissions, and freshness.

## Defining the Core Entities

```text
ResourceObservation {
  tenantId, provider, scopeId, providerResourceId,
  resourceType, payload, observedAt, effectiveAt,
  collectorId, permissionFingerprint, sourceCursor
}

ResourceVersion {
  resourceId, versionId, canonicalType,
  normalizedFields, rawObservationRef,
  validFrom, validTo, confidence, state
}

Relationship {
  edgeId, fromResourceId, toResourceId,
  type, evidenceRefs, validFrom, validTo
}

Finding {
  findingId, subjectRef, policyVersion,
  evidenceSetDigest, status, severity, firstSeenAt
}
```

Provider identity is namespaced by tenant and provider scope. Never assume two textual IDs from different accounts or services refer to the same resource.

## High-Level Design

```mermaid
flowchart TB
  Providers[Cloud APIs, Events, Audit Logs, Agents] --> Connectors[Regional Connector Fleet]
  Connectors --> Raw[(Immutable Observation Log)]
  Raw --> Normalize[Schema Normalization]
  Normalize --> Resolve[Identity and Version Resolver]
  Resolve --> History[(Temporal Resource Store)]
  Resolve --> Changes[(Canonical Change Stream)]
  Changes --> Search[Search Index Projector]
  Changes --> Graph[Relationship Graph Projector]
  Changes --> Policy[Policy Evaluation]
  Search --> Query[Inventory Query API]
  Graph --> Query
  History --> Query
  Policy --> Findings[(Finding Store)]
  Findings --> Query
  Findings --> Notify[Notifications and Integrations]
  Control[Connector and Schema Control Plane] --> Connectors
```

The ingestion path preserves raw evidence before normalization. Search, graph, policy, and current-state views are independent projections and can recover from the observation log.


## Potential Deep Dives

With the core design established, the remaining sections test the decisions that usually matter most in a system-design interview: data distribution, consistency, scaling limits, failure recovery, security, and operational trade-offs.

## Account onboarding

A tenant connects an organization or account using a narrowly scoped cross-account role, workload identity, or agent credential. The onboarding workflow verifies identity, enumerates visible scopes, tests required capabilities, and records a permission fingerprint.

```mermaid
sequenceDiagram
  participant T as Tenant Administrator
  participant C as Connector Control Plane
  participant I as Cloud Identity Provider
  participant P as Provider APIs
  T->>C: Register organization or account
  C->>I: Exchange external identity for short-lived role
  I-->>C: Scoped temporary credential
  C->>P: Verify account and list visible scopes
  P-->>C: Identity, regions, services, and permissions
  C-->>T: Coverage report and missing permissions
  C->>C: Schedule initial reconciliation
```

Long-lived cloud keys should not be stored. Connector workers obtain short-lived credentials bound to tenant, source, region, and task.

Permission loss is a first-class signal. A scan that suddenly sees fewer resources after permissions changed must not interpret the difference as deletion.

## Connector framework

Each connector implements a common contract:

- Discover scopes, regions, and supported resource types
- Run paginated full listings with durable checkpoints
- Fetch individual resources and dependent details
- Consume events or configuration changes
- Normalize provider errors and rate-limit hints
- Report coverage, cursor, permission, and freshness state
- Produce immutable observations

Connectors run as isolated workers with bounded credentials. Provider-specific code cannot read another tenant's queue or write directly to query indexes.

The scheduler groups work by tenant, account, region, service, and operation. Weighted fairness prevents one large organization from exhausting shared provider quota or platform capacity.

## Initial discovery

The first scan establishes a baseline without overwhelming provider APIs.

```mermaid
flowchart TD
  Account[Connected Account] --> Scope[Discover Regions and Services]
  Scope --> Plan[Build Quota-Aware Scan Plan]
  Plan --> List[Paginated Resource Listings]
  List --> Detail[Fetch Required Details]
  Detail --> Observe[Emit Observations]
  Observe --> Checkpoint[Persist Progress and Coverage]
  Checkpoint --> Reconcile[Complete Baseline Reconciliation]
```

Checkpoints include page cursor, API version, credential scope, scan epoch, and task lease. A retry resumes safely and deduplicates observations by source identity and version fingerprint.

Large accounts begin producing queryable partial inventory before the scan finishes, but the API marks scope coverage as incomplete.

## Event ingestion

Provider event streams and audit logs supply low-latency changes. Events enter a durable regional log keyed by tenant and provider scope.

```mermaid
flowchart LR
  Event[Provider Event] --> Verify[Verify Source and Tenant Mapping]
  Verify --> Deduplicate[Deduplicate by Provider Event ID]
  Deduplicate --> Classify[Create, Update, Delete, or Unknown]
  Classify --> Fetch{Authoritative Fetch Needed?}
  Fetch -->|Yes| Queue[Targeted Refresh Queue]
  Fetch -->|No| Observe[Direct Observation]
  Queue --> API[Provider Read API]
  API --> Observe
```

An audit event saying an update request succeeded may omit the final resource shape. The connector schedules a targeted read after a short stabilization delay.

At-least-once delivery is expected. Deduplication reduces cost, while version resolution makes repeated observations harmless.

## Reconciliation

Events alone cannot prove completeness. Periodic scans compare the observed provider set with the inventory baseline.

Each reconciliation has an epoch and coverage manifest listing scopes, resource types, pages, permissions, errors, and start and finish times. A resource becomes a deletion candidate only when:

1. It is absent from a successfully completed authoritative scan.
2. The scan had equal or stronger visibility than the observation that created it.
3. Provider-specific grace and eventual-consistency windows have elapsed.
4. No newer observation contradicts deletion.

```mermaid
stateDiagram-v2
  [*] --> Active
  Active --> MissingCandidate: Absent from complete scan
  MissingCandidate --> Active: New observation arrives
  MissingCandidate --> Deleted: Grace and evidence requirements met
  Active --> Deleted: Authoritative delete event plus confirmation
  Deleted --> Active: Resource restored or ID reused with new generation
```

This tombstone workflow prevents permission failures and partial scans from erasing inventory.

## Raw observation log

The immutable observation log stores provider payloads, metadata, connector version, schema mapping version, and integrity digest. Sensitive fields use tenant- and region-scoped encryption.

Partition by tenant, provider, account, and event time. Maintain a separate lookup from provider identity to recent observation offsets for replay and incident investigation.

Retention varies by source and jurisdiction. When raw payloads expire, retain only permitted normalized history and evidence digests. Deletion workflows propagate through raw storage, derived indexes, exports, and caches.

## Normalization

Providers describe similar resources differently. A canonical envelope exposes common fields while retaining provider-specific extensions.

```text
CanonicalResource {
  id, type, providerType, name,
  account, region, zone,
  lifecycleState, createdAt,
  tags, labels, owners,
  network, encryption, exposure,
  providerFields
}
```

Normalization is versioned and deterministic. It must not hide uncertainty: `encryption.known = false` differs from `encryption.enabled = false`.

Schema mappings roll out through replay against representative payloads. A new mapping can rebuild normalized projections from raw observations without rescanning every provider.

## Resource identity and versioning

The stable resource key combines tenant, provider, authoritative scope, resource type, and provider resource identity. Some providers reuse names or IDs after deletion, so the platform adds an incarnation or generation boundary when evidence indicates a new resource.

Compute a canonical fingerprint after removing known volatile fields such as request IDs and observation timestamps. Identical observations refresh freshness without creating full versions.

Resource versions use valid-time and system-time semantics:

- Valid time: when the state applied in the cloud, if known
- System time: when the inventory learned and stored it

This bitemporal model supports questions such as “What did we believe during the incident?” and “What do we now believe was actually true then?”

## Relationship extraction

Edges come from explicit references, policy bindings, network configuration, runtime observations, naming conventions, and derived analysis.

Examples include:

- Instance attached to network interface
- Network interface belongs to subnet
- Subnet routes through gateway
- Role can access bucket
- Function invokes queue
- Database encrypted by key
- Public endpoint fronts load balancer
- Artifact deployed to workload
- Resource owned by team

```mermaid
flowchart TD
  Version[Normalized Resource Version] --> Explicit[Explicit Reference Extractors]
  Version --> Derived[Provider-Specific Derivation]
  Identity[Identity and Policy Data] --> Access[Access Relationship Analyzer]
  Network[Network Configuration] --> Reach[Reachability Analyzer]
  Explicit --> Edges[Versioned Evidence-Backed Edges]
  Derived --> Edges
  Access --> Edges
  Reach --> Edges
```

Every edge records evidence, extractor version, confidence, and validity. Derived reachability is not represented as a direct physical attachment.

## Resource graph storage

The graph serves neighborhood, path, ownership, and blast-radius queries. Partition primarily by tenant, then by provider scope or stable resource hash. Replicate cross-partition boundary edges in adjacency summaries.

Common traversals receive bounded depth and edge-type allowlists. Unbounded arbitrary graph queries can consume enormous resources and are routed to asynchronous jobs.

The graph index is a projection. Edge events are idempotent, versioned, and replayable. Periodic consistency jobs compare graph degree and edge counts with canonical resource references.

## Search and query

The search index contains typed fields, provider extensions, tags, normalized names, owners, findings, freshness, and selected relationship summaries.

```mermaid
flowchart LR
  Request[Inventory Query] --> Parse[Typed Query Parser]
  Parse --> Auth[Scope and Field Authorization]
  Auth --> Search[Search Index]
  Search --> Graph[Optional Graph Expansion]
  Graph --> Hydrate[Hydrate Current or Historical Versions]
  Hydrate --> Redact[Field-Level Redaction]
  Redact --> Results[Results and Coverage Metadata]
```

Queries can combine filters such as:

```text
type = database
AND exposure = public
AND encryption.enabled = false
AND owner.team IS NULL
AND last_observed < now() - 15m
```

Every result includes state freshness and source coverage. An empty result under incomplete coverage is not presented as proof that no resource exists.

## Temporal queries and diffs

The temporal store supports:

- Resource state at a point in time
- Changes between two times
- First and last observation
- Tag, owner, exposure, or policy history
- Resources created and deleted during an incident
- Late evidence that revised an earlier view

Snapshots are reconstructed from version intervals and tombstones, not by storing a full copy of every tenant inventory at every minute.

Large historical queries run asynchronously against columnar history storage. Recent resource timelines stay indexed for interactive incident work.

## Ownership resolution

Ownership may come from provider tags, infrastructure-as-code repositories, organizational directories, deployment systems, billing hierarchy, runtime metadata, or manual assignments.

The resolver preserves all claims and applies a versioned precedence policy. It returns owner, confidence, source, and expiry rather than silently selecting a permanent team.

```mermaid
flowchart LR
  Tags[Resource Tags] --> Resolve[Ownership Resolver]
  IaC[Infrastructure Repository] --> Resolve
  Org[Organization Directory] --> Resolve
  Deploy[Deployment Metadata] --> Resolve
  Manual[Time-Bounded Override] --> Resolve
  Resolve --> Owner[Effective Owner plus Provenance]
```

Manual overrides expire. Team reorganizations publish mappings that trigger reevaluation without rewriting historical ownership.

## Policy evaluation

Policies evaluate resource versions, relationships, ownership, and freshness. Examples include public storage, overly broad access, unencrypted databases, unused resources, missing backups, or forbidden regional placement.

```mermaid
flowchart TD
  Change[Canonical Resource or Edge Change] --> Impact[Find Impacted Policies and Subjects]
  Impact --> Context[Load Required Graph and Ownership Context]
  Context --> Evaluate[Evaluate Versioned Policy]
  Evaluate --> Finding{Finding State}
  Finding -->|New| Open[Open Finding]
  Finding -->|Still true| Refresh[Refresh Evidence and Last Seen]
  Finding -->|Resolved| Close[Close with Resolution Evidence]
```

Incremental evaluation limits work to affected policies and graph neighborhoods. Periodic full sweeps detect missed triggers and policy-engine defects.

A finding stores the exact resource versions, edges, policy digest, and evidence used. Unknown or stale attributes should produce `insufficient_evidence` when policy requires certainty, not a fabricated pass.

## Exposure and blast-radius analysis

Reachability analysis builds derived paths through public endpoints, gateways, routes, firewall rules, identities, services, and data resources.

The engine separates:

- Network reachability
- Authentication possibility
- Authorization capability
- Data or control dependency
- Observed runtime communication

A path is annotated with assumptions and evidence. A network route does not prove successful application authentication.

For an incident, blast-radius queries traverse from a compromised identity, key, workload, image, or network boundary to reachable resources and dependent services. Results are prioritized by confidence, sensitivity, and observed use.

## Notifications and downstream integrations

The platform emits normalized change and finding events through an outbox tied to projection commits. Subscribers receive at-least-once events with stable IDs, resource version, ordering key, and tenant scope.

Webhook and streaming consumers can filter by resource type, account, owner, change field, or finding severity. Backpressure in integrations never blocks ingestion.

Consumers should fetch current state by version reference rather than assuming a delayed event is still current.

## Multi-region design

Connector workers run near provider APIs and data-residency boundaries. Raw observations and sensitive resource data remain in approved regional cells.

```mermaid
flowchart TB
  Control[Global Connector and Schema Control Plane] --> A[Regional Inventory Cell A]
  Control --> B[Regional Inventory Cell B]
  SourcesA[Provider Sources A] --> A
  SourcesB[Provider Sources B] --> B
  A --> StoreA[(History, Search, and Graph A)]
  B --> StoreB[(History, Search, and Graph B)]
  A --> Global[Privacy-Safe Global Directory]
  B --> Global
```

The global directory contains tenant routing, cell health, coarse counts, and permitted aggregate metadata. Cross-region enterprise queries fan out only to authorized cells and merge results with explicit per-cell freshness.

Resource IDs include home-cell routing. Migration uses a fenced ownership epoch so two cells cannot publish competing current versions.

## Tenant isolation and security

The platform holds sensitive topology and broad read credentials. Protect it with:

- Short-lived cloud credentials and external identity binding
- Separate credentials by tenant, provider, and connector task
- Tenant- and region-scoped encryption keys
- Namespace isolation in queues, caches, indexes, and graph partitions
- Field-level authorization for secrets-like metadata
- No raw payloads in logs or traces
- Audited evidence reveals and exports
- Signed connector, schema, policy, and projection releases
- Dual approval for credential and cross-tenant administrative operations

Collectors are read-only by default. Remediation belongs in a separately authorized workflow so inventory compromise cannot automatically mutate every connected environment.

## Data freshness and coverage

Freshness is multidimensional:

```text
Coverage {
  tenant, provider, scope, resourceType,
  lastEventAt, lastSuccessfulScanAt,
  scanCompleteness, permissionFingerprint,
  knownErrors, freshnessObjective
}
```

Query APIs return coverage summaries alongside results. Dashboards distinguish resource age from collector health: a stable resource observed five minutes ago is different from a resource last seen five minutes ago because the connector stopped working.

Service-level objectives vary by source. A stream-backed identity policy may target one minute, while a slow inventory API may target several hours.

## Reliability and degradation

| Failure | Safe behavior |
| --- | --- |
| Provider event stream fails | Continue quota-aware scans and mark event freshness degraded |
| Provider API throttles | Honor backoff, preserve checkpoints, and prioritize stale critical scopes |
| Permissions are revoked | Mark coverage incomplete; do not infer mass deletion |
| Normalizer release is faulty | Stop its rollout and replay with the prior version |
| Search projector lags | Serve the prior index and disclose projection lag |
| Graph store unavailable | Serve attribute search without relationship claims |
| Policy engine delayed | Inventory remains available; finding freshness is marked separately |
| Regional cell fails | Serve permitted replicated projections or report unavailable coverage |

Durable ingestion is isolated from downstream projections. Search or policy failure must not cause provider events to be lost.

## Observability and service objectives

Track:

- Connector success, latency, quota consumption, and throttling
- Event cursor lag and reconciliation age
- Coverage completeness by tenant, scope, and resource type
- Observation, normalization, resolution, and projection throughput
- Duplicate, late, conflicting, and rejected observations
- Search and graph index lag
- Policy evaluation and finding freshness
- Credential failures and permission-fingerprint changes
- Cross-projection consistency and replay progress
- Query latency, fan-out, coverage, and redaction

Suggested objectives include 99.99% query availability, p99 current-state search below 500 milliseconds, 99% of supported change events visible within one minute, all connected scopes reconciled within their declared objective, and zero deletions inferred solely from permission loss.

Coverage is a primary reliability metric. Fast queries over an incomplete inventory can be more dangerous than a clearly unavailable result.

## Design Trade-offs

### Events versus scans

Events offer low latency and actor context but are incomplete. Scans provide convergence but cost API quota and time. Use events for speed and scans for correctness.

### Normalized schema versus provider fidelity

A canonical schema simplifies cross-cloud queries but cannot represent every provider feature. Keep common typed fields plus raw, versioned provider extensions.

### Current state versus full history

Current state supports fast operations; temporal history supports incidents and audit at much higher storage cost. Use separate projections and retention tiers.

### Materialized graph versus query-time joins

A materialized graph accelerates topology queries but can lag canonical state. Preserve edge evidence and surface graph projection freshness.

### Central inventory versus regional residency

A single global graph simplifies enterprise search but concentrates sensitive topology. Regional cells with authorized fan-out preserve residency at the cost of query complexity.

## Evolution path

1. Start with one provider, account onboarding, full scans, raw observations, and current-state search.
2. Add change events, reconciliation epochs, canonical schemas, temporal versions, and ownership.
3. Introduce the resource graph, incremental policy evaluation, findings, and notifications.
4. Expand to multi-cloud regional cells, cross-provider relationships, and exposure analysis.
5. Mature with bitemporal queries, automated coverage verification, blast-radius analysis, and privacy-safe enterprise federation.

## Final Design Recap

The platform combines low-latency provider events with quota-aware periodic reconciliation. Every observation is preserved before versioned normalization, allowing current state, temporal history, search, graph, and policy projections to rebuild independently. Coverage and permission evidence prevent partial visibility from masquerading as deletion or compliance.

The resource graph links cloud identities, networks, workloads, data, ownership, and deployment artifacts with evidence-backed temporal edges. Regional cells keep credentials and topology inside allowed boundaries, while authorized federation enables enterprise-wide questions. The result is an inventory that not only lists resources, but explains where they came from, how fresh the view is, how assets relate, and what changed when an incident or policy violation occurred.
