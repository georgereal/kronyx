import { useState } from "react";
import { add, total, type Cart, type Product } from "./cart";
import { formatPrice } from "./money";

interface Props {
  products: readonly Product[];
}

export function Shop({ products }: Props) {
  const [cart, setCart] = useState<Cart>({});
  return (
    <main>
      <ul aria-label="Products">
        {products.map((p) => (
          <li key={p.id}>
            {p.name} {formatPrice(p.price)}{" "}
            <button type="button" onClick={() => setCart(add(cart, p))}>
              Add {p.name}
            </button>
          </li>
        ))}
      </ul>
      <p role="status">Total: {formatPrice(total(cart, products))}</p>
    </main>
  );
}
