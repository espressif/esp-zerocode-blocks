// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * `frame_routes:` — a frame SOURCE instance connected to a frame SINK
 * instance, both named by prefix (base_firmware/components/app_config/include/
 * app_frame.h has the contract). ONE resolver for the validator and the
 * generator, so the two cannot disagree about what a route points at or which
 * format flows on it.
 */
import { FRAME_FORMATS, type Block, type FrameFormat, type FrameRoute } from './types.js'

/** An instance as the resolver sees it. */
export interface RouteEnd {
  prefix: string
  block: Block
  /** The instance's cfg after defaults — the generator renders the block's
   *  frame_sink templates ({{cfg.width}}) with it. */
  cfg?: Record<string, unknown>
}

export interface ResolvedRoute {
  route: FrameRoute
  from: RouteEnd
  to: RouteEnd
  /** What flows: the first format the sink accepts that the source delivers. */
  format: FrameFormat
}

export interface FrameRouteCheck {
  routes: ResolvedRoute[]
  errors: string[]
  warnings: string[]
}

const EXAMPLE =
  '  frame_routes:\n    - from: CAMERA   # a frame source instance\'s prefix\n' +
  '      to: VIEW       # a frame sink instance\'s prefix\n      fps: 10        # optional\n      format: rgb565 # optional: what flows, when both sides offer several'

const ROUTE_KEYS = new Set(['from', 'to', 'fps', 'format'])

function list(ends: RouteEnd[], side: 'frame_source' | 'frame_sink'): string {
  const named = ends.filter(e => e.block[side]).map(e => `${e.prefix} (${e.block.id})`)
  return named.length ? named.join(', ') : '(none)'
}

function resolveEnd(
  name: string,
  ends: RouteEnd[],
  side: 'frame_source' | 'frame_sink',
  errors: string[],
  where: string,
): RouteEnd | undefined {
  const what = side === 'frame_source' ? 'frame source' : 'frame sink'
  const same = ends.filter(e => e.prefix === name)
  const fit = same.filter(e => e.block[side])
  if (fit.length === 1) return fit[0]
  if (fit.length > 1) {
    errors.push(`${where}: '${name}' names ${fit.length} ${what}s (${fit.map(e => e.block.id).join(', ')}) — give them different prefixes`)
    return undefined
  }
  const why = same.length
    ? `'${name}' is ${same.map(e => e.block.id).join(', ')}, which is not a ${what}`
    : `no instance has the prefix '${name}'`
  errors.push(`${where}: ${why}. The ${what}s in this product: ${list(ends, side)}`)
  return undefined
}

function checkDecl(end: RouteEnd, side: 'frame_source' | 'frame_sink', errors: string[]): boolean {
  const decl = end.block[side] as unknown as Record<string, unknown>
  const need = side === 'frame_source' ? ['symbol', 'header', 'component'] : ['show', 'header', 'component']
  const missing = need.filter(k => typeof decl[k] !== 'string' || !(decl[k] as string).trim())
  const formats = decl.formats === undefined ? [] : Array.isArray(decl.formats) ? decl.formats : [decl.formats]
  const bad = formats.filter(f => !(FRAME_FORMATS as readonly unknown[]).includes(f))
  if (missing.length) errors.push(`${end.block.id}: ${side} is missing ${missing.join(', ')}`)
  if (bad.length) errors.push(`${end.block.id}: ${side} names unknown frame format(s) ${bad.join(', ')} — one of ${FRAME_FORMATS.join(', ')}`)
  return !missing.length && !bad.length
}

/** The format a route carries: the route's own, else the sink's preference
 *  order filtered by what the source delivers. Undefined = nothing in common. */
function negotiate(source: Block, sink: Block, asked?: FrameFormat): FrameFormat | undefined {
  const can = source.frame_source?.formats
  const takes = sink.frame_sink?.formats
  if (asked) return (!can || can.includes(asked)) && (!takes || takes.includes(asked)) ? asked : undefined
  if (takes?.length) return takes.find(f => !can || can.includes(f))
  return can?.[0] ?? 'rgb565'
}

const ENCODED = new Set<FrameFormat>(['h264', 'h265', 'mjpeg'])

/** Check `routes` (the product's raw `frame_routes:` value) against the
 *  product's instances. */
