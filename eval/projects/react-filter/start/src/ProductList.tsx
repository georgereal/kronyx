import { formatPrice } from "./money";
import type { Product } from "./products";

interface Props {
  products: readonly Product[];
}

export function ProductList({ products }: Props) {
  return (
    <section>
      <h2>Products</h2>
      <ul>
        {products.map((p) => (
          <li key={p.id}>
            <span>{p.name}</span> <span>{formatPrice(p.price)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
