import "server-only";
/**
 * Persönlicher Buchungslink als Feld „Buchungslink“ im Deal (firmenweit an/aus,
 * tenants.pd_link_field_enabled; schalten dürfen owner/admin – RLS).
 * Geschrieben wird nur über den Auftrag deal_link (lib/pipedrive/jobs.ts).
 */
import { withActor, type DbActor } from "@/lib/db";

/** Auftrag „Link in den Deal schreiben“ – nur wenn eingeschaltet und die Einladung einen Deal hat */
export async function queueDealLink(tenantId: string, invitationId: string): Promise<void> {
  await withActor({ role: "service_role" }, (db) =>
    db.query(
      `insert into public.pipedrive_jobs (tenant_id, type, payload)
       select $1, 'deal_link', jsonb_build_object('invitation_id', $2::text)
        where exists (select 1 from public.tenants t where t.id = $1 and t.pd_link_field_enabled)
          and exists (select 1 from public.invitations i
                       where i.id = $2::uuid and i.tenant_id = $1 and i.pipedrive_deal_id is not null and i.link_enc is not null)`,
      [tenantId, invitationId],
    ),
  );
}

/** An/aus (als angemeldeter Benutzer: RLS erlaubt das nur owner/admin); false = keine Berechtigung */
export async function setDealLinkEnabled(actor: DbActor, tenantId: string, enabled: boolean): Promise<boolean> {
  return withActor(actor, async (db) => {
    const r = await db.query("update public.tenants set pd_link_field_enabled = $2 where id = $1", [tenantId, enabled]);
    return (r.rowCount ?? 0) > 0;
  });
}
