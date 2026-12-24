# Service files — `zc-service/1`

A service file describes one internet service as data: where it is, how a
device signs in to it, and a few calls, each filling a path, sending a flat
JSON body and reading a few values out of the answer. The engine validates it
(`engine/src/service.ts`, the one implementation, used for the catalog and for
a product's own files alike — `scripts/check.py` calls it through
`scripts/check-services.mjs`) and turns it into C tables that
`behaviors/service_client` runs on top of `behaviors/net_client`.

The schema is **provisional**. Every file names it (`schema: zc-service/1`);
a later `zc-service/2` will be read beside it, never in place of it.

Catalog services live in `code_blocks/services/<id>/service.yml`, with any
fixture files beside them. Four ship: `discord`, `github`,
`open_meteo`, `youtube`.

A single POST to, or one number read from, a URL only the owner knows needs no
service file: `behaviors/webhook_post` and `behaviors/http_json_poll`.

## A product gets a service

- `services: [github, discord]` in product.yml, or
- a block names `services/<id>` in `requires_blocks:`, or
- an instance `- block: services/<id>`.

A service brings `behaviors/service_client`, which brings
`behaviors/net_client`; all three need internet (`needs_internet`). A host may
also pass the product's own service documents to `generate()` and
`validateProduct()` (`services:` input, beside `deviceData`); they go through
the same validator, which is a security boundary: such a document may have been
written from a web page nobody vetted, and whatever it holds, what the engine
writes from it is data in fixed places of fixed code. One whose id the catalog
has is not used and not read further, with a warning; one id given twice is
refused. A host's block map comes from `listAllBlocks()`, which lists the
catalog's services with its blocks (a broken service file too, as a block that
cannot be composed), so the validator knows every id the catalog has.

A sample product's own code (`app_logic/` beside its product.yml) is written
only when the caller says the product IS that sample (`generate()`'s
`catalogSample`, which `scripts/generate.mjs` sets). A host that copies a
sample passes the code it wants itself.

`GenerateResult.hosts` lists the hosts the product's services reach.

Per product, everything on net_client shares its tables: **4 destinations** and
**8 result handlers**. Required blocks and services count; product code that
registers with net_client itself is not seen.

| takes | destinations | handlers |
|---|---|---|
| each service | 1 | 1 per durable endpoint |
| `behaviors/service_client`, once, with any service, `webhook_post` or `http_json_poll` | 0 | 1 |
| each `behaviors/webhook_post` or `behaviors/http_json_poll` instance | 1 | 1 |
| `behaviors/telegram_notify` | 1 | 3 |

A product over either is refused. Also refused, in the validator and in
`generate()` alike:

- a product with a service and nothing that brings up a network;
- a service instance with a `cfg`, or listed twice as an instance;
- two ids where one followed by `_` starts the other (`shop`, `shop_eu`), whose
  generated names could meet;
- an id or a durable endpoint's handler id that a composed block already
  registers with net_client (its `net_client_ids:`, e.g. telegram_notify's
  `telegram`).

## The file

