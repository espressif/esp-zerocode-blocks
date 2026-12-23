// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Named video streams: a block that PROVIDES one (`provides_video:`) and the
 * blocks that READ it (`reads_video:`), joined by the name both carry in their
 * cfg, the way driver params are (base_firmware/components/app_config/include/
 * app_frame.h has the contract). ONE resolver for the validator and the
 * generator, so the two cannot disagree about who reads what or which format
 * flows.
 */
import { FRAME_FORMATS, type Block, type FrameFormat } from './types.js'

/** An instance as the resolver sees it. */
export interface VideoEnd {
  prefix: string
  block: Block
  /** The instance's cfg; the block's defaults fill what it leaves out. */
  cfg?: Record<string, unknown>
}

/** One reader on the stream it named. */
export interface VideoLink {
  /** The stream's name (`CAMERA`). */
  name: string
  from: VideoEnd
  to: VideoEnd
  /** What flows: the first format the reader takes that the provider delivers. */
  format: FrameFormat
}

export interface VideoCheck {
  links: VideoLink[]
  errors: string[]
  warnings: string[]
}

type Side = 'provides_video' | 'reads_video'

/** The cfg key a declaration's template reads (`{{cfg.input_video}}`). */
const cfgKey = (template: unknown) => /^\{\{\s*cfg\.(\w+)\s*\}\}$/.exec(String(template ?? ''))?.[1]
const nameKey = (block: Block, side: Side) => cfgKey(block[side]?.name)

/** Why a product with a top-level `frame_routes:` is refused: its readers would
 *  get no pictures, and only a reader's own cfg says what it reads. */
export function frameRoutesProblem(product: object): string | undefined {
  if ((product as { frame_routes?: unknown }).frame_routes === undefined) return undefined
  return `'frame_routes:' is not a product key — name the stream in the cfg of the block that reads it ` +
    `(input_video: CAMERA is the product's camera; behaviors/display_frame takes the rate as fps)`
}

const who = (end: VideoEnd) => `${end.block.id} (prefix=${end.prefix})`

function checkDecl(end: VideoEnd, side: Side, errors: string[]): boolean {
  const decl = end.block[side] as unknown as Record<string, unknown>
  const need = [side === 'provides_video' ? 'symbol' : 'show', 'header', 'component']
  const missing = need.filter(k => typeof decl[k] !== 'string' || !(decl[k] as string).trim())
  const formats = decl.formats === undefined ? [] : Array.isArray(decl.formats) ? decl.formats : [decl.formats]
  const bad = formats.filter(f => !(FRAME_FORMATS as readonly unknown[]).includes(f))
  const key = nameKey(end.block, side)
  if (!key || !end.block.params?.[key]) errors.push(`${end.block.id}: ${side}.name must be {{cfg.<param>}}, naming one of the block's params`)
  if (missing.length) errors.push(`${end.block.id}: ${side} is missing ${missing.join(', ')}`)
  if (bad.length) errors.push(`${end.block.id}: ${side} names unknown frame format(s) ${bad.join(', ')} — one of ${FRAME_FORMATS.join(', ')}`)
  return !!key && !!end.block.params?.[key] && !missing.length && !bad.length
}

/** The format that flows: the reader's preference order, filtered by what the
 *  provider delivers. Undefined = nothing in common. */
function negotiate(provider: Block, reader: Block): FrameFormat | undefined {
  const can = provider.provides_video?.formats
  const takes = reader.reads_video?.formats
  if (takes?.length) return takes.find(f => !can || can.includes(f))
  return can?.[0] ?? 'rgb565'
}

const ENCODED = new Set<FrameFormat>(['h264', 'h265', 'mjpeg'])

