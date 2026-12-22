import fs from "node:fs";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";
const [input, output] = process.argv.slice(2);
if (!input || !output || !output.endsWith(".html"))
  throw Error("Expected report.json and destination.html");
const data = JSON.parse(fs.readFileSync(input, "utf8"));
if (
  data.post_id !== "1ypsr7v" ||
  !data.comments.every((c) => c.post_id === data.post_id) ||
  !data.metrics?.top_main_model ||
  !data.metrics?.replies_main_review ||
  data.audit.returned !== data.audit.requests
)
  throw Error("Expected one fully processed live thread");
const files = buildSync({
  stdin: {
    contents:
      'import {createRoot} from "react-dom/client"; import {RedditLiveReport} from "./src/components/admin/RedditLiveReport";createRoot(document.querySelector("main")).render(<RedditLiveReport data={JSON.parse(document.getElementById("payload").textContent)}/>)',
    resolveDir: fileURLToPath(new URL("../", import.meta.url)),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  outfile: "report.js",
  jsx: "automatic",
  minify: true,
  define: { "process.env.NODE_ENV": '"production"' },
}).outputFiles;
const code = (ext) => files.find((f) => f.path.endsWith(ext)).text;
const html =
  '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src https://media.thereality.report/images/people/bravotv/; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'"><title>Potomac · S11 E11 · Live discussion</title><style>body{margin:0;background:#ffffff}' +
  code(".css") +
  '</style><main></main><script type="application/json" id="payload">' +
  JSON.stringify(data).replaceAll("<", "\\u003c") +
  "</script><script>" +
  code(".js").replace(/<\/script/gi, "<\\/script") +
  "</script></html>";
fs.writeFileSync(output, html, { mode: 0o600, flag: "wx" });
