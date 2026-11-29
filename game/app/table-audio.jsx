import { useEffect, useRef, useState } from "react";
import { gameUrl } from "./url";

const effects = ["draw", "discard", "pung", "kong", "win"];

async function loadAudio(context, name) {
  const response = await fetch(gameUrl("/audio/" + name + ".mp3"));
  if (!response.ok) throw Error("Audio request failed");
  return context.decodeAudioData(await response.arrayBuffer());
}

function play(context, buffer, volume, { loop = false, delay = 0 } = {}) {
  const source = context.createBufferSource();
  const gain = context.createGain();
  source.buffer = buffer;
  source.loop = loop;
  gain.gain.value = volume;
  source.connect(gain).connect(context.destination);
  source.start(context.currentTime + delay);
}

// Consume the public cue sequence once. Treat the first snapshot after a
// connection as a baseline so historical actions stay quiet.
export function TableAudio({ sound, tr }) {
  const [enabled, setEnabled] = useState(false);
  const [failed, setFailed] = useState(false);
  const session = useRef(null);
  const seen = useRef(null);
  useEffect(
    () => () => {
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
    if (!baseline || !session.current?.buffers) return;
    const current = session.current;
    const newCues = sound.cues.filter(
      (cue) =>
        sound.round !== baseline.round || cue.sequence > baseline.sequence,
    );
    if (!newCues.length) return;
    void current.buffers
      .then((buffers) => {
        if (session.current !== current) return;
        newCues.forEach(({ kind }, i) => {
          if (buffers[kind])
            play(current.context, buffers[kind], 0.45, { delay: i * 0.14 });
        });
      })
      .catch(() => {});
  }, [sound]);

  async function toggle() {
    const current = session.current;
    if (current) {
      session.current = null;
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
      current.buffers = Promise.all(
        effects.map(async (kind) => [kind, await loadAudio(context, kind)]),
      ).then(Object.fromEntries);
      const [, music] = await Promise.all([
        current.buffers,
        loadAudio(context, "table-loop"),
      ]);
      if (session.current === current)
        play(context, music, 0.28, { loop: true });
    } catch {
      if (session.current?.context !== context && context) return;
      session.current = null;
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
