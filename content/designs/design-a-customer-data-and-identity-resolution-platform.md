---
number: 88
title: Design a Customer Data and Identity Resolution Platform
summary: Collect customer events, resolve identities across devices and channels, build consent-aware profiles, compute real-time segments, and activate audiences while preserving provenance, privacy, and reversible merges.
category: Data infrastructure
date: "December 6, 2026"
readTime: 16 min read
scale: 100B profiles · 10T events/day · millions of segment evaluations/second
---

## Understanding the Problem

### What is a Customer Data and Identity Resolution Platform?

A customer data platform collects events and attributes from websites, mobile apps, servers, warehouses, support tools, commerce systems, and advertising channels. It connects those observations into governed profiles, computes audiences, and sends approved data to downstream products.

The difficult part is identity. One person may appear as an anonymous browser, mobile device, account, email address, loyalty member, and household member. Identifiers can be shared, recycled, mistyped, stolen, or deleted. A wrong merge can expose one person's data to another, while a wrong split creates inconsistent experiences and measurement.

### Core Functional Requirements

- Collect events through SDKs, APIs, streams, files, and warehouse imports
- Validate event schemas and preserve immutable raw records
- Normalize identities, traits, events, consent, and source metadata
- Link identifiers using deterministic and governed probabilistic rules
- Build current and historical customer profiles
- Merge and split identity components with full lineage
- Compute batch and streaming audience segments
- Enforce purpose, consent, residency, and destination policy
- Activate profiles and audiences to approved downstream systems
- Process access, correction, deletion, suppression, and opt-out requests
- Measure collection, identity, segment, and delivery quality

### Core Non-Functional Requirements

- Maintain one hundred billion profiles and ingest ten trillion events per day
- Acknowledge durable event collection in under 200 milliseconds at p99
- Update streaming profiles and segments within seconds
- Prevent cross-tenant and cross-subject data leakage
- Make every profile attribute and identity edge traceable to source evidence
- Reverse incorrect merges without reconstructing data manually
- Continue collection during downstream outages
- Keep raw identifiers and sensitive traits inside permitted regions


### Below the Line (Out of Scope)

This design focuses on the core requirements above. Adjacent product features are included only when they materially affect architecture, scale, reliability, privacy, or safety.

## The Set Up

### Planning the Approach

Start with the smallest end-to-end version of the customer data and identity resolution platform. Define the core state and interface, make one request path correct and durable, then use the deep dives to remove bottlenecks, contain failures, and extend the design across regions.

## Back-of-the-Envelope Estimation

Ten trillion daily events average roughly 116 million events per second. Traffic is bursty around campaigns, product launches, and mobile reconnections.

| Resource | Estimate |
| --- | ---: |
| Peak collection rate | 500M events/second |
| Unified profiles | 100B |
| Identifier graph nodes | Trillions |
| Identity edges | Tens of trillions |
| Segment memberships | Trillions |
| Activation deliveries | Hundreds of billions/day |
| Raw event storage | Exabytes/day before retention and compression |

Raw events, profile projections, identity graphs, and activation state require different storage and retention. One database cannot serve all paths efficiently.

## Platform boundaries

| Domain | Responsibility |
| --- | --- |
| Collection | Durably accept events and metadata |
| Schema registry | Define and govern event and trait contracts |
| Identity | Connect identifiers with evidence and policy |
| Profile | Resolve source traits into current and historical views |
| Segmentation | Evaluate audience membership over profile and event data |
| Consent | Determine permitted purposes and destinations |
| Activation | Deliver approved data with destination semantics |
| Privacy operations | Access, correct, suppress, and delete subject data |

The platform does not become the authoritative source for every business record. It preserves source provenance and lets domain systems remain authoritative for their fields.

## Defining the Core Entities

```text
Event {
  tenantId, eventId, eventType, eventTime,
  source, identifiers, properties, consentContext
}

IdentifierNode {
  nodeId, tenantId, namespace, normalizedValueToken,
  region, status, firstSeenAt, lastSeenAt
}

IdentityEdge {
  edgeId, leftNode, rightNode, edgeType,
  evidenceRefs, confidence, policyVersion,
  validFrom, validTo, status
}

Profile {
  profileId, componentVersion, traits,
  identities, consent, computedAttributes
}

SegmentMembership {
  segmentId, profileId, generation,
  state, enteredAt, exitedAt, evidenceVersion
}
```

