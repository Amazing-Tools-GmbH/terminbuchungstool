/**
 * Persönlicher Buchungslink als Deal-Feld „Buchungslink“ (firmenweit, owner/admin):
 * Feld einmal suchen/anlegen, Link je Einladung in den Deal schreiben.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { generateToken, hashToken } from "@/lib/booking/tokens";
import { encryptSecret } from "@/lib/crypto/secretbox";
import { processPipedriveJobs } from "@/lib/pipedrive/jobs";
import { FakePipedriveCrm } from "@/lib/pipedrive/crm";
import { PipedriveError } from "@/lib/pipedrive/client";
import { setupTestDb, type TestDb } from "./helpers";

let db: TestDb;
let link: typeof import("@/lib/pipedrive/deal-link");
let tenantId: string;
let eventId: string;
let owner: { role: "authenticated"; userId: string };
let sales: { role: "authenticated"; userId: string };
const access = async () => ({ apiDomain: "https://x.pipedrive.com", accessToken: "t" });

beforeAll(async () => {
  db = await setupTestDb();
  process.env.SUPABASE_DB_URL = "";
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  link = await import("@/lib/pipedrive/deal-link");
  tenantId = db.seed.find((s) => s.slug === "antennevorarlberg")!.tenantId;
  [{ id: eventId }] = (await db.admin<{ id: string }>("select id from events where tenant_id = $1", [tenantId])) as [{ id: string }];
  const m = await db.admin<{ user_id: string; role: string }>("select user_id, role::text from tenant_members where tenant_id = $1 and status = 'active'", [tenantId]);
  owner = { role: "authenticated", userId: m.find((x) => x.role === "owner")!.user_id };
  sales = { role: "authenticated", userId: m.find((x) => x.role === "sales")!.user_id };
});
afterAll(async () => {
  await globalThis.__tbPool?.end();
  globalThis.__tbPool = undefined;
  await db?.close();
});
beforeEach(() => db.admin("delete from pipedrive_jobs"));

async function invite(deal: number | null) {
  const token = generateToken();
  const url = `https://meetings.example/b/${token}`;
  const id = await db.as(sales, async (c) => {
    const { rows } = await c.query<{ id: string }>("select public.create_invitation($1, $2, $3, $4, 'Kim Kunde', 'kim@kunde.example', null, $5, 5001, null, 30) as id", [
      tenantId,
      eventId,
      hashToken(token),
      encryptSecret(url),
      deal,
    ]);
    return rows[0]!.id;
  });
  await db.admin("delete from pipedrive_jobs where type <> 'deal_link'");
  return { id, url };
}

describe("Buchungslink im Deal", () => {
  it("nur owner/admin schalten (RLS); aus = kein Auftrag", async () => {
    expect(await link.setDealLinkEnabled(sales, tenantId, true)).toBe(false);
    const { id } = await invite(1001);
    await link.queueDealLink(tenantId, id);
    expect(await db.admin("select 1 from pipedrive_jobs where type = 'deal_link'")).toHaveLength(0);
    expect(await link.setDealLinkEnabled(owner, tenantId, true)).toBe(true);
  });

  it("legt das Feld einmal an und schreibt den Link; danach ohne neues Feld", async () => {
    const crm = new FakePipedriveCrm({});
    const a = await invite(1001);
    await link.queueDealLink(tenantId, a.id);
    await processPipedriveJobs(db.pool, { crm, access });
    const code = crm.dealFields[0]!.code;
    expect(crm.dealFields).toEqual([{ name: "Buchungslink", code }]);
    expect(crm.dealValues[1001]).toEqual({ [code]: a.url });
    const [t] = await db.admin<{ pd_link_field_key: string }>("select pd_link_field_key from tenants where id = $1", [tenantId]);
    expect(t!.pd_link_field_key).toBe(code);

    const b = await invite(1002);
    await link.queueDealLink(tenantId, b.id);
    await processPipedriveJobs(db.pool, { crm, access });
    expect(crm.log.filter((l) => l.op === "createDealField")).toHaveLength(1);
    expect(crm.dealValues[1002]).toEqual({ [code]: b.url });
  });

  it("vorhandenes Feld gleichen Namens wird genutzt; ohne Deal kein Auftrag", async () => {
    await db.admin("update tenants set pd_link_field_key = null where id = $1", [tenantId]);
    const crm = new FakePipedriveCrm({});
    crm.dealFields.push({ name: "Buchungslink", code: "abc123" });
    const a = await invite(1003);
    await link.queueDealLink(tenantId, a.id);
    await processPipedriveJobs(db.pool, { crm, access });
    expect(crm.log.filter((l) => l.op === "createDealField")).toHaveLength(0);
    expect(crm.dealValues[1003]).toEqual({ abc123: a.url });
    const none = await invite(null);
    await link.queueDealLink(tenantId, none.id);
    expect(await db.admin("select 1 from pipedrive_jobs where status = 'queued'")).toHaveLength(0);
  });

  it("fehlendes Recht (403): Auftrag fehlgeschlagen mit Hinweis", async () => {
    await db.admin("update tenants set pd_link_field_key = null where id = $1", [tenantId]);
    const crm = new FakePipedriveCrm({});
    crm.createDealField = async () => {
      throw new PipedriveError("api", "Pipedrive-API-Fehler (403)", 403);
    };
    const a = await invite(1004);
    await link.queueDealLink(tenantId, a.id);
    expect(await processPipedriveJobs(db.pool, { crm, access })).toMatchObject({ failed: 1 });
    const [j] = await db.admin<{ last_error: string }>("select last_error from pipedrive_jobs where type = 'deal_link'");
    expect(j!.last_error).toMatch(/Deal-Felder: voll/);
  });
});
