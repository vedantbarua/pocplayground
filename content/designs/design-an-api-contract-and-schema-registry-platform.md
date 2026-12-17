---
number: 89
title: Design an API Contract and Schema Registry Platform
summary: Govern API and event contracts with immutable schemas, compatibility analysis, consumer dependencies, generated artifacts, runtime validation, staged rollout, deprecation, and auditable breaking-change workflows.
category: Developer infrastructure
date: "December 7, 2026"
readTime: 16 min read
scale: 1B contracts · 10M validations/second · millions of producer and consumer teams
---

## Understanding the Problem

### What is an API Contract and Schema Registry Platform?

An API contract and schema registry stores the interfaces shared by services, clients, data pipelines, and external developers. It governs request and response schemas, events, commands, errors, authentication requirements, compatibility rules, ownership, generated SDKs, and lifecycle status.

The difficult part is change. A field can be optional in syntax and required in practice. Removing an enum value may break a switch statement. Changing an event from nullable to absent can alter semantics. A registry must combine static analysis with real consumer evidence without pretending it can prove every client remains compatible.

### Core Functional Requirements

- Register REST, RPC, event, and data serialization contracts
- Store immutable versions and content-addressed dependencies
- Validate syntax, references, style, ownership, and policy
- Compare versions for backward, forward, and full compatibility
- Track producers, consumers, deployments, and supported versions
- Run consumer-driven contract tests and sample replays
- Generate SDKs, validators, documentation, mocks, and gateway artifacts
- Publish contracts through staged environments and release channels
- Manage deprecation, sunset, migration, exceptions, and rollback
- Validate payloads at build time and optionally at runtime
- Search contracts, fields, owners, usage, and dependency relationships

### Core Non-Functional Requirements

- Store one billion contract versions and serve ten million validations per second
- Return common schema lookups in under 20 milliseconds at p99
- Keep published contract reads above 99.999% availability
- Continue runtime validation from local caches during registry outages
- Prevent cross-tenant contract, sample, and dependency leakage
- Make every compatibility decision reproducible
- Bound parser, reference, and code-generation resource use
- Preserve regional ownership and private API metadata


### Below the Line (Out of Scope)

This design focuses on the core requirements above. Adjacent product features are included only when they materially affect architecture, scale, reliability, privacy, or safety.

## The Set Up

### Planning the Approach

Start with the smallest end-to-end version of the api contract and schema registry platform. Define the core state and interface, make one request path correct and durable, then use the deep dives to remove bottlenecks, contain failures, and extend the design across regions.

## Back-of-the-Envelope Estimation

Assume millions of teams, billions of contract versions, large schemas with transitive imports, and a read-heavy workload from builds, gateways, producers, and consumers.

| Resource | Estimate |
| --- | ---: |
| Contract versions | 1B |
| Schema lookups | 10M/second |
| Compatibility checks | Millions/minute |
| Dependency edges | Tens of billions |
| Generated artifacts | Petabytes |
| Runtime validation samples | Billions/day |

Immutable schemas and generated artifacts cache well by digest. Mutable names and release channels remain small pointers with strictly ordered history.

## Contract types

The registry supports different ecosystems without forcing one syntax:

| Contract family | Examples | Important semantics |
| --- | --- | --- |
| HTTP APIs | OpenAPI-like descriptions | Paths, methods, parameters, status responses |
| RPC | Interface and message definitions | Service methods, field numbering, streaming |
| Events | Avro-, JSON-, or protobuf-like schemas | Producer/consumer reader-writer compatibility |
| Async APIs | Topics, channels, messages, bindings | Delivery, ordering, keys, headers |
| Data contracts | Tables, files, streams | Fields, constraints, quality, ownership |

Each parser emits a common intermediate representation while preserving format-specific constructs and original source.

## Defining the Core Entities

```text
Contract {
  contractId, tenantId, namespace, name,
  kind, owner, lifecycle, visibility
}

ContractVersion {
  versionId, contractId, semanticVersion,
  sourceDigest, normalizedDigest, dependencies,
  compatibilityPolicy, createdAt
}

Release {
  releaseId, contractId, channel,
  versionId, generation, state
}

ConsumerBinding {
  consumerId, contractId, supportedVersions,
  deploymentRefs, testRefs, lastObservedAt
}
```

Versions are immutable. Tags such as `production`, `stable`, and `latest` are versioned pointers, never mutable schema bodies.

## High-Level Design

