---
number: 91
title: Design a Data Retention and Deletion Orchestration Platform
summary: Enforce retention and deletion across databases, lakes, caches, indexes, backups, and vendors using versioned policy, identity resolution, legal holds, durable workflows, tombstones, verification, and auditable proof.
category: Privacy
date: "December 9, 2026"
readTime: 16 min read
scale: 100B subjects · exabytes of data · billions of deletion actions/day
---

## Understanding the Problem

### What is a Data Retention and Deletion Orchestration Platform?

A data retention and deletion platform determines how long data may or must be kept, discovers every relevant copy, orchestrates deletion or anonymization, prevents deleted data from reappearing, and records evidence that policy was enforced.

The hard part is that data is duplicated across transactional databases, warehouses, object stores, search indexes, caches, logs, feature stores, backups, exports, and vendors. Identifiers differ by system, legal holds override ordinary expiry, immutable storage cannot delete individual records immediately, and delayed events can recreate a profile after deletion.

### Core Functional Requirements

- Define versioned retention, deletion, anonymization, and legal-hold policies
- Inventory datasets, fields, identifiers, lineage, owners, regions, and storage behavior
- Accept subject requests, scheduled expiry, account closure, and policy-triggered deletion
- Resolve a subject or object into system-specific identifiers
- Build a deletion plan across primary and derived data
- Execute idempotent actions through system-specific connectors
- Support hard delete, field redaction, anonymization, aggregation, key destruction, and expiry
- Create suppression tombstones to prevent rehydration
- Handle legal holds, regulatory retention, disputes, and exceptions
- Verify completion and produce an auditable receipt
- Reconcile backups, replicas, exports, and third-party processors

### Core Non-Functional Requirements

- Support one hundred billion subjects and billions of daily actions
- Complete urgent suppression within seconds and ordinary deletion within policy deadlines
- Continue durable workflows through service and regional outages
- Prevent one tenant or subject from deleting another's data
- Minimize sensitive identity data inside orchestration metadata
- Make every action, exception, and verification reproducible
- Preserve required audit evidence without retaining prohibited content
- Avoid destructive broad queries caused by ambiguous identity resolution


### Below the Line (Out of Scope)

This design focuses on the core requirements above. Adjacent product features are included only when they materially affect architecture, scale, reliability, privacy, or safety.

## The Set Up

### Planning the Approach

Start with the smallest end-to-end version of the data retention and deletion orchestration platform. Define the core state and interface, make one request path correct and durable, then use the deep dives to remove bottlenecks, contain failures, and extend the design across regions.

## Back-of-the-Envelope Estimation

Assume a large platform manages exabytes of data across millions of datasets and vendors. A single subject request may fan out into thousands of actions.

| Resource | Estimate |
| --- | ---: |
| Governed subjects | 100B |
| Registered data systems | Millions |
| Deletion and expiry actions | Billions/day |
| Identity-to-location references | Trillions |
| Concurrent workflows | Hundreds of millions |
| Audit and evidence events | Tens of billions/day |

The platform stores compact references and proofs, not copies of every governed record. Data remains in source systems until an approved action executes.

## Retention semantics

Retention is not one TTL. Policy may depend on:

- Data category and sensitivity
- Purpose and legal basis
- Subject type and jurisdiction
- Product, tenant, or contract
- Source and authoritative status
- Account or transaction lifecycle
- Legal hold or investigation
- Minimum statutory retention
- Maximum permitted retention

For a record, the effective action date is computed from every applicable obligation. A maximum-retention rule cannot override a valid minimum-retention requirement or hold without an explicit conflict decision.

## Action types

| Action | Use |
| --- | --- |
| Hard delete | Remove a mutable record and indexes |
| Field redaction | Remove selected sensitive attributes |
| Anonymization | Irreversibly remove linkability while preserving allowed statistics |
| Aggregation | Replace granular data with approved summaries |
| Crypto-erasure | Destroy a uniquely scoped encryption key |
| Expiry | Let immutable partitions or backups age out under verified lifecycle policy |
| Suppression | Retain a minimal token that prevents recreation or future processing |

The policy specifies which action is acceptable for each store and purpose. Hashing a direct identifier is not automatically anonymization if it remains linkable.

