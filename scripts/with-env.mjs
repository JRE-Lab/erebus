// Runs a command with the settings from .env, on Windows, Mac and Linux.
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";

if (existsSync(".env")) process.loadEnvFile(".env");
const child = spawn(process.argv.slice(2).join(" "), { stdio: "inherit", shell: true });
child.on("exit", (code) => process.exit(code ?? 1));
