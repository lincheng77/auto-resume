FROM python:3.12-slim AS base
WORKDIR /srv
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1

FROM base AS deps
COPY backend/pyproject.toml backend/uv.lock ./
RUN python -m pip install --no-cache-dir uv==0.14.0 \
    && uv sync --locked --no-dev --no-install-project --no-python-downloads --no-cache

FROM base AS runtime
ENV PATH="/srv/.venv/bin:$PATH"
COPY --from=deps /srv/.venv ./.venv
COPY backend/app ./app
COPY backend/alembic ./alembic
COPY backend/alembic.ini .
COPY backend/data ./data

RUN useradd -r -u 10001 appuser
USER appuser

EXPOSE 8000
CMD ["python", "-m", "uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
