import «patch.def»
set_option velvet.semantics.termination "total"
prove_correct patch by
  velvet_vcgen [patch] with finish [max_def]
