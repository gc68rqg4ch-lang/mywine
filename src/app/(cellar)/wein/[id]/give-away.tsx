"use client";

import { useActionState, useState } from "react";
import { MAX_RECIPIENT, bottlesText } from "@/lib/edit/give-away-text";
import { saveEdit } from "../../edit-actions";

function ErrorNote({ text }: { text?: string }) {
  return text ? (
    <p className="notice notice-error" role="alert">
      {text}
    </p>
  ) : null;
}

/**
 * „🎁 Verschenken“ bei jeder ungeöffneten Charge: Anzahl (nur bei mehr als 1), „An wen“
 * (freiwillig) und Datum. Danach bleibt man auf der Weinseite; die Meldung steht oben.
 */
export function GiveAwayForm({ itemId, quantity, today, von }: { itemId: string; quantity: number; today: string; von?: string }) {
  const [open, setOpen] = useState(false);
  const [state, action, pending] = useActionState(saveEdit, undefined);

  if (!open) {
    return (
      <div>
        <button type="button" className="btn btn-sm" onClick={() => setOpen(true)}>
          🎁 Verschenken
        </button>
      </div>
    );
  }
  return (
    <form action={action} className="stack-sm unit-form" aria-label="Flaschen verschenken">
      <input type="hidden" name="kind" value="giveAway" />
      <input type="hidden" name="itemId" value={itemId} />
      {von && <input type="hidden" name="von" value={von} />}
      <div className="edit-grid">
        {quantity > 1 && (
          <label className="field">
            <span>Anzahl (von {quantity})</span>
            <input name="count" type="number" inputMode="numeric" min={1} max={quantity} step={1} defaultValue={1} required />
          </label>
        )}
        <label className="field">
          <span>An wen</span>
          <input name="givenTo" type="text" maxLength={MAX_RECIPIENT} placeholder="freiwillig" autoComplete="off" />
        </label>
        <label className="field">
          <span>Datum</span>
          <input name="givenAt" type="date" max={today} defaultValue={today} required />
        </label>
      </div>
      <ErrorNote text={state?.error} />
      <div className="row">
        <button type="submit" className="btn btn-primary btn-sm" disabled={pending}>
          {pending ? "Wird gespeichert …" : "Verschenken"}
        </button>
        <button type="button" className="btn btn-ghost btn-sm" disabled={pending} onClick={() => setOpen(false)}>
          Abbrechen
        </button>
      </div>
    </form>
  );
}

/** „↩️ Rückgängig“ bei verschenkten Flaschen, zweistufig (jederzeit möglich). */
export function UndoGiveAway({ itemId, quantity, von }: { itemId: string; quantity: number; von?: string }) {
  const [asking, setAsking] = useState(false);
  const [state, action, pending] = useActionState(saveEdit, undefined);

  if (!asking) {
    return (
      <div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAsking(true)}>
          ↩️ Rückgängig
        </button>
      </div>
    );
  }
  return (
    <form action={action} className="stack-sm" aria-label="Verschenken rückgängig machen">
      <input type="hidden" name="kind" value="undoGiveAway" />
      <input type="hidden" name="itemId" value={itemId} />
      {von && <input type="hidden" name="von" value={von} />}
      <p className="small">{bottlesText(quantity)} wieder als ungeöffnet in den Bestand buchen?</p>
      <ErrorNote text={state?.error} />
      <div className="row">
        <button type="submit" className="btn btn-primary btn-sm" disabled={pending}>
          {pending ? "Wird gespeichert …" : "Ja, rückgängig"}
        </button>
        <button type="button" className="btn btn-ghost btn-sm" disabled={pending} onClick={() => setAsking(false)}>
          Abbrechen
        </button>
      </div>
    </form>
  );
}
