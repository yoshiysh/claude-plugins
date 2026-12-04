interface Props {
  productId: string;
  favorite: boolean;
  onToggle: (productId: string) => void;
}

// お気に入りの切り替え。印の有無を表示し、切り替えを親へ知らせる。
export function FavoriteToggle({ productId, favorite, onToggle }: Props) {
  return (
    <button type="button" aria-pressed={favorite} onClick={() => onToggle(productId)}>
      {favorite ? '★ お気に入り済み' : '☆ お気に入りに追加'}
    </button>
  );
}
