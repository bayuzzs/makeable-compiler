import { ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

export function createArtifactStore(
  {
    endpoint,
    region = "auto",
    bucket,
    accessKeyId,
    secretAccessKey,
    urlStyle = "virtual",
  },
  client,
) {
  const missing = Object.entries({ endpoint, bucket, accessKeyId, secretAccessKey })
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length > 0) throw new Error(`Missing object storage configuration: ${missing.join(", ")}`);
  if (!new Set(["virtual", "path"]).has(urlStyle)) throw new Error("BUCKET_URL_STYLE must be virtual or path");

  const s3 = client ?? new S3Client({
    endpoint,
    region,
    credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: urlStyle === "path",
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });

  return {
    ready: async () => {
      try {
        await s3.send(new ListObjectsV2Command({ Bucket: bucket, MaxKeys: 1 }));
        return true;
      } catch {
        return false;
      }
    },
    upload: async ({ buildKey, content, sha256 }) => {
      const storageKey = `firmware/${buildKey}/${sha256}.bin`;
      await s3.send(new PutObjectCommand({
        Bucket: bucket,
        Key: storageKey,
        Body: content,
        ContentLength: content.byteLength,
        ContentType: "application/octet-stream",
        CacheControl: "private, max-age=31536000, immutable",
        Metadata: { sha256, buildKey },
      }));
      return { storageKey };
    },
  };
}
