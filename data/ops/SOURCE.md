# Ops corpus: sources

## Kubernetes documentation (`k8s__*.md`)

- **Repository:** https://github.com/kubernetes/website (English docs under `content/en/docs/`)
- **Commit fetched:** `fb6f79ec4d7a599f0f6aee7c707ec3c0f48aa986` (branch `main`, fetched 2026-12-15)
- **License:** CC BY 4.0, (c) The Kubernetes Authors. https://creativecommons.org/licenses/by/4.0/
- **Changes:** none. Files are the raw Markdown, Hugo front matter and shortcodes included.
  File names map `content/en/docs/<path>.md` to `k8s__<path with / replaced by __>.md`.

Files:

- `k8s__concepts__architecture__nodes.md` <- `content/en/docs/concepts/architecture/nodes.md`
- `k8s__concepts__cluster-administration__logging.md` <- `content/en/docs/concepts/cluster-administration/logging.md`
- `k8s__concepts__configuration__configmap.md` <- `content/en/docs/concepts/configuration/configmap.md`
- `k8s__concepts__configuration__manage-resources-containers.md` <- `content/en/docs/concepts/configuration/manage-resources-containers.md`
- `k8s__concepts__configuration__secret.md` <- `content/en/docs/concepts/configuration/secret.md`
- `k8s__concepts__containers__images.md` <- `content/en/docs/concepts/containers/images.md`
- `k8s__concepts__overview__working-with-objects__namespaces.md` <- `content/en/docs/concepts/overview/working-with-objects/namespaces.md`
- `k8s__concepts__scheduling-eviction__node-pressure-eviction.md` <- `content/en/docs/concepts/scheduling-eviction/node-pressure-eviction.md`
- `k8s__concepts__scheduling-eviction__pod-priority-preemption.md` <- `content/en/docs/concepts/scheduling-eviction/pod-priority-preemption.md`
- `k8s__concepts__scheduling-eviction__taint-and-toleration.md` <- `content/en/docs/concepts/scheduling-eviction/taint-and-toleration.md`
- `k8s__concepts__services-networking__dns-pod-service.md` <- `content/en/docs/concepts/services-networking/dns-pod-service.md`
- `k8s__concepts__services-networking__network-policies.md` <- `content/en/docs/concepts/services-networking/network-policies.md`
- `k8s__concepts__services-networking__service.md` <- `content/en/docs/concepts/services-networking/service.md`
- `k8s__concepts__storage__persistent-volumes.md` <- `content/en/docs/concepts/storage/persistent-volumes.md`
- `k8s__concepts__workloads__autoscaling__horizontal-pod-autoscale.md` <- `content/en/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale.md`
- `k8s__concepts__workloads__controllers__cron-jobs.md` <- `content/en/docs/concepts/workloads/controllers/cron-jobs.md`
- `k8s__concepts__workloads__controllers__daemonset.md` <- `content/en/docs/concepts/workloads/controllers/daemonset.md`
- `k8s__concepts__workloads__controllers__deployment.md` <- `content/en/docs/concepts/workloads/controllers/deployment.md`
- `k8s__concepts__workloads__controllers__job.md` <- `content/en/docs/concepts/workloads/controllers/job.md`
- `k8s__concepts__workloads__controllers__statefulset.md` <- `content/en/docs/concepts/workloads/controllers/statefulset.md`
- `k8s__concepts__workloads__pods__disruptions.md` <- `content/en/docs/concepts/workloads/pods/disruptions.md`
- `k8s__concepts__workloads__pods__pod-lifecycle.md` <- `content/en/docs/concepts/workloads/pods/pod-lifecycle.md`
- `k8s__concepts__workloads__pods__probes.md` <- `content/en/docs/concepts/workloads/pods/probes.md`
- `k8s__reference__access-authn-authz__rbac.md` <- `content/en/docs/reference/access-authn-authz/rbac.md`
- `k8s__reference__kubectl__generated__kubectl_rollout__kubectl_rollout_restart.md` <- `content/en/docs/reference/kubectl/generated/kubectl_rollout/kubectl_rollout_restart.md`
- `k8s__reference__kubectl__generated__kubectl_rollout__kubectl_rollout_undo.md` <- `content/en/docs/reference/kubectl/generated/kubectl_rollout/kubectl_rollout_undo.md`
- `k8s__reference__kubectl__generated__kubectl_scale___index.md` <- `content/en/docs/reference/kubectl/generated/kubectl_scale/_index.md`
- `k8s__reference__kubectl__quick-reference.md` <- `content/en/docs/reference/kubectl/quick-reference.md`
- `k8s__tasks__administer-cluster__dns-debugging-resolution.md` <- `content/en/docs/tasks/administer-cluster/dns-debugging-resolution.md`
- `k8s__tasks__administer-cluster__safely-drain-node.md` <- `content/en/docs/tasks/administer-cluster/safely-drain-node.md`
- `k8s__tasks__configure-pod-container__assign-cpu-resource.md` <- `content/en/docs/tasks/configure-pod-container/assign-cpu-resource.md`
- `k8s__tasks__configure-pod-container__assign-memory-resource.md` <- `content/en/docs/tasks/configure-pod-container/assign-memory-resource.md`
- `k8s__tasks__configure-pod-container__configure-liveness-readiness-startup-probes.md` <- `content/en/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes.md`
- `k8s__tasks__configure-pod-container__configure-pod-configmap.md` <- `content/en/docs/tasks/configure-pod-container/configure-pod-configmap.md`
- `k8s__tasks__configure-pod-container__pull-image-private-registry.md` <- `content/en/docs/tasks/configure-pod-container/pull-image-private-registry.md`
- `k8s__tasks__debug__debug-application__debug-init-containers.md` <- `content/en/docs/tasks/debug/debug-application/debug-init-containers.md`
- `k8s__tasks__debug__debug-application__debug-pods.md` <- `content/en/docs/tasks/debug/debug-application/debug-pods.md`
- `k8s__tasks__debug__debug-application__debug-running-pod.md` <- `content/en/docs/tasks/debug/debug-application/debug-running-pod.md`
- `k8s__tasks__debug__debug-application__debug-service.md` <- `content/en/docs/tasks/debug/debug-application/debug-service.md`
- `k8s__tasks__debug__debug-application__determine-reason-pod-failure.md` <- `content/en/docs/tasks/debug/debug-application/determine-reason-pod-failure.md`
- `k8s__tasks__debug__debug-application__get-shell-running-container.md` <- `content/en/docs/tasks/debug/debug-application/get-shell-running-container.md`
- `k8s__tasks__debug__debug-cluster__crictl.md` <- `content/en/docs/tasks/debug/debug-cluster/crictl.md`
- `k8s__tasks__debug__debug-cluster__resource-usage-monitoring.md` <- `content/en/docs/tasks/debug/debug-cluster/resource-usage-monitoring.md`
- `k8s__tasks__run-application__configure-pdb.md` <- `content/en/docs/tasks/run-application/configure-pdb.md`
- `k8s__tasks__run-application__horizontal-pod-autoscale-walkthrough.md` <- `content/en/docs/tasks/run-application/horizontal-pod-autoscale-walkthrough.md`

Note: `k8s__reference__kubectl__generated__kubectl_scale___index.md` comes from
`content/en/docs/reference/kubectl/generated/kubectl_scale/_index.md` (the triple underscore is
`__` + `_index`).

## Acme runbooks (`runbook__*.md`)

Fictional internal SRE runbooks for the made-up company "Acme", written for this lab. They contain
planted facts (error codes, settings, PagerDuty service names) that exist nowhere else in the corpus.