Events and identity evidence are append-only. Profiles and memberships are versioned projections that can be rebuilt.

## High-Level Design

```mermaid
flowchart TB
  Sources[Web, Mobile, Server, SaaS, Warehouse] --> Edge[Regional Collection Edge]
  Edge --> Validate[Schema and Consent Validation]
  Validate --> Log[(Immutable Event Log)]
  Log --> Normalize[Normalization and Enrichment]
  Normalize --> Lake[(Raw and Curated Event Lake)]
  Normalize --> Identity[Identity Resolution]
  Identity --> Graph[(Identity Graph)]
  Graph --> Profile[Profile Projector]
  Normalize --> Profile
  Profile --> Profiles[(Profile Store)]
  Profiles --> Segment[Batch and Streaming Segmentation]
  Segment --> Membership[(Membership Store)]
  Profiles --> Policy[Consent and Purpose Policy]
  Membership --> Policy
  Policy --> Activate[Destination Activation]
  Activate --> Destinations[Product, Messaging, Analytics, Ads]
  Privacy[Privacy Request Service] --> Graph
  Privacy --> Profiles
  Privacy --> Lake
```

Collection remains independent of identity, segmentation, and destinations. Downstream backpressure cannot cause accepted customer events to disappear.


## Potential Deep Dives

With the core design established, the remaining sections test the decisions that usually matter most in a system-design interview: data distribution, consistency, scaling limits, failure recovery, security, and operational trade-offs.

## Event collection

Client and server sources send events with an idempotency key, schema version, event time, identifiers, properties, and privacy context.

```mermaid
sequenceDiagram
  participant S as Source SDK
  participant E as Collection Edge
  participant R as Schema Registry
  participant L as Regional Event Log
  S->>E: Batch with event IDs and schema versions
  E->>E: Authenticate tenant and enforce quotas
  E->>R: Validate against cached schema contract
  E->>L: Append accepted records and rejection metadata
  L-->>E: Durable commit
  E-->>S: Per-record accepted or rejected result
```

SDKs batch, compress, retry with jitter, and preserve original event IDs. Mobile SDKs use bounded encrypted local queues and respect consent before collecting disallowed fields.

The edge acknowledges only after durable append. Partial batch responses prevent one malformed record from forcing the source to resend every valid event.

## Event time and deduplication

Keep both `eventTime` and `receivedAt`. Late and offline events retain their original event time while processing windows use explicit lateness rules.

Deduplication keys are scoped to tenant and source. A time-partitioned exact index covers the retry window; older analytical deduplication can use batch reconciliation.

Do not treat two events with equal payloads as duplicates. Repeated product views or purchases can be legitimate; only stable producer event identity supports safe deduplication.

## Schema registry

Schemas define event names, property types, required fields, identifier namespaces, sensitivity, retention, allowed purposes, and compatibility.

```yaml
event: Order Completed
version: 4
properties:
  order_id: { type: string, required: true }
  total: { type: decimal, required: true }
  currency: { type: string, required: true }
  email: { type: string, classification: direct_identifier }
```

Schema changes pass validation, sample replay, compatibility checks, ownership approval, and staged activation. Unknown fields can be rejected, quarantined, or placed in a bounded extension map according to source policy.

Sensitivity annotations drive logging, encryption, regional routing, retention, and destination eligibility.

## Normalization and enrichment

The pipeline canonicalizes timestamps, currencies, locale, device type, campaign fields, event names, and identifier formats. Original values remain in governed raw storage.

Enrichment may add coarse geography, source application, account metadata, or product taxonomy. Every enrichment records provider, version, timestamp, and confidence.

```mermaid
flowchart LR
  Raw[Validated Event] --> Normalize[Canonical Fields]
  Normalize --> Tokenize[Identifier Normalization and Tokenization]
  Tokenize --> Enrich[Versioned Enrichment]
  Enrich --> Curated[Curated Event]
  Curated --> Identity[Identity Evidence]
  Curated --> Profile[Profile Update]
```

Enrichers operate under purpose and regional policy. Exact IP addresses and similar transient identifiers should be discarded or coarsened as early as allowed.

## Identifier namespaces

