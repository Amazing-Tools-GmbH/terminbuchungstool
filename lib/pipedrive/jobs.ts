/**
 * Aufträge an Pipedrive (public.pipedrive_jobs), Verarbeitung wie die Mail-
 * Outbox: SKIP LOCKED, Wiederholung mit Backoff, nach MAX_ATTEMPTS failed.
 * Eine Buchung scheitert nie an Pipedrive – Fehler landen nur hier.
 *
 *   booking_activity  Aktivität im Deal anlegen bzw. bei Umbuchung aktualisieren
 *                     (Eigentümer = einladender Mitarbeiter)
 *   cancel_activity   Aktivität löschen + Notiz "storniert"
 *   invitation_note   Notiz "Link gesendet" (wenn die Mail nicht über Pipedrive ging)
 *   link_contact      öffentlicher Link: Kontakt/Deal zuordnen bzw. anlegen
 *   deal_lost         Absage im Panel mit „Deal verloren“: Deal-Status lost
 *   deal_link         persönlichen Buchungslink ins Deal-Feld „Buchungslink“ schreiben
 *                     (Feld bei Bedarf anlegen, Scope deal-fields:full)
 *   attendee_contacts weitere Personen der Buchung: je Person Kontakt (per E-Mail
 *                     gesucht, sonst/ohne E-Mail neu), neuer Deal, eigene Aktivität
 *
 * Zugang: bevorzugt der des einladenden Mitarbeiters, sonst der aus der Installation.
 */
import type pg from "pg";
import { withActorOn } from "@/lib/db/actor";
import { decryptSecret } from "@/lib/crypto/secretbox";
import { escapeHtml } from "@/lib/mail/templates";
import { formatSlot } from "@/lib/datetime";
import { at } from "@/lib/texts/admin";
import type { ActivityInput, PipedriveApiAccess, PipedriveCrm } from "./crm";
import { PipedriveError } from "./client";

export const PD_MAX_ATTEMPTS = 6;
const BACKOFF_MINUTES = [1, 5, 15, 60, 240, 720];
const STALE_LOCK_MINUTES = 10;

export type PdJobDeps = {
  crm: PipedriveCrm;
  /** Zugang für den Mandanten; userId = einladender Mitarbeiter (bevorzugt) */
  access: (tenantId: string, userId: string | null) => Promise<PipedriveApiAccess | null>;
};

type JobRow = { id: string; tenant_id: string; type: "booking_activity" | "cancel_activity" | "invitation_note" | "link_contact" | "deal_lost" | "attendee_contacts" | "deal_link"; payload: Record<string, unknown>; attempts: number };
export type PdJobResult = { done: number; requeued: number; failed: number };

const asService = <T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>) => withActorOn(pool, { role: "service_role" }, fn);

export async function processPipedriveJobs(pool: pg.Pool, deps: PdJobDeps, opts: { limit?: number; tenantId?: string } = {}): Promise<PdJobResult> {
  const rows = await asService(pool, async (c) => {
    const { rows } = await c.query<JobRow>(
      `update public.pipedrive_jobs j
          set status = 'sending', locked_at = now(), attempts = j.attempts + 1
        where j.id in (
          select id from public.pipedrive_jobs
           where ((status = 'queued' and next_attempt_at <= now())
              or (status = 'sending' and locked_at < now() - make_interval(mins => $2)))
             and ($3::uuid is null or tenant_id = $3)
           order by created_at
           limit $1
           for update skip locked)
        returning id, tenant_id, type, payload, attempts`,
      [opts.limit ?? 20, STALE_LOCK_MINUTES, opts.tenantId ?? null],
    );
    return rows;
  });
  const result: PdJobResult = { done: 0, requeued: 0, failed: 0 };
  for (const job of rows) {
    try {
      await runJob(pool, deps, job);
      await asService(pool, (c) => c.query("update public.pipedrive_jobs set status = 'done', done_at = now(), locked_at = null, last_error = null where id = $1", [job.id]));
      result.done++;
    } catch (err) {
      const e = err as PipedriveError | Error;
      const permanent = (e instanceof PipedriveError && e.status !== undefined && e.status >= 400 && e.status < 500 && e.status !== 429 && e.status !== 401) || job.attempts >= PD_MAX_ATTEMPTS || e.message.startsWith("TB:");
      if (permanent) {
        await asService(pool, (c) => c.query("update public.pipedrive_jobs set status = 'failed', locked_at = null, last_error = $2 where id = $1", [job.id, e.message]));
        result.failed++;
      } else {
        const wait = BACKOFF_MINUTES[Math.min(job.attempts - 1, BACKOFF_MINUTES.length - 1)]!;
        await asService(pool, (c) =>
          c.query(
            "update public.pipedrive_jobs set status = 'queued', locked_at = null, last_error = $2, next_attempt_at = now() + make_interval(mins => $3) where id = $1",
            [job.id, e.message, wait],
          ),
        );
        result.requeued++;
      }
    }
  }
  return result;
}

