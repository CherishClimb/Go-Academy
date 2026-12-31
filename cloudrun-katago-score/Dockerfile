# Fun with Go Academy — Lightweight Cloud Run CPU KataGo Scoring Service
# Pure CPU (Eigen AVX2) + b10c128 (~14 MB) — fast cold starts (~2-4s), ~0.5-1s/game, fits Cloud Run free tier!
FROM python:3.11-slim-bookworm

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    KATAGO_BIN=/app/katago \
    KATAGO_MODEL=/app/model.txt.gz \
    KATAGO_CONFIG=/app/score.cfg

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    curl unzip ca-certificates libzip4 libgomp1 \
    && rm -rf /var/lib/apt/lists/*

# Download precompiled KataGo Eigen AVX2 CPU binary (Linux x86_64).
# KataGo v1.16+ Linux zips ship an AppImage — extract it once at Docker build time
# so it runs natively without FUSE in Docker & Cloud Run (gen1/gen2) with faster cold starts.
ARG KATAGO_URL="https://github.com/lightvector/KataGo/releases/download/v1.19.0/katago-v1.19.0-eigenavx2-linux-x64.zip"
RUN curl -fsSL "${KATAGO_URL}" -o /tmp/katago.zip \
    && unzip -q /tmp/katago.zip -d /tmp/katago_ext \
    && KATAGO_RAW="$(find /tmp/katago_ext -type f -name katago | head -n 1)" \
    && chmod +x "${KATAGO_RAW}" \
    && cd /tmp/katago_ext \
    && if "${KATAGO_RAW}" --appimage-extract >/dev/null 2>&1 && [ -d /tmp/katago_ext/squashfs-root ]; then \
         mv /tmp/katago_ext/squashfs-root /app/katago-app; \
         printf '#!/bin/sh\nexec /app/katago-app/AppRun "$@"\n' > /app/katago; \
         chmod +x /app/katago; \
       else \
         mv "${KATAGO_RAW}" /app/katago; \
       fi \
    && rm -rf /tmp/katago.zip /tmp/katago_ext \
    && /app/katago version

# Bake lightweight high-dan b10c128 KataGo neural network (~14 MB) into image
ARG MODEL_URL="https://media.katagotraining.org/uploaded/networks/models/kata1/kata1-b10c128-s1141046784-d204142634.txt.gz"
RUN curl -fsSL "${MODEL_URL}" -o /app/model.txt.gz

COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt

COPY score.cfg tsumego_frame.py solver_core.py scorer.py main.py /app/
RUN python -c "import main, uvicorn; print('main & uvicorn imported ok')"

EXPOSE 8080

CMD ["sh", "-c", "echo \"[boot] starting katago-score-cpu on port ${PORT:-8080}\" && exec python -u -m uvicorn main:app --host 0.0.0.0 --port ${PORT:-8080} --loop asyncio"]
