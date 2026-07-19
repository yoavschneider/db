FROM python:3.12-slim

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends libgomp1 \
    && rm -rf /var/lib/apt/lists/*

COPY requirements-model-service.txt ./
RUN pip install --no-cache-dir -r requirements-model-service.txt

COPY model_service ./model_service
COPY scripts ./scripts

ENV MODEL_DIR=model_service/models

EXPOSE 8090

CMD ["uvicorn", "model_service.app:app", "--host", "0.0.0.0", "--port", "8090"]
