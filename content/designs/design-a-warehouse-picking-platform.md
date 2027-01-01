---
number: 112
title: Design a Warehouse Picking Platform
summary: Reserve stock, dispatch pick tasks, and reconcile scanner events while physical inventory moves through a warehouse.
category: Distributed systems
date: "January 1, 2027"
readTime: 14 min read
scale: 300 warehouses · 12M order lines per day
---

## Understanding the Problem

A warehouse receives thousands of orders that need to ship before the evening cutoff. Several workers may visit the same aisle, and a single product can sit in several bins. The platform must reserve enough stock, assign work efficiently, and record what workers actually find. A scanned barcode can confirm the product identity, but the worker may still discover that fewer units are present than the inventory system expects.

Separate planning from physical confirmation. Reserving an item commits virtual capacity for an order. Picking moves physical custody from a bin to a tote. Packing verifies that the correct items reached the order's shipment. Each step has its own acknowledgement and can fail independently.

### Core Functional Requirements

- Reserve stock by warehouse, product, and eligible bin.
- Group order lines into pick tasks and assign work to eligible workers.
- Verify location, product, quantity, and tote at scan time.
- Record short picks, damaged stock, and canceled orders.
- Track picked items through packing and support inventory reconciliation.

### Core Non-Functional Requirements

- Target scan confirmation within 300 milliseconds at p95 for connected devices.
- Prevent active reservations from exceeding eligible recorded stock.
- Preserve confirmed movements across a single availability-zone failure.
- Bound dispatch latency near shipping cutoffs and isolate overloaded warehouses.
- Preserve a history that explains every stock balance adjustment.

### Below the Line (Out of Scope)

The platform handles picking and handoff to packing. Supplier purchasing, carrier selection, autonomous robot control, and final delivery tracking belong to separate systems.

## The Set Up

### Planning the Approach

Start with transactional stock reservations and a simple oldest-due-first pick queue. Add route optimization only after the system can reconcile a reservation with the tote that physically received the product. Place each warehouse's primary inventory and task state in the same shard initially. This gives the common scan path a local transaction and keeps failures within one site's operational boundary.

Represent stock in three forms. On-hand stock describes recorded physical units at a location. Reserved stock is the portion committed to unfinished orders. Available stock is the portion eligible for new commitments. A pick removes units and their reservation from the bin together and records custody in a tote. A transfer or adjustment must name the affected location so the same movement cannot silently change two incompatible balances.

## Back-of-the-Envelope Estimation

Assume 300 warehouses and 12 million order lines per day, or approximately 139 lines per second on average. If five events are written per line, the platform stores 60 million events daily. At 450 bytes per event, raw history adds about 27 GB per day before indexes and replicas.

If the busiest hour handles 15 percent of daily lines, aggregate intake reaches 500 lines per second during that hour. Scans arrive in sharper bursts when workers resume after breaks or a device reconnects. Load tests should exercise a concentrated burst on one warehouse and one popular product. Fleet averages conceal contention on a single bin or task queue.

## High-Level Design

```mermaid
flowchart LR
    O[Order service] --> R[Reservation service]
    R --> D[Warehouse transaction store]
    D --> W[Durable event outbox]
    W --> P[Pick planner]
    P --> D
    S[Worker scanners] --> T[Task and scan API]
    T --> D
    W --> K[Packing projections]
    W --> E[Inventory reconciliation]
```

The reservation service commits capacity and a matching event. The planner combines reservations into tasks using due times, aisle locations, and tote limits. The scan API checks task ownership and commits custody changes. Packing consumes the resulting state and performs its own verification before confirming a shipment. Durable events let reporting and other projections recover without holding open the scanner request.

## API and Data Model

| Record | Important fields |
| --- | --- |
| Bin balance | Warehouse, bin, product, lot, on-hand quantity, reserved quantity, version |
| Reservation | Order line, bin, reserved quantity, remaining quantity, status |
| Pick task | Task ID, worker, assignment generation, due time, reservation references |
| Tote item | Tote, order line, product, lot, confirmed quantity |
| Movement | Movement ID, source, destination, quantity, reason, originating scan ID |

