-- Flaschen verschenken (2/2): ungeöffnete Flaschen als „verschenkt“ ausbuchen (Wein und
-- Spirituosen gleich). Verschenkte Flaschen zählen nicht als Bestand, offen oder getrunken und
-- bleiben mit Datum und Empfänger nachvollziehbar. Gekauft bleibt gekauft (Kaufstatistik).
-- Nicht verwechseln mit is_gift / gift_from (Flaschen, die wir geschenkt bekommen haben).
--
-- - inventory_items: given_at (verschenkt am), given_to (an wen, freiwillig)
-- - give_away_bottles: ganze Charge oder Teilmenge verschenken, genau ein Journal-Eintrag
-- - undo_give_away: jederzeit rückgängig, wenn möglich mit der passenden Charge zusammengeführt
-- - sync_given_away_event: Datum, Empfänger oder Anzahl geändert → Journal-Eintrag zieht mit
--   (wie sync_drunk_event_date)
-- - move_bottles, log_inventory_events: verschenkte Flaschen wie getrunkene behandeln
-- - cellar_overview: given_at, given_to; Bestandeswert nur noch für sealed und open
--
-- Geprüft, keine Änderung nötig: cellar_wines, cellar_wine_summary, storage_locations und
-- tasted_wines (nur sealed/open), open_bottle, undo_open_bottle, spirit_bottle_empty,
-- set_drunk_at, sync_drunk_event_date, clear_want_to_buy_on_purchase, change_vintage,
-- delete_bottles, delete_wine.

alter table public.inventory_items
  add column if not exists given_at date,
  add column if not exists given_to text;

comment on column public.inventory_items.given_at is 'Verschenkt am (nur status given_away)';
comment on column public.inventory_items.given_to is 'Verschenkt an (freiwillig, nur status given_away); nicht gift_from (geschenkt bekommen von)';

-- ---------------------------------------------------------------------------
-- Verschenken. Gibt die verschenkte Position zurück.
-- Fehler: 42501 nicht berechtigt, P0002 nicht gefunden, 22023 ungültige Angabe.

CREATE OR REPLACE FUNCTION public.give_away_bottles(
  p_item_id uuid,
  p_quantity integer DEFAULT 1,
  p_given_at date DEFAULT NULL,
  p_given_to text DEFAULT NULL
)
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  v_item public.inventory_items;
  v_given public.inventory_items;
  v_today date := (now() at time zone 'Europe/Zurich')::date;
  v_given_at date := coalesce(p_given_at, v_today);
  v_given_to text := nullif(btrim(p_given_to, E' \t\r\n'), '');
  v_prev text := coalesce(current_setting('mywine.import', true), '');
begin
  if not private.is_member() and coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  select * into v_item from public.inventory_items where id = p_item_id for update;
  if not found then
    raise exception 'inventory item % not found', p_item_id using errcode = 'P0002';
  end if;
  if v_item.status <> 'sealed' or v_item.quantity < 1 then
    raise exception 'inventory item % is not a sealed batch with bottles left', p_item_id
      using errcode = '22023';
  end if;
  if p_quantity is null or p_quantity < 1 or p_quantity > v_item.quantity then
    raise exception 'Anzahl muss zwischen 1 und % liegen', v_item.quantity using errcode = '22023';
  end if;
  if v_given_at > v_today then
    raise exception 'Datum darf nicht in der Zukunft liegen' using errcode = '22023';
  end if;

  -- Keine zusätzlichen Journal-Einträge durch die Trigger (nur diese Transaktion).
  perform set_config('mywine.import', 'on', true);

  if p_quantity = v_item.quantity then
    update public.inventory_items
       set status = 'given_away', given_at = v_given_at, given_to = v_given_to
     where id = v_item.id;
    v_given := v_item;
  else
    update public.inventory_items set quantity = quantity - p_quantity where id = v_item.id;

    -- Ganze Zeile kopieren, damit alle Merkmale mitkommen (auch künftige Spalten).
    v_given := v_item;
    v_given.id := gen_random_uuid();
    v_given.quantity := p_quantity;
    v_given.status := 'given_away';
    v_given.given_at := v_given_at;
    v_given.given_to := v_given_to;
    v_given.created_at := now();
    v_given.updated_at := now();
    insert into public.inventory_items select (v_given).*;
  end if;

  -- Mittag UTC: bleibt in Europe/Zurich sicher derselbe Tag (wie „Getrunken am“ in der App).
  insert into public.inventory_events (event_type, occurred_at, wine_id, vintage_year, inventory_item_id,
    quantity, bottle_size_ml, price, currency, storage_from, note)
  values ('given_away', (v_given_at + time '12:00') at time zone 'UTC', v_item.wine_id, v_item.vintage_year, v_given.id,
    p_quantity, v_item.bottle_size_ml, v_item.purchase_price, v_item.currency,
    nullif(concat_ws(' / ', v_item.storage_house, v_item.storage_room, v_item.storage_compartment, v_item.storage_location), ''),
    v_given_to);

  perform set_config('mywine.import', v_prev, true);
  return v_given.id;