type BookingInfo = {
  id: string;
  name: string;
  email: string;
  seats: number;
  extra_attendees: string[];
  pipedrive_activity_id: string | null;
  starts_at: Date;
  ends_at: Date;
  location: string | null;
  event_title: string;
  deal_id: string | null;
  person_id: string | null;
  created_by: string | null;
  owner_pd_id: string | null;
  timezone: string;
  prev_activity_id: string | null;
  activity_type: string;
  guests: { name: string; email: string }[] | null;
  organization_name: string | null;
  pd_attendees: PdAttendee[];
  prev_pd_attendees: PdAttendee[] | null;
  pipeline_id: string | null;
  stage_id: string | null;
  status: string;
};

/** Zuordnung einer weiteren Person zu Pipedrive (bookings.pd_attendees) */
type PdAttendee = { key: string; person_id: number | null; deal_id: number | null; activity_id: number | null };

async function loadBooking(pool: pg.Pool, tenantId: string, bookingId: string): Promise<BookingInfo | null> {
  return asService(pool, async (c) => {
    const { rows } = await c.query<BookingInfo>(
      `select b.id, b.name, b.email, b.seats, b.extra_attendees, b.pipedrive_activity_id::text,
              s.starts_at, s.ends_at, coalesce(s.location, e.location) as location, e.title as event_title,
              i.pipedrive_deal_id::text as deal_id, i.pipedrive_person_id::text as person_id, i.created_by,
              m.pipedrive_user_id::text as owner_pd_id, t.timezone, t.pd_activity_type as activity_type,
              (select jsonb_agg(jsonb_build_object('name', g.name, 'email', g.email) order by g.created_at)
                 from public.booking_guests g where g.booking_id = b.id and g.status = 'confirmed') as guests,
              (select p.pipedrive_activity_id::text from public.bookings p
                where p.replaced_by = b.id and p.pipedrive_activity_id is not null limit 1) as prev_activity_id,
              i.organization_name, b.pd_attendees,
              (select p.pd_attendees from public.bookings p
                where p.replaced_by = b.id and p.pd_attendees <> '[]'::jsonb limit 1) as prev_pd_attendees,
              t.new_deal_pipeline_id::text as pipeline_id, t.new_deal_stage_id::text as stage_id, b.status::text as status
         from public.bookings b
         join public.slots s on s.id = b.slot_id
         join public.events e on e.id = s.event_id
         join public.invitations i on i.id = b.invitation_id
         join public.tenants t on t.id = b.tenant_id
         left join public.tenant_members m on m.tenant_id = b.tenant_id and m.user_id = i.created_by
        where b.id = $1 and b.tenant_id = $2`,
      [bookingId, tenantId],
    );
    return rows[0] ?? null;
  });
}

async function accessFor(deps: PdJobDeps, tenantId: string, userId: string | null): Promise<PipedriveApiAccess> {
  const a = await deps.access(tenantId, userId);
  if (!a) throw new Error("TB:pipedrive_not_connected");
  return a;
}

