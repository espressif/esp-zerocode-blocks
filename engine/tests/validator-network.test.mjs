// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// A framework that declares `network:` and has an earlier Wi-Fi owner beside
// it borrows that network (framework-rules.ts adds its borrow_sdkconfig). A
// product that sets one of those keys the other way would bring Wi-Fi up
// twice, so the validator refuses it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const { validateProduct } = await import(join(ROOT, 'engine/dist/index.js'))

const fw = (id, extra = {}) => [`frameworks/${id}`, { id: `frameworks/${id}`, kind: 'framework', description: id, ...extra }]
const BLOCKS = new Map([
  fw('rainmaker'),
  fw('webui', { network: { borrow_sdkconfig: { CONFIG_FX_NETWORK_EXTERNAL: 'y' } } }),
  ['behaviors/x', { id: 'behaviors/x', kind: 'behavior', description: 'x', slots: {} }],
])
const netErrs = (extra, frameworks = ['rainmaker', 'webui']) =>
  validateProduct({
    id: 'fx', name: 'fx', description: 'fx', keywords: [], frameworks,
    instances: [{ block: 'behaviors/x', prefix: 'X', cfg: {} }],
    ...(extra ? { extra_sdkconfig: extra } : {}),
  }, BLOCKS).errors.map((e) => e.message).filter((m) => /rides .*network/.test(m))

test('a borrower beside a network owner is clean in any order; set to own Wi-Fi as well, it is refused', () => {
  assert.deepEqual(netErrs(), [])
  assert.deepEqual(netErrs(undefined, ['webui', 'rainmaker']), [])
  const m = netErrs({ CONFIG_FX_NETWORK_EXTERNAL: 'n' })
  assert.equal(m.length, 1)
  assert.match(m[0], /webui rides rainmaker's network beside it, which needs CONFIG_FX_NETWORK_EXTERNAL: "y", but the product sets it to "n"/)
  // Alone, the borrower owns the network and may say so.
  assert.deepEqual(netErrs({ CONFIG_FX_NETWORK_EXTERNAL: 'n' }, ['webui']), [])
})
