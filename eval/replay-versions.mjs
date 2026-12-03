// The fleet runner adds process lifecycle and action receipts. Archived rounds
// use the same rules, deal scheduling, and replay format. Keep the recorded
// runner identity when reading the team's published demo.
export const fleetRunnerDigest =
  "d7c40128139f8b5107e59f8c43aa6b36e3c63c62c2500421b30d195e54301599";
const publishedRunner =
  "a64e1a91e117dfc9d40daa0cb285fbacc7c9a79d04926b2bc9e22469360eb4c1";

export function versionsForReport(installed, recorded, reportOnly) {
  if (
    reportOnly &&
    installed.runner === fleetRunnerDigest &&
    recorded?.runner === publishedRunner
  ) {
    return { ...installed, runner: publishedRunner };
  }
  return installed;
}
