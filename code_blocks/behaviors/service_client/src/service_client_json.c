/*
 * SPDX-FileCopyrightText: 2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/* A one-pass JSON reader that takes a few values at fixed paths: no
 * allocation, a fixed nesting stack, and every value complete before it is
 * taken, so a cut answer still yields what came before the cut. */
#include <errno.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include "service_client_internal.h"

typedef struct {
    bool arr;
    uint32_t idx;
    const char *key;   /* raw, between the quotes */
    size_t klen;
    bool kesc;         /* the key holds an escape */
} frame_t;

typedef struct {
    const char *s, *end, *p;
    frame_t st[SERVICE_CLIENT_JSON_DEPTH];
    int depth;
    const service_extract_t *f;
    size_t n;
    void *out;
    uint32_t seen, found, all;
} rd_t;

typedef enum { TOK_STRING, TOK_NUMBER, TOK_TRUE, TOK_FALSE, TOK_NULL, TOK_CONTAINER } tok_t;

static void ws(rd_t *r)
{
    while (r->p < r->end && (*r->p == ' ' || *r->p == '\t' || *r->p == '\n' || *r->p == '\r')) r->p++;
}

static bool is_hex(char c)
{
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

/* r->p at the opening quote; on success r->p after the closing one. */
static svc_json_status_t scan_string(rd_t *r, const char **start, size_t *len, bool *esc)
{
    const char *p = r->p + 1;
    *esc = false;
    while (p < r->end) {
        unsigned char c = (unsigned char)*p;
        if (c == '"') {
            *start = r->p + 1;
            *len = (size_t)(p - *start);
            r->p = p + 1;
            return SVC_JSON_OK;
        }
        if (c < 0x20) return SVC_JSON_MALFORMED;
        if (c == '\\') {
            *esc = true;
            if (++p >= r->end) return SVC_JSON_INCOMPLETE;
            switch (*p) {
            case '"': case '\\': case '/': case 'b': case 'f': case 'n': case 'r': case 't':
                break;
            case 'u':
                for (int i = 0; i < 4; i++) {
                    if (++p >= r->end) return SVC_JSON_INCOMPLETE;
                    if (!is_hex(*p)) return SVC_JSON_MALFORMED;
                }
                break;
            default:
                return SVC_JSON_MALFORMED;
            }
        }
        p++;
    }
    return SVC_JSON_INCOMPLETE;
}

/* What may follow a number or a word. */
static bool delim(const char *p, const char *end)
{
    return p >= end || *p == ',' || *p == ']' || *p == '}' || *p == ' ' || *p == '\t' || *p == '\n' || *p == '\r';
}

static bool digit(const char *p, const char *end)
{
    return p < end && *p >= '0' && *p <= '9';
}

/* Where the number per RFC 8259 at p ends, or NULL: cut when *cut, else none
 * there. */
static const char *number_end(const char *p, const char *end, bool *cut)
{
    *cut = false;
    if (p < end && *p == '-') p++;
    if (!digit(p, end)) goto none;
    if (*p == '0') p++;
    else while (digit(p, end)) p++;
    if (p < end && *p == '.') {
        p++;
        if (!digit(p, end)) goto none;
        while (digit(p, end)) p++;
    }
    if (p < end && (*p == 'e' || *p == 'E')) {
        p++;
        if (p < end && (*p == '+' || *p == '-')) p++;
        if (!digit(p, end)) goto none;
        while (digit(p, end)) p++;
    }
    return p;
none:
    *cut = p >= end;
    return NULL;
}

/* A number that reaches the end of the input may have been cut, unless
 * nothing encloses it. */
static svc_json_status_t scan_number(rd_t *r, const char **start, size_t *len)
{
    bool cut;
    const char *p = number_end(r->p, r->end, &cut);
    if (p == NULL) return cut ? SVC_JSON_INCOMPLETE : SVC_JSON_MALFORMED;
    if (p >= r->end && r->depth > 0) return SVC_JSON_INCOMPLETE;
    if (!delim(p, r->end)) return SVC_JSON_MALFORMED;
    *start = r->p;
    *len = (size_t)(p - r->p);
    r->p = p;
    return SVC_JSON_OK;
}

static svc_json_status_t scan_word(rd_t *r, const char *w)
{
    size_t n = strlen(w);
    for (size_t i = 0; i < n; i++) {
        if (r->p + i >= r->end) return SVC_JSON_INCOMPLETE;
        if (r->p[i] != w[i]) return SVC_JSON_MALFORMED;
    }
    if (!delim(r->p + n, r->end)) return SVC_JSON_MALFORMED;
    r->p += n;
    return SVC_JSON_OK;
}

/* Whether a path can name this key: one that is empty, holds an escape, or
 * holds a character the path itself is written with has no spelling in it. */
static bool nameable(const frame_t *fr)
{
    if (fr->kesc || fr->klen == 0) return false;
    for (size_t i = 0; i < fr->klen; i++) {
        if (strchr(".[]", fr->key[i]) != NULL) return false;
    }
    return true;
}

/* Whether `path` names the place the reader is at, step by step. */
static bool at_path(const rd_t *r, const char *path)
{
    const char *p = path;
    for (int d = 0; d < r->depth; d++) {
        const frame_t *fr = &r->st[d];
        if (fr->arr) {
            if (*p != '[') return false;
            char *e = NULL;
            unsigned long i = strtoul(p + 1, &e, 10);
            if (e == p + 1 || *e != ']' || i != fr->idx) return false;
            p = e + 1;
        } else {
            if (d > 0) {
                if (*p != '.') return false;
                p++;
            }
            if (!nameable(fr) || strncmp(p, fr->key, fr->klen) != 0) return false;
            p += fr->klen;
        }
    }
    return *p == 0;
}

/* The length of the UTF-8 character at p (whole, shortest form, in range, no
 * surrogate), or 0 when the byte there starts none. */
static size_t u8_char(const unsigned char *p, const unsigned char *end)
{
    unsigned char c = p[0];
    size_t k = c < 0x80 ? 1 : c >= 0xc2 && c <= 0xdf ? 2 : c >= 0xe0 && c <= 0xef ? 3 : c >= 0xf0 && c <= 0xf4 ? 4 : 0;
    if ((size_t)(end - p) < k) return 0;
    for (size_t i = 1; i < k; i++) {
        if ((p[i] & 0xc0) != 0x80) return 0;
    }
    if (k == 3 && ((c == 0xe0 && p[1] < 0xa0) || (c == 0xed && p[1] >= 0xa0))) return 0;
    if (k == 4 && ((c == 0xf0 && p[1] < 0x90) || (c == 0xf4 && p[1] >= 0x90))) return 0;
    return k;
}

static size_t u8_put(uint32_t cp, char *o)
{
    if (cp < 0x80) {
        o[0] = (char)cp;
        return 1;
    }
    if (cp < 0x800) {
        o[0] = (char)(0xc0 | (cp >> 6));
        o[1] = (char)(0x80 | (cp & 0x3f));
        return 2;
    }
    if (cp < 0x10000) {
        o[0] = (char)(0xe0 | (cp >> 12));
        o[1] = (char)(0x80 | ((cp >> 6) & 0x3f));
        o[2] = (char)(0x80 | (cp & 0x3f));
        return 3;
    }
    o[0] = (char)(0xf0 | (cp >> 18));
    o[1] = (char)(0x80 | ((cp >> 12) & 0x3f));
    o[2] = (char)(0x80 | ((cp >> 6) & 0x3f));
    o[3] = (char)(0x80 | (cp & 0x3f));
    return 4;
}

static uint32_t hex4(const char *p)
{
    uint32_t v = 0;
    for (int i = 0; i < 4; i++) {
        char c = p[i];
        v = v * 16 + (uint32_t)(c <= '9' ? c - '0' : (c | 0x20) - 'a' + 10);
    }
    return v;
}

/* The decoded string (already scanned, so its escapes are well formed) into
 * dst as valid UTF-8, a byte that is not becoming U+FFFD, cut at a whole
 * character to fit `size` with its NUL. */
static void decode_string(const char *s, size_t n, char *dst, size_t size)
{
    size_t o = 0;
    const char *end = s + n;
    while (s < end) {
        char tmp[4];
        size_t k;
        if (*s == '\\') {
            char e = s[1];
            s += 2;
            if (e == 'u') {
                uint32_t cp = hex4(s);
                s += 4;
                if (cp >= 0xd800 && cp <= 0xdbff && end - s >= 6 && s[0] == '\\' && s[1] == 'u') {
                    uint32_t lo = hex4(s + 2);
                    if (lo >= 0xdc00 && lo <= 0xdfff) {
                        cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
                        s += 6;
                    }
                }
                if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xfffd;
                if (cp == 0) continue;
                k = u8_put(cp, tmp);
            } else {
                tmp[0] = e == 'b' ? '\b' : e == 'f' ? '\f' : e == 'n' ? '\n' : e == 'r' ? '\r' : e == 't' ? '\t' : e;
                k = 1;
            }
        } else {
            k = u8_char((const unsigned char *)s, (const unsigned char *)end);
            if (k == 0) {
                k = u8_put(0xfffd, tmp);
                s++;
            } else {
                memcpy(tmp, s, k);
                s += k;
            }
        }
        if (o + k + 1 > size) break;
        memcpy(dst + o, tmp, k);
        o += k;
    }
    dst[o] = 0;
}

/* text[0..n), one JSON number and nothing else, as `type` into v; false when
 * it is not one or the type does not hold it. An integer is written as one:
 * no fraction, no exponent. */
static bool to_number(const char *text, size_t n, service_type_t type, void *v)
{
    char buf[48];
    bool cut;
    if (n >= sizeof(buf) || number_end(text, text + n, &cut) != text + n) return false;
    memcpy(buf, text, n);
    buf[n] = 0;
    if (type == SERVICE_FLOAT) {
        float f = strtof(buf, NULL);
        if (!isfinite(f)) return false;
        *(float *)v = f;
        return true;
    }
    char *e;
    errno = 0;
    long long ll = strtoll(buf, &e, 10);
    if (*e != 0 || errno != 0) return false;
    switch (type) {
    case SERVICE_U8: if (ll < 0 || ll > UINT8_MAX) return false; *(uint8_t *)v = (uint8_t)ll; return true;
    case SERVICE_U32: if (ll < 0 || ll > (int64_t)UINT32_MAX) return false; *(uint32_t *)v = (uint32_t)ll; return true;
    case SERVICE_I64: *(int64_t *)v = ll; return true;
    default: return false;
    }
}

/* A value of `tok` at the reader's place, for each field naming it. */
static void take(rd_t *r, tok_t tok, const char *text, size_t len, bool esc)
{
    for (size_t i = 0; i < r->n; i++) {
        uint32_t bit = 1u << i;
        if ((r->seen & bit) || !at_path(r, r->f[i].path)) continue;
        r->seen |= bit;
        const service_extract_t *f = &r->f[i];
        char *v = (char *)r->out + f->offset;
        bool ok = false;
        if (f->type == SERVICE_BOOL) {
            if (tok == TOK_TRUE || tok == TOK_FALSE) {
                *(bool *)v = tok == TOK_TRUE;
                ok = true;
            }
        } else if (f->type == SERVICE_STRING) {
            if (tok == TOK_STRING) {
                decode_string(text, len, v, f->size);
                ok = true;
            } else if (tok == TOK_NUMBER || tok == TOK_TRUE || tok == TOK_FALSE) {
                size_t k = len < (size_t)f->size - 1 ? len : (size_t)f->size - 1;
                memcpy(v, text, k);
                v[k] = 0;
                ok = true;
            }
        } else if (tok == TOK_NUMBER || (tok == TOK_STRING && !esc)) {
            ok = to_number(text, len, f->type, v);
        }
        if (ok) {
            *((bool *)((char *)r->out + f->has_offset)) = true;
            r->found |= bit;
        }
    }
}

svc_json_status_t svc_json_extract(const char *json, size_t len, const service_extract_t *f, size_t n,
                                   void *out, uint32_t *found)
{
    rd_t r = { .s = json, .end = json + len, .p = json, .f = f, .n = n > 32 ? 32 : n, .out = out };
    r.all = r.n == 32 ? UINT32_MAX : (1u << r.n) - 1;
    svc_json_status_t st = SVC_JSON_OK;
    *found = 0;
    enum { VALUE, KEY, AFTER } want = VALUE;
    for (;;) {
        if (r.all && r.seen == r.all) break;
        ws(&r);
        if (want == AFTER) {
            if (r.depth == 0) {
                if (r.p != r.end) st = SVC_JSON_MALFORMED;
                break;
            }
            if (r.p >= r.end) {
                st = SVC_JSON_INCOMPLETE;
                break;
            }
            frame_t *top = &r.st[r.depth - 1];
            char c = *r.p++;
            if (c == ',') {
                if (top->arr) {
                    top->idx++;
                    want = VALUE;
                } else {
                    want = KEY;
                }
            } else if (c == (top->arr ? ']' : '}')) {
                r.depth--;
            } else {
                st = SVC_JSON_MALFORMED;
                break;
            }
            continue;
        }
        if (r.p >= r.end) {
            st = SVC_JSON_INCOMPLETE;
            break;
        }
        if (want == KEY) {
            frame_t *top = &r.st[r.depth - 1];
            if (*r.p != '"') {
                st = SVC_JSON_MALFORMED;
                break;
            }
            st = scan_string(&r, &top->key, &top->klen, &top->kesc);
            if (st != SVC_JSON_OK) break;
            ws(&r);
            if (r.p >= r.end) {
                st = SVC_JSON_INCOMPLETE;
                break;
            }
            if (*r.p++ != ':') {
                st = SVC_JSON_MALFORMED;
                break;
            }
            want = VALUE;
            continue;
        }
        char c = *r.p;
        const char *text = NULL;
        size_t tlen = 0;
        bool esc = false;
        if (c == '{' || c == '[') {
            take(&r, TOK_CONTAINER, NULL, 0, false);
            if (r.depth == SERVICE_CLIENT_JSON_DEPTH) {
                st = SVC_JSON_MALFORMED;
                break;
            }
            frame_t *fr = &r.st[r.depth++];
            memset(fr, 0, sizeof(*fr));
            fr->arr = c == '[';
            r.p++;
            ws(&r);
            if (r.p >= r.end) {
                st = SVC_JSON_INCOMPLETE;
                break;
            }
            if (*r.p == (fr->arr ? ']' : '}')) {
                r.p++;
                r.depth--;
                want = AFTER;
            } else {
                want = fr->arr ? VALUE : KEY;
            }
            continue;
        }
        tok_t tok;
        if (c == '"') {
            tok = TOK_STRING;
            st = scan_string(&r, &text, &tlen, &esc);
        } else if (c == '-' || (c >= '0' && c <= '9')) {
            tok = TOK_NUMBER;
            st = scan_number(&r, &text, &tlen);
        } else if (c == 't' || c == 'f') {
            tok = c == 't' ? TOK_TRUE : TOK_FALSE;
            text = r.p;
            tlen = c == 't' ? 4 : 5;
            st = scan_word(&r, c == 't' ? "true" : "false");
        } else if (c == 'n') {
            tok = TOK_NULL;
            st = scan_word(&r, "null");
        } else {
            st = SVC_JSON_MALFORMED;
        }
        if (st != SVC_JSON_OK) break;
        take(&r, tok, text, tlen, esc);
        want = AFTER;
    }
    *found = r.found;
    return st;
}

size_t svc_json_escape(const char *s, size_t n, char *out)
{
    static const char hexd[] = "0123456789abcdef";
    size_t o = 0;
    const unsigned char *p = (const unsigned char *)s, *end = p + n;
#define PUT(c) do { if (out) out[o] = (char)(c); o++; } while (0)
    while (p < end) {
        unsigned char c = *p;
        if (c == '"' || c == '\\') {
            PUT('\\');
            PUT(c);
            p++;
        } else if (c < 0x20) {
            const char *short_esc = c == '\n' ? "\\n" : c == '\r' ? "\\r" : c == '\t' ? "\\t" : c == '\b' ? "\\b" : c == '\f' ? "\\f" : NULL;
            if (short_esc) {
                PUT(short_esc[0]);
                PUT(short_esc[1]);
            } else {
                PUT('\\'); PUT('u'); PUT('0'); PUT('0'); PUT(hexd[c >> 4]); PUT(hexd[c & 15]);
            }
            p++;
        } else if (c < 0x80) {
            PUT(c);
            p++;
        } else {
            size_t k = u8_char(p, end);
            if (k) {
                for (size_t i = 0; i < k; i++) PUT(p[i]);
                p += k;
            } else {
                PUT('\\'); PUT('u'); PUT('f'); PUT('f'); PUT('f'); PUT('d');
                p++;
            }
        }
    }
#undef PUT
    return o;
}
