---
number: 1
title: Design a Notification System
summary: Deliver email, push, and SMS notifications reliably while respecting preferences, retries, and provider limits.
category: Event-driven systems
date: "August 28, 2026"
readTime: 14 min read
scale: 500M notifications/day
---

## Understanding the Problem

### What is a Notification System?

Product services submit notification requests without depending on a specific delivery provider. Users control channel preferences and quiet hours.

### Core Functional Requirements

- Email, push, and SMS channels
- Templates and localization
- Retries with deduplication
- Delivery status and analytics

### Core Non-Functional Requirements

- Accept notification requests durably before acknowledging them
- Deliver urgent notifications with low latency
- Sustain 500 million notifications per day with burst tolerance
- Isolate provider outages and retry transient failures safely
- Respect preferences, quiet hours, and compliance suppression


### Below the Line (Out of Scope)

This design focuses on the core requirements above. Adjacent product features are included only when they materially affect architecture, scale, reliability, privacy, or safety.

## The Set Up

### Planning the Approach

Start with the smallest end-to-end version of the notification system. Define the core state and interface, make one request path correct and durable, then use the deep dives to remove bottlenecks, contain failures, and extend the design across regions.

## Back-of-the-Envelope Estimation

Five hundred million notifications per day average about 5,800 per second. Planning for a 20× burst requires roughly 116,000 sends per second before channel fan-out and retries. At 2 KB of request and status metadata per notification, the platform produces about 1 TB of logical data per day before replication and analytics.

## API or System Interface

```http
POST /v1/notifications
Idempotency-Key: order-482-shipped

{
  "recipientId": "user_42",
  "templateId": "order_shipped",
  "channels": ["push", "email"],
  "variables": { "orderId": "482" }
}
```

The API returns a stable notification ID after durably accepting the request. Status queries and webhooks expose per-channel outcomes without tying callers to provider-specific identifiers.

## High-Level Design

An ingestion API validates requests and writes them to a durable event log. Channel workers enrich messages with templates and preferences before sending through provider adapters.

```mermaid
flowchart LR
  Products --> API[Notification API]
  API --> Log[(Event Log)]
  Log --> Router[Channel Router]
  Router --> Email[Email Worker]
  Router --> Push[Push Worker]
  Router --> SMS[SMS Worker]
  Email & Push & SMS --> Providers[Provider Adapters]
```


## Potential Deep Dives

With the core design established, the remaining sections test the decisions that usually matter most in a system-design interview: data distribution, consistency, scaling limits, failure recovery, security, and operational trade-offs.

## Defining the Core Entities

| Entity | Responsibility |
| --- | --- |
| Notification request | The caller's immutable intent, idempotency key, recipient, template, variables, priority, and schedule |
| Delivery | One attemptable channel-specific unit such as email, push, or SMS |
| Template version | Reviewed content, localization rules, required variables, and channel rendering |
| Preference profile | User opt-ins, opt-outs, quiet hours, locale, and channel ranking |
| Suppression rule | Compliance, bounce, complaint, block, or safety rule that prevents delivery |
| Provider attempt | A single provider call with status, retry count, provider reference, and error class |

One notification can create several deliveries, and each delivery can create several provider attempts. Keeping these identities separate is essential: retrying an email provider call should not recreate the push delivery or rerender the notification under a newer template.

The notification request is immutable after acceptance. Corrections create a new request or an explicit cancellation event. This makes retries and audits easier to reason about than mutating a record while workers are processing it.

## Acceptance and routing semantics

The ingestion service validates the template contract, recipient scope, scheduling bounds, and idempotency key before appending the request to a durable log. It acknowledges only after the request is durable.

```mermaid
sequenceDiagram
  participant P as Product Service
  participant A as Notification API
  participant D as Request Store
  participant Q as Durable Log
  participant R as Router
  P->>A: Send request with idempotency key
  A->>D: Store request and outbox event atomically
  D-->>A: Committed notification ID
  A-->>P: Accepted
  R->>D: Relay outbox event to log
  Q-->>R: Event available for routing
```

The transactional outbox closes the gap between storing the request and publishing work. The relay may publish more than once, so the router deduplicates by notification ID and routing version.

The router evaluates policy in this order:

1. Compliance and permanent suppression
2. User preferences and channel eligibility
3. Quiet hours and scheduled delivery
4. Template availability and localization
5. Priority, cost, and provider routing

Security and compliance suppression fail closed. Missing optional personalization can fall back to a safe default if the template explicitly supports it.

## Templates and rendering

Templates are immutable by version. A notification request pins the version used for rendering so a retry does not send different text after an editor publishes a change.

Rendering runs before the provider call and validates every variable. Variables are typed and escaped for the target channel. HTML email, SMS text, and push payloads have different length, encoding, and injection constraints.

Store rendered payloads only as long as operationally necessary because they can contain personal data. Long-term analytics should retain template ID, version, channel, and outcome rather than full message content.

## Preferences, quiet hours, and scheduling

Preferences are evaluated at send time, not only at request time. A user may opt out while a message waits in a scheduled queue. Compliance messages can bypass selected preference classes only through explicit policy.

Quiet hours require the user's timezone and daylight-saving rules. The scheduler stores an absolute next-attempt time computed from a versioned timezone database. When the time arrives, policy is evaluated again before delivery.

Delayed work belongs in partitioned time buckets or a durable timer service. Workers scan only near-term buckets rather than the entire future schedule. A stable notification ID prevents timer redelivery from creating duplicate deliveries.

## Delivery state machine

