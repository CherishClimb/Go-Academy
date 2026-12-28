#!/usr/bin/env bash
set -euo pipefail

PROJECT_ID="${1:-fun-with-go-academy}"
REGION="${2:-europe-west1}"
SERVICE_NAME="katago-review-gpu"

echo "=== Deploying ${SERVICE_NAME} to project ${PROJECT_ID} (${REGION}, NVIDIA L4 GPU) ==="

gcloud config set project "${PROJECT_ID}"

gcloud services enable \
  run.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  firestore.googleapis.com

gcloud run deploy "${SERVICE_NAME}" \
  --source . \
  --region "${REGION}" \
  --gpu 1 \
  --gpu-type nvidia-l4 \
  --no-gpu-zonal-redundancy \
  --cpu 4 \
  --memory 16Gi \
  --min-instances 0 \
  --max-instances 2 \
  --concurrency 1 \
  --timeout 300 \
  --no-cpu-throttling \
  --allow-unauthenticated

SERVICE_URL="$(gcloud run services describe "${SERVICE_NAME}" --region "${REGION}" --format='value(status.url)')"
echo ""
echo "=========================================================="
echo "DEPLOY COMPLETE!"
echo "Copy this URL into your .env.local as VITE_ANALYSIS_API_URL:"
echo ""
echo "VITE_ANALYSIS_API_URL=${SERVICE_URL}"
echo "=========================================================="
