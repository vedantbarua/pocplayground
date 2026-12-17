---
number: 84
title: Design an Enterprise Data Catalog and Lineage Platform
summary: Discover datasets across warehouses, lakes, streams, dashboards, and pipelines; build searchable metadata and column-level lineage; connect business meaning, ownership, quality, and access without exposing protected data.
category: Data infrastructure
date: "December 2, 2026"
readTime: 16 min read
scale: 10B data assets · 1T lineage edges · millions of metadata changes/second
---

## Understanding the Problem

### What is an Enterprise Data Catalog and Lineage Platform?

An enterprise data catalog helps people find, understand, trust, govern, and safely use data. It inventories tables, files, streams, models, dashboards, metrics, pipelines, and reports, then connects technical metadata with business definitions, ownership, lineage, quality, usage, and access policy.

The hard part is not listing database schemas. Metadata comes from systems with different identifiers and update mechanisms. SQL is generated dynamically, pipelines transform nested records, dashboards hide queries behind semantic layers, and access rules may prohibit users from even knowing that a sensitive asset exists. The catalog must stay useful while making uncertainty and freshness explicit.

### Core Functional Requirements

- Discover assets from databases, warehouses, lakes, streams, BI tools, orchestration systems, and code repositories
- Normalize provider metadata while preserving source-specific details
- Search by name, description, schema, business term, owner, tag, quality, usage, and relationship
- Build dataset- and column-level lineage from queries, jobs, code, and runtime events
- Maintain a governed business glossary and semantic metric definitions
- Assign owners, stewards, domains, certifications, and deprecation status
- Surface quality, freshness, incidents, access policy, and usage context
- Support impact analysis before schema, pipeline, or policy changes
- Preserve temporal history and explain metadata provenance
- Enforce asset-, field-, relationship-, and existence-level visibility

### Core Non-Functional Requirements

- Catalog ten billion assets and one trillion current lineage edges
- Process millions of metadata and lineage changes per second
- Return common search results in under 500 milliseconds at p99
- Surface stream-backed metadata changes within minutes
- Continue serving the last verified catalog during connector outages
- Prevent cross-tenant and unauthorized metadata leakage
- Rebuild indexes and graph projections from durable source evidence
- Make completeness, confidence, and freshness visible to every consumer


### Below the Line (Out of Scope)

This design focuses on the core requirements above. Adjacent product features are included only when they materially affect architecture, scale, reliability, privacy, or safety.

## The Set Up

### Planning the Approach

Start with the smallest end-to-end version of the enterprise data catalog and lineage platform. Define the core state and interface, make one request path correct and durable, then use the deep dives to remove bottlenecks, contain failures, and extend the design across regions.

## Back-of-the-Envelope Estimation

Assume a global enterprise platform spans millions of source systems and tenants. Assets range from warehouse tables to individual dashboard fields and semantic metrics.

| Resource | Estimate |
| --- | ---: |
| Current assets | 10B |
| Current lineage edges | 1T |
| Metadata changes | Millions/second |
| Search queries | Millions/second |
| Raw query and job events | Hundreds of billions/day |
| Historical versions | Trillions over retention |
| Classification and quality signals | Tens of billions/day |

The online search index stores only useful projections. Raw source snapshots, query events, parsed plans, and temporal history use separate retention and storage tiers.

## Catalog scope

The catalog distinguishes related concepts:

| Concept | Meaning |
| --- | --- |
| Asset | A technical object such as a table, topic, model, or dashboard |
| Entity version | The asset's metadata at a point in time |
| Relationship | Ownership, containment, derivation, use, or dependency |
| Business term | A governed definition independent of one technical field |
| Data product | A curated set of assets with owner, contract, and service expectations |
| Finding | A quality, policy, freshness, or governance observation |

The catalog is a metadata system, not the source of truth for business data. It stores profiles, samples, and classifications only when policy allows.

## Defining the Core Entities

