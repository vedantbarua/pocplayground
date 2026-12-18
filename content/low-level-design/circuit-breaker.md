---
number: 1
title: Circuit Breaker
summary: Build a thread-safe circuit breaker with explicit state transitions, sliding-window failure tracking, cooldown probes, metrics, and deterministic tests.
readTime: 25 min read
concepts: [State machine, Sliding window, Thread safety, Time abstraction, Metrics, Testing]
---

## DSA Concepts Used

The circuit breaker combines a finite-state machine with a bounded stream-processing data structure.

### Finite-state machine

The breaker has three states: `CLOSED`, `OPEN`, and `HALF_OPEN`. A finite-state machine defines which transitions are legal and which event causes each transition. `CLOSED -> OPEN` occurs when the failure policy is violated. `OPEN -> HALF_OPEN` occurs after cooldown. `HALF_OPEN -> CLOSED` requires enough successful probes, while any qualifying probe failure returns to `OPEN`.

Writing this transition table first prevents scattered booleans such as `isOpen` and `isProbing` from representing contradictory states. State also carries data: the open timestamp, the current generation, and half-open probe counts.

### Circular buffer

A fixed-size circular buffer stores the last N outcomes without shifting an array. A write replaces the oldest slot and advances an index modulo N. Updates and aggregate counts are O(1), and memory remains O(N). When replacing a slot, subtract the old outcome from the running failure count before adding the new outcome.

An alternative time-based window uses timestamped buckets. It answers a different question: failures during the last T seconds rather than failures among the last N calls. Discuss this policy choice before choosing the data structure.

### Running aggregate

Recounting the full window after every call is O(N). Maintaining `totalCount` and `failureCount` incrementally makes failure-rate evaluation O(1). The invariant is that these counters exactly describe the occupied slots in the ring.

### Generation fencing

A slow request can begin in one breaker state and complete after the breaker has opened and recovered. A monotonically increasing generation number identifies the state epoch. Completion results from an older generation are ignored, preventing stale work from corrupting the new window. This is the same fencing idea used in leases and distributed locks.

## Java Concepts Used

### Enum state and immutable permits

An enum gives a closed set of lifecycle states. Each permitted call receives an immutable permit recording its generation and whether it is a half-open probe. The completion path reports against that permit instead of re-deriving context from current global state.

### `ReentrantLock`

Admission, transition, window mutation, and probe accounting form one compound invariant. A `ReentrantLock` provides a clear critical section and supports `try/finally`. Several atomics would not automatically make their combined update atomic. Prefer the simple lock until profiling proves contention matters.

### Functional interfaces and generics

A generic `execute(CheckedSupplier<T>)` method can wrap any dependency call while preserving its result type. A failure classifier expressed as `Predicate<Throwable>` separates business policy from mechanism. Not every exception should count as dependency failure: validation errors and caller cancellations often should not.

### Time abstraction

Use injected `Clock` and `Duration` values for cooldown. Capture time once per transition decision. This avoids flaky sleeps in tests and eliminates mixed millisecond and nanosecond arithmetic.

### Exception safety

The implementation must record completion in a `try/catch/finally` shaped flow without swallowing the original dependency exception. Lock release always belongs in `finally`. Metrics callbacks should not be allowed to break the protected business operation.

## Problem and Requirements

A circuit breaker protects a caller from repeatedly invoking an unhealthy dependency. It is not a retry mechanism. Retries decide whether to attempt the same operation again; a circuit breaker decides whether an attempt may reach the dependency at all.

The breaker supports three states:

- `CLOSED`: calls pass through and outcomes update the failure window
- `OPEN`: calls fail fast without invoking the dependency
- `HALF_OPEN`: a limited number of probe calls test whether recovery is real

The design must be safe when many threads call the same breaker. State transitions must be atomic, stale completions must not corrupt a newer state, and time must be injectable for deterministic tests.

### Configuration

```java
public record CircuitBreakerConfig(
        int windowSize,
        int minimumCalls,
        double failureRateThreshold,
        Duration openDuration,
        int permittedHalfOpenCalls) {

    public CircuitBreakerConfig {
        if (windowSize <= 0 || minimumCalls <= 0) throw new IllegalArgumentException();
        if (minimumCalls > windowSize) throw new IllegalArgumentException();
        if (failureRateThreshold < 0 || failureRateThreshold > 1) throw new IllegalArgumentException();
        if (openDuration.isNegative() || openDuration.isZero()) throw new IllegalArgumentException();
        if (permittedHalfOpenCalls <= 0) throw new IllegalArgumentException();
    }
}
```

Configuration is immutable. Invalid combinations fail during construction rather than producing surprising runtime behavior.

## State Model and Invariants

Represent state explicitly instead of scattering booleans such as `open`, `probing`, and `coolingDown`.

```java
enum BreakerState { CLOSED, OPEN, HALF_OPEN }

record StateSnapshot(
        BreakerState state,
        long generation,
        Instant openedAt,
        int activeProbes,
        int successfulProbes) {}
```

