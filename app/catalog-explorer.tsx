"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";

export type CatalogDoc = { slug: string; number: number; title: string; summary: string; category: string; date: string; readTime: string; scale: string };

const groupOrder = ["Distributed systems", "Infrastructure", "Data and search", "Security and reliability", "Real-time and media", "Machine learning", "Product and business"] as const;
type GroupName = (typeof groupOrder)[number];

const groupDetails: Record<GroupName, { description: string; concepts: string[] }> = {
  "Distributed systems": { description: "Consensus, storage, databases, and coordination", concepts: ["Consistency", "Sharding", "Replication"] },
  Infrastructure: { description: "Cloud, networking, platforms, and edge systems", concepts: ["Networking", "Compute", "Delivery"] },
  "Data and search": { description: "Pipelines, analytics, indexes, and observability", concepts: ["Indexing", "Streaming", "Analytics"] },
  "Security and reliability": { description: "Identity, privacy, resilience, and recovery", concepts: ["Security", "Resilience", "Recovery"] },
  "Real-time and media": { description: "Messaging, collaboration, streaming, and events", concepts: ["WebSockets", "Events", "Media"] },
  "Machine learning": { description: "ML platforms, recommendations, and AI systems", concepts: ["Inference", "Features", "Evaluation"] },
  "Product and business": { description: "Payments, marketplaces, and consumer products", concepts: ["Transactions", "Workflows", "Growth"] },
};

function groupFor(category: string): GroupName {
  const value = category.toLowerCase();
  if (value.includes("machine learning")) return "Machine learning";
  if (value.includes("security") || value.includes("privacy") || value.includes("reliability")) return "Security and reliability";
  if (value.includes("real-time") || value.includes("media") || value.includes("collaborative") || value.includes("event-driven")) return "Real-time and media";
  if (value.includes("data") || value.includes("search") || value.includes("observability")) return "Data and search";
  if (value.includes("infrastructure") || value.includes("network") || value.includes("cloud") || value.includes("platform") || value.includes("edge")) return "Infrastructure";
  if (value.includes("distributed") || value.includes("storage") || value.includes("database")) return "Distributed systems";
  return "Product and business";
}

const groupId = (group: string) => group.toLowerCase().replace(/\s+/g, "-");
const difficulty = (doc: CatalogDoc) => doc.number >= 70 ? "Advanced" : doc.number >= 30 ? "Intermediate" : "Foundation";

function DocumentCard({ doc, completed = false }: { doc: CatalogDoc; completed?: boolean }) {
  const details = groupDetails[groupFor(doc.category)];
  return <Link className="catalog-card" href={`/designs/${doc.slug}`}>
    <div className="catalog-card-meta"><span>#{String(doc.number).padStart(3, "0")}</span><span>{completed ? "Completed" : difficulty(doc)} · {doc.readTime}</span></div>
    <p>{groupFor(doc.category)}</p><h4>{doc.title}</h4><p>{doc.summary}</p>
    <footer><span>{details.concepts.join(" · ")}</span><strong>Read</strong></footer>
  </Link>;
}

