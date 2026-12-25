import { saveVintageWindow } from "@/lib/cellar/drink-window";
import { matchProducer } from "@/lib/producers/match";
import { loadProducers } from "@/lib/producers/load";
import "server-only";

// Bearbeiten – ein Modul für App und Bot: prepareEdit prüft eine Bearbeitung gegen den
// aktuellen Stand und liefert „vorher → nachher“; applyEdit prüft nochmals und führt aus.
// Gleiche Prüfungen, gleiche Meldungen. Das Journal (inventory_events) schreibt die DB per
// Trigger – hier entstehen nie eigene Einträge.

import type { PostgrestError } from "@supabase/supabase-js";
import { MAX_WINE_NOTES, cleanNotes } from "./notes";
import type { Database } from "@/lib/database.types";
import { WINE_TYPE_LABELS, asWineType, formatBottleSize, formatMoney, wineTypeLabel, zurichDate, type WineType } from "@/lib/format";
import { formatShares, normalizeGrapeShares, percentSum } from "@/lib/grapes/shares";
import { loadGrapeShares, replaceGrapeShares } from "@/lib/grapes/store";
import { isValidRating, saveRating } from "@/lib/ratings";
import {
  DASH,
  NOTHING,
  clean,
  date,
  diff,
  exact,
  fail,
  loadWine,
  ready,
  show,
  validDate,
  validPrice,
  validYear,
  wineTitle,
  type Db,
  type PreparedEdit,
} from "./helpers";
import { prepareDeleteBottles, prepareDeleteWine } from "./delete";
import { prepareEditGivenAway, prepareGiveAway, prepareUndoGiveAway } from "./give-away";
import { givenBottlesText } from "./give-away-text";
import { prepareTasteProfile } from "./taste";
import { prepareAddEncounter, prepareDeleteEncounter, prepareEncounter, prepareWantToBuy } from "./encounters";
import {
  ROOMS,
  yearText,
  type BatchChanges,
  type Edit,
  type EditChange,
  type EditResult,
  type Room,
  type WineChanges,
} from "./types";

const WINE_TYPES = Object.keys(WINE_TYPE_LABELS) as WineType[];
const money = (v: number | null | undefined) => formatMoney(v, "CHF") ?? DASH;
const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** „in den Weinkeller“ / „ins Wohnzimmer“ */
export const intoRoom = (room: string) => (room === "Wohnzimmer" ? "ins Wohnzimmer" : `in den ${room}`);
const inRoom = (room: string | null) => (room == null ? "ohne Lagerort" : room === "Wohnzimmer" ? "im Wohnzimmer" : `im ${room}`);
const bottles = (n: number) => (n === 1 ? "1 Flasche" : `${n} Flaschen`);

const sameVintage = <Q extends { eq: (c: "vintage_year", v: number) => Q; is: (c: "vintage_year", v: null) => Q }>(
  q: Q,
  year: number | null,
) => (year == null ? q.is("vintage_year", null) : q.eq("vintage_year", year));

// ---------------------------------------------------------------------------
// Laden

export { NOTHING, type PreparedEdit };

async function loadItem(db: Db, itemId: string) {
  const { data, error } = await db
    .from("inventory_items")
    .select(
      "id, wine_id, vintage_year, status, quantity, bottle_size_ml, purchased_at, vendor_id, is_gift, gift_from, purchase_price, regular_price, currency, storage_house, storage_room, storage_compartment, storage_location, drunk_at, price_source, price_note, vintage_rating, vintage_notes, personal_wine_rating, personal_vintage_rating, photo_urls, wine:wines(name, producer), vendor:vendors(name), open:open_bottle_details(fill_level_percent, date_opened)",
    )
    .eq("id", itemId)
    .maybeSingle();
  if (error) throw error;
  return data;
}
type Item = NonNullable<Awaited<ReturnType<typeof loadItem>>>;

function statusText(i: Item) {
  switch (i.status) {
    case "sealed":
      return `${bottles(i.quantity)} ${inRoom(i.storage_room)}`;
    case "open":
      return "offene Flasche";
    case "drunk":
      return "getrunkene Flasche";
    case "given_away":
      return givenBottlesText(i.quantity);
  }
}
const itemTitle = (i: Item) => [wineTitle(i.wine, i.vintage_year), statusText(i)].join(" · ");

// ---------------------------------------------------------------------------
// Wein

