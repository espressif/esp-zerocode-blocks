// SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Service files (`code_blocks/services/<id>/service.yml`, schema
 * zc-service/1): one internet service as data, validated here and turned into
 * C tables that behaviors/service_client runs. The contract is SERVICE_SPEC.md
 * at the repo root; this file is its one implementation, used for the
 * catalog's files and a product's own alike (scripts/check.py calls it
 * through scripts/check-services.mjs).
 */

import type { Block, DeviceDataDecl, DeviceDataKey, Instance, Product } from './types.js'
import { SERVICE_NS_PREFIXES, checkDeviceDataDecl } from './device-data.js'
import { looksLikeCredential, namesCredential } from './credentials.js'
import { type PlainCaps, plainCopy, shown, strings } from './plain.js'

export const SERVICE_SCHEMA = 'zc-service/1'
export const SERVICE_FILE = 'service.yml'
export const SERVICES_DIR = 'services'
export const SERVICE_BLOCK_PREFIX = `${SERVICES_DIR}/`

/** Where a service's device data lives: a namespace that is its id, whole,
 *  behind a prefix that says whose file it is, so no service can read another
 *  one's credential by naming its namespace. No block may use either prefix. */
export function serviceNamespace(id: string, origin: ServiceOrigin): string {
  return `${SERVICE_NS_PREFIXES[origin === 'catalog' ? 0 : 1]}${id}`
}

/** The caps, each held by the runtime too (service_client.h, net_client.h). */
export const SERVICE_CAPS = {
  /** An NVS namespace is 15 characters, four of them serviceNamespace()'s
   *  prefix; net_client's destination id (NET_CLIENT_ID_MAX) has room. */
  idMax: 11,
  endpoints: 16,
  args: 8,
  extract: 12,
  /** A string value read from an answer, bytes. */
  extractStringMax: 256,
  /** sizeof the result struct, which is allocated per answer. */
  resultBytes: 1024,
  /** A string argument in a path or query, bytes (it is percent-encoded, up to 3x). */
  pathArgMax: 256,
  /** A string argument in a body, bytes. */
  bodyArgMax: 2000,
  /** net_client's NET_CLIENT_DURABLE_MAX, path + content type + body. */
  durableBytes: 1900,
  responseDefault: 2048,
  responseMin: 256,
  /** net_client's largest answer buffer. */
  responseMax: 16384,
  /** A canned answer, in flash; over response_max it is cut as a real one is. */
  fixtureMax: 16384,
  pathMax: 200,
  headers: 8,
  headerChars: 128,
  rules: 16,
  ruleBodyMax: 64,
  keys: 8,
  /** service_client's secret buffer (SERVICE_CLIENT_SECRET_MAX, NUL included). */
  secretMax: 511,
  factMax: 400,
  nameMax: 60,
  /** description, for a composer. */
  descriptionMax: 1000,
  endpointDescriptionMax: 200,
  durablePerService: 2,
  /** net_client's tables, one of each per image: NC_MAX_DESTS, NC_MAX_HANDLERS. */
  netClientDestinations: 4,
  netClientHandlers: 8,
  /** net_client's NET_CLIENT_TARGET_MAX: the URL after the host, credential
   *  included, worst case after percent-encoding. */
  targetMax: 768,
  /** What a url_secret or query credential may add to that URL, at least:
   *  every endpoint leaves this much, and service_client holds a request
   *  whose credential would need more (svc_auth). */
  urlCredentialRoom: 256,
  /** A JSON path, characters; the reader nests at most SERVICE_CLIENT_JSON_DEPTH. */
  jsonPathMax: 96,
  jsonDepth: 32,
} as const

export const SERVICE_AUTH_TYPES = ['none', 'header', 'query', 'url_secret', 'oauth2_pkce', 'oauth2_device'] as const
export type AuthType = (typeof SERVICE_AUTH_TYPES)[number]
const OAUTH_TYPES: readonly AuthType[] = ['oauth2_pkce', 'oauth2_device']
export const SERVICE_VALUE_TYPES = ['bool', 'u8', 'u32', 'i64', 'float', 'string'] as const
export type ServiceValueType = (typeof SERVICE_VALUE_TYPES)[number]
export const SERVICE_METHODS = ['GET', 'POST', 'PUT'] as const
export const SERVICE_VERDICTS = ['retry', 'drop', 'stop'] as const
const DEVICE_KEY_FIELDS = ['key', 'type', 'encoding', 'default', 'label', 'required', 'source', 'generate']
const RATE_PERIODS: Record<string, number> = { per_second: 1000, per_minute: 60_000, per_hour: 3_600_000, per_day: 86_400_000 }

export interface ServiceArg {
  type: ServiceValueType
  max?: number
  description?: string
}

export interface ServiceExtract {
  path: string
  type: ServiceValueType
  max?: number
  description?: string
}

export interface ServiceEndpoint {
  description?: string
  method: (typeof SERVICE_METHODS)[number]
  path: string
  args?: Record<string, ServiceArg>
  body?: Record<string, string>
  extract?: Record<string, ServiceExtract>
  response_max?: number
  queue?: { durable?: boolean }
  test?: boolean
  fixture?: { status: number; body?: string; file?: string }
}

export interface ServiceRule {
  status?: number | [number, number] | string
  body?: string
  verdict: (typeof SERVICE_VERDICTS)[number]
  retry_after?: number | { path: string }
}

export interface ServiceAuth {
  type: AuthType
  name?: string
  value?: string
  after?: string
  authorize_url?: string
  token_url?: string
  device_authorization_url?: string
  scopes?: string[]
  client_id?: string
}

export interface ServiceFile {
  schema: string
  id: string
  name: string
  description: string
  base_url: string
  auth: ServiceAuth
  device_data?: DeviceDataDecl
  headers?: Record<string, string>
  rate_limit?: Record<string, number>
  stop_retry_s?: number
  responses?: ServiceRule[]
  endpoints: Record<string, ServiceEndpoint>
  facts?: Record<string, string>
}

export type ServiceOrigin = 'catalog' | 'product'

/** No `__` and no trailing `_`: the generated code keeps its own names under
 *  zc__, where no name from a file can be. */
const ID = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/
/** A value read from an answer is a struct member under its own name, so
 *  these words cannot name one; every other name goes behind a prefix. */
const C_KEYWORDS = new Set([
  'and', 'asm', 'auto', 'bool', 'break', 'case', 'catch', 'char', 'class', 'concept', 'const', 'continue', 'default',
  'delete', 'do', 'double', 'else', 'enum', 'explicit', 'export', 'extern', 'false', 'float', 'for', 'friend', 'goto',
  'if', 'inline', 'int', 'long', 'mutable', 'namespace', 'new', 'not', 'operator', 'or', 'private', 'protected',
  'public', 'register', 'requires', 'restrict', 'return', 'short', 'signed', 'sizeof', 'static', 'struct', 'switch',
  'template', 'this', 'throw', 'true', 'try', 'typedef', 'typename', 'typeof', 'union', 'unsigned', 'using', 'virtual',
  'void', 'volatile', 'while', 'xor',
])
const PLACEHOLDER = /\{([^{}]*)\}/g
/** A credential, whole: its key, with at most a scheme word of letters and a
 *  space before it. The word is what service_client has room for
 *  (SERVICE_CLIENT_PREFIX_MAX), and it is matched as written: nothing is
 *  trimmed here that would be sent. */
const CREDENTIAL = /^([A-Za-z]{1,15} ?)?\{([A-Za-z0-9_]+)\}$/

/** What a service document may hold in all: far over any sound one (its
 *  fixtures at their cap are most of it), small enough to walk. */
const DOCUMENT_CAPS: PlainCaps = { depth: 8, nodes: 5000, chars: 400_000 }

/** A value from a file, for a message. */
function show(v: unknown): string {
  return shown(typeof v === 'string' ? v : JSON.stringify(v) ?? typeof v)
}

