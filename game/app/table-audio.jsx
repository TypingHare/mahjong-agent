import { useEffect, useRef, useState } from "react";
import { gameUrl } from "./url";
import {
  loadVoices,
  playSound,
  playVoice,
  setSoundContext,
  soundOutput,
} from "./table-sound";

async function loadAudio(context, file) {
  const response = await fetch(gameUrl("/audio/" + file));
  if (!response.ok) throw Error("Audio request failed");
  return context.decodeAudioData(await response.arrayBuffer());
}

/** Start the background music. Its volume is the "music" slider's. */
function playMusic(context, buffer) {
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.loop = true;
  source.connect(soundOutput("music"));
  source.start();
}

// Consume the public cue sequence once. Treat the first snapshot after a
// connection as a baseline so historical actions stay quiet. The effects
// themselves are made in code (`table-sound.js`); the music and the spoken
// calls are files.
//
// `game` is the live game, or null. Each tile that lands on a discard pile is
// called out by name ("三条"), found by comparing the piles of two snapshots.
export function TableAudio({ sound, game, tr }) {
  const [enabled, setEnabled] = useState(false);
  const [failed, setFailed] = useState(false);
  const session = useRef(null);
  const seen = useRef(null);
  const piles = useRef(null);
  useEffect(() => {
    const before = piles.current;
    const round = game?.key.split("/")[0];
    piles.current = game && {
      round,
      sizes: game.players.map((player) => player.river.length),
    };
    // The first snapshot of a round, or after a reload, is only a baseline.
    if (!game || before?.round !== round) return;
    game.players.forEach((player, i) => {
      if (player.river.length > before.sizes[i])
        playVoice("tile-" + player.river.at(-1), 0.1);
    });
  }, [game?.key]);
  useEffect(
    () => () => {
      setSoundContext(null);
      void session.current?.context.close();
      session.current = null;
    },
    [],
  );
  useEffect(() => {
    if (!sound) return;
    const baseline = seen.current;
    seen.current = {
      round: sound.round,
      sequence: sound.cues.at(-1)?.sequence ?? 0,
    };
    if (!baseline || !session.current) return;
    sound.cues
      .filter(
        (cue) =>
          sound.round !== baseline.round || cue.sequence > baseline.sequence,
      )
      .forEach(({ kind }, i) => playSound(kind, i * 0.14));
  }, [sound]);

  async function toggle() {
    const current = session.current;
    if (current) {
      session.current = null;
      setSoundContext(null);
      setEnabled(false);
      await current.context.close();
      return;
    }
    setFailed(false);
    let context;
    try {
      context = new AudioContext();
      const current = { context };
      session.current = current;
      setEnabled(true);
      await context.resume();
      if (session.current !== current) return;
      setSoundContext(context);
      void loadVoices();
      // "Folk Chinese" by PeriTune, CC BY 3.0: see public/audio/CREDITS.md.
      const music = await loadAudio(context, "table-loop.m4a");
      if (session.current === current) playMusic(context, music);
    } catch {
      if (session.current?.context !== context && context) return;
      session.current = null;
      setSoundContext(null);
      setEnabled(false);
      setFailed(true);
      if (context) void context.close();
    }
  }

  return (
    <div className="table-audio">
      <button type="button" aria-pressed={enabled} onClick={toggle}>
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          width="22"
          height="22"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M3 9h4l5-4v14l-5-4H3z" />
          {enabled ? (
            <path d="M15 9a4 4 0 0 1 0 6m3-9a8 8 0 0 1 0 12" />
          ) : (
            <path d="m16 10 4 4m0-4-4 4" />
          )}
        </svg>
        {tr("Sound", "声音")}
      </button>
      {failed && (
        <span role="status">{tr("Sound unavailable", "声音不可用")}</span>
      )}
    </div>
  );
}
