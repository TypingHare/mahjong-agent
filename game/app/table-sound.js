// Everything the page plays: sound effects made in code with the Web Audio
// API, spoken calls from short clips, and the volume of each kind of sound.
//
// The effects are stand-ins: they need no audio files and no licence, and they
// give each event its own sound until recorded effects are chosen. To use a
// recording instead, replace the entry in `SOUNDS` with a function that plays
// its decoded buffer.
import { gameUrl } from "./url";

/** The page's audio context while sound is switched on, else null. */
let context = null;
/** One volume knob (a gain node) for each channel while sound is on. */
let outputs = null;
/** The decoded spoken clips by name, for example "tile-9" or "pung". */
let voices = {};

/** The kinds of sound a player can set the volume of. */
export const CHANNELS = ["music", "effects", "voice"];
/** How loud each channel is when its slider is at the top. */
const FULL = { music: 0.45, effects: 1, voice: 1.6 };
/** Slider positions (0–1) of a player who has not chosen any. */
const DEFAULTS = { music: 0.6, effects: 0.8, voice: 0.8 };
/** Where the browser remembers the slider positions. */
const STORAGE_KEY = "volumes";
/** How many quick lines the chat panel has (QUICK_LINES in table-social.jsx). */
const QUICK_LINE_COUNT = 6;
/**
 * The spoken clips: the 27 tiles, the calls, then the quick lines of the chat
 * panel. See tools/make-voice.sh.
 */
const VOICE_NAMES = [
  ...Array.from({ length: 27 }, (_, tile) => "tile-" + tile),
  "pung",
  "kong",
  "win",
  "self",
  ...Array.from({ length: QUICK_LINE_COUNT }, (_, line) => "line-" + line),
];

/** The slider position (0–1) of every channel, as the player left them. */
export function getVolumes() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(STORAGE_KEY)) ?? {};
  } catch {
    // No storage (a private window) or a broken value: use the defaults.
  }
  const volumes = {};
  for (const channel of CHANNELS) {
    const value = Number(saved[channel]);
    volumes[channel] =
      saved[channel] != null && value >= 0 && value <= 1
        ? value
        : DEFAULTS[channel];
  }
  return volumes;
}

/** Move one channel's slider to `value` (0–1), now and for later visits. */
export function setVolume(channel, value) {
  const volumes = { ...getVolumes(), [channel]: value };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(volumes));
  } catch {
    // The volume still changes for this visit.
  }
  if (outputs) outputs[channel].gain.value = value * FULL[channel];
}

/** Called by the sound switch (`TableAudio`) when sound goes on or off. */
export function setSoundContext(next) {
  context = next;
  outputs = null;
  voices = {};
  if (!next) return;
  const volumes = getVolumes();
  outputs = {};
  for (const channel of CHANNELS) {
    outputs[channel] = next.createGain();
    outputs[channel].gain.value = volumes[channel] * FULL[channel];
    outputs[channel].connect(next.destination);
  }
}

/** Where a sound of this channel must be connected, or null while sound is off. */
export function soundOutput(channel) {
  return outputs?.[channel] ?? null;
}

/**
 * Fetch and decode the spoken clips. A clip that is missing or broken is
 * skipped: the game then stays silent for that call.
 */
export async function loadVoices() {
  const target = context;
  if (!target) return;
  const loaded = {};
  await Promise.all(
    VOICE_NAMES.map(async (name) => {
      try {
        const response = await fetch(gameUrl("/audio/voice/" + name + ".m4a"));
        if (!response.ok) return;
        loaded[name] = await target.decodeAudioData(
          await response.arrayBuffer(),
        );
      } catch {
        // Skip this clip.
      }
    }),
  );
  // Sound may have been switched off, or off and on, while the clips loaded.
  if (context === target) voices = loaded;
}

/** Say a clip by name, if sound is on and the clip is loaded. */
export function playVoice(name, delay = 0) {
  if (!context || !voices[name]) return;
  const source = context.createBufferSource();
  source.buffer = voices[name];
  source.connect(outputs.voice);
  source.start(context.currentTime + delay);
}

const between = (low, high) => low + Math.random() * (high - low);

/**
 * Play one burst of filtered noise: the body of a tile clack, of rain, of wind.
 * `frequency` is a number, or a list of [seconds, frequency] steps to sweep.
 */
