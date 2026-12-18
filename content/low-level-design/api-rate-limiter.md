---
number: 2
title: API Rate Limiter
summary: Implement a concurrent per-user sliding-window rate limiter with precise rejection semantics, bounded memory, cleanup, and production observability.
readTime: 26 min read
concepts: [Sliding window, Per-user state, Concurrency, Rejection, Memory bounds, Cleanup]
---

## DSA Concepts Used

Before designing classes, understand the data structures that make each decision fast and correct.

### Queue and deque

For every user, the exact sliding-window algorithm stores accepted request timestamps in chronological order. A deque is the natural structure because the algorithm appends new timestamps at the tail and removes expired timestamps from the head. Both operations are O(1). A list would make removal from the front O(n), and a priority queue adds O(log n) work even though timestamps already arrive in order.

The deque maintains this invariant: after pruning, every timestamp is greater than `now - window`, and its size is the number of accepted permits in the active window. The oldest timestamp also determines `retryAfter` when the limit is exhausted.

### Hash map

A hash map associates a rate-limit key with its independent window state. Lookup is O(1) on average, so traffic for one user does not require scanning other users. The important design issue is not only lookup speed. An unbounded key space creates unbounded memory, so the map requires idle eviction, a maximum capacity, or both.

### Sliding window

A sliding window counts events in `(now - W, now]`, where W is the configured duration. Be explicit about the boundary. If an event at exactly `now - W` is expired, prune with `timestamp <= cutoff`. This avoids accidental over-counting at the boundary.

An exact sliding log stores one timestamp per accepted request. A bucketed sliding counter groups timestamps into small intervals and uses less memory at the cost of approximation. A token bucket stores tokens rather than history and permits controlled bursts. Choosing among them is an algorithmic product decision, not an implementation detail.

### Amortized analysis

Although one call may prune many timestamps, each timestamp enters and leaves the deque once. Across R accepted requests, total deque work is O(R), so pruning is amortized O(1) per request. This is the useful complexity statement in an interview.

## Java Concepts Used

### `ConcurrentHashMap` and atomic insertion

`ConcurrentHashMap` permits unrelated users to be processed concurrently. Use `computeIfAbsent` to create exactly one state object per key. A thread-safe map does not make the values thread-safe, so every mutable per-key deque still needs its own synchronization.

### Per-key locking

A `ReentrantLock` inside each user state makes prune, count, reject, and append one atomic operation. Locking the entire limiter would preserve correctness but serialize all users. Per-key locking aligns the synchronization boundary with the business invariant.

### `Clock` and `Duration`

Inject `java.time.Clock` instead of calling `Instant.now()` directly. `Duration` expresses a time interval without unit ambiguity, and a fake clock makes exact-boundary tests deterministic and fast.

### Records and sealed results

Records are suitable for immutable policy and decision values. A sealed result hierarchy can model `Allowed` and `Rejected` without nulls or magic booleans. The compiler then forces callers to handle both outcomes.

### Resource lifecycle

Background cleanup commonly uses `ScheduledExecutorService`. It must be shut down when the application stops. Cleanup should use compare-and-remove or lock the state before eviction so it cannot remove a key that became active after the scan began.

## Problem and Requirements

The limiter answers one question for every request: may this identity perform this operation now? The design supports per-user and per-endpoint policies, rejects excess traffic predictably, returns retry metadata, and bounds memory even when attackers generate unlimited identity keys.

The contract separates the decision from HTTP:

```java
public interface RateLimiter {
    RateLimitDecision acquire(RateLimitKey key, int permits);
}

public record RateLimitDecision(
        boolean allowed,
        long remaining,
        Instant resetAt,
        Duration retryAfter) {}

public record RateLimitKey(String tenant, String subject, String operation) {}
```

The HTTP adapter translates a denied result to status `429`, `Retry-After`, and standard rate-limit headers. Core policy remains reusable by gRPC consumers, workers, and tests.

## Algorithm Selection

Fixed windows are cheap but allow a burst at the boundary. Token buckets provide smooth average rates and controlled bursts. An exact sliding log stores every accepted timestamp and gives intuitive semantics: no more than N accepted permits in any duration W.

For this LLD, use a sliding log because it exposes the hardest object-model and concurrency choices. In a high-volume production system, replace individual timestamps with bucketed counters when memory matters more than exactness.

## Per-Key State

