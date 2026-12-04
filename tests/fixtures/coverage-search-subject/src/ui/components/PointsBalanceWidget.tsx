interface Props {
  balance: number;
  expiringPoints: number;
}

// ポイント残高の表示。残高と、有効期限が近い分をあわせて示す。
// 残高の計算は domain が担い、ここでは受け取った値を描くだけにする。
export function PointsBalanceWidget({ balance, expiringPoints }: Props) {
  return (
    <section className="points-balance">
      <p>現在のポイント: {balance.toLocaleString()} pt</p>
      {expiringPoints > 0 ? (
        <p className="expiring">まもなく有効期限を迎えるポイント: {expiringPoints.toLocaleString()} pt</p>
      ) : null}
    </section>
  );
}
