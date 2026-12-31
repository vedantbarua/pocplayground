---
number: 111
title: Design a Real-Time Transit Arrival Platform
summary: Turn noisy vehicle positions into reliable arrival predictions using trip matching, freshness-aware estimates, and scalable stop-level reads.
category: Real-time systems
date: "December 31, 2026"
readTime: 14 min read
scale: 100K active vehicles · 20K position updates per second
---

## Understanding the Problem

A rider opens an app to decide whether to walk to the bus stop. The schedule says five minutes, but the bus is delayed and its last position came from a tunnel entrance two minutes ago. An arrival platform combines the schedule, vehicle observations, and service changes to decide whether it can offer a useful prediction. A countdown based on stale information can be worse for the rider than a published timetable.

A route describes a public service, and a trip describes one run of that service on a particular service date. A stop can occur twice on a loop. Store the sequence of stop visits within the trip so a prediction for one visit cannot accidentally replace the other. This identity also makes arrivals traceable when the same bus serves several trips in a shift.

### Core Functional Requirements

- Import schedules, stop sequences, and service changes.
- Ingest vehicle locations and associate them with active trips.
- Predict arrival times for upcoming stop visits.
- Display the source and freshness of each estimate.
- Publish cancellations and skipped stops separately from ordinary delay estimates.

### Core Non-Functional Requirements

- Sustain 20,000 vehicle updates per second during peak operation.
- Publish updated predictions within ten seconds at p95 under normal conditions.
- Target stop-board reads below 150 milliseconds at p95.
- Keep schedule reads available when telemetry or prediction is delayed.
- Prevent stale processing from reviving canceled service.

### Below the Line (Out of Scope)

The first version supports fixed-route buses. Fare collection, journey planning, dispatch commands, and demand-responsive routing are separate systems. The platform publishes predictions for riders and consumes authoritative service decisions from operators.

## The Set Up

### Planning the Approach

Start with the schedule and a stop-board API. This gives every supported stop a usable baseline and gives the team a way to measure how often live predictions improve on the timetable. Next, ingest vehicle observations and use explicit trip assignments where the operator supplies them. Add inference for missing assignments after defining a confidence threshold and tracking mistaken matches.

Keep raw observations, trip state, and rider-facing projections separate. A late ping may help a historical analysis without changing the current position. A cancellation immediately changes rider-facing availability even when the last telemetry still looks healthy.

## Back-of-the-Envelope Estimation

At 100,000 active vehicles reporting once every five seconds, the system receives 20,000 observations per second. At 250 bytes per normalized event, that is about 5 MB per second before protocol overhead and replication. If peak traffic continued all day, raw storage would grow by about 432 GB per day. Size hot storage using actual active hours and set separate retention for archived observations.

Publishing a new estimate for eight stops on every observation would produce up to 160,000 projection updates per second. Recompute at a bounded cadence and publish material changes, such as a delay shifting by more than a chosen threshold or a change in freshness status. Always publish cancellations and skipped stops promptly. Measure the change in prediction age after coalescing updates so a storage optimization does not silently dilute freshness.

## High-Level Design

```mermaid
flowchart LR
    V[Vehicle devices] --> I[Position ingestion]
    I --> L[Durable event log]
    L --> T[Trip matching workers]
    S[Schedule and service changes] --> T
    T --> E[Arrival estimator]
    S --> E
    E --> P[Stop board projection]
    S --> P
    P --> A[Arrival API]
    A --> R[Rider applications]
```

Ingestion checks source identity and writes observations to a replicated log. Workers partition observations by vehicle for stable processing order. Trip matching maps each vehicle to a scheduled run and tracks progress along its shape. The estimator produces upcoming stop visits. A projection keyed by stop supports cheap reads without querying every vehicle in the system.

## API and Data Model

| Record | Important fields |
| --- | --- |
| Observation | Operator, vehicle, device session, sequence, measured time, coordinates, accuracy |
| Trip instance | Operator, service date, trip ID, schedule version, service status |
| Stop visit | Trip instance, stop sequence, stop ID, planned arrival |
| Prediction | Stop visit, estimated arrival, confidence, observation time, revision |

