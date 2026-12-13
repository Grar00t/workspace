#define _POSIX_C_SOURCE 200809L
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdbool.h>
#include "yyjson.h"

static bool is_safe_http_url(const char *url) {
    if (!url) return false;
    if (strncmp(url, "http://", 7) != 0 && strncmp(url, "https://", 8) != 0) return false;
    if (strstr(url, "169.254.169.254")) return false;
    if (strchr(url, '\'') || strchr(url, '"') || strchr(url, '`') || strchr(url, '$')) return false;
    return true;
}

static char *extract_visible_text(const char *html) {
    size_t len = strlen(html);
    char *out = malloc(len + 1);
    if (!out) return NULL;
    size_t w = 0;
    bool in_tag = false;
    bool last_space = true;
    for (size_t i = 0; i < len; i++) {
        char c = html[i];
        if (c == '<') {
            in_tag = true;
            if (!last_space) { out[w++] = ' '; last_space = true; }
            continue;
        }
        if (c == '>') {
            in_tag = false;
            continue;
        }
        if (in_tag) continue;
        if (c == '\r' || c == '\n' || c == '\t' || c == ' ') {
            if (!last_space) { out[w++] = ' '; last_space = true; }
        } else {
            out[w++] = c;
            last_space = false;
        }
    }
    out[w] = '\0';
    return out;
}

static char *read_file_bytes(const char *path, size_t *out_len) {
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    if (fseek(f, 0, SEEK_END) != 0) { fclose(f); return NULL; }
    long sz = ftell(f);
    rewind(f);
    if (sz <= 0 || sz > 8 * 1024 * 1024) { fclose(f); return NULL; }
    char *buf = malloc((size_t)sz + 1);
    if (!buf) { fclose(f); return NULL; }
    size_t rd = fread(buf, 1, (size_t)sz, f);
    fclose(f);
    buf[rd] = '\0';
    if (out_len) *out_len = rd;
    return buf;
}

int crawl_url_to_json(const char *url, const char *out_path) {
    if (!is_safe_http_url(url)) {
        fprintf(stderr, "Blocked or invalid URL: %s\n", url ? url : "");
        return 1;
    }
    char cmd[4096];
    snprintf(cmd, sizeof(cmd), "curl -fsSL --max-time 15 -A 'NotebookC11-Crawler/1.0' '%s'", url);
    FILE *fp = popen(cmd, "r");
    if (!fp) return 2;

    size_t cap = 8192, len = 0;
    char *buf = malloc(cap);
    if (!buf) { pclose(fp); return 2; }
    size_t r;
    while ((r = fread(buf + len, 1, cap - len - 1, fp)) > 0) {
        len += r;
        if (len > 4 * 1024 * 1024) break;
        if (cap - len - 1 < 1024) {
            cap *= 2;
            char *next = realloc(buf, cap);
            if (!next) { free(buf); pclose(fp); return 2; }
            buf = next;
        }
    }
    buf[len] = '\0';
    int rc = pclose(fp);
    if (rc != 0 || len == 0) {
        free(buf);
        fprintf(stderr, "Live crawl failed for %s\n", url);
        return 3;
    }

    char *text = extract_visible_text(buf);
    free(buf);
    if (!text) return 2;

    unsigned long tbytes = (unsigned long)strlen(text);
    yyjson_mut_doc *doc = yyjson_mut_doc_new(NULL);
    yyjson_mut_val *root = yyjson_mut_obj(doc);
    yyjson_mut_doc_set_root(doc, root);
    yyjson_mut_obj_add_str(doc, root, "url", url);
    yyjson_mut_obj_add_uint(doc, root, "text_bytes", (uint64_t)tbytes);
    yyjson_mut_obj_add_str(doc, root, "text", text);
    char *json = yyjson_mut_write(doc, YYJSON_WRITE_PRETTY, NULL);

    FILE *f = fopen(out_path ? out_path : "/home/user/notebook-c11-app/out/crawl.json", "w");
    if (f && json) fputs(json, f);
    if (f) fclose(f);

    printf("crawled_url=%s bytes=%lu\n", url, tbytes);
    free(json);
    yyjson_mut_doc_free(doc);
    free(text);
    return 0;
}

