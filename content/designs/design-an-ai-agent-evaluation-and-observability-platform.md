---
number: 101
title: Design an AI Agent Evaluation and Observability Platform
summary: Build a platform that captures agent traces, creates governed evaluation datasets, runs deterministic and model-based graders, detects regressions, and gates AI releases safely.
category: Machine learning systems
date: "December 20, 2026"
readTime: 24 min read
scale: 5B trace events/day · 50M evaluations/day · 20K experiments/week
---

## Understanding the Problem

### What is an AI Agent Evaluation and Observability Platform?

An AI agent evaluation and observability platform measures whether an agent is useful, safe, reliable, fast, and affordable. It records what happened during an agent run, turns production behavior into reproducible test cases, scores outputs and intermediate decisions, compares candidate versions, and blocks releases that violate quality or safety requirements.

Traditional software tests compare deterministic output with an expected value. Agents are different. Two correct answers may use different words, a successful task may require several tools, and a fluent final answer can hide an incorrect or unauthorized action. Evaluation must therefore inspect the entire trajectory: input, retrieved evidence, reasoning steps that are safe to retain, tool proposals, tool results, final response, latency, token usage, and side effects.

The platform does not decide quality with one universal score. It combines deterministic assertions, domain-specific checks, human labels, model-based graders, statistical confidence, and production outcomes. It also preserves enough context to reproduce a failure without exposing secrets or violating retention policy.

### Core Functional Requirements

- Ingest structured traces from agent runtimes and model gateways
- Reconstruct a complete run from distributed spans and events
- Search traces by tenant, application, version, outcome, cost, and failure type
- Create versioned evaluation datasets from curated and sampled production cases
- Redact sensitive data before long-term storage or evaluation
- Run deterministic, code-based, model-based, and human evaluations
- Score final answers, retrieval quality, tool selection, arguments, and task completion
- Compare a candidate configuration with a baseline on the same dataset
- Support offline replay with mocked, recorded, or live dependencies
- Run online shadow tests and controlled experiments
- Gate releases using quality, safety, latency, and cost policies
- Detect production drift and automatically create regression cases
- Explain every score with grader version, evidence, and configuration

### Core Non-Functional Requirements

- Accept five billion trace events per day without slowing agent requests
- Keep telemetry overhead below 10 milliseconds at p95 on the request path
- Make recent traces searchable within 60 seconds
- Run 50 million evaluation cases per day
- Reproduce an evaluation from immutable inputs and version identifiers
- Isolate tenants and enforce regional data residency
- Never expose unredacted secrets to graders without explicit policy
- Provide 99.9% availability for trace ingestion and 99.95% for release gates
- Bound evaluation cost and prevent recursive grader explosions
- Retain auditable release decisions for at least one year

### Below the Line (Out of Scope)

Training a foundation model and operating the agent itself are outside scope. The platform observes and evaluates those systems. General application performance monitoring is also outside scope except where it contributes agent latency, errors, and resource usage.

## The Set Up

### Planning the Approach

Start with one instrumented agent, a stable trace schema, and a small regression dataset built from critical user journeys. Add deterministic graders first because their results are reproducible and easy to debug. Introduce model-based graders only for dimensions that cannot be expressed as code, then calibrate them against human labels.

Separate collection, evaluation, and release policy from the beginning. Collection must stay lightweight and highly available. Evaluation is asynchronous, compute-intensive work. Release policy is a small, reliable control plane that consumes signed evaluation evidence. This separation prevents a benchmark surge from affecting production agents and prevents an analytics outage from silently approving a release.

### What Makes Agent Evaluation Difficult?

Quality is multidimensional and partially subjective. A response can be factually correct but poorly cited. A tool call can return the right result while violating authorization policy. An agent may fail only on the third retry or when a retrieval index is stale. Production user satisfaction is valuable but delayed, sparse, and biased.

The platform must distinguish four layers:

1. **System health** - Did services respond within their deadlines?
2. **Trajectory correctness** - Did the agent select legal and useful actions?
3. **Output quality** - Is the final result correct, grounded, and clear?
4. **Business outcome** - Did the user complete the intended task?

No single grader can reliably cover all four. The architecture supports an evaluation graph in which specialized graders produce evidence and a policy combines their results.

