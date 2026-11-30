import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  STORAGE_BUCKET,
  fsCommit,
  fsGetDoc,
  type CommitWriteOp,
} from './firestoreRest.ts';
import { normalizeImageForPdfAndVault } from './imageNormalizer.ts';

let VAULT_DIR = path.resolve(process.cwd(), '.data', 'vault');
const VAULT_B64_CHUNK_SIZE = 550_000;

function ensureVaultDir() {
  try {
    if (!fs.existsSync(VAULT_DIR)) {
      fs.mkdirSync(VAULT_DIR, { recursive: true });
    }
  } catch {
    VAULT_DIR = path.join('/tmp', 'tcms_vault');
    if (!fs.existsSync(VAULT_DIR)) {
      try {
        fs.mkdirSync(VAULT_DIR, { recursive: true });
      } catch {
        // Fallback
      }
    }
  }
}

export interface StoredFileMeta {
  fileId: string;
  tenantId?: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  category:
    | 'branding'
    | 'candidate_doc'
    | 'course_doc'
    | 'trainer_doc'
    | 'training_card'
    | 'certificate'
    | 'report';
  organizationId?: string;
  candidateDocId?: string;
  candidateUserId?: string;
  isPublicBranding?: boolean;
  uploadedBy: string;
  createdAt: string;
}

interface FirestoreVaultDoc {
  fileId: string;
  tenantId: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  category: StoredFileMeta['category'];
  organizationId?: string;
  candidateDocId?: string;
  candidateUserId?: string;
  isPublicBranding?: boolean;
  uploadedBy?: string;
  createdAt: string;
  dataBase64?: string;
  partIndex?: number;
  partCount?: number;
}

import {
  ALLOWED_CANDIDATE_DOC_MIME_TYPES,
  SAUDI_REGULATORY_MAX_FILE_SIZE_BYTES,
  validateCandidateDocumentFile,
} from '../src/lib/documentValidation.ts';

const ALLOWED_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/svg+xml',
  'image/gif',
  'image/bmp',
  'image/x-ms-bmp',
  'image/tiff',
  'image/avif',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'image/heic',
  'image/heif',
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/csv',
]);

const BRANDING_IMAGE_EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
};

export function normalizeBrandingImageMime(mimeType: string, fileName?: string): string {
  const lower = (mimeType || '').trim().toLowerCase().split(';')[0].trim();
  if (lower === 'image/jpg') return 'image/jpeg';
  if (lower === 'image/x-ms-bmp') return 'image/bmp';
  if (lower.startsWith('image/')) return lower;
  const extMatch = (fileName || '').trim().toLowerCase().match(/\.[a-z0-9]+$/);
  if (extMatch && BRANDING_IMAGE_EXT_TO_MIME[extMatch[0]]) {
    return BRANDING_IMAGE_EXT_TO_MIME[extMatch[0]];
  }
  return '';
}

function replaceExtWithPng(fileName: string): string {
  const base = (fileName || 'branding').replace(/\.[^.]+$/, '');
  return `${base || 'branding'}.png`.slice(0, 260);
}

function matchesRegulatoryMagicBytes(buffer: Buffer, mimeType: string): boolean {
  if (buffer.length < 4) return false;
  const mime = mimeType.toLowerCase();
  if (mime === 'application/pdf') {
    return buffer[0] === 0x25 && buffer[1] === 0x50 && buffer[2] === 0x44 && buffer[3] === 0x46; // %PDF
  }
  if (mime === 'image/jpeg' || mime === 'image/jpg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mime === 'image/png') {
    return (
      buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    );
  }
  return false;
}

