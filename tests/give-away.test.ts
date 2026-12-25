// Flaschen verschenken (App und Bot): Teilmenge/ganze Charge, abgelehnte Eingaben, Datum und
// Empfänger ändern, rückgängig mit und ohne passende Charge, Menü (Charge → Anzahl → „An wen?“ →
// Ja/Nein), Chat-Werkzeuge, Texte für Löschen und Details, und dass Verschenktes in Bestand,
// Offen, Getrunken, Bestandeswert und Statistik fehlt. Die DB-Funktionen sind nachgebildet (die
// echten sind gegen Postgres geprüft, siehe Migration). Ausführen: npm test
import "./env";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { installNet, type Net } from "./stub-net";
import { CHAT_SYSTEM, claimsStatus } from "@/lib/bot/chat-prompt";
import { givenBottles, givenEntries } from "@/lib/cellar/given";
import { anchorItem, pickVintage, vintageOptions } from "@/lib/cellar/wine-page";
import { wineDetailsText, type WineDetails } from "@/lib/chat/details";
import { editAreaText } from "@/lib/chat/edit-menu";
import { giveAnswer, isGiveCallback } from "@/lib/chat/give-away";
import { screenFor } from "@/lib/chat/menu";
import { decodeMenu, encodeMenu, isMenuCallback, type MenuAction } from "@/lib/chat/menu-view";
import { chatTools } from "@/lib/chat/tools";
import { deleteBottlesQuestion, wineDeleteSummaryText } from "@/lib/edit/delete-text";
import { applyEdit, prepareEdit } from "@/lib/edit/edit";
import { editsFromForm } from "@/lib/edit/form";
import type { Edit, EditPreview } from "@/lib/edit/types";
import { STATUS_LABELS, todayIso } from "@/lib/format";
import { handleUpdate } from "@/lib/ingest/bot";
import { releaseHeldPriceQuestions, runPriceSearch, schedulePriceSearch } from "@/lib/research/price";
import { createAdminClient } from "@/lib/supabase/admin";

const W = "11111111-1111-4111-8111-111111111111";
const GIN = "33333333-3333-4333-8333-333333333333";
const BATCH = "22222222-2222-4222-8222-222222222222"; // Pintia 2019, 5 zu
const OPEN = "44444444-4444-4444-8444-444444444444";
const GIVEN = "55555555-5555-4555-8555-555555555555"; // Pintia 2019, 2 verschenkt
const SINGLE = "66666666-6666-4666-8666-666666666666"; // Hendrick's, 1 zu
const BACK = { kind: "none" } as const;
const tomorrow = new Date(Date.now() + 2 * 86400_000).toISOString().slice(0, 10);

type Row = Record<string, unknown>;
const pos = (id: string, wine_id: string, extra: Row): Row => ({
  id, wine_id, vintage_year: 2019, status: "sealed", quantity: 1, bottle_size_ml: 750, purchase_price: 60, regular_price: null, currency: "CHF",
  storage_house: "Zuhause", storage_room: "Weinkeller", storage_compartment: null, storage_location: null, purchased_at: "2026-01-05",
  drunk_at: null, given_at: null, given_to: null, ...extra,
});
const freshTables = (): Net["tables"] => ({
  wines: [
    { id: W, name: "Pintia", producer: "Vega Sicilia", type: "red" },
    { id: GIN, name: "Hendrick's", producer: null, type: "spirit" },
  ],
  inventory_items: [
    pos(BATCH, W, { quantity: 5 }),
    pos(OPEN, W, { status: "open" }),
    pos(GIVEN, W, { status: "given_away", quantity: 2, given_at: "2026-12-01", given_to: "Müller & <b>Söhne</b>" }),
    pos(SINGLE, GIN, { vintage_year: null, storage_room: "Wohnzimmer" }),
  ],
  wine_vintages: [], wine_ratings: [], latest_wine_ratings: [], wine_tastings: [], wine_encounters: [], wine_media: [], vendors: [], persons: [],
  ingest_jobs: [], telegram_chat_messages: [], open_bottle_details: [], wine_grapes: [], cellar_overview: [], cellar_wines: [],
});

