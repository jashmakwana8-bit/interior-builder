/* Render mistake-check: pure helpers (no SDK imports, unit-testable).
   The checker compares the finished photo against the camera snapshot +
   reference list and submits a pass/fail/unsure checklist with it;
   unsure is never a pass. These helpers define the expected
   checklist and finalize its status. */

export interface RefMeta { code: string; label: string }
export type CheckStatus = "pass" | "fail" | "unsure";
export interface CheckItem { key: string; label: string; status: CheckStatus; note: string }
export interface RenderCheck {
  status: "pass" | "issues" | "unsure" | "unavailable";
  items: CheckItem[];
  summary: string;
  attempts: number;
  chosenAttempt: number;
  correctedMistakes: string[];
  note: string | null;
}

export const FIXED_CHECKS: { key: string; label: string; ask: string }[] = [
  { key: "camera", label: "Camera angle is the same", ask: "the camera angle, framing and viewpoint are the same as Image 1 (the 3D snapshot)" },
  { key: "layout", label: "Room layout is the same", ask: "the room layout is the same as Image 1: every furniture piece is in the same position, facing the same way, same size" },
  { key: "openings", label: "Doors/windows same place, same count", ask: "doors and windows are in the same places and the same count as Image 1 (none added, removed or moved), and doors are closed" },
  { key: "measure-room-height", label: "Room height / ceiling height is correct", ask: "the ceiling height and overall room proportions match the MEASUREMENTS below and Image 1: the room is not taller, shorter, wider or narrower, and the ceiling line sits at the same height relative to doors and furniture" },
  { key: "measure-paint-panel", label: "Paint / panel height is correct", ask: "any wall paint band, panel, cladding or wall design ends at exactly the same height from the floor as the MEASUREMENTS below and Image 1 (same fraction of the ceiling height), on every wall where it appears" },
  { key: "measure-door-window", label: "Door / window height is correct", ask: "every door and window has the correct real height and width from the MEASUREMENTS below: door head, window sill and window head sit at the same heights as Image 1, not taller or shorter" },
  { key: "measure-furniture", label: "Furniture size / height is correct", ask: "the main furniture (sofa, bed, wardrobe, table, chairs, lamps) has the correct real width, depth and height from the MEASUREMENTS below relative to the ceiling and doors: nothing is oversized, undersized, taller or shorter than Image 1" },
  { key: "nothing-extra", label: "Nothing extra was added", ask: "nothing extra was invented that is not in Image 1 (no new furniture, people, plants, decor or openings)" },
  { key: "nothing-missing", label: "Nothing is missing", ask: "nothing from Image 1 is missing in the render (every object visible in Image 1 is still present)" },
  { key: "clean", label: "No warped furniture or text", ask: "there is no warped, melted or impossible furniture and no text, numbers, letters or watermark anywhere" },
];

export function expectedChecks(refs: RefMeta[]): { key: string; label: string; ask: string }[] {
  return [
    ...FIXED_CHECKS,
    ...refs.map((r, i) => ({
      key: `ref:${r.code}`,
      label: `${r.code} matches its reference`,
      ask: `the ${r.label} in the render matches reference Image ${i + 3} (${r.code}) in design, material, colour and proportions, and is present`,
    })),
  ];
}

export function buildCheckPrompt(refs: RefMeta[], measurements?: string | null): string {
  const checks = expectedChecks(refs);
  const lines = [
    "You are checking an AI interior render for mistakes. Be strict: a designer will trust this photo only if you pass it.",
    "Image 1 = the original 3D scene snapshot (layout and camera truth).",
    "Image 2 = the AI photoreal render of that same room. Judge Image 2 against Image 1.",
    ...refs.map((r, i) => `Image ${i + 3} = design reference ${r.code} for the ${r.label}.`),
    "",
    "Check each item below and report pass, fail or unsure for every key, with a short plain note saying what you saw.",
    "Use fail when the item is clearly wrong. Use unsure only when the images genuinely do not let you tell. Do not guess a pass.",
    "For the measurement items, compare proportions against the ceiling height and door height in Image 1 and the MEASUREMENTS list. If a height clearly differs, fail it. If you cannot tell, use unsure — never pass a height you cannot verify.",
    ...(measurements ? ["", "MEASUREMENTS (real sizes from the 3D design — the render must keep these exact proportions):", measurements] : []),
    "",
    ...checks.map((c) => `- key "${c.key}": ${c.ask}.`),
  ];
  return lines.join("\n");
}

