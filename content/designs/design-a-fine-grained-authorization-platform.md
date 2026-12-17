---
number: 85
title: Design a Fine-Grained Authorization Platform
summary: Evaluate relationship- and attribute-based permissions across billions of objects with versioned models, low-latency checks, consistent list queries, safe caching, explainability, and global revocation.
category: Security
date: "December 3, 2026"
readTime: 16 min read
scale: 10T relationships · 100M checks/second · millions of tenants
---

## Understanding the Problem

### What is a Fine-Grained Authorization Platform?

A fine-grained authorization platform answers questions such as “Can user 42 edit document 7?”, “Which projects may this service deploy to?”, and “Who can view this folder?” It centralizes permission semantics that would otherwise be duplicated across application databases, caches, and services.

The difficult part is combining correctness with scale. Access may flow through groups, folders, organizations, ownership, delegated roles, conditional policy, and object relationships. Permission changes must take effect quickly, list queries must match single-object checks, and a stale cache must not quietly preserve revoked access.

### Core Functional Requirements

- Define versioned object types, relations, and permissions
- Write and delete relationship tuples atomically
- Check whether a subject has a permission on an object
- Batch checks and evaluate contextual conditions
- List objects a subject may access
- List subjects that have access to an object
- Expand and explain the relationship path behind a decision
- Support groups, nested containers, roles, delegation, and public access
- Evaluate changes before rollout and migrate authorization models safely
- Publish change streams for cache invalidation, audit, and application projections

### Core Non-Functional Requirements

- Store ten trillion relationships and serve one hundred million checks per second
- Return common authorization checks in under 10 milliseconds at p99 within a region
- Keep the read path above 99.999% availability
- Make revocations visible globally within seconds
- Prevent cross-tenant data, cache, and query leakage
- Bound graph traversal depth, fan-out, memory, and execution time
- Preserve deterministic decisions for a chosen model and data snapshot
- Fail safely when required data or policy is unavailable


### Below the Line (Out of Scope)

This design focuses on the core requirements above. Adjacent product features are included only when they materially affect architecture, scale, reliability, privacy, or safety.

## The Set Up

### Planning the Approach

Start with the smallest end-to-end version of the fine-grained authorization platform. Define the core state and interface, make one request path correct and durable, then use the deep dives to remove bottlenecks, contain failures, and extend the design across regions.

## Back-of-the-Envelope Estimation

Assume millions of tenants, ten trillion live tuples, billions of tuple writes per day, and a heavily read-dominant workload.

| Resource | Estimate |
| --- | ---: |
| Stored relationship tuples | 10T |
| Peak permission checks | 100M/second |
| Tuple writes | Millions/second |
| Concurrent list queries | Millions |
| Model versions | Millions across tenants |
| Change and audit events | Billions/day |

Most checks should resolve through a handful of indexed reads. Highly connected groups and deep hierarchies require limits and precomputed assistance to prevent pathological traversal.

## Authentication versus authorization

Authentication establishes who or what is making a request. Authorization determines what that authenticated principal may do.

The platform consumes a verified principal and contextual claims. It does not validate passwords, issue login sessions, or own application business state. Applications remain responsible for authenticating callers and resolving the exact object being acted upon.

```text
Authentication: request -> principal identity
Authorization: principal + object + action + context -> allow or deny
```

Never accept an unverified user ID supplied directly by the client as the authorization subject.

## Relationship tuple model

Permissions are built from tuples:

```text
(object, relation, subject)

document:roadmap#owner@user:alice
document:roadmap#viewer@group:engineering#member
folder:plans#parent@folder:company
```

A subject may be a concrete principal such as `user:alice`, or a userset such as `group:engineering#member`. The latter means every subject related as a member of that group.

```text
RelationshipTuple {
  tenantId, objectType, objectId,
  relation, subjectType, subjectId,
  subjectRelation, conditionRef,
  createdAt, revision
}
```

Tuple identity excludes creation time. Writes are idempotent, and deletions create ordered tombstones rather than immediately erasing replication history.

## Authorization model

Each tenant defines object types and permission expressions in a constrained language.

```text
type group
  relation member: user | group#member

type folder
  relation parent: folder
  relation owner: user
  relation viewer: user | group#member
  permission view = owner | viewer | parent->view

type document
  relation parent: folder
  relation editor: user | group#member
  permission view = editor | parent->view
  permission edit = editor
```