const net: Net = { tables: freshTables(), telegram: [], rpc: {}, claude: () => ({}) };
let fresh = 0;
const find = (id: unknown) => net.tables.inventory_items.find((r) => r.id === id);
const overview = () => {
  // cellar_overview und cellar_wines aus den Positionen ableiten (wie die Views).
  net.tables.cellar_overview = net.tables.inventory_items.map((i) => {
    const wine = net.tables.wines.find((w) => w.id === i.wine_id)!;
    return { ...i, inventory_item_id: i.id, name: wine.name, producer: wine.producer, type: wine.type, fill_level_percent: null, date_opened: null };
  });
  net.tables.cellar_wines = net.tables.wines.map((w) => {
    const rows = net.tables.inventory_items.filter((i) => i.wine_id === w.id);
    const sum = (s: string) => rows.filter((i) => i.status === s).reduce((n, i) => n + (i.quantity as number), 0);
    return { ...w, wine_id: w.id, sealed_bottles: sum("sealed"), open_bottles: sum("open"), vintage_year: w.id === W ? 2019 : null };
  });
};
net.rpc.give_away_bottles = (a) => {
  const item = find(a.p_item_id)!;
  const n = a.p_quantity as number;
  const given = { status: "given_away", given_at: a.p_given_at, given_to: a.p_given_to ?? null };
  if (n === item.quantity) {
    Object.assign(item, given);
    return overview(), item.id;
  }
  item.quantity = (item.quantity as number) - n;
  const id = `99999999-9999-4999-8999-${String(++fresh).padStart(12, "0")}`;
  net.tables.inventory_items.push({ ...item, id, quantity: n, ...given });
  return overview(), id;
};
net.rpc.undo_give_away = (a) => {
  const item = find(a.p_item_id)!;
  const batch = net.tables.inventory_items.find(
    (i) => i.status === "sealed" && ["wine_id", "vintage_year", "bottle_size_ml", "purchase_price", "storage_room"].every((k) => i[k] === item[k]),
  );
  if (batch) {
    batch.quantity = (batch.quantity as number) + (item.quantity as number);
    net.tables.inventory_items.splice(net.tables.inventory_items.indexOf(item), 1);
    return overview(), batch.id;
  }
  Object.assign(item, { status: "sealed", given_at: null, given_to: null });
  return overview(), item.id;
};
const reset = () => {
  net.tables = freshTables();
  net.telegram.length = 0;
  overview();
};
installNet(net);
const db = createAdminClient();

const callback = (data: string) => ({
  update_id: 1,
  callback_query: { id: "cb", from: { id: 111, is_bot: false, first_name: "M" }, data, message: { message_id: 9, chat: { id: 111, type: "private" }, date: Math.floor(Date.now() / 1000), text: "?" } },
});
const press = (data: string) => handleUpdate(callback(data) as never);
const say = (text: string) =>
  handleUpdate({ update_id: 2, message: { message_id: 10, from: { id: 111, is_bot: false, first_name: "M" }, chat: { id: 111, type: "private" }, date: Math.floor(Date.now() / 1000), text } } as never);
type Btn = { text: string; callback_data?: string };
const buttonsOf = (keyboard: unknown) => ((keyboard as { inline_keyboard?: Btn[][] })?.inline_keyboard ?? []).flat();
const last = () => {
  const m = net.telegram.filter((t) => (t.method === "sendMessage" || t.method === "editMessageText") && t.body.text).at(-1)!;
  return { text: String(m.body.text), buttons: buttonsOf(m.body.reply_markup) };
};
const dataOf = (buttons: Btn[], label: string) => {
  const b = buttons.find((x) => x.text.includes(label));
  assert.ok(b?.callback_data, `Knopf „${label}“ fehlt: ${buttons.map((x) => x.text).join(" | ")}`);
  return b!.callback_data!;
};
const show = async (action: MenuAction) => {
  const s = (await screenFor(db, action, { chatId: 111 } as never)).screen!;
  return { text: s.text, buttons: buttonsOf(s.keyboard) };
};
const refused = async (edit: Edit) => {
  const r = await prepareEdit(db, edit);
  return r.ok ? assert.fail("müsste abgelehnt werden") : r.error;
};

