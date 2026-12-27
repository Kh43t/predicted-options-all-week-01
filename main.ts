// Sandbox entrypoint: copy the bind file byte-identical to /output.
import { copyFileSync, mkdirSync } from "node:fs";

mkdirSync("/output", { recursive: true });
copyFileSync("/bot/PREDICTED.json", "/output/PREDICTED.json");
console.log("PREDICTED.json copied");
