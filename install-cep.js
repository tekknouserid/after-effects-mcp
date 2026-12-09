// Installs the MCP Bridge HTML (CEP) panel for After Effects.
//
// - Copies ./cep plus the built bridge script (build/scripts/mcp-bridge-auto.jsx)
//   into the per-user CEP extensions folder (no admin rights needed):
//     Windows: %APPDATA%\Adobe\CEP\extensions\com.tekkno.aemcpbridge
//     macOS:   ~/Library/Application Support/Adobe/CEP/extensions/com.tekkno.aemcpbridge
// - Sets PlayerDebugMode=1 for CSXS 9-14, which lets After Effects load an
//   unsigned (self-built) extension. This is the standard switch for that and is
//   per-user.
//
// Run directly (`npm run install-cep`) or via `npm run install-bridge`.
import { execSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_ID = "com.tekkno.aemcpbridge";
const CSXS_VERSIONS = [9, 10, 11, 12, 13, 14];

export function cepExtensionsDir(platform = process.platform, env = process.env, home = os.homedir()) {
  if (platform === "win32") {
    const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
    return path.join(appData, "Adobe", "CEP", "extensions");
  }
  return path.join(home, "Library", "Application Support", "Adobe", "CEP", "extensions");
}

function enableUnsignedExtensions() {
  for (const v of CSXS_VERSIONS) {
    try {
      if (process.platform === "win32") {
        execSync(`reg add "HKCU\\Software\\Adobe\\CSXS.${v}" /v PlayerDebugMode /t REG_SZ /d 1 /f`, {
          stdio: "ignore",
        });
      } else if (process.platform === "darwin") {
        execSync(`defaults write com.adobe.CSXS.${v} PlayerDebugMode 1`, { stdio: "ignore" });
      }
    } catch {
      /* best effort per version */
    }
  }
}

export function installCep() {
  const srcDir = path.join(__dirname, "cep");
  const bridgeJsx = path.join(__dirname, "build", "scripts", "mcp-bridge-auto.jsx");
  if (!fs.existsSync(srcDir)) throw new Error(`CEP panel source not found at ${srcDir}`);
  if (!fs.existsSync(bridgeJsx))
    throw new Error(`${bridgeJsx} not found - run "npm run build" first.`);

  const dest = path.join(cepExtensionsDir(), EXT_ID);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(srcDir, dest, { recursive: true });
  fs.copyFileSync(bridgeJsx, path.join(dest, "mcp-bridge-auto.jsx"));
  enableUnsignedExtensions();

  console.log(`\nMCP Bridge HTML panel installed to:\n- ${dest}`);
  console.log("Open it in After Effects from: Window > Extensions > MCP Bridge");
  console.log(
    "It replaces the old Window > mcp-bridge-auto.jsx panel (which switches itself off when it sees the new one). Close the old one.",
  );
  return dest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    installCep();
  } catch (e) {
    console.error(`Error installing the HTML panel: ${e.message}`);
    process.exit(1);
  }
}
