# Runbook: Node DiskPressure and pod evictions

Owner: Acme SRE (Platform)
Last reviewed: 2026-08-30
Applies to: all Acme worker node pools

## Summary

When a node runs low on disk, the kubelet sets the `DiskPressure` condition, taints the node
with `node.kubernetes.io/disk-pressure:NoSchedule` and starts evicting pods to reclaim space.
Evicted pods are rescheduled elsewhere, but repeated evictions cause restarts, lost local
data in `emptyDir` volumes and noisy alerts.

Acme runs the kubelet with `--eviction-hard=nodefs.available<10%`, so evictions start once less
than 10% of the node filesystem is free. Most of the time the space is taken by old container
images or by container logs.

## Symptoms

- Alert `NodeDiskPressure` fires for one or more nodes.
- `kubectl get pods` shows pods with status `Evicted` or `ContainerStatusUnknown`.
- Pod events contain `The node was low on resource: ephemeral-storage`.
- New pods stay `Pending` with the message `node(s) had untolerated taint {node.kubernetes.io/disk-pressure: }`.

## Diagnosis

1. Find the nodes under pressure:

   ```bash
   kubectl get nodes -o custom-columns=NAME:.metadata.name,DISK:.status.conditions[?(@.type==\"DiskPressure\")].status
   kubectl describe node <node-name> | sed -n '/Conditions:/,/Addresses:/p'
   ```

2. List the evicted pods and why they were evicted:

   ```bash
   kubectl get pods -A --field-selector=status.phase=Failed | grep Evicted
   kubectl get events -A --field-selector reason=Evicted --sort-by=.lastTimestamp | tail -20
   ```

3. On the node, see what is using the space:

   ```bash
   df -h /var/lib/containerd /var/log
   sudo du -sh /var/lib/containerd /var/log/pods /var/lib/kubelet/pods 2>/dev/null
   sudo crictl images | wc -l
   ```

4. Look for a single pod writing large logs or large `emptyDir` data:

   ```bash
   sudo du -sh /var/log/pods/* | sort -h | tail -10
   ```

## Fix

1. Stop new pods landing on the node while you clean up:

   ```bash
   kubectl cordon <node-name>
   ```

2. Remove unused container images on the node:

   ```bash
   sudo crictl rmi --prune
   ```

3. If one pod is filling the disk with logs, fix its log level or add an
   `ephemeral-storage` limit to its containers, then restart it.

4. Delete the leftover evicted pod objects (they hold no resources but clutter output):

   ```bash
   kubectl delete pods -A --field-selector=status.phase=Failed
   ```

5. When the `DiskPressure` condition is `False` again, put the node back in service:

   ```bash
   kubectl uncordon <node-name>
   ```

6. If the node does not recover, drain and replace it:

   ```bash
   kubectl drain <node-name> --ignore-daemonsets --delete-emptydir-data
   ```

## Prevention

- Image garbage collection thresholds are set in the kubelet config
  (`imageGCHighThresholdPercent: 80`, `imageGCLowThresholdPercent: 70`).
- Log rotation: `containerLogMaxSize: 50Mi`, `containerLogMaxFiles: 3`.
- Services that write scratch data must set `ephemeral-storage` requests and limits.

## Verification

- `kubectl describe node <node-name>` shows `DiskPressure False`.
- No new `Evicted` events for 30 minutes.

## Escalation

- Several nodes in the same pool under pressure at once: likely a bad image or log storm,
  raise to Sev2 and follow the on-call escalation runbook.
- Root volume too small for the pool's workload: open a ticket with the Platform team to
  resize the node template.