Identifiers are namespaced and typed:

- Account or user ID within a source system
- Anonymous browser or app instance ID
- Device installation ID
- Verified email or phone token
- Loyalty or customer number
- Household or business account ID
- Advertising identifier, where permitted

Normalization is namespace-specific. Email casing and provider-specific equivalence are not guessed globally; phone normalization requires country context; device identifiers have rotation and reset semantics.

Store keyed tokens for matching when raw identifiers are unnecessary. Keys are tenant-, purpose-, and region-scoped so tokens cannot become a universal cross-customer tracking key.

## Identity evidence

Evidence strengths differ:

| Evidence | Example | Typical strength |
| --- | --- | --- |
| Authenticated deterministic | Account login links current session to user | High |
| Verified deterministic | Confirmed email or loyalty ID | High with lifecycle checks |
| Source-declared | CRM record associates two IDs | Depends on source trust |
| Household or organizational | Shared account or address | Relationship, not person equality |
| Probabilistic | Device and behavior similarity | Bounded, purpose-specific confidence |

Shared or household evidence must not collapse multiple people into one individual profile. Model it as a typed relationship when equality is not justified.

## Identity graph

The graph stores identifiers as nodes and evidence-backed links as edges. A profile component is a policy-approved connected subgraph, not simply every path reachable through any signal.

```mermaid
flowchart LR
  Cookie[Anonymous Browser ID] -->|Authenticated login| Account[Account ID]
  Device[App Installation ID] -->|Authenticated login| Account
  Account -->|Verified claim| Email[Email Token]
  Account -->|Member of| Household[Household Node]
```

Edge types declare whether they imply same person, delegated access, household membership, shared device, or another relation. Only equality-compatible edges participate in person-profile components.

Every edge records evidence, confidence, rule version, creation source, validity, and revocation state.

## Deterministic resolution

Deterministic rules process evidence such as authenticated login or a trusted source mapping.

```mermaid
flowchart TD
  Evidence[Identity Evidence] --> Validate[Validate Source, Namespace, and Consent]
  Validate --> Rule[Apply Versioned Link Rule]
  Rule --> Conflict{Conflicts or Shared Identifier?}
  Conflict -->|No| Link[Create Active Edge]
  Conflict -->|Yes| Review[Quarantine or Typed Non-Equality Edge]
  Link --> Recompute[Recompute Affected Components]
```

An identifier linked to unexpectedly many accounts may indicate a shared value, bad instrumentation, bot, or recycled identifier. Degree and velocity constraints prevent automatic component collapse.

## Probabilistic resolution

Probabilistic matching retrieves candidate pairs using privacy-bounded blocking keys, then scores features such as name similarity, verified contact overlap, address stability, device history, and temporal plausibility.

Use three thresholds:

- Above auto-link: create a purpose-scoped provisional edge
- Between thresholds: retain candidate evidence or route to governed review
- Below no-link: do not connect

Scores are calibrated by population and use case. A model acceptable for aggregate measurement may be unsafe for personalization or data export.

Probabilistic edges expire or require refresh. They must never override explicit negative evidence, suppression, or source-defined person boundaries.

## Merge safety

Before merging components, evaluate constraints:

- Conflicting verified identifiers
- Multiple simultaneously active accounts marked as distinct
- Identifier reuse or reset timelines
- Impossibly overlapping device or geography patterns
- Tenant-defined household and business rules
- Maximum component size and identifier degree
- Consent compatibility and regional boundaries

```mermaid
stateDiagram-v2
  [*] --> Candidate
  Candidate --> Active: Validation passes
  Candidate --> Quarantined: Conflict or insufficient evidence
  Active --> Revoked: Evidence withdrawn
  Active --> Superseded: Stronger rule replaces edge
  Quarantined --> Active: Reviewed and approved
  Quarantined --> Rejected
```

Do not physically rewrite all events under one profile ID during every merge. Maintain identity-to-component mappings and versioned profile generations.

## Reversible merges and splits

Union-only disjoint-set structures make merges fast and splits difficult. Instead, retain the evidence graph and materialize component assignments by version.

When an edge is revoked:

1. Mark the edge invalid at a new graph revision.
2. Recompute only the affected component.
3. Assign new component and profile generations.
4. Rebuild impacted traits and segment memberships.
5. Send corrections or retractions to destinations that support them.
6. Preserve prior lineage for audit.