async function runJob(pool: pg.Pool, deps: PdJobDeps, job: JobRow): Promise<void> {
  if (job.type === "deal_lost") {
    // Absage im Panel mit „Deal verloren“ (public.panel_cancel_booking)
    const dealId = Number(job.payload.deal_id);
    if (!dealId) return;
    const access = await accessFor(deps, job.tenant_id, typeof job.payload.user_id === "string" ? job.payload.user_id : null);
    const reason = typeof job.payload.reason === "string" && job.payload.reason ? job.payload.reason : at("pd.lostReason");
    await deps.crm.markDealLost(access, dealId, reason);
    return;
  }
  if (job.type === "invitation_note") {
    const inv = await asService(pool, async (c) => {
      const { rows } = await c.query<{ name: string; deal_id: string | null; person_id: string | null; created_by: string | null; slot_ids: string[] | null; timezone: string }>(
        `select i.name, i.pipedrive_deal_id::text as deal_id, i.pipedrive_person_id::text as person_id, i.created_by,
                i.allowed_slot_ids as slot_ids, t.timezone
           from public.invitations i join public.tenants t on t.id = i.tenant_id
          where i.id = $1 and i.tenant_id = $2`,
        [job.payload.invitation_id, job.tenant_id],
      );
      const r = rows[0];
      // ohne Deal und ohne Kontakt (z. B. öffentlicher Link vor dem Anlegen) nichts zu tun
      if (!r?.deal_id && !r?.person_id) return null;
      const { rows: slots } = r.slot_ids?.length
        ? await c.query<{ starts_at: Date; ends_at: Date }>("select starts_at, ends_at from public.slots where id = any($1::uuid[]) order by starts_at", [r.slot_ids])
        : { rows: [] };
      return { ...r, slots };
    });
    if (!inv) return;
    const offer = inv.slots.length
      ? inv.slots.map((s) => { const f = formatSlot(s.starts_at, s.ends_at, inv.timezone); return `${f.weekdayShort}, ${f.date}, ${f.time}`; }).join("; ")
      : at("pd.note.offerAll");
    const access = await accessFor(deps, job.tenant_id, inv.created_by);
    await deps.crm.addNote(access, {
      dealId: inv.deal_id ? Number(inv.deal_id) : null,
      personId: inv.person_id ? Number(inv.person_id) : null,
      html: `<p>${escapeHtml(at("pd.note.invited", { name: inv.name, offer }))}</p>`,
    });
    return;
  }

  if (job.type === "link_contact") {
    await linkContact(pool, deps, job);
    return;
  }

  if (job.type === "deal_link") {
    await dealLink(pool, deps, job);
    return;
  }

  const b = await loadBooking(pool, job.tenant_id, String(job.payload.booking_id ?? ""));
  // Einträge am Deal bzw. – ohne Deal – am Kontakt
  if (!b?.deal_id && !b?.person_id) return;
  const access = await accessFor(deps, job.tenant_id, b.created_by);

  if (job.type === "booking_activity") {
    const personId = b.person_id ? Number(b.person_id) : null;
    // ohne einladenden Mitarbeiter (öffentlicher Link): Besitzer des Deals
    let ownerId = b.owner_pd_id ? Number(b.owner_pd_id) : null;
    if (!ownerId && b.deal_id) ownerId = (await deps.crm.getDeal(access, Number(b.deal_id)).catch(() => null))?.ownerId ?? null;
    const input = activityInput(b, {
      ownerId,
      dealId: b.deal_id ? Number(b.deal_id) : null,
      personId,
      // Kunde (mit Kontakt verknüpft) und weitere Teilnehmer mit E-Mail als Gäste
      attendees: [
        { email: b.email, name: b.name, personId },
        ...(b.guests ?? []).map((g) => ({ email: g.email, name: g.name, personId: null })),
      ],
    });
    let activityId: number;
    const existing = b.pipedrive_activity_id ?? b.prev_activity_id;
    if (existing) {
      try {
        await deps.crm.updateActivity(access, Number(existing), input);
        activityId = Number(existing);
      } catch (err) {
        // in Pipedrive gelöscht -> neu anlegen
        if (err instanceof PipedriveError && err.status === 404) activityId = await deps.crm.createActivity(access, input);
        else throw err;
      }
    } else {
      activityId = await deps.crm.createActivity(access, input);
    }
    await asService(pool, async (c) => {
      await c.query("update public.bookings set pipedrive_activity_id = $2 where id = $1", [b.id, activityId]);
      // weitere Personen: eigene Kontakte, Deals und Aktivitäten (eigener Auftrag)
      if (b.extra_attendees?.length) {
        await c.query(
          `insert into public.pipedrive_jobs (tenant_id, type, payload)
           select $1, 'attendee_contacts', jsonb_build_object('booking_id', $2::text)
            where not exists (select 1 from public.pipedrive_jobs
                               where tenant_id = $1 and type = 'attendee_contacts' and status in ('queued', 'sending')
                                 and payload->>'booking_id' = $2::text)`,
          [job.tenant_id, b.id],
        );
      }
    });
    return;
  }

  if (job.type === "attendee_contacts") {
    await attendeeContacts(pool, deps, access, b);
    return;
  }

  // cancel_activity
  for (const a of b.pd_attendees ?? []) {
    if (a.activity_id) await deps.crm.deleteActivity(access, a.activity_id);
  }
  if ((b.pd_attendees ?? []).some((a) => a.activity_id)) {
    const cleared = b.pd_attendees.map((a) => ({ ...a, activity_id: null }));
    await asService(pool, (c) => c.query("update public.bookings set pd_attendees = $2 where id = $1", [b.id, JSON.stringify(cleared)]));
  }
  if (b.pipedrive_activity_id) {
    await deps.crm.deleteActivity(access, Number(b.pipedrive_activity_id));
    await asService(pool, (c) => c.query("update public.bookings set pipedrive_activity_id = null where id = $1", [b.id]));
  }
  const f = formatSlot(b.starts_at, b.ends_at, b.timezone);
  await deps.crm.addNote(access, {
    dealId: b.deal_id ? Number(b.deal_id) : null,
    personId: b.person_id ? Number(b.person_id) : null,
    html: `<p>${escapeHtml(at("pd.note.cancelled", { event: b.event_title, date: `${f.date}, ${f.time}`, seats: b.seats }))}</p>`,
  });
}

