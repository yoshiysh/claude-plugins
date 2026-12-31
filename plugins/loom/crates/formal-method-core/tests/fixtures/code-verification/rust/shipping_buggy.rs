use vstd::prelude::*;

verus! {

// 境界誤り（> 50）により total == 50 で送料無料にならない
pub fn calc_shipping(total: u64) -> (fee: u64)
    ensures
        total >= 50 ==> fee == 0,
        total < 50 ==> fee == 5,
{
    if total > 50 { 0 } else { 5 }
}

}
