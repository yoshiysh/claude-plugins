import «checkout_regressed.def»

set_option velvet.semantics.termination "total"

prove_correct calcShipping by
  velvet_vcgen [calcShipping] with finish [Pure.calcShipping]

prove_correct checkoutShipping by
  velvet_vcgen [checkoutShipping] with finish [Pure.checkoutShipping, Pure.calcShipping]