```yaml
schema: zc-service/1            # required, exactly this
id: youtube                     # lowercase words of letters and digits joined by
                                # single _ (see "Names"), ≤ 11; a catalog file's
                                # equals its directory
name: YouTube                   # ≤ 60. name, descriptions and facts: no control
                                # characters, no /* or */, no backslash
description: >-                 # what it is for, for a composer
  A channel's public statistics from the YouTube Data API v3.
base_url: https://youtube.googleapis.com/youtube/v3
                                # https to a public name on port 443, written as a
                                # URL parser writes it back (lowercase, no trailing
                                # /, no . or .. segment, no % escape), at most 120
                                # characters; no IP address, .local or
                                # single-label host, no xn-- label, user:password,
                                # query or fragment ("The host" below)

auth:                           # one of: none | header | query | url_secret
  type: query                   #         | oauth2_pkce | oauth2_device
  name: key                     # header or query parameter name
  value: "{api_key}"            # "{device-data key}", or one word of 1..15 letters
                                # before it, with at most one space between
                                # ("Bearer {token}"); nothing after it, nothing else
# url_secret:  value: "{webhook_url}"  after: /webhooks/
#   The key holds a URL (or its tail). What follows `after` (all of it when
#   absent), without query, fragment or slashes at either end, is appended to
#   base_url's path — and must be plain path characters with no empty, . or ..
#   segment, so a stored value can neither change the host nor climb out of
#   base_url.
# oauth2_pkce:   authorize_url, token_url, scopes: [..], client_id: "{key}"
# oauth2_device: device_authorization_url, token_url, scopes, client_id
#   Accepted by the validator; generation refuses until behaviors/oauth_client
#   exists.

device_data:                    # as a block's (CLAUDE.md → device_data), plus:
  namespace: zcs_youtube        # may be left out. It is the service's id behind
                                # zcs_ (catalog) or zcp_ (a product's own) and
                                # nothing else, so no service names another's
  keys:                         # ≤ 8, encoding: string, never type: file;
    - key: api_key              # the key auth reads may have no default
      encoding: string
      label: YouTube Data API key
      required: true

headers:                        # ≤ 8 fixed, non-secret headers (≤ 128 chars);
  Accept: application/json      # one named like a credential, or that the HTTP
                                # client writes itself (Host…), is refused

rate_limit:                     # one of per_second | per_minute | per_hour |
  per_day: 10000                # per_day → net_client's min_interval_ms
stop_retry_s: 3600              # 60..86400: net_client's hold after a stop

responses:                      # ≤ 16 rules, first match wins, then net_client's
  - status: 403                 # default (net_client/block.yml). status: n,
    body: quotaExceeded         # [min, max] or '4xx'; body: a substring ≤ 64
    verdict: stop               # retry | drop | stop
  - status: 429
    verdict: retry
    retry_after: { path: retry_after }   # seconds: a number, or where the
                                         # answer says it (a JSON path)

endpoints:                      # ≤ 16, at most 2 of them durable; names ≤ 24
                                # characters (see "Names")
  channel:
    description: A channel by its id.
    method: GET                 # GET | POST | PUT
    path: /channels?part=statistics&id={channel_id}
                                # starts with / (or ? for base_url alone), ≤ 200;
                                # {arg} placeholders, each percent-encoded; no
                                # . or .. segment, no escaped dot, no query
                                # parameter named like a credential
    args:                       # ≤ 8, flat: bool u8 u32 i64 float string
      channel_id: { type: string, max: 64 }   # a string needs max (bytes); a longer
                                              # value is REFUSED at the call, never cut;
                                              # ≤ 256 in a path, ≤ 2000 in a body
    body:                       # POST/PUT only: flat JSON, ≤ 16 members,
      content: "{content}"      # each "{arg}" alone
    response_max: 2048          # 256..16384, the answer buffer (default 2048)
    queue: { durable: true }    # kept on flash until answered (see "What a
                                # durable call may hold"). A GET that is not:
                                # a newer one with the same arguments replaces
                                # a waiting one
    test: true                  # exactly one per file: what <id>-test calls
    extract:                    # ≤ 12 values; result struct ≤ 1024 bytes
      subscribers: { path: "items[0].statistics.subscriberCount", type: u32 }
      title: { path: "items[0].snippet.title", type: string, max: 64 }
    fixture:                    # the canned answer for fixture mode, ≤ 16 KB
      status: 200               # a catalog file may name
      body: '{"items": []}'     # file: fixtures/x.json instead of body

facts:                          # key: "one sentence" (≤ 400), as a block's
  quota: "..."
```

### Names

`id`, endpoint, argument and extract names become C names: lowercase letters
and digits in words joined by one `_`, starting with a letter. The generated
code keeps its own names under `zc__` and writes an argument as `arg_<name>`,
so none of them can clash with one. Refused besides, for the last three: a name
ending in `_t`; for an endpoint, `init`, `on_*` and `*_cb`; for an extract,
`http_status`, `has_*` and a keyword of C or C++.

### Caps, and why

