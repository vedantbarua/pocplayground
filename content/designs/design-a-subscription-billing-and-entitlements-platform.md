---
number: 83
title: Design a Subscription Billing and Entitlements Platform
summary: Manage product catalogs, subscription lifecycles, usage rating, proration, invoicing, collections, and low-latency product entitlements with immutable commercial terms and auditable financial state.
category: Fintech
date: "November 30, 2026"
readTime: 16 min read
scale: 1B subscriptions · 100B usage events/day · millions of invoices/minute
---

## Understanding the Problem

### What is a Subscription Billing and Entitlements Platform?

A subscription billing platform converts commercial agreements into recurring charges and product access. It manages product catalogs, trials, upgrades, renewals, usage, discounts, taxes, invoices, payments, credits, collections, and entitlements.

The difficult part is time. Plans change, customers upgrade mid-cycle, usage arrives late, tax rules depend on evidence, payment succeeds asynchronously, and cancellations may be immediate or scheduled. The system must reproduce why any amount was charged and why access was granted at a particular moment.

### Core Functional Requirements

- Define versioned products, prices, meters, bundles, and entitlement grants
- Create and modify subscriptions with effective dates
- Support trials, renewals, pauses, upgrades, downgrades, and cancellations
- Ingest, deduplicate, aggregate, and correct usage events
- Calculate fixed, per-seat, tiered, volume, and usage-based charges
- Compute proration, discounts, credits, taxes, and invoice totals
- Collect payments and manage retries, dunning, and write-offs
- Maintain a financial ledger and customer balance
- Serve low-latency entitlement checks to product systems
- Support previews, amendments, disputes, refunds, and audit exports

### Core Non-Functional Requirements

- Support one billion subscriptions and one hundred billion usage events per day
- Acknowledge durable usage ingestion in under 200 milliseconds at p99
- Serve entitlement checks in under 20 milliseconds at p99
- Generate millions of invoices per minute during billing peaks
- Make every charge reproducible from immutable terms and inputs
- Prevent duplicate invoices, charges, ledger entries, and entitlement transitions
- Isolate tenants, customers, contracts, and financial records
- Continue product authorization safely during billing-plane outages


### Below the Line (Out of Scope)

This design focuses on the core requirements above. Adjacent product features are included only when they materially affect architecture, scale, reliability, privacy, or safety.

## The Set Up

### Planning the Approach

Start with the smallest end-to-end version of the subscription billing and entitlements platform. Define the core state and interface, make one request path correct and durable, then use the deep dives to remove bottlenecks, contain failures, and extend the design across regions.

## Back-of-the-Envelope Estimation

Assume one billion active subscriptions, monthly and annual billing anchors, and usage-heavy customers producing one hundred billion daily events.

| Resource | Estimate |
| --- | ---: |
| Active subscriptions | 1B |
| Usage events | 1.16M/second average, 5M+/second peak |
| Billing jobs | Tens of millions/hour at cycle peaks |
| Invoice line items | Billions/day |
| Entitlement checks | Hundreds of millions/second globally |
| Financial events | Tens of billions/day |

Billing work must be spread across time. Assign stable billing shards and schedule anchors continuously instead of generating every monthly invoice at midnight UTC.

## Domain boundaries

Separate responsibilities that are often collapsed into one database:

| Domain | Responsibility |
| --- | --- |
| Catalog | Defines sellable products, prices, meters, and grants |
| Subscription | Records the customer's commercial agreement over time |
| Metering | Turns raw usage into billable quantities |
| Rating | Prices quantities under frozen terms |
| Invoicing | Produces the legal or commercial statement of charges |
| Payments | Attempts collection through payment providers |
| Ledger | Records immutable financial movements |
| Entitlements | Answers what the customer may use now |

An invoice is not the ledger, payment state is not subscription state, and entitlement availability is not identical to whether the latest payment attempt succeeded.

## Defining the Core Entities