## Defining the Core Entities

```text
RetentionPolicy {
  policyId, version, scope, trigger,
  duration, action, exceptions, priority
}

DeletionRequest {
  requestId, tenantId, subjectRef,
  requestType, jurisdiction, verifiedAt, deadline
}

DeletionPlan {
  planId, requestId, policySnapshot,
  identitySnapshot, actions, dependencies
}

ActionReceipt {
  actionId, targetSystem, targetRef,
  method, outcome, evidenceDigest, completedAt
}
```

Requests, plans, policies, and receipts are immutable versions. Workflow state is append-only.

## High-Level Design

```mermaid
flowchart TB
  Triggers[Subject Requests, Expiry, Account Closure, Policy Events] --> Intake[Request Intake]
  Intake --> Verify[Identity and Authority Verification]
  Verify --> Policy[Retention Policy Engine]
  Catalog[Data Catalog and Lineage] --> Planner[Deletion Planner]
  Identity[Identity and Location Index] --> Planner
  Policy --> Planner
  Holds[Legal Hold Service] --> Planner
  Planner --> Workflow[Durable Deletion Workflow]
  Workflow --> Connectors[System-Specific Connectors]
  Connectors --> Systems[Databases, Lakes, Caches, Indexes, Vendors]
  Workflow --> Tombstones[(Suppression Tombstone Store)]
  Systems --> VerifyDone[Verification and Reconciliation]
  VerifyDone --> Evidence[(Audit and Evidence Ledger)]
  Workflow --> Evidence
```

The control plane decides what must happen. Connectors execute only narrowly scoped, signed actions in their own systems.


## Potential Deep Dives

With the core design established, the remaining sections test the decisions that usually matter most in a system-design interview: data distribution, consistency, scaling limits, failure recovery, security, and operational trade-offs.

## Policy model

Policies are declarative and versioned:

```yaml
scope:
  data_category: support_conversation
  jurisdiction: EU
trigger: case_closed_at
maximum_retention: 24 months
action: hard_delete
exceptions:
  - legal_hold
  - unresolved_dispute
```

The compiler validates scope, trigger availability, clock semantics, action support, exception precedence, and conflicts with minimum retention.

```mermaid
stateDiagram-v2
  [*] --> Draft
  Draft --> Validating
  Validating --> Simulation
  Simulation --> Shadow
  Shadow --> Active
  Active --> Retired
  Shadow --> Rejected
  Active --> RolledBack
```

Simulation estimates affected records, systems, deadlines, cost, exceptions, and destructive scope. Shadow mode computes hypothetical actions without executing them.

## Policy precedence

Multiple policies can apply. Use explicit precedence rather than an arbitrary “longest duration wins” rule.

```mermaid
flowchart TD
  Record[Data Record or Partition] --> Applicable[Find Applicable Policy Versions]
  Applicable --> Minimum[Compute Required Minimum Retention]
  Applicable --> Maximum[Compute Permitted Maximum Retention]
  Applicable --> Hold[Evaluate Legal Holds and Exceptions]
  Minimum --> Conflict{Conflict?}
  Maximum --> Conflict
  Hold --> Conflict
  Conflict -->|No| Decision[Effective Action and Date]
  Conflict -->|Yes| Review[Policy Conflict Workflow]
```

Every effective decision explains applicable rules, exclusions, precedence, and policy versions.

## Request intake

Triggers include:

- Verified subject deletion or restriction request
- Account or tenant closure
- Purpose or consent withdrawal
- Record reaching scheduled expiry
- Contract termination
- Dataset decommissioning
- Security incident remediation
- Administrative correction

External requests use idempotency keys. Duplicate submissions return the existing workflow rather than deleting twice or creating conflicting receipts.

Urgent suppression begins after authority verification, before slow discovery completes, so new processing and activation stop immediately.

## Subject verification

A privacy request must be verified strongly enough to avoid disclosing or deleting another person's data. Verification is proportional to the account and data risk.

The intake service receives a verified subject reference from an identity workflow. It does not store passwords, documents, or verification media.

For accountless subjects, the workflow may prove control of identifiers and limit deletion to records confidently linked to those identifiers. Ambiguous matches are not silently included.

