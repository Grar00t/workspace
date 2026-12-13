#define _POSIX_C_SOURCE 200809L
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "yyjson.h"

typedef enum {
    PROV_OLLAMA = 0,
    PROV_LLAMACPP,
    PROV_OPENAI_COMPAT
} ProviderKind;

typedef struct {
    const char *slot;
    const char *env_url;
    const char *env_model;
    const char *env_key;
    ProviderKind default_prov;
} SlotSpec;

static const SlotSpec SLOTS[14] = {
    {"MODEL_CHAT",             "MODEL_CHAT_URL",             "MODEL_CHAT",             "OPENAI_API_KEY", PROV_OLLAMA},
    {"MODEL_FAST",             "MODEL_FAST_URL",             "MODEL_FAST",             "OPENAI_API_KEY", PROV_OLLAMA},
    {"MODEL_EMBEDDINGS",       "MODEL_EMBEDDINGS_URL",       "MODEL_EMBEDDINGS",       "OPENAI_API_KEY", PROV_OLLAMA},
    {"MODEL_OCR",              "MODEL_OCR_URL",              "MODEL_OCR",              "OPENAI_API_KEY", PROV_OLLAMA},
    {"MODEL_PODCAST",   "MODEL_PODCAST_URL",   "MODEL_PODCAST",   "OPENAI_API_KEY", PROV_OLLAMA},
    {"MODEL_TTS",              "MODEL_TTS_URL",              "MODEL_TTS",              "OPENAI_API_KEY", PROV_OLLAMA},
    {"MODEL_IMAGE",            "MODEL_IMAGE_URL",            "MODEL_IMAGE",            "OPENAI_API_KEY", PROV_OLLAMA},
    {"MODEL_VIDEO", "MODEL_VIDEO_URL", "MODEL_VIDEO", "OPENAI_API_KEY", PROV_OLLAMA},
    {"MODEL_SLIDES",           "MODEL_SLIDES_URL",           "MODEL_SLIDES",           "OPENAI_API_KEY", PROV_OLLAMA},
    {"MODEL_MINDMAP",          "MODEL_MINDMAP_URL",          "MODEL_MINDMAP",          "OPENAI_API_KEY", PROV_OLLAMA},
    {"MODEL_FLASHCARDS",       "MODEL_FLASHCARDS_URL",       "MODEL_FLASHCARDS",       "OPENAI_API_KEY", PROV_OLLAMA},
    {"MODEL_REPORTS",           "MODEL_REPORTS_URL",           "MODEL_REPORTS",           "OPENAI_API_KEY", PROV_OLLAMA},
    {"MODEL_QUIZ",             "MODEL_QUIZ_URL",             "MODEL_QUIZ",             "OPENAI_API_KEY", PROV_OLLAMA},
    {"MODEL_DIAGRAM",          "MODEL_DIAGRAM_URL",          "MODEL_DIAGRAM",          "OPENAI_API_KEY", PROV_OLLAMA}
};

static const SlotSpec *find_slot(const char *name) {
    for (size_t i = 0; i < 14; i++) {
        if (strcmp(SLOTS[i].slot, name) == 0) return &SLOTS[i];
    }
    return NULL;
}

static ProviderKind resolve_provider(const char *url, ProviderKind fallback) {
    const char *explicit_p = getenv("MODEL_PROVIDER");
    if (explicit_p && *explicit_p) {
        if (strcmp(explicit_p, "ollama") == 0) return PROV_OLLAMA;
        if (strcmp(explicit_p, "llamacpp") == 0 || strcmp(explicit_p, "llama.cpp") == 0) return PROV_LLAMACPP;
        if (strcmp(explicit_p, "openai") == 0) return PROV_OPENAI_COMPAT;
    }
    if (!url) return fallback;
    if (strstr(url, ":11434") || strstr(url, "/api/")) return PROV_OLLAMA;
    if (strstr(url, ":8080") || strstr(url, "/completion")) return PROV_LLAMACPP;
    return PROV_OPENAI_COMPAT;
}