async function prepareWine(db: Db, wineId: string, set: WineChanges): Promise<PreparedEdit> {
  const wine = await loadWine(db, wineId);
  if (!wine) return fail("Diesen Wein gibt es nicht mehr.");
  const next = {
    name: set.name === undefined ? wine.name : clean(set.name),
    producer: set.producer === undefined ? wine.producer : clean(set.producer),
    type: set.type === undefined ? asWineType(wine.type) : set.type,
    country: set.country === undefined ? wine.country : clean(set.country),
    region: set.region === undefined ? wine.region : clean(set.region),
    appellation: set.appellation === undefined ? wine.appellation : clean(set.appellation),
    alcohol_content: set.alcohol === undefined ? wine.alcohol_content : set.alcohol,
  };
  const name = next.name;
  // Neuer bzw. geänderter Produzent: gleich wie ein vorhandener (nach Normalisierung) → dessen
  // Schreibweise; nur ähnlich → Hinweis (nicht blockieren).
  const producerNotes: string[] = [];
  if (next.producer && next.producer !== wine.producer) {
    // Ohne die bisherige Angabe dieses Weins (die gilt ja nicht mehr); andere Weine zählen.
    const others = await loadProducers(db);
    const own = others.indexOf(wine.producer ?? "");
    if (own >= 0) others.splice(own, 1);
    const m = matchProducer(next.producer, others);
    if (m.kind === "same") next.producer = m.producer;
    else if (m.kind === "similar") producerNotes.push(similarProducerNote(m.candidates));
  }
  const producer = next.producer;
  if (!name) return fail("Der Name darf nicht leer sein.");
  if (next.type != null && !WINE_TYPES.includes(next.type)) return fail("Unbekannter Weintyp.");
  const alc = next.alcohol_content;
  // Spirituosen bis 100 % vol, Wein höchstens 25 %.
  const maxAlc = next.type === "spirit" ? 100 : 25;
  if (alc != null && !(Number.isFinite(alc) && alc >= 0 && alc <= maxAlc)) return fail(`Alkohol: bitte 0–${maxAlc} % vol.`);

  // Name + Produzent zusammen eindeutig (ohne Produzent: gleicher Name ohne Produzent).
  if (name.toLowerCase() !== wine.name.toLowerCase() || (producer ?? "").toLowerCase() !== (wine.producer ?? "").toLowerCase()) {
    const query = db.from("wines").select("id, name, producer").ilike("name", exact(name)).neq("id", wineId);
    const { data: other, error } = await (producer ? query.ilike("producer", exact(producer)) : query.is("producer", null)).limit(1);
    if (error) throw error;
    if (other?.length) {
      // Nicht zusammenführen – nur melden, mit Verweis auf den bestehenden Wein.
      return fail(
        other[0].producer
          ? `Diesen Wein gibt es schon: „${other[0].name}“ von ${other[0].producer}. Name und Produzent müssen zusammen eindeutig sein – nichts geändert.`
          : `Diesen Wein gibt es schon: „${other[0].name}“ ohne Produzent. Bitte einen Produzenten angeben oder anders benennen – nichts geändert.`,
        { href: `/wein/${other[0].id}`, label: `Zum bestehenden Wein „${wineTitle(other[0])}“` },
      );
    }
  }

  const changes: EditChange[] = [];
  diff(changes, "Name", wine.name, name);
  diff(changes, "Produzent", show(wine.producer), show(producer));
  diff(changes, "Typ", asWineType(wine.type) ? wineTypeLabel(wine.type) : DASH, next.type ? WINE_TYPE_LABELS[next.type] : DASH);
  diff(changes, "Land", show(wine.country), show(next.country));
  diff(changes, "Region", show(wine.region), show(next.region));
  diff(changes, "Appellation", show(wine.appellation), show(next.appellation));
  const pct = (v: number | null) => (v == null ? DASH : `${v.toLocaleString("de-CH")} % vol`);
  diff(changes, "Alkohol", pct(wine.alcohol_content), pct(alc));

  return ready({ title: wineTitle(wine), action: "Wein bearbeiten", changes, notes: producerNotes }, wineId, async () => {
    // Keine Spirituose mehr: Kategorie weg (nur bei Art „spirit“ erlaubt).
    const leavesSpirit = wine.type === "spirit" && next.type !== "spirit";
    const { error } = await db.from("wines").update({ ...next, name, producer, ...(leavesSpirit ? { spirit_category_id: null } : {}) }).eq("id", wineId);
    if (error) throw error;
    return `die Angaben zu ${wineTitle({ name, producer })} gespeichert${producerNotes.length ? ` (${producerNotes.join(" ")})` : ""}`;
  });
}

/** Hinweis bei ähnlichem Produzenten (App und Antoine): nicht blockieren, nur aufmerksam machen. */
export const similarProducerNote = (candidates: string[]) =>
  `Ähnlicher Produzent schon vorhanden: ${candidates.map((c) => `«${c}»`).join(", ")} – falls derselbe, bitte genau so schreiben`;

export { MAX_WINE_NOTES, cleanNotes };

async function prepareWineNotes(db: Db, wineId: string, raw: string | null): Promise<PreparedEdit> {
  const wine = await loadWine(db, wineId);
  if (!wine) return fail("Diesen Wein gibt es nicht mehr.");
  const notes = cleanNotes(raw);
  if ((notes?.length ?? 0) > MAX_WINE_NOTES) return fail(`Die Notizen sind zu lang (höchstens ${MAX_WINE_NOTES.toLocaleString("de-CH")} Zeichen).`);
  const preview = (v: string | null) => (v == null ? DASH : v.length > 60 || v.includes("\n") ? `${v.split("\n")[0].slice(0, 60)} …` : v);
  const changes: EditChange[] = [];
  if ((wine.notes ?? null) !== notes) changes.push({ label: "Notizen", before: preview(wine.notes ?? null), after: preview(notes) });
  return ready({ title: wineTitle(wine), action: "Notizen", changes, notes: [] }, wineId, async () => {
    const { error } = await db.from("wines").update({ notes }).eq("id", wineId);
    if (error) throw error;
    return notes ? "die Notizen gespeichert" : "die Notizen gelöscht";
  });
}