/**
 * Persönlichen Buchungslink in das Deal-Feld „Buchungslink“ schreiben. Das Feld
 * wird einmal gesucht bzw. angelegt (tenants.pd_link_field_key); wurde es in
 * Pipedrive gelöscht, wird es neu angelegt.
 */
async function dealLink(pool: pg.Pool, deps: PdJobDeps, job: JobRow): Promise<void> {
  const r = await asService(pool, async (c) => {
    const { rows } = await c.query<{ deal_id: string | null; link_enc: string | null; created_by: string | null; enabled: boolean; field_key: string | null }>(
      `select i.pipedrive_deal_id::text as deal_id, i.link_enc, i.created_by, t.pd_link_field_enabled as enabled, t.pd_link_field_key as field_key
         from public.invitations i join public.tenants t on t.id = i.tenant_id
        where i.id = $1 and i.tenant_id = $2`,
      [job.payload.invitation_id, job.tenant_id],
    );
    return rows[0] ?? null;
  });
  if (!r?.enabled || !r.deal_id || !r.link_enc) return;
  const link = decryptSecret(r.link_enc);
  const access = await accessFor(deps, job.tenant_id, r.created_by);
  const name = at("pd.linkField.name");
  const ensureField = async (): Promise<string> => {
    let code: string | null;
    try {
      code = (await deps.crm.findDealField(access, name)) ?? (await deps.crm.createDealField(access, name));
    } catch (err) {
      if (err instanceof PipedriveError && err.status === 403) throw new PipedriveError("api", at("pd.linkField.scope"), 403);
      throw err;
    }
    await asService(pool, (c) => c.query("update public.tenants set pd_link_field_key = $2 where id = $1", [job.tenant_id, code]));
    return code;
  };
  let code = r.field_key ?? (await ensureField());
  try {
    await deps.crm.setDealField(access, Number(r.deal_id), code, link);
  } catch (err) {
    // Feld in Pipedrive gelöscht/umbenannt -> neu suchen bzw. anlegen, einmal wiederholen
    if (!(err instanceof PipedriveError && err.status === 400)) throw err;
    await asService(pool, (c) => c.query("update public.tenants set pd_link_field_key = null where id = $1", [job.tenant_id]));
    code = await ensureField();
    await deps.crm.setDealField(access, Number(r.deal_id), code, link);
  }
}

/** Termin-Aktivität (Kunde bzw. weitere Person) */
function activityInput(
  b: BookingInfo,
  who: { ownerId: number | null; dealId: number | null; personId: number | null; attendees: ActivityInput["attendees"] },
): ActivityInput {
  const minutes = Math.max(15, Math.round((new Date(b.ends_at).getTime() - new Date(b.starts_at).getTime()) / 60000));
  const lines = [
    at("pd.activity.note", { name: b.name, email: b.email }),
    ...(b.extra_attendees?.length ? [at("pd.activity.extra", { names: b.extra_attendees.join(", ") })] : []),
    ...(b.location ? [at("pd.activity.location", { location: b.location })] : []),
  ];
  return {
    subject: at("pd.activity.subject", { event: b.event_title, seats: b.seats }),
    type: b.activity_type,
    attendees: who.attendees,
    ownerId: who.ownerId,
    dealId: who.dealId,
    personId: who.personId,
    start: new Date(b.starts_at),
    durationMinutes: minutes,
    note: lines.map((l) => `<p>${escapeHtml(l)}</p>`).join(""),
  };
}

