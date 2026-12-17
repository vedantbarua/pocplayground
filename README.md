This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

## Publish a design document

Add a Markdown file to `content/designs/`. The filename becomes the URL slug. Include this front matter:

```md
---
number: 4
title: Design a Message Queue
summary: A short description for the homepage and SEO.
category: Distributed systems
date: "August 31, 2026"
readTime: 8 min read
scale: 1B messages/day
---
```

Write the article in normal Markdown. Add architecture diagrams with fenced `mermaid` blocks. The homepage, archive, article route, metadata, and table of contents are generated automatically.

Design documents follow an interview-led structure: understanding the problem, core requirements, explicit scope, planning, estimation, entities and interfaces, a high-level design, focused deep dives, trade-offs, and a final recap. After adding or editing documents, normalize the collection with:

```bash
npm run format:designs
```

The formatter preserves each article's technical content while applying the shared section language and interview flow.

Run the senior-depth audit before publishing:

```bash
npm run audit:designs
npm run audit:mermaid
```

The audit enforces a meaningful minimum depth plus problem framing, requirements, estimation, architecture, failure reasoning, trade-offs, and at least one architecture diagram. Passing the audit is a baseline; each article should still teach its domain-specific invariants, state ownership, consistency model, scaling bottlenecks, security boundaries, and operational behavior.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

The production build uses system fonts, so it does not depend on an external font download.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The Next.js project lives at the repository root. In Vercel, leave **Root Directory** empty and deploy the production branch (normally `main`).

Use the project's production domain when sharing the site. URLs containing a random deployment suffix point to one specific deployment and can return Vercel's `404: NOT_FOUND` after that deployment is removed.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.
