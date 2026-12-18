"use client";

import { useEffect, useState } from "react";

const RECENT_KEY = "sdk-recent-docs";
const COMPLETED_KEY = "sdk-completed-docs";

function readList(key: string) {
  try { return JSON.parse(localStorage.getItem(key) ?? "[]") as string[]; }
  catch { return []; }
}

export default function ReadingProgress({ slug }: { slug: string }) {
  const [completed, setCompleted] = useState(false);

  useEffect(() => {
    const recent = [slug, ...readList(RECENT_KEY).filter((item) => item !== slug)].slice(0, 8);
    localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
    const frame = window.requestAnimationFrame(() => setCompleted(readList(COMPLETED_KEY).includes(slug)));
    return () => window.cancelAnimationFrame(frame);
  }, [slug]);

  function toggleCompleted() {
    const current = readList(COMPLETED_KEY);
    const next = current.includes(slug) ? current.filter((item) => item !== slug) : [slug, ...current];
    localStorage.setItem(COMPLETED_KEY, JSON.stringify(next));
    setCompleted(next.includes(slug));
  }

  return <button className={completed ? "reading-progress completed" : "reading-progress"} type="button" onClick={toggleCompleted}>{completed ? "Completed" : "Mark as complete"}</button>;
}
