/** Aufteilen und Zusammenführen von Chargen (DB-Funktionen): keine Spalte geht verloren. */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const DIR = "supabase/migrations";

/** Neueste Fassung einer Funktion in den Migrationen. */
function latest(name: string) {
  const re = new RegExp(`create or replace function public\\.${name}\\([\\s\\S]*?\\n(?:\\$function\\$|\\$\\$);`, "gi");
  const all = readdirSync(DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .flatMap((f) => readFileSync(`${DIR}/${f}`, "utf8").match(re) ?? []);
  assert.ok(all.length, `${name} nicht gefunden`);
  return all.at(-1)!;
}

test("Aufteilen kopiert die ganze Zeile – keine einzeln aufgezählten Spalten", () => {
  for (const fn of ["open_bottle", "move_bottles", "give_away_bottles"]) {
    const sql = latest(fn);
    assert.match(sql, /insert into public\.inventory_items select \(v_\w+\)\.\*;/, fn);
    assert.doesNotMatch(sql, /insert into public\.inventory_items\s*\(/, fn);
  }
});

test("Zusammenführen nur, wenn dabei keine Angaben verloren gehen", () => {
  for (const fn of ["move_bottles", "undo_open_bottle", "undo_give_away"]) {
    const sql = latest(fn);
    for (const c of ["price_source", "price_note", "vintage_rating", "vintage_notes", "personal_wine_rating", "personal_vintage_rating"]) {
      assert.match(sql, new RegExp(`\\((\\w+)\\.${c} is null or \\w+\\.${c} = \\1\\.${c}\\)`), `${fn}: ${c}`);
    }
    assert.match(sql, /\w+\.photo_urls @> \w+\.photo_urls/, fn);
    for (const t of ["inventory_events", "wine_media", "wine_ratings", "wine_tastings", "ingest_jobs"]) {
      assert.match(sql, new RegExp(`update public\\.${t}\\s+set inventory_item_id = v_target`), `${fn}: ${t}`);
    }
  }
});
