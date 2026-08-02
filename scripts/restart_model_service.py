"""Restart model-service so it picks up freshly trained models (see app.py's
_startup, which only loads models at boot).

Deletes the running model-service pod via the k8s API using the calling
pod's own service account token - the Deployment recreates it, equivalent to
`kubectl rollout restart` without needing a kubectl binary in this image.
Run from inside the cluster (see k8s/train-job.yaml); the service account
needs get/list/delete on pods in this namespace (see k8s/train-job.yaml's
Role).
"""

from __future__ import annotations

from pathlib import Path

import requests

SA_DIR = Path("/var/run/secrets/kubernetes.io/serviceaccount")
NAMESPACE = SA_DIR.joinpath("namespace").read_text().strip()
TOKEN = SA_DIR.joinpath("token").read_text().strip()
CA_CERT = str(SA_DIR / "ca.crt")
API = "https://kubernetes.default.svc"


def main() -> None:
    headers = {"Authorization": f"Bearer {TOKEN}"}
    pods_url = f"{API}/api/v1/namespaces/{NAMESPACE}/pods"
    response = requests.get(
        pods_url, headers=headers, params={"labelSelector": "app=model-service"}, verify=CA_CERT
    )
    response.raise_for_status()
    pods = response.json()["items"]
    if not pods:
        raise SystemExit("no model-service pod found to restart")
    for pod in pods:
        name = pod["metadata"]["name"]
        requests.delete(f"{pods_url}/{name}", headers=headers, verify=CA_CERT).raise_for_status()
        print(f"deleted pod {name}, deployment will recreate it")


if __name__ == "__main__":
    main()
