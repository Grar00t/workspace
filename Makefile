CC ?= gcc
MINGW_CC ?= x86_64-w64-mingw32-gcc
YY_INC ?= third_party
YY_SRC ?= third_party/yyjson.c
CFLAGS := -std=c11 -Wall -Wextra -Werror -O2 -I$(YY_INC)

all: notebook_app backend crowler

notebook_app: src/app.c src/rag_engine.c $(YY_SRC)
	$(CC) $(CFLAGS) src/app.c src/rag_engine.c $(YY_SRC) -lm -o notebook_app

backend: src/backend.c src/crowler.c $(YY_SRC)
	$(CC) $(CFLAGS) -DCROWLER_NO_MAIN src/backend.c src/crowler.c $(YY_SRC) -lm -o backend

crowler: src/crowler.c $(YY_SRC)
	$(CC) $(CFLAGS) src/crowler.c $(YY_SRC) -o crowler

windows: src/backend.c src/crowler.c $(YY_SRC)
	$(MINGW_CC) -std=c11 -Wall -Wextra -O2 -DCROWLER_NO_MAIN -I$(YY_INC) src/backend.c src/crowler.c $(YY_SRC) -lws2_32 -lm -o backend.exe && $(MINGW_CC) -std=c11 -Wall -Wextra -O2 -I$(YY_INC) src/crowler.c $(YY_SRC) -o crowler.exe

clean:
	rm -f notebook_app backend crowler backend.exe crowler.exe
