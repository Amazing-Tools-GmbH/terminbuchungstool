import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";
import { requireAdmin } from "@/lib/auth/admin";
import { loadAttendeeList } from "@/lib/admin/attendee-list";
import { formatDateTime } from "@/lib/datetime";
import { at } from "@/lib/texts/admin";
import { PrintButton } from "@/components/admin/PrintButton";
import styles from "@/components/admin/AttendeeList.module.css";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Teilnehmerliste", robots: { index: false, follow: false } };

type Params = Promise<{ eventId: string }>;
type Search = Promise<Record<string, string | string[] | undefined>>;

/** Teilnehmerliste eines Events: druckbar (A4 quer) und als CSV exportierbar */
export default async function AttendeeListPage({ params, searchParams }: { params: Params; searchParams: Search }) {
  const ctx = await requireAdmin();
  const { eventId } = await params;
  if (!z.string().uuid().safeParse(eventId).success) notFound();
  const past = (await searchParams).vergangene === "1";
  const list = await loadAttendeeList(ctx, eventId, { past });
  if (!list) notFound();
  const base = `/admin/teilnehmer/${eventId}`;

  return (
    <main className={styles.page}>
      <div className={styles.toolbar}>
        <Link href={`/admin?event=${eventId}#event-${eventId}`} className={styles.back}>
          {at("attendees.back")}
        </Link>
        <Link href={past ? base : `${base}?vergangene=1`} className={styles.btnGhost}>
          {past ? at("attendees.hidePast") : at("attendees.showPast")}
        </Link>
        <a href={`${base}/csv${past ? "?vergangene=1" : ""}`} className={styles.btnGhost} download>
          {at("attendees.csv")}
        </a>
        <PrintButton label={at("attendees.print")} className={styles.btn} />
      </div>

      <h1 className={styles.title}>
        {at("attendees.title")}: {list.event.title}
      </h1>
      <p className={styles.muted} style={{ margin: 0 }}>
        {[ctx.tenant.name, list.event.location, at("attendees.summary", { slots: list.slots.length, persons: list.persons })].filter(Boolean).join(" · ")}
        {" · "}
        {at("attendees.printedAt", { date: formatDateTime(new Date(), ctx.tenant.timezone) })}
      </p>

      {list.slots.length === 0 && <p>{at("attendees.noSlots")}</p>}
      {list.slots.map((s) => (
        <section key={s.id} className={styles.slot} aria-labelledby={`slot-${s.id}`}>
          <div className={styles.slotHead}>
            <h2 id={`slot-${s.id}`}>
              {s.weekdayShort}, {s.date} · {s.time}
              {s.location ? ` · ${s.location}` : ""}
            </h2>
            <span className={styles.muted}>{at("attendees.slotSummary", { booked: s.booked, capacity: s.capacity })}</span>
          </div>
          {s.rows.length === 0 ? (
            <p className={styles.muted}>{at("attendees.none")}</p>
          ) : (
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th scope="col">{at("attendees.col.name")}</th>
                    <th scope="col">{at("attendees.col.email")}</th>
                    <th scope="col">{at("attendees.col.organization")}</th>
                    <th scope="col">{at("attendees.col.seats")}</th>
                    <th scope="col">{at("attendees.col.bookedBy")}</th>
                    <th scope="col">{at("attendees.col.bookedAt")}</th>
                    <th scope="col" className={`${styles.printOnly} ${styles.sign}`}>
                      {at("attendees.col.signature")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {s.rows.map((r, i) => (
                    <tr key={i} className={r.kind === "extra" ? styles.extra : undefined}>
                      <td>
                        {r.kind === "booking" ? <strong>{r.name}</strong> : r.name}
                        {r.kind === "extra" && r.bookedWith && (
                          <div className={styles.muted} style={{ fontSize: "0.9em" }}>
                            {at("attendees.extraOf", { name: r.bookedWith })}
                          </div>
                        )}
                      </td>
                      <td>{r.email ?? "—"}</td>
                      <td>{r.organization ?? "—"}</td>
                      <td>{r.seats ?? ""}</td>
                      <td>{r.kind === "booking" ? r.bookedBy : ""}</td>
                      <td>{r.kind === "booking" ? r.bookedAt : ""}</td>
                      <td className={`${styles.printOnly} ${styles.sign}`} />
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ))}
    </main>
  );
}
