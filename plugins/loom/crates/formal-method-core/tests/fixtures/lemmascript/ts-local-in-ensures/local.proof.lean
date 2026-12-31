import «local.def»
set_option velvet.semantics.termination "total"
prove_correct «local» by
  velvet_vcgen [«local»] with finish
