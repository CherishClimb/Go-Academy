# Fun with Go Academy — Cloud Run NVIDIA L4 GPU KataGo Service
FROM nvidia/cuda:12.1.1-cudnn8-runtime-ubuntu22.04

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    KATAGO_BIN=/app/katago \
    KATAGO_MODEL=/app/model.bin.gz \
    KATAGO_CONFIG=/app/analysis.cfg

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-pip curl unzip ca-certificates libzip4 libgomp1 \
    && rm -rf /var/lib/apt/lists/*

# Download precompiled KataGo CUDA 12.1 Linux x64 binary
ARG KATAGO_URL="https://github.com/lightvector/KataGo/releases/download/v1.19.0/katago-v1.19.0-cuda12.1-cudnn8.9.7-linux-x64.zip"
RUN curl -fsSL "${KATAGO_URL}" -o /tmp/katago.zip \
    && unzip -q /tmp/katago.zip -d /tmp/katago_ext \
    && find /tmp/katago_ext -type f -name katago -exec mv {} /app/katago \; \
    && chmod +x /app/katago \
    && rm -rf /tmp/katago.zip /tmp/katago_ext

# Bake KataGo b18c384nbt neural network weights into image for fast ~5s cold starts
ARG MODEL_URL="https://media.katagotraining.org/uploaded/networks/models/kata1/kata1-b18c384nbt-s9996604416-d4316597426.bin.gz"
RUN curl -fsSL "${MODEL_URL}" -o /app/model.bin.gz

COPY requirements.txt /app/requirements.txt
RUN pip3 install --no-cache-dir -r /app/requirements.txt

COPY analysis.cfg sgf_core.py tsumego_frame.py solver_core.py analyzer.py main.py /app/
RUN python3 -c "import main, uvicorn; print('main & uvicorn imported ok')"

EXPOSE 8080

CMD ["sh", "-c", "echo \"[boot] starting katago-review-gpu on port ${PORT:-8080}\" && exec python3 -u -m uvicorn main:app --host 0.0.0.0 --port ${PORT:-8080} --loop asyncio"]
