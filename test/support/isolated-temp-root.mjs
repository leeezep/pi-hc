import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Borrowed from pi-subagents: isolate HOME, temp dirs, Pi state, and inherited hc/Pi runtime env
// so tests never touch the developer's real `~/.pi` or attach to a live herdr-core terminal.
const configuredTempRoot = process.env.PI_HC_TEST_TEMP_ROOT?.trim();
const tempRoot = configuredTempRoot
  ? path.resolve(configuredTempRoot)
  : fs.mkdtempSync(path.join(os.tmpdir(), "pihc-"));
fs.mkdirSync(tempRoot, { recursive: true });
if (process.platform === "darwin") fs.closeSync(fs.openSync(path.join(tempRoot, ".metadata_never_index"), "a"));

const keep = new Set(["PI_HC_TEST_TEMP_ROOT"]);
for (const name of Object.keys(process.env)) {
  const inheritedPi = name.startsWith("PI_") && !keep.has(name);
  const inheritedHc = name === "HC_TERMINAL_ID" || name === "HC_TERMINAL_SOCKET" || name.startsWith("HC_");
  if (inheritedPi || inheritedHc) delete process.env[name];
}

process.env.PI_HC_TEST_TEMP_ROOT = tempRoot;
process.env.TMPDIR = tempRoot;
process.env.TMP = tempRoot;
process.env.TEMP = tempRoot;
const isolatedHome = path.join(tempRoot, "home");
const isolatedAgentDir = path.join(tempRoot, "agent");
fs.mkdirSync(isolatedHome, { recursive: true });
fs.mkdirSync(isolatedAgentDir, { recursive: true });
process.env.HOME = isolatedHome;
process.env.USERPROFILE = isolatedHome;
process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;

if (!configuredTempRoot) {
  process.on("exit", () => {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      try {
        fs.writeSync(2, `warning: pi-hc test temp root not removed: ${tempRoot} (${error?.code ?? error})\n`);
      } catch {}
    }
  });
}