// ---------------------------------------------------------------------------
// Jahrgang

async function vintageExists(db: Db, wineId: string, year: number | null) {
  const [items, vintages] = await Promise.all([
    sameVintage(db.from("inventory_items").select("id", { count: "exact", head: true }).eq("wine_id", wineId), year),
    sameVintage(db.from("wine_vintages").select("id", { count: "exact", head: true }).eq("wine_id", wineId), year),
  ]);
  if (items.error) throw items.error;
  if (vintages.error) throw vintages.error;
  return { items: items.count ?? 0, any: (items.count ?? 0) + (vintages.count ?? 0) > 0 };
}

const vintageRpc = (db: Db, wineId: string, from: number | null, to: number | null, itemId?: string) =>
  db.rpc("change_vintage", {
    p_wine_id: wineId,
    // null = ohne Jahrgang; der generierte Typ kennt die Nullbarkeit nicht.
    p_from: from as number,
    p_to: to as number,
    ...(itemId ? { p_item_id: itemId } : {}),
  });

/** Regel von change_vintage fürs Trinkfenster (als Ganzes aus einer Zeile, bei gleicher Quelle das Ziel). */
const MERGE_WINDOW_NOTE = "Haben beide ein Trinkfenster, gilt das mit der besseren Quelle: von Hand vor Etikett vor Recherche vor Schätzung.";

async function prepareVintage(db: Db, wineId: string, from: number | null, to: number | null): Promise<PreparedEdit> {
  const wine = await loadWine(db, wineId);
  if (!wine) return fail("Diesen Wein gibt es nicht mehr.");
  const invalid = validYear(to);
  if (invalid) return fail(invalid);
  if (from === to) return fail(NOTHING);
  const [source, target] = await Promise.all([vintageExists(db, wineId, from), vintageExists(db, wineId, to)]);
  if (!source.any) return fail(`Den Jahrgang ${yearText(from)} gibt es bei diesem Wein nicht.`);
  const notes = [
    "Alles dieses Jahrgangs zieht mit: Flaschen, Bewertungen, Verkostungen, Trinkfenster, Rebsorten und Fotos.",
    ...(target.any
      ? [
          `Jahrgang ${yearText(to)} gibt es schon – beide werden zusammengeführt. Vorhandene Angaben von ${yearText(to)} bleiben, leere werden ergänzt. ${MERGE_WINDOW_NOTE}`,
        ]
      : []),
  ];
  return ready(
    {
      title: wineTitle(wine),
      action: "Jahrgang ändern",
      changes: [{ label: "Jahrgang", before: yearText(from), after: yearText(to) }],
      notes,
    },
    wineId,
    async () => {
      const { error } = await vintageRpc(db, wineId, from, to);
      if (error) throw error;
      return `den Jahrgang ${yearText(from)} in ${yearText(to)} geändert${target.any ? " und mit dem bestehenden zusammengeführt" : ""}`;
    },
    to,
  );
}

async function prepareDrinkWindow(
  db: Db,
  wineId: string,
  year: number | null,
  from: number | null,
  until: number | null,
  source: "manual" | "research" = "manual",
): Promise<PreparedEdit> {
  const wine = await loadWine(db, wineId);
  if (!wine) return fail("Diesen Wein gibt es nicht mehr.");
  for (const [v, label] of [[from, "Trinkreif ab"], [until, "Trinkreif bis"]] as const) {
    if (v != null && !(Number.isInteger(v) && v >= 1800 && v <= 2200)) return fail(`${label}: bitte eine Jahreszahl.`);
  }
  if (from != null && until != null && from > until) return fail("„Ab“ muss vor „bis“ liegen.");
  if (year != null && from != null && from < year) return fail("Trinkreif ab kann nicht vor dem Jahrgang liegen.");
  const { data: row, error } = await sameVintage(
    db.from("wine_vintages").select("id, drink_from_year, drink_until_year").eq("wine_id", wineId),
    year,
  ).maybeSingle();
  if (error) throw error;
  const changes: EditChange[] = [];
  diff(changes, "Trinkreif ab", show(row?.drink_from_year), show(from));
  diff(changes, "Trinkreif bis", show(row?.drink_until_year), show(until));
  return ready(
    { title: wineTitle(wine, year), action: "Trinkfenster ändern", changes, notes: [] },
    wineId,
    async () => {
      // Von Hand geändert → „manual“ (wird nie automatisch überschrieben); leer → keine Herkunft.
      const empty = from == null && until == null;
      await saveVintageWindow(db, { rowId: row?.id ?? null, wineId, year }, { drink_from_year: from, drink_until_year: until }, empty ? null : source, null);
      return `das Trinkfenster auf ${from ?? "?"}–${until ?? "?"} gesetzt`;
    },
    year,
  );
}

// ---------------------------------------------------------------------------
// Charge

