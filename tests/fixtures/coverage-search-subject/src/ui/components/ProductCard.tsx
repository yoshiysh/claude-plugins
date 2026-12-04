interface Props {
  name: string;
  price: number;
  imageUrl: string | null;
}

// 商品のカード表示。名前、価格、画像を並べるだけにし、業務の判断は持たない。
export function ProductCard({ name, price, imageUrl }: Props) {
  return (
    <article className="product-card">
      {imageUrl ? <img src={imageUrl} alt={name} /> : null}
      <h3>{name}</h3>
      <p className="price">{price.toLocaleString()} 円</p>
    </article>
  );
}
