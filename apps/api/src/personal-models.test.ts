import {
  HarnessModel,
  harnessModelCatalog,
  modelPicker,
  resolveLaunchOptions,
} from "@mend/domain/workbench";
import { expect, it } from "vitest";

import { catalogLogin, withAdvertisedModels } from "./personal-models.ts";

it("keeps the operator's default and label, and resolves advertised capabilities for both the picker and a launch", () => {
  const custom = new HarnessModel({
    id: "old",
    label: "Team default",
    isDefault: true,
    efforts: null,
  });
  const stock = harnessModelCatalog("codex", [custom]);
  const merged = withAdvertisedModels(stock, [
    new HarnessModel({
      id: "old",
      label: "Updated",
      isDefault: false,
      efforts: ["low"],
      speeds: ["standard"],
    }),
    new HarnessModel({
      id: "new",
      label: "New",
      isDefault: false,
      efforts: ["high", "persistent"],
      speeds: ["standard", "fast", "ultrafast"],
    }),
  ]);
  expect(merged.models).toHaveLength(2);
  expect(modelPicker(merged, { model: null, effort: "high" })).toMatchObject({
    model: "old",
    modelLabel: "Team default",
    effort: "low",
    fastCapable: false,
  });
  const explicit = { model: "new", effort: "persistent" } as const;
  expect(modelPicker(merged, explicit)).toMatchObject({
    ...explicit,
    speeds: ["standard", "fast", "ultrafast"],
  });
  expect(resolveLaunchOptions(merged, explicit)).toEqual(explicit);
  expect(withAdvertisedModels(stock, [])).toBe(stock);
  expect(stock.models).toEqual([custom]);
});

it("uses only the currently chosen subscription, even if another login still has a live process", () => {
  const first = {
    id: "work",
    provider: "codex",
    status: "active",
    isDefault: true,
    login: { kind: "subscription" },
  };
  const second = { ...first, id: "personal" };
  expect(catalogLogin([first], "codex")).toBe("work");
  expect(catalogLogin([{ ...first, isDefault: false }, second], "codex")).toBe("personal");
  expect(catalogLogin([{ ...first, isDefault: false }], "codex")).toBeNull();
  expect(catalogLogin([{ ...first, status: "archived" }], "codex")).toBeNull();
  expect(catalogLogin([{ ...first, status: "invalid" }], "codex")).toBeNull();
  expect(catalogLogin([{ ...first, login: { kind: "api-key" } }], "codex")).toBeNull();
  expect(catalogLogin([first], "antigravity")).toBeNull();
  expect(catalogLogin([], "codex")).toBeNull();
});
