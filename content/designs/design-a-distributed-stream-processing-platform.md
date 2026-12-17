---
number: 87
title: Design a Distributed Stream Processing Platform
summary: Execute stateful event-time computations over unbounded streams with durable checkpoints, watermarks, exactly-once effects, elastic rescaling, backpressure, savepoints, and isolated multi-tenant scheduling.
category: Data infrastructure
date: "December 5, 2026"
readTime: 16 min read
scale: 1T events/second · exabytes of state · millions of running jobs
---

## Understanding the Problem

### What is a Distributed Stream Processing Platform?

A distributed stream processing platform runs continuous computations over unbounded data. Jobs read ordered event logs, transform and join records, maintain keyed state, evaluate event-time windows, and write results to databases, streams, indexes, and data lakes.

The difficult part is coordinating state with progress. Workers fail, events arrive late and out of order, operators back up, jobs change parallelism, and external sinks may accept a write before the worker records success. The platform must recover without losing state or silently producing inconsistent results.

### Core Functional Requirements

- Submit declarative SQL and programmatic dataflow jobs
- Build and optimize directed operator graphs
- Read partitioned streams and bounded backfill sources
- Support map, filter, aggregate, join, window, timer, and process operators
- Maintain durable keyed and operator state
- Track event time with watermarks and late-data policy
- Create coordinated checkpoints and operator savepoints
- Provide at-least-once and exactly-once processing modes
- Rescale, upgrade, pause, resume, and migrate jobs
- Apply backpressure and isolate tenant resource usage
- Expose lag, state, checkpoint, watermark, and data-quality telemetry

### Core Non-Functional Requirements

- Process one trillion events per second across the fleet
- Support exabytes of managed state and millions of jobs
- Keep common record-processing overhead below a millisecond
- Recover ordinary worker failures within seconds to minutes
- Preserve deterministic state for a chosen source and job version
- Prevent one job's backpressure or checkpoint failure from affecting others
- Continue running existing jobs during control-plane outages
- Make delivery guarantees and incomplete results explicit


### Below the Line (Out of Scope)

This design focuses on the core requirements above. Adjacent product features are included only when they materially affect architecture, scale, reliability, privacy, or safety.

## The Set Up

### Planning the Approach

Start with the smallest end-to-end version of the distributed stream processing platform. Define the core state and interface, make one request path correct and durable, then use the deep dives to remove bottlenecks, contain failures, and extend the design across regions.

## Back-of-the-Envelope Estimation

The platform spans many clusters. A single large job may process tens of millions of events per second, use thousands of workers, and retain petabytes of state.

| Resource | Estimate |
| --- | ---: |
| Fleet event rate | 1T events/second |
| Running jobs | Millions |
| Operator tasks | Hundreds of millions |
| Managed state | Exabytes |
| Checkpoint writes | Petabytes/second fleet-wide |
| Job and task events | Billions/minute |

Control metadata stays compact. Record data, shuffle traffic, and state snapshots move through regional data planes rather than the global control plane.

## Processing semantics

Separate three guarantees:

| Guarantee | Meaning |
| --- | --- |
| Processing | How many times a record may affect operator state |
| Delivery | How source progress and sink writes coordinate |
| Result | Whether the business output is deterministic and correct |

Exactly-once state transitions do not make a nondeterministic user function deterministic. Exactly-once sink effects require sink cooperation or idempotent writes. The API states each guarantee independently.

## Defining the Core Entities

```text
JobDefinition {
  jobId, tenantId, version, operatorGraph,
  artifacts, sourceRefs, sinkRefs, guarantees
}

Execution {
  executionId, jobVersion, generation,
  region, parallelism, state, deploymentEpoch
}

Task {
  taskId, operatorId, subtaskIndex,
  keyGroups, workerId, attempt, state
}

Checkpoint {
  checkpointId, executionId, sourcePositions,
  taskStateHandles, sinkTransactions, status
}
```

Job definitions and completed checkpoints are immutable. Execution state is a projection over durable workflow events.

## High-Level Design

