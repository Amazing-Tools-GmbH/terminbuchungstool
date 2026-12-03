import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { attendeeCsv, type AttendeeList } from "@/lib/admin/attendee-list";
import { attendeeList } from "@/lib/pipedrive/jobs";

const list: AttendeeList = {
  event: { id: "e", title: "Workshop", location: "Studio" },
  persons: 3,
  past: false,
  slots: [
    {
      id: "s",
      date: "10.12.2026",
      weekdayShort: "Do",
      time: "09:00–11:00",
      location: "Studio",
      capacity: 10,
      booked: 3,
      rows: [
        { kind: "booking", name: 'Maria "Mia" Muster', email: "maria@kunde.example", organization: "Müller GmbH", seats: 3, bookedWith: null, bookedBy: "Kunde selbst", bookedAt: "01.12.2026, 10:00" },
        { kind: "extra", name: "=HYPERLINK(1)", email: null, organization: "Müller GmbH", seats: null, bookedWith: "Maria", bookedBy: "Kunde selbst", bookedAt: "01.12.2026, 10:00" },
      ],
    },
  ],
};

describe("Teilnehmerliste als CSV", () => {
  it("Excel-tauglich: BOM, Semikolon, Anführungszeichen, Umlaute, keine Formeln", () => {
    const csv = attendeeCsv(list);
    expect(csv.startsWith("﻿")).toBe(true);
    const lines = csv.slice(1).trim().split("\r\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('"Name";"E-Mail";"Firma"');
    expect(lines[1]).toContain('"Maria ""Mia"" Muster"');
    expect(lines[1]).toContain('"Müller GmbH"');
    expect(lines[2]).toContain(`"'=HYPERLINK(1)"`);
    expect(lines[2]).toContain('"Weitere Person"');
  });
});

describe("weitere Personen einer Buchung", () => {
  it("E-Mail nur bei eigener Einladung, gleiche Namen bekommen eigene Schlüssel", () => {
    expect(attendeeList(["Max", "Anna", "Max"], [{ name: "Anna", email: "Anna@X.example" }])).toEqual([
      { key: "max#1", name: "Max", email: null },
      { key: "anna#1", name: "Anna", email: "anna@x.example" },
      { key: "max#2", name: "Max", email: null },
    ]);
  });
});
