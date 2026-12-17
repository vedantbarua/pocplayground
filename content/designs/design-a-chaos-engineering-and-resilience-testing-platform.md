---
number: 90
title: Design a Chaos Engineering and Resilience Testing Platform
summary: Safely test resilience by defining steady-state hypotheses, injecting scoped infrastructure and application faults, enforcing blast-radius controls, monitoring abort signals, and preserving auditable evidence.
category: Reliability
date: "December 8, 2026"
readTime: 16 min read
scale: 10M services · 1M experiments/day · thousands of regions and clusters
---

## Understanding the Problem

### What is a Chaos Engineering and Resilience Testing Platform?

A chaos engineering platform deliberately injects controlled failures into systems to test whether resilience mechanisms actually work. It can terminate compute, add network latency, corrupt non-production responses, exhaust bounded resources, revoke dependencies, or simulate regional impairment while measuring service behavior.

The difficult part is safety. The platform has privileged access to production and exists specifically to cause disruption. A stale target, incorrect selector, unavailable abort signal, or compromised agent can turn a bounded experiment into an outage. Safety policy and reversibility must be part of the execution architecture, not a checklist outside it.

### Core Functional Requirements

- Define experiments as versioned hypotheses, targets, faults, observations, and stop conditions
- Discover live infrastructure, services, dependencies, ownership, and maintenance state
- Preview exact and maximum target sets before execution
- Inject compute, network, storage, dependency, application, and control-plane faults
- Support dry runs, simulations, staging, canaries, and production experiments
- Continuously evaluate steady-state and abort signals
- Stop, roll back, and verify cleanup automatically
- Coordinate scheduled game days and on-demand experiments
- Store results, timelines, telemetry, approvals, and remediation tasks
- Reuse validated scenarios as continuous resilience tests

### Core Non-Functional Requirements

- Support ten million services and one million experiments per day
- Abort new fault application within seconds of a safety trigger
- Keep stop and cleanup paths available during control-plane impairment
- Prevent cross-tenant, cross-environment, and unauthorized targeting
- Bound targets, duration, concurrency, geography, and resource impact
- Make every injected action attributable and auditable
- Continue local safety enforcement during control-plane partitions
- Never require production secrets inside experiment definitions


### Below the Line (Out of Scope)

This design focuses on the core requirements above. Adjacent product features are included only when they materially affect architecture, scale, reliability, privacy, or safety.

## The Set Up

### Planning the Approach

Start with the smallest end-to-end version of the chaos engineering and resilience testing platform. Define the core state and interface, make one request path correct and durable, then use the deep dives to remove bottlenecks, contain failures, and extend the design across regions.

## Back-of-the-Envelope Estimation

Experiments are low volume compared with telemetry but high consequence. One regional test can observe millions of time series and coordinate thousands of target agents.

| Resource | Estimate |
| --- | ---: |
| Managed services | 10M |
| Experiments | 1M/day |
| Concurrent active experiments | 100K |
| Target actions | Tens of millions/minute at peak |
| Safety observations | Billions/second through existing telemetry systems |
| Evidence and audit events | Billions/day |

The platform should reference existing metrics, logs, traces, and incident signals rather than ingesting every raw observation into a separate monitoring system.

## Core principles

Chaos engineering tests a hypothesis; it is not random destruction.

| Concept | Meaning |
| --- | --- |
| Steady state | Observable behavior that defines a healthy system |
| Hypothesis | Expected behavior while a fault is active |
| Fault | A controlled change applied to bounded targets |
| Blast radius | Maximum users, resources, traffic, regions, or time affected |
| Abort condition | Signal requiring immediate stop or cleanup |
| Recovery evidence | Proof that faults ended and service returned to acceptable state |

An experiment that cannot state its expected behavior and abort criteria is not ready for production.

## Defining the Core Entities

```text
ExperimentDefinition {
  experimentId, version, owner, environment,
  hypothesis, targetSelector, faultPlan,
  observations, safetyPolicy, duration
}

ExperimentRun {
  runId, definitionVersion, targetSnapshot,
  approvals, state, startedAt, endedAt
}

FaultAction {
  actionId, runId, targetId, faultType,
  parameters, lease, state, cleanupState
}

Observation {
  runId, signalRef, queryVersion,
  sampledAt, value, status, evidenceRef
}
```