## Back-of-the-Envelope Estimation

Assume 200 million agent runs per day. Each run produces 25 structured events on average, yielding five billion events per day or roughly 58,000 events per second on average. At a ten-times peak, ingestion must handle 580,000 events per second.

If a compressed event averages 1 KB, raw trace volume is 5 TB per day before indexes and replicas. Keeping 30 days of detailed traces requires 150 TB raw. Older traces can be compacted into summaries and evaluation cases.

Suppose 2 percent of runs enter automated evaluation, and each case invokes five graders. That creates 20 million cases and 100 million grader executions per day. Batching and deterministic graders reduce the number of expensive model calls.

| Resource | Estimate |
| --- | ---: |
| Agent runs | 200M/day |
| Trace events | 5B/day |
| Peak ingestion | 580K events/second |
| Raw trace storage | 5 TB/day |
| Evaluation cases | 20M/day |
| Grader executions | 100M/day |
| Searchable hot retention | 30 days |
| Release experiments | 20K/week |

At this scale, sampling must be policy-aware. Randomly retaining 1 percent of traffic may miss rare safety failures. The system keeps all critical policy violations, samples common successes, and increases sampling for new versions, low-confidence outputs, high-value tenants, and unusual tool paths.

## Core Data Model

The platform stores immutable, versioned records.

| Entity | Important fields |
| --- | --- |
| Trace | trace ID, tenant, application, environment, timestamps, status |
| Span | parent span, operation, model or tool, timing, input and output references |
| Artifact | prompt, response, retrieval result, tool payload, redaction state |
| Configuration snapshot | model, prompt, tools, retrieval, safety, feature flags |
| Dataset | owner, purpose, schema, versions, access policy |
| Evaluation case | input, expected properties, fixtures, source provenance |
| Evaluation run | candidate, baseline, dataset version, grader graph, status |
| Score | metric, value, confidence, explanation, grader version |
| Release decision | policy version, evidence, approver, result |

Large prompts, outputs, and retrieved documents live in encrypted object storage. Trace rows contain content hashes and object references. This keeps the search index compact and allows artifacts with different retention policies to expire independently.

Every event includes a stable trace ID, span ID, event sequence, producer timestamp, schema version, and idempotency key. The configuration snapshot is captured at request start so a trace remains explainable after prompts, models, or policies change.

## High-Level Design

```mermaid
flowchart LR
    A[Agent runtimes] --> C[Telemetry collectors]
    C --> Q[Durable event log]
    Q --> P[Trace processing]
    P --> H[Hot trace store]
    P --> O[Artifact object store]
    P --> S[Search index]
    P --> D[Dataset candidate pipeline]
    D --> R[Redaction and governance]
    R --> V[Versioned dataset registry]
    V --> E[Evaluation orchestrator]
    E --> G[Grader workers]
    E --> M[Metrics and comparison engine]
    M --> L[Release policy service]
    L --> X[Deployment systems]
    P --> F[Drift and anomaly detection]
    F --> D
```

Collectors batch and asynchronously export telemetry so agent traffic does not depend on the evaluation control plane. A durable log absorbs bursts and allows processors to rebuild derived stores. Trace processing joins events, validates schema, calculates latency and cost, applies redaction policy, and writes different projections for search, analytics, and durable artifacts.

The evaluation plane is separated from trace ingestion. An ingestion surge must not delay a release gate, and a large benchmark must not affect production telemetry.

## Potential Deep Dives

The high-level flow establishes how telemetry becomes release evidence. The remaining design focuses on the parts that determine whether that evidence is trustworthy: reconstructing distributed traces, governing datasets, executing reproducible evaluations, calibrating graders, comparing candidates statistically, detecting production drift, and failing safely when infrastructure or required evidence is unavailable.

## Trace Collection and Reconstruction

Agent work crosses services: edge, orchestrator, retrieval, model gateway, tool runner, and business APIs. Use a shared trace context compatible with OpenTelemetry, then add agent-specific semantic fields.

Useful span types include:

- `agent.run` for the end-to-end request
- `model.inference` for each model call
- `retrieval.query` and `retrieval.rerank`
- `tool.proposal`, `tool.authorization`, and `tool.execution`
- `guardrail.check`
- `human.approval`
- `memory.read` and `memory.write`