```mermaid
flowchart TB
  Users[SQL, SDK, and API Clients] --> Gateway[Job Gateway]
  Gateway --> Compiler[Planner and Graph Compiler]
  Compiler --> Catalog[(Job and Artifact Catalog)]
  Catalog --> Control[Job Control Plane]
  Control --> Scheduler[Regional Scheduler]
  Scheduler --> Workers[Task Workers]
  Sources[Streams and Backfill Sources] --> Workers
  Workers <--> Shuffle[Partitioned Shuffle Plane]
  Workers --> Sinks[Transactional and Idempotent Sinks]
  Workers --> State[(Local and Remote State)]
  Control --> Checkpoint[Checkpoint Coordinator]
  Checkpoint --> State
  Workers --> Telemetry[(Metrics, Logs, and Traces)]
  Telemetry --> Autoscale[Autoscaling and Health]
  Autoscale --> Control
```

The global service owns job identity and placement. Regional control planes schedule tasks and coordinate recovery. Workers process records using local graph and checkpoint state.


## Potential Deep Dives

With the core design established, the remaining sections test the decisions that usually matter most in a system-design interview: data distribution, consistency, scaling limits, failure recovery, security, and operational trade-offs.

## Job submission and compilation

```mermaid
sequenceDiagram
  participant U as User
  participant G as Job Gateway
  participant C as Compiler
  participant P as Policy and Catalog
  participant W as Workflow Engine
  U->>G: Submit definition and idempotency key
  G->>P: Authorize sources, sinks, artifacts, and resources
  G->>C: Compile immutable job version
  C->>C: Validate types, graph, state, and guarantees
  C-->>G: Optimized operator graph and digest
  G->>W: Start deployment workflow
  W-->>U: Job version and execution ID
```

Compilation resolves mutable references to schema, artifact, connector, and function versions. A deployment always points to immutable artifacts and a graph digest.

The compiler performs predicate pushdown, operator fusion, partition planning, join strategy selection, and state-layout planning while preserving user-visible semantics.

## Operator graph

The logical graph becomes a physical graph of parallel tasks.

```mermaid
flowchart LR
  Source[Source Partitions] --> Parse[Parse and Validate]
  Parse --> Key[Key by Customer]
  Key --> Window[Event-Time Window Aggregate]
  Ref[Reference Stream] --> Broadcast[Broadcast State]
  Broadcast --> Window
  Window --> Sink[Transactional Sink]
```

Operators connected by a forward edge can run in the same task. Repartitioning edges require network shuffle. Fusion reduces serialization and network cost but can couple operators with different scaling needs.

Every operator receives a stable ID derived from explicit user identity or structural mapping. Stable IDs allow state restoration across compatible job upgrades.

## Partitioning and key groups

Keyed state is partitioned into a fixed number of logical key groups. A deterministic hash maps each key to a group:

```text
key_group = hash(serialized_key) mod max_parallelism
```

Runtime subtasks own contiguous or balanced sets of key groups. Changing parallelism reassigns groups without changing key identity.

Choose maximum parallelism high enough for future scale but not so high that checkpoint metadata becomes excessive. Key serialization and hash function are part of state compatibility.

## Sources and offsets

Source connectors expose partitions, records, positions, timestamps, and checkpoint hooks. A task advances an in-memory position while processing; the durable committed position comes from the latest completed checkpoint.

On recovery, the source starts from checkpointed positions and may replay records processed after that checkpoint. Operator state and sink transactions must align with the same checkpoint.

Sources without replay capability cannot provide strong recovery guarantees unless the platform first durably logs their input.

## Event time and processing time

Processing time is the worker clock when an event is handled. Event time is when the event occurred according to the domain.

Event-time computation remains stable through backlog and replay. Processing-time computation is useful for operational timers but may produce different results after recovery.

```text
Event {
  key, payload,
  eventTime,
  sourcePartition,
  sourcePosition
}
```

Timestamp extraction is versioned and validated. Invalid or implausible timestamps follow an explicit side-output, correction, or rejection policy.

## Watermarks

A watermark states that the source does not expect future events earlier than a timestamp, subject to the configured lateness model.

```mermaid
flowchart LR
  P1[Partition 1 Watermark] --> Min[Minimum Active Input Watermark]
  P2[Partition 2 Watermark] --> Min
  P3[Idle Partition] --> Idle[Idleness Detection]
  Idle --> Min
  Min --> Operator[Operator Watermark]
  Operator --> Windows[Close Eligible Windows and Fire Timers]
```

