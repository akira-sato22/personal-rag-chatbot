import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { App } from "aws-cdk-lib";
import { buildApp } from "../lib/build";
import { loadConfig } from "../lib/config";
import { enableNag } from "../lib/nag";

const app = new App();
const config = loadConfig(app, join(dirname(fileURLToPath(import.meta.url)), ".."));

const missing = Object.entries({
  "agent/dist/main.py": join(config.artifacts.agentDir, "main.py"),
  "web/dist/index.js": join(config.artifacts.webDir, "index.js"),
  "web/dist/public/index.html": join(config.artifacts.webDir, "public", "index.html"),
}).filter(([, path]) => !existsSync(path));
if (missing.length > 0) {
  throw new Error(
    `build artifacts are missing (${missing.map(([name]) => name).join(", ")}). Run \`make build\` at the repository root first.`,
  );
}

buildApp(app, config);
enableNag(app);