int searxng_query_to_json(const char *query, const char *out_path) {
    const char *base = getenv("SEARXNG_URL");
    if (!base || !*base) {
        fprintf(stderr, "Zero-mock error: set SEARXNG_URL (e.g. http://127.0.0.1:8888) for web search.\n");
        return 2;
    }
    char cmd[4096];
    snprintf(cmd, sizeof(cmd),
             "curl -fsS --get --data-urlencode 'q=%s' --data-urlencode 'format=json' '%s/search'",
             query, base);
    FILE *fp = popen(cmd, "r");
    if (!fp) return 2;

    size_t cap = 8192, len = 0;
    char *buf = malloc(cap);
    if (!buf) { pclose(fp); return 2; }
    size_t r;
    while ((r = fread(buf + len, 1, cap - len - 1, fp)) > 0) {
        len += r;
        if (cap - len - 1 < 1024) {
            cap *= 2;
            char *next = realloc(buf, cap);
            if (!next) { free(buf); pclose(fp); return 2; }
            buf = next;
        }
    }
    buf[len] = '\0';
    int rc = pclose(fp);
    if (rc != 0 || len == 0) {
        free(buf);
        fprintf(stderr, "SearXNG search failed for query: %s\n", query);
        return 3;
    }

    FILE *f = fopen(out_path ? out_path : "/home/user/notebook-c11-app/out/search.json", "w");
    if (f) { fputs(buf, f); fclose(f); }
    printf("searxng_bytes=%lu\n", (unsigned long)len);
    free(buf);
    return 0;
}

int ingest_source_file_to_json(const char *file_path, const char *out_path) {
    size_t raw_len = 0;
    char *raw = read_file_bytes(file_path, &raw_len);
    if (!raw) {
        fprintf(stderr, "Cannot read source file: %s\n", file_path);
        return 1;
    }
    const char *dot = strrchr(file_path, '.');
    bool is_html = dot && (strcmp(dot, ".html") == 0 || strcmp(dot, ".htm") == 0);
    char *text = is_html ? extract_visible_text(raw) : strdup(raw);
    free(raw);
    if (!text) return 2;

    yyjson_mut_doc *doc = yyjson_mut_doc_new(NULL);
    yyjson_mut_val *root = yyjson_mut_obj(doc);
    yyjson_mut_doc_set_root(doc, root);
    yyjson_mut_obj_add_str(doc, root, "source", file_path);
    yyjson_mut_obj_add_uint(doc, root, "chars", (uint64_t)strlen(text));
    yyjson_mut_obj_add_str(doc, root, "content", text);
    char *json = yyjson_mut_write(doc, YYJSON_WRITE_PRETTY, NULL);

    FILE *f = fopen(out_path ? out_path : "/home/user/notebook-c11-app/out/source.json", "w");
    if (f && json) fputs(json, f);
    if (f) fclose(f);

    printf("ingested_file=%s chars=%lu\n", file_path, (unsigned long)strlen(text));
    free(json);
    yyjson_mut_doc_free(doc);
    free(text);
    return 0;
}

#ifndef CROWLER_NO_MAIN
int main(int argc, char **argv) {
    if (argc >= 3 && strcmp(argv[1], "--search") == 0) {
        return searxng_query_to_json(argv[2], argc > 3 ? argv[3] : "/home/user/notebook-c11-app/out/search.json");
    }
    if (argc >= 3 && strcmp(argv[1], "--ingest") == 0) {
        return ingest_source_file_to_json(argv[2], argc > 3 ? argv[3] : "/home/user/notebook-c11-app/out/source.json");
    }
    if (argc < 2) {
        fprintf(stderr, "Usage: crowler <https://url> [out.json] | --search <query> [out.json] | --ingest <file> [out.json]\n");
        return 1;
    }
    return crawl_url_to_json(argv[1], argc > 2 ? argv[2] : "/home/user/notebook-c11-app/out/crawl.json");
}
#endif
