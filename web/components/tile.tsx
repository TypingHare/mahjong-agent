import type { Tile as TileValue, Language } from "../lib/types";
import { tileName } from "../lib/tiles";

export function Tile({
  tile,
  language = "en",
  small = false,
  selected = false,
  muted = false,
  onClick,
  disabled = false,
}: {
  tile?: TileValue | null;
  language?: Language;
  small?: boolean;
  selected?: boolean;
  muted?: boolean;
  onClick?: () => void;
  disabled?: boolean;
}) {
  const label = tile
    ? tileName(tile, language)
    : language === "zh"
      ? "隐藏牌"
      : "Hidden tile";
  const content = (
    <img src={`/assets/${tile ?? "back"}.svg`} alt={label} draggable={false} />
  );
  const className = `tile ${small ? "small" : ""} ${selected ? "selected" : ""} ${muted ? "muted" : ""}`;
  return onClick ? (
    <button
      type="button"
      className={className}
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      aria-pressed={selected}
    >
      {content}
    </button>
  ) : (
    <span className={className} title={label}>
      {content}
    </span>
  );
}
