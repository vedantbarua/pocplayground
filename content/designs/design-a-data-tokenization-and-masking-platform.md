---
number: 97
title: Design a Data Tokenization and Masking Platform
summary: Protect sensitive fields using vault and vaultless tokens, deterministic matching, dynamic masking, isolated keys, policy-aware detokenization, residency controls, and auditable bulk migration.
category: Security
date: "December 14, 2026"
readTime: 16 min read
scale: 100T protected values · 100M transformations/second · thousands of data domains
---

## Understanding the Problem

### What is a Data Tokenization and Masking Platform?

Organizations copy sensitive data into databases, warehouses, logs, analytics tools, support systems, and test environments. Encrypting storage protects stolen disks, but applications that can decrypt a database often expose the original value to every downstream system.

Tokenization replaces a sensitive value with a surrogate. Masking reveals only the minimum representation a viewer needs. Together they reduce where plaintext exists, limit breach impact, and allow many workflows to operate without possessing the underlying data.

The hard parts are preserving useful joins without creating a universal tracking identifier, enforcing detokenization consistently, rotating keys, honoring regional residency, and migrating existing datasets without breaking applications.

### Core Functional Requirements

- Tokenize and detokenize supported sensitive field types
- Generate random, deterministic, and format-preserving tokens
- Apply static and dynamic masking policies
- Scope tokens by tenant, data domain, purpose, and environment
- Support synchronous APIs, streaming connectors, and bulk jobs
- Rotate encryption and derivation keys without data loss
- Enforce identity-, purpose-, and context-aware reveal policies
- Preserve referential joins where explicitly allowed
- Detect and prevent plaintext leakage into logs and analytics
- Track lineage, policy version, and transformation provenance
- Support deletion, retention, export, and legal-hold workflows
- Produce tamper-evident audit evidence for sensitive access

### Core Non-Functional Requirements

- At least 99.999% availability for transaction-path tokenization
- Regional API latency below 20 milliseconds at p99
- 100 million transformations per second globally
- No plaintext or raw keys in logs, metrics, or traces
- Regional isolation for regulated data
- Bounded exposure if one tenant, region, or token domain is compromised
- Deterministic recovery and rollback for bulk migrations


### Below the Line (Out of Scope)

This design focuses on the core requirements above. Adjacent product features are included only when they materially affect architecture, scale, reliability, privacy, or safety.

## The Set Up

### Planning the Approach

Start with the smallest end-to-end version of the data tokenization and masking platform. Define the core state and interface, make one request path correct and durable, then use the deep dives to remove bottlenecks, contain failures, and extend the design across regions.

## Terminology and scope

- **Tokenization:** replace a value with a surrogate that has no useful meaning outside an authorized system
- **Masking:** transform presentation, such as showing only the last four digits
- **Encryption:** reversible transformation under a key
- **Redaction:** remove or irreversibly replace data
- **Pseudonymization:** replace identity attributes while retaining controlled linkability

Tokenization is not anonymization when an authorized path can recover the original value or link records. Access control, retention, and privacy obligations still apply.

## Transformation modes

### Random vault token

Generate a cryptographically random token and store the mapping in a protected vault:

```text
tok_live_7NRQ4M8K... -> encrypted original value
```

This provides strong opacity and flexible revocation. It requires a highly available mapping store for detokenization.

### Deterministic token

The same normalized input in the same token domain produces the same token. This enables equality search and joins but leaks equality and frequency. A deterministic token must be scoped narrowly so it does not become a cross-product correlation key.

### Vaultless token

A reversible cryptographic construction produces a token without storing a per-value mapping. It reduces vault storage but makes key governance critical: anyone with the correct key and context may reverse every value in that domain.

### Format-preserving token

The output resembles the original field's alphabet and length, useful for legacy schemas. Format preservation does not imply semantic validity and reduces the available output space. It should be used only when schema migration is impractical.

### Irreversible transformation

Some workflows need only grouping or statistical analysis. A salted, keyed digest or purpose-built pseudonym can provide stable matching without a detokenization path. It remains sensitive when inputs come from a small enumerable domain.

## Back-of-the-Envelope Estimation

Assume:

