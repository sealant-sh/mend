--------------------------- MODULE MCServerSetup ---------------------------
(* ServerSetup plus symmetry for check.sh. *)
EXTENDS ServerSetup, TLC

Symmetry == Permutations(Previews)
=============================================================================