Multi-input operators generally advance to the minimum input watermark. An idle partition can hold progress forever, so connectors detect idleness with bounded, source-aware rules.

Watermarks are estimates, not proof that no earlier event can arrive. Late-data policy determines whether to update results, emit corrections, route to a side output, or drop with telemetry.

## Windows and triggers

Supported windows include tumbling, sliding, session, and custom windows. Each window specifies assignment, trigger, allowed lateness, accumulation mode, and cleanup.

```mermaid
stateDiagram-v2
  [*] --> Open
  Open --> EarlyResult: Early trigger
  EarlyResult --> EarlyResult: Additional early trigger
  Open --> OnTimeResult: Watermark passes end
  EarlyResult --> OnTimeResult
  OnTimeResult --> LateUpdate: Late event within allowance
  LateUpdate --> LateUpdate
  OnTimeResult --> Cleaned: Lateness expires
  LateUpdate --> Cleaned
```

Results include window identity and revision so upsert-capable sinks can replace earlier outputs. Append-only sinks need explicit retraction or changelog records.

## State model

State types include:

- Keyed value, list, map, and reducing state
- Window state
- Operator state partitioned by subtask
- Broadcast state replicated to every task
- Timers indexed by key and time domain

State descriptors define name, serializer, schema version, TTL, and migration policy. Renaming or changing a serializer without a migration makes previous checkpoints unreadable.

User code accesses state through managed APIs rather than arbitrary local files, allowing checkpointing, rescaling, and cleanup.

## State backend

Hot state uses worker memory or local SSD. Durable recovery state lives in replicated object storage or a remote state service.

```mermaid
flowchart TB
  Operator[Operator Task] --> Cache[In-Memory Cache]
  Cache --> Local[(Local Embedded State Store)]
  Local --> Changelog[Incremental State Changelog]
  Changelog --> Durable[(Durable Object Storage)]
  Local --> Snapshot[Checkpoint Snapshot]
  Snapshot --> Durable
```

Incremental checkpoints upload only changed state blocks and reference immutable previous blocks. Periodic compaction prevents chains from growing indefinitely.

State blocks are content-addressed, encrypted, checksummed, and scoped to tenant and job. Shared physical deduplication must not reveal cross-tenant content equality.

## Coordinated checkpoints

The coordinator injects barriers into every source. Barriers flow with records through the graph and divide data before and after a checkpoint.

```mermaid
sequenceDiagram
  participant C as Checkpoint Coordinator
  participant S as Source Tasks
  participant O as Operators
  participant K as Sink Tasks
  participant D as Durable State Store
  C->>S: Trigger checkpoint N
  S->>S: Snapshot source positions and emit barriers
  S->>O: Records followed by barrier N
  O->>O: Align inputs and snapshot state
  O->>D: Upload state handles
  O->>K: Forward barrier N
  K->>K: Prepare sink transaction N
  K-->>C: Acknowledge state and transaction
  C->>C: Mark checkpoint N complete
  C->>K: Commit transaction N
```

A checkpoint completes only after every required task and sink acknowledges durable state. Failed or timed-out checkpoints are discarded without advancing committed source progress.

## Barrier alignment

For multi-input operators, one input may receive a barrier before another. Aligned checkpoints pause the fast input and buffer post-barrier records until every input reaches the same barrier.

Alignment gives a clean boundary but can amplify backpressure. Unaligned checkpoints snapshot in-flight buffers along with operator state, reducing checkpoint time during congestion at the cost of larger snapshots and more complex recovery.

The platform can switch based on alignment duration and configured guarantees, with the choice recorded in checkpoint metadata.

## Exactly-once sink effects

The strongest common pattern is a two-phase sink:

1. Write checkpoint N output into a transaction or staging namespace.
2. Include the transaction handle in checkpoint state.
3. Commit only after checkpoint N completes globally.
4. Abort transactions for failed checkpoints.

For databases, use native transactions or idempotent upserts keyed by job, operator, checkpoint, and record identity. For object storage, write immutable files and atomically publish a manifest.

A sink that supports neither transactions nor idempotency can offer only at-least-once external effects even when internal state is exactly once.

## Failure recovery

When a task fails, the regional controller fences its attempt, cancels affected tasks, restores the latest completed checkpoint, and restarts from aligned source positions.

