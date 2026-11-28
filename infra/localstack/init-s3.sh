#!/bin/sh
# Cria o bucket do ambiente local do worker.
set -eu
awslocal s3 mb "s3://${S3_BUCKET:-fiapx-videos}" 2>/dev/null || true
echo "bucket ${S3_BUCKET:-fiapx-videos} pronto"
