#ifndef RAG_ENGINE_H
#define RAG_ENGINE_H

#include <stddef.h>
#include <stdbool.h>

typedef struct {
    char *text;
    float *vec;
    size_t dim;
} RagChunk;

typedef struct {
    RagChunk *items;
    size_t count;
    char model_id[128];
} RagIndex;

float rag_cosine_sim(const float *a, const float *b, size_t dim);
bool rag_check_drift(const RagIndex *idx, const char *active_model);
void rag_free_index(RagIndex *idx);

#endif