```mermaid
stateDiagram-v2
  Running --> Failing: Task or worker failure
  Failing --> Restoring: Attempts fenced and resources allocated
  Restoring --> Running: State and sources restored
  Restoring --> Failed: Retry policy exhausted
  Running --> Suspended: Operator request
  Suspended --> Restoring: Resume
```

Attempt epochs prevent a partitioned old worker from committing sink transactions or publishing checkpoint acknowledgements after replacement.

Region-level recovery restores from replicated durable state only when source, sink, and residency policy allow execution in the target region.

## Backpressure

When a downstream operator cannot keep up, bounded network buffers fill and upstream tasks slow their reads. Backpressure propagates to sources instead of consuming unlimited memory.

```mermaid
flowchart RL
  Sink[Slow Sink] -->|Buffers fill| Aggregate[Aggregate Task]
  Aggregate -->|Credit withheld| Shuffle[Shuffle Producer]
  Shuffle -->|Input slows| Source[Source Consumer]
```

Credit-based flow control gives receivers explicit control over sender buffering. Each job and channel has memory limits; excess data stays in replayable sources rather than worker heaps.

Metrics distinguish source lag, busy time, idle time, backpressured time, buffer utilization, and sink latency.

## Shuffle plane

Shuffle connects repartitioned operators. Low-latency streaming uses direct or proxied network channels; durable or hybrid shuffle can persist data for decoupled recovery.

Partition channels by upstream task, downstream partition, and execution attempt. Sequence numbers detect gaps and duplicates within a channel.

The scheduler prefers placement that reduces cross-zone traffic while maintaining failure isolation. Large jobs receive bandwidth reservations so one shuffle-heavy workload cannot starve others.

## Scheduling and placement

The scheduler considers region, tenant residency, CPU, memory, local SSD, accelerator needs, source and sink locality, state size, network topology, and failure-domain spread.

```mermaid
flowchart TD
  Tasks[Operator Task Groups] --> Region[Residency and Data Locality]
  Region --> Resources[CPU, Memory, Disk, and Network]
  Resources --> State[Existing State and Cache Locality]
  State --> Spread[Zone and Worker Anti-Affinity]
  Spread --> Reserve[Atomic Resource Reservation]
```

Stateful subtasks benefit from sticky placement but cannot depend on one machine. Local recovery caches speed restart; durable checkpoints remain authoritative.

Task slots reserve resources explicitly. Overcommit may be allowed for best-effort stateless jobs, not for memory-heavy stateful operators without eviction guarantees.

## Multi-tenancy and isolation

Jobs run in tenant-scoped sandboxes with authenticated source, state, and sink credentials. User functions receive no control-plane credentials and have deny-by-default network access.

Isolation controls include:

- Per-job process, container, or microVM boundaries
- CPU, memory, disk, network, and checkpoint quotas
- Artifact signing and vulnerability policy
- Secret references resolved to short-lived credentials
- Tenant-scoped encryption and state namespaces
- Fair scheduling and admission control
- Separate noisy-neighbor and high-assurance pools

Large or regulated tenants can use dedicated clusters while keeping the same control-plane API.

## Savepoints

A savepoint is an operator-triggered, retained state snapshot intended for upgrades, migration, cloning, or rollback. Unlike routine checkpoints, it is not automatically expired by checkpoint retention.

```mermaid
sequenceDiagram
  participant U as Operator
  participant C as Job Controller
  participant T as Running Tasks
  participant S as State Store
  U->>C: Create savepoint, optionally stop after completion
  C->>T: Trigger named snapshot
  T->>S: Persist portable operator state
  S-->>C: Verified state manifest
  C-->>U: Savepoint URI and compatibility metadata
```

The manifest records operator IDs, serializer schemas, key-group layout, artifacts, source positions, sink state, and platform version.

## Job upgrades

Upgrade modes include:

- Stateless rolling replacement
- Restore from savepoint with compatible state
- In-place operator code update where runtime permits
- Blue-green execution with output shadowing
- State migration through a declared transformer

Before upgrade, validate operator mapping, state schemas, source compatibility, sink ownership, and guarantee changes.

A shadow job can consume the same source from an earlier position and compare outputs without publishing to production sinks. Cutover fences the old sink generation before enabling the new one.

