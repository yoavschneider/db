#!/usr/bin/env bash
# Copies locally-trained model files (see scripts/train_local.sh) onto the
# k8s model-service pod's PVC-backed model dir, then restarts it to load
# them. There's no CI path for this: /train is disabled in-container
# (OOMs), so a trained model only ever reaches k8s via this manual push.
set -euo pipefail
cd "$(dirname "$0")/.."

MODEL_DIR="model_service/models"
NAMESPACE="db-risk-factor"

pod=$(kubectl get pod -n "$NAMESPACE" -l app=model-service -o jsonpath='{.items[0].metadata.name}')

echo "copying $MODEL_DIR into $pod"
kubectl cp -n "$NAMESPACE" "$MODEL_DIR/." "$pod:/app/model_service/models/"

echo "restarting model-service deployment to load the new models"
kubectl rollout restart -n "$NAMESPACE" deployment/model-service
kubectl rollout status -n "$NAMESPACE" deployment/model-service
