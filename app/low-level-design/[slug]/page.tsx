import type { Metadata } from "next";
import { Children, isValidElement, type ReactNode } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { getAllLldDocs, getLldDoc } from "@/lib/lld-docs";

function headingId(children: ReactNode) {
  return String(children).toLowerCase().replace(/[^a-z0-9\s-]/g, "").trim().replace(/\s+/g, "-");
}

const components: Components = {
  h2: ({ children }) => <h2 id={headingId(children)}>{children}</h2>,
  pre: ({ children }) => {
    const child = Children.only(children);
    return isValidElement(child) ? <pre>{children}</pre> : null;
  },
};

export function generateStaticParams() {
  return getAllLldDocs().map((doc) => ({ slug: doc.slug }));
}

export async function generateMetadata({ params }: PageProps<"/low-level-design/[slug]">): Promise<Metadata> {
  const doc = getLldDoc((await params).slug);
  return doc ? { title: `${doc.title} | Java LLD`, description: doc.summary } : {};
}

export default async function LldDocumentPage({ params }: PageProps<"/low-level-design/[slug]">) {
  const doc = getLldDoc((await params).slug);
  if (!doc) notFound();
  const docs = getAllLldDocs();
  const index = docs.findIndex((item) => item.slug === doc.slug);
  const previous = docs[index - 1];
  const next = docs[index + 1];

  return <main className="lld-document-page">
    <nav className="docs-nav"><Link className="docs-logo" href="/"><span>SDK</span> System Design Knowledge</Link><div><Link href="/low-level-design">Java LLD</Link><Link href="/#archive">System design</Link></div></nav>
    <article className="lld-document">
      <header><div><span>Java LLD #{String(doc.number).padStart(2, "0")}</span><span>{doc.readTime}</span></div><h1>{doc.title}</h1><p>{doc.summary}</p><ul>{doc.concepts.map((concept) => <li key={concept}>{concept}</li>)}</ul></header>
      <div className="lld-document-layout">
        <aside><p>On this page</p>{doc.headings.map((heading) => <a href={`#${heading.id}`} key={heading.id}>{heading.label}</a>)}</aside>
        <div className="lld-markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>{doc.content}</ReactMarkdown></div>
      </div>
      <footer className="lld-document-footer"><span>{previous ? <Link href={`/low-level-design/${previous.slug}`}>Previous: {previous.title}</Link> : null}</span><span>{next ? <Link href={`/low-level-design/${next.slug}`}>Next: {next.title}</Link> : null}</span></footer>
    </article>
  </main>;
}