test("Verschenken: Teilmenge und ganze Charge, Standard 1 Flasche heute ohne Empfänger", async () => {
  reset();
  const one = await applyEdit(db, { kind: "giveAway", itemId: BATCH, givenTo: "  Adrian  " });
  assert.ok(one.ok);
  assert.equal(one.done, "1 Flasche an Adrian verschenkt");
  assert.equal(find(BATCH)!.quantity, 4);
  const given = net.tables.inventory_items.at(-1)!;
  assert.deepEqual([given.status, given.quantity, given.given_at, given.given_to], ["given_away", 1, todayIso(), "Adrian"]);

  const rest = await applyEdit(db, { kind: "giveAway", itemId: BATCH, count: 4, givenAt: "2026-12-20", givenTo: "   " });
  assert.ok(rest.ok);
  assert.equal(rest.done, "4 Flaschen verschenkt");
  assert.deepEqual([find(BATCH)!.status, find(BATCH)!.given_at, find(BATCH)!.given_to], ["given_away", "2026-12-20", null]);
  assert.ok(net.tables.wines.some((w) => w.id === W), "Wein bleibt");
});

test("Verschenken abgelehnt: zu viele, 0, offene Flasche, Zukunft, unsinniges Datum, weg", async () => {
  reset();
  const before = structuredClone(net.tables.inventory_items);
  assert.match(await refused({ kind: "giveAway", itemId: BATCH, count: 6 }), /höchstens 5/);
  assert.match(await refused({ kind: "giveAway", itemId: BATCH, count: 0 }), /mindestens 1/);
  assert.match(await refused({ kind: "giveAway", itemId: BATCH, count: 1.5 }), /mindestens 1/);
  assert.match(await refused({ kind: "giveAway", itemId: OPEN }), /nur mit ungeöffneten/);
  assert.match(await refused({ kind: "giveAway", itemId: GIVEN }), /nur mit ungeöffneten/);
  assert.match(await refused({ kind: "giveAway", itemId: BATCH, givenAt: tomorrow }), /Zukunft/);
  assert.match(await refused({ kind: "giveAway", itemId: BATCH, givenAt: "2026-13-01" }), /Verschenkt am/);
  assert.match(await refused({ kind: "giveAway", itemId: BATCH, givenTo: "x".repeat(121) }), /120 Zeichen/);
  assert.match(await refused({ kind: "giveAway", itemId: W }), /nicht mehr/);
  assert.deepEqual(net.tables.inventory_items, before);
});

test("Datum und Empfänger ändern; Umlagern geht nicht mehr", async () => {
  reset();
  const r = await applyEdit(db, { kind: "editGivenAway", itemId: GIVEN, givenAt: "2026-12-02", givenTo: null });
  assert.ok(r.ok);
  assert.deepEqual([find(GIVEN)!.given_at, find(GIVEN)!.given_to], ["2026-12-02", null]);
  assert.match(await refused({ kind: "editGivenAway", itemId: GIVEN, givenAt: tomorrow }), /Zukunft/);
  assert.match(await refused({ kind: "editGivenAway", itemId: BATCH, givenTo: "A" }), /nicht als verschenkt/);
  assert.match(await refused({ kind: "undoGiveAway", itemId: BATCH }), /nicht als verschenkt/);
});

test("Rückgängig: mit passender Charge zusammengeführt, ohne wieder eigene Charge", async () => {
  reset();
  const merged = await applyEdit(db, { kind: "undoGiveAway", itemId: GIVEN });
  assert.ok(merged.ok);
  assert.equal(merged.done, "2 Flaschen wieder in den Bestand gebucht");
  assert.equal(find(BATCH)!.quantity, 7);
  assert.equal(find(GIVEN), undefined);

  assert.ok((await applyEdit(db, { kind: "giveAway", itemId: SINGLE })).ok);
  assert.equal(find(SINGLE)!.status, "given_away");
  assert.ok((await applyEdit(db, { kind: "undoGiveAway", itemId: SINGLE })).ok);
  assert.deepEqual([find(SINGLE)!.status, find(SINGLE)!.given_at, find(SINGLE)!.storage_room], ["sealed", null, "Wohnzimmer"]);
});