async function findVendor(db: Db, name: string) {
  const { data, error } = await db.from("vendors").select("id, name").ilike("name", exact(name)).limit(1);
  if (error) throw error;
  return data?.[0] ?? null;
}

async function prepareBatch(db: Db, itemId: string, set: BatchChanges): Promise<PreparedEdit> {
  const item = await loadItem(db, itemId);
  if (!item) return fail("Diese Charge gibt es nicht mehr.");
  const changes: EditChange[] = [];
  const notes: string[] = [];
  const update: Database["public"]["Tables"]["inventory_items"]["Update"] = {};

  if (set.quantity !== undefined) {
    if (item.status !== "sealed") return fail("Die Anzahl gibt es nur bei ungeöffneten Flaschen.");
    if (set.quantity === 0) return fail("Für 0 Flaschen bitte die Charge löschen.");
    if (!Number.isInteger(set.quantity) || set.quantity < 1 || set.quantity > 999) return fail("Anzahl: bitte 1–999.");
    diff(changes, "Anzahl", String(item.quantity), String(set.quantity));
    update.quantity = set.quantity;
  }
  if (set.bottleSizeMl !== undefined) {
    if (!Number.isInteger(set.bottleSizeMl) || set.bottleSizeMl < 100 || set.bottleSizeMl > 30_000) {
      return fail("Flaschengrösse: bitte in ml, z. B. 750 oder 1500.");
    }
    diff(changes, "Flaschengrösse", show(formatBottleSize(item.bottle_size_ml ?? 750)), show(formatBottleSize(set.bottleSizeMl)));
    update.bottle_size_ml = set.bottleSizeMl;
  }
  if (set.purchasedAt !== undefined) {
    const invalid = set.purchasedAt && validDate(set.purchasedAt, "Kaufdatum");
    if (invalid) return fail(invalid);
    diff(changes, "Kaufdatum", date(item.purchased_at), date(set.purchasedAt));
    update.purchased_at = set.purchasedAt;
  }
  let newVendor: string | null = null;
  if (set.vendor !== undefined) {
    const name = clean(set.vendor);
    const existing = name ? await findVendor(db, name) : null;
    if (name && !existing) {
      newVendor = name;
      notes.push(`Händler „${name}“ gibt es noch nicht – wird neu angelegt.`);
    }
    diff(changes, "Händler", show(item.vendor?.name), show(existing?.name ?? name));
    update.vendor_id = existing?.id ?? null;
  }
  if (set.isGift !== undefined) {
    diff(changes, "Geschenk", item.is_gift ? "ja" : "nein", set.isGift ? "ja" : "nein");
    update.is_gift = set.isGift;
  }
  // „Geschenk von“: nur mit Geschenk (DB-Check); ohne Häkchen immer leer – auch wenn nur das Häkchen wegfällt.
  const isGift = set.isGift ?? item.is_gift;
  const giftFrom = !isGift ? null : set.giftFrom !== undefined ? clean(set.giftFrom) : item.gift_from;
  if (giftFrom !== (item.gift_from ?? null)) {
    if (giftFrom && giftFrom.length > 120) return fail("Geschenk von: bitte höchstens 120 Zeichen.");
    if (isGift) diff(changes, "Geschenk von", show(item.gift_from), show(giftFrom));
    update.gift_from = giftFrom;
  }
  for (const [key, column, label] of [
    ["purchasePrice", "purchase_price", "Bezahlt"],
    ["regularPrice", "regular_price", "Normalpreis"],
  ] as const) {
    const value = set[key];
    if (value === undefined) continue;
    const invalid = validPrice(value, label);
    if (invalid) return fail(invalid);
    diff(changes, label, money(item[column]), money(value));
    update[column] = value;
  }
  if (!changes.length) return fail(NOTHING);

  return ready({ title: itemTitle(item), action: "Charge bearbeiten", changes, notes }, item.wine_id, async () => {
    if (newVendor) {
      const { data, error } = await db.from("vendors").insert({ name: newVendor }).select("id").single();
      if (error) throw error;
      update.vendor_id = data.id;
    }
    const { error } = await db.from("inventory_items").update(update).eq("id", itemId);
    if (error) throw error;
    return `${changes.map((c) => `${c.label} ${c.after}`).join(", ")} gespeichert`;
  }, item.vintage_year);
}

/** Muss am Ziel gleich sein, damit move_bottles zusammenführt … */
const SAME = ["vintage_year", "bottle_size_ml", "purchase_price", "regular_price", "currency", "purchased_at", "vendor_id", "is_gift", "gift_from"] as const;
/** … und das darf am Ziel nicht fehlen oder anders sein, wenn die Quelle es hat (sonst ginge es verloren). */
const KEEP = ["price_source", "price_note", "vintage_rating", "vintage_notes", "personal_wine_rating", "personal_vintage_rating"] as const;