```text
CatalogVersion {
  catalogId, version, products, prices,
  meters, grants, effectiveAt, status
}

SubscriptionVersion {
  subscriptionId, customerId, version,
  items, termsSnapshot, validFrom, validTo
}

BillingPeriod {
  periodId, subscriptionId, startAt, endAt,
  termsVersion, status, invoiceId
}

Invoice {
  invoiceId, customerId, currency,
  lineItems, totals, status, issuedAt
}

EntitlementGrant {
  subjectId, capability, limit,
  sourceRef, validFrom, validTo, generation
}
```

Commercial terms are immutable snapshots. Editing a catalog price never changes an existing subscription unless an explicit migration or amendment says so.

## High-Level Design

```mermaid
flowchart TB
  Admin[Sales, Product, and Customer APIs] --> Catalog[Catalog Service]
  Admin --> Subs[Subscription Service]
  Usage[Product Usage Producers] --> Meter[Usage Ingestion and Metering]
  Catalog --> Billing[Billing Orchestrator]
  Subs --> Billing
  Meter --> Billing
  Billing --> Rating[Rating and Proration Engine]
  Rating --> Invoice[Invoice Service]
  Invoice --> Tax[Tax Calculation]
  Invoice --> Ledger[(Financial Ledger)]
  Invoice --> Payments[Payment Orchestrator]
  Payments --> Providers[Payment Providers]
  Subs --> Entitlements[Entitlement Projector]
  Payments --> Entitlements
  Entitlements --> Edge[Global Entitlement Edge]
  Edge --> Products[Product Services]
  Billing --> Events[(Domain Event Log)]
```

Each domain owns its state and publishes immutable events. Durable workflows coordinate operations that span services without relying on distributed database transactions.


## Potential Deep Dives

With the core design established, the remaining sections test the decisions that usually matter most in a system-design interview: data distribution, consistency, scaling limits, failure recovery, security, and operational trade-offs.

## Product catalog

The catalog describes products, plans, prices, billable meters, billing cadence, trial rules, tax category, currency, and entitlement grants.

```text
Price {
  priceId, version, currency,
  billingModel, tiers, cadence,
  meterRef, minimum, maximum
}
```

Supported billing models include:

- Fixed recurring fee
- Per-seat or per-unit quantity
- Graduated tiers
- Volume tiers
- Package blocks with overage
- Usage per unit
- Minimum commitment plus usage
- One-time setup or amendment fee

Catalog versions pass schema validation, example calculations, policy checks, approval, and staged activation. Once referenced by a subscription, a version cannot be mutated.

## Subscription lifecycle

```mermaid
stateDiagram-v2
  [*] --> Draft
  Draft --> Trialing
  Draft --> Active
  Trialing --> Active
  Trialing --> Canceled
  Active --> PastDue
  PastDue --> Active: Payment recovered
  PastDue --> Suspended: Dunning exhausted
  Suspended --> Active: Reinstated
  Active --> Paused
  Paused --> Active
  Active --> Canceled
  PastDue --> Canceled
  Canceled --> [*]
```

Lifecycle state is separate from scheduled changes. An active subscription may contain an amendment that becomes effective next cycle.

Commands use idempotency keys and optimistic concurrency. A request based on a stale subscription version is rejected or explicitly rebased, never silently applied to changed terms.

## Temporal subscription model

Store subscriptions as effective-dated versions. Each version contains plan items, quantities, prices, discounts, billing anchor, payment terms, entitlement rules, and contract references.

```mermaid
flowchart LR
  V1[Version 1: Jan 1–Mar 15] --> V2[Version 2: Mar 15–Jul 1]
  V2 --> V3[Version 3: Jul 1 onward]
```

An amendment closes the current interval and creates a new one. Future versions can be replaced before they begin, while active and historical versions remain immutable.

This model supports both “What are the terms now?” and “Which terms applied at the instant this usage occurred?”

## Subscription creation

```mermaid
sequenceDiagram
  participant C as Client
  participant S as Subscription Service
  participant G as Catalog
  participant W as Workflow Engine
  participant E as Entitlements
  C->>S: Create with idempotency key
  S->>G: Resolve exact product and price versions
  G-->>S: Immutable terms snapshot
  S->>S: Validate customer, currency, and dates
  S->>W: Start activation workflow
  W->>S: Commit subscription version
  W->>E: Publish desired grants
  S-->>C: Subscription and activation status
```