export default function CatalogExplorer({ docs }: { docs: CatalogDoc[] }) {
  const [query, setQuery] = useState("");
  const [activeGroup, setActiveGroup] = useState<GroupName | "All">("All");
  const [sort, setSort] = useState<"latest" | "oldest" | "title">("latest");
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [recentSlugs, setRecentSlugs] = useState<string[]>([]);
  const [completedSlugs, setCompletedSlugs] = useState<string[]>([]);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      const params = new URLSearchParams(window.location.search);
      const selected = groupOrder.find((group) => groupId(group) === params.get("topic"));
      if (selected) setActiveGroup(selected);
      setQuery(params.get("q") ?? "");
      try {
        setRecentSlugs(JSON.parse(localStorage.getItem("sdk-recent-docs") ?? "[]"));
        setCompletedSlugs(JSON.parse(localStorage.getItem("sdk-completed-docs") ?? "[]"));
      } catch { setRecentSlugs([]); setCompletedSlugs([]); }
    });
    return () => window.cancelAnimationFrame(frame);
  }, []);

  const groupCounts = useMemo(() => {
    const counts = new Map<GroupName, number>(groupOrder.map((group) => [group, 0]));
    for (const doc of docs) { const group = groupFor(doc.category); counts.set(group, (counts.get(group) ?? 0) + 1); }
    return counts;
  }, [docs]);

  const filteredDocs = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    const matches = docs.filter((doc) => (activeGroup === "All" || groupFor(doc.category) === activeGroup) && (!normalized || [doc.title, doc.summary, doc.category, doc.scale].join(" ").toLowerCase().includes(normalized)));
    return [...matches].sort((left, right) => sort === "title" ? left.title.localeCompare(right.title) : sort === "oldest" ? left.number - right.number : right.number - left.number);
  }, [activeGroup, docs, query, sort]);

  const groupedDocs = useMemo(() => {
    const groups = new Map<GroupName, CatalogDoc[]>(groupOrder.map((group) => [group, []]));
    for (const doc of filteredDocs) groups.get(groupFor(doc.category))?.push(doc);
    return groupOrder.map((group) => ({ group, docs: groups.get(group) ?? [] })).filter((entry) => entry.docs.length);
  }, [filteredDocs]);

  const recentDocs = recentSlugs.map((slug) => docs.find((doc) => doc.slug === slug)).filter((doc): doc is CatalogDoc => Boolean(doc)).slice(0, 3);
  const latest = docs[0];
  const startHere = docs.find((doc) => /url shortener|rate limiter|notification/i.test(doc.title)) ?? docs[docs.length - 1];
  const aiDoc = docs.find((doc) => doc.number === 100) ?? docs.find((doc) => groupFor(doc.category) === "Machine learning");
  const learningPaths = [
    { title: "Interview preparation", description: "A repeatable framework for requirements, estimates, APIs, data, and trade-offs.", docs: docs.filter((doc) => /url shortener|rate limiter|notification|search autocomplete|chat system/i.test(doc.title)).slice(0, 5) },
    { title: "Senior engineer fundamentals", description: "The distributed primitives behind reliable production systems.", docs: docs.filter((doc) => /database|cache|queue|idempotency|consistency|storage/i.test(doc.title)).slice(0, 5) },
    { title: "AI and machine learning", description: "Production inference, features, retrieval, recommendations, and evaluation.", docs: docs.filter((doc) => groupFor(doc.category) === "Machine learning").slice(0, 5) },
  ];

  function syncUrl(nextGroup: GroupName | "All", nextQuery: string) {
    const params = new URLSearchParams();
    if (nextGroup !== "All") params.set("topic", groupId(nextGroup));
    if (nextQuery.trim()) params.set("q", nextQuery.trim());
    window.history.replaceState(null, "", params.size ? `/?${params}#archive` : "/#archive");
  }
  function chooseGroup(group: GroupName | "All") { setActiveGroup(group); syncUrl(group, query); document.getElementById("archive")?.scrollIntoView({ behavior: "smooth" }); }
  function updateQuery(value: string, scroll = false) { setQuery(value); syncUrl(activeGroup, value); if (scroll && value.trim()) document.getElementById("archive")?.scrollIntoView({ behavior: "smooth" }); }
  function resetFilters() { setQuery(""); setActiveGroup("All"); setSort("latest"); window.history.replaceState(null, "", "/#archive"); }
  const isFocused = activeGroup !== "All" || Boolean(query.trim());

  return <>
    <header className="library-hero">
      <div><p className="docs-eyebrow">System Design Knowledge</p><h1>Architecture decisions,<br /><em>explained deeply.</em></h1><p>Production-grounded system designs for engineers who want to reason about scale, failure, data, and trade-offs.</p></div>
      <form className="hero-search" onSubmit={(event) => { event.preventDefault(); updateQuery(query, true); }}>
        <label htmlFor="hero-design-search">What do you want to design?</label>
        <div><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4 4" /></svg><input id="hero-design-search" type="search" value={query} onChange={(event) => updateQuery(event.target.value)} placeholder="Search APIs, databases, AI, messaging..." autoComplete="off" /><button type="submit">Search</button></div>
        <small>{docs.length} senior-level documents · Search by system, concept, or scale</small>
      </form>
    </header>

    <section className="topic-directory" aria-labelledby="topic-heading"><header><div><p className="docs-eyebrow">Browse by domain</p><h2 id="topic-heading">Choose a topic.</h2></div><p>One click takes you to the matching library.</p></header><div className="topic-grid">
      {groupOrder.map((group, index) => <button type="button" key={group} className={activeGroup === group ? "active" : ""} onClick={() => chooseGroup(group)}><span>{String(index + 1).padStart(2, "0")}</span><strong>{group}</strong><small>{groupDetails[group].description}</small><b>{groupCounts.get(group)} documents</b></button>)}
    </div></section>

    {recentDocs.length ? <section className="continue-section"><header><div><p className="docs-eyebrow">Your library</p><h2>Continue learning.</h2></div><p>{completedSlugs.length} completed</p></header><div className="compact-doc-grid">{recentDocs.map((doc) => <DocumentCard key={doc.slug} doc={doc} completed={completedSlugs.includes(doc.slug)} />)}</div></section> : null}

    <section className="entry-points" aria-labelledby="entry-heading"><header><div><p className="docs-eyebrow">Recommended</p><h2 id="entry-heading">Start with intent.</h2></div></header><div>
      {[{ label: "Start here", doc: startHere }, { label: "Latest", doc: latest }, { label: "AI systems", doc: aiDoc }].filter((item): item is { label: string; doc: CatalogDoc } => Boolean(item.doc)).map(({ label, doc }) => <Link href={`/designs/${doc.slug}`} key={label}><span>{label}</span><strong>{doc.title}</strong><small>{difficulty(doc)} · {doc.readTime}</small></Link>)}
    </div></section>

    <section className="learning-paths" aria-labelledby="paths-heading"><header><div><p className="docs-eyebrow">Curated paths</p><h2 id="paths-heading">Learn in sequence.</h2></div><p>Ordered collections for a specific goal.</p></header><div className="learning-path-grid">
      {learningPaths.map((path, index) => <article key={path.title}><span>Path {String(index + 1).padStart(2, "0")}</span><h3>{path.title}</h3><p>{path.description}</p><ol>{path.docs.map((doc) => <li key={doc.slug}><Link href={`/designs/${doc.slug}`}>{doc.title}</Link><small>{doc.readTime}</small></li>)}</ol></article>)}
    </div></section>

    <section className="catalog-explorer" id="archive" aria-labelledby="catalog-heading">
      <header className="catalog-heading"><div><p className="docs-eyebrow">Complete library</p><h2 id="catalog-heading">Find your next system.</h2></div><p>{docs.length} design documents</p></header>
      <div className="catalog-toolbar"><div className="catalog-search-field"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4 4" /></svg><input aria-label="Search the library" type="search" value={query} onChange={(event) => updateQuery(event.target.value)} placeholder="Search the library" />{query ? <button type="button" onClick={() => updateQuery("")}>Clear</button> : null}</div><div className="active-topic"><span>Topic</span><strong>{activeGroup}</strong>{activeGroup !== "All" ? <button type="button" onClick={() => chooseGroup("All")}>Clear</button> : null}</div><label className="catalog-sort"><span>Sort</span><select value={sort} onChange={(event) => setSort(event.target.value as typeof sort)}><option value="latest">Newest first</option><option value="oldest">Oldest first</option><option value="title">Title A-Z</option></select></label></div>
      <div className="catalog-result-bar" aria-live="polite"><p><strong>{filteredDocs.length}</strong> {filteredDocs.length === 1 ? "document" : "documents"}{activeGroup !== "All" ? ` in ${activeGroup}` : ""}{query ? ` matching “${query}”` : ""}</p>{isFocused || sort !== "latest" ? <button type="button" onClick={resetFilters}>Reset filters</button> : null}</div>
      {groupedDocs.length ? <div className="catalog-groups">{groupedDocs.map(({ group, docs: groupDocs }) => { const expanded = expandedGroups[group] || isFocused; const visible = expanded ? groupDocs : groupDocs.slice(0, 4); return <section className="catalog-group" key={group}><header><h3>{group}</h3><span>{groupDocs.length} designs</span></header><div className="catalog-grid">{visible.map((doc) => <DocumentCard key={doc.slug} doc={doc} completed={completedSlugs.includes(doc.slug)} />)}</div>{groupDocs.length > 4 && !expanded ? <button className="group-toggle" type="button" onClick={() => setExpandedGroups((current) => ({ ...current, [group]: true }))}>Show {groupDocs.length - 4} more</button> : null}</section>; })}</div> : <div className="catalog-empty"><p className="docs-eyebrow">No matches</p><h3>Try a broader search.</h3><p>Search by a system name, architectural concept, category, or scale target.</p><button type="button" onClick={resetFilters}>Clear all filters</button></div>}
    </section>
  </>;
}
