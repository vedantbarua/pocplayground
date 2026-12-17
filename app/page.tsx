import Link from "next/link";
import { getAllDocs } from "@/lib/design-docs";
import CatalogExplorer, { type CatalogDoc } from "./catalog-explorer";

export default function Home() {
  const docs = getAllDocs();
  const [latest] = docs;
  const catalogDocs: CatalogDoc[] = docs.map(({ slug, number, title, summary, category, date, readTime, scale }) => ({
    slug, number, title, summary, category, date, readTime, scale,
  }));

  return (
    <main className="docs-site">
      <nav className="docs-nav" aria-label="Primary navigation">
        <Link className="docs-logo" href="/"><span>SD</span> System Design Daily</Link>
        <div><a href="#archive">Archive</a><Link href="/about">About</Link></div>
      </nav>

      <header className="docs-hero">
        <p className="docs-eyebrow">One system. Every day.</p>
        <h1>Practical system<br />design, <em>documented.</em></h1>
        <p>Clear breakdowns of real-world systems-the requirements, architecture, data model, bottlenecks, and trade-offs that matter.</p>
      </header>

      <section className="latest-doc" aria-labelledby="latest-heading">
        <div className="latest-meta"><span>Latest · #{String(latest.number).padStart(3, "0")}</span><time>{latest.date}</time></div>
        <Link href={`/designs/${latest.slug}`}>
          <div><p>{latest.category}</p><h2 id="latest-heading">{latest.title}</h2><p>{latest.summary}</p></div>
          <div className="architecture-preview" aria-hidden="true"><span>Client</span><i>→</i><span>API</span><i>→</i><span>Cache</span><i>→</i><span>Store</span></div>
          <footer><span>{latest.readTime}</span><strong>Read document <i aria-hidden="true">↗</i></strong></footer>
        </Link>
      </section>

      <CatalogExplorer docs={catalogDocs} />

      <section className="newsletter-note"><p className="docs-eyebrow">The premise</p><h2>Learn one architecture<br />at a time.</h2><p>New design documents are published daily. No filler-just constraints, decisions, diagrams, and honest trade-offs.</p></section>
      <footer className="docs-footer"><Link className="docs-logo" href="/"><span>SD</span> System Design Daily</Link><p>© 2026 · A daily learning project</p><Link href="/about">About</Link></footer>
    </main>
  );
}
