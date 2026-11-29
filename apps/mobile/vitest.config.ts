import { vitestCiGuard } from "@mend/test-ci/vitest";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [vitestCiGuard({ packageName: "@mend/mobile" })],
  resolve: {
    tsconfigPaths: true,
    // `expo/fetch` is a native module on a phone and the platform's fetch on the web, as here.
    alias: {
      "react-native": "react-native-web",
      "expo/fetch": new URL("./src/test/expo-fetch.ts", import.meta.url).pathname,
    },
  },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: "mobile",
          exclude: [...configDefaults.exclude, "src/components/change-proof-artifacts.test.tsx"],
        },
      },
      {
        extends: true,
        resolve: {
          // Native media and keychain hosts do not exist in jsdom; keep the panel and data real.
          alias: {
            "expo/fetch": new URL("./src/test/expo-fetch.ts", import.meta.url).pathname,
            ...Object.fromEntries(
              [
                "expo",
                "expo-video",
                "expo-image",
                "expo-router",
                "expo-secure-store",
                "expo-notifications",
                "react-native-safe-area-context",
                "@react-native-async-storage/async-storage",
              ].map((name) => [
                name,
                new URL("./src/test/proof-native.tsx", import.meta.url).pathname,
              ]),
            ),
          },
        },
        test: {
          name: "proof-artifacts",
          include: ["src/components/change-proof-artifacts.test.tsx"],
        },
      },
    ],
  },
});
