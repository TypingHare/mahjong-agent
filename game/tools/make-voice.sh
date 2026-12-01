#!/bin/bash
# Make the spoken calls of the game: one short clip for each of the 27 tiles
# ("一万" … "九筒"), one for each call (碰, 杠, 胡, 自摸), and one for each of
# the six quick lines of the chat panel.
#
# The clips are spoken by a voice of macOS, so this script runs on a Mac only.
# It needs nothing installed: `say` speaks and `afconvert` packs the result.
#
#   VOICE="Panpan (Premium)" tools/make-voice.sh  # the Sichuan voice: the
#                                                 # one the game ships with
#   tools/make-voice.sh                           # standard Mandarin
#   OUT=/tmp/try tools/make-voice.sh                # into another folder
#
# More voices, among them Chinese dialect voices, can be added in System
# Settings → Accessibility → Spoken Content → System Voice → Manage Voices.
# `say -v '?'` lists the voices that are installed.
#
# To use recordings of a real person instead, put files with the same names
# into public/audio/voice/ and do not run this script again.
set -euo pipefail

VOICE="${VOICE:-Tingting}"
# Words per minute. A call at the table is short and quick.
RATE="${RATE:-190}"
cd "$(dirname "$0")/.."
# Where the clips go. Another folder is useful to compare voices first.
OUT="${OUT:-public/audio/voice}"
case "$OUT" in /*) ;; *) OUT="$PWD/$OUT" ;; esac
mkdir -p "$OUT"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# speak <file name> <words>
speak() {
  say -v "$VOICE" -r "$RATE" -o "$TMP/$1.aiff" "$2"
  afconvert -f m4af -d aac -b 48000 "$TMP/$1.aiff" "$OUT/$1.m4a"
}

NUMBERS=(一 二 三 四 五 六 七 八 九)
SUITS=(万 条 筒)
# Tiles are numbered 0–26 as in the game: suit × 9 + rank.
for suit in 0 1 2; do
  for rank in 0 1 2 3 4 5 6 7 8; do
    speak "tile-$((suit * 9 + rank))" "${NUMBERS[$rank]}${SUITS[$suit]}"
  done
done
speak pung "碰"
speak kong "杠"
speak win "胡了"
speak self "自摸"
# The quick lines of the chat panel, in the order of QUICK_LINES in
# app/table-social.jsx: the file of line number i is line-i.
QUICK=("搞快点嘛！" "莫慌，慢慢来。" "打得好！" "手气不错哦！" "哎呀，点炮了。" "再来一局！")
for i in "${!QUICK[@]}"; do
  speak "line-$i" "${QUICK[$i]}"
done
echo "Made $(ls "$OUT" | wc -l | tr -d ' ') clips in $OUT with the voice $VOICE."
