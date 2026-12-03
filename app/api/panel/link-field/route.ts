import { z } from "zod";
import { currentInvitation, dealContact, panelAuth } from "@/lib/panel/context";
import { panelError } from "@/lib/panel/api";
import { queueDealLink, setDealLinkEnabled } from "@/lib/pipedrive/deal-link";
import { sendMailsSoon } from "@/lib/booking/api";
import { withActor } from "@/lib/db";

export const dynamic = "force-dynamic";

const bodySchema = z.object({ enabled: z.boolean() });

/**
 * Buchungslink als Feld im Deal firmenweit an/aus (nur owner/admin – RLS).
 * Beim Einschalten wird der Link des aktuellen Deals gleich eingetragen.
 */
export async function POST(req: Request) {
  const auth = await panelAuth();
  if (!auth) return panelError("session");
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return panelError("invalid_input");
  if (!(await setDealLinkEnabled(auth.actor, auth.tenant.id, parsed.data.enabled))) return panelError("forbidden");
  if (parsed.data.enabled && auth.s.deal) {
    try {
      const { person } = await dealContact(auth.s);
      const inv = await withActor(auth.actor, (db) => currentInvitation(db, auth.tenant.id, auth.s, person));
      if (inv) {
        await queueDealLink(auth.tenant.id, inv.id);
        sendMailsSoon(auth.tenant.id);
      }
    } catch (err) {
      console.error("Buchungslink im Deal: aktueller Deal nicht eingetragen", err);
    }
  }
  return Response.json({ ok: true, enabled: parsed.data.enabled }, { headers: { "cache-control": "no-store" } });
}