```mermaid
flowchart TB
  Authors[CLI, CI, IDE, and Portal] --> Gateway[Registry API]
  Gateway --> Auth[Ownership and Authorization]
  Auth --> Parse[Sandboxed Parsers]
  Parse --> Normalize[Contract Intermediate Representation]
  Normalize --> Validate[Validation and Compatibility]
  Validate --> Store[(Immutable Contract Store)]
  Store --> Graph[(Dependency and Consumer Graph)]
  Store --> Generate[Artifact Generation]
  Generate --> Artifacts[(SDK and Validator Registry)]
  Store --> Release[Release Orchestrator]
  Release --> Cache[Regional Read Caches]
  Cache --> Producers[Producers, Consumers, and Gateways]
  Telemetry[Build and Runtime Evidence] --> Graph
  Graph --> Validate
```

The write path validates and publishes immutable evidence. The read path serves content-addressed contracts and compiled validators from regional caches.


## Potential Deep Dives

With the core design established, the remaining sections test the decisions that usually matter most in a system-design interview: data distribution, consistency, scaling limits, failure recovery, security, and operational trade-offs.

## Registration workflow

```mermaid
sequenceDiagram
  participant C as CI Client
  participant R as Registry
  participant P as Parser and Validator
  participant G as Dependency Graph
  participant S as Immutable Store
  C->>R: Register source, base version, and idempotency key
  R->>P: Parse in isolated sandbox
  P->>G: Resolve imports and previous version
  G-->>P: Pinned dependency versions and consumers
  P->>P: Validate policy and compatibility
  P->>S: Store source, IR, report, and digests
  S-->>R: Version ID
  R-->>C: Version and validation report
```

Registration does not automatically publish. It creates a candidate version that can move through tests and release channels.

The base version prevents concurrent authors from unknowingly branching from stale production state.

## Parsing and normalization

Parsers run in sandboxes because schemas and generators can be adversarial. Enforce input size, recursion, reference depth, CPU, memory, and output limits.

```mermaid
flowchart LR
  Source[Contract Source] --> Detect[Format and Version Detection]
  Detect --> Parse[Format-Specific Parser]
  Parse --> Resolve[Resolve Pinned References]
  Resolve --> IR[Canonical Intermediate Representation]
  IR --> Digest[Canonical Digest]
```

The intermediate representation captures types, fields, requiredness, defaults, operations, errors, constraints, security, documentation, and extensions.

Canonicalization sorts order-insensitive structures but preserves order where it affects semantics. Logically identical contracts produce the same normalized digest.

## Dependency resolution

Contracts may import shared types, error models, authentication schemes, or other services. Every reference resolves to an immutable version or digest at registration.

Mutable imports such as `common-types:latest` are resolved and pinned. The stored version records the original expression and exact dependency.

```mermaid
flowchart TD
  Root[Root Contract] --> Resolve[Dependency Resolver]
  Resolve --> D1[Dependency Version A]
  Resolve --> D2[Dependency Version B]
  D1 --> D3[Transitive Dependency]
  D2 --> D3
  Resolve --> Cycle{Cycle or Limit?}
  Cycle -->|Yes| Reject[Reject with Reference Path]
  Cycle -->|No| Lock[Immutable Dependency Lock]
```

The resolver rejects cycles not supported by the format and bounds transitive expansion. A dependency update creates a new root version even if root source text did not change.

## Compatibility dimensions

Compatibility depends on direction:

- Backward: new consumer or reader handles data from the old producer
- Forward: old consumer or reader handles data from the new producer
- Full: both directions
- Transitive: compatibility against every version in a protected history

For APIs, define the actor precisely. Server backward compatibility may mean existing clients can still call the new server. Event compatibility may compare new writer data with old readers.

The report states the exact perspective rather than returning an ambiguous `compatible: true`.

## Static compatibility analysis

The analyzer compares normalized graphs and applies format- and policy-specific rules.

```mermaid
flowchart TD
  Old[Baseline IR] --> Diff[Structural and Semantic Diff]
  New[Candidate IR] --> Diff
  Diff --> Rules[Compatibility Rule Engine]
  Rules --> Breaking[Breaking Changes]
  Rules --> Risky[Risky or Ambiguous Changes]
  Rules --> Safe[Compatible Changes]
  Breaking --> Report[Evidence-Backed Report]
  Risky --> Report
  Safe --> Report
```

Common breaking changes include:

- Removing operations, fields, messages, or enum values
- Making optional input required
- Narrowing types, ranges, formats, or constraints
- Reusing serialized field numbers incompatibly
- Changing authentication or error behavior
- Removing accepted response variants
- Changing event keys or partitioning semantics

Rules are versioned. A validation result records analyzer version, policy digest, baseline, and dependency lock.

## Semantic risks

