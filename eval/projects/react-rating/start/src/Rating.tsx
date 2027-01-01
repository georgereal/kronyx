interface Props {
  value: number;
}

export function Rating({ value }: Props) {
  return <p aria-label="Rating">{"★".repeat(value) + "☆".repeat(5 - value)}</p>;
}
