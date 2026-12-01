const el = (name) => document.getElementById(name);
const suits = ["Characters", "Bamboo", "Circles"];
const tileName = (tile) => (tile % 9) + 1 + " " + suits[Math.floor(tile / 9)];
const labels = { pung: "Pung", kong: "Kong", win: "Hu · Win", pass: "Pass" };
let state = { revision: -1 },
  selected = [],
  sending = false;

function node(tag, content, className = "") {
  const element = document.createElement(tag);
  element.textContent = content;
  element.className = className;
  return element;
}
function tile(face, action) {
  const element = node(action ? "button" : "span", "", "tile");
  const img = document.createElement("img");
  img.alt = tileName(face);
  img.src = "tiles/" + face + ".svg";
  element.title = img.alt;
  element.append(img);
  if (action) element.onclick = action;
  return element;
}
async function submit(move) {
  if (sending || !state.choose) return;
  sending = true;
  const revision = state.revision;
  try {
    const res = await fetch("move", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ revision, move }),
    });
    if (!res.ok && state.revision === revision)
      el("notice").textContent = await res.text();
  } catch {
    el("notice").textContent = "Connection interrupted. Check the seat URL.";
  } finally {
    sending = false;
  }
}
function button(label, move, container) {
  const b = node("button", label);
  b.dataset.action = move.action;
  b.onclick = () => submit(move);
  container.append(b);
  return b;
}
function renderHand() {
  const { view, seat, choose } = state;
  const p = view.players[seat],
    opts = choose ? view.options : [];
  const rack = el("hand"),
    menu = el("actions");
  rack.replaceChildren();
  menu.replaceChildren();
  p.hand.forEach((face, index) => {
    const exchange = opts.includes("exchange");
    const discard =
      opts.includes("discard") && view.legalDiscards.includes(face);
    const t = tile(
      face,
      exchange
        ? () => {
            selected = selected.includes(index)
              ? selected.filter((i) => i !== index)
              : [...selected, index];
            renderHand();
          }
        : discard
          ? () => submit({ action: "discard", tile: face })
          : undefined,
    );
    if (exchange) {
      t.dataset.suit = String(Math.floor(face / 9));
      t.setAttribute("aria-pressed", String(selected.includes(index)));
      t.disabled =
        !selected.includes(index) &&
        selected.length > 0 &&
        (selected.length === 3 ||
          Math.floor(p.hand[selected[0]] / 9) !== Math.floor(face / 9));
    }
    if (discard) t.dataset.action = "discard";
    rack.append(t);
  });
  for (const action of opts) {
    if (action === "exchange") {
      const tiles = selected.map((i) => p.hand[i]);
      button("Exchange three", { action, tiles }, menu).disabled =
        tiles.length !== 3;
    } else if (action === "missing") {
      suits.forEach((s, missing) =>
        button("Declare " + s, { action, missing }, menu),
      );
    } else if (action === "kong" && view.phase !== "claim") {
      for (const face of new Set(p.hand)) {
        if (
          Math.floor(face / 9) !== p.missing &&
          (p.hand.filter((t) => t === face).length === 4 ||
            p.melds.some((m) => m.size === 3 && m.tile === face))
        )
          button("Kong " + tileName(face), { action, tile: face }, menu);
      }
    } else if (action !== "discard")
      button(labels[action] || action, { action }, menu);
  }
}
function render() {
  const { view, seat, choose } = state;
  if (!view) return;
  const table = el("table");
  table.replaceChildren();
  el("status").textContent =
    (state.simulatedInput ? "Simulated browser pilot · " : "") +
    "Seat " +
    (seat + 1) +
    " · " +
    view.phase +
    " · " +
    view.remaining +
    " tiles remain" +
    (view.claim != null ? " · Offered " + tileName(view.claim) : "");
  el("notice").textContent = state.error || "";
  view.players.forEach((p, i) => {
    const card = node("article", "", i === view.turn ? "active" : "");
    card.append(
      node(
        "h3",
        "Seat " +
          (i + 1) +
          (i === seat ? " · You" : "") +
          (i === view.dealer ? " · 庄家 Dealer" : "") +
          " · " +
          p.score +
          " pts",
      ),
    );
    card.append(
      node(
        "p",
        (p.win ? "Hu" : p.count + " concealed") +
          (p.missing == null ? "" : " · Missing " + suits[p.missing]),
      ),
    );
    if (p.melds.length)
      card.append(
        node(
          "p",
          p.melds
            .map((m) =>
              m.tile == null
                ? "Concealed kong"
                : (m.size === 4 ? "Kong " : "Pung ") + tileName(m.tile),
            )
            .join(" / "),
        ),
      );
    if (p.win?.hand)
      card.append(
        node("p", "Winning hand · " + p.win.hand.map(tileName).join(", ")),
      );
    const river = node("div", "", "row river");
    river.setAttribute("aria-label", "Discards");
    for (const t of p.river) river.append(tile(t));
    card.append(river);
    table.append(card);
  });
  let hint = "Waiting for other seats.";
  if (choose)
    hint =
      view.phase === "exchange"
        ? "Select three tiles of the same suit."
        : view.phase === "discard"
          ? "Choose a tile to discard or an available action."
          : "Choose your move.";
  const details = [hint];
  if (view.drawn != null) details.push("Drawn " + tileName(view.drawn));
  if (view.received?.length)
    details.push("Received " + view.received.map(tileName).join(", "));
  if (view.sent?.length)
    details.push("Sent " + view.sent.map(tileName).join(", "));
  el("details").textContent = details.join(" · ");
  renderHand();
  document.body.dataset.revision = String(state.revision);
  document.body.dataset.decision = choose ? view.key : "";
}
function showWithdrawal() {
  state = { ...state, withdrawn: true, choose: false };
  el("withdraw").disabled = true;
  el("status").textContent = "Session ended. Your completed rounds are saved.";
  el("clock").textContent = "";
  el("details").textContent = "";
  el("actions").replaceChildren();
  el("hand").replaceChildren();
  el("notice").textContent = "";
}
el("withdraw").onclick = async () => {
  if (
    !window.confirm(
      "End this benchmark session? Remaining rounds will be recorded as withdrawn.",
    )
  )
    return;
  try {
    const res = await fetch("withdraw", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    if (!res.ok) throw Error();
    showWithdrawal();
  } catch {
    el("notice").textContent =
      "Could not end the session. Check the connection and retry.";
  }
};
async function poll() {
  try {
    const res = await fetch("state", { cache: "no-store" });
    if (!res.ok) throw Error();
    const next = await res.json();
    if (state.withdrawn || next.withdrawn) {
      showWithdrawal();
      return;
    }
    if (next.revision !== state.revision) {
      state = next;
      selected = [];
      render();
    }
    el("clock").textContent = state.choose
      ? Math.max(0, Math.ceil((state.deadlineAt - Date.now()) / 1000)) + " s"
      : "";
  } catch {
    if (!state.withdrawn) el("notice").textContent = "Seat disconnected.";
  }
  if (!state.withdrawn) setTimeout(poll, 150);
}
poll();
