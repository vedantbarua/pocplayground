import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const designsDirectory = path.join(projectRoot, "content", "designs");
const minimumWords = 1300;

const requiredPatterns = [
  ["problem framing", /^## Understanding the Problem$/m],
  ["functional requirements", /^### Core Functional Requirements$/m],
  ["non-functional requirements", /^### Core Non-Functional Requirements$/m],
  ["scope boundary", /^### Below the Line \(Out of Scope\)$/m],
  ["planning", /^### Planning the Approach$/m],
  ["capacity estimation", /^## Back-of-the-Envelope Estimation$/m],
  ["high-level design", /^## High-Level Design$/m],
  ["deep dives", /^## Potential Deep Dives$/m],
  ["failure reasoning", /^## .*?(?:Failure|Reliability|Recovery|Disaster).*$/mi],
  ["trade-offs", /^## Design Trade-offs$/m],
  ["architecture diagram", /```mermaid\n/],
];

const files = fs.readdirSync(designsDirectory).filter((file) => file.endsWith(".md"));
const failures = [];

for (const file of files) {
  const source = fs.readFileSync(path.join(designsDirectory, file), "utf8");
  const wordCount = source.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu)?.length ?? 0;

  if (wordCount < minimumWords) {
    failures.push(`${file}: ${wordCount} words; minimum is ${minimumWords}`);
  }

  if (source.includes("\u2014")) {
    failures.push(`${file}: contains an em dash; use a standard hyphen instead`);
  }

  for (const [label, pattern] of requiredPatterns) {
    if (!pattern.test(source)) failures.push(`${file}: missing ${label}`);
  }
}

if (failures.length > 0) {
  console.error(`Design-document audit failed with ${failures.length} issue(s):`);
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log(`Audited ${files.length} design documents; all meet the senior-depth baseline.`);
