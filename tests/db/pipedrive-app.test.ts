/**
 * Phase 4: Einladung aus dem Panel (create_invitation), Aufträge an Pipedrive
 * bei Buchung/Umbuchung/Stornierung und deren Verarbeitung (simuliertes CRM).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ANON, type DbActor } from "@/lib/db/actor";
import { generateToken, hashToken } from "@/lib/booking/tokens";
import { encryptSecret } from "@/lib/crypto/secretbox";
import { bookSlot } from "@/lib/booking/service";
import { processOutbox } from "@/lib/mail/outbox";
import { processPipedriveJobs } from "@/lib/pipedrive/jobs";
import { FakePipedriveCrm } from "@/lib/pipedrive/crm";
import { PipedriveError } from "@/lib/pipedrive/client";
import type { SenderFactory } from "@/lib/mail/senders";
import { setupTestDb, tbCode, type TestDb } from "./helpers";

let db: TestDb;
let tenant: { id: string; slug: string };
let tenantB: string;
let sales: DbActor;
let salesId: string;
let ownerB: DbActor;
let eventId: string;
let slots: string[] = [];

const access = async () => ({ apiDomain: "https://x.pipedrive.com", accessToken: "t" });
const sink: SenderFactory = () => ({ send: async () => ({ messageId: "m" }) });

async function expectTb(p: Promise<unknown>, code: string) {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(tbCode(err)).toBe(code);
}

beforeAll(async () => {
  db = await setupTestDb();
  const a = db.seed.find((s) => s.slug === "antennevorarlberg")!;
  tenant = { id: a.tenantId, slug: a.slug };
  tenantB = db.seed.find((s) => s.slug === "demo")!.tenantId;
  const m = await db.admin<{ tenant_id: string; user_id: string; role: string }>("select tenant_id, user_id, role::text from tenant_members");
  salesId = m.find((x) => x.tenant_id === tenant.id && x.role === "sales")!.user_id;
  sales = { role: "authenticated", userId: salesId };
  ownerB = { role: "authenticated", userId: m.find((x) => x.tenant_id === tenantB && x.role === "owner")!.user_id };
  [{ id: eventId }] = (await db.admin<{ id: string }>("select id from events where tenant_id = $1", [tenant.id])) as [{ id: string }];
  for (const d of [20, 21]) {
    const [s] = await db.admin<{ id: string }>(
      `insert into slots (tenant_id, event_id, starts_at, ends_at, capacity)
       values ($1, $2, date_trunc('hour', now()) + make_interval(days => $3), date_trunc('hour', now()) + make_interval(days => $3, hours => 2), 50) returning id`,
      [tenant.id, eventId, d],
    );
    slots.push(s!.id);
  }
});
afterAll(() => db?.close());
beforeEach(async () => {
  await db.admin("delete from pipedrive_jobs");
  await db.admin("delete from email_outbox");
});

/** Einladung wie aus dem Panel */
async function invite(actor: DbActor, opts: { deal?: number | null; email?: string; slotIds?: string[] | null; tenantId?: string } = {}) {
  const token = generateToken();
  const id = await db.as(actor, async (c) => {
    const { rows } = await c.query<{ id: string }>(
      "select public.create_invitation($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) as id",
      [
        opts.tenantId ?? tenant.id,
        eventId,
        hashToken(token),
        encryptSecret(`https://atools.de/meetings/b/${token}`),
        "Maria Muster",
        opts.email ?? "Maria.Muster@kunde.example",
        "Muster Autohaus GmbH",
        opts.deal === undefined ? 1001 : opts.deal,
        5001,
        opts.slotIds === undefined ? [slots[0]] : opts.slotIds,
        30,
      ],
    );
    return rows[0]!.id;
  });
  return { token, id };
}

const jobs = () => db.admin<{ type: string; status: string; payload: Record<string, string> }>("select type, status, payload from pipedrive_jobs order by created_at");

