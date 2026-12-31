import «checkout_regressed.def»

set_option velvet.semantics.termination "total"

prove_correct checkoutShipping by
  velvet_vcgen [checkoutShipping] with finish [Pure.checkoutShipping]
