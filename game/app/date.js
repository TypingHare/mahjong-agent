const calendar = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
});
const clock = new Intl.DateTimeFormat("en-US", {
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

// Use the viewer's time zone and a consistent, minute-precision display.
export function formatDate(timestamp) {
  const time = clock
    .formatToParts(timestamp)
    .map(({ type, value }) => {
      if (type === "dayPeriod") return value === "AM" ? "a.m." : "p.m.";
      return type === "literal" && value.trim() === "" ? " " : value;
    })
    .join("");
  return calendar.format(timestamp) + " | " + time;
}