```text
Asset {
  assetId, tenantId, sourceId, sourceObjectId,
  assetType, canonicalName, lifecycleState
}

AssetVersion {
  assetId, versionId, schema, properties,
  observedAt, effectiveAt, sourceSnapshotRef
}

LineageEdge {
  edgeId, fromRef, toRef, edgeType,
  transformRef, evidenceRefs, confidence,
  validFrom, validTo
}

GlossaryTerm {
  termId, definition, domain, stewards,
  status, version, relatedTerms
}
```

Stable asset IDs are separate from mutable names. Renames preserve identity when source evidence supports continuity; drop-and-recreate operations may create a new asset generation.

## High-Level Design

```mermaid
flowchart TB
  Sources[Databases, Lakes, Streams, BI, Pipelines, Code] --> Connectors[Connector Fleet]
  Connectors --> Raw[(Immutable Metadata Event Log)]
  Raw --> Normalize[Normalization and Identity Resolution]
  Normalize --> Canonical[(Temporal Metadata Store)]
  Canonical --> SearchBuild[Search Projector]
  Canonical --> GraphBuild[Lineage Graph Projector]
  SearchBuild --> Search[(Search Index)]
  GraphBuild --> Graph[(Lineage Graph)]
  QueryLogs[Query and Job Events] --> Lineage[Lineage Extraction]
  Code[SQL and Pipeline Code] --> Lineage
  Lineage --> Raw
  Glossary[Glossary and Governance] --> Canonical
  Quality[Quality and Observability] --> Canonical
  Search --> API[Catalog Query API]
  Graph --> API
  Canonical --> API
  API --> Portal[Catalog Portal, SDKs, and Integrations]
```

Raw metadata evidence is durable. Search, graph, recommendation, and policy views are rebuildable projections rather than independent sources of truth.


## Potential Deep Dives

With the core design established, the remaining sections test the decisions that usually matter most in a system-design interview: data distribution, consistency, scaling limits, failure recovery, security, and operational trade-offs.

## Connector framework

Connectors collect metadata through APIs, information schemas, event streams, audit logs, query histories, manifests, and source-control integrations. Each connector implements:

- Scope discovery and permission verification
- Full snapshot with durable pagination
- Incremental changes or cursor-based polling
- Stable source identity mapping
- Schema and property extraction
- Query, job, and dependency event collection
- Coverage, error, permission, and freshness reporting

```mermaid
flowchart LR
  Scheduler[Quota-Aware Scheduler] --> Worker[Isolated Connector Worker]
  Worker --> Source[Metadata Source]
  Source --> Worker
  Worker --> Snapshot[Raw Snapshot or Change Events]
  Snapshot --> Log[(Immutable Event Log)]
  Worker --> Coverage[Coverage and Cursor State]
```

Workers use short-lived, read-only credentials and cannot write directly to catalog indexes. Tenant, source, and region scope every task and credential.

## Initial discovery and reconciliation

The initial scan enumerates containers, assets, schemas, fields, policies, and supported histories. Large sources become partially queryable while the scan continues, but coverage is marked incomplete.

Events provide freshness; periodic snapshots provide convergence. Every reconciliation records:

- Source scope and connector version
- Permission fingerprint
- Pages and partitions completed
- Resource types included and excluded
- Errors, throttling, and unsupported metadata
- Start, finish, and source snapshot time

An asset absent from an incomplete or weaker-permission scan is not deleted. It becomes a deletion candidate only after complete authoritative reconciliation and a source-specific grace period.

## Identity resolution

Assets need stable identity across connector restarts, renames, moves, and provider API versions. The resolver uses authoritative IDs where available and a source-specific identity strategy otherwise.

```mermaid
flowchart TD
  Observation[Source Metadata Observation] --> Key[Resolve Source Identity Key]
  Key --> Existing{Known Asset Generation?}
  Existing -->|Yes| Compare[Compare Version Fingerprint]
  Existing -->|No| New[Create Asset Generation]
  Compare -->|Same| Refresh[Refresh Observation Freshness]
  Compare -->|Changed| Version[Create New Asset Version]
```

Name-only matching is unsafe. Two tables with the same name in different databases are distinct; a deleted table recreated with the same path may require a new generation.

Aliases and redirects preserve discoverability after verified renames without rewriting historical lineage.

