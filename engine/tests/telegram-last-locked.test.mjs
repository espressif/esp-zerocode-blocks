// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

// behaviors/telegram_notify: s_tg_last is written by the net_client task and
// read by tg-status on the console's, so every access sits between
// tg_lock() and tg_unlock(). A structural check: the block needs the whole
// HTTP stack, which does not build on the host.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const src = readFileSync(join(ROOT, 'code_blocks/behaviors/telegram_notify/src/telegram_notify.c'), 'utf8')

test('telegram_notify: every read and write of s_tg_last holds the lock', () => {
  const lines = src.split('\n')
  let held = false
  const bare = []
  lines.forEach((line, i) => {
    if (/\btg_lock\(\)/.test(line)) held = true
    if (/\btg_unlock\(\)/.test(line)) held = false
    const code = line.replace(/\/\*.*?\*\//g, '').replace(/\/\/.*$/, '').replace(/sizeof\(s_tg_last\)/g, '')
    if (!/\bs_tg_last\b/.test(code)) return                   // only its size, or a comment
    if (/^static char s_tg_last\[/.test(code)) return          // the definition
    if (!held) bare.push(`${i + 1}: ${line.trim()}`)
  })
  assert.deepEqual(bare, [])
})

// Update ids are per bot, and Telegram restarts them at random after a quiet
// week: the newest update's id can be BELOW the stored offset. The two reads
// of the newest update (the skip at boot, tg-learn) must take it anyway, or
// the device asks for an offset the bot never reaches and reads no reply
// again. Structural, as above.
test('telegram_notify: the newest update moves the reply offset down as well as up', () => {
  const body = (name) => {
    const at = src.indexOf(`static ${name}`)
    assert.ok(at >= 0, name)
    return src.slice(at, src.indexOf('\n}\n', at))
  }
  assert.match(body('void tg_put_offset(int64_t next)'), /if \(next == s_offset\) return;/)
  assert.doesNotMatch(body('void tg_set_offset_newest(int64_t next)'), /[<>]/)
  const poll = body('bool tg_read_poll(')
  assert.match(poll, /u\.found && \(s_is_skip \|\| u\.update_id >= s_offset\)/)
  assert.equal(poll.match(/if \(s_is_skip\) tg_set_offset_newest\(/g)?.length, 2)
  assert.match(src, /tg_set_chat\(u\.chat\);[\s\S]{0,120}tg_set_offset_newest\(u\.update_id \+ 1\);/)
})
