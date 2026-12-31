/**
 * Where to go after signing in: a path of this console, never another site. Anything that is not
 * one of the console's own pages goes home.
 */
export const safeNext = (value: unknown): string => {
  if (typeof value !== "string") return "/";
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return "/";
  if ([...value].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)) return "/";
  const path = value.split(/[?#]/)[0] ?? "/";
  const ours = path === "/" || path === "/p" || path.startsWith("/s/") || path.startsWith("/p/") || path === "/settings" || path.startsWith("/settings/");
  return ours ? value : "/";
};
