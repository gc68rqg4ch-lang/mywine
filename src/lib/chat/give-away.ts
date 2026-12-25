import "server-only";

// „🎁 Verschenken“ im Wein-Menü: Charge und Anzahl sind gewählt, jetzt „An wen?“ – als Text oder
// mit „Ohne Namen“. Der Zwischenstand liegt in ingest_jobs (source = telegram_give); danach kommt
// derselbe Vorschlag mit [Ja] [Nein] wie bei den anderen Bearbeitungen. Datum = heute.
// Knöpfe: gw:<aktion>:<job>  n = ohne Namen, x = abbrechen.

import type { Json } from "@/lib/database.types";
import { T } from "@/lib/bot/texts";
import { prepareEdit } from "@/lib/edit/edit";
import { MAX_RECIPIENT, bottlesText } from "@/lib/edit/give-away-text";
import type { Edit } from "@/lib/edit/types";
import { todayIso, wineName } from "@/lib/format";
import { isLeaveEmpty } from "@/lib/ingest/messages";
import { createAdminClient, type AdminClient } from "@/lib/supabase/admin";
import { answerCallback, clearKeyboard, editMessage, escapeHtml, sendMessage } from "@/lib/telegram/api";
import type { TgCallbackQuery, TgInlineKeyboard } from "@/lib/telegram/types";
import { editQuestion, proposalKeyboard, storeEditProposal } from "./edits";
import { isHeldPrice, openFlows, strongNewConcern } from "./pending";

export const GIVE_SOURCE = "telegram_give";

export type GiveDraft = {
  kind: "give";
  step: "recipient" | "done";
  itemId: string;
  count: number;
  /** „Pintia 2019“ (ohne HTML) */
  title: string;
};

const data = (action: "n" | "x", jobId: string) => `gw:${action}:${jobId}`;
export const isGiveCallback = (value: string | undefined) => /^gw:[nx]:[0-9a-f-]{36}$/.test(value ?? "");

type Screen = { text: string; keyboard: TgInlineKeyboard };

/** „An wen?“ stellen (ändert noch nichts); null, wenn die Charge nicht mehr passt. */
export async function startGiveAway(db: AdminClient, chatId: number, itemId: string, count: number): Promise<Screen | null> {
  const { data: item, error } = await db
    .from("inventory_items")
    .select("id, wine_id, vintage_year, status, quantity, wine:wines(name, producer)")
    .eq("id", itemId)
    .maybeSingle();
  if (error) throw error;
  if (!item?.wine || item.status !== "sealed" || count < 1 || count > item.quantity) return null;

  // Es gibt immer nur eine offene Frage „An wen?“.
  const { error: closeError } = await db
    .from("ingest_jobs")
    .update({ status: "discarded" })
    .eq("source", GIVE_SOURCE)
    .eq("telegram_chat_id", chatId)
    .eq("status", "needs_review");
  if (closeError) throw closeError;
  const draft: GiveDraft = { kind: "give", step: "recipient", itemId, count, title: `${item.wine.name} ${item.vintage_year ?? "o. J."}` };
  const { data: job, error: jobError } = await db
    .from("ingest_jobs")
    .insert({
      source: GIVE_SOURCE,
      telegram_chat_id: chatId,
      status: "needs_review",
      matched_wine_id: item.wine_id,
      inventory_item_id: item.id,
      extracted: draft as unknown as Json,
    })
    .select("id")
    .single();
  if (jobError) throw jobError;
  return {
    text: `🎁 <b>${escapeHtml(wineName(item.wine))} ${item.vintage_year ?? "o. J."}</b> · ${bottlesText(count)}\n${T.giveToWhom}`,
    keyboard: {
      inline_keyboard: [[{ text: "Ohne Namen", callback_data: data("n", job.id) }, { text: "✖️ Abbrechen", callback_data: data("x", job.id) }]],
    },
  };
}

/** Wartet gerade „An wen?“ auf eine Antwort? Nur, wenn es der zuletzt angefasste Ablauf ist. */
export async function findGiveAwaitingText(db: AdminClient, chatId: number) {
  const latest = (await openFlows(db, chatId)).find((j) => j.status === "needs_review" && j.source !== "telegram_edit" && !isHeldPrice(j));
  if (latest?.source !== GIVE_SOURCE) return null;
  const draft = latest.extracted as unknown as GiveDraft;
  return draft.step === "recipient" ? { id: latest.id, draft } : null;
}

export type GiveAnswer = { kind: "to"; to: string | null } | { kind: "cancel" } | { kind: "new" };

