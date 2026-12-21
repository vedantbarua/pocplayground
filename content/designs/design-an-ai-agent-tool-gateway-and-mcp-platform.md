---
number: 102
title: Design an AI Agent Tool Gateway and MCP Platform
summary: Build a governed platform where AI agents discover tools, obtain scoped authorization, execute through protocol adapters, and produce auditable, idempotent results.
category: Machine learning systems
date: "December 21, 2026"
readTime: 24 min read
scale: 10M registered tools · 500K calls/second · 50K enterprise tenants
---

## Understanding the Problem

### What is an AI Agent Tool Gateway and MCP Platform?

An AI agent becomes useful when it can act on external systems: search documents, query databases, create tickets, send messages, modify code, or initiate business workflows. Connecting every agent directly to every API creates duplicated adapters, inconsistent authorization, leaked credentials, weak audit trails, and dangerous side effects.

An agent tool gateway provides one governed boundary between agents and tools. It maintains a registry of tool definitions, filters discovery by identity and policy, translates a common invocation contract into provider-specific protocols, enforces approval and authorization, isolates execution, and records an auditable outcome.

Model Context Protocol, or MCP, provides a standard way for clients and servers to exchange tool, resource, and prompt capabilities. The platform in this design supports MCP while recognizing that a production enterprise needs more than protocol compatibility. It also needs lifecycle management, tenancy, credential brokerage, rate limits, schema validation, policy enforcement, idempotency, observability, and safe rollout.

The most important boundary is authority. A model may propose a tool call, but it never receives ambient credentials and never decides whether the action is authorized. The gateway verifies the user, agent, tenant, tool, arguments, and required approval before execution.

### Core Functional Requirements

- Register MCP servers and native HTTP, gRPC, database, or event-based connectors
- Discover tools and resources permitted for the current user and agent
- Return compact, versioned tool schemas suitable for model context
- Establish and manage MCP client-to-server sessions
- Validate tool arguments against registered schemas
- Resolve user-delegated or service credentials without exposing secrets to models
- Enforce tenant policy, scopes, risk levels, rate limits, and approval requirements
- Execute read and write operations with deadlines and cancellation
- Guarantee idempotent behavior for retried side-effecting requests where supported
- Stream progress and structured results to agents
- Scan and constrain tool output before it re-enters model context
- Support tool versioning, health checks, gradual rollout, and deprecation
- Preserve complete audit records for discovery, authorization, and execution
- Offer a sandbox for testing untrusted or newly registered tools

### Core Non-Functional Requirements

- Sustain 500,000 tool calls per second at peak
- Keep gateway overhead below 50 milliseconds at p95, excluding tool latency
- Provide 99.99% availability for discovery and 99.95% for execution
- Prevent cross-tenant credential or data exposure
- Enforce at most one committed side effect per logical action when the tool supports idempotency
- Propagate cancellation within one second
- Make registry changes visible within 30 seconds
- Support regional data residency and private network tools
- Contain a compromised tool server without compromising the control plane
- Retain tamper-evident audit history for regulated actions

### Below the Line (Out of Scope)

The gateway does not decide the agent's business goal, train models, or implement every downstream business API. It does not make an inherently non-idempotent third-party service exactly once. It can prevent duplicate gateway execution and pass stable keys, but the downstream system must participate in idempotency.

## The Set Up

### Planning the Approach

Start with a registry, a stateless invocation API, JSON-schema validation, and one protocol adapter. Add policy and credential brokerage before supporting write tools. Introduce sessions, streaming, approval workflows, private connectivity, and sandbox execution after the core authorization path is correct.

Separate the control plane from the data plane. The control plane manages tool metadata, schemas, policy, credentials references, versions, and health. The data plane handles discovery and invocation at high throughput using cached, signed configuration snapshots. A control-plane outage must not erase already approved runtime configuration.

Model every invocation as a state machine. This makes approval, retries, cancellation, and partial failures explicit instead of scattering booleans through gateway services.

## Back-of-the-Envelope Estimation

Assume 50,000 enterprise tenants with an average of 200 registered capabilities, producing 10 million tool versions. At 200 million agent turns per day and 2.5 tool calls per turn, the platform processes 500 million calls per day, approximately 5,800 per second on average and up to 500,000 per second during concentrated enterprise peaks.

If each audit record averages 4 KB after compression, invocation metadata produces roughly 2 TB per day before replicas. Large tool results belong in short-lived object storage rather than the audit database.