test("Formulare: Verschenken, Rückgängig, Bearbeiten", () => {
  const form = (o: Record<string, string>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(o)) f.set(k, v);
    return editsFromForm(f);
  };
  assert.deepEqual(form({ kind: "giveAway", itemId: BATCH, count: "2", givenTo: " Adrian ", givenAt: "2026-12-24" }), [
    { kind: "giveAway", itemId: BATCH, count: 2, givenAt: "2026-12-24", givenTo: "Adrian" },
  ]);
  assert.deepEqual(form({ kind: "giveAway", itemId: BATCH, givenTo: "", givenAt: "" }), [{ kind: "giveAway", itemId: BATCH, count: 1, givenTo: null }]);
  assert.deepEqual(form({ kind: "undoGiveAway", itemId: GIVEN }), [{ kind: "undoGiveAway", itemId: GIVEN }]);
  assert.deepEqual(form({ kind: "editGivenAway", itemId: GIVEN, givenAt: "2026-12-24", givenTo: "" }), [
    { kind: "editGivenAway", itemId: GIVEN, givenAt: "2026-12-24", givenTo: null },
  ]);
});

test("Bot-Menü: Anzahl → „An wen?“ als Text (mit Sonderzeichen) → Ja", async () => {
  reset();
  const wine = await show({ op: "vintage", wineId: W, year: 2019, back: BACK });
  const count = await show(decodeMenu(dataOf(wine.buttons, "🎁 Verschenken"))!);
  assert.deepEqual(count.buttons.map((b) => b.text), ["1", "2", "3", "4", "Alle 5", "‹ Zurück"], "nur eine Charge → gleich zur Anzahl");
  await press(count.buttons[1].callback_data!);
  assert.match(last().text, /An wen\?/);
  assert.ok(last().buttons.some((b) => b.text === "Ohne Namen"));
  await say("Tom & <Eva>");
  assert.match(last().text, /2 Flaschen an Tom &amp; &lt;Eva&gt; verschenkt/);
  assert.ok(!last().text.includes("<Eva>"));
  assert.equal(find(BATCH)!.quantity, 5, "noch nichts gebucht");
  const yes = dataOf(last().buttons, "Ja");
  assert.ok(Buffer.byteLength(yes) < 64);
  await press(yes);
  assert.equal(find(BATCH)!.quantity, 3);
  assert.equal(net.tables.inventory_items.at(-1)!.given_to, "Tom & <Eva>");
  assert.match(last().text, /✅ Ich habe 2 Flaschen an Tom &amp; &lt;Eva&gt; verschenkt\./);
  await press(yes);
  assert.equal(find(BATCH)!.quantity, 3, "zweiter Klick bucht nicht nochmals");
});

test("Bot-Menü: eine einzelne Flasche → direkt „An wen?“, Ohne Namen, Nein, Abbrechen", async () => {
  reset();
  await press(encodeMenu({ op: "give", subject: { kind: "vintage", wineId: GIN, year: null }, back: BACK } as MenuAction));
  const ask = last();
  assert.match(ask.text, /An wen\?/);
  await press(dataOf(ask.buttons, "Ohne Namen"));
  assert.match(last().text, /1 Flasche verschenkt am/);
  await press(dataOf(last().buttons, "Nein"));
  assert.equal(find(SINGLE)!.status, "sealed");

  await press(encodeMenu({ op: "giveCount", itemId: SINGLE, count: 1, back: BACK }));
  const again = last();
  await press(dataOf(again.buttons, "Abbrechen"));
  assert.ok(net.tables.ingest_jobs.every((j) => j.status !== "needs_review"));
  await press(dataOf(again.buttons, "Ohne Namen"));
  assert.equal(find(SINGLE)!.status, "sealed");
});

