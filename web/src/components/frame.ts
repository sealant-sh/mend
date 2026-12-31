/**
 * One frame for every page, signed in or not (DESIGN.md §3): the desk, a column on it as wide as
 * the sidebar (`w-sidebar`), and the sheet inset from the window on its top, right and bottom. The
 * sign-in pages and the signed-in pages draw it from these, so nothing moves on signing in
 * (`e2e/frame.spec.ts` measures both).
 */

/** The sidebar's width, as the kit's Sidebar reads it: the `sidebar` spacing token. */
export const SIDEBAR_WIDTH = "var(--spacing-sidebar)";

/** The desk column's padding: the sidebar's own. */
export const DESK_COLUMN = "pt-3 pr-2 pb-2.5 pl-3";

/** The first line on the desk, Mend or the organization, inset as a sidebar row's text is. */
export const DESK_TITLE = "px-2";

/** The sheet, on a desktop: inset top, right and bottom; its left edge is the desk column's. */
export const SHEET = "lg:my-sheet-inset lg:mr-sheet-inset lg:overflow-hidden lg:rounded-xl lg:border lg:border-sheet-border lg:shadow-sheet";
