theory Loom_Capacity
  imports Loom_Capacity_Def
begin

theorem within_capacity: "n \<in> booked cap \<Longrightarrow> n \<le> cap"
  by (induct rule: booked.induct) auto

end