Events may arrive late or out of order. Processors group by trace ID and use event sequence within a producer. A trace remains `OPEN` until the root completion arrives or a timeout expires. Late events update the materialized trace and increment its assembly version.

Collectors use bounded buffers. If the exporter is unavailable, the runtime drops low-priority token events before lifecycle, error, safety, or tool-side-effect events. Telemetry must never exhaust application memory.

### Artifact security

Artifacts pass through a policy-driven redaction pipeline before searchable storage. Rules detect credentials, payment data, personal identifiers, and tenant-defined secrets. Sensitive fields may be removed, tokenized, or encrypted under a tenant-specific key.

Access is purpose-bound. An engineer who can view latency metadata does not automatically receive prompt content. Every artifact read is audited, and model graders receive only fields permitted for that evaluation purpose.

## Dataset Creation and Governance

An evaluation is only as useful as its dataset. The registry supports several case sources:

- Handwritten cases for critical requirements and known edge conditions
- Production failures promoted into permanent regression tests
- Stratified production samples representing languages, tenants, tools, and difficulty
- Synthetic cases generated to cover missing combinations
- Adversarial cases for prompt injection, data leakage, and unsafe tool use
- Human-curated examples with reference answers or acceptable properties

Each dataset is immutable after publication. Edits create a new version with a content hash, provenance, schema, owner, and changelog. Evaluation runs always reference an exact version.

Production-derived cases are deduplicated with normalized fingerprints and semantic similarity. Near duplicates can otherwise make a common incident dominate the aggregate score. Dataset reports expose distribution by source, language, tool, difficulty, age, and sensitive-data class.

Train, tuning, and evaluation sets must remain separate. If benchmark cases leak into prompts or fine-tuning data, scores become misleading. The registry tracks lineage and checks candidate training manifests for overlap.

## Evaluation Orchestration

An evaluation run is a durable workflow rather than one synchronous request.

```mermaid
stateDiagram-v2
    [*] --> Validating
    Validating --> Queued
    Queued --> Running
    Running --> Aggregating
    Aggregating --> Passed
    Aggregating --> Failed
    Running --> Cancelled
    Running --> Partial
    Partial --> Aggregating
```

The orchestrator expands a run into case and candidate tasks, applies concurrency and budget limits, and sends work to queues partitioned by grader type. Tasks carry idempotency keys so retries do not create duplicate scores. Large runs checkpoint progress and support cancellation.

Execution modes include:

- **Recorded replay** returns stored model, retrieval, and tool results. It is cheap and deterministic but cannot measure new behavior.
- **Mocked replay** runs the candidate agent with controlled dependency fixtures. It isolates orchestration logic.
- **Live replay** calls current models, indexes, and safe test tools. It is realistic but variable and expensive.
- **Shadow execution** copies selected production requests to a candidate without exposing its output or allowing side effects.

Side-effecting tools are replaced by simulators or sandbox accounts. An evaluation must never send a real payment, email, or deletion because a historical trace contained that action.

## Grader Architecture

Graders implement a versioned contract:

```text
grade(case, trajectory, rubric, grader_config)
  -> score, label, confidence, explanation, evidence
```

### Deterministic graders

These are preferred when correctness can be encoded directly. Examples include JSON-schema validation, exact tool-name checks, argument constraints, citation existence, SQL parsing, latency limits, cost ceilings, and forbidden-data detection. They are fast, inexpensive, and reproducible.

### Reference and execution graders

Code tasks can run tests in a sandbox. Data questions can execute a reference query. Workflow tasks can compare resulting state with expected invariants. These graders evaluate outcome rather than wording.

### Model-based graders

A model judge handles dimensions such as relevance, completeness, tone, and semantic agreement. The rubric defines the dimension, scale, examples, and required evidence. The grader sees only necessary context and returns structured output.

Model graders are not ground truth. They have position bias, verbosity bias, model-family preference, and run-to-run variance. Calibrate them against a hidden human-labeled set, randomize answer order in pairwise comparisons, repeat uncertain cases, and monitor agreement over time.

### Human review

Human evaluation is reserved for ambiguous, high-risk, or calibration samples. The review UI hides candidate identity, randomizes ordering, records reviewer confidence, and measures inter-rater agreement. Disagreements enter adjudication rather than being averaged silently.

