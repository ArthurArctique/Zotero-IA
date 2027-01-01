#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureRuntimeDirs, loadOrCreateToken } from "../daemon/config.mjs";
import { buildXpi } from "./build-xpi.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const daemonScriptPath = path.join(repoRoot, "daemon", "server.mjs");

const args = new Set(process.argv.slice(2));
const devMode = args.has("--dev");
const installLaunchAgent = args.has("--launchagent");
const skipCopy = args.has("--no-copy");

function findZoteroProfiles() {
  const home = os.homedir();
  const candidates = [];
  if (process.platform === "darwin") {
    candidates.push(path.join(home, "Library", "Application Support", "Zotero", "Profiles"));
  } else if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    candidates.push(path.join(appData, "Zotero", "Zotero", "Profiles"));
  } else {
    candidates.push(path.join(home, ".zotero", "zotero"));
  }

  const profiles = [];
  for (const base of candidates) {
    if (!fs.existsSync(base)) continue;
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        profiles.push(path.join(base, entry.name));
      }
    }
  }
  return profiles;
}

function writeDaemonLaunchInfo(dirs) {
  const launchPath = path.join(dirs.homeDir, "daemon-launch.json");
  const info = {
    nodePath: process.execPath,
    daemonScriptPath,
    repoRoot,
    updatedAt: new Date().toISOString()
  };
  fs.writeFileSync(launchPath, JSON.stringify(info, null, 2) + "\n", { mode: 0o600 });
  return launchPath;
}

function writeMacLaunchAgent(dirs) {
  const agentsDir = path.join(os.homedir(), "Library", "LaunchAgents");
  fs.mkdirSync(agentsDir, { recursive: true });
  const plistPath = path.join(agentsDir, "local.arthur.zotero-ai-daemon.plist");
  const logOut = path.join(dirs.homeDir, "daemon.out.log");
  const logErr = path.join(dirs.homeDir, "daemon.err.log");

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>local.arthur.zotero-ai-daemon</string>
  <key>ProgramArguments</key>
  <array>
    <string>${process.execPath}</string>
    <string>${daemonScriptPath}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${logOut}</string>
  <key>StandardErrorPath</key>
  <string>${logErr}</string>
</dict>
</plist>
`;
  fs.writeFileSync(plistPath, plist, "utf8");
  return plistPath;
}

// 1. Build XPI
const built = buildXpi();
console.log(`✓ XPI construit : ${built.outXpiPath} (${built.bytes} octets)`);

// 2. Prepare ~/.zotero-ai runtime dir, secret token, and daemon-launch.json
const dirs = ensureRuntimeDirs();
loadOrCreateToken(dirs.tokenPath);
const launchPath = writeDaemonLaunchInfo(dirs);
console.log(`✓ Configuration de lancement écrite : ${launchPath}`);
console.log(`✓ Jeton local prêt : ${dirs.tokenPath}`);

// 3. Optional macOS LaunchAgent
if (installLaunchAgent && process.platform === "darwin") {
  const plistPath = writeMacLaunchAgent(dirs);
  console.log(`✓ LaunchAgent écrit : ${plistPath}`);
  console.log(`  Active-le avec : launchctl bootstrap gui/$(id -u) "${plistPath}"`);
}

// 4. Install into Zotero profile or show instructions
const profiles = findZoteroProfiles();
if (skipCopy || profiles.length === 0) {
  console.log("\nPour installer dans Zotero :");
  console.log("  1. Ouvre Zotero → Outils → Modules complémentaires (Add-ons)");
  console.log("  2. Clique sur la roue crantée → Installer un module depuis un fichier…");
  console.log(`  3. Sélectionne : ${built.outXpiPath}`);
  process.exit(0);
}

const targetProfile = profiles.find((p) => p.includes(".default")) || profiles[0];
const extDir = path.join(targetProfile, "extensions");
fs.mkdirSync(extDir, { recursive: true });

const xpiTarget = path.join(extDir, `${built.addonId}.xpi`);
const proxyTarget = path.join(extDir, built.addonId);

function upsertPrefInFile(filePath, prefName, prefValue) {
  const content = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
  const escaped = prefName.replace(/\./g, "\\.");
  const prefRe = new RegExp(`user_pref\\("${escaped}",\\s*[^)]+\\);`);
  const line = `user_pref("${prefName}", ${prefValue});`;

  let nextContent;
  if (prefRe.test(content)) {
    nextContent = content.replace(prefRe, line);
  } else {
    const sep = content.length === 0 || content.endsWith("\n") ? "" : "\n";
    nextContent = `${content}${sep}${line}\n`;
  }

  if (nextContent === content && fs.existsSync(filePath)) return false;
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, nextContent, { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
  return true;
}

function enableProfileSideloading(profileDir) {
  // Write to user.js so Zotero never overwrites these settings on quit,
  // and applies startupScanScopes=1 + autoDisableScopes=14 before XPIProvider scans extensions/.
  const userJsPath = path.join(profileDir, "user.js");
  const c1 = upsertPrefInFile(userJsPath, "extensions.startupScanScopes", 1);
  const c2 = upsertPrefInFile(userJsPath, "extensions.autoDisableScopes", 14);
  return c1 || c2;
}

if (devMode) {
  if (fs.existsSync(xpiTarget)) fs.unlinkSync(xpiTarget);
  fs.writeFileSync(proxyTarget, `${path.join(repoRoot, "plugin")}\n`, "utf8");
  console.log(`✓ Mode développement installé (proxy) : ${proxyTarget}`);
} else {
  if (fs.existsSync(proxyTarget) && fs.statSync(proxyTarget).isFile()) {
    fs.unlinkSync(proxyTarget);
  }
  fs.copyFileSync(built.outXpiPath, xpiTarget);
  console.log(`✓ Extension copiée dans le profil Zotero : ${xpiTarget}`);
}

if (enableProfileSideloading(targetProfile)) {
  console.log(
    `✓ Scan et activation du profil configurés dans ${path.join(targetProfile, "user.js")} (startupScanScopes=1, autoDisableScopes=14)`
  );
}

console.log("\nInstallation prête !");
console.log("  • Si Zotero est déjà ouvert : redémarre Zotero, OU installe directement le .xpi via");
console.log("    Outils → Modules complémentaires → ⚙ → Installer un module depuis un fichier…");
console.log(`    (${built.outXpiPath})`);
console.log("  • Raccourcis dans le lecteur PDF : Alt+Maj+A (capturer une zone), Alt+Maj+I (panneau IA).");