/** Gibt es am Ziel schon eine gleiche ungeöffnete Charge? Gleiche Bedingungen wie move_bottles (nur für den Hinweis). */
async function sameBatchAt(db: Db, item: Item, house: string, room: Room) {
  const { data, error } = await db
    .from("inventory_items")
    .select(
      "id, vintage_year, bottle_size_ml, purchase_price, regular_price, currency, purchased_at, vendor_id, is_gift, gift_from, price_source, price_note, vintage_rating, vintage_notes, personal_wine_rating, personal_vintage_rating, photo_urls, storage_house, storage_compartment, storage_location",
    )
    .eq("wine_id", item.wine_id)
    .eq("status", "sealed")
    .eq("storage_room", room)
    .neq("id", item.id);
  if (error) throw error;
  return (data ?? []).some(
    (b) =>
      b.storage_house === house &&
      !b.storage_compartment &&
      !b.storage_location &&
      SAME.every((k) => (b[k] ?? null) === (item[k] ?? null)) &&
      KEEP.every((k) => item[k] == null || b[k] === item[k]) &&
      (item.photo_urls ?? []).every((p) => (b.photo_urls ?? []).includes(p)),
  );
}

async function prepareMove(db: Db, itemId: string, room: Room, count?: number): Promise<PreparedEdit> {
  const item = await loadItem(db, itemId);
  if (!item) return fail("Diese Charge gibt es nicht mehr.");
  if (!ROOMS.includes(room)) return fail(`Unbekannter Lagerort. Möglich: ${ROOMS.join(", ")}.`);
  if (item.status === "drunk") return fail("Getrunkene Flaschen haben keinen Lagerort mehr.");
  if (item.status === "given_away") return fail("Verschenkte Flaschen haben keinen Lagerort mehr.");
  if (item.storage_room === room) return fail(`Die Flaschen sind schon ${inRoom(room)}.`);
  const total = item.status === "sealed" ? item.quantity : 1;
  const n = count ?? total;
  if (!Number.isInteger(n) || n < 1 || n > total) return fail(`Anzahl: bitte 1–${total}.`);
  const partial = n < total;
  const house = item.storage_house ?? "Zuhause";
  const notes = partial ? [`${bottles(total - n)} ${total - n === 1 ? "bleibt" : "bleiben"} ${inRoom(item.storage_room)}.`] : [];
  if (item.status === "sealed" && (await sameBatchAt(db, item, house, room))) {
    notes.push(`${inRoom(room).replace(/^./, (c) => c.toUpperCase())} liegt schon eine gleiche Charge – die Flaschen kommen dazu.`);
  }

  return ready(
    {
      title: itemTitle(item),
      action: "Verschieben",
      changes: [
        { label: "Lagerort", before: show(item.storage_room), after: room },
        ...(item.status === "sealed" ? [{ label: "Flaschen", before: String(total), after: partial ? `${n} von ${total}` : String(n) }] : []),
      ],
      notes,
    },
    item.wine_id,
    async () => {
      // Atomar in der DB: ganz oder teilweise, mit Zusammenführen am Ziel und genau einem Journal-Eintrag.
      const { error } = await db.rpc("move_bottles", {
        p_item_id: itemId,
        p_quantity: n,
        p_house: house,
        p_room: room,
      });
      if (error) throw error;
      return `${bottles(n)} ${intoRoom(room)} verschoben`;
    },
    item.vintage_year,
  );
}

async function prepareBatchVintage(db: Db, itemId: string, to: number | null): Promise<PreparedEdit> {
  const item = await loadItem(db, itemId);
  if (!item) return fail("Diese Charge gibt es nicht mehr.");
  const invalid = validYear(to);
  if (invalid) return fail(invalid);
  if (item.vintage_year === to) return fail(NOTHING);
  const target = await vintageExists(db, item.wine_id, to);
  const notes = [
    `Nur diese Charge – Fotos dieser Flasche ziehen mit; Bewertungen und Verkostungen bleiben bei ${yearText(item.vintage_year)}.`,
    ...(target.items ? [`Kommt zum bestehenden Jahrgang ${yearText(to)} dazu.`] : []),
  ];
  return ready(
    {
      title: itemTitle(item),
      action: "Jahrgang dieser Charge ändern",
      changes: [{ label: "Jahrgang", before: yearText(item.vintage_year), after: yearText(to) }],
      notes,
    },
    item.wine_id,
    async () => {
      const { error } = await vintageRpc(db, item.wine_id, item.vintage_year, to, itemId);
      if (error) throw error;
      return `den Jahrgang dieser Charge auf ${yearText(to)} geändert`;
    },
    to,
  );
}

/** Ganze Charge bzw. Flasche löschen – wie „Flaschen löschen“ ohne Anzahl (delete_bottles, Journal „deleted“). */
function prepareDeleteBatch(db: Db, itemId: string): Promise<PreparedEdit> {
  return prepareDeleteBottles(db, itemId);
}

// ---------------------------------------------------------------------------
// Offene und getrunkene Flaschen