The language supports direct relations, union, intersection, exclusion, and traversal through related objects. It excludes arbitrary loops, I/O, and general-purpose code.

Models are immutable versions. A check references an explicit model version or a tenant's atomically published active version.

## High-Level Design

```mermaid
flowchart TB
  Apps[Applications and Services] --> Edge[Regional Authorization Edge]
  Edge --> Check[Check and List Engine]
  Check --> ModelCache[Compiled Model Cache]
  Check --> TupleCache[Relationship Cache]
  Check --> Store[(Distributed Tuple Store)]
  Control[Model Control Plane] --> Compiler[Model Compiler and Validator]
  Compiler --> Models[(Immutable Model Store)]
  Models --> ModelCache
  Writers[Authorized Tuple Writers] --> Write[Relationship Write API]
  Write --> Store
  Write --> Changes[(Ordered Change Log)]
  Changes --> TupleCache
  Changes --> Replicas[Regional Replicas]
  Check --> Audit[Decision Telemetry and Audit]
```

The control plane validates and publishes models. Regional data planes evaluate requests from locally replicated tuples and compiled policy.


## Potential Deep Dives

With the core design established, the remaining sections test the decisions that usually matter most in a system-design interview: data distribution, consistency, scaling limits, failure recovery, security, and operational trade-offs.

## Model compilation and validation

Before publication, the compiler verifies:

- Referenced types, relations, and permissions exist
- Subject types are allowed for each relation
- Traversals are type-safe
- Cycles are rejected or proven bounded under explicit semantics
- Conditions use declared attributes and types
- Complexity and fan-out estimates remain within limits
- Reserved relations and system capabilities are protected

```mermaid
stateDiagram-v2
  [*] --> Draft
  Draft --> Validating
  Validating --> Testing
  Testing --> Shadow
  Shadow --> Active
  Active --> Retired
  Shadow --> Rejected
  Active --> RolledBack
```

Model tests include positive, negative, and list-query cases. Shadow mode evaluates sampled production requests against both versions without changing enforcement.

## Tuple write path

```mermaid
sequenceDiagram
  participant A as Application
  participant W as Write API
  participant M as Model Store
  participant S as Tuple Store
  participant L as Change Log
  A->>W: Conditional tuple writes with idempotency key
  W->>M: Validate types against model version
  W->>S: Compare revision and commit transaction
  S-->>W: Commit revision token
  W->>L: Publish committed changes through outbox
  W-->>A: New revision and consistency token
```

A write transaction can add and delete a bounded set of tuples atomically. Preconditions support “write only if this tuple exists” and “delete only at this revision,” preventing lost updates.

The returned consistency token lets a caller immediately perform a check that observes at least its own write.

## Check evaluation

A check request contains tenant, subject, permission, object, model version, context, and consistency preference.

```mermaid
flowchart TD
  Request[Check Request] --> Validate[Authenticate and Validate Types]
  Validate --> Compile[Load Compiled Permission Plan]
  Compile --> Direct[Fetch Direct Tuples]
  Direct --> Expand{Expression Operator}
  Expand --> Union[Union Branches]
  Expand --> Intersect[Intersection Branches]
  Expand --> Traverse[Follow Related Object]
  Union --> Result[Allow or Deny]
  Intersect --> Result
  Traverse --> Direct
```

The evaluator memoizes subproblems by object, relation or permission, subject, model, context digest, and snapshot. It detects repeated nodes and enforces depth, branch, tuple-read, and deadline budgets.

Short-circuit union after an allow. Intersection and exclusion require enough evidence to prove every branch under the selected consistency level.

## Evaluation example

To check whether Alice can view `document:roadmap`:

1. Evaluate `document:roadmap#view`.
2. Check direct `editor` relationships.
3. Read the document's `parent` folder.
4. Evaluate the folder's `view` permission.
5. Check direct owner or viewer tuples.
6. Expand group usersets if necessary.
7. Return the first valid proof path or a bounded deny.

The response can include a decision ID and compact proof reference. Full explanations are generated through a separately authorized diagnostic API because they reveal relationship structure.

## Consistency semantics

Authorization needs more nuance than “strong” or “eventual.” Offer:

