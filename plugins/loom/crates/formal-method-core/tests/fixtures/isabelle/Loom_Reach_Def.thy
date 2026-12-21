theory Loom_Reach_Def
  imports Main
begin

inductive_set reach :: "nat set" where
  init: "0 \<in> reach"
| step: "n \<in> reach \<Longrightarrow> n + 2 \<in> reach"

end