/** Weitere Personen der Buchung mit E-Mail (falls als Teilnehmer mit eigener Einladung eingetragen) und stabilem Schlüssel */
export function attendeeList(extra: string[], guests: { name: string; email: string }[]): { key: string; name: string; email: string | null }[] {
  const free = [...guests];
  const seen = new Map<string, number>();
  return extra.map((name) => {
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    const gi = free.findIndex((g) => g.name === name);
    const g = gi >= 0 ? free.splice(gi, 1)[0]! : null;
    return { key: `${name.trim().toLowerCase()}#${n}`, name, email: g?.email?.trim().toLowerCase() || null };
  });
}

/**
 * Weitere Personen einer Buchung in Pipedrive: je Person
 *   1. Kontakt: mit E-Mail per Dublettencheck gesucht, sonst angelegt;
 *      ohne E-Mail immer neu (Firma wie beim Hauptkunden, falls bekannt)
 *   2. Deal: immer neu (Pipeline/Phase aus tenants.new_deal_*)
 *   3. eigene Termin-Aktivität im Deal (bei Änderungen aktualisiert)
 * Fortschritt steht nach jedem Schritt in bookings.pd_attendees, ein neuer
 * Versuch macht dort weiter (nichts doppelt).
 */
async function attendeeContacts(pool: pg.Pool, deps: PdJobDeps, access: PipedriveApiAccess, b: BookingInfo): Promise<void> {
  // inzwischen storniert: nichts mehr anlegen (cancel_activity räumt auf)
  if (b.status !== "confirmed") return;
  const people = attendeeList(b.extra_attendees ?? [], b.guests ?? []);
  if (!people.length) return;
  const state = new Map<string, PdAttendee>();
  for (const a of [...(b.prev_pd_attendees ?? []), ...(b.pd_attendees ?? [])]) state.set(a.key, a);
  const save = () =>
    asService(pool, (c) =>
      c.query("update public.bookings set pd_attendees = $2 where id = $1", [b.id, JSON.stringify(people.map((p) => state.get(p.key)).filter(Boolean))]),
    );

  let orgId: number | null | undefined;
  const org = async () => {
    if (orgId !== undefined) return orgId;
    orgId = null;
    if (b.deal_id) orgId = (await deps.crm.getDeal(access, Number(b.deal_id)).catch(() => null))?.orgId ?? null;
    if (!orgId && b.organization_name) orgId = await deps.crm.findOrganization(access, b.organization_name).catch(() => null);
    return orgId;
  };
  const ownerId = b.owner_pd_id ? Number(b.owner_pd_id) : null;

  for (const p of people) {
    const a: PdAttendee = state.get(p.key) ?? { key: p.key, person_id: null, deal_id: null, activity_id: null };
    state.set(p.key, a);
    if (!a.person_id) {
      const found = p.email ? await deps.crm.findPersonByEmail(access, p.email) : null;
      a.person_id = found?.id ?? (await deps.crm.createPerson(access, { name: p.name, email: p.email, orgId: await org() }));
      await save();
    }
    if (!a.deal_id) {
      const deal = await deps.crm.createDeal(access, {
        title: at("pd.attendee.dealTitle", { name: p.name, event: b.event_title }),
        personId: a.person_id,
        orgId: await org(),
        pipelineId: b.pipeline_id ? Number(b.pipeline_id) : null,
        stageId: b.stage_id ? Number(b.stage_id) : null,
      });
      a.deal_id = deal.id;
      await save();
    }
    const input = activityInput(b, {
      ownerId,
      dealId: a.deal_id,
      personId: a.person_id,
      attendees: p.email ? [{ email: p.email, name: p.name, personId: a.person_id }] : [],
    });
    if (a.activity_id) {
      try {
        await deps.crm.updateActivity(access, a.activity_id, input);
      } catch (err) {
        if (err instanceof PipedriveError && err.status === 404) a.activity_id = await deps.crm.createActivity(access, input);
        else throw err;
      }
    } else {
      a.activity_id = await deps.crm.createActivity(access, input);
    }
    await save();
  }
}

