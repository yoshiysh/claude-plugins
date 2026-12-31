import «calcFee.def»

set_option velvet.semantics.termination "total"

prove_correct calcFee by
  velvet_vcgen [calcFee] with finish [Pure.calcFee, LIMIT, FREE_FROM]
