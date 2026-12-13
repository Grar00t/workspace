# Notebook Studio C11

Pure C11 (`-std=c11`) 14-slot sovereign desktop workspace with zero Electron, zero Node.js runtime dependencies, and native Arabic RTL / English LTR support.

## Build
```bash
make clean && make all
```

## Run Desktop UI
```bash
export MODEL_CHAT_URL="http://127.0.0"
export MODEL_CHAT="niyah-tool-router-q4km.gguf"
./notebook_app --desktop 8787
```