The generation is a fencing token. Every permitted call captures the current generation. When it completes, its result is accepted only if the breaker is still in that generation. A slow request started in `CLOSED` cannot later record a failure after another thread has opened and recovered the breaker.

Core invariants:

1. `OPEN` never invokes the dependency before cooldown expires.
2. At most the configured number of probes run in `HALF_OPEN`.
3. A failed probe reopens the breaker immediately.
4. Enough successful probes close it and reset prior history.
5. Outcomes from stale generations are ignored.

## Sliding-Window Failure Tracking

A count-based ring buffer gives bounded memory and O(1) updates. Store one byte per result rather than full exceptions.

```java
final class OutcomeWindow {
    private final byte[] outcomes;
    private int cursor;
    private int count;
    private int failures;

    OutcomeWindow(int size) { this.outcomes = new byte[size]; }

    void record(boolean failed) {
        if (count == outcomes.length && outcomes[cursor] == 1) failures--;
        if (count < outcomes.length) count++;
        outcomes[cursor] = failed ? (byte) 1 : 0;
        if (failed) failures++;
        cursor = (cursor + 1) % outcomes.length;
    }

    boolean shouldOpen(CircuitBreakerConfig config) {
        return count >= config.minimumCalls()
                && ((double) failures / count) >= config.failureRateThreshold();
    }

    void clear() { Arrays.fill(outcomes, (byte) 0); cursor = count = failures = 0; }
}
```

This window is protected by the same lock as state transitions. A time-based window would require timestamped buckets and expiry, which is useful when traffic changes sharply but introduces more moving parts.

## Thread-Safe Java Implementation

Use a short `ReentrantLock` around state decisions. Never hold it while executing user code.

```java
public final class CircuitBreaker {
    private final CircuitBreakerConfig config;
    private final Clock clock;
    private final OutcomeWindow window;
    private final ReentrantLock lock = new ReentrantLock();
    private final CircuitBreakerMetrics metrics;

    private BreakerState state = BreakerState.CLOSED;
    private long generation;
    private Instant openedAt;
    private int activeProbes;
    private int successfulProbes;

    public <T> T execute(Callable<T> operation) throws Exception {
        Permit permit = acquirePermit();
        try {
            T result = operation.call();
            recordSuccess(permit);
            return result;
        } catch (Exception failure) {
            recordFailure(permit, failure);
            throw failure;
        }
    }

    private Permit acquirePermit() {
        lock.lock();
        try {
            if (state == BreakerState.OPEN) {
                if (clock.instant().isBefore(openedAt.plus(config.openDuration()))) {
                    metrics.rejected();
                    throw new CircuitOpenException(openedAt);
                }
                transitionToHalfOpen();
            }
            if (state == BreakerState.HALF_OPEN) {
                if (activeProbes >= config.permittedHalfOpenCalls()) {
                    metrics.rejected();
                    throw new CircuitOpenException(openedAt);
                }
                activeProbes++;
                return new Permit(generation, true);
            }
            return new Permit(generation, false);
        } finally { lock.unlock(); }
    }
}
```

Outcome recording rechecks the permit generation under the lock. Closed-state failures update the ring buffer and may transition to open. Half-open failure opens immediately. Successful probes close only after the configured number finish successfully.

```java
private void recordFailure(Permit permit, Exception failure) {
    lock.lock();
    try {
        if (permit.generation() != generation) return;
        metrics.failed(failure);
        if (permit.probe()) {
            activeProbes--;
            transitionToOpen();
            return;
        }
        window.record(true);
        if (window.shouldOpen(config)) transitionToOpen();
    } finally { lock.unlock(); }
}

private void transitionToOpen() {
    state = BreakerState.OPEN;
    openedAt = clock.instant();
    generation++;
    activeProbes = successfulProbes = 0;
    metrics.stateChanged(state);
}
```

## Metrics and Operational Behavior

Expose counters for permitted, successful, failed, and rejected calls; a state gauge; transition counts; failure rate; and time spent open. Do not label metrics with raw URLs, user IDs, or exception messages because cardinality will explode. Use stable dependency and operation names.

The breaker should classify failures. A timeout, connection refusal, or 503 normally counts as dependency failure. Validation errors and business-level rejections usually do not. Inject a `FailureClassifier` so the policy is testable and service-specific.

## Testing Strategy

Use a mutable test clock rather than sleeping. Cover the threshold boundary, ring-buffer eviction, cooldown expiry, half-open probe limits, recovery, failed probes, stale-generation completions, and concurrent callers.

Concurrency tests coordinate threads with barriers and latches. Assert how many times the fake dependency was called, not only the returned result. Property tests can generate outcome sequences and verify invariants such as: an open breaker never increases the dependency invocation count before the clock advances.

## Complexity and Trade-offs

Acquiring a permit and recording an outcome are O(1). Memory is O(window size). A lock provides simple, auditable correctness; atomic-reference state machines can reduce contention but are easier to get wrong when window statistics and probe counts must change together. Start with the lock and optimize only after measurement shows contention.

