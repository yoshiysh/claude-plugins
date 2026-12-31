import «shipping.mts.def»

set_option velvet.semantics.termination "total"

prove_correct shippingCost by
  velvet_vcgen [shippingCost] with finish [Pure.shippingCost]
