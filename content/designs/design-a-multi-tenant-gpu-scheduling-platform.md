---
number: 103
title: Design a Multi-Tenant GPU Scheduling Platform
summary: Allocate shared GPU capacity across training, batch inference, and latency-sensitive workloads using topology-aware placement, quotas, and checkpoint-based preemption.
category: Machine learning systems
date: "December 22, 2026"
readTime: 16 min read
scale: 100K GPUs · 1M job submissions per day
---

## Understanding the Problem

Several teams share a GPU fleet. A training job may need 64 GPUs with fast network links between hosts. A batch job may need a single GPU for five minutes. An inference service needs spare capacity before user traffic arrives. The scheduler must decide which jobs may run, where to place them, and when reclaiming resources is worth the disruption.

A resource count alone cannot answer those questions. A pool with 64 free GPUs spread across 64 hosts may satisfy single-GPU batch work while being unable to place a distributed training job. Resource availability is a property of both quantity and topology.

### Core Functional Requirements

- Submit, inspect, and cancel jobs with CPU, memory, GPU, and topology requirements.
- Allocate capacity across tenants with quotas and priority classes.
- Start distributed jobs as a group and release incomplete reservations.
- Support checkpoint-aware preemption and retries.
- Expose why each job is queued and which constraint prevents placement.

### Core Non-Functional Requirements

- Make placement decisions within two seconds at p95 for eligible single-host jobs under normal load.
- Keep GPU assignments exclusive and reject stale controllers after failover.
- Preserve queued jobs and job history across scheduler restarts.
- Bound the effect of bursty submissions and unhealthy workers.
- Account separately for allocated, reserved, and physically healthy GPU capacity.

### Below the Line (Out of Scope)

The platform delegates model execution, checkpoint serialization, and node provisioning to separate systems. It consumes their status and exposes placement and capacity signals.

## The Set Up

### Planning the Approach

Start with a single scheduler owner per cluster, a transactional inventory, and a durable job queue. Use one transactional reservation path for both small and distributed jobs. Add topology-aware placement and fair sharing once accounting is correct. Add cluster routing after measuring the size and latency limits of one scheduler shard.

Keep placement computation outside the database transaction. A planner reads a snapshot and proposes a set of devices. The reservation transaction validates that proposal against current device ownership and quota. Conflicts trigger a fresh plan with bounded retries. This keeps the commit path short while preserving correctness under stale reads.

## Back-of-the-Envelope Estimation

Assume 100,000 GPUs across 12,500 eight-GPU hosts and 20 clusters. One million daily submissions average about 12 per second. A peak assumption of 200 per second covers synchronized arrivals such as scheduled pipelines and regional failover. Completion and cancellation events add separate load to the state store.

With one heartbeat per host every ten seconds, inventory receives roughly 1,250 heartbeats per second. Heartbeats and scheduling transactions have different scaling needs. Keep liveness updates out of the transaction path for ordinary reservations, and persist health transitions that change eligibility.

At 75% average allocation, the fleet provides 1.8 million allocated GPU-hours per day. If running workloads average 60% measured device utilization, the equivalent busy time is 1.08 million GPU-hours. These metrics expose different issues. Low allocation can point to fragmentation or queue policy, while low utilization within an allocation can point to input stalls or oversized requests.

## API and State

`POST /v1/jobs` accepts an idempotency key and a resource specification. The specification includes device type, GPUs per worker, worker count, topology requirements, queue, maximum runtime, and an optional checkpoint reference. The service returns a durable job ID. The authenticated identity determines the tenant, permitted queues, and maximum priority.

| Record | Key fields |
| --- | --- |
| Job | Tenant, request fingerprint, queue, desired state, latest attempt |
| Attempt | Attempt number, owner epoch, cluster, phase, checkpoint reference |
| Device | Cluster, host, topology group, GPU type, health, allocation generation |
| Reservation | Attempt, selected devices, expiry, startup deadline |
| Quota | Tenant, device class, guaranteed share, hard limit |

Keep job identity stable across retries and create a new attempt for each launch. A late completion from a previous attempt cannot complete the current job. Repeated submissions with an identical key and request return the existing job. A different request using the same key returns a conflict.

## High-Level Design

```mermaid
flowchart LR
    U[Job clients] --> A[Admission API]
    A --> Q[Durable queues]
    Q --> S[Cluster scheduler]
    H[Host agents] --> I[Device inventory]
    I --> S
    S --> R[Reservation store]
    R --> C[Launch controller]
    C --> H
    H --> O[Status and metrics]
    H --> K[Checkpoint storage]
```

