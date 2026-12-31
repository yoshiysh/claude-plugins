import «arithmetic.def»

set_option velvet.semantics.termination "total"

prove_correct arithmetic by
  velvet_vcgen [arithmetic] with finish [Pure.arithmetic, Pure.floorHalf, Pure.truncHalf, Pure.remainder,
    Pure.subtract, Pure.smaller, Pure.sameLabel, OFFSET, LABEL]