Some changes appear structurally compatible and remain dangerous:

- A field keeps its type but changes units
- An enum value gains a new business meaning
- Sorting or pagination behavior changes
- A previously stable identifier becomes ephemeral
- An event's delivery or ordering semantics change
- A nullable field begins returning empty strings instead

Use semantic annotations, ownership review, examples, consumer tests, and runtime evidence. The platform labels uncertainty; it does not claim static analysis can understand every business contract.

## Consumer graph

The graph links contracts, versions, producers, consumers, code repositories, generated artifacts, environments, topics, gateway routes, and deployments.

```mermaid
flowchart LR
  Contract[Contract Version] --> SDK[Generated SDK]
  SDK --> Consumer[Consumer Build]
  Contract --> Producer[Producer Deployment]
  Producer --> Runtime[Runtime Endpoint or Topic]
  Consumer --> Runtime
  Telemetry[Observed Calls and Messages] --> Consumer
```

Bindings come from explicit registration, build manifests, dependency scanning, gateway telemetry, message subscriptions, and runtime observation.

Observed absence is not proof that no consumer exists. Every impact analysis includes graph coverage and evidence freshness.

## Consumer-driven contract tests

Consumers publish executable expectations against a provider contract. Examples include required fields, status codes, error shapes, event variants, and value constraints.

```mermaid
sequenceDiagram
  participant P as Producer CI
  participant R as Registry
  participant T as Test Runner
  participant C as Consumer Tests
  P->>R: Request validation for candidate version
  R->>C: Resolve applicable consumer test versions
  R->>T: Run tests in isolated environment
  T-->>R: Results, coverage, and artifacts
  R-->>P: Pass, fail, stale, or missing evidence
```

Tests are immutable artifacts tied to consumer version and supported contract range. A stale test from a retired consumer does not block forever; lifecycle policy decides when it stops applying.

Consumer tests complement provider tests and static compatibility. They cannot cover unregistered consumers.

## Sample and traffic replay

Where privacy policy permits, capture redacted or synthetic examples and replay them through candidate validators or provider environments.

Samples reference schema version, capture time, source, transformations, and consent policy. Sensitive values are tokenized or replaced while preserving relevant structure.

Replay results identify validation failures and response differences. They remain evidence, not proof of business correctness.

Runtime payload capture is opt-in, sampled, short-lived, and unavailable to ordinary registry users.

## Contract lifecycle

```mermaid
stateDiagram-v2
  [*] --> Draft
  Draft --> Candidate
  Candidate --> Testing
  Testing --> Preview
  Preview --> Stable
  Stable --> Deprecated
  Deprecated --> Sunset
  Sunset --> Retired
  Testing --> Rejected
  Preview --> RolledBack
```

Lifecycle is separate from semantic version. A version can be immutable while its channel and support status change.

Promotion requires policy checks, compatibility evidence, consumer status, ownership approval, documentation, and generated artifacts.

## Release channels

Channels such as `development`, `preview`, `stable`, and `production` point to immutable versions. Updates use compare-and-swap generations.

```mermaid
flowchart LR
  Candidate[Candidate Version] --> Validate[Validation Bundle]
  Validate --> Preview[Preview Channel]
  Preview --> Canary[Canary Consumers and Producers]
  Canary --> Gate[Health and Compatibility Gate]
  Gate --> Production[Production Channel]
  Gate --> Rollback[Previous Production Version]
```

Consumers can pin a digest, follow a major-version channel, or declare a tested version range. Production runtime should never depend on an unqualified `latest` pointer.

## Semantic versioning

The registry can recommend a version increment from the compatibility diff, but policy owns the meaning of major, minor, and patch.

Version numbers do not replace compatibility checks. A major version may still require migration coordination, and a patch release can accidentally break clients.

Prevent reusing or overwriting a published version number. Build metadata and content digest distinguish reproducible artifacts.

## Breaking-change workflow

Some breaking changes are necessary. The workflow includes:

1. Identify impacted consumers and graph coverage.
2. Publish a new major or parallel contract.
3. Provide migration documentation and generated adapters.
4. Set deprecation and sunset milestones.
5. Track consumer readiness and runtime use.
6. Block new adoption of the old contract.
7. Drain remaining traffic or subscriptions.
8. Retire only after policy and exceptions permit.

```mermaid
flowchart TD
  Breaking[Breaking Candidate] --> Impact[Consumer Impact Analysis]
  Impact --> Parallel[Publish Parallel Version]
  Parallel --> Migrate[Consumer Migration Tracking]
  Migrate --> Observe[Runtime Usage and Error Evidence]
  Observe --> Ready{Retirement Criteria Met?}
  Ready -->|No| Extend[Time-Bounded Exception]
  Ready -->|Yes| Sunset[Sunset Old Version]
```

