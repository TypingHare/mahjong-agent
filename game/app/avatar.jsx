// A cartoon portrait for every player, drawn in code. The portrait is chosen
// by the player's name, so a player looks the same in every room and on every
// screen, and nothing has to be stored or uploaded.

const SKINS = ["#f6cfa6", "#eab98a", "#d79f6e", "#f9dcc0"];
const HAIR = ["#22181a", "#3b2a20", "#5a3a22", "#8b8f98", "#2d3350"];
const SHIRTS = [
  "#c8402f",
  "#2f6fb0",
  "#e0a52c",
  "#7a4fb0",
  "#2a8a69",
  "#d1617f",
];
const GROUNDS = ["#234f44", "#3d3a66", "#5a3b2a", "#28506b", "#5b2f43"];
/** How many hair styles `Hair` can draw. */
const HAIR_STYLES = 6;

/** Turn a name into a stable whole number (the FNV-1a hash). */
function hash(text) {
  let value = 2166136261;
  for (const letter of text) {
    value ^= letter.codePointAt(0);
    value = Math.imul(value, 16777619);
  }
  return value >>> 0;
}

/** The hair in front of the face, for one of the styles. */
function Hair({ style, color, accent }) {
  const cap = "M19 27c0-10 6-16 13-16s13 6 13 16c-3-5-7-8-13-8s-10 3-13 8z";
  if (style === 0) return <path d={cap} fill={color} />;
  if (style === 1)
    // A fringe swept to one side.
    return (
      <path
        d="M18 29c-1-12 6-19 14-19s15 7 14 19c-2-6-5-9-9-10-5 3-12 4-17 3-1 2-2 4-2 7z"
        fill={color}
      />
    );
  if (style === 2)
    // Two buns.
    return (
      <g fill={color}>
        <circle cx="19" cy="14" r="6" />
        <circle cx="45" cy="14" r="6" />
        <path d={cap} />
      </g>
    );
  if (style === 3)
    // Long hair: the part behind the head is drawn by `Avatar`.
    return (
      <path
        d="M18 30c-1-12 5-20 14-20s15 8 14 20c-2-7-6-11-14-11s-12 4-14 11z"
        fill={color}
      />
    );
  if (style === 4)
    // A flat cap.
    return (
      <g>
        <path d="M18 24c0-9 6-14 14-14s14 5 14 14z" fill={accent} />
        <path d="M13 23h30a3 3 0 0 1 0 5H13a2.5 2.5 0 0 1 0-5z" fill={accent} />
        <path d="M18 24h28" stroke="#0004" strokeWidth="1.5" />
      </g>
    );
  // Thin hair at the sides, and a moustache.
  return (
    <g fill={color}>
      <path d="M18 30c-2-6 0-12 4-15-1 5-1 10-1 15zM46 30c2-6 0-12-4-15 1 5 1 10 1 15z" />
      <path d="M26 35.5c2-2 4-2 6-.5 2-1.5 4-1.5 6 .5-2 1.5-4 1.5-6 .5-2 1-4 1-6-.5z" />
    </g>
  );
}

/**
 * The portrait of the player called `name`: head and shoulders in a circle.
 * It is decoration, so screen readers skip it; put the name next to it.
 */
export function Avatar({ name }) {
  const seed = hash(name);
  // Each feature reads its own part of the number, so they vary on their own.
  const pick = (list, shift) => list[(seed >>> shift) % list.length];
  const skin = pick(SKINS, 0);
  const hair = pick(HAIR, 3);
  const shirt = pick(SHIRTS, 6);
  const style = (seed >>> 9) % HAIR_STYLES;
  const glasses = (seed >>> 13) % 4 === 0;
  const grin = (seed >>> 15) % 2 === 0;
  const winking = (seed >>> 16) % 5 === 0;
  return (
    <svg className="avatar" viewBox="0 0 64 64" aria-hidden="true">
      <rect width="64" height="64" fill={pick(GROUNDS, 18)} />
      {style === 3 && (
        <path
          d="M16 30c-2-14 6-22 16-22s18 8 16 22v15c0 4-6 4-6 0V30H22v15c0 4-6 4-6 0z"
          fill={hair}
        />
      )}
      <path d="M8 64c0-13 10-19 24-19s24 6 24 19z" fill={shirt} />
      <path d="M26 47l6 6 6-6-6-3z" fill="#ffffff55" />
      <rect x="27" y="37" width="10" height="11" rx="4" fill={skin} />
      <rect x="27" y="40" width="10" height="4" fill="#0002" />
      <circle cx="19" cy="29" r="3" fill={skin} />
      <circle cx="45" cy="29" r="3" fill={skin} />
      <ellipse cx="32" cy="28" rx="13" ry="14" fill={skin} />
      <Hair style={style} color={hair} accent={shirt} />
      <circle cx="24.5" cy="33.5" r="2.6" fill="#f2777a" opacity="0.45" />
      <circle cx="39.5" cy="33.5" r="2.6" fill="#f2777a" opacity="0.45" />
      <g
        fill="none"
        stroke="#2b2118"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {winking ? (
          <path d="M25 29q2-2.2 4 0" />
        ) : (
          <circle cx="27" cy="28.5" r="1.1" fill="#2b2118" />
        )}
        <circle cx="37" cy="28.5" r="1.1" fill="#2b2118" />
        {glasses && (
          <path d="M22.5 28.500a4.5 4.5 0 1 0 9 0a4.5 4.5 0 1 0-9 0zM32.5 28.500a4.5 4.5 0 1 0 9 0a4.5 4.5 0 1 0-9 0zM19 27.500l3.5 1M45 27.500l-3.5 1" />
        )}
        {/* The moustache style keeps a small mouth below it. */}
        {style === 5 ? (
          <path d="M30 38.500q2 1.2 4 0" />
        ) : grin ? (
          <path d="M27 35q5 5.5 10 0z" fill="#fff" />
        ) : (
          <path d="M27.5 35.500q4.5 3.5 9 0" />
        )}
      </g>
    </svg>
  );
}