async function prepareOpenBottle(db: Db, itemId: string, fill?: number, openedOn?: string): Promise<PreparedEdit> {
  const item = await loadItem(db, itemId);
  if (!item) return fail("Diese Flasche gibt es nicht mehr.");
  if (item.status !== "open") return fail("Diese Flasche ist nicht offen.");
  if (fill !== undefined && !(Number.isInteger(fill) && fill >= 1 && fill <= 100)) {
    return fail(fill === 0 ? "Bei 0 % bitte „Ausgetrunken“ wählen." : "Füllstand: bitte 1–100 %.");
  }
  if (openedOn !== undefined) {
    const invalid = validDate(openedOn, "Geöffnet am");
    if (invalid) return fail(invalid);
  }
  const changes: EditChange[] = [];
  if (fill !== undefined) diff(changes, "Füllstand", `${item.open?.fill_level_percent ?? "?"} %`, `${fill} %`);
  if (openedOn !== undefined) diff(changes, "Geöffnet am", date(item.open?.date_opened), date(openedOn));
  return ready({ title: itemTitle(item), action: "Offene Flasche", changes, notes: [] }, item.wine_id, async () => {
    const { error } = await db.from("open_bottle_details").upsert(
      {
        inventory_item_id: itemId,
        ...(fill !== undefined ? { fill_level_percent: fill } : {}),
        ...(openedOn !== undefined ? { date_opened: openedOn } : {}),
      },
      { onConflict: "inventory_item_id" },
    );
    if (error) throw error;
    return changes.map((c) => `${c.label === "Füllstand" ? "den Füllstand" : "„Geöffnet am“"} auf ${c.after}`).join(" und ") + " gesetzt";
  }, item.vintage_year);
}

async function prepareDrunkBottle(db: Db, itemId: string, drunkOn: string): Promise<PreparedEdit> {
  const item = await loadItem(db, itemId);
  if (!item) return fail("Diese Flasche gibt es nicht mehr.");
  if (item.status !== "drunk") return fail("Diese Flasche ist nicht als getrunken erfasst.");
  const invalid = validDate(drunkOn, "Getrunken am");
  if (invalid) return fail(invalid);
  const changes: EditChange[] = [];
  diff(changes, "Getrunken am", date(zurichDate(item.drunk_at)), date(drunkOn));
  return ready({ title: itemTitle(item), action: "Getrunkene Flasche", changes, notes: [] }, item.wine_id, async () => {
    // Mittag UTC: bleibt in Europe/Zurich sicher derselbe Tag.
    const { error } = await db.from("inventory_items").update({ drunk_at: `${drunkOn}T12:00:00Z` }).eq("id", itemId);
    if (error) throw error;
    return `„Getrunken am“ auf ${date(drunkOn)} gesetzt`;
  }, item.vintage_year);
}

async function prepareReopen(db: Db, itemId: string, fill: number): Promise<PreparedEdit> {
  const item = await loadItem(db, itemId);
  if (!item) return fail("Diese Flasche gibt es nicht mehr.");
  if (item.status !== "drunk") return fail("Diese Flasche ist nicht als getrunken erfasst.");
  if (!(Number.isInteger(fill) && fill >= 1 && fill <= 100)) return fail("Füllstand: bitte 1–100 %.");
  return ready(
    {
      title: itemTitle(item),
      action: "Zurück auf offen",
      changes: [
        { label: "Status", before: "getrunken", after: "offen" },
        { label: "Füllstand", before: `${item.open?.fill_level_percent ?? 0} %`, after: `${fill} %` },
      ],
      notes: [],
    },
    item.wine_id,
    async () => {
      const { data, error } = await db.from("inventory_items").update({ status: "open" }).eq("id", itemId).eq("status", "drunk").select("id");
      if (error) throw error;
      if (!data?.length) throw new Error("Die Flasche ist nicht mehr als getrunken erfasst.");
      const { error: fillError } = await db
        .from("open_bottle_details")
        .upsert({ inventory_item_id: itemId, fill_level_percent: fill }, { onConflict: "inventory_item_id" });
      if (fillError) throw fillError;
      return `die Flasche wieder auf offen gesetzt (${fill} %)`;
    },
    item.vintage_year,
  );
}

// ---------------------------------------------------------------------------
// Rebsorten, Bewertungen, Verkostungen

async function prepareGrapes(db: Db, edit: Extract<Edit, { kind: "grapes" }>): Promise<PreparedEdit> {
  const wine = await loadWine(db, edit.wineId);
  if (!wine) return fail("Diesen Wein gibt es nicht mehr.");
  for (const s of edit.shares) {
    if (!clean(s.grape)) return fail("Bitte bei jedem Anteil auch die Rebsorte angeben.");
    if (s.percent != null && !(Number.isFinite(s.percent) && s.percent > 0 && s.percent <= 100)) {
      return fail(`Ungültiger Anteil bei ${s.grape} (1–100 %).`);
    }
  }
  if (percentSum(edit.shares) > 100.5) {
    return fail(`Die Anteile ergeben ${percentSum(edit.shares).toLocaleString("de-CH")} % – höchstens 100 %.`);
  }
  const shares = normalizeGrapeShares(edit.shares);
  const current = await loadGrapeShares(db, edit.wineId, edit.year);
  const before = current && current.vintageYear === edit.year ? formatShares(current.shares) : "";
  const changes: EditChange[] = [];
  diff(changes, "Rebsorten", before || DASH, formatShares(shares) || DASH);
  return ready(
    {
      title: wineTitle(wine, edit.year),
      action: "Rebsorten ändern",
      changes,
      notes: edit.year == null ? ["Gilt für alle Jahrgänge ohne eigene Angaben."] : [],
    },
    edit.wineId,
    async () => {
      // Von Hand: manual; übernommener Recherche-Vorschlag: research (über replace_grape_shares).
      await replaceGrapeShares(db, { wineId: edit.wineId, vintageYear: edit.year, shares, source: edit.source ?? "manual", keepManual: false });
      return `die Rebsorten gespeichert (${formatShares(shares) || "keine"})`;
    },
    edit.year,
  );
}

