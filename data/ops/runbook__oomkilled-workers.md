# Runbook: batch-worker pods OOMKilled

Owner: Acme SRE (Data platform)
Last reviewed: 2026-11-04
Applies to: Deployment `batch-worker`, namespace `batch`

## Summary

`batch-worker` pods process export and reconciliation jobs pulled from the job queue. When a
container uses more memory than its limit, the kernel OOM killer stops it, Kubernetes reports
`OOMKilled` with exit code 137, and the container restarts. The job it was processing is
retried, which often makes the problem repeat.

## Symptoms

- Alert `BatchWorkerOOMKilled` fires.
- `kubectl get pods -n batch` shows restarts climbing, sometimes `CrashLoopBackOff`.
- Job queue depth grows and export jobs miss their deadline.
- Month-end reconciliation runs much longer than usual.

## Diagnosis

1. Confirm the containers were OOM killed:

   ```bash
   kubectl get pods -n batch -l app=batch-worker
   kubectl get pod -n batch <pod-name> \
     -o jsonpath='{.status.containerStatuses[0].lastState.terminated.reason}{" "}{.status.containerStatuses[0].lastState.terminated.exitCode}{"\n"}'
   ```

   Expected output for this problem: `OOMKilled 137`.

2. Check the current requests and limits:

   ```bash
   kubectl get deployment batch-worker -n batch \
     -o jsonpath='{.spec.template.spec.containers[0].resources}'
   ```

3. Compare with actual usage (needs metrics-server):

   ```bash
   kubectl top pods -n batch -l app=batch-worker --containers
   ```

4. Find which job was running when the container died:

   ```bash
   kubectl logs -n batch <pod-name> --previous | grep -i "job_id" | tail -5
   ```

5. Rule out node-level memory pressure (the node may be evicting pods instead):

   ```bash
   kubectl describe node <node-name> | grep -A3 MemoryPressure
   ```

## Fix

### Large exports (any time of month)

Turn on streaming exports. The feature flag `ENABLE_STREAMING_EXPORT=true` makes the worker
write export rows in chunks instead of building the whole file in memory, which cuts memory use:

```bash
kubectl set env deployment/batch-worker -n batch ENABLE_STREAMING_EXPORT=true
```

### Month-end run

The memory limit for batch-worker is `2Gi`. For the month-end job it should be raised to `3Gi`
for the duration of the run, with the request set to match so the scheduler places the pods
on nodes with room:

```bash
kubectl set resources deployment/batch-worker -n batch \
  --requests=memory=3Gi --limits=memory=3Gi
kubectl rollout status deployment/batch-worker -n batch
```

After month-end completes, revert to the standard values from the Git manifest
(`kubectl apply -f`), so the change does not drift.

### Unknown spike

If usage grows without bound regardless of job size, suspect a leak. Capture a heap profile
from a running pod before it dies and hand it to the owning team; do not keep raising limits.

## Verification

- No new `OOMKilled` terminations for one full job cycle.
- Queue depth back to normal.
- `kubectl top` shows working-set memory below 80% of the limit.

## Escalation

- Month-end job still failing after the limit change: Sev2, follow the on-call escalation runbook.
- Node pool out of allocatable memory for the larger pods: ask the Platform team to add nodes.
