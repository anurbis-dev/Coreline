// Storages from the environment (ADR-0024), shared by the server and the media worker. The disk storage is always
// configured; STORAGE names the one new files go to.

import { DriveStorage } from "./gdrive.ts";
import { S3Storage } from "./s3.ts";
import { DiskStorage, StorageRegistry, type StorageAdapter } from "./storage.ts";

export function storagesFromEnv(env: Record<string, string | undefined>): StorageRegistry {
  const adapters: StorageAdapter[] = [new DiskStorage(env.FILES_ROOT ?? "/data/files")];
  if (env.S3_BUCKET) {
    adapters.push(
      new S3Storage({
        endpoint: env.S3_ENDPOINT ?? "",
        region: env.S3_REGION || "auto",
        bucket: env.S3_BUCKET,
        accessKeyId: env.S3_ACCESS_KEY_ID ?? "",
        secretAccessKey: env.S3_SECRET_ACCESS_KEY ?? "",
        prefix: env.S3_PREFIX ?? "",
        pathStyle: env.S3_PATH_STYLE !== "false",
      }),
    );
  }
  if (env.GDRIVE_FOLDER_ID) {
    adapters.push(
      new DriveStorage({
        clientId: env.GDRIVE_CLIENT_ID ?? "",
        clientSecret: env.GDRIVE_CLIENT_SECRET ?? "",
        refreshToken: env.GDRIVE_REFRESH_TOKEN ?? "",
        folderId: env.GDRIVE_FOLDER_ID,
      }),
    );
  }
  const name = env.STORAGE || "disk";
  if (!adapters.some((a) => a.name === name)) {
    throw new Error(`STORAGE=${name} is not configured: set ${name === "s3" ? "S3_BUCKET and the other S3_ variables" : name === "gdrive" ? "GDRIVE_FOLDER_ID and the other GDRIVE_ variables" : "disk, s3, or gdrive"}`);
  }
  return new StorageRegistry(adapters, name);
}
