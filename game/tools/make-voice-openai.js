// Make the spoken calls of the game with OpenAI's speech model, which can be
// told how to say a line: excited for a pung, triumphant for a self-drawn win.
// The voice is made by AI; the README says so, as OpenAI's rules ask.
//
//   OPENAI_API_KEY=... bun tools/make-voice-openai.js
//   VOICE=ash bun --env-file=../../somewhere/.env tools/make-voice-openai.js
//   bun tools/make-voice-openai.js --only pung,win,tile-9 --out /tmp/try
//
// It makes the same 37 files as `tools/make-voice.sh` (27 tiles, 4 calls and
// the 6 quick lines of the chat panel), so either script can fill
// public/audio/voice/. One full run costs about one US cent. The key is read from the environment and never printed.
//
// Each clip is asked for as a WAV, trimmed to the spoken part, brought to the
// same loudness, and packed with `afconvert`, which comes with macOS.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MODEL = process.env.VOICE_MODEL ?? "gpt-4o-mini-tts";
const VOICE = process.env.VOICE ?? "coral";
/** How many clips are asked for at the same time. */
const TOGETHER = 4;
/** How often one clip is tried again after a failure. */
const TRIES = 3;
/** A clip outside this range (seconds) is odd: cut short, or with extra words. */
const SHORTEST = 0.3;
const LONGEST = 1.4;
/** A quick line of the chat panel is a whole sentence, so it may be longer. */
const LONGEST_LINE = 3;

const args = process.argv.slice(2);
const option = (name) =>
  args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const OUT = option("--out") ?? "public/audio/voice";
const ONLY = option("--only")?.split(",");

// How each kind of line is said. The model reads these as stage directions.
const PLAYER =
  "你是四川茶馆里打麻将的人，说话带成都口音，声音响亮，有精神。" +
  "只说给你的这几个字，不要加别的字，不要解释。";
const STYLES = {
  tile: PLAYER + "这是出牌时随口报出牌名：干脆、轻快、带一点笑意，语速快。",
  pung: PLAYER + "这是抢着喊出来的：兴奋、短促、有力，像怕别人抢先。",
  kong: PLAYER + "这是得意地喊出来的：很高兴，尾音上扬，像捡到大便宜。",
  win: PLAYER + "这是胡牌了：非常高兴，大声喊出来，带着笑。",
  self: PLAYER + "这是自摸了大牌：狂喜，得意洋洋，拖一点长音。",
  line: PLAYER + "这是牌桌上随口说的一句话：自然、带笑、像和熟人聊天。",
};
// The quick lines of the chat panel, in the order of QUICK_LINES in
// app/table-social.jsx: the file of line number i is line-i.
const QUICK = [
  "搞快点嘛！",
  "莫慌，慢慢来。",
  "打得好！",
  "手气不错哦！",
  "哎呀，点炮了。",
  "再来一局！",
];

const NUMBERS = ["一", "二", "三", "四", "五", "六", "七", "八", "九"];
const SUITS = ["万", "条", "筒"];
/** Every clip: its file name, the words, and the way to say them. */
const LINES = [
  // Tiles are numbered 0–26 as in the game: suit × 9 + rank.
  ...Array.from({ length: 27 }, (_, tile) => ({
    name: "tile-" + tile,
    text: NUMBERS[tile % 9] + SUITS[Math.floor(tile / 9)] + "！",
    style: STYLES.tile,
  })),
  { name: "pung", text: "碰！", style: STYLES.pung },
  { name: "kong", text: "杠！", style: STYLES.kong },
  { name: "win", text: "胡了！", style: STYLES.win },
  { name: "self", text: "自摸！", style: STYLES.self },
  ...QUICK.map((text, i) => ({
    name: "line-" + i,
    text,
    style: STYLES.line,
    longest: LONGEST_LINE,
  })),
].filter((line) => !ONLY || ONLY.includes(line.name));

const key = process.env.OPENAI_API_KEY;
if (!key) {
  console.error("Set OPENAI_API_KEY (or pass a file with --env-file).");
  process.exit(1);
}
/** Never let a key reach the terminal, whatever an error message quotes. */
const safe = (text) => String(text).replace(/sk-[\w-]{6,}/g, "sk-…");

