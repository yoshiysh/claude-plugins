theory Loom_Reach
  imports Loom_Reach_Def
begin

theorem reach_even: "n \<in> reach \<Longrightarrow> even n"
  by (induct rule: reach.induct) auto

end
