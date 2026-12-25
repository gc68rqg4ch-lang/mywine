import "server-only";

import { startDocumentWait } from "@/lib/ingest/document";
import { staleMessage } from "./ttl";
import { tasteLine } from "@/lib/taste/profile";
import { loadTasteProfile } from "@/lib/taste/store";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  DRINK_STATUS_LABELS,
  DRINK_STATUS_ORDER,
  currentYear,
  drinkStatus,
  drinkWindowLabel,
  formatVintages,
  type DrinkStatus,
} from "@/lib/cellar/overview";
import { asWineType, daysSince, formatBottleSize, formatDate, formatMoney, todayIso, wineName, zurichDate } from "@/lib/format";
import { keepLine, keepStatus, keepUntil, shortDate } from "@/lib/fortified/keep";
import { spiritOpenNote } from "@/lib/spirits/tag";
import { loadOpenKeep } from "@/lib/fortified/store";
import type { AdminClient } from "@/lib/supabase/admin";
import { answerCallback, editMessage, escapeHtml, sendMessage, tg } from "@/lib/telegram/api";
import { appBaseUrl } from "@/lib/telegram/config";
import type { TgCallbackQuery, TgInlineButton, TgInlineKeyboard } from "@/lib/telegram/types";
import { createAdminClient } from "@/lib/supabase/admin";
import { formatShares } from "@/lib/grapes/shares";
import { loadGrapeShares } from "@/lib/grapes/store";
import { documentNames } from "@/lib/media/documents";
import { countPendingSuggestions } from "@/lib/research/suggestions";
import { wineHref } from "@/lib/cellar/wine-page";
import { currentScore, normalizeData } from "@/lib/tasting/sat";
import { wineDetailsText, type WineDetails } from "./details";
import { T } from "@/lib/bot/texts";
import { encounterSummary, loadWineEncounters } from "@/lib/edit/encounters";
import { discardAttach, startAttach } from "@/lib/ingest/attach";
import { startDescribe } from "@/lib/ingest/flow";
import { DESCRIBE_TEXT, cancelKeyboard } from "@/lib/ingest/messages";
import { editAreaText, editContextNote } from "./edit-menu";
import { startBotResearch } from "./research";
import { executeProposal } from "./execute";
import { editQuestion, proposalKeyboard, storeEditProposal } from "./edits";
import { prepareEdit } from "@/lib/edit/edit";
import { givenLine, givenSentence } from "@/lib/edit/give-away-text";
import { startGiveAway } from "./give-away";
import type { Edit } from "@/lib/edit/types";
import { appendHistory } from "./history";
import {
  EDIT_AREAS,
  FILL_STEPS,
  MAIN_KEYBOARD,
  PAGE_SIZE,
  TYPE_CODES,
  backRow,
  btn,
  daysLabel,
  decodeMenu,
  formatStars,
  onPage,
  openBottleLine,
  clampOffset,
  pageLabel,
  pageNav,
  ratingKeyboard,
  shortNames,
  typeCode,
  typeEmoji,
  typeInfo,
  uniqueNames,
  type EditArea,
  type ListRef,
  type MenuAction,
  type OpenBottleRow,
  type Subject,
  type TypeCode,
} from "./menu-view";
import { encodeProposal, fillAfterGlasses, personKey } from "./proposals";
import { undoOpenCheck, undoOpenQuestion } from "@/lib/cellar/undo-open";
import { startTelling, tastingStartScreen } from "./tasting";
import { loadSpirits } from "@/lib/spirits/load";
import { alreadyOpenQuestion, openBottlesOfWine } from "@/lib/cellar/open-bottles";
import { spiritDetailLines } from "@/lib/spirits/categories";
import { loadCellar } from "./tools";

type Screen = { text: string; keyboard: TgInlineKeyboard };

const e = escapeHtml;
const withStatus = (status: string | undefined, text: string) => (status ? `${e(status)}\n\n${text}` : text);
const yearLabel = (year: number | null) => (year == null ? "o. J." : String(year));
const winesLabel = (n: number) => (n === 1 ? "1 Wein" : `${n} Weine`);

function appButton(path: string): TgInlineButton[][] {
  const base = appBaseUrl();
  return base ? [[{ text: "📱 In der App öffnen", url: `${base}${path}` }]] : [];
}

// ---------------------------------------------------------------------------
// Daten

async function loadOpenBottles(db: AdminClient): Promise<OpenBottleRow[]> {
  const { data, error } = await db
    .from("cellar_overview")
    .select("inventory_item_id, wine_id, producer, name, vintage_year, type, fill_level_percent, date_opened, storage_room")
    .eq("status", "open")
    .order("date_opened", { ascending: true, nullsFirst: false });
  if (error) throw error;
  // Offene Spirituosen bleiben im Bestand – hier nur Wein.
  const rows = (data ?? []).filter((r) => r.inventory_item_id && r.wine_id && r.type !== "spirit");
  // Likörweine: „offen gut bis …“.
  const keep = await loadOpenKeep(db, rows.filter((r) => r.type === "fortified").map((r) => r.wine_id!));
  const today = todayIso();
  return rows
    .map((r) => ({
      itemId: r.inventory_item_id!,
      wineId: r.wine_id!,
      producer: r.producer ?? null,
      name: r.name ?? "",
      year: r.vintage_year,
      type: r.type,
      fill: r.fill_level_percent,
      days: daysSince(r.date_opened),
      room: r.storage_room,
      keep: r.type === "fortified" ? keepLine(keepStatus(r.date_opened, keep.get(r.wine_id!)?.days, today)) : null,
    }));
}