| Resource | Estimate |
| --- | ---: |
| Registered tool versions | 10M |
| Peak discovery requests | 1M/second |
| Peak tool invocations | 500K/second |
| Concurrent streaming calls | 5M |
| Audit data | 2 TB/day |
| Private connector sessions | 2M |
| Registry update rate | 10K/second |

Discovery volume can exceed invocation volume because agents repeatedly request available schemas. Cache discovery responses by tenant, principal, agent policy, and registry epoch. Tool results are usually not cacheable because they depend on user identity, mutable state, and side effects.

## API and Protocol Contract

The agent first requests an allowed capability view:

```http
POST /v1/tool-discovery
Authorization: Bearer <agent-session-token>
```

```json
{
  "conversation_id": "conv_91",
  "intent": "create an incident for a failed checkout deployment",
  "requested_capabilities": ["incident.read", "incident.write"]
}
```

The gateway returns stable tool IDs, compact descriptions, argument schemas, risk metadata, and version tokens. It does not return credentials or tools the principal cannot use.

Invocation uses a gateway-generated action ID and a client idempotency key:

```http
POST /v1/tools/incident.create/invocations
Idempotency-Key: conv_91_action_04
```

```json
{
  "tool_version": "2026-12-15.3",
  "arguments": {
    "service": "checkout",
    "severity": "SEV2",
    "summary": "Deployment health checks are failing"
  },
  "approval_token": "appr_7f2"
}
```

The response may be synchronous or a stream of `accepted`, `approval_required`, `progress`, `result`, and `failed` events. Every event has a monotonically increasing sequence so clients can reconnect.

For MCP servers, the adapter maps this internal contract to protocol initialization, capability negotiation, tool listing, tool calls, resource reads, cancellation, and progress notifications. The internal identity and policy contract remains stable if the external protocol evolves.

## High-Level Design

```mermaid
flowchart LR
    A[AI agents] --> E[Gateway edge]
    E --> D[Discovery service]
    E --> I[Invocation orchestrator]
    D --> R[Tool registry]
    D --> P[Policy engine]
    I --> P
    I --> C[Credential broker]
    I --> Q[Execution queues]
    Q --> X[Protocol adapters]
    X --> M[MCP servers]
    X --> N[Native APIs and services]
    X --> S[Sandbox workers]
    I --> U[Approval service]
    I --> O[Audit and observability]
```

The edge authenticates agent sessions, applies coarse rate limits, and routes by region. Discovery joins registry metadata with identity and policy to produce a least-privilege capability view. The invocation orchestrator owns the durable action state machine. Credential brokers mint short-lived delegated credentials. Protocol adapters isolate wire-level differences and tool failures.

Execution workers are separated by trust and network zone. Public SaaS tools, tenant-private connectors, database tools, and untrusted code tools should not share the same runtime or credentials.

## Potential Deep Dives

The main interview depth comes from tool discovery at scale, schema lifecycle, MCP session management, authorization, credential delegation, approval, exactly-once business behavior, execution isolation, untrusted output, backpressure, and regional failure recovery.

## Registry and Tool Lifecycle

The registry stores immutable tool versions rather than mutating a live definition.

| Field | Purpose |
| --- | --- |
| Tool ID and version | Stable identity and reproducibility |
| Input and output schema | Validation and model contract |
| Description and examples | Discovery and model selection |
| Owner and tenant | Accountability and isolation |
| Risk class | Approval and sandbox policy |
| Required scopes | Authorization input |
| Endpoint and protocol | Adapter routing |
| Idempotency capability | Retry behavior |
| Data classification | Residency and logging policy |
| Timeouts and limits | Runtime containment |

Registration runs validation, schema linting, ownership verification, endpoint checks, and security review based on risk. A read-only search tool may publish automatically. A payment or deletion tool requires manual approval and sandbox tests.

Versions move through `DRAFT`, `VERIFIED`, `CANARY`, `ACTIVE`, `DEPRECATED`, and `REVOKED`. Existing conversations may pin a compatible version for reproducibility. Security revocation overrides pinning immediately.

Descriptions are executable security surface because they influence model behavior. Treat description changes like code, review them, and defend against instructions that try to override platform policy or solicit unrelated secrets.

## Discovery and Context Efficiency

Sending thousands of schemas to a model wastes tokens and reduces tool-selection accuracy. Discovery is a retrieval problem constrained by authorization.