function hiss(at, seconds, type, frequency, q, volume, attack = 0.005) {
  const length = Math.ceil(context.sampleRate * seconds);
  const buffer = context.createBuffer(1, length, context.sampleRate);
  const samples = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) samples[i] = Math.random() * 2 - 1;
  const source = context.createBufferSource();
  const filter = context.createBiquadFilter();
  const gain = context.createGain();
  const start = context.currentTime + at;
  source.buffer = buffer;
  filter.type = type;
  filter.Q.value = q;
  if (Array.isArray(frequency)) {
    filter.frequency.setValueAtTime(frequency[0][1], start);
    for (const [time, value] of frequency.slice(1))
      filter.frequency.linearRampToValueAtTime(value, start + time);
  } else filter.frequency.value = frequency;
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.linearRampToValueAtTime(volume, start + attack);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + seconds);
  source.connect(filter).connect(gain).connect(outputs.effects);
  source.start(start);
  source.stop(start + seconds);
}

/** Play one fading tone that slides from one pitch to another. */
function tone(at, seconds, type, from, to, volume) {
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  const start = context.currentTime + at;
  oscillator.type = type;
  oscillator.frequency.setValueAtTime(from, start);
  oscillator.frequency.exponentialRampToValueAtTime(to, start + seconds);
  gain.gain.setValueAtTime(volume, start);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + seconds);
  oscillator.connect(gain).connect(outputs.effects);
  oscillator.start(start);
  oscillator.stop(start + seconds);
}

/** A tile put down on the table. */
function clack(at, volume = 0.5) {
  hiss(at, 0.05, "bandpass", 2400, 1.2, volume, 0.001);
  tone(at, 0.07, "sine", 950, 420, volume * 0.7);
}

// One function for each sound. `at` is the delay in seconds.
const SOUNDS = {
  draw: (at) => hiss(at, 0.04, "bandpass", 1700, 1.5, 0.18, 0.001),
  discard: (at) => clack(at),
  pung: (at) => [0, 0.11].forEach((gap) => clack(at + gap)),
  kong: (at) => [0, 0.09, 0.18].forEach((gap) => clack(at + gap)),
  // A low gong, then a rising run on the five-note Chinese scale.
  win(at) {
    tone(at, 1.8, "sine", 196, 180, 0.5);
    tone(at, 1.2, "triangle", 392, 380, 0.18);
    [523, 587, 659, 784, 880, 1047].forEach((pitch, i) =>
      tone(at + 0.15 + i * 0.09, 0.5, "triangle", pitch, pitch, 0.16),
    );
  },
  rain(at) {
    hiss(at, 2.2, "bandpass", 4200, 0.6, 0.22, 0.4);
    for (let i = 0; i < 14; i++)
      tone(
        at + between(0.1, 1.9),
        0.06,
        "sine",
        between(1500, 2600),
        700,
        0.05,
      );
  },
  wind(at) {
    const sweep = [
      [0, 300],
      [0.7, 1300],
      [1.4, 500],
      [2, 900],
    ];
    hiss(at, 2.0, "bandpass", sweep, 2.2, 0.5, 0.5);
  },
  firecrackers(at) {
    for (let i = 0; i < 12; i++)
      hiss(at + between(0.05, 0.9), 0.07, "highpass", 1600, 0.7, 0.4, 0.001);
  },
  // Table talk: a bubble, something thrown, and the three ways it can land.
  pop: (at) => tone(at, 0.09, "sine", 520, 880, 0.2),
  whoosh(at) {
    const sweep = [
      [0, 500],
      [0.3, 2600],
    ];
    hiss(at, 0.35, "bandpass", sweep, 1.5, 0.25, 0.08);
  },
  splat(at) {
    hiss(at, 0.22, "lowpass", 900, 0.8, 0.7, 0.002);
    tone(at, 0.18, "sine", 190, 70, 0.5);
  },
  pour(at) {
    const sweep = [
      [0, 700],
      [0.6, 1900],
    ];
    hiss(at, 0.7, "bandpass", sweep, 6, 0.5, 0.05);
    for (let i = 0; i < 6; i++)
      tone(at + i * 0.09, 0.07, "sine", between(700, 1300), 500, 0.07);
  },
  chime(at) {
    [784, 1047, 1319].forEach((pitch, i) =>
      tone(at + i * 0.11, 0.6, "sine", pitch, pitch, 0.14),
    );
  },
  coins(at) {
    for (let i = 0; i < 7; i++)
      tone(at + i * 0.06, 0.09, "sine", between(1900, 2700), 1500, 0.09);
  },
};

/** Play a sound by name, if sound is switched on. Unknown names are ignored. */
export function playSound(kind, delay = 0) {
  if (context && SOUNDS[kind]) SOUNDS[kind](delay);
}