If payment is required before activation, the workflow creates an initial invoice and waits for a definitive payment result according to policy. It never holds a database transaction across the external payment call.

## Usage ingestion

Usage events include tenant, customer, subscription or subject, meter, quantity, event time, idempotency key, dimensions, and producer identity.

```mermaid
flowchart LR
  Producers[Product Services and Agents] --> Gateway[Usage Gateway]
  Gateway --> Validate[Schema, Auth, and Quota]
  Validate --> Log[(Partitioned Durable Log)]
  Log --> Dedupe[Deduplication]
  Dedupe --> Enrich[Subscription and Meter Enrichment]
  Enrich --> Aggregate[Windowed Aggregation]
  Aggregate --> UsageStore[(Rated Usage Inputs)]
```

The gateway acknowledges only after durable append. Partition by tenant and meter subject to preserve useful ordering without creating one global hot partition.

Idempotency keys are scoped to tenant, producer, meter, and event namespace. Keep enough history to cover the permitted late-arrival and retry window.

## Usage corrections

Raw usage events are append-only. Corrections reference the original event or aggregation window and add a compensating quantity with a reason.

Do not overwrite an event after it contributed to an invoice. If a correction arrives before invoice finalization, recompute the draft. After finalization, create an adjustment, credit note, or next-period correction according to accounting policy.

Late usage has an explicit cutoff. Events after cutoff may be billed in the next period and retain their original event time plus processing-period attribution.

## Meter aggregation

Meters define how events become billable quantities:

- Sum of quantities
- Count of events
- Maximum concurrent or peak value
- Last value in a period
- Distinct count using exact or approved approximate methods
- Time-weighted consumption
- Included allowance followed by overage

```mermaid
flowchart TD
  Events[Validated Usage Events] --> Window[Assign Billing and Event-Time Windows]
  Window --> Aggregate[Meter-Specific Aggregation]
  Aggregate --> Checkpoint[Versioned Aggregate Checkpoint]
  Checkpoint --> Final{Watermark and Cutoff Reached?}
  Final -->|No| Update[Accept Late Events]
  Final -->|Yes| Seal[Seal Billable Quantity]
```

Aggregates retain source offsets, event counts, correction lineage, algorithm version, and exactness. Billing consumes a sealed version, not a mutable dashboard counter.

## Billing scheduler

The scheduler identifies periods ready to bill using billing anchor, timezone, contract calendar, and grace window.

```mermaid
flowchart LR
  Time[Time Buckets] --> Due[Due Subscription Index]
  Due --> Lease[Shard Lease]
  Lease --> Workflow[Idempotent Billing Workflow]
  Workflow --> Mark[Period State and Next Anchor]
```

Stable subscription sharding and time buckets spread work. Leases recover jobs from crashed workers. The period ID is deterministic from subscription, start, end, and terms version, preventing duplicate periods.

Billing state follows `open → rating → draft → finalized` with explicit failure and retry states. Retrying a workflow reuses the same period and invoice identities.

## Rating engine

The rating engine is a pure, versioned function over terms, quantities, dates, currency rules, and prior adjustments.

```mermaid
flowchart TD
  Terms[Terms Snapshot] --> Rate[Rating Engine]
  Quantity[Sealed Meter Quantities] --> Rate
  Amendments[Effective-Dated Amendments] --> Rate
  Discounts[Discount Allocations] --> Rate
  Rate --> Lines[Immutable Rated Line Candidates]
  Lines --> Explain[Calculation Explanation]
```

Every line stores formula, tier boundaries, quantities, unit prices, rounding, source period, and engine version. Calculations use decimal arithmetic with currency-specific precision; never floating point.

Pricing engine releases replay against golden contracts and historical periods before activation. Existing finalized invoices are not recalculated automatically.

## Proration

Mid-period changes split a billing period into time segments with different terms. Proration policy defines:

- Exact seconds, calendar days, or whole units
- Whether the change instant belongs to the old or new segment
- How included quantities are divided
- How discounts and minimums apply
- Whether credits are immediate or carried forward

```text
prorated_amount = full_period_amount
                × eligible_time_in_segment
                ÷ total_time_in_period
```