First filter by tenant, principal scopes, agent allowlist, environment, region, and tool health. Then rank the remaining tools using requested capabilities, semantic intent, recent successful use, and application configuration. Return a small candidate set, typically 10 to 30 tools.

The gateway may return a summary first and fetch the full schema only after selection. Tool IDs and parameter names remain stable; descriptions can be compressed for smaller context windows.

Cache the allowed capability view with a short TTL and a registry-policy epoch. Permission revocation publishes an invalidation event and is also enforced again at invocation time. Discovery authorization alone is never sufficient because permissions can change between listing and execution.

## MCP Session Management

MCP supports stateful connections and capability negotiation. The gateway terminates client sessions and maintains pooled or dedicated server sessions depending on server semantics.

```mermaid
sequenceDiagram
    participant A as Agent
    participant G as Gateway
    participant P as Policy engine
    participant C as Credential broker
    participant M as MCP server
    A->>G: Discover permitted tools
    G->>P: Filter capabilities
    G-->>A: Versioned tool schemas
    A->>G: Invoke tool with action ID
    G->>P: Authorize arguments and risk
    G->>C: Mint scoped credential
    G->>M: MCP call with deadline
    M-->>G: Progress and result
    G-->>A: Sanitized structured outcome
```

Session state includes negotiated protocol version, server capabilities, tenant, principal reference, connection health, and expiry. Do not place bearer secrets in reusable session metadata. A short-lived credential is attached only when calling the server.

Stateless servers can share connection pools. Servers with user-specific state need sessions partitioned by tenant and principal. Pools enforce maximum age, idle timeout, and health probes. A protocol adapter circuit breaker stops sending work to unhealthy endpoints.

## Identity, Authorization, and Credential Brokerage

Three identities participate:

1. The human or service principal requesting the action
2. The agent application proposing the action
3. The gateway workload executing the call

Policy considers all three. An authorized user should not automatically grant every agent access, and an approved agent should not act outside the current user's permissions.

The agent session token includes tenant, principal, application, conversation, authentication strength, and a narrow audience. It does not contain downstream credentials.

The credential broker exchanges identity for a short-lived, tool-specific credential. Preferred approaches are OAuth token exchange, workload identity federation, delegated service tokens, or tenant-hosted connectors. Stored API keys are a last resort and remain encrypted inside the broker.

Policy evaluates tool ID, version, arguments, resource scope, data classification, time, environment, device trust, and recent approvals. Argument-aware authorization matters: permission to use `database.query` does not imply permission to query every table.

## Approval and High-Risk Actions

Risk classes determine whether an invocation may execute immediately:

- Read-only, low-sensitivity tools can run automatically
- Reversible writes may require policy or session-level approval
- External communication, financial actions, deletion, and permission changes require explicit confirmation
- Prohibited actions never run, even with user confirmation

The approval screen shows the exact tool, important arguments, affected resource, expected side effect, and expiry. The signed approval token binds principal, action ID, tool version, argument hash, and expiry. Changing any argument invalidates approval.

Approval is not a generic "allow agent" button. Broad, indefinite approval creates ambient authority and makes prompt injection more dangerous.

## Invocation State Machine

```mermaid
stateDiagram-v2
    [*] --> Received
    Received --> Validated
    Validated --> ApprovalPending
    Validated --> Authorized
    ApprovalPending --> Authorized
    ApprovalPending --> Rejected
    Authorized --> Queued
    Queued --> Running
    Running --> Succeeded
    Running --> Failed
    Running --> Unknown
    Queued --> Cancelled
    Unknown --> Reconciling
    Reconciling --> Succeeded
    Reconciling --> Failed
```

`UNKNOWN` is essential. If a downstream request times out after transmission, the gateway cannot assume it failed. Retrying a non-idempotent action could duplicate the side effect. The reconciler queries downstream status using the action ID or escalates for manual resolution.

Every transition uses optimistic versioning. A durable action record stores input hash, policy decision, approval, credential reference, attempt history, and final outcome. Sensitive arguments may be encrypted or tokenized rather than stored in plaintext.

## Validation and Argument Safety

Validate model-produced arguments before authorization and again before dispatch. JSON Schema covers types, required properties, ranges, formats, and unknown fields. Additional validators enforce business rules and resource constraints.

