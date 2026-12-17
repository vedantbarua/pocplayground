import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const designsDirectory = path.join(projectRoot, "content", "designs");

function questionFor(title) {
  if (title.startsWith("Design a ")) {
    return `What is a ${title.slice("Design a ".length)}?`;
  }

  if (title.startsWith("Design an ")) {
    return `What is an ${title.slice("Design an ".length)}?`;
  }

  if (title.startsWith("Design ")) {
    return `What is ${title.slice("Design ".length)}?`;
  }

  return `What is ${title}?`;
}

function normalizeHeadings(markdown) {
  return markdown
    .replace(/^### Functional requirements$/gim, "### Core Functional Requirements")
    .replace(/^### Non-functional requirements$/gim, "### Core Non-Functional Requirements")
    .replace(/^## Capacity (?:estimates?|estimation)$/gim, "## Back-of-the-Envelope Estimation")
    .replace(/^## Core data model$/gim, "## Defining the Core Entities")
    .replace(/^## Data model$/gim, "## Defining the Core Entities")
    .replace(/^## API design$/gim, "## API or System Interface")
    .replace(/^## API examples$/gim, "## API or System Interface")
    .replace(/^## API contract$/gim, "## API or System Interface")
    .replace(/^## API and semantics$/gim, "## API or System Interface")
    .replace(/^## Client protocols and APIs$/gim, "## API or System Interface")
    .replace(/^## Architecture$/gim, "## High-Level Design")
    .replace(/^## High-level architecture$/gim, "## High-Level Design")
    .replace(/^## (?:Key tradeoffs|Key trade-offs|Trade-offs|Important tradeoffs)$/gim, "## Design Trade-offs")
    .replace(/^## Final design$/gim, "## Final Design Recap");
}

function insertBeforeNextH2(markdown, anchor, addition) {
  const anchorIndex = markdown.indexOf(anchor);
  if (anchorIndex === -1) return markdown;

  const searchFrom = anchorIndex + anchor.length;
  const nextHeadingIndex = markdown.indexOf("\n## ", searchFrom);

  if (nextHeadingIndex === -1) {
    return `${markdown.trimEnd()}\n\n${addition}\n`;
  }

  return `${markdown.slice(0, nextHeadingIndex)}\n\n${addition}\n${markdown.slice(nextHeadingIndex)}`;
}

function normalizeDocument(source) {
  const titleMatch = source.match(/^title:\s*(.+)$/m);
  if (!titleMatch) throw new Error("Design document is missing a title");

  const title = titleMatch[1].trim();
  let output = normalizeHeadings(source);

  if (title === "Design a Notification System") {
    output = output.replace(/^## Delivery pipeline$/m, "## High-Level Design");
  }

  if (!output.includes("## Understanding the Problem")) {
    const question = questionFor(title);
    output = output.replace(
      /^## (?:Problem and requirements|Requirements)$/m,
      `## Understanding the Problem\n\n### ${question}`,
    );
  }

  if (!output.includes("## The Set Up")) {
    const setup = [
      "### Below the Line (Out of Scope)",
      "",
      "This design focuses on the core requirements above. Adjacent product features are included only when they materially affect architecture, scale, reliability, privacy, or safety.",
      "",
      "## The Set Up",
      "",
      "### Planning the Approach",
      "",
      `Start with the smallest end-to-end version of ${title.toLowerCase().replace(/^design (?:an? )?/, "the ")}. Define the core state and interface, make one request path correct and durable, then use the deep dives to remove bottlenecks, contain failures, and extend the design across regions.`,
    ].join("\n");

    output = insertBeforeNextH2(output, "## Understanding the Problem", setup);
  }

  if (!output.includes("## Potential Deep Dives")) {
    const deepDives = [
      "## Potential Deep Dives",
      "",
      "With the core design established, the remaining sections test the decisions that usually matter most in a system-design interview: data distribution, consistency, scaling limits, failure recovery, security, and operational trade-offs.",
    ].join("\n");

    output = insertBeforeNextH2(output, "## High-Level Design", deepDives);
  }

  output = output.replace(/([^\n])\n(## )/g, "$1\n\n$2");
  return output.endsWith("\n") ? output : `${output}\n`;
}

const files = fs.readdirSync(designsDirectory).filter((file) => file.endsWith(".md"));
let changed = 0;

for (const file of files) {
  const filePath = path.join(designsDirectory, file);
  const source = fs.readFileSync(filePath, "utf8");
  const normalized = normalizeDocument(source);

  if (normalized !== source) {
    fs.writeFileSync(filePath, normalized);
    changed += 1;
  }
}

console.log(`Normalized ${changed} of ${files.length} design documents.`);