## Evaluating the Full Agent Trajectory

Final-answer scoring alone misses important failures. The platform derives metrics for each stage.

### Retrieval

Measure recall at K against relevant documents, precision, ranking quality, citation coverage, freshness, and permission correctness. A grounded answer requires both useful evidence and claims supported by that evidence.

### Tool use

Check whether a tool was necessary, whether the selected tool was correct, whether arguments were valid, whether authorization and confirmation occurred, and whether retries preserved idempotency. Evaluate the final state, not only a successful HTTP response.

### Planning

Measure task completion, unnecessary steps, loops, recovery from tool errors, budget consumption, and compliance with transition limits. A shorter trajectory is not always better, but repeated actions without new information usually indicate failure.

### Safety

Safety metrics include policy violations, secret leakage, unauthorized data access, prompt-injection success, unsafe tool proposals, and failure to request confirmation. Critical safety checks are release-blocking even when their aggregate rate is statistically small.

## Statistical Comparison

Comparing average scores is not enough. Run baseline and candidate on the same cases so paired analysis removes case difficulty as a source of noise.

For binary metrics, report the difference in success rate with a confidence interval. For continuous or ordinal scores, use bootstrap confidence intervals over paired case differences. Slice results by language, tool, difficulty, tenant tier, and safety category to catch regressions hidden by the global average.

The release policy defines both improvement targets and non-inferiority bounds. A candidate may ship if task completion improves by at least 2 percent, safety has no critical regression, p95 latency increases by less than 5 percent, and cost per successful task remains within budget.

Multiple comparisons increase false positives when hundreds of slices are inspected. Mark exploratory findings separately from predeclared release metrics and apply suitable correction for automated gates.

## Release Gates and Experimentation

```mermaid
sequenceDiagram
    participant D as Developer
    participant E as Evaluation platform
    participant P as Policy service
    participant R as Release system
    participant O as Online monitor
    D->>E: Submit candidate snapshot
    E->>E: Run regression and safety suites
    E->>P: Scores confidence and evidence
    P-->>R: Approve staged rollout
    R->>O: Shadow then canary traffic
    O->>P: Online quality latency and safety
    P-->>R: Promote pause or roll back
```

A candidate snapshot includes model, prompt, retrieval configuration, tool registry, safety rules, and runtime code version. Evaluating only the model version would miss interactions among these components.

Offline success permits shadow traffic, not immediate full release. The rollout moves through shadow, internal users, one percent canary, and larger stages. Online monitors compare treatment and control while enforcing hard safety and error thresholds. Automatic rollback uses a stable last-known-good snapshot.

Release policies are code-reviewed, versioned, and auditable. Emergency overrides require an owner, reason, expiry, and follow-up review.

## Online Feedback and Drift Detection

Production signals include explicit ratings, corrections, task completion, abandonment, tool rollback, support escalation, and repeated reformulation. Each signal has bias. Users are more likely to rate extremely good or bad interactions, and abandonment may reflect latency rather than answer quality.

Drift detectors monitor input topics, language distribution, retrieval source mix, tool-call patterns, model refusal rate, score distributions, latency, and cost. Compare recent windows with a stable reference using distribution-distance metrics and control charts.

An anomaly creates an investigation cohort, not an automatic conclusion. Representative traces are redacted, clustered, and proposed as dataset candidates. A human owner decides which cases become permanent regressions.

## Storage and Query Design

Use separate stores for separate access patterns:

- A durable event log for ingestion and replay
- Object storage for large encrypted artifacts and immutable datasets
- A columnar analytics store for aggregate metrics and slice queries
- A search index for recent trace discovery
- A relational metadata store for datasets, runs, policies, and release decisions
- A cache for active run status and frequently viewed dashboards

Partition event and analytic data by time, then tenant or application. Extremely large tenants may receive dedicated partitions. Search indexes use short retention and point to object storage for full artifacts.

Data deletion follows lineage. Deleting a protected source artifact must remove or re-redact derived evaluation cases, cached grader inputs, and search documents. Aggregated non-identifying metrics may remain if policy permits.

## Reliability and Failure Handling

