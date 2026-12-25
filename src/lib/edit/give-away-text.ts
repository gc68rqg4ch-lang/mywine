// Texte zu verschenkten Flaschen – rein (ohne DB), damit App, Bot und Tests dasselbe zeigen.
// Nicht verwechseln mit is_gift / gift_from (Flaschen, die wir geschenkt bekommen haben).

import { formatDate } from "@/lib/format";

/** Höchstlänge von „An wen“. */
export const MAX_RECIPIENT = 120;

/** „1 Flasche“ / „2 Flaschen“ */
export const bottlesText = (n: number) => (n === 1 ? "1 Flasche" : `${n} Flaschen`);
/** „verschenkte Flasche“ / „2 verschenkte Flaschen“ */
export const givenBottlesText = (n: number) => (n === 1 ? "verschenkte Flasche" : `${n} verschenkte Flaschen`);

/** „1 Flasche an Adrian verschenkt“ / „2 Flaschen verschenkt“ */
export const gaveText = (n: number, to: string | null | undefined) => `${bottlesText(n)}${to ? ` an ${to}` : ""} verschenkt`;

type Given = { quantity?: number | null; given_at?: string | null; given_to?: string | null };

/** „25.12.2026 · 2 Fl. · an Adrian“ (ohne Empfänger fällt er weg). */
export const givenLine = (g: Given) =>
  [formatDate(g.given_at ?? null) ?? "ohne Datum", g.quantity != null ? `${g.quantity} Fl.` : null, g.given_to ? `an ${g.given_to}` : null].filter(Boolean).join(" · ");

/** „Verschenkt am 25.12.2026 an Adrian.“ */
export const givenSentence = (g: Given) =>
  `${g.quantity != null && g.quantity > 1 ? `${g.quantity} Flaschen verschenkt` : "Verschenkt"}${g.given_at ? ` am ${formatDate(g.given_at)}` : ""}${g.given_to ? ` an ${g.given_to}` : ""}.`;
