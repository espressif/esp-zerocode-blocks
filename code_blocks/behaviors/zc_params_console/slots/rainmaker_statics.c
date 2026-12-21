/* {{prefix_lc}}: the product's RainMaker params on the console (behaviors/zc_params_console).
 *
 * Two RainMaker functions without a public header: the set-params handler the
 * cloud's MQTT topic and local control call (so a write here runs the device's
 * write callbacks exactly as a phone's does), and the node configuration, read
 * once for the names of every device and param and which of them a phone may
 * write. Both are global symbols of esp_rainmaker 1.x. */
extern "C" esp_err_t esp_rmaker_handle_set_params(char *data, size_t data_len, esp_rmaker_req_src_t src);
extern "C" char *esp_rmaker_get_node_config(void);

static TaskHandle_t s_{{prefix_lc}}_task = NULL;
static volatile bool s_{{prefix_lc}}_watch = false;
static volatile bool s_{{prefix_lc}}_rebase = false;

/* A request's tag, echoed in its answer so the caller can pair the two: 1-16 letters, digits, '-' or '_'. */
static bool {{prefix_lc}}_tag_ok(const char *tag)
{
    size_t n = strlen(tag);
    if (n == 0 || n > 16) {
        return false;
    }
    for (size_t i = 0; i < n; i++) {
        char c = tag[i];
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_')) {
            return false;
        }
    }
    return true;
}

/* A refusal is an answer like any other (the caller reads the ZC1 line), so the command itself succeeds:
 * a non-zero return would add the console's own "Command returned non-zero error code" line. */
static int {{prefix_lc}}_fail(const char *tag, const char *why)
{
    printf("ZC1 {\"tag\":\"%s\",\"ok\":false,\"error\":\"%s\"}\n", tag, why);
    return 0;
}

/* ── A growing output string ─────────────────────────────────────────── */

typedef struct {
    char *s;
    size_t len, cap;
    bool oom;
} {{prefix_lc}}_buf_t;

static void {{prefix_lc}}_put({{prefix_lc}}_buf_t *b, const char *s, size_t n)
{
    if (b->oom) {
        return;
    }
    if (b->len + n + 1 > b->cap) {
        size_t cap = b->cap ? b->cap : 256;
        while (b->len + n + 1 > cap) {
            cap *= 2;
        }
        char *p = (char *)realloc(b->s, cap);
        if (!p) {
            b->oom = true;
            return;
        }
        b->s = p;
        b->cap = cap;
    }
    memcpy(b->s + b->len, s, n);
    b->len += n;
    b->s[b->len] = '\0';
}

static void {{prefix_lc}}_puts({{prefix_lc}}_buf_t *b, const char *s)
{
    {{prefix_lc}}_put(b, s, strlen(s));
}

