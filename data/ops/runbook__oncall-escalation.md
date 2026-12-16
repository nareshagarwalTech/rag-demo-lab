# Runbook: On-call severity levels and escalation

Owner: Acme SRE
Last reviewed: 2026-10-20
Applies to: all production incidents on the Acme platform

## Summary

This runbook defines how Acme classifies incidents, who gets paged and when to escalate.
Every other runbook refers here for severity and timing. When in doubt, pick the higher
severity: downgrading later is cheap, a late page is not.

## Severity levels

| Level | Definition | Examples |
|---|---|---|
| Sev1 | Customer-facing outage or data loss; revenue impact now | Checkout down, payments-api failing for all regions, data corruption |
| Sev2 | Major degradation, or an outage of one important feature; workaround may exist | One region degraded, exports failing for month-end, deploys blocked |
| Sev3 | Minor degradation or internal-only impact | One node pool unhealthy with spare capacity, staging outage |
| Sev4 | No current impact; follow-up work | Flaky alert, capacity warning |

## Paging

Pages go through PagerDuty service "acme-platform". Alerts with `severity=critical` page
automatically; anyone can open a manual page from the PagerDuty app or Slack with
`/pd trigger`.

Expected response times:

- Sev1: response within 15 minutes, 24x7.
- Sev2: response within 1 hour, 24x7.
- Sev3: next business day.
- Sev4: tracked in the backlog.

"Response" means the on-call engineer has acknowledged the page and posted in the incident
channel, not that the issue is fixed.

## First steps for the on-call engineer

1. Acknowledge the page.
2. Open an incident channel `#inc-<yyyymmdd>-<short-name>` and post the severity.
3. Assign an incident commander (the on-call engineer by default for Sev2 and below).
4. Gather the first facts. A quick cluster overview helps:

   ```bash
   kubectl get nodes
   kubectl get pods -A --field-selector=status.phase!=Running,status.phase!=Succeeded
   kubectl get events -A --sort-by=.lastTimestamp | tail -40
   ```

5. Open the matching runbook (CrashLoopBackOff, ImagePullBackOff, DiskPressure, OOMKilled).
6. Post an update in the channel every hour for Sev1 and Sev2, even if nothing changed.

## Escalation

- If a Sev1 is not mitigated after 30 minutes, escalate to the platform lead.
- Sev2 not mitigated after 2 hours: escalate to the platform lead.
- Escalate to the owning service team at any time if the fix needs application changes.
- The platform lead decides whether to involve the VP Engineering and Customer Support.

Escalate through PagerDuty (Escalate button on the incident) so the hand-off is recorded,
then announce it in the incident channel.

## Communication

- Sev1: Customer Support posts a status page update within 45 minutes of declaration.
- Sev2: status page update only if customers report the problem.
- Keep the channel factual: what is broken, what was tried, next step, next update time.

## Hand-off

At the end of a shift, the outgoing on-call writes a hand-off note in the incident channel:
current state, open actions and owners, and links to dashboards. The incoming on-call
acknowledges it before the outgoing engineer leaves.

## After the incident

- Sev1 and Sev2 need a written post-incident review within 5 business days.
- Action items are filed as tickets with an owner and a due date.
- If a runbook was missing or wrong, update it as part of the review.
