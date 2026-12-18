---
number: 5
title: Currency Conversion and Money Transfer Pipeline
summary: Design a precise, idempotent transfer workflow with expiring FX quotes, double-entry ledger postings, concurrency control, and reliable events.
readTime: 32 min read
concepts:
  - Money precision
  - State machine
  - Idempotency
  - Double-entry ledger
  - Transactions
  - Transactional outbox
---

## DSA Concepts Used

### Decimal arithmetic and integer minor units

Financial arithmetic is an exact-arithmetic problem. Binary floating point cannot represent many decimal fractions. `BigDecimal` preserves decimal values, while integer minor units provide exact addition and subtraction when currency scale is known. Multiplication by an FX rate needs higher intermediate precision and one explicit rounding step.

### Hash-based idempotency lookup

An idempotency key maps a retried command to its previously stored result. A database index or hash map gives efficient lookup, while a request fingerprint detects accidental reuse of the same key for different inputs. The algorithm is compare, reserve key, execute once, and persist the result atomically.

### Directed graph

Currencies and supported conversion pairs form a directed graph. A direct USD-to-EUR edge contains a rate and liquidity source. If triangulation is allowed, finding a conversion path becomes graph traversal. In financial systems, the mathematically shortest path is not necessarily best because fees, spread, liquidity, and compliance constraints contribute edge weights.

### State machine

A transfer is a persistent state machine. Explicit legal transitions prevent a retry from moving `COMPLETED` back to `FUNDS_RESERVED`. Terminal and compensating states make recovery behavior reviewable.

### Append-only log and invariant checking

The ledger is an append-only sequence of journal entries. Balances are folds over postings: credits and debits are aggregated by account and currency. The core invariant is that signed posting totals equal zero for every currency within a balanced journal entry.

### Ordering and deadlock prevention

When a transaction locks several accounts, sort account IDs and acquire locks in that stable order. This imposes a global ordering and removes circular wait, one of the necessary conditions for deadlock.

## Java Concepts Used

### `BigDecimal` semantics

Construct decimal constants from strings, not doubles. Always specify scale and `RoundingMode` at a business boundary. Use `compareTo` for numeric equality because `equals` also compares scale, making `1.0` unequal to `1.00`.

### Value objects and validation

An immutable `Money` record combines amount and currency so arithmetic cannot silently mix units. Constructor validation centralizes scale rules. `FxQuote`, `Posting`, and commands are also value objects with no independent identity or mutable lifecycle.

### Transaction boundaries

`@Transactional` is a framework annotation, but the Java design should not confuse it with distributed atomicity. It protects operations on one transactional resource. Keep the transaction method at the application-service boundary and avoid slow network calls while database locks are held.

### Optimistic and pessimistic locking

Optimistic locking uses a version column and conditional update, then retries on conflict. Pessimistic locking uses `SELECT FOR UPDATE` to serialize access immediately. Hot accounts and strict balance authorization often favor pessimistic or atomic conditional balance updates; lower-contention workflow state can use optimistic versions.

### Sealed outcomes and exceptions

A sealed result can distinguish completed, pending, rejected, and duplicate commands. Expected business rejection should be modeled, while infrastructure failure can remain exceptional. This prevents callers from treating an insufficient-funds decision like an unavailable database.

### Immutability and collection safety

Journal entries should defensively copy posting lists with `List.copyOf`. Records do not automatically make contained collections immutable. The ledger must never retain a caller-owned list that can later be modified.

## Scope and Correctness Goals

A customer sends money from an account in one currency to a recipient in another. The system obtains an exchange-rate quote, reserves or debits funds, converts the amount, credits the destination, and exposes a traceable result.

Money movement requires stronger guarantees than a normal CRUD workflow:

- The same client request never creates two transfers.
- No value is silently created or lost.
- The customer receives exactly the rate and fee in the accepted quote.
- Concurrent transfers cannot overspend an account.
- Every state transition and ledger posting is auditable.
- A crash after committing money cannot permanently suppress downstream events.

This is an educational design. A real financial system also needs jurisdiction-specific licensing, sanctions screening, fraud controls, reconciliation, data retention, and operational approval processes.

## Representing Money

Never represent money with `double` or `float`. Binary floating point cannot exactly represent common decimal fractions. Use an immutable value object around `BigDecimal` and `Currency`.