## Rescaling

To change parallelism:

1. Trigger a rescale checkpoint or savepoint.
2. Stop or fence current task attempts.
3. Compute new key-group assignments.
4. Place tasks with state locality where possible.
5. Restore only each task's assigned state blocks.
6. Resume sources from the shared checkpoint.

```mermaid
flowchart LR
  Old[4 Subtasks and Key Groups] --> Snapshot[Consistent Rescale Snapshot]
  Snapshot --> Assign[Reassign Key Groups]
  Assign --> New[8 Subtasks Restore in Parallel]
```

Online rescaling can transfer state while processing continues, then pause briefly for cutover. It is operationally complex and requires forwarding or dual ownership during migration; use fencing to ensure one active owner per key group.

## Autoscaling

Autoscaling considers source lag growth, busy time, backpressure, throughput per task, state size, checkpoint duration, and sink limits.

Scale-out only when downstream capacity exists. Adding source consumers while a database sink is saturated worsens queues and checkpoint pressure.

Use sustained signals, cooldowns, bounded steps, and predicted state-transfer cost. For large state, prewarming workers and local cache transfer may matter more than adding CPU.

Autoscaling changes are durable workflows and preserve the same recovery guarantees as manual rescaling.

## Schema evolution

Record schemas and state schemas evolve independently. Sources use versioned schemas with compatibility rules. Operators declare which versions they accept.

State serializer changes require:

- Backward-compatible reader
- Explicit migration function
- Savepoint transformation job
- Or state reset with acknowledged loss of historical context

The platform tests serializer compatibility against retained sample state before deployment. It never discovers an incompatible change only during production recovery.

## Joins

Stream-stream joins buffer records by key and time range until watermarks make unmatched results final. State size depends on input rates, join window, skew, and lateness.

Stream-table joins can use:

- Synchronous external lookup with caching
- Asynchronous lookup with bounded concurrency
- Broadcast reference state
- Versioned change stream maintaining local keyed state

External lookups weaken replay determinism unless results are versioned or captured. The job metadata states whether historical reprocessing can reproduce the same join.

## Skew handling

Hot keys overload one subtask regardless of parallelism. Detect skew through per-key sampling, task imbalance, state growth, and queue time.

Mitigations include hierarchical aggregation, key salting with a second combine stage, dedicated hot-key lanes, and application-specific partitioning.

Salting must preserve window and exactly-once semantics. The planner cannot safely split arbitrary non-associative functions.

## Backfills and unified processing

The same operator graph may run against bounded historical input and unbounded live streams. Backfills use separate capacity pools and explicit source ranges.

A common pattern:

1. Snapshot the live stream position.
2. Process historical data up to that position.
3. Publish a consistent backfill result or state snapshot.
4. Start live processing from the captured position.

Backfills write to isolated output generations and atomically publish after validation. They must not overwhelm live sinks or overwrite newer live results.

## Dead-letter and side outputs

Malformed records, schema failures, late events, and user-code exceptions follow explicit policies: fail the job, skip with metrics, retry, or emit to a side output.

Dead-letter records include source identity, position, error category, schema, job version, and safe payload reference. Sensitive payloads remain encrypted and access-controlled.

Silent drops are never the default for financial, security, or other critical pipelines.

## Control-plane availability

Running tasks receive immutable execution plans and continue during a control-plane outage. Regional leaders coordinate checkpoints and local recovery from replicated metadata.

New deployments, rescaling, and model changes pause when authoritative control state is unavailable. Data planes keep source leases and sink ownership only within fenced validity periods.

The global control plane never sits on the per-record path.

## Multi-region design

Jobs have a home execution region chosen by data locality, residency, source availability, sink placement, and capacity.

```mermaid
flowchart TB
  Global[Global Job Directory and Placement] --> A[Regional Control Plane A]
  Global --> B[Regional Control Plane B]
  A --> WorkersA[Workers and State A]
  B --> WorkersB[Workers and State B]
  State[(Replicated Durable Checkpoints)] --> A
  State --> B
  Sources[Regional Sources] --> WorkersA
  WorkersA --> Sinks[Regional Sinks]
```

