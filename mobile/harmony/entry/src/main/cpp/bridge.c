// Guide: docs/components/clients.md
// Only the ArkTS shell can supply the key and storage directory.
#ifdef BRIDGE_NODE_TEST
#include <node_api.h>
#else
#include <napi/native_api.h>
#endif
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

extern char *ab_call(const uint8_t *, const char *);
extern char *ab_store(const uint8_t *, const char *, const char *);
extern void ab_free(char *);

typedef struct {
    napi_deferred deferred;
    napi_async_work work;
    uint8_t key[32];
    char *request, *dir, *reply;
    struct timespec submitted;
    unsigned generation;
    bool reset;
} Job;

static atomic_uint generation;
static atomic_uint pending;

static void release(Job *j) {
    if (!j) return;
    for (size_t i = 0; i < sizeof j->key; ++i) ((volatile uint8_t *)j->key)[i] = 0;
    free(j->request);
    free(j->dir);
    ab_free(j->reply);
    free(j);
}

static char *string(napi_env env, napi_value in, size_t limit) {
    size_t n, actual;
    if (napi_get_value_string_utf8(env, in, NULL, 0, &n) != napi_ok || n > limit) return NULL;
    char *s = malloc(n + 1);
    if (!s || napi_get_value_string_utf8(env, in, s, n + 1, &actual) != napi_ok ||
        n != actual || memchr(s, 0, n)) {
        free(s);
        return NULL;
    }
    return s;
}

static void run(napi_env env, void *data) {
    (void)env;
    Job *j = data;
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    // A page gives up at 39 s. Leave 35 s for Rust and never dispatch a
    // queued write from a previous connection after a device switch.
    if (!j->reset && (now.tv_sec - j->submitted.tv_sec >= 4 ||
        (!*j->dir && j->generation != atomic_load(&generation)))) return;
    j->reply = *j->dir ? ab_store(j->key, j->dir, j->request) : ab_call(j->key, j->request);
}

static void finish(napi_env env, napi_status status, void *data) {
    Job *j = data;
    const char *error = *j->dir ? "{\"ok\":false,\"error\":\"DEVICE_STORAGE\"}"
                                 : "{\"ok\":false,\"error\":\"OFFLINE\"}";
    napi_value value;
    const char *out = status == napi_ok && j->reply ? j->reply : error;
    if (napi_create_string_utf8(env, out, NAPI_AUTO_LENGTH, &value) == napi_ok)
        napi_resolve_deferred(env, j->deferred, value);
    napi_delete_async_work(env, j->work);
    atomic_fetch_sub(&pending, 1);
    release(j);
}

static napi_value call(napi_env env, napi_callback_info info) {
    size_t argc = 4, count;
    napi_value args[4], label, promise;
    napi_typedarray_type kind;
    void *bytes;
    Job *j = calloc(1, sizeof *j);
    if (!j || napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 4 ||
        napi_get_typedarray_info(env, args[0], &kind, &count, &bytes, NULL, NULL) != napi_ok ||
        kind != napi_uint8_array || count != sizeof j->key || !bytes ||
        napi_get_value_bool(env, args[3], &j->reset) != napi_ok) goto fail;
    memcpy(j->key, bytes, sizeof j->key);
    j->dir = string(env, args[2], 4096);
    if (!j->dir) goto fail;
    j->request = string(env, args[1], *j->dir ? 642*1024 : 96*1024);
    if (!j->request || (!j->reset && atomic_load(&pending) >= 48)) goto fail;
    j->generation = j->reset ? atomic_fetch_add(&generation, 1) + 1 : atomic_load(&generation);
    clock_gettime(CLOCK_MONOTONIC, &j->submitted);
    if (napi_create_string_utf8(env, "AgentBridge", NAPI_AUTO_LENGTH, &label) != napi_ok ||
        napi_create_promise(env, &j->deferred, &promise) != napi_ok ||
        napi_create_async_work(env, NULL, label, run, finish, j, &j->work) != napi_ok) goto fail;
    atomic_fetch_add(&pending, 1);
    if (napi_queue_async_work(env, j->work) == napi_ok) return promise;
    atomic_fetch_sub(&pending, 1);
    napi_delete_async_work(env, j->work);
fail:
    release(j);
    napi_throw_error(env, NULL, "Request unavailable");
    return NULL;
}

static napi_value init(napi_env env, napi_value exports) {
    napi_property_descriptor desc = { .utf8name="call", .method=call, .attributes=napi_default };
    return napi_define_properties(env, exports, 1, &desc) == napi_ok ? exports : NULL;
}
#ifdef BRIDGE_NODE_TEST
NAPI_MODULE(bridge, init)
#else
static napi_module bridge = { .nm_version=1, .nm_register_func=init, .nm_modname="bridge" };
__attribute__((constructor)) static void register_bridge(void) { napi_module_register(&bridge); }
#endif
