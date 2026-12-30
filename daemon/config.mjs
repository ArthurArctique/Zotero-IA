import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_PORT = 24819;
export const DEFAULT_HOST = "127.0.0.1";

export const DEFAULT_SYSTEM_PROMPT = [
  "Tu es un assistant scientifique et pédagogique intégré directement dans le lecteur PDF de Zotero.",
  "L'utilisateur te transmet un extrait visuel (zone capturée d'un PDF) et/ou du texte sélectionné, accompagné des métadonnées du document.",
  "Règles de réponse :",
  "- Réponds en français par défaut (sauf si l'utilisateur pose sa question dans une autre langue).",
  "- Appuie-toi d'abord sur ce qui est réellement visible dans l'image et l'extrait fournis.",
  "- Distingue clairement ce qui provient directement de l'extrait du document de tes explications pédagogiques ou connaissances générales.",
  "- Si une formule mathématique, un schéma, un graphe ou un tableau est présent dans l'image, décrypte-le avec précision (axes, unités, légende, signification biologique ou mathématique).",
  "- Si un détail de l'image est illisible ou coupé, dis-le explicitement au lieu d'inventer.",
  "- Reste structuré, concis et clair en Markdown."
].join("\n");

export function getHomeDir() {
  return process.env.ZOTERO_AI_HOME
    ? path.resolve(process.env.ZOTERO_AI_HOME)
    : path.join(os.homedir(), ".zotero-ai");
}

export function ensureRuntimeDirs(homeDir = getHomeDir()) {
  const dirs = {
    homeDir,
    workDir: path.join(homeDir, "workdir"),
    capturesDir: path.join(homeDir, "captures"),
    conversationsDir: path.join(homeDir, "conversations"),
    tokenPath: path.join(homeDir, "token"),
    configPath: path.join(homeDir, "config.json")
  };

  for (const dir of [dirs.homeDir, dirs.workDir, dirs.capturesDir, dirs.conversationsDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dirs;
}

export function loadOrCreateToken(tokenPath) {
  if (fs.existsSync(tokenPath)) {
    const existing = fs.readFileSync(tokenPath, "utf8").trim();
    if (existing.length >= 32) {
      return existing;
    }
  }
  const token = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(tokenPath, 0o600);
  } catch {
    // Windows does not enforce POSIX chmod modes.
  }
  return token;
}

export function parseSimpleTomlKeyValues(tomlText) {
  const topLevel = {};
  const sections = {};
  let currentSection = null;

  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;

    const secMatch = line.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      currentSection = secMatch[1].trim();
      if (!sections[currentSection]) sections[currentSection] = {};
      continue;
    }

    const kvMatch = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (!kvMatch) continue;
    const key = kvMatch[1].trim();
    let rawVal = kvMatch[2].trim();

    let value = rawVal;
    if ((rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"))) {
      value = rawVal.slice(1, -1);
    } else if (rawVal === "true") {
      value = true;
    } else if (rawVal === "false") {
      value = false;
    } else if (/^-?\d+(\.\d+)?$/.test(rawVal)) {
      value = Number(rawVal);
    }

    if (currentSection) {
      sections[currentSection][key] = value;
    } else {
      topLevel[key] = value;
    }
  }
  return { topLevel, sections };
}

export function readStrataDefaults(codexStrataHome = path.join(os.homedir(), ".codex-strata")) {
  const defaults = {
    codexHome: codexStrataHome,
    baseUrl: "http://desktop-i1498dr.tail47464b.ts.net:1235/v1",
    wireApi: "responses",
    mode: "http",
    model: "mistral-5-nano",
    effort: "high",
    models: [
      {
        id: "mistral-5-nano",
        label: "Mistral 5 Nano (Strata)",
        efforts: ["minimal", "low", "medium", "high"],
        defaultEffort: "high"
      }
    ]
  };

  try {
    const configPath = path.join(codexStrataHome, "config.toml");
    if (fs.existsSync(configPath)) {
      const parsed = parseSimpleTomlKeyValues(fs.readFileSync(configPath, "utf8"));
      if (typeof parsed.topLevel.model === "string" && parsed.topLevel.model) {
        defaults.model = parsed.topLevel.model;
      }
      if (typeof parsed.topLevel.model_reasoning_effort === "string") {
        defaults.effort = parsed.topLevel.model_reasoning_effort;
      }
      const providerSec = parsed.sections["model_providers.strata"];
      if (providerSec) {
        if (typeof providerSec.base_url === "string" && providerSec.base_url) {
          defaults.baseUrl = providerSec.base_url.replace(/\/+$/, "");
        }
        if (typeof providerSec.wire_api === "string" && providerSec.wire_api) {
          defaults.wireApi = providerSec.wire_api;
        }
      }
    }

    const catalogPath = path.join(codexStrataHome, "strata-catalog.json");
    if (fs.existsSync(catalogPath)) {
      const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
      if (Array.isArray(catalog.models) && catalog.models.length > 0) {
        defaults.models = catalog.models
          .filter((m) => m && typeof m.slug === "string")
          .map((m) => ({
            id: m.slug,
            label: m.display_name || m.slug,
            description: m.description || "",
            efforts: Array.isArray(m.supported_reasoning_levels)
              ? m.supported_reasoning_levels.map((l) => l.effort).filter(Boolean)
              : ["minimal", "low", "medium", "high"],
            defaultEffort: m.default_reasoning_level || "high"
          }));
      }
    }
  } catch {
    // Keep safe defaults if local strata config cannot be read.
  }

  return defaults;
}

