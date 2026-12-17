/**
 * Erscheinungsbild: welche Theme-Felder im Admin pflegbar sind und wie sie
 * gespeichert werden (reine Logik, auch im Browser für Vorschau/Prüfung).
 */
import { z } from "zod";
import { DEFAULT_THEME, themeInputSchema } from "@/lib/theme/schema";
import { FONT_NAMES } from "@/lib/theme/font-names";
import { TEXTS, textOverridesSchema, type Anrede, type TextOverrides } from "@/lib/texts";

/**
 * Einleitungstext der Buchungsseite (unter dem Event-Titel). Pflegbar im
 * Erscheinungsbild, gespeichert als text_overrides-Eintrag. Der Schlüssel heißt
 * aus historischen Gründen "hero.introNoSeats" (bestehende Anpassungen bleiben).
 */
export const HERO_INTRO_KEY = "hero.introNoSeats" as const;
export const HERO_INTRO_MAX = 300;

/** Im Admin pflegbare Farben; paint = Farbe ODER linear-gradient */
export const BRANDING_COLORS = [
  { key: "headerBg", group: "header" },
  { key: "headerInk", group: "header" },
  { key: "accentStrip", group: "header", paint: true },
  { key: "heroBg", group: "hero", paint: true },
  { key: "heroInk", group: "hero" },
  { key: "primary", group: "buttons" },
  { key: "onPrimary", group: "buttons" },
  { key: "link", group: "buttons" },
  { key: "bg", group: "page" },
  { key: "surface", group: "page" },
  { key: "ink", group: "page" },
] as const satisfies readonly { key: keyof typeof DEFAULT_THEME; group: string; paint?: boolean }[];

export type BrandingColorKey = (typeof BRANDING_COLORS)[number]["key"];
export const BRANDING_GROUPS = ["header", "hero", "buttons", "page"] as const;

/** Felder, die aus anderen folgen und beim Speichern entfernt werden */
const DERIVED: (keyof typeof DEFAULT_THEME)[] = ["heroSub", "headerLine"];

export const brandingInputSchema = z.object({
  claim: z
    .string()
    .trim()
    .max(120)
    .transform((v) => v || null),
  fontBody: z.enum(FONT_NAMES),
  fontDisplay: z.enum(FONT_NAMES),
  colors: z.record(z.enum(BRANDING_COLORS.map((c) => c.key) as [BrandingColorKey, ...BrandingColorKey[]]), z.string().trim().max(300)),
  /** Einleitungstext; fehlt er, bleibt die bisherige Anpassung unverändert */
  heroIntro: z
    .string()
    .transform((v) => v.replace(/\s+/g, " ").trim())
    .pipe(z.string().max(HERO_INTRO_MAX))
    .optional(),
});
export type BrandingInput = z.infer<typeof brandingInputSchema>;

/**
 * Farbwahl liegt beim Kunden: kein Kontrast-Check, keine Warnung (entschieden).
 * Geprüft wird nur das Format (Schutz gegen CSS-Injection, themeInputSchema).
 */
export type MergeResult = { ok: true; theme: Record<string, string> } | { ok: false; error: "invalid_input" };

/**
 * Bestehendes Theme + Eingaben -> zu speicherndes Theme. Ungültige Altwerte
 * werden verworfen, abgeleitete Felder folgen danach wieder ihrer Basis.
 */
export function mergeBrandingTheme(current: unknown, input: BrandingInput): MergeResult {
  const base: Record<string, string> = {};
  if (current && typeof current === "object" && !Array.isArray(current)) {
    for (const [k, v] of Object.entries(current)) {
      if (typeof v !== "string" || DERIVED.includes(k as keyof typeof DEFAULT_THEME)) continue;
      if (themeInputSchema.safeParse({ [k]: v }).success) base[k] = v;
    }
  }
  const next: Record<string, string> = { ...base, fontBody: input.fontBody, fontDisplay: input.fontDisplay };
  for (const c of BRANDING_COLORS) {
    const v = input.colors[c.key];
    if (v) next[c.key] = normalizeColor(v);
  }
  if (!themeInputSchema.safeParse(next).success) return { ok: false, error: "invalid_input" };
  return { ok: true, theme: next };
}

/** #abc -> #AABBCC (einheitlich für Farbwähler) */
export function normalizeColor(v: string): string {
  const s = v.trim();
  const m = /^#([0-9a-fA-F]{3})$/.exec(s);
  if (m) return `#${[...m[1]!].map((c) => c + c).join("")}`.toUpperCase();
  return /^#[0-9a-fA-F]{6}$/.test(s) ? s.toUpperCase() : s;
}

/**
 * Einleitungstext in text_overrides übernehmen: leer oder gleich dem
 * Standardtext der Anrede = Anpassung entfernen; andere Anpassungen bleiben.
 */
export function mergeHeroIntro(current: TextOverrides, value: string, anrede: Anrede): TextOverrides {
  const next: Record<string, string> = { ...current };
  const v = value.replace(/\s+/g, " ").trim();
  if (!v || v === TEXTS[HERO_INTRO_KEY][anrede]) delete next[HERO_INTRO_KEY];
  else next[HERO_INTRO_KEY] = v.slice(0, HERO_INTRO_MAX);
  return textOverridesSchema.parse(next) as TextOverrides;
}