test("Bot-Menü: mehrere Chargen → zuerst wählen; zu viele werden abgelehnt", async () => {
  reset();
  const second = "77777777-7777-4777-8777-777777777777";
  net.tables.inventory_items.push(pos(second, W, { storage_room: "Wohnzimmer" }));
  overview();
  const wine = await show({ op: "vintage", wineId: W, year: 2019, back: BACK });
  const pick = await show(decodeMenu(dataOf(wine.buttons, "🎁 Verschenken"))!);
  assert.match(pick.text, /aus welcher Charge/);
  assert.equal(pick.buttons.filter((b) => decodeMenu(b.callback_data!)?.op === "giveCount").length, 2);
  const tooMany = await show({ op: "giveCount", itemId: BATCH, count: 9, back: BACK });
  assert.match(tooMany.text, /noch 5/);
  assert.equal(net.tables.ingest_jobs.length, 0);
});

test("„An wen?“: Name, ohne Namen, abbrechen oder neues Anliegen", () => {
  assert.deepEqual(giveAnswer("Adrian"), { kind: "to", to: "Adrian" });
  assert.deepEqual(giveAnswer("an die Nachbarn"), { kind: "to", to: "die Nachbarn" });
  assert.deepEqual(giveAnswer("An Adrian geschenkt."), { kind: "to", to: "Adrian" });
  assert.deepEqual(giveAnswer("niemand"), { kind: "to", to: null });
  assert.deepEqual(giveAnswer("Abbrechen"), { kind: "cancel" });
  for (const t of ["Was habe ich verschenkt?", "2 Pintia verschenkt", "Ich habe den Alion getrunken", "3 Flaschen Rioja gekauft", "/start"]) {
    assert.deepEqual(giveAnswer(t), { kind: "new" }, t);
  }
});

test("callback_data: unter 64 Bytes, eindeutig und umkehrbar", () => {
  const list = { kind: "none" } as const;
  const actions: MenuAction[] = [
    { op: "give", subject: { kind: "vintage", wineId: W, year: 2019 }, back: list },
    { op: "giveCount", itemId: BATCH, count: null, back: list },
    { op: "giveCount", itemId: BATCH, count: 999, back: list },
  ];
  for (const a of actions) {
    const data = encodeMenu(a);
    assert.ok(Buffer.byteLength(data) < 64, data);
    assert.ok(isMenuCallback(data));
    assert.ok(!isGiveCallback(data));
    assert.equal(encodeMenu(decodeMenu(data)!), data);
  }
  for (const data of [`gw:n:${BATCH}`, `gw:x:${BATCH}`]) {
    assert.ok(isGiveCallback(data) && !isMenuCallback(data) && Buffer.byteLength(data) < 64);
  }
});

test("Chat: Vorschlag statt Buchung, Rückfrage bei mehreren Chargen, Nachschauen, Rückgängig", async () => {
  reset();
  const proposals: { edit: Edit; preview: EditPreview }[] = [];
  const tools = chatTools(db, proposals as never, [], { personId: null, name: "Michel" }) as unknown as { name: string; run: (i: unknown) => Promise<string> }[];
  const run = (name: string, input: unknown) => tools.find((t) => t.name === name)!.run(input);

  await run("propose_give_away", { wine_id: W, vintage_year: 2019, count: 2, recipient: "Adrian", given_on: "2026-12-24" });
  assert.deepEqual(proposals.at(-1)?.edit, { kind: "giveAway", itemId: BATCH, count: 2, givenAt: "2026-12-24", givenTo: "Adrian" });
  assert.equal(find(BATCH)!.quantity, 5, "nichts gebucht");
  await run("propose_give_away", { wine_id: GIN, vintage_year: 0 });
  assert.equal((proposals.at(-1)!.edit as { itemId: string }).itemId, SINGLE);

  net.tables.inventory_items.push(pos("77777777-7777-4777-8777-777777777777", W, { vintage_year: 2020 }));
  overview();
  const n = proposals.length;
  assert.match(await run("propose_give_away", { wine_id: W }), /Rückfrage nötig/);
  assert.match(await run("propose_give_away", { wine_id: W, vintage_year: 1999 }), /keine ungeöffnete Flasche/);
  assert.equal(proposals.length, n);

  assert.match(await run("list_given_away", {}), /"total_bottles":2/);
  assert.match(await run("list_given_away", { recipient: "müller" }), /2026-12-01/);
  assert.match(await run("list_given_away", { recipient: "Adrian" }), /Keine verschenkten/);
  proposals.length = 0; // höchstens drei offene Vorschläge pro Antwort
  await run("propose_undo_give_away", { wine_id: W });
  assert.deepEqual(proposals.at(-1)?.edit, { kind: "undoGiveAway", itemId: GIVEN });
  await run("propose_edit_given_away", { inventory_item_id: GIVEN, recipient: "Eva" });
  assert.deepEqual(proposals.at(-1)?.edit, { kind: "editGivenAway", itemId: GIVEN, givenTo: "Eva" });

  const batches = await run("list_batches", { wine_id: W });
  assert.match(batches, /"status":"verschenkt"/);
  assert.match(batches, /"given_on":"2026-12-01"/);
});

