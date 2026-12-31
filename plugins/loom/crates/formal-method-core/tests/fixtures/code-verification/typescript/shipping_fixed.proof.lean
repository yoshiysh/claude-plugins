import «shipping_fixed.def»

set_option velvet.semantics.termination "total"

prove_correct calcShipping by
  velvet_vcgen [calcShipping] with finish [Pure.calcShipping]