async function loadItem(db: AdminClient, itemId: string) {
  const { data, error } = await db
    .from("cellar_overview")
    .select("inventory_item_id, wine_id, producer, name, vintage_year, type, status, fill_level_percent, date_opened, bottle_size_ml, quantity, given_at, given_to")
    .eq("inventory_item_id", itemId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

async function ratingsLine(db: AdminClient, wineId: string, year: number | null) {
  let q = db.from("latest_wine_ratings").select("person_id, rating").eq("wine_id", wineId);
  q = year == null ? q.is("vintage_year", null) : q.eq("vintage_year", year);
  const [{ data: persons, error: pErr }, { data: ratings, error: rErr }] = await Promise.all([
    db.from("persons").select("id, name").order("sort_order"),
    q,
  ]);
  if (pErr) throw pErr;
  if (rErr) throw rErr;
  const list = persons ?? [];
  const line = list
    .map((p) => {
      const r = ratings?.find((x) => x.person_id === p.id)?.rating;
      return `${p.name} ${r != null ? `${formatStars(r)} ★` : "–"}`;
    })
    .join(" · ");
  return { persons: list, line: list.length ? `⭐ ${line}` : "" };
}

/** Wer gerade tippt (für „⭐ Bewerten“ = eigene Bewertung); gesetzt in screenFor(). */
const actorContext = new AsyncLocalStorage<MenuActor | null>();
export type MenuActor = { personId: string | null; name: string };

function ratingButtons(persons: { id: string; name: string }[], subject: Subject, back: ListRef) {
  const actor = actorContext.getStore();
  const own = persons.find((p) => p.id === actor?.personId);
  const picker = (p: { id: string }) => ({ op: "ratePicker", subject, personKey: personKey(p.id), back }) as const;
  if (!own) return persons.length ? [persons.map((p) => btn(`⭐ Bewertung ${p.name}`, picker(p)))] : [];
  return [[btn("⭐ Bewerten", picker(own)), ...persons.filter((p) => p !== own).map((p) => btn(`⭐ für ${p.name}`, picker(p)))]];
}

// ---------------------------------------------------------------------------
// Listen

async function openListScreen(db: AdminClient, requested: number, status?: string): Promise<Screen> {
  const rows = await loadOpenBottles(db);
  if (!rows.length) return { text: withStatus(status, T.openEmpty), keyboard: { inline_keyboard: [] } };
  const names = shortNames(rows);
  const entries = rows.map((r, i) => ({ row: r, name: names[i] }));
  const offset = clampOffset(requested, entries.length);
  const page = entries.slice(offset, offset + PAGE_SIZE);
  const list: ListRef = { kind: "open" };
  const header = [T.openTitle(rows.length), pageLabel(offset, entries.length)].filter(Boolean).join(" · ");
  return {
    text: withStatus(status, [header, ...page.map((x) => e(openBottleLine(x.row, x.name)))].join("\n")),
    keyboard: {
      inline_keyboard: [
        // „‹ Zurück“ im Flaschen-Menü führt auf genau diese Seite.
        ...page.map((x) => [btn(`${typeEmoji(x.row.type)} ${x.name}`, { op: "item", itemId: x.row.itemId, back: onPage(list, offset) })]),
        ...pageNav(list, offset, entries.length, null),
      ],
    },
  };
}

async function stockScreen(db: AdminClient, status?: string): Promise<Screen> {
  const wines = (await loadCellar(db, null)).filter((w) => w.sealed > 0);
  const counts = new Map<TypeCode, number>();
  for (const w of wines) counts.set(typeCode(w.type), (counts.get(typeCode(w.type)) ?? 0) + w.sealed);
  const codes = TYPE_CODES.filter((c) => counts.get(c));
  const total = wines.reduce((s, w) => s + w.sealed, 0);
  const text = [
    `<b>📦 Bestand</b> · ${total} Fl. · ${winesLabel(wines.length)}`,
    ...codes.map((c) => `${typeInfo(c).emoji} ${typeInfo(c).label} · ${counts.get(c)} Fl.`),
  ].join("\n");
  const buttons = codes.map((c) =>
    btn(`${typeInfo(c).emoji} ${typeInfo(c).label} (${counts.get(c)})`, { op: "list", list: { kind: "type", code: c }, offset: 0 }),
  );
  const rows: TgInlineButton[][] = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  return { text: withStatus(status, wines.length ? text : "📦 Der Bestand ist leer."), keyboard: { inline_keyboard: rows } };
}

async function typeListScreen(db: AdminClient, code: TypeCode, requested: number, status?: string): Promise<Screen> {
  const wines = (await loadCellar(db, null)).filter((w) => w.sealed > 0 && typeCode(w.type) === code);
  const info = typeInfo(code);
  const names = uniqueNames(wines);
  const entries = wines.map((w, i) => ({ wine: w, name: names[i] }));
  const list: ListRef = { kind: "type", code };
  const offset = clampOffset(requested, entries.length);
  const page = entries.slice(offset, offset + PAGE_SIZE);
  const lines = page.map((x) => e(`${info.emoji} ${x.name} ${formatVintages(x.wine.vintages)} · ${x.wine.sealed} Fl.`));
  const total = wines.reduce((s, w) => s + w.sealed, 0);
  const header = [`<b>${info.emoji} ${info.label}</b> · ${total} Fl. · ${winesLabel(wines.length)}`, pageLabel(offset, entries.length)];
  return {
    text: withStatus(status, [header.filter(Boolean).join(" · "), ...lines].join("\n")),
    keyboard: {
      inline_keyboard: [
        ...page.map((x) => [
          btn(`${info.emoji} ${x.name}${x.wine.vintages.length === 1 ? ` ${yearLabel(x.wine.vintages[0])}` : ""}`, {
            op: "wine",
            wineId: x.wine.wine_id,
            // „‹ Zurück“ im Wein-Menü führt auf genau diese Seite.
            back: onPage(list, offset),
          }),
        ]),
        ...pageNav(list, offset, entries.length, { kind: "stock" }),
      ],
    },
  };
}

// Gleiche Einteilung wie die Gruppierung „Trinkreife“ in der App (5 Stufen aus dem Trinkfenster).
const READY_EMOJI: Record<DrinkStatus, string> = { overdue: "⚠️", now: "⏰", ready: "✅", wait: "⏳", unknown: "❔" };

type ReadyEntry = { wineId: string; type: OpenBottleRow["type"]; producer: string | null; name: string; year: number | null; status: DrinkStatus; window: string; sealed: number };

/** Ungeöffnete Flaschen je Wein und Jahrgang mit ihrer Stufe. */
async function readyEntries(db: AdminClient): Promise<ReadyEntry[]> {
  const entries: ReadyEntry[] = [];
  for (const w of await loadCellar(db, null)) {
    // Trinkreife nur für Wein – Spirituosen haben kein Trinkfenster.
    if (w.type === "spirit") continue;
    for (const r of w.rows) {
      if (r.sealed === 0) continue;
      entries.push({
        wineId: w.wine_id,
        type: w.type,
        producer: w.producer,
        name: w.name,
        year: r.vintage_year,
        status: r.drink_status,
        window: drinkWindowLabel(r.drink_from_year, r.drink_until_year) ?? "",
        sealed: r.sealed,
      });
    }
  }
  return entries;
}

const bottles = (list: { sealed: number }[]) => list.reduce((s, x) => s + x.sealed, 0);
const stageLabel = (s: DrinkStatus) => `${READY_EMOJI[s]} ${DRINK_STATUS_LABELS[s]}`;

/** Zwei Knöpfe pro Zeile. */
const pairs = (buttons: TgInlineButton[]) => {
  const rows: TgInlineButton[][] = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  return rows;
};

/** ⏰ Trinkreif, Schritt 1: nur die Stufen mit Anzahl Flaschen (leere fehlen). */
async function readyScreen(db: AdminClient, status?: string): Promise<Screen> {
  const entries = await readyEntries(db);
  if (!entries.length) return { text: withStatus(status, T.readyEmpty), keyboard: { inline_keyboard: [] } };
  const stages = DRINK_STATUS_ORDER.filter((s) => entries.some((x) => x.status === s));
  return {
    text: withStatus(status, T.readyIntro(bottles(entries))),
    keyboard: {
      inline_keyboard: stages.map((s) => [
        btn(`${stageLabel(s)} (${bottles(entries.filter((x) => x.status === s))} Fl.)`, { op: "list", list: { kind: "readyStatus", status: s }, offset: 0 }),
      ]),
    },
  };
}

/** Schritt 2: Weintypen der Stufe plus „Alle“ (wie im Bestand); bei nur einem Typ direkt die Liste. */
async function readyTypesScreen(db: AdminClient, stage: DrinkStatus, status?: string): Promise<Screen> {
  const entries = (await readyEntries(db)).filter((x) => x.status === stage);
  const codes = TYPE_CODES.filter((c) => entries.some((x) => typeCode(x.type) === c));
  if (codes.length <= 1) return readyListScreen(db, stage, codes[0] ?? "all", 0, status);
  const count = (c: TypeCode) => bottles(entries.filter((x) => typeCode(x.type) === c));
  const all: ListRef = { kind: "readyList", status: stage, code: "all" };
  return {
    text: withStatus(status, [T.readyWhichType(`<b>${stageLabel(stage)}</b>`, bottles(entries)), ...codes.map((c) => `${typeInfo(c).emoji} ${typeInfo(c).label} · ${count(c)} Fl.`)].join("\n")),
    keyboard: {
      inline_keyboard: [
        ...pairs(codes.map((c) => btn(`${typeInfo(c).emoji} ${typeInfo(c).label} (${count(c)})`, { op: "list", list: { kind: "readyList", status: stage, code: c }, offset: 0 }))),
        [btn(`Alle (${bottles(entries)})`, { op: "list", list: all, offset: 0 })],
        [btn("↩︎ Andere Auswahl", { op: "list", list: { kind: "ready" }, offset: 0 })],
      ],
    },
  };
}

/** Schritt 3: Weine der Stufe (eines Typs oder alle), 10 pro Seite, je ein Knopf ins Wein-Menü. */
async function readyListScreen(db: AdminClient, stage: DrinkStatus, code: TypeCode | "all", offset: number, status?: string): Promise<Screen> {
  const all = (await readyEntries(db)).filter((x) => x.status === stage);
  const entries = code === "all" ? all : all.filter((x) => typeCode(x.type) === code);
  const types = new Set(all.map((x) => typeCode(x.type)));
  // „Andere Auswahl“: Typ-Auswahl der Stufe – gab es nur einen Typ, zurück zu den Stufen.
  const choose: ListRef = types.size > 1 ? { kind: "readyStatus", status: stage } : { kind: "ready" };
  const list: ListRef = { kind: "readyList", status: stage, code };
  if (!entries.length) {
    return { text: withStatus(status, T.readyNoneLeft), keyboard: { inline_keyboard: pageNav(list, 0, 0, choose) } };
  }
  const names = shortNames(entries);
  const start = clampOffset(offset, entries.length);
  const page = entries.slice(start, start + PAGE_SIZE);
  const typeTitle = code === "all" ? null : `${typeInfo(code).emoji} ${typeInfo(code).label}`;
  const header = [`<b>${stageLabel(stage)}</b>`, typeTitle, `${bottles(entries)} Fl.`, pageLabel(start, entries.length)].filter(Boolean).join(" · ");
  const lines = page.map((x, i) =>
    e(`${READY_EMOJI[x.status]} ${typeEmoji(x.type)} ${names[start + i]}${x.window ? ` · ${x.window}` : ""} · ${x.sealed} Fl.`),
  );
  return {
    text: withStatus(status, [header, ...lines].join("\n")),
    keyboard: {
      inline_keyboard: [
        ...page.map((x, i) => [
          btn(`${READY_EMOJI[x.status]} ${typeEmoji(x.type)} ${names[start + i]}`, { op: "vintage", wineId: x.wineId, year: x.year, back: onPage(list, start) }),
        ]),
        ...pageNav(list, start, entries.length, choose),
      ],
    },
  };
}

const TASTED_LIMIT = 10;

/** „🍽 Verkostet“: die letzten 10 Einträge (🛒 = Merker „Kaufen?“), je ein Knopf zum Wein. */
export async function tastedListScreen(db: AdminClient, status?: string): Promise<Screen> {
  const { data, error } = await db
    .from("wine_encounters")
    .select("id, wine_id, vintage_year, tasted_on, place:places(name), wine:wines(name, producer, type, want_to_buy)")
    .order("tasted_on", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(TASTED_LIMIT);
  if (error) throw error;
  const rows = data ?? [];
  if (!rows.length) {
    return { text: withStatus(status, "🍽 <b>Verkostet</b>\nNoch keine Einträge. Schick mir ein Foto mit „verkostet“ oder schreib mir, was du probiert hast."), keyboard: { inline_keyboard: [] } };
  }
  const { data: ratings } = await db.from("wine_ratings").select("encounter_id, rating").in("encounter_id", rows.map((r) => r.id));
  const names = shortNames(rows.map((r) => ({ producer: r.wine?.producer ?? null, name: r.wine?.name ?? "", year: r.vintage_year })));
  const label = (r: (typeof rows)[number], i: number) => {
    const stars = (ratings ?? []).filter((x) => x.encounter_id === r.id).map((x) => formatStars(x.rating));
    return [
      `${r.wine?.want_to_buy ? "🛒 " : ""}${typeEmoji(r.wine?.type)} ${names[i]}`,
      formatDate(r.tasted_on),
      r.place?.name,
      stars.length ? `⭐ ${stars.join("/")}` : null,
    ]
      .filter(Boolean)
      .join(" · ");
  };
  return {
    text: withStatus(status, `🍽 <b>Verkostet</b> – die letzten ${rows.length === 1 ? "Eintrag" : `${rows.length} Einträge`}`),
    keyboard: {
      inline_keyboard: rows.map((r, i) => [btn(label(r, i), { op: "vintage", wineId: r.wine_id, year: r.vintage_year, back: { kind: "tasted" } })]),
    },
  };
}

function listScreen(db: AdminClient, list: ListRef, offset: number, status?: string): Promise<Screen> | Screen {
  switch (list.kind) {
    case "open":
      return openListScreen(db, offset, status);
    case "ready":
      return readyScreen(db, status);
    case "readyStatus":
      return readyTypesScreen(db, list.status, status);
    case "readyList":
      return readyListScreen(db, list.status, list.code, offset, status);
    case "stock":
      return stockScreen(db, status);
    case "type":
      return typeListScreen(db, list.code, offset, status);
    case "tasted":
      return tastedListScreen(db, status);
    case "none":
      return { text: e(status ?? "Erledigt."), keyboard: { inline_keyboard: [] } };
  }
}

// ---------------------------------------------------------------------------
// Wein, Jahrgang, offene Flasche

async function wineScreen(db: AdminClient, wineId: string, back: ListRef): Promise<Screen> {
  const wine = (await loadCellar(db, null)).find((w) => w.wine_id === wineId);
  const years = [...new Set((wine?.rows ?? []).filter((r) => r.sealed > 0).map((r) => r.vintage_year))];
  if (!wine || years.length <= 1) return vintageScreen(db, wineId, years[0] ?? wine?.rows[0]?.vintage_year ?? null, back);
  const byYear = (y: number | null) => wine.rows.filter((r) => r.vintage_year === y).reduce((s, r) => s + r.sealed, 0);
  return {
    text: `<b>${typeEmoji(wine.type)} ${e(wineName(wine))}</b>\nWelcher Jahrgang?`,
    keyboard: {
      inline_keyboard: [
        ...years.map((y) => [btn(`${yearLabel(y)} · ${byYear(y)} Fl.`, { op: "vintage", wineId, year: y, back })]),
        ...backRow(back),
      ],
    },
  };
}

async function vintageScreen(db: AdminClient, wineId: string, year: number | null, back: ListRef, status?: string): Promise<Screen> {
  let q = db.from("cellar_wines").select("sealed_bottles, open_bottles, drink_from_year, drink_until_year").eq("wine_id", wineId);
  q = year == null ? q.is("vintage_year", null) : q.eq("vintage_year", year);
  const [{ data: rows, error }, { data: wine, error: wErr }, ratings] = await Promise.all([
    q,
    db.from("wines").select("producer, name, type").eq("id", wineId).maybeSingle(),
    ratingsLine(db, wineId, year),
  ]);
  if (error) throw error;
  if (wErr) throw wErr;
  if (!wine) return { text: "Diesen Wein gibt es nicht mehr.", keyboard: { inline_keyboard: backRow(back) } };

  const sealed = (rows ?? []).reduce((s, r) => s + (r.sealed_bottles ?? 0), 0);
  const open = (rows ?? []).reduce((s, r) => s + (r.open_bottles ?? 0), 0);
  // Spirituose: offene Flaschen bleiben im Bestand („2 Fl. · 1 offen ~40 %“), je eine Taste dazu.
  const spirit = wine?.type === "spirit";
  // Offene Flaschen des Weins (alle Jahrgänge) – ganz oben je eine Taste: ein Glas kommt von dort.
  const openBottles = await openBottlesOfWine(db, wineId);
  const openSpirits = spirit ? openBottles : [];
  const keep = spirit && openSpirits.length ? (await loadOpenKeep(db, [wineId])).get(wineId)?.days : null;
  const drink = rows?.find((r) => r.drink_from_year != null || r.drink_until_year != null);
  const drinkState = drink ? drinkStatus(drink.drink_from_year, drink.drink_until_year, currentYear()) : null;
  const subject: Subject = { kind: "vintage", wineId, year };
  const lines = [
    `<b>${typeEmoji(wine.type)} ${e(wineName(wine))} ${yearLabel(year)}</b>`,
    spirit
      ? sealed + open
        ? [`${sealed + open} Fl.`, spiritOpenNote(sealed + open, openSpirits.length ? { open: openSpirits.length, fill: Math.min(...openSpirits.map((b) => b.fill ?? 100)), dateOpened: null } : undefined)]
            .filter(Boolean)
            .join(" · ")
        : "Keine Flasche mehr im Bestand."
      : sealed || open
        ? [sealed ? `${sealed} Fl. ungeöffnet` : null, open ? `${open} offen` : null].filter(Boolean).join(" · ")
        : "Keine Flasche mehr im Bestand.",
    drink && drinkState
      ? `${READY_EMOJI[drinkState]} ${DRINK_STATUS_LABELS[drinkState]} · ${drinkWindowLabel(drink.drink_from_year, drink.drink_until_year)}`
      : null,
    ratings.line ? e(ratings.line) : null,
  ].filter(Boolean);
  return {
    text: withStatus(status, lines.join("\n")),
    keyboard: {
      inline_keyboard: [
        // Spirituose: je offene Flasche eine Taste (Füllstand, leer); Likör mit „gut bis“.
        ...openSpirits.map((b) => [
          btn(
            `🥃 Offen${b.fill != null ? ` · ${b.fill} %` : ""}${b.dateOpened && keep ? ` · gut bis ${shortDate(keepUntil(b.dateOpened, keep)!)}` : ""}`,
            { op: "item", itemId: b.itemId, back },
          ),
        ]),
        // Wein: je offene Flasche eine Taste (Füllstand, seit wann; anderer Jahrgang dazu).
        ...(spirit
          ? []
          : openBottles.map((b) => [
              btn(
                [`${typeEmoji(wine.type)} Offen`, b.year !== year ? yearLabel(b.year) : null, b.fill != null ? `${b.fill} %` : null, b.dateOpened ? `seit ${shortDate(b.dateOpened)}` : null]
                  .filter(Boolean)
                  .join(" · "),
                { op: "item", itemId: b.itemId, back },
              ),
            ])),
        ...(sealed ? [[btn("🍾 Öffnen", { op: "open", wineId, year, back })], [btn("🎁 Verschenken", { op: "give", subject, back })]] : []),
        ...ratingButtons(ratings.persons, subject, back),
        [btn("📝 Verkostung", { op: "tasting", subject, back }), btn("ℹ️ Details", { op: "details", subject, back })],
        [btn("📷 Foto", { op: "photo", subject, back }), btn("📎 Dokument", { op: "doc", subject, back })],
        [btn("✏️ Bearbeiten", { op: "edit", subject, back })],
        ...appButton(`/wein/${wineId}`),
        ...backRow(back),
      ],
    },
  };
}

type Item = NonNullable<Awaited<ReturnType<typeof loadItem>>>;

function itemHeader(item: Item) {
  return `<b>${typeEmoji(item.type)} ${e(wineName({ producer: item.producer, name: item.name ?? "" }))} ${yearLabel(item.vintage_year)}</b>`;
}

async function itemScreen(db: AdminClient, itemId: string, back: ListRef, status?: string): Promise<Screen> {
  const item = await loadItem(db, itemId);
  if (!item || !item.wine_id) return { text: withStatus(status, "Diese Flasche gibt es nicht mehr."), keyboard: { inline_keyboard: backRow(back) } };
  if (item.status === "sealed") return vintageScreen(db, item.wine_id, item.vintage_year, back, status);
  if (item.status === "given_away") {
    return { text: withStatus(status, `${itemHeader(item)}\n🎁 ${e(givenSentence(item))}`), keyboard: { inline_keyboard: backRow(back) } };
  }
  if (item.status !== "open") {
    return { text: withStatus(status, `${itemHeader(item)}\nAusgetrunken.`), keyboard: { inline_keyboard: backRow(back) } };
  }
  const ratings = await ratingsLine(db, item.wine_id, item.vintage_year);
  const size = item.bottle_size_ml && item.bottle_size_ml !== 750 ? formatBottleSize(item.bottle_size_ml) : null;
  const keep = item.type === "fortified" || item.type === "spirit" ? keepLine(keepStatus(item.date_opened, (await loadOpenKeep(db, [item.wine_id])).get(item.wine_id)?.days, todayIso())) : null;
  const facts = [item.fill_level_percent != null ? `${item.fill_level_percent} %` : null, daysLabel(daysSince(item.date_opened)), size, keep]
    .filter(Boolean)
    .join(" · ");
  const subject: Subject = { kind: "item", itemId };
  // Kürzlich geöffnet, nichts angehängt: „Öffnen rückgängig“ (gleiche Prüfung wie undo_open_bottle).
  const undo = (await undoOpenCheck(db, itemId)).ok;
  return {
    text: withStatus(status, [itemHeader(item), facts, ratings.line ? e(ratings.line) : null].filter(Boolean).join("\n")),
    keyboard: {
      inline_keyboard: [
        [btn("🥃 1 Glas", { op: "glasses", itemId, glasses: 1, back }), btn("🥃🥃 2 Gläser", { op: "glasses", itemId, glasses: 2, back })],
        [btn("Füllstand %", { op: "fillPicker", itemId, back }), btn("✅ Ausgetrunken", { op: "drunkAsk", itemId, back })],
        ...(undo ? [[btn("↩️ Öffnen rückgängig", { op: "undoAsk", itemId, back })]] : []),
        ...ratingButtons(ratings.persons, subject, back),
        [btn("📝 Verkostung", { op: "tasting", subject, back }), btn("ℹ️ Details", { op: "details", subject, back })],
        [btn("📷 Foto", { op: "photo", subject, back }), btn("📎 Dokument", { op: "doc", subject, back })],
        [btn("✏️ Bearbeiten", { op: "edit", subject, back })],
        ...appButton(`/flasche/${itemId}`),
        ...backRow(back),
      ],
    },
  };
}

async function fillPickerScreen(db: AdminClient, itemId: string, back: ListRef): Promise<Screen> {
  const item = await loadItem(db, itemId);
  if (item?.status !== "open") return itemScreen(db, itemId, back);
  const buttons = FILL_STEPS.map((p) => btn(`${p} %`, { op: "fill", itemId, percent: p, back }));
  return {
    text: `${itemHeader(item)}\nJetzt ${item.fill_level_percent ?? "?"} % – neuer Füllstand?`,
    keyboard: {
      inline_keyboard: [buttons.slice(0, 3), buttons.slice(3, 6), buttons.slice(6), [btn("‹ Zurück", { op: "item", itemId, back })]],
    },
  };
}

/**
 * „Öffnen rückgängig“: Rückfrage mit [Ja] (Vorschlag cu:<itemId> – dieselbe Ausführung wie im
 * Chat, mit erneuter Prüfung) und [Nein] (zurück zur Flasche). Geht es nicht mehr: Grund.
 */
async function undoAskScreen(db: AdminClient, itemId: string, back: ListRef): Promise<Screen> {
  const check = await undoOpenCheck(db, itemId);
  if (!check.ok) return itemScreen(db, itemId, back, `⚠️ ${check.text}`);
  return {
    text: `↩️ ${e(undoOpenQuestion(check.item))}`,
    keyboard: {
      inline_keyboard: [[
        { text: "Ja", callback_data: encodeProposal({ kind: "undoOpen", itemId }) },
        btn("Nein", { op: "item", itemId, back }),
      ]],
    },
  };
}
async function drunkAskScreen(db: AdminClient, itemId: string, back: ListRef, note?: string): Promise<Screen> {
  const item = await loadItem(db, itemId);
  if (item?.status !== "open") return itemScreen(db, itemId, back);
  return {
    text: [itemHeader(item), note ? e(note) : null, "Als ausgetrunken markieren?"].filter(Boolean).join("\n"),
    keyboard: {
      inline_keyboard: [[btn("✅ Ja, ausgetrunken", { op: "drunk", itemId, back }), btn("‹ Zurück", { op: "item", itemId, back })]],
    },
  };
}

function subjectAction(subject: Subject, back: ListRef): MenuAction {
  return subject.kind === "item"
    ? { op: "item", itemId: subject.itemId, back }
    : { op: "vintage", wineId: subject.wineId, year: subject.year, back };
}

/** Wein und Jahrgang zu einem Menü-Ziel (Jahrgang oder offene Flasche). */
async function subjectTarget(db: AdminClient, subject: Subject) {
  if (subject.kind === "vintage") return { wineId: subject.wineId, year: subject.year };
  const item = await loadItem(db, subject.itemId);
  return item?.wine_id ? { wineId: item.wine_id, year: item.vintage_year } : null;
}

function subjectScreen(db: AdminClient, subject: Subject, back: ListRef, status?: string) {
  return subject.kind === "item"
    ? itemScreen(db, subject.itemId, back, status)
    : vintageScreen(db, subject.wineId, subject.year, back, status);
}

async function ratePickerScreen(db: AdminClient, subject: Subject, key: string, back: ListRef): Promise<Screen> {
  const { data: persons } = await db.from("persons").select("id, name");
  const person = persons?.find((p) => p.id.startsWith(key));
  const base = await subjectScreen(db, subject, back);
  const header = base.text.split("\n").find((l) => l.startsWith("<b>")) ?? "";
  const actor = actorContext.getStore();
  const forOther = Boolean(actor?.personId && person && person.id !== actor.personId);
  return {
    text: `${header}\n⭐ ${
      forOther
        ? `Bewertung für ${e(person?.name ?? "?")}`
        : actor?.personId && person?.id === actor.personId
          ? "Deine Bewertung"
          : `Bewertung von ${e(person?.name ?? "?")}`
    }?`,
    keyboard: ratingKeyboard(subject, key, back, subjectAction(subject, back), forOther),
  };
}

// ---------------------------------------------------------------------------
// Details

async function loadDetails(db: AdminClient, wineId: string, year: number | null): Promise<WineDetails | null> {
  const sameYear = <Q extends { eq: (c: "vintage_year", v: number) => Q; is: (c: "vintage_year", v: null) => Q }>(q: Q) =>
    year == null ? q.is("vintage_year", null) : q.eq("vintage_year", year);
  const [{ data: wine, error }, grapes, vintage, bottles, ratings, persons, tasting, documents, suggestions] = await Promise.all([
    db.from("wines").select("name, producer, type, country, region, appellation, alcohol_content, grapes, notes").eq("id", wineId).maybeSingle(),
    loadGrapeShares(db, wineId, year),
    // „*“: drink_window_source gibt es erst nach der Migration.
    sameYear(db.from("wine_vintages").select("*").eq("wine_id", wineId)).maybeSingle(),
    sameYear(
      db
        .from("cellar_overview")
        .select("status, quantity, storage_room, bottle_size_ml, fill_level_percent, date_opened, purchase_price, regular_price, currency, given_at, given_to")
        .eq("wine_id", wineId),
    ),
    sameYear(db.from("latest_wine_ratings").select("person_id, rating").eq("wine_id", wineId)),
    db.from("persons").select("id, name").order("sort_order"),
    sameYear(db.from("wine_tastings").select("quality_level, quality_points, sat, tasted_at").eq("wine_id", wineId))
      .order("tasted_at", { ascending: false })
      .limit(1),
    documentNames(db, wineId, year).catch(() => []),
    countPendingSuggestions(db, wineId).catch(() => 0),
  ]);
  const [encounters, taste, spirits] = await Promise.all([
    loadWineEncounters(db, wineId).catch(() => []),
    loadTasteProfile(db, wineId, year).catch(() => null),
    // Spirituose: Kategorie, Alter, Fass, Destilliert, Abgefüllt (vor der Migration leer).
    wine?.type === "spirit" ? loadSpirits(db, [wineId]).catch(() => null) : Promise.resolve(null),
  ]);
  if (error) throw error;
  if (!wine) return null;
  const last = tasting.data?.[0];
  const base = appBaseUrl();
  return {
    name: wine.name,
    producer: wine.producer,
    type: asWineType(wine.type),
    year,
    country: wine.country,
    region: wine.region,
    appellation: wine.appellation,
    alcohol: wine.alcohol_content,
    grapes: grapes?.shares.length ? formatShares(grapes.shares) : wine.grapes.join(", ") || null,
    drinkFrom: vintage.data?.drink_from_year ?? null,
    drinkUntil: vintage.data?.drink_until_year ?? null,
    drinkSource: vintage.data?.drink_window_source ?? null,
    bottles: (bottles.data ?? []).flatMap((b) => (b.status ? [{ ...b, status: b.status, quantity: b.quantity ?? 0 }] : [])),
    ratings: (persons.data ?? []).flatMap((p) => {
      const r = ratings.data?.find((x) => x.person_id === p.id)?.rating;
      return r != null ? [{ person: p.name, rating: r }] : [];
    }),
    lastTasting: last
      ? { quality: last.quality_level, points: last.quality_points ?? currentScore(normalizeData(last.sat, last.tasted_at)) }
      : null,
    appUrl: base ? `${base}${wineHref(wineId, year)}` : null,
    documents,
    suggestions,
    // Letzte Einträge „Verkostet“ (alle Jahrgänge; andere Jahrgänge mit Jahr).
    taste: taste ? tasteLine(taste) : null,
    notes: wine.notes,
    spirit: spirits ? spiritDetailLines(spirits.categories, spirits.fields.get(wineId)) : undefined,
    encounters: encounters
      .slice(0, 3)
      .map((x) => (x.year !== year ? `${x.year ?? "NV"} · ${encounterSummary(x)}` : encounterSummary(x))),
  };
}

/** „ℹ️ Details“: kompakte Übersicht des Jahrgangs, darunter dieselben Knöpfe wie im Wein-Menü. */
async function detailsScreen(db: AdminClient, subject: Subject, back: ListRef): Promise<Screen> {
  const base = await subjectScreen(db, subject, back);
  const target =
    subject.kind === "vintage"
      ? { wineId: subject.wineId, year: subject.year }
      : await loadItem(db, subject.itemId).then((i) => (i?.wine_id ? { wineId: i.wine_id, year: i.vintage_year } : null));
  const details = target ? await loadDetails(db, target.wineId, target.year) : null;
  if (!details) return base;
  const keyboard = base.keyboard.inline_keyboard.map((row) =>
    row.map((b) => (b.text === "ℹ️ Details" ? btn("ℹ️ Weniger", subjectAction(subject, back)) : b)),
  );
  return { text: wineDetailsText(details), keyboard: { inline_keyboard: keyboard } };
}

// ---------------------------------------------------------------------------
// Öffnen

async function sealedBatches(db: AdminClient, wineId: string, year: number | null) {
  let q = db
    .from("inventory_items")
    .select("id, quantity, bottle_size_ml, storage_room, storage_house, purchased_at")
    .eq("wine_id", wineId)
    .eq("status", "sealed")
    .gt("quantity", 0);
  q = year == null ? q.is("vintage_year", null) : q.eq("vintage_year", year);
  const { data, error } = await q.order("purchased_at", { ascending: true, nullsFirst: true });
  if (error) throw error;
  // Pro Lagerort und Grösse die älteste Charge zuerst.
  const groups = new Map<string, { batchId: string; label: string; bottles: number }>();
  for (const b of data ?? []) {
    const size = b.bottle_size_ml ?? 750;
    const key = `${b.storage_house ?? ""}|${b.storage_room ?? ""}|${size}`;
    const g = groups.get(key);
    if (g) g.bottles += b.quantity;
    else {
      groups.set(key, {
        batchId: b.id,
        label: [b.storage_room ?? "ohne Lagerort", size !== 750 ? formatBottleSize(size) : null].filter(Boolean).join(" · "),
        bottles: b.quantity,
      });
    }
  }
  return [...groups.values()];
}

async function openBatch(db: AdminClient, batchId: string, back: ListRef): Promise<Screen> {
  const result = await executeProposal(db, { kind: "open", itemId: batchId });
  if (!result.ok || !result.itemId) return { text: e(result.text), keyboard: { inline_keyboard: backRow(back) } };
  return itemScreen(db, result.itemId, back, "✅ Geöffnet.");
}

/**
 * Wein-Menü direkt unter der Bestätigung einer Erfassung: dieselben Knöpfe wie beim
 * Jahrgang, „Öffnen“ aber mit der eben gespeicherten Charge vorausgewählt (open_bottle
 * wie im normalen Menü).
 */
export async function savedWineKeyboard(
  db: AdminClient,
  target: { wineId: string; year: number | null; itemId: string },
  actor: MenuActor | null,
): Promise<TgInlineKeyboard> {
  const [screen, alreadyOpen] = await Promise.all([
    actorContext.run(actor, () => vintageScreen(db, target.wineId, target.year, { kind: "none" })),
    openBottlesOfWine(db, target.wineId),
  ]);
  // Schon eine Flasche des Weins offen (Wein wie Spirituose): „Öffnen“ fragt erst nach – nicht direkt die Charge öffnen.
  if (alreadyOpen.length) return screen.keyboard;
  const open = btn("🍾 Öffnen", { op: "openBatch", batchId: target.itemId, back: { kind: "none" } });
  const rows = screen.keyboard.inline_keyboard.filter((row) => !row.some((b) => b.text === "🍾 Öffnen"));
  return { inline_keyboard: [[open], ...rows] };
}

// ---------------------------------------------------------------------------
// Einstieg

/** Buttons beanspruchen (vor Aktionen): ein zweiter, gleichzeitiger Klick läuft so nicht doppelt. */
async function claim(chatId: number, messageId: number) {
  return tg("editMessageReplyMarkup", { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } }).then(
    () => true,
    () => false,
  );
}

// ---------------------------------------------------------------------------
// 🗑 Löschen (unter ✏️ Bearbeiten): Position → Anzahl → Rückfrage mit „🗑 Löschen“ / „Abbrechen“

const POSITION_LABEL = { sealed: "Charge", open: "Offen", drunk: "Getrunken", given_away: "Verschenkt" } as const;
const MAX_COUNT_BUTTONS = 6;

async function deleteBottlesScreen(db: AdminClient, subject: Subject, back: ListRef): Promise<Screen> {
  const target = await subjectTarget(db, subject);
  if (!target) return subjectScreen(db, subject, back, "Wein nicht gefunden.");
  const base = await subjectScreen(db, subject, back);
  const header = base.text.split("\n").find((l) => l.startsWith("<b>")) ?? "";
  let q = db.from("inventory_items").select("id, status, quantity, storage_room, drunk_at, given_at, given_to").eq("wine_id", target.wineId);
  q = target.year == null ? q.is("vintage_year", null) : q.eq("vintage_year", target.year);
  const { data, error } = await q.order("status");
  if (error) throw error;
  const items = data ?? [];
  const label = (i: (typeof items)[number]) =>
    [
      POSITION_LABEL[i.status],
      i.status === "sealed" ? `${i.quantity} Fl.` : null,
      i.status === "given_away"
        ? givenLine(i)
        : i.status === "drunk"
          ? (formatDate(zurichDate(i.drunk_at)) ?? "ohne Datum")
          : (i.storage_room ?? "ohne Lagerort"),
    ]
      .filter(Boolean)
      .join(" · ");
  return {
    text: `${header}\n🗑 <b>Flaschen löschen</b> – welche? (falsch erfasst, nicht getrunken)${items.length ? "" : "\nKeine Flaschen dieses Jahrgangs."}`,
    keyboard: {
      inline_keyboard: [
        ...items.map((i) => [btn(label(i), { op: "delCount", itemId: i.id, count: null, back })]),
        [btn("‹ Zurück", { op: "edit", subject, back })],
      ],
    },
  };
}

async function deleteCountScreen(db: AdminClient, chatId: number, itemId: string, count: number | null, back: ListRef): Promise<Screen> {
  const { data: item, error } = await db
    .from("inventory_items")
    .select("id, wine_id, vintage_year, status, quantity, storage_room, drunk_at")
    .eq("id", itemId)
    .maybeSingle();
  if (error) throw error;
  const subject: Subject | null = item ? { kind: "vintage", wineId: item.wine_id, year: item.vintage_year } : null;
  if (!item || !subject) return { text: "Diese Flaschen gibt es nicht mehr.", keyboard: { inline_keyboard: backRow(back) } };
  // Mehr als eine Flasche: zuerst die Anzahl wählen.
  if (count == null && item.quantity > 1) {
    const n = Math.min(item.quantity, MAX_COUNT_BUTTONS);
    const numbers = Array.from({ length: n }, (_, i) => i + 1).filter((c) => c < item.quantity);
    return {
      text: `🗑 Wie viele Flaschen löschen? (${item.quantity} in dieser ${item.status === "sealed" ? "Charge" : "Position"})`,
      keyboard: {
        inline_keyboard: [
          numbers.map((c) => btn(String(c), { op: "delCount", itemId, count: c, back })),
          [btn(`Alle ${item.quantity}`, { op: "delCount", itemId, count: item.quantity, back })],
          [btn("‹ Zurück", { op: "delBottles", subject, back })],
        ],
      },
    };
  }
  const edit: Edit = { kind: "deleteBottles", itemId, count: count ?? item.quantity };
  const prepared = await prepareEdit(db, edit);
  if (!prepared.ok) return { text: `⚠️ ${e(prepared.error)}`, keyboard: { inline_keyboard: [[btn("‹ Zurück", { op: "delBottles", subject, back })]] } };
  const jobId = await storeEditProposal(db, chatId, edit, prepared.preview);
  return {
    text: editQuestion(prepared.preview, edit),
    keyboard: { inline_keyboard: [...proposalKeyboard(jobId, edit).inline_keyboard, [btn("‹ Zurück", { op: "delBottles", subject, back })]] },
  };
}

// ---------------------------------------------------------------------------
// 🎁 Verschenken: Charge (nur bei mehreren) → Anzahl (nur bei mehr als 1) → „An wen?“ → Ja/Nein

/** So viele Anzahl-Knöpfe (in Sechserreihen), dazu immer „Alle n“. */
const MAX_GIVE_BUTTONS = 12;

async function giveScreen(db: AdminClient, chatId: number, subject: Subject, back: ListRef): Promise<Screen> {
  const target = await subjectTarget(db, subject);
  if (!target) return subjectScreen(db, subject, back, "Wein nicht gefunden.");
  let q = db
    .from("inventory_items")
    .select("id, quantity, bottle_size_ml, storage_room, purchased_at, purchase_price, currency")
    .eq("wine_id", target.wineId)
    .eq("status", "sealed")
    .gt("quantity", 0);
  q = target.year == null ? q.is("vintage_year", null) : q.eq("vintage_year", target.year);
  const { data, error } = await q.order("purchased_at", { ascending: true, nullsFirst: true });
  if (error) throw error;
  const batches = data ?? [];
  if (!batches.length) return subjectScreen(db, subject, back, "Keine ungeöffnete Flasche mehr da.");
  if (batches.length === 1) return giveCountScreen(db, chatId, batches[0].id, null, back);
  const base = await subjectScreen(db, subject, back);
  const header = base.text.split("\n").find((l) => l.startsWith("<b>")) ?? "";
  const label = (b: (typeof batches)[number]) =>
    [
      b.storage_room ?? "ohne Lagerort",
      `${b.quantity} Fl.`,
      b.bottle_size_ml && b.bottle_size_ml !== 750 ? formatBottleSize(b.bottle_size_ml) : null,
      b.purchased_at ? formatDate(b.purchased_at) : null,
      formatMoney(b.purchase_price, b.currency),
    ]
      .filter(Boolean)
      .join(" · ");
  return {
    text: `${header}\n🎁 <b>Verschenken</b> – aus welcher Charge?`,
    keyboard: {
      inline_keyboard: [
        ...batches.map((b) => [btn(label(b), { op: "giveCount", itemId: b.id, count: null, back })]),
        [btn("‹ Zurück", subjectAction(subject, back))],
      ],
    },
  };
}

async function giveCountScreen(db: AdminClient, chatId: number, itemId: string, count: number | null, back: ListRef): Promise<Screen> {
  const item = await loadItem(db, itemId);
  if (!item?.wine_id || item.status !== "sealed") return itemScreen(db, itemId, back, "Diese Charge ist nicht mehr da.");
  const quantity = item.quantity ?? 0;
  if (count == null && quantity > 1) {
    const numbers = Array.from({ length: Math.min(quantity - 1, MAX_GIVE_BUTTONS) }, (_, i) => btn(String(i + 1), { op: "giveCount", itemId, count: i + 1, back }));
    return {
      text: `${itemHeader(item)}\n🎁 Wie viele Flaschen verschenken? (${quantity} in dieser Charge)`,
      keyboard: {
        inline_keyboard: [
          numbers.slice(0, 6),
          ...(numbers.length > 6 ? [numbers.slice(6)] : []),
          [btn(`Alle ${quantity}`, { op: "giveCount", itemId, count: quantity, back })],
          [btn("‹ Zurück", { op: "vintage", wineId: item.wine_id, year: item.vintage_year, back })],
        ],
      },
    };
  }
  return (await startGiveAway(db, chatId, itemId, count ?? 1)) ?? itemScreen(db, itemId, back, `So viele sind nicht mehr da (noch ${quantity}).`);
}

const CLAIMED_OPS = new Set<MenuAction["op"]>(["glasses", "drunk", "open", "openBatch", "research"]);

/** Nächstes Menü zu einem Knopf (führt Aktionen aus); exportiert für Tests. */
export async function screenFor(
  db: AdminClient,
  a: MenuAction,
  ctx: { chatId: number; actor?: MenuActor | null },
): Promise<{ screen: Screen; toast?: string }> {
  return actorContext.run(ctx.actor ?? null, () => screenForAction(db, a, ctx));
}

async function screenForAction(
  db: AdminClient,
  a: MenuAction,
  ctx: { chatId: number; actor?: MenuActor | null },
): Promise<{ screen: Screen; toast?: string }> {
  switch (a.op) {
    case "rateAsk": {
      const { data: persons } = await db.from("persons").select("id, name");
      const name = persons?.find((p) => p.id.startsWith(a.personKey))?.name ?? "?";
      const base = await subjectScreen(db, a.subject, a.back);
      const header = base.text.split("\n").find((l) => l.startsWith("<b>")) ?? "";
      return {
        screen: {
          text: `${header}\n⭐ Für ${e(name)} ${formatStars(a.rating)} ★ speichern?`,
          keyboard: {
            inline_keyboard: [
              [
                btn(`✅ Ja, für ${name}`, { ...a, op: "rate" }),
                btn("‹ Zurück", { op: "ratePicker", subject: a.subject, personKey: a.personKey, back: a.back }),
              ],
            ],
          },
        },
      };
    }
    case "details":
      return { screen: await detailsScreen(db, a.subject, a.back) };
    case "tasting": {
      const base = await subjectScreen(db, a.subject, a.back);
      const header = base.text.split("\n").find((l) => l.startsWith("<b>")) ?? "";
      return { screen: await tastingStartScreen(db, a.subject, a.back, header) };
    }
    case "edit":
    case "editArea": {
      const target = await subjectTarget(db, a.subject);
      if (!target) return { screen: await subjectScreen(db, a.subject, a.back, "Wein nicht gefunden.") };
      const base = await subjectScreen(db, a.subject, a.back);
      const header = base.text.split("\n").find((l) => l.startsWith("<b>")) ?? "";
      const areas = Object.entries(EDIT_AREAS) as [EditArea, string][];
      if (a.op === "edit") {
        const rows = [];
        for (let i = 0; i < areas.length; i += 2) {
          rows.push(areas.slice(i, i + 2).map(([area, label]) => btn(label, { op: "editArea", subject: a.subject, area, back: a.back })));
        }
        return {
          screen: {
            text: `${header}\n✏️ Was möchtest du ändern?`,
            keyboard: {
              inline_keyboard: [
                ...rows,
                [btn("🔎 Nachrecherchieren", { op: "research", subject: a.subject, back: a.back })],
                [
                  btn("🗑 Flaschen löschen", { op: "delBottles", subject: a.subject, back: a.back }),
                  btn("🗑 Wein löschen", { op: "delWine", subject: a.subject, back: a.back }),
                ],
                [btn("‹ Zurück", subjectAction(a.subject, a.back))],
              ],
            },
          },
        };
      }
      const title = header.replace(/<[^>]+>/g, "");
      await appendHistory(db, ctx.chatId, [
        { role: "assistant", content: editContextNote(target.wineId, target.year, a.area, title) },
      ]);
      return {
        screen: {
          text: `${header}\n<b>${EDIT_AREAS[a.area]}</b>\n${await editAreaText(db, target.wineId, target.year, a.area)}`,
          keyboard: { inline_keyboard: [[btn("‹ Andere Angabe", { op: "edit", subject: a.subject, back: a.back })]] },
        },
      };
    }
    case "delBottles":
      return { screen: await deleteBottlesScreen(db, a.subject, a.back) };
    case "delCount":
      return { screen: await deleteCountScreen(db, ctx.chatId, a.itemId, a.count, a.back) };
    case "give":
      return { screen: await giveScreen(db, ctx.chatId, a.subject, a.back) };
    case "giveCount":
      return { screen: await giveCountScreen(db, ctx.chatId, a.itemId, a.count, a.back) };
    case "delWine": {
      const target = await subjectTarget(db, a.subject);
      if (!target) return { screen: await subjectScreen(db, a.subject, a.back, "Wein nicht gefunden.") };
      const prepared = await prepareEdit(db, { kind: "deleteWine", wineId: target.wineId });
      if (!prepared.ok) return { screen: await subjectScreen(db, a.subject, a.back, prepared.error) };
      // Zweistufig: erst diese Übersicht, dann „Ja, endgültig löschen“ / „Abbrechen“.
      const edit: Edit = { kind: "deleteWine", wineId: target.wineId };
      const jobId = await storeEditProposal(db, ctx.chatId, edit, prepared.preview);
      return {
        screen: {
          text: editQuestion(prepared.preview, edit),
          keyboard: { inline_keyboard: [...proposalKeyboard(jobId, edit).inline_keyboard, [btn("‹ Zurück", { op: "edit", subject: a.subject, back: a.back })]] },
        },
      };
    }
    case "research": {
      const target = await subjectTarget(db, a.subject);
      if (!target) return { screen: await subjectScreen(db, a.subject, a.back, "Wein nicht gefunden.") };
      await startBotResearch(ctx.chatId, target.wineId, target.year, false);
      return { screen: await subjectScreen(db, a.subject, a.back, "🔎 Ich recherchiere – das dauert etwa eine Minute, ich melde mich gleich."), toast: "Recherche läuft" };
    }
    case "photo": {
      // Bei einer offenen Flasche hängen die Fotos an ihr, sonst nur an Wein und Jahrgang.
      const s = a.subject;
      const target =
        s.kind === "vintage"
          ? { wineId: s.wineId, vintageYear: s.year, itemId: null }
          : await loadItem(db, s.itemId).then((i) => (i?.wine_id ? { wineId: i.wine_id, vintageYear: i.vintage_year, itemId: s.itemId } : null));
      if (!target) return { screen: await subjectScreen(db, a.subject, a.back, "Wein nicht gefunden.") };
      return { screen: await startAttach(db, ctx.chatId, target) };
    }
    case "doc": {
      // Das nächste PDF (innert 10 Min.) gehört ohne Rückfrage zu diesem Wein und Jahrgang.
      const target = await subjectTarget(db, a.subject);
      if (!target) return { screen: await subjectScreen(db, a.subject, a.back, "Wein nicht gefunden.") };
      return { screen: await startDocumentWait(db, ctx.chatId, { wineId: target.wineId, year: target.year }) };
    }
    case "tell":
      return { screen: await startTelling(db, ctx.chatId, a.subject, a.back, ctx.actor?.personId ?? null) };
    case "list":
      return { screen: await listScreen(db, a.list, a.offset) };
    case "wine":
      return { screen: await wineScreen(db, a.wineId, a.back) };
    case "vintage":
      return { screen: await vintageScreen(db, a.wineId, a.year, a.back) };
    case "item":
      return { screen: await itemScreen(db, a.itemId, a.back) };
    case "fillPicker":
      return { screen: await fillPickerScreen(db, a.itemId, a.back) };
    case "drunkAsk":
      return { screen: await drunkAskScreen(db, a.itemId, a.back) };
    case "undoAsk":
      return { screen: await undoAskScreen(db, a.itemId, a.back) };
    case "ratePicker":
      return { screen: await ratePickerScreen(db, a.subject, a.personKey, a.back) };
    case "glasses":
    case "fill": {
      const item = await loadItem(db, a.itemId);
      if (item?.status !== "open") return { screen: await itemScreen(db, a.itemId, a.back, "Diese Flasche ist nicht mehr offen.") };
      const before = item.fill_level_percent ?? 100;
      const next = a.op === "fill" ? a.percent : fillAfterGlasses(before, a.glasses, item.bottle_size_ml ?? 750, item.type);
      const what = a.op === "glasses" ? (a.glasses === 1 ? "1 Glas" : `${a.glasses} Gläser`) : "Füllstand";
      if (next === 0) {
        return { screen: await drunkAskScreen(db, a.itemId, a.back, a.op === "glasses" ? `Nach ${a.glasses === 1 ? "1 Glas" : `${a.glasses} Gläsern`} ist die Flasche leer.` : undefined) };
      }
      await executeProposal(db, { kind: "fill", itemId: a.itemId, percent: next });
      return { screen: await itemScreen(db, a.itemId, a.back, `✅ ${what}: ${before} % → ${next} %`), toast: `${next} %` };
    }
    case "drunk": {
      const result = await executeProposal(db, { kind: "drunk", itemId: a.itemId });
      return { screen: await listScreen(db, a.back, 0, `${result.ok ? "✅" : "⚠️"} ${result.text}`) };
    }
    case "open": {
      const batches = await sealedBatches(db, a.wineId, a.year);
      if (!batches.length) return { screen: await vintageScreen(db, a.wineId, a.year, a.back, "Keine ungeöffnete Flasche mehr da.") };
      // Ist vom Wein schon eine Flasche offen (gleich welcher Jahrgang), erst nachfragen
      // („Trotzdem eine weitere öffnen?“) – Wein mit „Zur offenen Flasche“.
      const { data: wineType } = await db.from("wines").select("type").eq("id", a.wineId).maybeSingle();
      const alreadyOpen = await openBottlesOfWine(db, a.wineId);
      const question = alreadyOpenQuestion(alreadyOpen, wineType?.type);
      if (batches.length === 1 && !question) return { screen: await openBatch(db, batches[0].batchId, a.back) };
      const base = await vintageScreen(db, a.wineId, a.year, a.back);
      const header = base.text.split("\n").find((l) => l.startsWith("<b>")) ?? "";
      if (question) {
        return {
          screen: {
            text: `${header}\n${e(question)}`,
            keyboard: {
              inline_keyboard: [
                ...batches.map((b) => [btn(batches.length === 1 ? "🍾 Ja, öffnen" : `🍾 Ja, aus ${b.label} (${b.bottles})`, { op: "openBatch", batchId: b.batchId, back: a.back })]),
                ...(wineType?.type === "spirit" ? [] : [[btn(`${typeEmoji(wineType?.type ?? null)} ${T.toOpenBottle}`, { op: "item", itemId: alreadyOpen[0].itemId, back: a.back })]]),
                [btn("Abbrechen", { op: "vintage", wineId: a.wineId, year: a.year, back: a.back })],
              ],
            },
          },
        };
      }
      return {
        screen: {
          text: `${header}\n🍾 Aus welchem Lagerort?`,
          keyboard: {
            inline_keyboard: [
              ...batches.map((b) => [btn(`${b.label} (${b.bottles})`, { op: "openBatch", batchId: b.batchId, back: a.back })]),
              [btn("‹ Zurück", { op: "vintage", wineId: a.wineId, year: a.year, back: a.back })],
            ],
          },
        },
      };
    }
    case "openBatch":
      return { screen: await openBatch(db, a.batchId, a.back) };
    case "rate": {
      const wine =
        a.subject.kind === "vintage"
          ? { wineId: a.subject.wineId, year: a.subject.year }
          : await loadItem(db, a.subject.itemId).then((i) => (i?.wine_id ? { wineId: i.wine_id, year: i.vintage_year } : null));
      if (!wine) return { screen: await subjectScreen(db, a.subject, a.back, "Wein nicht gefunden.") };
      const result = await executeProposal(db, {
        kind: "rate",
        wineId: wine.wineId,
        vintageYear: wine.year,
        personKey: a.personKey,
        rating: a.rating,
      });
      const { data: persons } = await db.from("persons").select("id, name");
      const name = persons?.find((p) => p.id.startsWith(a.personKey))?.name ?? "";
      const status = result.ok ? `⭐ Gespeichert: ${name} ${formatStars(a.rating)} ★` : `⚠️ ${result.text}`;
      return { screen: await subjectScreen(db, a.subject, a.back, status), toast: result.ok ? status : undefined };
    }
  }
}

/** Antippen eines Menü-Knopfs: die Nachricht wird zum nächsten Menü. */
export async function handleMenuCallback(cb: TgCallbackQuery, actor: MenuActor) {
  const chatId = cb.message?.chat.id;
  const messageId = cb.message?.message_id;
  const action = decodeMenu(cb.data);
  if (chatId == null || messageId == null || !action) {
    await answerCallback(cb.id, "Dieser Knopf ist nicht mehr gültig.");
    return;
  }
  // Blättern: ein Menü, das seit 10 Minuten niemand angefasst hat, gilt als abgelaufen.
  if (staleMessage(cb.message)) {
    await answerCallback(cb.id, T.menuExpiredToast);
    await editMessage(chatId, messageId, T.menuExpired).catch(() => undefined);
    return;
  }
  if (CLAIMED_OPS.has(action.op) && !(await claim(chatId, messageId))) {
    await answerCallback(cb.id, "Schon erledigt.");
    return;
  }
  const db = createAdminClient();
  try {
    const { screen, toast } = await screenFor(db, action, { chatId, actor });
    await answerCallback(cb.id, toast);
    await editMessage(chatId, messageId, screen.text, screen.keyboard);
  } catch (error) {
    console.error("menu callback failed", cb.data, error);
    await answerCallback(cb.id, "Das hat leider nicht geklappt.");
    const back = "back" in action ? action.back : { kind: "none" as const };
    await editMessage(chatId, messageId, T.errorNothingChanged, {
      inline_keyboard: backRow(back),
    }).catch(() => undefined);
  }
}

/** Tippen auf die feste Menüleiste: neues Menü als Nachricht. */
export async function sendMainMenu(chatId: number, key: "open" | "stock" | "ready" | "tasted" | "newWine") {
  if (key === "newWine") {
    // Fotos oder eine Beschreibung – die nächste Textnachricht wird als neuer Eintrag erfasst.
    // Eine wartende „📷 Foto“-Zuordnung verfällt, damit die Fotos ein neuer Wein werden.
    const db = createAdminClient();
    await discardAttach(db, chatId);
    const jobId = await startDescribe(db, chatId);
    await sendMessage(chatId, DESCRIBE_TEXT, cancelKeyboard(jobId));
    return;
  }
  const db = createAdminClient();
  const screen =
    key === "open"
      ? await openListScreen(db, 0)
      : key === "stock"
        ? await stockScreen(db)
        : key === "tasted"
          ? await tastedListScreen(db)
          : await readyScreen(db);
  await sendMessage(chatId, screen.text, screen.keyboard.inline_keyboard.length ? screen.keyboard : MAIN_KEYBOARD);
}

export type WineRef = { itemId: string } | { wineId: string; year: number | null };

/** Knöpfe zu den Weinen einer Chat-Antwort (max. 8, sonst „Mehr…“). */
export async function wineButtons(db: AdminClient, refs: WineRef[]): Promise<TgInlineKeyboard | null> {
  const unique = refs.filter(
    (r, i) => refs.findIndex((x) => JSON.stringify(x) === JSON.stringify(r)) === i,
  );
  if (!unique.length) return null;
  const itemIds = unique.flatMap((r) => ("itemId" in r ? [r.itemId] : []));
  const wineIds = unique.flatMap((r) => ("wineId" in r ? [r.wineId] : []));
  const [items, wines] = await Promise.all([
    itemIds.length
      ? db.from("cellar_overview").select("inventory_item_id, producer, name, vintage_year, type, storage_room").in("inventory_item_id", itemIds)
      : Promise.resolve({ data: [], error: null }),
    wineIds.length ? db.from("wines").select("id, producer, name, type").in("id", wineIds) : Promise.resolve({ data: [], error: null }),
  ]);
  if (items.error) throw items.error;
  if (wines.error) throw wines.error;

  const entries = unique.flatMap((r) => {
    if ("itemId" in r) {
      const i = items.data?.find((x) => x.inventory_item_id === r.itemId);
      return i
        ? [{ type: i.type, producer: i.producer ?? null, name: i.name ?? "", year: i.vintage_year, room: i.storage_room, action: { op: "item", itemId: r.itemId, back: { kind: "none" } } as MenuAction }]
        : [];
    }
    const w = wines.data?.find((x) => x.id === r.wineId);
    return w
      ? [{ type: w.type, producer: w.producer, name: w.name, year: r.year, room: null, action: { op: "vintage", wineId: r.wineId, year: r.year, back: { kind: "none" } } as MenuAction }]
      : [];
  });
  if (!entries.length) return null;
  const names = shortNames(entries);
  const allOpen = entries.every((x) => x.action.op === "item");
  const rows = entries.slice(0, PAGE_SIZE).map((x, i) => [btn(`${typeEmoji(x.type)} ${names[i]}`, x.action)]);
  if (entries.length > PAGE_SIZE) {
    rows.push([btn("Mehr…", { op: "list", list: allOpen ? { kind: "open" } : { kind: "stock" }, offset: allOpen ? PAGE_SIZE : 0 })]);
  }
  return { inline_keyboard: rows };
}
