FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    DEMO_DB_PATH=/data/demo.sqlite3 \
    RED_PUBLIC_STAND=1

WORKDIR /srv/red
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt \
    && mkdir -p /data \
    && touch /data/.volume \
    && chown -R 10001:10001 /data

COPY app ./app
USER 10001:10001
EXPOSE 8000

CMD ["python", "-m", "uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
