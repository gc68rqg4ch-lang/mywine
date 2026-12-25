-- Flaschen verschenken (1/2): neuer Status „given_away“ und neues Journal-Ereignis „given_away“.
-- Nicht verwechseln mit is_gift / gift_from (Flaschen, die wir geschenkt bekommen haben).
-- Eigene Datei – ein neuer Enum-Wert darf nicht in derselben Transaktion verwendet werden
-- (Spalten, Funktionen und View folgen in der nächsten Migration).

alter type public.inventory_status add value if not exists 'given_away';
alter type public.event_type add value if not exists 'given_away';