describe("create_invitation", () => {
  it("legt Einladung (Hash, verschlüsselter Link, Termin, Einladender) und Einladungsmail an", async () => {
    const { id } = await invite(sales);
    const [inv] = await db.admin<{ email: string; created_by: string; allowed_slot_ids: string[]; pipedrive_deal_id: string; link_enc: string; status: string }>(
      "select email, created_by, allowed_slot_ids, pipedrive_deal_id, link_enc, status from invitations where id = $1",
      [id],
    );
    expect(inv).toMatchObject({ email: "maria.muster@kunde.example", created_by: salesId, allowed_slot_ids: [slots[0]], pipedrive_deal_id: "1001", status: "open" });
    expect(inv!.link_enc).toMatch(/^v1:/);
    const out = await db.admin<{ type: string; to_email: string; payload: { invitation_id: string } }>("select type, to_email, payload from email_outbox");
    expect(out).toEqual([expect.objectContaining({ type: "invitation", to_email: "maria.muster@kunde.example", payload: expect.objectContaining({ invitation_id: id }) })]);
  });

  it("erneut einladen macht den alten Link desselben Kontakts im selben Deal ungültig", async () => {
    const first = await invite(sales, { deal: 4711 });
    const other = await invite(sales, { deal: 4711, email: "anderer@kunde.example" });
    const second = await invite(sales, { deal: 4711 });
    const rows = await db.admin<{ id: string; status: string }>("select id, status from invitations where id = any($1)", [[first.id, other.id, second.id]]);
    const st = Object.fromEntries(rows.map((r) => [r.id, r.status]));
    expect(st).toEqual({ [first.id]: "revoked", [other.id]: "open", [second.id]: "open" });
  });

  it("Rechte und Prüfungen", async () => {
    await expectTb(invite(ownerB), "forbidden"); // fremder Mandant
    await expect(invite(ANON)).rejects.toThrow(/permission denied/);
    const [foreignSlot] = await db.admin<{ id: string }>("select id from slots where tenant_id = $1 limit 1", [tenantB]);
    await expectTb(invite(sales, { slotIds: [foreignSlot!.id] }), "slot_not_available");
    await expectTb(invite(sales, { slotIds: [] }), "slot_not_available");
    await db.admin("update events set status = 'draft' where id = $1", [eventId]);
    try {
      await expectTb(invite(sales), "event_not_available");
    } finally {
      await db.admin("update events set status = 'published' where id = $1", [eventId]);
    }
  });

  it("alle Termine anbieten (null)", async () => {
    const { id } = await invite(sales, { slotIds: null });
    const [inv] = await db.admin<{ allowed_slot_ids: string[] | null }>("select allowed_slot_ids from invitations where id = $1", [id]);
    expect(inv!.allowed_slot_ids).toBeNull();
  });
});