## Identity resolution

The resolver maps the verified subject into tenant- and system-specific identifiers.

```mermaid
flowchart LR
  Subject[Verified Subject Reference] --> Graph[Identity Graph Snapshot]
  Graph --> Accounts[Account IDs]
  Graph --> Devices[Device and Anonymous IDs]
  Graph --> Contacts[Contact Tokens]
  Graph --> Business[Customer and Contract IDs]
  Accounts --> Snapshot[Immutable Identity Snapshot]
  Devices --> Snapshot
  Contacts --> Snapshot
  Business --> Snapshot
```

The plan records graph version, evidence strength, identifier namespace, and exclusions. Later identity changes create supplemental plans rather than mutating the approved scope invisibly.

Shared devices, households, recycled contacts, and delegated accounts must not be treated as person equality without adequate evidence.

## Data inventory

The data catalog records:

- System and dataset owner
- Data categories and identifiers
- Authoritative and derived status
- Region and residency
- Retention capabilities
- Deletion API or connector
- Backup and replica behavior
- Downstream lineage and exports
- Verification method and service objective

Coverage is explicit. An undocumented system cannot be considered successfully deleted merely because the planner did not know about it.

## Location index

Scanning exabytes per request is impossible. Systems publish privacy-location hints such as:

```text
(tenant, identifier_namespace, identifier_token)
  -> {system, dataset, partition, last_seen, locator_version}
```

The index points to likely locations; it is not authoritative proof that data exists or is absent. Connectors verify against source systems.

Tokens use tenant- and purpose-scoped keyed functions. The orchestration platform does not need raw email addresses or external identifiers for most planning.

## Deletion graph

The planner combines identity locations with data lineage.

```mermaid
flowchart TD
  IDs[Identity Snapshot] --> Locations[Location Index]
  Catalog[Catalog and Lineage] --> Expand[Expand Derived Copies]
  Locations --> Expand
  Expand --> Classify[Classify Authoritative, Derived, Cache, Export, Backup]
  Classify --> Policy[Apply Action, Hold, and Residency Policy]
  Policy --> DAG[Bounded Deletion Action DAG]
```

Edges represent dependencies such as delete search index after primary mutation, invalidate caches after commit, or remove derived features before allowing profile recreation.

The graph is bounded by tenant and policy. It cannot traverse into unrelated data because of a generic shared infrastructure edge.

## Planning

Each action specifies:

- Exact target system and dataset
- Subject or object locator tokens
- Action type and fields
- Preconditions and expected generation
- Deadline and retry policy
- Hold and exception state
- Verification method
- Downstream dependencies
- Connector and policy versions

The plan is reviewed automatically and, for high-impact scope, manually. Execution authorization binds to the plan digest so a connector cannot broaden it.

## Legal holds

Legal holds are versioned scoped constraints with authority, reason category, effective time, subject or dataset scope, and release workflow.

```mermaid
stateDiagram-v2
  [*] --> Proposed
  Proposed --> Active: Authorized
  Active --> Modified
  Modified --> Active
  Active --> Released
  Released --> [*]
```

The deletion planner checks holds at planning and immediately before execution. A new hold can pause unexecuted actions, but cannot recover data already lawfully deleted.

Hold details may be confidential. Ordinary users receive a permitted status such as delayed or partially fulfilled without sensitive case information.

## Retention scheduler

Scheduled expiry uses partitioned time indexes rather than scanning every record.

```mermaid
flowchart LR
  Metadata[Record or Partition Retention Metadata] --> Buckets[Expiry Time Buckets]
  Buckets --> Due[Due Work Queue]
  Due --> Lease[Idempotent Action Lease]
  Lease --> Connector[Retention Connector]
  Connector --> Receipt[Verification Receipt]
```

For large append-only datasets, partition by retention class and expiry period so the platform can drop whole partitions or encryption keys efficiently.

Schedulers use grace windows for late data and clock skew. Policy records which event or system timestamp starts retention.

## Connector contract

Every connector implements:

- Validate a signed scoped action
- Preview estimated affected rows or objects
- Execute idempotently
- Report definitive, partial, not-found, held, or failed status
- Verify postcondition independently where possible
- Produce a minimal evidence digest
- Support reconciliation and connector-version reporting

