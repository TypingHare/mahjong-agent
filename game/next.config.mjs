import { readBasePath } from "./lib/base-path.mjs";

const basePath = readBasePath(process.env.BASE_PATH);
export default {
  output: "export",
  devIndicators: false,
  basePath,
  env: { NEXT_PUBLIC_GAME_BASE_PATH: basePath },
};
