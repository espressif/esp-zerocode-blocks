// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// scripts/ci-affected.sh picks a product for a change anywhere in a block's
// directory, and for a block only reached through requires_blocks.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

function repo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'zc-affected-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const write = (rel, text) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), text)
  }
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }
  mkdirSync(join(dir, 'scripts'))
  copyFileSync(join(ROOT, 'scripts/ci-affected.sh'), join(dir, 'scripts/ci-affected.sh'))
  write('code_blocks/behaviors/lib/block.yml', 'description: lib\nsingleton: true\n')
  write('code_blocks/behaviors/lib/src/lib.c', '// v1\n')
  write('code_blocks/behaviors/mid/block.yml', 'description: mid\nsingleton: true\nrequires_blocks:\n  - behaviors/lib  # the client\n')
  write('code_blocks/behaviors/top/block.yml', 'description: top\nrequires_blocks: [behaviors/plain, "behaviors/mid"]\n')
  write('code_blocks/behaviors/plain/block.yml', 'description: plain\n')
  write('code_blocks/behaviors/flat_lib/block.yml', 'description: flat_lib\nsingleton: true\n')
  write('code_blocks/behaviors/flat/block.yml', 'description: flat\nrequires_blocks:\n- behaviors/flat_lib\nsingleton: true\n')
  write('code_blocks/drivers/x/block.yml', 'description: x\n')
  write('code_blocks/drivers/x/src/x.c', '// v1\n')
  write('code_blocks/drivers/x/tests/test_x.c', '// v1\n')
  write('code_blocks/frameworks/fw/block.yml', 'description: fw\n')
  write('code_blocks/frameworks/fw/components/app_fw/app_fw.cpp', '// v1\n')
  write('product_configurations/uses-top/product.yml', 'id: uses-top\ninstances:\n  - block: behaviors/top\n    prefix: T\n')
  write('product_configurations/uses-x/product.yml', 'id: uses-x\ninstances:\n  - block: drivers/x\n    prefix: X\n')
  write('product_configurations/uses-flat/product.yml', 'id: uses-flat\ninstances:\n  - block: behaviors/flat\n    prefix: F\n')
  write('product_configurations/uses-fw/product.yml', 'id: uses-fw\nframeworks: [fw]\ninstances:\n  - block: behaviors/plain\n    prefix: P\n')
  write('code_blocks/behaviors/net_client/block.yml', 'description: net\nsingleton: true\n')
  write('code_blocks/behaviors/service_client/block.yml', 'description: svc\nsingleton: true\nrequires_blocks: [behaviors/net_client]\n')
  write('code_blocks/services/weather/service.yml', 'schema: zc-service/1\n')
  write('code_blocks/services/weather/tests/test.yml', 'schema: zc-block-test/1\n')
  write('code_blocks/services/stars/service.yml', 'schema: zc-service/1\n')
  write('code_blocks/services/stars/fixtures/repo.json', '{}\n')
  write('product_configurations/uses-weather/product.yml', 'id: uses-weather\nservices: [weather]\ninstances:\n  - block: behaviors/plain\n    prefix: P\n')
  write('product_configurations/uses-stars/product.yml', 'id: uses-stars\nci_chips: [esp32c3]\nservices:\n  - stars   # a list\ninstances:\n  - block: behaviors/plain\n    prefix: P\n')
  git('init', '-q')
  git('add', '.')
  git('commit', '-qm', 'base')
  git('tag', 'base')
  /** Change `rel`, commit, and return what ci-affected.sh picks against base. */
  return (rel) => {
    write(rel, `// changed ${rel}\n`)
    git('commit', '-qam', 'change')
    const r = spawnSync('bash', ['scripts/ci-affected.sh', 'base'], { cwd: dir, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    git('reset', '-q', '--hard', 'base')
    return r.stdout.trim().split('\n').filter(Boolean)
  }
}

test('a change in a block\'s src/ or a framework component picks a product composing the block', (t) => {
  const change = repo(t)
  assert.deepEqual(change('code_blocks/drivers/x/src/x.c'), ['uses-x'])
  assert.deepEqual(change('code_blocks/frameworks/fw/components/app_fw/app_fw.cpp'), ['uses-fw'])
})

test('a change in a block\'s tests/ folder picks no product', (t) => {
  const change = repo(t)
  assert.deepEqual(change('code_blocks/drivers/x/tests/test_x.c'), [])
  assert.deepEqual(change('code_blocks/services/weather/tests/test.yml'), [])
})

test('a block no product lists picks a product composing a block that requires it, at any depth', (t) => {
  const change = repo(t)
  assert.deepEqual(change('code_blocks/behaviors/lib/src/lib.c'), ['uses-top'])
  assert.deepEqual(change('code_blocks/behaviors/mid/block.yml'), ['uses-top'])
})

test('a requires_blocks list written without indentation is read too', (t) => {
  const change = repo(t)
  assert.deepEqual(change('code_blocks/behaviors/flat_lib/block.yml'), ['uses-flat'])
})

test('a service file picks a product naming it in services:, and service_client one with any service', (t) => {
  const change = repo(t)
  assert.deepEqual(change('code_blocks/services/weather/service.yml'), ['uses-weather'])
  assert.deepEqual(change('code_blocks/services/stars/fixtures/repo.json'), ['uses-stars'])
  // One product per changed block, as for any block.
  assert.deepEqual(change('code_blocks/behaviors/service_client/block.yml'), ['uses-stars'])
})
