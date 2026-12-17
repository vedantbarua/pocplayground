---
number: 93
title: Design a Global Session Management Platform
summary: Issue, validate, rotate, and revoke user sessions across regions using short-lived access tokens, server-held refresh families, device state, risk-aware policy, bounded caches, and auditable security controls.
category: Security
date: "December 11, 2026"
readTime: 16 min read
scale: 10B active sessions · 100M validations/second · millions of revocations/second
---

## Understanding the Problem

### What is a Global Session Management Platform?

A session management platform turns a successful authentication into an ongoing, controlled relationship between a user, a device, and an application. It must make ordinary requests fast while preserving the ability to expire, rotate, inspect, and revoke access when risk changes.

The central tension is that validation sits on nearly every authenticated request, but security actions must take effect quickly. A fully stateful lookup on every request is expensive and fragile. A completely stateless token is fast but difficult to revoke. The design combines short-lived signed access tokens with durable server-side refresh and revocation state.

### Core Functional Requirements

- Create a session after successful authentication
- Issue short-lived access tokens and rotating refresh tokens
- Validate authentication, expiry, audience, scopes, and session state
- Support web, mobile, desktop, and service-assisted clients
- List active devices and sessions for a user
- Revoke one session, one device, an application, or all user sessions
- Rotate credentials safely and detect refresh-token reuse
- Enforce inactivity, absolute lifetime, and policy-based expiration
- Step up authentication for sensitive actions
- React to password changes, account disablement, and elevated risk
- Record security-relevant lifecycle events without storing secrets

### Core Non-Functional Requirements

- Validation availability of at least 99.999%
- Cached validation below 2 milliseconds at p99
- Session creation and refresh below 150 milliseconds at p99
- Critical revocation visible globally within seconds
- No plaintext refresh token stored by the platform
- Multi-region operation without a global database call per request
- Isolation between tenants, applications, and environments


### Below the Line (Out of Scope)

This design focuses on the core requirements above. Adjacent product features are included only when they materially affect architecture, scale, reliability, privacy, or safety.

## The Set Up

### Planning the Approach

Start with the smallest end-to-end version of the global session management platform. Define the core state and interface, make one request path correct and durable, then use the deep dives to remove bottlenecks, contain failures, and extend the design across regions.

## Scope

The platform begins after primary authentication. Password verification, passkeys, social login, enterprise federation, and account recovery belong to the identity provider. Authorization systems decide whether a valid identity may perform a particular action.

Session management carries authenticated identity and coarse grants between those systems. It does not replace fine-grained authorization, API keys for machines, or transport security.

## Back-of-the-Envelope Estimation

Assume:

- 10 billion active sessions
- 100 million access-token validations per second
- 5 million refreshes per second at peak
- 1 million new sessions per second during major login events
- 2 million revocation and risk-state changes per second during incidents
- 2 KB average durable session record including indexes
- 180 days of compact lifecycle audit retention

Durable active-session state is roughly 20 TB before replication and secondary indexes. Validation traffic is several orders of magnitude larger than write traffic, so validation must usually happen locally from signed data and bounded caches.

## Session model

A session represents one authenticated relationship between a principal and a client installation or browser profile.

```text
Session {
  session_id
  tenant_id
  principal_id
  application_id
  device_id
  auth_context
  created_at
  last_activity_at
  absolute_expires_at
  idle_expires_at
  status
  security_epoch
  current_refresh_generation
  home_region
  policy_version
}
```

`auth_context` records how and when the user authenticated, including assurance level and completed factors. It contains references and classifications, not raw biometric, password, or passkey material.

### Token types

- **Access token:** short-lived, signed, presented to resource servers
- **Refresh token:** high-entropy opaque secret used only at the session service
- **ID token:** optional identity statement for the client, not an API credential
- **Step-up token:** narrow, short-lived proof of recent stronger authentication

The access token contains the session ID, principal, tenant, audience, scopes, issue and expiry times, authentication context, and security epoch. It never contains the refresh token or unnecessary personal data.

## High-Level Design

```mermaid
flowchart LR
    C[Client] --> E[Regional session edge]
    E --> P[Policy and risk engine]
    E --> S[Session state shards]
    S --> L[Ordered change log]
    L --> R[Regional revocation indexes]
    R --> V[API validation libraries and gateways]
    K[Signing key service] --> E
    K --> V
    A[Audit pipeline] <-- E
    I[Identity provider] --> E
```

