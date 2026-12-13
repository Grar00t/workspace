#ifndef SLOTS_14_H
#define SLOTS_14_H

#include <stddef.h>
#include <string.h>

typedef enum {
    PROV_OLLAMA = 0,
    PROV_LLAMACPP,
    PROV_OPENAI_COMPAT,
    PROV_ANTHROPIC
} ProviderKind;

typedef struct {
    const char *slot;
    const char *env_url;
    const char *env_model;
    const char *env_key;
    ProviderKind default_prov;
} SlotSpec;

static const SlotSpec SLOTS_14[14] = {
    {"MODEL_CHAT",        "MODEL_CHAT_URL",        "MODEL_CHAT",        "OPENAI_API_KEY", PROV_LLAMACPP},
    {"MODEL_FAST",        "MODEL_FAST_URL",        "MODEL_FAST",        "OPENAI_API_KEY", PROV_LLAMACPP},
    {"MODEL_EMBEDDINGS",  "MODEL_EMBEDDINGS_URL",  "MODEL_EMBEDDINGS",  "OPENAI_API_KEY", PROV_LLAMACPP},
    {"MODEL_OCR",         "MODEL_OCR_URL",         "MODEL_OCR",         "OPENAI_API_KEY", PROV_LLAMACPP},
    {"MODEL_PODCAST",     "MODEL_PODCAST_URL",     "MODEL_PODCAST",     "OPENAI_API_KEY", PROV_LLAMACPP},
    {"MODEL_TTS",         "MODEL_TTS_URL",         "MODEL_TTS",         "OPENAI_API_KEY", PROV_LLAMACPP},
    {"MODEL_IMAGE",       "MODEL_IMAGE_URL",       "MODEL_IMAGE",       "OPENAI_API_KEY", PROV_LLAMACPP},
    {"MODEL_VIDEO",       "MODEL_VIDEO_URL",       "MODEL_VIDEO",       "OPENAI_API_KEY", PROV_LLAMACPP},
    {"MODEL_SLIDES",      "MODEL_SLIDES_URL",      "MODEL_SLIDES",      "OPENAI_API_KEY", PROV_LLAMACPP},
    {"MODEL_MINDMAP",     "MODEL_MINDMAP_URL",     "MODEL_MINDMAP",     "OPENAI_API_KEY", PROV_LLAMACPP},
    {"MODEL_FLASHCARDS",  "MODEL_FLASHCARDS_URL",  "MODEL_FLASHCARDS",  "OPENAI_API_KEY", PROV_LLAMACPP},
    {"MODEL_REPORTS",     "MODEL_REPORTS_URL",     "MODEL_REPORTS",     "OPENAI_API_KEY", PROV_LLAMACPP},
    {"MODEL_QUIZ",        "MODEL_QUIZ_URL",        "MODEL_QUIZ",        "OPENAI_API_KEY", PROV_LLAMACPP},
    {"MODEL_DIAGRAM",     "MODEL_DIAGRAM_URL",     "MODEL_DIAGRAM",     "OPENAI_API_KEY", PROV_LLAMACPP}
};

static inline const SlotSpec *find_slot_14(const char *name) {
    if (!name) return NULL;
    for (size_t i = 0; i < 14; i++) {
        if (strcmp(SLOTS_14[i].slot, name) == 0) return &SLOTS_14[i];
    }
    return NULL;
}

#endif
