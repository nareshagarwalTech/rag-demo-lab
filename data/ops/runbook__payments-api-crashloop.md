# Runbook: payments-api pods in CrashLoopBackOff

Owner: Acme SRE (Payments platform)
Last reviewed: 2026-10-02
Applies to: production and staging clusters, namespace `payments`

## Summary

The `payments-api` Deployment serves card authorisation and refund calls for the Acme
checkout. When its pods go into `CrashLoopBackOff`, checkout success rate drops within
minutes, so treat this as at least Sev2 (see the on-call escalation runbook).

## Symptoms

- Alert `PaymentsApiPodRestarting` fires (restart count increasing over 10 minutes).
- `kubectl get pods` shows `CrashLoopBackOff` with a growing `RESTARTS` column.
- Checkout dashboards show elevated 502/503 rates from the edge.
- Back-off between restarts grows (10s, 20s, 40s ... up to 5 minutes), so pods spend
  most of their time not running.

## Diagnosis

1. Confirm the state of the pods:

   ```bash
   kubectl get pods -n payments -l app=payments-api -o wide
   ```

2. Look at the last termination reason and exit code of the container:

   ```bash
   kubectl describe pod -n payments <pod-name>
   kubectl get pod -n payments <pod-name> \
     -o jsonpath='{.status.containerStatuses[0].lastState.terminated}'
   ```

   - `Reason: OOMKilled` / exit code 137: memory problem, see the OOMKilled runbook.
   - `Reason: Error` with exit code 1: the application exited on its own; read the logs.

3. Read the logs of the previous (crashed) container, not the current one:

   ```bash
   kubectl logs -n payments <pod-name> --previous --tail=200
   ```

4. Check recent changes: a rollout, a ConfigMap edit or a Secret rotation often precedes
   a crash loop.

   ```bash
   kubectl rollout history deployment/payments-api -n payments
   kubectl get events -n payments --sort-by=.lastTimestamp | tail -30
   ```

5. Check that dependencies are reachable from inside the namespace (ledger database,
   fraud service, Redis):

   ```bash
   kubectl run -n payments netcheck --rm -it --image=busybox:1.36 --restart=Never -- \
     nc -zv ledger-db.payments.svc.cluster.local 5432
   ```

## Known error codes

payments-api logs a startup error code before it exits. Match it here before changing anything.

| Code | Meaning | Action |
|---|---|---|
| E-4012 | ledger DB connection pool exhausted | Raise `LEDGER_POOL_MAX` from 20 to 50, then restart the Deployment (see Fix) |
| E-4001 | Missing or invalid config value | Compare the ConfigMap with the last known good revision |
| E-4030 | Fraud service unreachable at startup | Check the `fraud` namespace; payments-api retries on its own |

## Fix

### Pool exhaustion

The pool size is set in the `payments-api-config` ConfigMap. Edit it, then restart so
the pods pick up the new environment:

```bash
kubectl edit configmap payments-api-config -n payments
kubectl rollout restart deployment/payments-api -n payments
```

Watch the rollout and confirm the restart counter stops climbing:

```bash
kubectl rollout status deployment/payments-api -n payments --timeout=5m
kubectl get pods -n payments -l app=payments-api -w
```

Before raising the pool further, check that the ledger database has headroom for the extra
connections (replicas x pool size must stay below the database `max_connections`).

### Bad rollout

If the crash loop started right after a deploy and the logs show no known code, roll back:

```bash
kubectl rollout undo deployment/payments-api -n payments
```

### Config or secret error

Fix the value in the ConfigMap or Secret, then restart the Deployment as above.

## Verification

- No pod in `CrashLoopBackOff` for 20 minutes.
- Checkout success rate back to baseline on the payments dashboard.
- No new startup error codes in the logs.

## Escalation

- Not mitigated quickly: follow the on-call escalation runbook.
- Ledger database itself unhealthy: page the Database team.
- Record the root cause and the error code seen in the incident ticket.
