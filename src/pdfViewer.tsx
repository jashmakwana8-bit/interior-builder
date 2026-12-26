/* Standalone PDF page renderer (PDF.js). Renders one page to a
   canvas; the plan screen reads that canvas back at high resolution
   and uses small copies as page-picker thumbnails. */
import * as pdfjsLib from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { useEffect, useRef, useState } from "react";

(pdfjsLib as { GlobalWorkerOptions: { workerSrc: string } }).GlobalWorkerOptions.workerSrc =
  workerUrl as string;

export function PdfViewer({ src, initialPage, ariaLabel, labels }: {
  src: string;
  initialPage: number;
  ariaLabel: string;
  labels: {
    loading: string;
    loadError: string;
    pageError: string;
    pageIndicator?: (page: number, total: number) => string;
  };
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [indicator, setIndicator] = useState("");

  useEffect(() => {
    let cancelled = false;
    setState("loading");
    (async () => {
      try {
        const task = (pdfjsLib as {
          getDocument(src: { url: string }): {
            promise: Promise<{
              numPages: number;
              getPage(n: number): Promise<{
                getViewport(o: { scale: number }): { width: number; height: number };
                render(o: { canvasContext: CanvasRenderingContext2D; viewport: unknown }): { promise: Promise<void> };
              }>;
            }>;
          };
        }).getDocument({ url: src });
        const doc = await task.promise;
        if (cancelled) return;
        const total = doc.numPages;
        const pageNo = Math.min(Math.max(1, initialPage), total);
        if (labels.pageIndicator) setIndicator(labels.pageIndicator(pageNo, total));
        const page = await doc.getPage(pageNo);
        if (cancelled) return;
        const canvas = canvasRef.current;
        const wrap = wrapRef.current;
        if (!canvas || !wrap) return;
        const base = page.getViewport({ scale: 1 });
        const targetW = Math.min(2200, Math.max(320, (wrap.clientWidth || 800) * 2));
        const scale = targetW / base.width;
        const viewport = page.getViewport({ scale });
        canvas.width = Math.round(viewport.width);
        canvas.height = Math.round(viewport.height);
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("no 2d context");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: ctx, viewport }).promise;
        if (!cancelled) setState("ready");
      } catch {
        if (!cancelled) setState("error");
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src, initialPage]);

  return (
    <div ref={wrapRef} role="img" aria-label={ariaLabel} className="w-full">
      {state === "loading" && <div className="p-3 text-xs text-slate-400">{labels.loading}</div>}
      {state === "error" && <div role="alert" className="p-3 text-xs text-red-300">{labels.loadError}</div>}
      <canvas
        ref={canvasRef}
        aria-busy={state === "loading"}
        style={{ width: "100%", height: "auto", display: state === "error" ? "none" : "block" }}
      />
      {indicator && <div className="sr-only">{indicator}</div>}
    </div>
  );
}
