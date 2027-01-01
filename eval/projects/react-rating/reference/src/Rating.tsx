interface Props {
  value: number;
  onRate?: (stars: number) => void;
}

export function Rating({ value, onRate }: Props) {
  const stars = Math.min(5, Math.max(0, Math.round(value)));
  return (
    <div>
      <p aria-label="Rating">{"★".repeat(stars) + "☆".repeat(5 - stars)}</p>
      {onRate &&
        [1, 2, 3, 4, 5].map((n) => (
          <button key={n} type="button" aria-pressed={n === stars} onClick={() => onRate(n === stars ? 0 : n)}>
            {n === 1 ? "1 star" : `${n} stars`}
          </button>
        ))}
    </div>
  );
}
