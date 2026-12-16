import { Schema } from "effect";

/** The account stores the mode, so System still follows each device's own OS. */
export const AccountAppearance = Schema.Struct({
  theme: Schema.Literals(["system", "light", "dark"]),
  palette: Schema.Literals([
    "default",
    "t3",
    "slate",
    "tide",
    "glacier",
    "pine",
    "moss",
    "dune",
    "clay",
    "rose",
    "plum",
    "iris",
  ]),
});
export type AccountAppearance = typeof AccountAppearance.Type;
