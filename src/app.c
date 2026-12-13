#define _POSIX_C_SOURCE 200809L
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdbool.h>
#include <unistd.h>
#include <arpa/inet.h>
#include <sys/socket.h>
#include "yyjson.h"

typedef enum {
    PROV_OLLAMA = 0,
    PROV_OPENAI_COMPAT
} ProviderKind;

typedef struct {
    const char *slot;
    const char *env_url;
    const char *env_model;
    const char *env_key;
    ProviderKind default_provider;
} SlotSpec;

static const SlotSpec SLOTS[14] = {
    {"MODEL_CHAT",             "MODEL_CHAT_URL",             "MODEL_CHAT",             "OPENAI_API_KEY", PROV_OPENAI_COMPAT},
    {"MODEL_FAST",             "MODEL_FAST_URL",             "MODEL_FAST",             "OPENAI_API_KEY", PROV_OPENAI_COMPAT},
    {"MODEL_EMBEDDINGS",       "MODEL_EMBEDDINGS_URL",       "MODEL_EMBEDDINGS",       "OPENAI_API_KEY", PROV_OPENAI_COMPAT},
    {"MODEL_OCR",              "MODEL_OCR_URL",              "MODEL_OCR",              "OPENAI_API_KEY", PROV_OPENAI_COMPAT},
    {"MODEL_PODCAST",   "MODEL_PODCAST_URL",   "MODEL_PODCAST",   "OPENAI_API_KEY", PROV_OPENAI_COMPAT},
    {"MODEL_TTS",              "MODEL_TTS_URL",              "MODEL_TTS",              "OPENAI_API_KEY", PROV_OPENAI_COMPAT},
    {"MODEL_IMAGE",            "MODEL_IMAGE_URL",            "MODEL_IMAGE",            "OPENAI_API_KEY", PROV_OPENAI_COMPAT},
    {"MODEL_VIDEO", "MODEL_VIDEO_URL", "MODEL_VIDEO", "OPENAI_API_KEY", PROV_OPENAI_COMPAT},
    {"MODEL_SLIDES",           "MODEL_SLIDES_URL",           "MODEL_SLIDES",           "OPENAI_API_KEY", PROV_OPENAI_COMPAT},
    {"MODEL_MINDMAP",          "MODEL_MINDMAP_URL",          "MODEL_MINDMAP",          "OPENAI_API_KEY", PROV_OPENAI_COMPAT},
    {"MODEL_FLASHCARDS",       "MODEL_FLASHCARDS_URL",       "MODEL_FLASHCARDS",       "OPENAI_API_KEY", PROV_OPENAI_COMPAT},
    {"MODEL_REPORTS",           "MODEL_REPORTS_URL",           "MODEL_REPORTS",           "OPENAI_API_KEY", PROV_OPENAI_COMPAT},
    {"MODEL_QUIZ",             "MODEL_QUIZ_URL",             "MODEL_QUIZ",             "OPENAI_API_KEY", PROV_OPENAI_COMPAT},
    {"MODEL_DIAGRAM",          "MODEL_DIAGRAM_URL",          "MODEL_DIAGRAM",          "OPENAI_API_KEY", PROV_OPENAI_COMPAT}
};

