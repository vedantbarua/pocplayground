---
number: 107
title: Design a Building Energy Monitoring Platform
summary: Ingest delayed meter readings, reconcile energy totals when data arrives out of order, and expose coverage and corrections on building dashboards.
category: Data systems
date: "December 26, 2026"
readTime: 14 min read
scale: 2M meters · 48M readings per day
---

## Understanding the Problem

A facilities team wants to know how much energy each building used yesterday and which sites are consuming unusually high amounts overnight. Meters transmit cumulative readings every hour. A gateway may lose connectivity for a day and upload its backlog after the dashboard has already displayed preliminary totals. The platform needs to revise those totals while explaining how much of the day it actually observed.

A cumulative reading is the meter's lifetime register at a point in time. Energy consumed between two consecutive readings is the difference between their registers. A missing reading can therefore leave the total energy across several hours known while making its hourly distribution unknown. This distinction determines what the dashboard can promise.

### Core Functional Requirements

- Ingest hourly readings and accept delayed batches from offline gateways.
- Display hourly and daily energy usage across meters and buildings.
- Track coverage, estimated allocations, and corrected values.
- Detect register discontinuities and support meter replacement.
- Notify operators when overnight consumption or reporting gaps exceed configured thresholds.

### Core Non-Functional Requirements

- Acknowledge ingestion within 250 milliseconds at p95 under normal load.
- Process accepted readings into dashboards within five minutes at p95 under normal load.
- Keep acknowledged readings durable through a single availability-zone failure.
- Bound the recalculation cost of large backfills and expose processing lag.
- Enforce building and tenant access on dashboard queries and exports.

### Below the Line (Out of Scope)

This version provides monitoring and operational alerts. Utility billing, remotely controlling equipment, and instantaneous power-quality analysis remain separate products.

## The Set Up

### Planning the Approach

Begin with one register per meter, fixed reporting intervals, and a history query for one building. Store raw measurements and build interval and rollup projections that can be reconstructed. Add anomaly detection only after usage and coverage are reliable, since missing data can look like a building becoming more efficient.

Represent registers as integers in a configured base unit such as watt-hours. Store meter configuration with an effective time so old measurements keep their original scale when hardware changes. For the first version, support a single import register per meter. Separate import and export registers can be modeled as independent series later.

## Back-of-the-Envelope Estimation

Two million meters reporting hourly produce 48 million readings per day, about 556 per second on average. If most devices report within the first two minutes of each hour, the resulting rate is about 16,700 per second before retries. A gateway reconnecting with six days of data sends up to 144 readings per meter, so request limits should apply to both sample count and bytes.

At 200 bytes per normalized reading, primary raw storage grows by roughly 9.6 GB per day and 3.5 TB per year before indexing and replication. Retaining every reading at query speed is unnecessary. Keep recent points in ordered storage for reconciliation and use a durable archive for history and controlled rebuilds. Materialize building totals because a dashboard should avoid scanning the history of every meter at request time.

## High-Level Design

```mermaid
flowchart LR
    M[Meter gateways] --> I[Ingestion API]
    I --> L[Durable reading log]
    L --> A[Raw archive]
    L --> R[Interval reconciliation]
    R --> P[Meter interval store]
    R --> B[Building rollups]
    P --> Q[Query API]
    B --> Q
    B --> N[Alert evaluation]
```

The ingestion API validates gateway identity and meter assignment before appending to the replicated log. Reconciliation processes readings partitioned by meter installation. It computes intervals and records updates for the rollup workers. The query API exposes the latest completed projection and its freshness. Alert evaluation reads that same usage and coverage state.

## API and Data Model

| Record | Important fields |
| --- | --- |
| Reading | Tenant, installation, sample ID, measured time, received time, register |
| Installation | Physical meter, building, active period, unit scale |
| Interval | Installation, predecessor and successor IDs, measured energy, quality |
| Rollup contribution | Building, time bucket, interval ID, energy, covered duration, revision |
| Building bucket | Usage, estimated usage, expected coverage, observed coverage, revision |

