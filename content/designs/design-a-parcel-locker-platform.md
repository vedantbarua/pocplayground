---
number: 109
title: Design a Parcel Locker Platform
summary: Reserve compartments, coordinate deposits and pickups, and reconcile physical door events after interrupted connections.
category: Distributed systems
date: "December 29, 2026"
readTime: 14 min read
scale: 50K locker sites · 1.5M parcels per day
---

## Understanding the Problem

A courier arrives at a locker bank with twelve packages. The platform must assign each parcel a compartment that fits, let the courier deposit it, and let the intended recipient collect it later. Connectivity can fail after a door opens. The cloud then has an incomplete view of a physical action that may already have happened.

A compartment is reusable inventory with a physical state. A reservation expiry can release a compartment that was never opened. Once opening has been attempted, reuse requires evidence that the previous operation ended and the compartment is empty. This distinction prevents a network timeout from assigning a door containing one customer's parcel to another customer.

### Core Functional Requirements

- Reserve a compartment by site and size.
- Authorize couriers to deposit assigned parcels and recipients to initiate pickup.
- Track reservations, door sessions, occupancy, and device health.
- Notify recipients after a deposit is confirmed.
- Recover interrupted operations and route ambiguous cases to operators.

### Core Non-Functional Requirements

- Keep acknowledged reservations durable across a single availability-zone failure.
- Prevent overlapping active assignments for a compartment.
- Target a sub-second authorization response at p95 for connected sites under normal load, excluding mechanical movement.
- Bound reconnect traffic and keep unhealthy compartments out of the available pool.
- Maintain a traceable history of state changes and operational interventions.

### Below the Line (Out of Scope)

The first release covers single-parcel deposits and pickups at one locker bank per reservation. Route planning, payment collection, and customer identity enrollment are separate products.

## The Set Up

### Planning the Approach

Start with connected lockers, transactional reservations, and an embedded controller that persists door events locally. Keep one authoritative reservation shard per site and a separate device event stream. Add reconnect and reconciliation before introducing more complicated allocation policies. A pickup already authorized by the controller may finish during a disconnect, while starting a new pickup requires a connection in this version.

Define the completion evidence with the hardware team. A door-close switch reports door position. An occupancy sensor provides an independent signal about contents, with known false positives and false negatives. Use courier or recipient confirmation alongside sensor readings, and route inconsistent evidence to review. The product must express uncertainty explicitly.

## Back-of-the-Envelope Estimation

Assume 50,000 sites with 40 compartments each, for two million compartments. At 1.5 million parcels per day, the platform handles three million deposit and pickup sessions combined. That averages about 35 sessions per second. Plan for 350 per second during synchronized delivery and pickup periods, and test high-volume sites individually.

At eight stored events per session, about 24 million events arrive daily. Events averaging 400 bytes contribute roughly 9.6 GB per day before replication and indexing. One heartbeat per site every 30 seconds adds about 1,667 messages per second. Store recent heartbeat state separately so it does not contend with durable parcel and compartment updates. If parcels remain for an average of 24 hours, approximately 1.5 million compartments are occupied at steady state. Peak occupancy varies with location, size mix, and collection delays.

## High-Level Design

```mermaid
flowchart LR
    C[Courier and recipient apps] --> A[Locker API]
    A --> R[Reservation and session store]
    A --> G[Device gateway]
    G --> L[Locker controller]
    L --> D[Door and occupancy sensors]
    L --> G
    G --> E[Durable device events]
    E --> P[State reconciler]
    P --> R
    P --> N[Notification outbox]
    P --> O[Operator review queue]
```

The reservation service commits a compartment assignment before returning success. The device gateway routes short-lived commands to the active controller connection. The controller persists command acceptance and subsequent sensor evidence in a local journal. The reconciler combines cloud sessions with controller events to advance the parcel workflow. Recipient notification follows a committed deposit, using an outbox so a crash cannot silently discard it.

## API and Data Model

| Record | Important fields |
| --- | --- |
| Compartment | Site, door ID, size class, allocation generation, state |
| Parcel assignment | Parcel, compartment, courier, recipient, reservation deadline |
| Door session | Session ID, assignment, action, controller generation, expiry, status |
| Device event | Controller, journal sequence, session ID, sensor observation |

