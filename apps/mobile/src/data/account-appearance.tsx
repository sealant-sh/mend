import type { AccountAppearance } from "@mend/domain/workbench";
import { parsePalette } from "@mend/ui/lib/palettes";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext, type ReactNode } from "react";

import { usePairing } from "@/data/pairing-scope";
import {
  DisplayColorsContext,
  setDisplayPreferences,
  useDisplayPreferences,
} from "@/data/preferences";

const KEY = ["appearance"] as const;
const PATH = "/me/appearance";

function useController() {
  const { machine, config } = usePairing();
  const paired = config.url !== "" && config.token !== "";
  const client = useQueryClient();
  const local = useDisplayPreferences();
  const read = useQuery({
    queryKey: KEY,
    enabled: paired,
    staleTime: 60_000,
    queryFn: () => machine.read<AccountAppearance | null>(PATH),
    refetchOnWindowFocus: "always",
  });
  const write = useMutation({
    scope: { id: "appearance" },
    mutationFn: (next: AccountAppearance) =>
      machine.write<AccountAppearance>("PUT", PATH, next, 10_000),
    onSuccess: (saved) => client.setQueryData(KEY, saved),
    onError: () => void client.invalidateQueries({ queryKey: KEY }),
  });
  const colors = (write.isPending ? write.variables : read.data) ?? local;
  const theme =
    colors.theme === "light" || colors.theme === "dark" || colors.theme === "system"
      ? colors.theme
      : local.theme;
  const palette = parsePalette(colors.palette);
  function save(next: AccountAppearance) {
    if (paired) write.mutate(next);
    else setDisplayPreferences(next);
  }
  return {
    theme,
    palette,
    status: !paired
      ? "Colors stay on this phone until you pair it."
      : write.isError
        ? "Couldn’t save your colors. Try again."
        : write.isPending
          ? "Saving…"
          : read.isError
            ? "Couldn’t load your saved colors."
            : "Your theme and palette follow you across devices.",
    setTheme: (next: AccountAppearance["theme"]) => save({ theme: next, palette }),
    setPalette: (next: AccountAppearance["palette"]) => save({ theme, palette: next }),
  };
}

/** The pairing owns the query and pending writes. Unpairing discards them with its cache. */
export function AccountAppearanceProvider({ children }: { readonly children: ReactNode }) {
  const value = useController();
  return <DisplayColorsContext.Provider value={value}>{children}</DisplayColorsContext.Provider>;
}

export function useAccountAppearance() {
  const value = useContext(DisplayColorsContext);
  if (!value) throw new Error("Missing appearance provider");
  return value;
}
