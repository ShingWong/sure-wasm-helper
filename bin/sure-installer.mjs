#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Thin CLI wrapper over the compiled installer module.

import { runSureInstallerCli } from "../dist/installer.js";

process.exitCode = await runSureInstallerCli(process.argv.slice(2));