`POST /reservations` accepts parcel dimensions, a site, and a request ID. A retry returns the original result for that request. `POST /assignments/{id}/deposit` and `POST /assignments/{id}/pickup` return the existing active session when an identical request is retried. An application can query a session after a timeout to learn whether it is pending, confirmed, or under review.

The controller associates every command with a compartment generation and session ID. A locker containing a different allocation cannot apply an old command. Persist assignment changes, session transitions, and published outcomes with version checks so concurrent operations observe one authoritative state.

## Potential Deep Dives

Trace a reservation that expires moments before a courier arrives, a lost response immediately after a door opens, and a power failure before pickup confirmation. These scenarios distinguish a safe retry from a physical action with an unknown outcome.

## Compartment Allocation

Index available compartments by site and size. Pick the smallest compatible size first to preserve larger compartments for parcels that need them. Use actual dimensions when door opening and interior geometry differ. A size class can narrow candidates, with dimensional eligibility checked before commit.

Conditionally update the candidate from available to reserved in the same transaction that creates the parcel assignment. If a second courier races for the same compartment, one transaction succeeds and the other tries a different candidate. Treat availability shown on a search page as a hint. The reservation is the capacity commitment.

Expire untouched reservations with a checked state transition. Before issuing an open command, move the compartment into a deposit session state that blocks automatic expiry and reuse. The two transitions compete on the same version. If expiration wins, the courier needs a fresh reservation. If session creation wins, the controller and reconciler determine the outcome.

## Physical Actions and Reconciliation

A retried command must reference the same session and must not cause another automatic unlock. The controller records acceptance before actuating the door. If power fails between the journal write and actuation, the journal alone cannot prove whether the door moved. On restart, the controller reads door and occupancy state and reports uncertainty if the observed state cannot establish a safe outcome. New attempts require an explicit recovery decision.

Consider a courier who closes a door just before the network drops. The controller records the close and occupancy evidence locally. The server leaves that compartment assigned while waiting. After reconnection, the controller sends journal entries after the server's last contiguous acknowledged sequence. The server commits each event before acknowledging it and deduplicates on controller and sequence. When the logged evidence meets the deposit completion rule, the reconciler commits the parcel as stored and queues the notification.

Pickup follows the same physical boundary. Unlocking is the beginning of a pickup. A closed door with accepted evidence of vacancy ends the session and releases the compartment. A contradictory observation leaves it in review. Support staff can inspect the event history and confirm the outcome after checking the locker.

## Reliability and Failure Recovery

Partition by site to keep reservation and compartment transactions local. Use one active controller generation per locker bank. A replacement device must synchronize current assignments and complete a local inspection or an equivalent verified recovery procedure before serving doors with ambiguous state.

After an outage, prioritize current health and unresolved sessions over background analytics uploads. Keep a bounded local journal and stop accepting new actions if the controller cannot record the required evidence. Track unacknowledged entries until the server commits them, and compact only the acknowledged prefix subject to local retention policy.

Monitor occupied time by size class, reservation expiry, reconnect lag, ambiguous sessions, and the time between door opening and resolution. Test a duplicated pickup request, loss of the first open response, an expired reservation racing a deposit, an out-of-order device event, and controller restart between command acceptance and actuation. In every case, check that an occupied compartment cannot return to the available pool without accepted release evidence.

## Design Trade-offs

| Choice | Benefit | Cost |
| --- | --- | --- |
| Site-local allocation | Simple ownership and transaction boundaries | Cross-site booking needs separate coordination |
| Smallest compatible compartment | Preserves large-door capacity | Depends on reliable parcel dimensions |
| Local event journal | Recovers completed actions after disconnection | Requires persistent storage and careful replay |
| Quarantine ambiguous compartments | Prevents premature reassignment | Reduces available capacity until review |

In an interview, follow one parcel from reservation through pickup, then disconnect the locker immediately after opening. Explain what each side knows, which state prevents reassignment, and what evidence allows the door to return to the available pool.
