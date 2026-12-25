import "server-only";

// Flaschen verschenken – ein Ort für App und Bot (Muster wie edit.ts: prepare → Vorschau → run).
// Ausgeführt über die DB-Funktionen give_away_bottles und undo_give_away (genau ein Journal-
// Eintrag „given_away“ bzw. dessen Entfernung). Datum/Empfänger ändern: einfaches Update, der
// Trigger sync_given_away_event zieht den Journal-Eintrag mit. Wein, Jahrgang, Bewertungen,
// Notizen und Fotos bleiben immer – auch wenn es die letzte Flasche war.

import { todayIso } from "@/lib/format";
import { MAX_RECIPIENT, bottlesText, gaveText, givenBottlesText } from "./give-away-text";
import { DASH, clean, date, diff, fail, ready, show, validDate, wineTitle, type Db, type PreparedEdit } from "./helpers";
import type { Edit, EditChange } from "./types";

async function loadBatch(db: Db, itemId: string) {
  const { data, error } = await db
    .from("inventory_items")
    .select("id, wine_id, vintage_year, status, quantity, storage_room, given_at, given_to, wine:wines(name, producer)")
    .eq("id", itemId)
    .maybeSingle();
  if (error) throw error;
  return data?.wine ? { ...data, wine: data.wine } : null;
}

const tooLong = (to: string | null) => (to && to.length > MAX_RECIPIENT ? `An wen: höchstens ${MAX_RECIPIENT} Zeichen.` : null);

/** Ungeöffnete Flaschen verschenken (Standard: 1 Flasche, heute, ohne Empfänger). */
export async function prepareGiveAway(db: Db, edit: Extract<Edit, { kind: "giveAway" }>): Promise<PreparedEdit> {
  const item = await loadBatch(db, edit.itemId);
  if (!item) return fail("Diese Charge gibt es nicht mehr.");
  if (item.status !== "sealed" || item.quantity < 1) return fail("Verschenken geht nur mit ungeöffneten Flaschen.");
  const count = edit.count ?? 1;
  if (!Number.isInteger(count) || count < 1) return fail("Anzahl: mindestens 1 Flasche.");
  if (count > item.quantity) return fail(`Anzahl: höchstens ${item.quantity} (so viele hat diese Charge).`);
  const givenAt = edit.givenAt || todayIso();
  const to = clean(edit.givenTo);
  const invalid = validDate(givenAt, "Verschenkt am") ?? tooLong(to);
  if (invalid) return fail(invalid);
  const rest = item.quantity - count;
  return ready(
    {
      title: [wineTitle(item.wine, item.vintage_year), item.storage_room ?? "ohne Lagerort"].join(" · "),
      action: "Verschenken",
      changes: [{ label: "Flaschen in der Charge", before: String(item.quantity), after: String(rest) }],
      notes: [
        `${gaveText(count, to)} am ${date(givenAt)}.`,
        ...(rest === 0 ? ["Danach ist diese Charge leer. Der Wein mit Bewertungen, Notizen und Fotos bleibt."] : []),
      ],
    },
    item.wine_id,
    async () => {
      const { error } = await db.rpc("give_away_bottles", {
        p_item_id: item.id,
        p_quantity: count,
        p_given_at: givenAt,
        ...(to ? { p_given_to: to } : {}),
      });
      if (error) throw error;
      return gaveText(count, to);
    },
    item.vintage_year,
  );
}

/** Datum und/oder Empfänger verschenkter Flaschen ändern. */
export async function prepareEditGivenAway(db: Db, edit: Extract<Edit, { kind: "editGivenAway" }>): Promise<PreparedEdit> {
  const item = await loadBatch(db, edit.itemId);
  if (!item) return fail("Diese Flaschen gibt es nicht mehr.");
  if (item.status !== "given_away") return fail("Diese Flasche ist nicht als verschenkt erfasst.");
  const changes: EditChange[] = [];
  const update: { given_at?: string; given_to?: string | null } = {};
  if (edit.givenAt !== undefined) {
    const invalid = validDate(edit.givenAt, "Verschenkt am");
    if (invalid) return fail(invalid);
    diff(changes, "Verschenkt am", date(item.given_at), date(edit.givenAt));
    update.given_at = edit.givenAt;
  }
  if (edit.givenTo !== undefined) {
    const to = clean(edit.givenTo);
    const invalid = tooLong(to);
    if (invalid) return fail(invalid);
    diff(changes, "An wen", show(item.given_to), show(to));
    update.given_to = to;
  }
  return ready(
    { title: `${wineTitle(item.wine, item.vintage_year)} · ${givenBottlesText(item.quantity)}`, action: "Verschenkt bearbeiten", changes, notes: [] },
    item.wine_id,
    async () => {
      const { data, error } = await db.from("inventory_items").update(update).eq("id", item.id).eq("status", "given_away").select("id");
      if (error) throw error;
      if (!data?.length) throw new Error("Die Flasche ist nicht mehr als verschenkt erfasst.");
      return changes.map((c) => `„${c.label}“ ${c.after === DASH ? "geleert" : `auf ${c.after} gesetzt`}`).join(" und ");
    },
    item.vintage_year,
  );
}

/** Verschenken rückgängig: wieder ungeöffnet im Bestand (jederzeit). */
export async function prepareUndoGiveAway(db: Db, itemId: string): Promise<PreparedEdit> {
  const item = await loadBatch(db, itemId);
  if (!item) return fail("Diese Flaschen gibt es nicht mehr.");
  if (item.status !== "given_away") return fail("Diese Flasche ist nicht als verschenkt erfasst.");
  const what = bottlesText(item.quantity);
  return ready(
    {
      title: wineTitle(item.wine, item.vintage_year),
      action: "Verschenken rückgängig",
      changes: [{ label: "Status", before: "verschenkt", after: "ungeöffnet" }],
      notes: [
        `${what}${item.given_to ? ` (an ${item.given_to})` : ""} vom ${date(item.given_at)} ${item.quantity === 1 ? "kommt" : "kommen"} zurück in den Bestand (${item.storage_room ?? "ohne Lagerort"}).`,
      ],
    },
    item.wine_id,
    async () => {
      const { error } = await db.rpc("undo_give_away", { p_item_id: item.id });
      if (error) throw error;
      return `${what} wieder in den Bestand gebucht`;
    },
    item.vintage_year,
  );
}
