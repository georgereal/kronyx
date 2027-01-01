export interface Product {
  id: string;
  name: string;
  /** In cents. */
  price: number;
  stock: number;
}

/** How many of each product, by id. */
export type Cart = Readonly<Record<string, number>>;

export function add(cart: Cart, product: Product): Cart {
  return { ...cart, [product.id]: (cart[product.id] ?? 0) + 1 };
}

export function total(cart: Cart, products: readonly Product[]): number {
  return products.reduce((sum, p) => sum + p.price * (cart[p.id] ?? 0), 0);
}