Large components use graph partitions and incremental dynamic-connectivity algorithms, with asynchronous repair for expensive splits. High-risk output can pause until the split is complete.

## Profile projection

A profile is a governed projection over events, source records, identity graph version, and attribute-resolution policy.

```mermaid
flowchart TD
  Component[Identity Component Version] --> Gather[Gather Authorized Source Records]
  Events[Curated Events] --> Gather
  Sources[CRM and Commerce Traits] --> Gather
  Gather --> Resolve[Attribute Resolution Rules]
  Resolve --> Compute[Computed Traits and Aggregates]
  Compute --> Consent[Apply Purpose-Specific Visibility]
  Consent --> Profile[Versioned Profile]
```

Traits include value, source, observed time, effective time, confidence, and expiry. Resolution can prefer an authoritative source, freshest verified value, user-entered preference, or domain-specific precedence.

Conflicting values remain in lineage even when one becomes the effective display value.

## Profile store

The serving store supports:

- Profile by tenant and profile ID
- Identifier token to current component and profile generation
- Selected traits and computed aggregates
- Consent and suppression decisions
- Segment memberships
- Version-aware conditional reads

Partition by tenant and stable profile shard. Very large tenants receive dedicated cells. Current profiles use low-latency storage; immutable versions and lineage use historical storage.

Profile reads enforce purpose and field authorization. The same profile can expose different views to support, personalization, analytics, and advertising systems.

## Consent and purpose policy

Consent is not a single boolean. It includes subject, purpose, channel, data categories, jurisdiction, source, status, effective interval, and evidence.

```text
ConsentDecision {
  tenantId, subjectRef, purpose,
  channel, dataCategories,
  status, validFrom, validTo,
  evidenceRef, policyVersion
}
```

Policy evaluates collection, identity linking, profile use, segment inclusion, and each destination independently.

Withdrawal publishes a high-priority event that suppresses new activation immediately, then starts cleanup and retraction workflows. A delayed profile projector cannot re-enable an older consent generation.

## Streaming segmentation

Segments define predicates over traits, event patterns, aggregates, identity, consent, and time.

```text
premium_cart_abandoners =
  plan = "premium"
  AND cart_value > 500
  AND added_to_cart within 2h
  AND NOT purchased within 2h
```

```mermaid
flowchart LR
  Events[Profile and Event Changes] --> Dependencies[Find Impacted Segments]
  Dependencies --> Evaluate[Incremental Evaluation]
  Evaluate --> State[Per-Profile Segment State]
  State --> Change{Membership Changed?}
  Change -->|Yes| Stream[Membership Change Stream]
  Change -->|No| Stop[No Output]
```

The compiler identifies fields, events, windows, and aggregates each segment depends on. Only impacted segments reevaluate after a change.

Event-time timers expire memberships even when no new event arrives. Late events can produce corrections according to the segment's lateness policy.

## Batch segmentation

Complex historical queries and large recomputations run in the lake or warehouse over a pinned dataset, identity graph, consent, and segment version.

Results write to a staging generation, validate counts and policy, then atomically publish. A batch result must not overwrite newer streaming changes; merge by profile with evaluation version and event-time boundary.

Batch and streaming engines share a constrained segment intermediate representation and golden tests to minimize semantic drift.

## Membership store

The store supports:

- List segments for a profile
- Enumerate profiles in a segment
- Read membership at a generation
- Track entry, exit, and reason
- Page through a snapshot consistently

Large audience enumeration is asynchronous and streams to activation workers. Interactive APIs return counts and bounded samples under authorization.

Membership history is append-only. Reentry creates a new interval rather than overwriting prior membership.

## Activation

Destinations include messaging platforms, advertising systems, personalization services, analytics tools, warehouses, and webhooks.

```mermaid
sequenceDiagram
  participant M as Membership or Profile Stream
  participant P as Policy Gate
  participant A as Activation Worker
  participant D as Destination
  participant R as Receipt Store
  M->>P: Candidate delivery with profile generation
  P->>P: Evaluate consent, purpose, fields, and region
  P-->>A: Minimized payload and policy proof
  A->>D: Upsert or delete with idempotency key
  D-->>A: Accepted, rejected, or rate-limited
  A->>R: Store receipt and destination version
```