## Canonical metadata model

The canonical envelope exposes common properties:

```text
CanonicalAsset {
  identity, type, name, qualifiedName,
  container, schema, owners, domain,
  descriptions, tags, classifications,
  lifecycle, location, timestamps,
  usage, quality, access, sourceProperties
}
```

Provider-specific fields remain under versioned extensions. Normalization never turns “unknown” into false. Missing retention metadata differs from a confirmed zero-retention policy.

Mapping releases replay against representative raw payloads before activation. Because raw evidence is retained, a faulty normalization release can be rolled back and rebuilt without rescanning every source.

## Metadata event processing

Events are at least once and may arrive out of order. The version resolver compares source sequence, effective time, observation time, and connector authority.

```mermaid
flowchart LR
  Event[Metadata Event] --> Verify[Verify Tenant, Source, and Integrity]
  Verify --> Dedupe[Deduplicate Event Identity]
  Dedupe --> Resolve[Resolve Asset and Ordering]
  Resolve --> Version[Append Asset or Edge Version]
  Version --> Outbox[Transactional Projection Outbox]
  Outbox --> Search[Search Projector]
  Outbox --> Graph[Graph Projector]
  Outbox --> Policy[Policy and Notification Consumers]
```

A delayed event cannot overwrite a newer effective version. It can still enrich historical state when evidence shows it applied earlier.

## Lineage sources

No single lineage method is complete. Combine:

- Parsed SQL and query plans
- Warehouse and database query history
- Orchestrator job definitions and run events
- Transformation manifests
- Stream-processing topology
- BI semantic models and dashboard queries
- Code analysis for pipelines and notebooks
- Runtime read and write telemetry
- User-curated lineage with explicit provenance

Each source produces claims, not unquestioned truth. Edges record source, parser, confidence, observed executions, and validity.

## SQL lineage extraction

```mermaid
flowchart TD
  SQL[SQL Text and Execution Context] --> Parse[Dialect-Aware Parser]
  Parse --> AST[Abstract Syntax Tree]
  Context[Catalog and Session Context] --> Resolve[Name and Version Resolution]
  AST --> Resolve
  Resolve --> Plan[Transformation Plan]
  Plan --> Dataset[Dataset-Level Edges]
  Plan --> Column[Column-Level Edges]
  Dataset --> Evidence[Versioned Lineage Evidence]
  Column --> Evidence
```

The parser needs dialect, default catalog, database, search path, temporary objects, views, and query execution time. Without context, `orders` cannot be mapped reliably to one asset.

Dynamic SQL, stored procedures, user-defined functions, and generated queries may yield partial lineage. Record unresolved references and confidence instead of dropping them silently.

## Column-level lineage

Column lineage maps output fields to input fields and transformation expressions. Edge types include direct copy, rename, cast, aggregation, join-derived, conditional, masking, and opaque transform.

```text
orders.total + orders.tax -> revenue.gross_amount
customers.email -> masked_customers.email_hash
```

Store normalized transformation fingerprints, not necessarily full query text, when queries contain sensitive literals. Expression visibility follows source and user authorization.

Column-level graphs can be enormous. Materialize common adjacency and impact paths while routing unbounded traversals to asynchronous jobs.

## Runtime and declared lineage

Declared lineage from code describes possible dependencies. Runtime lineage proves that a path executed under a particular version and time.

Keep both:

| Lineage kind | Strength | Limitation |
| --- | --- | --- |
| Declared | Available before deployment; supports change review | May describe unused or conditional paths |
| Observed | Confirms real execution and timing | Misses rare paths and depends on telemetry |
| Curated | Captures business or opaque relationships | Can become stale and subjective |

An effective edge can combine claims, but the API exposes its evidence composition.

## Graph storage

The lineage graph contains dataset, column, job, pipeline, dashboard, metric, report, glossary, owner, quality, and incident nodes.

Partition first by tenant, then by stable asset hash or domain. Store outgoing and incoming adjacency because both upstream and downstream traversals are common.