static char *strip_think(const char *src) {
    size_t len = strlen(src);
    char *out = malloc(len + 1);
    if (!out) return NULL;
    size_t w = 0;
    const char *p = src;
    while (*p) {
        if (strncmp(p, "<think>", 7) == 0) {
            const char *end = strstr(p + 7, "</think>");
            if (end) {
                p = end + 8;
                continue;
            }
        }
        out[w++] = *p++;
    }
    out[w] = '\0';
    return out;
}

static char *build_payload(ProviderKind prov, const char *model, const char *prompt, bool json_mode) {
    yyjson_mut_doc *doc = yyjson_mut_doc_new(NULL);
    yyjson_mut_val *root = yyjson_mut_obj(doc);
    yyjson_mut_doc_set_root(doc, root);

    yyjson_mut_obj_add_str(doc, root, "model", model);
    yyjson_mut_val *msgs = yyjson_mut_arr(doc);
    yyjson_mut_val *m = yyjson_mut_obj(doc);
    yyjson_mut_obj_add_str(doc, m, "role", "user");
    yyjson_mut_obj_add_str(doc, m, "content", prompt);
    yyjson_mut_arr_add_val(msgs, m);
    yyjson_mut_obj_add_val(doc, root, "messages", msgs);
    yyjson_mut_obj_add_bool(doc, root, "stream", false);
    if (prov == PROV_OLLAMA) {
        if (json_mode) yyjson_mut_obj_add_str(doc, root, "format", "json");
    } else if (json_mode) {
        yyjson_mut_val *rf = yyjson_mut_obj(doc);
        yyjson_mut_obj_add_str(doc, rf, "type", "json_object");
        yyjson_mut_obj_add_val(doc, root, "response_format", rf);
    }

    char *out = yyjson_mut_write(doc, 0, NULL);
    yyjson_mut_doc_free(doc);
    return out;
}

static char *extract_text_from_json(const char *raw_json) {
    yyjson_doc *doc = yyjson_read(raw_json, strlen(raw_json), 0);
    if (!doc) return NULL;
    yyjson_val *root = yyjson_doc_get_root(doc);
    const char *found = NULL;

    yyjson_val *msg = yyjson_obj_get(root, "message");
    if (msg && yyjson_is_obj(msg)) {
        yyjson_val *c = yyjson_obj_get(msg, "content");
        if (c && yyjson_is_str(c)) found = yyjson_get_str(c);
    }
    if (!found) {
        yyjson_val *r = yyjson_obj_get(root, "response");
        if (r && yyjson_is_str(r)) found = yyjson_get_str(r);
    }
    if (!found) {
        yyjson_val *c = yyjson_obj_get(root, "content");
        if (c && yyjson_is_str(c)) found = yyjson_get_str(c);
    }
    if (!found) {
        yyjson_val *choices = yyjson_obj_get(root, "choices");
        if (choices && yyjson_is_arr(choices) && yyjson_arr_size(choices) > 0) {
            yyjson_val *first = yyjson_arr_get_first(choices);
            yyjson_val *m = yyjson_obj_get(first, "message");
            yyjson_val *c = yyjson_obj_get(m, "content");
            if (c && yyjson_is_str(c)) found = yyjson_get_str(c);
        }
    }
    if (!found) {
        yyjson_val *candidates = yyjson_obj_get(root, "candidates");
        if (candidates && yyjson_is_arr(candidates) && yyjson_arr_size(candidates) > 0) {
            yyjson_val *first = yyjson_arr_get_first(candidates);
            yyjson_val *cobj = yyjson_obj_get(first, "content");
            yyjson_val *parts = yyjson_obj_get(cobj, "parts");
            if (parts && yyjson_is_arr(parts) && yyjson_arr_size(parts) > 0) {
                yyjson_val *p0 = yyjson_arr_get_first(parts);
                yyjson_val *t = yyjson_obj_get(p0, "text");
                if (t && yyjson_is_str(t)) found = yyjson_get_str(t);
            }
        }
    }

    char *copy = found ? strdup(found) : NULL;
    yyjson_doc_free(doc);
    return copy;
}