Definitions and target snapshots are immutable. Run state is an append-only workflow history.

## High-Level Design

```mermaid
flowchart TB
  Users[Engineers and Automation] --> API[Experiment Control API]
  API --> Auth[Authorization and Ownership]
  Auth --> Validate[Static Safety Validation]
  Validate --> Plan[Target Resolution and Dry Run]
  Inventory[Service and Asset Inventory] --> Plan
  Dependency[Dependency Graph] --> Plan
  Plan --> Workflow[Durable Experiment Workflow]
  Workflow --> Regional[Regional Experiment Controllers]
  Regional --> Agents[Fault Injection Agents]
  Agents --> Targets[Compute, Network, Storage, and Services]
  Observability[Metrics, Logs, Traces, SLOs, Incidents] --> Safety[Safety Evaluation]
  Safety --> Workflow
  Agents --> Evidence[(Evidence and Audit Log)]
  Workflow --> Evidence
  Workflow --> Results[Results and Remediation]
```

The global control plane approves and plans runs. Regional controllers and agents enforce leases, local policy, aborts, and cleanup even when disconnected from the global plane.


## Potential Deep Dives

With the core design established, the remaining sections test the decisions that usually matter most in a system-design interview: data distribution, consistency, scaling limits, failure recovery, security, and operational trade-offs.

## Experiment definition

```yaml
name: checkout-zone-loss
owner: checkout-platform
environment: production
hypothesis:
  success_rate: ">= 99.9%"
  p99_latency: "< 800ms"
targets:
  service: checkout-api
  zone: one-of-active
  max_instances: 5%
fault:
  type: network-blackhole
  duration: 5m
abort:
  - error_budget_burn: "> 2x"
  - active_incident: true
```

The schema requires owner, purpose, environment, target bounds, fault lease, steady-state query, abort conditions, cleanup verification, and maximum duration.

Definitions reference secrets and telemetry by authorized handles. They never embed credentials.

## Experiment lifecycle

```mermaid
stateDiagram-v2
  [*] --> Draft
  Draft --> Validating
  Validating --> Ready
  Ready --> Scheduled
  Ready --> Preflight
  Scheduled --> Preflight
  Preflight --> Running
  Running --> Observing
  Observing --> CleaningUp
  Running --> Aborting
  Observing --> Aborting
  Aborting --> CleaningUp
  CleaningUp --> VerifyingRecovery
  VerifyingRecovery --> Completed
  VerifyingRecovery --> RecoveryFailed
  Preflight --> Canceled
```

Every transition is idempotent. A retry discovers already-created actions and leases rather than applying the same fault twice.

## Target discovery

Targets come from live inventory, orchestration, service discovery, deployment state, dependency graphs, and ownership catalogs.

```mermaid
flowchart TD
  Selector[Target Selector] --> Resolve[Resolve Against Live Inventory]
  Resolve --> Filter[Environment, Tenant, Region, and Policy Filters]
  Filter --> Dependencies[Evaluate Shared Dependencies]
  Dependencies --> Bound[Apply Count, Percentage, and Capacity Bounds]
  Bound --> Snapshot[Immutable Target Snapshot]
  Snapshot --> Preview[Human and Machine-Readable Preview]
```

The preview shows exact resources, shared failure domains, customer exposure, dependencies, ownership, capacity loss, and maximum possible expansion.

Targets are resolved again immediately before execution. Material changes invalidate approval or require a new bounded snapshot.

## Selector safety

Selectors always require an upper bound such as resource count, percentage, capacity, traffic, or region count. A label selector alone is insufficient.

Negative exclusions protect control planes, safety services, emergency capacity, regulated tenants, and active incident resources.

Policy rejects:

- Empty selectors that could default to all resources
- Unbounded wildcard targets
- Targets outside the approved tenant or environment
- Simultaneous failure of correlated redundancy groups
- Removal below minimum healthy capacity
- Faults whose cleanup method is unavailable

