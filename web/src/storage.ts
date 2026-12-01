import { ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { createPresignedPost, type PresignedPostOptions } from "@aws-sdk/s3-presigned-post";
import { DOCS_PREFIX } from "./uploads";

export interface StoredObject {
  key: string;
  size: number;
  lastModified?: string;
}

export interface PresignArgs {
  key: string;
  contentType: string;
  maxBytes: number;
}

export interface PresignedUpload {
  url: string;
  fields: Record<string, string>;
}

export interface DocumentStorage {
  readonly bucket: string;
  list(): Promise<StoredObject[]>;
  presignUpload(args: PresignArgs): Promise<PresignedUpload>;
}

const UPLOAD_EXPIRES_SECONDS = 300;
const MAX_LISTED_OBJECTS = 1000;

/** 署名付き POST の条件。ブラウザがキー・Content-Type・大きさを変えると S3 が拒否する。 */
export function presignedPostInput(
  bucket: string,
  key: string,
  contentType: string,
  maxBytes: number,
): PresignedPostOptions {
  return {
    Bucket: bucket,
    Key: key,
    Conditions: [
      ["content-length-range", 1, maxBytes],
      ["eq", "$Content-Type", contentType],
    ],
    Fields: { "Content-Type": contentType },
    Expires: UPLOAD_EXPIRES_SECONDS,
  };
}

export class S3DocumentStorage implements DocumentStorage {
  constructor(
    private readonly client: S3Client,
    readonly bucket: string,
  ) {}

  async list(): Promise<StoredObject[]> {
    const objects: StoredObject[] = [];
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: DOCS_PREFIX,
          ContinuationToken: token,
        }),
      );
      for (const item of page.Contents ?? []) {
        if (!item.Key) continue;
        objects.push({
          key: item.Key,
          size: item.Size ?? 0,
          ...(item.LastModified ? { lastModified: item.LastModified.toISOString() } : {}),
        });
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token && objects.length < MAX_LISTED_OBJECTS);
    return objects;
  }

  async presignUpload({ key, contentType, maxBytes }: PresignArgs): Promise<PresignedUpload> {
    return createPresignedPost(
      this.client,
      presignedPostInput(this.bucket, key, contentType, maxBytes),
    );
  }
}
