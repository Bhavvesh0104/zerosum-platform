import { read } from "./common.js";
export { options, handleSummary } from "./common.js";

export default function () {
  read("/benchmark/leaderboard");
}