## Fault catalog

Fault implementations are versioned plugins with declared capabilities and risks.

| Category | Examples |
| --- | --- |
| Compute | Process kill, instance termination, CPU pressure, bounded memory pressure |
| Network | Latency, packet loss, bandwidth limit, DNS failure, connection reset |
| Storage | I/O latency, read-only mount, capacity threshold, device detachment in safe environments |
| Dependency | Error responses, timeouts, quota exhaustion, credential revocation simulation |
| Application | Feature failure, thread-pool exhaustion, controlled exception, clock offset |
| Platform | Node drain, zone removal, control-plane API delay, deployment interruption |

Plugins state whether faults are reversible, destructive, stateful, and safe for production. Destructive actions require a recovery mechanism outside the target itself.

## Agent architecture

Agents run near targets as node daemons, sidecars, proxies, cloud controllers, or application libraries.

```mermaid
flowchart LR
  Controller[Regional Controller] --> Agent[Target Agent]
  Agent --> Verify[Verify Signature, Scope, Epoch, and Lease]
  Verify --> LocalPolicy[Local Safety Policy]
  LocalPolicy --> Apply[Fault Adapter]
  Apply --> Journal[(Local Action Journal)]
  Journal --> Reaper[Lease Reaper and Cleanup]
```

The agent has only the narrow privileges required for supported local faults. Network agents cannot terminate cloud accounts; process agents cannot alter unrelated tenants.

Every action is signed, bound to one run and target, limited by lease, and recorded before application.

## Fault leases

No fault remains active indefinitely. Each action includes start deadline, maximum duration, renewal policy, and cleanup instruction.

Agents automatically clean up when:

- The lease expires
- The controller sends stop
- A local abort condition triggers
- Agent restart detects an active journal entry
- The action's experiment epoch becomes stale
- Target ownership or environment changes

Lease renewal is explicit. Loss of controller contact never extends the fault.

## Preflight checks

Immediately before injection, preflight verifies:

- No blocking incident, freeze, or maintenance conflict
- Required telemetry and abort queries are fresh
- Target identities, ownership, and deployment generation still match
- Healthy capacity remains above policy minimum
- Cleanup adapter and emergency stop channel are available
- The service is currently within steady-state bounds
- Required responders and communication channels are active

```mermaid
sequenceDiagram
  participant W as Experiment Workflow
  participant I as Inventory
  participant O as Observability
  participant C as Capacity and Incident Policy
  participant R as Regional Controller
  W->>I: Revalidate target snapshot
  W->>O: Evaluate steady state and signal freshness
  W->>C: Check incidents, freezes, and headroom
  W->>R: Verify agent and cleanup readiness
  R-->>W: Signed readiness result
  W->>W: Issue short-lived execution authorization
```

Stale safety telemetry fails the preflight for production experiments.

## Steady-state hypotheses

Steady state uses user-visible and system signals such as success rate, latency, queue lag, data freshness, correctness probes, saturation, and error-budget burn.

Queries are versioned, time-bounded, and tested before the run. They specify baseline window, evaluation window, missing-data behavior, threshold, and required sample size.

The platform records baseline results before injection. A service already unhealthy should not enter a new experiment merely because its metric remains unchanged.

## Safety evaluation

```mermaid
flowchart LR
  Metrics[Metrics and SLOs] --> Evaluate[Safety Evaluator]
  Incidents[Incident and Alert State] --> Evaluate
  Correctness[Synthetic and Data Checks] --> Evaluate
  Agent[Agent Health and Target State] --> Evaluate
  Evaluate --> Continue[Continue]
  Evaluate --> Hold[Stop New Actions]
  Evaluate --> Abort[Abort and Clean Up]
```

Safety uses independent signals where possible. The same service under test should not be the only source of its own health.

Missing or stale critical signals trigger abort, not optimistic continuation. Noise uses sustained thresholds and hysteresis to avoid flapping.

## Abort path

Abort is a high-priority control path independent of ordinary experiment scheduling.

