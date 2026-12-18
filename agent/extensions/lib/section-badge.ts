import type { Theme } from "@earendil-works/pi-coding-agent";

// Leave a cell for Nerd Font glyphs that overhang their terminal column.
export function sectionBadge(theme: Theme, icon: "" | ""): string {
  const badge = ` ${icon} `;
  return icon === ""
    ? theme.bg("customMessageBg", theme.fg("accent", badge))
    : theme.bg("selectedBg", theme.fg("mdLink", badge));
}