export function readCodexDefaults(codexHome = path.join(os.homedir(), ".codex")) {
  const defaults = {
    model: "",
    effort: "medium"
  };
  try {
    const configPath = path.join(codexHome, "config.toml");
    if (fs.existsSync(configPath)) {
      const parsed = parseSimpleTomlKeyValues(fs.readFileSync(configPath, "utf8"));
      if (typeof parsed.topLevel.model === "string") {
        defaults.model = parsed.topLevel.model;
      }
      if (typeof parsed.topLevel.model_reasoning_effort === "string") {
        defaults.effort = parsed.topLevel.model_reasoning_effort;
      }
    }
  } catch {
    // Ignore read errors.
  }
  return defaults;
}

export function buildChildEnv(extra = {}) {
  const home = os.homedir();
  const sep = process.platform === "win32" ? ";" : ":";
  const candidateDirs = process.platform === "win32"
    ? [
        path.join(home, ".local", "bin"),
        path.join(home, "AppData", "Local", "Programs"),
        path.join(home, "AppData", "Roaming", "npm")
      ]
    : [
        path.join(home, ".local", "bin"),
        path.join(home, ".codex", "packages", "standalone", "current", "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin"
      ];

  // Include active Node binary directory so CLI wrappers using `#!/usr/bin/env node` always work.
  if (process.execPath) {
    candidateDirs.unshift(path.dirname(process.execPath));
  }

  const currentParts = (process.env.PATH || "").split(sep).filter(Boolean);
  const merged = [];
  for (const dir of [...candidateDirs, ...currentParts]) {
    if (dir && !merged.includes(dir)) {
      merged.push(dir);
    }
  }

  return {
    ...process.env,
    PATH: merged.join(sep),
    ...extra
  };
}

export function findExecutable(name, overridePath = "") {
  if (overridePath && fs.existsSync(overridePath)) {
    return overridePath;
  }

  const home = os.homedir();
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  const sep = process.platform === "win32" ? ";" : ":";

  const extraDirs = process.platform === "win32"
    ? [
        path.join(home, ".local", "bin"),
        path.join(home, "AppData", "Roaming", "npm"),
        path.join(home, "AppData", "Local", "Microsoft", "WinGet", "Links")
      ]
    : [
        path.join(home, ".local", "bin"),
        path.join(home, ".codex", "packages", "standalone", "current", "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin"
      ];

  const pathDirs = (process.env.PATH || "").split(sep).filter(Boolean);
  const dirs = [];
  for (const d of [...extraDirs, ...pathDirs]) {
    if (d && !dirs.includes(d)) dirs.push(d);
  }

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile()) {
          if (process.platform === "win32" || (stat.mode & 0o111) !== 0) {
            return candidate;
          }
        }
      } catch {
        // Not found in this directory.
      }
    }
  }

  return null;
}

export function createDefaultConfig() {
  const strataDefaults = readStrataDefaults();
  const codexDefaults = readCodexDefaults();

  return {
    port: Number(process.env.ZOTERO_AI_PORT || DEFAULT_PORT),
    defaultProvider: "claude",
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    providers: {
      claude: {
        binary: "",
        defaultModel: "sonnet",
        defaultEffort: "medium"
      },
      codex: {
        binary: "",
        defaultModel: codexDefaults.model || "",
        defaultEffort: codexDefaults.effort || "medium"
      },
      antigravity: {
        binary: "",
        defaultModel: "",
        defaultEffort: "high"
      },
      strata: {
        mode: strataDefaults.mode, // "http" | "codex-cli"
        baseUrl: strataDefaults.baseUrl,
        wireApi: strataDefaults.wireApi, // "responses" | "chat_completions"
        codexHome: strataDefaults.codexHome,
        apiKey: "",
        defaultModel: strataDefaults.model,
        defaultEffort: strataDefaults.effort
      }
    }
  };
}

function deepMerge(base, patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === "object" && !Array.isArray(v) && base[k] && typeof base[k] === "object" && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

export function loadConfig(configPath) {
  const defaults = createDefaultConfig();
  if (!fs.existsSync(configPath)) {
    return defaults;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
    return deepMerge(defaults, raw);
  } catch {
    return defaults;
  }
}

export function saveConfig(configPath, nextConfig) {
  const defaults = createDefaultConfig();
  const merged = deepMerge(defaults, nextConfig);
  fs.writeFileSync(configPath, JSON.stringify(merged, null, 2) + "\n", { mode: 0o600 });
  return merged;
}

export function sanitizeConfigForClient(config) {
  const clone = JSON.parse(JSON.stringify(config));
  if (clone.providers?.strata?.apiKey) {
    clone.providers.strata.hasApiKey = true;
    clone.providers.strata.apiKey = "";
  } else if (clone.providers?.strata) {
    clone.providers.strata.hasApiKey = false;
  }
  return clone;
}
