---
number: 105
title: Design an Offline-First Sync Platform
summary: Keep mobile field work usable without connectivity using durable local mutations, explicit conflict rules, and resumable synchronization.
category: Distributed systems
date: "December 24, 2026"
readTime: 14 min read
scale: 3M daily devices · 30K peak mutations per second
---

## Understanding the Problem

A field technician inspects equipment in a basement with no network. The mobile app must let them enter measurements, attach a photo, and finish a checklist. When the device reconnects, another technician may have edited the same work order or a dispatcher may have canceled it. The platform needs to preserve the technician's work and enforce the current work order rules.

Offline-first design gives the device a durable working copy. Local edits become visible as soon as they commit to local storage, with a status such as pending, synced, or needs attention. The server remains authoritative for shared business state. When a queued operation can no longer apply, the client keeps the user's draft available for review and displays the server's decision.

### Core Functional Requirements

- Read and edit assigned records during extended network outages.
- Persist local edits across process restarts and resume upload after reconnect.
- Pull incremental changes and resume from a durable cursor.
- Resolve concurrent changes according to the semantics of each operation.
- Transfer large attachments independently from ordinary record mutations.
- Recover clients with expired cursors and preserve pending local work.

### Core Non-Functional Requirements

- Commit ordinary edits locally within 100 milliseconds at p95 on supported devices.
- Keep accepted server mutations durable across one availability-zone failure.
- Bound client storage, request sizes, replay windows, and server work per sync session.
- Enforce current authorization at every server mutation and download.
- Preserve clear read and write behavior when a device has been offline for several days.

### Below the Line (Out of Scope)

The first release supports work orders, inspection forms, and photos. Real-time text co-editing, arbitrary database replication, and peer-to-peer synchronization are deferred.

## The Set Up

### Planning the Approach

Begin with a transactional local database, an outbox on the device, and an ordered server change feed. Implement retry and progress recovery before adding conflict-specific merges. Scope a feed to a partition whose updates can be ordered in the same transactional store that owns the records, such as a tenant workspace. A device assigned to several workspaces tracks a cursor for each.

Treat the local server replica and the user's proposed changes as separate layers. A server update replaces the replica's base row. Pending local changes are reapplied to the display according to their operation type. A rejected change leaves the overlay and moves into a review list with the original payload and reason.

## Back-of-the-Envelope Estimation

Assume 3 million daily devices and 50 mutations per device. That is 150 million mutations per day, about 1,740 per second on average. Plan for 30,000 per second during shift changes or after a regional connectivity outage. At an average of 800 bytes per change record, the feed grows by approximately 120 GB per day before indexes and replicas. Thirty days of feed retention therefore needs about 3.6 TB of raw storage.

If 10% of devices upload four 2 MB photos each day, media adds 2.4 TB per day. Put media bytes in object storage and keep references in the mutation log. Estimate download traffic separately. At six interested devices per change on average, the system delivers 900 million change records daily before batching and compression.

## High-Level Design

```mermaid
flowchart LR
    A[Mobile application] --> L[Local replica and outbox]
    L --> G[Sync API]
    G --> M[Mutation service]
    M --> S[Authoritative store]
    S --> F[Partition change feed]
    F --> G
    S --> P[Snapshot builder]
    P --> G
    A --> O[Attachment storage]
```

The device commits an outbox item and a local draft within one transaction. The mutation service commits the authoritative change, operation outcome, and feed entry together. Other clients learn about the change through cursor-based pulls. An optional push notification can wake the client to pull sooner. The ordered feed remains the source of replay.

## API and Data Model

| Record | Important fields |
| --- | --- |
| Local outbox item | Operation ID, workspace, entity, base version, intent, dependencies |
| Authoritative entity | Workspace, entity ID, version, business state |
| Mutation outcome | Workspace, authenticated device, operation ID, payload fingerprint, result |
| Change entry | Workspace, sequence, entity ID, version, change type |
| Snapshot manifest | Workspace, authorization scope, base cursor, page references |

