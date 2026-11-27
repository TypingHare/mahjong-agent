// Keep the build and the listener on the same URL prefix.
export function readBasePath(value = "") {
  if (value !== "" && !/^(\/[A-Za-z0-9_-]+)+$/.test(value))
    throw new Error("BASE_PATH must be empty or a path like /mahjong");
  return value;
}
