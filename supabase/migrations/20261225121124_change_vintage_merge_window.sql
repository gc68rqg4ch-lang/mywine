-- Trinkfenster beim Zusammenführen von Jahrgängen richtig übernehmen (change_vintage, ganzer Jahrgang,
-- Ziel existiert schon). Grundlage: Live-Fassung der Funktion (DB-Version 20261225114815).
--
-- - Trinkfenster ist eine Einheit: from, until, source und note kommen aus derselben Zeile, nie gemischt.
--   Hat nur eine Zeile ein Fenster, gilt dieses. Haben beide eines: manual vor label vor research vor
--   estimate, bei gleicher Quelle das Ziel. Fenster ohne Quelle zählt als manual (wie im Code).
-- - taste_profile_checked_at gehört zum Geschmacksprofil, das am Ende gilt. Hat keiner der beiden
--   Jahrgänge ein Profil: Datum des Ziels, sonst das des alten Jahrgangs.
-- Sonst unverändert: einzelne Charge, Ziel existiert nicht, Rebsorten, Geschmacksprofil, Bewertungen,
-- Journal, Berechtigung, Fehlercodes, search_path, Rechte.

CREATE OR REPLACE FUNCTION public.change_vintage(p_wine_id uuid, p_from integer, p_to integer, p_item_id uuid DEFAULT NULL::uuid)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  v_src public.wine_vintages;
  v_dst public.wine_vintages;
  v_window public.wine_vintages;
  v_ranking constant text[] := array['manual', 'label', 'research', 'estimate'];
  v_src_has boolean;
  v_dst_has boolean;
  v_checked_at timestamptz;
