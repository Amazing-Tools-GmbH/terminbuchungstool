-- =====================================================================
-- Panel im Kontakt ist standardmäßig aktiv (neue und bestehende Mandanten).
-- Owner/Admins können es unter Admin → Pipedrive-Verbindung weiterhin
-- ausschalten.
-- =====================================================================

alter table public.tenants alter column panel_person_enabled set default true;
update public.tenants set panel_person_enabled = true where not panel_person_enabled;
