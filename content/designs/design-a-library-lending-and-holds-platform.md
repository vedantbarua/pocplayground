---
number: 110
title: Design a Library Lending and Holds Platform
summary: Coordinate physical book loans, fair hold queues, interbranch transfers, and retries without promising the same copy twice.
category: Distributed systems
date: "December 30, 2026"
readTime: 14 min read
scale: 10M physical copies · 500K daily circulation events
---

## Understanding the Problem

A patron places a hold on a popular novel and chooses a pickup branch. A different branch receives a returned copy. The platform must decide whether that copy should fill the hold, stay available for local checkout, or join another transfer already in progress. Readers see a title, but the library circulates individual barcoded copies. A hold expresses demand for an eligible edition, while a loan records possession of one specific copy.

The central guarantee is that every copy has at most one active custody commitment. A title may have many offers and loans, but one barcode cannot be on loan to two patrons or assigned to two holds. The system also owes patrons a clear queue policy. Availability depends on pickup location and transfer eligibility, so a single displayed rank cannot always predict which patron will be served next.

### Core Functional Requirements

- Search titles and inspect approximate availability by branch.
- Create and cancel holds for eligible editions and pickup locations.
- Record checkout, renewal, return, and branch transfer scans.
- Offer a returned copy to the next eligible hold and send a pickup notification.
- Release expired offers and route missing or damaged copies for staff review.

### Core Non-Functional Requirements

- Keep acknowledged circulation events durable across an availability-zone failure.
- Prevent conflicting loans or hold assignments under concurrent requests.
- Target checkout confirmation within 300 milliseconds at p95 for connected branches.
- Keep catalog search available when circulation processing is impaired.
- Expose matching lag, transfer delays, and unapplied scans to staff.

### Below the Line (Out of Scope)

The initial system covers physical materials within one library network. Digital licensing, fines, and cross-network interlibrary agreements have separate rules and lifecycle models.

## The Set Up

### Planning the Approach

Build checkout and return around a transactional circulation store. Start with holds for a single edition and one matching partition per edition within a library network. Keep all copy and hold records for that partition together so their assignment can commit atomically. Add a catalog index that consumes committed updates and exposes approximate counts without imposing search traffic on circulation transactions.

Model physical custody explicitly. A copy on the shelf, a copy in a transfer crate, and a copy waiting at a pickup desk all have different eligibility. A transfer reservation records the destination and intended hold. Arrival at the destination starts the pickup window. Starting that clock at dispatch would penalize patrons for transport delays.

## Back-of-the-Envelope Estimation

Assume 10 million physical copies and 500,000 circulation events per day, including checkouts, returns, renewals, and transfer scans. That is roughly six events per second averaged across a day. Plan for 200 writes per second during busy periods and batch-processing windows. One bestselling title can still receive most of the burst during an announcement, so test contention on a single queue as well as fleet throughput.

At an average of 500 bytes per event, raw history grows by about 250 MB daily, or 91 GB annually before indexes and replication. If search receives 20 million requests daily, it averages about 230 per second and can reach several thousand per second at peak. A dedicated read index improves query latency and lets circulation use its own capacity budget.

## High-Level Design

```mermaid
flowchart LR
    P[Patron apps] --> A[Library API]
    B[Branch terminals] --> A
    A --> C[Circulation service]
    C --> D[Transactional circulation store]
    D --> O[Durable outbox]
    O --> H[Hold matching workers]
    H --> C
    O --> S[Catalog search index]
    O --> N[Notification workers]
    A --> S
```

The circulation service owns copy and hold transitions. Each successful mutation commits its outcome and an outbox event in the same transaction. Matching workers react to returned copies, new holds, and canceled offers. They propose assignments through the circulation service, which checks the current state before committing. Notification workers send pickup notices after an offer becomes ready, while search workers update aggregate availability.

## API and Data Model