Calendar-based proration must use the subscription timezone and actual period boundaries. Daylight-saving transitions and variable month lengths make fixed-hour assumptions incorrect.

The preview API and final invoice call the same rating function with the same versioned inputs.

## Discounts and credits

Discounts declare scope, precedence, duration, eligibility, stacking behavior, and allocation method. Apply them deterministically after base line calculation and before or after tax according to jurisdiction and policy.

Credits are financial value, not negative mutable invoice fields. Record grant, reservation, application, expiration, and release in the ledger.

Concurrent invoices must not spend the same credit. Reserve available credit through an atomic ledger operation, then either commit it to the invoice or release it.

## Invoice lifecycle

```mermaid
stateDiagram-v2
  [*] --> Draft
  Draft --> Finalizing
  Finalizing --> Open
  Open --> Paid
  Open --> PastDue
  PastDue --> Paid
  PastDue --> Uncollectible
  Open --> Void
  Paid --> Refunded: Full or partial refund
```

Draft invoices can be recomputed. Finalization freezes line items, numbering, totals, currency, tax evidence, seller identity, customer billing details, and rendered document version.

Corrections to a finalized invoice use credit notes, debit notes, or replacement documents according to local rules. Never rewrite the issued record in place.

Invoice numbering can require jurisdiction-specific sequential series. Allocate numbers only at finalization through a strongly consistent sequence scoped to the legal entity and series.

## Tax calculation

Tax depends on seller registration, customer location, tax identifiers, product category, exemption evidence, currency, and transaction time.

```mermaid
sequenceDiagram
  participant I as Invoice Service
  participant T as Tax Orchestrator
  participant P as Tax Provider
  participant E as Evidence Store
  I->>T: Line candidates and transaction context
  T->>E: Resolve frozen location and exemption evidence
  T->>P: Calculate with idempotency key
  P-->>T: Jurisdictions, rates, and amounts
  T-->>I: Versioned tax result and provenance
```

Provider fallback is policy-controlled because engines may differ in coverage and legal responsibility. Preserve the request, response, rules version, and evidence used.

## Payment collection

The billing platform sends a payment intent to a payment orchestrator rather than handling card details directly.

```mermaid
sequenceDiagram
  participant I as Invoice Service
  participant P as Payment Orchestrator
  participant G as Payment Provider
  participant L as Ledger
  I->>P: Collect invoice with idempotency key
  P->>G: Create or confirm payment
  G-->>P: Pending, succeeded, or failed
  P->>L: Record payment state transition
  P-->>I: Durable payment outcome event
```

Provider timeouts create an unknown state. Reconcile by idempotency key before retrying. Never create a second payment simply because the first response was lost.

Partial payments, bank transfers, and asynchronous methods may leave an invoice open with an applied balance. The ledger, not a single payment status field, determines the remaining amount.

## Financial ledger

The append-only double-entry ledger records invoice receivables, customer credits, payments, refunds, adjustments, write-offs, and provider settlements.

```text
JournalEntry {
  journalId, businessEventId, currency,
  postings[{account, debit, credit}],
  effectiveAt, recordedAt, metadata
}
```

Debits equal credits within each currency. Business event IDs enforce idempotency. Corrections add reversing and replacement entries.

Invoice and customer balance views are projections from journal entries and can be rebuilt. Reconciliation compares internal payment accounts with provider settlement reports and bank activity.

## Entitlements

Entitlements answer whether a subject can use a capability and within what limit. They are derived from subscriptions, trials, purchases, administrative grants, and payment policy.

```mermaid
flowchart LR
  Subs[Subscription Versions] --> Project[Entitlement Projector]
  Trial[Trials and Promotions] --> Project
  Admin[Administrative Grants] --> Project
  Collections[Collection State Policy] --> Project
  Project --> Stream[(Entitlement Change Stream)]
  Stream --> Edge[Regional Entitlement Edge]
  Edge --> SDK[Product SDKs and APIs]
```

The effective entitlement includes subject, capability, value or limit, source, valid interval, policy version, and generation. Product services consume capability names, not billing plan names.

