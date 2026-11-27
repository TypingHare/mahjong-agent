export function gameUrl(path) {
  return (process.env.NEXT_PUBLIC_GAME_BASE_PATH ?? "") + path;
}