static ProviderKind detect_provider(const char *url, ProviderKind fallback) {
    if (!url) return fallback;
    if (strstr(url, "/api/chat") || strstr(url, "/api/generate") || strstr(url, ":11434")) {
        return PROV_OLLAMA;
    }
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

static const SlotSpec *find_slot(const char *name) {
    for (size_t i = 0; i < 14; i++) {
        if (strcmp(SLOTS[i].slot, name) == 0) return &SLOTS[i];
    }
    return NULL;
}

static char *build_request_json(ProviderKind prov, const char *model, const char *prompt, bool json_mode) {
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

static char *run_curl_json_file(const char *url, const char *key, const char *json_body) {
    char path[] = "/tmp/nb_c11_req_XXXXXX";
    int fd = mkstemp(path);
    if (fd < 0) return NULL;
    size_t blen = strlen(json_body);
    size_t written = 0;
    while (written < blen) {
        ssize_t n = write(fd, json_body + written, blen - written);
        if (n <= 0) {
            close(fd);
            unlink(path);
            return NULL;
        }
        written += (size_t)n;
    }
    if (close(fd) != 0) {
        unlink(path);
        return NULL;
    }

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
    if (!fp) {
        unlink(path);
        return NULL;
    }

    size_t cap = 4096, len = 0;
    char *buf = malloc(cap);
    if (!buf) {
        pclose(fp);
        unlink(path);
        return NULL;
    }
    size_t r;
    while ((r = fread(buf + len, 1, cap - len - 1, fp)) > 0) {
        len += r;
        if (cap - len - 1 < 512) {
            cap *= 2;
            char *next = realloc(buf, cap);
            if (!next) {
                free(buf);
                pclose(fp);
                unlink(path);
                return NULL;
            }
            buf = next;
        }
    }
    buf[len] = '\0';
    int status = pclose(fp);
    unlink(path);
    if (status != 0) {
        free(buf);
        return NULL;
    }
    return buf;
}

static void write_export_files(const char *slot_name, const char *prompt, const char *clean_output) {
    yyjson_mut_doc *doc = yyjson_mut_doc_new(NULL);
    yyjson_mut_val *root = yyjson_mut_obj(doc);
    yyjson_mut_doc_set_root(doc, root);
    yyjson_mut_obj_add_str(doc, root, "slot", slot_name);
    yyjson_mut_obj_add_str(doc, root, "prompt", prompt);
    yyjson_mut_obj_add_str(doc, root, "output", clean_output);
    char *json = yyjson_mut_write(doc, YYJSON_WRITE_PRETTY, NULL);
    FILE *jf = fopen("/home/user/notebook-c11-app/out/workspace.json", "w");
    if (jf && json) fputs(json, jf);
    if (jf) fclose(jf);

    FILE *mf = fopen("/home/user/notebook-c11-app/out/notes-and-sources.md", "w");
    if (mf) {
        fprintf(mf, "# Workspace Export\n\n- **Slot:** %s\n- **Prompt:** %s\n\n## Output\n\n%s\n",
                slot_name, prompt, clean_output);
        fclose(mf);
    }
    free(json);
    yyjson_mut_doc_free(doc);
}

static void url_decode_in_place(char *s) {
    char *r = s, *w = s;
    while (*r) {
        if (*r == '+') { *w++ = ' '; r++; }
        else if (*r == '%' && r[1] && r[2]) {
            char hex[3] = { r[1], r[2], 0 };
            *w++ = (char)strtol(hex, NULL, 16);
            r += 3;
        } else { *w++ = *r++; }
    }
    *w = '\0';
}

static bool extract_form_field(const char *body, const char *key, char *dst, size_t dst_sz) {
    size_t klen = strlen(key);
    const char *cur = body;
    while (cur && *cur) {
        if (strncmp(cur, key, klen) == 0 && cur[klen] == '=') {
            cur += klen + 1;
            const char *amp = strchr(cur, '&');
            size_t len = amp ? (size_t)(amp - cur) : strlen(cur);
            if (len >= dst_sz) len = dst_sz - 1;
            memcpy(dst, cur, len);
            dst[len] = '\0';
            url_decode_in_place(dst);
            return true;
        }
        cur = strchr(cur, '&');
        if (cur) cur++;
    }
    return false;
}

static int serve_desktop_ui(int port) {
    int srv = socket(AF_INET, SOCK_STREAM, 0);
    if (srv < 0) return 1;
    int opt = 1;
    setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &opt, sizeof(opt));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = htons((uint16_t)port);

    if (bind(srv, (struct sockaddr *)&addr, sizeof(addr)) < 0 || listen(srv, 16) < 0) {
        close(srv);
        return 1;
    }

    printf("Notebook Studio C11 Desktop listening at http://127.0.0.1:%d (Ctrl+C to stop)\n", port);
    fflush(stdout);

    while (true) {
        int client = accept(srv, NULL, NULL);
        if (client < 0) continue;
        char req[16384];
        ssize_t n = recv(client, req, sizeof(req) - 1, 0);
        if (n <= 0) { close(client); continue; }
        req[n] = '\0';

        char result_buf[8192] = "";
        if (strncmp(req, "POST /run", 9) == 0) {
            const char *b = strstr(req, "\r\n\r\n");
            if (b) {
                b += 4;
                char slot_in[64] = "MODEL_CHAT";
                char prompt_in[4096] = "";
                extract_form_field(b, "slot", slot_in, sizeof(slot_in));
                extract_form_field(b, "prompt", prompt_in, sizeof(prompt_in));
                const SlotSpec *s = find_slot(slot_in);
                if (!s) {
                    snprintf(result_buf, sizeof(result_buf), "Unknown slot: %s", slot_in);
                } else {
                    const char *url = getenv(s->env_url);
                    const char *model = getenv(s->env_model);
                    const char *key = getenv(s->env_key);
                    if (!url || !*url || !model || !*model) {
                        snprintf(result_buf, sizeof(result_buf),
                                 "Zero-mock status: unset %s / %s", s->env_url, s->env_model);
                    } else {
                        ProviderKind prov = detect_provider(url, s->default_provider);
                        char *jreq = build_request_json(prov, model, prompt_in, false);
                        char *raw = jreq ? run_curl_json_file(url, key, jreq) : NULL;
                        free(jreq);
                        if (!raw) {
                            snprintf(result_buf, sizeof(result_buf), "Endpoint unreachable: %s", url);
                        } else {
                            char *cln = strip_think(raw);
                            const char *fin = cln ? cln : raw;
                            write_export_files(s->slot, prompt_in, fin);
                            snprintf(result_buf, sizeof(result_buf), "%s", fin);
                            free(cln);
                            free(raw);
                        }
                    }
                }
            }
        }

        char body[24576];
        int off = snprintf(body, sizeof(body),
            "<!doctype html><html dir=\"ltr\"><head><meta charset=\"utf-8\"><title>Notebook Studio C11</title>"
            "<style>body{font-family:system-ui,sans-serif;max-width:900px;margin:2rem auto;padding:0 1rem;background:#0f1115;color:#e6edf3}"
            "select,textarea,button{background:#161b22;color:#e6edf3;border:1px solid #30363d;padding:8px;border-radius:6px}"
            "textarea{width:100%%;height:110px;margin:8px 0}pre{background:#161b22;padding:12px;border-radius:6px;white-space:pre-wrap}</style></head><body>"
            "<h1>Notebook Studio C11 (Pure Native 14-Slot)</h1>"
            "<button type=\"button\" onclick=\"document.documentElement.dir='rtl'\">العربية (RTL)</button> "
            "<button type=\"button\" onclick=\"document.documentElement.dir='ltr'\">English (LTR)</button>"
            "<form method=\"POST\" action=\"/run\" style=\"margin-top:1rem\"><select name=\"slot\">");
        for (size_t i = 0; i < 14 && off < (int)sizeof(body) - 512; i++) {
            off += snprintf(body + off, sizeof(body) - (size_t)off,
                "<option value=\"%s\">%s</option>", SLOTS[i].slot, SLOTS[i].slot);
        }
        off += snprintf(body + off, sizeof(body) - (size_t)off,
            "</select><textarea name=\"prompt\" placeholder=\"Enter prompt...\"></textarea>"
            "<button type=\"submit\">Run Slot &amp; Export</button></form>");
        if (result_buf[0]) {
            off += snprintf(body + off, sizeof(body) - (size_t)off,
                "<h3>Output (saved to out/workspace.json &amp; out/notes-and-sources.md)</h3><pre>%s</pre>", result_buf);
        }
        off += snprintf(body + off, sizeof(body) - (size_t)off, "<h3>14-Slot Registry</h3><ul>");
        for (size_t i = 0; i < 14 && off < (int)sizeof(body) - 256; i++) {
            const char *u = getenv(SLOTS[i].env_url);
            const char *m = getenv(SLOTS[i].env_model);
            off += snprintf(body + off, sizeof(body) - (size_t)off,
                "<li><b>%s</b>: model=%s | url=%s</li>",
                SLOTS[i].slot, (m && *m) ? m : "unset", (u && *u) ? u : "unset");
        }
        snprintf(body + off, sizeof(body) - (size_t)off, "</ul></body></html>");

        char hdr[512];
        int hlen = snprintf(hdr, sizeof(hdr),
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: %zu\r\nConnection: close\r\n\r\n",
            strlen(body));
        send(client, hdr, (size_t)hlen, 0);
        send(client, body, strlen(body), 0);
        close(client);
    }
}

int main(int argc, char **argv) {
    if (argc > 1 && strcmp(argv[1], "--desktop") == 0) {
        int port = (argc > 2) ? atoi(argv[2]) : 8787;
        return serve_desktop_ui(port > 0 ? port : 8787);
    }

    const char *slot_name = (argc > 1) ? argv[1] : "MODEL_CHAT";
    const char *prompt    = (argc > 2) ? argv[2] : "Summarize workspace";
    bool json_mode = (argc > 3 && strcmp(argv[3], "--json") == 0);

    const SlotSpec *s = find_slot(slot_name);
    if (!s) {
        fprintf(stderr, "Unknown slot: %s\n", slot_name);
        return 1;
    }
    const char *url   = getenv(s->env_url);
    const char *model = getenv(s->env_model);
    const char *key   = getenv(s->env_key);
    if (!url || !*url || !model || !*model) {
        fprintf(stderr, "Zero-mock error: set %s and %s before running %s.\n",
                s->env_url, s->env_model, s->slot);
        return 2;
    }

    ProviderKind prov = detect_provider(url, s->default_provider);
    char *body = build_request_json(prov, model, prompt, json_mode);
    char *raw_resp = body ? run_curl_json_file(url, key, body) : NULL;
    free(body);

    if (!raw_resp) {
        fprintf(stderr, "Request failed against %s\n", url);
        return 3;
    }
    char *cleaned = strip_think(raw_resp);
    write_export_files(s->slot, prompt, cleaned ? cleaned : raw_resp);
    printf("%s\n", cleaned ? cleaned : raw_resp);
    free(cleaned);
    free(raw_resp);
    return 0;
}
