// Seite „Verschenkt“ (/verschenkt): alle verschenkten Flaschen, neueste zuerst – rein, ohne DB.
// Nicht verwechseln mit is_gift / gift_from (geschenkt bekommen).

import { asWineType, type WineType } from "@/lib/format";

export type GivenRow = {
  inventory_item_id: string | null;
  wine_id: string | null;
  name: string | null;
  producer: string | null;
  type: string | null;
  vintage_year: number | null;
  quantity: number | null;
  given_at: string | null;
  given_to: string | null;
};

export type GivenEntry = {
  itemId: string;
  wineId: string;
  name: string;
  producer: string | null;
  type: WineType | null;
  year: number | null;
  bottles: number;
  givenAt: string | null;
  givenTo: string | null;
};

/** Zeilen aus cellar_overview (status given_away) → Einträge, neueste zuerst. */
export function givenEntries(rows: GivenRow[]): GivenEntry[] {
  return rows
    .flatMap((r) =>
      r.inventory_item_id && r.wine_id && r.name
        ? [
            {
              itemId: r.inventory_item_id,
              wineId: r.wine_id,
              name: r.name,
              producer: r.producer,
              type: asWineType(r.type),
              year: r.vintage_year,
              bottles: r.quantity ?? 0,
              givenAt: r.given_at,
              givenTo: r.given_to,
            },
          ]
        : [],
    )
    .sort((a, b) => (b.givenAt ?? "").localeCompare(a.givenAt ?? "") || a.name.localeCompare(b.name, "de-CH"));
}

/** Anzahl Flaschen (nicht Einträge). */
export const givenBottles = (rows: { quantity: number | null }[]) => rows.reduce((s, r) => s + (r.quantity ?? 0), 0);