interface RawCheckItem { key?: unknown; status?: unknown; note?: unknown }

export function normalizeCheck(
  raw: { items?: unknown; summary?: unknown } | null | undefined,
  refs: RefMeta[],
): { items: CheckItem[]; summary: string } {
  const expected = expectedChecks(refs);
  const rawItems: RawCheckItem[] = Array.isArray(raw?.items) ? (raw!.items as RawCheckItem[]) : [];
  const byKey = new Map<string, RawCheckItem>();
  for (const it of rawItems) {
    if (it && typeof it.key === "string") byKey.set(it.key.trim(), it);
  }
  const items = expected.map((exp) => {
    const got = byKey.get(exp.key);
    const status: CheckStatus =
      got?.status === "pass" || got?.status === "fail" || got?.status === "unsure"
        ? got.status
        : "unsure";
    const note = typeof got?.note === "string" && got.note.trim()
      ? got.note.trim().slice(0, 240)
      : got ? "" : "The check did not answer this item.";
    return { key: exp.key, label: exp.label, status, note };
  });
  const summary = typeof raw?.summary === "string" ? raw.summary.trim().slice(0, 400) : "";
  return { items, summary };
}

export function failCount(items: CheckItem[]): number {
  return items.filter((i) => i.status === "fail").length;
}
export function unsureCount(items: CheckItem[]): number {
  return items.filter((i) => i.status === "unsure").length;
}

/** Best of two attempts: fewer fails, then fewer unsure, then the
    correction attempt (it was told exactly what to fix). */
export function pickBest(first: CheckItem[], second: CheckItem[]): 1 | 2 {
  const f1 = failCount(first), f2 = failCount(second);
  if (f2 !== f1) return f2 < f1 ? 2 : 1;
  const u1 = unsureCount(first), u2 = unsureCount(second);
  if (u2 !== u1) return u2 < u1 ? 2 : 1;
  return 2;
}

export function correctionPrompt(basePrompt: string, items: CheckItem[]): string {
  const mistakes = items.filter((i) => i.status === "fail");
  const lines = [
    basePrompt,
    "",
    "CORRECTION — the previous render attempt had these mistakes. Fix exactly these and change nothing else:",
    ...mistakes.map((m) => `- ${m.label}${m.note ? `: ${m.note}` : ""}`),
    "Keep the camera angle, room layout, door/window positions, every reference design and every real measurement/height exactly as instructed above.",
  ];
  return lines.join("\n");
}

export function finalizeCheck(
  items: CheckItem[], summary: string,
  attempts: number, chosenAttempt: number,
  correctedMistakes: string[], note: string | null,
): RenderCheck {
  const fails = failCount(items);
  const unsure = unsureCount(items);
  return {
    // Unsure is never a pass.
    status: fails > 0 ? "issues" : unsure > 0 ? "unsure" : "pass",
    items,
    summary: summary || (fails > 0
      ? `${fails} mistakes found — see the ✗ items below.`
      : unsure > 0
        ? `${unsure} items could not be confirmed (?) — please check the photo yourself, this is not a pass.`
        : "All check items passed."),
    attempts, chosenAttempt, correctedMistakes, note,
  };
}

export function unavailableCheck(reason: string): RenderCheck {
  return {
    status: "unavailable",
    items: [],
    summary: "Mistake check could not run — please check the photo yourself, this is not a pass.",
    attempts: 1, chosenAttempt: 1, correctedMistakes: [],
    note: reason.slice(0, 300),
  };
}
