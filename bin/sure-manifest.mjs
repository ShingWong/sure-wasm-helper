#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Thin CLI wrapper over the compiled release-manifest module.

import { runSureManifestCli } from "../dist/manifest.js";

process.exitCode = runSureManifestCli(process.argv.slice(2));
