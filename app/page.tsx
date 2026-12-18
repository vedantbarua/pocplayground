import Link from "next/link";
import { getAllDocs } from "@/lib/design-docs";
import CatalogExplorer, { type CatalogDoc } from "./catalog-explorer";

export default function Home() {
  const docs = getAllDocs();
  const catalogDocs: CatalogDoc[] = docs.map(({ slug, number, title, summary, category, date, readTime, scale }) => ({
    slug, number, title, summary, category, date, readTime, scale,
  }));

  return (
    <main className="docs-site">
      <nav className="docs-nav" aria-label="Primary navigation">
        <Link className="docs-logo" href="/"><span>SDK</span> System Design Knowledge</Link>
        <div><a href="#archive">System design</a><Link href="/low-level-design">Java LLD</Link><Link href="/about">About</Link></div>
      </nav>

      <CatalogExplorer docs={catalogDocs} />

      <section className="newsletter-note"><p className="docs-eyebrow">The premise</p><h2>Learn one architecture<br />at a time.</h2><p>New design documents are published daily. No filler-just constraints, decisions, diagrams, and honest trade-offs.</p></section>
      <footer className="docs-footer"><Link className="docs-logo" href="/"><span>SDK</span> System Design Knowledge</Link><p>© 2026 · A system design learning project</p><Link href="/about">About</Link></footer>
    </main>
  );
}