`POST /reservations` returns committed quantities by bin or a shortage result. `POST /pick-tasks/{id}/scans` accepts a stable scan ID, assignment generation, scanned location, item, quantity, and tote. A successful call returns the committed movement. A retry with the original payload returns that same outcome. Reusing the ID for a different payload raises a conflict.

Check the movement's source and destination in the same transaction. A valid location scan followed by an item scan does not guarantee that the task still belongs to the worker. Revalidate ownership, reservation quantity, and tote eligibility when recording the actual movement.

## Potential Deep Dives

Follow two orders competing for the last units in a bin, a worker who finds a shortage halfway through a task, and a scanner that loses its response after the movement commits. These cases expose the distinction between stock ownership, worker assignment, and physical custody.

## Reservation and Pick Planning

Filter stock by product, warehouse, condition, and any lot requirements. Prefer a small number of eligible bins to reduce walking, subject to rules such as choosing earlier-expiring lots first. A planner can use a cached inventory view to propose candidates. The transaction verifies the latest balances before updating them.

For a bin with ten eligible units and six already reserved, an order requesting five can receive at most four from that bin. If the product requires a complete allocation, find a second eligible bin or roll back the request. Acquire balance locks in a consistent order for multi-bin reservations. Where contention becomes measurable, retry only the conflicting plan and cap the number of retries before returning a shortage or a pending result.

Group nearby pick locations while honoring shipping cutoffs and tote capacity. A wave planner can offer efficient routes when demand is predictable. Continuous dispatch gives late orders a chance to meet their deadlines. Measure both travel time and order lateness. Optimizing distance alone can leave a nearly complete urgent order waiting for its final line.

## Scan Confirmation and Short Picks

Suppose a task reserves four units and the worker finds only three. Commit the three-unit move with a matching decrement to the bin and reservation, then record a short-pick event for the remainder. Quarantine the discrepancy for a recount or mark the bin's remaining balance as suspect according to policy. Replan the outstanding unit from a different eligible bin. An order may wait, ship partially, or cancel depending on its fulfillment policy.

Distinguish a cancellation before pickup from one after custody changes. Before pickup, a verified cancellation can release remaining reserved units. After confirmed pickup, create a return-to-stock task and keep the quantity in tote custody until the return scan commits. A cancellation event by itself cannot put the physical item back on a shelf. This is why balances and order state need separate transitions.

Assignment expiry allows the dispatcher to reclaim work that has not started. Once a tote may contain items, require reconciliation before assigning the same work to someone else. A stale scanner presents its old assignment generation and receives a rejection with the current task status. Staff can review ambiguous scans alongside tote contents.

## Reliability and Failure Recovery

Persist the scan outcome, movement, balance changes, and outbox event together. If the response disappears after commit, the device retries its original scan ID and recovers the result. If an event relay crashes after publishing, consumers use the movement ID to deduplicate. Packing reads authoritative custody before closing an order even when its dashboard projection lags.

During a disconnect, devices may capture observations locally and label them pending. The first version freezes unattended reassignment when physical movement may have occurred. After reconnect, the server validates the observations against the current task generation. A rejected attempt becomes a staff review item when its physical outcome is uncertain.

Track reservation conflicts, short-pick rates, overdue tasks, scan latency, tote dwell time, and projection lag. Test two workers competing for one task, retries after acknowledgement loss, cancellation racing a scan, and a recount that begins while pick work remains open. Reconcile recorded totals from movement history and verify that a failed scan never creates both bin and tote custody for the same units.

## Design Trade-offs

| Choice | Benefit | Cost |
| --- | --- | --- |
| Warehouse-local transactions | Clear consistency boundary | Cross-warehouse fulfillment needs coordination |
| Reserve by bin | Gives workers a concrete route | Replanning is needed when actual counts differ |
| Continuous dispatch | Adapts to late urgent orders | May produce less efficient routes |
| Quarantine ambiguous work | Preserves physical custody | Requires staff review and delays availability |

In an interview, follow the last four units in a bin through reservation, a three-unit pick, and a cancellation. Explain which transaction owns each quantity and what evidence returns the picked items to available stock.