`GET /v1/stops/{id}/arrivals` returns upcoming stop visits with scheduled and estimated arrival times, estimate freshness, and service status. An arrival with no reliable estimate carries a scheduled time and an explicit scheduled-only source. Return absolute instants so clients can render countdowns with their own display clocks. Use service dates for trip identity so a trip that crosses midnight stays attached to the correct schedule.

## Potential Deep Dives

Follow a bus through two routes that overlap downtown, a tunnel that interrupts telemetry, and a cancellation that arrives while a worker is publishing a prediction. These cases test the distinction between position, trip identity, and authoritative service status.

## Trip Matching and Progress

Prefer a validated operator assignment. When an assignment is unavailable, narrow candidate trips using the service time, route direction, nearby route shapes, and previous matches. Project the position onto each candidate shape and use a short observation history to judge whether movement is consistent with that candidate. Two routes on the same street may be indistinguishable until they diverge. Keep the vehicle unassigned or retain the last confident match for a bounded time rather than switching on each noisy sample.

Track progress along the shape by distance and stop sequence. A loop may pass the same intersection several times, so proximity alone cannot establish which stop comes next. Use previous progress and travel direction to distinguish visits. Repeated observations behind a previous stop can indicate positioning noise, a detour, or the wrong trip. Keep the last confident state until enough evidence supports a change and mark uncertain forecasts accordingly.

## Predicting Arrivals

A baseline estimator sums the remaining time on the current segment, expected travel time for later segments, and expected dwell at intermediate stops. Use observed travel times by route direction and time band where enough observations exist. Fall back to a broader time band or timetable durations when a segment has little history. A stable baseline makes prediction errors easier to investigate before more complex models are introduced.

For example, the bus is halfway through a segment with three minutes of estimated travel remaining. It then has one minute of dwell and a four-minute segment before the rider's stop. The estimated arrival is eight minutes away. If the bus stops reporting, time passing alone does not prove that it completed the first segment. Widen uncertainty as observations age and fall back to scheduled-only status at a defined threshold. A return to live estimates requires a fresh observation consistent with the matched trip.

Compare predictions against confirmed stop arrivals at fixed lead times. Report absolute error and coverage together. A system that hides most difficult predictions may show low error while offering little help to riders. Break results down by route, time of day, and prediction horizon to detect recurring gaps.

## Reliability and Failure Recovery

Deduplicate observations with operator, vehicle, device session, and sequence. Preserve event time and receipt time. When events arrive out of order, record them for analysis and prevent older observations from rolling the live vehicle state backward. A device restart opens a new session so a reset sequence counter does not collide with previous observations.

Version predictions and carry the schedule and service revision on each write. A cancellation advances the authoritative service revision and suppresses old predictions in the read path. Projection writes check the current revision so a worker that computed an arrival before cancellation cannot reintroduce it afterward. A detour may invalidate shape matching, in which case keep service status visible and suspend affected live estimates until an applicable shape is available.

Cache stop boards briefly and coalesce refreshes at busy stations. Include freshness deadlines so a cached live estimate naturally becomes stale if updates stop. Rebuild projections using the latest schedule, active service changes, and recent vehicle checkpoints. Monitor input delay, trip-match confidence, stop-board age, forecast error, and the fraction of departures with live estimates. Test duplicate and late observations, position resets, overnight service, repeated stops, and cancellation racing a prediction write.

## Design Trade-offs

| Choice | Benefit | Cost |
| --- | --- | --- |
| Precompute stop boards | Fast reads during passenger peaks | Additional writes and projection lag |
| Require confident trip matches | Fewer predictions assigned to the wrong trip | Less live coverage on overlapping routes |
| Coalesce minor changes | Controls write amplification | Adds a bounded delay to ordinary updates |
| Fall back to the timetable | The rider still has a departure reference | Scheduled times may miss current conditions |

In an interview, trace one bus through a period without telemetry and a later cancellation. Explain which information remains useful to the rider, how the API communicates uncertainty, and where the system prevents an old estimate from reappearing.
