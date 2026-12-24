#!/usr/bin/env bash
# EBS snapshot lifecycle for the dev VM's volumes tagged claude0-backup=true. By CLI because the
# console can't do the 4-hourly cadence. Run with credentials that may create IAM roles.
# Also says how to create the budget that stops the instance when it's missing: nothing else stops
# billing when credits run out.
set -euo pipefail

REGION="eu-central-1"
while [ $# -gt 0 ]; do
  case "$1" in
    --region) REGION="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

note() { printf '[dlm] %s\n' "$*"; }

ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
ROLE_NAME="AWSDataLifecycleManagerDefaultRole"

if ! aws iam get-role --role-name "$ROLE_NAME" >/dev/null 2>&1; then
  note "creating $ROLE_NAME"
  aws dlm create-default-role --resource-type snapshot --region "$REGION" 2>/dev/null || {
    aws iam create-role --role-name "$ROLE_NAME" --path /service-role/ \
      --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"dlm.amazonaws.com"},"Action":"sts:AssumeRole"}]}' >/dev/null
    aws iam attach-role-policy --role-name "$ROLE_NAME" \
      --policy-arn arn:aws:iam::aws:policy/service-role/AWSDataLifecycleManagerServiceRole
  }
fi
# Read the ARN from the role: `dlm create-default-role` makes it at path `/`, the fallback above at
# `/service-role/`, and a wrong path only surfaces when the first snapshot fails.
ROLE_ARN=$(aws iam get-role --role-name "$ROLE_NAME" --query Role.Arn --output text)

create_policy() {
  local desc="$1" interval="$2" unit="$3" keep="$4" times="$5"
  if aws dlm get-lifecycle-policies --region "$REGION" \
      --query "Policies[?Description=='${desc}']" --output text | grep -q .; then
    note "policy exists: $desc"
    return
  fi
  note "creating policy: $desc"
  local schedule
  schedule=$(cat <<JSON
{
  "PolicyType": "EBS_SNAPSHOT_MANAGEMENT",
  "ResourceTypes": ["VOLUME"],
  "TargetTags": [{"Key": "claude0-backup", "Value": "true"}],
  "Schedules": [{
    "Name": "$desc",
    "CreateRule": {"Interval": $interval, "IntervalUnit": "$unit", "Times": [$times]},
    "RetainRule": {"Count": $keep},
    "CopyTags": true
  }]
}
JSON
)
  aws dlm create-lifecycle-policy --region "$REGION" \
    --execution-role-arn "$ROLE_ARN" \
    --description "$desc" \
    --state ENABLED \
    --policy-details "$schedule" >/dev/null
}

create_policy "claude0-4hourly-3d" 4 HOURS 18 '"09:00"'
create_policy "claude0-daily-14d" 24 HOURS 14 '"03:00"'

note "policies: $(aws dlm get-lifecycle-policies --region "$REGION" --query 'Policies[].Description' --output text)"
note "remember: tag the root volume claude0-backup=true, and measure FullSnapshotSizeInBytes deltas for a day before considering hourly (build caches inflate incrementals)."

# Not created here: its action needs its own IAM role, which the console flow creates.
if aws budgets describe-budgets --account-id "$ACCOUNT" \
    --query "Budgets[?BudgetName=='vm-stop']" --output text 2>/dev/null | grep -q .; then
  note "budget guardrail exists"
else
  note "ACTION NEEDED: create an action-enabled budget 'vm-stop' (Billing → Budgets)"
  note "  threshold: your monthly ceiling; action: Stop EC2 instance <instance-id>."
  note "  Budgets actions need their own IAM role — the console flow creates it; the CLI needs it pre-created."
fi