```mermaid
sequenceDiagram
  participant S as Safety Evaluator
  participant W as Workflow
  participant R as Regional Controllers
  participant A as Agents
  S->>W: Abort with signal evidence
  W->>R: Signed stop generation
  R->>A: Stop all active actions
  A->>A: Revert fault and verify local state
  A-->>R: Cleanup receipt
  R-->>W: Regional completion and unresolved targets
```

Operators also have a global emergency stop with strong authentication and dual control for broad scope. It stops new actions and revokes leases; it does not depend on the user interface being available.

## Cleanup verification

Calling a revert API does not prove the fault is gone. Verification checks target state, network policy, resource pressure, process state, injected configuration, and service recovery.

Each plugin implements:

- Idempotent apply
- Idempotent revert
- Inspect current fault state
- Verify cleanup
- Describe manual recovery when automation fails

Unverified cleanup keeps the run open and escalates to incident response. Evidence includes remaining targets and exact remediation steps.

## Progressive experiments

Production experiments grow through stages:

```mermaid
flowchart TD
  Simulation[Static Simulation] --> Staging[Staging Environment]
  Staging --> One[Single Production Target]
  One --> Gate1{Safety Gate}
  Gate1 -->|Pass| Small[Small Failure-Domain Cohort]
  Gate1 -->|Fail| Stop[Stop and Review]
  Small --> Gate2{Hypothesis and Safety Gate}
  Gate2 -->|Pass| Planned[Planned Blast Radius]
  Gate2 -->|Fail| Stop
```

Every stage has independent duration, bounds, hypothesis, and abort policy. Expansion requires fresh target resolution and capacity validation.

The system never increases blast radius because the previous stage lacked enough traffic to measure. That is an inconclusive result requiring redesign.

## Network fault injection

Network faults can operate at host, proxy, service mesh, virtual network, or cloud network-policy layers. Scope includes direction, protocol, destination, port, traffic class, percentage, latency distribution, loss, and duration.

Prefer service-aware proxies for application-level experiments and host controls for infrastructure validation. Avoid broad rules that can disrupt the agent's own stop channel.

Maintain an out-of-band cleanup path exempt from injected network rules. Agent policy rejects any rule that blocks its lease reaper or emergency channel.

## Application fault injection

Application SDKs expose named fault points rather than arbitrary code execution:

```text
payment.authorize.timeout
inventory.lookup.error
cache.read.latency
```

The platform authorizes a fault point, probability, cohort, and duration. The SDK evaluates locally and records activations.

Fault points are compiled into the application and disabled by default. They cannot read or modify arbitrary request data, and production activation requires signed, short-lived policy.

## Resource pressure

CPU, memory, disk, thread, and file-descriptor faults use cgroups or equivalent bounded controls. They consume only an experiment-specific quota and preserve agent and system recovery reserves.

Memory experiments allocate gradually with a hard cap rather than risking uncontrolled host eviction. Disk experiments use isolated files or quotas rather than filling shared system volumes.

The experiment tests behavior near a limit without destroying the machinery needed to recover.

## Dependency simulation

Dependency faults can be injected at client libraries, service mesh, proxies, or test endpoints. They model timeouts, errors, slow responses, malformed safe responses, and quota limits.

The platform distinguishes dependency unavailability from data corruption. Destructive database or message actions are generally tested in isolated environments or through purpose-built replicas.

For external providers, simulate at the caller boundary rather than attacking a provider or violating its terms.

## Regional and zone experiments

Zone or region loss affects capacity, data ownership, routing, caches, and dependent services. Planning uses the service dependency graph and capacity model.

```mermaid
flowchart TD
  Region[Proposed Region Impairment] --> Services[Find Hosted Services and Data]
  Services --> Dependencies[Traverse Critical Dependencies]
  Dependencies --> Capacity[Validate Receiving Capacity]
  Capacity --> Data[Verify Failover and Write Ownership]
  Data --> Plan[Progressive Traffic and Resource Actions]
```

The chaos platform does not promote databases or invent failover policy. It invokes approved resilience workflows and observes them.