| Record | Important fields |
| --- | --- |
| Edition | Edition ID, work ID, format, circulation policy |
| Copy | Barcode, edition, current branch, state, version |
| Hold | Edition, patron, pickup branch, sequence, state, assigned barcode |
| Loan | Loan ID, barcode, patron, checkout time, due time, return time |
| Transfer | Transfer ID, barcode, origin, destination, dispatch and arrival events |

`POST /holds` returns a durable hold ID and current status. A terminal calls `POST /circulation/checkouts` with a barcode, patron, and request ID. A repeated request with the same parameters returns its recorded outcome. If the same request ID arrives with a different barcode or patron, return a conflict. The terminal uses the original request ID after a timeout so it can recover an acknowledgment without opening a second loan.

A renewal carries the loan ID and expected version. The service checks both the current loan and whether a waiting hold blocks renewal. The transaction must serialize with hold admission for that edition if policy promises that a committed hold takes precedence over later renewals.

## Potential Deep Dives

Follow three concurrent operations. A patron checks out a copy shortly after it is returned, a worker is matching it to a hold, and the matching worker later retries after losing its response. Then consider a transfer that arrives after its intended hold was canceled. These examples test both logical ownership and physical custody.

## Fair Matching and Transfers

Order holds by a durable sequence assigned at creation. Define the next eligible hold using pickup location, edition restrictions, and transfer policy. A copy that cannot move between branches may skip a distant hold. Preserve that hold's original sequence so a later compatible return can serve it. Staff-facing views should show why a hold remains pending instead of presenting a misleading fixed position.

When a copy enters circulation after return, first check whether the edition has pending demand. In the initial design, mark the copy as pending allocation while the matching worker decides, or match synchronously when latency permits. A walk-up checkout rejects a copy in that intermediate state. Once matching finishes, the copy becomes available on the shelf or assigned to one hold.

Matching commits the hold and copy state together. If several workers race, require both the expected copy version and the eligible hold state. Serialize selection within each edition partition so two workers cannot independently move younger holds ahead of an older compatible one. When a copy needs transport, create a transfer record in the same transaction. Arrival marks the offer ready and sets its expiry. An arrival scan references the transfer ID so an old scan cannot finish a later shipment of the same barcode.

## Expiration, Cancellation, and Recovery

Pickup and expiration compete on the same offer version. A valid checkout converts the offer to a loan and prevents the expiry worker from releasing the copy. If expiration commits first, the pickup attempt fails and the copy goes back through matching. Use server time for the deadline and publish the exact cutoff in the patron's notice.

A canceled hold on a copy already in transit removes the patron commitment but preserves the transfer. Physical custody changes when the destination scans arrival. At that point the destination can match the copy to another hold or put it on the shelf. Missing copies remain in a review state until staff records a disposition. A timer can create a review task, while the copy remains excluded from available inventory.

During a branch outage, staff can capture evidence of returns for later upload. Display these scans as pending and keep the copy out of checkout until the authoritative system applies them. A delayed return should reference the original loan so it cannot close a loan created after the copy was processed through another channel. A request whose target loan is already closed can return the recorded result or a staff review outcome.

Use an outbox relay with retry and deduplication. If a worker crashes after matching and before acknowledging its input event, replay visits the committed assignment and performs no second allocation. Monitor hold age, return-to-match delay, expired offers, search freshness, and transfers lacking arrival scans. Test a pickup racing expiry, a renewal racing a hold, duplicate arrival scans, and a stale return against a later loan.

## Design Trade-offs

| Choice | Benefit | Cost |
| --- | --- | --- |
| Edition-local transactions | Atomic copy and hold assignment | Related editions need explicit coordination |
| Asynchronous search updates | Isolates catalog reads from checkout | Availability counts can briefly lag |
| Start pickup window at arrival | Gives patrons the full collection period | Requires reliable arrival scans |
| Keep in-transit custody after cancellation | Reflects the copy's physical location | Reallocation waits for arrival or confirmed rerouting |

In an interview, follow a returned barcode from the branch desk to a pickup offer. Identify the transaction that gives the hold exclusive ownership, explain what a concurrent walk-up checkout observes, and trace the copy after the patron cancels while it is in transit.
