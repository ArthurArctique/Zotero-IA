# Zotero AI

Intégration IA native pour **Zotero 7–10** : sélectionne directement une **zone visuelle** (figure, équation, graphique, tableau, paragraphe) ou du **texte** sur un PDF dans Zotero et pose tes questions à **Claude**, **Antigravity**, **Codex** ou **Mistral Strata** (PC Windows via Tailscale), sans quitter le lecteur.

---

## Fonctionnalités

- **Capture de zone haute résolution dans le lecteur PDF** :
  - Clique sur l'icône **Capture IA** dans la barre d'outils du lecteur PDF (ou `Alt+Maj+A`, ou clic droit → *Capturer une zone pour Zotero AI*).
  - Trace un rectangle directement sur n'importe quelle page du PDF.
  - L'image est rendue vectoriellement via PDF.js à haute résolution (facteur 2,5× par défaut, net même en zoom réduit) **et** le texte contenu dans la zone est extrait automatiquement.
  - Supporte **plusieurs zones** dans une même question (ex. une figure page 3 + sa légende page 4) ainsi que la capture de la **page entière**.
- **Intégration complète au lecteur Zotero** :
  - **Popup de sélection de texte** : boutons *Demander à l'IA*, *Expliquer* et *Traduire* dès que tu surlignes du texte.
  - **Annotations natives Zotero** : clic droit sur n'importe quel surlignage ou annotation de zone/image Zotero → *Demander à Zotero AI…* (récupère automatiquement l'image PNG de l'annotation).
  - **Panneau IA redimensionnable** ancré à droite dans la fenêtre principale **et** dans les fenêtres de lecteur détachées (`Alt+Maj+I`).
- **4 fournisseurs IA unifiés avec streaming temps réel** :
  - **Claude** : via `claude` CLI en mode `stream-json` multimodal natif (image base64 directe, `--tools ""`, `--strict-mcp-config` pour rester léger en tokens) avec reprise de session (`--resume`).
  - **Antigravity** : via `agy` CLI (`--input-format stream-json --output-format stream-json`, `--add-dir` pour l'inspection d'image par `read_file`) avec reprise de conversation (`--conversation`).
  - **Codex** : via `codex exec --json -i <image.png>` (sandbox `read-only`) et reprise de fil (`codex exec resume`).
  - **Mistral Strata** : connexion HTTP directe en streaming vers ton pont Tailscale Windows (`http://desktop-i1498dr.tail47464b.ts.net:1235/v1/responses` par défaut, auto-détecté depuis `~/.codex-strata/config.toml`), avec fallback `/v1/chat/completions`, mode optionnel `Codex Strata CLI` (`CODEX_HOME=~/.codex-strata`), et sonde `/health` **qui ne réveille jamais le modèle au repos**.
- **Workflow d'étude et de recherche** :
  - **Historique persistant par PDF** (`~/.zotero-ai/conversations/<ITEM_KEY>.json`) avec miniatures cliquables (zoom lightbox) et badges `p. N` qui ramènent directement à la page du PDF.
  - **Comparaison en 1 clic** : ré-interroge un autre modèle sur la même zone et la même question (*Comparer avec…*).
  - **Export en note Zotero** : bouton *＋ Note Zotero* pour enregistrer une réponse en note enfant formatée avec lien `zotero://open-pdf/…` vers la page exacte.
  - **Panneau de préférences natif** dans *Zotero → Réglages → Zotero AI* (test des connexions, URL Strata, chemins CLI, qualité DPI, prompt système).

---

## Prérequis

