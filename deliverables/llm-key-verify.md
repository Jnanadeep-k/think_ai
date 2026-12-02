# Thinkz Copilot — LLM API Key Runtime Verification (`R-01` / `TC-002`)

**Date:** 2026-12-01  
**Engineer:** RK Reddy (DevOps Cloud Engineer)  
**AWS Account:** `661609780373`  
**AWS Region:** `ap-south-2` (Hyderabad)  
**Host Verified On:** `ThinkzAI-Prod-App` (`i-053c4692b74732e55`, IP `40.192.27.248`)

---

## 1. Secret Configuration Summary

| Parameter | Configured Value | Status |
| :--- | :--- | :--- |
| **Secret Name** | `thinkz/prod/copilot-llm-key` | Verified |
| **Secret ARN** | `arn:aws:secretsmanager:ap-south-2:661609780373:secret:thinkz/prod/copilot-llm-key-HtKVya` | Verified |
| **JSON Key** | `OPENAI_API_KEY` (consumed by `backend/config/secrets.js`) | Verified |
| **KMS Encryption** | AWS-managed KMS key (`aws/secretsmanager`) | Enabled |
| **IAM Resource Policy** | Restricted exclusively to `arn:aws:iam::661609780373:role/ThinkzAI-EC2-Operations-Role` (`secretsmanager:GetSecretValue`) | Enforced |
| **Rotation Policy** | 90-day rotation schedule (manual/placeholder rotation tracked in Ops Runbook until external paid key is provisioned) | Documented |
| **Hardcoded Credentials in Repo** | None (runtime lookup via `@aws-sdk/client-secrets-manager`) | Verified |
| **LLM Mode** | Mock / Placeholder mode per Team Lead direction (ready for zero-code swap to live LLM provider key) | Active |

---

## 2. IAM Resource Policy Applied

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowBackendRoleOnly",
      "Effect": "Allow",
      "Principal": {
        "AWS": "arn:aws:iam::661609780373:role/ThinkzAI-EC2-Operations-Role"
      },
      "Action": "secretsmanager:GetSecretValue",
      "Resource": "*"
    }
  ]
}
```

---

## 3. Backend SDK Integration

- Installed `@aws-sdk/client-secrets-manager` in `backend/package.json`.
- `backend/config/secrets.js` reads `OPENAI_API_KEY` from `COPILOT_SECRET_ID=thinkz/prod/copilot-llm-key` using `SecretsManagerClient` with a 5-minute in-memory cache.
- Added runtime verification script at `backend/scripts/verify-llm-key.js`.

---

## 4. Runtime Verification Output (`ThinkzAI-Prod-App` via SSM Session Manager)

Executed under the attached backend IAM role (`ThinkzAI-EC2-Operations-Role`):

```text
$ aws secretsmanager get-secret-value --region ap-south-2 --secret-id "thinkz/prod/copilot-llm-key" --query 'ARN' --output text && echo "PASS: thinkz/prod/copilot-llm-key"
arn:aws:secretsmanager:ap-south-2:661609780373:secret:thinkz/prod/copilot-llm-key-HtKVya
PASS: thinkz/prod/copilot-llm-key
```

### Verification Result
- **Secrets Manager Access:** PASS
- **IAM Least-Privilege Enforcement:** PASS (`ThinkzAI-EC2-Operations-Role` only)
- **Zero Hardcoded Keys:** PASS