This decoupling lets catalog teams rename or bundle products without forcing every product service to understand commercial terms.

## Entitlement serving

Regional edge stores keep compact current grants. Product SDKs may maintain a signed local snapshot for the common request path.

```mermaid
sequenceDiagram
  participant A as Application
  participant S as Entitlement SDK
  participant E as Entitlement Edge
  A->>S: Check capability and subject
  alt Fresh local snapshot
    S-->>A: Decision and limit
  else Refresh required
    S->>E: Conditional fetch with generation
    E-->>S: Current grants and lease
    S-->>A: Decision and limit
  end
```

Entitlement reads should not depend synchronously on invoice generation or payment providers. The projector publishes changes after durable subscription or collections events.

Policies define offline behavior. Existing paid access may continue through a short billing outage, while a newly canceled high-risk capability may require a fresh lease.

## Collections and dunning

When collection fails, the dunning workflow schedules retries, customer notifications, payment-method updates, and service-state changes.

```mermaid
stateDiagram-v2
  [*] --> PaymentDue
  PaymentDue --> RetryScheduled: Failure
  RetryScheduled --> PaymentDue: Retry time
  PaymentDue --> Recovered: Success
  RetryScheduled --> GracePeriod: Retry policy exhausted
  GracePeriod --> Recovered: Payment received
  GracePeriod --> Restricted: Grace expires
  Restricted --> Canceled: Final policy action
  Restricted --> Recovered: Payment received
```

Retry schedules consider provider guidance, payment method, region, amount, and previous outcomes. Avoid synchronized daily retries that overload providers.

Service restriction is an entitlement-policy transition, not an ad hoc payment callback. Enterprise contracts may allow longer terms or manual collections without removing access.

## Amendments and previews

Before changing a subscription, the preview API returns:

- Effective date and resulting subscription version
- Immediate charges or credits
- Proration explanation
- Next invoice estimate
- Tax estimate and uncertainty
- Entitlement changes and timing
- Payment required to activate

The committed amendment references the preview input digest and recalculates under the same engine version. If catalog, tax evidence, exchange rate, or subscription version changed, the platform requires a new preview or explicit acceptance.

## Multi-currency and exchange rates

A subscription has a billing currency. Do not convert individual usage events arbitrarily during rating.

When cross-currency operations are necessary, use a versioned rate source, rate type, effective timestamp, rounding policy, and original amount. Preserve both original and converted values.

Ledger postings balance within currency. Currency conversion creates explicit clearing and gain-or-loss entries rather than pretending currencies share one balance.

## Revenue recognition boundary

Billing determines what is invoiced and collected. Revenue recognition determines when value is earned under accounting policy. Keep it as a downstream domain receiving immutable contract, invoice, credit, and fulfillment events.

This boundary prevents changes in accounting schedules from mutating customer invoices and allows specialized controls for financial close.

## Multi-region design

Customers have a home billing cell selected by legal entity, currency, residency, and operational region.

```mermaid
flowchart TB
  Global[Global Catalog and Routing Directory] --> A[Billing Cell A]
  Global --> B[Billing Cell B]
  A --> StoreA[(Subscriptions, Invoices, Ledger A)]
  B --> StoreB[(Subscriptions, Invoices, Ledger B)]
  A --> Edge[Global Entitlement Distribution]
  B --> Edge
  UsageA[Regional Usage A] --> A
  UsageB[Regional Usage B] --> B
```

One cell owns subscription and invoice writes at a time. Migration uses a fenced ownership epoch and drains active billing workflows before transfer.

Entitlements replicate globally because product checks are latency-sensitive. Financial records stay in permitted regions and publish only the minimum grants needed by the product edge.

## Idempotency and ordering

Every external command carries a tenant-scoped idempotency key. Internal workflows use deterministic business IDs:

- Billing period: subscription plus period boundaries and terms version
- Invoice: billing period plus invoice class
- Payment intent: invoice plus collection attempt policy
- Journal: immutable business event ID
- Entitlement generation: subject plus monotonically increasing source version

Events may arrive out of order. Projectors compare domain versions and generations, not arrival timestamps. A delayed past-due event cannot remove access restored by a later successful payment.