export function validateUploadFile(
  mimeType: string,
  sizeBytes: number,
  category?: StoredFileMeta['category'],
  buffer?: Buffer,
  fileName?: string
) {
  if (category === 'candidate_doc' || category === 'course_doc' || category === 'trainer_doc') {
    const check = validateCandidateDocumentFile(
      { name: fileName || '', type: mimeType, size: sizeBytes },
      'additional',
      'en'
    );
    if (!check.valid) {
      throw new Error(check.errorMessage || 'Invalid document file');
    }
    if (!ALLOWED_CANDIDATE_DOC_MIME_TYPES.includes(mimeType.toLowerCase() as (typeof ALLOWED_CANDIDATE_DOC_MIME_TYPES)[number])) {
      throw new Error(`Unsupported document MIME type: ${mimeType}`);
    }
    if (sizeBytes > SAUDI_REGULATORY_MAX_FILE_SIZE_BYTES) {
      throw new Error('Document exceeds maximum allowed size of 5MB');
    }
    if (buffer && !matchesRegulatoryMagicBytes(buffer, mimeType)) {
      throw new Error('File content does not match declared PDF, JPG, or PNG format');
    }
    return;
  }

  if (category === 'branding') {
    if (sizeBytes <= 0) {
      throw new Error('Selected branding image file is empty');
    }
    if (sizeBytes > 25 * 1024 * 1024) {
      throw new Error('Branding image exceeds maximum upload size of 25MB');
    }
    const normalizedBrandingMime = normalizeBrandingImageMime(mimeType, fileName);
    if (!normalizedBrandingMime) {
      throw new Error(`Unsupported branding image type: ${mimeType || fileName || 'unknown'}`);
    }
    return;
  }

  if (!ALLOWED_MIME_TYPES.has(mimeType)) {
    throw new Error(`Unsupported file type: ${mimeType}`);
  }
  if (sizeBytes > 25 * 1024 * 1024) {
    throw new Error('File exceeds maximum allowed size of 25MB');
  }
}

const KNOWN_CATEGORIES = [
  'candidate_doc',
  'course_doc',
  'training_card',
  'trainer_doc',
  'certificate',
  'branding',
  'report',
] as const;

function inferCategoryFromFileId(fileId: string): StoredFileMeta['category'] | null {
  for (const cat of KNOWN_CATEGORIES) {
    if (fileId.startsWith(`${cat}_`)) return cat;
  }
  return null;
}

function writeLocalVaultCache(fileId: string, buffer: Buffer, meta: StoredFileMeta) {
  try {
    ensureVaultDir();
    fs.writeFileSync(path.join(VAULT_DIR, `${fileId}.bin`), buffer);
    fs.writeFileSync(path.join(VAULT_DIR, `${fileId}.meta.json`), JSON.stringify(meta, null, 2));
  } catch {
    // Non-fatal on read-only environments
  }
}

async function persistVaultToFirestore(
  meta: StoredFileMeta,
  buffer: Buffer,
  idToken: string
): Promise<void> {
  const b64 = buffer.toString('base64');
  const partCount = Math.max(1, Math.ceil(b64.length / VAULT_B64_CHUNK_SIZE));
  if (partCount > 64) {
    throw new Error('File exceeds Firestore vault chunk capacity');
  }

  const baseFields: Record<string, unknown> = {
    fileId: meta.fileId,
    tenantId: meta.tenantId || 'tenant_default',
    fileName: meta.fileName.slice(0, 260),
    mimeType: meta.mimeType.slice(0, 160),
    fileSize: meta.fileSize,
    category: meta.category,
    createdAt: meta.createdAt,
    partCount,
  };
  if (meta.organizationId) baseFields.organizationId = meta.organizationId;
  if (meta.candidateDocId) baseFields.candidateDocId = meta.candidateDocId;
  if (meta.candidateUserId) baseFields.candidateUserId = meta.candidateUserId;
  if (meta.isPublicBranding !== undefined) baseFields.isPublicBranding = Boolean(meta.isPublicBranding);
  if (meta.uploadedBy) baseFields.uploadedBy = meta.uploadedBy;

  const ops: CommitWriteOp[] = [];
  for (let i = 0; i < partCount; i += 1) {
    const docId = i === 0 ? meta.fileId : `${meta.fileId}_p${i}`;
    const chunk = b64.slice(i * VAULT_B64_CHUNK_SIZE, (i + 1) * VAULT_B64_CHUNK_SIZE);
    ops.push({
      type: 'set',
      collection: 'vaultFiles',
      docId,
      data: {
        ...baseFields,
        partIndex: i,
        dataBase64: chunk,
      },
      serverTimestampFields: [],
    });
  }
  await fsCommit(ops, idToken);
}

