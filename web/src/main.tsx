import "./styles.css";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { captureFragmentSecret } from "#/lib/fragment.ts";
import { followTheme } from "#/lib/theme.ts";
import { watchForUpdates } from "#/lib/updated.ts";
import { makeRouter } from "#/router.tsx";

followTheme(window);
watchForUpdates(window);
captureFragmentSecret(window.location, window.history);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: false, refetchOnWindowFocus: false },
  },
});
const router = makeRouter(queryClient);

const root = document.getElementById("root");
if (root !== null) {
  createRoot(root).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  );
}
