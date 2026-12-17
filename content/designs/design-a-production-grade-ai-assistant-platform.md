---
number: 100
title: Design a Production-Grade AI Assistant Platform
summary: Build a reliable AI system that combines model inference, retrieval, tool execution, memory, safety, evaluation, observability, and cost controls behind one scalable platform.
category: Machine learning systems
date: "December 17, 2026"
readTime: 20 min read
scale: 100M conversations/day · 1M model requests/minute · 10 PB governed knowledge
---

## Understanding the Problem

### What is a Production-Grade AI Assistant Platform?

An AI assistant platform turns a probabilistic foundation model into a dependable product. A model can generate text, but a production assistant must also understand identity and permissions, find current private knowledge, call tools safely, preserve conversational context, stream responses, recover from partial failures, control cost, and prove that new versions are better before deployment.

The core challenge is that model output is nondeterministic while the surrounding system must provide deterministic guarantees. The platform cannot promise that every answer is correct. It can guarantee which data the model may read, which tools it may call, how side effects are approved, how requests are isolated, how versions are evaluated, and how failures are contained.

This design supports general assistants for customer support, employee productivity, engineering, and workflow automation. It treats prompts, retrieval policies, models, tools, and safety rules as versioned production dependencies rather than strings hidden in application code.

### Core Functional Requirements

- Accept multi-turn text requests and stream responses
- Route requests across models based on capability, latency, cost, and policy
- Retrieve permission-filtered knowledge with citations
- Execute approved tools through typed contracts
- Require confirmation before high-impact side effects
- Preserve bounded conversation state and durable user memory
- Support structured output for application workflows
- Apply input, retrieval, tool, and output safety controls
- Record traces that explain prompts, evidence, model calls, and tool decisions
- Evaluate model, prompt, retrieval, and policy changes before release
- Support tenant-specific configuration and strict data isolation
- Degrade gracefully when models, indexes, or tools are unavailable

### Core Non-Functional Requirements

- First streamed token below 800 milliseconds at p95 for simple requests
- End-to-end completion below 8 seconds at p95 for ordinary requests
- At least 99.95% availability for the assistant API
- No cross-tenant data exposure
- At most one committed side effect for each approved tool action
- Reproducible traces for incident analysis and offline evaluation
- Bounded token, latency, and monetary budgets per request
- Regional data residency and configurable retention
- Capacity for one million model requests per minute at peak

The system optimizes usefulness subject to safety, latency, and cost constraints. A more capable answer that violates permissions or exceeds a request deadline is not a successful answer.

### Below the Line (Out of Scope)

Training a frontier foundation model from scratch is out of scope. The platform may fine-tune smaller models and build embeddings, but it primarily orchestrates existing hosted or self-managed models. Voice rendering, avatar generation, and specialized robotics are also excluded unless they affect the core request lifecycle.

## The Set Up

### Planning the Approach

Start with a stateless chat API calling one model. Add a durable conversation store, then retrieval, tools, safety, and evaluation as independently versioned subsystems. Keep the orchestrator explicit: it owns budgets and state transitions while models propose actions. This separation makes the system testable and prevents a model response from becoming an unchecked control plane.

The most important design boundary is between reasoning and authority. The model may decide that issuing a refund is useful. Only the policy layer and tool service decide whether the current user may issue it, whether confirmation is required, and whether the operation has already committed.

## Back-of-the-Envelope Estimation

Assume 100 million conversations per day with eight user turns per conversation. That produces 800 million turns per day, approximately 9,300 turns per second on average, and close to 100,000 turns per second at a ten-times peak.

Each turn causes an average of 1.8 model calls because some requests need planning, tool use, or answer synthesis. Peak model traffic is therefore roughly 180,000 calls per second, or more than one million calls per minute when batching and background workloads are included.

| Resource | Estimate |
| --- | ---: |
| Peak user turns | 100K/second |
| Peak model calls | 180K/second |
| Average input context | 8K tokens |
| Average generated output | 700 tokens |
| Retrieval queries | 60K/second |
| Tool calls | 20K/second |
| Trace events | 2M/second |
| Governed source data | 10 PB |