```mermaid
stateDiagram-v2
  [*] --> Pending
  Pending --> Suppressed: policy blocks delivery
  Pending --> Scheduled: quiet hours or future send time
  Scheduled --> Ready: timer fires
  Pending --> Ready: immediately eligible
  Ready --> Sending: worker claims delivery
  Sending --> Delivered: provider accepts or confirms
  Sending --> Retryable: transient failure
  Retryable --> Ready: backoff expires
  Sending --> Failed: permanent failure or attempts exhausted
  Delivered --> Bounced: asynchronous provider callback
```

Provider acceptance is not always recipient delivery. Email providers may later report a bounce, and push providers may accept a device token that has become invalid. The status model distinguishes submitted, provider-accepted, delivered when observable, bounced, and permanently failed.

## Retries, deduplication, and dead letters

Every request carries an idempotency key. Workers use exponential backoff for transient failures and move exhausted messages to a dead-letter queue for investigation or replay.

Errors are classified rather than retried uniformly:

- Timeouts, throttling, and temporary provider errors are retryable
- Invalid addresses, unsubscribed recipients, and rejected payloads are terminal
- Unknown outcomes require a provider status lookup before retry

Retries use exponential backoff with jitter and a maximum delivery deadline. Urgent security notifications may have a short aggressive policy, while marketing messages can wait longer and stop when they are no longer timely.

Exactly-once delivery to a human is impossible: a provider can accept a request and lose the response. Use a stable provider idempotency key where supported. Otherwise reconcile by the provider reference and accept at-least-once attempts with duplicate-risk controls.

Dead letters preserve the immutable delivery and failure evidence. Replaying creates a new attempt under the same delivery identity, not a brand-new notification that bypasses preferences.

## Provider routing and circuit breaking

Adapters isolate provider-specific APIs. Health scores and cost rules support automatic failover without changing the upstream notification contract.

Routing considers channel support, destination geography, tenant contract, price, latency, recent error rate, and remaining provider quota. Circuit breakers stop sending to an unhealthy provider before retry traffic amplifies the outage.

Failover is safe only when the previous outcome is known. If provider A timed out after possibly accepting an SMS, immediately sending through provider B can create a duplicate. The attempt remains uncertain until a status query, callback, or bounded reconciliation window resolves it.

Provider callbacks are authenticated, deduplicated, and ordered by provider event time plus local receipt revision. A late “delivered” callback must not overwrite a newer complaint or suppression event.

## Partitioning and priority isolation

Partition the durable log by tenant and recipient hash to spread load while keeping one recipient's nearby events reasonably ordered. Strict global order is unnecessary. Product semantics should not rely on email and push arriving in the same order.

Separate capacity for transactional, security, and bulk traffic. A marketing campaign must not delay password-reset or fraud alerts. Weighted fair scheduling prevents one tenant from occupying every worker while preserving reserved capacity for critical system traffic.

Large campaigns expand into delivery tasks gradually. Materializing hundreds of millions of tasks at once creates a queue spike and makes cancellation expensive. A campaign cursor emits bounded batches while checking current suppression policy.

## Multi-region design

Requests enter the recipient's or tenant's home region when residency policy requires it. Each region owns its request store, queues, schedulers, and provider adapters. Template and policy versions replicate globally, but sensitive rendered content remains regional.

During regional failure, critical traffic can fail over using a fenced ownership epoch. The new region resumes from replicated request and delivery state. Old workers cannot commit attempts after ownership moves.

Active-active sending without per-delivery ownership is unsafe because two regions can contact providers simultaneously. Use one active owner for a delivery and replicate state for recovery.

## Security, privacy, and abuse

- Authenticate producers and authorize templates, recipients, and priority classes
- Restrict template variables and escape output by channel
- Encrypt recipient addresses and rendered content
- Keep credentials in a secrets system and scope them by provider adapter
- Rate-limit producers, recipients, campaigns, and destination prefixes
- Detect spam, enumeration, and notification bombing
- Apply unsubscribe, complaint, and legal suppression before every send
- Minimize retention of message bodies and provider payloads

The platform should make abuse expensive without blocking legitimate burst traffic. Tenant quotas, review for new high-volume senders, and reputation signals belong before provider dispatch.

## Observability and service objectives

Measure acceptance latency, queue age, schedule delay, render failures, provider latency, retry amplification, suppression rate, and terminal outcomes by channel and priority. Provider-accepted rate alone is misleading; track the best available recipient outcome.

Useful SLOs include:

- 99.99% of valid requests durably accepted
- 99% of urgent eligible deliveries submitted within 30 seconds
- 99.9% of scheduled messages become ready within one minute of target time
- No lower-priority queue consumes capacity reserved for security traffic

Tracing follows notification ID to delivery ID and provider attempt, while logs redact recipient addresses and rendered bodies.

## Failure handling

- If the preference service is unavailable, use a fresh signed snapshot; fail closed when compliance state is uncertain.
- If the template service is unavailable, render pinned cached versions and reject unknown versions.
- If a worker crashes after a provider call, reconcile the attempt before retrying.
- If a queue partition is unavailable, producers continue only when durable acceptance can be proven.
- If callbacks arrive out of order, apply monotonic status precedence and retain raw evidence for audit.
- If analytics fails, delivery continues and events are replayed later.

## Design Trade-offs

- Immediate synchronous sending minimizes queue delay but couples products to provider availability.
- Aggressive retries improve delivery probability but can amplify outages and duplicate sends.
- One provider simplifies operations; multiple providers improve resilience at the cost of inconsistent capabilities and status semantics.

## Final Design Recap

Product services durably enqueue idempotent notification requests. Channel workers apply templates, preferences, and suppression policy before provider adapters send them. Bounded retries, dead-letter handling, provider health routing, and per-channel status tracking preserve reliability without coupling upstream products to external providers.
