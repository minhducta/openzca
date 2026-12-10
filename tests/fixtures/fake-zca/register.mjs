// Test-only: redirect `zca-js` to the scripted fake in this folder.
// Usage: node --import <tsx/esm> --import ./register.mjs src/cli.ts ...
import { register } from "node:module";

register(new URL("./loader.mjs", import.meta.url));