function pushIf(out: string[], p: string | null): void {
  if (p) out.push(p)
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function isInt(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max
}

function cName(what: string, name: string, max = 24): string | null {
  if (!ID.test(name)) return `${what} '${name}' must be lowercase letters, digits and single _ between them, starting with a letter`
  if (name.length > max) return `${what} '${name}' is over ${max} characters`
  if (name.endsWith('_t')) return `${what} '${name}' ends in _t, which names types`
  return null
}

/** The strings that may run over lines; the rest hold no control character
 *  at all. */
function mayBreakLines(at: readonly string[]): boolean {
  if (at[0] === 'description' && at.length === 1) return true
  if (at[0] === 'facts') return at.length === 2
  return at[0] === 'endpoints' && ((at.length === 3 && at[2] === 'description') || (at.length === 4 && at[2] === 'fixture' && at[3] === 'body'))
}

/** What no string in a service document may hold, whatever its field: a C0
 *  or C1 control (a NUL would end a generated C string early, and what the
 *  device matches or sends would not be what was checked) or half a
 *  surrogate pair, which has no UTF-8. */
function characterProblems(doc: unknown): string[] {
  const out: string[] = []
  for (const { at, text, key } of strings(doc)) {
    const what = `${key ? 'the key ' : ''}${at.map(shown).join('.')}`
    const t = !key && mayBreakLines(at) ? text.replace(/[\t\n\r]/g, '') : text
    if (/[\x00-\x1f\x7f-\x9f]/.test(t)) out.push(`${what} holds a control character`)
    if (/\p{Surrogate}/u.test(t)) out.push(`${what} holds half a surrogate pair, which is not text`)
  }
  return out
}

/** Free text a person reads (names, descriptions, facts): never emitted as
 *  code, and held to what no generated file could take for code anyway. */
function textProblem(what: string, v: string): string | null {
  if (v.includes('*/') || v.includes('/*') || v.includes('\\')) return `${what} holds '/*', '*/' or a backslash`
  return null
}

/** Nothing in a service file is a credential's place: it is published, and
 *  what it says is in the firmware. Every string is looked at, whatever its
 *  field, and what was found is not repeated. */
function credentialProblems(doc: unknown): string[] {
  const out: string[] = []
  const told = '— a credential is device data, referenced from auth:'
  for (const { at, text, key } of strings(doc)) {
    if (!looksLikeCredential(text)) continue
    if (key) out.push(`a key of ${at.slice(0, -1).map(shown).join('.') || 'the service file'} looks like a credential ${told}`)
    else out.push(`${at.map(shown).join('.')} holds what looks like a credential ${told}`)
  }
  return out
}

/** Headers the HTTP client writes itself (net_client refuses them too). */
const RESERVED_HEADERS = /^(host|content-length|transfer-encoding|connection)$/i
/** What is wrong with an https URL, or null. It must be written as the URL
 *  parser writes it back (no trailing /), so the host a reader sees, the host
 *  computed from it and the host the device reaches are one string: an
 *  https:// on 443, a DNS name (no IP literal, no local, internationalised
 *  or single-label name), no credentials, query, fragment
 *  or escapes. It reads the name: what DNS answers for it is not known here,
 *  and TLS, which checks the server is the one so named, is what protects a
 *  request from another machine at that address. */
export function httpsUrlProblem(what: string, url: unknown): string | null {
  if (typeof url !== 'string' || !url) return `${what} is required`
  if (url.length > 120) return `${what} is over 120 characters`
  if (!/^[\x21-\x7e]+$/.test(url) || /["'<>\\^`{|}%]/.test(url)) {
    return `${what} holds a space, a quote, a backslash, a '%' or a character outside printable ASCII`
  }
  if (!url.startsWith('https://')) return `${what} must start with https:// — a device sends its credentials and reads its answers over TLS only`
  const authority = url.slice(8).split('/')[0]!
  if (authority.includes('@')) return `${what} must not hold a user name or password — a credential is device data`
  if (url.includes('?') || url.includes('#')) return `${what} must not hold a query or fragment — put it in an endpoint's path`
  if (authority.includes(':') || authority.includes('[')) return `${what} names a port or an IP address — a service is a public name on port 443`
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return `${what} '${url}' is not an absolute URL`
  }
  if (url.endsWith('/')) return `${what} must not end in / — an endpoint's path starts with one`
  if (u.href !== url && u.href !== `${url}/`) return `${what} must be written as the URL parser reads it: '${u.href.replace(/\/$/, '')}'`
  const host = u.hostname
  const labels = host.split('.')
  if (/^[0-9.]+$/.test(host) || /^(0x[0-9a-f]*|[0-9]+)$/i.test(labels.at(-1)!)) return `${what} names an IP address — a service is reached by its public name`
  if (labels.length < 2 || !labels.every((l) => /^(?!-)[a-z0-9-]{1,63}(?<!-)$/.test(l))) return `${what} must name a public host (labels of a-z, 0-9 and -, at least two)`
  if (labels.some((l) => l.startsWith('xn--'))) return `${what} names an internationalised host ('${host}'), which a reader cannot tell from another that looks the same — use the service's ASCII name`
  if (/\.local(?:host)?$/.test(host)) return `${what} names a local host — a service is a public one`
  if (!/^[a-z]{2,}$/.test(labels.at(-1)!)) return `${what} must end in a top-level domain, which is letters only`
  if (u.pathname.split('/').some((seg) => seg === '.' || seg === '..')) return `${what} holds a . or .. segment`
  return null
}

export function serviceHost(svc: Pick<ServiceFile, 'base_url'>): string {
  return new URL(svc.base_url).hostname
}

/** A JSON path the runtime reads: keys with `.`, indexes with `[n]`. */
function jsonPathProblem(what: string, p: unknown): string | null {
  if (typeof p !== 'string' || !p) return `${what} must be a JSON path like a.b[0].c`
  if (p.length > SERVICE_CAPS.jsonPathMax) return `${what} is over ${SERVICE_CAPS.jsonPathMax} characters`
  if (!/^(?:\[\d{1,4}\]|[^.[\]\s"\\]+)(?:\.[^.[\]\s"\\]+|\[\d{1,4}\])*$/.test(p)) {
    return `${what} '${p}' is not a path: keys separated by '.', array indexes as [n], no quotes or spaces`
  }
  const depth = (p.match(/\.|\[/g) ?? []).length + (p.startsWith('[') ? 0 : 1)
  if (depth > SERVICE_CAPS.jsonDepth - 1) return `${what} '${p}' is deeper than the reader's ${SERVICE_CAPS.jsonDepth - 1} levels`
  return null
}

function typeProblem(what: string, t: unknown): string | null {
  return (SERVICE_VALUE_TYPES as readonly unknown[]).includes(t) ? null : `${what} type must be one of ${SERVICE_VALUE_TYPES.join(', ')}`
}

export interface ServiceCheckOptions {
  origin: ServiceOrigin
  /** The directory name a catalog file sits in, which its id must equal. */
  dirName?: string
}

/** A service document read once: the service, as plain data this file made,
 *  or every problem with it. The one reader for catalog files and
 *  product-authored ones; what is generated is generated from its copy. */
export function readService(doc: unknown, opts: ServiceCheckOptions): { service: ServiceFile; problems: [] } | { service?: undefined; problems: string[] } {
  const copy = plainCopy(doc, DOCUMENT_CAPS)
  if (copy.problem !== undefined) return { problems: [copy.problem] }
  const own = copy.value
  if (isObj(own) && typeof own.id === 'string' && isObj(own.device_data) && own.device_data.namespace === undefined) {
    own.device_data.namespace = serviceNamespace(own.id, opts.origin)
  }
  try {
    const problems = [...characterProblems(copy.value), ...credentialProblems(copy.value), ...serviceProblems(copy.value, opts)]
    return problems.length > 0 ? { problems } : { service: copy.value as ServiceFile, problems: [] }
  } catch (e) {
    return { problems: [`${INTERNAL} ${(e as Error)?.message ?? String(e)}`] }
  }
}

/** Every problem with a service document; [] when it is sound. */
export function validateService(doc: unknown, opts: ServiceCheckOptions): string[] {
  return readService(doc, opts).problems
}

/** What readService reports for a document it could not check: a bug here,
 *  never a pass. */
export const INTERNAL = 'the service file could not be checked:'

/** obj[key] for an own key only: a name from a file never reaches a
 *  prototype (constructor, __proto__, toString). */
function own<T>(obj: unknown, key: unknown): T | undefined {
  return isObj(obj) && typeof key === 'string' && Object.hasOwn(obj, key) ? (obj[key] as T) : undefined
}

function serviceProblems(doc: unknown, opts: ServiceCheckOptions): string[] {
  const out: string[] = []
  if (!isObj(doc)) return ['a service file is a mapping (schema, id, name, base_url, auth, endpoints)']
  const s = doc as unknown as ServiceFile
  const known = ['schema', 'id', 'name', 'description', 'base_url', 'auth', 'device_data', 'headers', 'rate_limit', 'stop_retry_s', 'responses', 'endpoints', 'facts']
  for (const k of Object.keys(doc)) if (!known.includes(k)) out.push(`'${k}:' is not a service file key (known: ${known.join(', ')})`)
  if (s.schema !== SERVICE_SCHEMA) out.push(`schema must be '${SERVICE_SCHEMA}'${s.schema ? ` (got '${show(s.schema)}')` : ''}`)
  if (typeof s.id !== 'string' || !ID.test(s.id) || s.id.length > SERVICE_CAPS.idMax) {
    out.push(`id must be lowercase letters, digits and _, starting with a letter, at most ${SERVICE_CAPS.idMax} characters`)
  } else if (opts.dirName !== undefined && s.id !== opts.dirName) {
    out.push(`id '${s.id}' must equal its directory name '${opts.dirName}'`)
  }
  if (typeof s.name !== 'string' || !s.name.trim() || s.name.length > SERVICE_CAPS.nameMax) out.push(`name is required, at most ${SERVICE_CAPS.nameMax} characters`)
  else pushIf(out, textProblem('name', s.name))
  if (typeof s.description !== 'string' || !s.description.trim() || s.description.length > SERVICE_CAPS.descriptionMax) out.push(`description is required, at most ${SERVICE_CAPS.descriptionMax} characters`)
  else pushIf(out, textProblem('description', s.description))
  const urlBad = httpsUrlProblem('base_url', s.base_url)
  if (urlBad) out.push(urlBad)

  // Device data: the service's namespace, reserved by origin.
  const keys = new Set<string>()
  if (s.device_data !== undefined && !isObj(s.device_data)) out.push('device_data must be { namespace, keys }')
  else if (s.device_data !== undefined) {
    out.push(...checkDeviceDataDecl({ kind: 'service', device_data: s.device_data } as unknown as Block))
    const ns = (s.device_data as { namespace?: unknown }).namespace
    if (typeof s.id === 'string' && ns !== serviceNamespace(s.id, opts.origin)) {
      out.push(`device_data.namespace must be '${serviceNamespace(shown(s.id), opts.origin)}', which it is when left out: a service's device data is under its own id`)
    }
    for (const k of Object.keys(s.device_data)) if (!['namespace', 'keys'].includes(k)) out.push(`device_data.${k} is not a device_data key (namespace, keys)`)
    const ks = Array.isArray(s.device_data.keys) ? s.device_data.keys : []
    if (ks.length > SERVICE_CAPS.keys) out.push(`device_data has over ${SERVICE_CAPS.keys} keys`)
    for (const k of ks) {
      if (isObj(k) && typeof k.key === 'string') keys.add(k.key)
      if (isObj(k)) for (const f of Object.keys(k)) if (!DEVICE_KEY_FIELDS.includes(f)) out.push(`device_data key '${show(k.key)}': '${f}' is not one of ${DEVICE_KEY_FIELDS.join(', ')}`)
      if (isObj(k) && k.type === 'file') out.push(`device_data key '${show(k.key)}' is a file; a service reads strings`)
      if (isObj(k) && k.encoding !== 'string') out.push(`device_data key '${show(k.key)}' must have encoding: string — a service reads strings`)
    }
  }

  // auth: a type from the fixed set; the secret only ever a device data key.
  const a = s.auth
  let secretKey: string | undefined
  if (!isObj(a)) {
    out.push(`auth is required: { type: ${SERVICE_AUTH_TYPES.join(' | ')} , … }`)
  } else if (!(SERVICE_AUTH_TYPES as readonly unknown[]).includes(a.type)) {
    out.push(`auth.type must be one of ${SERVICE_AUTH_TYPES.join(', ')}`)
  } else {
    const allowed: Record<AuthType, string[]> = {
      none: ['type'],
      header: ['type', 'name', 'value'],
      query: ['type', 'name', 'value'],
      url_secret: ['type', 'value', 'after'],
      oauth2_pkce: ['type', 'authorize_url', 'token_url', 'scopes', 'client_id'],
      oauth2_device: ['type', 'device_authorization_url', 'token_url', 'scopes', 'client_id'],
    }
    for (const k of Object.keys(a)) if (!allowed[a.type].includes(k)) out.push(`auth.${k} does not apply to auth.type ${a.type}`)
    if (a.type === 'header' || a.type === 'query') {
      if (typeof a.name !== 'string' || !/^[A-Za-z0-9_.-]{1,40}$/.test(a.name)) out.push(`auth.name must be the ${a.type} name (letters, digits, '-', '_', '.')`)
      else if (a.type === 'header' && (RESERVED_HEADERS.test(a.name) || !/^[A-Za-z0-9-]+$/.test(a.name))) out.push(`auth.name '${a.name}' is not a header a credential may use (letters, digits and -; not Host, Content-Length, Transfer-Encoding or Connection)`)
    }
    if (a.type === 'header' || a.type === 'query' || a.type === 'url_secret') {
      const r = secretRefProblem('auth.value', a.value, keys)
      if (r.problem) out.push(r.problem)
      secretKey = r.key
      if (a.type === 'url_secret' && r.prefix) out.push('auth.value for url_secret is the key alone: "{key}"')
      if (a.after !== undefined && (typeof a.after !== 'string' || !/^\/[A-Za-z0-9._~\/-]{0,40}\/$/.test(a.after))) {
        out.push("auth.after must be a path like /webhooks/ — the part of a pasted URL the secret follows")
      }
    }
    if (OAUTH_TYPES.includes(a.type)) {
      for (const u of a.type === 'oauth2_pkce' ? ['authorize_url', 'token_url'] : ['device_authorization_url', 'token_url']) {
        const p = httpsUrlProblem(`auth.${u}`, (a as unknown as Record<string, unknown>)[u])
        if (p) out.push(p)
      }
      if (!Array.isArray(a.scopes) || !a.scopes.every((x) => typeof x === 'string' && /^[\x21-\x7e]{1,80}$/.test(x))) out.push('auth.scopes must be a list of scope names')
      const r = secretRefProblem('auth.client_id', a.client_id, keys)
      if (r.problem) out.push(r.problem)
      else if (r.prefix) out.push('auth.client_id is the key alone: "{key}"')
    }
  }
  // A key auth reads is a credential: it never ships a value.
  for (const k of isObj(s.device_data) && Array.isArray(s.device_data.keys) ? s.device_data.keys : []) {
    if (isObj(k) && k.key === secretKey && k.default !== undefined) out.push(`device_data key '${secretKey}' is the credential and may not have a default`)
  }

  if (s.headers !== undefined) {
    if (!isObj(s.headers)) out.push('headers must be a mapping of name: value')
    else {
      const hs = Object.entries(s.headers)
      if (hs.length > SERVICE_CAPS.headers) out.push(`headers: at most ${SERVICE_CAPS.headers}`)
      for (const [n, v] of hs) {
        if (!/^[A-Za-z0-9-]{1,40}$/.test(n)) out.push(`header name '${n}' must be letters, digits and '-'`)
        else if (RESERVED_HEADERS.test(n)) out.push(`header '${n}' is one the HTTP client writes itself`)
        else if (namesCredential(n)) out.push(`header '${n}' is named like a credential — use auth:, which reads it from device data at send time`)
        if (typeof v !== 'string' || !v || v.length > SERVICE_CAPS.headerChars || /[^\x20-\x7e]/.test(v)) {
          out.push(`header '${n}' must be a string of 1..${SERVICE_CAPS.headerChars} printable ASCII characters`)
        }
      }
    }
  }

  if (s.rate_limit !== undefined) {
    const e = isObj(s.rate_limit) ? Object.entries(s.rate_limit) : []
    if (e.length !== 1 || !Object.hasOwn(RATE_PERIODS, e[0]![0]) || !isInt(e[0]![1], 1, 1_000_000)) {
      out.push(`rate_limit is one of ${Object.keys(RATE_PERIODS).join(', ')}: <requests>`)
    }
  }
  if (s.stop_retry_s !== undefined && !isInt(s.stop_retry_s, 60, 86400)) out.push('stop_retry_s must be 60..86400')

  if (s.responses !== undefined) {
    if (!Array.isArray(s.responses)) out.push('responses must be a list of rules')
    else {
      if (s.responses.length > SERVICE_CAPS.rules) out.push(`responses: at most ${SERVICE_CAPS.rules} rules`)
      s.responses.forEach((r, i) => out.push(...ruleProblems(`responses[${i}]`, r)))
    }
  }

  // Endpoints.
  if (!isObj(s.endpoints) || Object.keys(s.endpoints).length === 0) {
    out.push('endpoints is required: name: { method, path, … }')
    return out
  }
  const eps = Object.entries(s.endpoints)
  if (eps.length > SERVICE_CAPS.endpoints) out.push(`endpoints: at most ${SERVICE_CAPS.endpoints}`)
  let tests = 0
  let durables = 0
  for (const [name, ep] of eps) {
    const at = `endpoints.${name}`
    const n = cName('endpoint', name)
    if (n) out.push(n)
    if (name.startsWith('on_') || name.endsWith('_cb') || name === 'init') {
      out.push(`endpoint '${name}' would clash with a generated name (on_*, *_cb, init)`)
    }
    if (!isObj(ep)) {
      out.push(`${at} must be a mapping`)
      continue
    }
    out.push(...endpointProblems(at, ep as ServiceEndpoint, { origin: opts.origin, base: urlBad ? null : basePath(s.base_url), auth: isObj(a) ? a.type : undefined }))
    if (ep.test === true) tests++
    if (isObj(ep.queue) && ep.queue.durable === true) durables++
  }
  if (tests !== 1) out.push(`exactly one endpoint must say test: true — it is what <id>-test calls at the console (${tests} do)`)
  if (durables > SERVICE_CAPS.durablePerService) out.push(`at most ${SERVICE_CAPS.durablePerService} endpoints may be durable (net_client has eight result handlers in all)`)

  if (s.facts !== undefined) {
    if (!isObj(s.facts)) out.push('facts must be a mapping of key: "one sentence"')
    else {
      for (const [k, v] of Object.entries(s.facts)) {
        if (!/^[a-z][a-z0-9_]*$/.test(k)) out.push(`facts key '${k}' must be snake_case`)
        if (typeof v !== 'string' || !v.trim() || v.length > SERVICE_CAPS.factMax) out.push(`facts.${k} must be one sentence of at most ${SERVICE_CAPS.factMax} characters`)
        else pushIf(out, textProblem(`facts.${k}`, v))
      }
    }
  }
  return out
}

function secretRefProblem(what: string, v: unknown, keys: Set<string>): { problem: string; prefix?: undefined; key?: undefined } | { problem?: undefined; prefix: string; key: string } {
  if (typeof v !== 'string' || (v.match(PLACEHOLDER) ?? []).length !== 1) return { problem: `${what} must hold exactly one {key}, a device data key — a credential is never written into a service file` }
  const m = CREDENTIAL.exec(v)
  if (!m) return { problem: `${what} must be "{key}", or one short word of up to 15 letters before it ("Bearer {token}"), with at most one space between and nothing else` }
  if (!keys.has(m[2]!)) return { problem: `${what} names {${m[2]}}, which is not one of device_data's keys` }
  return { prefix: m[1] ?? '', key: m[2]! }
}

function ruleProblems(at: string, r: unknown): string[] {
  const out: string[] = []
  if (!isObj(r)) return [`${at} must be a mapping { status?, body?, verdict, retry_after? }`]
  for (const k of Object.keys(r)) if (!['status', 'body', 'verdict', 'retry_after'].includes(k)) out.push(`${at}.${k} is not a rule key`)
  if (r.status === undefined && r.body === undefined) out.push(`${at} must match on status, body or both`)
  if (r.status !== undefined && !statusRange(r.status)) out.push(`${at}.status must be a status (429), a range ([500, 599]) or a class ('4xx')`)
  if (r.body !== undefined && (typeof r.body !== 'string' || !r.body || r.body.length > SERVICE_CAPS.ruleBodyMax)) {
    out.push(`${at}.body must be a substring of 1..${SERVICE_CAPS.ruleBodyMax} characters`)
  }
  if (!(SERVICE_VERDICTS as readonly unknown[]).includes(r.verdict)) out.push(`${at}.verdict must be one of ${SERVICE_VERDICTS.join(', ')}`)
  if (r.retry_after !== undefined) {
    if (isObj(r.retry_after)) {
      const p = jsonPathProblem(`${at}.retry_after.path`, r.retry_after.path)
      if (p) out.push(p)
      if (Object.keys(r.retry_after).length !== 1) out.push(`${at}.retry_after is { path: … } or a number of seconds`)
    } else if (!isInt(r.retry_after, 1, 86400)) {
      out.push(`${at}.retry_after is seconds (1..86400) or { path: <where the answer says it> }`)
    }
    if (r.verdict === 'drop') out.push(`${at}.retry_after applies to retry and stop`)
  }
  return out
}

export function statusRange(s: unknown): [number, number] | null {
  if (isInt(s, 100, 599)) return [s, s]
  if (Array.isArray(s) && s.length === 2 && isInt(s[0], 100, 599) && isInt(s[1], 100, 599) && s[0] <= s[1]) return [s[0], s[1]]
  if (typeof s === 'string' && /^[1-5]xx$/.test(s)) {
    const c = Number(s[0]) * 100
    return [c, c + 99]
  }
  return null
}

/** Bytes a scalar argument takes as text at most (service_client prints
 *  it): bool "false", an i64's 20 digits, a float's "%.9g". */
const NUMBER_TEXT_MAX = 24
/** A string argument's worst growth: percent-encoding in a URL takes a byte
 *  to 3, JSON escaping a control byte or invalid UTF-8 to 6 (\u00XX, \ufffd). */
const URL_GROWTH = 3
const JSON_GROWTH = 6
/** The Content-Type a body is sent with; a durable record keeps it. */
const BODY_CONTENT_TYPE = 'application/json'

/** Size and alignment of each value in a result struct (ILP32 and LP64
 *  alike: an int64_t aligns to 8 on Xtensa and RISC-V too). */
const C_SIZE: Record<string, [number, number]> = {
  bool: [1, 1], u8: [1, 1], u32: [4, 4], i64: [8, 8], float: [4, 4],
}

/** sizeof the result struct the converter writes for these fields: int
 *  http_status, the values in order, then a bool has_ per value. The
 *  generated source asserts it, so a wrong figure fails the build. */
export function resultSize(fields: ReadonlyArray<[string, ServiceExtract]>): number {
  let off = 4
  let align = 4
  const put = (size: number, a: number) => {
    off = Math.ceil(off / a) * a + size
    align = Math.max(align, a)
  }
  for (const [, f] of fields) {
    if (f.type === 'string') put((isInt(f.max, 0, 65535) ? f.max : 0) + 1, 1)
    else {
      const [size, a] = own<[number, number]>(C_SIZE, f.type) ?? [8, 8]
      put(size, a)
    }
  }
  for (let i = 0; i < fields.length; i++) put(1, 1)
  return Math.ceil(off / align) * align
}

function argOf(ep: ServiceEndpoint, n: string): ServiceArg | undefined {
  const a = own<ServiceArg>(ep.args, n)
  return isObj(a) ? a : undefined
}

/** The most bytes an argument takes as sent, each of a string's grown. */
function argBytes(a: ServiceArg | undefined, growth: number): number {
  if (a?.type !== 'string') return NUMBER_TEXT_MAX
  return isInt(a.max, 0, SERVICE_CAPS.bodyArgMax) ? growth * a.max : 0
}

/** The longest path an endpoint's arguments can build, percent-encoded. */
function longestPath(ep: ServiceEndpoint): number {
  let n = Buffer.byteLength(ep.path.replace(PLACEHOLDER, ''))
  for (const m of ep.path.matchAll(PLACEHOLDER)) n += argBytes(argOf(ep, m[1]!), URL_GROWTH)
  return n
}

/** base_url's path as sent: '' for a host alone. */
function basePath(baseUrl: string): string {
  return new URL(baseUrl).pathname.replace(/^\/$/, '')
}

interface EndpointContext {
  origin: ServiceOrigin
  /** base_url's path as sent ('' for a host alone); null when base_url is bad. */
  base: string | null
  auth: unknown
}

function endpointProblems(at: string, ep: ServiceEndpoint, cx: EndpointContext): string[] {
  const out: string[] = []
  const known = ['description', 'method', 'path', 'args', 'body', 'extract', 'response_max', 'queue', 'test', 'fixture']
  for (const k of Object.keys(ep)) if (!known.includes(k)) out.push(`${at}.${k} is not an endpoint key (known: ${known.join(', ')})`)
  if (!(SERVICE_METHODS as readonly unknown[]).includes(ep.method)) out.push(`${at}.method must be one of ${SERVICE_METHODS.join(', ')}`)
  if (ep.description !== undefined && (typeof ep.description !== 'string' || ep.description.length > SERVICE_CAPS.endpointDescriptionMax)) out.push(`${at}.description: at most ${SERVICE_CAPS.endpointDescriptionMax} characters`)
  else if (ep.description !== undefined) pushIf(out, textProblem(`${at}.description`, ep.description))

  // args: flat, typed, named like C parameters.
  const args = ep.args ?? {}
  if (!isObj(args)) out.push(`${at}.args must be a mapping of name: { type, max? }`)
  const argNames = isObj(args) ? Object.keys(args) : []
  const arg = (n: string): ServiceArg | undefined => argOf(ep, n)
  if (argNames.length > SERVICE_CAPS.args) out.push(`${at}: at most ${SERVICE_CAPS.args} args`)
  for (const [n, a] of isObj(args) ? Object.entries(args) : []) {
    const p = cName(`${at} arg`, n, 24)
    if (p) out.push(p)
    if (!isObj(a)) {
      out.push(`${at}.args.${n} must be { type, max? } — args are flat values, never objects or lists`)
      continue
    }
    for (const k of Object.keys(a)) if (!['type', 'max', 'description'].includes(k)) out.push(`${at}.args.${n}.${k} is not an arg key`)
    if (a.description !== undefined) pushIf(out, typeof a.description === 'string' ? textProblem(`${at}.args.${n}.description`, a.description) : `${at}.args.${n}.description must be text`)
    const t = typeProblem(`${at}.args.${n}`, a.type)
    if (t) out.push(t)
    if (a.type === 'string' && !isInt(a.max, 1, SERVICE_CAPS.bodyArgMax)) out.push(`${at}.args.${n}: a string arg needs max (bytes, 1..${SERVICE_CAPS.bodyArgMax}); a longer value is refused at the call`)
    if (a.type !== 'string' && a.max !== undefined) out.push(`${at}.args.${n}: max applies to strings`)
  }

  // path: a literal with {arg} placeholders, the only place args reach the URL.
  const pathArgs = new Set<string>()
  let pathWorst = 0
  if (typeof ep.path !== 'string' || !(ep.path.startsWith('/') || ep.path.startsWith('?')) || ep.path.length > SERVICE_CAPS.pathMax) {
    out.push(`${at}.path must start with / (or ? for a query on base_url alone), at most ${SERVICE_CAPS.pathMax} characters`)
  } else {
    const literal = ep.path.replace(PLACEHOLDER, '')
    if (/[^A-Za-z0-9\-._~\/?&=%:@!$'()*+,;]/.test(literal)) out.push(`${at}.path has a character a URL path cannot hold as is (space, quote, #, braces…)`)
    if (/%(?![0-9A-Fa-f]{2})/.test(literal)) out.push(`${at}.path has a '%' that is not an escape`)
    const [pathPart, query] = [ep.path.split('?')[0]!, ep.path.includes('?') ? ep.path.slice(ep.path.indexOf('?') + 1) : '']
    if (pathPart.split('/').some((seg) => seg === '.' || seg === '..')) out.push(`${at}.path holds a . or .. segment, which names another resource`)
    // An argument beside one could complete such a segment; a '.' needs no escape.
    if (/%2e/i.test(pathPart)) out.push(`${at}.path escapes a '.' — write it as it is`)
    for (const pair of query.split('&')) {
      const name = pair.split('=')[0]!
      if (name && namesCredential(name.replace(PLACEHOLDER, ''))) {
        out.push(`${at}.path has a query parameter '${name}' named like a credential — a credential is auth: { type: query }, read from device data at send time`)
      }
    }
    pathWorst = longestPath(ep)
    for (const m of ep.path.matchAll(PLACEHOLDER)) {
      const n = m[1]!
      if (!argNames.includes(n)) out.push(`${at}.path names {${n}}, which is not one of its args`)
      else if (pathArgs.has(n)) out.push(`${at}.path names {${n}} twice`)
      pathArgs.add(n)
      const a = arg(n)
      if (a?.type === 'string' && typeof a.max === 'number' && a.max > SERVICE_CAPS.pathArgMax) out.push(`${at}.args.${n} is in the path, where max is at most ${SERVICE_CAPS.pathArgMax}`)
    }
    // The URL net_client sends: base path, credential, path; it drops a
    // longer one, so no call may be able to build it.
    const room = cx.auth === 'query' || cx.auth === 'url_secret' ? SERVICE_CAPS.urlCredentialRoom : 0
    if (cx.base !== null && Buffer.byteLength(cx.base) + room + pathWorst > SERVICE_CAPS.targetMax) {
      out.push(`${at}: its URL after the host can reach ${Buffer.byteLength(cx.base) + room + pathWorst} bytes${room ? ` (${room} kept for the credential)` : ''}, over net_client's ${SERVICE_CAPS.targetMax} — lower the path args' max`)
    }
  }

  // body: flat JSON from args.
  const bodyArgs = new Set<string>()
  let bodyWorst = 0
  if (ep.body !== undefined) {
    if (ep.method === 'GET') out.push(`${at}.body: a GET sends no body`)
    if (!isObj(ep.body) || Object.keys(ep.body).length === 0) out.push(`${at}.body must be a mapping of key: "{arg}"`)
    else {
      const members = Object.entries(ep.body)
      if (members.length > 16) out.push(`${at}.body: at most 16 members`)
      bodyWorst = 2 + members.length - 1
      for (const [k, v] of members) {
        if (!k || k.length > 40 || /[\x00-\x1f"\\]/.test(k)) out.push(`${at}.body key '${k}' must be 1..40 plain characters`)
        bodyWorst += Buffer.byteLength(k) + 3
        const n = typeof v === 'string' ? /^\{([^{}]*)\}$/.exec(v)?.[1] : undefined
        if (n === undefined) {
          out.push(`${at}.body.${k} must be "{arg}" alone — the body is flat and its values are arguments`)
          continue
        }
        if (!argNames.includes(n)) out.push(`${at}.body.${k} names {${n}}, which is not one of its args`)
        bodyArgs.add(n)
        bodyWorst += argBytes(arg(n), JSON_GROWTH) + (arg(n)?.type === 'string' ? 2 : 0)
      }
    }
  }
  for (const n of argNames) if (!pathArgs.has(n) && !bodyArgs.has(n)) out.push(`${at}.args.${n} is not used in the path or the body`)

  // extract: few values at fixed paths, capped.
  const fields = ep.extract ?? {}
  if (!isObj(fields)) out.push(`${at}.extract must be a mapping of name: { path, type, max? }`)
  const fe = isObj(fields) ? Object.entries(fields) : []
  if (fe.length > SERVICE_CAPS.extract) out.push(`${at}: at most ${SERVICE_CAPS.extract} extracted values`)
  for (const [n, f] of fe) {
    const p = cName(`${at} extract`, n, 24)
    if (p) out.push(p)
    if (C_KEYWORDS.has(n)) out.push(`${at} extract '${n}' is a C or C++ keyword`)
    if (n === 'http_status' || n.startsWith('has_')) out.push(`${at} extract '${n}': http_status and has_* are the result's own members`)
    if (!isObj(f)) {
      out.push(`${at}.extract.${n} must be { path, type, max? }`)
      continue
    }
    for (const k of Object.keys(f)) if (!['path', 'type', 'max', 'description'].includes(k)) out.push(`${at}.extract.${n}.${k} is not an extract key`)
    if (f.description !== undefined) pushIf(out, typeof f.description === 'string' ? textProblem(`${at}.extract.${n}.description`, f.description) : `${at}.extract.${n}.description must be text`)
    const jp = jsonPathProblem(`${at}.extract.${n}.path`, f.path)
    if (jp) out.push(jp)
    const t = typeProblem(`${at}.extract.${n}`, f.type)
    if (t) out.push(t)
    if (f.type === 'string') {
      if (!isInt(f.max, 1, SERVICE_CAPS.extractStringMax)) out.push(`${at}.extract.${n}: a string needs max (bytes, 1..${SERVICE_CAPS.extractStringMax}); a longer value is cut at a whole character`)
    } else if (f.max !== undefined) out.push(`${at}.extract.${n}: max applies to strings`)
  }
  const size = resultSize(fe.filter((x): x is [string, ServiceExtract] => isObj(x[1])))
  if (size > SERVICE_CAPS.resultBytes) out.push(`${at}: the result is ${size} bytes, over ${SERVICE_CAPS.resultBytes} — read fewer or shorter strings`)

  if (ep.response_max !== undefined && !isInt(ep.response_max, SERVICE_CAPS.responseMin, SERVICE_CAPS.responseMax)) {
    out.push(`${at}.response_max must be ${SERVICE_CAPS.responseMin}..${SERVICE_CAPS.responseMax} bytes`)
  }
  if (ep.test !== undefined && typeof ep.test !== 'boolean') out.push(`${at}.test must be true or false`)

  const q = ep.queue
  if (q !== undefined) {
    if (!isObj(q)) out.push(`${at}.queue must be { durable? }`)
    else {
      for (const k of Object.keys(q)) if (k !== 'durable') out.push(`${at}.queue.${k} is not a queue key`)
      if (q.durable !== undefined && typeof q.durable !== 'boolean') out.push(`${at}.queue.durable must be true or false`)
      if (q.durable === true) {
        // net_client keeps path + content type + body; every value within
        // its max fits, escaping included, or the file is refused here.
        const kept = pathWorst + (ep.body !== undefined ? BODY_CONTENT_TYPE.length : 0) + bodyWorst
        if (kept > SERVICE_CAPS.durableBytes) {
          out.push(`${at}: a durable call is kept on flash in ${SERVICE_CAPS.durableBytes} bytes, and these args can reach ${kept} (a string arg counts ${JSON_GROWTH}x its max in a body, ${URL_GROWTH}x in a path) — lower their max`)
        }
      }
    }
  }

  const fx = ep.fixture
  if (fx !== undefined) {
    if (!isObj(fx)) out.push(`${at}.fixture must be { status, body }`)
    else {
      for (const k of Object.keys(fx)) if (!['status', 'body', 'file'].includes(k)) out.push(`${at}.fixture.${k} is not a fixture key`)
      if (!isInt(fx.status, 100, 599)) out.push(`${at}.fixture.status must be an HTTP status`)
      if (fx.file !== undefined) {
        out.push(cx.origin === 'catalog'
          ? `${at}.fixture.file '${show(fx.file)}' could not be read: it is a file in the service's own directory, at most ${SERVICE_CAPS.fixtureMax} bytes, in place of body`
          : `${at}.fixture.file: only a catalog service names a fixture file — give the answer as body`)
      }
      if (fx.body !== undefined && typeof fx.body !== 'string') out.push(`${at}.fixture.body must be a string`)
      const len = typeof fx.body === 'string' ? Buffer.byteLength(fx.body) : 0
      if (len > SERVICE_CAPS.fixtureMax) out.push(`${at}.fixture.body is ${len} bytes, over ${SERVICE_CAPS.fixtureMax} — it is kept in flash`)
    }
  }
  return out
}

/* ── a product's services ─────────────────────────────────────────────── */

export function serviceIdOf(blockId: string): string | null {
  return blockId.startsWith(SERVICE_BLOCK_PREFIX) ? blockId.slice(SERVICE_BLOCK_PREFIX.length) : null
}

/** The product with each `services:` entry as an instance of
 *  `services/<id>`, after the ones it lists (a service's init only registers
 *  it). One already listed as an instance is not added twice. */
export function withServices(product: Product): Product {
  const ids = (product as { services?: unknown }).services
  if (!Array.isArray(ids) || ids.length === 0) return product
  const instances = [...(product.instances ?? [])]
  const listed = new Set(instances.map((i) => i.block))
  for (const id of ids) {
    if (typeof id !== 'string') continue
    const block = `${SERVICE_BLOCK_PREFIX}${id}`
    if (listed.has(block)) continue
    listed.add(block)
    instances.push({ block, prefix: id.toUpperCase(), cfg: {} } as Instance)
  }
  return { ...product, instances }
}

/** What each instance of a block registers with net_client, a service aside
 *  (one destination, and a handler per durable endpoint). A product over
 *  net_client's tables builds, and what registers last never sends. */
export const NET_CLIENT_USE: Readonly<Record<string, { destinations: number; handlers: number }>> = {
  'behaviors/service_client': { destinations: 0, handlers: 1 },
  'behaviors/telegram_notify': { destinations: 1, handlers: 3 },
  'behaviors/webhook_post': { destinations: 1, handlers: 1 },
  'behaviors/http_json_poll': { destinations: 1, handlers: 1 },
}

/** Why a product cannot register everything it composes with net_client. */
function netClientProblems(product: Product, services: readonly ServiceFile[]): string[] {
  const users = [
    ...(product.instances ?? []).flatMap((i) => {
      const use = Object.hasOwn(NET_CLIENT_USE, i.block) ? NET_CLIENT_USE[i.block] : undefined
      return use ? [{ name: `${i.block} (${i.prefix})`, ...use }] : []
    }),
    ...services.map((svc) => ({
      name: `${SERVICE_BLOCK_PREFIX}${svc.id}`,
      destinations: 1,
      handlers: Object.values(svc.endpoints).filter((e) => e.queue?.durable === true).length,
    })),
  ]
  const over = (what: 'destinations' | 'handlers', called: string, max: number): string[] => {
    const takers = users.filter((u) => u[what] > 0)
    const n = takers.reduce((sum, u) => sum + u[what], 0)
    if (n <= max) return []
    const list = takers.map((u) => (u[what] > 1 ? `${u.name} takes ${u[what]}` : u.name)).join(', ')
    return [`${n} ${called}, over the ${max} net_client has: ${list} — drop some, what registers last would never send`]
  }
  return [
    ...over('destinations', 'net_client destinations', SERVICE_CAPS.netClientDestinations),
    ...over('handlers', 'net_client result handlers', SERVICE_CAPS.netClientHandlers),
  ]
}

/** The services a product's instances compose, each once. */
function composedServices(product: Product, blocks: ReadonlyMap<string, Block>): ServiceFile[] {
  return [...new Set((product.instances ?? []).map((i) => i.block))].flatMap((b) => {
    const svc = blocks.get(b)?.service
    return svc ? [svc] : []
  })
}

/** What is wrong with a product's services, on the product as composed
 *  (its `services:` list, required blocks and defaults added): the list, and
 *  the services it composes against net_client's tables and each other. The
 *  validator and the generator both call it, on the same composition. */
export function productServiceProblems(product: Product, blocks: ReadonlyMap<string, Block>): string[] {
  const out: string[] = []
  const ids = (product as { services?: unknown }).services
  if (ids !== undefined && (!Array.isArray(ids) || !ids.every((x) => typeof x === 'string'))) {
    out.push('services: must be a list of service ids')
  }
  for (const id of Array.isArray(ids) ? ids : []) {
    if (typeof id === 'string' && !blocks.has(`${SERVICE_BLOCK_PREFIX}${id}`)) {
      out.push(`services: '${id}' is not a catalog service (code_blocks/services/) or one the product supplies`)
    }
  }
  for (const inst of product.instances ?? []) {
    const block = blocks.get(inst.block)
    if (block?.kind !== 'service') continue
    const cfg = Object.keys(inst.cfg ?? {})
    if (cfg.length > 0) out.push(`${inst.block} takes no cfg, and is given ${cfg.join(', ')}`)
    if (block.service_problems) out.push(`${inst.block} is not a valid service file: ${block.service_problems.join('; ')}`)
  }
  const services = composedServices(product, blocks)
  out.push(...netClientProblems(product, services))
  for (const svc of services) {
    for (const other of services) {
      if (other !== svc && other.id.startsWith(`${svc.id}_`)) {
        out.push(`services '${svc.id}' and '${other.id}' cannot share a product: one id followed by _ starts the other, so their generated names could meet`)
      }
    }
    if (OAUTH_TYPES.includes(svc.auth.type)) {
      out.push(`services/${svc.id} signs in with ${svc.auth.type}, which needs behaviors/oauth_client — not in the catalog yet, so the product cannot be generated`)
    }
  }
  // net_client keys destinations and result handlers by id: a service's
  // destination is its id, a durable endpoint's handler durableHandlerId().
  const claimed = new Map<string, string>()
  for (const b of new Set((product.instances ?? []).map((i) => i.block))) {
    for (const nid of blocks.get(b)?.net_client_ids ?? []) claimed.set(nid, b)
  }
  const handlers = new Map<string, string>()
  for (const svc of services) {
    const owner = claimed.get(svc.id)
    if (owner) out.push(`services/${svc.id}: '${svc.id}' is a net_client id ${owner} already uses — rename the service`)
    for (const [n, e] of Object.entries(svc.endpoints)) {
      if (e.queue?.durable !== true) continue
      const h = durableHandlerId(svc.id, n)
      const o = claimed.get(h) ?? handlers.get(h)
      if (o) out.push(`services/${svc.id} ${n}: its result handler '${h}' is one ${o} already uses — rename the endpoint`)
      handlers.set(h, `services/${svc.id}`)
    }
  }
  return out
}

/** The hosts a product's services reach, in order. */
export function serviceHosts(blocks: Iterable<Block>): string[] {
  const out: string[] = []
  for (const b of blocks) {
    if (!b.service) continue
    const h = serviceHost(b.service)
    if (!out.includes(h)) out.push(h)
  }
  return out
}

/** A validated service as the block the engine composes: it requires
 *  behaviors/service_client, brings its device data, and registers itself in
 *  its logic_init. Its sources are generated (serviceSources). */
export function serviceBlock(svc: ServiceFile, origin: ServiceOrigin): Block {
  return {
    id: `${SERVICE_BLOCK_PREFIX}${svc.id}`,
    kind: 'service',
    description: svc.description,
    singleton: true,
    needs_internet: true,
    requires_blocks: ['behaviors/service_client'],
    ...(svc.device_data ? { device_data: svc.device_data } : {}),
    ...(svc.facts ? { facts: svc.facts } : {}),
    slots: {
      logic_includes: `#include "${serviceFileStem(svc.id)}.h"`,
      logic_init: `{\n    esp_err_t err = ${serviceSymbolPrefix(svc.id)}init();\n    if (err != ESP_OK) ESP_LOGE(TAG, "${svc.id}: %s - it will not be reached", esp_err_to_name(err));\n}`,
    },
    service: svc,
    service_origin: origin,
  }
}

/** Read one document into its block, or throw naming every problem. */
export function serviceBlockOf(doc: unknown, opts: ServiceCheckOptions, where: string): Block {
  const r = readService(doc, opts)
  if (!r.service) throw new Error(`${where} is not a valid service file:\n  - ${r.problems.join('\n  - ')}`)
  return serviceBlock(r.service, opts.origin)
}

/** The documents a host passes as a product's own services, as plain data. */
export interface ServiceDocuments {
  docs: ReadonlyArray<{ id: string; doc: unknown }>
  problems: string[]
}

export function readServiceDocuments(given: unknown): ServiceDocuments {
  if (given === undefined || given === null) return { docs: [], problems: [] }
  const copy = plainCopy(given)
  if (copy.problem !== undefined) return { docs: [], problems: [`the product's own services: ${copy.problem}`] }
  if (!Array.isArray(copy.value)) return { docs: [], problems: ["the product's own services must be a list of service documents"] }
  return { docs: copy.value.map((doc, i) => ({ id: isObj(doc) && typeof doc.id === 'string' ? doc.id : `#${i + 1}`, doc })), problems: [] }
}

/** The product's own service documents, resolved against the catalog: one
 *  whose id the catalog has loses to the catalog's, is reported once as a
 *  warning and is not validated; every other is validated as a product's.
 *  `byId` holds the ones the product composes. The validator and the
 *  generator both resolve through this. */
export function resolveOwnServices(
  given: ServiceDocuments,
  inCatalog: (id: string) => boolean,
): { byId: Map<string, ServiceFile>; problems: string[]; warnings: string[] } {
  const byId = new Map<string, ServiceFile>()
  const seen = new Set<string>()
  const problems: string[] = [...given.problems]
  const warnings: string[] = []
  for (const { id, doc } of given.docs) {
    if (seen.has(id)) {
      problems.push(`service '${shown(id)}' is given twice`)
      continue
    }
    seen.add(id)
    if (ID.test(id) && inCatalog(id)) {
      warnings.push(`the product's own service '${id}' is not used: the catalog has a service of that id, which wins`)
      continue
    }
    const own = readService(doc, { origin: 'product' })
    for (const p of own.problems) problems.push(`service '${shown(id)}': ${p}`)
    if (own.service) byId.set(id, own.service)
  }
  return { byId, problems, warnings }
}

/* ── the converter: a service → zc_svc_<id>.h / .c ───────────────────── */

const C_TYPE: Record<ServiceValueType, string> = {
  bool: 'bool', u8: 'uint8_t', u32: 'uint32_t', i64: 'int64_t', float: 'float', string: 'char',
}
const C_ENUM: Record<ServiceValueType, string> = {
  bool: 'SERVICE_BOOL', u8: 'SERVICE_U8', u32: 'SERVICE_U32', i64: 'SERVICE_I64', float: 'SERVICE_FLOAT', string: 'SERVICE_STRING',
}
const ARG_MEMBER: Record<ServiceValueType, string> = {
  bool: 'b', u8: 'u', u32: 'u', i64: 'l', float: 'f', string: 's',
}
const ARG_PARAM: Record<ServiceValueType, string> = {
  bool: 'bool', u8: 'uint8_t', u32: 'uint32_t', i64: 'int64_t', float: 'float', string: 'const char *',
}

/** A C string literal; anything outside printable ASCII escaped, and no `?`
 *  directly after another, so no trigraph forms. */
export function cString(s: string): string {
  let out = '"'
  for (const b of Buffer.from(s, 'utf8')) {
    if (b === 0x22) out += '\\"'
    else if (b === 0x5c) out += '\\\\'
    else if (b === 0x0a) out += '\\n'
    else if (b >= 0x20 && b < 0x7f) out += String.fromCharCode(b)
    else out += `\\${b.toString(8).padStart(3, '0')}`
  }
  return `${out.replace(/\?(?=\?)/g, '?""')}"`
}

/** One C string literal per line of at most ~100 characters, for long text. */
function cStringLines(s: string, indent: string): string {
  if (s.length <= 100) return cString(s)
  const parts: string[] = []
  for (let i = 0; i < s.length;) {
    let j = Math.min(s.length, i + 100)
    // never split a UTF-16 surrogate pair
    if (j < s.length && /[\ud800-\udbff]/.test(s[j - 1]!)) j++
    parts.push(cString(s.slice(i, j)))
    i = j
  }
  return parts.join(`\n${indent}`)
}

/** A durable endpoint's handler id: stable whatever else the file holds,
 *  so a call kept on flash finds its handler after an update. */
export function durableHandlerId(serviceId: string, endpoint: string): string {
  let h = 0x811c9dc5
  for (const b of Buffer.from(`${serviceId}/${endpoint}`)) {
    h ^= b
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return `${serviceId.slice(0, 6)}.${h.toString(16).padStart(8, '0')}`
}

/** What every external name a service generates starts with. Nothing else
 *  in a tree may define a name under zc_svc_ (scripts/check.py), and no
 *  composed service's id starts with another's followed by _
 *  (productServiceProblems), so two services never generate one name. */
export function serviceSymbolPrefix(serviceId: string): string {
  return `zc_svc_${serviceId}_`
}

/** The generated header and source, without their extension. */
export function serviceFileStem(serviceId: string): string {
  return `zc_svc_${serviceId}`
}

export function testCommandName(serviceId: string): string {
  return `${serviceId.replace(/_/g, '-')}-test`
}

function rateInterval(r: Record<string, number> | undefined): number {
  if (!r) return 0
  const [k, n] = Object.entries(r)[0]!
  return Math.ceil(RATE_PERIODS[k]! / n)
}

function fixturePath(p: string): string {
  return p.replace(PLACEHOLDER, '*')
}

export interface ServiceSources {
  header: { name: string; content: string }
  source: { name: string; content: string }
}

/** The generated header and source for a validated service. Throws for a
 *  service whose auth this engine cannot generate yet. */
export function serviceSources(document: ServiceFile): ServiceSources {
  // The namespace says which origin's rules it was read under.
  if (isObj((document as { device_data?: unknown })?.device_data) && document.device_data!.namespace === undefined) {
    throw new Error('not a valid service file:\n  - device_data has no namespace: read the document first (readService), which gives it the one of its origin')
  }
  const asCatalog = readService(document, { origin: 'catalog' })
  const { service: svc, problems } = asCatalog.service ? asCatalog : readService(document, { origin: 'product' })
  if (!svc) throw new Error(`not a valid service file:\n  - ${problems.join('\n  - ')}`)
  if (OAUTH_TYPES.includes(svc.auth.type)) {
    throw new Error(
      `services/${svc.id} signs in with ${svc.auth.type}, which needs behaviors/oauth_client — not in the catalog yet. ` +
      'The file is valid and kept; a product can compose it once oauth_client exists. Until then pick a service with a key or token.',
    )
  }
  const id = svc.id
  const pre = serviceSymbolPrefix(id)
  const stem = serviceFileStem(id)
  const eps = Object.entries(svc.endpoints)
  const h: string[] = []
  const c: string[] = []
  const banner = `/* GENERATED from services/${id} (${SERVICE_SCHEMA}) by the firmware engine — do not edit:
 * it is rewritten on every generate. The contract is SERVICE_SPEC.md. */`
  h.push(banner, '#pragma once', '', '#include <stdbool.h>', '#include <stdint.h>', '#include <esp_err.h>', '',
    '#ifdef __cplusplus', 'extern "C" {', '#endif', '')
  c.push(banner, '#include <stddef.h>', `#include "${stem}.h"`, '#include "service_client.h"', '',
    'static service_state_t zc__state;', '')

  for (const [i, [name, ep]] of eps.entries()) {
    const T = `${pre}${name}_t`
    const CB = `${pre}${name}_cb_t`
    const fields = Object.entries(ep.extract ?? {})
    const args = Object.entries(ep.args ?? {})
    const durable = ep.queue?.durable === true
    h.push(`/* ${name}: ${ep.method} */`)
    h.push('typedef struct {', '    int http_status;          /* 0: no answer */')
    for (const [f, x] of fields) h.push(x.type === 'string' ? `    char ${f}[${(x.max ?? 0) + 1}];` : `    ${C_TYPE[x.type]} ${f};`)
    for (const [f] of fields) h.push(`    bool has_${f};`)
    h.push(`} ${T};`)
    h.push(`typedef void (*${CB})(esp_err_t err, const ${T} *r, void *ctx);`)
    const params = args.map(([n, a]) => `${ARG_PARAM[a.type]}${a.type === 'string' ? '' : ' '}arg_${n}`)
    if (durable) {
      h.push(`/* Kept on flash until delivered; the result goes to ${pre}on_${name}(). */`)
      h.push(`esp_err_t ${pre}${name}(${params.join(', ') || 'void'});`)
      h.push(`void ${pre}on_${name}(${CB} cb, void *ctx);`, '')
    } else {
      h.push(`esp_err_t ${pre}${name}(${[...params, `${CB} cb`, 'void *ctx'].join(', ')});`, '')
    }

    const own = (kind: string) => `zc__${kind}_${name}`
    // The callback crosses service_client as service_fn_t through a union,
    // which no compiler reads as an incompatible function cast.
    c.push(`typedef union { service_fn_t fn; ${CB} cb; } ${own('fn_t')};`)
    c.push(`static void ${own('deliver')}(service_fn_t cb, esp_err_t err, const void *r, void *ctx)`, '{',
      `    ${own('fn_t')} zc__fn = { .fn = cb };`, `    zc__fn.cb(err, (const ${T} *)r, ctx);`, '}')
    if (args.length) {
      c.push(`static const service_arg_t ${own('args')}[] = {`)
      for (const [n, a] of args) c.push(`    { ${cString(n)}, ${C_ENUM[a.type]}, ${a.type === 'string' ? a.max : 0} },`)
      c.push('};')
    }
    const argIndex = new Map(args.map(([n], k) => [n, k]))
    const body = Object.entries(ep.body ?? {})
    if (body.length) {
      c.push(`static const service_body_t ${own('body')}[] = {`)
      for (const [k, v] of body) c.push(`    { ${cString(k)}, ${argIndex.get(v.slice(1, -1))} },`)
      c.push('};')
    }
    if (fields.length) {
      c.push(`static const service_extract_t ${own('extract')}[] = {`)
      for (const [f, x] of fields) {
        c.push(`    { ${cString(f)}, ${cString(x.path)}, ${C_ENUM[x.type]}, offsetof(${T}, ${f}), offsetof(${T}, has_${f}), ${x.type === 'string' ? (x.max ?? 0) + 1 : 0} },`)
      }
      c.push('};')
    }
    c.push(`static const ${T} ${own('empty')} = { 0 };`)
    c.push(`_Static_assert(sizeof(${T}) == ${resultSize(fields)}, "the engine sizes the result as the compiler does");`)
    if (durable) c.push(`static service_hook_t ${own('hook')};`)
    c.push('')

    // The call wrapper.
    if (durable) c.push(`esp_err_t ${pre}${name}(${params.join(', ') || 'void'})`)
    else c.push(`esp_err_t ${pre}${name}(${[...params, `${CB} cb`, 'void *ctx'].join(', ')})`)
    c.push('{')
    if (args.length) {
      c.push(`    service_arg_value_t zc__args[${args.length}];`)
      for (const [k, [n, a]] of args.entries()) c.push(`    zc__args[${k}].${ARG_MEMBER[a.type]} = arg_${n};`)
    }
    if (!durable) c.push(`    ${own('fn_t')} zc__fn = { .cb = cb };`)
    c.push(`    return service_client_call(&zc__def, ${i}, ${args.length ? 'zc__args' : 'NULL'}, ${durable ? 'NULL, NULL' : 'zc__fn.fn, ctx'});`, '}')
    if (durable) {
      c.push(`void ${pre}on_${name}(${CB} cb, void *ctx)`, '{', `    ${own('fn_t')} zc__fn = { .cb = cb };`, `    service_client_on_result(&zc__def, ${i}, zc__fn.fn, ctx);`, '}')
    }
    c.push('')
  }
  // The table, after the wrappers declared it: forward-declared above them.
  c.splice(c.indexOf('static service_state_t zc__state;') + 1, 0, 'static const service_def_t zc__def;')

  const authType = { none: 'SERVICE_AUTH_NONE', header: 'SERVICE_AUTH_HEADER', query: 'SERVICE_AUTH_QUERY', url_secret: 'SERVICE_AUTH_URL_SECRET' }[svc.auth.type as 'none']
  let auth = `{ ${authType}, NULL, NULL, NULL, NULL }`
  if (svc.auth.type !== 'none') {
    const [, prefix, key] = CREDENTIAL.exec(svc.auth.value!)!
    const opt = (v: string | undefined) => (v ? cString(v) : 'NULL')
    auth = `{ ${authType}, ${opt(svc.auth.name)}, ${opt(prefix)}, ${cString(key!)}, ${opt(svc.auth.after)} }`
  }
  const headers = Object.entries(svc.headers ?? {})
  if (headers.length) {
    c.push('static const net_client_header_t zc__headers[] = {')
    for (const [n, v] of headers) c.push(`    { ${cString(n)}, ${cString(v)} },`)
    c.push('};')
  }
  const keys = (svc.device_data?.keys ?? []).map((k: DeviceDataKey) => k.key)
  if (keys.length) c.push(`static const char *const zc__keys[] = { ${keys.map(cString).join(', ')} };`)
  const rules = svc.responses ?? []
  if (rules.length) {
    c.push('static const service_rule_t zc__rules[] = {')
    for (const r of rules) {
      const [lo, hi] = r.status === undefined ? [0, 0] : statusRange(r.status)!
      const fixed = typeof r.retry_after === 'number' ? r.retry_after : 0
      const rpath = typeof r.retry_after === 'object' ? cString(r.retry_after.path) : 'NULL'
      c.push(`    { ${lo}, ${hi}, ${r.body !== undefined ? cString(r.body) : 'NULL'}, NET_CLIENT_${r.verdict.toUpperCase()}, ${fixed}, ${rpath} },`)
    }
    c.push('};')
  }
  const fixtures = eps.filter(([, ep]) => ep.fixture)
  if (fixtures.length) {
    c.push('/* Answered only with net-fixture on, at the console. */')
    c.push('static const net_client_fixture_t zc__fixtures[] = {')
    for (const [, ep] of fixtures) {
      const fx = ep.fixture!
      c.push(`    { NET_CLIENT_${ep.method}, ${cString(fixturePath(ep.path))}, ${fx.status}, 0,`,
        `      ${fx.body !== undefined ? cStringLines(fx.body, '      ') : 'NULL'} },`)
    }
    c.push('};')
  }
  c.push('static const service_endpoint_t zc__endpoints[] = {')
  for (const [name, ep] of eps) {
    const own = (kind: string) => `zc__${kind}_${name}`
    const durable = ep.queue?.durable === true
    const n = (o: object | undefined) => Object.keys(o ?? {}).length
    c.push('    {',
      `        .name = ${cString(name)},`,
      `        .method = NET_CLIENT_${ep.method},`,
      `        .path = ${cString(Object.keys(ep.args ?? {}).reduce((p, a, k) => p.replace(`{${a}}`, `{${k}}`), ep.path))},`,
      ...(n(ep.args) ? [`        .args = ${own('args')},`, `        .n_args = ${n(ep.args)},`] : []),
      ...(n(ep.body) ? [`        .body = ${own('body')},`, `        .n_body = ${n(ep.body)},`] : []),
      ...(n(ep.extract) ? [`        .extract = ${own('extract')},`, `        .n_extract = ${n(ep.extract)},`] : []),
      `        .result_size = sizeof(${pre}${name}_t),`,
      `        .empty = &${own('empty')},`,
      `        .deliver = ${own('deliver')},`,
      `        .resp_max = ${ep.response_max ?? SERVICE_CAPS.responseDefault},`,
      ...(durable ? ['        .durable = true,', `        .handler = ${cString(durableHandlerId(id, name))},`, `        .hook = &${own('hook')},`] : []),
      '    },')
  }
  c.push('};')
  c.push(`static const service_def_t zc__def = {`,
    `    .id = ${cString(id)},`,
    `    .name = ${cString(svc.name)},`,
    `    .base_url = ${cString(svc.base_url)},`,
    ...(svc.device_data ? [`    .ns = ${cString(svc.device_data.namespace)},`] : []),
    ...(keys.length ? ['    .keys = zc__keys,', `    .n_keys = ${keys.length},`] : []),
    ...(svc.rate_limit ? [`    .min_interval_ms = ${rateInterval(svc.rate_limit)},`] : []),
    ...(svc.stop_retry_s ? [`    .stop_retry_s = ${svc.stop_retry_s},`] : []),
    ...(headers.length ? ['    .headers = zc__headers,', `    .n_headers = ${headers.length},`] : []),
    `    .auth = ${auth},`,
    `    .url_room = ${SERVICE_CAPS.targetMax - basePath(svc.base_url).length - Math.max(...eps.map(([, ep]) => longestPath(ep)))},`,
    ...(rules.length ? ['    .rules = zc__rules,', `    .n_rules = ${rules.length},`] : []),
    '    .endpoints = zc__endpoints,',
    `    .n_endpoints = ${eps.length},`,
    ...(fixtures.length ? ['    .fixtures = zc__fixtures,', `    .n_fixtures = ${fixtures.length},`] : []),
    '    .state = &zc__state,',
    '};', '')

  const testIdx = eps.findIndex(([, ep]) => ep.test === true)
  const [testName, testEp] = eps[testIdx]!
  const usage = Object.keys(testEp.args ?? {}).map((a) => ` <${a}>`).join('')
  c.push('static int zc__test_cmd(int argc, char **argv)', '{', `    return service_client_test_cmd(&zc__def, ${testIdx}, argc, argv);`, '}', '')
  c.push(`esp_err_t ${pre}init(void)`, '{', '    esp_err_t err = service_client_register(&zc__def);',
    `    if (err == ESP_OK) service_client_add_command(${cString(testCommandName(id))}, ${cString(`Call ${svc.name} ${testName} once and print the answer: ${testCommandName(id)}${usage}`)}, &zc__test_cmd);`,
    '    return err;', '}', '')
  h.push(`/* Registers services/${id} with service_client and adds ${testCommandName(id)}; the`,
    ' * generated behaviors init calls it, before app_logic_init(). */',
    `esp_err_t ${pre}init(void);`, '', `#define ${pre.toUpperCase()}HOST ${cString(serviceHost(svc))}`, '',
    '#ifdef __cplusplus', '}', '#endif', '')
  return {
    header: { name: `${stem}.h`, content: h.join('\n') },
    source: { name: `${stem}.c`, content: c.join('\n') },
  }
}