export function checkFrameRoutes(
  routes: unknown,
  ends: RouteEnd[],
  /** The product's own value of a Kconfig key — what a source's max_raw reads. */
  keyValue: (key: string) => unknown = () => undefined,
): FrameRouteCheck {
  const out: FrameRouteCheck = { routes: [], errors: [], warnings: [] }
  const fedBy = new Map<string, string[]>()
  if (routes !== undefined && routes !== null && !Array.isArray(routes)) {
    out.errors.push(`frame_routes must be a list, e.g.\n${EXAMPLE}\ngot ${typeof routes}`)
    return out
  }
  ;((routes as unknown[] | undefined) ?? []).forEach((raw, i) => {
    const where = `frame_routes[${i}]`
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      out.errors.push(`${where} must be a map with from: and to:, e.g.\n${EXAMPLE}`)
      return
    }
    const r = raw as Record<string, unknown>
    const unknown = Object.keys(r).filter(k => !ROUTE_KEYS.has(k))
    if (unknown.length) out.errors.push(`${where}: unknown key(s) ${unknown.join(', ')} — a route has from, to, fps and format`)
    if (typeof r.from !== 'string' || typeof r.to !== 'string' || !r.from || !r.to) {
      out.errors.push(`${where} needs from: and to: — the prefixes of a frame source and a frame sink`)
      return
    }
    if (r.fps !== undefined && !(Number.isInteger(r.fps) && (r.fps as number) >= 1 && (r.fps as number) <= 255)) {
      out.errors.push(`${where}: fps must be a whole number from 1 to 255, got ${JSON.stringify(r.fps)}`)
      return
    }
    if (r.format !== undefined && !(FRAME_FORMATS as readonly unknown[]).includes(r.format)) {
      out.errors.push(`${where}: format '${String(r.format)}' is not one of ${FRAME_FORMATS.join(', ')}`)
      return
    }
    const from = resolveEnd(r.from, ends, 'frame_source', out.errors, where)
    const to = resolveEnd(r.to, ends, 'frame_sink', out.errors, where)
    if (!from || !to) return
    if (!checkDecl(from, 'frame_source', out.errors) || !checkDecl(to, 'frame_sink', out.errors)) return
    fedBy.set(to.prefix, [...(fedBy.get(to.prefix) ?? []), from.prefix])
    const asked = r.format as FrameFormat | undefined
    const format = negotiate(from.block, to.block, asked)
    if (!format) {
      const can = from.block.frame_source!.formats?.join('/') ?? 'anything'
      const takes = to.block.frame_sink!.formats?.join('/') ?? 'anything'
      out.errors.push(asked
        ? `${where}: format ${asked} — ${from.prefix} delivers ${can} and ${to.prefix} takes ${takes}`
        : `${where}: ${from.prefix} delivers ${can} and ${to.prefix} takes ${takes} — nothing in common`)
      return
    }
    const route: FrameRoute = { from: r.from, to: r.to }
    if (r.fps !== undefined) route.fps = r.fps as number
    if (asked) route.format = asked
    out.routes.push({ route, from, to, format })
  })
  // A source with a limited number of raw consumers (the camera: buffers left
  // after the encoder's share) refuses the one too many HERE. At run time it
  // opens, logs one line and never sees a frame.
  for (const end of ends) {
    const max = end.block.frame_source?.max_raw
    if (!max) continue
    const raw = out.routes.filter(r => r.from.prefix === end.prefix && !ENCODED.has(r.format))
    const num = (key: string | undefined, fallback: number) => {
      const set = key ? keyValue(key) : undefined
      return set !== undefined && Number.isFinite(Number(set)) ? Number(set) : fallback
    }
    const base = num(max.sdkconfig, max.default)
    const minus = typeof max.minus === 'object'
      ? num(max.minus.sdkconfig, max.minus.default) + (max.minus.plus ?? 0)
      : (max.minus ?? 0)
    const room = base - minus
    // A source no raw route uses has nothing to fit, whatever its room (a
    // camera that only streams may lower its buffer count below the raw share).
    if (raw.length > 0 && raw.length > room) {
      const fix = max.sdkconfig
        ? ` — set extra_sdkconfig ${max.sdkconfig}: ${raw.length + minus} to fit them`
        : ''
      out.errors.push(
        `frame_routes: ${end.prefix} feeds ${raw.length} raw routes (to ${raw.map(r => r.to.prefix).join(', ')}) ` +
        `and has room for ${room}${max.sdkconfig ? ` (${max.sdkconfig}=${base} − ${minus})` : ''}` +
        `${fix}, or route one encoded`)
    }
  }
  for (const [sink, sources] of fedBy) {
    if (sources.length > 1) {
      out.errors.push(`frame_routes: ${sink} is fed by ${sources.length} routes (from ${sources.join(', ')}) — a sink takes one source`)
    }
  }
  // A sink with no other input, composed without a route, would build and
  // boot and never see a frame.
  for (const end of ends) {
    if (!end.block.frame_sink?.needs_route || fedBy.has(end.prefix)) continue
    const sources = ends.filter(e => e.block.frame_source).map(e => e.prefix)
    out.errors.push(
      `${end.block.id} (prefix=${end.prefix}) takes its frames from a route and has none — add\n` +
      `  frame_routes:\n    - { from: ${sources[0] ?? '<a frame source>'}, to: ${end.prefix} }\n` +
      `The frame sources in this product: ${list(ends, 'frame_source')}`)
  }
  return out
}