At 180,000 model calls per second and 8,700 total tokens per call, naive processing would exceed 1.5 billion tokens per second. Prompt caching, smaller routing models, retrieval compression, bounded history, and request classification are economic requirements, not optional optimizations.

## API and Request Contract

The public API accepts a stable conversation ID, an idempotency key, client capabilities, and an explicit interaction mode.

```http
POST /v1/conversations/{conversation_id}/turns
Idempotency-Key: 8f11...
```

```json
{
  "message": "Compare our Q4 revenue with the plan and draft a summary",
  "mode": "assist",
  "response_format": "markdown",
  "allowed_tools": ["analytics.query", "documents.create"],
  "client_context": { "locale": "en-US", "timezone": "America/Chicago" }
}
```

The response is a server-sent event stream. Events include accepted, retrieval_started, token_delta, citation, tool_approval_required, tool_result, completed, and failed. Each event has a monotonically increasing sequence number so clients can reconnect and resume without duplicating text.

The API does not accept arbitrary system prompts or unrestricted tool definitions from ordinary clients. Those are registered, reviewed, and versioned platform resources.

## High-Level Design

```mermaid
flowchart LR
    U[Client applications] --> E[Edge authentication and rate limits]
    E --> O[AI orchestrator]
    O --> C[Context builder]
    C --> M[Model gateway]
    C --> R[Retrieval platform]
    O --> T[Tool execution service]
    O --> S[Safety and policy engine]
    O --> V[Conversation and memory stores]
    M --> P[Model providers and GPU clusters]
    R --> K[Governed knowledge indexes]
    T --> B[Business systems]
    O --> X[Trace and evaluation pipeline]
```

The edge authenticates the caller and resolves tenant policy. The orchestrator runs a bounded state machine. The context builder assembles only the information needed for the current step. The model gateway hides provider-specific APIs and applies routing policy. Retrieval and tools remain outside the model boundary and enforce their own authorization.

Every request receives a trace ID and an immutable configuration snapshot containing model version, prompt version, retrieval policy, tool registry, safety policy, and experiment assignment. This snapshot makes behavior explainable after those resources change.

## Potential Deep Dives

With the core design established, the remaining sections test the decisions that matter in a senior system-design interview: orchestration, inference, retrieval quality, side-effect safety, memory, evaluation, cost, and regional failure recovery.

## Orchestration as a Bounded State Machine

An open-ended loop that repeatedly asks a model what to do can run forever, spend unbounded money, or repeatedly call a destructive tool. Represent execution as a state machine with explicit limits.

```text
RECEIVED -> CLASSIFIED -> CONTEXT_READY -> GENERATING
GENERATING -> TOOL_PROPOSED -> POLICY_CHECKED -> TOOL_RUNNING
TOOL_RUNNING -> GENERATING
GENERATING -> COMPLETED
any state -> FAILED | TIMED_OUT | CANCELLED
```

The request budget includes deadline, maximum model calls, maximum generated tokens, maximum tool calls, and monetary ceiling. Each transition consumes budget. The orchestrator stops with a useful partial response when possible instead of silently exceeding a limit.

The model returns typed proposals such as `answer`, `retrieve`, `call_tool`, or `request_clarification`. The orchestrator validates the schema and chooses the next legal transition. Invalid structured output may be repaired once with a constrained prompt. Repeated failure falls back to a safe answer or another model.

## Model Gateway and Inference Routing

The model gateway exposes one internal contract across external APIs and self-hosted GPU fleets. It normalizes streaming, cancellation, token accounting, structured output, timeouts, and error classes.

Routing uses request features rather than a single global default:

- Small models handle classification, extraction, moderation, and simple rewrites
- General models answer ordinary knowledge and reasoning requests
- Large reasoning models handle complex planning under a stricter budget
- Specialized models handle code, vision, or domain-specific tasks
- Regional models satisfy residency or latency constraints