Regional tests require additional approval, incident coordination, and rollback paths outside the region being impaired.

## Experiment scheduling

Scheduled runs account for change freezes, maintenance, team hours, on-call coverage, traffic seasonality, and conflicting experiments.

The scheduler holds resource and failure-domain locks so independent experiments do not unknowingly combine into a larger fault. Locks include service, cluster, zone, region, shared dependency, and tenant.

Critical continuous tests use randomized bounded schedules to avoid always testing the same quiet traffic pattern, while remaining within approved windows.

## Game days

A game day coordinates multiple experiments, responders, communications, and objectives.

```text
GameDay {
  timeline, participants, hypotheses,
  experiments, communicationChannels,
  incidentMode, checkpoints, exitCriteria
}
```

The facilitator advances phases explicitly. Observers can pause or abort without experiment write permission.

The platform records decisions, timestamps, injected actions, alerts, runbook use, and recovery, then creates a unified after-action timeline.

## Continuous verification

Validated experiments can become recurring resilience checks in pre-production or small production cohorts. Automation still performs preflight, target bounds, fresh authorization, and safety evaluation on every run.

A previously safe experiment can become unsafe after architecture, ownership, or capacity changes. Definitions declare expiry and reapproval rules.

Continuous checks track regression in recovery time, fallback correctness, alerting, and runbook behavior-not merely whether the run completed.

## Evidence and results

Results include:

- Exact definition, target snapshot, plugins, and approvals
- Baseline and experiment observations
- Fault action and cleanup receipts
- Alerts, incidents, deploys, and operator decisions
- Hypothesis result: supported, disproved, or inconclusive
- Recovery time and unresolved cleanup
- Follow-up owners, deadlines, and linked work

An experiment that aborts can still be valuable evidence. “No outage occurred” is not automatically a pass if the fault never reached its target.

## Learning and remediation

The platform identifies gaps such as missing timeouts, ineffective retries, unsafe failover, stale runbooks, absent alerts, or inadequate capacity.

Findings create tracked remediation with owner, severity, evidence, due date, and verification experiment. Closing a task does not close the finding until a later test or equivalent evidence demonstrates improvement.

Aggregate reporting emphasizes tested resilience coverage and unresolved risks, not a vanity count of experiments run.

## Multi-region design

Regional controllers own execution within their region. A global plane manages definitions, scheduling, approvals, and cross-region coordination.

```mermaid
flowchart TB
  Global[Global Experiment Control Plane] --> A[Regional Controller A]
  Global --> B[Regional Controller B]
  A --> AgentsA[Agents and Targets A]
  B --> AgentsB[Agents and Targets B]
  SafetyA[Independent Safety Signals A] --> A
  SafetyB[Independent Safety Signals B] --> B
  A --> Evidence[(Replicated Evidence Store)]
  B --> Evidence
```

If the global plane is lost, regions stop new actions, maintain current leases only within policy, and clean up on expiry. Cross-region experiments use a coordinator epoch so a stale controller cannot continue expansion.

Emergency stop and cleanup are available regionally and through an out-of-band path.

## Authorization and approvals

Permissions separate definition, target preview, approval, scheduling, execution, observation, abort, and plugin administration.

Policy considers user, team ownership, environment, target sensitivity, fault type, maximum blast radius, time, and incident state.

Production-wide, destructive, control-plane, and regional faults require stronger approval and separation of duties. Automation identities may run only preapproved definitions within narrow bounds.

Approvals bind to the immutable definition and target constraints. Editing either invalidates approval.

## Security

The platform is a privileged attack surface. Protect it with:

- Hardware- or workload-bound agent identity
- Short-lived, run-scoped action authorization
- Signed definitions, plugins, target snapshots, and stop generations
- Least-privilege adapters and separate roles per fault category
- No reusable cloud administrator credentials on agents
- Tamper-evident action, approval, abort, and cleanup events
- Dual approval for plugin publication and broad emergency actions
- Network separation for emergency control and lease cleanup
- Continuous compromise and misuse detection

