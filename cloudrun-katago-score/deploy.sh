#!/usr/bin/env bash
# One-command deploy of the lightweight CPU KataGo scoring service to Google Cloud Run.
# No GPU required! Fits comfortably inside Cloud Run's free tier for academy scale.
set -euo pipefail

PROJECT_ID="${PROJECT_ID:-fun-with-go-academy}"
REGION="${REGION:-europe-west1}"
SERVICE_NAME="${SERVICE_NAME:-katago-score-cpu}"

echo "Deploying ${SERVICE_NAME} (2 vCPU, 1 GiB RAM, no GPU) to ${PROJECT_ID} (${REGION})..."

gcloud config set project "${PROJECT_ID}"

gcloud run deploy "${SERVICE_NAME}" \
  --source . \
  --region "${REGION}" \
  --platform managed \
  --execution-environment gen2 \
  --allow-unauthenticated \
  --cpu 2 \
  --memory 1Gi \
  --min-instances 0 \
  --max-instances 3 \
  --concurrency 4 \
  --timeout 60 \
  --cpu-boost

SERVICE_URL="$(gcloud run services describe "${SERVICE_NAME}" --region "${REGION}" --format='value(status.url)')"
echo ""
echo "Deployed successfully!"
echo "Service URL: ${SERVICE_URL}"
echo "Health check: curl \"${SERVICE_URL}/health?check_engine=1\""
echo "Add to .env.local:"
echo "VITE_SCORE_API_URL=${SERVICE_URL}"
