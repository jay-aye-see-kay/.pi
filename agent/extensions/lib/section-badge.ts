import type { Theme } from "@earendil-works/pi-coding-agent";

// Leave a cell for Nerd Font glyphs that overhang their terminal column.
export function sectionBadge(theme: Theme, icon: "" | "" | ""): string {
  return theme.fg(icon === "" ? "accent" : "mdLink", icon + " ");
}