async function prepareRating(db: Db, edit: Extract<Edit, { kind: "rating" }>): Promise<PreparedEdit> {
  const [wine, { data: person, error: pErr }] = await Promise.all([
    loadWine(db, edit.wineId),
    db.from("persons").select("id, name").eq("id", edit.personId).maybeSingle(),
  ]);
  if (pErr) throw pErr;
  if (!wine) return fail("Diesen Wein gibt es nicht mehr.");
  if (!person) return fail("Diese Person gibt es nicht.");
  if (edit.rating != null && !isValidRating(edit.rating)) return fail("Bewertung: 0–5 Sterne in halben Schritten.");
  const { data: rows, error } = await sameVintage(
    db.from("wine_ratings").select("id, rating, rated_at").eq("wine_id", edit.wineId).eq("person_id", edit.personId),
    edit.year,
  ).order("rated_at", { ascending: false });
  if (error) throw error;
  const latest = rows?.[0]?.rating ?? null;
  const stars = (v: number | null) => (v == null ? DASH : `${v.toLocaleString("de-CH")} ★`);
  const label = `Bewertung ${person.name}`;

  if (edit.rating == null) {
    if (!rows?.length) return fail(`${person.name} hat diesen Jahrgang noch nicht bewertet.`);
    return ready(
      {
        title: wineTitle(wine, edit.year),
        action: "Bewertung löschen",
        changes: [{ label, before: stars(latest), after: "gelöscht" }],
        notes: rows.length > 1 ? [`Auch die ${rows.length - 1} früheren Bewertungen (Verlauf) werden gelöscht.`] : [],
      },
      edit.wineId,
      async () => {
        const { error: delError } = await db.from("wine_ratings").delete().in("id", rows.map((r) => r.id));
        if (delError) throw delError;
        return `die Bewertung von ${person.name} gelöscht`;
      },
      edit.year,
    );
  }
  const changes: EditChange[] = [];
  diff(changes, label, stars(latest), stars(edit.rating));
  return ready({ title: wineTitle(wine, edit.year), action: "Bewertung", changes, notes: [] }, edit.wineId, async () => {
    await saveRating(db, { wineId: edit.wineId, vintageYear: edit.year, itemId: edit.itemId ?? null }, person.id, edit.rating);
    return `die Bewertung von ${person.name} auf ${stars(edit.rating)} gesetzt`;
  }, edit.year);
}

