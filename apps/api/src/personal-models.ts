import { HarnessModelsRepo } from "@mend/db";
import { loginChoiceOf, type ProviderAccount } from "@mend/domain/default-login";
import { HarnessModel, harnessModelCatalog, HarnessModelCatalog } from "@mend/domain/workbench";
import { SealantClients } from "@mend/sealant";
import { RuntimeModels } from "@mend/sessions";
import { Effect, Layer } from "effect";

/** Keep operator labels and defaults. A live provider can add choices or narrow their capabilities. */
export function withAdvertisedModels(
  catalog: HarnessModelCatalog,
  advertised: ReadonlyArray<HarnessModel>,
) {
  if (advertised.length === 0) return catalog;
  const extra = new Map(advertised.map((row) => [row.id, row]));
  const listed = catalog.models.map((row) => {
    const report = extra.get(row.id);
    if (!report) return row;
    extra.delete(row.id);
    return new HarnessModel({
      ...row,
      efforts: report.efforts ?? row.efforts,
      ...(report.speeds === undefined ? {} : { speeds: report.speeds }),
    });
  });
  return harnessModelCatalog(catalog.harness, [...listed, ...extra.values()]);
}

/** A disconnected, unchosen or key-based login must never inherit a subscription's list. */
export function catalogLogin(
  accounts: ReadonlyArray<
    ProviderAccount & {
      readonly id: string;
      readonly login?: { readonly kind: string } | null | undefined;
    }
  >,
  harness: string,
) {
  const choice = loginChoiceOf(accounts, harness);
  return choice._tag === "chosen" &&
    choice.account.status === "active" &&
    choice.account.login?.kind === "subscription"
    ? choice.account.id
    : null;
}

/** The same personalized catalog resolves an omitted choice at launch and drives the picker. */
export const PersonalModels = Layer.effect(
  HarnessModelsRepo,
  Effect.gen(function* () {
    const stock = yield* HarnessModelsRepo;
    const clients = yield* SealantClients;
    const runtime = yield* RuntimeModels;
    const enrich = Effect.fnUntraced(function* (
      catalogs: ReadonlyArray<HarnessModelCatalog>,
      person?: string,
      refresh = false,
    ) {
      if (!person || !catalogs.some((row) => runtime.known(person, row.harness))) return catalogs;
      const accounts = yield* clients
        .connectedAccounts(person)
        .list()
        .pipe(
          Effect.timeout("1 second"),
          Effect.orElseSucceed(() => []),
        );
      return yield* Effect.forEach(
        catalogs,
        (catalog) =>
          Effect.gen(function* () {
            const account = catalogLogin(accounts, catalog.harness);
            if (account === null) return catalog;
            const report = yield* runtime.read(person, catalog.harness, account, refresh);
            return report === null
              ? catalog
              : new HarnessModelCatalog({
                  ...withAdvertisedModels(catalog, report.models),
                  source: report.source,
                });
          }),
        { concurrency: "unbounded" },
      );
    });
    return HarnessModelsRepo.of({
      list: (person, refresh) =>
        stock.list().pipe(Effect.flatMap((catalogs) => enrich(catalogs, person, refresh))),
      forHarness: (harness, person) =>
        Effect.gen(function* () {
          const catalog = yield* stock.forHarness(harness);
          return (yield* enrich([catalog], person))[0] ?? catalog;
        }),
    });
  }),
).pipe(Layer.provide(RuntimeModels.layer));
