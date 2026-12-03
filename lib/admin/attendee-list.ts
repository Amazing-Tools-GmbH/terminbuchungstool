import "server-only";
/**
 * Teilnehmerliste je Event (Admin → Events: Druckansicht + CSV-Export).
 * Je Termin alle aktiven Buchungen; weitere Personen als eigene Zeilen
 * (E-Mail, wenn sie mit eigener Einladung eingetragen wurden).
 * Läuft als angemeldeter Benutzer (RLS: Mitglieder lesen).
 */
import { withActor } from "@/lib/db";
import { formatDateTime, formatSlot } from "@/lib/datetime";
import type { AdminContext } from "@/lib/auth/admin";
import { at } from "@/lib/texts/admin";

export type AttendeeRow = {
  kind: "booking" | "extra";
  name: string;
  email: string | null;
  organization: string | null;
  /** nur bei der Buchung selbst: Personen gesamt */
  seats: number | null;
  /** bei weiteren Personen: gebucht über (Name des Hauptkunden) */
  bookedWith: string | null;
  bookedBy: string | null;
  bookedAt: string;
};
export type AttendeeSlot = { id: string; date: string; weekdayShort: string; time: string; location: string | null; capacity: number; booked: number; rows: AttendeeRow[] };
export type AttendeeList = { event: { id: string; title: string; location: string | null }; slots: AttendeeSlot[]; persons: number; past: boolean };

export async function loadAttendeeList(ctx: AdminContext, eventId: string, opts: { past: boolean }): Promise<AttendeeList | null> {
  const tz = ctx.tenant.timezone;
  return withActor(ctx.actor, async (db) => {
    const { rows: ev } = await db.query<{ id: string; title: string; location: string | null }>(
      "select id, title, location from public.events where id = $1 and tenant_id = $2",
      [eventId, ctx.tenant.id],
    );
    if (!ev[0]) return null;
    const { rows: slots } = await db.query<{ id: string; starts_at: Date; ends_at: Date; location: string | null; capacity: number }>(
      `select s.id, s.starts_at, s.ends_at, coalesce(s.location, $3) as location, s.capacity
         from public.slots s
        where s.event_id = $1 and s.tenant_id = $2 and s.status <> 'cancelled' and ($4 or s.ends_at > now())
        order by s.starts_at`,
      [eventId, ctx.tenant.id, ev[0].location, opts.past],
    );
    const { rows: bookings } = await db.query<{
      id: string; slot_id: string; name: string; email: string; seats: number; extra_attendees: string[];
      organization_name: string | null; booked_by_name: string | null; created_at: Date;
      guests: { name: string; email: string }[] | null;
    }>(
      `select b.id, b.slot_id, b.name, b.email, b.seats, b.extra_attendees, i.organization_name,
              coalesce(m.display_name, m.email) as booked_by_name, b.created_at,
              (select jsonb_agg(jsonb_build_object('name', g.name, 'email', g.email) order by g.created_at)
                 from public.booking_guests g where g.booking_id = b.id and g.status = 'confirmed') as guests
         from public.bookings b
         join public.invitations i on i.id = b.invitation_id
         left join public.tenant_members m on m.tenant_id = b.tenant_id and m.user_id = b.booked_by
        where b.tenant_id = $1 and b.status = 'confirmed' and b.slot_id = any($2::uuid[])
        order by b.created_at`,
      [ctx.tenant.id, slots.map((s) => s.id)],
    );
    let persons = 0;
    const list: AttendeeSlot[] = slots.map((s) => {
      const f = formatSlot(s.starts_at, s.ends_at, tz);
      const rows: AttendeeRow[] = [];
      let booked = 0;
      for (const b of bookings.filter((x) => x.slot_id === s.id)) {
        booked += b.seats;
        const bookedBy = b.booked_by_name ?? at("attendees.byCustomer");
        const bookedAt = formatDateTime(b.created_at, tz);
        rows.push({ kind: "booking", name: b.name, email: b.email, organization: b.organization_name, seats: b.seats, bookedWith: null, bookedBy, bookedAt });
        const free = [...(b.guests ?? [])];
        for (const name of b.extra_attendees ?? []) {
          const gi = free.findIndex((g) => g.name === name);
          const g = gi >= 0 ? free.splice(gi, 1)[0]! : null;
          rows.push({ kind: "extra", name, email: g?.email ?? null, organization: b.organization_name, seats: null, bookedWith: b.name, bookedBy, bookedAt });
        }
      }
      persons += booked;
      return { id: s.id, date: f.date, weekdayShort: f.weekdayShort, time: f.time, location: s.location, capacity: s.capacity, booked, rows };
    });
    return { event: ev[0], slots: list, persons, past: opts.past };
  });
}

/** CSV für Excel: Semikolon, UTF-8 mit BOM, Werte in Anführungszeichen; Formel-Injection entschärft */
export function attendeeCsv(list: AttendeeList): string {
  const cell = (v: string | number | null) => {
    let s = v === null ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  };
  const head = ["date", "time", "location", "name", "email", "organization", "kind", "seats", "bookedWith", "bookedBy", "bookedAt"].map((k) =>
    at(`attendees.col.${k}` as never),
  );
  const lines = [head.map(cell).join(";")];
  for (const s of list.slots)
    for (const r of s.rows)
      lines.push(
        [
          `${s.weekdayShort}, ${s.date}`,
          s.time,
          s.location,
          r.name,
          r.email,
          r.organization,
          at(r.kind === "booking" ? "attendees.kind.booking" : "attendees.kind.extra"),
          r.seats,
          r.bookedWith,
          r.bookedBy,
          r.bookedAt,
        ]
          .map(cell)
          .join(";"),
      );
  return "﻿" + lines.join("\r\n") + "\r\n";
}