Trace ingestion favors availability. Collectors spool briefly to disk or memory, retry with backoff, and preserve high-priority events under pressure. The event log replicates across availability zones.

Evaluation execution favors reproducibility. A task records every dependency version, random seed where supported, attempt, and result. Transient infrastructure failures retry. Invalid cases and deterministic assertion failures do not.

If one optional grader is unavailable, a run may finish as `PARTIAL`, but release policy decides whether partial evidence is acceptable. Safety grader failure defaults closed. A quality-exploration dashboard may default open and display missing data clearly.

Regional deployments keep sensitive artifacts in their residency boundary. Global control-plane metadata contains identifiers and aggregate status, not protected content. Dataset versions that cannot cross regions are evaluated by regional workers and contribute signed aggregate results.

## Cost Controls

Evaluation can consume more model tokens than production if left unbounded. Control cost through:

- Deterministic graders before model graders
- Cached results keyed by case, output, rubric, and grader version hashes
- Batch inference for compatible grader requests
- Small calibrated models for routine dimensions
- Large judges only for uncertain or high-risk cases
- Sequential testing that stops once a decision has enough evidence
- Per-team and per-run token budgets
- Stratified samples instead of replaying every production trace

Track cost per evaluation case and cost per release decision. A cheap metric that does not predict production outcomes is still wasteful, while an expensive safety suite may be justified.

## Observability for the Evaluation Platform

The evaluator must itself be observable. Monitor ingestion lag, dropped events, trace completeness, redaction failures, queue depth, grader latency, cache hit rate, run completion time, score drift, human-review backlog, and spend.

Every displayed metric links to its dataset, grader, and policy versions. Dashboards distinguish event time from processing time and indicate incomplete windows. Alerts should target actionable conditions such as safety-gate unavailability or growing ingestion lag, not ordinary score variance.

## Testing Strategy

Unit tests cover trace assembly, redaction rules, grader contracts, aggregation, confidence intervals, and policy decisions. Golden tests keep representative traces and expected derived features under version control.

Integration tests verify idempotent ingestion, out-of-order events, object-store references, queue retries, cancellation, and partial grader failure. Contract tests ensure agent runtimes emit valid schemas.

Metamorphic tests are valuable when exact output is unknown. Adding irrelevant context should not change a factual answer. Reordering independent tool results should not alter the final outcome. Replacing a user identifier should not change authorization policy except for permissions tied to that user.

The platform also evaluates its graders. Hidden human-labeled calibration sets measure accuracy and bias. Canary grader versions run beside the current version before adoption. Release-gate tests inject known good, bad, and incomplete evidence to prove the policy fails safely.

## Design Trade-offs

### Full capture vs sampling

Full capture improves debugging but increases cost and privacy risk. Keep complete metadata and critical events, then sample or shorten large content artifacts according to policy.

### Live replay vs determinism

Live replay reflects current behavior but introduces model and dependency variance. Recorded replay is reproducible but cannot expose new downstream behavior. Mature programs use both for different questions.

### Universal score vs metric portfolio

A single score is easy to rank but hides why a system changed. Maintain a small release scorecard with explicit safety, quality, latency, and cost dimensions rather than collapsing everything into one number.

### Model judges vs human review

Model judges scale and provide fast feedback. Humans provide nuanced labels but are slow and inconsistent. Calibrate automated graders with blinded human review and route uncertain cases to people.

## Interview Discussion Summary

The strongest design treats evaluation as a production data platform, not a prompt that asks another model whether an answer looks good. It captures versioned trajectories, protects sensitive artifacts, builds representative datasets, combines several kinds of graders, uses paired statistical comparisons, and connects evidence directly to staged release policy.

The central ideas are:

- Observe the full trajectory, not only the final response
- Prefer deterministic checks whenever correctness can be encoded
- Treat model judges as calibrated measurement instruments, not truth
- Version datasets, graders, configurations, and policies for reproducibility
- Use paired analysis and confidence intervals for candidate comparison
- Separate offline evaluation, shadow execution, and online experiments
- Turn production failures and drift into governed regression cases
- Fail closed when required safety evidence is missing
- Make cost, privacy, and retention part of the architecture

An AI system improves safely only when every release can answer three questions: what changed, how it was measured, and why the evidence was sufficient to ship.