```java
public record Money(BigDecimal amount, Currency currency) {
    public Money {
        Objects.requireNonNull(amount);
        Objects.requireNonNull(currency);
        if (amount.scale() > currency.getDefaultFractionDigits()) {
            throw new IllegalArgumentException("unsupported fractional precision");
        }
        amount = amount.setScale(currency.getDefaultFractionDigits());
    }

    public Money add(Money other) {
        requireSameCurrency(other);
        return new Money(amount.add(other.amount), currency);
    }

    public Money subtract(Money other) {
        requireSameCurrency(other);
        return new Money(amount.subtract(other.amount), currency);
    }

    private void requireSameCurrency(Money other) {
        if (!currency.equals(other.currency)) {
            throw new CurrencyMismatchException(currency, other.currency);
        }
    }
}
```

Store amounts in database decimal columns or integer minor units. Currency metadata is not always two decimals, and historic or provider-specific rules may differ, so define an authoritative currency catalog rather than scattering scale assumptions.

## Exchange-Rate Quotes

A quote is an immutable promise, not merely the latest market rate. It records the rate, source amount, destination amount, fee, rounding policy, and expiry.

```java
public record FxQuote(
        UUID id,
        Money source,
        Money destination,
        Money fee,
        BigDecimal rate,
        Instant createdAt,
        Instant expiresAt,
        String rateProviderVersion) {

    public boolean isValidAt(Instant instant) {
        return instant.isBefore(expiresAt);
    }
}

public interface QuoteService {
    FxQuote create(Money source, Currency targetCurrency);
    FxQuote requireValid(UUID quoteId, Instant now);
}
```

Use high precision for multiplication, then round once at the destination boundary with an explicit `RoundingMode`. Do not repeatedly round intermediate values. The residual caused by rounding belongs in a named rounding account so reconciliation remains exact.

## Transfer State Machine

Model lifecycle states and allowed transitions explicitly.

```java
public enum TransferStatus {
    CREATED, FUNDS_RESERVED, POSTED, COMPLETED, FAILED, REVERSED
}

public record Transfer(
        UUID id,
        String idempotencyKey,
        UUID sourceAccountId,
        UUID destinationAccountId,
        FxQuote quote,
        TransferStatus status,
        long version,
        String failureCode) {

    public Transfer transitionTo(TransferStatus next) {
        if (!allowed(status, next)) throw new IllegalStateException("illegal transition");
        return new Transfer(id, idempotencyKey, sourceAccountId,
                destinationAccountId, quote, next, version + 1, failureCode);
    }
}
```

A transition table should allow only business-valid edges. For example, `CREATED -> FUNDS_RESERVED`, `FUNDS_RESERVED -> POSTED`, and `POSTED -> COMPLETED`. A posted transfer is not deleted or changed back to created. Corrections use compensating ledger entries and a `REVERSED` state, preserving history.

## Idempotent Command Boundary

Clients retry when responses time out. Require an idempotency key and bind it to a request fingerprint containing account IDs, quote ID, and amount.

```java
public record TransferCommand(String idempotencyKey, UUID quoteId,
                              UUID sourceAccountId, UUID destinationAccountId) {}

public TransferResult execute(TransferCommand command) {
    String fingerprint = requestHasher.hash(command);
    return idempotencyRepository.executeOnce(
            command.idempotencyKey(), fingerprint,
            () -> createAndPost(command));
}
```

The database must enforce a unique constraint on the idempotency key. If the same key and fingerprint return, serve the stored result. If the key is reused with a different fingerprint, reject it. A cache-only implementation is unsafe because eviction or a restart can admit a duplicate.

## Double-Entry Ledger

Balances are derived from immutable postings. Every journal entry contains balanced debits and credits within each currency.

```java
public enum Side { DEBIT, CREDIT }

public record Posting(UUID accountId, Side side, Money amount) {}

public record JournalEntry(UUID id, UUID transferId, Instant occurredAt,
                           List<Posting> postings, String description) {}

public final class JournalValidator {
    public void requireBalanced(List<Posting> postings) {
        Map<Currency, BigDecimal> totals = new HashMap<>();
        for (Posting p : postings) {
            int sign = p.side() == Side.DEBIT ? 1 : -1;
            totals.merge(p.amount().currency(),
                    p.amount().amount().multiply(BigDecimal.valueOf(sign)),
                    BigDecimal::add);
        }
        if (totals.values().stream().anyMatch(v -> v.signum() != 0)) {
            throw new UnbalancedJournalException(totals);
        }
    }
}
```