- 100 trillion protected values
- 100 million online transformations per second
- 10 billion new vault mappings per day
- 1 million bulk-job tasks per day
- Thousands of independent token domains
- 1 KB average vault record including indexes and metadata
- 100 regions and regulated processing zones

Vault storage can reach tens of petabytes before replication. Online traffic is read-heavy for detokenization and bursty during imports. Data must be partitioned by residency and token domain, with hot mappings cached only under strict plaintext controls.

## High-Level Design

```mermaid
flowchart LR
    C[Applications and data pipelines] --> G[Regional protection gateway]
    G --> P[Policy decision service]
    G --> T[Transformation workers]
    T --> V[Token vault shards]
    T --> K[Key management and cryptographic service]
    G --> A[Audit pipeline]
    B[Bulk migration orchestrator] --> G
    D[Data discovery and DLP] --> B
    M[Metadata and lineage catalog] --> P
```

The gateway authenticates callers, validates schemas, and obtains a policy decision. Cryptographic workers run in isolated pools. Vault shards store mappings only for vault-backed modes. Key services perform or authorize cryptographic operations without exporting long-lived root keys.


## Potential Deep Dives

With the core design established, the remaining sections test the decisions that usually matter most in a system-design interview: data distribution, consistency, scaling limits, failure recovery, security, and operational trade-offs.

## Defining the Core Entities

### Token domain

```text
TokenDomain {
  domain_id
  tenant_id
  data_class
  purpose
  environment
  residency_region
  token_mode
  normalization_version
  key_version
  output_format
  policy_id
}
```

A token domain defines linkability. Two applications receive the same deterministic token only if policy intentionally places them in the same domain.

### Vault record

```text
VaultRecord {
  token
  domain_id
  encrypted_value
  wrapped_data_key
  canonical_fingerprint
  created_at
  expires_at
  status
  key_version
  metadata
}
```

The canonical fingerprint supports idempotent deterministic lookup without storing plaintext. It is a keyed digest scoped to the domain.

### Transformation policy

```text
ProtectionPolicy {
  policy_id
  version
  data_class
  caller_rules
  allowed_operations
  reveal_fields
  masking_template
  purpose_constraints
  location_constraints
  retention
}
```

Policies are immutable by version and activated through staged rollout.

## Online tokenization flow

```mermaid
sequenceDiagram
    participant C as Application
    participant G as Protection gateway
    participant P as Policy service
    participant K as Crypto service
    participant V as Token vault
    C->>G: Tokenize value, domain, purpose, idempotency key
    G->>P: Authorize caller and context
    P-->>G: Mode, fields, key policy, obligations
    G->>K: Normalize, fingerprint, and encrypt
    K->>V: Conditional mapping create or lookup
    V-->>K: Token and record revision
    K-->>G: Token and safe metadata
    G-->>C: Token
```

The request declares data class and token domain; the gateway does not guess from the value. Idempotency keys prevent retries from creating different random tokens for one logical write when stability is required.

### Validation

The gateway enforces maximum value size, encoding, schema, allowed character set, and domain-specific syntax. Malformed values fail before cryptographic processing.

Validation is not used to collect additional plaintext. Only stable error codes and safe length metadata appear in telemetry.

## Normalization

Deterministic tokenization requires canonical input. Email case, phone formatting, Unicode normalization, country prefixes, and whitespace can change equality.

Normalization is versioned and domain-specific:

```text
canonical = normalize(value, normalization_version)
token = transform(domain_id, key_version, canonical)
```

A normalization change creates a new token version or runs an explicit migration. Silently changing normalization would split joins and make identical inputs produce unexpected tokens.

The original value may be preserved encrypted even when canonical form is used for matching, allowing authorized display without destroying user-supplied formatting.

## Vault architecture

Vault records are sharded by a keyed hash of `(domain_id, token)` and replicated across failure domains inside the permitted region. A secondary keyed fingerprint index supports deterministic lookup.

Each mapping creation is a conditional transaction:

1. Compute domain-scoped fingerprint
2. Check whether a live mapping exists
3. If required, generate an unpredictable token
4. Encrypt the original with a fresh data-encryption key
5. Wrap the data key under the domain key
6. Commit token and fingerprint indexes atomically