static bool {{prefix_lc}}_is_hex(char c)
{
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

/* A string as a JSON string, so every answer is one line of valid JSON whatever
 * the value holds. A value that came in through a set is stored by RainMaker
 * as the JSON text it arrived in (its parser does not decode escapes), so an
 * escape already in the text is kept as it is — the value reads back as it
 * was written — and only what is not valid JSON is escaped: a quote, a
 * backslash that starts no escape, and control characters (a newline the
 * firmware put in a value, say). */
static void {{prefix_lc}}_put_str({{prefix_lc}}_buf_t *b, const char *s)
{
    {{prefix_lc}}_put(b, "\"", 1);
    for (size_t i = 0; s[i]; i++) {
        unsigned char c = (unsigned char)s[i];
        if (c == '\\') {
            char n = s[i + 1];
            if (n && strchr("\"\\/bfnrt", n)) {
                {{prefix_lc}}_put(b, s + i, 2);
                i++;
                continue;
            }
            if (n == 'u' && {{prefix_lc}}_is_hex(s[i + 2]) && {{prefix_lc}}_is_hex(s[i + 3]) &&
                {{prefix_lc}}_is_hex(s[i + 4]) && {{prefix_lc}}_is_hex(s[i + 5])) {
                {{prefix_lc}}_put(b, s + i, 6);
                i += 5;
                continue;
            }
            {{prefix_lc}}_put(b, "\\\\", 2);
        } else if (c == '"') {
            {{prefix_lc}}_put(b, "\\\"", 2);
        } else if (c == '\n') {
            {{prefix_lc}}_put(b, "\\n", 2);
        } else if (c == '\r') {
            {{prefix_lc}}_put(b, "\\r", 2);
        } else if (c == '\t') {
            {{prefix_lc}}_put(b, "\\t", 2);
        } else if (c < 0x20 || c == 0x7f) {
            char u[8];
            snprintf(u, sizeof(u), "\\u%04x", (unsigned)c);
            {{prefix_lc}}_put(b, u, 6);
        } else {
            {{prefix_lc}}_put(b, s + i, 1);
        }
    }
    {{prefix_lc}}_put(b, "\"", 1);
}

/* ── A small strict JSON reader ───────────────────────────────────────
 * Enough to walk the node configuration and a set's document: objects,
 * arrays, strings (returned raw, as they appear between their quotes),
 * numbers and the three literals. */

typedef struct {
    const char *p, *end;
} {{prefix_lc}}_js_t;

static void {{prefix_lc}}_ws({{prefix_lc}}_js_t *j)
{
    while (j->p < j->end && (*j->p == ' ' || *j->p == '\t' || *j->p == '\n' || *j->p == '\r')) {
        j->p++;
    }
}

static bool {{prefix_lc}}_lit({{prefix_lc}}_js_t *j, char c)
{
    {{prefix_lc}}_ws(j);
    if (j->p < j->end && *j->p == c) {
        j->p++;
        return true;
    }
    return false;
}

static bool {{prefix_lc}}_str({{prefix_lc}}_js_t *j, const char **s, size_t *n)
{
    if (!{{prefix_lc}}_lit(j, '"')) {
        return false;
    }
    const char *at = j->p;
    while (j->p < j->end && *j->p != '"') {
        if ((unsigned char)*j->p < 0x20) {
            return false;
        }
        if (*j->p == '\\') {
            j->p++;
            if (j->p >= j->end || !strchr("\"\\/bfnrtu", *j->p)) {
                return false;
            }
        }
        j->p++;
    }
    if (j->p >= j->end) {
        return false;
    }
    *s = at;
    *n = (size_t)(j->p - at);
    j->p++;
    return true;
}

/* What kind of value starts here: 's'tring, 'o'bject, 'a'rray, 'b'oolean,
 * 'i'nteger, 'f'loat (a number with a fraction or an exponent), 'n'ull. */
static char {{prefix_lc}}_kind({{prefix_lc}}_js_t *j)
{
    {{prefix_lc}}_ws(j);
    if (j->p >= j->end) {
        return 0;
    }
    char c = *j->p;
    if (c == '"') return 's';
    if (c == '{') return 'o';
    if (c == '[') return 'a';
    if (c == 't' || c == 'f') return 'b';
    if (c == 'n') return 'n';
    if (c == '-' || (c >= '0' && c <= '9')) {
        for (const char *q = j->p; q < j->end && strchr("+-0123456789.eE", *q); q++) {
            if (*q == '.' || *q == 'e' || *q == 'E') {
                return 'f';
            }
        }
        return 'i';
    }
    return 0;
}

static bool {{prefix_lc}}_skip({{prefix_lc}}_js_t *j, int depth)
{
    const char *s;
    size_t n;
    if (depth > 16) {
        return false;
    }
    switch ({{prefix_lc}}_kind(j)) {
    case 's':
        return {{prefix_lc}}_str(j, &s, &n);
    case 'o':
        j->p++;
        if ({{prefix_lc}}_lit(j, '}')) return true;
        do {
            if (!{{prefix_lc}}_str(j, &s, &n) || !{{prefix_lc}}_lit(j, ':') || !{{prefix_lc}}_skip(j, depth + 1)) return false;
        } while ({{prefix_lc}}_lit(j, ','));
        return {{prefix_lc}}_lit(j, '}');
    case 'a':
        j->p++;
        if ({{prefix_lc}}_lit(j, ']')) return true;
        do {
            if (!{{prefix_lc}}_skip(j, depth + 1)) return false;
        } while ({{prefix_lc}}_lit(j, ','));
        return {{prefix_lc}}_lit(j, ']');
    case 'b':
    case 'n': {
        const char *w = *j->p == 't' ? "true" : *j->p == 'f' ? "false" : "null";
        size_t wl = strlen(w);
        if ((size_t)(j->end - j->p) < wl || memcmp(j->p, w, wl) != 0) return false;
        j->p += wl;
        return true;
    }
    case 'i':
    case 'f': {
        char *e = NULL;
        strtod(j->p, &e);
        if (e == j->p || e > j->end) return false;
        j->p = e;
        return true;
    }
    default:
        return false;
    }
}

static bool {{prefix_lc}}_eq(const char *s, size_t n, const char *z)
{
    return z && strlen(z) == n && memcmp(s, z, n) == 0;
}

/* ── Every param, from the node configuration ────────────────────────── */

typedef struct {
    esp_rmaker_device_t *dev;
    esp_rmaker_param_t *param;
    bool writable;
} {{prefix_lc}}_entry_t;

static {{prefix_lc}}_entry_t *s_{{prefix_lc}}_params = NULL;
static size_t s_{{prefix_lc}}_nparams = 0;

/* A name as RainMaker holds it: the raw span copied out, NUL-terminated. */
static bool {{prefix_lc}}_name(char *out, size_t cap, const char *s, size_t n)
{
    if (n == 0 || n >= cap) {
        return false;
    }
    memcpy(out, s, n);
    out[n] = '\0';
    return true;
}

/* One param object of a device's "params" array. */
static bool {{prefix_lc}}_read_param({{prefix_lc}}_js_t *j, esp_rmaker_device_t *dev)
{
    const char *k, *s;
    size_t kn, sn;
    char name[64] = "";
    bool writable = false;
    if (!{{prefix_lc}}_lit(j, '{')) return false;
    if (!{{prefix_lc}}_lit(j, '}')) {
        do {
            if (!{{prefix_lc}}_str(j, &k, &kn) || !{{prefix_lc}}_lit(j, ':')) return false;
            if ({{prefix_lc}}_eq(k, kn, "name") && {{prefix_lc}}_kind(j) == 's') {
                if (!{{prefix_lc}}_str(j, &s, &sn)) return false;
                {{prefix_lc}}_name(name, sizeof(name), s, sn);
            } else if ({{prefix_lc}}_eq(k, kn, "properties") && {{prefix_lc}}_lit(j, '[')) {
                if (!{{prefix_lc}}_lit(j, ']')) {
                    do {
                        if (!{{prefix_lc}}_str(j, &s, &sn)) return false;
                        writable = writable || {{prefix_lc}}_eq(s, sn, "write");
                    } while ({{prefix_lc}}_lit(j, ','));
                    if (!{{prefix_lc}}_lit(j, ']')) return false;
                }
            } else if (!{{prefix_lc}}_skip(j, 2)) {
                return false;
            }
        } while ({{prefix_lc}}_lit(j, ','));
        if (!{{prefix_lc}}_lit(j, '}')) return false;
    }
    esp_rmaker_param_t *param = dev && name[0] ? esp_rmaker_device_get_param_by_name(dev, name) : NULL;
    if (param) {
        {{prefix_lc}}_entry_t *grown = ({{prefix_lc}}_entry_t *)realloc(s_{{prefix_lc}}_params, (s_{{prefix_lc}}_nparams + 1) * sizeof(*grown));
        if (!grown) return false;
        s_{{prefix_lc}}_params = grown;
        s_{{prefix_lc}}_params[s_{{prefix_lc}}_nparams].dev = dev;
        s_{{prefix_lc}}_params[s_{{prefix_lc}}_nparams].param = param;
        s_{{prefix_lc}}_params[s_{{prefix_lc}}_nparams].writable = writable;
        s_{{prefix_lc}}_nparams++;
    }
    return true;
}

/* The "devices" or "services" array: RainMaker writes each one's "name" before its "params". */
static bool {{prefix_lc}}_read_devices({{prefix_lc}}_js_t *j)
{
    const char *k, *s;
    size_t kn, sn;
    if (!{{prefix_lc}}_lit(j, '[')) return false;
    if ({{prefix_lc}}_lit(j, ']')) return true;
    do {
        esp_rmaker_device_t *dev = NULL;
        if (!{{prefix_lc}}_lit(j, '{')) return false;
        if (!{{prefix_lc}}_lit(j, '}')) {
            do {
                if (!{{prefix_lc}}_str(j, &k, &kn) || !{{prefix_lc}}_lit(j, ':')) return false;
                if ({{prefix_lc}}_eq(k, kn, "name") && {{prefix_lc}}_kind(j) == 's') {
                    char name[64];
                    if (!{{prefix_lc}}_str(j, &s, &sn)) return false;
                    if ({{prefix_lc}}_name(name, sizeof(name), s, sn)) {
                        dev = esp_rmaker_node_get_device_by_name(esp_rmaker_get_node(), name);
                    }
                } else if ({{prefix_lc}}_eq(k, kn, "params") && {{prefix_lc}}_lit(j, '[')) {
                    if (!{{prefix_lc}}_lit(j, ']')) {
                        do {
                            if (!{{prefix_lc}}_read_param(j, dev)) return false;
                        } while ({{prefix_lc}}_lit(j, ','));
                        if (!{{prefix_lc}}_lit(j, ']')) return false;
                    }
                } else if (!{{prefix_lc}}_skip(j, 1)) {
                    return false;
                }
            } while ({{prefix_lc}}_lit(j, ','));
            if (!{{prefix_lc}}_lit(j, '}')) return false;
        }
    } while ({{prefix_lc}}_lit(j, ','));
    return {{prefix_lc}}_lit(j, ']');
}

/* Once: devices and params are all created before RainMaker starts and never change after. */
static bool {{prefix_lc}}_load(void)
{
    if (s_{{prefix_lc}}_nparams > 0) {
        return true;
    }
    char *cfg = esp_rmaker_get_node_config();
    if (!cfg) {
        return false;
    }
    {{prefix_lc}}_js_t j = { cfg, cfg + strlen(cfg) };
    const char *k;
    size_t kn;
    bool ok = {{prefix_lc}}_lit(&j, '{');
    if (ok && !{{prefix_lc}}_lit(&j, '}')) {
        do {
            ok = {{prefix_lc}}_str(&j, &k, &kn) && {{prefix_lc}}_lit(&j, ':') &&
                 (({{prefix_lc}}_eq(k, kn, "devices") || {{prefix_lc}}_eq(k, kn, "services")) ?
                  {{prefix_lc}}_read_devices(&j) : {{prefix_lc}}_skip(&j, 0));
        } while (ok && {{prefix_lc}}_lit(&j, ','));
        ok = ok && {{prefix_lc}}_lit(&j, '}');
    }
    free(cfg);
    if (!ok) {
        free(s_{{prefix_lc}}_params);
        s_{{prefix_lc}}_params = NULL;
        s_{{prefix_lc}}_nparams = 0;
    }
    return ok && s_{{prefix_lc}}_nparams > 0;
}

/* ── Every param as {<device>:{<param>:value}} ───────────────────────── */

/* Runs on the work queue. */
static char *{{prefix_lc}}_snapshot_build(void)
{
    if (!{{prefix_lc}}_load()) {
        return NULL;
    }
    {{prefix_lc}}_buf_t b = {};
    {{prefix_lc}}_put(&b, "{", 1);
    for (size_t i = 0; i < s_{{prefix_lc}}_nparams; i++) {
        const {{prefix_lc}}_entry_t *e = &s_{{prefix_lc}}_params[i];
        bool first_of_dev = i == 0 || s_{{prefix_lc}}_params[i - 1].dev != e->dev;
        if (first_of_dev) {
            if (i > 0) {
                {{prefix_lc}}_put(&b, "},", 2);
            }
            {{prefix_lc}}_put_str(&b, esp_rmaker_device_get_name(e->dev));
            {{prefix_lc}}_put(&b, ":{", 2);
        } else {
            {{prefix_lc}}_put(&b, ",", 1);
        }
        {{prefix_lc}}_put_str(&b, esp_rmaker_param_get_name(e->param));
        {{prefix_lc}}_put(&b, ":", 1);
        const esp_rmaker_param_val_t *v = esp_rmaker_param_get_val(e->param);
        char num[32];
        switch (v ? v->type : RMAKER_VAL_TYPE_INVALID) {
        case RMAKER_VAL_TYPE_BOOLEAN:
            {{prefix_lc}}_puts(&b, v->val.b ? "true" : "false");
            break;
        case RMAKER_VAL_TYPE_INTEGER:
            snprintf(num, sizeof(num), "%d", v->val.i);
            {{prefix_lc}}_puts(&b, num);
            break;
        case RMAKER_VAL_TYPE_FLOAT:
            if (isfinite(v->val.f)) {
                snprintf(num, sizeof(num), "%.7g", (double)v->val.f);
                {{prefix_lc}}_puts(&b, num);
            } else {
                {{prefix_lc}}_puts(&b, "null");
            }
            break;
        case RMAKER_VAL_TYPE_STRING:
            if (v->val.s) {
                {{prefix_lc}}_put_str(&b, v->val.s);
            } else {
                {{prefix_lc}}_puts(&b, "null");
            }
            break;
        case RMAKER_VAL_TYPE_OBJECT:
        case RMAKER_VAL_TYPE_ARRAY: {
            /* Kept as the JSON text it is; one that is not is no value. */
            {{prefix_lc}}_js_t vj = { v->val.s, v->val.s ? v->val.s + strlen(v->val.s) : NULL };
            if (v->val.s && {{prefix_lc}}_skip(&vj, 0)) {
                {{prefix_lc}}_ws(&vj);
            }
            if (v->val.s && vj.p == vj.end) {
                {{prefix_lc}}_puts(&b, v->val.s);
            } else {
                {{prefix_lc}}_puts(&b, "null");
            }
            break;
        }
        default:
            {{prefix_lc}}_puts(&b, "null");
            break;
        }
    }
    {{prefix_lc}}_put(&b, s_{{prefix_lc}}_nparams > 0 ? "}}" : "}", s_{{prefix_lc}}_nparams > 0 ? 2 : 1);
    if (b.oom) {
        free(b.s);
        return NULL;
    }
    return b.s;
}

/* ── A set, checked before it reaches RainMaker ────────────────────────── */

static const {{prefix_lc}}_entry_t *{{prefix_lc}}_find(const char *dev, size_t dn, const char *param, size_t pn, bool *dev_found)
{
    *dev_found = false;
    for (size_t i = 0; i < s_{{prefix_lc}}_nparams; i++) {
        const {{prefix_lc}}_entry_t *e = &s_{{prefix_lc}}_params[i];
        if ({{prefix_lc}}_eq(dev, dn, esp_rmaker_device_get_name(e->dev))) {
            *dev_found = true;
            if (param && {{prefix_lc}}_eq(param, pn, esp_rmaker_param_get_name(e->param))) {
                return e;
            }
        }
    }
    return NULL;
}

/* NULL when every device and param the document names exists, may be written
 * and gets a value of its type; otherwise why not. Runs on the work queue. RainMaker's own handler
 * skips a name it does not know without a word, which would answer ok. */
static const char *{{prefix_lc}}_check_set(const char *json)
{
    if (!{{prefix_lc}}_load()) {
        return "params unavailable";
    }
    {{prefix_lc}}_js_t whole = { json, json + strlen(json) };
    if ({{prefix_lc}}_kind(&whole) != 'o' || !{{prefix_lc}}_skip(&whole, 0) || ({{prefix_lc}}_ws(&whole), whole.p != whole.end)) {
        return "not JSON";
    }
    {{prefix_lc}}_js_t j = { json, json + strlen(json) };
    const char *dk, *pk;
    size_t dn, pn;
    size_t count = 0;
    {{prefix_lc}}_lit(&j, '{');
    if ({{prefix_lc}}_lit(&j, '}')) {
        return "nothing to set";
    }
    do {
        bool dev_found;
        {{prefix_lc}}_str(&j, &dk, &dn);
        {{prefix_lc}}_lit(&j, ':');
        {{prefix_lc}}_find(dk, dn, NULL, 0, &dev_found);
        if (!dev_found) {
            return "unknown device";
        }
        if ({{prefix_lc}}_kind(&j) != 'o') {
            return "a device takes an object of params";
        }
        {{prefix_lc}}_lit(&j, '{');
        if ({{prefix_lc}}_lit(&j, '}')) {
            continue;
        }
        do {
            {{prefix_lc}}_str(&j, &pk, &pn);
            {{prefix_lc}}_lit(&j, ':');
            const {{prefix_lc}}_entry_t *e = {{prefix_lc}}_find(dk, dn, pk, pn, &dev_found);
            if (!e) {
                return "unknown param";
            }
            if (!e->writable) {
                return "param is read-only";
            }
            char kind = {{prefix_lc}}_kind(&j);
            const esp_rmaker_param_val_t *v = esp_rmaker_param_get_val(e->param);
            bool fits = false;
            switch (v ? v->type : RMAKER_VAL_TYPE_INVALID) {
            case RMAKER_VAL_TYPE_BOOLEAN: fits = kind == 'b'; break;
            case RMAKER_VAL_TYPE_INTEGER: fits = kind == 'i'; break;
            case RMAKER_VAL_TYPE_FLOAT:   fits = kind == 'i' || kind == 'f'; break;
            case RMAKER_VAL_TYPE_STRING:  fits = kind == 's'; break;
            case RMAKER_VAL_TYPE_OBJECT:  fits = kind == 'o'; break;
            case RMAKER_VAL_TYPE_ARRAY:   fits = kind == 'a'; break;
            default: break;
            }
            if (!fits) {
                return "wrong type for param";
            }
            {{prefix_lc}}_skip(&j, 2);
            count++;
        } while ({{prefix_lc}}_lit(&j, ','));
        {{prefix_lc}}_lit(&j, '}');
    } while ({{prefix_lc}}_lit(&j, ','));
    return count > 0 ? NULL : "nothing to set";
}

/* ── Work done on RainMaker's work queue ──────────────────────────────
 * Every read of the params — a get, the watch, and the check of a set — runs
 * on RainMaker's own work queue rather than on the console or watch task, so
 * it takes turns with RainMaker's work instead of walking its string values
 * from a task of its own. */

typedef struct {
    SemaphoreHandle_t done;
    char *set;           /* a set's document to check (a copy), or NULL to read every param */
    char *json;          /* every param, for a read */
    const char *why;     /* a set's refusal, NULL when it may go ahead */
    bool finished, abandoned;
} {{prefix_lc}}_job_t;

static portMUX_TYPE s_{{prefix_lc}}_mux = portMUX_INITIALIZER_UNLOCKED;

static void {{prefix_lc}}_job_free({{prefix_lc}}_job_t *job)
{
    free(job->set);
    free(job->json);
    vSemaphoreDelete(job->done);
    free(job);
}

static void {{prefix_lc}}_work(void *arg)
{
    {{prefix_lc}}_job_t *job = ({{prefix_lc}}_job_t *)arg;
    if (job->set) {
        job->why = {{prefix_lc}}_check_set(job->set);
    } else {
        job->json = {{prefix_lc}}_snapshot_build();
    }
    /* Whoever finishes last frees the job: the asker may have stopped waiting. */
    portENTER_CRITICAL(&s_{{prefix_lc}}_mux);
    bool abandoned = job->abandoned;
    job->finished = true;
    portEXIT_CRITICAL(&s_{{prefix_lc}}_mux);
    if (abandoned) {
        {{prefix_lc}}_job_free(job);
    } else {
        xSemaphoreGive(job->done);
    }
}

/* Run a job on the work queue and wait up to 2 s for it. False if it could
 * not be queued or RainMaker did not get to it in time (not started yet);
 * then the job is no longer the caller's. */
/* Set by a marker job queued right after the node is created: RainMaker's
 * own start task is first on the work queue and holds it until the device
 * has a network (portMAX_DELAY), so until the marker has run nothing else
 * runs on the queue, and a job runs here on the console task instead. An
 * unprovisioned device (the studio's virtual device, a board before pairing)
 * would otherwise answer every get, set and watch with "params unavailable". */
static volatile bool s_{{prefix_lc}}_wq_live = false;
static void {{prefix_lc}}_wq_mark(void *arg)
{
    (void)arg;
    s_{{prefix_lc}}_wq_live = true;
}

static bool {{prefix_lc}}_run({{prefix_lc}}_job_t *job)
{
    job->done = xSemaphoreCreateBinary();
    if (job->done && !s_{{prefix_lc}}_wq_live) {
        {{prefix_lc}}_work(job);
        xSemaphoreTake(job->done, 0);
        return true;
    }
    if (!job->done || esp_rmaker_work_queue_add_task({{prefix_lc}}_work, job) != ESP_OK) {
        if (job->done) {
            vSemaphoreDelete(job->done);
        }
        free(job->set);
        free(job);
        return false;
    }
    if (xSemaphoreTake(job->done, pdMS_TO_TICKS(2000)) != pdTRUE) {
        portENTER_CRITICAL(&s_{{prefix_lc}}_mux);
        bool finished = job->finished;
        job->abandoned = !finished;
        portEXIT_CRITICAL(&s_{{prefix_lc}}_mux);
        if (!finished) {
            return false;                            /* the work item frees it */
        }
        xSemaphoreTake(job->done, portMAX_DELAY);    /* it finished as we gave up: its give is on the way */
    }
    return true;
}

/* Every param as one line of JSON, or NULL. */
static char *{{prefix_lc}}_snapshot(void)
{
    {{prefix_lc}}_job_t *job = ({{prefix_lc}}_job_t *)calloc(1, sizeof(*job));
    if (!job || !{{prefix_lc}}_run(job)) {
        return NULL;
    }
    char *json = job->json;
    job->json = NULL;
    {{prefix_lc}}_job_free(job);
    return json;
}

/* Why a set may not go ahead, or NULL. */
static const char *{{prefix_lc}}_check(const char *set)
{
    {{prefix_lc}}_job_t *job = ({{prefix_lc}}_job_t *)calloc(1, sizeof(*job));
    if (job) {
        job->set = strdup(set);
    }
    if (!job || !job->set) {
        free(job);
        return "no memory";
    }
    if (!{{prefix_lc}}_run(job)) {
        return "params unavailable";
    }
    const char *why = job->why;
    {{prefix_lc}}_job_free(job);
    return why;
}

/* The console line a set arrived on was longer than the console takes, so
 * its end was cut off. The command line is `zc params set <tag> "<json>"`
 * with `"` and `\` escaped inside the quotes, which the console has undone in
 * place: what it was is the prefix, the quotes, and one more character for
 * every `"` and `\` in the argument. */
static bool {{prefix_lc}}_cut(char **argv)
{
    const char *arg = argv[4];
    size_t len = (size_t)(arg - argv[0]) + strlen(arg) + 2;
    for (const char *c = arg; *c; c++) {
        len += (*c == '"' || *c == '\\');
    }
    return len + 2 >= APP_CONSOLE_LINE_MAX;
}

/* While watched: the params every 250 ms, printed whole when anything in them changed since the last look. */
static void {{prefix_lc}}_watch_task(void *arg)
{
    char *last = NULL;
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(250));
        if (!s_{{prefix_lc}}_watch) {
            continue;
        }
        char *now = {{prefix_lc}}_snapshot();
        if (!now) {
            continue;
        }
        bool rebase = s_{{prefix_lc}}_rebase;
        s_{{prefix_lc}}_rebase = false;
        if (!rebase && last && strcmp(now, last) != 0) {
            printf("ZC1 {\"report\":%s}\n", now);
        }
        free(last);
        last = now;
    }
}