/**
 * Öffentlicher Event-Link: Kontakt und Deal in Pipedrive zuordnen
 * (Dublettencheck per E-Mail), sonst anlegen; danach die Aktivität.
 *   1. Kontakt mit dieser E-Mail?  ja -> nehmen; nein -> anlegen (mit Firma)
 *   2. offener Deal des Kontakts?  ja -> nehmen; nein -> anlegen
 *      (Pipeline/Phase aus tenants.new_deal_*, sonst Standard von Pipedrive)
 *   3. Einladung verknüpfen, Auftrag booking_activity
 * Braucht in Pipedrive das Recht, Kontakte anzulegen (Scope contacts:full).
 */
async function linkContact(pool: pg.Pool, deps: PdJobDeps, job: JobRow): Promise<void> {
  const r = await asService(pool, async (c) => {
    const { rows } = await c.query<{
      invitation_id: string;
      name: string;
      email: string;
      organization_name: string | null;
      deal_id: string | null;
      person_id: string | null;
      event_title: string;
      pipeline_id: string | null;
      stage_id: string | null;
      status: string;
    }>(
      `select i.id as invitation_id, b.name, b.email, i.organization_name, i.pipedrive_deal_id::text as deal_id,
              i.pipedrive_person_id::text as person_id, e.title as event_title,
              t.new_deal_pipeline_id::text as pipeline_id, t.new_deal_stage_id::text as stage_id, b.status::text as status
         from public.bookings b
         join public.invitations i on i.id = b.invitation_id
         join public.events e on e.id = i.event_id
         join public.tenants t on t.id = b.tenant_id
        where b.id = $1 and b.tenant_id = $2`,
      [job.payload.booking_id, job.tenant_id],
    );
    return rows[0] ?? null;
  });
  if (!r || r.status !== "confirmed") return; // inzwischen storniert: nichts anlegen
  if (r.deal_id || r.person_id) {
    // schon zugeordnet (erneuter Versuch): nur noch die Aktivität
    await queueActivity(pool, job);
    return;
  }
  const access = await accessFor(deps, job.tenant_id, null);
  const crm = deps.crm;

  let person = await crm.findPersonByEmail(access, r.email);
  let orgId: number | null = person?.orgId ?? null;
  if (!person) {
    if (r.organization_name) orgId = (await crm.findOrganization(access, r.organization_name)) ?? (await crm.createOrganization(access, r.organization_name));
    const id = await crm.createPerson(access, { name: r.name, email: r.email, orgId });
    person = { id, name: r.name, email: r.email, orgId };
  }
  const deal =
    (await crm.findOpenDeal(access, person.id)) ??
    (await crm.createDeal(access, {
      title: at("pd.deal.title", { name: r.organization_name ?? r.name, event: r.event_title }),
      personId: person.id,
      orgId,
      pipelineId: r.pipeline_id ? Number(r.pipeline_id) : null,
      stageId: r.stage_id ? Number(r.stage_id) : null,
    }));

  await asService(pool, (c) =>
    c.query("update public.invitations set pipedrive_person_id = $2, pipedrive_deal_id = $3 where id = $1", [r.invitation_id, person.id, deal.id]),
  );
  await queueActivity(pool, job);
}

async function queueActivity(pool: pg.Pool, job: JobRow) {
  await asService(pool, async (c) => {
    await c.query("insert into public.pipedrive_jobs (tenant_id, type, payload) values ($1, 'booking_activity', $2)", [
      job.tenant_id,
      { booking_id: job.payload.booking_id },
    ]);
    // persönlicher Link ins Deal-Feld (falls eingeschaltet und jetzt ein Deal zugeordnet ist)
    await c.query(
      `insert into public.pipedrive_jobs (tenant_id, type, payload)
       select b.tenant_id, 'deal_link', jsonb_build_object('invitation_id', b.invitation_id::text)
         from public.bookings b
         join public.invitations i on i.id = b.invitation_id
         join public.tenants t on t.id = b.tenant_id
        where b.id = $2::uuid and b.tenant_id = $1 and t.pd_link_field_enabled
          and i.pipedrive_deal_id is not null and i.link_enc is not null`,
      [job.tenant_id, String(job.payload.booking_id ?? "")],
    );
  });
}