The vault never stores plaintext. Decryption occurs in isolated memory and the buffer is cleared after the response is formed.

### Token uniqueness

Random tokens use sufficient entropy and a unique constraint. On the negligible event of collision, generation retries. Type and environment prefixes are outside the entropy budget and validated independently.

## Detokenization flow

Detokenization is more sensitive than tokenization because it expands plaintext exposure.

```mermaid
sequenceDiagram
    participant C as Authorized consumer
    participant G as Protection gateway
    participant P as Policy service
    participant V as Vault
    participant K as Crypto service
    participant A as Audit log
    C->>G: Reveal token with purpose and context
    G->>P: Evaluate identity, resource, purpose, risk
    P-->>G: Allow fields, mask, obligations, TTL
    G->>V: Read encrypted mapping
    V-->>K: Ciphertext and wrapped key
    K-->>G: Plaintext in protected buffer
    G->>A: Emit security audit event
    G-->>C: Plaintext or masked result
```

Bulk detokenization requires a separate permission, bounded row count, approved destination, and export workflow. A principal allowed to reveal one customer value is not automatically allowed to reveal a million.

### Purpose binding

Callers supply a registered purpose such as payment processing, customer support, fraud investigation, or subject export. Policy verifies that the workload identity is authorized for that purpose and records it in the audit event.

Free-form purpose strings do not grant access.

## Dynamic masking

Many consumers require only a partial representation:

```text
email:        v•••••@example.com
phone:        ••• ••• 0184
payment card: •••• •••• •••• 4242
government ID: ***-**-6789
```

The policy engine chooses a masking template from data class, viewer role, relationship, purpose, and jurisdiction. Masking happens inside the trusted gateway so the downstream system never receives full plaintext.

Mask templates avoid leaking length or structure when that itself is sensitive. Localization affects display but not token identity.

### Static masking

Nonproduction datasets can be transformed irreversibly before export. Static masking preserves useful statistical or referential properties only where approved. Synthetic replacements are preferred over reversible production tokens in development environments.

## Deterministic joins

Analytics systems often need to join records without seeing identity. A domain-scoped deterministic pseudonym enables equality joins.

The platform minimizes correlation risk by using separate domains for separate purposes. When two domains need a controlled join, an authorized translation service converts tokens inside a trusted boundary and writes a new purpose-scoped token.

It never gives the warehouse universal keys that correlate every business context.

### Frequency leakage

Deterministic tokens reveal repeated values. Small domains such as country code, diagnosis code, or boolean status are easy to infer from frequency. Those fields should use encryption, aggregation, bucketization, or no deterministic token at all.

## Vaultless cryptography

Vaultless mode removes per-token storage and supports high-throughput offline transformations. It uses a reviewed deterministic or format-preserving construction under a domain-derived key and authenticated context.

Context includes domain, tenant, environment, data class, and format version. A token copied to another domain does not decrypt successfully.

Vaultless mode is unsuitable when individual token deletion, per-record revocation, or mapping audit is required. Crypto-erasing a domain key affects every value under it.

## Key hierarchy

```mermaid
flowchart TD
    R[Hardware-protected root key] --> T[Tenant wrapping key]
    T --> D[Domain key]
    D --> E1[Data-encryption key]
    D --> E2[Fingerprint derivation key]
    D --> E3[Vaultless transformation key]
```

Keys for encryption, deterministic fingerprints, and token transformation are distinct. Domain separation prevents one primitive's output from being reused in another role.

Long-lived root and tenant keys remain in hardware-backed infrastructure. Workers receive bounded cryptographic capabilities or short-lived wrapped material, never unrestricted root keys.

## Key rotation

Rotation has two forms:

- **Rewrap:** keep ciphertext, unwrap each data key with the old wrapping key, and wrap it with the new one
- **Re-encrypt:** decrypt and encrypt the value under new data or transformation keys

Rewrap is cheaper and preserves tokens. Re-encryption may change deterministic or vaultless tokens, so it requires dual-read, dual-token migration.

Records carry key versions. Readers support current and approved historical versions; writers use only the active version.

### Rotation workflow