## Security and tenant isolation

Protect the platform with:

- Tenant and legal-entity namespaces in every key, queue, and index
- Strong authorization for catalog, subscription, credit, and refund actions
- Field-level encryption for customer and tax data
- Tokenized payment-method references rather than raw card details
- Separate duties for pricing, invoice issuance, credits, and write-offs
- Tamper-evident catalog, invoice, ledger, and administrative events
- Short-lived credentials for services and operators
- Audited exports and evidence access

High-impact manual changes require reason codes, linked approvals, and maximum amounts. Support tooling invokes the same idempotent domain commands as public APIs.

## Reliability and degradation

| Failure | Safe behavior |
| --- | --- |
| Catalog unavailable | Use frozen terms snapshots for existing subscriptions |
| Usage pipeline delayed | Hold usage invoice finalization until cutoff policy permits |
| Rating worker crashes | Resume deterministic period workflow from checkpoint |
| Tax provider unavailable | Keep invoice draft or use only approved fallback policy |
| Payment provider times out | Mark unknown and reconcile before retrying |
| Entitlement projector lags | Serve last signed grants within lease policy |
| Notification service fails | Billing proceeds; communications retry independently |
| Home billing cell fails | Preserve write ownership; serve replicated entitlements |

Financial correctness takes precedence over immediate completion. It is better to delay a final invoice than to issue one with unverified usage or tax.

## Observability and service objectives

Track:

- Subscription command latency, conflicts, and workflow age
- Usage acceptance, deduplication, lateness, and watermark lag
- Billing periods due, processing, failed, and finalized
- Rating differences across engine versions
- Invoice finalization, tax, payment, and collection outcomes
- Ledger imbalance attempts and projection lag
- Entitlement projection and global propagation latency
- Preview-to-commit differences
- Credit, refund, exception, and write-off activity
- Reconciliation differences with providers

Suggested objectives include 99.99% subscription API availability, 99.999% entitlement-check availability, p99 entitlement reads below 20 milliseconds, 99% of due invoices finalized within their billing objective, and zero unbalanced journal entries.

Financial close dashboards emphasize completeness and reconciliation, while product dashboards emphasize entitlement freshness. They are related but not interchangeable.

## Design Trade-offs

### Real-time versus batch billing

Real-time estimates improve visibility, but final billing requires cutoffs, late-event policy, tax, and immutable terms. Continuously aggregate usage, then finalize through durable period workflows.

### Flexible pricing versus explainability

Arbitrary pricing code can express any deal and becomes impossible to audit. Use a bounded declarative model with versioned extension points and stored explanations.

### Immediate cancellation versus paid-through access

Immediate revocation reduces exposure; paid-through access honors commercial expectations. Make cancellation timing an explicit term and entitlement transition.

### Billing consistency versus entitlement availability

Synchronous billing checks would make product access fragile. Project versioned grants to global edges and use bounded leases for outage behavior.

### Mutable invoice correction versus immutable documents

Editing issued invoices is simple and destroys auditability. Use credits, adjustments, and replacement documents with full lineage.

## Evolution path

1. Start with a versioned catalog, fixed recurring subscriptions, invoices, payments, and simple entitlements.
2. Add amendments, proration, discounts, taxes, dunning, and an append-only ledger.
3. Introduce usage ingestion, meter aggregation, tiered rating, and late-event corrections.
4. Expand to global entitlement edges, regional billing cells, enterprise contracts, and multi-currency support.
5. Mature with automated reconciliation, financial-close controls, pricing simulation, and temporal contract analytics.

## Final Design Recap

The platform represents commercial terms as immutable, effective-dated subscription versions. Durable billing workflows combine frozen terms with sealed usage, deterministic rating, proration, discounts, and tax to create immutable invoices. Payments and credits post balanced journal entries rather than mutating financial history.

Entitlements are a separate projection from subscription and collections events, distributed globally for low-latency product decisions. Idempotent business identities, ownership fencing, and version-aware projectors prevent duplicate charges and stale access changes. The result is a billing system that can support complex recurring business models while explaining every amount and keeping product access available when financial workflows are slow or temporarily unavailable.
