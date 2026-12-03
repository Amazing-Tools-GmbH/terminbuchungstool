import { z } from "zod";
import { getAdminContext } from "@/lib/auth/admin";
import { attendeeCsv, loadAttendeeList } from "@/lib/admin/attendee-list";

export const dynamic = "force-dynamic";

/** Teilnehmerliste eines Events als CSV (Excel: Semikolon, UTF-8 mit BOM) */
export async function GET(req: Request, { params }: { params: Promise<{ eventId: string }> }) {
  const ctx = await getAdminContext();
  if (!ctx) return new Response("Unauthorized", { status: 401 });
  const { eventId } = await params;
  if (!z.string().uuid().safeParse(eventId).success) return new Response("Not found", { status: 404 });
  const past = new URL(req.url).searchParams.get("vergangene") === "1";
  const list = await loadAttendeeList(ctx, eventId, { past });
  if (!list) return new Response("Not found", { status: 404 });
  const name = `teilnehmer-${list.event.title.toLowerCase().replace(/[^a-z0-9äöüß]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "event"}.csv`;
  return new Response(attendeeCsv(list), {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${name.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      "cache-control": "no-store",
    },
  });
}
