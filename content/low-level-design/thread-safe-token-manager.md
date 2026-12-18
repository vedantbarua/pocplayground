---
number: 3
title: Thread-Safe Token Manager
summary: Design secure token creation, validation, expiration, and rotation while preserving atomic behavior under concurrent access.
readTime: 25 min read
concepts:
  - Immutable values
  - Atomic map operations
  - Token rotation
  - Expiration
  - Locking
  - Security
---

## DSA Concepts Used

### Hash maps and secondary indexes

The repository keeps a canonical map from session ID to session plus secondary maps from access-token hash and refresh-token hash to session ID. Hash maps provide O(1) average lookup for validation. Secondary indexes avoid scanning every session, but all three maps must change atomically or they can disagree.

### Set membership and uniqueness

Token validation is fundamentally secure membership testing: does this credential hash identify one active session? Random token generation makes collisions extremely unlikely, while repository uniqueness constraints provide a deterministic final guard. Revocation removes membership without needing to mutate the secret.

### Expiration ordering

A simple cleanup job scans sessions, which is O(n). A min-heap or `DelayQueue` orders cleanup work by expiration and gives O(log n) insertion with efficient access to the next expiry. Renewal can leave stale heap entries, so each entry carries the session generation and is discarded if it no longer matches canonical state.

### Versioning and the ABA problem

A token may be read, replaced, and conceptually return to a similar-looking state while a concurrent operation is still running. A monotonically increasing generation distinguishes these versions. This prevents a stale cleanup or renewal operation from acting on a newer session.

## Java Concepts Used

### Immutability with records

Represent tokens, principals, and sessions as records or final immutable classes. Replacement creates a new `Session`, so readers cannot observe partially modified expiry and hash fields. Defensive copies are required if a value contains arrays or mutable collections.

### Read-write locking

`ReentrantReadWriteLock` permits concurrent validations while serializing issue, rotation, revocation, and cleanup. The lock must protect the canonical map and every secondary index as one unit. Lock upgrading is dangerous, so determine whether an operation writes before acquiring a lock.

### Atomic map operations

For a single-map design, `ConcurrentHashMap.compute` can perform compare-and-replace atomically for one key. It is insufficient when several indexes must change together unless an external lock or transactional store protects the group.

### Cryptography APIs

`SecureRandom` generates bearer secrets. `Mac` with HmacSHA256 creates deterministic lookup hashes protected by a server key. Use constant-time comparison when directly comparing secret-derived bytes. Keys belong in a secret manager and require an explicit rotation strategy.

### Time and lifecycle management

Injected `Clock` makes expiry deterministic. `ScheduledExecutorService` can sweep expired sessions, and `AutoCloseable` can make executor shutdown part of the manager contract. Production applications should let their dependency-injection container own this lifecycle.

## Problem and Contract

A token manager issues opaque credentials, validates them, renews sessions, and revokes access. The difficult part is not generating a string. It is making every state transition atomic when validation, expiration, renewal, logout, and cleanup happen concurrently.

The public contract should state the semantics precisely:

- An access token is accepted only when it exists, is not revoked, and expires strictly after the current instant.
- Renewal rotates the refresh token. The old refresh token becomes invalid in the same atomic operation.
- Revocation is idempotent.
- Token strings are secrets and never appear in logs or metrics.
- Time comes from an injected `Clock`, so boundary behavior is deterministic.

This design uses opaque random tokens. A JWT changes storage and validation trade-offs, but does not eliminate revocation, rotation, or key-management concerns.

## Domain Model

Keep stored values immutable. Readers either see the complete old value or the complete new value, never a partially updated object.

```java
public record TokenPair(String accessToken, String refreshToken,
                        Instant accessExpiresAt, Instant refreshExpiresAt) {}

public record Session(
        UUID id,
        String subject,
        String accessHash,
        String refreshHash,
        Instant accessExpiresAt,
        Instant refreshExpiresAt,
        long generation,
        boolean revoked) {

    Session rotate(String newAccessHash, String newRefreshHash,
                   Instant accessExpiry, Instant refreshExpiry) {
        return new Session(id, subject, newAccessHash, newRefreshHash,
                accessExpiry, refreshExpiry, generation + 1, false);
    }

    Session revoke() {
        return revoked ? this : new Session(id, subject, accessHash, refreshHash,
                accessExpiresAt, refreshExpiresAt, generation, true);
    }
}
```

Store a one-way hash of each token, not the bearer secret. If storage is exposed, raw credentials remain unavailable. A keyed HMAC such as HmacSHA256 is preferable to a plain fast hash because token lookup must be deterministic and the server-side key prevents offline verification.

## Token Generation

Tokens need enough entropy to resist guessing. Use `SecureRandom`, encode without padding, and separate access and refresh namespaces.

```java
public final class TokenGenerator {
    private final SecureRandom random = new SecureRandom();

    public String next(String prefix) {
        byte[] bytes = new byte[32]; // 256 bits
        random.nextBytes(bytes);
        return prefix + Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }
}
```

