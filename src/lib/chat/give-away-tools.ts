import "server-only";

// Chat-Werkzeuge rund ums Verschenken: vorschlagen, ändern, rückgängig (immer mit [Ja] [Nein])
// und nachschauen, was wem verschenkt wurde. Mehrere passende Chargen: Rückfrage statt raten.

import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { givenLine } from "@/lib/edit/give-away-text";
import type { Edit } from "@/lib/edit/types";
import { formatBottleSize, formatDate, todayIso, wineName } from "@/lib/format";
import type { AdminClient } from "@/lib/supabase/admin";

const json = (value: unknown) => JSON.stringify(value);
const vintage = z.number().int().min(0).max(2100).describe("Jahrgang; 0 = ohne Jahrgang (NV); weglassen = alle");
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Datum YYYY-MM-DD");

async function batches(db: AdminClient, status: "sealed" | "given_away", wineId?: string, year?: number) {
  let q = db
    .from("cellar_overview")
    .select("inventory_item_id, wine_id, name, producer, type, vintage_year, quantity, bottle_size_ml, storage_room, purchased_at, vendor_name, given_at, given_to")
    .eq("status", status);
  if (wineId) q = q.eq("wine_id", wineId);
  if (year !== undefined) q = year === 0 ? q.is("vintage_year", null) : q.eq("vintage_year", year);
  const { data, error } = await q.order(status === "sealed" ? "purchased_at" : "given_at", { ascending: status === "sealed" });
  if (error) throw error;
  return (data ?? []).filter((r) => (r.quantity ?? 0) > 0);
}
type Row = Awaited<ReturnType<typeof batches>>[number];

const title = (r: Row) => `${wineName({ producer: r.producer, name: r.name ?? "" }, " ")} ${r.vintage_year ?? "ohne Jahrgang"}`;
const batchOption = (r: Row) => ({
  inventory_item_id: r.inventory_item_id,
  wine: title(r),
  bottles: r.quantity,
  room: r.storage_room ?? "ohne Lagerort",
  size: formatBottleSize(r.bottle_size_ml ?? 750),
  purchased: formatDate(r.purchased_at),
  vendor: r.vendor_name,
});
const givenOption = (r: Row) => ({ inventory_item_id: r.inventory_item_id, wine: title(r), bottles: r.quantity, given_on: r.given_at, given_to: r.given_to });

const same = (s: string | null | undefined) => (s ?? "").trim().toLocaleLowerCase("de-CH");