```mermaid
flowchart LR
  Asset[Asset Version] --> Produces[Produces and Consumes Edges]
  Job[Job or Query] --> Produces
  Asset --> Terms[Glossary and Classification Edges]
  Asset --> Owner[Ownership Edges]
  Asset --> Quality[Quality and Incident Edges]
```

Edges are temporal. A dashboard that stopped using a table remains connected in historical queries but disappears from the current dependency graph after its validity closes.

The graph is a projection of canonical edge events and can be replayed after schema changes or corruption.

## Search architecture

The search index contains names, descriptions, field names, glossary terms, tags, owners, domains, types, source, quality, popularity, freshness, and selected graph summaries.

```mermaid
flowchart TD
  Query[Search Query] --> Parse[Text, Filters, and Intent]
  Parse --> Auth[Visibility and Field Authorization]
  Auth --> Retrieve[Lexical and Semantic Retrieval]
  Retrieve --> Rank[Contextual Ranking]
  Rank --> Filter[Policy and Existence Filtering]
  Filter --> Results[Results with Freshness and Trust Signals]
```

Lexical search handles exact names and schema fields. Semantic retrieval helps users search business concepts. Both are filtered before returning results so restricted asset names do not leak through ranking, counts, snippets, or suggestions.

Ranking signals include text match, certification, ownership, quality, freshness, usage, domain proximity, lineage relevance, and user access-not popularity alone.

## Business glossary

Glossary terms define concepts such as “active customer,” “net revenue,” or “order completion date.” They have versioned definitions, domains, stewards, status, synonyms, related terms, and approval workflows.

```mermaid
stateDiagram-v2
  [*] --> Draft
  Draft --> Review
  Review --> Approved
  Approved --> Published
  Published --> Deprecated
  Review --> Rejected
  Deprecated --> Retired
```

Technical assets link to term versions with relationship types such as implements, contains, derives, or is governed by. A term is not made true merely because its name resembles a column.

Conflicting definitions can coexist in separate domains, but the catalog makes scope explicit and discourages unqualified global labels.

## Semantic metrics

Metrics require more than descriptions. A metric definition records measure, dimensions, filters, time grain, aggregation, entity keys, owner, and executable model version.

The catalog connects metric definitions to the transformations, tables, dashboards, and reports that implement them. It can identify multiple implementations of “revenue” and show whether they share the same governed definition.

Metric execution remains in a semantic or query platform. The catalog stores discovery and lineage metadata, not a second calculation engine.

## Ownership and stewardship

Ownership claims come from source grants, repository ownership, orchestrator metadata, organizational directories, domains, tags, and manual assignment.

```mermaid
flowchart LR
  Source[Source Ownership] --> Resolve[Ownership Resolver]
  Code[Repository Ownership] --> Resolve
  Org[Organization Directory] --> Resolve
  Domain[Data Domain] --> Resolve
  Manual[Expiring Manual Override] --> Resolve
  Resolve --> Effective[Owner and Steward with Provenance]
```

The resolver applies versioned precedence and returns confidence. Manual overrides expire. Organizational changes update current ownership without rewriting who owned the asset historically.

Owners are responsible for operational decisions; stewards govern definitions and quality. A single asset may have different roles.

## Classification and profiling

Classification signals may come from source labels, policy systems, field-name rules, statistical profiles, sample inspection, and human review.

Profiles include null rate, distinct count, distribution sketches, min and max, format patterns, and update cadence. Store bounded summaries rather than raw values whenever possible.

Sensitive-data scanning runs near the source. The catalog receives classification, confidence, detector version, and evidence tokens, not unrestricted copies of protected rows.

Every classification has provenance and validity. A renamed field or schema change triggers reevaluation rather than inheriting a sensitive label indefinitely without evidence.

## Quality and observability integration

The catalog imports test definitions, freshness, volume anomalies, schema incidents, service objectives, and current status from data-quality systems.

Quality signals remain attributable to their system and evaluation time. The catalog does not collapse a stale passing test into a permanent “trusted” badge.

Certification policy may require:

- Named owner and steward
- Published contract and glossary mappings
- Fresh quality tests meeting objectives
- Complete lineage for critical outputs
- Approved classifications and access policy
- Minimum usage or review evidence