test("Chat-Regeln: Richtung klar getrennt; eine Rückfrage ist keine Behauptung", () => {
  assert.match(CHAT_SYSTEM, /propose_give_away/);
  assert.match(CHAT_SYSTEM, /geschenkt bekommen“[^\n]*start_wine_entry mit intent bought/);
  assert.match(CHAT_SYSTEM, /list_given_away/);
  assert.ok(claimsStatus("Du hast Adrian einen Pintia verschenkt."));
  assert.ok(!claimsStatus("Hast du ihn verschenkt oder geschenkt bekommen?"));
});

test("Texte: Löschen, Wein löschen, Details, Menü – mit Escaping", async () => {
  reset();
  assert.equal(STATUS_LABELS.given_away, "Verschenkt");
  const q = deleteBottlesQuestion({ status: "given_away", quantity: 1, storage_room: null, given_at: "2026-12-24", given_to: "Adrian" });
  assert.match(q, /^Die verschenkte Flasche vom 24\.12\.2026 \(an Adrian\) löschen\? Sie verschwindet aus „Verschenkt“/);
  assert.match(deleteBottlesQuestion({ status: "given_away", quantity: 2, storage_room: null }, 2), /^2 verschenkte Flaschen löschen\? Sie verschwinden/);
  const summary = wineDeleteSummaryText({
    bottles: { sealed: 5, open: 1, drunk: 1, given_away: 2 }, ratings: 0, tastings: 0, encounters: 0, photos: 0, documents: 0,
  } as never);
  assert.match(summary, /9 Flaschen \(5 im Bestand, 1 offen, 1 getrunken, 2 verschenkt\)/);

  const item = await show({ op: "item", itemId: GIVEN, back: BACK } as never);
  assert.match(item.text, /2 Flaschen verschenkt am 01\.12\.2026 an Müller &amp; &lt;b&gt;Söhne&lt;\/b&gt;\./);
  assert.ok(!/Ausgetrunken/.test(item.text));
  const del = await show({ op: "delBottles", subject: { kind: "vintage", wineId: W, year: 2019 }, back: BACK } as never);
  assert.ok(del.buttons.some((b) => b.text.startsWith("Verschenkt") && b.text.includes("01.12.2026")), del.buttons.map((b) => b.text).join("|"));

  const bottle = { quantity: 2, storage_room: null, bottle_size_ml: 750, fill_level_percent: null, date_opened: null, purchase_price: null, regular_price: null, currency: "CHF" };
  const text = wineDetailsText({
    name: "Pintia", producer: null, type: "red", year: 2019, country: null, region: null, appellation: null, alcohol: null, grapes: null, drinkFrom: null, drinkUntil: null,
    ratings: [], lastTasting: null, appUrl: null, bottles: [{ ...bottle, status: "given_away", given_at: "2026-12-24", given_to: "A & B" }],
  } satisfies WineDetails);
  assert.match(text, /🎁 Verschenkt: 24\.12\.2026 · 2 Fl\. · an A &amp; B/);
  assert.ok(!/getrunken/i.test(text));
});