export function giveAwayTools(db: AdminClient, proposeEdit: (edit: Edit) => Promise<string>) {
  return [
    betaZodTool({
      name: "propose_give_away",
      description:
        "Schlägt vor, ungeöffnete Flaschen als verschenkt auszubuchen – die Person hat sie JEMANDEM geschenkt („Ich habe Adrian eine Flasche Pintia 2019 geschenkt“, „2 Pintia verschenkt“, „gestern dem Nachbarn einen Hendrick's geschenkt“). Wein und Spirituosen. NICHT, wenn sie selbst etwas geschenkt bekommen hat (das ist start_wine_entry mit intent bought). wine_id aus search_cellar. Passen mehrere Jahrgänge oder Chargen, kommt eine Rückfrage zurück – dann die Person fragen. Ändert noch nichts.",
      inputSchema: z.object({
        wine_id: z.uuid().describe("Aus search_cellar"),
        vintage_year: vintage.optional(),
        inventory_item_id: z.uuid().optional().describe("Bestimmte Charge (aus der Rückfrage oder list_batches)"),
        count: z.number().int().min(1).max(999).optional().describe("Anzahl Flaschen, Standard 1"),
        recipient: z.string().max(120).optional().describe("An wen, z. B. „Adrian“ oder „Nachbar“; weglassen, wenn nicht genannt"),
        given_on: day.optional().describe("Datum YYYY-MM-DD, Standard heute; „gestern“ umrechnen"),
      }),
      run: async ({ wine_id, vintage_year, inventory_item_id, count, recipient, given_on }) => {
        let id = inventory_item_id;
        if (!id) {
          const found = await batches(db, "sealed", wine_id, vintage_year);
          if (!found.length) return "Nicht möglich: Von diesem Wein (bzw. Jahrgang) ist keine ungeöffnete Flasche da. Prüfe search_cellar und sag es der Person.";
          if (found.length > 1) return `Rückfrage nötig: Mehrere Chargen passen – frag die Person, aus welcher (Jahrgang, Lagerort, Grösse, Kaufdatum kurz nennen), und ruf mich dann mit inventory_item_id auf: ${json(found.map(batchOption))}`;
          id = found[0].inventory_item_id!;
        }
        return proposeEdit({ kind: "giveAway", itemId: id, count: count ?? 1, givenAt: given_on ?? todayIso(), givenTo: recipient ?? null });
      },
    }),

    betaZodTool({
      name: "list_given_away",
      description:
        "Verschenkte Flaschen (neueste zuerst) mit Datum und Empfänger – für Fragen wie „Was habe ich verschenkt?“ oder „Was habe ich Adrian geschenkt?“. Nicht die Flaschen, die ihr geschenkt bekommen habt.",
      inputSchema: z.object({
        recipient: z.string().min(1).max(120).optional().describe("Nur an diese Person (Teil des Namens genügt)"),
        wine_id: z.uuid().optional(),
        limit: z.number().int().min(1).max(50).optional().describe("Standard 20"),
      }),
      run: async ({ recipient, wine_id, limit }) => {
        const rows = (await batches(db, "given_away", wine_id)).filter((r) => !recipient || same(r.given_to).includes(same(recipient)));
        if (!rows.length) return recipient ? `Keine verschenkten Flaschen an „${recipient}“ gefunden. Ohne Namen erfasste stehen unter list_given_away ohne recipient.` : "Noch keine Flaschen verschenkt.";
        return json({ total_bottles: rows.reduce((s, r) => s + (r.quantity ?? 0), 0), entries: rows.length, given_away: rows.slice(0, limit ?? 20).map(givenOption) });
      },
    }),

    betaZodTool({
      name: "propose_edit_given_away",
      description: "Schlägt vor, bei verschenkten Flaschen Datum und/oder Empfänger zu ändern. inventory_item_id aus list_given_away.",
      inputSchema: z.object({
        inventory_item_id: z.uuid().describe("Aus list_given_away oder list_batches (status verschenkt)"),
        given_on: day.optional(),
        recipient: z.string().max(120).optional().describe("Neuer Empfänger; leerer Text entfernt ihn"),
      }),
      run: async ({ inventory_item_id, given_on, recipient }) => {
        if (given_on === undefined && recipient === undefined) return "Fehler: given_on oder recipient angeben.";
        return proposeEdit({
          kind: "editGivenAway",
          itemId: inventory_item_id,
          ...(given_on !== undefined ? { givenAt: given_on } : {}),
          ...(recipient !== undefined ? { givenTo: recipient || null } : {}),
        });
      },
    }),

    betaZodTool({
      name: "propose_undo_give_away",
      description:
        "Verschenken rückgängig: schlägt vor, verschenkte Flaschen wieder als ungeöffnet in den Bestand zu buchen („doch nicht verschenkt“, „Verschenken rückgängig“). Jederzeit möglich. Passen mehrere, kommt eine Rückfrage zurück.",
      inputSchema: z.object({
        inventory_item_id: z.uuid().optional().describe("Aus list_given_away"),
        wine_id: z.uuid().optional(),
        vintage_year: vintage.optional(),
      }),
      run: async ({ inventory_item_id, wine_id, vintage_year }) => {
        let id = inventory_item_id;
        if (!id) {
          const found = await batches(db, "given_away", wine_id, vintage_year);
          if (!found.length) return "Nicht möglich: Da ist nichts als verschenkt erfasst. Sag das der Person.";
          if (found.length > 1) {
            return `Rückfrage nötig: Mehrere verschenkte Einträge passen – frag die Person, welcher: ${json(found.slice(0, 10).map((r) => ({ ...givenOption(r), text: givenLine(r) })))}`;
          }
          id = found[0].inventory_item_id!;
        }
        return proposeEdit({ kind: "undoGiveAway", itemId: id });
      },
    }),
  ];
}
