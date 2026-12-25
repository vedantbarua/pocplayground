---
number: 106
title: Design a Virtual Waiting Room
summary: Protect a flash-sale checkout with fair admission, adaptive capacity control, and reliable recovery for queued users.
category: Distributed systems
date: "December 25, 2026"
readTime: 14 min read
scale: 2M queued visitors · 20K active checkout sessions
---

## Understanding the Problem

A limited product goes on sale and two million visitors arrive within minutes. Checkout can support only a fraction of those visitors at once. If everyone reaches checkout, database contention and timeouts can cause retries that further increase load. A virtual waiting room absorbs the burst and admits users at a rate the downstream system can sustain.

Waiting and purchasing are separate stages. Admission gives a visitor a temporary opportunity to use checkout. Inventory is allocated by the checkout service under its own transactional rules. A visitor who reaches the front of the queue can still encounter sold-out inventory.

### Core Functional Requirements

- Assign a durable queue entry and let users reconnect to it after refreshing.
- Preserve first-in, first-out order for visitors joining after the sale opens.
- Admit visitors gradually and give them a limited time to begin checkout.
- Show waiting, invited, admitted, expired, and sold-out states.
- Let operators pause admission, reduce capacity, or close the event.

### Core Non-Functional Requirements

- Absorb a two-million-visitor burst without overwhelming checkout.
- Prevent duplicate claims from consuming multiple checkout slots.
- Preserve acknowledged queue positions during an availability-zone failure.
- Bound status traffic, outstanding invitations, and recovery work.

### Below the Line (Out of Scope)

Payment processing, inventory allocation, and fulfillment belong to downstream services. The waiting room consumes their capacity and availability signals.

## The Set Up

### Planning the Approach

Start with one authoritative queue per event in its home region. Route status reads through regional gateways and use a replicated store for join, invitation, and claim decisions. A single active allocator per event makes ordering and capacity accounting straightforward. Independent events can use different shards.

For a scheduled launch, place visitors who arrive during a published pre-queue window into a randomized starting cohort. When the sale opens, freeze the cohort and append new arrivals after it in commit order. This avoids rewarding visitors for refreshing aggressively just before opening. A stable, persisted order ensures that a restart cannot reshuffle the cohort.

## Back-of-the-Envelope Estimation

Two million arrivals over 120 seconds average about 16,700 joins per second. Provision for a higher instantaneous peak and test contention on the event's sequence allocator. At 250 bytes per entry, one event needs roughly 500 MB of raw queue data before indexes and replicas.

If every waiting client polls every five seconds, the edge receives 400,000 requests per second. At 500 bytes per response, response bodies alone account for 200 MB per second. At a 20-second interval the load falls to 100,000 requests per second. Use jitter and increase the polling interval for users far from admission. Reserve faster status checks for those close to the head.

Suppose checkout can support 20,000 concurrent sessions and the average session lasts 100 seconds. A steady flow near 200 new sessions per second fills that capacity. This estimate gives a starting point for testing. An allocator also needs to account for invitation delays, abandoned sessions, and slower checkout during a degraded dependency.

## High-Level Design

```mermaid
flowchart LR
    U[Visitors] --> E[Edge waiting page]
    E --> J[Join service]
    E --> S[Status service]
    J --> Q[Replicated queue]
    Q --> A[Admission allocator]
    A --> P[Invitation and session store]
    P --> S
    E --> C[Claim service]
    C --> P
    C --> X[Checkout gateway]
    X --> O[Checkout services]
    O --> M[Capacity signals]
    M --> A
```

Serve the waiting page and public event state close to users. Write each queue entry in the event's home region. The allocator selects eligible entries and reserves capacity for invitations. The claim service verifies the caller and exchanges a valid invitation for a checkout session. Checkout ingress validates that session independently on protected routes.

## API and Data Model

| Operation | Behavior |
| --- | --- |
| Join event | Create an entry or return the existing entry for the visitor |
| Check status | Return queue state, an approximate wait, and a recommended polling interval |
| Claim invitation | Atomically convert the reserved slot to a checkout session |
| Release session | Mark a completed or abandoned session as finished |