- **Zotero 7, 8, 9 ou 10** (testé sur Zotero 10.0.11 macOS).
- **Node.js ≥ 20** (aucune dépendance npm externe — 100 % Node natif).
- Au moins un des fournisseurs suivants :
  - `claude` (Claude Code CLI, connecté via `claude auth login`)
  - `agy` (Antigravity CLI, connecté via `agy login`)
  - `codex` (OpenAI Codex CLI, connecté via `codex login`)
  - **Mistral Strata** (pont HTTP sur ton PC Windows via Tailscale, ou n'importe quel serveur compatible OpenAI Responses / Chat Completions)

---

## Installation

### 1. Construire le `.xpi` et préparer le démon local

```bash
npm run install:zotero
```

Cette commande :
1. Génère `dist/zotero-ai@arthur.local.xpi` ;
2. Crée `~/.zotero-ai/token` (jeton local `0600`) et `~/.zotero-ai/daemon-launch.json` pour que Zotero puisse démarrer le démon automatiquement ;
3. Copie l'extension dans le dossier `extensions/` de ton profil Zotero.

> **Installation sans redémarrer immédiatement** : tu peux aussi ouvrir Zotero → **Outils → Modules complémentaires** → roue crantée → **Installer un module depuis un fichier…** et sélectionner `dist/zotero-ai@arthur.local.xpi`.

### 2. Mode développement (optionnel)

```bash
node scripts/install.mjs --dev
```

Installe un fichier proxy Zotero pointant directement sur `plugin/` (utile pendant le développement).

### 3. Démon persistant en arrière-plan (optionnel sur macOS)

Par défaut, l'extension Zotero démarre le démon local toute seule au lancement de Zotero et l'arrête à la fermeture.
Si tu préfères un LaunchAgent macOS permanent :

```bash
node scripts/install.mjs --launchagent
```

Tu peux aussi lancer le démon manuellement dans un terminal pour voir les logs :

```bash
npm run daemon
```

---

## Raccourcis clavier (dans Zotero)

| Raccourci | Action |
| --- | --- |
| `Alt + Maj + A` | Activer la capture de zone IA sur le PDF actif |
| `Alt + Maj + I` | Ouvrir / fermer le panneau latéral Zotero AI |
| `Échap` | Annuler la capture de zone en cours |
| `Entrée` | Envoyer la question (`Maj + Entrée` pour un retour à la ligne) |

---

## Architecture

```text
zotero-ai/
├── daemon/                  # Pont local Node.js (127.0.0.1:24819, zéro dépendance)
│   ├── server.mjs           # API HTTP + SSE authentifiée par jeton ~/.zotero-ai/token
│   ├── config.mjs           # Configuration, découverte des CLI et de ~/.codex-strata
│   ├── store.mjs            # Historique par PDF et stockage des captures PNG
│   ├── prompt.mjs           # Construction structurée du contexte PDF + zones
│   └── providers/
│       ├── claude.mjs       # Claude Code CLI (vision base64 stream-json + --resume)
│       ├── antigravity.mjs  # Antigravity CLI (stream-json + read_file image + --conversation)
│       ├── codex.mjs        # Codex CLI (exec --json -i <png> + resume)
│       └── strata.mjs       # Mistral Strata HTTP /v1/responses + fallback chat/completions + mode Codex Strata
├── plugin/                  # Extension Zotero 7–10 (Manifest V2, bootstrap.js)
│   ├── manifest.json
│   ├── bootstrap.js         # Cycle de vie, hooks Zotero.Reader, fenêtres & préférences
│   ├── icons/
│   └── content/
│       ├── areaCapture.js   # Capture rectangle haute DPI PDF.js + extraction texte zone/page
│       ├── aiPanel.js       # Panneau latéral natif, streaming, lightbox, notes Zotero
│       ├── bridgeClient.js  # Client Fetch + SSE + auto-lancement Subprocess du démon
│       ├── markdown.js      # Rendu Markdown / code / maths 100 % DOM (zéro innerHTML)
│       ├── styles.css       # Thème natif clair / sombre
│       └── preferences.*    # Panneau de préférences Zotero
├── scripts/
│   ├── build-xpi.mjs        # Empaqueteur XPI pur Node.js (multiplateforme)
│   └── install.mjs          # Installeur profil Zotero + configuration démon
└── tests/
    ├── providers.test.mjs   # Tests unitaires des 4 parsers, store, config, serveur HTTP/SSE
    ├── markdown.test.mjs    # Tests du parser Markdown et de l'export HTML sécurisé
    └── live-smoke.test.mjs  # Test de bout en bout optionnel contre Claude / Codex
```

---

## Sécurité

- Le démon n'écoute **que sur `127.0.0.1`** (jamais exposé sur le réseau local).
- Toutes les routes (hors `/health`) exigent le jeton aléatoire 256 bits stocké dans `~/.zotero-ai/token` (permissions `0600`).
- Le rendu Markdown dans Zotero construit exclusivement des nœuds DOM (`createElementNS` / `textContent`) sans `innerHTML`.
- Les exécutions CLI tournent depuis un dossier neutre (`~/.zotero-ai/workdir`) avec des outils restreints (`--tools ""` pour Claude, `--sandbox read-only` pour Codex) pour éviter toute modification accidentelle de fichiers et économiser le contexte.
- La vérification d'état de Mistral Strata interroge uniquement `GET /health` et **ne charge jamais le modèle** tant qu'aucune question n'est envoyée.

---

## Tests

```bash
# Suite complète de tests unitaires et d'intégration (hors ligne, rapide)
npm test

# Test de bout en bout réel (envoie une mini image PNG à Claude / Codex)
npm run test:live
```
