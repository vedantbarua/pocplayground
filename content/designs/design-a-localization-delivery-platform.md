---
number: 113
title: Design a Localization Delivery Platform
summary: Publish versioned translations across web and mobile clients with typed message contracts, locale fallback, and safe rollbacks.
category: Developer infrastructure
date: "January 2, 2027"
readTime: 14 min read
scale: 120 locales · 100M daily clients
---

## Understanding the Problem

A product team changes the text of a checkout message. Translators need to review the new wording, mobile clients on older releases still use the previous message contract, and a browser may load another part of checkout after the translation release changes. The platform must deliver compatible, coherent messages even when translation and application releases move independently.

Distinguish the authoring state from what customers see. Drafts change frequently. Published translations belong to an immutable release containing the message contracts, bundle references, and fallback rules used to render a session. A runtime client can continue loading that release while a newer one is rolling out.

### Core Functional Requirements

- Import source messages with stable keys, translator context, and typed placeholders.
- Track translation review separately for each locale and source revision.
- Validate messages and compile bundles for supported client contracts.
- Deliver bundles by locale and application module with explicit fallback.
- Roll out compatible releases gradually and roll back without rebuilding bundles.

### Core Non-Functional Requirements

- Keep bundle delivery available during an authoring outage.
- Keep the median bundle small enough for startup on a mobile connection.
- Prevent a release from mixing incompatible message contracts.
- Make publishing repeatable and preserve enough history to investigate regressions.
- Limit the number of languages and modules fetched on the initial render.

### Below the Line (Out of Scope)

The design covers product UI messages. Document translation, translated search indexes, and translation model training have different workflows and are separate projects.

## The Set Up

### Planning the Approach

Start with one repository, a source message importer, a review queue, and a compiler that writes immutable bundles to object storage. Use an application release manifest as the runtime entry point. The application declares which message contracts it can render. A small mutable pointer selects a published localization release for each supported application cohort.

Keep source text and source contract separate. Editing punctuation may require a translation review while leaving the expected arguments unchanged. Renaming an argument or changing its type can break an older client. A contract version identifies changes that affect rendering. A source revision identifies changes translators need to review.

## Back-of-the-Envelope Estimation

Assume 100 million daily clients fetch a manifest twice per day. This is about 2,315 requests per second on average or 23,000 at a tenfold peak. If a quarter of clients fetch four new bundles per day at 30 KB compressed per bundle, bundle payloads total about 3 TB per day. A CDN carries most repeated fetches because the published bundle URLs are immutable.

For 120 locales and 50 modules, a fully populated release references 6,000 bundles. At the same average size, that is about 180 MB of payload per release. Content-addressed storage reuses unchanged bundles, so an update to one locale and module does not require copying other release artifacts. Keep enough old releases to support deployed app versions and active pinned sessions.

## High-Level Design

```mermaid
flowchart LR
    A[Application repositories] --> I[Source importer]
    I --> S[Message and review store]
    T[Translators and reviewers] --> S
    S --> C[Bundle compiler]
    C --> O[Versioned artifact storage]
    C --> M[Release manifests]
    M --> P[Rollout pointer service]
    O --> D[CDN]
    P --> U[Application clients]
    D --> U
```

The importer creates a new source revision for each changed message. Reviewers approve translations against specific revisions. The compiler reads a consistent snapshot and validates it against the target client contract. Publication verifies artifact availability, then promotes a manifest pointer. Clients fetch payloads directly from the CDN and keep a previously validated release for temporary offline use.

## API and Data Model

| Record | Important fields |
| --- | --- |
| Message | Application, module, stable key, source revision, argument contract, context |
| Translation | Message key, locale, source revision, text, approval state |
| Bundle | Locale, module, contract version, immutable object ID |
| Release | Target contract, locale policy, bundle references, creation time |
| Rollout pointer | Application cohort, selected release, generation |

`GET /v1/localization/manifests` accepts an application version and a locale preference. It returns a compatible release identifier, bundle references, and a defined fallback chain. A subsequent module load uses that same release. This prevents a long-running session from combining a fresh settings bundle with an older shared message bundle whose arguments differ.

## Potential Deep Dives

Walk a message with quantity and product-name placeholders from source import through review and rollout. Then change the quantity argument's type while old mobile builds remain active. Finally, interrupt publishing after artifacts have been written and explain what readers can observe.

## Message Validation and Compatibility

Validate syntax by parsing patterns at publish time. A localized pattern may move a placeholder to another part of the sentence. Validate that referenced arguments exist, their formatters accept the declared types, and required selection branches are present. Avoid building messages by concatenating separately translated fragments because grammar may require a different order or inflection.

For example, an older application passes an integer named `count`. A new application passes a formatted string named `quantity_label`. Maintain both contracts during the compatibility window. A new translation release can target the newer contract while older clients still receive the bundle that accepts `count`. Add render tests for representative values, including zero, one, and a larger quantity, to detect missing branches and unexpected formatting.

Review status is revision-specific. When the source meaning changes during review, approval for the earlier revision stays in its history but does not approve the newer text. A publisher can block releases missing reviewed translations for required messages, and allow fallback for lower-priority strings under an explicit product policy.

## Locale Fallback and Delivery

Prefer the user's selected locale when available. Resolve fallback with a published chain per application. For example, a product can choose to try Canadian French, general French, then its default language. Script-sensitive locales need a policy that preserves meaning and readability. Removing the last component of a locale identifier is insufficient as a universal rule.

Resolve absence per key while keeping fallback bundles within the pinned release. Track where fallback occurred so missing translations remain measurable. Avoid downloading every possible fallback bundle during startup. The compiler can embed resolved fallback strings in critical bundles, trading some duplicated bytes for fewer initial requests. Less frequently used modules can fetch fallback data when needed.

## Reliability and Failure Recovery

Make compilation repeatable for a fixed snapshot and compiler version. Write all bundles first, then create an immutable manifest. Promote it with a conditional update against the expected pointer generation. If another publish wins concurrently, re-evaluate the promotion rather than overwriting its decision. A crash before promotion can leave unused objects, which can later be collected after a retention period.

Roll back by updating the pointer to a previously verified compatible release. Clients pinned to an older release can finish their session or refresh at a documented boundary. Keep artifacts for active app versions, and cap cache lifetime for mutable pointers independently from immutable bundles. A client unable to fetch a manifest can keep rendering from its last compatible release.

Monitor missing keys, fallback frequency, render failures, artifact fetch latency, and active releases by client version. Test approval against a superseded revision, missing bundles, two publishers racing, and a retry during promotion. A compatibility test should launch a client on the previous contract while a new release is rolling out.

## Design Trade-offs

| Choice | Benefit | Cost |
| --- | --- | --- |
| Immutable release snapshots | Consistent reads and quick rollback | Requires artifact retention and cleanup |
| Bundles split by module | Smaller initial payload | More fetches as users navigate |
| Strict review gates | Protects critical messages | Can delay release for incomplete locales |
| Precomputed fallback | Reduces runtime fetches | Duplicates text across bundles |

In an interview, trace a placeholder change from review to rollout while two application versions are active. Identify where format compatibility is checked, how each client chooses its bundle, and which pointer update restores the previous release.