| cap | value | why |
|---|---|---|
| id | 11 chars | the device-data namespace is `zcs_<id>` or `zcp_<id>`, and an NVS namespace is 15 |
| endpoints | 16 | a table, not an SDK; the largest catalog service has 2 |
| URL after the host | 768 B, every argument at its max and 3× | `NET_CLIENT_TARGET_MAX`; net_client drops a longer one, so a file that could build one is refused. A `query` or `url_secret` credential is kept 256 B of it |
| args | 8 | flat calls; the console test command parses them |
| extract | 12, result struct ≤ 1024 B, padding included | the result is allocated per answer on net_client's task |
| string value read | ≤ 256 B | displayable text, not documents |
| string arg | ≤ 256 B in a path, ≤ 2000 B in a body | URL length; a long message |
| durable call | path + content type + body ≤ 1900 B, every argument at its max and escaped | `NET_CLIENT_DURABLE_MAX`, one NVS blob |
| response_max | 256..16384, default 2048 | net_client's buffer (`NET_CLIENT_RESP_MAX`) |
| JSON depth | 32 | the reader's fixed stack |
| fixture | ≤ 16 KB | kept in flash; over response_max it is cut as a real answer is |
| durable endpoints per service | 2 | each takes one of net_client's 8 result handlers |
| destinations / handlers per product | 4 / 8 | net_client's tables, shared with other blocks ("A product gets a service") |

### What a durable call may hold

**A string of at most `max` bytes is never refused, cut or dropped later for its
size; a longer one is refused at the call with `ESP_ERR_INVALID_SIZE`.** In a
body its bytes do not matter either. In a path, a value that leaves its segment
empty, `.` or `..` is refused at the call with `ESP_ERR_INVALID_ARG`.

To keep that true the file is refused when its worst case is past 1900 bytes,
counting a string in a body at 6× its max (JSON writes a control character or
an invalid byte in six) and one in a path at 3×. One body string on a short
path can so have a max of about 300, which is why `discord`'s message
is 300 bytes and not Discord's 2,000. A call that must carry more is not
durable.

## What the engine generates

For service `github` the tree gets `components/app_logic/zc_svc_github.c`
and `include/zc_svc_github.h`, and the service's init in
`components/app_logic/services.cpp` (run before `app_logic_init()`). Every
external name starts with `zc_svc_<id>_` (`ZC_SVC_<ID>_` for its one macro,
`ZC_SVC_GITHUB_HOST`); `scripts/check.py` keeps that prefix from every other
source:

```c
typedef struct {
    int http_status;          /* 0: no answer */
    uint32_t stars;
    char pushed_at[21];
    bool has_stars;
    bool has_pushed_at;
} zc_svc_github_repo_t;
typedef void (*zc_svc_github_repo_cb_t)(esp_err_t err, const zc_svc_github_repo_t *r, void *ctx);
esp_err_t zc_svc_github_repo(const char *arg_owner, const char *arg_repo, zc_svc_github_repo_cb_t cb, void *ctx);

/* a durable endpoint: no callback per call; its results go to one hook */
esp_err_t zc_svc_discord_send(const char *arg_content);
void zc_svc_discord_on_send(zc_svc_discord_send_cb_t cb, void *ctx);
```

The header is C and C++. A call returns at once: `ESP_ERR_INVALID_SIZE` for a
string over its max, `ESP_ERR_INVALID_ARG` for a NULL string, a non-finite
float or a path segment that comes out empty, `.` or `..`, `ESP_ERR_NO_MEM`
when the request could not be kept, `ESP_ERR_INVALID_STATE` before the service
registered: then no callback runs. `ESP_OK` means the request is queued, and
its callback runs exactly once, on net_client's task, with the final outcome,
unless the device restarts first. A durable call outlives a restart: its
endpoint's `on_` callback, when one is set, gets the outcome in whichever run
reaches it.