Agents reject unsigned, expired, replayed, cross-tenant, or over-broad actions even if a controller requests them.

## Blast-radius policy

Policy expresses hard limits by environment and service tier:

```text
production critical service:
  max instances: 5%
  max zones: 1
  max duration: 10m
  required healthy capacity: 2x affected load
  active incident: prohibited
```

Limits apply independently and cumulatively. Five experiments each targeting five percent cannot run together if their combined affected set exceeds the service limit.

Dependency-aware budgets count shared resources, not only direct target labels.

## Reliability and degradation

| Failure | Safe behavior |
| --- | --- |
| Global control plane unavailable | Regional controllers stop expansion; leases expire and clean up |
| Safety telemetry becomes stale | Abort production actions requiring that signal |
| Agent loses controller connection | Keep only the bounded lease, then revert automatically |
| Cleanup API fails | Retry through independent adapter and escalate with exact target state |
| Inventory becomes stale | Block new target resolution and continue cleanup only |
| Audit store unavailable | Buffer bounded local evidence; block high-risk new actions |
| One regional controller fails | Agents enforce leases and local stop policy |
| Incident begins during a run | Stop new actions and abort according to service policy |

The cleanup path receives reserved capacity and higher priority than experiment creation and telemetry enrichment.

## Observability and service objectives

Track:

- Definitions, approvals, target counts, and risk classes
- Preflight failures and stale safety dependencies
- Action dispatch, acknowledgement, activation, and cleanup latency
- Lease age and controller connectivity
- Abort trigger and propagation latency
- Hypothesis and safety signal freshness
- Experiment impact on SLOs, alerts, and error budgets
- Unresolved cleanup and manual intervention
- Coverage by service, fault type, region, and resilience mechanism
- Authorization failures and suspicious targeting attempts

Suggested objectives include 99.99% control-plane availability, 99.999% emergency stop availability, 99% of stop commands reaching connected agents within five seconds, and zero active faults beyond their maximum lease without a verified renewal.

Correctness probes continually run harmless synthetic actions to verify dispatch, leases, abort, cleanup, and audit across every region.

## Design Trade-offs

### Central control versus local safety

Central orchestration gives coordinated policy and evidence. Local agents must remain capable of rejecting actions and cleaning up during partitions. Use signed constraints plus local enforcement.

### Realism versus blast radius

Production tests provide the strongest evidence and highest consequence. Progress from simulation and staging to small production cohorts with independent safety signals.

### Automatic abort versus noisy telemetry

Aggressive abort protects users and may make experiments inconclusive. Use high-confidence safety signals, freshness requirements, sustained thresholds, and independent channels.

### Generic faults versus application fault points

Infrastructure faults are reusable but may not reproduce domain failures. Application fault points are precise and add code and governance burden. Support both through a common safety model.

### Destructive realism versus reversibility

Some real failures destroy state. Test them on isolated replicas or through approved recovery workflows unless production policy proves the data and cleanup boundary is safe.

## Evolution path

1. Start with non-production compute faults, immutable definitions, agent leases, and manual approval.
2. Add network and dependency faults, steady-state queries, automatic abort, and cleanup verification.
3. Introduce small production canaries, dependency-aware blast radius, game days, and evidence timelines.
4. Expand to regional tests, continuous verification, automated scheduling, and remediation tracking.
5. Mature with simulation, capacity-aware planning, formal safety policy, and continuous end-to-end stop-path probes.

## Final Design Recap

The platform treats every experiment as a durable, versioned safety workflow. Live inventory and dependency graphs resolve an immutable bounded target set; preflight proves current health, capacity, telemetry, ownership, and cleanup readiness. Regional controllers issue signed, short-lived actions to least-privilege agents that enforce local policy and automatically revert on lease expiry.

Independent safety evaluation continuously tests steady state and sends high-priority abort generations through a control path designed to survive the fault itself. Progressive stages constrain production exposure, while cleanup verification and evidence timelines prevent a reverted API call from masquerading as recovery. The result is a chaos platform that can produce meaningful resilience evidence without relying on perfect operators, perfect networks, or the system under test to keep itself safe.
