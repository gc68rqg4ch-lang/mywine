import type { Metadata } from "next";
import { Suspense } from "react";
import { BackLink } from "@/components/back-link";
import { ListMemory } from "@/components/cellar/list-memory";
import { BottleCount, WineCard } from "@/components/cellar/wine-card";
import { getMemberSession } from "@/lib/auth";
import { givenBottles, givenEntries } from "@/lib/cellar/given";
import { wineHref } from "@/lib/cellar/wine-page";
import { formatDate } from "@/lib/format";
import { loadLabelPhotos } from "@/lib/media/store";

export const metadata: Metadata = { title: "Verschenkt" };

/** Alle verschenkten Flaschen, neueste zuerst (ohne Lagerort-Filter: sie liegen nirgends mehr). */
export default async function GivenAwayPage() {
  const { supabase } = await getMemberSession();
  const { data, error } = await supabase
    .from("cellar_overview")
    .select("inventory_item_id, wine_id, name, producer, type, vintage_year, quantity, given_at, given_to")
    .eq("status", "given_away")
    .order("given_at", { ascending: false });
  if (error) throw error;
  const entries = givenEntries(data ?? []);
  const bottles = givenBottles(data ?? []);
  const photo = await loadLabelPhotos(supabase, [...new Set(entries.map((e) => e.wineId))]);

  return (
    <div className="stack-lg">
      <BackLink base="/getrunken" label="Getrunken" />
      <header className="stack-sm">
        <h1 className="page-title">🎁 Verschenkt</h1>
        <p className="muted">{bottles === 1 ? "1 Flasche" : `${bottles} Flaschen`}</p>
      </header>
      {entries.length ? (
        <ul className="list list-cols">
          {entries.map((e) => (
            <WineCard
              key={e.itemId}
              href={wineHref(e.wineId, e.year, { von: "verschenkt" })}
              type={e.type}
              producer={e.producer}
              title={e.name}
              meta={[String(e.year ?? "o. J."), formatDate(e.givenAt), e.givenTo ? `an ${e.givenTo}` : null]}
              aside={<BottleCount bottles={e.bottles} />}
              photo={photo(e.wineId, e.year)}
            />
          ))}
        </ul>
      ) : (
        <p className="muted">Noch keine Flaschen verschenkt.</p>
      )}
      <Suspense fallback={null}>
        <ListMemory basePath="/verschenkt" />
      </Suspense>
    </div>
  );
}