/** Ask for one clip. Returns the WAV file as bytes. */
async function speak(line) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch("https://api.openai.com/v1/audio/speech", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + key,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: MODEL,
          voice: VOICE,
          input: line.text,
          instructions: line.style,
          response_format: "wav",
        }),
      });
      if (!response.ok)
        throw Error(response.status + " " + (await response.text()));
      return new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      if (attempt >= TRIES) throw error;
      await new Promise((done) => setTimeout(done, 1500 * attempt));
    }
  }
}

/**
 * Cut the silence before and after the spoken part of a WAV (16-bit, one
 * channel), fade the end, and bring the loudest sample to the same level in
 * every clip. Returns a new WAV file.
 */
function tidy(wav) {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const text = new TextDecoder("latin1").decode(wav.subarray(0, 4096));
  const format = text.indexOf("fmt ") + 8;
  const channels = view.getUint16(format + 2, true);
  const rate = view.getUint32(format + 4, true);
  const start = text.indexOf("data") + 8;
  // A streamed WAV does not know its own length: read to the end of the file.
  const count = Math.floor((wav.byteLength - start) / 2 / channels);
  const samples = new Float32Array(count);
  let peak = 0;
  for (let i = 0; i < count; i++) {
    samples[i] = view.getInt16(start + i * 2 * channels, true) / 32768;
    peak = Math.max(peak, Math.abs(samples[i]));
  }
  if (!peak) throw Error("the clip is silent");
  const loud = (i) => Math.abs(samples[i]) > peak * 0.04;
  let first = 0;
  let last = count - 1;
  while (first < last && !loud(first)) first++;
  while (last > first && !loud(last)) last--;
  // Keep a breath before the voice and let its end ring out.
  first = Math.max(0, first - Math.round(rate * 0.01));
  last = Math.min(count - 1, last + Math.round(rate * 0.12));
  const length = last - first + 1;
  const fade = Math.round(rate * 0.05);
  const out = Buffer.alloc(44 + length * 2);
  out.write("RIFF", 0);
  out.writeUInt32LE(36 + length * 2, 4);
  out.write("WAVEfmt ", 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36);
  out.writeUInt32LE(length * 2, 40);
  for (let i = 0; i < length; i++) {
    const end = Math.min(1, (length - i) / fade);
    const value = (samples[first + i] / peak) * 0.9 * end;
    out.writeInt16LE(Math.round(value * 32767), 44 + i * 2);
  }
  return { file: out, seconds: length / rate };
}

mkdirSync(OUT, { recursive: true });
const folder = mkdtempSync(join(tmpdir(), "table-voice-"));
let made = 0;
let failed = 0;
let seconds = 0;
const waiting = [...LINES];
async function worker() {
  for (let line; (line = waiting.shift());) {
    try {
      // The model sometimes swallows a short word or adds one. Such a clip
      // is asked for again; the last try is kept whatever its length.
      let clip;
      for (let attempt = 1; attempt <= TRIES; attempt++) {
        clip = tidy(await speak(line));
        const longest = line.longest ?? LONGEST;
        if (clip.seconds >= SHORTEST && clip.seconds <= longest) break;
      }
      const wav = join(folder, line.name + ".wav");
      writeFileSync(wav, clip.file);
      const packed = spawnSync("afconvert", [
        ...["-f", "m4af", "-d", "aac", "-b", "64000"],
        wav,
        join(OUT, line.name + ".m4a"),
      ]);
      if (packed.status !== 0) throw Error("afconvert failed");
      made++;
      seconds += clip.seconds;
    } catch (error) {
      failed++;
      console.error(line.name + ": " + safe(error.message).slice(0, 300));
    }
  }
}
await Promise.all(Array.from({ length: TOGETHER }, worker));
rmSync(folder, { recursive: true });
console.log(
  `Voice ${VOICE} (${MODEL}): made ${made} clips in ${OUT}, ` +
    `${seconds.toFixed(1)} seconds of speech, ${failed} failed.`,
);
process.exit(failed ? 1 : 0);
