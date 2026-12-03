-- =====================================================================
-- Persönlicher Buchungslink als Feld im Deal (firmenweit, owner/admin):
--   tenants.pd_link_field_enabled  an/aus (Panel + Admin → Pipedrive-Verbindung)
--   tenants.pd_link_field_key      field_code des Deal-Felds „Buchungslink“
--                                  (vom Server-Auftrag angelegt bzw. gefunden)
--   Auftrag deal_link: Feld sicherstellen, Link in den Deal der Einladung
--   schreiben. Braucht in Pipedrive den Scope deal-fields:full.
-- =====================================================================

alter table public.tenants
  add column pd_link_field_enabled boolean not null default false,
  add column pd_link_field_key text check (pd_link_field_key is null or pd_link_field_key ~ '^[A-Za-z0-9_]{1,64}$');

alter table public.pipedrive_jobs drop constraint if exists pipedrive_jobs_type_check;
alter table public.pipedrive_jobs add constraint pipedrive_jobs_type_check
  check (type in ('booking_activity', 'cancel_activity', 'invitation_note', 'link_contact', 'deal_lost', 'attendee_contacts', 'deal_link'));
