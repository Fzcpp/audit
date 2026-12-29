// 由 typora/tools/build-game.mjs 生成（打包版），不要手改。
import { startTypora } from "./typora-runtime.js";
await startTypora({
  compatBase: "D:/Projects2027/lowpoly-game/typora-wt-wx/compat/src",
  compatBundle: "./typora-compat.js",
  wasmUrl: "D:/Projects2027/lowpoly-game/typora-wt-wx/layout-kernel/dist/layout_kernel.wasm",
  compiledUrl: "./compiled.json",
  scriptUrl: "./game.iife.js",
});
