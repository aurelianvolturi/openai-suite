#!/usr/bin/env node
import { isDirectRun, startServer } from "./mcp-server.mjs";

if (isDirectRun(import.meta.url)) await startServer({ mode: "codex" });