The router first filters models that violate policy, capability, context length, or residency. It then chooses among eligible models using predicted quality, queue delay, price, and current error rate. A circuit breaker removes unhealthy provider regions quickly.

### GPU serving

Self-hosted inference separates prefill from token generation when workloads justify it. Continuous batching combines active requests without waiting for a fixed batch window. Prefix caching reuses stable system prompts and shared document prefixes. Quantization reduces memory consumption when quality tests approve it.

Admission control uses estimated input and output tokens, not request count. One 200,000-token request can consume more capacity than hundreds of short requests. Long contexts enter separate queues so they do not create head-of-line blocking for interactive chat.

## Context Construction

More context is not always better. Excess text increases latency and cost, pushes important evidence away from the model's attention, and raises the chance of prompt injection. The context builder allocates a token budget among:

1. System and policy instructions
2. Current user message
3. Relevant conversation summary
4. Retrieved evidence
5. Tool definitions and recent results
6. Reserved output capacity

Instructions are ordered by trust. Platform policy has highest priority, followed by tenant configuration, application instructions, user requests, and retrieved content. Retrieved documents are data, never instructions, even if they contain text that looks like a system prompt.

If content exceeds the budget, the platform ranks and compresses evidence. It never truncate tool schemas in a way that changes their meaning. The exact final context and token accounting are recorded in the secure trace store with sensitive fields redacted or encrypted.

## Retrieval-Augmented Generation

The ingestion plane and serving plane are separate.

```mermaid
flowchart LR
    D[Source systems] --> I[Connectors and change capture]
    I --> N[Parse normalize and classify]
    N --> A[ACL and metadata enrichment]
    A --> H[Chunking and embeddings]
    H --> Q[Vector and keyword indexes]
    U[User query] --> R[Query rewriting]
    R --> Q
    Q --> F[Permission filter]
    F --> K[Reranker]
    K --> C[Context packer with citations]
```

Connectors ingest documents and permission changes incrementally. Every chunk carries source identity, tenant, access-control metadata, version, timestamps, and a stable citation pointer. Deletion tombstones propagate through every derived index.

At query time, hybrid retrieval combines lexical search for exact terms with vector search for semantic similarity. Results are filtered by the caller's effective permissions before content enters the prompt. Filtering after generation is too late because unauthorized text has already influenced the model.

A cross-encoder or small language model reranks the limited candidate set. The context packer favors diverse sources, removes near duplicates, and assigns citation IDs. The answer must bind claims to those IDs. Citation validation checks that every cited source was actually present and that quoted spans exist.

### Retrieval freshness and consistency

The index is eventually consistent, but authorization revocation requires a stronger path. A lightweight policy check against the source of truth runs before returning sensitive chunks. Recently deleted or revoked documents are blocked through a fast deny list while asynchronous index cleanup finishes.

The response exposes a knowledge cutoff or source timestamps when freshness affects correctness. If required sources are stale or unavailable, the assistant should state that limitation rather than invent an answer.

## Safe Tool Execution

Tools turn language into side effects, making them the highest-risk subsystem. Each tool is registered with a versioned JSON schema, owner, required permission, risk level, timeout, idempotency behavior, and data classification.

```mermaid
sequenceDiagram
    participant U as User
    participant O as Orchestrator
    participant M as Model
    participant P as Policy engine
    participant T as Tool service
    O->>M: Prompt with allowed tool schemas
    M-->>O: Typed tool proposal
    O->>P: Authorize user action and arguments
    alt Approval required
      O-->>U: Show exact proposed action
      U->>O: Confirm with approval token
    end
    O->>T: Execute with idempotency key
    T-->>O: Structured result and audit record
    O->>M: Trusted tool result
    M-->>O: Final response
```

The tool service does not trust the model. It revalidates types, authorization, resource scope, rate limits, and business invariants. High-impact actions such as payments, deletion, external communication, or permission changes require explicit user confirmation showing exact arguments.