end;
$function$;

revoke all on function public.give_away_bottles(uuid, integer, date, text) from public, anon;
grant execute on function public.give_away_bottles(uuid, integer, date, text) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Verschenken rückgängig (ohne Frist). Gibt die ungeöffnete Charge zurück.

CREATE OR REPLACE FUNCTION public.undo_give_away(p_item_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  v_item public.inventory_items;
  v_target uuid;
  v_prev text := coalesce(current_setting('mywine.import', true), '');
begin
  if not private.is_member() and coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  select * into v_item from public.inventory_items where id = p_item_id for update;
  if not found then
    raise exception 'inventory item % not found', p_item_id using errcode = 'P0002';
  end if;
  if v_item.status <> 'given_away' then
    raise exception 'inventory item % is not given away', p_item_id using errcode = '22023';
  end if;

  perform set_config('mywine.import', 'on', true);

  delete from public.inventory_events
   where inventory_item_id = v_item.id and event_type = 'given_away';

  -- Ungeöffnete Charge mit denselben Merkmalen (wie undo_open_bottle). Dazu: Trägt die
  -- verschenkte Position Angaben, die der Charge fehlen (Bewertung, Preis-Hinweis, Fotos …),
  -- wird nicht zusammengeführt, damit nichts verloren geht.
  select s.id into v_target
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

  if v_target is not null then
    update public.inventory_items set quantity = quantity + v_item.quantity where id = v_target;
    update public.inventory_events set inventory_item_id = v_target where inventory_item_id = v_item.id;
    update public.wine_media       set inventory_item_id = v_target where inventory_item_id = v_item.id;
    update public.wine_ratings     set inventory_item_id = v_target where inventory_item_id = v_item.id;
    update public.wine_tastings    set inventory_item_id = v_target where inventory_item_id = v_item.id;
    update public.ingest_jobs      set inventory_item_id = v_target where inventory_item_id = v_item.id;
    delete from public.inventory_items where id = v_item.id;
  else
    update public.inventory_items
       set status = 'sealed', given_at = null, given_to = null
     where id = v_item.id;
    v_target := v_item.id;
  end if;

  perform set_config('mywine.import', v_prev, true);
  return v_target;
end;
$function$;

revoke all on function public.undo_give_away(uuid) from public, anon;
grant execute on function public.undo_give_away(uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Datum, Empfänger oder Anzahl einer verschenkten Position geändert: Journal-Eintrag mitziehen.

CREATE OR REPLACE FUNCTION public.sync_given_away_event()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
  if new.status = 'given_away' and old.status = 'given_away'
     and (new.given_at, new.given_to, new.quantity) is distinct from (old.given_at, old.given_to, old.quantity) then
    update public.inventory_events
       set occurred_at = coalesce((new.given_at + time '12:00') at time zone 'UTC', occurred_at),
           note = new.given_to,
           quantity = new.quantity
     where inventory_item_id = new.id and event_type = 'given_away';
  end if;
  return new;
end;
$function$;

drop trigger if exists inventory_items_sync_given_away_event on public.inventory_items;
create trigger inventory_items_sync_given_away_event
  after update of given_at, given_to, quantity on public.inventory_items
  for each row execute function public.sync_given_away_event();

-- ---------------------------------------------------------------------------
-- Journal-Trigger: Verschenkte Flaschen sind nicht mehr im Bestand – wie bei getrunkenen kein
-- „moved“ (Lagerort) und kein „deleted“ (Löschen). Sonst unverändert.

CREATE OR REPLACE FUNCTION public.log_inventory_events()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  v_skip boolean := coalesce(current_setting('mywine.import', true), '') = 'on';
  v_from text; v_to text;
begin
  if v_skip then
    return coalesce(new, old);
  end if;

  if tg_op = 'INSERT' then
    if new.status = 'sealed' and new.quantity > 0 then
      insert into public.inventory_events (event_type, occurred_at, wine_id, vintage_year, inventory_item_id,
        quantity, bottle_size_ml, price, currency, vendor_id, storage_to)
      values ('purchased', coalesce(new.purchased_at::timestamptz, now()), new.wine_id, new.vintage_year, new.id,
        new.quantity, new.bottle_size_ml, new.purchase_price, new.currency, new.vendor_id,
        concat_ws(' / ', new.storage_house, new.storage_room, new.storage_compartment, new.storage_location));
    end if;
    return new;

  elsif tg_op = 'UPDATE' then
    if new.status = 'drunk' and old.status is distinct from 'drunk' then
      insert into public.inventory_events (event_type, occurred_at, wine_id, vintage_year, inventory_item_id,
        quantity, bottle_size_ml, price, currency, rating)
      values ('drunk', coalesce(new.drunk_at, now()), new.wine_id, new.vintage_year, new.id,
        greatest(new.quantity, 1), new.bottle_size_ml, new.purchase_price, new.currency, new.personal_wine_rating);
    end if;

    v_from := concat_ws(' / ', old.storage_house, old.storage_room, old.storage_compartment, old.storage_location);
    v_to   := concat_ws(' / ', new.storage_house, new.storage_room, new.storage_compartment, new.storage_location);
    if v_from is distinct from v_to and new.status not in ('drunk', 'given_away') then
      insert into public.inventory_events (event_type, wine_id, vintage_year, inventory_item_id,
        quantity, bottle_size_ml, storage_from, storage_to)
      values ('moved', new.wine_id, new.vintage_year, new.id, new.quantity, new.bottle_size_ml, v_from, v_to);
    end if;
    return new;

  elsif tg_op = 'DELETE' then
    if old.status not in ('drunk', 'given_away') then
      insert into public.inventory_events (event_type, wine_id, vintage_year, inventory_item_id,
        quantity, bottle_size_ml, price, currency)
      values ('deleted', old.wine_id, old.vintage_year, null, old.quantity, old.bottle_size_ml,
        old.purchase_price, old.currency);
    end if;
    return old;
  end if;
  return null;
end;
$function$;

-- ---------------------------------------------------------------------------
-- move_bottles: verschenkte Flaschen ablehnen wie getrunkene. Sonst unverändert.

CREATE OR REPLACE FUNCTION public.move_bottles(p_item_id uuid, p_quantity integer, p_house text, p_room text, p_compartment text DEFAULT NULL::text, p_location text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  v_src public.inventory_items;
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

  -- gleiche Charge am Ziel?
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
    insert into public.inventory_items (wine_id, vintage_year, vintage_rating, vintage_notes, quantity, bottle_size_ml,
      purchase_price, currency, storage_house, storage_room, storage_compartment, storage_location, status,
      personal_wine_rating, personal_vintage_rating, photo_urls, regular_price, purchased_at, vendor_id, is_gift, gift_from)
    values (v_src.wine_id, v_src.vintage_year, v_src.vintage_rating, v_src.vintage_notes, p_quantity, v_src.bottle_size_ml,
      v_src.purchase_price, v_src.currency, nullif(p_house, ''), nullif(p_room, ''), nullif(p_compartment, ''), nullif(p_location, ''),
      v_src.status, v_src.personal_wine_rating, v_src.personal_vintage_rating, v_src.photo_urls, v_src.regular_price,
      v_src.purchased_at, v_src.vendor_id, v_src.is_gift, v_src.gift_from)
    returning id into v_target;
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
-- cellar_overview: given_at und given_to am Ende; Bestandeswert nur für sealed und open.
-- Rechte bleiben bei create or replace erhalten.

create or replace view public.cellar_overview
with (security_invoker = true) as
 SELECT i.id AS inventory_item_id,
    w.id AS wine_id,
    w.name,
    w.producer,
    w.country,
    w.region,
    w.appellation,
    w.type,
    w.grapes,
    w.alcohol_content,
    i.vintage_year,
    i.vintage_rating,
    i.status,
    i.quantity,
    i.bottle_size_ml,
    i.purchase_price,
    i.currency,
        CASE
            WHEN i.status IN ('sealed', 'open') THEN i.quantity::numeric * i.purchase_price
            ELSE 0::numeric
        END AS stock_value,
    i.storage_house,
    i.storage_room,
    i.storage_compartment,
    i.storage_location,
    i.personal_wine_rating,
    i.personal_vintage_rating,
    o.fill_level_percent,
    o.date_opened,
    i.regular_price,
        CASE
            WHEN i.status IN ('sealed', 'open') THEN i.quantity::numeric * COALESCE(i.regular_price, i.purchase_price)
            ELSE 0::numeric
        END AS stock_value_regular,
    i.purchased_at,
    i.vendor_id,
    ve.name AS vendor_name,
    i.is_gift,
    i.drunk_at,
    wv.drink_from_year,
    wv.drink_until_year,
        CASE
            WHEN ((wv.drink_from_year IS NULL) AND (wv.drink_until_year IS NULL)) THEN 'unknown'::text
            WHEN ((wv.drink_until_year IS NOT NULL) AND (wv.drink_until_year < (EXTRACT(year FROM CURRENT_DATE))::integer)) THEN 'overdue'::text
            WHEN ((wv.drink_from_year IS NOT NULL) AND (wv.drink_from_year > (EXTRACT(year FROM CURRENT_DATE))::integer)) THEN 'wait'::text
            ELSE 'ready'::text
        END AS drink_status,
    w.spirit_category_id,
    COALESCE(sp.id, sc.id) AS spirit_main_category_id,
    COALESCE(sp.name, sc.name) AS spirit_main_category,
        CASE
            WHEN (sp.id IS NOT NULL) THEN sc.name
            ELSE NULL::text
        END AS spirit_sub_category,
    w.age_years,
    w.cask,
    w.distilled_year,
    w.bottled_year,
    i.given_at,
    i.given_to
   FROM ((((((inventory_items i
     JOIN wines w ON ((w.id = i.wine_id)))
     LEFT JOIN open_bottle_details o ON ((o.inventory_item_id = i.id)))
     LEFT JOIN vendors ve ON ((ve.id = i.vendor_id)))
     LEFT JOIN wine_vintages wv ON (((wv.wine_id = i.wine_id) AND (COALESCE(wv.vintage_year, 0) = COALESCE(i.vintage_year, 0)))))
     LEFT JOIN spirit_categories sc ON ((sc.id = w.spirit_category_id)))
     LEFT JOIN spirit_categories sp ON ((sp.id = sc.parent_id)));
