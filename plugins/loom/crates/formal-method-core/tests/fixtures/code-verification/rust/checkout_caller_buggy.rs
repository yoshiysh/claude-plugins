use vstd::prelude::*;

verus! {

pub fn calc_shipping(total: u64) -> (fee: u64)
    ensures
        total >= 50 ==> fee == 0,
        total < 50 ==> fee == 5,
{
    if total >= 50 { 0 } else { 5 }
}

// 呼び出し元の仕様抜け: クーポン値引き前の subtotal をそのまま calc_shipping に渡している
pub fn checkout_shipping(subtotal: u64, _discount: u64) -> (fee: u64)
    requires
        _discount <= subtotal,
{
    calc_shipping(subtotal)
}

}
