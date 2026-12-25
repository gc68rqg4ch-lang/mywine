-- Preis-Herkunft beim Aufteilen einer Charge erhalten.
-- open_bottle und move_bottles zählten die Spalten beim Abspalten einzeln auf; price_source und
-- price_note gingen dabei vergessen. Grundlage: Live-Fassung der Funktionen (DB-Version 20261225091928).
--
-- - open_bottle, move_bottles: beim Aufteilen die ganze Zeile kopieren (wie give_away_bottles) und
--   nur die abweichenden Felder setzen – künftige Spalten kommen automatisch mit.
-- - move_bottles, undo_open_bottle: nur zusammenführen, wenn dabei keine Angaben verloren gehen
--   (Preis-Herkunft, Bewertungen, Jahrgangsnotizen, Fotos) – gleiche Bedingungen wie undo_give_away.
-- - undo_open_bottle: beim Zusammenführen ziehen ältere Verknüpfungen (Kauf im Journal, Fotos,
--   Bewertungen, Verkostungen, Erfassungen) zur Charge mit, statt leer zu werden.
-- Sonst unverändert: Berechtigung, Fehlercodes, search_path, Rechte, Journal, Rückgabewerte.

-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.open_bottle(p_item_id uuid, p_fill_level_percent smallint DEFAULT 100, p_date_opened date DEFAULT CURRENT_DATE)
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  v_item public.inventory_items;
  v_open public.inventory_items;
  v_open_id uuid;
begin
  if not private.is_member() and coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  if p_fill_level_percent is null or p_fill_level_percent not between 0 and 100 then
    raise exception 'fill level must be between 0 and 100' using errcode = '22023';
  end if;

  select * into v_item
  from public.inventory_items
  where id = p_item_id
  for update;

  if not found then
    raise exception 'inventory item % not found', p_item_id using errcode = 'P0002';
  end if;

  if v_item.status <> 'sealed' or v_item.quantity < 1 then
    raise exception 'inventory item % is not a sealed batch with bottles left', p_item_id
      using errcode = '22023';
  end if;

  if v_item.quantity = 1 then
    update public.inventory_items
    set status = 'open'
    where id = v_item.id;

    v_open_id := v_item.id;
  else
    update public.inventory_items
    set quantity = quantity - 1
    where id = v_item.id;

    -- Ganze Zeile kopieren, damit alle Merkmale mitkommen (auch künftige Spalten).
    v_open := v_item;
    v_open.id := gen_random_uuid();
    v_open.quantity := 1;
    v_open.status := 'open';
    v_open.created_at := now();
    v_open.updated_at := now();
    insert into public.inventory_items select (v_open).*;

    v_open_id := v_open.id;
  end if;

  insert into public.open_bottle_details (inventory_item_id, fill_level_percent, date_opened)
  values (v_open_id, p_fill_level_percent, coalesce(p_date_opened, current_date))
  on conflict (inventory_item_id) do update
    set fill_level_percent = excluded.fill_level_percent,
        date_opened = excluded.date_opened;

  return v_open_id;
end;
$function$;