| Mode | Guarantee | Typical use |
| --- | --- | --- |
| Minimize latency | May read a recent regional snapshot | Low-risk browsing |
| At least token | Observes the supplied write revision or later | Read-your-writes flows |
| Fully consistent | Uses the latest committed tenant revision | Critical grants and revocations |
| Bounded staleness | Snapshot age stays within a requested bound | High-scale read APIs |

The consistency token encodes tenant, shard revisions, and integrity protection. Clients treat it as opaque.

For security-critical revocation, applications pass the revocation token until regional edges confirm advancement. A low-latency default check should not overwrite an explicitly stronger requirement.

## Tuple store

The tuple store supports three primary access patterns:

```text
object + relation -> subjects
subject + relation -> objects
exact object + relation + subject -> tuple
```

Maintain forward and reverse indexes transactionally or through a correctness-preserving storage design. Partition by tenant and object hash for object-centric checks, while reverse indexes enable list queries.

Very large tenants receive dedicated shards or cells. Small tenants share partitions with quotas and tenant-prefixed keys.

Store revisions through a per-tenant or per-shard ordered commit log. Multi-shard transactions are bounded and coordinated only when a tuple mutation truly spans shards.

## Caching

Cache layers include:

- Immutable compiled authorization models
- Tuple reads by key and revision range
- Object relation adjacency
- Group expansion fragments
- Final decisions for carefully bounded cases

Cache keys include tenant, model version, data revision or safe watermark, object, permission, subject, and context digest.

Final deny caching is especially risky because a new grant can make it stale. Final allow caching is risky after revocation. Use short TTLs, change-driven invalidation, revision watermarks, and policy-specific maximum staleness.

Critical checks bypass final-decision caches or require a cache entry proven current enough for the supplied token.

## List objects

`ListObjects(user:alice, view, document)` must return the same logical answer as checking every document, but scanning all documents is impossible.

The planner rewrites the permission expression into reverse-index operations:

```mermaid
flowchart TD
  Request[List Documents Alice Can View] --> Plan[Compile Reverse Query Plan]
  Plan --> Direct[Documents with Alice as Editor]
  Plan --> Groups[Groups Containing Alice]
  Groups --> GroupDocs[Documents or Folders Granted to Groups]
  GroupDocs --> Descendants[Eligible Descendant Documents]
  Direct --> Merge[Merge and Deduplicate]
  Descendants --> Merge
  Merge --> Filter[Conditions, Exclusions, and Visibility]
  Filter --> Page[Stable Page at Snapshot]
```

Pagination pins a model version and data snapshot. Page tokens encode the query plan version, snapshot, sort cursor, and tenant so later writes do not create duplicates or gaps within the same listing.

Unsupported or explosively expensive plans are rejected or run asynchronously. The API never silently returns a partial list as complete.

## List subjects

Listing who can access an object expands direct users, groups, nested groups, inherited permissions, and conditional grants.

Because expansion can include millions of subjects, the API supports:

- Bounded streaming pages
- Group and userset nodes without always flattening them
- Maximum expansion depth and cardinality
- Snapshot-consistent pagination
- Optional concrete-subject expansion as an asynchronous job

An administrative UI can show “Engineering group has access” without enumerating every member unless necessary and authorized.

## Conditions and contextual attributes

Conditions support bounded attributes such as time, device trust, network zone, resource state, or request purpose.

```text
condition business_hours(ctx) =
  ctx.time >= 08:00 && ctx.time < 18:00
```

Condition schemas declare attribute types, required fields, trusted issuer, and cache sensitivity. The evaluator does not fetch arbitrary external attributes during the hot path.

Applications provide signed or otherwise verified context, or the authorization edge obtains it from a local trusted attribute service. User-controlled headers are not trusted context.

Time-dependent decisions receive short cache validity. Missing required attributes produce an explicit indeterminate or deny according to policy, never an optimistic allow.

## Attribute- and relationship-based policy

Relationship tuples model stable facts such as membership, ownership, and containment. Attributes model dynamic context and object properties. Combining them avoids encoding every state as a synthetic relationship.

Use relationships for enumerable grants and graph traversal. Use conditions for bounded predicates. Avoid arbitrary data lookups inside the policy language, which make decisions slow, non-reproducible, and difficult to list.

If an object attribute affects authorization, pass a signed versioned value or project it into the authorization data plane with clear freshness semantics.

## Groups and nested membership

Nested groups create high fan-out and cycles. The model validator defines whether groups may contain groups. Write-time checks reject direct cycles where feasible, while read-time evaluation still detects cycles defensively.

