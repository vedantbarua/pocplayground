import type { Metadata } from "next";
import Link from "next/link";
import { getAllLldDocs } from "@/lib/lld-docs";

export const metadata: Metadata = {
  title: "Low-Level Design in Java | System Design Knowledge",
  description: "A practical guide to object modeling, SOLID principles, design patterns, concurrency, and testable Java low-level design.",
};

const foundations = [
  ["Object modeling", "Turn requirements into entities, value objects, services, and explicit relationships."],
  ["Invariants first", "Keep invalid state unrepresentable and enforce business rules at the correct boundary."],
  ["SOLID with judgment", "Use the principles to manage change, not as a reason to create unnecessary interfaces."],
  ["Clear contracts", "Define inputs, outputs, errors, ownership, and lifecycle before filling in implementation details."],
  ["Concurrency", "Identify shared mutable state, atomic operations, lock scope, and idempotency before choosing primitives."],
  ["Testability", "Separate policy from infrastructure so behavior can be verified without databases, clocks, or networks."],
] as const;

const javaEssentials = [
  {
    number: "01",
    title: "Types and object modeling",
    description: "Use classes for identity and lifecycle, records for immutable values, enums for closed state sets, and sealed types for controlled hierarchies.",
    topics: ["Classes and records", "Enums and sealed types", "Equality and hashing", "Composition over inheritance"],
  },
  {
    number: "02",
    title: "Collections and generics",
    description: "Choose a collection from its access pattern and complexity, then use generics to preserve type safety without leaking implementation details.",
    topics: ["List, Set, Map, Queue", "Big-O operations", "Generic bounds", "Immutable views"],
  },
  {
    number: "03",
    title: "Contracts and errors",
    description: "Make valid inputs, results, absence, and failure behavior visible through method signatures instead of comments and magic values.",
    topics: ["Interfaces", "Optional", "Checked vs unchecked", "Domain exceptions"],
  },
  {
    number: "04",
    title: "Immutability and state",
    description: "Separate stable values from mutable entities, protect invariants at mutation boundaries, and never expose internal mutable collections.",
    topics: ["Final fields", "Defensive copies", "Value objects", "State transitions"],
  },
  {
    number: "05",
    title: "Concurrency essentials",
    description: "Identify the invariant first, then choose the smallest synchronization boundary that makes the complete operation atomic.",
    topics: ["synchronized and locks", "Atomic types", "ConcurrentHashMap", "Executors and futures"],
  },
  {
    number: "06",
    title: "Time, resources, and I/O",
    description: "Treat clocks, files, network clients, and executors as explicit dependencies with ownership, timeout, and cleanup rules.",
    topics: ["Clock and Duration", "AutoCloseable", "Try-with-resources", "Timeouts"],
  },
  {
    number: "07",
    title: "JVM and memory model",
    description: "Understand stack and heap allocation, garbage collection, safe publication, visibility, and why data races remain incorrect even when they seem to work.",
    topics: ["Heap and stack", "Java Memory Model", "volatile", "Happens-before"],
  },
  {
    number: "08",
    title: "Testing design",
    description: "Keep policy independent from infrastructure so unit, concurrency, integration, and property tests can verify behavior deterministically.",
    topics: ["JUnit 5", "Test doubles", "Fake clocks", "Concurrent tests"],
  },
] as const;

export default function LowLevelDesignPage() {
  const designs = getAllLldDocs();
  return (
    <main className="lld-page">
      <nav className="docs-nav" aria-label="Primary navigation">
        <Link className="docs-logo" href="/"><span>SDK</span> System Design Knowledge</Link>
        <div><Link href="/#archive">System design</Link><Link href="/about">About</Link></div>
      </nav>

      <header className="lld-hero">
        <div><p className="docs-eyebrow">Java engineering guide</p><h1>Low-level design<br />that survives <em>change.</em></h1></div>
        <div><p>Learn how to translate ambiguous requirements into maintainable Java objects, contracts, state transitions, and tests.</p><nav aria-label="Page sections"><a href="#java-essentials">Java essentials</a><a href="#designs">Designs</a><a href="#process">Process</a><a href="#foundations">Foundations</a></nav></div>
      </header>

      <section className="lld-essentials" id="java-essentials">
        <header><div><p className="docs-eyebrow">Start here</p><h2>Java essentials for low-level design.</h2></div><p>The language and runtime concepts you need before working through the complete designs.</p></header>
        <div>{javaEssentials.map((essential) => <article key={essential.number}><span>{essential.number}</span><h3>{essential.title}</h3><p>{essential.description}</p><ul>{essential.topics.map((topic) => <li key={topic}>{topic}</li>)}</ul></article>)}</div>
      </section>

      <section className="lld-library" id="designs">
        <header><div><p className="docs-eyebrow">Five intensive designs</p><h2>Implement the hard parts.</h2></div><p>Complete Java implementations with concurrency, complexity, failure handling, and tests.</p></header>
        <div>{designs.map((design) => <Link href={`/low-level-design/${design.slug}`} key={design.slug}><div><span>#{String(design.number).padStart(2, "0")}</span></div><h3>{design.title}</h3><p>{design.summary}</p><ul>{design.concepts.slice(0, 4).map((concept) => <li key={concept}>{concept}</li>)}</ul><footer>{design.readTime}<strong>Read design</strong></footer></Link>)}</div>
      </section>

      <section className="lld-process" id="process">
        <header><p className="docs-eyebrow">A repeatable approach</p><h2>Design before classes.</h2></header>
        <ol>
          <li><span>01</span><div><strong>Clarify behavior</strong><p>List use cases, actors, constraints, failure cases, and what is explicitly outside scope.</p></div></li>
          <li><span>02</span><div><strong>Find the model</strong><p>Extract nouns, actions, lifecycle states, ownership, and the invariants that must always hold.</p></div></li>
          <li><span>03</span><div><strong>Define contracts</strong><p>Write public methods and result types before private fields. Make failure modes visible.</p></div></li>
          <li><span>04</span><div><strong>Assign responsibility</strong><p>Put behavior beside the data it protects. Use services for coordination across model boundaries.</p></div></li>
          <li><span>05</span><div><strong>Stress the design</strong><p>Walk through concurrency, extension points, invalid input, partial failure, and representative tests.</p></div></li>
        </ol>
      </section>

      <section className="lld-foundations" id="foundations">
        <header><div><p className="docs-eyebrow">Core foundations</p><h2>What strong Java designs make explicit.</h2></div><p>Good LLD is mostly about boundaries, ownership, and change.</p></header>
        <div>{foundations.map(([title, description]) => <article key={title}><h3>{title}</h3><p>{description}</p></article>)}</div>
      </section>

      <section className="lld-checklist">
        <div><p className="docs-eyebrow">Interview checklist</p><h2>Before you call the design complete.</h2></div>
        <ul><li>Can every class explain its responsibility in one sentence?</li><li>Are state transitions and invalid operations explicit?</li><li>Can likely changes be made without editing unrelated classes?</li><li>Are dependencies passed in rather than created deep inside the model?</li><li>Is shared mutable state protected by a documented concurrency strategy?</li><li>Can core behavior be tested without real infrastructure?</li></ul>
      </section>

      <footer className="docs-footer"><Link className="docs-logo" href="/"><span>SDK</span> System Design Knowledge</Link><p>Low-level design in Java</p><Link href="/#archive">System designs</Link></footer>
    </main>
  );
}