Regional edges handle creation, refresh, introspection, and revocation. Strongly consistent shards own refresh families and session lifecycle. A change log distributes compact revocation and security-epoch updates to regional caches. Resource servers validate signatures locally and consult nearby state only when required.


## Potential Deep Dives

With the core design established, the remaining sections test the decisions that usually matter most in a system-design interview: data distribution, consistency, scaling limits, failure recovery, security, and operational trade-offs.

## Creating a session

The identity provider sends a signed, single-use authentication assertion to the session edge. The edge validates issuer, audience, nonce, authentication age, and policy.

```mermaid
sequenceDiagram
    participant C as Client
    participant I as Identity provider
    participant E as Session edge
    participant S as Session shard
    participant K as Key service
    C->>I: Complete authentication
    I-->>C: Single-use auth assertion
    C->>E: Create session with assertion
    E->>E: Validate assertion, client, and risk
    E->>S: Create session and refresh family
    S-->>E: Session revision
    E->>K: Sign access token
    E-->>C: Access token and refresh token
```

The create request includes an idempotency key bound to the authentication assertion and client instance. A retry returns the same logical session without issuing parallel refresh families.

The refresh token is generated from a cryptographically secure random source. Only a keyed hash of the token is stored. The raw value is returned once over an encrypted channel.

## Access-token validation

The common validation path is local:

1. Parse the token with strict size and algorithm limits
2. Select the public key by issuer and key ID
3. Verify the signature and allowed algorithm
4. Check issuer, audience, not-before, issue, and expiry claims
5. Enforce tenant, application, and token-type boundaries
6. Compare the token's security epoch with cached principal and session state
7. Pass identity and authentication context to authorization

```mermaid
flowchart TD
    T[Incoming access token] --> F{Well formed?}
    F -- no --> X[Reject]
    F -- yes --> G{Signature and claims valid?}
    G -- no --> X
    G -- yes --> E{Epoch current?}
    E -- no --> X
    E -- yes --> Q{Sensitive or uncertain?}
    Q -- yes --> N[Regional introspection]
    Q -- no --> O[Accept identity context]
    N --> O
    N --> X
```

Normal requests do not query the session database. Short access-token lifetimes bound exposure when caches or revocation distribution fail.

### Token lifetime

A typical access token lives 5 to 15 minutes. Higher-risk applications use shorter lifetimes. Making tokens extremely short increases refresh traffic and failure coupling; making them long increases the revocation window.

Resource servers allow only a small, configured clock skew. They never extend expiry because a dependency is unavailable.

## Refresh-token rotation

Every successful refresh consumes the presented token and returns a new token in the same family. The shard advances an atomic generation counter.

```mermaid
sequenceDiagram
    participant C as Client
    participant E as Session edge
    participant S as Session shard
    participant K as Key service
    C->>E: Refresh token generation N
    E->>S: Consume hash at generation N
    S->>S: Compare, mark consumed, advance to N+1
    S-->>E: New token material and session state
    E->>K: Sign new access token
    E-->>C: Access token and refresh token N+1
```

The consume operation is linearizable for a refresh family. Two concurrent uses cannot both succeed.

### Retry grace

Networks can drop the response after the server commits rotation. A very short retry grace window allows the same client to repeat the exact request with a bound idempotency proof and receive the already-created result. It does not mint another generation.

The response material is encrypted temporarily under a request-specific key or reconstructed from protected server state. Grace is narrow enough not to turn a consumed token into a reusable credential.

### Reuse detection

If a consumed token appears outside valid retry grace, the platform assumes theft or client-state rollback. It revokes the entire refresh family, increments the session security epoch, emits a high-priority revocation, and records a security event.

Policy may require reauthentication, notify the user, or revoke every session for that device or account depending on risk.

## Session expiration

Sessions have several independent deadlines:

- Access-token expiry
- Idle timeout since meaningful activity
- Absolute session lifetime
- Refresh-token lifetime
- Application-specific maximum age
- Authentication-age limit for sensitive operations

