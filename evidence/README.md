# Public Verification Evidence — Tomato Live

This directory contains **sanitized, allowlisted summaries** of local and Railway production verification runs. Raw `tmp/` artifacts are excluded from Git so no personal paths, tokens, or unnecessary identifiers are committed.

| Artifact                                                             | Purpose                                                 | Environment                                                    |
| -------------------------------------------------------------------- | ------------------------------------------------------- | -------------------------------------------------------------- |
| [production-benchmark-300.json](production-benchmark-300.json)       | 300-order / 100-moving-rider concurrency benchmark      | Railway production (`7b65733`, runtime identical to `98801e7`) |
| [production-m1-to-m7-summary.json](production-m1-to-m7-summary.json) | M1–M7 & rate-limiting production verification summary   | Railway production (`7b65733` / `98801e7`)                     |
| [local-g2-simulator-200.json](local-g2-simulator-200.json)           | Local G2 200-order / 100-moving-rider simulator summary | Local Docker PostgreSQL 16 + Redis 7.4                         |

> **Important Distinction:** All production and local benchmarks used **synthetic evaluation actors, synthetic moving rider coordinates, and mock signed payment webhooks** (`whsec_aiopen_r2_test`) — not real customer traffic or real payments.