describe("Aufträge an Pipedrive", () => {
  const book = (token: string, slotId: string, seats = 2) =>
    bookSlot((fn) => db.as(ANON, fn), tenant, { token, slotId, seats, name: "Maria Muster", email: "maria.muster@kunde.example", extraAttendees: ["Max Muster"] });

  it("Buchung -> Aktivität; Stornierung -> gelöscht + Notiz", async () => {
    const crm = new FakePipedriveCrm({});
    const { token } = await invite(sales, { slotIds: null });
    await book(token, slots[0]!);
    expect((await jobs()).map((j) => j.type)).toEqual(["booking_activity"]);
    expect(await processPipedriveJobs(db.pool, { crm, access })).toEqual({ done: 1, requeued: 0, failed: 0 });
    const created = crm.log[0]!;
    expect(created.op).toBe("createActivity");
    expect(created.detail).toMatchObject({ subject: "Kunden-Workshop Radiowerbung (2 Pers.)", type: "meeting", deal_id: 1001, owner_id: 7200002, participants: [{ person_id: 5001, primary: true }], duration: "02:00", done: false });
    expect(String((created.detail as { note: string }).note)).toContain("Weitere Teilnehmer: Max Muster");
    // Kunde als Gast (mit Kontakt verknüpft)
    expect((created.detail as { attendees: unknown[] }).attendees).toEqual([{ email: "maria.muster@kunde.example", name: "Maria Muster", person_id: 5001 }]);
    const [b1] = await db.admin<{ pipedrive_activity_id: string }>("select pipedrive_activity_id from bookings where status = 'confirmed' and email = 'maria.muster@kunde.example' order by created_at desc limit 1");
    expect(b1!.pipedrive_activity_id).toBeTruthy();

    // weitere Person (ohne E-Mail): eigener Kontakt, neuer Deal, eigene Aktivität
    expect((await jobs()).filter((j) => j.status === "queued").map((j) => j.type)).toEqual(["attendee_contacts"]);
    await processPipedriveJobs(db.pool, { crm, access });
    const ops = crm.log.slice(1).map((l) => l.op);
    expect(ops.filter((o) => o !== "findOrganization")).toEqual(["createPerson", "createDeal", "createActivity"]);
    const person = crm.log.find((l) => l.op === "createPerson")!.detail as { id: number; name: string; email: string | null };
    expect(person).toMatchObject({ name: "Max Muster", email: null });
    const deal = crm.log.find((l) => l.op === "createDeal")!.detail as { title: string; personId: number };
    expect(deal).toMatchObject({ title: "Max Muster – Kunden-Workshop Radiowerbung", personId: person.id });
    const act = crm.log.filter((l) => l.op === "createActivity")[1]!.detail as { deal_id: number; participants: unknown };
    expect(act.participants).toEqual([{ person_id: person.id, primary: true }]);
    // erneuter Lauf (z. B. Terminänderung) legt nichts doppelt an
    await db.admin("insert into pipedrive_jobs (tenant_id, type, payload) select tenant_id, 'attendee_contacts', jsonb_build_object('booking_id', id::text) from bookings where status = 'confirmed' and email = 'maria.muster@kunde.example'");
    const before = crm.log.length;
    await processPipedriveJobs(db.pool, { crm, access });
    expect(crm.log.slice(before).map((l) => l.op)).toEqual(["updateActivity"]);

    // Stornierung (durch das Team; Kunden können nicht mehr selbst stornieren)
    await db.admin("select public.cancel_booking($1, $2)", [tenant.id, token]);
    expect((await jobs()).filter((j) => j.status === "queued").map((j) => j.type)).toEqual(["cancel_activity"]);
    const n = crm.log.length;
    await processPipedriveJobs(db.pool, { crm, access });
    expect(crm.log.slice(n).map((l) => l.op)).toEqual(["deleteActivity", "deleteActivity", "addNote"]);
    expect(String((crm.log.at(-1)!.detail as { html: string }).html)).toMatch(/Terminbuchung storniert: Kunden-Workshop Radiowerbung/);
  });

  it("weitere Personen mit E-Mail: Dublettencheck, je Person neuer Deal (Firma des Hauptkunden)", async () => {
    // Deal 1001 hat eine Firma (Fake: orgId = Deal-ID); Anna gibt es in Pipedrive schon
    const crm = new FakePipedriveCrm({
      1001: { title: "Muster", person: { id: 5001, name: "Maria Muster", email: "maria.muster@kunde.example" }, org: "Muster GmbH" },
      1002: { title: "Anna", person: { id: 5002, name: "Anna Alt", email: "anna@kunde.example" }, org: null },
    });
    const { token } = await invite(sales, { slotIds: null });
    await bookSlot((fn) => db.as(ANON, fn), tenant, {
      token,
      slotId: slots[0]!,
      seats: 3,
      name: "Maria Muster",
      email: "maria.muster@kunde.example",
      extraAttendees: ["Anna Alt", "Neu Person"],
      guests: [
        { name: "Anna Alt", email: "anna@kunde.example" },
        { name: "Neu Person", email: "neu@kunde.example" },
      ],
    });
    await processPipedriveJobs(db.pool, { crm, access }); // Aktivität Hauptkunde
    await processPipedriveJobs(db.pool, { crm, access }); // weitere Personen
    const created = crm.log.filter((l) => l.op === "createPerson").map((l) => l.detail);
    expect(created).toEqual([expect.objectContaining({ name: "Neu Person", email: "neu@kunde.example", orgId: 1001 })]);
    const deals = crm.log.filter((l) => l.op === "createDeal").map((l) => l.detail as { personId: number; orgId: number | null });
    expect(deals).toHaveLength(2);
    expect(deals[0]).toMatchObject({ personId: 5002, orgId: 1001 });
    const [b] = await db.admin<{ pd_attendees: { key: string; person_id: number; deal_id: number; activity_id: number }[] }>(
      "select pd_attendees from bookings where status = 'confirmed' and email = 'maria.muster@kunde.example' order by created_at desc limit 1",
    );
    expect(b!.pd_attendees.map((a) => a.key)).toEqual(["anna alt#1", "neu person#1"]);
    expect(b!.pd_attendees.every((a) => a.person_id && a.deal_id && a.activity_id)).toBe(true);
    // keine Namen/E-Mails in pd_attendees außer dem Schlüssel
    expect(JSON.stringify(b!.pd_attendees)).not.toContain("@");
    await db.admin("select public.cancel_booking($1, $2)", [tenant.id, token]);
    await processPipedriveJobs(db.pool, { crm, access });
  });

  it("ohne Deal (Panel im Kontakt): Aktivität nur am Kontakt", async () => {
    const crm = new FakePipedriveCrm({});
    const { token } = await invite(sales, { deal: null, email: "ohne.deal@kunde.example", slotIds: null });
    await book(token, slots[0]!);
    expect((await jobs()).map((j) => j.type)).toEqual(["booking_activity"]);
    await processPipedriveJobs(db.pool, { crm, access });
    const created = crm.log.find((l) => l.op === "createActivity")!;
    expect(created.detail).not.toHaveProperty("deal_id");
    expect(created.detail).toMatchObject({ participants: [{ person_id: 5001, primary: true }] });
  });

  it("Notiz 'Link gesendet' nach Versand der Einladung", async () => {
    const crm = new FakePipedriveCrm({});
    await invite(sales, { deal: 1002, email: "anna@kunde.example" });
    await processOutbox(db.pool, { senderFactory: sink });
    expect((await jobs()).map((j) => j.type)).toEqual(["invitation_note"]);
    await processPipedriveJobs(db.pool, { crm, access });
    expect(crm.log[0]).toMatchObject({ op: "addNote", detail: { dealId: 1002, personId: 5001 } });
    expect(String((crm.log[0]!.detail as { html: string }).html)).toMatch(/Terminbuchung: Link an Maria Muster gesendet \(.+\d{2}:\d{2}–\d{2}:\d{2}\)/);
  });

  it("Fehler: vorübergehend -> erneut; dauerhaft (4xx) oder ohne Verbindung -> failed", async () => {
    const { token } = await invite(sales, { email: "fehler@kunde.example", slotIds: null, deal: 1005 });
    await book(token, slots[0]!);
    const down = new FakePipedriveCrm({});
    down.createActivity = async () => {
      throw new PipedriveError("api", "503", 503);
    };
    expect(await processPipedriveJobs(db.pool, { crm: down, access })).toEqual({ done: 0, requeued: 1, failed: 0 });
    await db.admin("update pipedrive_jobs set next_attempt_at = now()");
    const bad = new FakePipedriveCrm({});
    bad.createActivity = async () => {
      throw new PipedriveError("api", "400", 400);
    };
    expect(await processPipedriveJobs(db.pool, { crm: bad, access })).toEqual({ done: 0, requeued: 0, failed: 1 });

    await db.admin("update pipedrive_jobs set status = 'queued', next_attempt_at = now(), attempts = 0");
    expect(await processPipedriveJobs(db.pool, { crm: new FakePipedriveCrm({}), access: async () => null })).toEqual({ done: 0, requeued: 0, failed: 1 });
  });
});