`POST /sync/push` accepts a bounded batch and returns a separate outcome for each item. A batch can contain both successes and conflicts. A dependent operation waits for its prerequisite to succeed. For example, a photo attachment waits until both the parent inspection and the upload are ready. Reusing an operation ID with different content returns an error.

`GET /sync/changes?cursor=...` returns ordered events and a continuation cursor. The cursor represents the highest sequence scanned in that response, including entries filtered by permissions. A client applies the page and stores the new cursor in the same local transaction. If the process dies midway, it can fetch the same page again without losing changes.

## Potential Deep Dives

Trace three situations. A device uploads an inspection twice because it lost the first response. Two technicians edit different fields while offline and one attempts to complete the work order. A device reconnects after its feed cursor expires with unsent photos and form data still on disk.

## Conflict Resolution by Operation

A measurement update carries a field version and a proposed value. If another user changed a different field, the server can merge the update while preserving both edits. Compare field versions within the write transaction so concurrent requests cannot both pass a stale check. If two users changed the same measurement, show both values and let an authorized user choose.

An inventory adjustment can carry a delta rather than an absolute count. Independent adjustments commute if each is applied once. The server still enforces domain rules such as a non-negative stock balance in its transaction. A finalization operation validates the entire work order, including required evidence and current status. If a dispatcher canceled the order, the server rejects finalization and the client retains the inspection as a draft.

Avoid deciding conflicts using device timestamps. Mobile clocks can drift, and an edit recorded later may depend on older data. Use server versions to detect conflicts and operation-specific rules to resolve them. Preserve timestamps as evidence when they serve the product.

## Attachment Transfer

Allocate an upload session scoped to a workspace and proposed attachment. Upload directly to object storage, resuming confirmed parts after interruption. The server verifies size, integrity, and processing status before the metadata mutation links the object to an inspection. Keep the local file until the operation outcome confirms the link.

An upload may complete while the inspection is canceled. The server keeps the object unlinked, preserves the user's local draft, and deletes the unlinked upload after a grace period. Use attachment IDs and resumable sessions to avoid uploading the whole file again after a lost final response. The scheduler can prioritize small record mutations while media uploads wait for acceptable network conditions.

## Reliability and Failure Recovery

Retry an operation with the same ID after a timeout. The server looks up its committed outcome before checking optimistic versions again. Otherwise, a successful request with a lost response can appear as a conflict on retry. Keep deduplication history at least as long as the supported retry window. Operations issued before that window require reconciliation against current state before reissue, especially for non-idempotent deltas.

When a cursor expires, fetch a snapshot pinned to a known feed position. Build the replacement replica in temporary local tables and swap it in atomically. Preserve the outbox outside those tables, reconcile its expected versions against the snapshot, and then pull the feed suffix. A snapshot without a matching cursor can skip writes committed while the snapshot was being built.

Permission changes require special handling because filter decisions can change independently of entity mutations. Bind cursors to an authorization generation. When that generation becomes invalid, force a scoped rebuild and purge local rows outside the current assignment. A disconnected device learns about revocation on reconnect. If offline visibility itself needs a time limit, enforce an expiry on cached access and make that limit explicit in the product.

Track cursor lag, outbox age, duplicate rates, conflicts by operation type, snapshot rebuild frequency, and bytes transferred. Test crashes between local writes, lost responses after server commit, partial attachment uploads, and assignment changes during pagination. Run repeated reconnects with randomized retries and verify that all accepted changes converge and that pending drafts remain available.

## Design Trade-offs

| Choice | Benefit | Cost |
| --- | --- | --- |
| Semantic operations | Preserves business intent during conflicts | Each operation needs a documented merge rule |
| Ordered workspace feed | Simple replay and cursor semantics | Hot workspaces can bottleneck on sequencing |
| Long replay retention | Fewer full rebuilds for infrequent users | More log and deduplication storage |
| Separate media transfer | Small edits can sync while uploads resume | Requires attachment lifecycle and cleanup |

In an interview, walk a completed inspection through the point where the client loses its acknowledgment. Explain where identity and intent are stored, how replay determines the original outcome, and what happens when a later server decision prevents the remaining queued work from applying.