/**
 * Antwort auf „An wen?“: Name („Adrian“, „an die Nachbarn“), ohne Namen, abbrechen – oder ein
 * neues Anliegen (Frage, Befehl, ganzer Satz). Nichts wird direkt gebucht: es folgt [Ja] [Nein].
 */
export function giveAnswer(text: string): GiveAnswer {
  const t = text.trim().replace(/\s+/g, " ");
  if (isLeaveEmpty(t) || /^(ohne( namen?)?|niemand(em|en)?|egal|weiss (ich )?nicht( mehr)?)[.!]?$/i.test(t)) return { kind: "to", to: null };
  if (/^(abbrechen|stopp?|nein|doch nicht)[.!]?$/i.test(t)) return { kind: "cancel" };
  const gave = t.match(/^an\s+(.{1,60}?)\s+(?:ver|ge)schenkt[.!]?$/i);
  if (gave) return { kind: "to", to: gave[1] };
  // „2 Pintia verschenkt“, „Rioja gekauft“, „Pintia öffnen“: kein Name.
  if (/^\d/.test(t) || /(^|\s)(verschenk\w*|geschenkt|gekauft|getrunken|ausgetrunken|probiert|öffnen|löschen|umlagern|bewerten)(?=$|[\s.!])/i.test(t)) return { kind: "new" };
  const sentence = /^(ich|was|wie|wieviele?|wo|wann|wer|warum|welche[rsnm]?|hast|habe?|haben|gib|zeig|such|öffne|lösch|notier|trink)\b/i.test(t);
  if (strongNewConcern(t) || t.includes("?") || (sentence && t.includes(" ")) || t.split(" ").length > 7 || t.length > MAX_RECIPIENT) return { kind: "new" };
  return { kind: "to", to: t.replace(/^an\s+/i, "").replace(/\.$/, "").trim() || null };
}

/** Frage schliessen (genau einmal) – danach kann kein zweiter Klick und kein Text mehr landen. */
async function claim(db: AdminClient, jobId: string, chatId: number, status: "confirmed" | "discarded") {
  const { data: job, error } = await db
    .from("ingest_jobs")
    .update({ status })
    .eq("id", jobId)
    .eq("source", GIVE_SOURCE)
    .eq("telegram_chat_id", chatId)
    .eq("status", "needs_review")
    .select("extracted")
    .maybeSingle();
  if (error) throw error;
  return (job?.extracted ?? null) as unknown as GiveDraft | null;
}

/** Vorschlag mit [Ja] [Nein] (geprüft gegen den aktuellen Stand). */
async function proposal(db: AdminClient, chatId: number, draft: GiveDraft, to: string | null): Promise<{ text: string; keyboard?: TgInlineKeyboard }> {
  const edit: Edit = { kind: "giveAway", itemId: draft.itemId, count: draft.count, givenAt: todayIso(), givenTo: to };
  const prepared = await prepareEdit(db, edit);
  if (!prepared.ok) return { text: `⚠️ ${escapeHtml(prepared.error)}` };
  const jobId = await storeEditProposal(db, chatId, edit, prepared.preview);
  return { text: editQuestion(prepared.preview, edit), keyboard: proposalKeyboard(jobId, edit) };
}

/** Getippte Antwort auf „An wen?“ (kein neues Anliegen, siehe giveAnswer). */
export async function handleGiveText(db: AdminClient, jobId: string, chatId: number, answer: Exclude<GiveAnswer, { kind: "new" }>) {
  const draft = await claim(db, jobId, chatId, answer.kind === "cancel" ? "discarded" : "confirmed");
  if (!draft) return void (await sendMessage(chatId, T.alreadyDone));
  if (answer.kind === "cancel") return void (await sendMessage(chatId, T.giveCancelled(draft.title)));
  const next = await proposal(db, chatId, draft, answer.to);
  await sendMessage(chatId, next.text, next.keyboard);
}

export async function handleGiveCallback(cb: TgCallbackQuery) {
  const [, action, jobId] = (cb.data ?? "").split(":");
  const chatId = cb.message?.chat.id;
  const messageId = cb.message?.message_id;
  if (chatId == null || messageId == null) return answerCallback(cb.id);
  const db = createAdminClient();
  const draft = await claim(db, jobId, chatId, action === "x" ? "discarded" : "confirmed");
  if (!draft) {
    await answerCallback(cb.id, T.alreadyDone);
    await clearKeyboard(chatId, messageId).catch(() => undefined);
    return;
  }
  await answerCallback(cb.id);
  if (action === "x") {
    await editMessage(chatId, messageId, T.giveCancelled(draft.title));
    return;
  }
  const next = await proposal(db, chatId, draft, null);
  await editMessage(chatId, messageId, next.text, next.keyboard);
}