Do not construct SQL, shell commands, URLs, or file paths through string concatenation. High-risk adapters parse arguments into typed internal commands. URL tools enforce scheme, hostname allowlists, DNS resolution policy, redirect limits, and private-address blocking to prevent server-side request forgery.

Limit payload size, nesting depth, array length, and string length before parsing expensive structures. Normalize Unicode and canonicalize resources before policy checks so alternate representations cannot bypass rules.

## Idempotency and Retry Semantics

The gateway deduplicates on tenant, tool version, and idempotency key. The first request creates an invocation record; concurrent duplicates receive the same action reference. Reusing a key with different arguments is rejected.

For idempotent tools, retries use exponential backoff with jitter and the same downstream key. For non-idempotent tools without status lookup, the gateway does not automatically retry after an ambiguous timeout.

Exactly-once business behavior requires cooperation:

- The gateway durably records the logical action
- The adapter passes a stable idempotency key
- The downstream service atomically stores that key with the side effect
- Retries return the original result

Without the final two properties, the gateway can offer at-most-once dispatch but cannot prove exactly-once effect.

## Execution Isolation and Private Connectivity

Tools run in different trust zones. Protocol adapters should be small and hardened. Untrusted code runs in ephemeral sandboxes with CPU, memory, wall-time, filesystem, and network limits. Egress is deny-by-default and opened only to declared destinations.

Enterprise private tools use outbound connectors deployed in the tenant network. The connector establishes a mutually authenticated tunnel to the gateway and pulls signed work; the platform does not require inbound firewall access. Connector identity, tenant, environment, and allowed tools are bound in certificates and policy.

Secrets are injected immediately before execution, kept out of model-visible payloads, redacted from logs, and destroyed with the worker. Workers use separate identities per trust zone and cannot access registry administration.

## Handling Tool Output as Untrusted Data

Tool output can contain malicious instructions, secrets, huge payloads, malformed data, or links to internal resources. A successful tool call is not automatically safe model context.

The adapter validates output schema, enforces size limits, scans for sensitive data, strips active content, and stores large artifacts out of band. The agent receives a structured summary and opaque artifact reference when appropriate.

The context wrapper labels results as data and preserves provenance: tool, version, invocation, timestamp, and resource. Tool text cannot grant new permissions, register tools, change system instructions, or trigger another call without returning through the orchestrator and policy path.

## Rate Limiting, Backpressure, and Fairness

Apply limits at tenant, principal, agent, tool, and downstream endpoint levels. A global limit protects the gateway; per-tenant limits prevent noisy neighbors; tool limits protect fragile dependencies.

Admission control considers request count, expected duration, payload size, and cost class. Long-running tools use separate queues so they do not block interactive reads. Weighted fair queuing allocates capacity across tenants while allowing purchased or critical-service reservations.

When overloaded, reject before obtaining credentials or creating downstream work. Return a typed retryable error and `retry_after`. Do not queue unbounded requests because stale tool actions can execute after the user no longer wants them.

## Caching

Safe caches include registry metadata, compiled schemas, policy bundles, discovery views, server capability negotiation, and public read-only results with explicit freshness rules.

Never cache write results by arguments alone. Idempotency storage is not a general result cache. User-specific reads must include identity, permissions, tenant, tool version, and relevant resource version in the key.

Registry and policy caches use signed snapshots and monotonic epochs. Emergency revocation is pushed to data-plane nodes and checked against a small deny list even if the normal snapshot is older.

## Reliability, Failure Handling, and Recovery

Deploy stateless edge and discovery services across zones. Invocation state and idempotency records use a replicated regional database. Queues isolate downstream tools and absorb short bursts, but action deadlines prevent stale execution.

Circuit breakers operate per tool endpoint and region. Bulkheads separate trust zones and high-volume tenants. Health combines transport probes with synthetic tool checks because a server can accept connections while its dependency is broken.

If policy or credential services are unavailable, write operations fail closed. Previously cached low-risk read policy may continue for a short bounded interval. Approval verification always requires trusted keys and revocation state.

Cross-region failover respects residency. A tool invocation is routed to the region containing its action record and credential authority. Active-passive ownership or globally fenced leases prevent two regions from executing the same action. Audit events use an outbox so committed state transitions are eventually published even after a crash.

## Multi-Tenancy and Data Isolation

Every registry row, cache key, queue message, object reference, metric context, and audit record carries tenant identity. Data access layers require tenant scope rather than accepting an optional filter.