| err | meaning | `r` |
|---|---|---|
| `ESP_OK` | answered as hoped | values read; `has_x` false for one absent |
| `ESP_FAIL` | the service refused | `http_status` says how; no values |
| `ESP_ERR_TIMEOUT` | no answer in time (network, server) | no values |
| `ESP_ERR_INVALID_STATE` | replaced by a newer read with the same arguments, or pushed out of a full queue | no values |
| `ESP_ERR_INVALID_RESPONSE` | a 2xx that was not JSON | what was read before the error |
| `ESP_ERR_INVALID_SIZE` | cut at response_max before every value was read | what was read before the cut |
| `ESP_ERR_NO_MEM` | the outcome came, and there was no memory for the result; the request may have been answered | no values, `http_status` 0 |

**A value the answer does not hold** — absent, `null`, another type, out of
the field's range — is 0, false or "" and its `has_<name>` stays false. A number may come as a JSON number or as a
string holding exactly one (YouTube's are `"1234"`; `" 5"`, `"0x1e"`, `"+5"`
and `"inf"` are not numbers), of at most 47 characters; an integer field takes
plain digits, and one written with a fraction or an exponent, or outside the
type, is absent; a string field takes a number or a bool as its
text. Strings are decoded and cut at a whole UTF-8 character, a byte that is
not UTF-8 read as U+FFFD, so a string value is always valid UTF-8. The first
occurrence of a key wins. A path is matched step by step: a key that is empty,
or holds `.`, `[`, `]` or an escape, has no path that names it. Reading stops once every value is found, so an answer cut after them is
whole.

Paths and queries: every argument is percent-encoded (all but `A-Z a-z 0-9
- . _ ~`), and a value that would leave its segment empty, `.` or `..` is
refused, so no value adds or removes a segment, or adds a query, a fragment, a
space or a control character. Bodies: strings escaped, invalid UTF-8 replaced by U+FFFD.

## The host

What is checked is the **name**: a host is refused when its top-level domain is
not letters only, when it ends in `.localhost` or `.local`, and when a label
starts with `xn--`: two names that look the same to a reader can differ there,
and a service has an ASCII name.

**DNS decides the address**, on the device, and nothing here knows it: a public
name can answer with an address on the user's own network. What protects a
request is **TLS**: the device accepts only a server with a certificate for that
name from a public authority, so a machine at that address that is not the
service gets no request, path or credential.

## Credentials and the console

A credential is only ever a device-data key: entered in the flash form,
written to the `fctry` partition under the service's namespace. `svc-set
<service> <key> [value]` at the USB console overrides it in NVS until a
factory reset (no value clears it). The namespace is the id's: a file that
keeps the id of a service a device used before, but not its `base_url`, reads
that service's stored key, so a different service takes a different id. Read at send time, never logged, and sent
whole or not at all; a value over 511 bytes or with a control character, a URL secret that is not a plain path, or one too
long for what the service's longest URL leaves, holds the destination until it
is set again. Retry, hold and stop behaviour is
net_client's (`code_blocks/behaviors/net_client/block.yml`).

**What keeps a credential out of a service file.** The parts that hold: `auth:`
can only name a device-data key, with at most one word of 15 letters before it;
that key may have no `default`; a header or query parameter named like a
credential (`token`, `apiKey`, `secret`…) is refused.

The scan for a pasted secret looks at every string of the file, value and
mapping key, for a known token's lead (`ghp_`, `sk-`, `AKIA`…). A key without
one passes. A service file is published or shipped in firmware, so what is in
one is public.

`<id>-test` (underscores as dashes: `discord-test`) calls the test
endpoint once, unkeyed (an argument outside its type's range is refused), and
prints the raw answer and every value read. With no answer in 30 s it says why
the request is still queued, and prints the answer when it comes.
`net-fixture on` (net_client) restarts the device and makes every endpoint with
a `fixture` answer from it until the next restart, with no credential set; the
fixtures cost flash, never RAM.

## Not in zc-service/1

Nested or list arguments, bodies built from parts, list results, streaming,
pagination, plain HTTP, OAuth generation, a URL the user types beyond a
`url_secret` key. Those are a service the catalog lacks — a block of its own.
