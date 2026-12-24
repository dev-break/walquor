import type { Readable } from 'node:stream';

export interface ObjectInfo {
  key: string;
  size: number;
  modifiedAt: Date;
}
export interface PutResult {
  bytes: number;
  sha256: string;
}
export interface DeleteResult {
  /** deleted: gone. marker: hidden, older versions still exist. locked: storage refused (Object Lock). missing: was not there. */
  outcome: 'deleted' | 'marker' | 'locked' | 'missing';
}
export interface StoreCapabilities {
  versioning: 'enabled' | 'suspended' | 'off' | 'unknown';
  objectLock: boolean;
  freeBytes: number | null;
}
export interface ObjectStore {
  readonly kind: 'filesystem' | 's3';
  /** Streams an object. Nothing is visible under `key` until the whole body is durable. */
  put(
    key: string,
    body: Readable,
    opts?: { expectedBytes?: number; signal?: AbortSignal },
  ): Promise<PutResult>;
  get(key: string, opts?: { signal?: AbortSignal }): Promise<Readable>;
  head(key: string): Promise<ObjectInfo | null>;
  list(prefix: string): AsyncGenerator<ObjectInfo>;
  delete(key: string): Promise<DeleteResult>;
  /** Removes leftovers of interrupted uploads older than the given age. Returns how many were removed. */
  abortStale(prefix: string, olderThanMs: number): Promise<number>;
  /** Writes, reads back and removes a probe object; throws a descriptive error when anything fails. */
  probe(): Promise<StoreCapabilities>;
  capabilities(): Promise<StoreCapabilities>;
}

export interface FilesystemConfig {
  path: string;
}
export interface S3Config {
  endpoint?: string;
  region: string;
  bucket: string;
  prefix?: string;
  forcePathStyle?: boolean;
  /** Extra CA certificate (PEM) for self-hosted endpoints. */
  caCert?: string;
  /** Delete all versions of an object during cleanup when the bucket is versioned. */
  purgeVersions?: boolean;
  /** Apply S3 Object Lock retention to new objects. */
  lockMode?: 'GOVERNANCE' | 'COMPLIANCE' | null;
  lockDays?: number;
  storageClass?: string;
}
export interface S3Secret {
  accessKeyId: string;
  secretAccessKey: string;
}
export interface StorageDescriptor {
  id: string;
  name: string;
  kind: 'filesystem' | 's3';
  config: FilesystemConfig | S3Config;
  secret?: S3Secret | null;
}