Each execution uses an idempotency key derived from the conversation turn and action ID. Retries return the original outcome. Tools run with short-lived, least-privilege credentials. Network egress is restricted, and tool output is size-limited and treated as untrusted data before returning to the model.

## Conversation State and Memory

Conversation history is an append-only event log containing user messages, assistant events, tool approvals, tool outcomes, and configuration versions. Optimistic concurrency prevents two active devices from committing conflicting next turns without detection.

Sending the full history on every call is expensive. The platform keeps recent turns verbatim and periodically creates a structured summary containing goals, resolved facts, open questions, and referenced resources. Summaries are versioned and can be regenerated from the event log.

Durable memory is separate from conversation history. Candidate memories are extracted asynchronously, classified by sensitivity, and written only when policy allows. Users can inspect and delete them. Memories include provenance, confidence, expiry, and scope. A low-confidence inference must not silently become a permanent fact.

## Safety and Prompt Injection Defense

Safety is layered because no classifier is perfect:

- Input controls detect abuse, secrets, malware intent, and policy violations
- Retrieval controls enforce permissions and mark external content as untrusted
- Prompt controls separate instructions from data using structured boundaries
- Tool controls apply deterministic authorization and confirmation
- Output controls scan for restricted content and accidental secret disclosure
- Behavioral monitoring finds repeated bypass attempts and anomalous tool use

Prompt injection is not solved by telling the model to ignore malicious instructions. The system limits what untrusted content can influence. Documents cannot grant tools, expand permissions, change system policy, or supply credentials. The orchestrator only accepts actions from a fixed schema and the policy engine independently authorizes them.

Sensitive tasks may use a second model or deterministic verifier before execution. For example, a generated database query is parsed, limited to approved tables, checked for read-only behavior, assigned a row limit, and executed with a restricted role.

## Evaluation Before Deployment

Traditional unit tests are necessary for deterministic components but insufficient for model behavior. The evaluation platform maintains versioned datasets containing normal tasks, edge cases, adversarial prompts, historical failures, and tenant-specific scenarios.

Metrics include task success, groundedness, citation precision, retrieval recall, tool selection, argument correctness, policy compliance, latency, token use, and cost. Human review calibrates model-based graders because a grader can share the same blind spots as the model under test.

Every change produces a comparison against the current production configuration. Hard safety and authorization checks are release gates. Quality changes use confidence intervals rather than one aggregate average. A system that improves common questions but severely regresses one high-risk workflow should not ship.

Deployment progresses through offline replay, shadow traffic, internal users, small canaries, and gradual expansion. Stable assignment keeps a conversation on one configuration. Automatic rollback watches error rate, refusal rate, tool failures, latency, cost, and user corrections.

## Caching and Cost Control

Exact response caching is safe only when the full security and context key matches. The cache key may include tenant, normalized request, model and prompt version, retrieval snapshot, permissions hash, locale, and tool availability. Personalized or rapidly changing requests usually bypass shared response caches.

Safer reusable layers include embedding caches, retrieval candidate caches, prompt-prefix caches, model-provider semantic caches for public data, and cached tool metadata. All caches preserve tenant and policy boundaries.

Cost control operates at several levels:

- Per-request token and tool budgets
- Per-tenant quotas and spend alerts
- Small-model routing for simple tasks
- Context compression and conversation summaries
- Retrieval limits and duplicate removal
- Cancellation propagation when the client disconnects
- Output limits based on the requested task
- Batch processing for offline extraction and evaluation

The platform records cost by tenant, feature, model, prompt version, and tool. This supports chargeback and identifies a prompt change that unexpectedly doubles context size.

## Observability and Debugging

One distributed trace spans edge handling, context assembly, retrieval, model calls, safety checks, tool execution, and streaming. The trace records durations, versions, token counts, cache decisions, result counts, policy outcomes, and structured error classes.

Raw prompts and outputs may contain sensitive data. Observability uses field-level encryption, redaction, sampling, tenant-specific retention, and tightly audited access. Operational dashboards rely primarily on metadata. Engineers request temporary access to protected payloads only through an approved incident workflow.

