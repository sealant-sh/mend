/**
 * Light or dark, as the system says (the kit's dark theme is the `dark` class on `<html>`). A
 * choice of one's own comes with Settings → Appearance.
 */
export const followTheme = (target: Window): void => {
  const query = target.matchMedia("(prefers-color-scheme: dark)");
  const apply = () => target.document.documentElement.classList.toggle("dark", query.matches);
  apply();
  query.addEventListener("change", apply);
};
