"use client";

import Link from "next/link";
import { useMemo, useState } from "react";

export type CatalogDoc = {
  slug: string;
  number: number;
  title: string;
  summary: string;
  category: string;
  date: string;
  readTime: string;
  scale: string;
};

const groupOrder = [
  "Distributed systems",
  "Infrastructure",
  "Data and search",
  "Security and reliability",
  "Real-time and media",
  "Machine learning",
  "Product and business",
] as const;

type GroupName = (typeof groupOrder)[number];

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

export default function CatalogExplorer({ docs }: { docs: CatalogDoc[] }) {
  const [query, setQuery] = useState("");
  const [activeGroup, setActiveGroup] = useState<GroupName | "All">("All");
  const [sort, setSort] = useState<"latest" | "oldest" | "title">("latest");
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});

  const groupCounts = useMemo(() => {
    const counts = new Map<GroupName, number>();
    for (const group of groupOrder) counts.set(group, 0);
    for (const doc of docs) {
      const group = groupFor(doc.category);
      counts.set(group, (counts.get(group) ?? 0) + 1);
    }
    return counts;
  }, [docs]);

  const filteredDocs = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    const matches = docs.filter((doc) => {
      if (activeGroup !== "All" && groupFor(doc.category) !== activeGroup) return false;
      if (!normalizedQuery) return true;
      return [doc.title, doc.summary, doc.category, doc.scale]
        .join(" ")
        .toLowerCase()
        .includes(normalizedQuery);
    });

    return [...matches].sort((left, right) => {
      if (sort === "title") return left.title.localeCompare(right.title);
      return sort === "oldest" ? left.number - right.number : right.number - left.number;
    });
  }, [activeGroup, docs, query, sort]);

  const groupedDocs = useMemo(() => {
    const groups = new Map<GroupName, CatalogDoc[]>();
    for (const group of groupOrder) groups.set(group, []);
    for (const doc of filteredDocs) groups.get(groupFor(doc.category))?.push(doc);
    return groupOrder.map((group) => ({ group, docs: groups.get(group) ?? [] })).filter((entry) => entry.docs.length > 0);
  }, [filteredDocs]);

  const isFocusedView = activeGroup !== "All" || query.trim().length > 0;

  function resetFilters() {
    setQuery("");
    setActiveGroup("All");
    setSort("latest");
  }

  return (
    <section className="catalog-explorer" id="archive" aria-labelledby="catalog-heading">
      <header className="catalog-heading">
        <div>
          <p className="docs-eyebrow">Explore the library</p>
          <h2 id="catalog-heading">Find your next system.</h2>
        </div>
        <p>{docs.length} senior-level design documents</p>
      </header>

      <div className="catalog-search-panel">
        <label htmlFor="design-search">Search the library</label>
        <div className="catalog-search-row">
          <div className="catalog-search-field">
            <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4 4" /></svg>
            <input
              id="design-search"
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search systems, concepts, categories, or scale"
              autoComplete="off"
            />
            {query ? <button type="button" onClick={() => setQuery("")} aria-label="Clear search">Clear</button> : null}
          </div>
          <label className="catalog-sort">
            <span>Sort</span>
            <select value={sort} onChange={(event) => setSort(event.target.value as typeof sort)}>
              <option value="latest">Newest first</option>
              <option value="oldest">Oldest first</option>
              <option value="title">Title A-Z</option>
            </select>
          </label>
        </div>
      </div>

      <div className="category-filter" aria-label="Filter by category">
        <button type="button" className={activeGroup === "All" ? "active" : ""} aria-pressed={activeGroup === "All"} onClick={() => setActiveGroup("All")}>
          <span>All topics</span><strong>{docs.length}</strong>
        </button>
        {groupOrder.map((group) => (
          <button type="button" key={group} className={activeGroup === group ? "active" : ""} aria-pressed={activeGroup === group} onClick={() => setActiveGroup(group)}>
            <span>{group}</span><strong>{groupCounts.get(group)}</strong>
          </button>
        ))}
      </div>

      <div className="catalog-result-bar" aria-live="polite">
        <p><strong>{filteredDocs.length}</strong> {filteredDocs.length === 1 ? "document" : "documents"}{activeGroup !== "All" ? ` in ${activeGroup}` : ""}{query ? ` matching “${query}”` : ""}</p>
        {(query || activeGroup !== "All" || sort !== "latest") ? <button type="button" onClick={resetFilters}>Reset filters</button> : null}
      </div>

      {groupedDocs.length > 0 ? (
        <div className="catalog-groups">
          {groupedDocs.map(({ group, docs: groupDocs }) => {
            const expanded = expandedGroups[group] || isFocusedView;
            const visibleDocs = expanded ? groupDocs : groupDocs.slice(0, 4);
            return (
              <section className="catalog-group" key={group} aria-labelledby={`group-${group.replaceAll(" ", "-").toLowerCase()}`}>
                <header>
                  <h3 id={`group-${group.replaceAll(" ", "-").toLowerCase()}`}>{group}</h3>
                  <span>{groupDocs.length} {groupDocs.length === 1 ? "design" : "designs"}</span>
                </header>
                <div className="catalog-grid">
                  {visibleDocs.map((doc) => (
                    <Link href={`/designs/${doc.slug}`} className="catalog-card" key={doc.slug}>
                      <div className="catalog-card-meta"><span>#{String(doc.number).padStart(3, "0")}</span><span>{doc.readTime}</span></div>
                      <p>{doc.category}</p>
                      <h4>{doc.title}</h4>
                      <p>{doc.summary}</p>
                      <footer><span>{doc.scale}</span><time>{doc.date}</time></footer>
                    </Link>
                  ))}
                </div>
                {!isFocusedView && groupDocs.length > 4 ? (
                  <button
                    type="button"
                    className="group-toggle"
                    onClick={() => setExpandedGroups((current) => ({ ...current, [group]: !current[group] }))}
                    aria-expanded={Boolean(expandedGroups[group])}
                  >
                    {expandedGroups[group] ? "Show fewer" : `Show ${groupDocs.length - 4} more`}
                  </button>
                ) : null}
              </section>
            );
          })}
        </div>
      ) : (
        <div className="catalog-empty">
          <p className="docs-eyebrow">No matches</p>
          <h3>Try a broader concept.</h3>
          <p>Search for terms such as cache, database, security, messaging, stream, or machine learning.</p>
          <button type="button" onClick={resetFilters}>Show all documents</button>
        </div>
      )}
    </section>
  );
}