Large or regulated tenants can receive dedicated execution pools, encryption keys, indexes, and regional stores. Shared control-plane metadata contains no raw tool results or credentials.

Tool publishers and tool consumers are distinct roles. Publishing a connector does not grant permission to invoke it, and invoking it does not grant access to edit its schema or endpoint.

## Observability and Audit

Metrics include discovery latency and cache hit rate, calls by tool and outcome, policy denials, approval conversion, queue wait, execution latency, timeout and unknown rates, retries, circuit state, credential-mint failures, sandbox violations, result size, and cost.

Distributed traces connect the agent turn, gateway action, policy decision, credential exchange, adapter span, and downstream request. Logs reference action and tool IDs but never bearer credentials or unrestricted arguments.

The audit trail records who proposed the action, who approved it, which policy and tool versions were used, the canonical argument hash, credential type, execution attempts, and final effect reference. Append-only storage and periodic signed checkpoints make tampering detectable.

## Security Threat Model

The platform must defend against:

- Prompt injection causing unauthorized tool selection
- Malicious tool descriptions manipulating the model
- Schema substitution between discovery and execution
- Confused-deputy use of the gateway's identity
- Credential theft from logs, memory, or tool servers
- Server-side request forgery through URL tools
- Result-based prompt injection
- Cross-tenant cache or session leakage
- Replay of approval tokens or tool calls
- Compromised connectors and dependency supply chains

Pin tool version and schema hash in every action. Bind approvals and credentials to that action. Use short expiry, narrow audience, mutual authentication, network segmentation, signed artifacts, dependency scanning, and rapid revocation.

## Testing Strategy

Unit tests cover schema validation, canonical argument hashing, policy evaluation, state transitions, retry classification, and result sanitization. Property tests generate nested payloads and assert size, depth, and normalization limits always hold.

Contract suites verify every adapter against protocol fixtures and malformed servers. MCP compatibility tests exercise initialization, capability negotiation, listing, invocation, progress, cancellation, and version fallback.

Integration tests use fake credential issuers, policy services, approval flows, and downstream tools. Inject timeouts before dispatch, after dispatch, and after downstream commit. Confirm reconciliation never guesses an outcome.

Concurrency tests submit thousands of identical idempotency keys and assert one logical action. Security tests attempt cross-tenant access, token replay, schema swapping, SSRF, prompt injection in results, oversized payloads, and connector impersonation.

Load tests model a hot tool, a noisy tenant, long streams, registry invalidation, and a regional failover. Canary tool versions receive synthetic and limited production traffic before activation.

## Design Trade-offs

### Direct agent connections vs a gateway

Direct connections reduce latency and platform complexity but distribute credentials and policy across every agent. A gateway adds one network hop while centralizing governance, audit, and protocol adaptation.

### Stateful sessions vs stateless invocation

Stateful MCP sessions support negotiated capabilities and efficient streaming. Stateless invocation is simpler to scale and recover. Keep authoritative action state durable and treat connections as replaceable transport state.

### Central execution vs tenant connectors

Central workers are operationally efficient but cannot always reach private systems or satisfy residency. Tenant connectors preserve network boundaries at the cost of fleet management and version skew.

### Rich discovery vs minimal context

More tool descriptions increase recall but consume tokens and confuse selection. Retrieve a small authorized candidate set and load full schemas only when required.

### Automatic retries vs duplicate risk

Retries improve availability for reads and idempotent writes. They can duplicate ambiguous non-idempotent actions. Retry policy must derive from declared and verified tool semantics.

## Interview Discussion Summary

A production AI tool platform is an identity, policy, and execution system that happens to speak agent protocols. MCP standardizes interoperability, but the platform must add the guarantees enterprises depend on.

The central ideas are:

- Separate control-plane registration from high-throughput execution
- Filter discovery by authorization and repeat authorization at invocation
- Never expose downstream credentials to models
- Bind tool version, arguments, approval, and policy to one durable action
- Treat every side effect as an explicit state machine with an `UNKNOWN` outcome
- Require downstream cooperation for exactly-once business behavior
- Isolate tools by trust zone and use outbound connectors for private networks
- Treat tool descriptions and outputs as untrusted content
- Bound queues, execution, output, credentials, and context size
- Preserve versioned, tamper-evident audit evidence

The design succeeds when an agent can use thousands of changing tools without receiving ambient authority, and when operators can explain exactly why every consequential action was allowed and what effect it produced.