The earliest applicable deadline wins. Refresh cannot move the absolute deadline. Policy changes can shorten future validity but never silently extend an existing session beyond its original security boundary.

### Activity tracking

Writing `last_activity_at` on every request would overwhelm storage. Resource servers aggregate meaningful activity locally and report it with rate limits. The session shard updates idle state at coarse intervals, such as once every few minutes.

Passive asset loads and background polling should not indefinitely keep a user signed in. Applications label which interactions count as activity.

## Revocation model

Revocation supports several scopes:

```text
session_id -> revoke one browser or installation
device_id -> revoke all sessions for one device
principal_id -> revoke all user sessions
application_id -> revoke one application's sessions
tenant_id -> emergency tenant-wide containment
```

Deleting individual cache entries everywhere is unreliable at scale. The system combines explicit revoked-session IDs with monotonically increasing epochs:

- Session epoch invalidates tokens from one session
- Device epoch invalidates sessions issued before a device event
- Principal epoch invalidates all earlier user tokens
- Application or tenant epoch supports broad emergency action

Tokens carry relevant epoch values. Validators compare them with regional cached values.

### Revocation distribution

```mermaid
sequenceDiagram
    participant O as User or security operator
    participant E as Session edge
    participant S as Session shard
    participant L as Change log
    participant R as Regional revocation cache
    participant V as Validator
    O->>E: Revoke scope
    E->>S: Conditional state transition
    S->>L: Append epoch or session revocation
    L->>R: Replicate priority update
    R->>V: Push invalidation
    V->>V: Reject old epoch
```

Critical revocations use a priority channel separate from ordinary activity events. Validators maintain sequence numbers and request a snapshot if they detect a gap.

## Introspection

Opaque-token clients and sensitive resource servers can call a regional introspection endpoint. It returns active status and minimal identity context after checking authoritative or near-authoritative state.

Introspection is rate-limited, authenticated, and authorized by audience. Responses have very short cache lifetimes. It is not the default for every API request because that would make the session service a synchronous global dependency.

## Device management

A device record groups related session families and carries user-visible metadata:

```text
Device {
  device_id
  principal_id
  display_name
  platform_class
  first_seen_at
  last_seen_at
  approximate_location
  trust_state
  device_epoch
}
```

Device identity is probabilistic on the web. Browser storage can be cleared, copied, or partitioned. The platform treats it as a security signal, not an immutable hardware identity.

Users can view active sessions with recent time, application, coarse location, and device description. Location is deliberately imprecise and accompanied by uncertainty to avoid false claims.

## Step-up authentication

Sensitive operations such as changing payment details or security factors may require stronger or more recent authentication.

The authorization layer returns a challenge describing required assurance and maximum authentication age. After the identity provider completes the challenge, the session platform issues a narrow proof bound to:

- The session
- The target audience
- The permitted action or transaction
- The achieved assurance level
- A short expiration
- A nonce to prevent replay

A step-up token does not replace the main session and cannot be refreshed.

## Risk-aware sessions

Risk signals include impossible travel, new device, malware indicators, token reuse, unusual refresh geography, anonymizing networks, and rapid account changes.

Risk does not directly mutate sessions from many producers. Signals enter a versioned policy engine, which chooses an explicit action:

- Allow
- Allow with shorter access lifetime
- Require step-up
- Suspend refresh while preserving investigation state
- Revoke one session or broader scope
- Disable account through the identity system

Every decision records policy version and summarized evidence. Sensitive raw telemetry remains in its source system with controlled retention.

## Multi-region design

Each session has a home region selected from tenant residency, user locality, and capacity. Refresh-family writes route to its authoritative shard in that region. Access validation remains local everywhere.

```mermaid
flowchart LR
    subgraph A[Region A]
      EA[Session edge] --> SA[Authoritative shards]
      RA[Revocation cache]
    end
    subgraph B[Region B]
      EB[Session edge]
      RB[Revocation cache]
    end
    SA --> L[Replicated security log]
    L --> RA
    L --> RB
    EB --> SA
```

Refresh calls may pay a cross-region hop to preserve single-writer rotation semantics. The volume is much smaller than validation traffic, making this tradeoff reasonable.

### Regional failure

If the home region is unavailable, policy chooses one of two modes:

