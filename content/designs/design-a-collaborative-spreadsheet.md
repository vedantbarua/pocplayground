---
number: 104
title: Design a Collaborative Spreadsheet
summary: Build a spreadsheet with concurrent editing, incremental formula recalculation, revisioned results, and reliable recovery from interrupted sessions.
category: Collaborative systems
date: "December 23, 2026"
readTime: 14 min read
scale: 2M daily editors · 30K peak edits per second
---

## Understanding the Problem

A spreadsheet combines shared editing with a computation engine. When someone changes a cell, collaborators need to see the edit and every affected result. A single input can affect thousands of formulas across sheets. Changes can also alter the dependency graph itself, such as when a user replaces a formula or moves a referenced row.

The central design decision is what users observe between an edit and completion of recalculation. This design acknowledges durable edits immediately and labels formula results with the revision they describe. A client can display the latest input alongside an older result marked as calculating. An export that requires a consistent snapshot waits for the requested revision or returns a pending status.

### Core Functional Requirements

- Edit values and formulas and insert, remove, or move rows and columns.
- Synchronize accepted edits across online collaborators and reconnecting clients.
- Recalculate affected formulas, including references across sheets.
- Detect circular references and surface errors in dependent formulas.
- Support revision history and consistent exports.

### Core Non-Functional Requirements

- Acknowledge ordinary edits within 150 milliseconds at p95 for clients near the workbook's home region.
- Preserve acknowledged edits across a single availability-zone failure.
- Bound memory and computation for large pastes and high-fan-out formulas.
- Isolate workbook access and enforce per-workbook and per-tenant work limits.

### Below the Line (Out of Scope)

The first version covers grid editing and a defined set of deterministic formulas. Macros, external data connections, and automatic merging of offline structural edits are deferred.

## The Set Up

### Planning the Approach

Start with one ordered edit stream per workbook, a sparse cell store, and a single calculation worker per active workbook. Make replay deterministic before introducing parallel workers. The edit log establishes the order of user actions. Calculation is a derived projection that can lag, restart, and rebuild independently.

Use stable row and column identities. Display coordinates such as B4 depend on the revision's row and column order. When a client submits a formula, resolve references using the client's base revision, then validate that the referenced identities still exist. Relative references retain enough metadata for copying a formula to a new location. Ranges also need explicit rules for insertion at and between their endpoints.

## Back-of-the-Envelope Estimation

At 2 million daily editors and 150 committed operations per editor, the service stores 300 million operations per day, approximately 3,500 per second on average. Plan for 30,000 per second at peak. At 500 bytes per operation on average, the raw stream grows by about 150 GB per day before replication and indexing. Large pastes can dominate tail sizes, so cap both the number of cells and the encoded bytes per operation.

At eight active recipients per operation near peak, gateways may send 240,000 edit deliveries per second before batching and before sending calculation updates. One popular workbook can dominate a gateway. Workbook-level batching and separate calculation quotas matter alongside fleet averages.

## High-Level Design

```mermaid
flowchart LR
    C[Spreadsheet clients] --> G[Session gateways]
    G --> W[Workbook owner]
    W --> L[Replicated edit log]
    L --> F[Formula workers]
    L --> S[Snapshot builder]
    F --> R[Revisioned results]
    L --> B[Update fanout]
    R --> B
    B --> G
```

The workbook owner authorizes and sequences edits. It atomically persists the operation and its deduplication record before acknowledgment. The snapshot builder periodically materializes a revision, while formula workers read committed edits and publish versioned results. Gateways distribute ordered edit batches and calculation updates tagged with the revision they belong to.

## API and Data Model

`POST /workbooks/{id}/operations` accepts an operation ID, base revision, target identities, and payload. An accepted request returns the committed revision. A duplicate operation ID returns the recorded outcome for the same payload. The client subscribes with its last applied revision. The server replays retained edits or sends a snapshot and subsequent changes if the cursor is too old.

| Record | Important fields |
| --- | --- |
| Operation | Workbook, revision, operation ID, actor, base revision, payload |
| Cell | Sheet, row ID, column ID, literal or parsed formula |
| Workbook snapshot | Revision, ordered row and column identities, sparse cell state |
| Calculation result | Workbook, revision, cell, value or error |