Admission validates requests and classifies jobs. The scheduler chooses a tenant and job, consults inventory, and commits a reservation. The launch controller reconciles that reservation with host agents. A launch record becomes visible with the reservation commit so a controller crash between commit and dispatch cannot strand an otherwise valid placement.

## Potential Deep Dives

Use four cases to judge the design. A large training job waits behind a steady stream of small jobs. A host fails during a distributed launch. A checkpoint cannot finish before a preemption deadline. A scheduler loses its ownership lease while a launch command is in flight. Each case tests a different invariant.

## Fair Sharing and Queue Selection

Track guaranteed shares by tenant and GPU class, with a hard quota above the guarantee where borrowing is permitted. Compare current allocation against the tenant's configured share. A tenant below its guarantee gets preference within a priority class. Include reserved devices in the accounting so several launch attempts cannot consume the same quota headroom.

Backfilling lets smaller jobs start when the first queued job cannot fit. Without a bound, those jobs can continually consume the devices that a larger job needs. Reserve an eligible topology group for an aged job and backfill only work that can finish or be reclaimed before the reservation becomes usable. Runtime estimates are uncertain, so prefer reclaimable backfill and track reservation misses.

Dedicated inference headroom keeps latency-sensitive services responsive during bursts. Release unused headroom to interruptible jobs only when measured reclaim time fits the service's capacity deadline. Apply priority ceilings at admission so callers cannot evade fair sharing by declaring every job urgent.

## Topology-Aware Placement and Group Startup

Filter clusters by allowed region, GPU type, and free resources. Within a cluster, index eligible hosts by network group and device type. For a single-host job, pack allocations onto already partially occupied hosts where practical. For a multi-host job, prefer a group that meets its network constraints and preserves the largest contiguous free groups for later jobs.

Consider a job requesting eight workers with eight GPUs each on the same network fabric. Ninety free devices spread across two fabrics still yield zero feasible placements when each fabric has only 45. Report the largest eligible group and its available capacity in the queue diagnostic. This tells operators whether to free existing allocations, provision capacity, or revise the request.

Commit all selected devices together using conditional writes against allocation generations. Each worker reports readiness for the same attempt. Release the start barrier only when every worker is ready. A failed or timed-out startup triggers cancellation and reconciliation for the entire group. Devices return to the available pool after the relevant agents confirm cleanup or the hosts are fenced and recovered.

## Checkpoint-Aware Preemption

Choose victims by reclaimable topology, tenant priority, time since the last durable checkpoint, and restart cost. Reclaiming unrelated devices can interrupt several jobs without making a blocked placement feasible. Select victims only after calculating which feasible placement their resources would unlock.

Request a checkpoint with a deadline and keep the current allocation charged until the process releases its devices. The checkpoint becomes resumable after all required shards and a manifest have been committed. If the deadline expires, policy determines whether to abort reclamation or terminate and resume from the last complete checkpoint. Limit repeated preemptions and measure lost GPU-minutes as a direct cost of the policy.

## Reliability and Failure Recovery

Give each cluster scheduler a fenced ownership epoch. Transitions from that scheduler must match the active epoch. On takeover, the new scheduler reads durable reservations and reconciles them against worker state. Host commands carry attempt and allocation generations. An agent applies a command only to the matching allocation, and the control plane verifies current ownership before dispatching it.

A missing heartbeat makes a node suspect and excludes it from new placements. Lease expiry alone does not prove a GPU process stopped. Quarantine the host until an agent confirms cleanup or infrastructure fencing establishes that the old workload cannot still run. This deliberately trades capacity for exclusive device assignment during a partition.

Track queue age, placement latency, feasible capacity by topology, reservation conflicts, failed startups, checkpoint age, and lost work. Tests should inject a crash after reservation commit, a stalled participant at the start barrier, and a stale completion after an attempt is retried. Validate that every device belongs to at most one active allocation throughout each test.

## Design Trade-offs

| Decision | Benefit | Cost |
| --- | --- | --- |
| Pack smaller jobs | Preserves fully free hosts | Concentrates failures on busy hosts |
| Reserve space for aging jobs | Prevents large-job starvation | Can reduce short-term allocation |
| Use per-cluster ownership | Keeps placement and recovery local | Makes fleet-wide fairness approximate |
| Preempt with checkpoints | Reclaims capacity with less lost work | Adds storage load and reclaim delay |

In an interview, walk a 64-GPU job from submission to release. Explain where quota is checked, why the candidate devices form a feasible group, which transaction gives the job ownership, and how the system recovers if one worker never joins. Those choices connect the scheduling algorithm to the operational guarantees.