Certification is versioned and expires when requirements no longer hold.

## Impact analysis

Before a schema or pipeline change, impact analysis traverses downstream lineage to find jobs, dashboards, metrics, reports, data products, owners, and service objectives.

```mermaid
flowchart TD
  Change[Proposed Asset or Column Change] --> Start[Resolve Current Asset Version]
  Start --> Traverse[Bounded Downstream Traversal]
  Traverse --> Filter[Filter by Active and Observed Paths]
  Filter --> Prioritize[Prioritize by Criticality, Usage, and Confidence]
  Prioritize --> Owners[Group by Owner and Domain]
  Owners --> Report[Impact Report and Notifications]
```

The report distinguishes confirmed runtime paths from declared or low-confidence edges. It should not promise completeness when connectors or lineage parsers are stale.

Large analyses use asynchronous graph jobs with stable snapshot timestamps so results do not shift during traversal.

## Change contracts

Data products can publish contracts covering fields, types, nullability, semantics, compatibility, freshness, and deprecation dates. Producers submit proposed schema changes for compatibility evaluation.

Backward-compatible additions may proceed automatically. Removals, narrowing types, semantic changes, or altered keys trigger impact analysis and consumer approval according to policy.

Contracts reference stable asset and field identities, not only names. A renamed column can retain identity when the source platform provides reliable lineage.

## Recommendations

Recommendations can suggest related assets, commonly joined datasets, authoritative replacements, owners, glossary terms, or useful downstream dashboards.

Use privacy-safe aggregate usage and graph context. Do not recommend an inaccessible asset or leak its existence through “related dataset” counts.

Popularity is a weak trust signal. Rank certified, owned, fresh, high-quality assets ahead of frequently queried but deprecated copies.

## Access-aware discovery

Metadata has multiple visibility levels:

- Asset existence and name
- Description and schema
- Field classifications
- Lineage relationships
- Usage statistics and query text
- Profiles and samples
- Access-request workflow

Authorization evaluates tenant, subject, source policy, asset policy, field, purpose, and relationship traversal. A user may see that a governed data product exists without seeing restricted columns, while a highly sensitive source may require existence hiding.

Graph traversals apply authorization at every node and edge. Redacting only the final node can still reveal a hidden asset through path shape.

## Access request workflow

The catalog can initiate, but should not become, the authoritative access-control system.

```mermaid
sequenceDiagram
  participant U as User
  participant C as Catalog
  participant P as Policy and Approval System
  participant S as Source Access System
  U->>C: Request access with purpose and duration
  C->>P: Asset, classification, owner, and request context
  P-->>C: Approved, denied, or needs review
  P->>S: Provision time-bounded source access
  S-->>P: Grant result
  P-->>C: Request status and expiry
```

The catalog displays status and evidence while the source or identity platform remains authoritative for the grant.

## Temporal metadata

Metadata uses valid time and system time:

- Valid time: when the source state or lineage applied
- System time: when the catalog learned it

This supports questions such as:

- Which schema did a failed dashboard use yesterday?
- When did the catalog first learn that a field was sensitive?
- Which downstream assets were believed to depend on a table during an incident?
- Did a late query event revise historical lineage?

Recent timelines stay in interactive storage. Large historical graph and metadata queries run against columnar archives.

## Multi-region design

Regional cells ingest and store metadata according to source location and residency.

```mermaid
flowchart TB
  Control[Global Schema and Connector Control Plane] --> A[Regional Catalog Cell A]
  Control --> B[Regional Catalog Cell B]
  SourcesA[Sources A] --> A
  SourcesB[Sources B] --> B
  A --> IndexA[(Metadata, Search, and Graph A)]
  B --> IndexB[(Metadata, Search, and Graph B)]
  A --> Directory[Global Authorized Directory]
  B --> Directory
```

The global directory holds routing and permitted discovery metadata. Enterprise search fans out to authorized cells and merges results with per-cell freshness and coverage.

Restricted query text, samples, and classifications remain regional. Cross-region lineage can expose opaque boundary nodes with signed claims rather than copying full metadata.

## Reliability and degradation

