#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Thin CLI wrapper over the compiled packager.

import { runSurePackCli } from "../dist/packager.js";

const code = await runSurePackCli(process.argv.slice(2));
process.exitCode = code;
