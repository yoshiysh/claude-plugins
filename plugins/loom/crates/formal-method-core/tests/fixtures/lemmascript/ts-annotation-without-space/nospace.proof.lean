import «nospace.def»

set_option velvet.semantics.termination "total"

prove_correct nospace by
  velvet_vcgen [nospace] with finish
