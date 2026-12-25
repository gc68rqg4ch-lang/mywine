/** Jahrgänge zusammenführen (change_vintage): Trinkfenster als Einheit, Rangfolge der Quellen. */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

test("change_vintage: Trinkfenster kommt ganz aus einer Zeile, bessere Quelle zuerst", () => {
  const DIR = "supabase/migrations";
  const sql = readdirSync(DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .flatMap((f) => readFileSync(`${DIR}/${f}`, "utf8").match(/create or replace function public\.change_vintage\([\s\S]*?\n(?:\$function\$|\$\$);/gi) ?? [])
    .at(-1)!;
  assert.match(sql, /array\['manual', 'label', 'research', 'estimate'\]/);
  for (const c of ["drink_from_year", "drink_until_year", "drink_window_source", "drink_window_note"]) {
    assert.match(sql, new RegExp(`${c}\\s+= v_window\\.${c},`), c);
  }
  assert.doesNotMatch(sql, /coalesce\(v_dst\.drink_(from|until)/, "nie einzeln aufgefüllt");
  assert.match(sql, /taste_profile_checked_at = v_checked_at/);
});