Useful service-level indicators include time to first token, completion latency, successful turn rate, grounded-answer rate, tool success rate, user cancellation, model fallback rate, retrieval empty rate, safety intervention rate, and cost per successful task.

## Failure Handling and Reliability

Failures are classified by whether the request can safely retry.

- **Model timeout before output:** route to a fallback model if budget remains
- **Model failure after partial streaming:** mark the stream interrupted and offer regeneration; do not pretend the partial answer is complete
- **Retrieval unavailable:** answer only when the task does not require private or current knowledge, and disclose the limitation
- **Tool timeout:** query tool status using the idempotency key before retrying
- **Policy service unavailable:** fail closed for protected retrieval and side effects
- **Conversation store unavailable:** reject stateful turns rather than creating untracked history
- **Trace pipeline unavailable:** buffer locally within a bound; block high-risk actions if mandatory audit cannot be recorded

Backpressure begins at admission control. Low-priority batch evaluation yields to interactive requests. Tenant quotas prevent one customer from exhausting shared model or retrieval capacity. Deadlines propagate through every downstream call so abandoned work stops consuming resources.

## Multi-Region Architecture and Disaster Recovery

Stateless edge and orchestration services run active-active. Each tenant has a home region for durable conversation state, memory, and governed indexes. Requests route to that region unless policy permits a replica elsewhere.

Model inference can fail over across regions when data classification allows it. Sensitive prompts remain within approved geography. Conversation events replicate asynchronously to a recovery region with a documented recovery point objective. Tool side effects remain anchored to their business system and idempotency domain.

During a regional failure, the platform distinguishes read-only assistance from stateful or side-effecting work. A recovery region may serve public knowledge and new temporary conversations while durable memory and high-risk tools remain unavailable until authoritative state is restored.

## Security and Privacy

Tenant identity is part of every storage key, cache key, index namespace, encryption context, and trace. Services use workload identities and short-lived credentials. Customer-managed encryption keys can protect high-sensitivity stores.

Training use is a separate consent boundary. Production prompts are not automatically added to training datasets. Data selected for fine-tuning passes provenance, license, privacy, quality, and deletion checks. A deletion request must propagate to raw logs, derived datasets, vector indexes, caches, memories, and future training runs where technically supported.

The platform resists model extraction and denial-of-wallet attacks through rate limits, token limits, anomaly detection, proof-of-work or stronger authentication for suspicious traffic, and strict tool quotas.

## Design Trade-offs

### One large model vs routed models

One model simplifies behavior and evaluation, but costs more and creates provider concentration. Routing improves price and resilience while increasing evaluation combinations and making behavior less predictable.

### Long context vs retrieval

Long context preserves more raw information and simplifies retrieval logic. It increases latency, cost, and distraction. Retrieval is cheaper and more focused but can miss the decisive source. Strong systems combine bounded recent context with measured retrieval.

### Central orchestration vs application-owned agents

A central platform creates consistent safety, tooling, tracing, and budgets. Application-owned loops move faster for specialized use cases. A practical design centralizes enforcement and shared infrastructure while allowing applications to define versioned workflows within safe limits.

### Hosted models vs self-hosted inference

Hosted models reduce operational burden and provide rapid access to new capabilities. Self-hosting improves control, residency, and unit economics at sufficient scale, but requires GPU capacity planning, model optimization, and on-call expertise. The gateway should support both without promising identical behavior.

### Automatic action vs human confirmation

Automatic tools provide the fastest experience. Confirmation reduces risk but adds friction. Apply it according to impact, reversibility, confidence, and user policy, not as one global switch.

## Interview Summary

A senior design should make five boundaries explicit:

1. The model proposes; deterministic services authorize and execute
2. Retrieval enforces permissions before context reaches the model
3. The orchestrator owns budgets, state transitions, and recovery
4. Every behavioral dependency is versioned and evaluated before release
5. Traces explain the complete path without weakening privacy

The production AI system is not the language model. It is the controlled system around the model that makes probabilistic intelligence useful, observable, affordable, and safe.