```java
final class WindowState {
    private final ReentrantLock lock = new ReentrantLock();
    private final ArrayDeque<Instant> accepted = new ArrayDeque<>();
    private Instant lastAccess;

    RateLimitDecision acquire(int permits, Policy policy, Instant now) {
        lock.lock();
        try {
            lastAccess = now;
            Instant cutoff = now.minus(policy.window());
            while (!accepted.isEmpty() && !accepted.peekFirst().isAfter(cutoff)) {
                accepted.removeFirst();
            }
            long available = policy.limit() - accepted.size();
            if (permits > available) {
                Instant reset = accepted.peekFirst().plus(policy.window());
                return new RateLimitDecision(false, available, reset, Duration.between(now, reset));
            }
            for (int i = 0; i < permits; i++) accepted.addLast(now);
            long remaining = policy.limit() - accepted.size();
            Instant reset = accepted.isEmpty() ? now.plus(policy.window()) : accepted.peekFirst().plus(policy.window());
            return new RateLimitDecision(true, remaining, reset, Duration.ZERO);
        } finally { lock.unlock(); }
    }
}
```

The lock belongs to one key, so unrelated users never contend. The check and insertion occur in one critical section. Using a concurrent deque without an outer atomic operation would allow multiple threads to observe capacity and all insert.

## Limiter Coordination

```java
public final class SlidingWindowRateLimiter implements RateLimiter {
    private final ConcurrentHashMap<RateLimitKey, WindowState> windows = new ConcurrentHashMap<>();
    private final PolicyProvider policies;
    private final Clock clock;
    private final int maximumKeys;

    @Override
    public RateLimitDecision acquire(RateLimitKey key, int permits) {
        if (permits <= 0) throw new IllegalArgumentException("permits must be positive");
        Policy policy = policies.policyFor(key);
        WindowState state = windows.computeIfAbsent(key, ignored -> createWindow());
        return state.acquire(permits, policy, clock.instant());
    }

    private WindowState createWindow() {
        if (windows.size() >= maximumKeys) throw new LimiterCapacityException();
        return new WindowState();
    }
}
```

The simple size check is not a strict atomic cap. For a hard bound, use a bounded cache or a semaphore that is acquired when inserting a new key and released on eviction. Never silently run an unbounded `ConcurrentHashMap` on attacker-controlled keys.

## Cleanup and Memory Optimization

Idle windows must expire. A periodic sweeper removes a state only if it has no timestamps inside the active window and has not been accessed beyond a configured idle duration. Removal uses `windows.remove(key, observedState)` so a replacement value is not deleted accidentally.

For large limits, an exact deque becomes expensive. A bucketed sliding window divides the duration into K buckets and stores a count per bucket. Decision cost is O(K), memory is O(K) per active key, and error is bounded by one bucket. A token bucket needs only token count and last-refill time, giving O(1) memory per key.

Hot keys can create lock contention. Striped locks reduce object overhead but cause unrelated keys on one stripe to contend. Per-key locks maximize isolation but allocate more objects. Measure actual key cardinality and hot-key distribution before choosing.

## Queues and Fairness

A rate limiter should normally reject rather than queue. Queuing turns rate limiting into load shedding plus scheduling, increases latency, and consumes memory during overload. If the product needs waiting, use a separate bounded per-user scheduler with a maximum queue length and deadline. Requests that cannot run before their deadline are rejected immediately.

Fairness can be hierarchical: tenant bucket first, then user bucket, then operation bucket. The request is allowed only if all layers grant a permit. Reservation must be atomic across layers or compensating release is required. A simpler implementation checks strictest scope first and accepts small conservatism.

## Distributed Boundary

This in-memory design is exact within one process. Multiple instances need consistent routing by key, a shared atomic store, or approximate local budgets allocated from a global quota. Redis scripts can atomically prune and append timestamps, but add network latency and a new failure dependency. Consistent routing is fast but rebalancing temporarily changes ownership.

Document the failure mode: fail-open protects availability, fail-closed protects the downstream resource, and a local emergency limiter can provide a bounded fallback.

## Observability and Testing

Record allowed and denied counts, decision latency, active keys, evictions, capacity failures, and remaining-budget distributions. Avoid user IDs as metric labels. Logs may sample denied decisions with a hashed subject for diagnosis.

Tests use an injected clock and cover exact boundaries, multi-permit requests, eviction, independent keys, policy changes, and retry-after calculation. A concurrency test launches more threads than the limit behind a barrier and asserts exactly N are allowed. Property tests verify no accepted interval of width W contains more than the configured number of permits.

## Complexity and Trade-offs

With a deque, pruning is amortized O(1) per stored timestamp because each entry is inserted and removed once. Memory is proportional to accepted traffic within the active windows. Exact semantics are easy to explain in an interview; bucketed or token-bucket designs are usually better when the production scale is known.

