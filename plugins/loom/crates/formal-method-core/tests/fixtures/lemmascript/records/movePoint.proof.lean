import «movePoint.def»

set_option velvet.semantics.termination "total"

prove_correct movePoint by
  velvet_vcgen [movePoint] with finish [Pure.movePoint, Pure.firstX]

prove_correct firstX by
  velvet_vcgen [firstX] with finish [Pure.movePoint, Pure.firstX]