Do not use UUIDs, timestamps, counters, or `java.util.Random` as bearer credentials. Prefixes such as `atk_` and `rtk_` make operational mistakes easier to detect but provide no security.

## Atomic Repository Operations

The manager needs lookups by token hash and a canonical session record. Multiple indexes create a consistency problem, so modify them under a lock. A `StampedLock`, read-write lock, or striped locks can improve read concurrency. Begin with one `ReentrantReadWriteLock` because its invariant is easy to audit.

```java
public final class InMemorySessionRepository {
    private final Map<UUID, Session> sessions = new HashMap<>();
    private final Map<String, UUID> accessIndex = new HashMap<>();
    private final Map<String, UUID> refreshIndex = new HashMap<>();
    private final ReentrantReadWriteLock lock = new ReentrantReadWriteLock();

    public Optional<Session> findByAccessHash(String hash) {
        lock.readLock().lock();
        try {
            UUID id = accessIndex.get(hash);
            return id == null ? Optional.empty() : Optional.ofNullable(sessions.get(id));
        } finally {
            lock.readLock().unlock();
        }
    }

    public Session rotate(String oldRefreshHash,
                          UnaryOperator<Session> rotation) {
        lock.writeLock().lock();
        try {
            UUID id = refreshIndex.get(oldRefreshHash);
            if (id == null) throw new InvalidTokenException();
            Session old = sessions.get(id);
            Session next = rotation.apply(old);
            accessIndex.remove(old.accessHash());
            refreshIndex.remove(old.refreshHash());
            sessions.put(id, next);
            accessIndex.put(next.accessHash(), id);
            refreshIndex.put(next.refreshHash(), id);
            return next;
        } finally {
            lock.writeLock().unlock();
        }
    }
}
```

The rotation function runs while holding the write lock. If two requests present the same refresh token, one wins and removes the old index entry; the other fails. This prevents refresh-token replay and the classic check-then-act race.

## Service Layer

```java
public final class TokenManager {
    private final InMemorySessionRepository repository;
    private final TokenGenerator generator;
    private final TokenHasher hasher;
    private final Clock clock;
    private final Duration accessTtl;
    private final Duration refreshTtl;

    public Principal validate(String rawAccessToken) {
        Instant now = clock.instant();
        Session session = repository.findByAccessHash(hasher.hash(rawAccessToken))
                .orElseThrow(InvalidTokenException::new);
        if (session.revoked() || !session.accessExpiresAt().isAfter(now)) {
            throw new InvalidTokenException();
        }
        return new Principal(session.subject(), session.id(), session.generation());
    }

    public TokenPair renew(String rawRefreshToken) {
        Instant now = clock.instant();
        String access = generator.next("atk_");
        String refresh = generator.next("rtk_");
        Session next = repository.rotate(hasher.hash(rawRefreshToken), old -> {
            if (old.revoked() || !old.refreshExpiresAt().isAfter(now)) {
                throw new InvalidTokenException();
            }
            return old.rotate(hasher.hash(access), hasher.hash(refresh),
                    now.plus(accessTtl), now.plus(refreshTtl));
        });
        return new TokenPair(access, refresh,
                next.accessExpiresAt(), next.refreshExpiresAt());
    }
}
```

The expiration boundary is deliberate: a token whose expiry equals `now` is expired. Capture `now` once per operation so a clock change cannot produce contradictory checks.

## Cleanup and Memory Bounds

Validation can lazily remove expired sessions, but inactive sessions may never be read. A periodic sweeper should delete sessions whose refresh expiry has passed. Scan in bounded batches to avoid long lock pauses. A `DelayQueue` can reduce scanning, but renewal leaves stale expiry entries that require generation checks.

For a distributed deployment, move the repository to a transactional database or Redis script. The atomic unit must still include checking the old refresh token, invalidating it, and inserting both replacements. A local lock protects one process only.

## Failure, Security, and Observability

Return the same external authentication error for missing, expired, and revoked tokens to avoid leaking account state. Rate-limit renewal attempts. Encrypt secrets in transit, protect HMAC keys in a key manager, rotate signing or hashing keys with version identifiers, and redact authorization headers.

Useful metrics include issue, validation, renewal, rejection, and revocation counts; operation latency; active sessions; and cleanup lag. Labels may contain reason categories, but never tokens or unbounded user IDs.

## Testing Strategy

Use a mutable fake `Clock` and deterministic fake generator. Test the instant before expiry, exact expiry, and after expiry. Verify renewal invalidates both old credentials, revocation is idempotent, and cleanup does not delete a renewed session due to a stale scheduled entry.

For concurrency, release many renewal threads through a barrier with the same refresh token. Exactly one must succeed. Run validation concurrently with revocation and assert every result corresponds to a legal ordering. Property tests can generate issue, renew, validate, revoke, and clock-advance commands and compare the implementation with a single-threaded model.

## Complexity and Trade-offs

Hash-map lookup is O(1) on average. A global read-write lock is straightforward but renewal and cleanup serialize all writes. Striping by session ID increases throughput while making multi-index maintenance and lock ordering harder. Correct token rotation and secret handling matter more than an early lock-free optimization.