1. Create and publish a new key version
2. Canary new writes in one domain shard
3. Validate decrypt and rollback paths
4. Switch all new writes
5. Rewrap or migrate existing records in checkpoints
6. Verify coverage independently
7. Disable old encrypt permission
8. Retire old decrypt permission after retention and rollback windows

Key destruction is irreversible and uses multi-party approval.

## Regional residency

Token domains are pinned to permitted processing regions. Plaintext and unwrapped keys do not cross the residency boundary.

Global applications call the appropriate regional gateway based on domain metadata. They can carry tokens elsewhere only if policy permits, because tokens themselves may remain regulated pseudonymous data.

For global matching, the design prefers federated queries or approved regional pseudonyms rather than centralizing plaintext.

### Regional failure

Each region replicates vault state across local failure domains. Cross-region disaster recovery uses encrypted backups and keys controlled by the same residency policy.

If the permitted region is unavailable, detokenization fails closed. Applications can continue using tokens for workflows that do not require reveal. The system never routes plaintext to an unapproved region for availability.

## Caching

Tokenization results may be cached by token and keyed fingerprint in encrypted process memory. Plaintext detokenization caches are disabled by default.

When explicitly allowed, a reveal cache has:

- Very short TTL
- Strict domain and caller binding
- Bounded entry count
- Memory encryption or isolated process boundary
- Revocation invalidation
- No disk persistence

Cache hit metrics never include token or fingerprint labels.

## Bulk migration

Legacy data conversion is a durable workflow:

```mermaid
flowchart LR
    S[Source snapshot] --> D[Discover and classify fields]
    D --> P[Plan and policy approval]
    P --> T[Tokenize partition]
    T --> V[Verify counts and samples]
    V --> W[Dual-write or cutover]
    W --> C[Plaintext cleanup]
    C --> R[Completion receipt]
```

Every partition has a stable input snapshot, idempotency namespace, checkpoint, expected count, and hash-based verification. Failed partitions resume without generating inconsistent tokens.

### Dual-write transition

During migration, applications may write plaintext and token columns together briefly. A change-data-capture repair stream catches missed updates. Reads compare both representations in shadow mode before switching to tokens.

After cutover, plaintext columns, indexes, logs, caches, replicas, and backups follow a tracked deletion plan. Dropping only the primary column is not completion.

## Streaming and logs

Connectors tokenize sensitive fields before events enter general-purpose streams. Schemas declare field classifications and transformation requirements.

Unknown fields fail closed or enter a restricted quarantine topic. They are not passed through because a producer changed its schema unexpectedly.

Logging libraries recognize token types and redact plaintext-like fields. Detection is a backstop; the primary control is preventing plaintext from reaching application logs.

## Deletion and retention

Vault records inherit retention from the source record and token domain. Deleting a vault mapping makes a random token permanently non-recoverable after backup expiry.

Deterministic and vaultless schemes complicate individual deletion because the same input can reproduce the same output. If deletion requires non-reconstructability per subject, use vault-backed random tokens or subject-specific keying.

Legal holds apply to encrypted mappings and audit evidence independently. Audit records avoid plaintext so proof can outlive the underlying value when policy permits.

## Abuse controls

- Per-caller and per-domain transformation rate limits
- Separate limits for tokenize, reveal, translate, and bulk export
- Maximum reveal batch size and destination allowlists
- Just-in-time approval for unusually broad access
- Anomaly detection for sequential token probing
- Step-up authentication for human reveal tools
- Immediate session and capability revocation
- Automatic quarantine when data-class declarations conflict with observed shape

Error messages do not reveal whether a token exists in another tenant or domain.

## Failure scenarios

### Vault shard unavailable

Requests route to a healthy replica. If quorum is lost, new random mappings and reveals fail closed. Previously issued tokens remain usable in systems that do not need plaintext.

### Policy service unavailable

Gateways use a short-lived signed policy snapshot. Once it expires, reveal fails closed. Tokenization may continue only for explicitly preauthorized domains.

### Key service unavailable

Workers use tightly bounded key leases if policy permits. They never fall back to local unprotected keys. Reveal stops when the lease expires.

### Retry after mapping commit

The idempotency key or deterministic fingerprint returns the committed token instead of creating another mapping.

### Bulk job partially completes

