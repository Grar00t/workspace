#include "rag_engine.h"
#include <math.h>
#include <stdlib.h>
#include <string.h>

float rag_cosine_sim(const float *a, const float *b, size_t dim) {
    if (!a || !b || dim == 0) return 0.0f;
    double dot = 0.0, na = 0.0, nb = 0.0;
    for (size_t i = 0; i < dim; i++) {
        dot += (double)a[i] * (double)b[i];
        na  += (double)a[i] * (double)a[i];
        nb  += (double)b[i] * (double)b[i];
    }
    if (na <= 0.0 || nb <= 0.0) return 0.0f;
    return (float)(dot / (sqrt(na) * sqrt(nb)));
}

bool rag_check_drift(const RagIndex *idx, const char *active_model) {
    if (!idx || !active_model || !*active_model || !idx->model_id[0]) return false;
    return strcmp(idx->model_id, active_model) != 0;
}

void rag_free_index(RagIndex *idx) {
    if (!idx) return;
    for (size_t i = 0; i < idx->count; i++) {
        free(idx->items[i].text);
        free(idx->items[i].vec);
    }
    free(idx->items);
    idx->items = NULL;
    idx->count = 0;
}
