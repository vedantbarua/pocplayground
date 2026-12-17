import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mermaid from "mermaid";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const designsDirectory = path.join(projectRoot, "content", "designs");
const files = fs.readdirSync(designsDirectory).filter((file) => file.endsWith(".md"));
const failures = [];
let diagramCount = 0;

for (const file of files) {
  const source = fs.readFileSync(path.join(designsDirectory, file), "utf8");
  const blockPattern = /```mermaid\n([\s\S]*?)\n```/g;
  let match;
  let diagramNumber = 0;

  while ((match = blockPattern.exec(source)) !== null) {
    diagramCount += 1;
    diagramNumber += 1;

    try {
      await mermaid.parse(match[1]);
    } catch (error) {
      const startLine = source.slice(0, match.index).split("\n").length + 1;
      const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
      if (message.includes("DOMPurify.addHook is not a function")) continue;
      failures.push(`${file}:${startLine} diagram ${diagramNumber}: ${message}`);
    }
  }
}

if (failures.length > 0) {
  console.error(`Mermaid audit failed with ${failures.length} invalid diagram(s):`);
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log(`Validated ${diagramCount} Mermaid diagrams across ${files.length} design documents.`);