Cross-region recovery requires a compatible source position, reachable sink, replicated checkpoint, approved residency, and fenced old execution epoch. If any is absent, preserve state and report unavailable rather than starting an inconsistent copy.

Active-active jobs partition ownership by key or source partition. One execution epoch owns each partition at a time.

## Observability

Track by tenant, job, operator, task, key group, source, and sink:

- Input and output rate, bytes, lag, and record age
- Event-time watermark and watermark skew
- Busy, idle, and backpressured time
- Network buffers and shuffle throughput
- State size, access latency, TTL cleanup, and compaction
- Checkpoint trigger, alignment, upload, completion, and failure
- Restart count, recovery time, and replay volume
- Late, malformed, retried, and dead-letter records
- Sink transaction age and commit latency
- Resource use, quota, and autoscaling decisions

Metrics must not use unbounded user keys as labels. High-cardinality diagnostics go to sampled profiles or tenant-scoped query stores.

## Reliability and degradation

| Failure | Safe behavior |
| --- | --- |
| Worker crashes | Fence the attempt and restore from the latest completed checkpoint |
| Checkpoint store slows | Increase interval or backpressure; do not claim durable progress |
| Source temporarily unavailable | Preserve state and positions; resume under source policy |
| Sink transaction times out | Abort or reconcile before retrying commit |
| Control plane unavailable | Existing executions continue from immutable plans |
| Schema registry unavailable | Use verified cached schemas; pause incompatible new versions |
| Shuffle congestion grows | Propagate backpressure and enforce job bandwidth limits |
| Region fails | Restore elsewhere only with fenced ownership and compatible durable state |

Checkpoint failure budgets prevent endless operation without recoverable state. A job can pause or fail after its last successful checkpoint becomes too old.

## Service objectives

Suggested objectives include:

- 99.99% job-control API availability
- 99.999% running data-plane availability excluding declared source and sink outages
- 99% of healthy jobs meeting configured checkpoint freshness
- Ordinary worker recovery beginning within ten seconds
- Zero sink commits from fenced task attempts
- No cross-tenant state or shuffle access
- Watermark, lag, and guarantee status available for every production job

Processing availability and result freshness are separate. A job can be running while its watermark is stuck and its business output is stale.

## Design Trade-offs

### Exactly once versus throughput

Coordinated state and sink transactions improve correctness and add checkpoint I/O, latency, and operational dependencies. Let jobs choose guarantees explicitly by business need.

### Local state versus remote state

Local state gives low-latency access but requires checkpointing and movement. Remote state simplifies elasticity but adds network latency and a shared dependency. Use a tiered design.

### Aligned versus unaligned checkpoints

Aligned checkpoints are compact and can stall under backpressure. Unaligned checkpoints capture in-flight data and may recover faster during congestion at greater storage cost.

### Low latency versus large batches

Small batches reduce latency and increase per-record overhead. Operator fusion, vectorized execution, and adaptive micro-batching balance both.

### Automatic scaling versus state movement

Rapid scaling helps stateless work. Moving terabytes of keyed state can cost more than temporary lag. Scale predictively and include transfer cost in decisions.

## Evolution path

1. Start with stateless operators, replayable sources, at-least-once processing, and basic scheduling.
2. Add keyed state, event time, watermarks, windows, and coordinated checkpoints.
3. Introduce transactional sinks, exactly-once mode, savepoints, and state-compatible upgrades.
4. Add elastic rescaling, autoscaling, durable shuffle, multi-tenant quotas, and regional recovery.
5. Mature with incremental state changelogs, online state migration, unified backfills, and automated correctness probes.

## Final Design Recap

The platform compiles streaming programs into versioned parallel operator graphs. Replayable sources, deterministic key groups, managed state, event-time watermarks, and coordinated barriers establish a consistent recovery boundary. Transactional or idempotent sinks extend that boundary to external effects when their capabilities permit.

Regional schedulers place isolated tasks near sources and state, while credit-based shuffle propagates backpressure instead of allowing unbounded queues. Savepoints, stable operator IDs, and key-group reassignment support upgrades and rescaling without discarding state. Explicit guarantees, fencing, temporal telemetry, and multi-region recovery rules keep the system honest about what it can preserve. The result is a stream processor that can run continuously at enormous scale while remaining recoverable, elastic, and understandable when data arrives late or machines fail.
