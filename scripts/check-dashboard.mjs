import fs from "node:fs";
import vm from "node:vm";

const html = fs.readFileSync(new URL("../src/dashboard.html", import.meta.url), "utf8");
const match = html.match(/<script>([\s\S]*?)<\/script>/i);
if (!match) throw new Error("Dashboard inline script not found");
new vm.Script(match[1], { filename: "dashboard-inline.js" });
for (const marker of [
  "pickWorkspace",
  "/admin/workspace/pick",
  "defaultWorkspace",
  "contextPreview",
]) {
  if (!html.includes(marker)) throw new Error(`Dashboard marker missing: ${marker}`);
}
console.log(`Dashboard inline JavaScript valid (${match[1].length} chars)`);
