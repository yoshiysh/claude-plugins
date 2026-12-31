// 呼び出し元の仕様抜け: クーポン値引き前の subtotal をそのまま calcShipping に渡している
import { calcShipping } from "./shipping_fixed";

export function checkoutShipping(subtotal: number, _discount: number): number {
  return calcShipping(subtotal);
}
