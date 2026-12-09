#!/usr/bin/env node
// The blindfill broker. It reads no command-line options: the only approver it can use is the
// operating system's own prompt (Touch ID on macOS, Windows Hello on Windows), and on any other system
// it denies every request.

import { runDaemon } from "../src/run-daemon.js";

runDaemon().catch((e) => { console.error(`blindfill broker could not start: ${e.message}`); process.exit(1); });
