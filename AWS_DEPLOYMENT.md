# Deploy `makeable-compiler` privately on AWS

The compiler runs as one private ECS Fargate service. It has no public load balancer or browser-facing route. `makeable-api` reaches it through the private Cloud Map name `makeable-compiler.makeable.internal`, authenticates with a shared bearer key, and stores only approved artifact metadata in PostgreSQL.

## What AWS provides for the compiler

| AWS resource | Purpose |
| --- | --- |
| CodeBuild | Builds the compiler Docker image, including the pinned Arduino toolchain. |
| ECR | Stores commit-tagged compiler images and `latest`. |
| ECS Fargate | Runs one compiler container with CPU, memory, timeout, and health limits. |
| Cloud Map | Registers the private `makeable-compiler.makeable.internal` address. |
| Security group | Allows compiler HTTP traffic only from inside the Makeable VPC. |
| S3 | Stores the merged ESP32-S3 firmware produced by successful compilation. |
| Secrets Manager | Injects the compiler bearer key and private S3 credentials. |
| CloudWatch Logs | Stores operational logs without source code, credentials, or firmware bytes. |

The compiler does not connect to Supabase PostgreSQL. Only `makeable-api` uses `DATABASE_URL`; the compiler compiles firmware, uploads it to AWS S3, and returns artifact metadata to the API.

## Prerequisites

Deploy `makeable-foundation` from the API repository's [AWS deployment guide](https://github.com/bayuzzs/makeable-api/blob/main/AWS_DEPLOYMENT.md) first. Record these outputs:

- `ClusterArn`
- `PublicSubnetAId`
- `PublicSubnetBId`
- `CompilerSecurityGroupId`
- `NamespaceId`
- `NamespaceName`
- `FirmwareBucketName`
- `StorageCredentialsSecretArn`
- `S3Endpoint`

Also record the `makeable/application` secret ARN. Its `COMPILER_API_KEY` value must be the same value consumed by `makeable-api`.

Use the same AWS Region as the foundation:

```bash
export AWS_REGION=ap-southeast-1
```

## 1. Create the compiler image build

Override the repository URL when deploying from Nyan's fork:

```bash
aws cloudformation deploy \
  --region "$AWS_REGION" \
  --stack-name makeable-compiler-build \
  --template-file infra/aws-build.yml \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides \
    RepositoryUrl=https://github.com/bayuzzs/makeable-compiler.git \
    RepositoryBranch=main
```

The first GitHub-backed CodeBuild project in an AWS account may require GitHub authorization in the CodeBuild console.

## 2. Build and push the image

```bash
aws codebuild start-build \
  --region "$AWS_REGION" \
  --project-name makeable-compiler
```

The first build installs the pinned Arduino CLI, ESP32 core, and libraries, so it can take several minutes. Wait for success and confirm ECR contains `latest` and the source commit tag. Use the commit tag for the service deployment.

## 3. Deploy the private compiler service

Substitute the foundation, build, and secret outputs:

```bash
aws cloudformation deploy \
  --region "$AWS_REGION" \
  --stack-name makeable-compiler-service \
  --template-file infra/aws-service.yml \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides \
    ImageIdentifier=ECR_REPOSITORY_URI:GIT_COMMIT_SHA \
    ClusterArn=FOUNDATION_CLUSTER_ARN \
    PublicSubnetAId=FOUNDATION_SUBNET_A \
    PublicSubnetBId=FOUNDATION_SUBNET_B \
    CompilerSecurityGroupId=FOUNDATION_COMPILER_SECURITY_GROUP \
    NamespaceId=FOUNDATION_NAMESPACE_ID \
    NamespaceName=FOUNDATION_NAMESPACE_NAME \
    FirmwareBucketName=FOUNDATION_BUCKET \
    StorageCredentialsSecretArn=FOUNDATION_STORAGE_SECRET_ARN \
    ApplicationSecretArn=APPLICATION_SECRET_ARN \
    S3Endpoint=FOUNDATION_S3_ENDPOINT
```

The output `CompilerUrl` should be:

```text
http://makeable-compiler.makeable.internal:8080
```

This address resolves only inside the Makeable VPC. Do not add an ALB, API Gateway route, or public DNS record for the compiler.

## 4. Verify readiness

The compiler is intentionally unreachable from a developer laptop. Verify it through ECS and CloudWatch:

```bash
aws ecs describe-services \
  --region "$AWS_REGION" \
  --cluster FOUNDATION_CLUSTER_ARN \
  --services makeable-compiler
```

Confirm:

- desired and running counts are both `1`;
- the latest deployment reached steady state;
- `/ecs/makeable-compiler` contains a startup log but no source, token, credential, or binary content;
- the container health check reports healthy;
- an authenticated admin compile through `makeable-api` produces an S3 object and a ready firmware build.

## Releasing changes

1. Push the compiler commit.
2. Start the `makeable-compiler` CodeBuild project.
3. Wait for the commit-tagged ECR image.
4. Redeploy `makeable-compiler-service` with that immutable image tag.
5. Compile a minimal sketch and physically flash the merged binary to an ESP32-S3.

Do not change the FQBN, Arduino CLI, ESP32 core, libraries, or manifest format without an intentional toolchain release and physical-board verification.

## Operational notes

- The service remains synchronous with one compile at a time. Busy requests return `503` with `Retry-After`, and the API retries them.
- The task receives a public IP only for outbound ECR/S3 access without a NAT Gateway. Its security group permits inbound port `8080` only from the Makeable VPC, and there is no public listener.
- Firmware is uploaded to the private S3 bucket under deterministic keys. The compiler never receives PostgreSQL credentials.
- Secrets come from Secrets Manager and must never be committed or printed.
- Scale only after measuring memory and compile latency. Multiple replicas require deciding whether duplicate concurrent build work is acceptable.