Exceptions have owner, consumers, reason, compensating controls, and expiry. They do not silently redefine the change as compatible.

## Deprecation and sunset

Deprecation metadata specifies replacement, migration guide, announcement time, support deadline, and expected sunset.

The platform notifies owners through code checks, portal alerts, issue trackers, and deployment gates. Runtime telemetry estimates remaining use, while acknowledging that incomplete observation can miss clients.

At sunset, gateways may reject old requests, event producers may stop publishing old schemas, or consumers may be disconnected. Enforcement belongs to the runtime system using signed registry policy, not to documentation alone.

## Code generation

Generators produce typed clients, servers, validators, models, documentation, mocks, fixtures, and gateway configuration.

```mermaid
flowchart LR
  Version[Immutable Contract and Dependency Lock] --> Build[Hermetic Generator Build]
  Generator[Signed Generator Version] --> Build
  Build --> Scan[Scan and Test Artifacts]
  Scan --> Sign[Sign Provenance and Artifacts]
  Sign --> Registry[(Generated Artifact Registry)]
```

Generation is hermetic: no undeclared network access, pinned toolchain, bounded resources, and deterministic inputs. Artifacts include provenance linking contract digest, generator digest, flags, and output digest.

Tenant templates and plugins run in isolation. Generated code is scanned before publication.

## Runtime schema lookup

Event producers and consumers often need schema resolution by compact ID. The registry assigns an immutable ID to a content digest within a tenant or trust domain.

Regional caches serve ID-to-schema and digest-to-schema lookups. Clients cache immutable schemas locally and include schema IDs in message headers.

```mermaid
sequenceDiagram
  participant P as Producer
  participant C as Local Schema Cache
  participant R as Regional Registry Cache
  participant B as Broker
  P->>C: Resolve production schema version
  alt Cache miss
    C->>R: Fetch by immutable ID
    R-->>C: Signed schema and policy metadata
  end
  P->>P: Validate and serialize payload
  P->>B: Message with schema ID
```

Mutable channel resolution happens during deployment or controlled refresh, not for every message.

## Runtime validation

Validation modes include:

- Enforce: reject invalid payloads
- Observe: allow and emit violation telemetry
- Sample: validate a bounded percentage
- Producer only or consumer only
- Edge or gateway validation

Compiled validators are immutable, signed, and loaded locally. They enforce size, depth, recursion, and execution limits.

Runtime validation must not become a mandatory network call to the registry. If a required validator is absent, behavior follows explicit service policy rather than defaulting to allow.

## Gateway and broker integration

API gateways consume route, authentication, request, response, and deprecation artifacts. Brokers consume topic-schema policy, subject naming, accepted versions, and compatibility mode.

Runtime systems report active contract version, validation errors, observed producer and consumer relationships, and traffic counts back to the graph.

The registry never assumes that publishing a contract changed runtime. Deployment evidence confirms which generation is active.

## Contract search and discovery

Search indexes names, operations, fields, descriptions, owners, tags, lifecycle, examples, consumers, and dependencies.

Access policy applies before result counts, suggestions, and snippets. Private API existence may itself be sensitive.

Ranking favors stable, owned, documented, actively deployed contracts over abandoned or deprecated duplicates. Search results show channel, latest compatible versions, ownership, and freshness of consumer evidence.

## Ownership and governance

Every contract has a producer owner, technical steward, support contact, and domain. Ownership can come from repository metadata, service catalogs, or manual assignments with expiry.

Policy may require:

- Approved naming and documentation
- Authentication and authorization declarations
- Data classification and retention annotations
- Error and pagination standards
- Defined availability and deprecation policy
- Consumer impact review for protected APIs

Governance checks are versioned and produce precise evidence rather than subjective pass or fail messages.

## Security and privacy

Protect the platform with:

- Tenant and namespace isolation in every key, cache, graph, and artifact
- Short-lived publisher, generator, and runtime credentials
- Signed versions, validators, generators, and release pointers
- Field-level access for sensitive schemas and examples
- No secret values in schemas, examples, logs, or generated fixtures
- Sandboxed parsing, code generation, tests, and replay
- Tamper-evident publish, approval, exception, and retirement events
- Regional storage and processing for restricted metadata

Schema descriptions and examples frequently contain accidental credentials or personal data. Scan and reject them before publication.

## Multi-region design

Contract writes have one authoritative home cell per tenant or namespace. Immutable versions and artifacts replicate to permitted read regions.

