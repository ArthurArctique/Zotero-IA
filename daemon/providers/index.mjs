import { createAntigravityProvider } from "./antigravity.mjs";
import { createClaudeProvider } from "./claude.mjs";
import { createCodexProvider } from "./codex.mjs";
import { createStrataProvider } from "./strata.mjs";

export const PROVIDER_ORDER = ["claude", "antigravity", "codex", "strata"];

export function createProviderRegistry({ getConfig, dirs, store }) {
  const providers = {
    claude: createClaudeProvider({ getConfig, dirs }),
    antigravity: createAntigravityProvider({ getConfig, dirs }),
    codex: createCodexProvider({ getConfig, dirs }),
    strata: createStrataProvider({ getConfig, dirs, store })
  };

  let cachedHealth = null;
  let cachedAt = 0;

  return {
    get(id) {
      return providers[id] || null;
    },

    listIds() {
      return PROVIDER_ORDER.slice();
    },

    async checkAllHealth({ refresh = false } = {}) {
      const now = Date.now();
      if (!refresh && cachedHealth && now - cachedAt < 15000) {
        return cachedHealth;
      }
      const results = await Promise.all(
        PROVIDER_ORDER.map(async (id) => {
          try {
            return await providers[id].checkHealth({ refresh });
          } catch (err) {
            return {
              id,
              label: providers[id].label,
              available: false,
              ready: false,
              status: "error",
              message: err.message || String(err),
              models: providers[id].getModels(),
              efforts: providers[id].efforts || []
            };
          }
        })
      );
      cachedHealth = results;
      cachedAt = now;
      return results;
    }
  };
}
