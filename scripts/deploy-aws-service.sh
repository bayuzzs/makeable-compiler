#!/usr/bin/env bash
set -euo pipefail

: "${AWS_REGION:?Set AWS_REGION first, for example ap-southeast-2}"

foundation_stack="${FOUNDATION_STACK:-makeable-foundation}"
build_stack="${COMPILER_BUILD_STACK:-makeable-compiler-build}"
service_stack="${COMPILER_SERVICE_STACK:-makeable-compiler-service}"
application_secret_name="${APPLICATION_SECRET_NAME:-makeable/application}"

stack_output() {
  local stack_name="$1"
  local output_key="$2"
  aws cloudformation describe-stacks \
    --region "$AWS_REGION" \
    --stack-name "$stack_name" \
    --query "Stacks[0].Outputs[?OutputKey=='${output_key}'].OutputValue | [0]" \
    --output text
}

build_id="$(
  aws codebuild list-builds-for-project \
    --region "$AWS_REGION" \
    --project-name makeable-compiler \
    --sort-order DESCENDING \
    --query 'ids[0]' \
    --output text
)"

build_status="$(
  aws codebuild batch-get-builds \
    --region "$AWS_REGION" \
    --ids "$build_id" \
    --query 'builds[0].buildStatus' \
    --output text
)"

if [[ "$build_status" != "SUCCEEDED" ]]; then
  echo "Latest compiler build is ${build_status}, not SUCCEEDED." >&2
  exit 1
fi

image_tag="$(
  aws codebuild batch-get-builds \
    --region "$AWS_REGION" \
    --ids "$build_id" \
    --query 'builds[0].resolvedSourceVersion' \
    --output text
)"
ecr_uri="$(stack_output "$build_stack" EcrRepositoryUri)"
application_secret_arn="$(
  aws secretsmanager describe-secret \
    --region "$AWS_REGION" \
    --secret-id "$application_secret_name" \
    --query ARN \
    --output text
)"

echo "Deploying compiler image ${ecr_uri}:${image_tag}"

aws cloudformation deploy \
  --region "$AWS_REGION" \
  --stack-name "$service_stack" \
  --template-file infra/aws-service.yml \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides \
    ImageIdentifier="${ecr_uri}:${image_tag}" \
    ClusterArn="$(stack_output "$foundation_stack" ClusterArn)" \
    PublicSubnetAId="$(stack_output "$foundation_stack" PublicSubnetAId)" \
    PublicSubnetBId="$(stack_output "$foundation_stack" PublicSubnetBId)" \
    CompilerSecurityGroupId="$(stack_output "$foundation_stack" CompilerSecurityGroupId)" \
    NamespaceId="$(stack_output "$foundation_stack" NamespaceId)" \
    NamespaceName="$(stack_output "$foundation_stack" NamespaceName)" \
    FirmwareBucketName="$(stack_output "$foundation_stack" FirmwareBucketName)" \
    StorageCredentialsSecretArn="$(stack_output "$foundation_stack" StorageCredentialsSecretArn)" \
    ApplicationSecretArn="$application_secret_arn" \
    S3Endpoint="$(stack_output "$foundation_stack" S3Endpoint)"

stack_output "$service_stack" CompilerUrl