test("✏️-Menü: verschenkte Flaschen heissen nicht „getrunken“", async () => {
  reset();
  const text = String(await editAreaText(db, W, 2019, "c"));
  assert.match(text, /verschenkt 01\.12\.2026 · 2 Fl\. · an Müller &amp; &lt;b&gt;/);
  assert.ok(!/getrunken/.test(text));
});

test("Verschenktes fehlt in Bestand, Offen, Getrunken, Wert und Statistik – der Wein bleibt", () => {
  const read = (p: string) => readFileSync(p, "utf8");
  const cellar = "src/app/(cellar)";
  assert.match(read(`${cellar}/getrunken/page.tsx`), /\.eq\("status", "drunk"\)/);
  assert.match(read(`${cellar}/offen/page.tsx`), /"open"/);
  assert.match(read("src/lib/home/data.ts"), /"drunk"/);
  const migration = read("supabase/migrations/20261225091928_give_away_bottles.sql");
  for (const value of ["stock_value", "stock_value_regular"]) {
    assert.match(migration, new RegExp(`WHEN i\\.status IN \\('sealed', 'open'\\)[^;]{0,160}END AS ${value},`));
  }
  // Nirgends „alles ausser getrunken“ als Bestand.
  for (const p of ["bestand", "offen", "getrunken", "layout"].map((n) => (n === "layout" ? `${cellar}/layout.tsx` : `${cellar}/${n}/page.tsx`))) {
    assert.doesNotMatch(read(p), /neq\("status"|status !== "drunk"/, p);
  }
  const items = [{ inventory_item_id: GIVEN, vintage_year: 2019, status: "given_away" as const, quantity: 2, drunk_at: null, given_at: "2026-12-01" }];
  const [o] = vintageOptions(items);
  assert.deepEqual([o.sealed, o.open, o.drunk, o.given_away], [0, 0, 0, 2]);
  assert.equal(pickVintage([o], undefined, items), 2019);
  assert.equal(anchorItem([...items, { ...items[0], inventory_item_id: OPEN, status: "drunk" as const }])!.inventory_item_id, OPEN);
});

test("Seite „Verschenkt“: neueste zuerst, Flaschen gezählt, nur über einen Link auf Getrunken", () => {
  const row = (id: string, name: string, quantity: number, given_at: string) => ({
    inventory_item_id: id, wine_id: W, name, producer: null, type: "red", vintage_year: 2019, quantity, given_at, given_to: null,
  });
  const rows = [row("a", "Alt", 2, "2026-11-01"), row("b", "Neu", 1, "2026-12-24")];
  assert.deepEqual(givenEntries(rows).map((e) => e.name), ["Neu", "Alt"]);
  assert.equal(givenBottles(rows), 3);
  assert.match(readFileSync("src/app/(cellar)/getrunken/page.tsx", "utf8"), /givenCount > 0 && \(/);
  assert.doesNotMatch(readFileSync("src/components/nav-links.tsx", "utf8"), /href: "\/verschenkt"/);
});

test("Preissuche: für verschenkte Flaschen kein Auftrag, keine Suche, keine Frage", async () => {
  reset();
  let asked = 0;
  net.claude = () => (asked++, {});
  await schedulePriceSearch(db, { wineId: W, itemId: GIVEN, chatId: 111, mode: "both", personId: null } as never);
  await runPriceSearch(db, { item_id: GIVEN, mode: "both", chat_id: 111 } as never).catch((e) => assert.fail(String(e)));
  assert.equal(asked, 0);
  assert.equal(net.tables.ingest_jobs.length, 0);
  assert.equal((net.tables.research_jobs ?? []).length, 0);
  assert.equal(net.telegram.length, 0);

  // Aufgeschobene Preisfrage zu einer inzwischen verschenkten Flasche: verworfen, nicht gestellt.
  net.tables.ingest_jobs.push({
    id: "88888888-8888-4888-8888-888888888888", source: "telegram_price", telegram_chat_id: 111, status: "needs_review", created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    extracted: { step: "price_held", price_followup: { item_id: GIVEN, held_step: "price", label: "Pintia" } },
  });
  await releaseHeldPriceQuestions(db, 111);
  assert.equal(net.tables.ingest_jobs[0].status, "discarded");
  assert.equal(net.telegram.length, 0);
});