- **Fail closed:** require reauthentication and create a new session in a healthy region
- **Fenced failover:** promote a replica with a higher ownership epoch after quorum confirms the old writer is fenced

The system never allows two regions to advance the same refresh family independently. That would permit token forks and weaken reuse detection.

Existing access tokens continue until their short expiry unless revocation state says otherwise. Highly sensitive applications can require live regional introspection during an incident.

## Storage and sharding

Sessions are sharded by a stable hash of `(tenant_id, principal_id)`, keeping a user's device listing and broad revocation operations localized. Very large principals or tenant-wide operations are handled through secondary indexes and asynchronous workflows.

Each shard is replicated across failure domains and supports conditional transactions for refresh rotation. Expiration uses partitioned time buckets and timing wheels instead of full-table scans.

Secondary indexes cover:

- Principal to active sessions
- Device to sessions
- Refresh-token hash to family and generation
- Expiration bucket to session IDs
- Investigation event to affected sessions

Refresh-token hashes use a separate keyed digest so a database leak alone does not enable offline token matching.

## Signing keys

Private signing keys live in hardware-backed or equivalently isolated key infrastructure. Session edges request signing operations or use short-lived regional signing keys protected by the key service.

Public keys are distributed through a cacheable key set. Rotation follows an overlap sequence:

1. Publish the new public key
2. Wait for validator propagation
3. Begin signing with the new key
4. Continue publishing the old key until all tokens it signed expire
5. Retire and destroy old private material according to policy

Emergency key compromise revokes the key ID immediately and may force reauthentication. Validators must not fetch an unknown key synchronously for every attacker-controlled token; they use rate-limited background refresh.

## Browser security

For web applications, the refresh credential should normally live in a `Secure`, `HttpOnly`, appropriately scoped cookie with a deliberate `SameSite` policy. State-changing requests require CSRF protection when cookies are ambient.

Access tokens should not be placed in URLs, logs, local storage by default, or cross-origin referrers. A backend-for-frontend can keep tokens server-side and expose only a hardened session cookie to the browser.

Cookie domain and path scope are kept as narrow as the application permits. Session creation and elevation rotate cookie identifiers to prevent fixation.

## Native-client security

Mobile and desktop clients store refresh tokens in platform-provided secure storage. Proof-of-possession can bind refresh to a device-held key, reducing the usefulness of a copied token.

Device attestation is an input to risk, not absolute proof. Rooted devices, accessibility tools, backups, and platform changes make binary trust decisions brittle.

## Privacy and data minimization

Tokens contain stable opaque identifiers rather than email addresses or profile details. Resource servers fetch user attributes only when needed and authorized.

Session records retain coarse device and location information for security and user control. Exact IP addresses have short retention and restricted access. Audit records never contain raw access or refresh tokens.

Account deletion triggers session revocation first, followed by retention-aware removal or anonymization through the deletion orchestration platform.

## Abuse and overload protection

- Rate limits by IP, principal, device, client, tenant, and token family
- Separate budgets for creation, refresh, introspection, and listing
- Higher scheduling priority for revocation and legitimate refresh than new sessions
- Proof-of-work or challenges only under targeted abuse conditions
- Limits on active sessions and devices with policy-based exceptions
- Backpressure on audit and activity pipelines without blocking critical state changes
- Automated quarantine for refresh families showing reuse or impossible concurrency

Errors avoid revealing whether a principal, device, or token family exists. External messages remain generic while internal reason codes preserve diagnosability.

## Failure scenarios

### Session database unavailable

Signed access-token validation continues locally. Creation and refresh fail closed or route to a healthy authoritative replica. Clients use bounded exponential backoff and never retry refresh concurrently.

### Revocation stream delayed

Metrics expose lag, and validators retain the last complete snapshot. Access-token expiry bounds exposure. Sensitive services can temporarily require introspection.

### Cache restart

The cache loads a signed snapshot with a known revision, then replays later deltas. It does not serve an empty revocation map as if everyone were valid.

### Key service degraded

Validation continues with cached public keys. Regional signers use tightly bounded protected key leases if configured. New issuance is throttled before security controls are relaxed.

### Client refresh retry storm

Edges deduplicate by request proof, apply jittered retry guidance, and prioritize existing valid families. Clients coordinate refresh within a process so many requests do not rotate simultaneously.