```mermaid
flowchart TB
  Directory[Global Tenant and Namespace Directory] --> Home[Home Write Cell]
  Home --> Log[(Ordered Contract Change Log)]
  Log --> A[Regional Read Cache A]
  Log --> B[Regional Read Cache B]
  Store[(Replicated Immutable Store)] --> A
  Store --> B
  ClientsA[Builds and Runtimes A] --> A
  ClientsB[Builds and Runtimes B] --> B
```

Release pointer updates use fenced generations. During control-plane failure, regions continue serving immutable published versions and compiled validators.

Restricted contracts replicate only where policy allows. Cross-region consumers can receive minimized signed compatibility claims rather than full private schemas.

## Caching

Immutable versions, dependency locks, validation reports, and generated artifacts cache by digest with long lifetimes. Mutable channel pointers use short leases and generation-aware invalidation.

Negative lookup caches are short-lived because a contract may be published moments later. Authorization scope is part of every cache key.

Clients pin validators and schemas required for their deployed version, allowing operation through registry outages without accepting unknown contracts.

## Reliability and degradation

| Failure | Safe behavior |
| --- | --- |
| Write control plane unavailable | Continue serving published immutable versions |
| Parser worker fails | Retry in isolation; do not publish partial IR |
| Compatibility analyzer unavailable | Preserve candidate but block protected promotion |
| Generator backlog grows | Publish contract only if policy allows missing artifacts |
| Regional cache unavailable | Use local immutable caches or another permitted region |
| Consumer graph lags | Mark impact analysis incomplete rather than claim no consumers |
| Runtime telemetry stops | Keep contracts available and flag deployment evidence stale |
| Signing service unavailable | Accept drafts but do not publish unsigned releases |

Build-time and runtime reads have independent capacity from expensive generation and replay work.

## Observability and service objectives

Track:

- Registration, parse, validation, and publication latency
- Syntax, policy, compatibility, and test failure rates
- Dependency depth, fan-out, cycles, and cache hits
- Consumer graph coverage and stale bindings
- Generated artifact success, provenance, and adoption
- Channel generation and regional replication lag
- Runtime schema lookup, validator cache, and violation rates
- Deprecation age, remaining consumers, and exception expiry
- Cross-tenant authorization and cache-isolation failures

Suggested objectives include 99.999% published-schema read availability, p99 regional immutable lookup below 20 milliseconds, 99% of published generations visible in connected regions within ten seconds, and zero mutation of a published contract version.

Compatibility accuracy is measured with curated breaking and non-breaking corpora plus real incidents. A fast analyzer that misses common breaks is not healthy.

## Design Trade-offs

### Central registry versus repository ownership

Repositories support code review and local workflow. A central registry gives immutable identity, dependency analysis, discovery, and runtime distribution. Integrate both while making the registry authoritative for published versions.

### Strict governance versus delivery speed

Universal manual approval slows safe changes and encourages bypass. Automate deterministic checks and reserve human review for semantic risk, high-impact APIs, and exceptions.

### Static compatibility versus runtime evidence

Static analysis is fast and complete over declared syntax. Runtime evidence reveals real use but is incomplete and arrives late. Use both and expose coverage.

### Rich schemas versus stable interoperability

Format-specific features increase expressiveness and reduce portability. Preserve native semantics while providing a common governance layer, not a lowest-common-denominator schema language.

### Runtime validation versus latency

Full validation catches errors and consumes CPU. Compile locally, sample low-risk paths, and enforce strongly at trust boundaries and high-impact operations.

## Evolution path

1. Start with immutable schema storage, IDs, syntax validation, and regional read caches.
2. Add compatibility checks, release channels, code generation, and CI integrations.
3. Introduce consumer bindings, contract tests, runtime evidence, and deprecation workflows.
4. Expand to multiple formats, gateway and broker policy, regional cells, and access-aware discovery.
5. Mature with semantic annotations, replay, migration simulation, generated adapters, and continuous compatibility probes.

## Final Design Recap

The platform stores contracts, dependencies, reports, and generated artifacts as immutable content-addressed versions. Sandboxed parsers normalize format-specific sources into a common intermediate representation, while versioned analyzers evaluate directional compatibility and semantic risk. Release channels move tested versions through preview and production without mutating published content.

A dependency and consumer graph combines declared bindings, build manifests, tests, deployments, and runtime observation to make impact visible without pretending coverage is perfect. Signed schemas and validators replicate to regional caches so producers, consumers, gateways, and brokers continue operating during control-plane outages. The result is a contract platform that lets interfaces evolve quickly while making breakage, uncertainty, ownership, and migration obligations explicit.