Store the event ID, visitor identity, queue rank, invitation deadline, and state in the queue entry. Keep a unique constraint on event and visitor identity. A registered event can use an account identifier. A guest event can use a server-issued visitor identity, with the product accepting that duplicate prevention is weaker without account identity.

Use request IDs for retries and retain the committed outcome through the event. If a browser refreshes after a successful join, it receives the same entry. If the invitation claim succeeds but its response is lost, a retry returns the existing checkout session while it remains valid.

## Potential Deep Dives

Walk through a launch with a burst of joins, a checkout slowdown that halves capacity, and a failover while invitations are outstanding. Each scenario tests a different guarantee. Join ordering must survive retries. Capacity must decline before downstream saturation becomes a cascade. Failover must preserve slots that have already been promised.

## Queue Ordering and Status

Assign ranks at durable commit. Server arrival timestamps alone can disagree between regions or workers. To reduce contention, group nearby joins into a bounded batch, allocate a contiguous rank interval, and commit the batch in its defined order. An operation becomes visible only after its rank is durable. If batches are processed concurrently, publish them in rank order before the allocator advances past them.

Use a durable sequence cursor for allocator progress and explicitly handle canceled entries. An invitation that expires is terminal for that entry, with rejoining governed by event policy. This makes ordering predictable when a device stays offline. Publish aggregate progress for the event and combine it with the visitor's rank to produce a rough estimate. Skipped entries and changing capacity make an exact time promise unreliable.

Public progress can be cached across visitors. Private entry state and invitation credentials require visitor-scoped reads. A stale status replica may say a user is still waiting for one polling interval. Claiming an invitation always checks current authoritative state.

## Admission and Capacity Control

Use a concurrency ceiling and a rate limit together. The concurrency ceiling counts active sessions plus outstanding invitations. A claim moves one slot from invited to active without changing the total. A transaction creates the invitation only if there is remaining capacity and the queue entry is eligible. Expired invitations release capacity through conditional updates that cannot race a successful claim.

Observe checkout error rate, latency, session duration, and saturation. Begin with a measured safe admission rate. Reduce it quickly when error or latency thresholds are breached and increase it gradually after a sustained healthy period. Introduce a minimum sample size and a cooldown so short fluctuations do not cause repeated stops and starts. When measurements stop arriving, stop raising admission and fall back to a configured conservative rate or pause.

Use finite session lifetimes so abandoned tabs release capacity. Choose a lifetime that covers normal checkout time and allow bounded extensions for sessions already in progress. Expiration and completion reports can race, so make slot release conditional on the stored session state. Keep purchase confirmation separate so a delayed completion report cannot undo a committed order.

## Reliability and Failure Recovery

Use an allocator ownership epoch verified by the reservation store. On failover, the replacement reads the durable queue cursor and outstanding invitation and session counts. The old allocator cannot create more invitations after losing ownership. Advance the cursor and write invitation state in the same commit so a crash between allocation and notification leaves a discoverable invitation.

If the authoritative store is unavailable, continue serving the waiting page and cached public progress. Pause new claims and invitations until the store recovers. Keep existing checkout sessions valid within their issued lifetime when ingress can still verify them. During recovery, stagger status requests and cap replay work to avoid turning reconnection into a second traffic spike.

Watch join latency, entry age, invitation expiration, claim conversion, active session accounting, and downstream errors. Test simultaneous claims from two tabs, an expiration racing a claim, allocator failover after invitation commitment, and closure while a visitor is invited. Load tests should include clients refreshing in lockstep and a downstream service that begins timing out while queue traffic remains healthy.

## Design Trade-offs

| Choice | Benefit | Cost |
| --- | --- | --- |
| Home-region sequencing | Stable ordering within an event | Higher join latency for distant visitors |
| Adaptive polling | Low infrastructure complexity | Status updates arrive with a delay |
| Reserve capacity at invitation | A timely claim has a slot | Unclaimed invitations tie up capacity |
| Conservative recovery | Protects checkout when capacity is uncertain | Waits can last longer during incidents |

In an interview, explain how one visitor moves from a durable rank to an invitation to an active session. Then reduce checkout capacity by half while invitations are outstanding. Describe how the allocator honors already reserved slots, pauses new invitations, and resumes as sessions finish.
