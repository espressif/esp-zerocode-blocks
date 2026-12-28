#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// The catalog's service files through the engine's own validator, for
// scripts/check.py: prints { "<id>": ["problem", …], … } as JSON. Needs
// engine/dist (npm run build).
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const eng = await import(join(ROOT, 'engine/dist/index.js'))
const out = {}
for (const s of await eng.listAllServices({ templatesDir: ROOT })) out[s.id] = s.problems
process.stdout.write(JSON.stringify(out))
