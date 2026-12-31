use vstd::prelude::*;

verus! {

// 境界誤りを修正（>= 50）し、単体関数として証明が通る
pub fn calc_shipping(total: u64) -> (fee: u64)
    ensures
        total >= 50 ==> fee == 0,
        total < 50 ==> fee == 5,
{
    if total >= 50 { 0 } else { 5 }
}

}