Partition checkpoints and deterministic idempotency allow safe resume. The cutover waits for independent coverage verification.

### Token copied across tenants

Domain and tenant context is authenticated during lookup or cryptographic verification. Cross-domain use returns a generic invalid-token result.

### Key compromise

The affected domain is fenced, reveal is disabled, a new key version is created, and mappings are rewrapped or re-encrypted. Domain scoping limits blast radius.

### Corrupt vault record

Authenticated encryption detects modification. The record is quarantined, replicas are compared, and no partial plaintext is returned.

## Observability

Track:

- Transformations by mode, domain class, region, and outcome
- Tokenize and reveal latency
- Policy denials by stable reason code
- Vault capacity, shard skew, and replication lag
- Key-version adoption and rotation progress
- Bulk migration coverage and verification failures
- Reveal volume, batch size, and anomalous access patterns
- Unknown token and cross-domain rejection rates
- Plaintext leakage detections
- Expired mappings and deletion completion

Telemetry uses domain IDs and classifications, never plaintext, full tokens, ciphertext, or reversible fingerprints.

### SLOs

- 99.999% availability for healthy online tokenization domains
- 99.99% successful authorized reveal requests
- 99.9% of regional transformations complete within 20 milliseconds
- 100% of reveals produce an audit event before response completion
- Zero plaintext values in standard logs and traces
- 99.99% of key rotations complete within the declared maintenance window

## Reconciliation

Continuous jobs compare:

- Vault primary records with token and fingerprint indexes
- Active key versions with record metadata
- Token-domain catalog with deployed gateway policy
- Bulk migration manifests with destination coverage
- Deletion workflows with remaining mappings and backups
- Stream schemas with required protection transformations

Repairs use normal versioned operations and produce audit evidence. Reconciliation never exports plaintext for convenience.

## Design Trade-offs

### Vault versus vaultless

A vault supports individual deletion, random tokens, and detailed access control but adds storage and lookup dependency. Vaultless designs scale easily but concentrate risk in keys and make per-record revocation difficult.

### Random versus deterministic tokens

Random tokens minimize linkability but require a mapping for equality. Deterministic tokens enable joins while leaking equality and frequency. Scope deterministic domains as narrowly as possible.

### Format preservation versus security margin

Legacy-compatible tokens reduce migration cost but restrict the output space and preserve structural leakage. Prefer schema changes and full-entropy tokens for new systems.

### Central policy versus local latency

Evaluating policy centrally for every request creates a dependency. Signed short-lived policy snapshots keep regional decisions fast while bounding stale authorization.

### Availability versus residency

Routing reveal to any region improves uptime but may violate residency. Plaintext processing stays inside approved boundaries even during outages.

### Reversible masking versus data minimization

Reversible tokens retain future utility but also retain breach and governance risk. Use irreversible redaction or synthetic data when recovery is not a real requirement.

## Evolution path

1. Start with a regional random-token vault, envelope encryption, and strict reveal authorization.
2. Add deterministic domain-scoped tokens, dynamic masking, audit evidence, and SDK integrations.
3. Introduce bulk migration workflows, streaming connectors, key rotation automation, and regional residency cells.
4. Add vaultless and format-preserving modes only for justified legacy workloads, plus token translation controls.
5. Mature with continuous data discovery, policy simulation, automated leakage response, deletion verification, and cryptographic agility.

## Final Design Recap

The platform treats tokenization as a security boundary, not a string-replacement utility. Regional gateways authenticate workloads, validate declared data classes, and evaluate versioned purpose-aware policy. Isolated transformation workers use domain-separated keys to create random vault tokens, deterministic pseudonyms, or approved vaultless forms. Vault shards store only encrypted mappings, while dynamic masking returns the minimum representation required by each caller.

Token domains deliberately bound linkability across tenants, environments, and purposes. Keys remain isolated behind managed cryptographic services, rotation is versioned, and plaintext stays within its residency region. Idempotent bulk workflows migrate existing data and verify cleanup across replicas, logs, caches, and backups. Every reveal is narrowly authorized and audited before response. The result reduces the number of systems that ever handle sensitive values while preserving controlled joins and recovery only where the business actually requires them.