Cross-currency movement uses internal clearing accounts. In the source currency, debit the customer and credit the source FX clearing account. In the destination currency, debit the destination FX clearing account and credit the recipient. Fees and rounding differences get their own accounts. Each currency balances independently.

Avoid updating a balance without a journal. A cached balance may be stored for fast authorization, but it must update in the same database transaction as the immutable postings.

## Transactional Service

```java
public final class TransferService {
    @Transactional
    public TransferResult createAndPost(TransferCommand command) {
        Instant now = clock.instant();
        FxQuote quote = quotes.requireValid(command.quoteId(), now);

        Account source = accounts.lockForUpdate(command.sourceAccountId());
        Account destination = accounts.require(command.destinationAccountId());
        requireCurrenciesMatch(source, destination, quote);
        source.requireAvailable(quote.source().add(quote.fee()));

        Transfer transfer = transfers.insert(command, quote);
        JournalEntry entry = journalFactory.forTransfer(transfer, now);
        journalValidator.requireBalanced(entry.postings());

        ledger.post(entry);
        accounts.apply(entry.postings());
        transfer = transfers.markPosted(transfer.id(), transfer.version());
        outbox.append(new TransferPosted(transfer.id(), now));
        return TransferResult.from(transfer);
    }
}
```

The quote check, account lock, journal insert, balance update, transfer transition, idempotency result, and outbox insert belong to one local database transaction. Lock the source account row or use an atomic conditional update such as `available_balance >= required`. When a workflow locks multiple accounts, acquire locks in a stable account-ID order to avoid deadlocks.

Optimistic locking on the transfer version prevents two workers from applying the same transition. A unique constraint on `journal.transfer_id` provides a second defense against duplicate posting.

## Reliable Events with the Outbox Pattern

Publishing to a broker after the database commit creates a failure window: money commits, the process crashes, and no event is sent. Publishing before commit can produce an event for a transaction that later rolls back.

Write an outbox row in the same transaction as the ledger changes. A separate relay reads unpublished rows, sends them, and marks them published. Delivery is at least once, so consumers must deduplicate by event ID. This produces effectively-once business behavior through durable state and idempotency, not magical exactly-once networking.

## Failure Handling and Sagas

If all accounts and the ledger share one database, a local transaction is the clearest design. If external payment rails participate, the workflow becomes a saga. Persist each step before issuing the next command. Timeouts produce an `UNKNOWN` operational outcome until reconciliation determines whether the external side succeeded.

Do not reverse a transaction merely because an HTTP call timed out. Query the provider using a stable request ID. When reversal is necessary, post a new compensating journal entry linked to the original. Immutable history is essential for audit and dispute investigation.

## Security and Observability

Authorize both the actor and the source account. Encrypt sensitive data, tokenize bank details, use least-privilege service identities, and keep tamper-evident audit records. Separate personally identifiable information from ledger metadata where possible.

Track request latency, quote-expiry rejection, insufficient-funds rejection, state-transition counts, posting failures, outbox lag, provider latency, reversal rate, and reconciliation differences. Correlate logs with transfer and request IDs, never full account credentials. Alert on stuck states and non-zero reconciliation totals.

## Testing Strategy

Unit tests cover currency mismatch, precision, rounding boundaries, quote expiry, transition legality, and balanced journal construction. Use an injected clock and fixed rates. Golden tests make the exact postings for representative transfers reviewable.

Integration tests use a real transactional database to verify unique constraints, rollback behavior, row locking, and outbox atomicity. Submit many transfers against one account and prove successful debits never exceed available funds. Retry the same idempotency key before, during, and after completion and assert one transfer and one journal entry exist.

Fault-injection tests crash the worker after each durable step. On restart, the result must be either no posting or exactly one complete posting. Property tests generate transfers and assert that journal totals are zero per currency and cached balances equal ledger-derived balances.

## Complexity and Trade-offs

Posting work is O(P), where P is the small number of ledger postings. Indexed idempotency and account lookup are O(log N) in a typical relational database. Row locks reduce concurrency for a hot account but preserve the business invariant. Sharding by account improves scale, while cross-shard transfers require a persisted saga and substantially more operational complexity. Keep money movement on the simplest transactional boundary that meets measured scale.