export async function savePrivateFile(
  buffer: Buffer,
  metaInput: Omit<StoredFileMeta, 'fileId' | 'fileSize' | 'createdAt'>,
  idToken?: string
): Promise<StoredFileMeta> {
  validateUploadFile(metaInput.mimeType, buffer.length, metaInput.category, buffer, metaInput.fileName);

  let finalBuffer = buffer;
  let finalMimeType = metaInput.mimeType;
  let finalFileName = (metaInput.fileName || 'file').slice(0, 260);

  if (metaInput.category === 'branding') {
    const normalized = await normalizeImageForPdfAndVault(buffer, {
      mimeType: normalizeBrandingImageMime(metaInput.mimeType, metaInput.fileName) || metaInput.mimeType,
      fileName: metaInput.fileName,
    });
    finalBuffer = normalized.buffer;
    finalMimeType = 'image/png';
    finalFileName = replaceExtWithPng(metaInput.fileName || 'branding');
  }

  const resolvedTenantId = (metaInput.tenantId || 'tenant_default').trim();
  const fileId = `${metaInput.category}_${crypto.randomBytes(12).toString('hex')}`;
  const meta: StoredFileMeta = {
    ...metaInput,
    fileName: finalFileName,
    mimeType: finalMimeType,
    tenantId: resolvedTenantId,
    fileId,
    fileSize: finalBuffer.length,
    createdAt: new Date().toISOString(),
  };

  writeLocalVaultCache(fileId, finalBuffer, meta);

  // Persist durably in Firestore vaultFiles so files survive serverless cold starts & Vercel deployments
  if (idToken && finalBuffer.length <= 18 * 1024 * 1024) {
    try {
      await persistVaultToFirestore(meta, finalBuffer, idToken);
    } catch (err) {
      console.error(`[fileVault] Firestore vault persistence failed for ${fileId}:`, err);
    }
  }

  // Optional mirror to Firebase Storage bucket partitioned under tenants/{tenantId}/
  if (STORAGE_BUCKET && idToken) {
    try {
      const storagePath = encodeURIComponent(`tenants/${resolvedTenantId}/${metaInput.category}/${fileId}`);
      const uploadRes = await fetch(
        `https://firebasestorage.googleapis.com/v0/b/${STORAGE_BUCKET}/o?uploadType=media&name=${storagePath}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${idToken}`,
            'Content-Type': finalMimeType,
          },
          body: new Uint8Array(finalBuffer),
        }
      );
      if (uploadRes.ok) {
        await fetch(
          `https://firebasestorage.googleapis.com/v0/b/${STORAGE_BUCKET}/o/${storagePath}`,
          {
            method: 'PATCH',
            headers: {
              Authorization: `Bearer ${idToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              metadata: {
                fileId: meta.fileId,
                tenantId: resolvedTenantId,
                fileName: meta.fileName,
                mimeType: meta.mimeType,
                category: meta.category,
                organizationId: meta.organizationId || '',
                candidateDocId: meta.candidateDocId || '',
                candidateUserId: meta.candidateUserId || '',
                isPublicBranding: String(Boolean(meta.isPublicBranding)),
                uploadedBy: meta.uploadedBy,
                createdAt: meta.createdAt,
              },
            }),
          }
        ).catch(() => {});
      }
    } catch {
      // Non-fatal if Storage bucket is unconfigured
    }
  }

  return meta;
}

export function readPrivateFile(
  fileId: string,
  expectedTenantId?: string
): { meta: StoredFileMeta; buffer: Buffer } | null {
  if (!/^[a-zA-Z0-9_\-]+$/.test(fileId)) return null;
  ensureVaultDir();
  const metaPath = path.join(VAULT_DIR, `${fileId}.meta.json`);
  const binPath = path.join(VAULT_DIR, `${fileId}.bin`);
  if (!fs.existsSync(metaPath) || !fs.existsSync(binPath)) return null;
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as StoredFileMeta;
  if (expectedTenantId) {
    const fileTenant = meta.tenantId || 'tenant_default';
    if (fileTenant !== expectedTenantId) return null;
  }
  const buffer = fs.readFileSync(binPath);
  return { meta, buffer };
}

export async function readPrivateFileAsync(
  fileId: string,
  idToken?: string,
  expectedTenantId?: string
): Promise<{ meta: StoredFileMeta; buffer: Buffer } | null> {
  const local = readPrivateFile(fileId, expectedTenantId);
  if (local) return local;

  if (!/^[a-zA-Z0-9_\-]+$/.test(fileId) || !idToken) {
    return null;
  }

  // Primary serverless durable store: Firestore vaultFiles (with optional chunked parts)
  try {
    const doc0 = await fsGetDoc<FirestoreVaultDoc>('vaultFiles', fileId, idToken);
    if (doc0 && doc0.dataBase64) {
      const docTenant = doc0.tenantId || 'tenant_default';
      if (expectedTenantId && docTenant !== expectedTenantId) {
        return null;
      }
      const partCount = Math.max(1, Number(doc0.partCount || 1));
      const b64Parts: string[] = [doc0.dataBase64];
      if (partCount > 1) {
        const extraDocs = await Promise.all(
          Array.from({ length: partCount - 1 }, (_, idx) =>
            fsGetDoc<FirestoreVaultDoc>('vaultFiles', `${fileId}_p${idx + 1}`, idToken)
          )
        );
        for (const extra of extraDocs) {
          if (extra?.dataBase64) {
            b64Parts.push(extra.dataBase64);
          }
        }
      }
      if (b64Parts.length === partCount) {
        const buffer = Buffer.from(b64Parts.join(''), 'base64');
        const meta: StoredFileMeta = {
          fileId: doc0.fileId || fileId,
          tenantId: docTenant,
          fileName: doc0.fileName || fileId,
          mimeType: doc0.mimeType || 'application/octet-stream',
          fileSize: doc0.fileSize || buffer.length,
          category: doc0.category || inferCategoryFromFileId(fileId) || 'branding',
          organizationId: doc0.organizationId,
          candidateDocId: doc0.candidateDocId,
          candidateUserId: doc0.candidateUserId,
          isPublicBranding: Boolean(doc0.isPublicBranding),
          uploadedBy: doc0.uploadedBy || '',
          createdAt: doc0.createdAt || new Date().toISOString(),
        };
        writeLocalVaultCache(fileId, buffer, meta);
        return { meta, buffer };
      }
    }
  } catch (err) {
    console.warn(`[fileVault] Firestore vault read failed for ${fileId}:`, err);
  }

  if (!STORAGE_BUCKET) {
    return null;
  }

  const category = inferCategoryFromFileId(fileId);
  if (!category) return null;

  const tenantToTry = (expectedTenantId || 'tenant_default').trim();
  const candidateStoragePaths = [`tenants/${tenantToTry}/${category}/${fileId}`];
  if (!expectedTenantId || expectedTenantId === 'tenant_default') {
    candidateStoragePaths.push(`tcms/${category}/${fileId}`);
  }

  for (const rawStoragePath of candidateStoragePaths) {
    try {
      const storagePath = encodeURIComponent(rawStoragePath);
      const metaRes = await fetch(
        `https://firebasestorage.googleapis.com/v0/b/${STORAGE_BUCKET}/o/${storagePath}`,
        { headers: { Authorization: `Bearer ${idToken}` } }
      );
      if (!metaRes.ok) continue;
      const objMeta = (await metaRes.json()) as {
        contentType?: string;
        size?: string | number;
        metadata?: Record<string, string>;
      };

      const custom = objMeta.metadata || {};
      const objectTenantId = custom.tenantId || 'tenant_default';
      if (expectedTenantId && objectTenantId !== expectedTenantId) {
        continue;
      }

      const mediaRes = await fetch(
        `https://firebasestorage.googleapis.com/v0/b/${STORAGE_BUCKET}/o/${storagePath}?alt=media`,
        { headers: { Authorization: `Bearer ${idToken}` } }
      );
      if (!mediaRes.ok) continue;

      const buffer = Buffer.from(await mediaRes.arrayBuffer());
      const meta: StoredFileMeta = {
        fileId,
        tenantId: objectTenantId,
        fileName: custom.fileName || fileId,
        mimeType: custom.mimeType || objMeta.contentType || 'application/octet-stream',
        fileSize: buffer.length,
        category,
        organizationId: custom.organizationId || undefined,
        candidateDocId: custom.candidateDocId || undefined,
        candidateUserId: custom.candidateUserId || undefined,
        isPublicBranding: custom.isPublicBranding === 'true',
        uploadedBy: custom.uploadedBy || '',
        createdAt: custom.createdAt || new Date().toISOString(),
      };

      writeLocalVaultCache(fileId, buffer, meta);
      return { meta, buffer };
    } catch {
      // try next path
    }
  }
  return null;
}

export function readFileBufferSafe(fileId?: string, expectedTenantId?: string): Buffer | null {
  if (!fileId) return null;
  const found = readPrivateFile(fileId, expectedTenantId);
  return found ? found.buffer : null;
}

export async function deletePrivateFile(fileId: string, idToken?: string, tenantId?: string): Promise<void> {
  if (!fileId || !/^[a-zA-Z0-9_\-]+$/.test(fileId)) return;
  ensureVaultDir();
  const metaPath = path.join(VAULT_DIR, `${fileId}.meta.json`);
  const binPath = path.join(VAULT_DIR, `${fileId}.bin`);
  let category = inferCategoryFromFileId(fileId);
  let fileTenantId = tenantId || 'tenant_default';
  if (fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as StoredFileMeta;
      category = meta.category;
      if (meta.tenantId) fileTenantId = meta.tenantId;
    } catch {
      // ignore
    }
    fs.unlinkSync(metaPath);
  }
  if (fs.existsSync(binPath)) {
    fs.unlinkSync(binPath);
  }

  if (idToken) {
    try {
      const doc0 = await fsGetDoc<FirestoreVaultDoc>('vaultFiles', fileId, idToken).catch(() => null);
      if (doc0) {
        const partCount = Math.max(1, Number(doc0.partCount || 1));
        const deleteOps: CommitWriteOp[] = [];
        for (let i = 0; i < partCount; i += 1) {
          deleteOps.push({
            type: 'delete',
            collection: 'vaultFiles',
            docId: i === 0 ? fileId : `${fileId}_p${i}`,
          });
        }
        await fsCommit(deleteOps, idToken).catch(() => {});
      }
    } catch {
      // ignore
    }
  }

  if (STORAGE_BUCKET && idToken && category) {
    const deletePaths = [`tenants/${fileTenantId}/${category}/${fileId}`];
    if (fileTenantId === 'tenant_default') {
      deletePaths.push(`tcms/${category}/${fileId}`);
    }
    for (const rawPath of deletePaths) {
      try {
        const storagePath = encodeURIComponent(rawPath);
        await fetch(`https://firebasestorage.googleapis.com/v0/b/${STORAGE_BUCKET}/o/${storagePath}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${idToken}` },
        });
      } catch {
        // Non-fatal if Storage object does not exist
      }
    }
  }
}