static int {{prefix_lc}}_cmd(int argc, char **argv)
{
    if (argc < 3 || strcmp(argv[1], "params") != 0) {
        printf("usage: zc params get <tag> | zc params set <tag> <json> | zc params watch <tag> on|off\n");
        return 1;
    }
    const char *verb = argv[2];
    const char *tag = argc > 3 ? argv[3] : "";
    if (!{{prefix_lc}}_tag_ok(tag)) {
        return {{prefix_lc}}_fail("", "bad tag");
    }
    if (strcmp(verb, "get") == 0) {
        char *params = {{prefix_lc}}_snapshot();
        if (!params) {
            return {{prefix_lc}}_fail(tag, "params unavailable");
        }
        printf("ZC1 {\"tag\":\"%s\",\"ok\":true,\"params\":%s}\n", tag, params);
        free(params);
        return 0;
    }
    if (strcmp(verb, "set") == 0) {
        if (argc != 5 || argv[4][0] != '{') {
            return {{prefix_lc}}_fail(tag, "set takes one JSON object");
        }
        const char *why = {{prefix_lc}}_check(argv[4]);
        if (why && strcmp(why, "not JSON") == 0 && {{prefix_lc}}_cut(argv)) {
            why = "line too long for the console";
        }
        if (why) {
            return {{prefix_lc}}_fail(tag, why);
        }
        if (esp_rmaker_handle_set_params(argv[4], strlen(argv[4]), ESP_RMAKER_REQ_SRC_LOCAL) != ESP_OK) {
            return {{prefix_lc}}_fail(tag, "not JSON");
        }
        printf("ZC1 {\"tag\":\"%s\",\"ok\":true}\n", tag);
        return 0;
    }
    if (strcmp(verb, "watch") == 0) {
        bool on = argc == 5 && strcmp(argv[4], "on") == 0;
        if (argc != 5 || (!on && strcmp(argv[4], "off") != 0)) {
            return {{prefix_lc}}_fail(tag, "watch takes on or off");
        }
        if (on && !s_{{prefix_lc}}_task && xTaskCreate({{prefix_lc}}_watch_task, "zc_params", 3072, NULL, tskIDLE_PRIORITY + 1, &s_{{prefix_lc}}_task) != pdPASS) {
            s_{{prefix_lc}}_task = NULL;
            return {{prefix_lc}}_fail(tag, "no memory");
        }
        s_{{prefix_lc}}_rebase = true;
        s_{{prefix_lc}}_watch = on;
        printf("ZC1 {\"tag\":\"%s\",\"ok\":true,\"watch\":%s}\n", tag, on ? "true" : "false");
        return 0;
    }
    return {{prefix_lc}}_fail(tag, "unknown verb");
}