Every destination declares identity mapping, supported operations, field policy, rate limits, retention, and deletion capability. The activation service sends only fields required for the configured purpose.

## Destination semantics

Destinations vary:

- Upsert-capable profile APIs
- Append-only event APIs
- Replace-entire-audience batch APIs
- Incremental audience add and remove APIs
- File exports with delayed processing

The connector translates internal changes into destination semantics and records the last acknowledged version. At-least-once delivery uses stable idempotency keys where supported.

If a destination cannot retract an incorrect merge or deleted profile, policy may prohibit sending direct identifiers or high-risk traits to it.

## Destination reconciliation

Delivery acknowledgements do not prove that destination state remains correct. Periodic reconciliation compares expected audience generation, profile version, and destination counts or exports.

```mermaid
flowchart TD
  Expected[Expected Destination Projection] --> Compare[Reconciliation]
  Actual[Destination State or Receipt Summary] --> Compare
  Compare --> Match{Consistent?}
  Match -->|Yes| Record[Record Verified Checkpoint]
  Match -->|No| Repair[Generate Idempotent Repair Work]
```

Repair is rate-limited and policy-checked. Large divergence pauses new activation before compounding corruption.

## Real-time personalization

Product services need low-latency reads for approved traits, memberships, and recommendations. Regional profile edges cache purpose-specific views with short leases.

```mermaid
sequenceDiagram
  participant P as Product
  participant E as Regional Profile Edge
  participant S as Profile Store
  P->>E: Fetch approved view by subject token
  E->>E: Verify product purpose and tenant
  alt Fresh cached generation
    E-->>P: Minimized profile view
  else Refresh
    E->>S: Conditional read
    S-->>E: Current profile and policy generation
    E-->>P: Minimized profile view
  end
```

Do not expose the entire unified profile to every product. Define named views with explicit fields, purpose, freshness, and fallback behavior.

## Privacy requests

The privacy request service resolves a verified subject into authorized identifier tokens, then creates a durable access, correction, deletion, or restriction workflow.

```mermaid
flowchart TD
  Request[Verified Privacy Request] --> Scope[Resolve Tenant, Subject, and Jurisdiction]
  Scope --> Freeze[Apply Immediate Suppression or Processing Restriction]
  Freeze --> Discover[Discover Profile, Events, Edges, and Activations]
  Discover --> Act[Export, Correct, Delete, or Restrict]
  Act --> Destinations[Propagate to Eligible Destinations]
  Destinations --> Verify[Verify Completion and Exceptions]
  Verify --> Receipt[Auditable Completion Receipt]
```

Deletion removes or irreversibly anonymizes data according to purpose, retention, legal hold, and source authority. It also prevents deleted identifiers from being immediately recreated from delayed events through suppression tombstones.

## Deletion and identity graphs

Deleting a subject from a shared identity graph requires care. Remove subject-specific nodes and edges without deleting other people's source records.

If an identifier is shared, retain only the minimum protected suppression token needed to prevent re-linking when permitted. Component splits trigger profile and membership recomputation.

Backups expire deleted data through cryptographic erasure or bounded retention. Restores replay deletion tombstones before making restored data available.

## Data quality

Track:

- Schema violations and unknown event rates
- Duplicate, late, and out-of-order events
- Identifier availability, degree, and churn
- Merge rate, split rate, conflict rate, and component size
- Trait source conflict and staleness
- Segment batch-versus-streaming differences
- Activation success, lag, and reconciliation divergence
- Consent and privacy workflow propagation

Bad instrumentation can create more identity damage than a model defect. Quarantine sources whose identifiers suddenly become shared across large populations.

## Multi-region design

Collection routes data to a regional home cell based on tenant, subject residency, source, and policy.

```mermaid
flowchart TB
  Directory[Global Tenant and Residency Directory] --> A[Regional Cell A]
  Directory --> B[Regional Cell B]
  SourcesA[Sources A] --> A
  SourcesB[Sources B] --> B
  A --> StoreA[(Events, Graph, Profiles A)]
  B --> StoreB[(Events, Graph, Profiles B)]
  A --> Global[Privacy-Safe Global Routing and Suppression]
  B --> Global
```