Frequently used group closures can be materialized with source revision, but the base tuples remain authoritative. Large updates use incremental closure maintenance and fall back to traversal when the projection lags.

Membership removal is treated as a high-priority invalidation because it can revoke access to many objects transitively.

## Hierarchical resources

Folders, organizations, projects, and resource groups allow inherited permissions. A child points to its parent through an explicit tuple.

Moving a subtree can change access to millions of descendants. Rather than rewriting inherited permissions on every object, update the parent relationship atomically. Checks follow the new hierarchy immediately under the appropriate consistency level.

Prevent multiple active parents when the model requires a tree. If directed acyclic graphs are allowed, define how union, intersection, and exclusion behave across paths.

## Model migration

Changing a model can grant or revoke large amounts of access even when tuples remain unchanged.

The migration workflow:

1. Compile and statically validate the candidate.
2. Run unit and property tests.
3. Replay sampled historical checks.
4. Compare candidate and active decisions in shadow mode.
5. Estimate changed grants, denies, and query complexity.
6. Activate for a canary tenant or workload cohort.
7. Atomically publish the new active version.
8. Retain rapid rollback to the prior immutable model.

Tuple writes can declare the model version they expect. This prevents an old application from writing relationships invalid under the new schema.

## Explainability

The diagnostic API returns a proof tree:

```text
ALLOW document:roadmap#view@user:alice
  via document:roadmap#parent@folder:plans
  via folder:plans#viewer@group:engineering#member
  via group:engineering#member@user:alice
```

For deny, the system can show evaluated branches and missing relationships, subject to authorization and size limits.

Proofs include model version, tuple snapshot, conditions, cache use, truncation, and decision ID. They redact hidden objects and groups from callers who lack diagnostic permission.

Full proof generation is more expensive than ordinary checks and should not be enabled for every production request.

## Auditing

Record model changes, tuple mutations, administrative reads, and high-value decisions. Routine check volume may be too large for complete long-term logs, so use policy-controlled sampling while retaining all decisions for protected operations.

Audit events include tenant, caller workload, authenticated subject, object, permission, outcome, consistency mode, model, snapshot, reason category, and latency. Sensitive object IDs can be tokenized in general analytics while remaining resolvable under audited investigation.

Do not record untrusted context values or full proof trees indiscriminately.

## Revocation

Revocation may remove a tuple, group membership, model rule, or contextual attribute. The write commits a new revision and publishes a high-priority invalidation.

```mermaid
sequenceDiagram
  participant A as Administrator
  participant W as Write Service
  participant L as Change Log
  participant R as Regional Edges
  participant P as Protected Application
  A->>W: Delete grant or membership
  W-->>A: Committed revision token
  W->>L: Publish revocation event
  L->>R: Advance tenant watermark and invalidate caches
  R-->>W: Regional adoption
  P->>R: Check with at-least-token consistency
  R-->>P: Decision after revocation revision
```

For emergency tenant suspension, distribute a compact deny overlay through a separate priority channel. It has an expiry, owner, reason, and audit trail, and cannot become an undocumented permanent policy.

## Multi-region design

Tuple writes for a tenant have one home cell or a consensus-owned shard. Immutable models and ordered changes replicate to regional read cells.

```mermaid
flowchart TB
  Directory[Global Tenant Directory] --> Home[Home Write Cell]
  Home --> Log[(Ordered Tenant Change Log)]
  Log --> A[Regional Read Cell A]
  Log --> B[Regional Read Cell B]
  Models[(Global Immutable Model Store)] --> A
  Models --> B
  ClientsA[Applications A] --> A
  ClientsB[Applications B] --> B
```

Regional cells expose their applied revision. Token-aware routing waits, forwards to a sufficiently current replica, or uses the home cell according to deadline and policy.

Tenant migration transfers write ownership through a fenced epoch. A stale cell cannot accept writes after ownership changes.

## Tenant isolation and security

Every model, tuple, revision, cache key, query, and audit record includes tenant scope. Large tenants can use dedicated storage and evaluator cells.

Protect the platform with:

- Mutual authentication and short-lived workload credentials
- Authorization on both tuple writes and permission reads
- Tenant- and region-scoped encryption keys
- Signed model bundles and change-log integrity
- Quotas for relationships, checks, list queries, and traversal work
- Tamper-evident administrative events
- Dual approval for tenant-wide overrides and model bypasses
- Continuous tests against cross-tenant key and cache collisions