The server serializes edits by commit order. Two users writing the same live cell see the later committed write win. The client can surface the overwritten change in history. An edit targeting a deleted row is rejected with its current workbook revision. Explicit conflict rules are especially important for compound operations such as sort and paste. A sort can require a matching range revision when it depends on the visible values at submission time.

## Potential Deep Dives

Follow three cases through the system. A user pastes a thousand inputs. Two collaborators race to edit and delete a row. A recalculation worker finishes after the workbook has advanced twice. These cases expose the cost of dependency traversal, the semantics of structural edits, and the need to fence result publication.

## Incremental Recalculation

Maintain edges from precedent cells to their dependent formulas. When an edit changes a formula, remove its previous edges and register the new references before calculating the affected region. Mark the changed cells and traverse outgoing edges to collect reachable dependents. In an acyclic affected region, evaluate in topological order so a dependent sees values from the same revision. Dependencies outside that region retain their values from the prior completed revision.

For an affected subgraph with V vertices and E edges, dirty traversal and ordering take O(V + E), excluding the cost of executing each formula. Long chains limit parallelism even with many workers. Independent branches can run on a bounded pool. A formula revision pins its input snapshot, so simultaneous edits cannot change its inputs while calculation is in progress.

A range such as an entire column can contain a million logical cells. Expanding it into individual edges would multiply storage and graph-update costs. Index range subscriptions by sheet and coordinates so a changed cell finds intersecting ranges. Structural edits update the relevant index mappings. Associative aggregates can use cached partial results when the function's error, ordering, and numeric semantics permit it. Other functions may still scan the referenced values and must consume a bounded computation budget.

## Circular References and Result Publication

Find strongly connected components when changed dependencies can introduce a cycle. A component containing multiple nodes, or a single node referring to itself, receives a circular-reference error. Collapse the components into an acyclic graph to propagate errors to downstream formulas according to function semantics. A missing reference and a circular reference deserve distinct error codes because the user fixes them differently.

Store the calculated revision alongside the result projection. Publish completion only after every result for that revision is available, then advance a monotonic completion pointer. A client awaiting revision 42 may receive older values marked as stale. If revision 43 finishes first, a late revision 42 result cannot advance the pointer or replace the displayed results. If background work coalesces revisions, calculate from the latest completed snapshot across the union of affected edits. A historical export that needs a skipped revision can schedule a separate computation against that exact snapshot.

## Reliability and Failure Recovery

Fence each workbook owner with an epoch checked by the commit store. If an old owner resumes after failover, the store rejects its writes even if it still accepts network traffic. A client retry after a lost acknowledgment recovers the original revision through the deduplication record. A replacement owner loads the latest usable snapshot and replays the suffix of the log.

Keep edit fanout and calculation outside the acknowledgment path. A slow client can fall behind a bounded gateway buffer, reconnect with a cursor, and reload from a snapshot when necessary. If formula workers are overloaded, retain the edits and expose calculation lag. Reject requests that would exceed workbook limits during admission to prevent a single paste from monopolizing the fleet.

Track commit latency, reconnect replay size, dirty cells per edit, calculation lag, and cycle frequency. Test concurrent delete and edit, duplicate submission after acknowledgment loss, worker termination halfway through a revision, and a slow older result arriving after a newer completed revision. Compare incremental results with a clean full recalculation on randomly generated acyclic workbooks to catch invalidation bugs.

## Design Trade-offs

| Choice | Benefit | Cost |
| --- | --- | --- |
| Ordered workbook owner | Clear conflict and recovery rules | One workbook's edit throughput is bounded by its commit path |
| Asynchronous recalculation | Fast edit acknowledgment | Clients need explicit freshness state |
| Incremental dependency graph | Small edits usually touch limited work | Structural changes and ranges complicate invalidation |
| Revision-pinned calculation | Reproducible results and exports | Older snapshots consume storage and compute |

In an interview, walk through a formula edit that creates a cycle just as a second user deletes one of the referenced rows. State which edit wins, which revision is calculated, and what both users see while the calculation catches up.