Connectors run near the data, use short-lived credentials, and cannot enumerate other tenants outside the action scope.

## Database deletion

Transactional databases can delete or redact rows by indexed subject keys. Large deletes are chunked to avoid long locks, replication lag, and transaction-log exhaustion.

```mermaid
sequenceDiagram
  participant W as Deletion Workflow
  participant C as Database Connector
  participant D as Database
  W->>C: Signed action with locator and generation
  C->>D: Verify target and hold preconditions
  C->>D: Delete bounded batch transaction
  D-->>C: Rows affected and commit position
  C->>D: Repeat until no eligible rows remain
  C->>D: Verify absence under same scope
  C-->>W: Receipt with commit and verification evidence
```

Foreign keys, audit requirements, and shared rows may require redaction instead of row deletion. Policy decides; the connector does not improvise.

## Data lake and immutable storage

Object stores and columnar tables often require rewriting files or expiring snapshots. Options include:

- Row-level delete through table-format metadata
- Rewrite affected files without subject rows
- Apply delete vectors followed by compaction
- Partition expiration
- Crypto-erasure using narrowly scoped keys

The immediate step may publish a deletion manifest that hides rows from all readers. Physical bytes are removed through compaction and storage lifecycle within a separate deadline.

Verification covers both logical invisibility and eventual physical removal.

## Search indexes and caches

Derived indexes and caches require explicit invalidation. Deleting only the primary database leaves searchable copies.

Use versioned deletion tombstones distributed ahead of or alongside primary deletion. Projectors compare tombstone generation before indexing delayed events.

Cache keys may not expose subject IDs to the orchestrator. Systems can maintain reverse invalidation indexes or accept subject-scoped purge tokens.

Negative caching and CDN variants need inclusion in the connector's declared coverage.

## Logs and append-only systems

Logs may be operationally append-only and shared across many subjects. Prefer data minimization at collection, short retention, tokenization, and partitioned encryption.

For individual deletion:

- Rewrite eligible partitions when feasible
- Destroy a subject- or partition-scoped key
- Redact through a governed derived view while source expires
- Document a lawful retention exception with access restriction

Deleting an index pointer without addressing raw log content is not sufficient unless policy explicitly accepts expiry as the physical removal method.

## Backups

Backups are not usually edited in place. The platform records backup set, creation time, expiry, encryption key scope, restore procedure, and deletion-tombstone watermark.

```mermaid
flowchart TD
  Primary[Primary Data Deleted] --> Tombstone[Durable Suppression Tombstone]
  Tombstone --> Backup[Existing Encrypted Backups]
  Backup --> Expire[Backup Expires or Key Is Destroyed]
  Backup --> Restore{Restore Required?}
  Restore --> Replay[Replay Tombstones Before Serving]
  Replay --> Verify[Verify Deleted Data Remains Suppressed]
```

Restored systems cannot enter production until deletion tombstones and post-backup changes are replayed. Backup expiry is monitored as part of request completion, not assumed.

## Cryptographic erasure

Crypto-erasure destroys an encryption key so ciphertext becomes unreadable. It is effective only when:

- Key scope contains no data that must be retained
- No plaintext copies or alternative keys remain
- Key backups and caches are included
- Encryption and key rotation are correctly implemented
- Destruction is independently attested

Per-subject keys give precise deletion but can create enormous key-management overhead. Per-partition keys are more scalable and align with time-based retention.

The receipt records key version, scope, destruction authority, and attestation-not secret key material.

## Third-party processors

Vendor connectors translate a deletion plan into provider APIs, files, tickets, or contractual workflows.

```mermaid
sequenceDiagram
  participant W as Orchestrator
  participant V as Vendor Connector
  participant P as Provider
  participant R as Reconciliation
  W->>V: Scoped deletion request and idempotency key
  V->>P: Provider-specific deletion or suppression
  P-->>V: Accepted with provider request ID
  V-->>W: Pending receipt
  R->>P: Poll or receive callback
  P-->>R: Completed or failed
  R-->>W: Verified provider outcome
```

Provider acceptance is not completion. Track deadlines, retries, escalations, and evidence capability.

