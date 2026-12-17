"use client";

import { useEffect, useId, useRef } from "react";

export default function MermaidDiagram({ chart }: { chart: string }) {
  const container = useRef<HTMLDivElement>(null);
  const id = useId().replace(/:/g, "");

  useEffect(() => {
    let cancelled = false;
    let version = 0;
    async function render() {
      const currentVersion = ++version;
      const mermaid = (await import("mermaid")).default;
      const isDark = document.documentElement.dataset.theme === "dark";
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme: "base",
        flowchart: { curve: "rounded" },
        themeVariables: isDark
          ? {
              background: "#202c38",
              primaryColor: "#263746",
              primaryTextColor: "#f1f4f7",
              primaryBorderColor: "#45c0b2",
              secondaryColor: "#18222d",
              tertiaryColor: "#101820",
              lineColor: "#91a4b5",
              textColor: "#f1f4f7",
              actorBkg: "#263746",
              actorBorder: "#45c0b2",
              actorTextColor: "#f1f4f7",
              signalColor: "#91a4b5",
              signalTextColor: "#f1f4f7",
              labelBoxBkgColor: "#18222d",
              labelBoxBorderColor: "#45c0b2",
              labelTextColor: "#f1f4f7",
              loopTextColor: "#f1f4f7",
              noteBkgColor: "#263746",
              noteBorderColor: "#45c0b2",
              noteTextColor: "#f1f4f7",
            }
          : {
              background: "#ffffff",
              primaryColor: "#f7f6f1",
              primaryTextColor: "#171814",
              primaryBorderColor: "#d95832",
              secondaryColor: "#f5f4ee",
              tertiaryColor: "#fff7f4",
              lineColor: "#676960",
              textColor: "#171814",
              actorBkg: "#f7f6f1",
              actorBorder: "#d95832",
              actorTextColor: "#171814",
              signalColor: "#676960",
              signalTextColor: "#171814",
              labelBoxBkgColor: "#ffffff",
              labelBoxBorderColor: "#d95832",
              labelTextColor: "#171814",
              loopTextColor: "#171814",
              noteBkgColor: "#fff7f4",
              noteBorderColor: "#d95832",
              noteTextColor: "#171814",
            },
      });
      const { svg } = await mermaid.render(`diagram-${id}-${currentVersion}`, chart);
      if (!cancelled && currentVersion === version && container.current) container.current.innerHTML = svg;
    }
    void render();
    const observer = new MutationObserver(() => void render());
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => { cancelled = true; observer.disconnect(); };
  }, [chart, id]);

  return <div className="mermaid-diagram" ref={container} aria-label="System architecture diagram" />;
}