Identity edges cannot cross residency boundaries unless policy permits and both sides have compatible purpose. Cross-region business accounts may use opaque federated relationships instead of copying raw identifiers.

Profile write ownership is fenced by home-cell epoch. Global activation receives minimized claims and delivery tasks, not unrestricted regional profile stores.

## Security and tenant isolation

Protect the platform with:

- Short-lived source and destination credentials
- Tenant-, purpose-, and region-scoped identifier tokenization
- Separate raw, graph, profile, segment, and activation stores
- Envelope encryption with sensitivity-specific keys
- Field-level access and named purpose views
- No raw identifiers or traits in general logs and traces
- Audited employee access and evidence reveals
- Signed schemas, resolution rules, consent policy, and connector releases
- Dual approval for high-risk exports and identity overrides

Identity graph administration is especially sensitive. A support operator should not be able to browse arbitrary connected identifiers or force a merge without scoped authorization and review.

## Reliability and degradation

| Failure | Safe behavior |
| --- | --- |
| Collection region unavailable | Route only to a residency-compatible cell or buffer at the source |
| Schema registry unavailable | Use signed cached schemas; quarantine unknown versions |
| Identity projector lags | Preserve events and expose profile freshness; avoid unsafe activation |
| Segment engine delayed | Serve last membership with explicit age and expiry policy |
| Consent service unavailable | Suppress high-risk activation rather than assume permission |
| Destination throttles | Buffer bounded work and apply destination-specific backoff |
| Probabilistic model fails | Continue deterministic linking; do not guess links |
| Home cell fails | Keep collection durable and privacy suppression active; fence profile writes |

Collection availability does not imply profile freshness. APIs report event, identity, profile, segment, and activation lag independently.

## Observability and service objectives

Suggested objectives include:

- 99.99% collection API availability
- p99 durable collection acknowledgement below 200 milliseconds
- 99% of valid events reflected in streaming profiles within ten seconds
- 99% of membership changes delivered to real-time destinations within one minute
- Consent withdrawals blocking new activation within five seconds
- Zero cross-tenant identity edges or profile reads
- Every effective trait and identity edge carrying source provenance

Correctness probes create synthetic identities, merges, splits, consent changes, and deletions, then verify every regional projection and test destination.

## Design Trade-offs

### Deterministic versus probabilistic identity

Deterministic links are explainable and miss some connections. Probabilistic matching increases reach and false-merge risk. Scope probabilistic edges by purpose, confidence, and expiry.

### Real-time profiles versus consistency

Streaming projections provide fast personalization while events and identity corrections arrive out of order. Version profiles and publish corrections instead of pretending every read is globally final.

### Unified profiles versus privacy boundaries

Combining every source creates a richer view and larger breach, misuse, and purpose risk. Build purpose-specific views over governed evidence rather than one universally accessible profile.

### Merge performance versus reversibility

Destructive consolidation makes reads simple and splits painful. Preserve the evidence graph and materialize versioned components so incorrect merges remain reversible.

### Destination utility versus control

Broad exports simplify downstream use and make deletion, consent, and correction difficult. Minimize fields, choose capable destinations, and reconcile continuously.

## Evolution path

1. Start with durable collection, schema governance, deterministic account and device linking, and basic profile projection.
2. Add consent policy, streaming traits, batch segments, and reliable destination connectors.
3. Introduce reversible identity graphs, real-time segmentation, deletion workflows, and reconciliation.
4. Expand into regional cells, purpose-specific views, privacy-safe probabilistic matching, and federated profiles.
5. Mature with automated identity-quality controls, merge simulation, policy proofs, and continuous end-to-end correctness probes.

## Final Design Recap

The platform preserves immutable customer events before applying versioned schemas, normalization, and identity rules. Deterministic and tightly governed probabilistic evidence creates a typed identity graph whose component assignments remain reversible. Profile projectors resolve source traits with provenance and expose purpose-specific views rather than one unrestricted universal record.

Streaming and batch segmentation share compiled semantics, while a policy gate checks consent, purpose, residency, fields, and destination capability before every activation. Versioned memberships, delivery receipts, and reconciliation keep downstream state correct when merges, splits, or consent change. The result is a customer data platform that can personalize quickly and measure consistently without treating identity as certain or privacy as an after-the-fact filter.