/** Join every reader in the product to the block providing the stream it names. */
export function checkVideo(
  ends: VideoEnd[],
  /** The product's own value of a Kconfig key — what a provider's max_raw reads. */
  keyValue: (key: string) => unknown = () => undefined,
): VideoCheck {
  const out: VideoCheck = { links: [], errors: [], warnings: [] }
  const named = (end: VideoEnd, key: string) => String(end.cfg?.[key] ?? end.block.params?.[key]?.default ?? '').trim()

  const providers = new Map<string, VideoEnd[]>()
  for (const end of ends) {
    if (!end.block.provides_video || !checkDecl(end, 'provides_video', out.errors)) continue
    const key = nameKey(end.block, 'provides_video')!
    const name = named(end, key)
    if (name) providers.set(name, [...(providers.get(name) ?? []), end])
    else out.errors.push(`${who(end)} provides a video stream with no name — set cfg.${key}`)
  }
  for (const [name, from] of providers) {
    if (from.length > 1) {
      out.errors.push(
        `video '${name}' is provided by ${from.length} blocks: ${from.map(who).join(', ')} — a stream has one provider, ` +
        `so give each its own cfg.${nameKey(from[0]!.block, 'provides_video')}`)
    }
  }
  const have = [...providers].map(([name, from]) => `${name} (${from.map(e => e.block.id).join(', ')})`).join(', ') || '(none)'

  for (const to of ends) {
    if (!to.block.reads_video || !checkDecl(to, 'reads_video', out.errors)) continue
    const key = nameKey(to.block, 'reads_video')!
    const name = named(to, key)
    if (!name) {
      if (to.block.params![key]!.required) {
        // Left out altogether, it is the validator's "missing required cfg".
        if (to.cfg?.[key] !== undefined) out.errors.push(`${who(to)} has no other input than cfg.${key} — name one of this product's video streams: ${have}`)
      } else if (providers.size) {
        // Product code may hand it frames instead; worth a word only where
        // there is a stream it could have read.
        out.warnings.push(
          `${who(to)} reads no video stream, so it shows nothing unless product code hands it frames — ` +
          `set cfg.${key} to read one: ${have}`)
      }
      continue
    }
    const from = providers.get(name)
    if (!from) {
      out.errors.push(`${who(to)}: cfg.${key} names '${name}', a video stream nothing provides — this product has: ${have}`)
      continue
    }
    if (from.length > 1) continue
    const format = negotiate(from[0]!.block, to.block)
    if (!format) {
      out.errors.push(
        `video '${name}': ${who(from[0]!)} delivers ${from[0]!.block.provides_video!.formats!.join('/')} ` +
        `and ${who(to)} takes ${to.block.reads_video.formats!.join('/')} — nothing in common`)
      continue
    }
    // The pump's request holds the rate in 8 bits.
    const fpsKey = cfgKey(to.block.reads_video.fps)
    const fps = fpsKey ? named(to, fpsKey) : ''
    if (fps && !(Number.isInteger(Number(fps)) && Number(fps) >= 0 && Number(fps) <= 255)) {
      out.errors.push(`${who(to)}: cfg.${fpsKey} must be a whole number from 0 (every frame) to 255, got ${fps}`)
      continue
    }
    out.links.push({ name, from: from[0]!, to, format })
  }

  // A provider with a limited number of raw readers (the camera: buffers left
  // after the encoder's share) refuses the one too many HERE. At run time it
  // opens, logs one line and never sees a frame.
  for (const [name, [from]] of providers) {
    const max = from!.block.provides_video!.max_raw
    if (!max) continue
    const raw = out.links.filter(l => l.name === name && !ENCODED.has(l.format))
    const num = (key: string | undefined, fallback: number) => {
      const set = key ? keyValue(key) : undefined
      return set !== undefined && Number.isFinite(Number(set)) ? Number(set) : fallback
    }
    const base = num(max.sdkconfig, max.default)
    const minus = typeof max.minus === 'object'
      ? num(max.minus.sdkconfig, max.minus.default) + (max.minus.plus ?? 0)
      : (max.minus ?? 0)
    const room = base - minus
    // A provider nobody reads raw has nothing to fit, whatever its room (a
    // camera that only streams may lower its buffer count below the raw share).
    if (raw.length > 0 && raw.length > room) {
      const fix = max.sdkconfig
        ? ` — set extra_sdkconfig ${max.sdkconfig}: ${raw.length + minus} to fit them`
        : ''
      out.errors.push(
        `video '${name}' has ${raw.length} raw readers (${raw.map(l => l.to.prefix).join(', ')}) ` +
        `and room for ${room}${max.sdkconfig ? ` (${max.sdkconfig}=${base} − ${minus})` : ''}${fix}`)
    }
  }
  return out
}