### Mass account compromise

Operators can increment a tenant, application, or principal epoch through a guarded emergency workflow. Priority distribution invalidates old access tokens without writing every session individually.

### Configuration error

Policy changes run in simulation against recent traffic, then roll out by tenant and region. A last-known-good version remains available for rollback.

## Observability

Track:

- Session creation, refresh, validation, revocation, and expiration rates
- Latency and error rate by region, application, and operation
- Refresh reuse and concurrent-refresh detection
- Revocation propagation lag and validator revision gaps
- Access-token age at validation and rejection reason
- Active sessions and devices per principal distribution
- Introspection fallback and cache hit rates
- Signing-key age, propagation, and unknown-key requests
- Risk decision outcomes and step-up completion
- Cross-region refresh traffic and home-region availability

Logs use token fingerprints that cannot reconstruct credentials. High-cardinality principal identifiers are sampled or access-controlled.

### SLOs

- 99.999% successful validation for well-formed eligible tokens
- 99.99% successful refresh for valid sessions
- 99.99% of critical revocations visible in every healthy region within 5 seconds
- 99.9% of key rotations propagated before the new key signs tokens
- Zero accepted refresh generations after confirmed family reuse

## Reconciliation

Background jobs compare:

- Session status against active refresh families
- Expiration indexes against primary records
- Revocation-log revisions against regional caches
- Device listings against active session indexes
- Signing-key metadata against issuer key sets
- Identity account state against session epochs

Repairs use normal versioned transitions and emit audit events. They do not silently rewrite security state out of band.

## Security controls

- Mutual authentication between internal services
- Encryption in transit and at rest
- Hardware-backed signing keys and strict key-use policy
- Separation of duties for key, policy, and emergency revocation changes
- Approval and rate controls for tenant-wide actions
- Immutable audit records for administrative operations
- Red-team tests for token confusion, replay, fixation, and algorithm downgrade
- Constant-time comparison for secret-derived values
- Dependency isolation so analytics cannot block revocation

All token parsers use explicit accepted algorithms and claim schemas. A token's own algorithm declaration never determines what the validator permits.

## Design Trade-offs

### Stateful versus stateless sessions

Fully stateful validation enables immediate control but adds a network dependency to every request. Fully stateless tokens maximize availability but are hard to revoke. Short-lived signed access tokens plus stateful refresh and epochs provide a practical middle ground.

### Access-token lifetime

Short lifetime reduces the stale-revocation window but increases refresh volume and client complexity. Select lifetime by application risk rather than using one global value.

### Home-region writes versus active-active refresh

Home-region ownership adds latency for traveling users but preserves a single refresh lineage. Active-active writes reduce latency while making token reuse and conflict semantics dangerously complex.

### Explicit revocation sets versus epochs

Explicit IDs precisely revoke one session but can create large caches. Epochs invalidate broad groups compactly but may sign out unaffected devices. Use both at their appropriate scopes.

### Security telemetry versus privacy

Device and location history helps detect theft but creates sensitive behavioral data. Minimize precision, retention, and access while explaining user-visible session details honestly.

## Evolution path

1. Begin with regional session storage, short-lived signed access tokens, and opaque refresh tokens.
2. Add rotating refresh families, reuse detection, device listing, and single-session revocation.
3. Introduce global revocation distribution, principal epochs, key rotation automation, and step-up authentication.
4. Add risk-aware policy, fenced regional failover, proof-of-possession, and continuous reconciliation.
5. Mature with policy simulation, emergency containment workflows, privacy controls, and formal token-validation testing.

## Final Design Recap

The platform keeps frequent validation local while centralizing the security-sensitive transitions that require coordination. Short-lived signed access tokens carry minimal identity and authentication context. Strongly consistent regional shards own session lifecycle and rotating refresh families, ensuring only one refresh generation succeeds and stolen-token reuse revokes the lineage.

Ordered security logs distribute session IDs and compact epochs to regional validator caches, allowing revocation without a global database lookup per request. Home-region ownership prevents refresh forks, while fenced failover restores availability after regional loss. Device management, step-up proofs, risk policy, isolated signing keys, and privacy-aware audit complete the control plane. The result is a system whose ordinary path is fast and decentralized, but whose security state remains explicit, revocable, and explainable.
