"use client";
/** Druckdialog des Browsers (dort auch „Als PDF speichern“) */
export function PrintButton({ label, className }: { label: string; className?: string }) {
  return (
    <button type="button" className={className} onClick={() => window.print()}>
      {label}
    </button>
  );
}