async function loadTasting(db: Db, tastingId: string) {
  const { data, error } = await db
    .from("wine_tastings")
    .select("id, wine_id, vintage_year, tasted_at, notes, quality_level, person_id, person:persons(name), wine:wines(name, producer)")
    .eq("id", tastingId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

async function prepareTasting(db: Db, edit: Extract<Edit, { kind: "tasting" }>): Promise<PreparedEdit> {
  const t = await loadTasting(db, edit.tastingId);
  if (!t) return fail("Diese Verkostung gibt es nicht mehr.");
  const update: Database["public"]["Tables"]["wine_tastings"]["Update"] = {};
  const changes: EditChange[] = [];
  if (edit.set.tastedOn !== undefined) {
    const invalid = validDate(edit.set.tastedOn, "Verkostet am");
    if (invalid) return fail(invalid);
    diff(changes, "Verkostet am", date(t.tasted_at), date(edit.set.tastedOn));
    update.tasted_at = edit.set.tastedOn;
  }
  if (edit.set.personId !== undefined) {
    let name: string | null = null;
    if (edit.set.personId) {
      const { data: p, error } = await db.from("persons").select("name").eq("id", edit.set.personId).maybeSingle();
      if (error) throw error;
      if (!p) return fail("Diese Person gibt es nicht.");
      name = p.name;
    }
    diff(changes, "Person", show(t.person?.name), show(name));
    update.person_id = edit.set.personId;
  }
  if (edit.set.notes !== undefined) {
    const notes = clean(edit.set.notes);
    diff(changes, "Notizen", show(t.notes), show(notes));
    update.notes = notes;
  }
  const title = `Verkostung ${wineTitle(t.wine, t.vintage_year)} vom ${date(t.tasted_at)}`;
  return ready({ title, action: "Verkostung bearbeiten", changes, notes: [] }, t.wine_id, async () => {
    const { error } = await db.from("wine_tastings").update(update).eq("id", t.id);
    if (error) throw error;
    return "die Verkostung gespeichert";
  }, t.vintage_year);
}

async function prepareDeleteTasting(db: Db, tastingId: string): Promise<PreparedEdit> {
  const t = await loadTasting(db, tastingId);
  if (!t) return fail("Diese Verkostung gibt es nicht mehr.");
  return ready(
    {
      title: `${wineTitle(t.wine, t.vintage_year)} vom ${date(t.tasted_at)}${t.person ? ` (${t.person.name})` : ""}`,
      action: "Verkostung löschen",
      changes: [],
      notes: [`Wird endgültig gelöscht${t.quality_level ? ` (Qualität: ${t.quality_level})` : ""}.`],
    },
    t.wine_id,
    async () => {
      const { error } = await db.from("wine_tastings").delete().eq("id", t.id);
      if (error) throw error;
      return "die Verkostung gelöscht";
    },
    t.vintage_year,
  );
}

// ---------------------------------------------------------------------------
// Einstieg

/** Prüft eine Bearbeitung gegen den aktuellen Stand und beschreibt sie (ändert noch nichts). */
export async function prepareEdit(db: Db, edit: Edit): Promise<PreparedEdit> {
  switch (edit.kind) {
    case "wine":
      return prepareWine(db, edit.wineId, edit.set);
    case "wineNotes":
      return prepareWineNotes(db, edit.wineId, edit.notes);
    case "vintage":
      return prepareVintage(db, edit.wineId, edit.from, edit.to);
    case "drinkWindow":
      return prepareDrinkWindow(db, edit.wineId, edit.year, edit.from, edit.until, edit.source ?? "manual");
    case "batch":
      return prepareBatch(db, edit.itemId, edit.set);
    case "move":
      return prepareMove(db, edit.itemId, edit.room, edit.count);
    case "batchVintage":
      return prepareBatchVintage(db, edit.itemId, edit.to);
    case "deleteBatch":
      return prepareDeleteBatch(db, edit.itemId);
    case "openBottle":
      return prepareOpenBottle(db, edit.itemId, edit.fill, edit.openedOn);
    case "drunkBottle":
      return prepareDrunkBottle(db, edit.itemId, edit.drunkOn);
    case "reopen":
      return prepareReopen(db, edit.itemId, edit.fill);
    case "giveAway":
      return prepareGiveAway(db, edit);
    case "editGivenAway":
      return prepareEditGivenAway(db, edit);
    case "undoGiveAway":
      return prepareUndoGiveAway(db, edit.itemId);
    case "grapes":
      return prepareGrapes(db, edit);
    case "rating":
      return prepareRating(db, edit);
    case "tasting":
      return prepareTasting(db, edit);
    case "deleteTasting":
      return prepareDeleteTasting(db, edit.tastingId);
    case "deleteBottles":
      return prepareDeleteBottles(db, edit.itemId, edit.count);
    case "deleteWine":
      return prepareDeleteWine(db, edit.wineId, edit.confirmName);
    case "addEncounter":
      return prepareAddEncounter(db, edit);
    case "encounter":
      return prepareEncounter(db, edit);
    case "deleteEncounter":
      return prepareDeleteEncounter(db, edit.encounterId);
    case "wantToBuy":
      return prepareWantToBuy(db, edit.wineId, edit.value);
    case "tasteProfile":
      return prepareTasteProfile(db, edit);
  }
}

function errorText(error: unknown) {
  const code = (error as PostgrestError | null)?.code;
  if (code === "23505") return "Das gibt es schon (gleicher Name) – nichts geändert.";
  if (code === "42501") return "Keine Berechtigung – nichts geändert.";
  if (code === "22023") return "Ungültiger Wert – nichts geändert.";
  if (code === "P0002") return "Das passt nicht mehr zum aktuellen Stand – nichts geändert.";
  return "Das hat leider nicht geklappt – ich habe nichts geändert.";
}

/**
 * Prüft (nochmals, mit dem aktuellen Stand) und führt aus. `message` passt für die App
 * („2 Flaschen ins Wohnzimmer verschoben.“), `done` für den Bot („Ich habe … “).
 */
export async function applyEdit(db: Db, edit: Edit): Promise<EditResult & { done?: string }> {
  try {
    const prepared = await prepareEdit(db, edit);
    if (!prepared.ok) return prepared;
    const done = await prepared.run();
    return { ok: true, message: `${capitalize(done)}.`, done, wineId: prepared.wineId, year: prepared.year };
  } catch (error) {
    console.error("edit failed", edit.kind, error);
    return { ok: false, error: errorText(error) };
  }
}

/**
 * Mehrere Bearbeitungen nacheinander (z. B. ein Chargen-Formular: Angaben, Lagerort,
 * Jahrgang). Jede wird erst unmittelbar vor dem Ausführen geprüft; unveränderte fallen weg.
 */
export async function applyEdits(db: Db, edits: Edit[]): Promise<EditResult> {
  const done: string[] = [];
  let last: EditResult | null = null;
  for (const edit of edits) {
    const result = await applyEdit(db, edit);
    if (!result.ok && result.error === NOTHING) continue;
    if (!result.ok) {
      return done.length ? { ok: false, error: `${capitalize(done.join(", "))} – aber: ${result.error}`, ...(result.link ? { link: result.link } : {}) } : result;
    }
    done.push(result.done ?? result.message);
    last = result;
  }
  if (!last?.ok) return { ok: false, error: NOTHING };
  return { ...last, message: `${capitalize(done.join(", "))}.` };
}
