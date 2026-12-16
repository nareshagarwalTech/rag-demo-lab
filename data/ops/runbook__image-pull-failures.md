# Runbook: ImagePullBackOff from the private registry

Owner: Acme SRE (Platform)
Last reviewed: 2026-09-18
Applies to: all clusters pulling images from `registry.acme.internal`

## Summary

All Acme service images live in the private registry `registry.acme.internal`. When the
kubelet cannot pull an image, new pods stay in `ErrImagePull` and then `ImagePullBackOff`.
Running pods are not affected, but deploys, scale-ups and node replacements stall.

## Symptoms

- Alert `PodsImagePullBackOff` fires for one or more namespaces.
- `kubectl get pods` shows `ErrImagePull` or `ImagePullBackOff` in the `STATUS` column.
- A rollout hangs: `kubectl rollout status` never completes.
- Cluster autoscaler adds nodes, but pods on them never start.

## Diagnosis

1. Find the affected pods:

   ```bash
   kubectl get pods -A --field-selector=status.phase=Pending | grep -i imagepull
   ```

2. Read the events of one pod. The message tells you which of the common causes applies:

   ```bash
   kubectl describe pod -n <namespace> <pod-name> | sed -n '/Events:/,$p'
   ```

   - `manifest unknown` / `not found`: wrong image name or tag. Fix the Deployment spec.
   - `unauthorized` / `authentication required`: credentials problem (see below).
   - `i/o timeout` / `no such host`: network or DNS problem between the node and the registry.
   - `toomanyrequests`: rate limit on a public registry, not on ours.

3. Check which pull secret the pod uses:

   ```bash
   kubectl get pod -n <namespace> <pod-name> -o jsonpath='{.spec.imagePullSecrets}'
   kubectl get serviceaccount default -n <namespace> -o yaml
   ```

4. Test the registry from a node (needs node access):

   ```bash
   crictl pull registry.acme.internal/platform/healthcheck:latest
   ```

5. The registry proxy logs a code in the pull error message. Check it against the table.

## Known error codes

| Code | Meaning |
|---|---|
| E-2207 | The registry pull secret `acme-regcred` has expired. Rotate it with the command in "Fix". |
| E-2210 | Repository does not exist or the team has no read access to it |
| E-2290 | Registry in maintenance mode (check #platform-announcements) |

## Fix

### Expired pull secret

Registry robot tokens are valid for 90 days. Get a fresh token from the registry admin
console (Platform team vault path `platform/registry/robot-k8s`), then replace the secret
in each affected namespace:

```bash
kubectl create secret docker-registry acme-regcred \
  --docker-server=registry.acme.internal \
  --docker-username=robot-k8s \
  --docker-password="$(vault kv get -field=token platform/registry/robot-k8s)" \
  -n <namespace> --dry-run=client -o yaml | kubectl apply -f -
```

The pods retry on their own with back-off. To retry now, delete the stuck pods so their
controller recreates them:

```bash
kubectl delete pod -n <namespace> -l app=<app-label> --field-selector=status.phase=Pending
```

### Wrong image or tag

Check the tag exists, then fix the Deployment:

```bash
kubectl set image deployment/<name> -n <namespace> <container>=registry.acme.internal/<team>/<image>:<tag>
```

### Network or DNS

Check that the node can resolve and reach the registry, and that no NetworkPolicy or
firewall change blocks port 443 to it. Escalate to the Network team if the node cannot
resolve the registry host name.

## Verification

- `kubectl get pods -A | grep -c ImagePull` returns 0.
- The stalled rollouts complete.

## Escalation

- Registry itself down (all pulls fail across clusters): page the Platform team.
- Secret rotation fails because the vault path is missing: escalate to the platform lead.
- Follow the on-call escalation runbook for severity and timing.
