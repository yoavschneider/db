FROM python:3.12-slim

WORKDIR /app

COPY requirements-model-service.txt ./
RUN pip install --no-cache-dir -r requirements-model-service.txt

COPY model_service ./model_service
COPY data ./data

ENV HISTORY_CSV_PATH=data/sample/train_stop_events_sample.csv
ENV MODEL_DIR=model_service/models

EXPOSE 8090

CMD ["uvicorn", "model_service.app:app", "--host", "0.0.0.0", "--port", "8090"]