Authorization administrators are not automatically allowed to read application data. Tuple visibility and diagnostic proofs have their own permissions.

## Abuse and complexity controls

An accidental or malicious model can create exponential graph expansion. Enforce:

- Maximum model expression complexity
- Maximum traversal depth and visited nodes
- Per-request tuple-read and branch budgets
- Bounded group nesting
- List-query cardinality and execution limits
- Tenant-specific CPU and concurrency quotas
- Circuit breakers for hot objects and groups

When a budget is exhausted, return an explicit resource-exhausted or indeterminate result. Do not convert incomplete evaluation into allow.

Hot groups and public relations can affect enormous portions of the graph. Cache compact membership structures and isolate their invalidations from unrelated tenants.

## Reliability and degradation

| Failure | Safe behavior |
| --- | --- |
| Model control plane unavailable | Continue with immutable active model versions |
| Regional tuple replica lags | Honor consistency token by waiting or routing elsewhere |
| Cache unavailable | Read the tuple store within strict budgets |
| Change stream delayed | Mark watermark stale and reject stronger consistency requests |
| Explain service unavailable | Checks continue without diagnostic expansion |
| List planner cannot bound a query | Reject or move it to an asynchronous job |
| Home write cell unavailable | Preserve read checks; pause relationship mutations |
| Attribute source unavailable | Deny or return indeterminate according to policy |

Authorization should fail closed for protected operations, but “closed” must be defined by the application. Some low-risk reads may use bounded-stale decisions, while financial or administrative writes require current data.

## Observability and service objectives

Track:

- Check latency, outcome, consistency mode, and tuple reads
- Traversal depth, branch count, memoization, and budget exhaustion
- Cache hit rate and invalidation lag
- Tuple write latency, conflicts, and replication watermark
- List-query latency, page size, plan type, and cardinality
- Model compile, test, shadow, and activation differences
- Revocation propagation across regions
- Hot objects, groups, tenants, and relations
- Cross-check consistency between single-object and list APIs
- Authentication, authorization, and tenant-isolation failures

Suggested objectives include 99.999% check availability, p99 common checks below 10 milliseconds, 99.99% of revocations visible in connected regions within five seconds, and zero list results that contradict checks at the same model and snapshot.

Correctness probes continuously generate known grants and revocations, then verify check and list behavior across every region.

## Design Trade-offs

### Central authorization versus embedded logic

A central service gives consistent policy and auditability but adds a network dependency. Regional cells and carefully scoped local snapshots reduce latency without letting every application invent semantics.

### Strong consistency versus latency

Reading the latest global revision for every check is expensive. Expose explicit consistency modes and use tokens for workflows that need read-your-writes or immediate revocation.

### Flexible policy versus predictable evaluation

General-purpose policy code is expressive and difficult to list, cache, or bound. A constrained relationship language with typed conditions supports predictable planning.

### Precomputed closure versus live traversal

Materialized group and hierarchy closure accelerates checks but can lag and creates write amplification. Treat it as a revisioned projection with traversal fallback.

### Rich explanations versus information exposure

Proofs improve debugging and can reveal hidden groups or objects. Keep explanations separately authorized, redacted, and rate-limited.

## Evolution path

1. Start with direct tuples, immutable models, exact checks, and a strongly consistent regional store.
2. Add groups, hierarchy traversal, change streams, caches, and batch checks.
3. Introduce reverse indexes, list objects, list subjects, consistency tokens, and explanations.
4. Expand to multi-region read cells, conditions, model shadowing, and global revocation.
5. Mature with precomputed closures, automated complexity analysis, migration simulation, and continuous cross-API correctness probes.

## Final Design Recap

The platform models authorization as immutable typed policy plus versioned relationship tuples. Regional evaluators compile permission expressions into bounded graph plans, read indexed tuples at an explicit snapshot, and memoize repeated subproblems. Reverse indexes and snapshot-aware planning make list queries consistent with individual checks.

Ordered change logs, revision tokens, and high-priority invalidation allow fast global reads without hiding revocation semantics. Immutable model rollout, shadow comparisons, proof-based diagnostics, and strict tenant boundaries make decisions explainable and safe to evolve. The result is a globally available authorization layer that can answer complex permission questions quickly without turning stale caches or unbounded graph traversal into silent security failures.