describe("book_for_deal (Direktbuchung aus dem Panel)", () => {
  const deal = 1777;
  async function bookFor(actor: DbActor, opts: { slotId?: string; seats?: number; email?: string; tenantId?: string } = {}) {
    const token = generateToken();
    return db.as(actor, async (c) => {
      const { rows } = await c.query<{ r: { booking_id: string; invitation_id: string; seats: number } }>(
        "select public.book_for_deal($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) as r",
        [
          opts.tenantId ?? tenant.id,
          opts.slotId ?? slots[1],
          token,
          encryptSecret(`https://meetings.atools.de/b/${token}`),
          "Daniel Direkt",
          opts.email ?? "Daniel.Direkt@kunde.example",
          "Direkt GmbH",
          deal,
          5009,
          opts.seats ?? 2,
        ],
      );
      return rows[0]!.r;
    });
  }

  it("bucht über book_slot: Buchung, Bestätigung (keine Einladung), Aktivität im Deal", async () => {
    const r = await bookFor(sales);
    const [b] = await db.admin<{ seats: number; email: string; status: string; slot_id: string }>(
      "select seats, email, status::text, slot_id from bookings where id = $1",
      [r.booking_id],
    );
    expect(b).toEqual({ seats: 2, email: "daniel.direkt@kunde.example", status: "confirmed", slot_id: slots[1] });
    const [inv] = await db.admin<{ status: string; created_by: string; pipedrive_deal_id: string; sent_at: Date | null }>(
      "select status::text, created_by, pipedrive_deal_id::text, sent_at from invitations where id = $1",
      [r.invitation_id],
    );
    expect(inv).toMatchObject({ status: "booked", created_by: salesId, pipedrive_deal_id: String(deal), sent_at: null });
    const mails = await db.admin<{ type: string; to_email: string }>("select type, to_email from email_outbox order by created_at");
    expect(mails).toEqual([{ type: "confirmation", to_email: "daniel.direkt@kunde.example" }]);
    const jobs = await db.admin<{ type: string }>("select type from pipedrive_jobs");
    expect(jobs.map((j) => j.type)).toEqual(["booking_activity"]);
  });

  it("zweite Direktbuchung desselben Kontakts im Deal -> already_booked", async () => {
    await expectTb(bookFor(sales), "already_booked");
  });

  it("nicht genug Plätze / fremder Mandant / Termin eines anderen Mandanten", async () => {
    await expectTb(bookFor(sales, { email: "viele@kunde.example", seats: 999 }), "not_enough_seats");
    await expectTb(bookFor(ownerB, { email: "x@kunde.example" }), "forbidden");
    await expectTb(bookFor(ownerB, { email: "x@kunde.example", tenantId: tenantB }), "slot_not_available");
  });

  it("anon darf die Funktion nicht aufrufen", async () => {
    await expect(bookFor(ANON, { email: "anon@kunde.example" })).rejects.toThrow();
  });

  it("mit weiteren Teilnehmern: Namen in der Buchung, eigene Einladung je E-Mail", async () => {
    await db.admin("delete from email_outbox");
    const token = generateToken();
    const guestToken = generateToken();
    const r = await db.as(sales, async (c) => {
      const { rows } = await c.query<{ r: { booking_id: string } }>(
        "select public.book_for_deal($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb) as r",
        [
          tenant.id,
          slots[1],
          token,
          encryptSecret(`https://meetings.atools.de/b/${token}`),
          "Gerda Gruppe",
          "gerda@kunde.example",
          "Gruppe GmbH",
          deal,
          5010,
          3,
          ["Hans Gast", "Ida ohne Mail"],
          JSON.stringify([
            { name: "Hans Gast", email: "hans@gast.example", token: guestToken, link_enc: encryptSecret(`https://meetings.atools.de/b/${guestToken}`) },
          ]),
        ],
      );
      return rows[0]!.r;
    });
    const [b] = await db.admin<{ seats: number; extra_attendees: string[] }>("select seats, extra_attendees from bookings where id = $1", [r.booking_id]);
    expect(b).toEqual({ seats: 3, extra_attendees: ["Hans Gast", "Ida ohne Mail"] });
    const mails = await db.admin<{ to_email: string }>("select to_email from email_outbox where type = 'confirmation' order by to_email");
    expect(mails.map((m) => m.to_email)).toEqual(["gerda@kunde.example", "hans@gast.example"]);
  });
});
