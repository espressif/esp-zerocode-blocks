#!/usr/bin/env node --test
// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * The Wi-Fi owner list (engine/src/network.ts) orders init only for a
 * framework that declares `network:` (it rides an earlier one's network). No
 * framework on main declares it, so the catalog's products keep their own
 * order; this pins that on the two products listed [webui, mqtt], with the
 * real framework blocks.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const eng = await import(join(ROOT, 'engine/dist/index.js'))
const read = (rel) => parse(readFileSync(join(ROOT, rel), 'utf-8'))

for (const id of ['webui-thermostat', 'probe-thermostat']) {
  test(`${id}: listed [webui, mqtt], keeps that init order`, () => {
    const product = read(`product_configurations/${id}/product.yml`)
    assert.deepEqual(product.frameworks, ['webui', 'mqtt'])
    const blocks = new Map(product.frameworks.map((f) => [f, { id: `frameworks/${f}`, kind: 'framework', ...read(`code_blocks/frameworks/${f}/block.yml`) }]))
    assert.deepEqual(eng.applyFrameworkRules(product, blocks).frameworks, ['webui', 'mqtt'])
  })
}