`POST /v1/readings:batch` returns which samples were durably accepted and which failed validation. Accepted samples are queryable after projection. A retransmission carries the same installation and sample ID. Duplicate IDs with identical payloads are harmless. Reusing an ID with different content surfaces a conflict that requires explicit correction.

`GET /v1/buildings/{id}/usage` returns buckets for a requested time range along with coverage and last-updated timestamps. A present bucket with zero measured consumption is different from a bucket with no usable coverage. Consumers should render missing readings distinctly so a silent gateway does not appear to be a building that used no power.

## Potential Deep Dives

Trace a delayed reading that splits an existing interval, a meter replacement during a reporting gap, and a crash during correction delivery. The platform must revise the affected totals, preserve gaps where actual usage is unknown, and apply a retried correction only once.

## Reconciling Delayed Readings

Index each installation's readings by measured time. When a new reading arrives between two existing samples, find its predecessor and successor. Remove the old interval from predecessor to successor and add the two replacement intervals. For an append at either end, there is only one neighboring interval to create. Keep reconciliation serialized per installation or use optimistic state versions to detect overlapping changes.

Suppose a meter reads 100 kWh at 09:00 and 112 kWh at 11:00. The system initially knows that those two hours used 12 kWh combined. If it shows an hourly allocation of 6 kWh each, both numbers must be marked as estimates. A late 10:00 reading of 103 kWh replaces the allocation with measured hourly usage of 3 kWh and 9 kWh. The two-hour total remains 12 kWh, while the hourly results change.

Meter replacement creates a new installation identity. A decreasing register within one installation is classified as a discontinuity unless the meter has a known wrap modulus and the resulting delta passes plausibility checks. Record an unknown interval when there is insufficient evidence. The first valid sample in a new installation establishes a baseline, and subsequent samples can resume interval calculation.

## Rollups, Coverage, and Alerts

Emit contribution replacements with stable identities and revisions. A rollup worker updates the stored contribution and the bucket total in one transaction. If it encounters the same revision again, it skips it. Keep removed contributions as tombstones through the replay window so a delayed older message cannot resurrect a superseded value. Apply all replacements touching a given bucket in one commit to avoid briefly counting both an old interval and its split replacements.

Use UTC instants for stored interval boundaries. Build daily views using the building's configured time zone. A day around a daylight-saving transition can span 23 or 25 hours. Calculate expected coverage from the duration of the local day and the meters active during that period. Coverage can distinguish confirmed samples, gaps, and time allocated proportionally across coarse intervals.

An overnight alert compares consumption with a historical baseline only when the measured coverage is sufficient. A separate alert detects reporting gaps. Evaluate after a configurable lateness delay and update an existing alert record if later measurements change its conclusion. This keeps a backfill from sending repeated notifications for the same window.

## Reliability and Failure Recovery

Commit interval updates together with a durable outbox record. If a worker crashes after writing the interval and before publishing the correction, a relay can recover the outbox. If it crashes after publication, the downstream contribution revision makes the retry safe. Persist meter processing progress only after the state and outbox commit.

Throttle backfills separately from live processing. A reconnecting gateway can resume accepted batches using sample IDs. Readings older than the fast correction horizon enter a repair queue that rebuilds affected intervals from archived measurements, including their boundary neighbors. Publish repaired results against a checked projection version so a rebuild cannot overwrite a newer live correction.

Track receipt lag, processing lag, coverage by building, discontinuities, duplicate samples, and correction volume. Test permutations of the same samples and compare the final projection with a clean rebuild. Include a worker crash between interval commit and publication, repeated delivery of a removal, meter swaps, and both daylight-saving transitions.

## Design Trade-offs

| Choice | Benefit | Cost |
| --- | --- | --- |
| Store cumulative readings | Can recover total usage across some gaps | Hourly allocation may remain uncertain |
| Materialize building rollups | Keeps dashboards fast | Corrections need durable propagation |
| Process recent corrections automatically | Improves dashboard freshness | Very old changes require a separate repair path |

In an interview, walk through the 09:00 to 11:00 interval and explain what changes when the 10:00 reading arrives. Show how the service replaces the old contribution, distinguishes measured and estimated values, and proves that a retry leaves the building total unchanged.