begin
  if not private.is_member() and coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  if p_to is not null and (p_to < 1800 or p_to > extract(year from now())::int + 1) then
    raise exception 'ungültiger Jahrgang %', p_to using errcode = '22023';
  end if;

  if p_from is not distinct from p_to then
    return;
  end if;

  -- Nur eine Charge umhängen
  if p_item_id is not null then
    update public.inventory_items
       set vintage_year = p_to
     where id = p_item_id and wine_id = p_wine_id and vintage_year is not distinct from p_from;
    if not found then
      raise exception 'Charge % passt nicht zu Wein/Jahrgang', p_item_id using errcode = 'P0002';
    end if;

    update public.inventory_events set vintage_year = p_to where inventory_item_id = p_item_id;

    -- Fotos dieser Flasche ziehen mit; Bewertungen und Verkostungen bleiben beim alten Jahrgang.
    update public.wine_media set vintage_year = p_to
     where inventory_item_id = p_item_id and wine_id = p_wine_id;

    insert into public.wine_vintages (wine_id, vintage_year)
    select p_wine_id, p_to
    where not exists (select 1 from public.wine_vintages
                       where wine_id = p_wine_id and vintage_year is not distinct from p_to);
    return;
  end if;

  -- Ganzen Jahrgang verschieben
  select * into v_src from public.wine_vintages
   where wine_id = p_wine_id and vintage_year is not distinct from p_from for update;
  select * into v_dst from public.wine_vintages
   where wine_id = p_wine_id and vintage_year is not distinct from p_to for update;

  if v_src.id is not null and v_dst.id is not null then
    -- Trinkfenster: „ab“, „bis“, Quelle und Notiz immer zusammen aus derselben Zeile. Nur eine hat ein
    -- Fenster → dieses; beide → bessere Quelle, bei gleicher das Ziel. Ohne Quelle gilt als von Hand.
    v_src_has := v_src.drink_from_year is not null or v_src.drink_until_year is not null;
    v_dst_has := v_dst.drink_from_year is not null or v_dst.drink_until_year is not null;
    v_window := v_dst;
    if v_src_has and (not v_dst_has
        or array_position(v_ranking, coalesce(v_src.drink_window_source, 'manual'))
         < array_position(v_ranking, coalesce(v_dst.drink_window_source, 'manual'))) then
      v_window := v_src;
    elsif not v_src_has and not v_dst_has
        and v_dst.drink_window_source is null and v_dst.drink_window_note is null then
      v_window := v_src;  -- kein Fenster, höchstens Quelle/Notiz (z. B. bewusst leer gelassen)
    end if;

    -- Letzte Profilsuche: gehört zum Geschmacksprofil, das unten gilt (Ziel vor altem Jahrgang).
    if exists (select 1 from public.wine_taste_profiles
                where wine_id = p_wine_id and vintage_year is not distinct from p_to) then
      v_checked_at := v_dst.taste_profile_checked_at;
    elsif exists (select 1 from public.wine_taste_profiles
                   where wine_id = p_wine_id and vintage_year is not distinct from p_from) then
      v_checked_at := v_src.taste_profile_checked_at;
    else
      v_checked_at := coalesce(v_dst.taste_profile_checked_at, v_src.taste_profile_checked_at);
    end if;

    update public.wine_vintages set
      drink_from_year     = v_window.drink_from_year,
      drink_until_year    = v_window.drink_until_year,
      drink_window_source = v_window.drink_window_source,
      drink_window_note   = v_window.drink_window_note,
      vintage_rating      = coalesce(v_dst.vintage_rating,  v_src.vintage_rating),
      personal_rating     = coalesce(v_dst.personal_rating, v_src.personal_rating),
      notes               = coalesce(v_dst.notes,           v_src.notes),
      taste_profile_checked_at = v_checked_at
    where id = v_dst.id;
    delete from public.wine_vintages where id = v_src.id;
  elsif v_src.id is not null then
    update public.wine_vintages set vintage_year = p_to where id = v_src.id;
  else
    insert into public.wine_vintages (wine_id, vintage_year)
    select p_wine_id, p_to
    where not exists (select 1 from public.wine_vintages
                       where wine_id = p_wine_id and vintage_year is not distinct from p_to);
  end if;

  -- Rebsorten: hat das Ziel schon eigene Angaben, gelten diese
  if exists (select 1 from public.wine_grape_shares
              where wine_id = p_wine_id and vintage_year is not distinct from p_to) then
    delete from public.wine_grape_shares
     where wine_id = p_wine_id and vintage_year is not distinct from p_from and p_from is not null;
  else
    update public.wine_grape_shares set vintage_year = p_to
     where wine_id = p_wine_id and vintage_year is not distinct from p_from and p_from is not null;
  end if;

  -- Geschmacksprofil: hat das Ziel schon eines, gilt dieses
  if exists (select 1 from public.wine_taste_profiles
              where wine_id = p_wine_id and vintage_year is not distinct from p_to) then
    delete from public.wine_taste_profiles
     where wine_id = p_wine_id and vintage_year is not distinct from p_from;
  else
    update public.wine_taste_profiles set vintage_year = p_to
     where wine_id = p_wine_id and vintage_year is not distinct from p_from;
  end if;

  update public.inventory_items      set vintage_year = p_to where wine_id = p_wine_id and vintage_year is not distinct from p_from;
  update public.inventory_events     set vintage_year = p_to where wine_id = p_wine_id and vintage_year is not distinct from p_from;
  update public.wine_ratings         set vintage_year = p_to where wine_id = p_wine_id and vintage_year is not distinct from p_from;
  update public.wine_tastings        set vintage_year = p_to where wine_id = p_wine_id and vintage_year is not distinct from p_from;
  update public.wine_media           set vintage_year = p_to where wine_id = p_wine_id and vintage_year is not distinct from p_from;
  update public.wine_encounters      set vintage_year = p_to where wine_id = p_wine_id and vintage_year is not distinct from p_from;
  update public.research_suggestions set vintage_year = p_to where wine_id = p_wine_id and vintage_year is not distinct from p_from;
end;
$function$;