-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.move_bottles(p_item_id uuid, p_quantity integer, p_house text, p_room text, p_compartment text DEFAULT NULL::text, p_location text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  v_src public.inventory_items;
  v_new public.inventory_items;
  v_target uuid;
  v_from text;
  v_to text;
  v_prev text := coalesce(current_setting('mywine.import', true), '');
begin
  if not private.is_member() and coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  select * into v_src from public.inventory_items where id = p_item_id for update;
  if v_src.id is null then
    raise exception 'Charge nicht gefunden' using errcode = 'P0002';
  end if;
  if v_src.status = 'drunk' then
    raise exception 'Getrunkene Flaschen lassen sich nicht verschieben' using errcode = '22023';
  end if;
  if v_src.status = 'given_away' then
    raise exception 'Verschenkte Flaschen lassen sich nicht verschieben' using errcode = '22023';
  end if;
  if p_quantity is null or p_quantity < 1 or p_quantity > v_src.quantity then
    raise exception 'Anzahl muss zwischen 1 und % liegen', v_src.quantity using errcode = '22023';
  end if;

  v_from := concat_ws(' / ', v_src.storage_house, v_src.storage_room, v_src.storage_compartment, v_src.storage_location);
  v_to   := concat_ws(' / ', nullif(p_house, ''), nullif(p_room, ''), nullif(p_compartment, ''), nullif(p_location, ''));
  if v_from = v_to then
    return v_src.id;
  end if;

  perform set_config('mywine.import', 'on', true);

  -- Gleiche Charge am Ziel? Trägt die Quelle Angaben, die der Ziel-Charge fehlen oder dort anders
  -- sind (Preis-Herkunft, Bewertung, Notiz, Fotos), bleibt sie eine eigene Charge (wie undo_give_away).
  if v_src.status = 'sealed' then
    select i.id into v_target
      from public.inventory_items i
     where i.id <> v_src.id and i.status = 'sealed'
       and i.wine_id = v_src.wine_id
       and i.vintage_year     is not distinct from v_src.vintage_year
       and i.bottle_size_ml   is not distinct from v_src.bottle_size_ml
       and i.purchase_price   is not distinct from v_src.purchase_price
       and i.regular_price    is not distinct from v_src.regular_price
       and i.currency         is not distinct from v_src.currency
       and i.purchased_at     is not distinct from v_src.purchased_at
       and i.vendor_id        is not distinct from v_src.vendor_id
       and i.is_gift          is not distinct from v_src.is_gift
       and i.gift_from        is not distinct from v_src.gift_from
       and concat_ws(' / ', i.storage_house, i.storage_room, i.storage_compartment, i.storage_location) = v_to
       and (v_src.price_source is null or i.price_source = v_src.price_source)
       and (v_src.price_note is null or i.price_note = v_src.price_note)
       and (v_src.vintage_rating is null or i.vintage_rating = v_src.vintage_rating)
       and (v_src.vintage_notes is null or i.vintage_notes = v_src.vintage_notes)
       and (v_src.personal_wine_rating is null or i.personal_wine_rating = v_src.personal_wine_rating)
       and (v_src.personal_vintage_rating is null or i.personal_vintage_rating = v_src.personal_vintage_rating)
       and i.photo_urls @> v_src.photo_urls
     limit 1
     for update;
  end if;

  if v_target is not null then
    update public.inventory_items set quantity = quantity + p_quantity where id = v_target;
  elsif p_quantity = v_src.quantity then
    update public.inventory_items
       set storage_house = nullif(p_house, ''), storage_room = nullif(p_room, ''),
           storage_compartment = nullif(p_compartment, ''), storage_location = nullif(p_location, '')
     where id = v_src.id;
    v_target := v_src.id;
  else
    -- Ganze Zeile kopieren, damit alle Merkmale mitkommen (auch künftige Spalten).
    v_new := v_src;
    v_new.id := gen_random_uuid();
    v_new.quantity := p_quantity;
    v_new.storage_house := nullif(p_house, '');
    v_new.storage_room := nullif(p_room, '');
    v_new.storage_compartment := nullif(p_compartment, '');
    v_new.storage_location := nullif(p_location, '');
    v_new.created_at := now();
    v_new.updated_at := now();
    insert into public.inventory_items select (v_new).*;

    v_target := v_new.id;
  end if;

  -- Quelle anpassen
  if v_target <> v_src.id then
    if p_quantity = v_src.quantity then
      update public.inventory_events set inventory_item_id = v_target where inventory_item_id = v_src.id;
      update public.wine_media       set inventory_item_id = v_target where inventory_item_id = v_src.id;
      update public.wine_ratings     set inventory_item_id = v_target where inventory_item_id = v_src.id;
      update public.wine_tastings    set inventory_item_id = v_target where inventory_item_id = v_src.id;
      update public.ingest_jobs      set inventory_item_id = v_target where inventory_item_id = v_src.id;
      delete from public.inventory_items where id = v_src.id;
    else
      update public.inventory_items set quantity = quantity - p_quantity where id = v_src.id;
    end if;
  end if;

  insert into public.inventory_events (event_type, wine_id, vintage_year, inventory_item_id,
    quantity, bottle_size_ml, price, currency, storage_from, storage_to)
  values ('moved', v_src.wine_id, v_src.vintage_year, v_target,
    p_quantity, v_src.bottle_size_ml, v_src.purchase_price, v_src.currency, v_from, v_to);

  perform set_config('mywine.import', v_prev, true);
  return v_target;
end;
$function$;

-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.undo_open_bottle(p_item_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  v_item public.inventory_items;
  v_opened_at timestamptz;
  v_target public.inventory_items;
  v_sealed_id uuid;
  v_prev_import text;
begin
  if not private.is_member() and coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  select * into v_item
  from public.inventory_items
  where id = p_item_id
  for update;

  if not found then
    raise exception 'inventory item % not found', p_item_id using errcode = 'P0002';
  end if;

  if v_item.status <> 'open' then
    raise exception 'inventory item % is not an open bottle', p_item_id using errcode = '22023';
  end if;

  select d.created_at into v_opened_at
  from public.open_bottle_details d
  where d.inventory_item_id = p_item_id
  for update;

  if v_opened_at is null or v_opened_at < now() - interval '24 hours' then
    raise exception 'bottle % was opened more than 24 hours ago', p_item_id using errcode = 'UO001';
  end if;

  if exists (select 1 from public.wine_ratings  r where r.inventory_item_id = p_item_id and r.created_at >= v_opened_at)
  or exists (select 1 from public.wine_tastings t where t.inventory_item_id = p_item_id and t.created_at >= v_opened_at)
  or exists (select 1 from public.wine_media    m where m.inventory_item_id = p_item_id and m.created_at >= v_opened_at)
  or exists (select 1 from public.ingest_jobs   j where j.inventory_item_id = p_item_id and j.created_at >= v_opened_at) then
    raise exception 'bottle % already has ratings, tastings, photos or entries', p_item_id using errcode = 'UO002';
  end if;

  -- Keine neuen Journal-Einträge durch die Trigger (nur diese Transaktion).
  v_prev_import := coalesce(current_setting('mywine.import', true), '');
  perform set_config('mywine.import', 'on', true);

  delete from public.inventory_events
   where inventory_item_id = p_item_id and event_type in ('opened', 'fill_changed');

  delete from public.open_bottle_details where inventory_item_id = p_item_id;

  -- Ungeöffnete Charge mit denselben Merkmalen wie beim Abspalten (open_bottle kopiert sie).
  -- Trägt die Flasche Angaben, die der Charge fehlen oder dort anders sind (Preis-Herkunft,
  -- Bewertung, Notiz, Fotos), bleibt sie eine eigene Charge (wie undo_give_away).
  select * into v_target
  from public.inventory_items s
  where s.id <> v_item.id
    and s.status = 'sealed'
    and s.wine_id = v_item.wine_id
    and s.vintage_year is not distinct from v_item.vintage_year
    and s.bottle_size_ml is not distinct from v_item.bottle_size_ml
    and s.purchase_price is not distinct from v_item.purchase_price
    and s.regular_price is not distinct from v_item.regular_price
    and s.currency is not distinct from v_item.currency
    and s.purchased_at is not distinct from v_item.purchased_at
    and s.vendor_id is not distinct from v_item.vendor_id
    and s.is_gift is not distinct from v_item.is_gift
    and s.gift_from is not distinct from v_item.gift_from
    and s.storage_house is not distinct from v_item.storage_house
    and s.storage_room is not distinct from v_item.storage_room
    and s.storage_compartment is not distinct from v_item.storage_compartment
    and s.storage_location is not distinct from v_item.storage_location
    and (v_item.price_source is null or s.price_source = v_item.price_source)
    and (v_item.price_note is null or s.price_note = v_item.price_note)
    and (v_item.vintage_rating is null or s.vintage_rating = v_item.vintage_rating)
    and (v_item.vintage_notes is null or s.vintage_notes = v_item.vintage_notes)
    and (v_item.personal_wine_rating is null or s.personal_wine_rating = v_item.personal_wine_rating)
    and (v_item.personal_vintage_rating is null or s.personal_vintage_rating = v_item.personal_vintage_rating)
    and s.photo_urls @> v_item.photo_urls
  order by s.created_at
  limit 1
  for update;

  if found then
    update public.inventory_items set quantity = quantity + 1 where id = v_target.id;
    -- Verknüpfungen aus der Zeit vor dem Öffnen (war es die letzte Flasche der Charge) ziehen mit.
    update public.inventory_events set inventory_item_id = v_target.id where inventory_item_id = v_item.id;
    update public.wine_media       set inventory_item_id = v_target.id where inventory_item_id = v_item.id;
    update public.wine_ratings     set inventory_item_id = v_target.id where inventory_item_id = v_item.id;
    update public.wine_tastings    set inventory_item_id = v_target.id where inventory_item_id = v_item.id;
    update public.ingest_jobs      set inventory_item_id = v_target.id where inventory_item_id = v_item.id;
    delete from public.inventory_items where id = v_item.id;
    v_sealed_id := v_target.id;
  else
    -- Letzte Flasche (bzw. inzwischen umgelagert): die Position selbst wieder zu.
    update public.inventory_items set status = 'sealed', quantity = 1 where id = v_item.id;
    v_sealed_id := v_item.id;
  end if;

  perform set_config('mywine.import', v_prev_import, true);
  return v_sealed_id;
end;
$function$;
