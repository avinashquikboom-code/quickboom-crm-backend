import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  PayloadTooLargeException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import {
  FileShareAccessStatus,
  FileSharePermission,
  Prisma,
  StorageFileCategory,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { S3Service } from '../s3/s3.service';
import { NotificationService } from '../notification/notification.service';
import { EmailService } from '../email/email.service';
import { isUserAdmin, isUserSuperAdmin } from '../../common/utils/role.util';
import {
  MAX_SINGLE_UPLOAD_BYTES,
  STORAGE_QUOTA_BYTES,
  sanitizeFilename,
  validateAndInspectUpload,
} from './storage-management.constants';
import {
  decryptStorageBuffer,
  encryptStorageBuffer,
  generateShareToken,
  hashFilePassword,
  hashShareToken,
  signFileUnlockToken,
  verifyFilePassword,
  verifyFileUnlockToken,
} from './storage-management.crypto';
import {
  BulkDeleteStorageDto,
  CreateFolderDto,
  ListStorageQueryDto,
  MoveItemsDto,
  RenameItemDto,
  SetFilePasswordDto,
  ShareStorageItemsDto,
} from './dto/storage-management.dto';

const MAX_PASSWORD_ATTEMPTS = 5;
const PASSWORD_LOCKOUT_MS = 15 * 60 * 1000;
const LOCAL_STORAGE_DIR = path.resolve(process.cwd(), 'private-storage');

@Injectable()
export class StorageManagementService {
  private readonly logger = new Logger(StorageManagementService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly s3: S3Service,
    @Optional() private readonly notifications?: NotificationService,
    @Optional() private readonly email?: EmailService,
  ) {}

  // ───────────────────────── Helpers ─────────────────────────

  private assertAdmin(user: any) {
    if (!isUserSuperAdmin(user) && !isUserAdmin(user)) {
      throw new ForbiddenException('Only authorized Admin or Super Admin users can manage cloud storage.');
    }
  }

  private resolveTenantId(user: any): number | null {
    if (isUserSuperAdmin(user)) return null;
    const cid = Number(user?.customerId);
    return Number.isInteger(cid) && cid > 0 ? cid : null;
  }

  private actorName(user: any): string {
    return (
      [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim() ||
      user?.name ||
      user?.email ||
      'Admin'
    );
  }

  private serializeFile(f: any) {
    if (!f) return null;
    const activeShares = Array.isArray(f.shares)
      ? f.shares.filter(
          (s: any) =>
            s.accessStatus === FileShareAccessStatus.ACTIVE &&
            (!s.expiresAt || new Date(s.expiresAt) > new Date()),
        )
      : [];
    return {
      id: f.id,
      fileUuid: f.fileUuid,
      originalName: f.originalName,
      storedName: f.storedName,
      extension: f.extension,
      mimeType: f.mimeType,
      detectedMimeType: f.detectedMimeType,
      fileCategory: f.fileCategory,
      sizeBytes: Number(f.sizeBytes || 0),
      storageProvider: f.storageProvider,
      isEncrypted: Boolean(f.isEncrypted),
      folderId: f.folderId,
      folderName: f.folder?.name || null,
      tenantId: f.tenantId,
      uploadedById: f.uploadedById,
      uploadedByName: f.uploadedByName,
      isPasswordProtected: Boolean(f.isPasswordProtected),
      passwordUpdatedAt: f.passwordUpdatedAt,
      isDeleted: Boolean(f.isDeleted),
      deletedAt: f.deletedAt,
      deletedByName: f.deletedByName,
      sharedCount: activeShares.length,
      isShared: activeShares.length > 0,
      shares: activeShares.map((s: any) => ({
        id: s.id,
        sharedWithEmployeeId: s.sharedWithEmployeeId,
        permission: s.permission,
        accessStatus: s.accessStatus,
        expiresAt: s.expiresAt,
        lastAccessedAt: s.lastAccessedAt,
        createdAt: s.createdAt,
      })),
      createdAt: f.createdAt,
      updatedAt: f.updatedAt,
    };
  }

  private serializeFolder(folder: any) {
    if (!folder) return null;
    return {
      id: folder.id,
      name: folder.name,
      parentId: folder.parentId,
      tenantId: folder.tenantId,
      createdById: folder.createdById,
      createdByName: folder.createdByName,
      isDeleted: Boolean(folder.isDeleted),
      deletedAt: folder.deletedAt,
      deletedByName: folder.deletedByName,
      fileCount: folder._count?.files ?? 0,
      subfolderCount: folder._count?.children ?? 0,
      sharedCount: Array.isArray(folder.shares) ? folder.shares.length : 0,
      createdAt: folder.createdAt,
      updatedAt: folder.updatedAt,
    };
  }

  private async logAccess(params: {
    fileId?: number | null;
    folderId?: number | null;
    tenantId?: number | null;
    user?: any;
    employeeId?: number | null;
    action: string;
    ipAddress?: string;
    details?: Record<string, any>;
  }) {
    try {
      await this.prisma.fileAccessLog.create({
        data: {
          fileId: params.fileId ?? null,
          folderId: params.folderId ?? null,
          tenantId: params.tenantId ?? null,
          actorUserId: Number(params.user?.id) || null,
          actorEmployeeId: params.employeeId ?? (Number(params.user?.employee?.id) || null),
          actorName: params.user ? this.actorName(params.user) : null,
          actorRole: params.user?.role || null,
          action: params.action,
          ipAddress: params.ipAddress || null,
          details: params.details || undefined,
        },
      });
    } catch (err: any) {
      this.logger.warn(`[FILE_ACCESS_LOG_WARN] action=${params.action} msg=${err?.message}`);
    }
  }

  // ───────────────────────── Physical Storage (Private S3 + Encrypted Local Fallback) ─────────────────────────

  private async writeObject(key: string, buffer: Buffer, mimeType: string): Promise<'S3' | 'LOCAL_ENCRYPTED'> {
    try {
      await this.s3.uploadPrivatePdf(buffer, key, mimeType);
      return 'S3';
    } catch (err: any) {
      this.logger.warn(`[STORAGE_S3_FALLBACK] Using private local storage for key=${key}: ${err?.message}`);
      const fullPath = path.resolve(LOCAL_STORAGE_DIR, key);
      if (!fullPath.startsWith(LOCAL_STORAGE_DIR)) {
        throw new BadRequestException('Invalid storage path.');
      }
      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.writeFile(fullPath, buffer);
      return 'LOCAL_ENCRYPTED';
    }
  }

  private async readObject(key: string, provider: string): Promise<Buffer> {
    if (provider === 'S3') {
      return this.s3.readPrivateObject(key);
    }
    const fullPath = path.resolve(LOCAL_STORAGE_DIR, key);
    if (!fullPath.startsWith(LOCAL_STORAGE_DIR)) {
      throw new BadRequestException('Invalid storage path.');
    }
    return fs.readFile(fullPath);
  }

  private async removeObject(key: string, provider: string): Promise<void> {
    if (!key) return;
    if (provider === 'S3') {
      await this.s3.deletePrivateObject(key).catch((e) =>
        this.logger.warn(`[STORAGE_S3_DELETE_WARN] key=${key} err=${e?.message}`),
      );
      return;
    }
    const fullPath = path.resolve(LOCAL_STORAGE_DIR, key);
    if (fullPath.startsWith(LOCAL_STORAGE_DIR)) {
      await fs.unlink(fullPath).catch(() => undefined);
    }
  }

  // ───────────────────────── Quota & Overview (Exact 1 GB) ─────────────────────────

  async getOverview(user: any) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const tenantScope: Prisma.StoredFileWhereInput =
      tenantId !== null ? { tenantId } : {};

    const [activeAgg, deletedAgg, folderCount, sharedFileCount, byCategory] = await Promise.all([
      this.prisma.storedFile.aggregate({
        where: { ...tenantScope, permanentlyDeletedAt: null },
        _sum: { sizeBytes: true },
        _count: { _all: true },
      }),
      this.prisma.storedFile.aggregate({
        where: { ...tenantScope, isDeleted: true, permanentlyDeletedAt: null },
        _sum: { sizeBytes: true },
        _count: { _all: true },
      }),
      this.prisma.storageFolder.count({
        where: { ...(tenantId !== null ? { tenantId } : {}), isDeleted: false },
      }),
      this.prisma.fileShare.count({
        where: {
          ...(tenantId !== null ? { tenantId } : {}),
          accessStatus: FileShareAccessStatus.ACTIVE,
        },
      }),
      this.prisma.storedFile.groupBy({
        by: ['fileCategory'],
        where: { ...tenantScope, isDeleted: false, permanentlyDeletedAt: null },
        _sum: { sizeBytes: true },
        _count: { _all: true },
      }),
    ]);

    const usedBytes = Number(activeAgg._sum?.sizeBytes || 0);
    const availableBytes = Math.max(0, STORAGE_QUOTA_BYTES - usedBytes);
    const usagePercentage = Math.min(
      100,
      Number(((usedBytes / STORAGE_QUOTA_BYTES) * 100).toFixed(2)),
    );

    return {
      totalBytes: STORAGE_QUOTA_BYTES,
      usedBytes,
      availableBytes,
      usagePercentage,
      isQuotaFull: availableBytes === 0,
      isNearQuota: usagePercentage >= 85,
      fileCount: Math.max(0, Number(activeAgg._count?._all || 0) - Number(deletedAgg._count?._all || 0)),
      totalStoredFilesCount: Number(activeAgg._count?._all || 0),
      deletedFileCount: Number(deletedAgg._count?._all || 0),
      deletedBytes: Number(deletedAgg._sum?.sizeBytes || 0),
      folderCount,
      sharedCount: sharedFileCount,
      categoryBreakdown: byCategory.map((c) => ({
        category: c.fileCategory,
        count: c._count._all,
        sizeBytes: Number(c._sum?.sizeBytes || 0),
      })),
    };
  }

  // ───────────────────────── Folder Management ─────────────────────────

  async createFolder(user: any, dto: CreateFolderDto) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const name = sanitizeFilename(dto.name);
    if (!name) throw new BadRequestException('Folder name is required.');

    let parentId: number | null = dto.parentId ?? null;
    if (parentId) {
      const parent = await this.prisma.storageFolder.findFirst({
        where: { id: parentId, isDeleted: false, ...(tenantId !== null ? { tenantId } : {}) },
      });
      if (!parent) throw new NotFoundException('Parent folder not found.');
    }

    const dup = await this.prisma.storageFolder.findFirst({
      where: {
        name: { equals: name, mode: 'insensitive' },
        parentId,
        isDeleted: false,
        ...(tenantId !== null ? { tenantId } : {}),
      },
    });
    if (dup) {
      throw new ConflictException(`A folder named "${name}" already exists here.`);
    }

    const folder = await this.prisma.storageFolder.create({
      data: {
        name,
        parentId,
        tenantId,
        createdById: Number(user?.id) || null,
        createdByName: this.actorName(user),
      },
    });

    await this.logAccess({
      folderId: folder.id,
      tenantId,
      user,
      action: 'FOLDER_CREATE',
      details: { name, parentId },
    });

    return this.serializeFolder(folder);
  }

  async renameFolder(user: any, id: number, dto: RenameItemDto) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const folder = await this.prisma.storageFolder.findFirst({
      where: { id, isDeleted: false, ...(tenantId !== null ? { tenantId } : {}) },
    });
    if (!folder) throw new NotFoundException('Folder not found.');

    const name = sanitizeFilename(dto.name);
    if (!name) throw new BadRequestException('Folder name is required.');

    const dup = await this.prisma.storageFolder.findFirst({
      where: {
        id: { not: id },
        name: { equals: name, mode: 'insensitive' },
        parentId: folder.parentId,
        isDeleted: false,
        ...(tenantId !== null ? { tenantId } : {}),
      },
    });
    if (dup) throw new ConflictException(`A folder named "${name}" already exists in this location.`);

    const updated = await this.prisma.storageFolder.update({
      where: { id },
      data: { name },
    });
    await this.logAccess({
      folderId: id,
      tenantId,
      user,
      action: 'FOLDER_RENAME',
      details: { oldName: folder.name, newName: name },
    });
    return this.serializeFolder(updated);
  }

  private async getDescendantFolderIds(rootId: number): Promise<number[]> {
    const descendants: number[] = [];
    let queue: number[] = [rootId];
    while (queue.length > 0) {
      const children = await this.prisma.storageFolder.findMany({
        where: { parentId: { in: queue } },
        select: { id: true },
      });
      const childIds = children.map((c) => c.id);
      if (childIds.length === 0) break;
      descendants.push(...childIds);
      queue = childIds;
    }
    return descendants;
  }

  private async getBreadcrumbs(folderId: number | null, tenantId: number | null) {
    const crumbs: Array<{ id: number; name: string }> = [];
    let currentId = folderId;
    const visited = new Set<number>();
    while (currentId && !visited.has(currentId)) {
      visited.add(currentId);
      const f = await this.prisma.storageFolder.findFirst({
        where: { id: currentId, ...(tenantId !== null ? { tenantId } : {}) },
        select: { id: true, name: true, parentId: true },
      });
      if (!f) break;
      crumbs.unshift({ id: f.id, name: f.name });
      currentId = f.parentId;
    }
    return crumbs;
  }

  async listItems(user: any, query: ListStorageQueryDto) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const scope = query.scope || 'my-files';
    const isTrash = scope === 'recently-deleted';
    const folderId = query.folderId ? Number(query.folderId) : null;
    const search = query.search?.trim();

    const folderWhere: Prisma.StorageFolderWhereInput = {
      ...(tenantId !== null ? { tenantId } : {}),
      isDeleted: isTrash,
    };
    const fileWhere: Prisma.StoredFileWhereInput = {
      ...(tenantId !== null ? { tenantId } : {}),
      isDeleted: isTrash,
      permanentlyDeletedAt: null,
    };

    if (scope === 'shared-files') {
      fileWhere.shares = {
        some: {
          accessStatus: FileShareAccessStatus.ACTIVE,
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        },
      };
    } else if (!search && !isTrash && scope !== 'folders') {
      folderWhere.parentId = folderId;
      fileWhere.folderId = folderId;
    } else if (scope === 'folders' && !search) {
      folderWhere.parentId = folderId;
    }

    if (search) {
      folderWhere.name = { contains: search, mode: 'insensitive' };
      fileWhere.originalName = { contains: search, mode: 'insensitive' };
    }
    if (query.category) fileWhere.fileCategory = query.category;
    if (query.ownerId) fileWhere.uploadedById = Number(query.ownerId);
    if (query.sharedOnly === 'true') {
      fileWhere.shares = { some: { accessStatus: FileShareAccessStatus.ACTIVE } };
    }
    if (query.fromDate || query.toDate) {
      fileWhere.createdAt = {
        ...(query.fromDate ? { gte: new Date(query.fromDate) } : {}),
        ...(query.toDate ? { lte: new Date(query.toDate) } : {}),
      };
    }

    const orderDir: Prisma.SortOrder = query.sortOrder === 'asc' ? 'asc' : 'desc';
    let fileOrderBy: Prisma.StoredFileOrderByWithRelationInput = { createdAt: 'desc' };
    if (query.sortBy === 'name') fileOrderBy = { originalName: query.sortOrder === 'desc' ? 'desc' : 'asc' };
    else if (query.sortBy === 'size') fileOrderBy = { sizeBytes: orderDir };
    else if (query.sortBy === 'type') fileOrderBy = { extension: orderDir };
    else if (query.sortBy === 'oldest') fileOrderBy = { createdAt: 'asc' };
    else if (query.sortBy === 'latest' || query.sortBy === 'date') fileOrderBy = { createdAt: orderDir };

    const [folders, files, breadcrumbs, overview] = await Promise.all([
      scope === 'shared-files'
        ? Promise.resolve([])
        : this.prisma.storageFolder.findMany({
            where: folderWhere,
            orderBy: query.sortBy === 'name'
              ? { name: query.sortOrder === 'desc' ? 'desc' : 'asc' }
              : { createdAt: 'desc' },
            include: {
              _count: { select: { files: { where: { isDeleted: false, permanentlyDeletedAt: null } }, children: { where: { isDeleted: false } } } },
              shares: { where: { accessStatus: FileShareAccessStatus.ACTIVE }, select: { id: true } },
            },
          }),
      scope === 'folders'
        ? Promise.resolve([])
        : this.prisma.storedFile.findMany({
            where: fileWhere,
            orderBy: fileOrderBy,
            include: {
              folder: { select: { id: true, name: true } },
              shares: {
                where: { accessStatus: FileShareAccessStatus.ACTIVE },
                select: {
                  id: true,
                  sharedWithEmployeeId: true,
                  permission: true,
                  accessStatus: true,
                  expiresAt: true,
                  lastAccessedAt: true,
                  createdAt: true,
                },
              },
            },
          }),
      this.getBreadcrumbs(folderId, tenantId),
      this.getOverview(user),
    ]);

    return {
      folders: folders.map((f) => this.serializeFolder(f)),
      files: files.map((f) => this.serializeFile(f)),
      breadcrumbs,
      overview,
    };
  }

  // ───────────────────────── File Upload (1 GB Quota + Concurrency Lock) ─────────────────────────

  async uploadFile(
    user: any,
    file: Express.Multer.File,
    opts?: {
      folderId?: number | null;
      passwordProtect?: boolean;
      password?: string;
      confirmPassword?: string;
      duplicateStrategy?: 'rename' | 'reject';
    },
  ) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    if (!file || !file.buffer) {
      throw new BadRequestException('No file provided.');
    }
    if (file.size > MAX_SINGLE_UPLOAD_BYTES) {
      throw new PayloadTooLargeException(
        `File exceeds maximum single-upload limit of ${Math.round(MAX_SINGLE_UPLOAD_BYTES / (1024 * 1024))} MB.`,
      );
    }

    let passwordHash: string | null = null;
    let isPasswordProtected = false;
    if (opts?.passwordProtect) {
      const pw = String(opts.password || '');
      if (pw.length < 4) {
        throw new BadRequestException('File protection password must be at least 4 characters.');
      }
      if (opts.confirmPassword !== undefined && pw !== opts.confirmPassword) {
        throw new BadRequestException('File password and confirmation do not match.');
      }
      passwordHash = hashFilePassword(pw);
      isPasswordProtected = true;
    }

    const inspected = validateAndInspectUpload(file.buffer, file.originalname, file.mimetype);
    const bufferToStore = isPasswordProtected
      ? encryptStorageBuffer(inspected.processedBuffer)
      : inspected.processedBuffer;
    const finalSize = inspected.processedBuffer.length;

    const folderId = opts?.folderId ? Number(opts.folderId) : null;
    if (folderId) {
      const folder = await this.prisma.storageFolder.findFirst({
        where: { id: folderId, isDeleted: false, ...(tenantId !== null ? { tenantId } : {}) },
      });
      if (!folder) throw new NotFoundException('Target folder not found.');
    }

    const fileUuid = crypto.randomUUID();
    const storageKey = `private-storage/${tenantId ?? 'global'}/${fileUuid}-${inspected.safeName}`;

    // Reserve quota atomically with advisory lock BEFORE writing to S3/local
    const created = await this.prisma.$transaction(async (tx) => {
      try {
        await tx.$executeRawUnsafe?.(
          `SELECT pg_advisory_xact_lock(${tenantId ?? 909090})`,
        );
      } catch {
        // Ignored in mock/non-Postgres test environments
      }

      const agg = await tx.storedFile.aggregate({
        where: {
          ...(tenantId !== null ? { tenantId } : {}),
          permanentlyDeletedAt: null,
        },
        _sum: { sizeBytes: true },
      });
      const usedBytes = Number(agg._sum?.sizeBytes || 0);
      if (usedBytes + finalSize > STORAGE_QUOTA_BYTES) {
        const availableMb = ((STORAGE_QUOTA_BYTES - usedBytes) / (1024 * 1024)).toFixed(2);
        throw new PayloadTooLargeException(
          `Storage quota exceeded (1 GB limit). Available storage: ${availableMb} MB.`,
        );
      }

      // Duplicate filename handling in the same folder
      let displayName = inspected.safeName;
      const existingSameName = await tx.storedFile.findFirst({
        where: {
          ...(tenantId !== null ? { tenantId } : {}),
          folderId,
          originalName: displayName,
          isDeleted: false,
          permanentlyDeletedAt: null,
        },
      });
      if (existingSameName) {
        if (opts?.duplicateStrategy === 'reject') {
          throw new ConflictException(`A file named "${displayName}" already exists in this folder.`);
        }
        const dotIdx = displayName.lastIndexOf('.');
        const base = dotIdx > 0 ? displayName.slice(0, dotIdx) : displayName;
        const ext = dotIdx > 0 ? displayName.slice(dotIdx) : '';
        let suffix = 1;
        while (
          await tx.storedFile.findFirst({
            where: {
              ...(tenantId !== null ? { tenantId } : {}),
              folderId,
              originalName: `${base} (${suffix})${ext}`,
              isDeleted: false,
              permanentlyDeletedAt: null,
            },
          })
        ) {
          suffix++;
        }
        displayName = `${base} (${suffix})${ext}`;
      }

      const provider = await this.writeObject(storageKey, bufferToStore, inspected.mimeType);

      return tx.storedFile.create({
        data: {
          fileUuid,
          originalName: displayName,
          storedName: `${fileUuid}-${inspected.safeName}`,
          extension: inspected.extension,
          mimeType: inspected.mimeType,
          detectedMimeType: inspected.detectedMimeType,
          fileCategory: inspected.category,
          sizeBytes: BigInt(finalSize),
          storageKey,
          storageProvider: provider,
          isEncrypted: isPasswordProtected,
          folderId,
          tenantId,
          uploadedById: Number(user?.id) || null,
          uploadedByName: this.actorName(user),
          isPasswordProtected,
          passwordHash,
          passwordUpdatedAt: isPasswordProtected ? new Date() : null,
        },
      });
    });

    await this.logAccess({
      fileId: created.id,
      folderId,
      tenantId,
      user,
      action: 'UPLOAD',
      details: {
        name: created.originalName,
        sizeBytes: finalSize,
        category: created.fileCategory,
        passwordProtected: isPasswordProtected,
      },
    });

    this.logger.log(
      `[STORAGE_UPLOAD] fileId=${created.id} sizeBytes=${finalSize} category=${created.fileCategory} protected=${isPasswordProtected}`,
    );

    return this.serializeFile(created);
  }

  // ───────────────────────── Rename, Move, Delete, Restore ─────────────────────────

  async renameFile(user: any, id: number, dto: RenameItemDto) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const file = await this.prisma.storedFile.findFirst({
      where: { id, isDeleted: false, permanentlyDeletedAt: null, ...(tenantId !== null ? { tenantId } : {}) },
    });
    if (!file) throw new NotFoundException('File not found.');
    const safeName = sanitizeFilename(dto.name);
    const updated = await this.prisma.storedFile.update({
      where: { id },
      data: { originalName: safeName },
    });
    await this.logAccess({
      fileId: id,
      tenantId,
      user,
      action: 'RENAME',
      details: { oldName: file.originalName, newName: safeName },
    });
    return this.serializeFile(updated);
  }

  async moveItems(user: any, dto: MoveItemsDto) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const targetFolderId = dto.targetFolderId ?? null;

    if (targetFolderId) {
      const target = await this.prisma.storageFolder.findFirst({
        where: { id: targetFolderId, isDeleted: false, ...(tenantId !== null ? { tenantId } : {}) },
      });
      if (!target) throw new NotFoundException('Destination folder not found.');
    }

    const folderIds = Array.from(new Set((dto.folderIds || []).map(Number).filter((n) => n > 0)));
    for (const fid of folderIds) {
      if (targetFolderId === fid) {
        throw new BadRequestException('Cannot move a folder into itself.');
      }
      if (targetFolderId) {
        const descendants = await this.getDescendantFolderIds(fid);
        if (descendants.includes(targetFolderId)) {
          throw new BadRequestException('Cannot move a folder into one of its subfolders.');
        }
      }
    }

    const fileIds = Array.from(new Set((dto.fileIds || []).map(Number).filter((n) => n > 0)));

    await this.prisma.$transaction(async (tx) => {
      if (fileIds.length > 0) {
        await tx.storedFile.updateMany({
          where: { id: { in: fileIds }, isDeleted: false, ...(tenantId !== null ? { tenantId } : {}) },
          data: { folderId: targetFolderId },
        });
      }
      if (folderIds.length > 0) {
        await tx.storageFolder.updateMany({
          where: { id: { in: folderIds }, isDeleted: false, ...(tenantId !== null ? { tenantId } : {}) },
          data: { parentId: targetFolderId },
        });
      }
    });

    await this.logAccess({
      folderId: targetFolderId,
      tenantId,
      user,
      action: 'MOVE',
      details: { fileIds, folderIds, targetFolderId },
    });

    return { success: true, movedFiles: fileIds.length, movedFolders: folderIds.length };
  }

  async softDeleteItems(user: any, dto: BulkDeleteStorageDto) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const now = new Date();
    const actorId = Number(user?.id) || null;
    const actorName = this.actorName(user);

    const directFileIds = Array.from(new Set((dto.fileIds || []).map(Number).filter((n) => n > 0)));
    const rootFolderIds = Array.from(new Set((dto.folderIds || []).map(Number).filter((n) => n > 0)));

    const allFolderIds = new Set<number>(rootFolderIds);
    for (const fid of rootFolderIds) {
      const desc = await this.getDescendantFolderIds(fid);
      desc.forEach((d) => allFolderIds.add(d));
    }
    const folderIdList = Array.from(allFolderIds);

    await this.prisma.$transaction(async (tx) => {
      if (folderIdList.length > 0) {
        await tx.storageFolder.updateMany({
          where: { id: { in: folderIdList }, ...(tenantId !== null ? { tenantId } : {}) },
          data: { isDeleted: true, deletedAt: now, deletedById: actorId, deletedByName: actorName },
        });
        await tx.storedFile.updateMany({
          where: { folderId: { in: folderIdList }, ...(tenantId !== null ? { tenantId } : {}) },
          data: { isDeleted: true, deletedAt: now, deletedById: actorId, deletedByName: actorName },
        });
      }
      if (directFileIds.length > 0) {
        await tx.storedFile.updateMany({
          where: { id: { in: directFileIds }, ...(tenantId !== null ? { tenantId } : {}) },
          data: { isDeleted: true, deletedAt: now, deletedById: actorId, deletedByName: actorName },
        });
      }
    });

    await this.logAccess({
      tenantId,
      user,
      action: 'SOFT_DELETE',
      details: { fileIds: directFileIds, folderIds: folderIdList },
    });

    return { success: true, deletedFiles: directFileIds.length, deletedFolders: folderIdList.length };
  }

  async restoreItems(user: any, dto: BulkDeleteStorageDto) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const fileIds = Array.from(new Set((dto.fileIds || []).map(Number).filter((n) => n > 0)));
    const folderIds = Array.from(new Set((dto.folderIds || []).map(Number).filter((n) => n > 0)));

    const allFolderIds = new Set<number>(folderIds);
    for (const fid of folderIds) {
      const desc = await this.getDescendantFolderIds(fid);
      desc.forEach((d) => allFolderIds.add(d));
    }
    const folderIdList = Array.from(allFolderIds);

    await this.prisma.$transaction(async (tx) => {
      if (folderIdList.length > 0) {
        await tx.storageFolder.updateMany({
          where: { id: { in: folderIdList }, ...(tenantId !== null ? { tenantId } : {}) },
          data: { isDeleted: false, deletedAt: null, deletedById: null, deletedByName: null },
        });
        await tx.storedFile.updateMany({
          where: { folderId: { in: folderIdList }, permanentlyDeletedAt: null, ...(tenantId !== null ? { tenantId } : {}) },
          data: { isDeleted: false, deletedAt: null, deletedById: null, deletedByName: null },
        });
      }
      if (fileIds.length > 0) {
        await tx.storedFile.updateMany({
          where: { id: { in: fileIds }, permanentlyDeletedAt: null, ...(tenantId !== null ? { tenantId } : {}) },
          data: { isDeleted: false, deletedAt: null, deletedById: null, deletedByName: null },
        });
      }
    });

    await this.logAccess({
      tenantId,
      user,
      action: 'RESTORE',
      details: { fileIds, folderIds: folderIdList },
    });

    return { success: true };
  }

  async permanentDeleteItems(user: any, dto: BulkDeleteStorageDto) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const fileIds = Array.from(new Set((dto.fileIds || []).map(Number).filter((n) => n > 0)));
    const folderIds = Array.from(new Set((dto.folderIds || []).map(Number).filter((n) => n > 0)));

    const allFolderIds = new Set<number>(folderIds);
    for (const fid of folderIds) {
      const desc = await this.getDescendantFolderIds(fid);
      desc.forEach((d) => allFolderIds.add(d));
    }
    const folderIdList = Array.from(allFolderIds);

    const filesToDelete = await this.prisma.storedFile.findMany({
      where: {
        permanentlyDeletedAt: null,
        ...(tenantId !== null ? { tenantId } : {}),
        OR: [
          ...(fileIds.length > 0 ? [{ id: { in: fileIds } }] : []),
          ...(folderIdList.length > 0 ? [{ folderId: { in: folderIdList } }] : []),
        ],
      },
    });

    for (const f of filesToDelete) {
      await this.removeObject(f.storageKey, f.storageProvider);
    }

    const now = new Date();
    const deletedFileIds = filesToDelete.map((f) => f.id);

    await this.prisma.$transaction(async (tx) => {
      if (deletedFileIds.length > 0) {
        await tx.fileShare.deleteMany({ where: { fileId: { in: deletedFileIds } } });
        await tx.storedFile.updateMany({
          where: { id: { in: deletedFileIds } },
          data: { permanentlyDeletedAt: now, isDeleted: true },
        });
      }
      if (folderIdList.length > 0) {
        await tx.fileShare.deleteMany({ where: { folderId: { in: folderIdList } } });
        await tx.storageFolder.deleteMany({ where: { id: { in: folderIdList } } });
      }
    });

    await this.logAccess({
      tenantId,
      user,
      action: 'PERMANENT_DELETE',
      details: { fileIds: deletedFileIds, folderIds: folderIdList },
    });

    return { success: true, deletedFiles: deletedFileIds.length, deletedFolders: folderIdList.length };
  }

  // ───────────────────────── Password Protection ─────────────────────────

  async setFilePassword(user: any, fileId: number, dto: SetFilePasswordDto) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    if (dto.confirmPassword !== undefined && dto.password !== dto.confirmPassword) {
      throw new BadRequestException('Password and confirm password do not match.');
    }

    const file = await this.prisma.storedFile.findFirst({
      where: { id: fileId, permanentlyDeletedAt: null, ...(tenantId !== null ? { tenantId } : {}) },
    });
    if (!file) throw new NotFoundException('File not found.');

    // Encrypt at rest if not yet encrypted
    if (!file.isEncrypted) {
      const plain = await this.readObject(file.storageKey, file.storageProvider);
      const encrypted = encryptStorageBuffer(plain);
      await this.writeObject(file.storageKey, encrypted, file.mimeType);
    }

    const updated = await this.prisma.storedFile.update({
      where: { id: fileId },
      data: {
        isPasswordProtected: true,
        passwordHash: hashFilePassword(dto.password),
        passwordUpdatedAt: new Date(),
        passwordFailedAttempts: 0,
        passwordLockedUntil: null,
        isEncrypted: true,
      },
    });

    await this.logAccess({
      fileId,
      tenantId,
      user,
      action: 'PASSWORD_SET',
    });

    return this.serializeFile(updated);
  }

  async removeFilePassword(user: any, fileId: number) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const file = await this.prisma.storedFile.findFirst({
      where: { id: fileId, permanentlyDeletedAt: null, ...(tenantId !== null ? { tenantId } : {}) },
    });
    if (!file) throw new NotFoundException('File not found.');

    if (file.isEncrypted) {
      const enc = await this.readObject(file.storageKey, file.storageProvider);
      const plain = decryptStorageBuffer(enc);
      await this.writeObject(file.storageKey, plain, file.mimeType);
    }

    const updated = await this.prisma.storedFile.update({
      where: { id: fileId },
      data: {
        isPasswordProtected: false,
        passwordHash: null,
        passwordUpdatedAt: new Date(),
        passwordFailedAttempts: 0,
        passwordLockedUntil: null,
        isEncrypted: false,
      },
    });

    await this.logAccess({
      fileId,
      tenantId,
      user,
      action: 'PASSWORD_REMOVED',
    });

    return this.serializeFile(updated);
  }

  async verifyFilePasswordAndIssueToken(user: any, fileId: number, password: string, employeeId?: number) {
    const file = await this.prisma.storedFile.findFirst({
      where: { id: fileId, isDeleted: false, permanentlyDeletedAt: null },
    });
    if (!file) throw new NotFoundException('File not found.');

    if (!file.isPasswordProtected || !file.passwordHash) {
      return { verified: true, unlockToken: signFileUnlockToken(fileId, Number(user?.id) || 0) };
    }

    if (file.passwordLockedUntil && file.passwordLockedUntil > new Date()) {
      const mins = Math.ceil((file.passwordLockedUntil.getTime() - Date.now()) / 60000);
      throw new ForbiddenException(
        `Too many incorrect password attempts. Try again in ${mins} minute(s).`,
      );
    }

    const valid = verifyFilePassword(password, file.passwordHash);
    if (!valid) {
      const nextAttempts = (file.passwordFailedAttempts || 0) + 1;
      const lockUntil = nextAttempts >= MAX_PASSWORD_ATTEMPTS ? new Date(Date.now() + PASSWORD_LOCKOUT_MS) : null;
      await this.prisma.storedFile.update({
        where: { id: fileId },
        data: { passwordFailedAttempts: nextAttempts, passwordLockedUntil: lockUntil },
      });
      await this.logAccess({
        fileId,
        tenantId: file.tenantId,
        user,
        employeeId,
        action: 'PASSWORD_FAILED',
        details: { attempts: nextAttempts },
      });
      throw new ForbiddenException('Incorrect file password.');
    }

    if (file.passwordFailedAttempts > 0 || file.passwordLockedUntil) {
      await this.prisma.storedFile.update({
        where: { id: fileId },
        data: { passwordFailedAttempts: 0, passwordLockedUntil: null },
      });
    }

    await this.logAccess({
      fileId,
      tenantId: file.tenantId,
      user,
      employeeId,
      action: 'PASSWORD_VERIFIED',
    });

    return {
      verified: true,
      unlockToken: signFileUnlockToken(fileId, Number(user?.id) || 0, 300),
    };
  }

  // ───────────────────────── File Content Streaming (Admin & Employee) ─────────────────────────

  async getFileContentStream(
    user: any,
    fileId: number,
    opts: { mode?: 'preview' | 'download'; unlockToken?: string; passwordHeader?: string; ipAddress?: string },
  ): Promise<{ buffer: Buffer; mimeType: string; filename: string }> {
    const isAdmin = isUserSuperAdmin(user) || isUserAdmin(user);
    const tenantId = isAdmin ? this.resolveTenantId(user) : null;

    const file = await this.prisma.storedFile.findFirst({
      where: { id: fileId, permanentlyDeletedAt: null, ...(tenantId !== null ? { tenantId } : {}) },
    });
    if (!file || (file.isDeleted && !isAdmin)) {
      throw new NotFoundException('File not found.');
    }

    let matchedShareId: number | null = null;
    let employeeId: number | null = null;
    if (!isAdmin) {
      employeeId = await this.resolveEmployeeIdForUser(user);
      const share = await this.findActiveEmployeeShareForFile(file, employeeId);
      if (!share) {
        throw new ForbiddenException('You do not have permission to access this file.');
      }
      if (opts.mode === 'download' && share.permission !== FileSharePermission.DOWNLOAD) {
        throw new ForbiddenException('Download is not permitted for this shared file.');
      }
      if (opts.mode === 'preview' && share.permission === FileSharePermission.VIEW) {
        throw new ForbiddenException('Preview is not permitted for this shared file.');
      }
      matchedShareId = share.id;
    }

    if (file.isPasswordProtected) {
      const userId = Number(user?.id) || 0;
      const tokenOk = opts.unlockToken ? verifyFileUnlockToken(opts.unlockToken, fileId, userId) : false;
      if (!tokenOk) {
        if (opts.passwordHeader) {
          await this.verifyFilePasswordAndIssueToken(user, fileId, opts.passwordHeader, employeeId ?? undefined);
        } else {
          throw new ForbiddenException('This file is password protected. Please unlock it first.');
        }
      }
    }

    let buffer = await this.readObject(file.storageKey, file.storageProvider);
    if (file.isEncrypted) {
      buffer = decryptStorageBuffer(buffer);
    }

    if (matchedShareId) {
      await this.prisma.fileShare.update({
        where: { id: matchedShareId },
        data: { lastAccessedAt: new Date() },
      });
    }

    await this.logAccess({
      fileId: file.id,
      folderId: file.folderId,
      tenantId: file.tenantId,
      user,
      employeeId,
      action: opts.mode === 'download' ? 'DOWNLOAD' : 'PREVIEW',
      ipAddress: opts.ipAddress,
    });

    return {
      buffer,
      mimeType: file.mimeType,
      filename: file.originalName,
    };
  }

  // ───────────────────────── Internal Employee Sharing ─────────────────────────

  async shareItems(user: any, dto: ShareStorageItemsDto) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const sharedById = Number(user?.id) || null;
    const sharedByName = this.actorName(user);
    const permission = dto.permission || FileSharePermission.DOWNLOAD;
    const expiresAt = dto.expiresAt ? new Date(dto.expiresAt) : null;

    const employeeIdSet = new Set<number>((dto.employeeIds || []).map(Number).filter((n) => n > 0));
    if (dto.teamIds?.length) {
      const members = await this.prisma.teamMember.findMany({
        where: { teamId: { in: dto.teamIds.map(Number) } },
        select: { employeeId: true },
      });
      members.forEach((m) => employeeIdSet.add(m.employeeId));
    }
    const employeeIds = Array.from(employeeIdSet);
    if (employeeIds.length === 0) {
      throw new BadRequestException('Select at least one employee or team to share with.');
    }

    const fileIds = Array.from(new Set((dto.fileIds || []).map(Number).filter((n) => n > 0)));
    const folderIds = Array.from(new Set((dto.folderIds || []).map(Number).filter((n) => n > 0)));
    if (fileIds.length === 0 && folderIds.length === 0) {
      throw new BadRequestException('Select at least one file or folder to share.');
    }

    const employees = await this.prisma.employee.findMany({
      where: {
        id: { in: employeeIds },
        ...(tenantId !== null ? { customerId: tenantId } : {}),
      },
      include: { user: { select: { id: true, email: true } } },
    });
    if (employees.length === 0) {
      throw new BadRequestException('No valid employees found in your workspace.');
    }

    const createdShares: any[] = [];
    for (const emp of employees) {
      for (const fid of fileIds) {
        const existing = await this.prisma.fileShare.findFirst({
          where: { fileId: fid, sharedWithEmployeeId: emp.id, accessStatus: FileShareAccessStatus.ACTIVE },
        });
        const share = existing
          ? await this.prisma.fileShare.update({
              where: { id: existing.id },
              data: { permission, expiresAt, sharedById, sharedByName },
            })
          : await this.prisma.fileShare.create({
              data: {
                fileId: fid,
                tenantId,
                sharedById,
                sharedByName,
                sharedWithEmployeeId: emp.id,
                permission,
                accessStatus: FileShareAccessStatus.ACTIVE,
                expiresAt,
              },
            });
        createdShares.push({ share, emp, label: `file #${fid}` });
      }
      for (const dirId of folderIds) {
        const existing = await this.prisma.fileShare.findFirst({
          where: { folderId: dirId, sharedWithEmployeeId: emp.id, accessStatus: FileShareAccessStatus.ACTIVE },
        });
        const share = existing
          ? await this.prisma.fileShare.update({
              where: { id: existing.id },
              data: { permission, expiresAt, sharedById, sharedByName },
            })
          : await this.prisma.fileShare.create({
              data: {
                folderId: dirId,
                tenantId,
                sharedById,
                sharedByName,
                sharedWithEmployeeId: emp.id,
                permission,
                accessStatus: FileShareAccessStatus.ACTIVE,
                expiresAt,
              },
            });
        createdShares.push({ share, emp, label: `folder #${dirId}` });
      }
    }

    // Notifications (failures recorded independently, never fail the share operation)
    for (const item of createdShares) {
      const empUserId = item.emp.user?.id;
      const empEmail = item.emp.email || item.emp.user?.email;
      let notifStatus = 'SKIPPED';
      let notifError: string | null = null;

      if (empUserId || empEmail) {
        try {
          if (empUserId && this.notifications) {
            await this.notifications.sendGeneralNotification(
              empUserId,
              'New file shared with you',
              `${sharedByName} shared ${item.label} with you (${permission}).`,
              { type: 'STORAGE_SHARE', shareId: String(item.share.id) },
            );
          }
          if (dto.sendEmail !== false && empEmail && this.email) {
            await this.email.sendEmail(
              {
                to: empEmail,
                subject: 'QB Suite — A file was shared with you',
                html: `<p>Hello ${item.emp.firstName || ''},</p><p><strong>${sharedByName}</strong> shared ${item.label} with you in QB Suite Employee App (Permission: <strong>${permission}</strong>).</p>`,
                text: `${sharedByName} shared ${item.label} with you in QB Suite Employee App.`,
              } as any,
              user,
            );
          }
          notifStatus = 'SENT';
        } catch (err: any) {
          notifStatus = 'FAILED';
          notifError = err?.message || 'Notification delivery failed';
        }
      } else {
        notifError = 'Employee has no valid user ID or email.';
      }

      await this.prisma.fileShare.update({
        where: { id: item.share.id },
        data: { notificationStatus: notifStatus, notificationError: notifError },
      });
    }

    await this.logAccess({
      tenantId,
      user,
      action: 'SHARE',
      details: { fileIds, folderIds, employeeIds, permission, count: createdShares.length },
    });

    return { success: true, sharedCount: createdShares.length };
  }

  async listSharedWithEmployees(user: any, search?: string) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const shares = await this.prisma.fileShare.findMany({
      where: {
        ...(tenantId !== null ? { tenantId } : {}),
        accessStatus: { in: [FileShareAccessStatus.ACTIVE, FileShareAccessStatus.REVOKED] },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: {
        file: { select: { id: true, originalName: true, extension: true, fileCategory: true, sizeBytes: true, isPasswordProtected: true, isDeleted: true } },
        folder: { select: { id: true, name: true, isDeleted: true } },
      },
    });

    const empIds = Array.from(new Set(shares.map((s) => s.sharedWithEmployeeId)));
    const employees = empIds.length
      ? await this.prisma.employee.findMany({
          where: { id: { in: empIds } },
          select: { id: true, firstName: true, lastName: true, email: true, employeeCode: true, department: { select: { name: true } } },
        })
      : [];
    const empMap = new Map(employees.map((e) => [e.id, e]));

    const sLower = search?.trim().toLowerCase();
    return shares
      .map((s) => {
        const emp = empMap.get(s.sharedWithEmployeeId);
        const empName = emp ? [emp.firstName, emp.lastName].filter(Boolean).join(' ').trim() : `Employee #${s.sharedWithEmployeeId}`;
        return {
          id: s.id,
          fileId: s.fileId,
          folderId: s.folderId,
          itemName: s.file?.originalName || s.folder?.name || 'Item',
          itemType: s.fileId ? 'FILE' : 'FOLDER',
          fileCategory: s.file?.fileCategory || null,
          extension: s.file?.extension || null,
          sizeBytes: s.file?.sizeBytes ? Number(s.file.sizeBytes) : 0,
          isPasswordProtected: Boolean(s.file?.isPasswordProtected),
          sharedById: s.sharedById,
          sharedByName: s.sharedByName,
          sharedWithEmployeeId: s.sharedWithEmployeeId,
          sharedWithEmployeeName: empName,
          sharedWithEmployeeCode: emp?.employeeCode || null,
          sharedWithEmail: emp?.email || null,
          departmentName: emp?.department?.name || null,
          permission: s.permission,
          accessStatus: s.accessStatus,
          expiresAt: s.expiresAt,
          lastAccessedAt: s.lastAccessedAt,
          notificationStatus: s.notificationStatus,
          notificationError: s.notificationError,
          revokedAt: s.revokedAt,
          createdAt: s.createdAt,
        };
      })
      .filter((row) => {
        if (!sLower) return true;
        return (
          row.itemName.toLowerCase().includes(sLower) ||
          row.sharedWithEmployeeName.toLowerCase().includes(sLower) ||
          (row.sharedWithEmail || '').toLowerCase().includes(sLower) ||
          (row.sharedWithEmployeeCode || '').toLowerCase().includes(sLower)
        );
      });
  }

  async revokeShare(user: any, shareId: number) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const share = await this.prisma.fileShare.findFirst({
      where: { id: shareId, ...(tenantId !== null ? { tenantId } : {}) },
    });
    if (!share) throw new NotFoundException('Share record not found.');

    const updated = await this.prisma.fileShare.update({
      where: { id: shareId },
      data: {
        accessStatus: FileShareAccessStatus.REVOKED,
        revokedAt: new Date(),
        revokedById: Number(user?.id) || null,
      },
    });

    await this.logAccess({
      fileId: share.fileId,
      folderId: share.folderId,
      tenantId,
      user,
      action: 'REVOKE_SHARE',
      details: { shareId, employeeId: share.sharedWithEmployeeId },
    });

    return { success: true, id: updated.id, accessStatus: updated.accessStatus };
  }

  // ───────────────────────── Public Link Sharing ─────────────────────────

  async createShareLink(
    user: any,
    fileId: number,
    opts?: { permission?: FileSharePermission; expiresAt?: string | null },
  ) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);

    const file = await this.prisma.storedFile.findFirst({
      where: { id: fileId, isDeleted: false, permanentlyDeletedAt: null, ...(tenantId !== null ? { tenantId } : {}) },
    });
    if (!file) throw new NotFoundException('File not found.');

    const existing = await this.prisma.fileShareLink.findFirst({
      where: { fileId, accessStatus: FileShareAccessStatus.ACTIVE, ...(tenantId !== null ? { tenantId } : {}) },
    });
    if (existing) {
      throw new ConflictException('An active share link already exists for this file. Revoke or regenerate it first.');
    }

    const { token, tokenHash, tokenPrefix } = generateShareToken();
    const permission = opts?.permission || FileSharePermission.DOWNLOAD;
    const expiresAt = opts?.expiresAt ? new Date(opts.expiresAt) : null;

    const link = await this.prisma.fileShareLink.create({
      data: {
        fileId,
        tenantId,
        tokenHash,
        tokenPrefix,
        permission,
        accessStatus: FileShareAccessStatus.ACTIVE,
        expiresAt,
        createdById: Number(user?.id) || null,
        createdByName: this.actorName(user),
      },
    });

    await this.logAccess({
      fileId,
      tenantId,
      user,
      action: 'CREATE_SHARE_LINK',
      details: { linkId: link.id, permission },
    });

    return {
      id: link.id,
      fileId: link.fileId,
      token,
      shareUrl: `https://admin.qbapp.online/shared/file/${token}`,
      permission: link.permission,
      accessStatus: link.accessStatus,
      expiresAt: link.expiresAt,
      createdByName: link.createdByName,
      createdAt: link.createdAt,
    };
  }

  async getShareLinkForFile(user: any, fileId: number) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);

    const link = await this.prisma.fileShareLink.findFirst({
      where: { fileId, ...(tenantId !== null ? { tenantId } : {}) },
      orderBy: { createdAt: 'desc' },
    });
    if (!link) return null;

    return {
      id: link.id,
      fileId: link.fileId,
      permission: link.permission,
      accessStatus: link.accessStatus,
      expiresAt: link.expiresAt,
      createdById: link.createdById,
      createdByName: link.createdByName,
      revokedAt: link.revokedAt,
      accessCount: link.accessCount,
      lastAccessedAt: link.lastAccessedAt,
      createdAt: link.createdAt,
    };
  }

  async updateShareLink(
    user: any,
    linkId: number,
    opts: { permission?: FileSharePermission; expiresAt?: string | null },
  ) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const link = await this.prisma.fileShareLink.findFirst({
      where: { id: linkId, ...(tenantId !== null ? { tenantId } : {}) },
    });
    if (!link) throw new NotFoundException('Share link not found.');
    if (link.accessStatus !== FileShareAccessStatus.ACTIVE) {
      throw new BadRequestException('Cannot update a revoked or expired link.');
    }

    const updated = await this.prisma.fileShareLink.update({
      where: { id: linkId },
      data: {
        ...(opts.permission ? { permission: opts.permission } : {}),
        ...(opts.expiresAt !== undefined ? { expiresAt: opts.expiresAt ? new Date(opts.expiresAt) : null } : {}),
      },
    });

    await this.logAccess({
      fileId: link.fileId,
      tenantId,
      user,
      action: 'UPDATE_SHARE_LINK',
      details: { linkId, permission: updated.permission, expiresAt: updated.expiresAt },
    });

    return {
      id: updated.id,
      permission: updated.permission,
      expiresAt: updated.expiresAt,
      accessStatus: updated.accessStatus,
    };
  }

  async revokeShareLink(user: any, linkId: number) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const link = await this.prisma.fileShareLink.findFirst({
      where: { id: linkId, ...(tenantId !== null ? { tenantId } : {}) },
    });
    if (!link) throw new NotFoundException('Share link not found.');

    const updated = await this.prisma.fileShareLink.update({
      where: { id: linkId },
      data: {
        accessStatus: FileShareAccessStatus.REVOKED,
        revokedAt: new Date(),
        revokedById: Number(user?.id) || null,
      },
    });

    await this.logAccess({
      fileId: link.fileId,
      tenantId,
      user,
      action: 'REVOKE_SHARE_LINK',
      details: { linkId },
    });

    return { success: true, id: updated.id, accessStatus: updated.accessStatus };
  }

  async regenerateShareLink(user: any, linkId: number) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const link = await this.prisma.fileShareLink.findFirst({
      where: { id: linkId, ...(tenantId !== null ? { tenantId } : {}) },
    });
    if (!link) throw new NotFoundException('Share link not found.');

    await this.prisma.fileShareLink.update({
      where: { id: linkId },
      data: {
        accessStatus: FileShareAccessStatus.REVOKED,
        revokedAt: new Date(),
        revokedById: Number(user?.id) || null,
      },
    });

    const { token, tokenHash, tokenPrefix } = generateShareToken();
    const newLink = await this.prisma.fileShareLink.create({
      data: {
        fileId: link.fileId,
        tenantId: link.tenantId,
        tokenHash,
        tokenPrefix,
        permission: link.permission,
        accessStatus: FileShareAccessStatus.ACTIVE,
        expiresAt: link.expiresAt,
        createdById: Number(user?.id) || null,
        createdByName: this.actorName(user),
      },
    });

    await this.logAccess({
      fileId: link.fileId,
      tenantId,
      user,
      action: 'REGENERATE_SHARE_LINK',
      details: { oldLinkId: linkId, newLinkId: newLink.id },
    });

    return {
      id: newLink.id,
      fileId: newLink.fileId,
      token,
      shareUrl: `https://admin.qbapp.online/shared/file/${token}`,
      permission: newLink.permission,
      accessStatus: newLink.accessStatus,
      expiresAt: newLink.expiresAt,
      createdByName: newLink.createdByName,
      createdAt: newLink.createdAt,
    };
  }

  async getFileManageAccess(user: any, fileId: number) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);

    const file = await this.prisma.storedFile.findFirst({
      where: { id: fileId, permanentlyDeletedAt: null, ...(tenantId !== null ? { tenantId } : {}) },
      select: { id: true, originalName: true, extension: true, fileCategory: true, sizeBytes: true },
    });
    if (!file) throw new NotFoundException('File not found.');

    const shareLink = await this.prisma.fileShareLink.findFirst({
      where: { fileId, ...(tenantId !== null ? { tenantId } : {}) },
      orderBy: { createdAt: 'desc' },
    });

    const employeeShares = await this.prisma.fileShare.findMany({
      where: { fileId, ...(tenantId !== null ? { tenantId } : {}) },
      orderBy: { createdAt: 'desc' },
    });
    const empIds = Array.from(new Set(employeeShares.map((s) => s.sharedWithEmployeeId)));
    const employees = empIds.length
      ? await this.prisma.employee.findMany({
          where: { id: { in: empIds } },
          select: { id: true, firstName: true, lastName: true, email: true, employeeCode: true, department: { select: { name: true } } },
        })
      : [];
    const empMap = new Map(employees.map((e) => [e.id, e]));

    return {
      file: { id: file.id, originalName: file.originalName, extension: file.extension, fileCategory: file.fileCategory, sizeBytes: Number(file.sizeBytes) },
      generalAccess: shareLink
        ? {
            id: shareLink.id,
            permission: shareLink.permission,
            accessStatus: shareLink.accessStatus,
            expiresAt: shareLink.expiresAt,
            createdById: shareLink.createdById,
            createdByName: shareLink.createdByName,
            revokedAt: shareLink.revokedAt,
            accessCount: shareLink.accessCount,
            lastAccessedAt: shareLink.lastAccessedAt,
            createdAt: shareLink.createdAt,
          }
        : null,
      employeeShares: employeeShares.map((s) => {
        const emp = empMap.get(s.sharedWithEmployeeId);
        return {
          id: s.id,
          employeeId: s.sharedWithEmployeeId,
          employeeName: emp ? `${emp.firstName || ''} ${emp.lastName || ''}`.trim() : `Employee #${s.sharedWithEmployeeId}`,
          employeeCode: emp?.employeeCode || null,
          email: emp?.email || null,
          department: emp?.department?.name || null,
          permission: s.permission,
          accessStatus: s.accessStatus,
          expiresAt: s.expiresAt,
          lastAccessedAt: s.lastAccessedAt,
          createdAt: s.createdAt,
        };
      }),
    };
  }

  async validatePublicShareToken(token: string) {
    if (!token || token.length < 10) {
      throw new ForbiddenException('Invalid share link.');
    }

    const tokenHash = hashShareToken(token);
    const link = await this.prisma.fileShareLink.findUnique({
      where: { tokenHash },
      include: {
        file: {
          select: {
            id: true,
            originalName: true,
            extension: true,
            mimeType: true,
            fileCategory: true,
            sizeBytes: true,
            isDeleted: true,
            permanentlyDeletedAt: true,
            isPasswordProtected: true,
            storageKey: true,
            storageProvider: true,
            isEncrypted: true,
            tenantId: true,
          },
        },
      },
    });

    if (!link) throw new NotFoundException('This share link does not exist or has been removed.');

    if (link.accessStatus === FileShareAccessStatus.REVOKED) {
      throw new ForbiddenException('This share link has been revoked by the administrator.');
    }

    if (link.expiresAt && new Date(link.expiresAt) < new Date()) {
      if (link.accessStatus !== FileShareAccessStatus.EXPIRED) {
        await this.prisma.fileShareLink.update({
          where: { id: link.id },
          data: { accessStatus: FileShareAccessStatus.EXPIRED },
        });
      }
      throw new ForbiddenException('This share link has expired.');
    }

    if (!link.file || link.file.isDeleted || link.file.permanentlyDeletedAt) {
      throw new NotFoundException('The shared file is no longer available.');
    }

    await this.prisma.fileShareLink.update({
      where: { id: link.id },
      data: { accessCount: { increment: 1 }, lastAccessedAt: new Date() },
    });

    const tenantId = link.file.tenantId;
    let orgName: string | null = null;
    let orgLogo: string | null = null;
    if (tenantId) {
      const customer = await this.prisma.customer.findUnique({
        where: { id: tenantId },
        select: { name: true, logo: true },
      });
      orgName = customer?.name || null;
      orgLogo = customer?.logo || null;
    }

    return {
      fileName: link.file.originalName,
      fileType: link.file.fileCategory,
      extension: link.file.extension,
      mimeType: link.file.mimeType,
      sizeBytes: Number(link.file.sizeBytes),
      permission: link.permission,
      expiresAt: link.expiresAt,
      orgName,
      orgLogo,
      canPreview: link.permission !== FileSharePermission.VIEW,
      canDownload: link.permission === FileSharePermission.DOWNLOAD || link.permission === FileSharePermission.EDIT,
    };
  }

  async streamPublicShareContent(
    token: string,
    mode: 'preview' | 'download',
    ipAddress?: string,
  ): Promise<{ buffer: Buffer; mimeType: string; filename: string }> {
    if (!token || token.length < 10) {
      throw new ForbiddenException('Invalid share link.');
    }

    const tokenHash = hashShareToken(token);
    const link = await this.prisma.fileShareLink.findUnique({
      where: { tokenHash },
      include: { file: true },
    });

    if (!link) throw new NotFoundException('Share link not found.');
    if (link.accessStatus === FileShareAccessStatus.REVOKED) {
      throw new ForbiddenException('This share link has been revoked.');
    }
    if (link.expiresAt && new Date(link.expiresAt) < new Date()) {
      throw new ForbiddenException('This share link has expired.');
    }
    if (!link.file || link.file.isDeleted || link.file.permanentlyDeletedAt) {
      throw new NotFoundException('File is no longer available.');
    }

    if (mode === 'download' && link.permission !== FileSharePermission.DOWNLOAD && link.permission !== FileSharePermission.EDIT) {
      throw new ForbiddenException('Download is not permitted for this shared link.');
    }
    if (mode === 'preview' && link.permission === FileSharePermission.VIEW) {
      throw new ForbiddenException('Preview is not permitted for this shared link.');
    }

    let buffer = await this.readObject(link.file.storageKey, link.file.storageProvider);
    if (link.file.isEncrypted) {
      buffer = decryptStorageBuffer(buffer);
    }

    await this.logAccess({
      fileId: link.file.id,
      tenantId: link.file.tenantId,
      action: mode === 'download' ? 'PUBLIC_LINK_DOWNLOAD' : 'PUBLIC_LINK_PREVIEW',
      ipAddress,
      details: { linkId: link.id },
    });

    return {
      buffer,
      mimeType: link.file.mimeType,
      filename: link.file.originalName,
    };
  }

  async getFileDetails(user: any, fileId: number) {
    this.assertAdmin(user);
    const tenantId = this.resolveTenantId(user);
    const file = await this.prisma.storedFile.findFirst({
      where: { id: fileId, permanentlyDeletedAt: null, ...(tenantId !== null ? { tenantId } : {}) },
      include: {
        folder: { select: { id: true, name: true } },
        shares: { orderBy: { createdAt: 'desc' } },
        logs: { orderBy: { createdAt: 'desc' }, take: 30 },
      },
    });
    if (!file) throw new NotFoundException('File not found.');
    return {
      ...this.serializeFile(file),
      logs: file.logs,
    };
  }

  // ───────────────────────── Employee App Access ─────────────────────────

  private async resolveEmployeeIdForUser(user: any): Promise<number> {
    const empId = Number(user?.employee?.id || user?.employeeId);
    if (Number.isInteger(empId) && empId > 0) return empId;
    if (user?.id) {
      const emp = await this.prisma.employee.findFirst({
        where: { userId: Number(user.id) },
        select: { id: true },
      });
      if (emp) return emp.id;
    }
    throw new ForbiddenException('Employee profile is required to access shared files.');
  }

  private async findActiveEmployeeShareForFile(file: any, employeeId: number) {
    const now = new Date();
    const direct = await this.prisma.fileShare.findFirst({
      where: {
        fileId: file.id,
        sharedWithEmployeeId: employeeId,
        accessStatus: FileShareAccessStatus.ACTIVE,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
    });
    if (direct) return direct;

    // Check ancestor folder shares
    let currentFolderId: number | null = file.folderId;
    const visited = new Set<number>();
    while (currentFolderId && !visited.has(currentFolderId)) {
      visited.add(currentFolderId);
      const folderShare = await this.prisma.fileShare.findFirst({
        where: {
          folderId: currentFolderId,
          sharedWithEmployeeId: employeeId,
          accessStatus: FileShareAccessStatus.ACTIVE,
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        },
      });
      if (folderShare) return folderShare;
      const folder = await this.prisma.storageFolder.findUnique({
        where: { id: currentFolderId },
        select: { parentId: true },
      });
      currentFolderId = folder?.parentId ?? null;
    }
    return null;
  }

  async listEmployeeShared(user: any, folderId?: number) {
    const employeeId = await this.resolveEmployeeIdForUser(user);
    const now = new Date();

    if (folderId) {
      const folder = await this.prisma.storageFolder.findFirst({
        where: { id: folderId, isDeleted: false },
      });
      if (!folder) throw new NotFoundException('Folder not found.');

      // Verify folder or ancestor is shared with this employee
      let cur: number | null = folderId;
      let authorizedShare: any = null;
      const visited = new Set<number>();
      while (cur && !visited.has(cur)) {
        visited.add(cur);
        authorizedShare = await this.prisma.fileShare.findFirst({
          where: {
            folderId: cur,
            sharedWithEmployeeId: employeeId,
            accessStatus: FileShareAccessStatus.ACTIVE,
            OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
          },
        });
        if (authorizedShare) break;
        const f = await this.prisma.storageFolder.findUnique({
          where: { id: cur },
          select: { parentId: true },
        });
        cur = f?.parentId ?? null;
      }
      if (!authorizedShare) {
        throw new ForbiddenException('You do not have access to this shared folder.');
      }

      const [folders, files] = await Promise.all([
        this.prisma.storageFolder.findMany({ where: { parentId: folderId, isDeleted: false }, orderBy: { name: 'asc' } }),
        this.prisma.storedFile.findMany({ where: { folderId, isDeleted: false, permanentlyDeletedAt: null }, orderBy: { createdAt: 'desc' } }),
      ]);

      return {
        folders: folders.map((f) => ({
          id: f.id,
          name: f.name,
          permission: authorizedShare.permission,
          sharedByName: authorizedShare.sharedByName,
          sharedAt: authorizedShare.createdAt,
        })),
        files: files.map((f) => ({
          ...this.serializeFile(f),
          permission: authorizedShare.permission,
          sharedByName: authorizedShare.sharedByName,
          sharedAt: authorizedShare.createdAt,
        })),
      };
    }

    const shares = await this.prisma.fileShare.findMany({
      where: {
        sharedWithEmployeeId: employeeId,
        accessStatus: FileShareAccessStatus.ACTIVE,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      orderBy: { createdAt: 'desc' },
      include: {
        file: { include: { folder: { select: { id: true, name: true } } } },
        folder: true,
      },
    });

    const folders = shares
      .filter((s) => s.folder && !s.folder.isDeleted)
      .map((s) => ({
        id: s.folder!.id,
        name: s.folder!.name,
        permission: s.permission,
        sharedByName: s.sharedByName,
        sharedAt: s.createdAt,
      }));

    const files = shares
      .filter((s) => s.file && !s.file.isDeleted && !s.file.permanentlyDeletedAt)
      .map((s) => ({
        ...this.serializeFile(s.file),
        permission: s.permission,
        sharedByName: s.sharedByName,
        sharedAt: s.createdAt,
      }));

    return { folders, files };
  }

  async verifyEmployeeFilePassword(user: any, fileId: number, password: string) {
    const employeeId = await this.resolveEmployeeIdForUser(user);
    const file = await this.prisma.storedFile.findFirst({
      where: { id: fileId, isDeleted: false, permanentlyDeletedAt: null },
    });
    if (!file) throw new NotFoundException('File not found.');
    const share = await this.findActiveEmployeeShareForFile(file, employeeId);
    if (!share) throw new ForbiddenException('You do not have permission to access this file.');
    return this.verifyFilePasswordAndIssueToken(user, fileId, password, employeeId);
  }
}