Destinations unable to delete or suppress required data should be blocked from receiving that data category in the first place.

## Suppression tombstones

A tombstone is a minimal protected token stating that matching data must not be recreated or processed after a revision.

```text
SuppressionTombstone {
  tenantId, identifierNamespace, token,
  scope, generation, effectiveAt, expiresAt,
  policyRef
}
```

Collection, identity, profile, indexing, and activation pipelines check tombstones before materializing data. Tombstones contain no unnecessary subject traits.

Expiry follows policy. Some tokens must persist long enough to cover delayed events and backups; indefinite retention needs explicit justification.

## Durable orchestration

Deletion may last days or years when backup expiry is included. A durable workflow engine persists state, timers, retries, actions, holds, and receipts.

```mermaid
stateDiagram-v2
  [*] --> Received
  Received --> Verified
  Verified --> Planned
  Planned --> Suppressed
  Suppressed --> Executing
  Executing --> WaitingForExpiry
  Executing --> PartiallyCompleted
  WaitingForExpiry --> Verifying
  PartiallyCompleted --> Executing
  Verifying --> Completed
  Verifying --> RemediationRequired
  Planned --> Held
  Held --> Executing: Hold released
```

Each connector action has a deterministic ID from request, target, locator, policy, and generation. Retries cannot broaden or duplicate scope.

## Verification

Verification uses stronger evidence than “connector returned 200.” Methods include:

- Source query proves no eligible records remain
- Object or partition manifest no longer references data
- Search by subject token returns no result
- Encryption-key destruction attestation
- Backup set expiry confirmation
- Vendor completion receipt and later reconciliation
- Synthetic reingestion proves tombstone suppression

Verification queries are scoped and authorized independently. A connector should not mark its own action verified solely from the command response when another check is possible.

## Completion receipts

The final receipt contains:

- Request and verified authority reference
- Frozen identity and policy snapshots
- Systems and datasets in scope
- Action types and completion times
- Verification methods and evidence digests
- Holds, exceptions, and legally retained categories
- Backup and vendor expiry status
- Coverage gaps and follow-up obligations

Receipts avoid prohibited raw data. They prove process and scope, not by retaining the content that was deleted.

## Reconciliation

Periodic reconciliation finds drift:

- Records recreated after tombstone generation
- New systems missing from old plans
- Connectors reporting completion without source absence
- Backups retained beyond policy
- Vendors missing deadlines
- Policies not applied to new partitions
- Legal holds not propagated

```mermaid
flowchart LR
  Expected[Deletion and Retention State] --> Compare[Reconciliation]
  Observed[Source, Backup, Vendor, and Catalog Evidence] --> Compare
  Compare --> Drift{Drift Found?}
  Drift -->|No| Attest[Record Verification Checkpoint]
  Drift -->|Yes| Repair[Open Idempotent Remediation]
```

Newly discovered downstream systems can trigger supplemental actions against earlier unexpired requests.

## Multi-region design

Requests have a home orchestration cell selected by tenant and subject jurisdiction. Actions execute near each data system.

```mermaid
flowchart TB
  Directory[Global Tenant and Residency Directory] --> Home[Home Orchestration Cell]
  Home --> A[Regional Execution Cell A]
  Home --> B[Regional Execution Cell B]
  A --> SystemsA[Data Systems A]
  B --> SystemsB[Data Systems B]
  Home --> Global[Global Suppression Directory]
  A --> Evidence[(Regional Evidence Stores)]
  B --> Evidence
```

Raw identifiers and system evidence remain regional. The global suppression layer stores minimized purpose-scoped tokens and routing metadata.

Home-cell ownership uses a fenced epoch. A stale orchestrator cannot issue new destructive actions after failover.

## Authorization and safety

Permissions separate request verification, planning, approval, execution, exception, hold, evidence access, and connector administration.

Safety controls include:

- Signed immutable plans
- Exact tenant, system, dataset, and locator scope
- Preview and estimated impact before execution
- Maximum affected-record thresholds
- Source-generation preconditions
- Dual approval for broad dataset or tenant deletion
- Separate credentials per connector and system
- No arbitrary query strings in action requests
- Kill switch for a faulty connector or policy version

If actual affected scope exceeds the preview bound, the connector stops and returns a scope-mismatch error.

