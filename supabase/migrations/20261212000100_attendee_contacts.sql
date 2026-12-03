-- =====================================================================
-- Zusätzliche Personen einer Buchung werden in Pipedrive eigene Kontakte
-- mit eigenem (immer neuem) Deal und eigener Termin-Aktivität.
--   bookings.pd_attendees  Zuordnung je weiterer Person (nur Schlüssel und
--                          Pipedrive-IDs, keine Namen/E-Mails):
--                          [{ key, person_id, deal_id, activity_id }]
--   Auftrag attendee_contacts (nach booking_activity): Kontakt per E-Mail
--   suchen bzw. anlegen (ohne E-Mail immer neu), Deal anlegen, Aktivität
--   anlegen/aktualisieren. cancel_activity löscht auch diese Aktivitäten.
-- =====================================================================

alter table public.bookings add column pd_attendees jsonb not null default '[]'::jsonb;

alter table public.pipedrive_jobs drop constraint if exists pipedrive_jobs_type_check;
alter table public.pipedrive_jobs add constraint pipedrive_jobs_type_check
  check (type in ('booking_activity', 'cancel_activity', 'invitation_note', 'link_contact', 'deal_lost', 'attendee_contacts'));
