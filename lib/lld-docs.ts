import fs from "node:fs";
import path from "node:path";
import matter from "gray-matter";

const contentDirectory = path.join(process.cwd(), "content", "low-level-design");

export type LldDoc = {
  slug: string;
  number: number;
  title: string;
  summary: string;
  readTime: string;
  concepts: string[];
  content: string;
  headings: { id: string; label: string }[];
};

function headingId(label: string) {
  return label.toLowerCase().replace(/[^a-z0-9\s-]/g, "").trim().replace(/\s+/g, "-");
}

function readDocument(filename: string): LldDoc {
  const slug = filename.replace(/\.md$/, "");
  const { data, content } = matter(fs.readFileSync(path.join(contentDirectory, filename), "utf8"));
  return {
    slug,
    number: Number(data.number),
    title: String(data.title),
    summary: String(data.summary),
    readTime: String(data.readTime),
    concepts: Array.isArray(data.concepts) ? data.concepts.map(String) : [],
    content,
    headings: [...content.matchAll(/^##\s+(.+)$/gm)].map((match) => ({ label: match[1].trim(), id: headingId(match[1]) })),
  };
}

export function getAllLldDocs() {
  if (!fs.existsSync(contentDirectory)) return [];
  return fs.readdirSync(contentDirectory).filter((file) => file.endsWith(".md")).map(readDocument).sort((a, b) => a.number - b.number);
}

export function getLldDoc(slug: string) {
  const filename = `${slug}.md`;
  return fs.existsSync(path.join(contentDirectory, filename)) ? readDocument(filename) : undefined;
}
