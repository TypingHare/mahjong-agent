const escapeXml = (text) =>
  String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
const signed = (n) => (n > 0 ? "+" + n : String(n));

/** Render signed totals on one linear scale. Incomplete schedules have no comparable total. */
export function totalChart(result) {
  const rows = result.players;
  const meanChart = rows.some((row) => Number.isInteger(row.runCount));
  const hasPenalty = meanChart ? Number.isFinite : Number.isInteger;
  const displayed = (value) =>
    meanChart && Number.isFinite(value) ? Number(value.toFixed(2)) : value;
  const runNote = (row) =>
    row.runCount === 1 ? "1 verified run" : `Mean of ${row.runCount} runs`;
  const scoreHeading = meanChart
    ? "Mean net points per run"
    : "Total net points";
  const showPigs =
    result.mode === "fixed" && rows.some((row) => hasPenalty(row.pigRounds));
  const width = showPigs ? 1140 : 1040,
    rowH = 66,
    top = showPigs ? 178 : 156;
  const bottom = top + rowH * rows.length;
  const left = showPigs ? 296 : 225,
    right = showPigs ? 765 : 930;
  const pigLeft = 900,
    pigWidth = 158;
  const pigScale = Math.max(
    1,
    ...rows
      .filter((row) => row.totalScore != null)
      .map((row) => row.pigRounds ?? 0),
  );
  const scores = rows.map((r) => r.totalScore).filter(Number.isFinite);
  const min = Math.min(0, ...scores),
    max = Math.max(0, ...scores);
  const span = Math.max(1, max - min);
  const x = (value) => left + ((value - min) / span) * (right - left);
  const base = x(0);
  const text = (x, y, content, style = "") =>
    '<text x="' +
    x +
    '" y="' +
    y +
    '" ' +
    style +
    ">" +
    escapeXml(content) +
    "</text>";
  const title =
    result.title ??
    (result.mode === "mixed"
      ? "Four-player table"
      : "Fixed-opponent benchmark");
  const matchup =
    result.mode === "mixed"
      ? "Four different policies share each table"
      : "Each candidate plays three copies of " + result.baseline;
  const completion =
    result.expectedPlayers > rows.length
      ? rows.length +
        "/" +
        result.expectedPlayers +
        " planned entrants available"
      : rows.length + " entrants";
  const alt = rows.map((row) => {
    if (row.totalScore == null) return row.label + ": incomplete";
    const pigs = showPigs
      ? ", " + displayed(row.pigRounds) + " missing-suit penalty rounds"
      : "";
    const selection = row.selection
      ? ", " + row.selection + " of two runs, " + row.run + " run"
      : "";
    const basis = row.runCount ? ", " + runNote(row) : selection;
    return row.label + ": " + signed(displayed(row.totalScore)) + basis + pigs;
  });
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="' +
      width +
      '" height="' +
      (bottom + 62) +
      '" viewBox="0 0 ' +
      width +
      " " +
      (bottom + 62) +
      '" role="img" aria-labelledby="title desc">',
    '<title id="title">' + escapeXml(title + " · " + scoreHeading) + "</title>",
    '<desc id="desc">' + escapeXml(matchup + ". " + alt.join("; ")) + "</desc>",
    '<rect width="100%" height="100%" rx="16" fill="#f7f6f1"/>',
    '<g font-family="system-ui, sans-serif" fill="#162e38">',
    text(38, 50, title, 'font-size="32" font-weight="700"'),
    text(39, 82, matchup, 'font-size="20"'),
    text(
      40,
      112,
      result.dealCount +
        " deals × 4 seats · " +
        result.roundsPerPlayer +
        (meanChart ? " rounds per run · " : " rounds per entrant · ") +
        completion,
      'font-size="16" fill="#425f69"',
    ),
    text(base, top - 11, "0", 'text-anchor="middle" font-size="15"'),
    '<path d="M' +
      base +
      " " +
      (top - 4) +
      "V" +
      bottom +
      '" stroke="#516971" stroke-width="2"/>',
  ];
  if (showPigs) {
    svg.push(
      text(left, 142, scoreHeading, 'font-size="18" font-weight="600"'),
      text(
        pigLeft + pigWidth / 2,
        142,
        meanChart
          ? "Missing-suit rounds per run"
          : "Missing-suit penalty rounds",
        'text-anchor="middle" font-size="18" font-weight="600"',
      ),
      text(pigLeft, top - 11, "0", 'text-anchor="middle" font-size="15"'),
      text(
        pigLeft + pigWidth,
        top - 11,
        String(displayed(pigScale)),
        'text-anchor="middle" font-size="15"',
      ),
    );
  }
  rows.forEach((row, index) => {
    const y = top + index * rowH + 12;
    let label = row.label;
    if (label.length > 22) label = label.slice(0, 20) + "…";
    svg.push(
      text(38, y + 20, label, 'font-size="20" font-weight="600"'),
      text(
        39,
        y + 41,
        row.runCount
          ? runNote(row)
          : row.verified +
              "/" +
              row.scheduled +
              (row.selection
                ? row.selection === "highest"
                  ? " · Highest of 2"
                  : " · Lowest of 2"
                : " verified"),
        'font-size="14" fill="#49636a"',
      ),
    );
    if (row.totalScore === null) {
      svg.push(
        text(
          (left + right) / 2,
          y + 24,
          "Pending complete schedule",
          'font-size="16" fill="#64737a" text-anchor="middle"',
        ),
      );
      return;
    }
    const end = x(row.totalScore),
      color = row.totalScore < 0 ? "#a34737" : "#126b68";
    svg.push(
      '<rect x="' +
        Math.min(base, end) +
        '" y="' +
        y +
        '" width="' +
        Math.abs(base - end) +
        '" height="31" rx="3" fill="' +
        color +
        '"/>',
      text(
        end + (row.totalScore < 0 ? -7 : 7),
        y + 23,
        signed(displayed(row.totalScore)),
        'text-anchor="' +
          (row.totalScore < 0 ? "end" : "start") +
          '" font-size="20" font-weight="700"',
      ),
    );
    if (showPigs && hasPenalty(row.pigRounds)) {
      const length = (pigWidth * row.pigRounds) / pigScale;
      svg.push(
        '<rect x="' +
          pigLeft +
          '" y="' +
          (y + 7) +
          '" width="' +
          pigWidth +
          '" height="17" rx="2" fill="#e8e5da"/>',
        '<rect x="' +
          pigLeft +
          '" y="' +
          (y + 7) +
          '" width="' +
          length +
          '" height="17" rx="2" fill="#97662a"/>',
        text(
          pigLeft + pigWidth + 10,
          y + 23,
          String(displayed(row.pigRounds)),
          'font-size="20" font-weight="700"',
        ),
      );
    }
  });
  svg.push(
    text(
      39,
      bottom + 36,
      result.footer ?? "Total net points summed across verified rounds",
      'font-size="16" fill="#405d63"',
    ),
    "</g></svg>",
  );
  return svg.join("\n") + "\n";
}
