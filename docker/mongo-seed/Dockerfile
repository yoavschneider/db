FROM python:3.13-slim

WORKDIR /app

COPY requirements-mongo.txt .
RUN pip install --no-cache-dir -r requirements-mongo.txt

COPY data ./data
COPY models ./models
COPY scripts/import_mongo.py ./scripts/import_mongo.py

CMD ["python", "scripts/import_mongo.py"]
