import type { AccountAppearance } from "@mend/domain/workbench";
import { toast } from "@mend/ui/components/ui/toast";
import { parsePalette } from "@mend/ui/lib/palettes";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useLayoutEffect } from "react";

import { setThemePreference, useThemePreference } from "./theme.ts";
import { useTRPC } from "./trpc.ts";

/** One writer for Settings and both account menus. A rapid second pick includes the first. */
export function useAppearanceController(signedIn: boolean) {
  const trpc = useTRPC();
  const client = useQueryClient();
  const localTheme = useThemePreference();
  const options = trpc.platform.appearance.queryOptions(undefined, {
    enabled: signedIn,
    retry: false,
    refetchOnWindowFocus: "always",
  });
  const read = useQuery(options);
  const write = useMutation(
    trpc.platform.setAppearance.mutationOptions({
      scope: { id: "appearance" },
      onMutate: async () => {
        await client.cancelQueries({ queryKey: options.queryKey });
        return localTheme;
      },
      onSuccess: (saved) => client.setQueryData(options.queryKey, saved),
      onError: (_error, _next, previous) => {
        if (previous !== undefined) setThemePreference(previous);
        toast.add({ description: "Couldn’t save your appearance. Try again." });
        void client.invalidateQueries(trpc.platform.appearance.pathFilter());
      },
    }),
  );
  const saved = !signedIn || read.isPending || (read.isError && !read.data) ? null : read.data;
  const current = write.isPending ? write.variables : saved;
  const theme = current?.theme ?? localTheme;
  const palette = parsePalette(current?.palette);
  // Keep the existing pre-paint script, embeds and the OS listener in sync with this account.
  useLayoutEffect(() => {
    if (theme !== localTheme) setThemePreference(theme);
  }, [theme, localTheme]);
  return {
    theme,
    palette,
    accountTheme: current?.theme,
    saving: write.isPending,
    unavailable: read.isError && read.data === undefined,
    setTheme: (next: AccountAppearance["theme"]) => write.mutate({ theme: next, palette }),
    setPalette: (next: AccountAppearance["palette"]) => write.mutate({ theme, palette: next }),
  };
}

export const AppearanceContext = createContext<ReturnType<typeof useAppearanceController> | null>(
  null,
);

export function useAccountAppearance() {
  const appearance = useContext(AppearanceContext);
  if (!appearance) throw new Error("Missing appearance provider");
  return appearance;
}