## Security and privacy

Protect the platform with:

- Tenant-, purpose-, and region-scoped identifier tokens
- Short-lived workload credentials
- Envelope encryption for plans and evidence
- Strict access to identity snapshots and exception reasons
- No raw subject identifiers in logs or metrics
- Tamper-evident policy, hold, action, and receipt events
- Sandboxed connector code and signed releases
- Retention policy for the orchestration system's own metadata

The deletion platform must delete its temporary identity and planning data after completion while retaining only permitted evidence.

## Reliability and degradation

| Failure | Safe behavior |
| --- | --- |
| Policy service unavailable | Use frozen policy snapshot for active workflows; pause new plans |
| Identity resolver unavailable | Keep suppression active and pause destructive actions |
| Connector times out | Reconcile action state before retrying |
| Catalog or lineage is stale | Mark coverage incomplete and continue known urgent suppression |
| Legal hold service unavailable | Do not execute affected destructive actions |
| Regional cell fails | Resume from durable workflow with fenced ownership |
| Evidence store unavailable | Buffer signed receipts; block final completion |
| Tombstone distribution lags | Pause reactivation and downstream processing for the subject |

Deletion deadlines and system availability are both tracked. A retry loop is not an acceptable substitute for escalation when a legal deadline approaches.

## Observability and service objectives

Track:

- Requests by trigger, jurisdiction, deadline, and state
- Identity resolution coverage and ambiguity
- Planned systems versus catalog coverage
- Action latency, retry, scope mismatch, and verification result
- Urgent suppression propagation
- Holds, exceptions, releases, and conflict age
- Backup and vendor completion lag
- Tombstone checks, blocked recreation, and stale consumers
- Reconciliation drift and remediation age
- Connector versions, permissions, and health

Suggested objectives include 99.99% intake availability, 99% of verified urgent suppressions active globally within ten seconds, 99.9% of actions completed within their system objective, and zero destructive actions outside the signed tenant and locator scope.

Completion metrics exclude requests with undisclosed coverage gaps. A fast partial deletion is not a complete deletion.

## Design Trade-offs

### Central orchestration versus source ownership

Central policy and evidence provide consistency. Source teams understand storage semantics. Use a shared workflow and connector contract while keeping deletion logic close to each system.

### Hard deletion versus auditability

Keeping deleted content for proof defeats deletion. Retain scoped action metadata, digests, policy, and attestations rather than the prohibited record.

### Per-record deletion versus partition expiry

Per-record deletion is precise and expensive in immutable stores. Partitioning by retention class and time makes expiry efficient but reduces flexibility. Design storage with deletion in mind.

### Immediate physical removal versus backups

Editing every backup can damage recoverability. Use short bounded backup retention, cryptographic erasure where scoped safely, and mandatory tombstone replay on restore.

### Broad identity matching versus safety

Finding more copies improves completeness and increases the risk of deleting another person's data. Require evidence thresholds, namespace boundaries, and explicit treatment of shared identifiers.

## Evolution path

1. Start with a data inventory, versioned retention policies, scheduled partition expiry, and a few database connectors.
2. Add verified subject requests, identity-location indexing, suppression tombstones, and durable workflows.
3. Introduce lineage-based planning, legal holds, vendor connectors, and independent verification.
4. Expand to regional cells, backup replay, crypto-erasure, reconciliation, and completion receipts.
5. Mature with policy simulation, continuous coverage discovery, automated drift remediation, and storage-design enforcement.

## Final Design Recap

The platform compiles versioned retention rules, legal holds, identity evidence, catalog coverage, and lineage into an immutable bounded action plan. A durable workflow first suppresses recreation, then executes idempotent connector actions near each data system. Connectors enforce exact scope, report evidence, and verify outcomes rather than merely acknowledging commands.

Tombstones prevent delayed events and restored backups from resurrecting deleted data. Backup expiry, vendor completion, cryptographic erasure, and derived copies remain tracked until their distinct deadlines are satisfied. Regional execution keeps identifiers and evidence inside permitted boundaries, while minimal audit receipts prove process without retaining prohibited content. The result is a deletion system that treats absence as something to verify continuously, not a one-time API response.
