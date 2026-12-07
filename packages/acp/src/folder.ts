import * as os from "node:os";

import { redactUrlCredentials } from "@mend/domain/workbench";
import {
  checkoutOf,
  type LeftOut,
  type LocalCheckout,
  scratchParentIssue,
} from "@mend/local-git/handoff";
import { checkoutProjectOf } from "@mend/local-git/project-match";
import { Clock, Context, Effect, Layer, Schema } from "effect";
import type { HttpClient } from "effect/http";

import { CheckoutCapture } from "./capture.ts";
import { type HandoffFacts, MendApi, type MendError, type ProjectFacts } from "./mend-api.ts";
import { type AcpLogin, AcpSettings } from "./settings.ts";

/** A folder Mend cannot start a session from, with the command that fixes it. */
export class FolderRefused extends Schema.TaggedError<FolderRefused>()("FolderRefused", {
  message: Schema.String,
}) {}

/** What a handoff made, and what it left in the folder. */
export interface HandedOff extends HandoffFacts {
  readonly leftOut: ReadonlyArray<LeftOut>;
}

/** A checkout and the adopted project it hands off into. */
export interface FolderProject {
  readonly checkout: LocalCheckout;
  readonly project: ProjectFacts;
}

/** A refusal reaches the tool and its chat log: a credential in a remote URL never does. */
/** The checkout `cwd` is in: paths in Mend's session are relative to its top, not to `cwd`. */
const rootOf = (cwd: string) =>
  Effect.sync(() => {
    const found = checkoutOf(cwd);
    return found._tag === "checkout" ? found.checkout.top : cwd;
  });

const refuse = (message: string) => new FolderRefused({ message: redactUrlCredentials(message) });

const sizeOf = (bytes: number): string =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;

const make: Effect.Effect<
  FolderHandoff["Service"],
  never,
  AcpSettings | MendApi | CheckoutCapture
> = Effect.gen(function* () {
  const settings = yield* AcpSettings;
  const mend = yield* MendApi;
  const capture = yield* CheckoutCapture;

  const projectOf = Effect.fn("FolderHandoff.projectOf")(function* (cwd: string) {
    const found = yield* Effect.sync(() => checkoutOf(cwd));
    if (found._tag !== "checkout")
      return yield* refuse(
        found._tag === "refused"
          ? `${found.message.replace(/ · run mend handoff in one · nothing was created$/, "")} · open a folder that is a git checkout of a project adopted into Mend`
          : "Reading the folder was interrupted",
      );
    const { checkout } = found;
    const projects = yield* mend.projects;
    const matched = checkoutProjectOf(projects, settings.project, checkout);
    switch (matched.kind) {
      case "project":
        return { checkout, project: matched.project };
      case "refused":
        return yield* refuse(matched.words);
      case "none":
        return yield* refuse(
          checkout.originUrl === null
            ? `No project adopted into Mend matches ${checkout.top}, and it has no origin to adopt · add an origin, then run \`mend adopt <its url>\``
            : `No project adopted into Mend matches ${checkout.top} · run \`mend adopt ${checkout.originUrl}\` in a terminal, then send this again`,
        );
    }
  });

  const handOff = Effect.fn("FolderHandoff.handOff")(function* (
    folder: FolderProject,
    harness: string,
  ) {
    const scratch = scratchParentIssue(os.tmpdir(), folder.checkout);
    if (scratch !== null) return yield* refuse(scratch);
    const terms = yield* mend.handoffTerms(folder.project.id);
    const cutAt = new Date(yield* Clock.currentTimeMillis);
    const { bundle, leftOut } = yield* capture
      .capture({
        checkout: folder.checkout.top,
        defaultBranch: folder.project.defaultBranch,
        maxFileBytes: terms.fileBytes,
        cutAt: cutAt.toISOString(),
      })
      .pipe(Effect.mapError((refused) => refuse(refused.message)));
    if (bundle.byteLength > terms.bundleBytes)
      return yield* refuse(
        `The folder's handoff is ${sizeOf(bundle.byteLength)}, over this server's ${sizeOf(terms.bundleBytes)} limit (MEND_BUDGET_BUNDLE_BYTES) · nothing was created`,
      );
    const received = yield* mend.handOff(folder.project.id, harness, bundle);
    return { ...received, leftOut };
  });

  return FolderHandoff.of({ projectOf, handOff, rootOf });
});

/**
 * The tool's folder as Mend takes it: the adopted project it is a checkout of, and a copy of its
 * branch, with its uncommitted and untracked files, handed off into a new session held with no
 * agent (`mend handoff`, ADR 0005). The checkout's index and refs are never touched.
 */
export class FolderHandoff extends Context.Service<
  FolderHandoff,
  {
    readonly projectOf: (cwd: string) => Effect.Effect<FolderProject, FolderRefused | MendError>;
    /** The top of the checkout `cwd` is in; `cwd` itself when it is in none. */
    readonly rootOf: (cwd: string) => Effect.Effect<string>;
    readonly handOff: (
      folder: FolderProject,
      harness: string,
    ) => Effect.Effect<HandedOff, FolderRefused | MendError>;
  }
>()("@mend/acp/FolderHandoff") {
  static readonly layerNoDeps: Layer.Layer<
    FolderHandoff,
    never,
    AcpSettings | MendApi | CheckoutCapture
  > = Layer.effect(FolderHandoff, make);

  /** The capture is the CLI's to choose: it knows how to start `mend acp capture-checkout`. */
  static readonly layer: Layer.Layer<
    FolderHandoff,
    never,
    AcpSettings | AcpLogin | HttpClient.HttpClient | CheckoutCapture
  > = FolderHandoff.layerNoDeps.pipe(Layer.provide(MendApi.layer));
}