| Failure | Safe behavior |
| --- | --- |
| Source connector fails | Serve last-known metadata and mark coverage stale |
| Permissions shrink | Mark visibility incomplete; do not infer mass deletion |
| Parser release regresses | Roll back and replay lineage from raw evidence |
| Search projector lags | Serve prior index with explicit index age |
| Graph unavailable | Serve asset search without lineage claims |
| Quality integration fails | Preserve prior result but mark signal stale |
| Glossary service unavailable | Serve the last published term versions |
| Regional cell unavailable | Return authorized partial results with missing coverage |

Metadata ingestion and raw evidence must remain independent of search and graph availability. Backpressure drops optional enrichment before durable source events.

## Security and privacy

Protect the catalog with:

- Short-lived source credentials and read-only connector roles
- Tenant- and region-scoped encryption keys
- Namespaced queues, caches, indexes, and graph partitions
- Field- and existence-level authorization
- No raw sensitive values in logs or general traces
- Audited sample, query-text, and profile access
- Signed connector, parser, schema, and policy releases
- Retention and deletion workflows across all projections
- Dual approval for cross-tenant or high-sensitivity administration

Search analytics and recommendations use tokenized identities and aggregate signals. Private queries must not become a side channel revealing user investigations or sensitive projects.

## Observability and service objectives

Track:

- Connector cursor lag, reconciliation age, and permission coverage
- Assets and fields by source, type, owner, and freshness
- Metadata normalization failures and identity ambiguity
- Query parsing success and unresolved lineage references
- Search and graph projection lag
- Lineage edge confidence, evidence mix, and runtime confirmation
- Ownership, classification, glossary, quality, and certification coverage
- Search success, zero-result queries, and result engagement
- Authorization filtering and attempted metadata access
- Replay, repair, and cross-projection consistency

Suggested objectives include 99.99% catalog query availability, p99 common search below 500 milliseconds, 99% of supported query events reflected in lineage within five minutes, and every result carrying source freshness and coverage state.

Completeness is measured by connected source scope, permissions, supported metadata, and successful reconciliation-not by raw asset count.

## Design Trade-offs

### Central catalog versus federated domains

A central experience improves discovery and governance. Domains understand local meaning and ownership. Use shared identity, search, and APIs with domain-managed metadata and policy.

### Automatic versus curated metadata

Automation gives scale and freshness; curation adds business meaning. Preserve provenance and let governed curation override display without deleting technical evidence.

### Full lineage versus useful lineage

Capturing every temporary object and query creates an enormous noisy graph. Retain evidence, collapse ephemeral execution detail into versioned transforms, and prioritize active paths.

### Search relevance versus access privacy

Global popularity improves ranking but can leak restricted activity. Compute authorized or privacy-safe aggregates and apply policy before suggestions and counts.

### Current state versus historical truth

Current projections keep interactive queries fast. Temporal evidence is essential for audit and incidents. Maintain separate current and historical stores with a shared identity model.

## Evolution path

1. Begin with warehouse connectors, schema inventory, ownership, lexical search, and durable metadata snapshots.
2. Add query-log ingestion, dataset lineage, glossary, quality signals, and access-aware discovery.
3. Introduce column-level lineage, temporal versions, impact analysis, and change contracts.
4. Expand to lakes, streams, BI, code, multi-region federation, and privacy-safe recommendations.
5. Mature with automated certification, lineage confidence, domain data products, and continuous coverage verification.

## Final Design Recap

The platform preserves raw metadata and lineage evidence before producing canonical temporal assets, searchable documents, and graph edges. Connector reconciliation establishes coverage, while events and query logs supply freshness. Versioned parsers and identity resolution make assets and dependencies explainable and replayable.

Search combines technical metadata, business terms, ownership, quality, usage, and authorized graph context. Column-level lineage connects code and runtime evidence to support impact analysis without pretending incomplete paths are certain. Regional cells preserve residency and sensitive metadata boundaries, while authorized federation gives the enterprise one discovery experience. The result is a catalog that helps users find trustworthy data and understand change without becoming a hidden, overprivileged copy of the data itself.