static char *post_json(const char *url, const char *key, const char *body) {
    char path[] = "/tmp/nb_c11_post_XXXXXX";
    int fd = mkstemp(path);
    if (fd < 0) return NULL;
    size_t blen = strlen(body), off = 0;
    while (off < blen) {
        ssize_t w = write(fd, body + off, blen - off);
        if (w <= 0) { close(fd); unlink(path); return NULL; }
        off += (size_t)w;
    }
    if (close(fd) != 0) { unlink(path); return NULL; }

    char cmd[8192];
    if (key && *key) {
        snprintf(cmd, sizeof(cmd),
                 "curl -fsS -X POST '%s' -H 'Content-Type: application/json' -H 'Authorization: Bearer %s' --data-binary '@%s'",
                 url, key, path);
    } else {
        snprintf(cmd, sizeof(cmd),
                 "curl -fsS -X POST '%s' -H 'Content-Type: application/json' --data-binary '@%s'",
                 url, path);
    }

    FILE *fp = popen(cmd, "r");
    if (!fp) { unlink(path); return NULL; }

    size_t cap = 4096, len = 0;
    char *buf = malloc(cap);
    if (!buf) { pclose(fp); unlink(path); return NULL; }

    size_t r;
    while ((r = fread(buf + len, 1, cap - len - 1, fp)) > 0) {
        len += r;
        if (cap - len - 1 < 512) {
            cap *= 2;
            char *next = realloc(buf, cap);
            if (!next) { free(buf); pclose(fp); unlink(path); return NULL; }
            buf = next;
        }
    }
    buf[len] = '\0';
    int st = pclose(fp);
    unlink(path);
    if (st != 0) { free(buf); return NULL; }
    return buf;
}

static void save_txt_artifact(const char *slot, const char *text) {
    FILE *tf = fopen("/home/user/notebook-c11-app/out/output.txt", "w");
    if (tf) {
        fprintf(tf, "[%s]\n%s\n", slot, text);
        fclose(tf);
    }
}

int main(int argc, char **argv) {
    const char *slot_name = (argc > 1) ? argv[1] : "MODEL_CHAT";
    const char *prompt    = (argc > 2) ? argv[2] : "";
    bool json_mode        = (argc > 3 && strcmp(argv[3], "--json") == 0);

    if (!*prompt) {
        fprintf(stderr, "Missing Input: empty prompt for %s\n", slot_name);
        return 4;
    }

    const SlotSpec *s = find_slot(slot_name);
    if (!s) {
        fprintf(stderr, "Unconfigured: unknown slot %s\n", slot_name);
        return 1;
    }

    const char *url   = getenv(s->env_url);
    const char *model = getenv(s->env_model);
    const char *key   = getenv(s->env_key);
    if (!url || !*url || !model || !*model) {
        fprintf(stderr, "Unconfigured: set %s and %s before running %s.\n",
                s->env_url, s->env_model, s->slot);
        return 2;
    }

    ProviderKind prov = resolve_provider(url, s->default_prov);
    char *body = build_payload(prov, model, prompt, json_mode);
    char *raw = body ? post_json(url, key, body) : NULL;
    free(body);
    if (!raw) {
        fprintf(stderr, "Endpoint Unreachable: HTTP call failed against %s\n", url);
        return 3;
    }

    char *extracted = extract_text_from_json(raw);
    char *clean = strip_think(extracted ? extracted : raw);
    const char *final_text = clean ? clean : (extracted ? extracted : raw);

    save_txt_artifact(s->slot, final_text);
    printf("%s\n", final_text);

    free(clean);
    free(extracted);
    free(raw);
    return 0;
}
